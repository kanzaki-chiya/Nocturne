#!/usr/bin/env node
/**
 * 把 apps/browser-host 构建到桌面端随包资源（Windows 打包和开发都从这里取原件）。
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { run } from "./lib/proc.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const HOST_EXE = "nocturne-browser-host.exe";

export function hostArtifact(repoRoot, env = process.env) {
  const target = env.CARGO_TARGET_DIR
    ? isAbsolute(env.CARGO_TARGET_DIR)
      ? env.CARGO_TARGET_DIR
      : resolve(repoRoot, env.CARGO_TARGET_DIR)
    : join(repoRoot, "apps", "browser-host", "target");
  return join(target, "release", HOST_EXE);
}

export function hostResource(repoRoot) {
  return join(repoRoot, "apps", "desktop", "src-tauri", "resources", "browser-host", HOST_EXE);
}

function main() {
  if (process.platform !== "win32") {
    console.log("本机程序仅随 Windows 桌面端打包");
    return;
  }
  run(
    "cargo",
    [
      "build",
      "--release",
      "--locked",
      "--manifest-path",
      join(root, "apps", "browser-host", "Cargo.toml"),
    ],
    { cwd: root },
  );
  const artifact = hostArtifact(root);
  if (!existsSync(artifact)) throw new Error(`找不到刚构建的本机程序 ${artifact}`);
  const destination = hostResource(root);
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(artifact, destination);
  console.log(`本机程序已写入 ${destination}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
