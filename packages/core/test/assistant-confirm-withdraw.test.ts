/** ADR-0147 修订（2026-12-25）改动二：用户再发一条消息就收回卡住这一步的确认。 */
import { describe, expect, it } from "vitest";

import {
  call,
  completions,
  openAssistant,
  text,
  until,
  userInputs,
  userTexts,
} from "./assistant-harness.js";
import { openChat, phone } from "./assistant-chat-harness.js";

describe("发消息收回确认", () => {
  it("new message withdraws its confirmation, does not execute, and model continues same turn", async () => {
    const { session, queue } = await openAssistant({ assistant: { permissionPreset: "default" } });
    queue.push(
      [
        {
          type: "tool_call",
          toolCallId: "s",
          name: "shell",
          input: { command: "echo must-not-run" },
        },
        { type: "tool_call", toolCallId: "t", name: "todo_write", input: { items: [] } },
        { type: "finish", reason: "tool_calls" },
      ],
      text("收到"),
    );
    const running = session.submit({ text: "跑个命令" });
    await until(() =>
      expect(session.durableEvents().some((e) => e.type === "permission.requested")).toBe(true),
    );
    const requestId = (
      session.durableEvents().find((e) => e.type === "permission.requested")?.payload as {
        requestId: string;
      }
    ).requestId;
    await session.enqueueInput("queue", { text: "先别跑，换个做法" });
    await running;
    const events = session.durableEvents();
    expect(events.some((e) => e.type === "tool.started" && e.payload.name === "shell")).toBe(false);
    // 同批别的调用照常执行：todo_write 没有权限要求，不跟着被收回
    expect(
      events.some(
        (e) =>
          e.type === "tool.completed" &&
          e.payload.name === "todo_write" &&
          e.payload.status === "ok",
      ),
    ).toBe(true);
    const resolved = events.find(
      (e) => e.type === "permission.resolved" && e.payload.requestId === requestId,
    );
    expect(resolved?.payload).toMatchObject({ action: "deny", source: "cancelled" });
    expect(completions(session)).toEqual(["done"]);
    expect(userTexts(session)).toEqual(["跑个命令", "先别跑，换个做法"]);
    expect(userInputs(session).map((e) => e.payload.steer === true)).toEqual([false, true]);
    expect(JSON.stringify(session.state().history)).toContain("用户没有确认");
    expect(session.pendingInputs()).toEqual({ items: [], paused: false });
  });

  it("late answer after withdrawal is unknown_request and a deliberate allow still works", async () => {
    const { session, queue } = await openAssistant({ assistant: { permissionPreset: "default" } });
    queue.push(
      call("shell", { command: "echo first" }),
      call("shell", { command: "echo second" }),
      text("好"),
    );
    const running = session.submit({ text: "两件事" });
    await until(() =>
      expect(session.durableEvents().some((e) => e.type === "permission.requested")).toBe(true),
    );
    const firstId = (
      session.durableEvents().find((e) => e.type === "permission.requested")?.payload as {
        requestId: string;
      }
    ).requestId;
    await session.enqueueInput("steer", { text: "先听我说" });
    await expect(session.respondPermission(firstId, { decision: "allow" })).rejects.toMatchObject({
      code: "unknown_request",
    });
    await until(() =>
      expect(session.durableEvents().filter((e) => e.type === "permission.requested")).toHaveLength(
        2,
      ),
    );
    const secondId = (
      session
        .durableEvents()
        .filter((e) => e.type === "permission.requested")
        .at(-1)?.payload as { requestId: string }
    ).requestId;
    await session.respondPermission(secondId, { decision: "allow" });
    await running;
    const completed = session
      .durableEvents()
      .filter((e) => e.type === "tool.completed" && e.payload.name === "shell")
      .map((e) => (e.payload as { status: string }).status);
    expect(completed).toEqual(["cancelled", "ok"]);
    expect(completions(session)).toEqual(["done"]);
  });

  it("聊天软件发来的下一条消息也收回确认卡片", async () => {
    const chat = await openChat({
      connected: ["weixin"],
      assistant: { permissionPreset: "default" },
    });
    chat.queue.push(call("shell", { command: "echo chat-blocked" }), text("改用别的做法"));
    chat.weixin.say("帮我看日志");
    await phone(chat, "weixin").asked("执行命令");
    chat.weixin.say("先别跑");
    await phone(chat, "weixin").replied("改用别的做法");
    const events = chat.session.durableEvents();
    expect(events.some((e) => e.type === "tool.started" && e.payload.name === "shell")).toBe(false);
    const resolved = events.find((e) => e.type === "permission.resolved");
    expect(resolved?.payload).toMatchObject({ action: "deny", source: "cancelled" });
    expect(
      events.filter((e) => e.type === "message.user").map((e) => e.payload.steer === true),
    ).toEqual([false, true]);
  }, 20_000);
});
