#!/usr/bin/env node
/**
 * 把 apps/cli 打成单个 ESM 文件 nctrn.mjs，并在同目录输出自包含的
 * image-worker.mjs、code-worker.mjs 与 wasm/*.wasm。默认输出到
 * apps/desktop/src-tauri/resources/，供桌面版 release 构建作为后台进程脚本
 * （不打包 Node 本体）；`--out-dir <dir>` 可指定别的输出目录（npm 包组装复用同一份产物）。
 *
 * 所有运行时依赖（含 workspace 包和 npm 依赖，以及 @nocturne/tui 的动态
 * import）全部内联；产物自包含，可在没有 node_modules 的目录里直接
 * `node nctrn.mjs` 运行。脚本可重复执行，输出覆盖写。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "tsdown";
import { copyImageWasmToDir } from "./lib/image-wasm.mjs";
import { copyOpenArtifactRuntimeToDir } from "./lib/open-artifact-runtime.mjs";
import { copyBuiltinPluginsDir } from "./lib/plugins.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliDir = join(root, "apps", "cli");
const coreDir = join(root, "packages", "core");
const openArtifactDir = join(root, "packages", "open-artifact");

const outDirIndex = process.argv.indexOf("--out-dir");
const targetDir =
  outDirIndex >= 0
    ? resolve(process.argv[outDirIndex + 1] ?? "")
    : join(root, "apps", "desktop", "src-tauri", "resources");
if (outDirIndex >= 0 && process.argv[outDirIndex + 1] === undefined) {
  console.error("用法: node scripts/bundle-nctrn.mjs [--out-dir <目录>] [--plugins-dir <目录>]");
  process.exit(1);
}
const pluginsDirIndex = process.argv.indexOf("--plugins-dir");
if (pluginsDirIndex >= 0 && process.argv[pluginsDirIndex + 1] === undefined) {
  console.error("用法: node scripts/bundle-nctrn.mjs [--out-dir <目录>] [--plugins-dir <目录>]");
  process.exit(1);
}
const pluginsSrcDir =
  pluginsDirIndex >= 0 ? resolve(process.argv[pluginsDirIndex + 1]) : join(root, "plugins");
const outFile = join(targetDir, "nctrn.mjs");
const workerOutFile = join(targetDir, "image-worker.mjs");
const codeWorkerOutFile = join(targetDir, "code-worker.mjs");

/**
 * 运行时走不到、但静态打包必须能解析的可选依赖：
 * - react-devtools-core：ink 的可选 peer dep，只有 DEV=true 才探测；
 * - bufferutil / utf-8-validate：ws 的 try/catch 可选加速包
 *   （ws 只有 ink devtools 路径会触达）。
 * 解析成空模块即可；WS_NO_* define 同时让 ws 的 require 分支被 DCE 掉。
 */
const stubOptionalDeps = {
  name: "nocturne-stub-optional-deps",
  resolveId(id) {
    if (id === "react-devtools-core" || id === "bufferutil" || id === "utf-8-validate") {
      return `\0stub:${id}`;
    }
    return null;
  },
  load(id) {
    if (id.startsWith("\0stub:")) return "export default {};";
    return null;
  },
};

const outDir = mkdtempSync(join(tmpdir(), "nctrn-bundle-"));
try {
  await build({
    cwd: cliDir,
    config: false,
    name: "nctrn-bundle",
    entry: { nctrn: "src/main.ts" },
    format: "esm",
    platform: "node",
    target: "node24",
    outDir,
    sourcemap: false,
    dts: false,
    clean: true,
    hash: false,
    deps: { alwaysBundle: () => true },
    define: {
      "process.env.WS_NO_BUFFER_UTIL": JSON.stringify("1"),
      "process.env.WS_NO_UTF_8_VALIDATE": JSON.stringify("1"),
    },
    plugins: [stubOptionalDeps],
    outExtensions: () => ({ js: ".mjs" }),
    outputOptions: { codeSplitting: false },
    logLevel: "warn",
  });

  await build({
    cwd: coreDir,
    config: false,
    name: "nctrn-image-worker",
    entry: { "image-worker": "src/tools/image-worker.ts" },
    format: "esm",
    platform: "node",
    target: "node24",
    outDir,
    sourcemap: false,
    dts: false,
    clean: false,
    hash: false,
    deps: { alwaysBundle: () => true },
    outExtensions: () => ({ js: ".mjs" }),
    outputOptions: { codeSplitting: false },
    logLevel: "warn",
  });

  // ADR-0137 §5：Code Mode 的 QuickJS worker，wasm 内嵌，单独一个文件
  await build({
    cwd: coreDir,
    config: false,
    name: "nctrn-code-worker",
    entry: { "code-worker": "src/tools/code-worker.ts" },
    format: "esm",
    platform: "node",
    target: "node24",
    outDir,
    sourcemap: false,
    dts: false,
    clean: false,
    hash: false,
    deps: { alwaysBundle: () => true },
    outExtensions: () => ({ js: ".mjs" }),
    outputOptions: { codeSplitting: false },
    logLevel: "warn",
  });

  const built = join(outDir, "nctrn.mjs");
  // 保留 bin 入口语义：确保首行是 shebang（构建器可能剥离）
  const code = readFileSync(built, "utf8");
  const withShebang = code.startsWith("#!") ? code : `#!/usr/bin/env node\n${code}`;

  mkdirSync(targetDir, { recursive: true });
  writeFileSync(outFile, withShebang);
  writeFileSync(workerOutFile, readFileSync(join(outDir, "image-worker.mjs")));
  writeFileSync(codeWorkerOutFile, readFileSync(join(outDir, "code-worker.mjs")));
  copyImageWasmToDir(join(coreDir, "package.json"), join(targetDir, "wasm"));
  // Tauri bundle.resources 要求 resources/plugins/ 存在，源目录缺失时建空目录
  copyBuiltinPluginsDir(pluginsSrcDir, join(targetDir, "plugins"), { ensureDestDir: true });
  // ADR-0125：桌面随包交付匹配固定版的 @open-artifact/cli 运行时与上游 LICENSE/NOTICE
  copyOpenArtifactRuntimeToDir(
    join(openArtifactDir, "package.json"),
    join(targetDir, "open-artifact-runtime"),
  );
  const mib = (statSync(outFile).size / 1024 / 1024).toFixed(2);
  console.log(`nctrn.mjs: ${outFile} (${mib} MiB)`);
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
