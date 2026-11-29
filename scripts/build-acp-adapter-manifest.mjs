/**
 * 生成受管 ACP 适配器的安装闭包清单（ADR-0130 §3；ADR-0132 起支持全部适配器型配方）。
 *
 * 用法：
 *   node scripts/build-acp-adapter-manifest.mjs [recipe] [adapterVersion]
 *   node scripts/build-acp-adapter-manifest.mjs --all
 *
 * recipe 是 EXTERNAL_AGENT_RECIPES 中 kind:"adapter" 的配方名（claude-code / codex / pi）。
 * 缺省或 --all 时为全部适配器型配方重新生成；adapterVersion 缺省取配方表固定版本。
 *
 * 在临时目录用 npm 安装生产闭包（--omit=dev），从生成的 package-lock.json
 * 提取每个包的 tarball URL 与 integrity（SHA-512），写出
 * packages/acp/src/adapter-manifest-<recipe>.json。运行时的受管安装器只按
 * 清单下载、校验并解包，不做任何版本求解——版本与完整性全部随 Nocturne 版本固定。
 *
 * 排除项：lock 中 optional 的包（各 CLI 运行时的平台原生二进制，如 claude-agent-sdk
 * 的 claude 二进制、@openai/codex 的 codex 二进制，每个几十到几百 MB）。受管安装
 * 始终用用户本机已安装的 CLI（CLAUDE_CODE_EXECUTABLE / CODEX_PATH / PATH），
 * 不需要随适配器再带一份运行时。
 *
 * 升级适配器版本时同步更新 packages/core/src/protocol/external-agents.ts 的
 * EXTERNAL_AGENT_RECIPES.adapterVersion（有测试锁住两者一致）。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// 从配方表源码提取适配器型配方（name → adapterPackage/adapterVersion）。
// 表是静态字面量，用正则按配方块解析，避免 import TS 源码。
const recipesSrc = readFileSync(
  join(root, "packages/core/src/protocol/external-agents.ts"),
  "utf8",
);
function adapterRecipes() {
  const recipes = [];
  for (const match of recipesSrc.matchAll(
    /kind:\s*"adapter",[\s\S]*?name:\s*"([a-z0-9-]+)",[\s\S]*?adapterPackage:\s*"([^"]+)",[\s\S]*?adapterVersion:\s*"([^"]+)"/g,
  )) {
    recipes.push({ name: match[1], adapterPackage: match[2], adapterVersion: match[3] });
  }
  return recipes;
}

function buildManifest(adapterPackage, version, seedLock) {
  const work = mkdtempSync(join(tmpdir(), "acp-adapter-manifest-"));
  try {
    writeFileSync(
      join(work, "package.json"),
      JSON.stringify({
        name: "manifest-build",
        version: "0.0.0",
        dependencies: { [adapterPackage]: version },
      }),
    );
    if (seedLock !== undefined) {
      // 复现性（ADR-0132 §清单）：以 repo 内固化的完整 package-lock 快照作种子。
      // npm install 尊重锁内版本——同一适配器版本重跑产出逐字节一致的清单，
      // 传递依赖不会因 registry 上新版发布而漂移。种子每次运行后更新为
      // npm 实际写出的 lock（自我稳定）；升级适配器版本时锁内不一致条目由
      // npm 自动重解（这正是升级路径想要的刷新）。
      const seed = JSON.parse(JSON.stringify(seedLock));
      seed.name = "manifest-build";
      seed.version = "0.0.0";
      seed.packages[""] = {
        name: "manifest-build",
        version: "0.0.0",
        dependencies: { [adapterPackage]: version },
      };
      writeFileSync(join(work, "package-lock.json"), JSON.stringify(seed, null, 2));
    }
    execFileSync(
      process.platform === "win32" ? "npm.cmd" : "npm",
      [
        "install",
        `${adapterPackage}@${version}`,
        "--omit=dev",
        "--no-audit",
        "--no-fund",
        "--loglevel=error",
      ],
      // Windows 下 npm 是 .cmd shim，execFile 无法直接启动；参数全为本脚本控制的常量。
      { cwd: work, stdio: "inherit", shell: process.platform === "win32" },
    );
    const lock = JSON.parse(readFileSync(join(work, "package-lock.json"), "utf8"));
    const packages = [];
    for (const [key, entry] of Object.entries(lock.packages)) {
      if (key === "") continue;
      if (!key.startsWith("node_modules/")) {
        throw new Error(`意外的 lock 路径：${key}`);
      }
      if (entry.link === true) {
        throw new Error(`闭包中出现 link 条目：${key}，受管安装不支持`);
      }
      if (entry.optional === true) continue;
      if (typeof entry.resolved !== "string" || typeof entry.integrity !== "string") {
        throw new Error(`lock 条目缺少 resolved/integrity：${key}`);
      }
      if (typeof entry.version !== "string") {
        throw new Error(`lock 条目缺少 version：${key}`);
      }
      packages.push({
        path: key,
        version: entry.version,
        url: entry.resolved,
        integrity: entry.integrity,
      });
    }
    packages.sort((a, b) => (a.path < b.path ? -1 : 1));
    const closureVersion = lock.packages[`node_modules/${adapterPackage}`]?.version;
    if (closureVersion !== version) {
      throw new Error(`lock 中适配器版本 ${closureVersion ?? "?"} 与目标 ${version} 不一致`);
    }
    return {
      manifest: { version: 1, adapter: { package: adapterPackage, version }, packages },
      lock,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const recipes = adapterRecipes();
if (recipes.length === 0) {
  console.error("无法从 EXTERNAL_AGENT_RECIPES 读取任何适配器型配方");
  process.exit(1);
}

const arg = process.argv[2];
const targets =
  arg === undefined || arg === "--all" ? recipes : recipes.filter((recipe) => recipe.name === arg);
if (targets.length === 0) {
  console.error(
    `未知适配器型配方 ${arg}；可选：${recipes.map((recipe) => recipe.name).join(" / ")}`,
  );
  process.exit(1);
}

let failed = false;
for (const recipe of targets) {
  const pinned = recipe.adapterVersion;
  // 单配方模式允许显式传版本升级；--all 恒用配方表固定版本。
  const version = arg !== undefined && arg !== "--all" ? (process.argv[3] ?? pinned) : pinned;
  if (version !== pinned) {
    console.warn(
      `! ${recipe.name} 清单版本 ${version} 与配方表固定版本 ${pinned} 不一致，记得同步更新`,
    );
  }
  try {
    const out = join(root, "packages/acp/src", `adapter-manifest-${recipe.name}.json`);
    const seedPath = join(root, "packages/acp/src", `adapter-lock-${recipe.name}.json`);
    // 显式升级版本时不喂旧锁——传递依赖也应随之重解
    let seedLock;
    if (version === pinned && existsSync(seedPath)) {
      try {
        seedLock = JSON.parse(readFileSync(seedPath, "utf8"));
      } catch {
        seedLock = undefined;
      }
    }
    const { manifest, lock } = buildManifest(recipe.adapterPackage, version, seedLock);
    writeFileSync(seedPath, `${JSON.stringify(lock, null, 2)}\n`);
    const before = existsSync(out) ? readFileSync(out, "utf8") : undefined;
    const after = `${JSON.stringify(manifest, null, 2)}\n`;
    if (before === after) {
      console.log(
        `${recipe.name}：清单无变化（${manifest.packages.length} 个包，适配器 ${version}）`,
      );
      continue;
    }
    writeFileSync(out, after);
    console.log(`已写出 ${out}：${manifest.packages.length} 个包，适配器 ${version}`);
  } catch (error) {
    failed = true;
    console.error(`${recipe.name} 清单生成失败：${error instanceof Error ? error.message : error}`);
  }
}
if (failed) process.exit(1);
