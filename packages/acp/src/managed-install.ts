/**
 * 受管适配器安装器（ADR-0130 §3）：按随版本固定的闭包清单，把 ACP 适配器及其
 * 依赖安装到 <NOCTURNE_HOME>/acp-adapters/<recipe>/<adapterVersion>/。
 *
 * 不做任何版本求解：每个包的 tarball URL 与 SHA-512 完整性全部来自清单
 * （scripts/build-acp-adapter-manifest.mjs 从一次干净的 npm 生产安装生成）。
 * 下载 → 校验 → 解包到 node_modules 布局，与 npm --omit=optional 的产物一致；
 * claude-agent-sdk 的原生平台二进制不在闭包内，运行时由 CLAUDE_CODE_EXECUTABLE
 * 指向用户本机已安装的 CLI。
 *
 * 许可说明：claude-agent-sdk 是专有许可（不允许再分发），所以适配器必须在
 * 用户启用时按其自己的 npm 发行获取，不能随 Nocturne 安装包分发。
 */
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";

import type { ExternalAgentAdapterRecipe, Platform } from "@nocturne/core";

import claudeCodeManifestJson from "./adapter-manifest-claude-code.json" with { type: "json" };
import codexManifestJson from "./adapter-manifest-codex.json" with { type: "json" };
import piManifestJson from "./adapter-manifest-pi.json" with { type: "json" };

export interface AdapterManifestEntry {
  /** node_modules 内的目标相对路径（与 npm lock 的键一致，如 node_modules/zod） */
  path: string;
  version: string;
  url: string;
  integrity: string;
}

export interface AdapterManifest {
  version: 1;
  adapter: { package: string; version: string };
  packages: AdapterManifestEntry[];
}

/**
 * 随版本固定的全部适配器闭包清单，按适配器包名索引（ADR-0132：同一配方表的
 * 数据驱动，包名即键，不存在按配方名的代码分支）。清单由
 * scripts/build-acp-adapter-manifest.mjs 生成，重建逐字节一致（有测试锁住）。
 */
const manifests: Readonly<Record<string, AdapterManifest>> = Object.fromEntries(
  [claudeCodeManifestJson, codexManifestJson, piManifestJson].map((json) => {
    const manifest = json as unknown as AdapterManifest;
    return [manifest.adapter.package, manifest];
  }),
);

/** 受管配方声明的适配器清单；包名未随版本固定清单时返回 undefined（装配缺陷）。 */
export function adapterManifest(adapterPackage: string): AdapterManifest | undefined {
  return manifests[adapterPackage];
}

/** 安装完成标记：只有写完它目录才视为可用；缺失/不符的版本目录整体重装 */
const COMPLETE_MARKER = ".install-complete";

export interface ManagedInstallOptions {
  /** 下载函数注入点（测试用本地 registry 夹具）；缺省用全局 fetch */
  fetcher?: typeof fetch | undefined;
  /** 单包下载超时，默认 30 秒 */
  timeoutMs?: number | undefined;
  /** 并发下载数，默认 6 */
  concurrency?: number | undefined;
  /**
   * 清单注入点（仅离线测试——生产必须用随版本固定的真实清单）；
   * 夹具用它替换专有包的 tarball 与完整性，布局与路径不变。
   */
  manifest?: AdapterManifest | undefined;
}

export class AdapterInstallError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AdapterInstallError";
  }
}

function fail(code: string, message: string): never {
  throw new AdapterInstallError(code, message);
}

/** 受管适配器的安装根目录 */
export function adapterInstallRoot(
  platform: Platform,
  nocturneHome: string,
  recipeName: string,
): string {
  return platform.paths.join(nocturneHome, "acp-adapters", recipeName);
}

export function adapterInstallDir(
  platform: Platform,
  nocturneHome: string,
  recipeName: string,
  adapterVersion: string,
): string {
  return platform.paths.join(
    adapterInstallRoot(platform, nocturneHome, recipeName),
    adapterVersion,
  );
}

/** 适配器 ACP 入口文件的绝对路径（安装目录内的固定布局） */
export function adapterEntryPath(
  platform: Platform,
  installDir: string,
  recipe: ExternalAgentAdapterRecipe,
): string {
  return platform.paths.join(
    installDir,
    "node_modules",
    ...recipe.adapterPackage.split("/"),
    ...recipe.adapterEntry.split("/"),
  );
}

