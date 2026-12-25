/** ADR-0147 修订（2026-12-25）第 1 节：发出的消息不暂停、插话由 Core 决定、启动不了时不丢。 */
import { describe, expect, it, vi } from "vitest";

import { FakeProvider, type FakeScript } from "../src/provider/index.js";
import type { RuntimeEvent, RuntimeSession } from "../src/index.js";
import { openChat, phone, settle } from "./assistant-chat-harness.js";
import {
  assistant,
  call,
  completions,
  idle,
  openAssistant,
  pause,
  required,
  text,
  until,
  userInputs,
  userTexts,
} from "./assistant-harness.js";

const failure: FakeScript = [{ type: "throw", error: new Error("simulated failure") }];
const modes = (session: RuntimeSession) => session.pendingInputs().items.map((item) => item.mode);
/** 记录所有快照，任何时候都不应出现暂停 */
function watchPaused(session: RuntimeSession) {
  const seen: boolean[] = [];
  session.subscribe((event: RuntimeEvent) => {
    if (event.type === "input.pending")
      seen.push(event.payload.paused, ...event.payload.items.map((item) => item.paused));
  });
  return () => seen.includes(true);
}
const setUnavailable = (provider: FakeProvider, reason: string | undefined) => {
  required(provider.models()[0]).unavailable = reason === undefined ? undefined : { reason };
};

describe("插话还是排到下一轮由 Core 决定", () => {
  it.each(["queue", "steer"] as const)(
    "用户开启的一轮里，客户端给 %s 也在当前步骤后送达",
    async (mode) => {
      const { session, queue, provider } = await openAssistant();
      const step = pause();
      queue.push(step.step, text("都看到了"));
      const running = session.submit({ text: "第一件" });
      await until(() => expect(provider.requests).toHaveLength(1));
      await session.enqueueInput(mode, { text: "第二件" });
      await session.enqueueInput(mode, { text: "第三件" });
      expect(modes(session)).toEqual(["steer", "steer"]);
      step.release(call("todo_write", { items: [] }));
      await running;
      expect(completions(session)).toEqual(["done"]);
      expect(userTexts(session)).toEqual(["第一件", "第二件", "第三件"]);
      expect(userInputs(session).map((e) => e.payload.steer === true)).toEqual([false, true, true]);
      expect(JSON.stringify(provider.requests[1]?.messages)).toContain("第三件");
    },
  );

  it.each(["briefing", "check"] as const)("%s 开启的一轮里也在安全点插话", async (kind) => {
    const { runtime, session, queue, provider } = await openAssistant();
    const step = pause();
    queue.push(step.step);
    const task = await runtime.saveSchedule({
      target: { assistantId: assistant.id },
      kind,
      name: kind,
      prompt: "",
      schedule: { type: "manual" },
    });
    await runtime.runSchedule(task);
    await until(() => expect(provider.requests).toHaveLength(1));
    await session.enqueueInput("steer", { text: "顺便问一下" });
    expect(modes(session)).toEqual(["steer"]);
    step.release(call("todo_write", { items: [] }));
    await until(() => expect(completions(session)).toEqual(["done"]));
    expect(userInputs(session).at(-1)?.payload).toMatchObject({ origin: "user" });
    expect(userInputs(session).at(-1)?.payload.steer).toBe(true);
  });

  it("会话回报开启的一轮里也在安全点插话", { timeout: 20_000 }, async () => {
    const { runtime, session, ws, queue } = await openAssistant();
    const target = await runtime.createSession({ model: "fake/fake-1", cwd: ws });
    const step = pause();
    // 助理派发；目标回一句；回报开启的一轮停在 step
    queue.push(call("session_send", { sessionId: target.id, prompt: "看看" }), text("已派"));
    await session.submit({ text: "交给它" });
    queue.push(step.step);
    await until(() => expect(userInputs(session).some((e) => e.payload.sessionReport)).toBe(true));
    await until(() => expect(session.isIdle()).toBe(false));
    await session.enqueueInput("steer", { text: "怎么样了" });
    expect(modes(session)).toEqual(["steer"]);
    step.release(text("做完了"));
    await until(() => expect(userTexts(session).at(-1)).toBe("怎么样了"));
    expect(userInputs(session).at(-1)?.payload.steer).toBe(true);
    await target.close();
  });

  it("要发往聊天软件的一轮里也在安全点插话", { timeout: 20_000 }, async () => {
    const chat = await openChat({ connected: ["weixin"] });
    const held = Promise.withResolvers<FakeScript>();
    chat.queue.push(() => held.promise);
    chat.weixin.say("微信里问的");
    await until(() => expect(chat.provider.requests).toHaveLength(1));
    await chat.session.enqueueInput("steer", { text: "电脑上补一句" });
    expect(modes(chat.session)).toEqual(["steer"]);
    held.resolve(text("答完"));
    await phone(chat, "weixin").replied("答完");
    await until(() => expect(completions(chat.session)).toEqual(["done"]));
    expect(userInputs(chat.session).map((e) => e.payload.steer === true)).toEqual([false, true]);
  });

  it("停在确认上时，收回操作后送达", async () => {
    const { session, queue } = await openAssistant({ assistant: { permissionPreset: "default" } });
    queue.push(call("shell", { command: "echo hi" }), text("好"));
    const running = session.submit({ text: "跑一下" });
    await until(() =>
      expect(session.durableEvents().some((e) => e.type === "permission.requested")).toBe(true),
    );
    await session.enqueueInput("queue", { text: "换个办法" });
    await running;
    const request = session.durableEvents().find((e) => e.type === "permission.requested");
    if (request?.type !== "permission.requested") throw new Error("没有确认");
    await expect(
      session.respondPermission(request.payload.requestId, { decision: "allow" }),
    ).rejects.toMatchObject({ code: "unknown_request" });
    const result = session.durableEvents().find((e) => e.type === "tool.completed");
    expect(result?.payload).toMatchObject({
      status: "cancelled",
      modelContent: expect.stringContaining("用户没有确认"),
    });
    expect(session.durableEvents().some((e) => e.type === "tool.started")).toBe(false);
    expect(completions(session)).toEqual(["done"]);
    expect(userInputs(session)[1]?.payload).toMatchObject({ steer: true });
  });

  it("普通会话仍按客户端给的方式", async () => {
    const { runtime, ws, queue } = await openAssistant();
    const plain = await runtime.createSession({ model: "fake/fake-1", cwd: ws });
    const step = pause();
    queue.push(step.step);
    const running = plain.submit({ text: "开始" });
    await until(() => expect(queue).toHaveLength(0));
    await plain.enqueueInput("queue", { text: "排队" });
    await plain.enqueueInput("steer", { text: "插话" });
    expect(modes(plain)).toEqual(["queue", "steer"]);
    step.release(text("好"));
    await running;
    await plain.close();
  });
});

