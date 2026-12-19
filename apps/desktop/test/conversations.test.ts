import {
  createMemoryTransportPair,
  createRpcClient,
  type RpcClient,
  type LineTransport,
} from "@nocturne/rpc/client";
import {
  createSessionView,
  replaySessionView,
  type DurableEvent,
  type RuntimeEvent,
  type TurnChanges,
} from "@nocturne/core/protocol";
import { describe, expect, it, vi } from "vitest";

import {
  activeConversationCount,
  Conversations,
  conversationStatus,
  type OpenConversation,
} from "../src/conversations";

/**
 * 单后台假池（ADR-0051）：ensure 第一次调用建起唯一一个 client，
 * 之后复用它；crash() 模拟进程退出，下一次 ensure 起新进程。
 * deferResume 里的会话：resumeSession 收到后不立即应答，由 releaseResume 放行，
 * 用来模拟「先发出的打开请求晚返回」。
 */
function fixture(
  lockedId?: string,
  rejectSubmit = false,
  failResume?: ReadonlySet<string>,
  deferResume?: ReadonlySet<string>,
  /** rejectSubmit 时替换默认的错误（message + data 覆盖） */
  submitError?: { message: string; data?: Record<string, unknown> },
  /** 会话事件回调（订阅 live 边界测试用：记录 sessionId/event/live） */
  onEvent?: (sessionId: string, event: RuntimeEvent, live: boolean) => void,
  /** 扣住 session.subscribe 的响应：用来制造「回放期间到达」的事件 */
  deferSubscribe?: ReadonlySet<string>,
) {
  let client: RpcClient | undefined;
  let server: LineTransport | undefined;
  /** 会话所在的工作区（打开时记录；事件回放按会话路由，与真实后台一致） */
  const opened = new Map<string, string>();
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const turns = new Map<string, unknown>();
  const seqs = new Map<string, number>();
  const stalled = new Map<string, { id: unknown }>();
  /** 被扣住的 session.subscribe 响应（releaseSubscribe 放行） */
  const stalledSub = new Map<string, { id: unknown }>();
  const deferredClose = new Set<string>();
  const stalledClose = new Map<string, { id: unknown }>();
  const deferredMutations = new Map<string, () => void>();
  const holdMutations = new Set<string>();
  const heldSubmits = new Map<string, { id: unknown; text: string }>();
  const heldEnqueues = new Map<string, { id: unknown }>();
  let holdUserMessage = false;
  let holdEnqueueFlag = false;
  let changes: TurnChanges[] = [];
  let changesError = false;
  /** crash 后为 true：failResume 只在重建的新后台生效 */
  let afterCrash = false;
  let historyBoundarySupported = false;
  const rejectedBoundaries = new Set<string>();
  let nextSession = 1;
  const pool = {
    ensure: vi.fn(async () => {
      if (client !== undefined) return client;
      const [transport, serverEnd] = createMemoryTransportPair();
      server = serverEnd;
      serverEnd.onLine((line) => {
        const request = JSON.parse(line) as {
          id: unknown;
          method: string;
          params: Record<string, unknown>;
        };
        calls.push({ method: request.method, params: request.params });
        const id = String(request.params.sessionId ?? `new-${nextSession++}`);
        let result: unknown = null;
        const sendResult = () =>
          serverEnd.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
        if (holdMutations.has(request.method)) {
          deferredMutations.set(request.method, sendResult);
          return;
        }
        if (request.method === "runtime.resumeSession" && deferResume?.has(id) === true) {
          stalled.set(id, { id: request.id });
          return;
        }
        if (
          request.method === "runtime.resumeSession" &&
          failResume?.has(id) === true &&
          afterCrash
        ) {
          serverEnd.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              error: { code: -32004, message: "会话日志已损坏", data: { code: "io" } },
            }),
          );
          return;
        }
        if (
          request.method === "runtime.resumeSession" &&
          id === lockedId &&
          request.params.force !== true
        ) {
          serverEnd.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              error: { code: -32002, message: "正在别处使用", data: { code: "session_locked" } },
            }),
          );
          return;
        }
        if (request.method === "initialize")
          result = {
            protocolVersion: 1,
            nocturneVersion: "test",
            ...(historyBoundarySupported ? { sessionHistoryBoundary: true } : {}),
          };
        if (request.method === "runtime.defaultModel")
          result = { provider: "test", model: "cheap" };
        if (
          request.method === "runtime.resumeSession" ||
          request.method === "runtime.createSession"
        ) {
          const workspace = String(request.params.cwd ?? opened.get(id) ?? "project");
          opened.set(id, workspace);
          result = {
            sessionId: id,
            meta: { id, cwd: workspace },
            config: { model: { provider: "test", model: "cheap" } },
            warnings: [],
            lastSeq: 0,
          };
        }
        if (
          request.method === "session.subscribe" &&
          request.params.boundary !== undefined &&
          rejectedBoundaries.has(id)
        ) {
          serverEnd.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              error: {
                code: -32004,
                message: "会话历史已变化",
                data: { code: "session_history_mismatch" },
              },
            }),
          );
          return;
        }
        if (request.method === "session.subscribe" && deferSubscribe?.has(id) === true) {
          stalledSub.set(id, { id: request.id });
          return;
        }
        if (request.method === "session.subscribe") result = { lastSeq: 0 };
        if (request.method === "session.turnChanges") {
          if (changesError) {
            serverEnd.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: request.id,
                error: { code: -32000, message: "查询失败" },
              }),
            );
            return;
          }
          result = changes;
        }
        if (request.method === "session.turnChangeDiff") result = { diff: "+new" };
        if (request.method === "session.rewind") {
          const files = [{ path: "Z:/project/a", result: "restored" as const }];
          event(id, "session.rewound", {
            targetSeq: request.params.targetSeq,
            mode: request.params.mode,
            files,
          });
          changes = changes.map((t) => ({ ...t, reverted: { seq: seqs.get(id) ?? 0, files } }));
          result = files;
        }
        if (request.method === "session.readAttachment") {
          result = { data: "AQID", mimeType: "image/png", bytes: 3 };
        }
        if (request.method === "session.close") {
          if (deferredClose.has(id)) {
            stalledClose.set(id, { id: request.id });
            return;
          }
          opened.delete(id);
        }
        // ADR-0070：待发输入
        if (request.method === "session.pendingInputs") result = { items: [], paused: false };
        if (request.method === "session.enqueueInput") {
          if (holdEnqueueFlag) {
            heldEnqueues.set(id, { id: request.id });
            return;
          }
          result = { id: "pi-1", queued: true };
        }
        if (
          request.method === "session.updateInput" ||
          request.method === "session.cancelInput" ||
          request.method === "session.resumeInputs"
        )
          result = null;
        if (request.method === "session.submit") {
          if (holdUserMessage) {
            heldSubmits.set(id, {
              id: request.id,
              text: String(request.params.text ?? ""),
            });
            return;
          }
          if (rejectSubmit) {
            serverEnd.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: request.id,
                error: {
                  code: -32003,
                  message: submitError?.message ?? "图片格式或尺寸不符合要求",
                  data: { code: "invalid_command", ...(submitError?.data ?? {}) },
                },
              }),
            );
            return;
          }
          turns.set(id, request.id);
          // 接受语义：先发 message.user 事件，响应留到 complete()
          const seq = (seqs.get(id) ?? 0) + 1;
          seqs.set(id, seq);
          serverEnd.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "event",
              params: {
                sessionId: id,
                event: {
                  sessionId: id,
                  seq,
                  time: "2026-01-01T00:00:00Z",
                  type: "message.user",
                  payload: {
                    content: [{ type: "text", text: String(request.params.text ?? "hi") }],
                  },
                },
              },
            }),
          );
          return;
        }
        sendResult();
      });
      const c = createRpcClient(transport, { clientName: "test" });
      await c.initialize();
      client = c;
      return c;
    }),
    get: () => client,
  };
  const failures: unknown[] = [];
  const changed = vi.fn();
  const controller = new Conversations(
    pool,
    () => "plain",
    changed,
    (e) => failures.push(e),
    onEvent,
  );
  function event(id: string, type: string, payload: unknown, time = "2026-01-01T00:00:00Z") {
    if (!opened.has(id)) throw new Error("会话未打开");
    const seq = (seqs.get(id) ?? 0) + 1;
    seqs.set(id, seq);
    const durable = {
      sessionId: id,
      seq,
      time,
      type,
      payload,
      ...(type === "turn.started" || type === "turn.completed" ? { turnId: "test-turn" } : {}),
    } as DurableEvent;
    server?.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: {
          sessionId: id,
          event: durable,
        },
      }),
    );
    return durable;
  }
  /**
   * 发一条易失事件（runtime.status/question.requested）：不占 seq、不进回放；
   * 订阅期间到达即实时（live=true），与服务端语义一致。
   */
  function emitEphemeral(id: string, type: string, payload: unknown) {
    if (!opened.has(id)) throw new Error("会话未打开");
    server?.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: {
          sessionId: id,
          event: {
            sessionId: id,
            runId: "run-test",
            eseq: 1,
            afterSeq: seqs.get(id) ?? 0,
            time: "2026-01-01T00:00:00Z",
            type,
            payload,
          },
        },
      }),
    );
  }
  function complete(id: string) {
    const turn = turns.get(id);
    if (turn === undefined) throw new Error("Turn 未开始");
    event(id, "turn.completed", {
      reason: "done",
      steps: 1,
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    server?.send(JSON.stringify({ jsonrpc: "2.0", id: turn, result: "done" }));
  }
  /** 模拟后台进程退出：下一次 ensure 起新进程，已打开会话由 backendExited 标 dead */
  function crash() {
    client?.close();
    client = undefined;
    server = undefined;
    afterCrash = true;
  }
  /** 放行被 deferResume 卡住的 resumeSession */
  function releaseResume(id: string) {
    const pending = stalled.get(id);
    if (pending === undefined || server === undefined) throw new Error("没有卡住的请求");
    stalled.delete(id);
    opened.set(id, "");
    server.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: pending.id,
        result: {
          sessionId: id,
          meta: { id, cwd: "" },
          config: { model: { provider: "test", model: "cheap" } },
          warnings: [],
          lastSeq: 0,
        },
      }),
    );
  }
  /** 放行被 deferSubscribe 卡住的 session.subscribe（回放结束、转实时） */
  function releaseSubscribe(id: string, fail = false) {
    const pending = stalledSub.get(id);
    if (pending === undefined || server === undefined) throw new Error("没有卡住的订阅");
    stalledSub.delete(id);
    server.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: pending.id,
        ...(fail
          ? { error: { code: -32004, message: "订阅失败", data: { code: "io" } } }
          : { result: { lastSeq: 0 } }),
      }),
    );
  }
  function releaseClose(id: string, fail = false) {
    const pending = stalledClose.get(id);
    if (pending === undefined || server === undefined) throw new Error("没有卡住的关闭");
    stalledClose.delete(id);
    deferredClose.delete(id);
    if (!fail) opened.delete(id);
    server.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: pending.id,
        ...(fail
          ? { error: { code: -32004, message: "关闭失败", data: { code: "io" } } }
          : { result: null }),
      }),
    );
  }
  function holdSubmit() {
    holdUserMessage = true;
  }
  function holdEnqueue() {
    holdEnqueueFlag = true;
  }
  function releaseEnqueue(id: string, result: { id: string; queued: boolean }) {
    const pending = heldEnqueues.get(id);
    if (pending === undefined || server === undefined) throw new Error("没有卡住的排队");
    heldEnqueues.delete(id);
    server.send(JSON.stringify({ jsonrpc: "2.0", id: pending.id, result }));
  }
  function releaseUserMessage(id: string, textOverride?: string) {
    const pending = heldSubmits.get(id);
    if (pending === undefined || server === undefined) throw new Error("没有卡住的提交");
    heldSubmits.delete(id);
    turns.set(id, pending.id);
    const seq = (seqs.get(id) ?? 0) + 1;
    seqs.set(id, seq);
    server.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: {
          sessionId: id,
          event: {
            sessionId: id,
            seq,
            time: "2026-01-01T00:00:00Z",
            type: "message.user",
            payload: { content: [{ type: "text", text: textOverride ?? pending.text }] },
          },
        },
      }),
    );
  }
  function resolveHeldSubmit(id: string) {
    const pending = heldSubmits.get(id);
    if (pending === undefined || server === undefined) throw new Error("没有卡住的提交");
    heldSubmits.delete(id);
    server.send(JSON.stringify({ jsonrpc: "2.0", id: pending.id, result: "done" }));
  }
  return {
    changed,
    controller,
    holdSubmit,
    holdEnqueue,
    releaseEnqueue,
    releaseUserMessage,
    resolveHeldSubmit,
    pool,
    calls,
    opened,
    failures,
    event,
    emitEphemeral,
    complete,
    crash,
    releaseResume,
    releaseSubscribe,
    deferredClose,
    releaseClose,
    holdMutations,
    releaseMutation(method: string) {
      holdMutations.delete(method);
      deferredMutations.get(method)?.();
      deferredMutations.delete(method);
    },
    rejectedBoundaries,
    supportHistoryBoundary: () => {
      historyBoundarySupported = true;
    },
    setChanges: (value: TurnChanges[]) => {
      changes = value;
    },
    failChanges: () => {
      changesError = true;
    },
  };
}