/**
 * 确保受管适配器就绪：已完整安装的目标版本直接复用（无网络）；
 * 否则按清单下载、校验并重装。返回是否使用了网络。
 */
export async function ensureAdapterInstalled(
  platform: Platform,
  input: { nocturneHome: string; recipe: ExternalAgentAdapterRecipe },
  options?: ManagedInstallOptions,
): Promise<{ dir: string; usedNetwork: boolean }> {
  const { recipe } = input;
  const manifest = options?.manifest ?? adapterManifest(recipe.adapterPackage);
  if (manifest === undefined) {
    fail(
      "adapter_manifest_mismatch",
      `没有随版本固定的 ${recipe.adapterPackage} 闭包清单（装配缺陷）`,
    );
  }
  if (manifest.adapter.package !== recipe.adapterPackage) {
    fail(
      "adapter_manifest_mismatch",
      `受管清单属于 ${manifest.adapter.package}，与配方 ${recipe.adapterPackage} 不符`,
    );
  }
  if (manifest.adapter.version !== recipe.adapterVersion) {
    fail(
      "adapter_manifest_mismatch",
      `受管清单版本 ${manifest.adapter.version} 与配方固定版本 ${recipe.adapterVersion} 不一致`,
    );
  }
  const dir = adapterInstallDir(platform, input.nocturneHome, recipe.name, recipe.adapterVersion);
  const marker = platform.paths.join(dir, COMPLETE_MARKER);
  if (await platform.fs.exists(marker)) {
    // 已完成的安装直接复用；入口文件缺失（目录被手工破坏）时重装
    if (await platform.fs.exists(adapterEntryPath(platform, dir, recipe))) {
      return { dir, usedNetwork: false };
    }
  }
  await installAdapter(platform, { ...input, dir, manifest }, options);
  return { dir, usedNetwork: true };
}

