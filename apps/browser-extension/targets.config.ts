// 一份源码生成三个目录：两个商店包和开发版（ADR-0155 第 2、9 节）。
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type UserConfig } from "tsdown";

export type Target = "chrome" | "edge" | "dev";

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const json = (relative: string) =>
  JSON.parse(readFileSync(path(relative), "utf8")) as Record<string, string>;

export const HOST_NAME = "io.github.kanzaki_chiya.nocturne";

export function manifest(target: Target): Record<string, unknown> {
  const { version, description } = json("./package.json");
  const icons = { "32": "icon-32.png", "128": "icon-128.png" };
  return {
    manifest_version: 3,
    name: "Nocturne",
    description,
    version,
    minimum_chrome_version: "120",
    // 开发版用固定公钥得到固定的扩展 ID；商店包的 ID 由商店分配
    ...(target === "dev" ? { key: json("./dev-key.json").publicKey } : {}),
    icons,
    action: { default_icon: icons },
    background: { service_worker: "background.js", type: "module" },
    permissions: [
      "debugger",
      "tabs",
      "tabGroups",
      "nativeMessaging",
      "alarms",
      "storage",
      "favicon",
      "webNavigation",
    ],
  };
}

export function build(target: Target): UserConfig {
  const out = path(`./dist/${target}`);
  return {
    entry: { background: "src/background.ts" },
    format: "esm",
    platform: "browser",
    target: "chrome120",
    outDir: out,
    clean: true,
    // 提交商店的代码不压缩、不混淆
    minify: false,
    sourcemap: false,
    dts: false,
    define: { __HOST_NAME__: JSON.stringify(target === "dev" ? `${HOST_NAME}.dev` : HOST_NAME) },
    outExtensions: () => ({ js: ".js" }),
    onSuccess: () => {
      mkdirSync(out, { recursive: true });
      writeFileSync(`${out}/manifest.json`, `${JSON.stringify(manifest(target), null, 2)}\n`);
      const icons = "../desktop/src-tauri/icons";
      copyFileSync(path(`${icons}/32x32.png`), `${out}/icon-32.png`);
      copyFileSync(path(`${icons}/128x128.png`), `${out}/icon-128.png`);
    },
  };
}