it("助理在启动时订阅且不抢选中，切走仍收实时通知，换段后才释放", async () => {
  const callback = vi.fn();
  const f = fixture(undefined, false, undefined, undefined, undefined, callback);
  f.controller.setPinned(new Set(["part"]));
  await f.controller.ensureOpen("part", "project");
  expect(f.controller.selected).toBeUndefined();
  await f.controller.open("part", "project");
  await f.controller.open("normal", "project");
  expect(f.controller.selectedId).toBe("normal");
  expect(activeConversationCount(f.controller.opened.values())).toBe(0);
  f.event("part", "assistant.notified", { title: "通知", body: "测试" });
  await vi.waitFor(() =>
    expect(callback).toHaveBeenCalledWith(
      "part",
      expect.objectContaining({ type: "assistant.notified" }),
      true,
    ),
  );
  f.controller.setPinned(new Set(["next"]));
  await vi.waitFor(() => expect(f.controller.opened.has("part")).toBe(false));
});
it("后台退出后常开段等新后台：没有后台时不拉起，新后台可用后从断点恢复一次，之后的实时事件照常送达", async () => {
  const callback = vi.fn();
  const f = fixture(undefined, false, undefined, undefined, undefined, callback);
  f.controller.setPinned(new Set(["part"]));
  await f.controller.ensureOpen("part", "project");
  const before = f.event("part", "message.user", { content: [{ type: "text", text: "崩溃前" }] });
  await vi.waitFor(() => expect(f.controller.opened.get("part")?.view.lastSeq).toBe(before.seq));
  f.crash();
  f.controller.backendExited();
  const launches = f.pool.ensure.mock.calls.length;
  await f.controller.ensureOpen("part", "project");
  expect(f.pool.ensure.mock.calls.length).toBe(launches);
  expect(f.controller.opened.get("part")?.dead).toBe(true);
  await f.controller.open("normal", "project");
  const mark = f.calls.length;
  await f.controller.ensureOpen("part", "project");
  expect(f.controller.opened.get("part")?.dead).not.toBe(true);
  expect(await f.controller.resumeBackend()).toEqual({ failed: [] });
  const subscribes = f.calls
    .slice(mark)
    .filter((call) => call.method === "session.subscribe" && call.params.sessionId === "part");
  expect(subscribes.map((call) => call.params.afterSeq)).toEqual([before.seq]);
  callback.mockClear();
  f.event("part", "assistant.notified", { title: "通知", body: "测试" });
  await vi.waitFor(() =>
    expect(callback).toHaveBeenCalledWith(
      "part",
      expect.objectContaining({ type: "assistant.notified" }),
      true,
    ),
  );
  expect(callback).toHaveBeenCalledTimes(1);
});
it("纯正文分片只在首次进入等待状态时通知界面，完成事件正常刷新", async () => {
  const f = fixture();
  await f.controller.open("a", "project");
  const sendText = (delta: string) =>
    f.emitEphemeral("a", "message.assistant.delta", { messageId: "m", kind: "text", delta });
  sendText("一");
  await vi.waitFor(() => expect(f.controller.selected?.view.live.assistants[0]?.text).toBe("一"));
  f.changed.mockClear();
  sendText("二");
  sendText("三");
  await vi.waitFor(() =>
    expect(f.controller.selected?.view.live.assistants[0]?.text).toBe("一二三"),
  );
  expect(f.changed).not.toHaveBeenCalled();
  f.event("a", "message.assistant", {
    messageId: "m",
    content: [{ type: "text", text: "一二三" }],
    toolCalls: [],
    finishReason: "stop",
  });
  await vi.waitFor(() => expect(f.changed).toHaveBeenCalled());
  expect(f.controller.selected?.view.entries.at(-1)).toMatchObject({ text: "一二三" });
});

