/** ADR-0147 修订（2026-12-25）第 4 节：助理盯着别处开启的会话，停下来时回报一次。 */
import { cpSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createPlatform } from "../src/platform/index.js";
import type { FakeScript } from "../src/provider/index.js";
import {
  decodeDurableEvent,
  encodeDurableEvent,
  replaySessionView,
  type DurableEvent,
  type SessionReportDelivery,
} from "../src/protocol/index.js";
import { createRuntime, type CreateSessionOptions, type RuntimeSession } from "../src/index.js";
import { openChat, phone, scripted as chatScripted } from "./assistant-chat-harness.js";
import {
  assistant,
  call,
  tmp,
  idle,
  openAssistant,
  pause,
  required,
  scripted,
  text,
  until,
  userInputs,
} from "./assistant-harness.js";

const opened: RuntimeSession[] = [];
afterEach(async () => {
  for (const session of opened.splice(0)) await session.close().catch(() => undefined);
});

interface Report extends SessionReportDelivery {
  body: string;
}
const reports = (session: RuntimeSession): Report[] =>
  userInputs(session).flatMap(({ payload }) =>
    payload.sessionReport
      ? [
          {
            ...payload.sessionReport,
            body: payload.content.map((c) => (c.type === "text" ? c.text : "")).join(""),
          },
        ]
      : [],
  );
const open = (session: RuntimeSession) => replaySessionView(session.durableEvents()).dispatches;
const eventsOf = (session: RuntimeSession, type: DurableEvent["type"]) =>
  session.durableEvents().filter((e) => e.type === type);

async function setup(
  options: Parameters<typeof openAssistant>[0] = {},
  session: Partial<CreateSessionOptions> = {},
) {
  const target = scripted("target");
  const a = await openAssistant({ providers: [target.provider], ...options });
  const other = await a.runtime.createSession({
    model: "target/fake-1",
    cwd: a.ws,
    permissionPreset: "default",
    ...session,
  });
  opened.push(other);
  const manage = async (action: string, input: Record<string, unknown> = {}) => {
    a.queue.push(call("session_manage", { action, sessionId: other.id, ...input }), text("好"));
    await a.session.submit({ text: action });
    const done = a.session.durableEvents().findLast((e) => e.type === "tool.completed");
    if (done?.type !== "tool.completed") throw new Error("没有工具结果");
    return done.payload;
  };
  /** 用户自己在那个会话里开启一轮，停在 step */
  const working = async (value = "做一件长事") => {
    const step = pause();
    target.queue.push(step.step);
    const before = target.provider.requests.length;
    const running = other.submit({ text: value });
    await until(() => expect(target.provider.requests).toHaveLength(before + 1));
    return { ...step, running };
  };
  return { ...a, target, other, manage, working };
}
/** 命令在各平台都要能跑一会儿 */
const sleep = (ms: number) =>
  process.platform === "win32" ? `Start-Sleep -Milliseconds ${ms}` : `sleep ${ms / 1000}`;

