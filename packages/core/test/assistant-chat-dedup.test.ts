/**
 * r1225e：简报与通知不重复发到聊天（第 5 条），以及确认卡片的送达结果记录（第 4 条）。
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  call,
  cleanupChat,
  idle,
  openChat,
  phone,
  settle,
  text,
  until,
  type Chat,
} from "./assistant-chat-harness.js";

afterEach(cleanupChat);

async function saveTask(chat: Chat, kind: "briefing" | "check" | "reminder", name: string) {
  return chat.runtime.saveSchedule({
    name,
    prompt: kind === "reminder" ? "交季度报告" : "",
    schedule: { type: "manual" },
    target: { assistantId: "assistant-1" },
    kind,
  });
}

describe("简报与通知不重复发到聊天", () => {
  it("简报轮次调用 notify_user 且有正文时，聊天里只收到正文，不收到两条", async () => {
    const chat = await openChat({ connected: ["qq"] });
    await chat.runtime.setAssistantChatBriefing({ platform: "qq", enabled: true });
    const task = await saveTask(chat, "briefing", "每日简报");

    const body = "## 今天\n- 10:30 首页改版\n- 18:00 交季度报告";
    chat.queue.push(call("notify_user", { title: "每日简报", body: "今天有两场会" }), text(body));
    await chat.runtime.runSchedule(task);
    await until(() => {
      expect(chat.qq.texts().some((t) => t.includes("首页改版"))).toBe(true);
    });
    await idle(chat.session);
    await settle();

    expect(chat.qq.texts()).toHaveLength(1);
    expect(chat.qq.texts()[0]).toContain("首页改版");
    expect(chat.qq.texts()[0]).not.toContain("今天有两场会");
  });

  it("简报轮次调用 notify_user 但没有正文时，发通知内容", async () => {
    const chat = await openChat({ connected: ["qq"] });
    await chat.runtime.setAssistantChatBriefing({ platform: "qq", enabled: true });
    const task = await saveTask(chat, "briefing", "每日简报");

    chat.queue.push(
      call("notify_user", { title: "每日简报", body: "今天没有新事项" }),
      text("   "),
    );
    await chat.runtime.runSchedule(task);
    await phone(chat, "qq").replied("每日简报\n今天没有新事项");
    await idle(chat.session);
    await settle();

    expect(chat.qq.texts()).toEqual(["每日简报\n今天没有新事项"]);
  });

  it("定期检查调用 notify_user 并写回复时，仍只发通知，不受简报规则影响", async () => {
    const chat = await openChat({ connected: ["qq"] });
    await chat.runtime.setAssistantChatBriefing({ platform: "qq", enabled: true });
    const task = await saveTask(chat, "check", "定期检查");

    chat.queue.push(
      call("notify_user", { title: "构建失败", body: "缺少依赖" }),
      text("检查完毕，已通知。"),
    );
    await chat.runtime.runSchedule(task);
    await phone(chat, "qq").replied("构建失败\n缺少依赖");
    await idle(chat.session);
    await settle();

    expect(chat.qq.texts()).toEqual(["构建失败\n缺少依赖"]);
  });

  it("提醒仍照常发通知", async () => {
    const chat = await openChat({ connected: ["qq"] });
    await chat.runtime.setAssistantChatBriefing({ platform: "qq", enabled: true });
    const task = await saveTask(chat, "reminder", "交报告");

    chat.queue.push(call("notify_user", { title: "提醒", body: "交季度报告" }), [
      { type: "finish", reason: "stop" },
    ]);
    await chat.runtime.runSchedule(task);
    await phone(chat, "qq").replied("提醒\n交季度报告");
    await idle(chat.session);
    await settle();

    expect(chat.qq.texts()).toEqual(["提醒\n交季度报告"]);
  });
});

describe("确认卡片记录 assistant.chat_delivery", () => {
  it("确认送到聊天时记录 requestId 与 sent，发送失败时记录 failed", async () => {
    const chat = await openChat({ connected: ["weixin"], trusted: true });
    const me = phone(chat, "weixin");
    chat.queue.push(call("shell", { command: "echo hi" }), text("完成"));
    me.say("执行一下");
    await me.asked("执行命令");

    const requested = chat.session.durableEvents().find((e) => e.type === "permission.requested");
    expect(requested?.type).toBe("permission.requested");
    const requestId = requested?.type === "permission.requested" ? requested.payload.requestId : "";

    await until(() => {
      const deliveries = chat.session
        .durableEvents()
        .filter((e) => e.type === "assistant.chat_delivery");
      expect(deliveries).toContainEqual(
        expect.objectContaining({
          payload: expect.objectContaining({
            requestId,
            platform: "weixin",
            status: "sent",
          }),
        }),
      );
    });

    me.decide(true);
    await me.replied("完成");
    await idle(chat.session);

    // 平台拒收确认卡片时记为 failed
    chat.weixin.sendFaults.push({ ret: -1, errmsg: "rejected" });
    chat.queue.push(call("shell", { command: "echo second" }), text("二次完成"));
    me.say("再执行一次");

    await until(() => {
      const reqs = chat.session.durableEvents().filter((e) => e.type === "permission.requested");
      expect(reqs.length).toBeGreaterThanOrEqual(2);
    });
    const secondReq = chat.session
      .durableEvents()
      .findLast((e) => e.type === "permission.requested");
    const secondId = secondReq?.type === "permission.requested" ? secondReq.payload.requestId : "";

    await until(() => {
      const deliveries = chat.session
        .durableEvents()
        .filter((e) => e.type === "assistant.chat_delivery");
      expect(deliveries).toContainEqual(
        expect.objectContaining({
          payload: expect.objectContaining({
            requestId: secondId,
            platform: "weixin",
            status: "failed",
          }),
        }),
      );
    });
    chat.session.interrupt();
    await idle(chat.session);
  });
});
