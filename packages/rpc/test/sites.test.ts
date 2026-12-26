import { readFile } from "node:fs/promises";
import path from "node:path";

import type { SitesDescription } from "@nocturne/rpc/client";
import { AGENT_READONLY_METHODS, AGENT_RUN_METHODS, REMOTE_METHODS } from "@nocturne/rpc/server";
import { afterEach, expect, it } from "vitest";

import { cleanupTmp, connectManyWithConfig } from "./harness.js";

afterEach(cleanupTmp);

const methods = ["sites.describe", "sites.setPermission"] as const;

it("查看、设置和移除网站规则，写进用户配置并通知本机连接", async () => {
  const h = await connectManyWithConfig();
  const remote = await h.add("remote");
  const seen: SitesDescription[] = [];
  const leaked: SitesDescription[] = [];
  h.client.onNotification("sites.changed", (value) => seen.push(value));
  remote.client.onNotification("sites.changed", (value) => leaked.push(value));
  const saved = async () => {
    const raw = await readFile(path.join(h.home, "config.json"), "utf8");
    return (JSON.parse(raw) as { permissions: { rules: unknown } }).permissions.rules;
  };

  expect(await h.client.call("sites.describe", {})).toEqual({ rules: [] });
  await h.client.call("sites.setPermission", { site: "GitHub.com", action: "allow" });
  const all = await h.client.call("sites.setPermission", { site: "*", action: "deny" });
  // 其他网站在前，具体网站才能覆盖它
  const rules = [
    { kind: "site", pattern: "*", action: "deny" },
    { kind: "site", pattern: "github.com", action: "allow" },
  ];
  expect(all).toEqual({ rules });
  expect(await saved()).toEqual(rules);
  expect(await h.client.call("sites.setPermission", { site: "github.com", action: null })).toEqual({
    rules: rules.slice(0, 1),
  });
  await remote.client.runtime.listSessions();
  expect(seen).toHaveLength(3);
  expect(seen.at(-1)).toEqual({ rules: rules.slice(0, 1) });
  expect(leaked).toEqual([]);

  for (const site of ["https://github.com/a", "a b", ""])
    await expect(
      h.client.call("sites.setPermission", { site, action: "allow" }),
    ).rejects.toMatchObject({
      code: "invalid_params",
    });
  expect(await saved()).toEqual(rules.slice(0, 1));

  // 配置重载后换了存储对象，通知照常
  await h.client.runtime.reloadConfig();
  await h.client.call("sites.setPermission", { site: "a.test", action: "ask" });
  expect(seen).toHaveLength(4);
  await h.client.shutdown();
  await Promise.all([h.served, remote.served]);
});

it("只服务本机：远程和外部 agent 都不能看也不能改", async () => {
  for (const method of methods) {
    expect(REMOTE_METHODS as readonly string[]).not.toContain(method);
    expect(AGENT_READONLY_METHODS as readonly string[]).not.toContain(method);
    expect(AGENT_RUN_METHODS as readonly string[]).not.toContain(method);
  }
  const h = await connectManyWithConfig();
  const remote = await h.add("remote");
  await expect(remote.client.call("sites.describe", {})).rejects.toMatchObject({
    code: "remote_not_allowed",
  });
  await expect(
    remote.client.call("sites.setPermission", { site: "a.test", action: "allow" }),
  ).rejects.toMatchObject({ code: "remote_not_allowed" });
  expect(await h.client.call("sites.describe", {})).toEqual({ rules: [] });
  await h.client.shutdown();
  await Promise.all([h.served, remote.served]);
});

it("client.sites 封装 describe、setPermission 和 onChanged", async () => {
  const h = await connectManyWithConfig();
  const seen: SitesDescription[] = [];
  const stop = h.client.sites.onChanged((next) => seen.push(next));
  expect(await h.client.sites.describe()).toEqual({ rules: [] });
  const afterAdd = await h.client.sites.setPermission({ site: "notion.so", action: "ask" });
  expect(afterAdd).toEqual({ rules: [{ kind: "site", pattern: "notion.so", action: "ask" }] });
  expect(seen.at(-1)).toEqual(afterAdd);
  stop();
  await h.client.shutdown();
  await h.served;
});