describe("停下来之后排着的都接着处理", () => {
  const endings: [string, (session: RuntimeSession) => FakeScript | undefined][] = [
    ["停止", (session) => void session.interrupt()],
    ["出错", () => failure],
    [
      "被截断",
      () => [
        { type: "text_delta", text: "一半" },
        { type: "finish", reason: "length" },
      ],
    ],
    ["拒答", () => [{ type: "finish", reason: "content_filter" }]],
  ];
  it.each(endings)("%s后按原来的顺序继续", async (_, end) => {
    const { session, queue, provider } = await openAssistant();
    const paused = watchPaused(session);
    const step = pause();
    queue.push(step.step);
    const running = session.submit({ text: "一" });
    await until(() => expect(provider.requests).toHaveLength(1));
    for (const value of ["二", "三", "四"]) await session.enqueueInput("queue", { text: value });
    const script = end(session);
    step.release(script ?? text("晚了"));
    await running;
    await idle(session);
    expect(userTexts(session)).toEqual(["一", "二", "三", "四"]);
    expect(completions(session)[0]).not.toBe("done");
    expect(completions(session).slice(1)).toEqual(["done", "done", "done"]);
    expect(paused()).toBe(false);
  });

  it("步数用完后继续", async () => {
    const { session, queue, provider } = await openAssistant({ settings: { maxSteps: 1 } });
    const paused = watchPaused(session);
    const step = pause();
    queue.push(step.step);
    const running = session.submit({ text: "一" });
    await until(() => expect(provider.requests).toHaveLength(1));
    step.release(call("todo_write", { items: [] }));
    await session.enqueueInput("queue", { text: "二" });
    await running;
    await idle(session);
    expect(userTexts(session)).toEqual(["一", "二"]);
    expect(paused()).toBe(false);
  });

  it("压缩失败后，压缩期间排的消息继续", async () => {
    const { session, queue, provider } = await openAssistant();
    await session.submit({ text: "一" });
    const step = pause();
    queue.push(step.step, failure);
    const compacting = session.compact().catch((error: unknown) => error);
    await until(() => expect(provider.requests).toHaveLength(2));
    await session.enqueueInput("queue", { text: "二" });
    step.release(failure);
    expect(await compacting).toBeInstanceOf(Error);
    await until(() => expect(userTexts(session)).toEqual(["一", "二"]));
    await idle(session);
    expect(session.pendingInputs()).toEqual({ items: [], paused: false });
  });

  it("排队的压缩失败后，后面的消息继续", async () => {
    const { session, queue, provider } = await openAssistant();
    const paused = watchPaused(session);
    await session.submit({ text: "零" });
    const step = pause();
    queue.push(step.step, failure, failure);
    const running = session.submit({ text: "一" });
    await until(() => expect(provider.requests).toHaveLength(2));
    const compacting = session.compact().catch((error: unknown) => error);
    // 步骤之间没有安全点可用，消息排在压缩后面
    session.interrupt();
    await session.enqueueInput("queue", { text: "二" });
    step.release(text("晚了"));
    await running;
    expect(await compacting).toBeInstanceOf(Error);
    await until(() => expect(userTexts(session).at(-1)).toBe("二"));
    await idle(session);
    expect(paused()).toBe(false);
  });

  it("拒绝确认后这一轮继续，不停下", async () => {
    const { session, queue } = await openAssistant({ assistant: { permissionPreset: "default" } });
    queue.push(call("shell", { command: "echo hi" }), text("那就不跑了"));
    session.subscribe((event) => {
      if (event.type === "permission.requested")
        void session.respondPermission(event.payload.requestId, { decision: "deny" });
    });
    expect(await session.submit({ text: "跑一下" })).toBe("done");
    await session.submit({ text: "下一件" });
    expect(completions(session)).toEqual(["done", "done"]);
  });

  it("普通会话在同样的情况下仍然暂停", async () => {
    const { runtime, ws, queue, provider } = await openAssistant();
    const plain = await runtime.createSession({ model: "fake/fake-1", cwd: ws });
    queue.push([{ type: "wait" }]);
    const running = plain.submit({ text: "一" });
    await until(() => expect(provider.waitState.waiting).toBe(1));
    await plain.enqueueInput("queue", { text: "二" });
    plain.interrupt();
    await running;
    expect(plain.pendingInputs()).toMatchObject({
      paused: true,
      items: [{ text: "二", paused: true }],
    });
    await plain.close();
  });
});

