import { mkdirSync, realpathSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../src/config/index.js";
import { createRuntime, type Runtime, type RuntimeSession } from "../src/index.js";
import { createPlatform } from "../src/platform/index.js";
import * as platformModule from "../src/platform/index.js";
import {
  effectiveEvents,
  formatReadSessionOutput,
  MAX_MCP_OUTPUT_BYTES,
  replaySessionView,
  type DurableEvent,
  type PreparedInput,
} from "../src/protocol/index.js";
import {
  createSessionDispatchManager,
  type DispatchSessionHandle,
} from "../src/session-dispatch.js";
import { FakeProvider, type FakeScript } from "../src/provider/index.js";

const roots: string[] = [];
const runtimes: Runtime[] = [];
const sessions: RuntimeSession[] = [];
const directory = () => {
  const root = mkdtempSync(path.join(tmpdir(), "nct-dispatch-life-"));
  roots.push(root);
  return root;
};
const done: FakeScript = [
  { type: "text_delta", text: "完成。" },
  { type: "finish", reason: "stop" },
];
const finalReports = (session: RuntimeSession) =>
  session
    .durableEvents()
    .filter(
      (event) => event.type === "message.user" && event.payload.sessionReport?.kind === "final",
    );

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close();
  for (const runtime of runtimes.splice(0)) await runtime.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function setup(script: FakeScript = [{ type: "wait", ms: 600 }, ...done]) {
  const cwd = directory();
  const sessionsDir = directory();
  const platform = createPlatform();
  const config = await loadConfig(platform, { nocturneHome: directory(), env: () => undefined });
  await config.setWorkspaceTrusted(cwd, true);
  let action: { name: string; input: unknown } | undefined;
  const provider = new FakeProvider({
    handler: () => {
      const call = action;
      action = undefined;
      return call
        ? [
            { type: "tool_call", toolCallId: "session-action", ...call },
            { type: "finish", reason: "tool_calls" },
          ]
        : done;
    },
  });
  const targetProvider = new FakeProvider({ id: "target", scripts: [script, done, done] });
  const injection = vi.spyOn(platformModule, "createPlatform").mockReturnValue(platform);
  const runtime = await createRuntime({
    cwd,
    sessionsDir,
    config,
    providers: [provider, targetProvider],
    interactive: true,
    turn: { retryBaseDelayMs: 1 },
  }).finally(() => injection.mockRestore());
  runtimes.push(runtime);
  const source = await runtime.createSession({ model: "fake/fake-1", permissionPreset: "bypass" });
  const target = await runtime.createSession({
    model: "target/fake-1",
    permissionPreset: "default",
    client: { kind: "session", sessionId: source.id },
  });
  sessions.push(source, target);
  return {
    cwd,
    sessionsDir,
    config,
    platform,
    runtime,
    source,
    target,
    targetProvider,
    provider,
    invoke: async (name: string, input: unknown, session = source) => {
      action = { name, input };
      const seq = session.durableEvents().at(-1)?.seq ?? 0;
      await session.submit({ text: "执行会话工具" });
      return session
        .durableEvents()
        .find(
          (event) =>
            event.seq > seq && event.type === "tool.completed" && event.payload.name === name,
        );
    },
  };
}

describe("ADR-0136 派发恢复与生命周期", { timeout: 15_000 }, () => {
  it.each([false, true])("用户持有的会话不能再次恢复（曾从磁盘恢复=$0）", async (resumed) => {
    const f = await setup();
    if (resumed) {
      await f.target.close();
      sessions.push(await f.runtime.resumeSession(f.target.id));
    }
    await expect(f.runtime.resumeSession(f.target.id)).rejects.toMatchObject({
      code: "session_locked",
    });
  });

  it.each([false, true])("用户接管派发目标后保持打开（承接延迟关闭=$0）", async (deferred) => {
    const f = await setup([{ type: "wait" }]);
    if (!deferred) await f.target.close();
    await f.invoke("session_send", { sessionId: f.target.id, prompt: "等待用户接管" });
    await vi.waitFor(() => expect(f.targetProvider.waitState.waiting).toBe(1));
    if (deferred) await f.target.close();
    const target = await f.runtime.resumeSession(f.target.id);
    sessions.push(target);
    try {
      await expect(f.runtime.resumeSession(target.id)).rejects.toMatchObject({
        code: "session_locked",
      });
    } finally {
      target.interrupt();
    }
    await vi.waitFor(() => expect(finalReports(f.source)).toHaveLength(1));
    await vi.waitFor(() => expect(target.isIdle()).toBe(true));
    expect(await target.submit({ text: "接管后继续使用" })).toBe("done");
  });

  it.each([false, true])(
    "来源在目标仍活动时恢复，等待最终回报并释放引用（排队=$0）",
    async (queued) => {
      const f = await setup([{ type: "wait" }]);
      const oldTurn = queued ? f.target.submit({ text: "原有工作" }) : undefined;
      if (queued) await vi.waitFor(() => expect(f.targetProvider.waitState.waiting).toBe(1));
      await f.invoke("session_send", { sessionId: f.target.id, prompt: "派发目标" });
      await vi.waitFor(() => expect(f.targetProvider.waitState.waiting).toBe(1));
      await f.source.close();
      const source = await f.runtime.resumeSession(f.source.id);
      sessions.push(source);
      expect(f.target.isIdle()).toBe(false);
      expect(replaySessionView(source.durableEvents()).dispatches).toHaveLength(1);
      f.target.interrupt();
      await vi.waitFor(() => expect(finalReports(source)).toHaveLength(1));
      await vi.waitFor(() => expect(source.isIdle()).toBe(true));
      expect(replaySessionView(source.durableEvents()).dispatches).toHaveLength(0);
      await f.target.close();
      const other = await createRuntime({
        cwd: f.cwd,
        sessionsDir: f.sessionsDir,
        config: f.config,
        providers: [new FakeProvider({ id: "target", handler: () => done })],
      });
      runtimes.push(other);
      const unlocked = await other.resumeSession(f.target.id);
      sessions.push(unlocked);
      await oldTurn;
    },
  );
  it("回退最终回报而保留派发时，同进程暂停补报且不重复", async () => {
    const f = await setup();
    await f.invoke("session_send", { sessionId: f.target.id, prompt: "执行目标" });
    await vi.waitFor(() => expect(finalReports(f.source)).toHaveLength(1));
    await vi.waitFor(() => expect(f.source.isIdle()).toBe(true));
    const report = finalReports(f.source)[0];
    if (!report) throw new Error("缺少已送达回报");
    await f.source.rewind(report.seq, "conversation");
    await vi.waitFor(() => expect(f.source.pendingInputs().items).toHaveLength(1));
    expect(f.source.pendingInputs().paused).toBe(true);
    expect(replaySessionView(f.source.durableEvents()).dispatches).toHaveLength(1);
    await f.source.resumeInputs();
    expect(replaySessionView(f.source.durableEvents()).dispatches).toHaveLength(0);
    expect(
      effectiveEvents(f.source.durableEvents()).filter(
        (event) => event.type === "message.user" && event.payload.sessionReport?.kind === "final",
      ),
    ).toHaveLength(1);
  });

  it("最终回报已排入但落盘受阻时不复活目标引用，可由第二 Runtime 取锁", async () => {
    const f = await setup([{ type: "wait" }]);
    await f.invoke("session_send", { sessionId: f.target.id, prompt: "运行中的派发" });
    await vi.waitFor(() => expect(f.targetProvider.waitState.waiting).toBe(1));
    await f.source.close();
    const source = await f.runtime.resumeSession(f.source.id);
    sessions.push(source);
    let entered = false;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const append = f.platform.fs.appendFile.bind(f.platform.fs);
    const spy = vi
      .spyOn(f.platform.fs, "appendFile")
      .mockImplementation(async (file, text, options) => {
        if (file.endsWith(`${source.id}.jsonl`) && text.includes('"sessionReport"')) {
          entered = true;
          await barrier;
        }
        return append(file, text, options);
      });
    try {
      f.target.interrupt();
      await vi.waitFor(() => expect(entered).toBe(true));
      expect(finalReports(source)).toHaveLength(0);
      expect(replaySessionView(source.durableEvents()).dispatches).toHaveLength(1);
      await f.target.close();
      const other = await createRuntime({
        cwd: f.cwd,
        sessionsDir: f.sessionsDir,
        config: f.config,
        providers: [new FakeProvider({ id: "target", handler: () => done })],
      });
      runtimes.push(other);
      const unlocked = await other.resumeSession(f.target.id);
      sessions.push(unlocked);
      release();
      await vi.waitFor(() => expect(finalReports(source)).toHaveLength(1));
      await vi.waitFor(() => expect(source.isIdle()).toBe(true));
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it("恢复读到旧快照期间实时结束且回报尚未落盘，二次核对阻止重新 retain", async () => {
    const f = await setup(done);
    await f.invoke("session_send", { sessionId: f.target.id, prompt: "捕获真实派发事件" });
    await vi.waitFor(() => expect(finalReports(f.source)).toHaveLength(1));
    const sourceEvents = f.source
      .durableEvents()
      .filter((event) => !(event.type === "message.user" && event.payload.sessionReport));
    const targetEvents = [...f.target.durableEvents()];
    const consumed = targetEvents.find(
      (event) => event.type === "message.user" && event.payload.dispatch,
    );
    const completed = targetEvents.find(
      (event) => event.type === "turn.completed" && event.turnId === consumed?.turnId,
    );
    if (!consumed || !completed) throw new Error("缺少真实派发轮次");
    const stale = targetEvents.filter((event) => event !== completed);
    let started = false;
    let unblock!: (events: readonly DurableEvent[]) => void;
    const barrier = new Promise<readonly DurableEvent[]>((resolve) => {
      unblock = resolve;
    });
    const reports: PreparedInput[] = [];
    const warnings: unknown[] = [];
    const handle = (
      session: RuntimeSession,
      events: readonly DurableEvent[],
    ): DispatchSessionHandle => ({
      id: session.id,
      events: () => events,
      preset: () => "bypass",
      cwd: () => f.cwd,
      client: () => undefined,
      record: async () => undefined,
      deliver: async () => undefined,
      report: (input) => {
        reports.push(input);
      },
      dropReports: () => undefined,
      pendingDispatches: () => [],
      interrupt: () => undefined,
      answer: async () => undefined,
      respond: async () => undefined,
      close: async () => undefined,
      isIdle: () => false,
      onIdle: () => () => undefined,
      watch: async () => undefined,
      activity: () => ({ active: true, background: [] }),
      waiting: () => ({ permissions: [], questions: [] }),
      switchModel: async () => ({ changed: false, from: {}, to: {}, resumed: false }),
    });
    const manager = createSessionDispatchManager({
      read: async () => {
        started = true;
        return barrier;
      },
      list: async () => [],
      open: async () => undefined,
      locked: async () => false,
      create: async () => "unused",
      trust: async (cwd) => cwd,
      defaults: () => ({ permissionPreset: "default" }),
      models: () => [],
      warning: (error) => {
        warnings.push(error);
      },
    });
    manager.attach(handle(f.source, sourceEvents), true);
    await vi.waitFor(() => expect(started).toBe(true));
    manager.attach(handle(f.target, targetEvents), false);
    manager.event(f.target.id, consumed);
    manager.event(f.target.id, completed);
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    // 回报尚在待发列表，sourceEvents 故意仍保留 dispatches。
    expect(replaySessionView(sourceEvents).dispatches).toHaveLength(1);
    unblock(stale);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(reports).toHaveLength(1);
    expect(manager.deferClose(f.target.id)).toBe(false);
    expect(warnings).toEqual([]);
    await manager.shutdown();
  });

  it.each(["done", "aborted", "error"] as const)(
    "来源离线后恢复 %s 补报，终态与待发暂停分开",
    async (outcome) => {
      const script: FakeScript =
        outcome === "error"
          ? [
              { type: "wait", ms: 600 },
              { type: "throw", error: new Error("target execution failed") },
            ]
          : outcome === "aborted"
            ? [{ type: "wait" }]
            : [{ type: "wait", ms: 600 }, ...done];
      const f = await setup(script);
      await f.invoke("session_send", { sessionId: f.target.id, prompt: "执行目标" });
      await f.source.close();
      if (outcome === "aborted") f.target.interrupt();
      await vi.waitFor(() => expect(f.target.isIdle()).toBe(true));
      const source = await f.runtime.resumeSession(f.source.id);
      sessions.push(source);
      await vi.waitFor(() => expect(source.pendingInputs().items).toHaveLength(1));
      expect(source.pendingInputs().paused).toBe(true);
      const targetRequests = f.targetProvider.requests.length;
      const sourceTurns = source
        .durableEvents()
        .filter((event) => event.type === "turn.started").length;
      expect(source.isIdle()).toBe(true);
      await source.resumeInputs();
      const report = finalReports(source)[0];
      expect(report).toMatchObject({
        payload: {
          sessionReport: {
            turnOutcome: outcome,
            status: outcome === "done" ? "idle" : outcome === "error" ? "error" : "paused",
          },
        },
      });
      expect(source.durableEvents().filter((event) => event.type === "turn.started")).toHaveLength(
        sourceTurns + 1,
      );
      expect(f.targetProvider.requests).toHaveLength(targetRequests);
      await source.close();
      const again = await f.runtime.resumeSession(source.id);
      sessions.push(again);
      expect(again.pendingInputs().items).toHaveLength(0);
    },
  );

  it("真实 store 恢复 process_exited 为 aborted 的暂停补报", async () => {
    const f = await setup([{ type: "wait" }]);
    await f.invoke("session_send", { sessionId: f.target.id, prompt: "执行未完成目标" });
    await vi.waitFor(() => expect(f.targetProvider.waitState.waiting).toBe(1));
    const snapshotDir = directory();
    for (const session of [f.source, f.target]) {
      // 复制真实运行中落盘日志到独立进程快照目录；不复制文件锁。
      writeFileSync(
        path.join(snapshotDir, `${session.id}.jsonl`),
        readFileSync(path.join(f.sessionsDir, `${session.id}.jsonl`)),
      );
    }
    f.target.interrupt();
    await vi.waitFor(() => expect(f.target.isIdle()).toBe(true));
    const recovered = await createRuntime({
      cwd: f.cwd,
      sessionsDir: snapshotDir,
      config: f.config,
      providers: [
        new FakeProvider({ handler: () => done }),
        new FakeProvider({ id: "target", handler: () => done }),
      ],
    });
    runtimes.push(recovered);
    const target = await recovered.resumeSession(f.target.id);
    sessions.push(target);
    expect(target.durableEvents()).toContainEqual(
      expect.objectContaining({
        type: "turn.completed",
        payload: expect.objectContaining({
          recovered: true,
          error: expect.objectContaining({ code: "process_exited" }),
        }),
      }),
    );
    const source = await recovered.resumeSession(f.source.id);
    sessions.push(source);
    await vi.waitFor(() => expect(source.pendingInputs().items).toHaveLength(1));
    expect(source.pendingInputs().paused).toBe(true);
    expect(source.isIdle()).toBe(true);
    const turns = source.durableEvents().filter((event) => event.type === "turn.started").length;
    await source.resumeInputs();
    expect(finalReports(source)).toHaveLength(1);
    expect(finalReports(source)[0]).toMatchObject({
      payload: { sessionReport: { status: "paused", turnOutcome: "aborted" } },
    });
    expect(source.durableEvents().filter((event) => event.type === "turn.started")).toHaveLength(
      turns + 1,
    );
  });

  it("目标旧轮中断导致未消费派发暂停时结清一次，恢复输入不再重复回报", async () => {
    const f = await setup([{ type: "wait" }]);
    const oldTurn = f.target.submit({ text: "原有工作" });
    await vi.waitFor(() => expect(f.targetProvider.waitState.waiting).toBe(1));
    await f.invoke("session_send", { sessionId: f.target.id, prompt: "稍后执行" });
    expect(f.target.pendingInputs().items).toHaveLength(1);
    f.target.interrupt();
    await oldTurn;
    await vi.waitFor(() => expect(finalReports(f.source)).toHaveLength(1));
    expect(finalReports(f.source)[0]).toMatchObject({
      payload: { sessionReport: { status: "paused", turnOutcome: "aborted" } },
    });
    expect(f.target.pendingInputs().paused).toBe(true);
    await f.target.resumeInputs();
    await vi.waitFor(() => expect(f.source.isIdle()).toBe(true));
    expect(finalReports(f.source)).toHaveLength(1);
  });

  it("目标旧轮执行错误使未消费派发暂停，用户恢复不重复回报", async () => {
    const f = await setup([
      { type: "wait", ms: 250 },
      { type: "throw", error: new Error("原有轮次失败") },
    ]);
    const oldTurn = f.target.submit({ text: "原有工作" });
    await vi.waitFor(() => expect(f.targetProvider.waitState.waiting).toBe(1));
    await f.invoke("session_send", { sessionId: f.target.id, prompt: "待发工作" });
    await oldTurn;
    await vi.waitFor(() => expect(finalReports(f.source)).toHaveLength(1));
    expect(f.target.pendingInputs().paused).toBe(true);
    expect(finalReports(f.source)[0]).toMatchObject({
      payload: { sessionReport: { status: "paused", turnOutcome: "aborted" } },
    });
    await f.target.resumeInputs();
    await vi.waitFor(() => expect(f.source.isIdle()).toBe(true));
    expect(finalReports(f.source)).toHaveLength(1);
  });

  it("用户撤回未消费派发会结清来源，不中断目标原轮次", async () => {
    const f = await setup([{ type: "wait" }]);
    const oldTurn = f.target.submit({ text: "原有工作" });
    await vi.waitFor(() => expect(f.targetProvider.waitState.waiting).toBe(1));
    await f.invoke("session_send", { sessionId: f.target.id, prompt: "准备撤回" });
    const pending = f.target.pendingInputs().items[0];
    if (!pending) throw new Error("缺少待发输入");
    await f.target.cancelInput(pending.id);
    await vi.waitFor(() => expect(finalReports(f.source)).toHaveLength(1));
    expect(f.targetProvider.waitState.waiting).toBe(1);
    expect(finalReports(f.source)[0]).toMatchObject({
      payload: { sessionReport: { status: "paused", turnOutcome: "aborted" } },
    });
    f.target.interrupt();
    await oldTurn;
    expect(finalReports(f.source)).toHaveLength(1);
  });

  it("提问通知与最终回报分开送达，真实 session_answer 结算目标问题", async () => {
    const f = await setup([
      { type: "wait", ms: 100 },
      {
        type: "tool_call",
        toolCallId: "ask",
        name: "ask_user",
        input: {
          questions: [
            {
              question: "选择验收方式",
              options: [
                { label: "自动", description: "自动检查" },
                { label: "人工", description: "人工检查" },
              ],
              multiSelect: false,
            },
          ],
        },
      },
      { type: "finish", reason: "tool_calls" },
    ]);
    let requestId = "";
    f.target.subscribe((event) => {
      if (event.type === "question.requested") requestId = event.payload.requestId;
    });
    await f.invoke("session_send", { sessionId: f.target.id, prompt: "先提问再结束" });
    await vi.waitFor(() => expect(requestId).not.toBe(""));
    await vi.waitFor(() =>
      expect(
        f.source
          .durableEvents()
          .some(
            (event) =>
              event.type === "message.user" && event.payload.sessionReport?.kind === "question",
          ),
      ).toBe(true),
    );
    expect(replaySessionView(f.source.durableEvents()).dispatches).toHaveLength(1);
    const questionReport = f.source
      .durableEvents()
      .find(
        (event) =>
          event.type === "message.user" && event.payload.sessionReport?.kind === "question",
      );
    const questionText =
      questionReport?.type === "message.user" && questionReport.payload.content[0]?.type === "text"
        ? questionReport.payload.content[0].text
        : "";
    const questionLines = questionText.split("\n");
    // 首行是 <session-report …>，正文首行是题目，requestId 只在后面的行
    expect(questionLines[1]).toBe("选择验收方式");
    expect(questionLines[1]).not.toContain("requestId");
    expect(questionLines.slice(2)).toContain(`requestId: ${requestId}`);
    // 提问通知会唤醒来源跑一轮，等它结束再提交
    await vi.waitFor(() => expect(f.source.isIdle()).toBe(true));
    const answered = await f.invoke("session_answer", {
      sessionId: f.target.id,
      requestId,
      answers: [{ selected: ["自动"] }],
    });
    expect(answered).toMatchObject({ payload: { status: "ok" } });
    await vi.waitFor(() => expect(finalReports(f.source)).toHaveLength(1));
    expect(replaySessionView(f.source.durableEvents()).dispatches).toHaveLength(0);
  });

  it("派发信任：有配置先出现在授权页，信任后立即可开", async () => {
    const f = await setup(done);
    const cwd = realpathSync.native(directory());
    const start = () => f.invoke("session_start", { cwd, prompt: "检查", model: "target/fake-1" });
    mkdirSync(path.join(cwd, ".nocturne"));
    writeFileSync(path.join(cwd, ".nocturne", "config.json"), "{}");
    expect(await start()).toMatchObject({
      payload: { error: { code: "workspace_untrusted", message: expect.stringContaining(cwd) } },
    });
    expect(await f.runtime.listGrantWorkspaces()).toContainEqual({
      workspace: cwd,
      trusted: false,
      grantCount: 0,
      hasProjectConfig: true,
    });
    await f.runtime.setWorkspaceTrusted({ workspace: cwd, trusted: true });
    expect(await start()).toMatchObject({ payload: { status: "ok" } });
    await vi.waitFor(() => expect(finalReports(f.source)).toHaveLength(1));
  });
  it("派发信任：无项目配置无需信任", async () => {
    const f = await setup(done);
    expect(
      await f.invoke("session_start", { cwd: directory(), prompt: "检查", model: "target/fake-1" }),
    ).toMatchObject({ payload: { status: "ok" } });
    await vi.waitFor(() => expect(finalReports(f.source)).toHaveLength(1));
  });
  it("无效目标、子会话、提权及跨进程锁返回明确错误", async () => {
    const f = await setup(done);
    expect(
      await f.invoke("session_send", { sessionId: f.source.id, prompt: "self" }),
    ).toMatchObject({ payload: { status: "error", error: { code: "invalid_input" } } });
    const child = await f.runtime.createSession({
      model: "fake/fake-1",
      parent: { sessionId: f.target.id, callId: "child" },
    });
    sessions.push(child);
    expect(await f.invoke("session_read", { sessionId: child.id })).toMatchObject({
      payload: {
        status: "error",
        error: { code: "invalid_input", message: expect.stringContaining(f.target.id) },
      },
    });
    const low = await f.runtime.createSession({
      model: "fake/fake-1",
      permissionPreset: "default",
    });
    sessions.push(low);
    expect(
      await f.invoke(
        "session_start",
        { cwd: f.cwd, prompt: "elevated", permissionPreset: "bypass" },
        low,
      ),
    ).toMatchObject({ payload: { status: "error", error: { code: "invalid_input" } } });
    await f.target.close();
    const other = await createRuntime({
      cwd: f.cwd,
      sessionsDir: f.sessionsDir,
      config: f.config,
      providers: [new FakeProvider({ id: "target", handler: () => done })],
    });
    runtimes.push(other);
    sessions.push(await other.resumeSession(f.target.id));
    expect(
      await f.invoke("session_send", { sessionId: f.target.id, prompt: "locked" }),
    ).toMatchObject({ payload: { status: "error", error: { code: "session_locked" } } });
  });

  it("过期代答暂开的目标释放锁，用户持有目标不释放", async () => {
    const f = await setup();
    await f.target.close();
    const event = await f.invoke("session_respond_permission", {
      sessionId: f.target.id,
      requestId: "expired",
      reply: { decision: "deny" },
    });
    expect(event).toMatchObject({
      payload: { status: "error", error: { code: "unknown_request" } },
    });
    const other = await createRuntime({
      cwd: f.cwd,
      sessionsDir: f.sessionsDir,
      config: f.config,
      providers: [new FakeProvider({ id: "target", handler: () => done })],
    });
    runtimes.push(other);
    let opened: RuntimeSession | undefined;
    await vi.waitFor(async () => {
      opened = await other.resumeSession(f.target.id);
    });
    if (!opened) throw new Error("Runtime 未恢复目标会话");
    sessions.push(opened);
    await opened.close();
    const userTarget = await f.runtime.resumeSession(f.target.id);
    sessions.push(userTarget);
    await f.invoke("session_answer", {
      sessionId: userTarget.id,
      requestId: "expired",
      answers: [],
    });
    await expect(other.resumeSession(userTarget.id)).rejects.toMatchObject({
      code: "session_locked",
    });
  });

  it("Runtime 关闭收束用户已请求关闭的在途目标", async () => {
    const f = await setup([{ type: "wait" }]);
    await f.invoke("session_send", { sessionId: f.target.id, prompt: "执行目标" });
    await vi.waitFor(() => expect(f.targetProvider.waitState.waiting).toBe(1));
    await f.target.close();
    expect(f.targetProvider.waitState.waiting).toBe(1);
    await f.runtime.close();
    expect(f.targetProvider.waitState.waiting).toBe(0);
    expect(
      f.target.durableEvents().filter((event) => event.type === "turn.completed"),
    ).toHaveLength(1);
    const other = await createRuntime({
      cwd: f.cwd,
      sessionsDir: f.sessionsDir,
      config: f.config,
      providers: [new FakeProvider({ id: "target", handler: () => done })],
    });
    runtimes.push(other);
    sessions.push(await other.resumeSession(f.target.id));
    expect(finalReports(f.source).length).toBeLessThanOrEqual(1);
  });

  it("session_list 包含组曲指挥，普通、定时与组曲顶层注册工具", async () => {
    const f = await setup();
    const suite = await f.runtime.createSuite({
      name: "派发验收",
      workspaces: [f.cwd],
      model: "fake/fake-1",
      permissionPreset: "bypass",
      threadDefaults: { model: "fake/fake-1", preset: "general", isolated: false },
    });
    const coordinator = await f.runtime.openSuite(suite.id);
    sessions.push(coordinator);
    const event = await f.invoke("session_list", {});
    expect(event).toMatchObject({
      payload: {
        status: "ok",
        output: expect.arrayContaining([
          expect.objectContaining({ sessionId: suite.coordinatorSessionId }),
        ]),
      },
    });
    const tools = [
      "session_list",
      "session_read",
      "model_list",
      "session_start",
      "session_send",
      "session_interrupt",
      "session_answer",
      "session_respond_permission",
    ];
    const scheduled = await f.runtime.createSession({
      model: "fake/fake-1",
      permissionPreset: "default",
      schedule: {
        taskId: "dispatch-registration",
        scheduledAt: new Date().toISOString(),
        trigger: "manual",
      },
    });
    sessions.push(scheduled);
    for (const session of [f.source, scheduled, coordinator])
      expect(session.describeContext().request.tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(tools),
      );
  });

  it.each([
    { current: "auto-edit", userDefault: "read-only", expected: "read-only" },
    { current: "default", userDefault: "bypass", expected: "default" },
  ] as const)(
    "默认预设从 $current 与 $userDefault 取低，确认与创建一致",
    async ({ current, userDefault, expected }) => {
      const f = await setup(done);
      await f.config.updateSettings({
        "permissions.preset": userDefault as "read-only" | "bypass",
      });
      const source = await f.runtime.createSession({
        model: "fake/fake-1",
        permissionPreset: current,
      });
      sessions.push(source);
      source.subscribe((event) => {
        if (event.type === "permission.requested")
          void source.respondPermission(event.payload.requestId, { decision: "allow" });
      });
      const result = await f.invoke(
        "session_start",
        {
          cwd: f.cwd,
          prompt: "核对缺省权限\n原样第二行",
          title: "权限取低",
          model: "target/fake-1",
        },
        source,
      );
      expect(result).toMatchObject({ payload: { status: "ok" } });
      const confirmation = source
        .durableEvents()
        .find((event) => event.type === "permission.requested");
      expect(confirmation).toMatchObject({
        payload: {
          subjects: [
            expect.objectContaining({ detail: expect.stringContaining(`权限预设：${expected}`) }),
          ],
        },
      });
      if (result?.type !== "tool.completed") throw new Error("缺少工具结果");
      const id = (result.payload.output as { sessionId: string }).sessionId;
      const created: unknown = JSON.parse(
        readFileSync(path.join(f.sessionsDir, `${id}.jsonl`), "utf8").split("\n")[0] ?? "",
      );
      expect(created).toMatchObject({
        type: "session.created",
        payload: { permissionPreset: expected, client: { kind: "session", sessionId: source.id } },
      });
    },
  );

  it.each([
    { permissionPreset: "read-only", expected: "read-only" },
    { permissionPreset: undefined, expected: "default" },
  ])(
    "session_start 实际确认含有效预设 $expected 与原样多行 prompt",
    async ({ permissionPreset, expected }) => {
      const f = await setup();
      const source = await f.runtime.createSession({
        model: "fake/fake-1",
        permissionPreset: "default",
      });
      sessions.push(source);
      source.subscribe((event) => {
        if (event.type === "permission.requested")
          void source.respondPermission(event.payload.requestId, { decision: "deny" });
      });
      const prompt = '第一行原文\n\n第二行：完整消息与引号 "原样"';
      await f.invoke(
        "session_start",
        {
          cwd: f.cwd,
          title: "验收目标",
          prompt,
          model: "target/fake-1",
          ...(permissionPreset ? { permissionPreset } : {}),
        },
        source,
      );
      const request = source.durableEvents().find((event) => event.type === "permission.requested");
      expect(request).toMatchObject({
        payload: {
          subjects: [
            expect.objectContaining({ detail: expect.stringContaining(`验收目标\n工作区：`) }),
          ],
        },
      });
      if (request?.type !== "permission.requested") throw new Error("缺少真实启动确认");
      expect(request.payload.subjects[0]?.detail).toContain(`权限预设：${expected}`);
      expect(request.payload.subjects[0]?.detail).toContain(prompt);
    },
  );

  it("双向读取通过同一 Runtime，避免恢复目标和会话锁", async () => {
    const f = await setup();
    const other = await f.runtime.createSession({
      model: "fake/fake-1",
      permissionPreset: "bypass",
    });
    sessions.push(other);
    await other.submit({ text: "另一会话第一轮" });
    expect(await f.invoke("session_read", { sessionId: other.id })).toMatchObject({
      payload: { status: "ok" },
    });
    expect(await f.invoke("session_read", { sessionId: f.source.id }, other)).toMatchObject({
      payload: { status: "ok" },
    });
  });

  it("session_read 的 modelContent 与桥的 nocturne_read_session 逐字一致，其余会话工具照旧编码一次", async () => {
    const f = await setup(done);
    const other = await f.runtime.createSession({
      model: "fake/fake-1",
      permissionPreset: "bypass",
    });
    sessions.push(other);
    await other.submit({ text: '另一会话第一轮\n第二行 "引号"' });
    const read = await f.invoke("session_read", { sessionId: other.id });
    if (read?.type !== "tool.completed") throw new Error("缺少读取结果");
    // 桥对空闲目标的调用参数（bridge.ts handleReadSession：turns 缺省 3、无待发、未暂停、64 KB）
    const bridge = formatReadSessionOutput(replaySessionView(other.durableEvents()), {
      sessionId: other.id,
      turns: 3,
      pendingCount: 0,
      paused: false,
      maxBytes: MAX_MCP_OUTPUT_BYTES,
    });
    expect(read.payload.modelContent).toBe(bridge);
    expect(read.payload.modelContent.startsWith('{\n  "sessionId": ')).toBe(true);
    expect(JSON.parse(read.payload.modelContent)).toMatchObject({
      sessionId: other.id,
      turns: [expect.anything()],
    });

    const list = await f.invoke("session_list", {});
    const models = await f.invoke("model_list", {});
    const send = await f.invoke("session_send", { sessionId: f.target.id, prompt: "编码核对" });
    for (const event of [list, models, send]) {
      if (event?.type !== "tool.completed") throw new Error("缺少工具结果");
      expect(event.payload.status).toBe("ok");
      expect(typeof event.payload.output).toBe("object");
      expect(event.payload.modelContent).toBe(JSON.stringify(event.payload.output));
    }
  });
});