describe("recent desktop session history", () => {
  it("缓存续接期间连发，切走后仍按顺序发给原会话", async () => {
    const deferred = new Set<string>();
    const f = fixture(undefined, false, undefined, deferred);
    f.supportHistoryBoundary();
    await f.controller.open("a", "project");
    const first = f.event("a", "message.user", { content: [{ type: "text", text: "old" }] });
    await vi.waitFor(() => expect(f.controller.selected?.view.lastSeq).toBe(first.seq));
    await f.controller.open("b", "other");
    await vi.waitFor(() => expect(f.controller.opened.has("a")).toBe(false));
    deferred.add("a");
    const opening = f.controller.open("a", "project");
    const sends = Promise.allSettled([
      f.controller.submitInput({ text: "first", attachments: [] }),
      f.controller.submitInput({ text: "second", attachments: [] }, "queue"),
    ]);
    expect(f.controller.cachedSelection?.id).toBe("a");
    await vi.waitFor(() =>
      expect(
        f.calls.filter(
          ({ method, params }) => method === "runtime.resumeSession" && params.sessionId === "a",
        ),
      ).toHaveLength(2),
    );
    const switching = f.controller.open("b", "other");
    expect(f.controller.selectedId).toBe("b");
    f.releaseResume("a");
    await Promise.all([opening, switching]);
    expect(await sends).toEqual([
      { status: "fulfilled", value: true },
      { status: "fulfilled", value: true },
    ]);
    expect(
      f.calls.filter(({ method }) => ["session.submit", "session.enqueueInput"].includes(method)),
    ).toMatchObject([
      { method: "session.submit", params: { sessionId: "a", text: "first" } },
      { method: "session.enqueueInput", params: { sessionId: "a", mode: "queue", text: "second" } },
    ]);
    f.complete("a");
  });
  it.each(["归档", "移除工作区"])("缓存期间发送后%s会取消提交", async (action) => {
    const deferred = new Set<string>();
    const f = fixture(undefined, false, undefined, deferred);
    f.supportHistoryBoundary();
    await f.controller.open("a", "project");
    f.event("a", "session.titled", { title: "cached" });
    await vi.waitFor(() => expect(f.controller.selected?.view.title).toBe("cached"));
    await f.controller.open("b", "other");
    await vi.waitFor(() => expect(f.controller.opened.has("a")).toBe(false));
    deferred.add("a");
    const opening = f.controller.open("a", "project");
    const sent = expect(
      f.controller.submitInput({ text: "取消的消息", attachments: [] }),
    ).rejects.toThrow();
    await vi.waitFor(() =>
      expect(
        f.calls.filter(
          ({ method, params }) => method === "runtime.resumeSession" && params.sessionId === "a",
        ),
      ).toHaveLength(2),
    );
    const archive =
      action === "归档" ? f.controller.archive("a", async () => undefined) : undefined;
    if (archive === undefined)
      f.controller.pruneHistory((_id, workspace) => workspace !== "project");
    f.releaseResume("a");
    await Promise.all([opening, sent, archive]);
    expect(
      f.calls.some(
        ({ method }) => method === "session.submit" || method === "session.enqueueInput",
      ),
    ).toBe(false);
    expect(f.controller.displayedOutgoing("a").items).toEqual([]);
  });

  it("缓存首帧不会展示关闭前留下的运行状态、确认、提问和待发输入", async () => {
    const deferred = new Set<string>();
    const f = fixture(undefined, false, undefined, deferred);
    f.supportHistoryBoundary();
    await f.controller.open("a", "project");
    f.event("a", "session.titled", { title: "cached" });
    await vi.waitFor(() => expect(f.controller.selected?.view.title).toBe("cached"));
    const closingEntry = f.controller.selected;
    expect(closingEntry).toBeDefined();
    if (closingEntry === undefined) throw new Error("夹具会话尚未打开");
    f.deferredClose.add("a");
    await f.controller.open("b", "project");
    await vi.waitFor(() =>
      expect(
        f.calls.some(
          ({ method, params }) => method === "session.close" && params.sessionId === "a",
        ),
      ).toBe(true),
    );
    const view = closingEntry.view;
    view.status = "thinking";
    view.currentTurn = { turnId: "old", turnIndex: 1 };
    view.pendingPermission = {} as NonNullable<typeof view.pendingPermission>;
    view.pendingQuestion = {} as NonNullable<typeof view.pendingQuestion>;
    closingEntry.pendingInputs = { items: [{} as never], paused: true };
    f.releaseClose("a");
    await vi.waitFor(() => expect(f.controller.opened.has("a")).toBe(false));
    deferred.add("a");
    const opening = f.controller.open("a", "project");
    expect(f.controller.openingPreview?.displayView).toMatchObject({
      title: "cached",
      status: "idle",
      currentTurn: undefined,
      pendingPermission: undefined,
      pendingQuestion: undefined,
      live: { assistants: [], tools: [] },
    });
    expect(f.controller.displayedOutgoing("a").items).toEqual([]);
    await vi.waitFor(() =>
      expect(
        f.calls.filter(
          ({ method, params }) => method === "runtime.resumeSession" && params.sessionId === "a",
        ),
      ).toHaveLength(2),
    );
    f.releaseResume("a");
    await opening;
  });

  it("先展示已关闭会话的历史，校验后增量归约到同一视图", async () => {
    const deferred = new Set<string>();
    const f = fixture(undefined, false, undefined, undefined, undefined, undefined, deferred);
    f.supportHistoryBoundary();
    await f.controller.open("a", "project");
    const first = f.event("a", "message.user", { content: [{ type: "text", text: "before" }] });
    await vi.waitFor(() => expect(f.controller.selected?.view.lastSeq).toBe(first.seq));
    const view = f.controller.selected?.view;
    await f.controller.open("b", "project");
    await vi.waitFor(() => expect(f.controller.opened.has("a")).toBe(false));
    deferred.add("a");
    const opening = f.controller.open("a", "project");
    expect(f.controller.cachedSelection?.view).toBe(view);
    expect(f.controller.selected).toBeUndefined();
    await vi.waitFor(() =>
      expect(f.calls.at(-1)).toMatchObject({
        method: "session.subscribe",
        params: {
          afterSeq: first.seq,
          boundary: { seq: first.seq, type: first.type, time: first.time },
        },
      }),
    );
    const second = f.event("a", "message.user", { content: [{ type: "text", text: "after" }] });
    const duringReplay = { items: [], paused: false };
    f.emitEphemeral("a", "input.pending", duringReplay);
    expect(f.controller.selected).toBeUndefined();
    f.releaseSubscribe("a");
    await opening;
    expect(f.controller.cachedSelection).toBeUndefined();
    expect(f.controller.selected?.view).toBe(view);
    expect(f.controller.selected?.view.entries).toEqual(replaySessionView([first, second]).entries);
  });

  it.each([false, true])("从 0 回放旧后台或边界不匹配的历史（支持边界：%s）", async (supported) => {
    const deferred = new Set<string>();
    const f = fixture(undefined, false, undefined, undefined, undefined, undefined, deferred);
    if (supported) f.supportHistoryBoundary();
    await f.controller.open("a", "project");
    f.event("a", "message.user", { content: [{ type: "text", text: "stale" }] });
    await vi.waitFor(() => expect(f.controller.selected?.view.entries).toHaveLength(1));
    await f.controller.open("b", "project");
    await vi.waitFor(() => expect(f.controller.opened.has("a")).toBe(false));
    deferred.add("a");
    f.rejectedBoundaries.add("a");
    const opening = f.controller.open("a", "project");
    const subscriptions = () =>
      f.calls.filter(
        (call) => call.method === "session.subscribe" && call.params.sessionId === "a",
      );
    await vi.waitFor(() =>
      expect(subscriptions().map((call) => call.params.afterSeq)).toEqual(
        supported ? [0, 1, 0] : [0, 0],
      ),
    );
    expect(f.controller.cachedSelection).toBeUndefined();
    expect(f.controller.selected).toBeUndefined();
    f.event("a", "message.user", { content: [{ type: "text", text: "fresh" }] });
    f.releaseSubscribe("a");
    await opening;
    expect(f.controller.selected?.view.entries).toHaveLength(1);
    expect(f.controller.selected?.view.entries[0]).toMatchObject({ content: [{ text: "fresh" }] });
  });

  it("淘汰最早使用的历史，并丢弃归档或已移除工作区的历史", async () => {
    const f = fixture();
    f.supportHistoryBoundary();
    for (let n = 0; n < 7; n++) {
      const id = String(n);
      await f.controller.open(id, "project");
      f.event(id, "session.titled", { title: id });
      await vi.waitFor(() => expect(f.controller.selected?.view.title).toBe(id));
      if (n > 0) await vi.waitFor(() => expect(f.controller.opened.has(String(n - 1))).toBe(false));
    }
    await f.controller.open("0", "project");
    expect(
      f.calls
        .filter((call) => call.method === "session.subscribe" && call.params.sessionId === "0")
        .at(-1)?.params.afterSeq,
    ).toBe(0);
    f.controller.pruneHistory((id) => id !== "2");
    const archived = f.controller.open("2", "project");
    expect(f.controller.cachedSelection).toBeUndefined();
    await archived;
    f.controller.pruneHistory((_id, workspace) => workspace !== "project");
    const removed = f.controller.open("3", "project");
    expect(f.controller.cachedSelection).toBeUndefined();
    await removed;
  });

  it("增量订阅中断后丢弃未确认的投影，下一次完整回放", async () => {
    const deferred = new Set<string>();
    const f = fixture(undefined, false, undefined, undefined, undefined, undefined, deferred);
    f.supportHistoryBoundary();
    await f.controller.open("a", "project");
    f.event("a", "session.titled", { title: "cached" });
    await vi.waitFor(() => expect(f.controller.selected?.view.title).toBe("cached"));
    await f.controller.open("b", "project");
    await vi.waitFor(() => expect(f.controller.opened.has("a")).toBe(false));
    deferred.add("a");
    const opening = f.controller.open("a", "project");
    const interrupted = expect(opening).rejects.toMatchObject({ code: "connection_closed" });
    await vi.waitFor(() =>
      expect(f.calls.at(-1)).toMatchObject({
        method: "session.subscribe",
        params: { afterSeq: 1 },
      }),
    );
    f.crash();
    f.controller.backendExited();
    await interrupted;
    expect(f.controller.cachedSelection).toBeUndefined();
    deferred.delete("a");
    await f.controller.open("a", "project");
    expect(
      f.calls
        .filter((call) => call.method === "session.subscribe" && call.params.sessionId === "a")
        .at(-1)?.params.afterSeq,
    ).toBe(0);
  });
});