describe("一轮启动不了", () => {
  async function stuck() {
    const opened = await openAssistant();
    const { session, provider, queue } = opened;
    const warnings: string[] = [];
    session.subscribe((event) => {
      if (event.type === "runtime.warning") warnings.push(event.payload.code);
    });
    const step = pause();
    queue.push(step.step);
    const running = session.submit({ text: "零" });
    await until(() => expect(provider.requests).toHaveLength(1));
    for (const value of ["一", "二", "三"]) await session.enqueueInput("queue", { text: value });
    setUnavailable(provider, "缺少密钥");
    session.interrupt();
    step.release(text("晚了"));
    await running;
    await idle(session);
    return { ...opened, warnings };
  }
  const waiting = (session: RuntimeSession) =>
    session.pendingInputs().items.map((item) => item.text);

  it("排着的一条不丢，说明原因，不反复重试；用户再发一条后按顺序发出", async () => {
    const { session, provider, warnings } = await stuck();
    await settle(100);
    expect(waiting(session)).toEqual(["一", "二", "三"]);
    expect(session.pendingInputs()).toMatchObject({ paused: false });
    expect(warnings).toEqual(["input_queue_failed"]);
    expect(provider.requests).toHaveLength(1);
    // 还没修好时再发一条：再试一次，仍然都在
    expect(await session.submit({ text: "四" })).toBe("error");
    expect(waiting(session)).toEqual(["一", "二", "三", "四"]);
    expect(warnings).toHaveLength(2);
    setUnavailable(provider, undefined);
    await session.enqueueInput("queue", { text: "五" });
    await until(() => expect(userTexts(session)).toEqual(["零", "一", "二", "三", "四", "五"]));
    await idle(session);
  });

  it("改了助理设置后按顺序发出", async () => {
    const { runtime, session, provider } = await stuck();
    setUnavailable(provider, undefined);
    await runtime.updateAssistant({ id: assistant.id, instructions: "简短一点" });
    await until(() => expect(userTexts(session)).toEqual(["零", "一", "二", "三"]));
    await idle(session);
  });

  it("留着的消息可以撤回；全部撤回后回到正常状态", async () => {
    const { session, provider } = await stuck();
    for (const item of session.pendingInputs().items) await session.cancelInput(item.id);
    setUnavailable(provider, undefined);
    expect(await session.submit({ text: "重新来" })).toBe("done");
    expect(userTexts(session)).toEqual(["零", "重新来"]);
  });

  it("留着消息时，到点的提醒直接通知，不排在后面等", async () => {
    const { runtime, session } = await stuck();
    const task = await runtime.saveSchedule({
      target: { assistantId: assistant.id },
      kind: "reminder",
      name: "喝水",
      prompt: "喝水",
      schedule: { type: "manual" },
    });
    await runtime.runSchedule(task);
    await until(() =>
      expect(session.durableEvents().some((e) => e.type === "assistant.notified")).toBe(true),
    );
    expect(waiting(session)).toEqual(["一", "二", "三"]);
  });

  it("聊天里发来的也留着，提示一次；修好后接着做，/stop 丢掉", { timeout: 20_000 }, async () => {
    const chat = await openChat({ connected: ["weixin"] });
    setUnavailable(chat.provider, "缺少密钥");
    chat.weixin.say("帮我看看");
    await phone(chat, "weixin").replied("没能开始，请在电脑上查看");
    await settle();
    expect(waiting(chat.session)).toEqual(["帮我看看"]);
    chat.weixin.say("/stop");
    await phone(chat, "weixin").replied("已停止");
    expect(waiting(chat.session)).toEqual([]);
    chat.weixin.say("再来一次");
    await until(() => expect(waiting(chat.session)).toEqual(["再来一次"]));
    setUnavailable(chat.provider, undefined);
    await chat.runtime.updateAssistant({
      id: required(await chat.runtime.getAssistant()).id,
      instructions: "x",
    });
    await phone(chat, "weixin").replied("ok");
    expect(userTexts(chat.session)).toEqual(["再来一次"]);
  });
});

