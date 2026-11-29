/**
 * 受管适配器安装器与一次性启用准备的离线测试（ADR-0130 §3）。
 * 网络用注入 fetcher 从 fixtures/adapter-tarballs 读真实 tarball 替代；
 * 覆盖完整性校验、tar 解包、复用/重装、失败清理与 CLI 发现，不做任何外部请求。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createPlatform,
  EXTERNAL_AGENT_RECIPES,
  externalAgentRecipe,
  type Platform,
} from "@nocturne/core";

import {
  adapterEntryPath,
  adapterInstallDir,
  adapterManifest,
  ensureAdapterInstalled,
  type AdapterManifest,
} from "../src/managed-install.js";
import { createManagedPreparer, discoverRecipeCli } from "../src/prepare-managed.js";

const fixtureDir = fileURLToPath(new URL("./fixtures/adapter-tarballs", import.meta.url));
const claudeRecipe = externalAgentRecipe("claude-code");
if (claudeRecipe === undefined) throw new Error("缺少 claude-code 配方");
if (claudeRecipe.kind !== "adapter") throw new Error("claude-code 必须是适配器型配方");
const recipe = claudeRecipe;
const manifest = adapterManifest(recipe.adapterPackage);
if (manifest === undefined) throw new Error("缺少 claude-code 清单");
/**
 * 离线测试用清单（download-fixture-tarballs.mjs 生成）：专有包 claude-agent-sdk
 * 不入库——它的条目被替换为合成占位 tarball（同名同版本 package.json + 空入口），
 * 完整性对应占位内容；安装器把它们当作不透明字节处理，布局与完整性链路不变。
 * 其余 106 个包为真实 tarball。
 */
const fixtureManifest = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("./fixtures/adapter-manifest-fixture.json", import.meta.url)),
    "utf8",
  ),
) as AdapterManifest;

let root: string;
let home: string;
const platform: Platform = createPlatform();

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "nctrn-acp-install-"));
  home = path.join(root, "nocturne-home");
  await fs.mkdir(home, { recursive: true });
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

/**
 * 隔离的环境读取（注入给 discover/prepare 的 env 钩子）：PATH 只含给定目录，
 * APPDATA/LOCALAPPDATA 指向本测试的空目录，避免命中维护者机器上的真实安装。
 */
function isolatedEnv(dirs: string[]): (name: string) => string | undefined {
  return (name) => {
    const key = name.toUpperCase();
    if (key === "PATH") return dirs.join(path.delimiter);
    if (key === "APPDATA" || key === "LOCALAPPDATA") return path.join(root, "empty-appdata");
    return undefined;
  };
}

/**
 * 写入一套假 Claude CLI：与真实 npm 布局一致——claude.cmd shim 经 %* 转发到
 * 一个 node 脚本（Windows 原生 .exe 无法伪造 PE，node 脚本承担同等的可执行体）。
 */
async function writeFakeClaude(): Promise<{ npmDir: string; shim: string }> {
  const npmDir = path.join(root, "npm-global");
  await fs.mkdir(npmDir, { recursive: true });
  const script = path.join(npmDir, "fake-claude-cli.js");
  await fs.writeFile(
    script,
    'if (process.argv[2] === "--version") console.log("2.1.332 (Claude Code)");\n',
  );
  const shim = path.join(npmDir, "claude.cmd");
  await fs.writeFile(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  return { npmDir, shim };
}

/** 离线 fetcher：按下载脚本的路径哈希从夹具目录取字节；校验 URL 与清单一致。 */
function fixtureFetcher(entries = fixtureManifest.packages): typeof fetch {
  const byUrl = new Map(entries.map((entry) => [entry.url, entry]));
  return (async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    const entry = byUrl.get(url);
    if (entry === undefined) {
      return new Response("not found", { status: 404 });
    }
    const file = path.join(
      fixtureDir,
      `${createHash("sha256").update(entry.path).digest("hex").slice(0, 16)}.tgz`,
    );
    const bytes = await fs.readFile(file);
    return new Response(new Uint8Array(bytes), { status: 200 });
  }) as typeof fetch;
}