describe("desktop conversation lifecycle", () => {
  it("首次打开、重新打开和 afterSeq 恢复的回放只在结束时通知 listeners", async () => {
    const deferred = new Set(["a"]);
    const observed = vi.fn();
    const f = fixture(undefined, false, undefined, undefined, undefined, observed, deferred);
    let seq = 0;
    for (const mode of ["initial", "reopen", "afterSeq"] as const) {
      const before = f.controller.opened.get("a")?.view.lastSeq ?? 0;
      const opening =
        mode === "afterSeq" ? f.controller.resumeBackend() : f.controller.open("a", "project");
      await vi.waitFor(() => expect(f.controller.opened.get("a")?.replaying).toBe(true));
      const entry = f.controller.opened.get("a");
      if (!entry) throw new Error("missing entry");
      const listener = vi.fn();
      entry.listeners.add(listener);
      const sync = vi.spyOn(
        f.controller as unknown as { syncOutgoing(entry: OpenConversation): void },
        "syncOutgoing",
      );
      const idle = vi.spyOn(
        f.controller as unknown as { checkIdle(entry: OpenConversation): void },
        "checkIdle",
      );
      f.changed.mockClear();
      observed.mockClear();
      for (let i = 0; i < 20; i++) {
        f.event("a", "message.user", { content: [{ type: "text", text: `replay-${mode}-${i}` }] });
      }
      seq += 20;
      await vi.waitFor(() => expect(entry.view.lastSeq).toBe(seq));
      expect(listener).not.toHaveBeenCalled();
      expect(f.changed).not.toHaveBeenCalled();
      expect(observed).toHaveBeenCalledTimes(20);
      expect(observed.mock.calls.every((call) => call[2] === false)).toBe(true);
      expect(sync).not.toHaveBeenCalled();
      expect(idle).not.toHaveBeenCalled();
      expect(
        f.calls.filter((call) => call.method === "session.subscribe").at(-1)?.params.afterSeq,
      ).toBe(before);
      f.releaseSubscribe("a");
      await opening;
      expect(entry.replaying).toBe(false);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(sync).toHaveBeenCalledTimes(1);
      expect(idle).toHaveBeenCalledTimes(1);
      sync.mockRestore();
      idle.mockRestore();
      f.event("a", "session.titled", { title: "live" });
      seq++;
      await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2));
      if (mode === "initial") {
        await f.controller.newConversation("plain");
        await vi.waitFor(() => expect(f.controller.opened.has("a")).toBe(false));
      } else if (mode === "reopen") {
        f.crash();
        f.controller.backendExited();
      }
    }
  });

  it("新建只选择工作区，首次消息才建会话；单后台常驻不释放", async () => {
    const f = fixture();
    await f.controller.newConversation("plain");
    expect(f.pool.ensure).not.toHaveBeenCalled();
    expect(f.controller.opened.size).toBe(0);
    await f.controller.send({ text: "hello", attachments: [] });
    const id = f.controller.selectedId;
    expect(id).not.toBeNull();
    const create = f.calls.find((c) => c.method === "runtime.createSession");
    // 会话级 cwd/workspaceRoot 随会话传给后台（ADR-0051）
    expect(create?.params).toMatchObject({ cwd: "plain", workspaceRoot: "plain" });
    expect(f.calls.filter((c) => c.method === "runtime.createSession")).toHaveLength(1);
    f.complete(id as string);
    await vi.waitFor(() => expect(f.controller.selected?.busy).toBe(false));
    await f.controller.newConversation("project");
    await vi.waitFor(() => expect(f.opened.size).toBe(0));
    // 后台只有一个且常驻：会话关闭不重启也不释放进程
    expect(f.calls.filter((c) => c.method === "initialize")).toHaveLength(1);
  });

  it("草稿与已有会话都原样传递delegate，不创建外部子会话", async () => {
    const f = fixture();
    const delegate = { agent: "omp", task: "原样转交任务" };
    await f.controller.newConversation("plain");
    await f.controller.send({ text: "/omp 原样转交任务", delegate, attachments: [] });
    const id = f.controller.selectedId as string;
    expect(f.calls.find((call) => call.method === "session.submit")?.params).toMatchObject({
      text: "/omp 原样转交任务",
      delegate,
    });
    f.complete(id);
    await vi.waitFor(() => expect(f.controller.selected?.busy).toBe(false));
    await f.controller.send({ text: "/omp 原样转交任务", delegate, attachments: [] });
    expect(f.calls.filter((call) => call.method === "session.submit")).toHaveLength(2);
    expect(f.calls.filter((call) => call.method === "runtime.createSession")).toHaveLength(1);
    f.complete(id);
  });

  it("将即时页面评论送到所属会话，空闲直接提交、运行中排入待发", async () => {
    const f = fixture();
    await f.controller.open("s1", "plain");
    const input = {
      text: "",
      attachments: [],
      pageComments: {
        page: "page-1",
        title: "Agent Loop",
        version: 1,
        comments: [{ path: "body > #entry", text: "入口", x: 5, y: 10, note: "加粗" }],
      },
    };
    await f.controller.submitInput(input, "steer", undefined, undefined, "s1");
    expect(f.calls.find((call) => call.method === "session.submit")?.params).toMatchObject({
      sessionId: "s1",
      text: "",
      pageComments: input.pageComments,
    });
    f.event("s1", "turn.started", { turnIndex: 2 });
    await vi.waitFor(() =>
      expect(conversationStatus(f.controller.selected as never)).not.toBe("idle"),
    );
    await f.controller.submitInput(input, "steer", undefined, undefined, "s1");
    expect(f.calls.find((call) => call.method === "session.enqueueInput")?.params).toMatchObject({
      sessionId: "s1",
      mode: "steer",
      text: "",
      pageComments: input.pageComments,
    });
    await f.controller.open("s2", "plain");
    await expect(
      f.controller.submitInput(input, "steer", undefined, undefined, "s1"),
    ).rejects.toThrow("页面会话已切换或断开");
  });

  it("运行中插话与排队走 enqueueInput，快照随 input.pending 更新（ADR-0070）", async () => {
    const f = fixture();
    await f.controller.open("s1", "plain");
    f.event("s1", "turn.started", { turnIndex: 1 });
    await vi.waitFor(() =>
      expect(conversationStatus(f.controller.selected as never)).not.toBe("idle"),
    );
    await f.controller.submitInput({ text: "插话一条", attachments: [] }, "steer");
    expect(f.calls.find((call) => call.method === "session.enqueueInput")?.params).toMatchObject({
      text: "插话一条",
      mode: "steer",
    });
    // 空闲时仍走普通 submit
    f.event("s1", "turn.completed", {
      reason: "done",
      steps: 1,
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    await vi.waitFor(() => expect(f.controller.selected?.busy).toBe(false));
    expect(f.calls.filter((call) => call.method === "session.enqueueInput")).toHaveLength(1);

    // 快照：整份覆盖
    f.emitEphemeral("s1", "input.pending", {
      items: [
        {
          id: "pi-1",
          mode: "steer",
          text: "插话一条",
          attachments: 0,
          createdAt: "2026-01-01T00:00:00Z",
          paused: false,
        },
      ],
      paused: false,
    });
    await vi.waitFor(() => expect(f.controller.selected?.pendingInputs.items).toHaveLength(1));

    // 有待发输入时切走也不关会话（这些输入不能无声丢掉）
    await f.controller.open("s2", "plain");
    expect(f.opened.has("s1")).toBe(true);
    await f.controller.open("s1", "plain");

    await f.controller.updatePendingInput("pi-1", { text: "改成绿色" });
    expect(f.calls.find((call) => call.method === "session.updateInput")?.params).toMatchObject({
      sessionId: "s1",
      id: "pi-1",
      text: "改成绿色",
    });
    await f.controller.cancelPendingInput("pi-1");
    expect(f.calls.some((call) => call.method === "session.cancelInput")).toBe(true);
    await f.controller.resumePendingInputs();
    expect(f.calls.some((call) => call.method === "session.resumeInputs")).toBe(true);
  });

  it("不同项目的会话在同一个后台打开；切走的空闲会话释放锁", async () => {
    const f = fixture();
    await f.controller.open("a", "project-a");
    await f.controller.open("b", "project-b");
    expect(f.controller.selectedId).toBe("b");
    await vi.waitFor(() => expect(f.opened.has("a")).toBe(false));
    expect(f.opened.has("b")).toBe(true);
    // 后台只启动一次；a 在同一个连接上 unsubscribe+close
    expect(f.calls.filter((c) => c.method === "initialize")).toHaveLength(1);
    expect(
      f.calls.filter((c) => c.method === "session.close" && c.params.sessionId === "a"),
    ).toHaveLength(1);
  });

  it("打开其他会话与关闭并行，切回同一会话等已有关闭", async () => {
    const f = fixture();
    await f.controller.open("a", "project");
    const oldA = f.controller.selected;
    f.deferredClose.add("a");
    await f.controller.open("b", "project");
    expect(f.controller.selected?.session.id).toBe("b");
    expect(f.opened.has("a")).toBe(true);
    const back = f.controller.open("a", "project");
    await vi.waitFor(() => expect(f.opened.has("b")).toBe(false));
    expect(f.controller.selected).toBeUndefined();
    expect(f.controller.openingId).toBe("a");
    const callsForA = (method: string) =>
      f.calls.filter((call) => call.method === method && call.params.sessionId === "a");
    expect(callsForA("runtime.resumeSession")).toHaveLength(1);
    expect(callsForA("session.close")).toHaveLength(1);
    f.releaseClose("a");
    await back;
    expect(callsForA("runtime.resumeSession")).toHaveLength(2);
    expect(f.controller.selected?.session.id).toBe("a");
    expect(f.controller.selected).not.toBe(oldA);
  });

  it.each(["renameSession", "archiveSession"] as const)(
    "%s 等同会话关闭，其他会话可打开，同会话恢复继续等待 RPC",
    async (method) => {
      const f = fixture();
      await f.controller.open("a", "project");
      f.deferredClose.add("a");
      await f.controller.open("b", "project");
      const rpc = "runtime." + method;
      f.holdMutations.add(rpc);
      const client = await f.pool.ensure();
      const mutation =
        method === "renameSession"
          ? f.controller.afterClosing("a", () => client.runtime.renameSession("a", "updated"))
          : f.controller.afterClosing("a", () => client.runtime.archiveSession("a"));
      const other = f.controller.open("c", "project");
      const resumed = (id: string) =>
        f.calls.filter((c) => c.method === "runtime.resumeSession" && c.params.sessionId === id);
      const mutated = () => f.calls.filter((c) => c.method === rpc && c.params.sessionId === "a");
      try {
        await vi.waitFor(() => expect(resumed("c")).toHaveLength(1));
        await other;
        expect(mutated()).toHaveLength(0);
        const back = f.controller.open("a", "project");
        f.releaseClose("a");
        await vi.waitFor(() => expect(mutated()).toHaveLength(1));
        expect(resumed("a")).toHaveLength(1);
        f.releaseMutation(rpc);
        await mutation;
        await back;
        expect(resumed("a")).toHaveLength(2);
        const methods = f.calls.filter((c) => c.params.sessionId === "a").map((c) => c.method);
        expect(methods.indexOf("runtime." + method)).toBeLessThan(
          methods.lastIndexOf("runtime.resumeSession"),
        );
      } finally {
        if (f.opened.has("a") && f.deferredClose.has("a")) f.releaseClose("a");
        f.releaseMutation(rpc);
        await Promise.allSettled([mutation, other]);
      }
    },
  );

  it("新的选择跳过被取代的同会话关闭等待", async () => {
    const f = fixture();
    await f.controller.open("a", "project");
    f.deferredClose.add("a");
    await f.controller.open("b", "project");
    const back = f.controller.open("a", "project");
    await vi.waitFor(() => expect(f.opened.has("b")).toBe(false));
    await f.controller.open("c", "project");
    await back;
    expect(f.controller.selected?.session.id).toBe("c");
    f.releaseClose("a");
    await vi.waitFor(() => expect(f.controller.opened.has("a")).toBe(false));
  });

  it("取消订阅后关闭失败，切回时恢复订阅且实时事件只到达一次", async () => {
    const onEvent = vi.fn();
    const f = fixture(undefined, false, undefined, undefined, undefined, onEvent);
    await f.controller.open("a", "project");
    f.deferredClose.add("a");
    await f.controller.open("b", "project");
    expect(
      f.calls.findIndex(
        (call) => call.method === "session.unsubscribe" && call.params.sessionId === "a",
      ),
    ).toBeLessThan(
      f.calls.findIndex((call) => call.method === "session.close" && call.params.sessionId === "a"),
    );
    const back = f.controller.open("a", "project");
    expect(f.controller.selected).toBeUndefined();
    f.releaseClose("a", true);
    await back;
    expect(f.controller.selected?.tracker).toBeDefined();
    expect(
      f.calls.filter(
        (call) => call.method === "session.subscribe" && call.params.sessionId === "a",
      ),
    ).toHaveLength(2);
    f.event("a", "session.titled", { title: "实时标题" });
    await vi.waitFor(() => expect(f.controller.selected?.view.title).toBe("实时标题"));
    expect(onEvent).toHaveBeenCalledTimes(1);
  });

  it("后台退出结清关闭请求，重启只接回仍有用途的会话", async () => {
    const f = fixture();
    await f.controller.open("a", "project");
    f.deferredClose.add("a");
    await f.controller.open("b", "project");
    f.crash();
    f.controller.backendExited();
    expect(await f.controller.resumeBackend()).toEqual({ failed: [] });
    expect(f.controller.selected?.session.id).toBe("b");
    expect(f.controller.opened.has("a")).toBe(false);
    expect(
      f.calls
        .filter((call) => call.method === "runtime.resumeSession")
        .map((call) => call.params.sessionId),
    ).toEqual(["a", "b", "b"]);
  });

  it("运行与待确认旧会话保持打开，完成后自动释放；同项目其他会话不受影响", async () => {
    const f = fixture();
    await f.controller.open("a", "project");
    await f.controller.send({ text: "run", attachments: [] });
    await f.controller.open("b", "project");
    expect(f.opened.has("a")).toBe(true);
    f.event("a", "permission.requested", {
      requestId: "r",
      callId: "c",
      subjects: [],
      reason: "ask",
      options: [],
    });
    const pending = f.controller.opened.get("a");
    if (pending === undefined) throw new Error("运行中的会话提前关闭");
    await vi.waitFor(() => expect(conversationStatus(pending)).toBe("pending"));
    f.complete("a");
    await vi.waitFor(() => expect(f.opened.has("a")).toBe(false));
    expect(f.opened.has("b")).toBe(true);
    expect(f.failures).toEqual([]);
  });

  it("还有 agent 浏览器标签的会话跑完后切走也不关；标签都关了再按空闲规则关", async () => {
    const f = fixture();
    await f.controller.open("a", "project");
    f.controller.setAgentSessions(new Set(["a"]));
    await f.controller.send({ text: "打开网页", attachments: [] });
    await f.controller.open("b", "project");
    // 用户切走后 agent 跑完：空闲、没被选中，但标签还活着，绑定不能撤
    f.complete("a");
    const a = f.controller.opened.get("a");
    if (a === undefined) throw new Error("有 agent 标签的会话被提前关闭");
    await vi.waitFor(() => expect(conversationStatus(a)).toBe("idle"));
    await f.controller.open("c", "project");
    expect(f.opened.has("a")).toBe(true);
    expect(f.calls.some((c) => c.method === "session.close" && c.params.sessionId === "a")).toBe(
      false,
    );
    // 切回来仍是同一个打开的会话
    await f.controller.open("a", "project");
    expect(f.controller.opened.get("a")).toBe(a);
    await f.controller.open("b", "project");
    // 集合内容不变（快照重推）不触发关闭
    f.controller.setAgentSessions(new Set(["a"]));
    expect(f.opened.has("a")).toBe(true);
    // 标签都关了：空闲且没被选中，按原规则关闭
    f.controller.setAgentSessions(new Set());
    await vi.waitFor(() => expect(f.opened.has("a")).toBe(false));
    expect(f.failures).toEqual([]);
  });

  it("活动 Ensemble 的指挥切走且空闲也不关；Ensemble 结束后照常按空闲规则释放", async () => {
    const f = fixture();
    await f.controller.open("coord", "project");
    f.event("coord", "ensemble.created", { title: "登录页改造" });
    await vi.waitFor(() =>
      expect(f.controller.opened.get("coord")?.view.ensemble?.status).toBe("active"),
    );
    // 用户切到别的会话：指挥空闲但 Ensemble 还在跑，不能收掉（成员会话依赖它）
    await f.controller.open("other", "project");
    expect(f.controller.selectedId).toBe("other");
    expect(f.opened.has("coord")).toBe(true);
    expect(
      f.calls.some((c) => c.method === "session.close" && c.params.sessionId === "coord"),
    ).toBe(false);
    // Ensemble 结束：空闲且没被选中，照常关闭
    f.event("coord", "ensemble.ended", { reason: "user" });
    await vi.waitFor(() => expect(f.opened.has("coord")).toBe(false));
    expect(
      f.calls.filter((c) => c.method === "session.close" && c.params.sessionId === "coord"),
    ).toHaveLength(1);
    expect(f.failures).toEqual([]);
  });

  it("有未结派发的发起方切走且空闲也不关；中途回报不放行，最终回报结清后照常释放", async () => {
    const f = fixture();
    await f.controller.open("from", "project");
    f.event("from", "session.dispatched", {
      dispatchId: "d1",
      targetSessionId: "target",
      action: "start",
    });
    await vi.waitFor(() =>
      expect(f.controller.opened.get("from")?.view.dispatches).toEqual([
        { dispatchId: "d1", targetSessionId: "target", action: "start" },
      ]),
    );
    await f.controller.open("other", "project");
    expect(f.controller.selectedId).toBe("other");
    const closes = () =>
      f.calls.filter((c) => c.method === "session.close" && c.params.sessionId === "from");
    expect(f.opened.has("from")).toBe(true);
    expect(closes()).toHaveLength(0);
    // 目标停在确认上：中途回报不结清派发，仍不关
    f.event("from", "message.user", {
      content: [
        { type: "text", text: '<session-report session="target">\n等待确认\n</session-report>' },
      ],
      sessionReport: {
        dispatchId: "d1",
        targetSessionId: "target",
        kind: "permission",
        status: "waiting_for_permission",
      },
    });
    await vi.waitFor(() =>
      expect(f.controller.opened.get("from")?.view.entries.some((e) => e.kind === "user")).toBe(
        true,
      ),
    );
    expect(f.controller.opened.get("from")?.view.dispatches).toHaveLength(1);
    expect(f.opened.has("from")).toBe(true);
    expect(closes()).toHaveLength(0);
    // 最终回报：dispatches 清空，空闲且没被选中，照常关闭
    f.event("from", "message.user", {
      content: [
        { type: "text", text: '<session-report session="target">\n完成\n</session-report>' },
      ],
      sessionReport: {
        dispatchId: "d1",
        targetSessionId: "target",
        kind: "final",
        status: "idle",
        turnOutcome: "done",
      },
    });
    await vi.waitFor(() => expect(f.opened.has("from")).toBe(false));
    expect(closes()).toHaveLength(1);
    expect(f.failures).toEqual([]);
  });

  it("锁定目标打开失败：选中留在目标会话并显示错误，显式 force 才能接管", async () => {
    const f = fixture("locked");
    await f.controller.open("old", "plain");
    await expect(f.controller.open("locked", "project")).rejects.toMatchObject({
      code: "session_locked",
    });
    // 选中不退回旧会话：占位区按 openErrors 显示错误与「重试」（ADR-0051）
    expect(f.controller.selectedId).toBe("locked");
    expect(f.controller.openErrors.get("locked")?.message).toContain("正在别处使用");
    expect(f.controller.openErrors.get("locked")?.workspace).toBe("project");
    expect(f.opened.has("locked")).toBe(false);
    await vi.waitFor(() => expect(f.opened.has("old")).toBe(false));
    await f.controller.open("locked", "project", true);
    expect(f.controller.selectedId).toBe("locked");
    expect(f.controller.openErrors.has("locked")).toBe(false);
    expect(f.opened.has("locked")).toBe(true);
  });

  it("快速连点：被取代的打开不再请求后台，最后点击的会话生效", async () => {
    const f = fixture();
    const pending = [
      f.controller.open("a", "project-a"),
      f.controller.open("b", "project-b"),
      f.controller.open("c", "project-c"),
    ];
    await Promise.all(pending);
    expect(f.controller.selectedId).toBe("c");
    expect(f.opened.has("c")).toBe(true);
    // a、b 的打开在串行队列里被 token 跳过：没有发 resumeSession
    expect(f.calls.filter((c) => c.method === "runtime.resumeSession")).toHaveLength(1);
    expect(f.calls.find((c) => c.method === "runtime.resumeSession")?.params.sessionId).toBe("c");
    await f.controller.newConversation("plain");
    expect(f.controller.selectedId).toBeNull();
    await vi.waitFor(() => expect(f.opened.size).toBe(0));
  });

  it("先发出的打开晚返回时不覆盖界面：接上的会话按空闲路径关闭", async () => {
    const f = fixture(undefined, false, undefined, new Set(["a"]));
    const openA = f.controller.open("a", "project-a");
    // a 的 resumeSession 真正到达后台并被扣住；这期间用户改点 b（b 排在 a 之后）
    await vi.waitFor(() =>
      expect(
        f.calls.some((c) => c.method === "runtime.resumeSession" && c.params.sessionId === "a"),
      ).toBe(true),
    );
    const openB = f.controller.open("b", "project-b");
    expect(f.controller.selectedId).toBe("b");
    // a 的迟到响应到了：a 接上后发现自己已不是选中项，按空闲路径关闭
    f.releaseResume("a");
    await Promise.all([openA, openB]);
    await vi.waitFor(() => expect(f.opened.has("a")).toBe(false));
    expect(f.opened.has("b")).toBe(true);
    expect(f.controller.selectedId).toBe("b");
    expect(
      f.calls.filter((c) => c.method === "session.close" && c.params.sessionId === "a"),
    ).toHaveLength(1);
  });

  it("订阅边界：旧回放按时间判 live=false，回放期间的新 durable 判 live=true", async () => {
    const seen: { type: string; time: string; live: boolean }[] = [];
    const onEvent = (_id: string, event: RuntimeEvent, live: boolean) => {
      seen.push({ type: event.type, time: event.time, live });
    };
    // deferSubscribe 扣住 session.subscribe 的响应：回放窗口期内到达的事件先缓冲，
    // 与服务端「先挂监听+缓冲再回放」语义一致；新旧按 event.time 与订阅起始区分
    const f = fixture(undefined, false, undefined, undefined, undefined, onEvent, new Set(["a"]));
    const opening = f.controller.open("a", "project-a");
    await vi.waitFor(() =>
      expect(
        f.calls.some((c) => c.method === "session.subscribe" && c.params.sessionId === "a"),
      ).toBe(true),
    );
    // 旧回放：time 远早于订阅起始 → live=false
    expect(f.controller.opened.get("a")?.replaying).toBe(true);
    f.event("a", "message.user", { messageId: "replay-1", content: [] });
    // 回放窗口期内新产生的 permission.requested/turn.completed：time 取订阅起始
    // 时刻及之后 → live=true（同 ms 取 >=，默认实时）
    const fresh = new Date().toISOString();
    f.event(
      "a",
      "permission.requested",
      { requestId: "r", callId: "c", subjects: [], reason: "", options: [] },
      fresh,
    );
    f.event(
      "a",
      "turn.completed",
      { reason: "done", steps: 1, usage: { inputTokens: 1, outputTokens: 1 } },
      fresh,
    );
    // 回放期间到达的易失事件：不进回放，算实时（question.requested 可视实时）
    f.emitEphemeral("a", "runtime.status", { status: "thinking" });
    await vi.waitFor(() => expect(seen.length).toBeGreaterThanOrEqual(4));
    expect(seen.find((s) => s.type === "message.user")?.live).toBe(false);
    expect(seen.find((s) => s.type === "permission.requested")?.live).toBe(true);
    expect(seen.find((s) => s.type === "turn.completed")?.live).toBe(true);
    expect(seen.find((s) => s.type === "runtime.status")?.live).toBe(true);
    // 放行订阅响应：转实时，此后持久事件也是实时
    f.releaseSubscribe("a");
    await opening;
    expect(f.controller.opened.get("a")?.replaying).toBe(false);
    f.event("a", "turn.started", { turnIndex: 1 }, new Date().toISOString());
    await vi.waitFor(() => expect(seen.some((s) => s.type === "turn.started")).toBe(true));
    expect(seen.filter((s) => s.type === "turn.started").every((s) => s.live)).toBe(true);
  });

  it("订阅期间的易失事件是实时（live=true）：question.requested 可视实时", async () => {
    const seen: { type: string; live: boolean }[] = [];
    const f = fixture(undefined, false, undefined, undefined, undefined, (id, event, live) => {
      seen.push({ type: event.type, live });
    });
    await f.controller.open("a", "project-a");
    f.emitEphemeral("a", "question.requested", {
      requestId: "q",
      callId: "c",
      questions: [{ question: "继续吗" }],
    });
    await vi.waitFor(() => expect(seen.some((s) => s.type === "question.requested")).toBe(true));
    expect(seen.filter((s) => s.type === "question.requested").every((s) => s.live)).toBe(true);
  });

  it("恢复补写的 turn.completed 时间是新的故 live=true，但下游按 recovered 挡掉", async () => {
    const seen: { type: string; live: boolean }[] = [];
    const f = fixture(undefined, false, undefined, undefined, undefined, (id, event, live) => {
      seen.push({ type: event.type, live });
    });
    await f.controller.open("a", "project-a");
    // 打开历史会话后到达的恢复补写（recovered:true）：time 是打开时新写的，
    // 故 live=true 透出；App 侧 decideNotification/sessionMarkFor 按 recovered
    // 挡掉，不提醒不留痕（见 notify.test.ts「恢复补写的 turn.completed 不提醒」）
    f.event(
      "a",
      "turn.completed",
      {
        reason: "error",
        steps: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        error: { code: "process_exited", message: "进程在 Turn 结束前退出" },
        recovered: true,
      },
      new Date().toISOString(),
    );
    await vi.waitFor(() => expect(seen.some((s) => s.type === "turn.completed")).toBe(true));
    expect(seen.filter((s) => s.type === "turn.completed").every((s) => s.live)).toBe(true);
  });

  it("历史重放的 tool.completed（带 ui）判 live=false 不打开 app 标签，实时到达的判 live=true 才打开", async () => {
    const openedUiCalls: string[] = [];
    const onEvent = (_id: string, event: RuntimeEvent, live: boolean) => {
      if (live && event.type === "tool.completed" && event.payload.ui !== undefined) {
        openedUiCalls.push(event.payload.callId);
      }
    };
    const f = fixture(undefined, false, undefined, undefined, undefined, onEvent, new Set(["a"]));
    const opening = f.controller.open("a", "project-a");
    await vi.waitFor(() =>
      expect(
        f.calls.some((c) => c.method === "session.subscribe" && c.params.sessionId === "a"),
      ).toBe(true),
    );

    const ui = {
      pluginId: "nocturne:mcp-apps-demo@builtin",
      serverId: "demo",
      resourceUri: "ui://demo/viewer.html",
      surface: "demo-viewer",
    };
    // 历史重放（time 远早于订阅起始）→ live=false，不触发打开标签
    f.event("a", "tool.completed", {
      callId: "replay-ui-call",
      name: "mcp__demo__show_demo",
      status: "ok",
      modelContent: "old",
      durationMs: 10,
      ui,
    });
    f.releaseSubscribe("a");
    await opening;
    expect(openedUiCalls).toEqual([]);

    // 订阅完成后的实时事件 → live=true，触发打开标签
    f.event(
      "a",
      "tool.completed",
      {
        callId: "live-ui-call",
        name: "mcp__demo__show_demo",
        status: "ok",
        modelContent: "new",
        durationMs: 10,
        ui,
      },
      new Date().toISOString(),
    );
    await vi.waitFor(() => expect(openedUiCalls).toEqual(["live-ui-call"]));
  });
});

