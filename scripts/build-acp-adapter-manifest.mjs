/**
 * 生成 Claude Code ACP 适配器的受管安装闭包清单（ADR-0130 §3）。
 *
 * 用法：node scripts/build-acp-adapter-manifest.mjs [adapterVersion]
 *
 * 在临时目录用 npm 安装生产闭包（--omit=dev），从生成的 package-lock.json
 * 提取每个包的 tarball URL 与 integrity（SHA-512），写出
 * packages/acp/src/adapter-manifest-claude-code.json。运行时的受管安装器只按
 * 清单下载、校验并解包，不做任何版本求解——版本与完整性全部随 Nocturne 版本固定。
 *
 * 排除项：lock 中 optional 的包（claude-agent-sdk 的各平台原生 claude 二进制，
 * 每个约 400 MB）。受管安装始终用 CLAUDE_CODE_EXECUTABLE 指向用户本机已安装的
 * CLI，不需要随适配器再带一份运行时。
 *
 * 升级适配器版本时同步更新 packages/core/src/protocol/external-agents.ts 的
 * EXTERNAL_AGENT_RECIPES.adapterVersion（有测试锁住两者一致）。
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const adapterPackage = "@agentclientprotocol/claude-agent-acp";

// 与 EXTERNAL_AGENT_RECIPES.adapterVersion 保持一致的固定版本；
// 显式传参升级时脚本会提示同步修改配方表。
const recipesSrc = readFileSync(
  join(root, "packages/core/src/protocol/external-agents.ts"),
  "utf8",
);
const pinned = recipesSrc.match(/adapterVersion: "([^"]+)"/)?.[1];
const version = process.argv[2] ?? pinned;
if (version === undefined) {
  console.error("无法从 EXTERNAL_AGENT_RECIPES 读取固定版本，也未提供版本参数");
  process.exit(1);
}
if (process.argv[2] !== undefined && process.argv[2] !== pinned) {
  console.warn(`! 清单版本 ${version} 与配方表固定版本 ${pinned ?? "?"} 不一致，记得同步更新`);
}

const work = mkdtempSync(join(tmpdir(), "acp-adapter-manifest-"));
try {
  writeFileSync(
    join(work, "package.json"),
    JSON.stringify({ name: "manifest-build", version: "0.0.0" }),
  );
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
  const manifest = {
    version: 1,
    adapter: { package: adapterPackage, version },
    packages,
  };
  const out = join(root, "packages/acp/src/adapter-manifest-claude-code.json");
  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`已写出 ${out}：${packages.length} 个包，适配器 ${version}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