describe("后台结果", () => {
  it("停止后跑完的后台命令，结果自动开启下一轮", { timeout: 20_000 }, async () => {
    const { session, queue, provider } = await openAssistant({ background: true });
    const paused = watchPaused(session);
    queue.push(
      call("shell", { command: "Start-Sleep -Milliseconds 600; echo finished", background: true }),
      [{ type: "wait" }],
    );
    const running = session.submit({ text: "后台跑" });
    await until(() => expect(provider.waitState.waiting).toBe(1));
    session.interrupt();
    await running;
    await vi.waitFor(
      () => expect(userInputs(session).some((e) => e.payload.backgroundShell)).toBe(true),
      { timeout: 10_000 },
    );
    await idle(session);
    expect(paused()).toBe(false);
  });
});

describe("只有聊天", () => {
  it.each([
    { text: "做完它", workMode: "goal" as const },
    { text: "做完它", workMode: "plan" as const },
    { text: "", delegate: { agent: "x", task: "y" } },
  ])("拒绝执行方式与委派 %o", async (input) => {
    const { session, queue, provider } = await openAssistant();
    await expect(session.submit(input)).rejects.toMatchObject({ code: "invalid_command" });
    const step = pause();
    queue.push(step.step);
    const running = session.submit({ text: "忙" });
    await until(() => expect(provider.requests).toHaveLength(1));
    await expect(session.enqueueInput("queue", input)).rejects.toMatchObject({
      code: "invalid_command",
    });
    step.release(text("好"));
    await running;
    expect(userTexts(session)).toEqual(["忙"]);
  });

  it("/ 开头的文字照普通消息发送", async () => {
    const { session } = await openAssistant();
    await session.submit({ text: "/goal 写完它" });
    expect(userTexts(session)).toEqual(["/goal 写完它"]);
    expect(session.state().goal).toBeUndefined();
  });

  it("定时轮次里用户插话后，从下一步起来源按用户算", async () => {
    const { runtime, session, queue, provider } = await openAssistant();
    const step = pause();
    queue.push(step.step, call("assistant_settings", { instructions: "新说明" }), text("完成"));
    const task = await runtime.saveSchedule({
      target: { assistantId: assistant.id },
      kind: "check",
      name: "check",
      prompt: "看看日程",
      schedule: { type: "manual" },
    });
    await runtime.runSchedule(task);
    await until(() => expect(provider.requests).toHaveLength(1));
    expect(provider.requests[0]?.tools.some((t) => t.name === "assistant_settings")).toBe(false);
    await until(() => expect(session.isIdle()).toBe(false));
    await session.enqueueInput("queue", { text: "换个语气" });
    expect(modes(session)).toEqual(["steer"]);
    step.release(text("收到"));
    await until(() => expect(provider.requests).toHaveLength(2));
    expect(provider.requests[1]?.tools.some((t) => t.name === "assistant_settings")).toBe(true);
    await until(() =>
      expect(session.durableEvents().some((e) => e.type === "permission.requested")).toBe(true),
    );
    const requestId = (
      session.durableEvents().find((e) => e.type === "permission.requested")?.payload as {
        requestId: string;
      }
    ).requestId;
    await session.respondPermission(requestId, { decision: "allow" });
    await until(() => expect(session.isIdle()).toBe(true));
    expect(userInputs(session).at(-1)?.payload).toMatchObject({ origin: "user", steer: true });
  });
});

