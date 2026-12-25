import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createPlatform } from "../platform/index.js";
import { loadConfig } from "./load.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

it("网站规则写用户层，与软件规则互不影响，可列举、移除并通知", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "nocturne-site-rules-"));
  roots.push(home);
  const file = path.join(home, "config.json");
  await fs.writeFile(
    file,
    JSON.stringify({
      custom: { preserved: true },
      permissions: {
        rules: [
          { kind: "shell", pattern: "git status", action: "allow" },
          { kind: "app", pattern: "excel.exe", action: "allow" },
          { kind: "site", pattern: "GitHub.com", action: "deny" },
        ],
      },
    }),
  );
  const load = () => loadConfig(createPlatform(), { nocturneHome: home, env: () => undefined });
  const config = await load();
  const store = config.sitePermissions;
  if (store === undefined) throw new Error("缺少网站规则存储");
  const changed = vi.fn();
  store.subscribe(changed);
  await store.set("github.com", "allow");
  await store.set("*", "ask");
  await config.appPermissions?.set("notepad.exe", "deny");
  expect(changed).toHaveBeenCalledTimes(2);
  const raw = JSON.parse(await fs.readFile(file, "utf8")) as {
    permissions: { rules: unknown[] };
  };
  expect(raw).toMatchObject({ custom: { preserved: true } });
  expect(raw.permissions.rules).toHaveLength(5);

  const fresh = (await load()).sitePermissions;
  expect(fresh?.list()).toEqual([
    { kind: "site", pattern: "*", action: "ask" },
    { kind: "site", pattern: "github.com", action: "allow" },
  ]);
  await fresh?.set("GITHUB.com", undefined);
  expect(fresh?.list()).toHaveLength(1);
  await expect(store.set("github.com/path", "allow")).rejects.toThrow("无效的网站主机名");
});