describe("send 接受语义与创建选项", () => {
  it("草稿发送把显式模型/档位/预设与会话工作区传给 createSession，未选项省略", async () => {
    const f = fixture();
    await f.controller.newConversation("project-x");
    await f.controller.send(
      { text: "hi", attachments: [] },
      {
        model: { provider: "test", model: "fancy" },
        reasoningEffort: "high",
        permissionPreset: "smart",
      },
    );
    const create = f.calls.find((c) => c.method === "runtime.createSession");
    expect(create?.params).toMatchObject({
      cwd: "project-x",
      workspaceRoot: "project-x",
      model: { provider: "test", model: "fancy" },
      reasoningEffort: "high",
      permissionPreset: "smart",
    });
    const submit = f.calls.find((c) => c.method === "session.submit");
    expect(submit?.params).toMatchObject({ text: "hi", attachments: [] });
    // 默认模型查询带草稿工作区（项目层配置可能覆盖默认模型）
    expect(f.calls.find((c) => c.method === "runtime.defaultModel")).toBeUndefined();
  });

  it("未触碰的档位与预设不进 createSession 参数；defaultModel 按工作区查", async () => {
    const f = fixture();
    await f.controller.newConversation("project-x");
    await f.controller.send({ text: "hi", attachments: [] });
    const create = f.calls.find((c) => c.method === "runtime.createSession");
    expect(create?.params).toEqual({
      cwd: "project-x",
      workspaceRoot: "project-x",
      model: { provider: "test", model: "cheap" },
    });
    expect(f.calls.find((c) => c.method === "runtime.defaultModel")?.params).toEqual({
      workspaceRoot: "project-x",
    });
  });

  it("submit 在接受前被拒绝时抛出，会话保持未选中并按空闲路径关闭", async () => {
    const f = fixture(undefined, true);
    await f.controller.newConversation("plain");
    const input = { text: "hi", attachments: [] };
    await expect(f.controller.send(input)).rejects.toThrow("图片格式或尺寸不符合要求");
    expect(f.controller.selectedId).toBeNull();
    expect(f.controller.takeRejectedDraft(input)).toMatchObject({ text: "hi", workspace: "plain" });
    await vi.waitFor(() => expect(f.opened.size).toBe(0));
    expect(f.calls.some((c) => c.method === "session.close")).toBe(true);
  });

  it("createSession 返回后立即进入会话并挂上本地消息，正式条目到达后不重复", async () => {
    const f = fixture();
    f.holdSubmit();
    await f.controller.newConversation("plain");
    const pending = f.controller.send({ text: "你好", attachments: [] });
    await vi.waitFor(() => expect(f.controller.selectedId).not.toBeNull());
    const id = f.controller.selectedId ?? "";
    const entry = f.controller.opened.get(id);
    expect(entry?.outgoing.items.map((item) => item.input.text)).toEqual(["你好"]);
    expect(entry?.busy).toBe(true);
    expect(entry?.view.entries.filter((item) => item.kind === "user")).toHaveLength(0);
    f.releaseUserMessage(id);
    await pending;
    expect(entry?.outgoing.items).toEqual([]);
    expect(entry?.view.entries.filter((item) => item.kind === "user")).toHaveLength(1);
    expect(f.controller.selectedId).toBe(id);
  });

  it.each([false, true])("排队的草稿在切到 B（运行中：%s）后仍发往原工作区", async (running) => {
    const defer = new Set<string>();
    const f = fixture(undefined, false, undefined, defer);
    f.controller.setAgentSessions(new Set(["b", "blocker"]));
    await f.controller.open("b", "other-project");
    if (running) {
      f.event("b", "turn.started", { turnIndex: 1 });
      await vi.waitFor(() => expect(f.controller.selected?.view.currentTurn).toBeDefined());
    }
    await f.controller.open("blocker", "project");
    await f.controller.newConversation("draft-project");
    f.crash();
    f.controller.backendExited();
    defer.add("blocker");
    const block = f.controller.resumeBackend();
    await vi.waitFor(() =>
      expect(
        f.calls.filter(
          (c) => c.method === "runtime.resumeSession" && c.params.sessionId === "blocker",
        ),
      ).toHaveLength(2),
    );
    const before = f.calls.length;
    const input = { text: "原草稿", attachments: [] };
    const create = { model: { provider: "test", model: "original" } };
    const sent = running
      ? f.controller.submitInput(input, "steer", create)
      : f.controller.send(input, create);
    create.model.model = "changed";
    const switched = f.controller.open("b", "other-project");
    f.releaseResume("blocker");
    await Promise.all([block, sent, switched]);
    expect(f.calls.slice(before).filter((c) => c.params.sessionId === "b")).toEqual([]);
    expect(
      f.calls
        .slice(before)
        .filter((c) => c.method === "session.submit" || c.method === "session.enqueueInput"),
    ).toEqual([
      expect.objectContaining({
        method: "session.submit",
        params: expect.objectContaining({
          sessionId: expect.stringMatching(/^new-/),
          text: "原草稿",
        }),
      }),
    ]);
    expect(f.calls.find((c) => c.method === "runtime.createSession")?.params).toMatchObject({
      workspaceRoot: "draft-project",
      model: { provider: "test", model: "original" },
    });
    expect(f.controller.selectedId).toBe("b");
  });

  it("草稿连发只创建一个会话，第一条提交后第二条进同会话待发", async () => {
    const f = fixture();
    f.holdSubmit();
    await f.controller.newConversation("draft-project");
    const first = f.controller.submitInput({ text: "先", attachments: [] });
    const second = f.controller.submitInput({ text: "后", attachments: [] });
    await second;
    expect(f.calls.filter((c) => c.method === "runtime.createSession")).toHaveLength(1);
    const writes = f.calls.filter(
      (c) => c.method === "session.submit" || c.method === "session.enqueueInput",
    );
    expect(
      writes.map((c) => [
        c.method,
        c.params.sessionId,
        c.params.text ?? (c.params.input as { text: string } | undefined)?.text,
      ]),
    ).toEqual([
      ["session.submit", f.controller.selectedId, "先"],
      ["session.enqueueInput", f.controller.selectedId, "后"],
    ]);
    const id = f.controller.selectedId;
    if (id === null) throw new Error("没有新会话");
    f.releaseUserMessage(id);
    await first;
    f.complete(id);
  });

  it("已有会话点发送后立即切走，提交仍发往原会话", async () => {
    const f = fixture();
    await f.controller.open("a", "project");
    const sent = f.controller.submitInput({ text: "给 A", attachments: [] });
    const opened = f.controller.open("b", "other-project");
    await Promise.all([sent, opened]);
    expect(
      f.calls.filter((c) => c.method === "session.submit").map((c) => c.params.sessionId),
    ).toEqual(["a"]);
    expect(f.controller.selectedId).toBe("b");
  });

  it("后台重启替换条目时，已排队发送使用同 ID 的新句柄", async () => {
    const f = fixture();
    await f.controller.open("a", "project");
    const original = f.controller.selected;
    f.crash();
    f.controller.backendExited();
    const restarting = f.controller.resumeBackend();
    const sent = f.controller.send({ text: "恢复后发给 A", attachments: [] });
    await Promise.all([restarting, sent]);
    expect(f.controller.selected).not.toBe(original);
    expect(
      f.calls.filter((c) => c.method === "session.submit").map((c) => c.params.sessionId),
    ).toEqual(["a"]);
  });

  it("先归档原会话时，排队的发送报错且不向已归档会话提交", async () => {
    const f = fixture();
    await f.controller.open("a", "project");
    const client = await f.pool.ensure();
    const archived = f.controller.archive("a", () => client.runtime.archiveSession("a"));
    const rejected = expect(
      f.controller.submitInput({ text: "不能发", attachments: [] }),
    ).rejects.toThrow("请先打开会话");
    const opened = f.controller.open("b", "other-project");
    await Promise.all([archived, rejected, opened]);
    expect(
      f.calls.filter((c) => c.method === "session.submit" || c.method === "session.enqueueInput"),
    ).toEqual([]);
    expect(f.controller.selectedId).toBe("b");
  });

  it("上一条还在准备时连发，第二条在 enqueueInput 返回前留在本地待发，返回后即使快照未含该 id 也消失", async () => {
    const f = fixture();
    f.holdSubmit();
    f.holdEnqueue();
    await f.controller.open("a", "project");
    const first = f.controller.submitInput({ text: "先", attachments: [] });
    await vi.waitFor(() => expect(f.controller.opened.get("a")?.outgoing.items).toHaveLength(1));
    const second = f.controller.submitInput({ text: "后", attachments: [] }, "steer");
    await vi.waitFor(() =>
      expect(
        f.controller.opened.get("a")?.outgoing.items.map((item) => [item.place, item.input.text]),
      ).toEqual([
        ["turn", "先"],
        ["pending", "后"],
      ]),
    );
    f.releaseUserMessage("a");
    await first;
    // enqueueInput 返回时该条已被取走，快照里从未出现过 pi-1，本地行仍消失
    f.releaseEnqueue("a", { id: "pi-1", queued: true });
    await second;
    expect(f.controller.opened.get("a")?.outgoing.items).toEqual([]);
    expect(f.calls.filter((call) => call.method === "session.enqueueInput")).toHaveLength(1);
  });

  it("接受后正文与本地不同仍能替换；submission 落定后不留本地条目", async () => {
    const f = fixture();
    f.holdSubmit();
    await f.controller.open("a", "project");
    const entry = f.controller.opened.get("a");
    if (entry === undefined) throw new Error("缺少会话");
    const pending = f.controller.send({ text: "  规整前  \r\n", attachments: [] });
    await vi.waitFor(() => expect(entry.outgoing.items).toHaveLength(1));
    f.event("a", "turn.started", { turnIndex: 1 });
    f.releaseUserMessage("a", "规整前");
    await pending;
    expect(entry.outgoing.items).toEqual([]);
    expect(entry.view.entries.filter((item) => item.kind === "user")).toHaveLength(1);
    f.complete("a");

    // 即使没有对应的用户消息到达，submission 落定后也会清掉本地条目
    const orphan = f.controller.send({ text: "无正式条目", attachments: [] });
    await vi.waitFor(() => expect(entry.outgoing.items).toHaveLength(1));
    f.resolveHeldSubmit("a");
    await orphan;
    await vi.waitFor(() => expect(entry.outgoing.items).toEqual([]));
  });

  it("已打开的会话提交被 invalid_model 拒绝：记入 openErrors 供换模型卡片（ADR-0054）", async () => {
    const f = fixture(undefined, true, undefined, undefined, {
      message: "服务商 test 已停用（可在 设置 › 服务商 或 /provider 重新启用）",
      data: {
        code: "invalid_model",
        disabled: "provider",
        model: { provider: "test", model: "cheap" },
      },
    });
    await f.controller.open("a", "project");
    await expect(f.controller.send({ text: "hi", attachments: [] })).rejects.toThrow(
      "服务商 test 已停用",
    );
    expect(f.controller.openErrors.get("a")).toMatchObject({
      code: "invalid_model",
      disabled: "provider",
      disabledModel: { provider: "test", model: "cheap" },
    });
    // 不落全局错误条；会话仍打开且仍选中（主区由卡片替换，会话不关闭）
    expect(f.failures).toEqual([]);
    expect(f.controller.selectedId).toBe("a");
    expect(f.controller.opened.get("a")).toBeDefined();

    // 「用这个模型继续」对已打开会话走 setModel，不重新 resume
    await f.controller.open("a", "project", false, { provider: "test", model: "fancy" });
    expect(f.calls.filter((c) => c.method === "runtime.resumeSession")).toHaveLength(1);
    expect(f.calls.find((c) => c.method === "session.setModel")?.params).toMatchObject({
      model: { provider: "test", model: "fancy" },
    });
    expect(f.controller.openErrors.get("a")).toBeUndefined();

    // 重新启用后回到会话：只对已打开的会话清记录
    f.controller.openErrors.set("a", { message: "x", workspace: "project" });
    f.controller.acknowledgeReenabled("a");
    expect(f.controller.openErrors.get("a")).toBeUndefined();
    f.controller.openErrors.set("zz", { message: "x", workspace: "project" });
    f.controller.acknowledgeReenabled("zz");
    expect(f.controller.openErrors.get("zz")).toBeDefined();
  });
});

