import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRuntime,
  type McpOpenScope,
  type McpSession,
  type RuntimeSession,
} from "../src/index.js";
import { FakeProvider, type FakeScript } from "../src/provider/index.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const reply = (text: string): FakeScript => [
  { type: "text_delta", text },
  { type: "finish", reason: "stop" },
];

/** renewals：每次准备 MCP 时收到的新输入标记；"now" 是不经准备、当场换新的一次 */
async function setup(handler: () => Promise<FakeScript> | FakeScript) {
  const root = mkdtempSync(path.join(tmpdir(), "nct-browser-renew-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = path.join(root, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const renewals: (boolean | "now" | undefined)[] = [];
  const mcp: McpSession = {
    startup: async () => undefined,
    prepareTurn: async (_signal, options) => {
      renewals.push(options?.renewBrowser);
    },
    prepareExternalTurn: async (_signal, options) => {
      renewals.push(options?.renewBrowser);
    },
    renewBrowser: () => {
      renewals.push("now");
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
    providers: [new FakeProvider({ handler: async () => handler() })],
    shell: { background: true },
    permissions: { autoApproveAsk: true },
    mcp: {
      probe: async () => ({ ok: true, durationMs: 0, tools: [] }),
      open: async (_scope: McpOpenScope) => mcp,
    },
  });
  cleanups.push(() => runtime.close());
  const session = await runtime.createSession({ model: "fake/fake-1" });
  cleanups.push(() => session.close());
  return { session, renewals };
}

const modeMessages = (session: RuntimeSession) =>
  session
    .durableEvents()
    .flatMap((event) =>
      event.type === "message.user" && event.payload.workMode?.source !== undefined
        ? [event.payload]
        : [],
    );

/** 目标连续三次自动核对都没有调用工具，停在受阻 */
async function blockedGoal(
  handler: () => Promise<FakeScript> | FakeScript = () => reply("还在做"),
) {
  const f = await setup(handler);
  expect(await f.session.submit({ text: "收尾", workMode: "goal" })).toBe("done");
  expect(f.session.state().goal?.status).toBe("blocked");
  return f;
}

describe("用户浏览器轮次恢复", () => {
  it("用户输入和自动唤醒传给 MCP 的新输入标记不同", async () => {
    const script = `setTimeout(() => {}, 800)`;
    const command = `${process.platform === "win32" ? "& " : ""}"${process.execPath}" -e "${script}"`;
    let calls = 0;
    const { session, renewals } = await setup(() =>
      ++calls === 1
        ? [
            {
              type: "tool_call",
              toolCallId: "bg",
              name: "shell",
              input: { command, background: true, name: "slow" },
            },
            { type: "finish", reason: "tool_calls" },
          ]
        : reply("done"),
    );
    expect(await session.submit({ text: "开始" })).toBe("done");
    expect(renewals).toEqual([true]);
    await vi.waitFor(() => expect(renewals).toHaveLength(2), { timeout: 5000 });
    expect(renewals).toEqual([true, false]);
    // 续期标记在轮次开头就送出，自动唤醒的那轮还没收尾
    await vi.waitFor(() => expect(session.isIdle()).toBe(true), { timeout: 5_000, interval: 10 });
    expect(await session.submit({ text: "下一条" })).toBe("done");
    expect(renewals).toEqual([true, false, true]);
  }, 20000);

  it("用户批准计划算新输入，日志里的来源不变", async () => {
    const { session, renewals } = await setup(() => reply("计划"));
    await session.submit({ text: "加个功能", workMode: "plan" });
    expect(renewals).toEqual([true]);
    await session.approvePlan();
    expect(renewals).toEqual([true, true]);
    const [approval] = modeMessages(session);
    expect(Object.keys(approval ?? {}).sort()).toEqual(["content", "messageId", "workMode"]);
    expect(approval?.workMode).toEqual({
      name: "plan",
      source: "runtime",
      body: expect.any(String),
    });
  });

  it("目标自动续跑不算新输入", async () => {
    const { session, renewals } = await blockedGoal();
    expect(modeMessages(session).map((message) => message.steer)).toEqual([true, true, true]);
    expect(renewals).toEqual([true]);
  });

  it("用户继续目标算新输入，之后的自动续跑仍不算", async () => {
    const { session, renewals } = await blockedGoal();
    await session.resumeGoal();
    expect(renewals).toEqual([true, true]);
    const resumed = modeMessages(session).slice(3);
    expect(resumed.map((message) => message.steer)).toEqual([undefined, true, true, true]);
    expect(resumed.every((message) => message.workMode?.source === "runtime")).toBe(true);
  });

  it("一轮还在进行时点继续，当场算新输入", async () => {
    const held = Promise.withResolvers<undefined>();
    let hold = false;
    const { session, renewals } = await blockedGoal(async () => {
      if (hold) await held.promise;
      return reply("还在做");
    });
    hold = true;
    const running = session.submit({ text: "先看看别的" });
    try {
      await vi.waitFor(() => expect(renewals).toEqual([true, true]));
      await session.resumeGoal();
      expect(renewals).toEqual([true, true, "now"]);
    } finally {
      held.resolve(undefined);
    }
    expect(await running).toBe("done");
    // 目标在同一轮里接着自动核对，不再换新
    expect(modeMessages(session)).toHaveLength(6);
    expect(renewals).toEqual([true, true, "now"]);
  });
});