describe("notify_user 只在定时轮次可见（ADR-0147 修订第 6 节）", () => {
  it("用户普通轮次不提供 notify_user", async () => {
    const { session, queue, provider } = await openAssistant();
    queue.push(text("你好"));
    await session.submit({ text: "在吗" });
    expect(provider.requests[0]?.tools.some((tool) => tool.name === "notify_user")).toBe(false);
  });

  it("会话回报从定时轮次派出时也不提供 notify_user", { timeout: 20_000 }, async () => {
    const held = Promise.withResolvers<FakeScript>();
    const targetProvider = new FakeProvider({ id: "target", handler: () => held.promise });
    const { runtime, session, queue, provider } = await openAssistant({
      providers: [targetProvider],
      assistant: { permissionPreset: "default", alwaysAllow: { send: true } },
    });
    const target = await runtime.createSession({
      model: "target/fake-1",
      permissionPreset: "default",
    });
    session.subscribe((event) => {
      if (event.type === "permission.requested")
        void session
          .respondPermission(event.payload.requestId, { decision: "allow" })
          .catch(() => undefined);
    });
    queue.push(call("session_send", { sessionId: target.id, prompt: "查日志" }));
    queue.push(text("已派出"));
    queue.push(text("收到回报"));
    const task = await runtime.saveSchedule({
      name: "检查",
      kind: "check",
      target: { assistantId: assistant.id },
      prompt: "",
      schedule: { type: "manual" },
    });
    await runtime.runSchedule(task);
    await until(() => expect(targetProvider.requests).toHaveLength(1));
    await until(() => expect(provider.requests).toHaveLength(2));
    await idle(session);
    held.resolve(text("查完了"));
    await until(() => expect(provider.requests).toHaveLength(3));
    await idle(session);
    const report = userInputs(session).find((event) => event.payload.sessionReport);
    expect(report?.payload.origin).toBe("schedule");
    expect(provider.requests[2]?.tools.some((tool) => tool.name === "notify_user")).toBe(false);
    expect(provider.requests[2]?.messages.map((m) => JSON.stringify(m)).join(" ")).toContain(
      "查完了",
    );
  });

  it.each(["briefing", "check", "reminder"] as const)(
    "%s 定时轮次提供 notify_user",
    async (kind) => {
      const { runtime, session, queue, provider } = await openAssistant();
      queue.push(text("完成后回复"));
      const task = await runtime.saveSchedule({
        name: kind,
        kind,
        target: { assistantId: assistant.id },
        prompt: kind === "reminder" ? "喝水" : "",
        schedule: { type: "manual" },
      });
      await runtime.runSchedule(task);
      await until(() => expect(provider.requests).toHaveLength(1));
      expect(provider.requests[0]?.tools.some((tool) => tool.name === "notify_user")).toBe(true);
      await idle(session);
    },
  );

  it("检查轮次提供；用户插话后下一步起隐藏", async () => {
    const { runtime, session, queue, provider } = await openAssistant();
    const step = pause();
    queue.push(step.step, text("检查后的回复"));
    const task = await runtime.saveSchedule({
      name: "检查",
      kind: "check",
      schedule: { type: "manual" },
      target: { assistantId: assistant.id },
      prompt: "",
    });
    await runtime.runSchedule(task);
    await until(() => expect(provider.requests.length).toBeGreaterThan(0));
    expect(provider.requests[0]?.tools.some((tool) => tool.name === "notify_user")).toBe(true);
    await until(() => expect(session.isIdle()).toBe(false));
    await session.enqueueInput("queue", { text: "顺便说一句" });
    step.release(text("先通知再回复"));
    await until(() => expect(provider.requests).toHaveLength(2));
    expect(provider.requests[1]?.tools.some((tool) => tool.name === "notify_user")).toBe(false);
    await until(() => expect(session.isIdle()).toBe(true));
  });
});

