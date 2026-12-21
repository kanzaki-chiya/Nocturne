import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { cleanupTmp, connectMany, until } from "./harness.js";
afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTmp();
});
it("仅本机列出并导入，手机收到 sessionsChanged 且两个方法都被拒绝", async () => {
  const h = await connectMany();
  const remote = await h.add();
  try {
    vi.stubEnv("CLAUDE_CONFIG_DIR", h.ws);
    const dir = join(h.ws, "projects", "fixture");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "id.jsonl"),
      JSON.stringify({
        type: "user",
        uuid: "u",
        parentUuid: null,
        cwd: h.ws,
        timestamp: "2025-01-01T00:00:00Z",
        message: { content: "水彩" },
      }) + "\n",
    );
    const changed = vi.fn();
    remote.client.onNotification("runtime.sessionsChanged", changed);
    expect(await h.client.runtime.listImportableSessions("claude-code")).toMatchObject([
      { id: "id" },
    ]);
    await expect(remote.client.runtime.listImportableSessions("claude-code")).rejects.toMatchObject(
      { code: "remote_not_allowed" },
    );
    await expect(remote.client.runtime.importSession("claude-code", "id")).rejects.toMatchObject({
      code: "remote_not_allowed",
    });
    const result = await h.client.runtime.importSession("claude-code", "id");
    await until(() => changed.mock.calls.length > 0, "导入通知");
    expect(await remote.client.runtime.listSessions()).toContainEqual(
      expect.objectContaining({ id: result.sessionId, firstText: "水彩" }),
    );
  } finally {
    await h.client.shutdown();
    await Promise.all([h.served, remote.served]);
  }
});
