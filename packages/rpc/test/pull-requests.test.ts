/** 会话概览的 PR（ADR-0154）：三个方法只服务本机连接，参数在到达 Core 前校验。 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { AGENT_READONLY_METHODS, AGENT_RUN_METHODS, REMOTE_METHODS } from "@nocturne/rpc/server";
import { cleanupTmp, connectMany, MODEL } from "./harness.js";

afterEach(cleanupTmp);

const METHODS = [
  "runtime.sessionPullRequests",
  "runtime.removeSessionPullRequest",
  "runtime.setSessionPullRequestAutoArchive",
] as const;
const URL_1 = "https://github.com/acme/app/pull/1";

it("只有本机连接能调用，远程调用被拒且不改动旁路文件", async () => {
  for (const method of METHODS) {
    expect(REMOTE_METHODS as readonly string[]).not.toContain(method);
    expect(AGENT_READONLY_METHODS as readonly string[]).not.toContain(method);
    expect(AGENT_RUN_METHODS as readonly string[]).not.toContain(method);
  }
  const h = await connectMany();
  const remote = await h.add();
  try {
    const { session } = await h.client.runtime.createSession({ model: MODEL });
    const file = path.join(h.sessionsDir, `${session.id}.pulls.json`);
    const params = { sessionId: session.id, url: URL_1, enabled: true };
    for (const method of METHODS) {
      await expect(remote.client.call(method, params as never)).rejects.toMatchObject({
        code: "remote_not_allowed",
      });
    }
    expect(existsSync(file)).toBe(false);

    // 测试目录不是 Git 仓库、名下也没有 PR，因此不会运行 gh
    expect(await h.client.runtime.sessionPullRequests({ sessionId: session.id })).toEqual({
      items: [],
      autoArchive: false,
    });
    expect(
      await h.client.runtime.sessionPullRequests({ sessionId: session.id, afterTurn: true }),
    ).toEqual({ items: [], autoArchive: false });
    writeFileSync(file, JSON.stringify({ pulls: [URL_1] }));
    expect(
      await h.client.runtime.setSessionPullRequestAutoArchive({
        sessionId: session.id,
        enabled: true,
      }),
    ).toEqual({ items: [], autoArchive: true });
    expect(
      await h.client.runtime.removeSessionPullRequest({ sessionId: session.id, url: URL_1 }),
    ).toEqual({ items: [], autoArchive: false });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      pulls: [],
      removed: [URL_1],
      autoArchive: false,
    });
  } finally {
    await h.client.shutdown();
    await Promise.all([h.served, remote.served]);
  }
});

it("参数不对时报错，不建旁路文件", async () => {
  const h = await connectMany();
  try {
    const { session } = await h.client.runtime.createSession({ model: MODEL });
    const sessionId = session.id;
    for (const [method, params] of [
      ["runtime.sessionPullRequests", { sessionId: 4 }],
      ["runtime.sessionPullRequests", { sessionId, afterTurn: "yes" }],
      ["runtime.removeSessionPullRequest", { sessionId }],
      ["runtime.setSessionPullRequestAutoArchive", { sessionId, enabled: "true" }],
      ["runtime.setSessionPullRequestAutoArchive", { sessionId }],
    ] as const) {
      await expect(h.client.call(method, params as never)).rejects.toMatchObject({
        rpcCode: -32602,
      });
    }
    await expect(
      h.client.runtime.removeSessionPullRequest({ sessionId, url: "https://example.com/1" }),
    ).rejects.toMatchObject({ code: "invalid_command" });
    expect(existsSync(path.join(h.sessionsDir, `${sessionId}.pulls.json`))).toBe(false);
  } finally {
    await h.client.shutdown();
    await h.served;
  }
});