describe("一律直接插话：定时、编辑与来源", () => {
  it("编辑待发条目的文字可以改模式，不能把助理的插话改回排队", async () => {
    const { session, queue, provider } = await openAssistant();
    const step = pause();
    queue.push(step.step, text("都处理了"));
    const running = session.submit({ text: "先做这个" });
    await until(() => expect(provider.requests).toHaveLength(1));
    const { id } = await session.enqueueInput("queue", { text: "插一句" });
    await session.updateInput(id, { mode: "queue", input: { text: "改过的插话" } });
    expect(modes(session)).toEqual(["steer"]);
    expect(session.pendingInputs().items[0]?.text).toBe("改过的插话");
    step.release(text("第一步"));
    await running;
    expect(completions(session)).toEqual(["done"]);
    expect(userTexts(session)).toEqual(["先做这个", "改过的插话"]);
    expect(provider.requests).toHaveLength(2);
  });

  it.each(["briefing", "check", "reminder"] as const)(
    "%s 进行中电脑和微信各发一条：同一轮送达，再次请求时工具已换，只完成一次",
    { timeout: 20_000 },
    async (kind) => {
      const chat = await openChat({ connected: ["weixin"] });
      const { runtime, session, queue, provider, weixin } = chat;
      const step = pause();
      queue.push(step.step, text("任务回复"));
      const current = required(await runtime.getAssistant());
      const task = await runtime.saveSchedule({
        target: { assistantId: current.id },
        kind,
        name: "任务",
        prompt: kind === "reminder" ? "喝水" : "",
        schedule: { type: "manual" },
      });
      await runtime.runSchedule(task);
      await until(() => expect(provider.requests).toHaveLength(1));
      await session.enqueueInput("queue", { text: "电脑补充" });
      weixin.say("微信补充");
      await until(() => expect(session.pendingInputs().items).toHaveLength(2));
      expect(session.pendingInputs().items.map((item) => item.mode)).toEqual(["steer", "steer"]);
      await until(() =>
        expect(
          session.pendingInputs().items.some((item) => item.channel?.platform === "weixin"),
        ).toBe(true),
      );
      step.release(text("任务第一段"));
      await until(() => expect(provider.requests).toHaveLength(2));
      expect(provider.requests[1]?.tools.some((tool) => tool.name === "assistant_settings")).toBe(
        true,
      );
      expect(provider.requests[1]?.tools.some((tool) => tool.name === "notify_user")).toBe(false);
      await until(() => expect(session.isIdle()).toBe(true));
      await phone(chat, "weixin").replied("任务回复");
      expect(completions(session)).toEqual(["done"]);
      expect(
        userInputs(session)
          .filter((event) => event.payload.steer)
          .map((event) => event.payload.origin),
      ).toEqual(["user", "user"]);
      await until(async () => {
        const history = await runtime.scheduleHistory(task);
        expect(history).toHaveLength(1);
        expect(history[0]?.result).toBe("done");
      });
    },
  );
});
