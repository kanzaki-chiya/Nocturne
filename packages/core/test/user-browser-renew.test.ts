import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRuntime, type McpOpenScope, type McpSession } from "../src/index.js";
import { FakeProvider } from "../src/provider/index.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("用户浏览器轮次恢复", () => {
  it("用户输入和自动唤醒传给 MCP 的新输入标记不同", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "nct-browser-renew-"));
    roots.push(root);
    const sessionsDir = path.join(root, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const script = `setTimeout(() => {}, 800)`;
    const command = `${process.platform === "win32" ? "& " : ""}"${process.execPath}" -e "${script}"`;
    let calls = 0;
    const provider = new FakeProvider({
      handler: async () => {
        calls += 1;
        return calls === 1
          ? [
              {
                type: "tool_call",
                toolCallId: "bg",
                name: "shell",
                input: { command, background: true, name: "slow" },
              },
              { type: "finish", reason: "tool_calls" },
            ]
          : [
              { type: "text_delta", text: "done" },
              { type: "finish", reason: "stop" },
            ];
      },
    });
    const renewals: (boolean | undefined)[] = [];
    const session: McpSession = {
      startup: async () => undefined,
      prepareTurn: async (_signal, options) => {
        renewals.push(options?.renewBrowser);
      },
      prepareExternalTurn: async (_signal, options) => {
        renewals.push(options?.renewBrowser);
      },
      tools: () => [],
      status: () => [],
      applyPendingTools: () => ({ add: [], remove: [] }),
      reconcile: async () => undefined,
      close: async () => undefined,
    };
    const runtime = await createRuntime({
      cwd: root,
      workspaceRoot: root,
      sessionsDir,
      providers: [provider],
      shell: { background: true },
      permissions: { autoApproveAsk: true },
      mcp: {
        probe: async () => ({ ok: true, durationMs: 0, tools: [] }),
        open: async (_scope: McpOpenScope) => session,
      },
    });
    const created = await runtime.createSession({ model: "fake/fake-1" });
    try {
      expect(await created.submit({ text: "开始" })).toBe("done");
      expect(renewals).toEqual([true]);
      await vi.waitFor(() => expect(renewals).toHaveLength(2), { timeout: 5000 });
      expect(renewals).toEqual([true, false]);
      expect(await created.submit({ text: "下一条" })).toBe("done");
      expect(renewals).toEqual([true, false, true]);
    } finally {
      await created.close();
      await runtime.close();
    }
  }, 20000);
});