describe("后台崩溃与重启恢复", () => {
  it.each(["重启后台", "手动重试"])("%s续接未完成时保留选中视图并拒绝提交", async (mode) => {
    const deferred = new Set<string>();
    const f = fixture(undefined, false, undefined, undefined, undefined, undefined, deferred);
    await f.controller.open("a", "project");
    const message = f.event("a", "message.user", { content: [{ type: "text", text: "已有正文" }] });
    await vi.waitFor(() => expect(f.controller.selected?.view.lastSeq).toBe(message.seq));
    const view = f.controller.selected?.view;
    f.crash();
    f.controller.backendExited();
    deferred.add("a");
    const restoring =
      mode === "重启后台" ? f.controller.resumeBackend() : f.controller.open("a", "project");
    try {
      await vi.waitFor(() =>
        expect(
          f.calls.filter((call) => call.method === "session.subscribe").at(-1)?.params.afterSeq,
        ).toBe(message.seq),
      );
      expect(f.controller.selected?.view).toBe(view);
      const input = { text: "恢复前提交", attachments: [] };
      const outcome = vi.fn();
      const sends = [f.controller.send(input), f.controller.submitInput(input)].map((send) =>
        send.then(
          () => outcome("accepted"),
          () => outcome("rejected"),
        ),
      );
      await vi.waitFor(() => expect(outcome.mock.calls).toEqual([["rejected"], ["rejected"]]));
      await Promise.all(sends);
      expect(f.calls.filter((call) => call.method === "session.submit")).toHaveLength(0);
    } finally {
      f.releaseSubscribe("a");
      await restoring;
    }
    expect(f.controller.selected?.view).toBe(view);
    await f.controller.submitInput({ text: "恢复后提交", attachments: [] });
    expect(f.calls.filter((call) => call.method === "session.submit")).toHaveLength(1);
  });

  it.each(["重启后台", "手动重试"])("%s续接失败后放回原死会话", async (mode) => {
    const deferred = new Set<string>();
    const f = fixture(undefined, false, undefined, undefined, undefined, undefined, deferred);
    await f.controller.open("a", "project");
    const dead = f.controller.selected;
    f.crash();
    f.controller.backendExited();
    deferred.add("a");
    const restoring =
      mode === "重启后台"
        ? expect(f.controller.resumeBackend()).resolves.toMatchObject({
            failed: [{ id: "a", code: "io" }],
          })
        : expect(f.controller.open("a", "project")).rejects.toThrow("订阅失败");
    await vi.waitFor(() =>
      expect(f.calls.filter(({ method }) => method === "session.subscribe")).toHaveLength(2),
    );
    f.releaseSubscribe("a", true);
    await restoring;
    expect(f.controller.selected).toBe(dead);
    expect(f.controller.selected?.dead).toBe(true);
  });

  /** a 忙（send 未 complete）所以切到 b 后仍打开；b 空闲但被选中 */
  async function twoSessions(f: ReturnType<typeof fixture>, wsA = "project", wsB = "project") {
    await f.controller.open("a", wsA);
    await f.controller.send({ text: "run", attachments: [] }); // a 收到 seq 1
    await f.controller.open("b", wsB);
    f.event("a", "message.user", { content: [{ type: "text", text: "x" }] }); // a 收到 seq 2
  }

  it("后台退出时会话标 dead，保留 id、视图与 lastSeq 断点，选中不变", async () => {
    const f = fixture();
    await twoSessions(f);
    const viewA = f.controller.opened.get("a")?.view;
    f.crash();
    f.controller.backendExited();
    expect(f.controller.opened.get("a")?.dead).toBe(true);
    expect(f.controller.opened.get("b")?.dead).toBe(true);
    expect(f.controller.selectedId).toBe("b");
    expect(f.controller.opened.get("a")?.view).toBe(viewA);
    expect(viewA?.lastSeq).toBe(2);
    // dead 会话不可再提交
    await expect(f.controller.send({ text: "x", attachments: [] })).rejects.toThrow("后台已退出");
    // dead 会话不被空闲清理
    await f.controller.newConversation("plain");
    expect(f.controller.opened.get("a")?.dead).toBe(true);
  });

  it("重启后台后逐个 resumeSession 并按各自 lastSeq 续接订阅", async () => {
    const f = fixture();
    await twoSessions(f);
    const viewA = f.controller.opened.get("a")?.view;
    const viewB = f.controller.opened.get("b")?.view;
    f.crash();
    f.controller.backendExited();

    const result = await f.controller.resumeBackend();
    expect(result.failed).toEqual([]);
    // 新后台重新握手并逐个 resumeSession（旧后台的两个 + 新后台的两个）
    expect(f.calls.filter((c) => c.method === "initialize")).toHaveLength(2);
    expect(f.calls.filter((c) => c.method === "runtime.resumeSession")).toHaveLength(4);
    const subA = f.calls
      .filter((c) => c.method === "session.subscribe" && c.params.sessionId === "a")
      .at(-1);
    const subB = f.calls
      .filter((c) => c.method === "session.subscribe" && c.params.sessionId === "b")
      .at(-1);
    expect(subA?.params.afterSeq).toBe(2);
    expect(subB?.params.afterSeq).toBe(0);
    // 视图对象延续：浏览位置不变；选中仍是 b
    expect(f.controller.opened.get("a")?.view).toBe(viewA);
    expect(f.controller.opened.get("b")?.view).toBe(viewB);
    expect(f.controller.opened.get("a")?.dead).toBeUndefined();
    expect(f.controller.selectedId).toBe("b");
  });

  it("多个项目的会话在同一个后台一起恢复，单个失败不阻塞其余", async () => {
    const f = fixture(undefined, false, new Set(["a"]));
    // a 在 project-x、b 在 project-y：单后台崩溃后都在新后台恢复
    await twoSessions(f, "project-x", "project-y");
    f.crash();
    f.controller.backendExited();

    const result = await f.controller.resumeBackend();
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]).toMatchObject({ id: "a" });
    expect(result.failed[0]?.message).toContain("会话日志已损坏");
    // a 仍是 dead 可重试；b 已正常续接（没有按工作区分后台）
    expect(f.controller.opened.get("a")?.dead).toBe(true);
    expect(f.controller.opened.get("b")?.dead).toBeUndefined();
    expect(f.controller.opened.get("b")?.workspace).toBe("project-y");
    const subB = f.calls
      .filter((c) => c.method === "session.subscribe" && c.params.sessionId === "b")
      .at(-1);
    expect(subB?.params.afterSeq).toBe(0);
  });

  it("点开 dead 会话自动重启后台并按 lastSeq 续接", async () => {
    const f = fixture();
    await twoSessions(f);
    const viewA = f.controller.opened.get("a")?.view;
    f.crash();
    f.controller.backendExited();

    await f.controller.open("a", "project");
    const subA = f.calls
      .filter((c) => c.method === "session.subscribe" && c.params.sessionId === "a")
      .at(-1);
    expect(subA?.params.afterSeq).toBe(2);
    expect(f.controller.opened.get("a")?.view).toBe(viewA);
    expect(f.controller.opened.get("a")?.dead).toBeUndefined();
    // b 仍是 dead，等「重启后台」或点开时再恢复
    expect(f.controller.opened.get("b")?.dead).toBe(true);
  });
});

