import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { hostArtifact, hostResource } from "../build-browser-host.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const config = JSON.parse(
  readFileSync(join(root, "apps/desktop/src-tauri/tauri.conf.json"), "utf8"),
);
const mac = JSON.parse(
  readFileSync(join(root, "apps/desktop/src-tauri/tauri.macos.conf.json"), "utf8"),
);

it("resolves the host artifact under a custom Cargo target directory and the packaged resource", () => {
  // 用本机的绝对路径：C:/ 只在 Windows 上算绝对路径
  const repo = resolve("repo");
  const target = resolve("build-target");
  expect(hostArtifact(repo, {})).toBe(
    join(repo, "apps", "browser-host", "target", "release", "nocturne-browser-host.exe"),
  );
  expect(hostArtifact(repo, { CARGO_TARGET_DIR: target })).toBe(
    join(target, "release", "nocturne-browser-host.exe"),
  );
  expect(hostArtifact(repo, { CARGO_TARGET_DIR: "relative-target" })).toBe(
    join(repo, "relative-target", "release", "nocturne-browser-host.exe"),
  );
  expect(hostResource(repo)).toBe(
    join(
      repo,
      "apps",
      "desktop",
      "src-tauri",
      "resources",
      "browser-host",
      "nocturne-browser-host.exe",
    ),
  );
});

it("ships the host on Windows, excludes it on macOS and cleans registrations on uninstall", () => {
  expect(config.bundle.resources["resources/browser-host/nocturne-browser-host.exe"]).toBe(
    "browser-host/nocturne-browser-host.exe",
  );
  expect(mac.bundle.resources["resources/browser-host/nocturne-browser-host.exe"]).toBeNull();
  expect(config.bundle.windows.nsis.installerHooks).toBe("installer-hooks.nsh");
  const hooks = readFileSync(join(root, "apps/desktop/src-tauri/installer-hooks.nsh"), "utf8");
  for (const key of [
    "Software\\Google\\Chrome\\NativeMessagingHosts\\io.github.kanzaki_chiya.nocturne",
    "Software\\Microsoft\\Edge\\NativeMessagingHosts\\io.github.kanzaki_chiya.nocturne",
  ])
    expect(hooks).toContain(key);
  expect(hooks).toContain("!macro NSIS_HOOK_PREUNINSTALL");
  expect(hooks).not.toContain("nocturne.dev");
  expect(hooks).not.toContain("user-browser-dev");
  expect(hooks).toContain("!macroend");
});
