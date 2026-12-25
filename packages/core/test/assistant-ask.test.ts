/** ADR-0147「修订（2026-12-25）」第 3 节：助理的提问不等回答。 */
import { describe, expect, it } from "vitest";

import {
  assistant,
  call,
  calls,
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
import { replaySessionView, type RuntimeSession } from "../src/index.js";

const question = {
  questions: [
    { question: "先处理哪一个？", options: [{ label: "登录页" }, { label: "订单列表" }] },
  ],
};
const ask = () => call("ask_user", question);
const results = (session: RuntimeSession) =>
  session.durableEvents().flatMap((e) => (e.type === "tool.completed" ? [e.payload] : []));
/** 提问不应出现的临时事件 */
function watch(session: RuntimeSession) {
  const seen: string[] = [];
  session.subscribe((event) => {
    if (event.type === "question.requested") seen.push(event.type);
    if (event.type === "runtime.status" && event.payload.status === "waiting_user")
      seen.push("waiting_user");
  });
  return seen;
}

describe("助理的提问", () => {
  it("问完以 done 结束，同一批后面的调用不执行，不再请求模型", async () => {
    const { session, queue, provider } = await openAssistant();
    const waiting = watch(session);
    queue.push(calls(["ask_user", question], ["assistant_settings", { name: "不该改" }]));
    await session.submit({ text: "看着处理" });
    expect(completions(session)).toEqual(["done"]);
    expect(provider.requests).toHaveLength(1);
    expect(waiting).toEqual([]);
    expect(session.isIdle()).toBe(true);
    const [asked, skipped] = results(session);
    expect(asked).toMatchObject({ name: "ask_user", status: "ok", output: { asked: true } });
    expect(asked?.modelContent).toContain("this turn ends here");
    expect(skipped).toMatchObject({ name: "assistant_settings", status: "cancelled" });
  });

  it("用户点选项、打字、说别的事都是普通的一轮，模型看得到题目", async () => {
    const { session, queue, provider } = await openAssistant();
    for (const reply of ["登录页", "都不急", "明天天气怎么样"]) {
      queue.push(ask(), text("好"));
      await session.submit({ text: "看着处理" });
      await session.submit({ text: reply });
      const last = required(userInputs(session).at(-1));
      expect(last.payload.content).toEqual([{ type: "text", text: reply }]);
      expect(last.payload.origin).toBe("user");
      expect(last.payload.steer).toBeUndefined();
      expect(JSON.stringify(provider.requests.at(-1)?.messages)).toContain("先处理哪一个？");
    }
    expect(completions(session)).toEqual(Array.from({ length: 6 }, () => "done"));
  });

  it("没有回答时提醒照常开始", async () => {
    const { runtime, session, queue } = await openAssistant();
    queue.push(ask());
    await session.submit({ text: "看着处理" });
    queue.push(text("提醒过了"));
    const task = await runtime.saveSchedule({
      target: { assistantId: assistant.id },
      kind: "briefing",
      name: "简报",
      prompt: "",
      schedule: { type: "manual" },
    });
    expect(await runtime.runSchedule(task)).toMatchObject({ started: true });
    await until(() => {
      expect(userInputs(session)).toHaveLength(2);
    });
    await idle(session);
    expect(completions(session)).toEqual(["done", "done"]);
  });

  it("定时轮次也能提问，用户的回答来源是 user", async () => {
    const { runtime, session, queue, provider } = await openAssistant();
    queue.push(ask());
    const task = await runtime.saveSchedule({
      target: { assistantId: assistant.id },
      kind: "briefing",
      name: "简报",
      prompt: "",
      schedule: { type: "manual" },
    });
    await runtime.runSchedule(task);
    await until(() => {
      expect(completions(session)).toEqual(["done"]);
    });
    expect(provider.requests).toHaveLength(1);
    expect(results(session)[0]).toMatchObject({ name: "ask_user", status: "ok" });
    await idle(session);
    await session.submit({ text: "登录页" });
    expect(userInputs(session).map((e) => e.payload.origin)).toEqual(["schedule", "user"]);
  });

  it("提问出现前已经发出的消息接着开启下一轮", async () => {
    const { session, queue } = await openAssistant();
    const held = pause();
    queue.push(held.step, text("好"));
    const running = session.submit({ text: "看着处理" });
    await until(() => {
      expect(session.isIdle()).toBe(false);
    });
    await session.enqueueInput("steer", { text: "顺便看看构建" });
    held.release(ask());
    await running;
    await idle(session);
    expect(userTexts(session)).toEqual(["看着处理", "顺便看看构建"]);
    expect(completions(session)).toEqual(["done", "done"]);
  });

  it.each([
    ["两题", { questions: [...question.questions, ...question.questions] }],
    ["多选", { questions: [{ ...question.questions[0], multiSelect: true }] }],
    ["小标题", { questions: [{ ...question.questions[0], header: "顺序" }] }],
    ["没有选项", { questions: [{ question: "先处理哪一个？" }] }],
    ["一个选项", { questions: [{ question: "先处理哪一个？", options: [{ label: "登录页" }] }] }],
    [
      "选项说明",
      {
        questions: [
          {
            question: "哪一个？",
            options: [{ label: "甲", description: "说明" }, { label: "乙" }],
          },
        ],
      },
    ],
  ])("不接受%s，这一轮照常继续", async (_name, input) => {
    const { session, queue, provider } = await openAssistant();
    queue.push(call("ask_user", input), text("换个问法"));
    await session.submit({ text: "看着处理" });
    expect(results(session)[0]).toMatchObject({ status: "error" });
    expect(provider.requests).toHaveLength(2);
  });

  it("不进代码模式的目录，子代理没有它", async () => {
    const { session, queue, provider } = await openAssistant({
      settings: { experimental: { codeMode: true } },
    });
    queue.push(call("task", { task: "查一下" }), call("finish", { result: "ok" }), text("好"));
    await session.submit({ text: "看着处理" });
    const [first, child] = provider.requests;
    expect(first?.tools.map((tool) => tool.name)).toContain("ask_user");
    const execute = first?.tools.find((tool) => tool.name === "execute");
    expect(required(execute).description).not.toContain("### ask_user");
    expect(child?.tools.map((tool) => tool.name)).toContain("finish");
    expect(child?.tools.map((tool) => tool.name)).not.toContain("ask_user");
  });

  it("重开后日志照样打开，视图里的题目和结果一致", async () => {
    const first = await openAssistant();
    first.queue.push(ask());
    await first.session.submit({ text: "看着处理" });
    const before = replaySessionView(first.session.durableEvents()).entries;
    await first.runtime.close();
    const next = await openAssistant({ home: first.home, ws: first.ws });
    const entries = replaySessionView(next.session.durableEvents()).entries;
    expect(entries.slice(0, before.length)).toEqual(before);
    expect(entries.find((entry) => entry.kind === "tool")).toMatchObject({
      name: "ask_user",
      input: question,
      result: { output: { asked: true } },
    });
  });

  it("普通会话的提问仍然等回答", async () => {
    const { runtime, queue, provider } = await openAssistant();
    const session = await runtime.createSession({
      model: "fake/fake-1",
      permissionPreset: "bypass",
    });
    const waiting = watch(session);
    session.subscribe((event) => {
      if (event.type === "question.requested")
        void session.respondQuestion(event.payload.requestId, {
          answers: [{ selected: ["登录页"] }],
        });
    });
    const start = provider.requests.length;
    queue.push(ask(), text("好"));
    await session.submit({ text: "看着处理" });
    expect(waiting).toContain("question.requested");
    expect(provider.requests).toHaveLength(start + 2);
    expect(results(session)[0]).toMatchObject({
      status: "ok",
      output: { answers: [{ question: "先处理哪一个？", selected: ["登录页"] }] },
    });
  });
});
