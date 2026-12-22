import { mkdtempSync, cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect, afterEach } from "vitest";
import { createPlatform } from "../src/index.js";
import { resolvePlugins, setPluginEnabled } from "../src/plugins/index.js";
const root = mkdtempSync(join(tmpdir(), "builtin-plugins-"));
const platform = createPlatform();
const options = {
  builtinPluginsDir: join(root, "bundled"),
  nocturneHome: join(root, "nct"),
  codexHome: join(root, "codex"),
  claudeHome: join(root, "claude"),
};
const builtinClients = ["gmail", "calendar"].map((id) => ({
  name: "google-" + id,
  server: "google_" + id,
  url: "https://" + id + "mcp.googleapis.com/mcp/v1",
  consent: id === "gmail" ? ("mail" as const) : ("calendar" as const),
}));
for (const { name } of builtinClients)
  cpSync(
    join(import.meta.dirname, "../../../plugins-src/manifests", name),
    join(options.builtinPluginsDir, name),
    { recursive: true },
  );
afterEach(() => rmSync(options.nocturneHome, { recursive: true, force: true }));
import { afterAll } from "vitest";
afterAll(() => rmSync(root, { recursive: true, force: true }));
it("缺少内置客户端时跳过两个插件", async () => {
  const res = await resolvePlugins(platform, options);
  expect(res.plugins).toEqual([]);
  expect(res.mcpServers).toEqual([]);
  expect(res.warnings).toEqual([]);
});
it("只有发行目录能绑定内置能力，默认打开，关停后可重新发现", async () => {
  const opts = { ...options, builtinClients };
  const enabled = await resolvePlugins(platform, opts);
  expect(enabled.plugins.map((p) => p.state)).toEqual(["on", "on"]);
  for (const item of builtinClients)
    expect(enabled.mcpServers.find((s) => s.id === item.server)?.entry.builtinClient).toBe(item);
  const id = "nocturne:google-gmail@builtin";
  await setPluginEnabled(platform, { ...opts, id, enabled: false });
  expect((await resolvePlugins(platform, opts)).mcpServers.map((s) => s.id)).toEqual([
    "google_calendar",
  ]);
  await setPluginEnabled(platform, { ...opts, id, enabled: true });
  expect((await resolvePlugins(platform, opts)).mcpServers).toHaveLength(2);
});
it.each(["local", "market"])("完整复制到 %s 同名同地址仍为普通 HTTP 插件", async (marketplace) => {
  const name = "google-gmail",
    id = "nocturne:" + name + "@" + marketplace;
  cpSync(
    join(options.builtinPluginsDir, name),
    join(options.nocturneHome, "plugins/installed", marketplace, name, "1.0.0"),
    { recursive: true },
  );
  const opts = { ...options, builtinClients, builtinPluginsDir: undefined };
  await setPluginEnabled(platform, { ...opts, id, enabled: true });
  const res = await resolvePlugins(platform, opts);
  expect(res.mcpServers).toHaveLength(1);
  expect(res.mcpServers[0]?.entry.url).toBe(builtinClients[0]?.url);
  expect(res.mcpServers[0]?.entry.builtinClient).toBeUndefined();
  expect(res.plugins[0]?.mcpServers[0]?.consent).toBeUndefined();
});
