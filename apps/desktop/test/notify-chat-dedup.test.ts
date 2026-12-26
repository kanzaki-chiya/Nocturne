/**
 * r1225e 第 4 条：由聊天发起的轮次不重复提醒（桌面与手机推送共用判定与时序协调）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSessionView,
  reduceSessionView,
  type AssistantChatDelivery,
  type RuntimeEvent,
  type SessionView,
} from "@nocturne/core/protocol";

import {
  ChatDeliveryGate,
  CHAT_DELIVERY_WAIT_MS,
  decideNotification,
  NOTIFY_DEFAULTS,
  type NotifyDecision,
} from "../src/notify";

const START = Date.parse("2026-12-26T08:00:00.000Z");

function mustDecide(decision: NotifyDecision | null): NotifyDecision {
  expect(decision).not.toBeNull();
  if (!decision) throw new Error("expected notification decision");
  return decision;
}

function makeAssistantView(opts?: {
  channel?: { platform: string; connection: string; input?: string };
  deliveries?: AssistantChatDelivery[];
  reply?: string;
}): SessionView {
  const view = createSessionView();
  let seq = 0;
  const emit = (type: string, payload: unknown, turnId = "t1") => {
    reduceSessionView(view, {
      type,
      sessionId: "a1",
      turnId,
      seq: ++seq,
      time: new Date(START + seq * 1000).toISOString(),
      payload,
    } as RuntimeEvent);
  };
  emit("message.user", {
    messageId: "m1",
    origin: "user",
    ...(opts?.channel ? { channel: opts.channel } : {}),
    content: [{ type: "text", text: "帮我查一下" }],
  });
  emit("message.assistant", {
    content: [{ type: "text", text: opts?.reply ?? "查好了" }],
    toolCalls: [],
  });
  for (const d of opts?.deliveries ?? []) emit("assistant.chat_delivery", d, d.turnId);
  return view;
}

function turnCompleted(seconds = 90, turnId = "t1"): RuntimeEvent {
  return {
    type: "turn.completed",
    sessionId: "a1",
    turnId,
    seq: 10,
    time: new Date(START + seconds * 1000).toISOString(),
    payload: { reason: "done", steps: 1, usage: { inputTokens: 1, outputTokens: 1 } },
  };
}

function chatDelivery(
  status: AssistantChatDelivery["status"],
  extra?: { turnId?: string; requestId?: string; connection?: string; seq?: number },
): RuntimeEvent {
  return {
    type: "assistant.chat_delivery",
    sessionId: "a1",
    turnId: extra?.turnId ?? "t1",
    seq: extra?.seq ?? 11,
    time: new Date(START + 91_000).toISOString(),
    payload: {
      turnId: extra?.turnId ?? "t1",
      platform: "weixin",
      connection: extra?.connection ?? "conn-1",
      status,
      ...(extra?.requestId ? { requestId: extra.requestId } : {}),
    },
  };
}

function permissionRequested(requestId = "req-1", turnId = "t1"): RuntimeEvent {
  return {
    type: "permission.requested",
    sessionId: "a1",
    turnId,
    seq: 5,
    time: new Date(START + 5_000).toISOString(),
    payload: {
      requestId,
      callId: "call-1",
      subjects: [{ kind: "shell", target: "npm test" }],
      reason: "确认",
      options: ["allow_once", "deny"],
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("ChatDeliveryGate：由聊天发起的轮次不重复提醒", () => {
  it("轮次先结束、随后收到 sent：不发通知，也不先发再撤", () => {
    const view = makeAssistantView({ channel: { platform: "weixin", connection: "conn-1" } });
    const fire = vi.fn();
    const gate = new ChatDeliveryGate();
    const ev = turnCompleted(90);
    const decision = decideNotification({
      event: ev,
      assistant: { name: "助理", turnOrigin: "user", view: () => view },
      prefs: NOTIFY_DEFAULTS,
      live: true,
      watching: false,
      session: { title: "助理" },
      turnStartedAt: START,
    });
    expect(decision).not.toBeNull();

    gate.handle({
      sessionId: "a1",
      event: ev,
      view,
      decision: decision as NotifyDecision,
      isWatching: () => false,
      fire,
    });
    expect(fire).not.toHaveBeenCalled();

    const del = chatDelivery("sent");
    reduceSessionView(view, del);
    gate.onEvent("a1", del);
    vi.advanceTimersByTime(CHAT_DELIVERY_WAIT_MS + 1000);
    expect(fire).not.toHaveBeenCalled();
  });

  it.each(["failed", "unknown", "waiting"] as const)(
    "轮次先结束、随后收到 %s：立即照常发通知",
    (status) => {
      const view = makeAssistantView({ channel: { platform: "weixin", connection: "conn-1" } });
      const fire = vi.fn();
      const gate = new ChatDeliveryGate();
      const ev = turnCompleted(90);
      const decision = mustDecide(
        decideNotification({
          event: ev,
          assistant: { name: "助理", turnOrigin: "user", view: () => view },
          prefs: NOTIFY_DEFAULTS,
          live: true,
          watching: false,
          session: { title: "助理" },
          turnStartedAt: START,
        }),
      );

      gate.handle({
        sessionId: "a1",
        event: ev,
        view,
        decision,
        isWatching: () => false,
        fire,
      });
      expect(fire).not.toHaveBeenCalled();

      const del = chatDelivery(status);
      reduceSessionView(view, del);
      gate.onEvent("a1", del);
      expect(fire).toHaveBeenCalledTimes(1);
      expect(fire).toHaveBeenCalledWith(decision);
    },
  );

  it("一直等不到送达结果：超时后照常发通知", () => {
    const view = makeAssistantView({ channel: { platform: "weixin", connection: "conn-1" } });
    const fire = vi.fn();
    const gate = new ChatDeliveryGate();
    const ev = turnCompleted(90);
    const decision = mustDecide(
      decideNotification({
        event: ev,
        assistant: { name: "助理", turnOrigin: "user", view: () => view },
        prefs: NOTIFY_DEFAULTS,
        live: true,
        watching: false,
        session: { title: "助理" },
        turnStartedAt: START,
      }),
    );

    gate.handle({
      sessionId: "a1",
      event: ev,
      view,
      decision,
      isWatching: () => false,
      fire,
    });
    expect(fire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(CHAT_DELIVERY_WAIT_MS);
    expect(fire).toHaveBeenCalledTimes(1);
  });

  it("送达结果先到、随后轮次结束：sent 静默，failed/unknown/waiting 立即发", () => {
    for (const status of ["sent", "failed", "unknown", "waiting"] as const) {
      const view = makeAssistantView({
        channel: { platform: "weixin", connection: "conn-1" },
        deliveries: [{ turnId: "t1", platform: "weixin", connection: "conn-1", status }],
      });
      const fire = vi.fn();
      const gate = new ChatDeliveryGate();
      const ev = turnCompleted(90);
      const decision = mustDecide(
        decideNotification({
          event: ev,
          assistant: { name: "助理", turnOrigin: "user", view: () => view },
          prefs: NOTIFY_DEFAULTS,
          live: true,
          watching: false,
          session: { title: "助理" },
          turnStartedAt: START,
        }),
      );

      gate.handle({
        sessionId: "a1",
        event: ev,
        view,
        decision,
        isWatching: () => false,
        fire,
      });
      expect(fire).toHaveBeenCalledTimes(status === "sent" ? 0 : 1);
    }
  });

  it("确认请求：sent 不提醒，failed 立即提醒，等待期间已处理则取消提醒", () => {
    const view = makeAssistantView({ channel: { platform: "qq", connection: "conn-1" } });
    const fire = vi.fn();
    const gate = new ChatDeliveryGate();
    const req1 = permissionRequested("req-1");
    const decision1 = mustDecide(
      decideNotification({
        event: req1,
        assistant: { name: "助理", turnOrigin: "user", view: () => view },
        prefs: NOTIFY_DEFAULTS,
        live: true,
        watching: false,
        session: { title: "助理" },
        turnStartedAt: START,
      }),
    );

    gate.handle({
      sessionId: "a1",
      event: req1,
      view,
      decision: decision1,
      isWatching: () => false,
      fire,
    });
    expect(fire).not.toHaveBeenCalled();
    const delSent = chatDelivery("sent", { requestId: "req-1" });
    reduceSessionView(view, delSent);
    gate.onEvent("a1", delSent);
    vi.advanceTimersByTime(CHAT_DELIVERY_WAIT_MS);
    expect(fire).not.toHaveBeenCalled();

    // 第二次确认发送失败：立即发
    const req2 = permissionRequested("req-2");
    gate.handle({
      sessionId: "a1",
      event: req2,
      view,
      decision: decision1,
      isWatching: () => false,
      fire,
    });
    const delFail = chatDelivery("failed", { requestId: "req-2", seq: 12 });
    reduceSessionView(view, delFail);
    gate.onEvent("a1", delFail);
    expect(fire).toHaveBeenCalledTimes(1);

    // 第三次确认等待期间已被处理：取消，不再发
    const req3 = permissionRequested("req-3");
    gate.handle({
      sessionId: "a1",
      event: req3,
      view,
      decision: decision1,
      isWatching: () => false,
      fire,
    });
    gate.onEvent("a1", {
      type: "permission.resolved",
      sessionId: "a1",
      turnId: "t1",
      seq: 13,
      time: new Date(START + 13_000).toISOString(),
      payload: { requestId: "req-3", callId: "call-1", action: "allow", source: "user" },
    });
    vi.advanceTimersByTime(CHAT_DELIVERY_WAIT_MS);
    expect(fire).toHaveBeenCalledTimes(1);
  });

  it("本设备发的消息照常立即提醒；等待期间切回在看则取消提醒", () => {
    const view = makeAssistantView({ channel: { platform: "weixin", connection: "conn-1" } });
    const fire = vi.fn();
    const gate = new ChatDeliveryGate();
    const ev = turnCompleted(2);
    const decision = mustDecide(
      decideNotification({
        event: ev,
        assistant: { name: "助理", turnOrigin: "user", view: () => view, sentByThisDevice: true },
        prefs: NOTIFY_DEFAULTS,
        live: true,
        watching: false,
        session: { title: "助理" },
        turnStartedAt: START,
      }),
    );

    gate.handle({
      sessionId: "a1",
      event: ev,
      view,
      decision,
      sentByThisDevice: true,
      isWatching: () => false,
      fire,
    });
    expect(fire).toHaveBeenCalledTimes(1);

    // 等待期间切回在看
    let watching = false;
    const fire2 = vi.fn();
    gate.handle({
      sessionId: "a1",
      event: turnCompleted(90),
      view,
      decision,
      isWatching: () => watching,
      fire: fire2,
    });
    watching = true;
    vi.advanceTimersByTime(CHAT_DELIVERY_WAIT_MS);
    expect(fire2).not.toHaveBeenCalled();
  });
});
