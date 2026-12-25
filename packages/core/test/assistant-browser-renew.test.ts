/** ADR-0155：用户在浏览器上点「取消」之后，助理里哪些输入算用户的新输入、恢复操作。 */
import { afterEach, describe, expect, it } from "vitest";

import type { McpConnector } from "../src/index.js";
import type { FakeScript } from "../src/provider/index.js";
import { cleanupChat, openChat, phone } from "./assistant-chat-harness.js";
import {
  call,
  idle,
  openAssistant,
  pause,
  scripted,
  text,
  until,
  userInputs,
  userTexts,
} from "./assistant-harness.js";

afterEach(cleanupChat);

/** 按会话记下每次准备 MCP 时收到的新输入标记 */
function recorder() {
  const seen = new Map<string, (boolean | "now" | undefined)[]>();
  const mcp: McpConnector = {
    probe: async () => ({ ok: true, durationMs: 0, tools: [] }),
    open: async ({ sessionId }) => {
      const renewals = seen.get(sessionId) ?? [];
      seen.set(sessionId, renewals);
      return {
        startup: async () => undefined,
        prepareTurn: async (_signal, options) => {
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
    },
  };
  return { mcp, of: (session: { id: string }) => seen.get(session.id) };
}

/** 助理和一个它能派活的会话 */
async function withTarget() {
  const renewals = recorder();
  const target = scripted("target");
  const next = scripted("next");
  const a = await openAssistant({
    providers: [target.provider, next.provider],
    mcp: renewals.mcp,
  });
  const other = await a.runtime.createSession({
    model: "target/fake-1",
    cwd: a.ws,
    permissionPreset: "default",
  });
  return { ...a, renewals, target, other };
}
const reports = (session: Parameters<typeof userInputs>[0]) =>
  userInputs(session).filter((event) => event.payload.sessionReport);

describe("用户直接插话：恢复", () => {
  // 桌面和手机都经 enqueueInput 提交
  it.each(["queue", "steer"] as const)("桌面或手机以 %s 提交", async (mode) => {
    const renewals = recorder();
    const { session, queue, provider } = await openAssistant({ mcp: renewals.mcp });
    const held = pause();
    queue.push(held.step, text("好"));
    const running = session.submit({ text: "开始" });
    await until(() => expect(provider.requests).toHaveLength(1));
    expect(renewals.of(session)).toEqual([true]);
    await session.enqueueInput(mode, { text: "补一句" });
    held.release(text("第一段"));
    expect(await running).toBe("done");
    expect(userInputs(session).map((event) => event.payload.steer === true)).toEqual([false, true]);
    expect(renewals.of(session)).toEqual([true, true]);
  });

  it.each(["weixin", "qq"] as const)("%s 发来", async (platform) => {
    const renewals = recorder();
    const chat = await openChat({ connected: [platform], mcp: renewals.mcp });
    const { session } = chat;
    const held = Promise.withResolvers<FakeScript>();
    chat.queue.push(() => held.promise, text("收到了"));
    const running = session.submit({ text: "开始" });
    await until(() => expect(chat.provider.requests).toHaveLength(1));
    const me = phone(chat, platform);
    me.say("补一句");
    await until(() => expect(session.pendingInputs().items).toHaveLength(1));
    held.resolve(text("第一段"));
    expect(await running).toBe("done");
    await me.replied("收到了");
    expect(userInputs(session).map((event) => event.payload.steer === true)).toEqual([false, true]);
    expect(renewals.of(session)).toEqual([true, true]);
  });
});

describe("助理和会话之间的消息：不恢复", { timeout: 20_000 }, () => {
  it("派给其他会话的消息和随后的会话汇报都不算，汇报那一轮里用户插话仍算", async () => {
    const { session, queue, provider, renewals, target, other } = await withTarget();
    const work = pause();
    const report = pause();
    target.queue.push(work.step);
    queue.push(
      call("session_send", { sessionId: other.id, prompt: "处理" }),
      text("派出去了"),
      report.step,
      text("好"),
    );
    expect(await session.submit({ text: "去派活" })).toBe("done");
    await until(() => expect(target.provider.requests).toHaveLength(1));
    expect(renewals.of(other)).toEqual([false]);
    expect(renewals.of(session)).toEqual([true]);
    work.release(text("完成"));
    await until(() => expect(provider.requests).toHaveLength(3));
    expect(reports(session)).toHaveLength(1);
    expect(renewals.of(session)).toEqual([true, false]);
    await session.enqueueInput("queue", { text: "我来补充" });
    report.release(text("看到了"));
    await idle(session);
    expect(renewals.of(session)).toEqual([true, false, true]);
  });

  it("助理一轮进行中送来的会话汇报不算", async () => {
    const { session, queue, renewals, target, other } = await withTarget();
    const work = pause();
    const held = pause();
    target.queue.push(work.step);
    queue.push(
      call("session_send", { sessionId: other.id, prompt: "处理" }),
      held.step,
      text("好"),
    );
    const running = session.submit({ text: "去派活" });
    await until(() => expect(target.provider.requests).toHaveLength(1));
    work.release(text("完成"));
    await until(() => expect(session.pendingInputs().items).toHaveLength(1));
    held.release(text("还在做"));
    await running;
    await until(() => expect(reports(session)).toHaveLength(1));
    await idle(session);
    expect(renewals.of(session)?.filter((fresh) => fresh !== false)).toEqual([true]);
  });

  it("换模型后自动接着做的一轮不算，用户之后在那个会话里发消息才算", async () => {
    const { session, queue, renewals, target, other } = await withTarget();
    target.queue.push([{ type: "text_delta", text: "做到一半" }, { type: "wait" }]);
    const running = other.submit({ text: "长事" });
    await until(() => expect(target.provider.waitState.waiting).toBe(1));
    expect(renewals.of(other)).toEqual([true]);
    queue.push(
      call("session_manage", { action: "set_model", sessionId: other.id, model: "next/fake-1" }),
      text("换好了"),
    );
    await session.submit({ text: "换模型" });
    expect(await running).toBe("aborted");
    await until(() => expect(reports(session)).toHaveLength(1));
    expect(userTexts(other)).toEqual(["长事", "模型已换成 next/fake-1，接着做刚才的任务。"]);
    expect(userInputs(other)[1]?.payload.dispatch).toBeDefined();
    expect(renewals.of(other)).toEqual([true, false]);
    expect(await other.submit({ text: "继续" })).toBe("done");
    expect(renewals.of(other)).toEqual([true, false, true]);
  });
});
