/** ADR-0147 修订（2026-12-25）第 1 节：发出的消息不暂停、插话由 Core 决定、启动不了时不丢。 */
import { describe, expect, it, vi } from "vitest";

import type { FakeProvider, FakeScript } from "../src/provider/index.js";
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

  it.each(["briefing", "check"] as const)("%s 开启的一轮里排到下一轮", async (kind) => {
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
    expect(modes(session)).toEqual(["queue"]);
    step.release(call("todo_write", { items: [] }));
    await until(() => expect(completions(session)).toEqual(["done", "done"]));
    expect(userInputs(session).at(-1)?.payload).toMatchObject({ origin: "user" });
    expect(userInputs(session).at(-1)?.payload.steer).toBeUndefined();
  });

  it("会话回报开启的一轮里排到下一轮", async () => {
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
    expect(modes(session)).toEqual(["queue"]);
    step.release(text("做完了"));
    await until(() => expect(userTexts(session).at(-1)).toBe("怎么样了"));
    expect(userInputs(session).at(-1)?.payload.steer).toBeUndefined();
    await target.close();
  });

  it("要发往聊天软件的一轮里排到下一轮", { timeout: 20_000 }, async () => {
    const chat = await openChat({ connected: ["weixin"] });
    const held = Promise.withResolvers<FakeScript>();
    chat.queue.push(() => held.promise);
    chat.weixin.say("微信里问的");
    await until(() => expect(chat.provider.requests).toHaveLength(1));
    await chat.session.enqueueInput("steer", { text: "电脑上补一句" });
    expect(modes(chat.session)).toEqual(["queue"]);
    held.resolve(text("答完"));
    await phone(chat, "weixin").replied("答完");
    await until(() => expect(completions(chat.session)).toEqual(["done", "done"]));
    expect(userInputs(chat.session).map((e) => e.payload.steer === true)).toEqual([false, false]);
  });

  it("停在确认上时，等卡片处理完再送达", async () => {
    const { session, queue } = await openAssistant({ assistant: { permissionPreset: "default" } });
    queue.push(call("shell", { command: "echo hi" }), text("好"));
    const running = session.submit({ text: "跑一下" });
    await until(() =>
      expect(session.durableEvents().some((e) => e.type === "permission.requested")).toBe(true),
    );
    await session.enqueueInput("queue", { text: "换个办法" });
    await settle(50);
    expect(modes(session)).toEqual(["steer"]);
    const request = session.durableEvents().find((e) => e.type === "permission.requested");
    if (request?.type !== "permission.requested") throw new Error("没有确认");
    await session.respondPermission(request.payload.requestId, { decision: "deny" });
    await running;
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
});
