import { afterEach, expect, it, vi } from "vitest";
import { createLoginLifecycle } from "@nocturne/core";
import { cleanupTmp, connectWithConfig, until } from "./harness.js";
afterEach(cleanupTmp);

it.each([false, true])("MCP 登录通知必须跟在响应后，不携带秘密；取消=%s", async (cancel) => {
  const h = await connectWithConfig();
  try {
    const rt = h.runtimes[0];
    if (!rt) throw new Error("missing runtime");
    const life = createLoginLifecycle();
    const secret = "fixture-private-account";
    vi.spyOn(rt, "startMcpLogin").mockImplementation(async () => {
      if (!cancel) await life.run(async () => ({ providerId: secret }));
      return {
        authorizeUrl: "http://localhost/authorize",
        expiresAt: life.expiresAt,
        manualInput: "none",
        submitManual: async () => undefined,
        cancel: life.cancel,
        completion: life.completion,
      };
    });
    const start = await h.client.call("mcp.startLogin", { id: "one" });
    if (cancel) await h.client.call("mcp.cancelLogin", { loginId: start.loginId });
    await until(() => h.wire.some((l) => l.includes("mcp.loginCompleted")));
    const response = h.wire.findIndex((l) => l.includes(start.loginId));
    const done = h.wire.findIndex((l) => l.includes("mcp.loginCompleted"));
    expect(done).toBeGreaterThan(response);
    expect(JSON.parse(h.wire[done] ?? "{}").params).toMatchObject(
      cancel ? { error: { code: "cancelled" } } : { loginId: start.loginId },
    );
    expect(JSON.stringify([h.wire, h.diagnostics]).includes(secret)).toBe(false);
  } finally {
    await h.client.shutdown();
    await h.served;
  }
});

it("mcp 五个方法往返、字段错误与凭据不进入响应", async () => {
  const h = await connectWithConfig({
    mcp: {
      probe: async (scope) => {
        expect(await scope.credentials?.get("mcp/fake/TEST_TOKEN")).toBe("test-token-123");
        return { ok: true, durationMs: 1, tools: [{ name: "echo" }], stderrTail: [] };
      },
      open: async () => ({
        startup: async () => undefined,
        tools: () => [],
        status: () => [],
        reconcile: async () => undefined,
        applyPendingTools: () => ({ add: [], remove: [] }),
        close: async () => undefined,
      }),
    },
  });
  try {
    expect(await h.client.runtime.describeMcpServers()).toMatchObject({ servers: [] });
    const server = await h.client.runtime.saveMcpServer({
      mode: "create",
      id: "fake",
      config: { command: "node", env: { TEST_TOKEN: { stored: true } } },
      secrets: { TEST_TOKEN: "test-token-123" },
    });
    expect(server).toMatchObject({
      id: "fake",
      origin: "app",
      editable: true,
      env: [{ name: "TEST_TOKEN", kind: "stored", stored: "set" }],
    });
    expect(h.wire.join()).not.toContain("test-token-123");
    await expect(
      h.client.runtime.saveMcpServer({ mode: "create", id: "FAKE", config: { command: "node" } }),
    ).rejects.toMatchObject({ rpcCode: -32005, field: "id" });
    await h.client.runtime.setMcpServerEnabled({ id: "fake", enabled: false });
    expect((await h.client.runtime.describeMcpServers()).servers[0]?.enabled).toBe(false);
    expect(await h.client.runtime.probeMcpServer({ id: "fake" })).toMatchObject({
      ok: true,
      tools: [{ name: "echo" }],
    });
    await expect(h.client.runtime.probeMcpServer({ id: "missing" })).rejects.toMatchObject({
      rpcCode: -32005,
      field: "id",
    });
    expect(h.wire.join()).not.toContain("test-token-123");
    await h.client.runtime.deleteMcpServer({ id: "fake" });
    expect((await h.client.runtime.describeMcpServers()).servers).toEqual([]);
    expect(await h.credentials.get("mcp/fake/TEST_TOKEN")).toBeUndefined();
  } finally {
    await h.client.shutdown();
    await h.served;
  }
});