/** 离线安装选项：夹具清单 + 夹具 fetcher（生产路径由实机验证覆盖） */
function offlineInstallOptions(fetcher = fixtureFetcher()) {
  return { fetcher, manifest: fixtureManifest };
}

describe("清单与配方的一致性（ADR-0130/ADR-0132 版本固定）", () => {
  it("EXTERNAL_AGENT_RECIPES.adapterVersion 与闭包清单固定版本一致", () => {
    expect(recipe.adapterVersion).toBe(manifest.adapter.version);
    expect(recipe.adapterPackage).toBe(manifest.adapter.package);
  });

  it("每个适配器型配方的固定版本与随版本清单一一对应，闭包不含平台原生二进制", () => {
    const adapterRecipes = EXTERNAL_AGENT_RECIPES.filter((item) => item.kind === "adapter");
    // ADR-0132 首批：claude-code / codex / pi 三个适配器型配方都有清单
    expect(adapterRecipes.map((item) => item.name)).toEqual(["claude-code", "codex", "pi"]);
    for (const item of adapterRecipes) {
      const entry = adapterManifest(item.adapterPackage);
      expect(entry, `缺少 ${item.name} 的清单`).toBeDefined();
      expect(entry?.adapter.version).toBe(item.adapterVersion);
      expect(entry?.adapter.package).toBe(item.adapterPackage);
      expect(entry?.packages.length).toBeGreaterThan(0);
      // 闭包不得包含 CLI 运行时的平台原生二进制（任何时候都不随适配器分发）
      const native = (entry?.packages ?? []).filter((pkg) =>
        /@(anthropic-ai|openai)\/(claude-agent-sdk|codex)-(win32|darwin|linux|windows)/.test(
          pkg.path,
        ),
      );
      expect(native).toEqual([]);
    }
  });

  it("原生配方按配方表声明 ACP 参数，adapterManifest 对未知包名返回 undefined", () => {
    const natives = EXTERNAL_AGENT_RECIPES.filter((item) => item.kind === "native");
    expect(natives.map((item) => item.name)).toEqual(["opencode", "omp", "antigravity"]);
    for (const item of natives) {
      expect(item.args).toEqual(["acp"]);
    }
    expect(adapterManifest("definitely-not-a-package")).toBeUndefined();
  });
});

