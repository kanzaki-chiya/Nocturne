import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRuntime,
  FakeProvider,
  type FakeScript,
  type OpenArtifactConnector,
  type OpenArtifactWakeDelivery,
  type OpenArtifactWakeResult,
  type Runtime,
} from "@nocturne/core";
import type { RuntimeEvent } from "@nocturne/core/protocol";
import {
  createMemoryTransportPair,
  createRpcClient,
  RpcError,
  type RpcClient,
} from "@nocturne/rpc/client";
import { createRpcServer } from "@nocturne/rpc/server";
import { cleanupTmp, textScript, tmpDir, until, VISION_MODELS } from "./harness.js";

const WINDOW_MS = 300;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  cleanupTmp();
});

function countSessionsChanged(client: RpcClient): { count: () => number; reset: () => void } {
  let count = 0;
  client.onNotification("runtime.sessionsChanged", (params) => {
    expect(params).toEqual({});
    count += 1;
  });
  return {
    count: () => count,
    reset: () => {
      count = 0;
    },
  };
}

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  await vi.waitFor(
    async () => {
      if (!(await check())) throw new Error(`等待超时：${label}`);
    },
    { timeout: timeoutMs, interval: 10 },
  );
}

/** 列表里的运行状态先消失，会话随后才收尾完；收尾期间提交会被拒绝，等它结束再交 */
async function submitWhenIdle(
  session: { submit(input: { text: string }): Promise<unknown> },
  text: string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await session.submit({ text });
      return;
    } catch (error) {
      const busy = error instanceof RpcError && error.code === "session_busy";
      if (!busy || Date.now() > deadline) throw error;
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeWakeConnector() {
  let onWake: ((wake: OpenArtifactWakeDelivery) => Promise<OpenArtifactWakeResult>) | undefined;
  const connector: OpenArtifactConnector = {
    tools: () => [],
    bindRuntime: (handlers) => {
      onWake = handlers.onWake;
    },
    syncSession: async () => undefined,
    setSessionStatus: async () => undefined,
    renameSession: async () => undefined,
    detachSession: async () => undefined,
    notifyFilesWritten: async () => undefined,
    readSelectionContext: async () => undefined,
    openView: async () => {
      throw new Error("unused");
    },
    resolveLocalUrl: async () => {
      throw new Error("unused");
    },
    getEmbedOrigins: async () => [],
    setTheme: async () => undefined,
    closeView: () => undefined,
    close: () => undefined,
  };
  return {
    connector,
    triggerWake: (wake: OpenArtifactWakeDelivery) => {
      if (!onWake) throw new Error("onWake not bound");
      return onWake(wake);
    },
  };
}

async function setupMultiProviderRpc(options: {
  providers: FakeProvider[];
  scheduler?: boolean;
  autoApproveAsk?: boolean;
  openArtifact?: OpenArtifactConnector;
}) {
  const ws = tmpDir("nct-dispatch-ws-");
  const home = tmpDir("nct-dispatch-home-");
  const sessionsDir = tmpDir("nct-dispatch-s-");
  vi.stubEnv("NOCTURNE_HOME", home);
  let runtimeRef: Runtime | undefined;
  const server = createRpcServer({
    nocturneVersion: "0.0.0-test",
    createRuntime: async (init) => {
      const runtime = await createRuntime({
        cwd: ws,
        sessionsDir,
        providers: options.providers,
        interactive: init.interactive,
        ...(options.scheduler === true ? { scheduler: true } : {}),
        ...(options.autoApproveAsk === true ? { permissions: { autoApproveAsk: true } } : {}),
        ...(options.openArtifact !== undefined ? { openArtifact: options.openArtifact } : {}),
        turn: { retryBaseDelayMs: 1 },
      });
      runtimeRef = runtime;
      return {
        runtime,
        sessionsDir,
        dispose: async () => {
          await runtime.close();
        },
      };
    },
  });
  const [serverEnd, clientEnd] = createMemoryTransportPair();
  const served = server.serve(serverEnd, { origin: "local" });
  const client = createRpcClient(clientEnd, { clientName: "local", interactive: true });
  await client.initialize();
  const addRemote = async () => {
    const [rServer, rClient] = createMemoryTransportPair();
    const rServed = server.serve(rServer, { origin: "remote" });
    const remote = createRpcClient(rClient, { clientName: "phone", interactive: true });
    await remote.initialize();
    return { client: remote, served: rServed };
  };
  return {
    ws,
    home,
    sessionsDir,
    client,
    served,
    addRemote,
    runtime: () => {
      if (runtimeRef === undefined) throw new Error("runtime 尚未初始化");
      return runtimeRef;
    },
  };
}

describe("Core 自主打开会话的 Hub 状态登记与通知", () => {
  it("普通会话派发：发起方仍在运行时，派发目标立刻通知并在列表中带 running、runningSince、openHere 与正确标题", async () => {
    const allowDispatch = deferred();
    const holdInitiator = deferred();
    const holdTarget = deferred();
    let initiatorWaiting = false;
    let targetStarted = false;
    let sourceCalls = 0;

    const source = new FakeProvider({
      id: "source",
      models: VISION_MODELS,
      handler: async (): Promise<FakeScript> => {
        sourceCalls += 1;
        if (sourceCalls === 1) {
          initiatorWaiting = true;
          await allowDispatch.promise;
          return [
            {
              type: "tool_call",
              toolCallId: "tc-start-1",
              name: "session_start",
              input: {
                cwd: h.ws,
                prompt: "新会话任务",
                model: "target/fake-1",
                title: "派发目标",
              },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        if (sourceCalls === 2) {
          await holdInitiator.promise;
          return textScript("发起方完成");
        }
        return textScript("收到回报");
      },
    });
    const target = new FakeProvider({
      id: "target",
      models: VISION_MODELS,
      handler: async (): Promise<FakeScript> => {
        targetStarted = true;
        await holdTarget.promise;
        return textScript("目标完成");
      },
    });

    const h = await setupMultiProviderRpc({ providers: [source, target], autoApproveAsk: true });
    const remote = await h.addRemote();
    try {
      const { session } = await h.client.runtime.createSession({ model: "source/fake-1" });
      await h.client.runtime.renameSession(session.id, "发起方");
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 100);
      const localChanged = countSessionsChanged(h.client);
      const remoteChanged = countSessionsChanged(remote.client);

      const initiatorTurn = session.submit({ text: "派一个新会话" });
      await until(() => initiatorWaiting, "发起方进入首步");
      // 等过发起方自己的合并窗口，避免借用发起方的通知
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 100);
      localChanged.reset();
      remoteChanged.reset();

      allowDispatch.resolve();
      await until(() => targetStarted, "派发目标开始运行");

      // 发起方还在运行，但派发目标应已按 300ms 合并窗口通知（本机与远程一致）
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 50);
      expect([localChanged.count(), remoteChanged.count()]).toEqual([1, 1]);

      const localList = await h.client.runtime.listSessions({ includeArchived: true });
      const remoteList = await remote.client.runtime.listSessions();
      const dispatched = localList.find((s) => s.client?.kind === "session");
      const remoteDispatched = remoteList.find((s) => s.client?.kind === "session");
      expect(dispatched).toMatchObject({
        firstText: "派发目标",
        status: "running",
        openHere: true,
        clientOpen: false,
        locked: true,
      });
      expect(dispatched?.runningSince).toEqual(expect.any(String));
      expect(remoteDispatched).toMatchObject({
        id: dispatched?.id,
        firstText: "派发目标",
        status: "running",
        openHere: true,
        runningSince: dispatched?.runningSince,
      });

      // 放行双方结束；无任何客户端打开目标会话时，目标照常关闭并释放锁
      localChanged.reset();
      remoteChanged.reset();
      holdInitiator.resolve();
      await initiatorTurn;
      holdTarget.resolve();

      await waitUntil(async () => {
        const item = (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === dispatched?.id,
        );
        return item?.openHere === false && item.locked === false;
      }, "派发目标做完后自动关闭并释放锁");

      const closed = (await h.client.runtime.listSessions({ includeArchived: true })).find(
        (s) => s.id === dispatched?.id,
      );
      expect(closed?.openHere).toBe(false);
      expect(closed?.clientOpen).toBe(false);
      expect(closed?.locked).toBe(false);
      expect(closed?.runningSince).toBeUndefined();
      expect(closed !== undefined && "status" in closed).toBe(false);

      await vi.advanceTimersByTimeAsync(WINDOW_MS + 50);
      expect(localChanged.count()).toBeGreaterThanOrEqual(1);
      expect(remoteChanged.count()).toBeGreaterThanOrEqual(1);
    } finally {
      allowDispatch.resolve();
      holdInitiator.resolve();
      holdTarget.resolve();
      remote.client.close();
      await h.client.shutdown();
      await Promise.all([h.served, remote.served]);
    }
  });

  it("助理派发：助理仍在运行时，派发目标立刻通知并在列表中带 running、runningSince、openHere 与正确标题", async () => {
    const allowDispatch = deferred();
    const holdAssistant = deferred();
    const holdTarget = deferred();
    let assistantWaiting = false;
    let targetStarted = false;
    let assistantCalls = 0;

    const assistantProvider = new FakeProvider({
      id: "assistant-p",
      models: VISION_MODELS,
      handler: async (): Promise<FakeScript> => {
        assistantCalls += 1;
        if (assistantCalls === 1) {
          // 助理初次创建的开场白
          return textScript("你好，我是助理");
        }
        if (assistantCalls === 2) {
          assistantWaiting = true;
          await allowDispatch.promise;
          return [
            {
              type: "tool_call",
              toolCallId: "tc-asst-start",
              name: "session_start",
              input: {
                cwd: h.ws,
                prompt: "助理派的活",
                model: "target/fake-1",
                title: "助理派发目标",
              },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        if (assistantCalls === 3) {
          await holdAssistant.promise;
          return textScript("已经派好活了");
        }
        return textScript("收到汇报");
      },
    });
    const target = new FakeProvider({
      id: "target",
      models: VISION_MODELS,
      handler: async (): Promise<FakeScript> => {
        targetStarted = true;
        await holdTarget.promise;
        return textScript("活干完了");
      },
    });

    const h = await setupMultiProviderRpc({
      providers: [assistantProvider, target],
      scheduler: true,
      autoApproveAsk: true,
    });
    const remote = await h.addRemote();
    try {
      const created = await h.client.runtime.createAssistant({
        model: "assistant-p/fake-1",
        permissionPreset: "bypass",
        workspaces: [h.ws],
      });
      await waitUntil(async () => {
        const overview = await h.client.runtime.getAssistant(created.id);
        return overview?.current !== undefined;
      }, "助理当前段就绪");
      const overview = await h.client.runtime.getAssistant(created.id);
      const assistantSessionId = overview?.current?.sessionId;
      if (assistantSessionId === undefined) throw new Error("助理当前段缺失");
      const { session: assistantSession } =
        await h.client.runtime.resumeSession(assistantSessionId);
      // 等助理开场白彻底结束进入空闲
      await waitUntil(() => assistantCalls >= 1, "助理开场白发出");
      await waitUntil(async () => {
        const item = (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === assistantSessionId,
        );
        return item?.status === undefined;
      }, "助理开场白结束进入空闲");
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 100);

      const localChanged = countSessionsChanged(h.client);
      const remoteChanged = countSessionsChanged(remote.client);

      const assistantTurn = submitWhenIdle(assistantSession, "帮我开个会话干活");
      await until(() => assistantWaiting, "助理进入本轮首步");
      // 等过助理自己的合并窗口
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 100);
      localChanged.reset();
      remoteChanged.reset();

      allowDispatch.resolve();
      await until(() => targetStarted, "助理派发目标开始运行");

      // 助理还在运行，派发目标应已按 300ms 窗口通知
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 50);
      expect([localChanged.count(), remoteChanged.count()]).toEqual([1, 1]);

      const localList = await h.client.runtime.listSessions({ includeArchived: true });
      const remoteList = await remote.client.runtime.listSessions();
      const dispatched = localList.find((s) => s.client?.kind === "session");
      expect(dispatched).toMatchObject({
        firstText: "助理派发目标",
        status: "running",
        openHere: true,
        locked: true,
      });
      expect(dispatched?.runningSince).toEqual(expect.any(String));
      expect(remoteList.find((s) => s.id === dispatched?.id)).toMatchObject({
        firstText: "助理派发目标",
        status: "running",
        openHere: true,
        runningSince: dispatched?.runningSince,
      });

      holdAssistant.resolve();
      await assistantTurn;
      holdTarget.resolve();

      await waitUntil(async () => {
        const item = (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === dispatched?.id,
        );
        return item?.openHere === false && item.locked === false;
      }, "助理派发目标完成后自动关闭并释放锁");
    } finally {
      allowDispatch.resolve();
      holdAssistant.resolve();
      holdTarget.resolve();
      remote.client.close();
      await h.client.shutdown();
      await Promise.all([h.served, remote.served]);
    }
  });

  it("派发会话出现待确认权限、处理后恢复、出现提问、回答后恢复、结束与关闭，每次状态切换均有通知", async () => {
    const holdAfterPerm = deferred();
    const holdAfterQuestion = deferred();
    let targetSteps = 0;
    let enteredStep2 = false;
    let enteredStep3 = false;
    let sourceHandler: () => Promise<FakeScript>;

    const source = new FakeProvider({
      id: "source",
      models: VISION_MODELS,
      handler: () => sourceHandler(),
    });
    let sourceCalls = 0;
    sourceHandler = async () => {
      sourceCalls += 1;
      if (sourceCalls === 1) {
        return [
          {
            type: "tool_call",
            toolCallId: "tc-start-pq",
            name: "session_start",
            input: {
              cwd: h.ws,
              prompt: "先写文件再提问",
              model: "target/fake-1",
              title: "状态流转目标",
              permissionPreset: "default",
            },
          },
          { type: "finish", reason: "tool_calls" },
        ];
      }
      return textScript("好");
    };
    const target = new FakeProvider({
      id: "target",
      models: VISION_MODELS,
      handler: async (): Promise<FakeScript> => {
        targetSteps += 1;
        if (targetSteps === 1) {
          return [
            {
              type: "tool_call",
              toolCallId: "w-1",
              name: "write",
              input: { path: "check.txt", content: "ok" },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        if (targetSteps === 2) {
          enteredStep2 = true;
          await holdAfterPerm.promise;
          return [
            {
              type: "tool_call",
              toolCallId: "q-1",
              name: "ask_user",
              input: {
                questions: [
                  {
                    question: "继续吗？",
                    options: [{ label: "是" }, { label: "否" }],
                  },
                ],
              },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        enteredStep3 = true;
        await holdAfterQuestion.promise;
        return textScript("全部完成");
      },
    });

    const h = await setupMultiProviderRpc({ providers: [source, target], autoApproveAsk: false });
    try {
      const { session: initiator } = await h.client.runtime.createSession({
        model: "source/fake-1",
        permissionPreset: "bypass",
      });
      await h.client.runtime.renameSession(initiator.id, "发起方");
      const initiatorEvents: RuntimeEvent[] = [];
      await initiator.subscribe((ev) => initiatorEvents.push(ev));
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 100);

      const changed = countSessionsChanged(h.client);
      const turn = initiator.submit({ text: "派发任务" });

      // 等待目标进入待确认权限（无需任何客户端打开目标会话）
      await waitUntil(async () => {
        const item = (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.client?.kind === "session",
        );
        return item?.status === "pending";
      }, "目标进入待确认权限");

      const targetItem = (await h.client.runtime.listSessions({ includeArchived: true })).find(
        (s) => s.client?.kind === "session",
      );
      if (targetItem === undefined) throw new Error("未找到状态流转目标");
      expect(targetItem).toMatchObject({
        firstText: "状态流转目标",
        openHere: true,
        status: "pending",
      });
      expect(targetItem.runningSince).toEqual(expect.any(String));

      await vi.advanceTimersByTimeAsync(WINDOW_MS + 50);
      expect(changed.count()).toBeGreaterThanOrEqual(1);

      await waitUntil(
        () =>
          initiatorEvents.some(
            (ev) => ev.type === "message.user" && ev.payload.sessionReport?.kind === "permission",
          ),
        "等待发起方收到权限回报",
      );
      const permReport = initiatorEvents.find(
        (ev) => ev.type === "message.user" && ev.payload.sessionReport?.kind === "permission",
      );
      if (permReport?.type !== "message.user") throw new Error("缺少权限回报");
      const permText = permReport.payload.content
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      const permReqId = /requestId:\s*(\S+)/.exec(permText)?.[1];
      if (!permReqId) throw new Error(`权限回报缺少 requestId: ${permText}`);

      await turn;
      await waitUntil(async () => {
        const item = (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === initiator.id,
        );
        return item?.status === undefined;
      }, "发起方处理完权限回报后空闲");

      // 由发起方代批权限，全程无任何客户端打开目标会话
      let approveDone = false;
      sourceHandler = async () => {
        if (!approveDone) {
          approveDone = true;
          return [
            {
              type: "tool_call",
              toolCallId: "tc-approve",
              name: "session_respond_permission",
              input: {
                sessionId: targetItem.id,
                requestId: permReqId,
                reply: { decision: "allow" },
              },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        return textScript("已处理");
      };

      await vi.advanceTimersByTimeAsync(WINDOW_MS + 100);
      changed.reset();
      await submitWhenIdle(initiator, "批准目标权限");
      await until(() => enteredStep2, "权限处理后目标恢复运行");

      const afterPerm = (await h.client.runtime.listSessions({ includeArchived: true })).find(
        (s) => s.id === targetItem.id,
      );
      expect(afterPerm).toMatchObject({ openHere: true, status: "running" });
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 50);
      expect(changed.count()).toBeGreaterThanOrEqual(1);

      // 放行进入提问
      changed.reset();
      holdAfterPerm.resolve();
      await waitUntil(async () => {
        const item = (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === targetItem.id,
        );
        return item?.status === "pending";
      }, "目标进入提问 pending");
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 50);
      expect(changed.count()).toBeGreaterThanOrEqual(1);

      await waitUntil(
        () =>
          initiatorEvents.some(
            (ev) => ev.type === "message.user" && ev.payload.sessionReport?.kind === "question",
          ),
        "等待发起方收到提问回报",
      );
      const qReport = initiatorEvents.find(
        (ev) => ev.type === "message.user" && ev.payload.sessionReport?.kind === "question",
      );
      if (qReport?.type !== "message.user") throw new Error("缺少提问回报");
      const qText = qReport.payload.content
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      const questionReqId = /requestId:\s*(\S+)/.exec(qText)?.[1] ?? "";
      if (!questionReqId) throw new Error(`提问回报缺少 requestId: ${qText}`);

      await waitUntil(async () => {
        const item = (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === initiator.id,
        );
        return item?.status === undefined;
      }, "发起方处理完提问回报后空闲");

      let answerDone = false;
      sourceHandler = async () => {
        if (!answerDone) {
          answerDone = true;
          return [
            {
              type: "tool_call",
              toolCallId: "tc-answer",
              name: "session_answer",
              input: {
                sessionId: targetItem.id,
                requestId: questionReqId,
                answers: [{ selected: ["是"] }],
              },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        return textScript("已回答");
      };

      await vi.advanceTimersByTimeAsync(WINDOW_MS + 100);
      changed.reset();
      await submitWhenIdle(initiator, "回答目标提问");
      await until(() => enteredStep3, "提问回答后目标恢复运行");

      const afterQuestion = (await h.client.runtime.listSessions({ includeArchived: true })).find(
        (s) => s.id === targetItem.id,
      );
      expect(afterQuestion).toMatchObject({ openHere: true, status: "running" });
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 50);
      expect(changed.count()).toBeGreaterThanOrEqual(1);

      // 放行结束并关闭
      changed.reset();
      holdAfterQuestion.resolve();
      await waitUntil(async () => {
        const item = (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === targetItem.id,
        );
        return item?.openHere === false && item.locked === false;
      }, "目标结束并关闭");
      const ended = (await h.client.runtime.listSessions({ includeArchived: true })).find(
        (s) => s.id === targetItem.id,
      );
      expect(ended?.openHere).toBe(false);
      expect(ended?.locked).toBe(false);
      expect(ended !== undefined && "status" in ended).toBe(false);
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 50);
      expect(changed.count()).toBeGreaterThanOrEqual(1);
    } finally {
      holdAfterPerm.resolve();
      holdAfterQuestion.resolve();
      await h.client.shutdown();
      await h.served;
    }
  });

  it("session_send 打开未打开的旧会话：状态、openHere 与通知正确，结束后照常关闭", async () => {
    const allowSend = deferred();
    const holdOld = deferred();
    let oldCalls = 0;
    let oldSecondRunning = false;
    let sourceCalls = 0;
    let sourceWaiting = false;
    let oldId = "";

    const source = new FakeProvider({
      id: "source",
      models: VISION_MODELS,
      handler: async (): Promise<FakeScript> => {
        sourceCalls += 1;
        if (sourceCalls === 1) {
          sourceWaiting = true;
          await allowSend.promise;
          return [
            {
              type: "tool_call",
              toolCallId: "tc-send-1",
              name: "session_send",
              input: { sessionId: oldId, prompt: "接着做" },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        return textScript("发好了");
      },
    });
    const oldProvider = new FakeProvider({
      id: "old",
      models: VISION_MODELS,
      handler: async (): Promise<FakeScript> => {
        oldCalls += 1;
        if (oldCalls === 1) return textScript("首轮完成");
        oldSecondRunning = true;
        await holdOld.promise;
        return textScript("续做完成");
      },
    });

    const h = await setupMultiProviderRpc({
      providers: [source, oldProvider],
      autoApproveAsk: true,
    });
    try {
      const { session: oldSession } = await h.client.runtime.createSession({ model: "old/fake-1" });
      oldId = oldSession.id;
      await h.client.runtime.renameSession(oldId, "旧会话");
      await oldSession.submit({ text: "第一轮" });
      await oldSession.close();
      await waitUntil(async () => {
        const item = (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === oldId,
        );
        return item?.openHere === false && item.locked === false;
      }, "旧会话已关闭");

      const { session: initiator } = await h.client.runtime.createSession({
        model: "source/fake-1",
      });
      await h.client.runtime.renameSession(initiator.id, "发起方");
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 100);
      const changed = countSessionsChanged(h.client);

      const initiatorTurn = initiator.submit({ text: "发给旧会话" });
      await until(() => sourceWaiting, "发起方进入首步");
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 100);
      changed.reset();

      allowSend.resolve();
      await until(() => oldSecondRunning, "旧会话被 session_send 唤醒运行");

      await vi.advanceTimersByTimeAsync(WINDOW_MS + 50);
      expect(changed.count()).toBeGreaterThanOrEqual(1);

      const runningItem = (await h.client.runtime.listSessions({ includeArchived: true })).find(
        (s) => s.id === oldId,
      );
      expect(runningItem).toMatchObject({
        id: oldId,
        firstText: "旧会话",
        openHere: true,
        status: "running",
        locked: true,
      });
      expect(runningItem?.runningSince).toEqual(expect.any(String));

      await initiatorTurn;
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 100);
      changed.reset();
      holdOld.resolve();

      await waitUntil(async () => {
        const item = (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === oldId,
        );
        return item?.openHere === false && item.locked === false;
      }, "旧会话做完后自动关闭并释放锁");
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 50);
      expect(changed.count()).toBeGreaterThanOrEqual(1);
    } finally {
      allowSend.resolve();
      holdOld.resolve();
      await h.client.shutdown();
      await h.served;
    }
  });

  it("客户端打开正在运行的派发会话再离开：运行中不被关闭，不重复登记通知，空闲后照常关闭", async () => {
    const holdTarget = deferred();
    const holdSecond = deferred();
    let targetStarted = false;
    let secondStarted = false;
    let targetHandler: () => Promise<FakeScript> = async () => {
      targetStarted = true;
      await holdTarget.promise;
      return [
        { type: "text_delta", text: "实时回复" },
        { type: "finish", reason: "stop" },
      ];
    };
    let sourceCalls = 0;
    let sourceHandler: () => Promise<FakeScript> = async () => {
      sourceCalls += 1;
      if (sourceCalls === 1) {
        return [
          {
            type: "tool_call",
            toolCallId: "tc-start-open",
            name: "session_start",
            input: {
              cwd: h.ws,
              prompt: "长任务",
              model: "target/fake-1",
              title: "打开再离开目标",
            },
          },
          { type: "finish", reason: "tool_calls" },
        ];
      }
      return textScript("好的");
    };

    const source = new FakeProvider({
      id: "source",
      models: VISION_MODELS,
      handler: () => sourceHandler(),
    });
    const target = new FakeProvider({
      id: "target",
      models: VISION_MODELS,
      handler: () => targetHandler(),
    });

    const h = await setupMultiProviderRpc({ providers: [source, target], autoApproveAsk: true });
    const remote = await h.addRemote();
    try {
      const { session: initiator } = await h.client.runtime.createSession({
        model: "source/fake-1",
      });
      await h.client.runtime.renameSession(initiator.id, "发起方");
      await initiator.submit({ text: "开个长任务" });
      await until(() => targetStarted, "目标运行中");
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 100);

      const targetId = (await h.client.runtime.listSessions({ includeArchived: true })).find(
        (s) => s.client?.kind === "session",
      )?.id;
      if (!targetId) throw new Error("未找到派发目标");

      const beforeOpen = (await h.client.runtime.listSessions({ includeArchived: true })).find(
        (s) => s.id === targetId,
      );
      expect(beforeOpen).toMatchObject({
        id: targetId,
        openHere: true,
        clientOpen: false,
        status: "running",
      });

      const changed = countSessionsChanged(h.client);
      // 本机客户端打开正在运行的派发会话，clientOpen 变为 true 且不触发多余的 sessionsChanged
      const { session: localOpened } = await h.client.runtime.resumeSession(targetId);
      expect(
        (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === targetId,
        ),
      ).toMatchObject({
        id: targetId,
        openHere: true,
        clientOpen: true,
        status: "running",
      });
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 100);
      expect(changed.count()).toBe(0);

      // 远程客户端也点开正在运行的派发会话并订阅实时事件
      const { session: remoteOpened } = await remote.client.runtime.resumeSession(targetId);
      const remoteEvents: RuntimeEvent[] = [];
      await remoteOpened.subscribe((ev) => remoteEvents.push(ev));

      // 本机客户端离开（关闭引用），目标仍在运行不应被提前关闭
      await localOpened.close();
      const stillRunningAfterLocalClose = (
        await h.client.runtime.listSessions({ includeArchived: true })
      ).find((s) => s.id === targetId);
      expect(stillRunningAfterLocalClose).toMatchObject({
        id: targetId,
        openHere: true,
        status: "running",
        locked: true,
      });

      // 放行目标完成：远程先看到实时流内容，之后离开让目标空闲关闭
      holdTarget.resolve();
      await waitUntil(
        () =>
          remoteEvents.some(
            (ev) => ev.type === "message.assistant.delta" && ev.payload.delta === "实时回复",
          ) && remoteEvents.some((ev) => ev.type === "turn.completed"),
        "远程收到派发会话实时流与完成事件",
      );

      await remoteOpened.close();
      await waitUntil(async () => {
        const item = (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === targetId,
        );
        return item?.openHere === false && item.locked === false;
      }, "客户端都离开且空闲后照常关闭并释放锁");
      expect(
        (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === targetId,
        ),
      ).toMatchObject({ openHere: false, clientOpen: false, locked: false });

      // 等待发起方处理完首轮回报后空闲
      await waitUntil(async () => {
        const item = (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === initiator.id,
        );
        return item?.status === undefined;
      }, "发起方处理首轮回报后空闲");

      // 再测一次：单客户端打开运行中派发会话后立即离开，运行中不被关闭，空闲后照常关闭
      targetHandler = async () => {
        secondStarted = true;
        await holdSecond.promise;
        return textScript("二轮完成");
      };
      let secondSourceStep = 0;
      sourceHandler = async () => {
        secondSourceStep += 1;
        if (secondSourceStep === 1) {
          return [
            {
              type: "tool_call",
              toolCallId: "tc-send-2",
              name: "session_send",
              input: { sessionId: targetId, prompt: "再跑一轮" },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        return textScript("二轮已派");
      };
      await submitWhenIdle(initiator, "再派一次");
      await until(() => secondStarted, "二轮运行中");
      const { session: openedOnce } = await h.client.runtime.resumeSession(targetId);
      await openedOnce.close();
      expect(
        (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === targetId,
        ),
      ).toMatchObject({ openHere: true, status: "running" });
      holdSecond.resolve();
      await waitUntil(async () => {
        const item = (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === targetId,
        );
        return item?.openHere === false && item.locked === false;
      }, "离开的运行会话空闲后照常关闭");
    } finally {
      holdTarget.resolve();
      holdSecond.resolve();
      remote.client.close();
      await h.client.shutdown();
      await Promise.all([h.served, remote.served]);
    }
  });

  it("定时任务入口：运行中带 openHere、running、runningSince 并通知，结束后关闭释放锁", async () => {
    const holdTask = deferred();
    let taskStarted = false;
    const provider = new FakeProvider({
      id: "fake",
      models: VISION_MODELS,
      handler: async (): Promise<FakeScript> => {
        taskStarted = true;
        await holdTask.promise;
        return textScript("巡检正常");
      },
    });
    const h = await setupMultiProviderRpc({ providers: [provider], scheduler: true });
    try {
      const saved = await h.client.runtime.saveSchedule({
        name: "每日巡检",
        prompt: "检查状态",
        workspace: h.ws,
        model: "fake/fake-model",
        schedule: { type: "manual" },
      });
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 100);
      const changed = countSessionsChanged(h.client);

      const started = await h.client.runtime.runSchedule({ id: saved.id });
      expect(started).toMatchObject({ started: true });
      const schedSessionId = started.started ? started.sessionId : "";
      await until(() => taskStarted, "定时任务进入模型流");

      await vi.advanceTimersByTimeAsync(WINDOW_MS + 50);
      expect(changed.count()).toBeGreaterThanOrEqual(1);

      const runningItem = (await h.client.runtime.listSessions({ includeArchived: true })).find(
        (s) => s.id === schedSessionId,
      );
      expect(runningItem).toMatchObject({
        id: schedSessionId,
        openHere: true,
        clientOpen: false,
        status: "running",
        locked: true,
      });
      expect(runningItem?.firstText).toContain("每日巡检");
      expect(runningItem?.runningSince).toEqual(expect.any(String));

      changed.reset();
      holdTask.resolve();
      await waitUntil(async () => {
        const item = (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === schedSessionId,
        );
        return item?.openHere === false && item.locked === false;
      }, "定时任务完成后自动关闭并释放锁");
      const finished = (await h.client.runtime.listSessions({ includeArchived: true })).find(
        (s) => s.id === schedSessionId,
      );
      expect(finished !== undefined && "status" in finished).toBe(false);
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 50);
      expect(changed.count()).toBeGreaterThanOrEqual(1);
    } finally {
      holdTask.resolve();
      await h.client.shutdown();
      await h.served;
    }
  });

  it("Open Artifact 唤醒入口：唤醒已关闭会话后带 openHere、running、runningSince 并通知，无人打开时自动关闭，客户端接管后 clientOpen 切换正确", async () => {
    const holdWake1 = deferred();
    const holdWake2 = deferred();
    let calls = 0;
    let wake1Running = false;
    let wake2Running = false;
    const wakeConnector = makeWakeConnector();
    const provider = new FakeProvider({
      id: "wake",
      models: VISION_MODELS,
      handler: async (): Promise<FakeScript> => {
        calls += 1;
        if (calls === 1) return textScript("初版完成");
        if (calls === 2) {
          wake1Running = true;
          await holdWake1.promise;
          return textScript("已按评论修改");
        }
        wake2Running = true;
        await holdWake2.promise;
        return textScript("二次评论修改");
      },
    });
    const h = await setupMultiProviderRpc({
      providers: [provider],
      openArtifact: wakeConnector.connector,
    });
    try {
      const { session } = await h.client.runtime.createSession({ model: "wake/fake-1" });
      await h.client.runtime.renameSession(session.id, "作品会话");
      await session.submit({ text: "做一个设计" });
      await session.close();
      await waitUntil(async () => {
        const item = (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === session.id,
        );
        return item?.openHere === false && item.locked === false;
      }, "作品会话已关闭");
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 100);
      const changed = countSessionsChanged(h.client);

      // 第一次唤醒：无人打开时自动关闭并释放锁
      const wakeResult = await wakeConnector.triggerWake({
        sessionId: session.id,
        workspace: h.ws,
        artifactId: "design-1",
        artifactUrl: "open-artifact://artifact/design-1",
        title: "设计稿",
        reason: "comment",
        fromKind: "owner",
        text: "请把标题字号调大",
        summary: "请把标题字号调大",
        dedupeKey: "wake-1",
      });
      expect(wakeResult.status).toBe("resumed");
      await until(() => wake1Running, "唤醒后的轮次进入模型流");

      await vi.advanceTimersByTimeAsync(WINDOW_MS + 50);
      expect(changed.count()).toBeGreaterThanOrEqual(1);

      const activeItem = (await h.client.runtime.listSessions({ includeArchived: true })).find(
        (s) => s.id === session.id,
      );
      expect(activeItem).toMatchObject({
        id: session.id,
        openHere: true,
        clientOpen: false,
        status: "running",
        locked: true,
      });
      expect(activeItem?.runningSince).toEqual(expect.any(String));

      changed.reset();
      holdWake1.resolve();
      await waitUntil(async () => {
        const item = (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === session.id,
        );
        return item?.openHere === false && item.locked === false;
      }, "唤醒会话结束后无人打开自动关闭并释放锁");
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 50);
      expect(changed.count()).toBeGreaterThanOrEqual(1);

      // 第二次唤醒：客户端打开接管后 clientOpen 变为 true，离开后变回 false
      const wakeResult2 = await wakeConnector.triggerWake({
        sessionId: session.id,
        workspace: h.ws,
        artifactId: "design-1",
        artifactUrl: "open-artifact://artifact/design-1",
        title: "设计稿",
        reason: "comment",
        fromKind: "owner",
        text: "再调一下配色",
        summary: "再调一下配色",
        dedupeKey: "wake-2",
      });
      expect(wakeResult2.status).toBe("resumed");
      await until(() => wake2Running, "二次唤醒进入模型流");
      expect(
        (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === session.id,
        ),
      ).toMatchObject({ id: session.id, openHere: true, clientOpen: false, status: "running" });

      const { session: claimedWake } = await h.client.runtime.resumeSession(session.id);
      expect(
        (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === session.id,
        ),
      ).toMatchObject({ id: session.id, openHere: true, clientOpen: true, status: "running" });

      holdWake2.resolve();
      await waitUntil(async () => {
        const item = (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === session.id,
        );
        return item?.status === undefined;
      }, "二次唤醒运行结束");
      await claimedWake.close();
      await waitUntil(async () => {
        const item = (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === session.id,
        );
        return item?.openHere === false && item.locked === false;
      }, "客户端离开后关闭并释放锁");
      expect(
        (await h.client.runtime.listSessions({ includeArchived: true })).find(
          (s) => s.id === session.id,
        ),
      ).toMatchObject({ id: session.id, openHere: false, clientOpen: false, locked: false });
    } finally {
      holdWake1.resolve();
      holdWake2.resolve();
      await h.client.shutdown();
      await h.served;
    }
  });

  it("会话回报唤起 Core 自主打开的发起方（二级派发 A→B→C）：B 醒来立刻显示运行中并通知，结束后关闭", async () => {
    const holdC = deferred();
    const holdBResume = deferred();
    let cStarted = false;
    let bResumed = false;
    let aCalls = 0;
    let bCalls = 0;

    const pA = new FakeProvider({
      id: "pa",
      models: VISION_MODELS,
      handler: async (): Promise<FakeScript> => {
        aCalls += 1;
        if (aCalls === 1) {
          return [
            {
              type: "tool_call",
              toolCallId: "a-start-b",
              name: "session_start",
              input: { cwd: h.ws, prompt: "派给 C", model: "pb/fake-1", title: "中间会话B" },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        return textScript("A完成");
      },
    });
    const pB = new FakeProvider({
      id: "pb",
      models: VISION_MODELS,
      handler: async (): Promise<FakeScript> => {
        bCalls += 1;
        if (bCalls === 1) {
          return [
            {
              type: "tool_call",
              toolCallId: "b-start-c",
              name: "session_start",
              input: { cwd: h.ws, prompt: "干活 C", model: "pc/fake-1", title: "末端会话C" },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        if (bCalls === 2) return textScript("B首轮结束等C");
        bResumed = true;
        await holdBResume.promise;
        return textScript("B汇总完成");
      },
    });
    const pC = new FakeProvider({
      id: "pc",
      models: VISION_MODELS,
      handler: async (): Promise<FakeScript> => {
        cStarted = true;
        await holdC.promise;
        return textScript("C完成");
      },
    });

    const h = await setupMultiProviderRpc({ providers: [pA, pB, pC], autoApproveAsk: true });
    try {
      const { session: sA } = await h.client.runtime.createSession({ model: "pa/fake-1" });
      await h.client.runtime.renameSession(sA.id, "会话A");
      await sA.submit({ text: "启动链路" });
      await until(() => cStarted, "C 开始运行");
      await waitUntil(async () => {
        const list = await h.client.runtime.listSessions({ includeArchived: true });
        const b = list.find((s) => s.firstText === "中间会话B");
        return b?.openHere === true && b.status === undefined;
      }, "B 首轮结束进入等待回报状态");
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 100);
      const changed = countSessionsChanged(h.client);

      holdC.resolve();
      await until(() => bResumed, "C 回报唤起 B 运行第二轮");

      await vi.advanceTimersByTimeAsync(WINDOW_MS + 50);
      expect(changed.count()).toBeGreaterThanOrEqual(1);

      const bRunning = (await h.client.runtime.listSessions({ includeArchived: true })).find(
        (s) => s.firstText === "中间会话B",
      );
      expect(bRunning).toMatchObject({
        firstText: "中间会话B",
        openHere: true,
        status: "running",
        locked: true,
      });
      expect(bRunning?.runningSince).toEqual(expect.any(String));

      holdBResume.resolve();
      await waitUntil(async () => {
        const list = await h.client.runtime.listSessions({ includeArchived: true });
        const b = list.find((s) => s.firstText === "中间会话B");
        const c = list.find((s) => s.firstText === "末端会话C");
        return b?.openHere === false && b.locked === false && c?.openHere === false;
      }, "B 与 C 全部结束后自动关闭并释放锁");
    } finally {
      holdC.resolve();
      holdBResume.resolve();
      await h.client.shutdown();
      await h.served;
    }
  });

  it("子代理与组曲协调者仍然不进默认会话列表", async () => {
    let calls = 0;
    const provider = new FakeProvider({
      id: "main",
      models: VISION_MODELS,
      handler: async (req): Promise<FakeScript> => {
        calls += 1;
        // 子代理请求带 finish 工具，直接收尾
        if (req.tools.some((t) => t.name === "finish")) {
          return [
            {
              type: "tool_call",
              toolCallId: "fin-1",
              name: "finish",
              input: { result: "子代理完成" },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        if (calls === 1) {
          return [
            {
              type: "tool_call",
              toolCallId: "sub-1",
              name: "task",
              input: { task: "查一下目录", preset: "explore" },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        return textScript("主会话完成");
      },
    });
    const h = await setupMultiProviderRpc({ providers: [provider], autoApproveAsk: true });
    try {
      const suite = await h.client.runtime.createSuite({
        name: "测试组曲",
        workspaces: [h.ws],
        model: "main/fake-1",
      });
      const { session } = await h.client.runtime.createSession({ model: "main/fake-1" });
      await session.submit({ text: "跑个子代理" });
      await vi.advanceTimersByTimeAsync(WINDOW_MS + 100);

      const defaultList = await h.client.runtime.listSessions({ includeArchived: true });
      expect(defaultList.map((s) => s.id)).toEqual([session.id]);
      expect(defaultList.some((s) => s.id === suite.coordinatorSessionId)).toBe(false);
      expect(defaultList.some((s) => s.parent !== undefined)).toBe(false);

      const withSubagents = await h.client.runtime.listSessions({
        includeArchived: true,
        includeSubagents: true,
      });
      expect(withSubagents.some((s) => s.parent?.sessionId === session.id)).toBe(true);
    } finally {
      await h.client.shutdown();
      await h.served;
    }
  });
});
