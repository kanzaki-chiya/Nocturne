#!/usr/bin/env node
/**
 * 校验并提取桌面端随附的 Node.js。Windows 使用 x64，macOS 合并
 * arm64 和 x86_64，二进制与 LICENSE 写入 src-tauri/resources/node/。
 *
 * 版本与哈希固定在 scripts/node-version.json，SHA-256 来自
 * nodejs.org 对应版本的 SHASUMS256.txt。缓存命中时跳过下载，
 * macOS 还会检查两个架构切片。归档校验失败直接中止。
 *
 * 用法：node scripts/fetch-node.mjs
 */
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { run } from "./lib/proc.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "scripts", "node-version.json"), "utf8"));
const targetDir = join(root, "apps", "desktop", "src-tauri", "resources", "node");

export function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function nodePackagePlatforms(platform, arch) {
  const platforms =
    platform === "darwin" ? ["darwin-arm64", "darwin-x64"] : [`${platform}-${arch}`];
  if (!platforms.every((key) => Object.hasOwn(manifest, key))) {
    throw new Error(`不支持随附 Node 的平台：${platform}-${arch}`);
  }
  return platforms;
}

export function hasUniversalMacArchitectures(output) {
  const archs = output.trim().split(/\s+/);
  return archs.includes("arm64") && archs.includes("x86_64");
}

async function download(url, dest) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`下载失败 ${url}：HTTP ${response.status}`);
  writeFileSync(dest, Buffer.from(await response.arrayBuffer()));
}

function extract(zipFile, dest) {
  // 产物固定为 win-x64.zip，只在 Windows 构建机使用：用系统自带的 bsdtar 解压。
  // 不用 Windows PowerShell 的 Expand-Archive：从 pwsh 启动时它会继承 PSModulePath，
  // 加载 PowerShell 7 的 Archive 模块而失败。写绝对路径，避免 PATH 里的 GNU tar（不支持 zip）。
  // 其他平台若误调用，尝试系统 tar。
  if (process.platform === "win32") {
    const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    run(tar, ["-xf", zipFile, "-C", dest]);
  } else {
    run("tar", ["-xf", zipFile, "-C", dest]);
  }
}

async function fetchPackage(platform, work) {
  const spec = manifest[platform];
  const archiveName = spec.url.split("/").at(-1);
  const archive = join(work, archiveName);
  console.log(`下载 ${spec.url}`);
  await download(spec.url, archive);
  const actual = sha256File(archive);
  if (actual !== spec.sha256) {
    throw new Error(`SHA-256 校验失败 ${archiveName}：期望 ${spec.sha256}，实际 ${actual}`);
  }
  extract(archive, work);
  return join(work, `node-v${manifest.version}-${platform.replace(/^win32-/, "win-")}`);
}

function macArchitectures(binary) {
  return run("lipo", ["-archs", binary], { capture: true }).trim();
}

async function main() {
  const platforms = nodePackagePlatforms(process.platform, process.arch);
  const mac = process.platform === "darwin";
  const binary = mac ? "node" : "node.exe";
  const marker = join(targetDir, mac ? "node.universal.sha256" : "node.exe.sha256");
  const nodeExe = join(targetDir, binary);
  const cachePrefix = mac ? `${manifest.version} ` : "";
  if (existsSync(nodeExe) && existsSync(marker)) {
    const recorded = readFileSync(marker, "utf8").trim();
    if (
      recorded === `${cachePrefix}${sha256File(nodeExe)}` &&
      (!mac || hasUniversalMacArchitectures(macArchitectures(nodeExe)))
    ) {
      if (mac) accessSync(nodeExe, constants.X_OK);
      console.log(`随附 Node 已就绪（${binary} 哈希与记录一致），跳过下载`);
      return;
    }
  }

  const work = mkdtempSync(join(tmpdir(), "nctrn-node-"));
  try {
    const dir = await fetchPackage(platforms[0], work);
    let source = join(dir, "node.exe");
    if (mac) {
      const intelDir = await fetchPackage(platforms[1], work);
      source = join(work, "node-universal");
      run("lipo", [
        "-create",
        join(dir, "bin", "node"),
        join(intelDir, "bin", "node"),
        "-output",
        source,
      ]);
      const archs = macArchitectures(source);
      if (!hasUniversalMacArchitectures(archs)) {
        throw new Error(`随附 Node 需要 arm64 和 x86_64 切片，实际为：${archs}`);
      }
      chmodSync(source, 0o755);
    }
    mkdirSync(targetDir, { recursive: true });
    copyFileSync(source, nodeExe);
    if (mac) accessSync(nodeExe, constants.X_OK);
    copyFileSync(join(dir, "LICENSE"), join(targetDir, "LICENSE"));
    writeFileSync(marker, `${cachePrefix}${sha256File(nodeExe)}\n`);
    console.log(`随附 Node v${manifest.version} 已写入 ${targetDir}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