describe("ensureAdapterInstalled", () => {
  it("离线夹具完整安装：node_modules 布局、入口文件与完成标记", async () => {
    const { dir, usedNetwork } = await ensureAdapterInstalled(
      platform,
      { nocturneHome: home, recipe },
      offlineInstallOptions(),
    );
    expect(usedNetwork).toBe(true);
    expect(dir).toBe(adapterInstallDir(platform, home, recipe.name, recipe.adapterVersion));
    await expect(fs.stat(path.join(dir, ".install-complete"))).resolves.toBeTruthy();
    await expect(fs.stat(adapterEntryPath(platform, dir, recipe))).resolves.toBeTruthy();
    // 嵌套 node_modules 布局必须与 npm 产物一致（lock 键即目标路径）
    await expect(
      fs.stat(path.join(dir, "node_modules", "zod", "package.json")),
    ).resolves.toBeTruthy();
    const zod = JSON.parse(
      await fs.readFile(path.join(dir, "node_modules", "zod", "package.json"), "utf8"),
    ) as { version?: string };
    expect(zod.version).toBe(
      manifest.packages.find((entry) => entry.path === "node_modules/zod")?.version,
    );
    // 适配器本体的 ACP 入口与其关键依赖都在
    await expect(
      fs.stat(path.join(dir, "node_modules", "@anthropic-ai", "claude-agent-sdk", "package.json")),
    ).resolves.toBeTruthy();
    // 原生平台二进制不进闭包
    await expect(
      fs.stat(path.join(dir, "node_modules", "@anthropic-ai", "claude-agent-sdk-win32-x64")),
    ).rejects.toThrow();
  }, 120_000);

  it("已完整安装时复用且不请求网络", async () => {
    await ensureAdapterInstalled(platform, { nocturneHome: home, recipe }, offlineInstallOptions());
    const forbidden = (() => {
      throw new Error("复用安装时不允许任何网络请求");
    }) as typeof fetch;
    const again = await ensureAdapterInstalled(
      platform,
      { nocturneHome: home, recipe },
      { ...offlineInstallOptions(), fetcher: forbidden },
    );
    expect(again.usedNetwork).toBe(false);
  }, 120_000);

  it("缺完成标记的半成品目录整体重装", async () => {
    const dir = adapterInstallDir(platform, home, recipe.name, recipe.adapterVersion);
    await fs.mkdir(path.join(dir, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(dir, "node_modules", "leftover.txt"), "partial");
    const result = await ensureAdapterInstalled(
      platform,
      { nocturneHome: home, recipe },
      offlineInstallOptions(),
    );
    expect(result.usedNetwork).toBe(true);
    await expect(fs.stat(path.join(dir, "node_modules", "leftover.txt"))).rejects.toThrow();
    await expect(fs.stat(path.join(dir, ".install-complete"))).resolves.toBeTruthy();
  }, 120_000);

  it("HTTP 失败时整体失败且不留半成品", async () => {
    const broken = (async () => new Response("upstream gone", { status: 502 })) as typeof fetch;
    await expect(
      ensureAdapterInstalled(
        platform,
        { nocturneHome: home, recipe },
        {
          ...offlineInstallOptions(),
          fetcher: broken,
        },
      ),
    ).rejects.toMatchObject({ code: "adapter_install_failed" });
    const dir = adapterInstallDir(platform, home, recipe.name, recipe.adapterVersion);
    await expect(fs.stat(dir)).rejects.toThrow();
  }, 60_000);

  it("清单完整性被篡改时拒绝安装", async () => {
    const entry = manifest.packages.find((item) => item.path === "node_modules/zod");
    if (entry === undefined) throw new Error("清单缺少 zod");
    // 只坏 zod 一个包：其余包仍可命中夹具
    const tampered = (async (input: Parameters<typeof fetch>[0]) => {
      if (String(input) === entry.url) {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }
      return fixtureFetcher()(input, {});
    }) as typeof fetch;
    await expect(
      ensureAdapterInstalled(
        platform,
        { nocturneHome: home, recipe },
        {
          ...offlineInstallOptions(),
          fetcher: tampered,
        },
      ),
    ).rejects.toMatchObject({ code: "adapter_install_failed" });
  }, 120_000);
});

describe("discoverRecipeCli", () => {
  it("PATH 中的 shim 发现并验证 --version", async () => {
    if (process.platform !== "win32") return;
    const { npmDir, shim } = await writeFakeClaude();
    const env = isolatedEnv([npmDir]);
    const found = await discoverRecipeCli(platform, recipe, { env });
    expect(found).toBeDefined();
    expect(found?.executable.replaceAll("/", "\\").toLowerCase()).toBe(shim.toLowerCase());
    expect(found?.version).toContain("2.1.332");
  });

  it("npm shim 旁挂原生 claude.exe 时优先用原生二进制", async () => {
    if (process.platform !== "win32") return;
    const { npmDir } = await writeFakeClaude();
    // 旁挂的原生二进制用一份真实 PE（node.exe 改名）：文本文件在 Windows 上不可执行。
    // node --version 输出 v24.x（内容不同），解析路径只需验证「命中的是原生路径」。
    const nativeDir = path.join(npmDir, "node_modules", "@anthropic-ai", "claude-code", "bin");
    await fs.mkdir(nativeDir, { recursive: true });
    const nativeExe = path.join(nativeDir, "claude.exe");
    await fs.copyFile(process.execPath, nativeExe);
    const env = isolatedEnv([npmDir]);
    const found = await discoverRecipeCli(platform, recipe, { env });
    expect(found?.executable.toLowerCase()).toBe(nativeExe.toLowerCase());
  });

  it("PATH 与常见位置都没有候选时返回 undefined", async () => {
    const env = isolatedEnv([]);
    const found = await discoverRecipeCli(platform, recipe, {
      extraDirs: [path.join(root, "also-empty")],
      env,
    });
    expect(found).toBeUndefined();
  });

  it("shim 存在但 --version 失败时不算发现", async () => {
    if (process.platform !== "win32") return;
    const npmDir = path.join(root, "npm-global");
    await fs.mkdir(npmDir, { recursive: true });
    const script = path.join(npmDir, "broken-cli.js");
    await fs.writeFile(script, "process.exit(1);\n");
    await fs.writeFile(
      path.join(npmDir, "claude.cmd"),
      `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`,
    );
    const env = isolatedEnv([npmDir]);
    const found = await discoverRecipeCli(platform, recipe, { env });
    expect(found).toBeUndefined();
  });
});

describe("createManagedPreparer", () => {
  it("未发现 CLI 时报 cli_not_found，且不触碰网络", async () => {
    const env = isolatedEnv([]);
    const forbidden = (() => {
      throw new Error("CLI 缺失时不允许任何网络请求");
    }) as typeof fetch;
    const preparer = createManagedPreparer(platform, {
      fetcher: forbidden,
      nodeExecutable: process.execPath,
      env,
    });
    await expect(preparer.prepare(recipe, { nocturneHome: home })).rejects.toMatchObject({
      code: "cli_not_found",
    });
  });

  it("端到端准备：返回 node + 适配器入口 + CLI 环境", async () => {
    if (process.platform !== "win32") return;
    const { npmDir, shim } = await writeFakeClaude();
    const env = isolatedEnv([npmDir]);
    const preparer = createManagedPreparer(platform, {
      ...offlineInstallOptions(),
      fetcher: fixtureFetcher(),
      nodeExecutable: process.execPath,
      env,
    });
    const prepared = await preparer.prepare(recipe, { nocturneHome: home });
    expect(prepared.command).toBe(process.execPath);
    expect(prepared.args).toHaveLength(1);
    const entry = prepared.args[0];
    expect(String(entry).replaceAll("/", "\\").toLowerCase()).toContain("claude-agent-acp");
    await expect(fs.stat(String(entry))).resolves.toBeTruthy();
    expect(prepared.env?.CLAUDE_CODE_EXECUTABLE?.replaceAll("/", "\\").toLowerCase()).toBe(
      shim.toLowerCase(),
    );
    expect(prepared.adapterVersion).toBe(recipe.adapterVersion);
    expect(prepared.usedNetwork).toBe(true);
    // 第二次准备复用安装，无网络
    const forbidden = (() => {
      throw new Error("复用时不得请求网络");
    }) as typeof fetch;
    const second = await createManagedPreparer(platform, {
      fetcher: forbidden,
      nodeExecutable: process.execPath,
      env,
    }).prepare(recipe, { nocturneHome: home });
    expect(second.usedNetwork).toBe(false);
  }, 180_000);
});

/** 写入任意名字的假 CLI（.cmd shim → node 脚本，输出给定版本行） */
async function writeFakeCli(binary: string, versionLine: string): Promise<string> {
  const dir = path.join(root, `cli-${binary}`);
  await fs.mkdir(dir, { recursive: true });
  const script = path.join(dir, `fake-${binary}-cli.js`);
  await fs.writeFile(
    script,
    `if (process.argv[2] === "--version") console.log(${JSON.stringify(versionLine)});\n`,
  );
  await fs.writeFile(
    path.join(dir, `${binary}.cmd`),
    `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`,
  );
  return dir;
}

/** 按名字取配方并保证存在（缺了直接让测试失败得明明白白） */
function requireRecipe(name: string) {
  const recipe = EXTERNAL_AGENT_RECIPES.find((item) => item.name === name);
  if (recipe === undefined) throw new Error(`配方表缺少 ${name}`);
  return recipe;
}

describe("discoverRecipeCli：通用安装位置（ADR-0132）", () => {
  it("cliExtraDirs 的 ${LOCALAPPDATA} 模板在发现时展开并命中 agy", async () => {
    if (process.platform !== "win32") return;
    const agyRecipe = requireRecipe("antigravity");
    expect(agyRecipe?.cliExtraDirs).toEqual(["${LOCALAPPDATA}/agy/bin"]);
    // 伪造官方安装位置 %LOCALAPPDATA%\agy\bin\agy.cmd（写入被隔离的 LOCALAPPDATA 根）
    const appData = path.join(root, "empty-appdata");
    const binDir = path.join(appData, "agy", "bin");
    await fs.mkdir(binDir, { recursive: true });
    const script = path.join(binDir, "fake-agy.js");
    await fs.writeFile(script, 'if (process.argv[2] === "--version") console.log("agy 1.5.18");\n');
    await fs.writeFile(
      path.join(binDir, "agy.cmd"),
      `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`,
    );
    // PATH 完全为空：只能靠 cliExtraDirs 命中（通用 ~/.local/bin 里没有 agy）
    const env = isolatedEnv([]);
    const found = await discoverRecipeCli(platform, agyRecipe, { env });
    expect(found?.executable.replaceAll("/", "\\").toLowerCase()).toContain("agy.cmd");
    expect(found?.version).toContain("1.5.18");
  });

  it("PATH 优先于 cliExtraDirs：同一二进制两个位置时取 PATH 命中", async () => {
    if (process.platform !== "win32") return;
    const agyRecipe = requireRecipe("antigravity");
    const pathDir = await writeFakeCli("agy", "agy 9.9.9-path");
    // 隔离 LOCALAPPDATA 里也放一份（不同版本输出），PATH 命中应先返回
    const appData = path.join(root, "empty-appdata");
    const binDir = path.join(appData, "agy", "bin");
    await fs.mkdir(binDir, { recursive: true });
    const script = path.join(binDir, "fake-agy.js");
    await fs.writeFile(
      script,
      'if (process.argv[2] === "--version") console.log("agy 0.0.0-localappdata");\n',
    );
    await fs.writeFile(
      path.join(binDir, "agy.cmd"),
      `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`,
    );
    const env = isolatedEnv([pathDir]);
    const found = await discoverRecipeCli(platform, agyRecipe, { env });
    expect(found?.version).toContain("9.9.9-path");
  });

  it("opencode 的 npm shim 旁挂原生二进制时优先解析（cliNativePaths）", async () => {
    if (process.platform !== "win32") return;
    const opencodeRecipe = requireRecipe("opencode");
    const npmDir = await writeFakeCli("opencode", "1.19.4");
    // node_modules/opencode-ai/bin/opencode.exe（配方声明的原生路径，扩展名按平台补全）
    const nativeDir = path.join(npmDir, "node_modules", "opencode-ai", "bin");
    await fs.mkdir(nativeDir, { recursive: true });
    const nativeExe = path.join(nativeDir, "opencode.exe");
    await fs.copyFile(process.execPath, nativeExe);
    const env = isolatedEnv([npmDir]);
    const found = await discoverRecipeCli(platform, opencodeRecipe, { env });
    expect(found?.executable.toLowerCase()).toBe(nativeExe.toLowerCase());
  });
});

describe("createManagedPreparer：原生配方与 pi 的 PATH 前置（ADR-0132）", () => {
  it("原生配方 omp：直接用 CLI 做 agent，无网络、无 adapterVersion", async () => {
    if (process.platform !== "win32") return;
    const ompRecipe = requireRecipe("omp");
    const dir = await writeFakeCli("omp", "omp 18.6.0");
    const env = isolatedEnv([dir]);
    const forbidden = (() => {
      throw new Error("原生配方不允许任何网络请求");
    }) as typeof fetch;
    const preparer = createManagedPreparer(platform, {
      fetcher: forbidden,
      nodeExecutable: process.execPath,
      env,
    });
    const prepared = await preparer.prepare(ompRecipe, { nocturneHome: home });
    expect(prepared.command.replaceAll("/", "\\").toLowerCase()).toContain("omp.cmd");
    expect(prepared.args).toEqual(["acp"]);
    expect(prepared.adapterVersion).toBeUndefined();
    expect(prepared.usedNetwork).toBe(false);
    // 不创建任何适配器安装目录
    await expect(fs.stat(path.join(home, "acp-adapters"))).rejects.toThrow();
  });

  it("pi 配方：CLI 目录前置进适配器进程 PATH，pi 可执行体按 PATH 可解析", async () => {
    if (process.platform !== "win32") return;
    const piRecipe = EXTERNAL_AGENT_RECIPES.find((item) => item.name === "pi");
    expect(piRecipe?.kind).toBe("adapter");
    if (piRecipe?.kind !== "adapter") throw new Error("unreachable");
    expect(piRecipe.prependCliDirToPath).toBe(true);
    expect(piRecipe.cliExecutableEnv).toBeUndefined();
    const dir = await writeFakeCli("pi", "1.7.0");
    const env = isolatedEnv([dir]);
    // 夹具清单只含 pi-acp 一个合成包（测试合成 tarball：布局与完整性链路一致）
    const fixture = await writePiFixtureManifest();
    const preparer = createManagedPreparer(platform, {
      fetcher: fixture.fetcher,
      manifest: fixture.manifest,
      nodeExecutable: process.execPath,
      env,
    });
    const prepared = await preparer.prepare(piRecipe, { nocturneHome: home });
    expect(prepared.command).toBe(process.execPath);
    const pathValue = prepared.env?.PATH ?? "";
    const first = pathValue.split(path.delimiter)[0] ?? "";
    expect(first.replaceAll("/", "\\").toLowerCase()).toBe(dir.toLowerCase());
    expect(pathValue).toContain(path.delimiter + dir); // 原 PATH 保留在后
    expect(prepared.adapterVersion).toBe("0.0.35");
    expect(prepared.usedNetwork).toBe(true);
    // 入口布局与清单路径一致
    await expect(fs.stat(String(prepared.args[0]))).resolves.toBeTruthy();
  }, 120_000);
});

/** pi-acp 合成夹具：在测试临时目录现做一个小 tarball 与配套清单（不入库、不触网） */
async function writePiFixtureManifest(): Promise<{
  manifest: AdapterManifest;
  fetcher: typeof fetch;
}> {
  const piRecipe = requireRecipe("pi");
  if (piRecipe.kind !== "adapter") throw new Error("pi 必须是适配器型配方");
  const { gzipSync } = await import("node:zlib");
  // 最小可启动布局：package.json + dist/index.js（入口路径与配方 adapterEntry 一致）
  const pkgJson = Buffer.from(
    JSON.stringify({ name: "pi-acp", version: piRecipe.adapterVersion, type: "module" }),
    "utf8",
  );
  const entry = Buffer.from("// fixture entry\nexport {};\n", "utf8");
  const files = [
    { name: "package/package.json", body: pkgJson },
    { name: "package/dist/index.js", body: entry },
  ];
  const blocks: Buffer[] = [];
  for (const file of files) {
    const header = Buffer.alloc(512);
    header.write(file.name, 0, Math.min(file.name.length, 100), "utf8");
    header.write("0000644\0", 100, 8, "latin1");
    header.write("0000000\0" + "0000000\0", 108, 16, "latin1");
    header.write(file.body.length.toString(8).padStart(11, "0") + "\0", 124, 12, "latin1");
    header.write("00000000000\0", 136, 12, "latin1");
    header.write("        ", 148, 8, "latin1");
    header.write("0", 156, 1, "latin1");
    header.write("ustar\0" + "00", 257, 8, "latin1");
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "latin1");
    blocks.push(header, file.body);
    const pad = (512 - (file.body.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(1024));
  const tgz = gzipSync(Buffer.concat(blocks));
  const url = `https://registry.npmjs.org/pi-acp/-/pi-acp-${piRecipe.adapterVersion}.tgz`;
  const integrity = `sha512-${createHash("sha512").update(tgz).digest("base64")}`;
  const manifest: AdapterManifest = {
    version: 1,
    adapter: { package: "pi-acp", version: piRecipe.adapterVersion },
    packages: [{ path: "node_modules/pi-acp", version: piRecipe.adapterVersion, url, integrity }],
  };
  const bytes = new Uint8Array(tgz);
  const fetcher = (async (input: Parameters<typeof fetch>[0]) => {
    if (String(input) !== url) return new Response("not found", { status: 404 });
    return new Response(bytes, { status: 200 });
  }) as typeof fetch;
  return { manifest, fetcher };
}
