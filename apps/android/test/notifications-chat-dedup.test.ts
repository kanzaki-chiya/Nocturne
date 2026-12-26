/**
 * r1225e 第 4 条：安卓本地通知对聊天发起轮次的去重与先后顺序处理。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSessionView,
  reduceSessionView,
  type AssistantChatDelivery,
  type RuntimeEvent,
  type SessionView,
} from "@nocturne/core/protocol";

import { CHAT_DELIVERY_WAIT_MS, type NotifyAssistant } from "../../desktop/src/notify";
import { shellHost } from "../src/host";
import { LocalNotifications } from "../src/notifications";

const START = Date.parse("2026-12-26T08:00:00.000Z");

function buildView(channel?: { platform: string; connection: string }): SessionView {
  const view = createSessionView();
  reduceSessionView(view, {
    type: "message.user",
    sessionId: "a1",
    turnId: "t1",
    seq: 1,
    time: new Date(START).toISOString(),
    payload: {
      messageId: "m1",
      origin: "user",
      ...(channel ? { channel } : {}),
      content: [{ type: "text", text: "你好" }],
    },
  });
  reduceSessionView(view, {
    type: "message.assistant",
    sessionId: "a1",
    turnId: "t1",
    seq: 2,
    time: new Date(START + 1000).toISOString(),
    payload: {
      messageId: "m2",
      model: { provider: "fake", model: "fake" },
      finishReason: "stop",
      content: [{ type: "text", text: "好的" }],
      toolCalls: [],
    },
  });
  return view;
}

function completed(seconds = 90): RuntimeEvent {
  return {
    type: "turn.completed",
    sessionId: "a1",
    turnId: "t1",
    seq: 3,
    time: new Date(START + seconds * 1000).toISOString(),
    payload: { reason: "done", steps: 1, usage: { inputTokens: 1, outputTokens: 1 } },
  };
}

function delivery(
  status: AssistantChatDelivery["status"],
  requestId?: string,
  seq = 4,
): RuntimeEvent {
  return {
    type: "assistant.chat_delivery",
    sessionId: "a1",
    turnId: "t1",
    seq,
    time: new Date(START + 91_000).toISOString(),
    payload: {
      turnId: "t1",
      platform: "weixin",
      connection: "conn-1",
      status,
      ...(requestId ? { requestId } : {}),
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("安卓 LocalNotifications 聊天轮次去重", () => {
  it("轮次先结束、随后 sent：安卓不发通知", () => {
    const view = buildView({ platform: "weixin", connection: "conn-1" });
    const showNotification = vi.fn(() => Promise.resolve());
    const local = new LocalNotifications({ ...shellHost, showNotification });
    const assistant: NotifyAssistant = { name: "助理", turnOrigin: "user", view: () => view };

    local.event("pc", "a1", completed(90), true, { assistant }, false, START);
    expect(showNotification).not.toHaveBeenCalled();

    const del = delivery("sent");
    reduceSessionView(view, del);
    local.event("pc", "a1", del, true, { assistant }, false, START);
    vi.advanceTimersByTime(CHAT_DELIVERY_WAIT_MS + 1000);
    expect(showNotification).not.toHaveBeenCalled();
  });

  it.each(["failed", "unknown", "waiting"] as const)(
    "轮次先结束、随后 %s：安卓照常发通知",
    (status) => {
      const view = buildView({ platform: "weixin", connection: "conn-1" });
      const showNotification = vi.fn(() => Promise.resolve());
      const local = new LocalNotifications({ ...shellHost, showNotification });
      const assistant: NotifyAssistant = { name: "助理", turnOrigin: "user", view: () => view };

      local.event("pc", "a1", completed(90), true, { assistant }, false, START);
      expect(showNotification).not.toHaveBeenCalled();

      const del = delivery(status);
      reduceSessionView(view, del);
      local.event("pc", "a1", del, true, { assistant }, false, START);
      expect(showNotification).toHaveBeenCalledTimes(1);
    },
  );

  it("等不到送达结果时超时照常发；送达结果先到且 sent 时直接静默", () => {
    const view1 = buildView({ platform: "qq", connection: "conn-1" });
    const show1 = vi.fn(() => Promise.resolve());
    const local1 = new LocalNotifications({ ...shellHost, showNotification: show1 });
    const a1: NotifyAssistant = { name: "助理", turnOrigin: "user", view: () => view1 };

    local1.event("pc", "a1", completed(90), true, { assistant: a1 }, false, START);
    vi.advanceTimersByTime(CHAT_DELIVERY_WAIT_MS);
    expect(show1).toHaveBeenCalledTimes(1);

    const view2 = buildView({ platform: "qq", connection: "conn-1" });
    const del = delivery("sent");
    reduceSessionView(view2, del);
    const show2 = vi.fn(() => Promise.resolve());
    const local2 = new LocalNotifications({ ...shellHost, showNotification: show2 });
    const a2: NotifyAssistant = { name: "助理", turnOrigin: "user", view: () => view2 };

    local2.event("pc", "a1", completed(90), true, { assistant: a2 }, false, START);
    vi.advanceTimersByTime(CHAT_DELIVERY_WAIT_MS);
    expect(show2).not.toHaveBeenCalled();
  });

  it("本设备发的消息照常立即发，不受聊天抑制影响", () => {
    const view = buildView({ platform: "weixin", connection: "conn-1" });
    const showNotification = vi.fn(() => Promise.resolve());
    const local = new LocalNotifications({ ...shellHost, showNotification });
    const assistant: NotifyAssistant = {
      name: "助理",
      turnOrigin: "user",
      view: () => view,
      sentByThisDevice: true,
    };

    local.event("pc", "a1", completed(1), true, { assistant }, false, START);
    expect(showNotification).toHaveBeenCalledTimes(1);
  });
});
