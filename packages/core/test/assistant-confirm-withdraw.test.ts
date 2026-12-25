/** ADR-0147 修订（2026-12-25）改动二：用户再发一条消息就收回卡住这一步的确认。 */
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { FakeScript, SubagentPendingPermission, ToolDefinition } from "../src/index.js";

import {
  call,
  completions,
  openAssistant,
  text,
  until,
  userInputs,
  userTexts,
} from "./assistant-harness.js";
import { openChat, phone, settle } from "./assistant-chat-harness.js";

const nodeWrite = (file: string, value = "ran", delay = 0) =>
  `node -e "setTimeout(()=>require('fs').writeFileSync('${file.replace(/\\/g, "/")}','${value}'), ${delay})"`;

const launchTool = (launched: string[]): ToolDefinition => ({
  name: "mcp__app__launch",
  description: "launch app",
  inputSchema: { type: "object", properties: { name: { type: "string" } } },
  traits: { mutates: false, concurrencySafe: true, timeoutMs: 10_000 },
  permissionSubjects: (input) => {
    const name = String((input as { name?: unknown }).name);
    return [{ kind: "app", target: name, app: { name } }];
  },
  resolveSubject: async (request) => request,
  async execute(input) {
    launched.push(String((input as { name?: unknown }).name));
    return { status: "ok", modelContent: "launched" };
  },
});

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

  it("手机（远程客户端）发来的消息同样收回确认卡片", async () => {
    const { session, queue } = await openAssistant({
      assistant: { permissionPreset: "default" },
    });
    queue.push(call("shell", { command: "echo phone-blocked" }), text("改用别的做法"));
    const running = session.submit({ text: "手机上先用一下" });
    await until(() =>
      expect(session.durableEvents().some((e) => e.type === "permission.requested")).toBe(true),
    );
    // 手机端和电脑端最终都走同一个 enqueueInput 入口
    await session.enqueueInput("steer", { text: "手机上先别跑" });
    await running;
    const events = session.durableEvents();
    expect(events.some((e) => e.type === "tool.started")).toBe(false);
    expect(events.find((e) => e.type === "permission.resolved")?.payload).toMatchObject({
      action: "deny",
      source: "cancelled",
    });
    expect(userTexts(session)).toEqual(["手机上先用一下", "手机上先别跑"]);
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

  it("同批先启动的后台命令继续执行完，第二张需确认的调用被收回", { timeout: 20_000 }, async () => {
    const { session, queue, ws } = await openAssistant({
      assistant: { permissionPreset: "default" },
      background: true,
    });
    queue.push(
      [
        {
          type: "tool_call",
          toolCallId: "bg",
          name: "shell",
          input: {
            command: nodeWrite(path.join(ws, "bg-kept.txt"), "ok", 700),
            background: true,
            name: "后台工作",
          },
        },
        {
          type: "tool_call",
          toolCallId: "ask",
          name: "shell",
          input: { command: nodeWrite(path.join(ws, "blocked.txt")) },
        },
        { type: "finish", reason: "tool_calls" },
      ],
      text("收到"),
      text("后续"),
      text("后台结果已处理"),
    );
    const running = session.submit({ text: "先跑后台再确认" });
    const requests: string[] = [];
    session.subscribe((event) => {
      if (event.type === "permission.requested") requests.push(event.payload.requestId);
    });
    await until(() => expect(requests).toHaveLength(1));
    await session.respondPermission(requests[0] ?? "", { decision: "allow" });
    await until(() => expect(requests).toHaveLength(2));
    await until(() =>
      expect(
        session
          .durableEvents()
          .some(
            (e) =>
              e.type === "tool.completed" &&
              e.payload.name === "shell" &&
              e.payload.status === "ok",
          ),
      ).toBe(true),
    );
    await session.enqueueInput("queue", { text: "后台那条继续跑" });
    await running;
    const resolved = session
      .durableEvents()
      .find((e) => e.type === "permission.resolved" && e.payload.requestId === requests[1]);
    expect(resolved?.payload).toMatchObject({ action: "deny", source: "cancelled" });
    await vi.waitFor(() => expect(existsSync(path.join(ws, "bg-kept.txt"))).toBe(true), {
      timeout: 10_000,
    });
    expect(existsSync(path.join(ws, "blocked.txt"))).toBe(false);
    await vi.waitFor(
      () => expect(session.isIdle() && session.pendingInputs().items.length === 0).toBe(true),
      { timeout: 10_000 },
    );
  });

  it("前台子代理转来的确认也收回，工具不执行", { timeout: 30_000 }, async () => {
    let main = 0;
    let child = 0;
    const { session, ws, provider } = await openAssistant({
      assistant: { permissionPreset: "default" },
      handler: (request): FakeScript => {
        if (request.tools.some((tool) => tool.name === "finish")) {
          child += 1;
          return child === 1
            ? call("shell", { command: nodeWrite(path.join(ws, "fg-blocked.txt")) })
            : call("finish", { result: "子代理停下" });
        }
        main += 1;
        return main === 1 ? call("task", { task: "查日志" }) : text("处理完");
      },
    });
    let pending: SubagentPendingPermission[] = [];
    session.subscribe((event) => {
      if (event.type === "permission.requested")
        void session.respondPermission(event.payload.requestId, { decision: "allow" });
      if (event.type === "subagent.permissions") pending = event.payload.pending;
    });
    const running = session.submit({ text: "查一下" });
    await until(() => expect(pending).toHaveLength(1));
    await session.enqueueInput("queue", { text: "先别跑" });
    await running;
    await until(() => expect(pending).toHaveLength(0));
    expect(existsSync(path.join(ws, "fg-blocked.txt"))).toBe(false);
    expect(userTexts(session)).toEqual(["查一下", "先别跑"]);
    expect(
      provider.requests.some((request) =>
        JSON.stringify(request.messages).includes("用户没有确认，发来了新消息"),
      ),
    ).toBe(true);
  });

  it("MCP 中途确认的外部表单同样按取消收回", { timeout: 20_000 }, async () => {
    let formReply: unknown;
    const bridge: ToolDefinition = {
      name: "mcp__app__bridge",
      description: "bridge",
      inputSchema: { type: "object", properties: {} },
      traits: { mutates: false, concurrencySafe: true, timeoutMs: 10_000 },
      permissionSubjects: () => [{ kind: "mcp", target: "app/bridge", readOnly: true }],
      async execute(_input, ctx) {
        if (ctx.askUser === undefined)
          return {
            status: "error",
            modelContent: "不可提问",
            error: { code: "unavailable", message: "不可提问" },
          };
        formReply = await ctx.askUser({
          questions: [{ question: "确认外部表单？", externalMarkdown: true, header: "app" }],
          externalRequestId: "ext-form-1",
        });
        return { status: "ok", modelContent: "表单已取消" };
      },
    };
    const chat = await openChat({
      assistant: { permissionPreset: "bypass" },
      mcpTools: [bridge],
    });
    const asked: string[] = [];
    chat.session.subscribe((event) => {
      if (event.type === "question.requested") asked.push(event.payload.requestId);
    });
    chat.queue.push(call("mcp__app__bridge", {}), text("已改用别的做法"));
    const running = chat.session.submit({ text: "打开表单" });
    await until(() => expect(asked).toContain("ext-form-1"));
    await chat.session.enqueueInput("queue", { text: "先别提交" });
    await running;
    expect(formReply).toEqual({ kind: "answered", answers: [{ declined: true }] });
    await expect(
      chat.session.respondQuestion("ext-form-1", { answers: [{ selected: [], text: "好" }] }),
    ).rejects.toMatchObject({ code: "unknown_request" });
    expect(JSON.stringify(chat.provider.requests.at(-1)?.messages)).toContain("表单已取消");
  });

  it("后台子代理转来的确认不受用户消息影响；允许后照常执行", { timeout: 30_000 }, async () => {
    let main = 0;
    let child = 0;
    const launched: string[] = [];
    const { session, provider } = await openAssistant({
      assistant: { permissionPreset: "default" },
      subagent: { background: true },
      mcpTools: [launchTool(launched)],
      handler: (request): FakeScript => {
        if (request.tools.some((tool) => tool.name === "finish")) {
          child += 1;
          return child === 1
            ? call("mcp__app__launch", { name: "notepad" })
            : call("finish", { result: "后台子代理完成" });
        }
        main += 1;
        return main === 1
          ? call("task", { task: "后台查日志", background: true, preset: "explore" })
          : text(`收到${main}`);
      },
    });
    let pending: SubagentPendingPermission[] = [];
    session.subscribe((event) => {
      if (event.type === "permission.requested")
        void session.respondPermission(event.payload.requestId, { decision: "allow" });
      if (event.type === "subagent.permissions") pending = event.payload.pending;
    });
    await session.submit({ text: "派个后台子代理" });
    await until(() => expect(pending).toHaveLength(1));
    await session.enqueueInput("queue", { text: "先别跑" });
    await until(() =>
      expect(
        provider.requests.some((request) => JSON.stringify(request.messages).includes("先别跑")),
      ).toBe(true),
    );
    expect(pending).toHaveLength(1);
    expect(launched).toEqual([]);
    const only = pending[0];
    if (only === undefined) throw new Error("缺少后台子代理确认");
    await session.respondSubagentPermission(only.childSessionId, only.requestId, {
      decision: "allow",
    });
    await vi.waitFor(() => expect(launched).toEqual(["notepad"]), { timeout: 10_000 });
  });

  it("会话回报到达时，主会话的确认卡片仍然保留", { timeout: 30_000 }, async () => {
    const releaseChild = Promise.withResolvers<undefined>();
    const childWaiting = Promise.withResolvers<undefined>();
    let main = 0;
    const { session, provider } = await openAssistant({
      assistant: { permissionPreset: "default" },
      subagent: { background: true },
      handler: async (request): Promise<FakeScript> => {
        if (request.tools.some((tool) => tool.name === "finish")) {
          childWaiting.resolve(undefined);
          await releaseChild.promise;
          return call("finish", { result: "会话回报的具体内容" });
        }
        main += 1;
        if (main === 1)
          return call("task", { task: "后台查日志", background: true, preset: "explore" });
        if (main === 2) return call("shell", { command: `node -e "0"` });
        return text(`收到${main}`);
      },
    });
    const cards: string[] = [];
    session.subscribe((event) => {
      if (event.type === "permission.requested") cards.push(event.payload.requestId);
    });
    const running = session.submit({ text: "先派后台任务" });
    await until(() => expect(cards).toHaveLength(1));
    await childWaiting.promise;
    releaseChild.resolve(undefined);
    await until(() => expect(session.pendingInputs().items).toHaveLength(1));
    expect(
      session
        .durableEvents()
        .some((e) => e.type === "permission.resolved" && e.payload.requestId === cards[0]),
    ).toBe(false);
    await session.enqueueInput("queue", { text: "换个做法" });
    await running;
    const resolved = session
      .durableEvents()
      .find((e) => e.type === "permission.resolved" && e.payload.requestId === cards[0]);
    expect(resolved?.payload).toMatchObject({ action: "deny", source: "cancelled" });
    await vi.waitFor(() =>
      expect(
        provider.requests.some((r) => JSON.stringify(r.messages).includes("会话回报的具体内容")),
      ).toBe(true),
    );
  });

  it("允许与发消息几乎同时到达：先到的允许生效，调用只执行一次", { timeout: 20_000 }, async () => {
    const { session, queue } = await openAssistant({
      assistant: { permissionPreset: "default" },
    });
    queue.push(call("shell", { command: "echo once" }), text("做完"), text("后续"));
    const running = session.submit({ text: "跑一次" });
    await until(() =>
      expect(session.durableEvents().some((e) => e.type === "permission.requested")).toBe(true),
    );
    const requestId = (
      session.durableEvents().find((e) => e.type === "permission.requested")?.payload as {
        requestId: string;
      }
    ).requestId;
    const answering = session.respondPermission(requestId, { decision: "allow" });
    const sending = session.enqueueInput("steer", { text: "顺便记一下" });
    await Promise.all([answering, sending]);
    await running;
    const events = session.durableEvents();
    const resolved = events.filter(
      (e) => e.type === "permission.resolved" && e.payload.requestId === requestId,
    );
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.payload).toMatchObject({ action: "allow", source: "user" });
    expect(events.filter((e) => e.type === "tool.started")).toHaveLength(1);
    expect(
      events.filter((e) => e.type === "tool.completed" && e.payload.status === "ok"),
    ).toHaveLength(1);
    expect(userTexts(session)).toEqual(["跑一次", "顺便记一下"]);
  });

  it("普通会话等待确认时发来的消息不会收回卡片", { timeout: 20_000 }, async () => {
    const { runtime, queue } = await openAssistant();
    const plain = await runtime.createSession({
      model: "fake/fake-1",
      permissionPreset: "default",
    });
    queue.push(
      call("shell", { command: "echo plain-still-waits" }),
      text("第一轮"),
      text("第二轮"),
    );
    let requestId = "";
    plain.subscribe((event) => {
      if (event.type === "permission.requested") requestId = event.payload.requestId;
    });
    const running = plain.submit({ text: "跑普通会话" });
    await until(() => expect(requestId).not.toBe(""));
    await plain.enqueueInput("queue", { text: "普通会话排队" });
    expect(plain.durableEvents().some((e) => e.type === "permission.resolved")).toBe(false);
    await plain.respondPermission(requestId, { decision: "allow" });
    await running;
    expect(
      plain
        .durableEvents()
        .filter((e) => e.type === "permission.resolved")
        .map((e) => e.payload),
    ).toEqual([expect.objectContaining({ action: "allow", source: "user" })]);
    await vi.waitFor(() =>
      expect(plain.durableEvents().filter((e) => e.type === "message.user")).toHaveLength(2),
    );
    await until(() => expect(plain.isIdle()).toBe(true));
  });

  it.each(["weixin", "qq"] as const)(
    "%s 连发两条合并完成才收回卡片，旧按钮不能再执行",
    { timeout: 20_000 },
    async (platform) => {
      const chat = await openChat({
        connected: [platform],
        assistant: { permissionPreset: "default" },
        timing: { textMs: 150 },
      });
      const me = phone(chat, platform);
      chat.queue.push(
        call("shell", { command: nodeWrite(path.join(chat.ws, "chat-blocked.txt")) }),
        text("改用别的做法"),
      );
      const oldSentAt = Date.now() - 5_000;
      me.say("帮我看日志");
      await me.asked("执行命令");
      const oldCard = me.fake.sent.at(-1)?.body;
      me.say("先别跑");
      await settle(60);
      expect(chat.session.durableEvents().some((e) => e.type === "permission.resolved")).toBe(
        false,
      );
      me.say("换个做法");
      await settle(60);
      expect(chat.session.durableEvents().some((e) => e.type === "permission.resolved")).toBe(
        false,
      );
      await until(() =>
        expect(chat.session.durableEvents().some((e) => e.type === "permission.resolved")).toBe(
          true,
        ),
      );
      expect(
        chat.session.durableEvents().find((e) => e.type === "permission.resolved")?.payload,
      ).toMatchObject({ action: "deny", source: "cancelled" });
      await me.replied("改用别的做法");
      if (platform === "qq") {
        if (oldCard === undefined) throw new Error("缺少旧卡片");
        chat.qq.click("允许", { card: oldCard });
      } else me.say("1", { sentAt: oldSentAt });
      await settle(80);
      const events = chat.session.durableEvents();
      expect(events.filter((e) => e.type === "permission.resolved")).toHaveLength(1);
      expect(events.some((e) => e.type === "tool.started")).toBe(false);
      expect(
        events
          .filter((e) => e.type === "message.user")
          .map((e) =>
            e.payload.content
              .filter((block) => block.type === "text")
              .map((block) => (block.type === "text" ? block.text : ""))
              .join(""),
          ),
      ).toEqual(["帮我看日志", "先别跑\n换个做法"]);
    },
  );
});
