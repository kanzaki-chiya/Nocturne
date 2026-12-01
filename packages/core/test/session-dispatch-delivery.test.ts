import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../src/config/index.js";
import { createRuntime, type Runtime, type RuntimeSession } from "../src/index.js";
import { createPlatform } from "../src/platform/index.js";
import { effectiveEvents, replaySessionView, type HookEntry } from "../src/protocol/index.js";
import { FakeProvider, type FakeScript } from "../src/provider/index.js";

const roots: string[] = [];
const runtimes: Runtime[] = [];
const releases: (() => void)[] = [];
const done: FakeScript = [
  { type: "text_delta", text: "完成目标工作。" },
  { type: "finish", reason: "stop" },
];
const directory = () => {
  const root = mkdtempSync(path.join(tmpdir(), "nct-dispatch-delivery-"));
  roots.push(root);
  return root;
};
const reports = (session: RuntimeSession) =>
  effectiveEvents(session.durableEvents()).filter(
    (event) => event.type === "message.user" && event.payload.sessionReport?.kind === "final",
  );
const dispatches = (session: RuntimeSession) =>
  effectiveEvents(session.durableEvents()).filter((event) => event.type === "session.dispatched");

function barrier() {
  let release: (script: FakeScript) => void = () => {
    throw new Error("屏障尚未建立");
  };
  const script = new Promise<FakeScript>((resolve) => {
    release = resolve;
  });
  const finish = () => {
    release(done);
  };
  releases.push(finish);
  return { script, finish };
}

afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const runtime of runtimes.splice(0)) await runtime.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture(withHooks = false) {
  const cwd = directory();
  const sessionsDir = directory();
  const hookFile = path.join(directory(), "hooks.jsonl");
  const config = await loadConfig(createPlatform(), {
    nocturneHome: directory(),
    env: () => undefined,
  });
  await config.setWorkspaceTrusted(cwd, true);
  const aScripts: (FakeScript | Promise<FakeScript>)[] = [];
  const bScripts: (FakeScript | Promise<FakeScript>)[] = [];
  const aProvider = new FakeProvider({ id: "a", handler: () => aScripts.shift() ?? done });
  const bProvider = new FakeProvider({ id: "b", handler: () => bScripts.shift() ?? done });
  const hook = (point: string): HookEntry => ({
    command: process.execPath,
    args: [
      "-e",
      `process.stdin.resume();process.stdin.on("end",()=>{require("fs").appendFileSync(${JSON.stringify(hookFile)},JSON.stringify({point:${JSON.stringify(point)},sessionId:process.env.NOCTURNE_SESSION_ID})+"\\n");process.stdout.write("{}")})`,
    ],
  });
  const options = {
    cwd,
    sessionsDir,
    config,
    providers: [aProvider, bProvider],
    interactive: true,
    ...(withHooks
      ? { hooks: { UserPromptSubmit: [hook("UserPromptSubmit")], TurnStart: [hook("TurnStart")] } }
      : {}),
  };
  const runtime = await createRuntime(options);
  runtimes.push(runtime);
  const a = await runtime.createSession({ model: "a/fake-1", permissionPreset: "bypass" });
  const b = await runtime.createSession({ model: "b/fake-1", permissionPreset: "bypass" });
  const send = async (from: RuntimeSession, to: RuntimeSession, scripts: typeof aScripts) => {
    scripts.push([
      {
        type: "tool_call",
        toolCallId: "send-once",
        name: "session_send",
        input: { sessionId: to.id, prompt: "完成指定目标" },
      },
      { type: "finish", reason: "tool_calls" },
    ]);
    await from.submit({ text: "派发一次然后结束本轮" });
    expect(
      from
        .durableEvents()
        .filter((event) => event.type === "tool.completed" && event.payload.name === "session_send")
        .at(-1),
    ).toMatchObject({ payload: { status: "ok" } });
  };
  return {
    a,
    b,
    aProvider,
    bProvider,
    aScripts,
    bScripts,
    runtime,
    sessionsDir,
    sendA: () => send(a, b, aScripts),
    sendB: () => send(b, a, bScripts),
    hooks: (id: string) =>
      (existsSync(hookFile)
        ? readFileSync(hookFile, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { point: string; sessionId: string })
        : []
      )
        .filter((entry) => entry.sessionId === id)
        .map((entry) => entry.point),
    other: async () => {
      const other = await createRuntime(options);
      runtimes.push(other);
      return other;
    },
  };
}