describe("盯会话", { timeout: 20_000 }, () => {
  it("登记后别处开启的一轮正常结束时回报一次，然后自动结束", async () => {
    const f = await setup();
    const turn = await f.working();
    expect((await f.manage("watch")).output).toMatchObject({
      sessionId: f.other.id,
      watching: true,
      status: "running",
    });
    expect(open(f.session)).toMatchObject([{ targetSessionId: f.other.id, action: "watch" }]);
    expect(eventsOf(f.session, "session.watched")[0]?.turnId).toBeDefined();
    turn.release(text("都改完了"));
    await until(() => expect(reports(f.session)).toHaveLength(1));
    expect(reports(f.session)[0]).toMatchObject({
      kind: "final",
      status: "idle",
      turnOutcome: "done",
    });
    expect(reports(f.session)[0]?.body).toContain("都改完了");
    expect(userInputs(f.session).at(-1)?.payload.origin).toBe("user");
    await idle(f.session);
    expect(open(f.session)).toEqual([]);
    // 已经结束，之后的轮次不再回报
    f.target.queue.push(text("另一件"));
    await f.other.submit({ text: "再来" });
    await idle(f.session);
    expect(reports(f.session)).toHaveLength(1);
  });

  it.each([
    ["出错", "error", "error"],
    ["中断", "paused", "aborted"],
  ])("%s时照实回报", async (_, status, outcome) => {
    const f = await setup();
    const turn = await f.working();
    await f.manage("watch");
    if (outcome === "aborted") f.other.interrupt();
    turn.release([{ type: "throw", error: new Error("simulated failure") }]);
    await until(() => expect(reports(f.session)).toHaveLength(1));
    expect(reports(f.session)[0]).toMatchObject({ kind: "final", status, turnOutcome: outcome });
  });

  it("中途等确认和提问各回报一次，结束时再报一次", async () => {
    const f = await setup();
    const turn = await f.working();
    await f.manage("watch");
    f.target.queue.push(call("ask_user", { questions: [{ question: "用哪个分支？" }] }));
    turn.release(call("shell", { command: "echo hi" }));
    await until(() => expect(reports(f.session)).toHaveLength(1));
    expect(reports(f.session)[0]).toMatchObject({
      kind: "permission",
      status: "waiting_for_permission",
    });
    expect(reports(f.session)[0]?.body).toContain("echo hi");
    let question = "";
    f.other.subscribe((e) => {
      if (e.type === "question.requested") question = e.payload.requestId;
    });
    const asked = f.other.durableEvents().find((e) => e.type === "permission.requested");
    if (asked?.type !== "permission.requested") throw new Error("没有确认");
    await f.other.respondPermission(asked.payload.requestId, { decision: "deny" });
    await until(() => expect(reports(f.session)).toHaveLength(2));
    expect(reports(f.session)[1]).toMatchObject({ kind: "question", status: "waiting_for_answer" });
    expect(reports(f.session)[1]?.body).toContain("用哪个分支？");
    f.target.queue.push(text("好了"));
    await f.other.respondQuestion(question, { answers: [{ selected: [], text: "main" }] });
    await turn.running;
    await until(() => expect(reports(f.session)).toHaveLength(3));
    expect(reports(f.session)[2]).toMatchObject({ kind: "final", turnOutcome: "done" });
  });

  it("登记时已经在等确认的写进工具结果，不再另发", async () => {
    const f = await setup();
    f.target.queue.push(call("shell", { command: "echo hi" }), text("完"));
    const running = f.other.submit({ text: "跑" });
    const asked = () => f.other.durableEvents().find((e) => e.type === "permission.requested");
    await until(() => expect(asked()).toBeDefined());
    const { output } = await f.manage("watch");
    expect(output).toMatchObject({ watching: true, status: "waiting_for_permission" });
    expect(JSON.stringify(output)).toContain("echo hi");
    const request = asked();
    if (request?.type !== "permission.requested") throw new Error("没有确认");
    await f.other.respondPermission(request.payload.requestId, { decision: "deny" });
    await running;
    await until(() => expect(reports(f.session)).toHaveLength(1));
    expect(reports(f.session)[0]?.kind).toBe("final");
  });

  it("结束时还有排队的消息：等它们跑完才报，用户暂停着的不算", async () => {
    const f = await setup();
    const turn = await f.working();
    await f.manage("watch");
    const next = pause();
    f.target.queue.push(next.step);
    await f.other.enqueueInput("queue", { text: "第二件" });
    turn.release(text("第一件好了"));
    await until(() => expect(f.target.provider.requests).toHaveLength(2));
    expect(reports(f.session)).toEqual([]);
    await f.other.enqueueInput("queue", { text: "第三件" });
    f.other.interrupt();
    next.release(text("晚了"));
    await until(() => expect(reports(f.session)).toHaveLength(1));
    expect(f.other.pendingInputs()).toMatchObject({ paused: true, items: [{ text: "第三件" }] });
    expect(reports(f.session)[0]).toMatchObject({ status: "paused", turnOutcome: "aborted" });
  });

  it("结束时还有后台命令：照样回报并列出命令", async () => {
    const f = await setup({ background: true }, { permissionPreset: "bypass" });
    const turn = await f.working();
    await f.manage("watch");
    f.target.queue.push(text("测试在后台跑"));
    turn.release(call("shell", { command: sleep(60_000), name: "全量测试", background: true }));
    await until(() => expect(reports(f.session)).toHaveLength(1));
    expect(f.other.isIdle()).toBe(false);
    expect(reports(f.session)[0]?.body).toContain("测试在后台跑");
    expect(reports(f.session)[0]?.body).toContain("仍在运行的后台任务：\n- 命令 全量测试");
  });

  it("只剩后台命令时也能登记，命令结束带出的下一轮做完才报", async () => {
    const f = await setup({ background: true }, { permissionPreset: "bypass" });
    f.target.queue.push(
      call("shell", { command: sleep(1500), name: "测试", background: true }),
      text("先结束这一轮"),
    );
    await f.other.submit({ text: "后台跑测试" });
    expect((await f.manage("watch")).output).toMatchObject({
      watching: true,
      background: ["命令 测试"],
    });
    await idle(f.session);
    expect(reports(f.session)).toEqual([]);
    f.target.queue.push(text("测试通过，收工"));
    await until(() => expect(f.other.isIdle()).toBe(true));
    await until(() => expect(reports(f.session)).toHaveLength(1));
    expect(reports(f.session)[0]?.body).toContain("测试通过，收工");
    expect(reports(f.session)[0]?.body).not.toContain("后台任务");
  });

  it("只剩后台命令时登记，用户停掉命令、没有下一轮，也会回报", async () => {
    const f = await setup({ background: true }, { permissionPreset: "bypass" });
    f.target.queue.push(
      call("shell", { command: sleep(60_000), name: "服务", background: true }),
      text("服务开着"),
    );
    await f.other.submit({ text: "开服务" });
    await f.manage("watch");
    await f.other.shellKill(required(f.other.shellTasks()[0]).taskId);
    await until(() => expect(reports(f.session)).toHaveLength(1));
    expect(reports(f.session)[0]?.body).toContain("服务开着");
  });

  it("目标已经停下来时不登记，返回状态和最近一轮的结局", async () => {
    const f = await setup();
    f.target.queue.push(text("早就好了"));
    await f.other.submit({ text: "做" });
    expect((await f.manage("watch")).output).toMatchObject({
      watching: false,
      status: "idle",
      lastTurn: "done",
    });
    // 没有打开的会话不为了盯它而打开
    await f.other.close();
    expect((await f.manage("watch")).output).toMatchObject({ watching: false, lastTurn: "done" });
    expect(await f.runtime.resumeSession(f.other.id).then((s) => (opened.push(s), s.id))).toBe(
      f.other.id,
    );
    expect(eventsOf(f.session, "session.watched")).toEqual([]);
  });

  it("由别的进程打开时报 session_locked", async () => {
    const f = await setup();
    await f.other.close();
    const elsewhere = await createRuntime({
      cwd: f.ws,
      sessionsDir: createPlatform().paths.join(f.home, "sessions"),
      providers: [scripted("target").provider],
      interactive: true,
    });
    const held = await elsewhere.resumeSession(f.other.id);
    try {
      expect((await f.manage("watch")).error?.code).toBe("session_locked");
      expect(eventsOf(f.session, "session.watched")).toEqual([]);
    } finally {
      await held.close();
      await elsewhere.close();
    }
  });

  it("已经在盯或有没结束的派发时不重复登记，同一轮只报一次", async () => {
    const f = await setup();
    const turn = await f.working();
    await f.manage("watch");
    expect((await f.manage("watch")).output).toMatchObject({ watching: true, note: /已经在盯/ });
    expect(eventsOf(f.session, "session.watched")).toHaveLength(1);
    // 盯着的同时又派发：最后一轮由派发回报，盯着的那份只结清
    f.queue.push(call("session_send", { sessionId: f.other.id, prompt: "顺便改一下" }), text("好"));
    await f.session.submit({ text: "再派一件" });
    f.target.queue.push(text("顺便改好了"));
    turn.release(text("原来的做完了"));
    await until(() => expect(open(f.session)).toEqual([]));
    await idle(f.session);
    expect(reports(f.session).map((r) => r.kind)).toEqual(["final"]);
    expect(reports(f.session)[0]?.body).toContain("顺便改好了");
    expect(eventsOf(f.session, "session.unwatched")).toHaveLength(1);
  });

  it("取消后不再回报", async () => {
    const f = await setup();
    const turn = await f.working();
    await f.manage("watch");
    expect((await f.manage("unwatch")).output).toMatchObject({ watching: false });
    expect(open(f.session)).toEqual([]);
    turn.release(text("做完"));
    await turn.running;
    await idle(f.other);
    await idle(f.session);
    expect(reports(f.session)).toEqual([]);
  });

  it("盯着时目标的客户端关掉它，仍然跑完并回报", async () => {
    const f = await setup();
    const turn = await f.working();
    await f.manage("watch");
    await f.other.close();
    turn.release(text("照样做完"));
    await until(() => expect(reports(f.session)).toHaveLength(1));
    expect(reports(f.session)[0]?.body).toContain("照样做完");
  });

  it.each(["正常退出", "突然退出"])("%s时被中断的，重开后按中断回报一次", async (way) => {
    const f = await setup();
    f.target.queue.push([{ type: "text_delta", text: "做到一半" }, { type: "wait" }]);
    void f.other.submit({ text: "长事" });
    await until(() => expect(f.target.provider.waitState.waiting).toBe(1));
    await f.manage("watch");
    let home = f.home;
    if (way === "正常退出") {
      await f.other.close();
      await f.runtime.close();
    } else {
      // 复制一份还没写完的日志，等于进程在这一刻消失
      home = tmp("nct-ah-crash-");
      cpSync(f.home, home, { recursive: true });
      for (const name of readdirSync(home, { recursive: true, encoding: "utf8" }))
        if (name.endsWith(".lock")) rmSync(path.join(home, name));
    }
    const next = await openAssistant({
      home,
      ws: f.ws,
      providers: [scripted("target").provider],
    });
    await until(() => expect(reports(next.session)).toHaveLength(1));
    expect(reports(next.session)[0]).toMatchObject({
      kind: "final",
      status: "paused",
      turnOutcome: "aborted",
    });
    await idle(next.session);
    expect(open(next.session)).toEqual([]);
    // 含新事件的日志逐行可读，重放与实时一致
    const events = next.session.durableEvents();
    expect(events.some((e) => e.type === "session.watched")).toBe(true);
    expect(events.map((e) => decodeDurableEvent(encodeDurableEvent(e)))).toEqual(events);
    expect(replaySessionView(events).dispatches).toEqual([]);
  });

  it("read-only 预设也放行，用户规则可以收紧", async () => {
    const f = await setup({ assistant: { permissionPreset: "read-only" } });
    const turn = await f.working();
    expect((await f.manage("watch")).output).toMatchObject({ watching: true });
    expect(f.session.durableEvents().some((e) => e.type === "permission.requested")).toBe(false);
    turn.release(text("完"));
    await until(() => expect(reports(f.session)).toHaveLength(1));
  });

  it("助理自己、助理段和子会话不能盯", async () => {
    const f = await setup();
    f.queue.push(call("session_manage", { action: "watch", sessionId: f.session.id }), text("好"));
    await f.session.submit({ text: "盯自己" });
    const done = f.session.durableEvents().findLast((e) => e.type === "tool.completed");
    expect(done?.type === "tool.completed" && done.payload.status).toBe("error");
  });

  it("活动里列出盯着的会话", async () => {
    const f = await setup();
    const turn = await f.working();
    await f.manage("watch");
    expect((await f.runtime.getAssistant(assistant.id))?.dispatched).toContain(f.other.id);
    turn.release(text("完"));
    await until(() => expect(reports(f.session)).toHaveLength(1));
  });

  it("从聊天软件发起的，回报发回那个聊天", async () => {
    const main = chatScripted();
    const target = chatScripted("target");
    const chat = await openChat({
      connected: ["weixin"],
      providers: [main.provider, target.provider],
      assistant: { permissionPreset: "bypass" },
    });
    const other = await chat.runtime.createSession({ model: "target/fake-1", cwd: chat.ws });
    opened.push(other);
    const step = Promise.withResolvers<FakeScript>();
    target.queue.push(() => step.promise);
    void other.submit({ text: "长事" });
    await until(() => expect(target.provider.requests).toHaveLength(1));
    main.queue.push(
      call("session_manage", { action: "watch", sessionId: other.id }),
      text("我盯着"),
      text("那边做完了"),
    );
    const weixin = phone(chat, "weixin");
    weixin.say("帮我盯着");
    await weixin.replied("我盯着");
    step.resolve(text("完成"));
    await weixin.replied("那边做完了");
  });
});