describe("每轮文件更改查询与文件撤销", () => {
  const change = (): TurnChanges => ({
    seq: 1,
    files: [
      {
        path: "Z:/project/a",
        status: "modified",
        added: 1,
        removed: 1,
        restorable: true,
        external: false,
      },
    ],
    untrackedCalls: 0,
  });
  it("打开、完成（含中断）与回退刷新；只撤销文件不提交、不删对话", async () => {
    const f = fixture();
    f.setChanges([change()]);
    await f.controller.open("a", "project");
    const entry = f.controller.selected;
    if (!entry) throw new Error("缺会话");
    expect(entry.turnChanges.get(1)).toEqual(change());
    expect(f.calls.filter((c) => c.method === "session.turnChanges")).toHaveLength(1);
    await f.controller.send({ text: "hello", attachments: [] });
    f.event("a", "turn.started", { turnIndex: 1 });
    expect(f.calls.filter((c) => c.method === "session.turnChanges")).toHaveLength(1);
    await expect(f.controller.rewindFiles(1)).rejects.toThrow("会话正在运行");
    f.event("a", "turn.completed", {
      reason: "aborted",
      steps: 1,
      usage: { inputTokens: 0, outputTokens: 0 },
    });
    f.complete("a");
    await vi.waitFor(() => expect(entry.busy).toBe(false));
    const before = f.calls.filter((c) => c.method === "session.turnChanges").length;
    const userEntries = entry.view.entries.filter((e) => e.kind === "user");
    await f.controller.rewindFiles(1);
    expect(f.calls.find((c) => c.method === "session.rewind")?.params).toMatchObject({
      targetSeq: 1,
      mode: "files",
    });
    expect(f.calls.filter((c) => c.method === "session.submit")).toHaveLength(1);
    expect(entry.view.entries.filter((e) => e.kind === "user")).toEqual(userEntries);
    expect(entry.turnChanges.get(1)?.reverted).toBeDefined();
    expect(f.calls.filter((c) => c.method === "session.turnChanges")).toHaveLength(before + 1);
  });
  it("重发：先回退再提交，用户提交的执行方式随提交带上（ADR-0076 §1）", async () => {
    const f = fixture();
    await f.controller.open("a", "project");
    await f.controller.resubmit(3, "加功能", "conversation", "plan");
    const rewindAt = f.calls.findIndex((c) => c.method === "session.rewind");
    const submitAt = f.calls.findIndex((c) => c.method === "session.submit");
    expect(f.calls[rewindAt]?.params).toMatchObject({ targetSeq: 3, mode: "conversation" });
    expect(submitAt).toBeGreaterThan(rewindAt);
    expect(f.calls[submitAt]?.params).toMatchObject({
      text: "加功能",
      attachments: [],
      workMode: "plan",
    });
  });
  it("重发转发附件；附件超限时在回退前拒绝，不触发 rewind", async () => {
    const f = fixture();
    await f.controller.open("a", "project");
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    await f.controller.resubmit(3, "带图重发", "both", undefined, undefined, [
      { data: png, mimeType: "image/png", label: "shot.png", source: "paste" },
    ]);
    const rewindAt = f.calls.findIndex((c) => c.method === "session.rewind");
    const submitAt = f.calls.findIndex((c) => c.method === "session.submit");
    expect(submitAt).toBeGreaterThan(rewindAt);
    expect(f.calls[submitAt]?.params).toMatchObject({
      text: "带图重发",
      attachments: [
        {
          mimeType: "image/png",
          label: "shot.png",
          source: "paste",
        },
      ],
    });
    expect(
      (f.calls[submitAt]?.params as { attachments?: { data: string }[] }).attachments?.[0]?.data,
    ).toBe(Buffer.from(png).toString("base64"));

    // 超过 10 个附件：在 rewind 前直接抛出，不破坏会话历史
    const rewindsBefore = f.calls.filter((c) => c.method === "session.rewind").length;
    const tooMany = Array.from({ length: 11 }, (_, i) => ({
      data: png,
      mimeType: "image/png",
      label: `img-${i}.png`,
      source: "paste" as const,
    }));
    await expect(
      f.controller.resubmit(3, "超限", "both", undefined, undefined, tooMany),
    ).rejects.toThrow("每条消息最多 10 个附件");
    expect(f.calls.filter((c) => c.method === "session.rewind")).toHaveLength(rewindsBefore);
  });
  it("懒加载 diff 命中缓存；计数变化清缓存，external 单独变化不清", async () => {
    const f = fixture();
    const turn = change();
    f.setChanges([turn]);
    await f.controller.open("a", "project");
    const entry = f.controller.selected;
    if (!entry) throw new Error("缺会话");
    await f.controller.turnChangeDiff(entry, 1, "Z:/project/a");
    await f.controller.turnChangeDiff(entry, 1, "Z:/project/a");
    expect(f.calls.filter((c) => c.method === "session.turnChangeDiff")).toHaveLength(1);
    f.setChanges([{ ...turn, files: turn.files.map((file) => ({ ...file, external: true })) }]);
    f.event("a", "turn.completed", {
      reason: "done",
      steps: 1,
      usage: { inputTokens: 0, outputTokens: 0 },
    });
    await vi.waitFor(() => expect(entry.turnChanges.get(1)?.files[0]?.external).toBe(true));
    expect(entry.changeDiffs.size).toBe(1);
    f.setChanges([{ ...turn, files: turn.files.map((file) => ({ ...file, added: 2 })) }]);
    f.event("a", "turn.completed", {
      reason: "done",
      steps: 1,
      usage: { inputTokens: 0, outputTokens: 0 },
    });
    await vi.waitFor(() => expect(entry.changeDiffs.size).toBe(0));
    await f.controller.turnChangeDiff(entry, 1, "Z:/project/a");
    expect(f.calls.filter((c) => c.method === "session.turnChangeDiff")).toHaveLength(2);
  });
  it("查询失败清卡片，只写诊断不打断对话", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const f = fixture();
      f.setChanges([change()]);
      await f.controller.open("a", "project");
      f.failChanges();
      f.event("a", "turn.completed", {
        reason: "aborted",
        steps: 1,
        usage: { inputTokens: 0, outputTokens: 0 },
      });
      await vi.waitFor(() => expect(f.controller.selected?.turnChanges.size).toBe(0));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(f.failures).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("activeConversationCount", () => {
  /** 只填状态判断用到的字段 */
  const entry = (
    patch: Partial<Pick<OpenConversation, "busy">> & {
      turn?: boolean;
      permission?: boolean;
      subagentPermission?: boolean;
    },
  ): OpenConversation => {
    const view = createSessionView();
    if (patch.turn === true) view.currentTurn = { turnId: "t1", turnIndex: 0 };
    if (patch.permission === true) {
      view.pendingPermission = {} as NonNullable<typeof view.pendingPermission>;
    }
    if (patch.subagentPermission === true) {
      view.pendingSubagentPermissions = [
        {} as NonNullable<(typeof view.pendingSubagentPermissions)[number]>,
      ];
    }
    return { view, busy: patch.busy ?? false } as unknown as OpenConversation;
  };

  it("运行中的 Turn、等待确认、子代理待确认、发送中都计入；空闲不计", () => {
    expect(activeConversationCount([])).toBe(0);
    expect(activeConversationCount([entry({}), entry({})])).toBe(0);
    expect(
      activeConversationCount([
        entry({ turn: true }),
        entry({ permission: true }),
        entry({ subagentPermission: true }),
        entry({ busy: true }),
        entry({}),
      ]),
    ).toBe(4);
  });
});