describe("ADR-0136 真实送达边界", { timeout: 20_000 }, () => {
  it("A 与 B 各真实派发一次，消费和最终回报均有来源，不因回报自动往返", async () => {
    const f = await fixture();
    await f.sendA();
    await vi.waitFor(() => expect(reports(f.a)).toHaveLength(1));
    await vi.waitFor(() => expect(f.a.isIdle() && f.b.isIdle()).toBe(true));
    await f.sendB();
    await vi.waitFor(() => expect(reports(f.b)).toHaveLength(1));
    await vi.waitFor(() => expect(f.a.isIdle() && f.b.isIdle()).toBe(true));
    for (const [from, to] of [
      [f.a, f.b],
      [f.b, f.a],
    ]) {
      if (!from || !to) throw new Error("缺少互相派发会话");
      const dispatched = dispatches(from);
      expect(dispatched).toHaveLength(1);
      const event = dispatched[0];
      if (event?.type !== "session.dispatched") throw new Error("缺少实际派发");
      expect(event.payload.targetSessionId).toBe(to.id);
      expect(
        to
          .durableEvents()
          .filter((entry) => entry.type === "message.user" && entry.payload.dispatch),
      ).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({
            dispatch: { fromSessionId: from.id, dispatchId: event.payload.dispatchId },
          }),
        }),
      ]);
      expect(reports(from)).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({
            sessionReport: expect.objectContaining({
              dispatchId: event.payload.dispatchId,
              targetSessionId: to.id,
            }),
          }),
        }),
      ]);
      expect(replaySessionView(from.durableEvents()).dispatches).toHaveLength(0);
      expect(from.pendingInputs().items).toHaveLength(0);
      expect(from.durableEvents().filter((entry) => entry.type === "turn.started")).toHaveLength(3);
    }
  });

  it("发起方忙时最终回报在同一轮安全点插入，不额外跑 TurnStart 或 UserPromptSubmit", async () => {
    const f = await fixture(true);
    const target = barrier();
    f.bScripts.push(target.script);
    await f.sendA();
    await vi.waitFor(() => expect(f.bProvider.requests).toHaveLength(1));
    const source = barrier();
    f.aScripts.push(source.script);
    const busyTurn = f.a.submit({ text: "保持当前轮次，等待安全点" });
    await vi.waitFor(() => expect(f.aProvider.requests).toHaveLength(3));
    const activeTurn = f.a
      .durableEvents()
      .filter((event) => event.type === "turn.started")
      .at(-1);
    expect(f.hooks(f.a.id)).toEqual([
      "UserPromptSubmit",
      "TurnStart",
      "UserPromptSubmit",
      "TurnStart",
    ]);
    target.finish();
    await vi.waitFor(() => expect(f.a.pendingInputs().items).toHaveLength(1));
    expect(reports(f.a)).toHaveLength(0);
    source.finish();
    await busyTurn;
    expect(reports(f.a)).toEqual([
      expect.objectContaining({
        turnId: activeTurn?.turnId,
        payload: expect.objectContaining({ steer: true }),
      }),
    ]);
    expect(f.a.durableEvents().filter((event) => event.type === "turn.started")).toHaveLength(2);
    expect(f.hooks(f.a.id)).toEqual([
      "UserPromptSubmit",
      "TurnStart",
      "UserPromptSubmit",
      "TurnStart",
    ]);
    expect(f.a.pendingInputs().items).toHaveLength(0);
  });

  it("离线来源恢复时目标已删除，暂停排入一次无正文的错误补报，不自动开轮", async () => {
    const f = await fixture();
    const target = barrier();
    f.bScripts.push(target.script);
    await f.sendA();
    await vi.waitFor(() => expect(f.bProvider.requests).toHaveLength(1));
    await f.a.close();
    target.finish();
    await vi.waitFor(() => expect(f.b.isIdle()).toBe(true));
    await f.b.close();
    // 只删除本测试在隔离 sessionsDir 下创建的目标日志。
    rmSync(path.join(f.sessionsDir, `${f.b.id}.jsonl`));
    const source = await f.runtime.resumeSession(f.a.id);
    const turns = source.durableEvents().filter((event) => event.type === "turn.started").length;
    await vi.waitFor(() => expect(source.pendingInputs().items).toHaveLength(1));
    expect(source.pendingInputs().paused).toBe(true);
    expect(source.isIdle()).toBe(true);
    expect(source.durableEvents().filter((event) => event.type === "turn.started")).toHaveLength(
      turns,
    );
    await source.resumeInputs();
    expect(reports(source)).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          sessionReport: expect.objectContaining({ status: "error" }),
          content: [
            expect.objectContaining({ text: expect.stringContaining("目标会话不存在或无法读取") }),
          ],
        }),
      }),
    ]);
    expect(JSON.stringify(reports(source))).not.toContain("完成目标工作。");
    await source.close();
    const reopened = await f.runtime.resumeSession(source.id);
    expect(reopened.pendingInputs().items).toHaveLength(0);
    expect(reports(reopened)).toHaveLength(1);
    expect(replaySessionView(reopened.durableEvents()).dispatches).toHaveLength(0);
  });

  it("来源回退至派发之前不再接收结果，目标继续原轮并最终释放锁", async () => {
    const f = await fixture();
    const target = barrier();
    f.bScripts.push(target.script);
    await f.sendA();
    await vi.waitFor(() => expect(f.bProvider.requests).toHaveLength(1));
    const dispatched = dispatches(f.a)[0];
    if (!dispatched) throw new Error("缺少派发事件");
    const user = f.a
      .durableEvents()
      .find((event) => event.type === "message.user" && event.seq < dispatched.seq);
    if (!user) throw new Error("缺少派发前的用户消息");
    // 关闭请求会因派发引用延迟；来源回退须释放该引用但不能打断目标。
    await f.b.close();
    await f.a.rewind(user.seq, "conversation");
    expect(replaySessionView(f.a.durableEvents()).dispatches).toHaveLength(0);
    expect(f.b.isIdle()).toBe(false);
    expect(f.b.durableEvents().filter((event) => event.type === "turn.completed")).toHaveLength(0);
    target.finish();
    await vi.waitFor(() =>
      expect(f.b.durableEvents().filter((event) => event.type === "turn.completed")).toEqual([
        expect.objectContaining({ payload: expect.objectContaining({ reason: "done" }) }),
      ]),
    );
    const other = await f.other();
    await vi.waitFor(async () => {
      await other.resumeSession(f.b.id);
    });
    expect(reports(f.a)).toHaveLength(0);
    expect(f.a.pendingInputs().items).toHaveLength(0);
  });

  it("真实 fork/resume 不继承未结派发，原来源仍收到最终回报", async () => {
    const f = await fixture();
    const target = barrier();
    f.bScripts.push(target.script);
    await f.sendA();
    await vi.waitFor(() => expect(f.bProvider.requests).toHaveLength(1));
    const forkId = await f.runtime.forkSession(f.a.id);
    const fork = await f.runtime.resumeSession(forkId);
    expect(replaySessionView(fork.durableEvents()).dispatches).toHaveLength(0);
    expect(fork.pendingInputs().items).toHaveLength(0);
    const forkTurns = fork.durableEvents().filter((event) => event.type === "turn.started").length;
    expect(f.b.isIdle()).toBe(false);
    target.finish();
    await vi.waitFor(() => expect(reports(f.a)).toHaveLength(1));
    await vi.waitFor(() => expect(f.a.isIdle() && f.b.isIdle()).toBe(true));
    expect(reports(fork)).toHaveLength(0);
    expect(fork.pendingInputs().items).toHaveLength(0);
    expect(fork.durableEvents().filter((event) => event.type === "turn.started")).toHaveLength(
      forkTurns,
    );
    expect(replaySessionView(f.a.durableEvents()).dispatches).toHaveLength(0);
    expect(f.b.durableEvents().filter((event) => event.type === "turn.completed")).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ reason: "done" }) }),
    ]);
  });

  it("空闲来源被回报唤醒开启新轮只跑 TurnStart，普通用户输入正常跑两个 Hook", async () => {
    const f = await fixture(true);
    const target = barrier();
    f.bScripts.push(target.script);
    await f.sendA();
    expect(f.a.isIdle()).toBe(true);
    expect(f.hooks(f.a.id)).toEqual(["UserPromptSubmit", "TurnStart"]);
    target.finish();
    await vi.waitFor(() => expect(reports(f.a)).toHaveLength(1));
    await vi.waitFor(() => expect(f.a.isIdle()).toBe(true));
    expect(f.hooks(f.a.id)).toEqual(["UserPromptSubmit", "TurnStart", "TurnStart"]);
    expect(f.a.durableEvents().filter((event) => event.type === "turn.started")).toHaveLength(2);
    await f.a.submit({ text: "用户继续输入" });
    expect(f.hooks(f.a.id)).toEqual([
      "UserPromptSubmit",
      "TurnStart",
      "TurnStart",
      "UserPromptSubmit",
      "TurnStart",
    ]);
  });
});
