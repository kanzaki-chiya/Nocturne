#!/usr/bin/env node
/**
 * 构建、检查并打出 Chrome 和 Edge 两个可复现的商店安装包（ADR-0155 第 2、9 节）。
 * zip 根目录直接是 manifest.json，不含开发版公钥、sourcemap、测试文件与本机路径；
 * 同一份源码重复打包产生完全相同的字节内容。产物不进仓库，不挂 GitHub Release。
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync, inflateRawSync } from "node:zlib";

import { run } from "./lib/proc.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extDir = join(root, "apps", "browser-extension");
const TARGETS = ["chrome", "edge"];
const ALLOWED_FILES = new Set(["manifest.json", "background.js", "icon-32.png", "icon-128.png"]);
const FORBIDDEN_HOST_PATH =
  /(?:[A-Za-z]:\\|file:\/\/\/|\/Users\/|\/home\/|nocturne-wt|sourceMappingURL)/u;

// 固定 DOS 时间戳（1980-01-01 00:00:00）确保同一份源码重复打包字节一致
const FIXED_DOS_TIME = 0x0000;
const FIXED_DOS_DATE = 0x0021;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) {
    c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** 用标准 deflate 写出可复现 ZIP（按文件名排序，固定时间戳和权限，无系统扩展字段）。 */
export function createDeterministicZip(entries) {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of sorted) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const raw = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content);
    const compressed = deflateRawSync(raw, { level: 9 });
    const useDeflate = compressed.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const data = useDeflate ? compressed : raw;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名标记
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(FIXED_DOS_TIME, 10);
    local.writeUInt16LE(FIXED_DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBytes, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // Unix / PKZIP 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(FIXED_DOS_TIME, 12);
    central.writeUInt16LE(FIXED_DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/** 读取并校验 ZIP 内全部条目（用于打包自检与单测）。 */
export function listZipEntries(zipBuffer) {
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= Math.max(0, zipBuffer.length - 65557); i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("无效的 ZIP：找不到目录尾");
  const count = zipBuffer.readUInt16LE(eocdOffset + 10);
  let pos = zipBuffer.readUInt32LE(eocdOffset + 16);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    if (zipBuffer.readUInt32LE(pos) !== 0x02014b50) throw new Error("无效的 ZIP：中央目录损坏");
    const method = zipBuffer.readUInt16LE(pos + 10);
    const expectedCrc = zipBuffer.readUInt32LE(pos + 16);
    const compSize = zipBuffer.readUInt32LE(pos + 20);
    const uncompSize = zipBuffer.readUInt32LE(pos + 24);
    const nameLen = zipBuffer.readUInt16LE(pos + 28);
    const extraLen = zipBuffer.readUInt16LE(pos + 30);
    const commentLen = zipBuffer.readUInt16LE(pos + 32);
    const localOffset = zipBuffer.readUInt32LE(pos + 42);
    const name = zipBuffer.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    if (zipBuffer.readUInt32LE(localOffset) !== 0x04034b50)
      throw new Error(`无效的 ZIP：本地头损坏 (${name})`);
    const localNameLen = zipBuffer.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const rawData = zipBuffer.subarray(dataStart, dataStart + compSize);
    const content = method === 8 ? inflateRawSync(rawData) : Buffer.from(rawData);
    if (content.length !== uncompSize) throw new Error(`ZIP 解压长度不符 (${name})`);
    if (crc32(content) !== expectedCrc) throw new Error(`ZIP CRC 校验失败 (${name})`);
    out.push({ name, content });
  }
  return out;
}

function collectAndVerifyTarget(targetDir, target) {
  if (!existsSync(targetDir)) throw new Error(`缺少扩展构建产物：${targetDir}`);
  const names = readdirSync(targetDir).sort();
  if (names.length === 0) throw new Error(`扩展构建产物为空：${targetDir}`);

  const entries = [];
  for (const name of names) {
    const full = join(targetDir, name);
    const stat = lstatSync(full);
    if (!stat.isFile()) throw new Error(`商店包不允许包含非普通文件：${target}/${name}`);
    if (name.endsWith(".map") || /\.test\./u.test(name)) {
      throw new Error(`商店包不允许包含源码映射或测试文件：${target}/${name}`);
    }
    if (!ALLOWED_FILES.has(name)) {
      throw new Error(`商店包包含未预期的文件：${target}/${name}`);
    }
    const content = readFileSync(full);
    if (name.endsWith(".js") || name.endsWith(".json")) {
      const text = content.toString("utf8");
      if (FORBIDDEN_HOST_PATH.test(text)) {
        throw new Error(`商店包包含本机路径或 sourcemap 引用：${target}/${name}`);
      }
      if (text.includes("io.github.kanzaki_chiya.nocturne.dev")) {
        throw new Error(`商店包包含开发版登记名：${target}/${name}`);
      }
    }
    entries.push({ name, content });
  }

  for (const required of ALLOWED_FILES) {
    if (!names.includes(required)) {
      throw new Error(`商店包缺少必需文件：${target}/${required}`);
    }
  }

  const manifestRaw = entries.find((e) => e.name === "manifest.json").content.toString("utf8");
  const manifest = JSON.parse(manifestRaw);
  if (manifest.manifest_version !== 3) {
    throw new Error(`manifest_version 必须为 3：${target}`);
  }
  if ("key" in manifest) {
    throw new Error(`商店包不能包含开发版公钥 key：${target}`);
  }
  if (manifest.background?.service_worker !== "background.js") {
    throw new Error(`background.service_worker 必须是 background.js：${target}`);
  }

  return { entries, version: String(manifest.version) };
}

export function packBrowserExtension({ out = join(extDir, "dist"), skipBuild = false } = {}) {
  if (!skipBuild) {
    run("pnpm", ["--dir", extDir, "build"], { cwd: root });
  }
  const destination = resolve(out);
  mkdirSync(destination, { recursive: true });
  const result = {};

  for (const target of TARGETS) {
    const targetDir = join(extDir, "dist", target);
    const { entries, version } = collectAndVerifyTarget(targetDir, target);
    const zipBytes = createDeterministicZip(entries);
    // 写盘前自检一次解压和 CRC
    const verified = listZipEntries(zipBytes);
    if (verified.length !== entries.length) {
      throw new Error(`ZIP 条目数校验失败：${target}`);
    }
    const zipPath = join(destination, `nocturne-browser-extension-${target}-${version}.zip`);
    writeFileSync(zipPath, zipBytes);
    result[target] = zipPath;
  }

  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const outIndex = process.argv.indexOf("--out");
    if (outIndex >= 0 && !process.argv[outIndex + 1]) throw new Error("--out 需要目录");
    const skipBuild = process.argv.includes("--skip-build");
    const out = outIndex >= 0 ? process.argv[outIndex + 1] : undefined;
    const packed = packBrowserExtension({ out, skipBuild });
    console.log(`Chrome 商店包: ${packed.chrome}`);
    console.log(`Edge 商店包: ${packed.edge}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