async function installAdapter(
  platform: Platform,
  input: {
    nocturneHome: string;
    recipe: ExternalAgentAdapterRecipe;
    dir: string;
    manifest: AdapterManifest;
  },
  options?: ManagedInstallOptions,
): Promise<void> {
  const fetcher = options?.fetcher ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const concurrency = options?.concurrency ?? 6;
  const { dir, manifest } = input;
  // 失败或版本不符的旧目录整体作废重来；失败不留半成品
  if (await platform.fs.exists(dir)) {
    await platform.fs.rm(dir, { recursive: true, force: true });
  }
  const errors: string[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < manifest.packages.length) {
      const entry = manifest.packages[next++];
      if (entry === undefined) break;
      try {
        const tgz = await download(entry, fetcher, timeoutMs);
        await extractTgz(platform, dir, entry.path, tgz);
      } catch (e) {
        errors.push(`${entry.path}: ${e instanceof Error ? e.message : String(e)}`);
        // 单个包失败即整体失败：目录不完整不可用
        next = manifest.packages.length;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (errors.length > 0) {
    await platform.fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    fail("adapter_install_failed", `适配器下载或安装失败（${errors[0] ?? "未知错误"}）`);
  }
  // 完整性收尾：入口文件必须存在，然后落完成标记
  const entryPath = adapterEntryPath(platform, dir, input.recipe);
  if (!(await platform.fs.exists(entryPath))) {
    await platform.fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    fail("adapter_install_failed", "适配器安装不完整：缺少入口文件");
  }
  await platform.fs.writeFile(
    platform.paths.join(dir, COMPLETE_MARKER),
    JSON.stringify({
      adapterVersion: input.recipe.adapterVersion,
      installedAt: new Date().toISOString(),
    }),
  );
}

async function download(
  entry: AdapterManifestEntry,
  fetcher: typeof fetch,
  timeoutMs: number,
): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetcher(entry.url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    fail(
      "adapter_download_failed",
      `下载 ${entry.path} 失败（${e instanceof Error ? e.message : String(e)}）`,
    );
  }
  if (!response.ok) {
    fail("adapter_download_failed", `下载 ${entry.path} 失败（HTTP ${response.status}）`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  // 清单只接受 sha512（npm integrity 的现行算法）
  if (!entry.integrity.startsWith("sha512-")) {
    fail("adapter_integrity_failed", `${entry.path} 的完整性算法不受支持`);
  }
  const digest = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (digest !== entry.integrity) {
    fail("adapter_integrity_failed", `${entry.path} 完整性校验失败，未安装`);
  }
  return bytes;
}

/**
 * 解包 npm tarball（gzip + ustar，entry 均在 package/ 前缀下）到
 * <dir>/<entryPath>/。只接受普通文件与目录；拒绝路径穿越与链接类条目。
 * 全量落在内存（单包 < 10 MB，闭包总量约 50 MB 内）——适配器是用户显式启用的
 * 一次性动作，峰值占用可接受。
 */
async function extractTgz(
  platform: Platform,
  dir: string,
  entryPath: string,
  tgz: Uint8Array,
): Promise<void> {
  let tar: Uint8Array;
  try {
    tar = gunzipSync(tgz);
  } catch {
    fail("adapter_install_failed", `${entryPath} 不是有效的 gzip 包`);
  }
  const target = platform.paths.join(dir, entryPath);
  const writes: Promise<void>[] = [];
  let longName: string | undefined;
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    const name = readString(header, 0, 100);
    if (name === "" && longName === undefined) break;
    const type = String.fromCharCode(header[156] ?? 0);
    const size = parseInt(readString(header, 124, 12).trim() || "0", 8);
    if (!Number.isFinite(size)) fail("adapter_install_failed", `${entryPath} 包含损坏的 tar 头`);
    const bodyStart = offset + 512;
    const bodyEnd = bodyStart + size;
    if (bodyEnd > tar.length) fail("adapter_install_failed", `${entryPath} 的 tar 内容不完整`);
    if (type === "L") {
      // GNU longname：下一个 header 使用这里的长名
      longName = readString(tar.subarray(bodyStart, bodyEnd), 0, size).replace(/\0+$/, "");
    } else {
      // ustar prefix 字段（155 字节，偏移 345）+ name
      const prefix = readString(header, 345, 155);
      const base = longName ?? (prefix !== "" ? `${prefix}/${name}` : name);
      longName = undefined;
      if (!base.startsWith("package/") && base !== "package") {
        fail("adapter_install_failed", `${entryPath} 包含 package/ 之外的路径 ${base}`);
      }
      const relative = base === "package" ? "" : base.slice("package/".length);
      if (relative.split("/").some((part) => part === "" || part === "." || part === "..")) {
        fail("adapter_install_failed", `${entryPath} 包含非法路径 ${base}`);
      }
      if (type === "0" || type === "\0") {
        const filePath = platform.paths.join(target, ...relative.split("/"));
        const bytes = tar.slice(bodyStart, bodyEnd);
        writes.push(writeFileDeep(platform, filePath, bytes));
      } else if (type === "5") {
        // 目录条目：写文件时 mkdir 已覆盖，忽略
      } else {
        fail("adapter_install_failed", `${entryPath} 包含不支持的路径类型（type=${type} ${base}）`);
      }
    }
    offset = bodyStart + Math.ceil(size / 512) * 512;
  }
  await Promise.all(writes);
}

async function writeFileDeep(
  platform: Platform,
  filePath: string,
  bytes: Uint8Array,
): Promise<void> {
  // Platform.fs 的 writeFile 不保证父目录存在，逐段 mkdir
  const parent = platform.paths.dirname(filePath);
  await mkdirDeep(platform, parent);
  await platform.fs.writeFile(filePath, bytes);
}

async function mkdirDeep(platform: Platform, dir: string): Promise<void> {
  if (await platform.fs.exists(dir)) return;
  const parent = platform.paths.dirname(dir);
  if (parent !== dir) await mkdirDeep(platform, parent);
  await platform.fs.mkdir(dir).catch(() => undefined);
}

function readString(bytes: Uint8Array, offset: number, length: number): string {
  const slice = bytes.subarray(offset, offset + length);
  let end = slice.indexOf(0);
  if (end < 0) end = slice.length;
  return new TextDecoder().decode(slice.subarray(0, end));
}
