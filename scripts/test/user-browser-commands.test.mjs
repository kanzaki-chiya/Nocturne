import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../", import.meta.url));
const commands = [
  "user_browser_status",
  "user_browser_consent",
  "user_browser_set_enabled",
  "user_browser_site_icon",
  "user_browser_open_url",
];

it("用户浏览器的 Tauri 命令同时登记在生成器和主窗口能力清单", () => {
  const build = readFileSync(join(root, "apps/desktop/src-tauri/build.rs"), "utf8");
  const capability = JSON.parse(
    readFileSync(join(root, "apps/desktop/src-tauri/capabilities/main.json"), "utf8"),
  );
  const lib = readFileSync(join(root, "apps/desktop/src-tauri/src/lib.rs"), "utf8");
  for (const command of commands) {
    expect(build).toContain('"' + command + '"');
    expect(lib).toContain("user_browser::commands::" + command);
    expect(capability.permissions).toContain("allow-" + command.replaceAll("_", "-"));
  }
  expect(capability.webviews).toContain("main");
});
