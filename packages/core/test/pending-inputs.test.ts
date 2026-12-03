/**
 * ADR-0070 待发输入（运行中插话与排队）：安全点消费、排队在 done 后接续、
 * 非 done 结束暂停、编辑/撤回与消费的竞争、快照下发、回退目标与子会话拒绝。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, assert, describe, expect, it, vi } from "vitest";

import {
  createRuntime,
  type Runtime,
  type RuntimeSession,
  type SubmitInput,
} from "../src/index.js";
import { createPlatform } from "../src/platform/index.js";
import type { FileSystem } from "../src/platform/fs.js";
import { PendingInputs } from "../src/pending-inputs.js";
import { FakeProvider, type FakeScript, type ModelRequest } from "../src/provider/index.js";
import { steerMessage, type PreparedInput, type RuntimeEvent } from "../src/protocol/index.js";
import { createSessionStore } from "../src/session/index.js";
import { internalSession } from "./internal-session.js";

const tmpRoots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of tmpRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const makeTmp = (prefix: string): string => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
};

async function makeRuntime(options: {
  scripts?: FakeScript[] | undefined;
  provider?: FakeProvider | undefined;
  maxSteps?: number | undefined;
  retryLimit?: number | undefined;
  turn?: Record<string, unknown> | undefined;
}): Promise<{ runtime: Runtime; provider: FakeProvider; sessionsDir: string }> {
  const provider =
    options.provider ?? new FakeProvider({ scripts: options.scripts ?? [textScript("ok")] });
  const sessionsDir = makeTmp("nct-pi-sd-");
  const runtime = await createRuntime({
    cwd: makeTmp("nct-pi-ws-"),
    sessionsDir,
    providers: [provider],
    interactive: true,
    turn: {
      ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
      ...(options.retryLimit !== undefined ? { retryLimit: options.retryLimit } : {}),
      ...options.turn,
    },
  });
  return { runtime, provider, sessionsDir };
}

/** 一段文本后正常结束的脚本 */
const textScript = (text: string): FakeScript => [
  { type: "text_delta", text },
  { type: "finish", reason: "stop" },
];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function expectSentOnce(session: RuntimeSession, events: RuntimeEvent[], texts: string[]) {
  const users = events.filter((event) => event.type === "message.user");
  expect(users.map((event) => messageText(event.payload))).toEqual(texts);
  expect(users.every((event) => event.payload.steer !== true)).toBe(true);
  expect(session.pendingInputs()).toEqual({ items: [], paused: false });
}

/** 调用 ask_user 等待回答：测试用来把 Turn 稳定停在"工具执行中" */
const askScript: FakeScript = [
  {
    type: "tool_call",
    toolCallId: "q1",
    name: "ask_user",
    input: { questions: [{ question: "用哪个方案？" }] },
  },
  { type: "finish", reason: "tool_calls" },
];

function collect(session: RuntimeSession): RuntimeEvent[] {
  const events: RuntimeEvent[] = [];
  session.subscribe((event) => events.push(event));
  return events;
}

const durableTypes = (events: RuntimeEvent[]): string[] =>
  events
    .filter((event): event is Extract<RuntimeEvent, { seq: number }> => "seq" in event)
    .map((event) => event.type);

const messageText = (message: { content: unknown }): string => {
  if (typeof message.content === "string") return message.content;
  return (message.content as { type: string; text?: string }[])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
};

const requestText = (request: ModelRequest): string =>
  request.messages.map((message) => messageText(message)).join("\n");

/** 待发列表变化事件（快照） */
const pendingSnapshots = (events: RuntimeEvent[]) =>
  events
    .filter((event) => event.type === "input.pending")
    .map((event) => (event.type === "input.pending" ? event.payload : undefined));

const steerMessages = (events: RuntimeEvent[]) =>
  events.filter(
    (event): event is Extract<RuntimeEvent, { seq: number }> & { type: "message.user" } =>
      event.type === "message.user" && event.payload.steer === true,
  );

/** Turn 运行中（ask_user 挂起）时执行动作，动作完成后回答问题放行 */
function onQuestion(session: RuntimeSession, action: () => Promise<void>): void {
  session.subscribe((event) => {
    if (event.type !== "question.requested") return;
    void (async () => {
      await action();
      await session.respondQuestion(event.payload.requestId, {
        answers: [{ selected: [], text: "按你说的" }],
      });
    })();
  });
}

/** Turn 运行中（ask_user 挂起）时执行动作，不回答问题（用于中断场景） */
function onQuestionWithoutAnswer(session: RuntimeSession, action: () => Promise<void>): void {
  session.subscribe((event) => {
    if (event.type !== "question.requested") return;
    void action();
  });
}

async function enqueue(
  session: RuntimeSession,
  mode: "steer" | "queue",
  input: SubmitInput,
): Promise<string> {
  const result = await session.enqueueInput(mode, input);
  expect(result.queued).toBe(true);
  return result.id;
}

describe("文件附件排队", () => {
  it.each(["steer", "queue"] as const)("%s 带文件，快照只列名称大小，消费后可读", async (mode) => {
    const { runtime } = await makeRuntime({
      scripts: [askScript, textScript("done"), textScript("next")],
    });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const data = new TextEncoder().encode("queued file\n");
    onQuestion(session, async () => {
      await enqueue(session, mode, {
        attachments: [{ data, mimeType: "text/plain", label: "queue.log" }],
      });
      expect(session.pendingInputs().items[0]?.files).toEqual([
        { label: "queue.log", bytes: data.byteLength },
      ]);
    });
    await session.submit({ text: "start" });
    const user = session.state().history.find((h) => h.kind === "user" && h.files?.length);
    if (user?.kind !== "user" || !user.files?.[0]) throw new Error("missing queued file");
    expect(new TextDecoder().decode((await session.readAttachment(user.files[0].file)).data)).toBe(
      "queued file\n",
    );
    await session.close();
  });
});

describe("ADR-0070 插话（安全点消费）", () => {
  it("工具执行中插话：下一次请求里位于工具结果之后，日志带 steer", async () => {
    const provider = new FakeProvider({
      scripts: [askScript, textScript("收到补充要求")],
    });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    let steerId = "";
    onQuestion(session, async () => {
      steerId = await enqueue(session, "steer", { text: "改成蓝色主题" });
    });

    expect(await session.submit({ text: "做个页面" })).toBe("done");
    expect(provider.requests).toHaveLength(2);
    const second = provider.requests[1]?.messages ?? [];
    // 末尾是「工具结果 → 插话」
    expect(second.at(-2)?.role).toBe("tool");
    expect(second.at(-1)?.role).toBe("user");
    expect(messageText(second.at(-1) ?? { content: "" })).toContain("改成蓝色主题");

    const types = durableTypes(events);
    const steer = steerMessages(events);
    expect(steer).toHaveLength(1);
    expect(steer[0]?.payload.steer).toBe(true);
    const completedAt = types.lastIndexOf("tool.completed");
    const steerAt = events.findIndex(
      (event) => event.type === "message.user" && event.payload.steer === true,
    );
    expect(completedAt).toBeGreaterThanOrEqual(0);
    expect(steerAt).toBeGreaterThan(events.findIndex((event) => event.type === "tool.completed"));
    // 快照：入队 1 条，消费后清空
    expect(pendingSnapshots(events).map((snapshot) => snapshot?.items.length)).toEqual([1, 0]);
    expect(session.pendingInputs()).toEqual({ items: [], paused: false });
    expect(steerId).not.toBe("");
    await session.close();
  });

  it("纯文本输出中插话：不打断流，stop 后继续下一个 Step", async () => {
    const provider = new FakeProvider({
      scripts: [
        [
          { type: "text_delta", text: "先想一下" },
          { type: "wait", ms: 120 },
          { type: "text_delta", text: "结论如下" },
          { type: "finish", reason: "stop" },
        ],
        textScript("收到"),
      ],
    });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    let sent = false;
    session.subscribe((event) => {
      if (event.type !== "message.assistant.delta" || sent) return;
      sent = true;
      void session.enqueueInput("steer", { text: "补充：用蓝色" });
    });

    expect(await session.submit({ text: "分析一下" })).toBe("done");
    expect(provider.requests).toHaveLength(2);
    const assist = events.filter(
      (event): event is Extract<RuntimeEvent, { seq: number }> & { type: "message.assistant" } =>
        event.type === "message.assistant",
    );
    // 流没有被打断：第一条助手消息包含两段文字
    expect(JSON.stringify(assist[0]?.payload.content)).toContain("先想一下");
    expect(JSON.stringify(assist[0]?.payload.content)).toContain("结论如下");
    // 第二阶段请求带上插话
    expect(requestText(provider.requests[1] as ModelRequest)).toContain("补充：用蓝色");
    // 同一条 Turn 内：只有一次 turn.started
    expect(durableTypes(events).filter((type) => type === "turn.started")).toHaveLength(1);
    expect(steerMessages(events)).toHaveLength(1);
    await session.close();
  });

  it("多条插话一次取出且顺序正确", async () => {
    const provider = new FakeProvider({
      scripts: [askScript, textScript("都收到了")],
    });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    onQuestion(session, async () => {
      await enqueue(session, "steer", { text: "第一条：用蓝色" });
      await enqueue(session, "steer", { text: "第二条：字号大一点" });
    });

    expect(await session.submit({ text: "做个页面" })).toBe("done");
    const texts = steerMessages(events).map((event) =>
      event.payload.content
        .filter((block) => block.type === "text")
        .map((block) => (block.type === "text" ? block.text : ""))
        .join(""),
    );
    expect(texts).toEqual(["第一条：用蓝色", "第二条：字号大一点"]);
    const second = provider.requests[1]?.messages ?? [];
    expect(messageText(second.at(-2) ?? { content: "" })).toContain("第一条");
    expect(messageText(second.at(-1) ?? { content: "" })).toContain("第二条");
    await session.close();
  });
});

describe("ADR-0070 编辑与撤回", () => {
  it("编辑多块正文保留 reasoning、@ 引用快照，且重复编辑只替换正文文本", async () => {
    const { runtime } = await makeRuntime({ scripts: [askScript, textScript("好")] });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    const fs = createPlatform().fs;
    await fs.writeFile(path.join(session.state().meta.cwd, "reference.txt"), "引用原始快照");
    onQuestion(session, async () => {
      const id = await enqueue(session, "steer", {
        content: [
          { type: "reasoning", text: "保留的非文本块", providerData: { signature: "saved" } },
          { type: "text", text: "原正文 @reference.txt" },
          { type: "text", text: "第二段正文" },
        ],
      });
      await fs.writeFile(path.join(session.state().meta.cwd, "reference.txt"), "引用已经改变");
      await session.updateInput(id, { input: { text: "第一次编辑" } });
      await session.updateInput(id, { input: { text: "最终正文" } });
    });
    expect(await session.submit({ text: "开始" })).toBe("done");
    const content = steerMessages(events)[0]?.payload.content;
    expect(content?.slice(0, 2)).toEqual([
      { type: "reasoning", text: "保留的非文本块", providerData: { signature: "saved" } },
      { type: "text", text: "最终正文" },
    ]);
    expect(JSON.stringify(content)).toContain("引用原始快照");
    expect(JSON.stringify(content)).not.toContain("引用已经改变");
    expect(JSON.stringify(content)).not.toContain("第二段正文");
    expect(session.pendingInputs().items).toHaveLength(0);
    await session.close();
  });

  it("消费前编辑生效：发出的是新内容", async () => {
    const provider = new FakeProvider({ scripts: [askScript, textScript("好")] });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    onQuestion(session, async () => {
      const id = await enqueue(session, "steer", { text: "改成蓝色" });
      await session.updateInput(id, { input: { text: "改成绿色" } });
      // 切换成排队再切回插话：模式可改
      await session.updateInput(id, { mode: "queue" });
      await session.updateInput(id, { mode: "steer" });
    });

    expect(await session.submit({ text: "做个页面" })).toBe("done");
    const texts = steerMessages(events).map((event) => JSON.stringify(event.payload.content));
    expect(texts.join("\n")).toContain("改成绿色");
    expect(texts.join("\n")).not.toContain("改成蓝色");
    await session.close();
  });

  it("消费后编辑或撤回返回 input_consumed", async () => {
    const provider = new FakeProvider({ scripts: [askScript, textScript("好")] });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const ids: string[] = [];
    onQuestion(session, async () => {
      ids.push(await enqueue(session, "steer", { text: "改成蓝色" }));
    });

    expect(await session.submit({ text: "做个页面" })).toBe("done");
    const id = ids[0] as string;
    await expect(session.updateInput(id, { input: { text: "太晚了" } })).rejects.toMatchObject({
      code: "input_consumed",
    });
    await expect(session.cancelInput(id)).rejects.toMatchObject({ code: "input_consumed" });
    await session.close();
  });

  it("撤回后不会发出", async () => {
    const provider = new FakeProvider({ scripts: [askScript, textScript("好")] });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    onQuestion(session, async () => {
      const id = await enqueue(session, "steer", { text: "不要这条" });
      await session.cancelInput(id);
    });

    expect(await session.submit({ text: "做个页面" })).toBe("done");
    expect(steerMessages(events)).toHaveLength(0);
    expect(requestText(provider.requests[1] as ModelRequest)).not.toContain("不要这条");
    await session.close();
  });
});

describe("ADR-0070 排队", () => {
  it.each(["update", "resume"] as const)("空闲时 %s 会发出未暂停的残留插话", async (action) => {
    const { runtime, provider } = await makeRuntime({
      scripts: [textScript("好"), textScript("已发出")],
    });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    const take = PendingInputs.prototype.takeQueueHead;
    let add: PendingInputs["add"] | undefined;
    vi.spyOn(PendingInputs.prototype, "takeQueueHead").mockImplementation(function (
      this: PendingInputs,
    ) {
      add = this.add.bind(this);
      return take.call(this);
    });
    expect(await session.submit({ text: "开始" })).toBe("done");
    if (add === undefined) throw new Error("未捕获待发列表");
    // 模拟没有 Turn 消费的遗留条目；通过公开命令验证空闲恢复路径。
    const id = add("steer", { content: [{ type: "text", text: "残留插话" }], appended: [] });
    if (action === "update") await session.updateInput(id, { mode: "steer" });
    else await session.resumeInputs();
    expectSentOnce(session, events, ["开始", "残留插话"]);
    expect(provider.requests).toHaveLength(2);
    await session.close();
  });

  it("最后安全点之后、turn.completed 日志写入期间的插话按顺序开新 Turn", async () => {
    const { runtime } = await makeRuntime({
      provider: new FakeProvider({ handler: () => textScript("好") }),
    });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    const writing = deferred();
    const release = deferred();
    const fs = (internalSession(session) as unknown as { fs: FileSystem }).fs;
    const append = fs.appendFile.bind(fs);
    let held = false;
    vi.spyOn(fs, "appendFile").mockImplementation(async (file, data, options) => {
      if (!held && data.includes('"type":"turn.completed"')) {
        held = true;
        writing.resolve();
        await release.promise;
      }
      await append(file, data, options);
    });
    const submitting = session.submit({ text: "开始" });
    await writing.promise;
    await enqueue(session, "queue", { text: "先排队" });
    await enqueue(session, "steer", { text: "错过安全点的插话" });
    await enqueue(session, "queue", { text: "后排队" });
    release.resolve();
    expect(await submitting).toBe("done");
    expectSentOnce(session, events, ["开始", "先排队", "错过安全点的插话", "后排队"]);
    await session.close();
  });

  it.each(["steer", "queue"] as const)(
    "队首检查已空、循环清理时提交 %s 仍发出一次",
    async (mode) => {
      const modelStarted = deferred();
      const releaseModel = deferred();
      const provider = new FakeProvider({
        handler: async (_request, index) => {
          if (index === 0) {
            modelStarted.resolve();
            await releaseModel.promise;
          }
          return textScript("好");
        },
      });
      const { runtime } = await makeRuntime({ provider });
      const session = await runtime.createSession({ model: "fake/fake-model" });
      const events = collect(session);
      const take = PendingInputs.prototype.takeQueueHead;
      let inserted = false;
      vi.spyOn(PendingInputs.prototype, "takeQueueHead").mockImplementation(function (
        this: PendingInputs,
      ) {
        const head = take.call(this);
        if (head === undefined && !inserted) {
          inserted = true;
          // 精确停在最后一次空检查之后，模拟 enqueueInput 已完成准备并入列。
          // 同步注入避免文件引用准备的微任务时序把输入推迟到空闲直发路径。
          this.add(mode, { content: [{ type: "text", text: "收尾窗口输入" }], appended: [] });
        }
        return head;
      });
      const submitting = session.submit({ text: "开始" });
      await modelStarted.promise;
      releaseModel.resolve();
      expect(await submitting).toBe("done");
      expect(inserted).toBe(true);
      expectSentOnce(session, events, ["开始", "收尾窗口输入"]);
      expect(provider.requests).toHaveLength(2);
      await session.close();
    },
  );

  it("done 后取队首一条开新 Turn，逐条发完", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider = new FakeProvider({
      handler: async (_request, index) => {
        if (index === 0) {
          // 第一个 Turn 卡住一下，好在此期间入列两条排队输入
          // eslint-disable-next-line no-restricted-syntax -- 测试替身故意延时，为期间入列排队输入留窗口
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        return textScript(index === 0 ? "第一条回复" : "继续");
      },
    });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    let queued = false;
    session.subscribe((event) => {
      if (event.type !== "message.assistant.delta" || queued) return;
      queued = true;
      void (async () => {
        await enqueue(session, "queue", { text: "第二条消息" });
        await enqueue(session, "queue", { text: "第三条消息" });
        release();
      })();
    });

    expect(await session.submit({ text: "第一条消息" })).toBe("done");
    await gate;
    expect(provider.requests).toHaveLength(3);
    expect(requestText(provider.requests[1] as ModelRequest)).toContain("第二条消息");
    expect(requestText(provider.requests[1] as ModelRequest)).not.toContain("第三条消息");
    expect(requestText(provider.requests[2] as ModelRequest)).toContain("第三条消息");
    expect(session.pendingInputs()).toEqual({ items: [], paused: false });
    const users = session
      .state()
      .history.filter((entry) => entry.kind === "user")
      .map((entry) => (entry.kind === "user" ? entry.messageId : ""));
    expect(users).toHaveLength(3);
    await session.close();
  });

  it("空闲时 enqueue 直接开始 Turn，返回 queued=false", async () => {
    const provider = new FakeProvider({ scripts: [textScript("直接开始")] });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    const result = await session.enqueueInput("steer", { text: "现在就开始" });
    expect(result.queued).toBe(false);
    expect(provider.requests).toHaveLength(1);
    expect(requestText(provider.requests[0] as ModelRequest)).toContain("现在就开始");
    expect(session.pendingInputs()).toEqual({ items: [], paused: false });
    // 直接开始的那条不是插话
    expect(steerMessages(events)).toHaveLength(0);
    await session.close();
  });
});

describe("ADR-0070 非 done 结束：转排队并暂停", () => {
  it("空闲时将暂停条目改为插话再恢复，按普通消息发出且仅一次", async () => {
    const { runtime, provider } = await makeRuntime({ scripts: [askScript, textScript("恢复")] });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    let id = "";
    onQuestionWithoutAnswer(session, async () => {
      id = await enqueue(session, "queue", { text: "暂停后改插话" });
      session.interrupt();
    });
    expect(await session.submit({ text: "开始" })).toBe("aborted");
    await session.updateInput(id, { mode: "steer" });
    expect(session.pendingInputs().items[0]).toMatchObject({ mode: "steer", paused: true });
    expect(provider.requests).toHaveLength(1);
    await session.resumeInputs();
    await session.resumeInputs();
    expectSentOnce(session, events, ["开始", "暂停后改插话"]);
    expect(provider.requests).toHaveLength(2);
    await session.close();
  });

  it("中断后全部转排队并暂停，不自动发送；resumeInputs 从队首恢复", async () => {
    const provider = new FakeProvider({
      scripts: [askScript, textScript("恢复后继续"), textScript("第二条排队")],
    });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    onQuestionWithoutAnswer(session, async () => {
      await enqueue(session, "steer", { text: "插话 A" });
      await enqueue(session, "queue", { text: "排队 B" });
      session.interrupt();
    });

    expect(await session.submit({ text: "开始" })).toBe("aborted");
    const paused = session.pendingInputs();
    expect(paused.paused).toBe(true);
    expect(paused.items.map((item) => item.mode)).toEqual(["queue", "queue"]);
    expect(provider.requests).toHaveLength(1);

    await session.resumeInputs();
    expect(provider.requests).toHaveLength(3);
    const users = session
      .state()
      .history.filter((entry) => entry.kind === "user")
      .map((entry) => JSON.stringify(entry.kind === "user" ? entry.content : ""));
    expect(users[1]).toContain("插话 A");
    expect(users[2]).toContain("排队 B");
    expect(session.pendingInputs()).toEqual({ items: [], paused: false });
    expect(pendingSnapshots(events).at(-1)).toEqual({ items: [], paused: false });
    await session.close();
  });

  it("max_steps 后暂停；暂停中提交追加到队尾并恢复", async () => {
    const provider = new FakeProvider({
      scripts: [askScript, textScript("恢复"), textScript("第二条"), textScript("第三条")],
    });
    const { runtime } = await makeRuntime({ provider, maxSteps: 1 });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    onQuestion(session, async () => {
      await enqueue(session, "queue", { text: "第一条待发" });
      await enqueue(session, "queue", { text: "第二条待发" });
    });

    expect(await session.submit({ text: "开始" })).toBe("max_steps");
    expect(session.pendingInputs().paused).toBe(true);
    expect(provider.requests).toHaveLength(1);

    // 暂停中提交 = 追加到队尾并恢复；空闲时队首先发出
    const result = await session.enqueueInput("steer", { text: "第三条待发" });
    expect(result.queued).toBe(true);
    // 条目在写入 message.user 之前就已离开列表，所以等历史而不是等列表清空
    const userTexts = () =>
      session
        .state()
        .history.filter((entry) => entry.kind === "user")
        .map((entry) => JSON.stringify(entry.kind === "user" ? entry.content : ""));
    await expect.poll(() => userTexts().length).toBe(4);
    expect(session.pendingInputs().items).toHaveLength(0);
    const users = userTexts();
    expect(users[1]).toContain("第一条待发");
    expect(users[2]).toContain("第二条待发");
    expect(users[3]).toContain("第三条待发");
    await session.close();
  });

  it("错误结束同样转排队并暂停", async () => {
    const provider = new FakeProvider({
      handler: (_request, index) => {
        if (index === 0) return askScript;
        if (index === 1) return [{ type: "throw", error: new Error("provider down") }];
        return textScript("恢复后");
      },
    });
    const { runtime } = await makeRuntime({ provider, retryLimit: 0 });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    onQuestion(session, async () => {
      await enqueue(session, "queue", { text: "错误后的排队" });
    });

    expect(await session.submit({ text: "开始" })).toBe("error");
    expect(session.pendingInputs().paused).toBe(true);
    expect(session.pendingInputs().items).toHaveLength(1);
    expect(provider.requests).toHaveLength(2);

    await session.resumeInputs();
    expect(provider.requests).toHaveLength(3);
    expect(requestText(provider.requests[2] as ModelRequest)).toContain("错误后的排队");
    expect(session.pendingInputs()).toEqual({ items: [], paused: false });
    await session.close();
  });
});

describe("ADR-0070 快照、回退与子会话", () => {
  it("运行中入列后 pendingInputs() 与最后一份快照一致（新附加客户端对齐用）", async () => {
    const provider = new FakeProvider({ scripts: [askScript, textScript("好")] });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    let during: ReturnType<RuntimeSession["pendingInputs"]> | undefined;
    onQuestion(session, async () => {
      await enqueue(session, "steer", { text: "在运行中的插话" });
      during = session.pendingInputs();
    });

    expect(await session.submit({ text: "做个页面" })).toBe("done");
    expect(during?.items).toHaveLength(1);
    expect(during?.items[0]?.mode).toBe("steer");
    const snapshots = pendingSnapshots(events);
    // 入列的那份快照与 pendingInputs() 同形（除时间外逐字段一致）
    expect(snapshots[0]?.items.map((item) => item.text)).toEqual(["在运行中的插话"]);
    expect(snapshots[0]?.paused).toBe(false);
    await session.close();
  });

  it("回退目标不含插话，且不能回退到插话", async () => {
    const provider = new FakeProvider({ scripts: [askScript, textScript("好")] });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    onQuestion(session, async () => {
      await enqueue(session, "steer", { text: "插话" });
    });

    expect(await session.submit({ text: "原始请求" })).toBe("done");
    const targets = await session.rewindTargets();
    expect(targets).toHaveLength(1);
    expect(targets[0]?.text).toContain("原始请求");
    const steerSeq = steerMessages(events)[0]?.seq as number;
    expect(targets.some((target) => target.seq === steerSeq)).toBe(false);
    await expect(session.rewind(steerSeq, "conversation")).rejects.toMatchObject({
      code: "invalid_command",
    });
    await session.close();
  });

  it("子会话拒绝待发输入（invalid_command）", async () => {
    const provider = new FakeProvider({ scripts: [textScript("好")] });
    const { runtime, sessionsDir } = await makeRuntime({ provider });
    const parent = await runtime.createSession({ model: "fake/fake-model" });
    const child = await createSessionStore({
      platform: createPlatform(),
      sessionsDir,
    }).create({
      cwd: parent.state().meta.cwd,
      workspaceRoot: parent.state().meta.workspaceRoot,
      model: { provider: "fake", model: "fake-model" },
      permissionPreset: "default",
      nocturneVersion: "0.0.0-test",
      parent: { sessionId: parent.id, callId: "child-call" },
    });
    await child.close();
    const childSession = await runtime.resumeSession(child.id);
    await expect(childSession.enqueueInput("steer", { text: "不行" })).rejects.toMatchObject({
      code: "invalid_command",
    });
    await expect(childSession.resumeInputs()).rejects.toMatchObject({
      code: "invalid_command",
    });
    expect(childSession.pendingInputs()).toEqual({ items: [], paused: false });
    await childSession.close();
    await parent.close();
  });

  it("外部插话只取 steer 和 session，保留回报字段和暂停时的队列位置", () => {
    const store = new PendingInputs(() => undefined);
    const input: PreparedInput = {
      content: [{ type: "text", text: "dispatch result" }],
      appended: [],
      sessionReport: {
        dispatchId: "dispatch",
        targetSessionId: "target",
        kind: "final",
        status: "idle",
        turnOutcome: "done",
      },
    };
    const queued = store.add("queue", { ...input, sessionReport: undefined });
    const reservedId = store.add("session", input);
    const shell = store.add("shell", { ...input, sessionReport: undefined });
    const reserved = store.takeSteers(["steer", "session"], true);
    expect(reserved?.input).toBe(input);
    expect(steerMessage(input, "message")).toMatchObject({
      steer: true,
      content: input.content,
      sessionReport: input.sessionReport,
    });
    expect(store.takeSteers(["steer", "session"], true)).toBeUndefined();
    store.pauseAll();
    reserved?.restore();
    expect(store.snapshot().items).toMatchObject([
      { id: queued, mode: "queue", paused: true },
      { id: reservedId, mode: "session", paused: true },
      { id: shell, mode: "shell", paused: true },
    ]);
  });

  it.each([
    {
      name: "撤回唯一前驱后加入 B",
      before: ["Q"],
      after: [],
      removed: ["Q"],
      paused: false,
      order: ["A", "B"],
    },
    {
      name: "前驱和后继均保留",
      before: ["Q", "R"],
      after: ["S"],
      removed: [],
      paused: false,
      order: ["Q", "R", "A", "S", "B"],
    },
    {
      name: "撤回全部前驱但保留后继",
      before: ["Q", "R"],
      after: ["S"],
      removed: ["Q", "R"],
      paused: false,
      order: ["A", "S", "B"],
    },
    {
      name: "撤回部分前驱和全部后继后加入 B",
      before: ["Q", "R"],
      after: ["S"],
      removed: ["R", "S"],
      paused: false,
      order: ["Q", "A", "B"],
    },
    {
      name: "预留期间暂停队列",
      before: ["Q"],
      after: [],
      removed: ["Q"],
      paused: true,
      order: ["A", "B"],
    },
  ])("外部插话恢复顺序：$name", ({ before, after, removed, paused, order }) => {
    const store = new PendingInputs(() => undefined);
    const input = (text: string): PreparedInput => ({
      content: [{ type: "text", text }],
      appended: [],
    });
    const ids = new Map<string, string>();
    for (const text of before) ids.set(text, store.add("queue", input(text)));
    const a = store.add("steer", input("A"));
    for (const text of after) ids.set(text, store.add("queue", input(text)));
    const reserved = store.takeSteers(["steer", "session"], true);
    assert(reserved !== undefined);
    expect(reserved.input).toEqual(input("A"));
    for (const label of removed) {
      const id = ids.get(label);
      assert(id !== undefined);
      expect(store.cancel(id)).toBe("ok");
    }
    store.add("steer", input("B"));
    if (paused) store.pauseAll();
    reserved.restore();

    expect(store.snapshot().items.map((item) => item.text)).toEqual(order);
    if (paused) {
      expect(store.snapshot().items[0]).toMatchObject({ id: a, mode: "queue", paused: true });
      expect(store.takeQueueHead()).toBeUndefined();
    } else {
      expect(store.takeSteers(["steer", "session"])).toEqual([input("A"), input("B")]);
    }
  });

  it("turnStarted：无暂停条目时清除残留 paused，有暂停条目时保留暂停状态", () => {
    const store = new PendingInputs(() => undefined);
    const input = (text: string) => ({
      content: [{ type: "text" as const, text }],
      appended: [],
    });

    // 列表为空时 pauseAll 设 paused=true；开始新一轮前后台结果仍按暂停追加
    store.pauseAll();
    const id1 = store.add("subagent", input("before-new-turn"));
    expect(store.snapshot()).toMatchObject({
      paused: true,
      items: [{ id: id1, mode: "subagent", paused: true }],
    });

    // 有暂停条目时 turnStarted 不清掉暂停
    store.turnStarted();
    const id2 = store.add("subagent", input("while-paused-entries-exist"));
    expect(store.snapshot()).toMatchObject({
      paused: true,
      items: [
        { id: id1, paused: true },
        { id: id2, paused: true },
      ],
    });

    // 撤回全部暂停条目后再次 pauseAll（空列表残留标记），turnStarted 清除该标记
    store.cancel(id1);
    store.cancel(id2);
    store.pauseAll();
    store.turnStarted();
    const id3 = store.add("subagent", input("in-new-turn"));
    expect(store.snapshot()).toMatchObject({
      paused: false,
      items: [{ id: id3, mode: "subagent", paused: false }],
    });
    expect(store.takeSteers()).toHaveLength(1);

    // 新一轮再次中断后重新暂停
    store.pauseAll();
    const id4 = store.add("subagent", input("after-second-abort"));
    expect(store.snapshot()).toMatchObject({
      paused: true,
      items: [{ id: id4, mode: "subagent", paused: true }],
    });
  });
});

describe("ADR-0123 修订：运行中压缩排队", () => {
  it("运行中提交压缩：进入待发列表，done 后按顺序压缩再发后面的排队消息", async () => {
    const provider = new FakeProvider({
      scripts: [
        textScript("种子回复"),
        askScript,
        textScript("忙碌轮收尾"),
        textScript("SUMMARY-QUEUED"),
        textScript("排队消息回复"),
      ],
    });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    await session.submit({ text: "seed" });

    let compactPromise: Promise<void> | undefined;
    onQuestion(session, async () => {
      compactPromise = session.compact();
      void compactPromise.catch(() => undefined);
      expect(session.pendingInputs().items).toHaveLength(1);
      expect(session.pendingInputs().items[0]).toMatchObject({
        mode: "compact",
        text: "/compact",
        paused: false,
      });
      await enqueue(session, "queue", { text: "压缩之后的排队消息" });
    });

    expect(await session.submit({ text: "busy work" })).toBe("done");
    expect(compactPromise).toBeDefined();
    await compactPromise;

    // 压缩写入了摘要，且排在排队消息的新 Turn 之前
    const types = durableTypes(events);
    const compactedAt = types.indexOf("context.compacted");
    expect(compactedAt).toBeGreaterThan(-1);
    const compacted = events.find((event) => event.type === "context.compacted");
    expect(compacted?.type === "context.compacted" && compacted.payload.summary).toContain(
      "SUMMARY-QUEUED",
    );
    const queueUserAt = events.findIndex(
      (event) =>
        event.type === "message.user" && messageText(event.payload).includes("压缩之后的排队消息"),
    );
    expect(queueUserAt).toBeGreaterThan(compactedAt);
    expect(session.pendingInputs()).toEqual({ items: [], paused: false });
    await session.close();
  });

  it("排队的压缩失败：列表暂停，后面的条目不丢，compact() 按原错误拒绝", async () => {
    const provider = new FakeProvider({
      scripts: [
        textScript("种子回复"),
        askScript,
        textScript("忙碌轮收尾"),
        // 摘要沿用前缀失败 + 退回文本转录也失败 → compaction_failed
        [{ type: "throw", error: new Error("summary provider down") }],
        [{ type: "throw", error: new Error("summary provider down") }],
      ],
    });
    const { runtime } = await makeRuntime({ provider, retryLimit: 0 });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    collect(session);
    await session.submit({ text: "seed" });

    let compactPromise: Promise<void> | undefined;
    onQuestion(session, async () => {
      compactPromise = session.compact();
      void compactPromise.catch(() => undefined);
      await enqueue(session, "queue", { text: "压缩失败后的排队消息" });
    });

    expect(await session.submit({ text: "busy work" })).toBe("done");
    expect(compactPromise).toBeDefined();
    await expect(compactPromise).rejects.toMatchObject({ code: "compaction_failed" });

    // 列表暂停且不吞条目：排队消息还在，没有发出
    const pending = session.pendingInputs();
    expect(pending.paused).toBe(true);
    expect(pending.items).toHaveLength(1);
    expect(pending.items[0]?.text).toBe("压缩失败后的排队消息");
    expect(pending.items[0]?.mode).toBe("queue");
    expect(
      session
        .state()
        .history.filter((entry) => entry.kind === "user")
        .some((entry) =>
          JSON.stringify(entry.kind === "user" ? entry.content : "").includes(
            "压缩失败后的排队消息",
          ),
        ),
    ).toBe(false);
    await session.close();
  });

  it("排队的压缩被停止（interrupt）：列表暂停，compact() 以 compaction_interrupted 拒绝", async () => {
    const provider = new FakeProvider({
      scripts: [
        textScript("种子回复"),
        askScript,
        textScript("忙碌轮收尾"),
        [
          { type: "wait", ms: 500 },
          { type: "text_delta", text: "late" },
          { type: "finish", reason: "stop" },
        ],
      ],
    });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    await session.submit({ text: "seed" });

    let compactPromise: Promise<void> | undefined;
    onQuestion(session, async () => {
      compactPromise = session.compact();
      void compactPromise.catch(() => undefined);
      await enqueue(session, "queue", { text: "停止后的排队消息" });
    });
    session.subscribe((event) => {
      if (event.type === "runtime.status" && event.payload.status === "compacting") {
        session.interrupt();
      }
    });

    expect(await session.submit({ text: "busy work" })).toBe("done");
    expect(compactPromise).toBeDefined();
    await expect(compactPromise).rejects.toMatchObject({ code: "compaction_interrupted" });
    const pending = session.pendingInputs();
    expect(pending.paused).toBe(true);
    expect(pending.items).toHaveLength(1);
    expect(pending.items[0]?.text).toBe("停止后的排队消息");
    await session.close();
  });

  it("撤回排队的压缩：不执行压缩，compact() 以 compaction_interrupted 拒绝，后面的排队不受影响", async () => {
    const provider = new FakeProvider({
      scripts: [
        textScript("种子回复"),
        askScript,
        textScript("忙碌轮收尾"),
        textScript("排队消息回复"),
      ],
    });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    await session.submit({ text: "seed" });

    let compactPromise: Promise<void> | undefined;
    onQuestion(session, async () => {
      compactPromise = session.compact();
      void compactPromise.catch(() => undefined);
      const entry = session.pendingInputs().items[0];
      expect(entry).toBeDefined();
      await enqueue(session, "queue", { text: "撤回压缩后的排队消息" });
      await session.cancelInput(entry?.id as string);
    });

    expect(await session.submit({ text: "busy work" })).toBe("done");
    expect(compactPromise).toBeDefined();
    await expect(compactPromise).rejects.toMatchObject({ code: "compaction_interrupted" });
    // 压缩没有执行：没有摘要事件，压缩请求没有发出；排队消息照常开新 Turn
    expect(events.some((event) => event.type === "context.compacted")).toBe(false);
    expect(
      session
        .state()
        .history.filter((entry) => entry.kind === "user")
        .some((entry) =>
          JSON.stringify(entry.kind === "user" ? entry.content : "").includes(
            "撤回压缩后的排队消息",
          ),
        ),
    ).toBe(true);
    expect(session.pendingInputs()).toEqual({ items: [], paused: false });
    await session.close();
  });

  it("重复提交：待发已有压缩或压缩进行中都以 compaction_in_progress 拒绝", async () => {
    const provider = new FakeProvider({
      scripts: [
        textScript("种子回复"),
        askScript,
        textScript("忙碌轮收尾"),
        textScript("SUMMARY"),
        textScript("新内容回复"),
        [
          { type: "wait", ms: 500 },
          { type: "text_delta", text: "SUMMARY2" },
          { type: "finish", reason: "stop" },
        ],
      ],
    });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    await session.submit({ text: "seed" });

    let firstCompact: Promise<void> | undefined;
    onQuestion(session, async () => {
      firstCompact = session.compact();
      // 待发列表已有压缩条目：第二次提交被拒绝，列表仍只有一条
      await expect(session.compact()).rejects.toMatchObject({
        code: "compaction_in_progress",
      });
      expect(session.pendingInputs().items).toHaveLength(1);
    });
    expect(await session.submit({ text: "busy work" })).toBe("done");
    expect(firstCompact).toBeDefined();
    await firstCompact;

    // 压缩进行中（空闲路径）：同样拒绝。先补一轮新内容，让第二次压缩有可压缩边界
    expect(await session.submit({ text: "再来一轮" })).toBe("done");
    const compacting = new Promise<void>((resolve) => {
      const unsub = session.subscribe((event) => {
        if (event.type === "runtime.status" && event.payload.status === "compacting") {
          unsub();
          resolve();
        }
      });
    });
    const second = session.compact();
    await compacting;
    await expect(session.compact()).rejects.toMatchObject({ code: "compaction_in_progress" });
    await second;
    await session.close();
  });

  it("压缩条目只能撤回：编辑与模式切换以 invalid_command 拒绝", async () => {
    const provider = new FakeProvider({
      scripts: [textScript("种子回复"), askScript, textScript("忙碌轮收尾"), textScript("SUMMARY")],
    });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    await session.submit({ text: "seed" });

    let entryId = "";
    onQuestion(session, async () => {
      void session.compact().catch(() => undefined);
      entryId = session.pendingInputs().items[0]?.id as string;
      await expect(session.updateInput(entryId, { input: { text: "改写" } })).rejects.toMatchObject(
        { code: "invalid_command" },
      );
      await expect(session.updateInput(entryId, { mode: "steer" })).rejects.toMatchObject({
        code: "invalid_command",
      });
    });
    expect(await session.submit({ text: "busy work" })).toBe("done");
    await session.close();
  });

  it("空闲时 compact() 与原来一样立即压缩，不进待发列表", async () => {
    const provider = new FakeProvider({
      scripts: [textScript("种子回复"), textScript("SUMMARY-IDLE")],
    });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    await session.submit({ text: "seed" });

    await session.compact();
    const compacted = events.find((event) => event.type === "context.compacted");
    expect(compacted?.type === "context.compacted" && compacted.payload.summary).toContain(
      "SUMMARY-IDLE",
    );
    // 整个过程中待发列表没有出现过压缩条目
    expect(
      pendingSnapshots(events).some((snapshot) =>
        (snapshot?.items ?? []).some((item) => item.mode === "compact"),
      ),
    ).toBe(false);
    expect(session.pendingInputs()).toEqual({ items: [], paused: false });
    await session.close();
  });

  it("压缩在前的排队顺序：压缩先于已排队的消息执行（消息在压缩之后开新 Turn）", async () => {
    const provider = new FakeProvider({
      scripts: [
        textScript("种子回复"),
        askScript,
        textScript("忙碌轮收尾"),
        textScript("排队消息回复"),
        textScript("SUMMARY-FIRST"),
      ],
    });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    await session.submit({ text: "seed" });

    let compactPromise: Promise<void> | undefined;
    onQuestion(session, async () => {
      await enqueue(session, "queue", { text: "先排队的消息" });
      compactPromise = session.compact();
      void compactPromise.catch(() => undefined);
    });

    expect(await session.submit({ text: "busy work" })).toBe("done");
    expect(compactPromise).toBeDefined();
    await compactPromise;

    // 消息在队首先发出，压缩跟随其后（按提交顺序）
    const types = durableTypes(events);
    const queueUserAt = events.findIndex(
      (event) =>
        event.type === "message.user" && messageText(event.payload).includes("先排队的消息"),
    );
    const compactedAt = events.findIndex((event) => event.type === "context.compacted");
    expect(queueUserAt).toBeGreaterThan(-1);
    expect(compactedAt).toBeGreaterThan(queueUserAt);
    expect(types.indexOf("turn.completed")).toBeLessThan(compactedAt);
    expect(session.pendingInputs()).toEqual({ items: [], paused: false });
    await session.close();
  });

  it("压缩条目在队首时暂停列表，resumeInputs 后执行压缩再继续", async () => {
    const provider = new FakeProvider({
      scripts: [
        textScript("种子回复"),
        askScript,
        textScript("SUMMARY-RESUMED"),
        textScript("排队消息回复"),
      ],
    });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    collect(session);
    await session.submit({ text: "seed" });

    let compactPromise: Promise<void> | undefined;
    onQuestionWithoutAnswer(session, async () => {
      compactPromise = session.compact();
      void compactPromise.catch(() => undefined);
      await enqueue(session, "queue", { text: "恢复后的排队消息" });
      session.interrupt();
    });
    expect(await session.submit({ text: "busy work" })).toBe("aborted");

    // 中断后全部暂停：压缩与消息都还在列表里
    const paused = session.pendingInputs();
    expect(paused.paused).toBe(true);
    expect(paused.items.map((item) => item.mode)).toEqual(["compact", "queue"]);

    await session.resumeInputs();
    expect(compactPromise).toBeDefined();
    await compactPromise;
    expect(session.pendingInputs()).toEqual({ items: [], paused: false });
    await session.close();
  });

  it("空闲补发路径：压缩进行中撤回后面唯一的排队消息，压缩完成后状态回到 idle 且没有新 Turn", async () => {
    const provider = new FakeProvider({
      scripts: [
        textScript("种子回复"),
        askScript,
        textScript("忙碌轮收尾"),
        textScript("SUMMARY-CANCELLED"),
      ],
    });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    await session.submit({ text: "seed" });

    let compactPromise: Promise<void> | undefined;
    onQuestionWithoutAnswer(session, async () => {
      compactPromise = session.compact();
      void compactPromise.catch(() => undefined);
      await enqueue(session, "queue", { text: "压缩期间撤回的消息" });
      session.interrupt();
    });
    expect(await session.submit({ text: "busy work" })).toBe("aborted");

    const queuedId = session.pendingInputs().items.find((item) => item.mode === "queue")?.id;
    expect(queuedId).toBeDefined();
    let cancelPromise: Promise<void> | undefined;
    session.subscribe((event) => {
      // 压缩真正开始时撤回后面唯一的排队消息：压缩结束后队列为空、没有接续 Turn
      if (event.type === "runtime.status" && event.payload.status === "compacting" && queuedId) {
        cancelPromise = session.cancelInput(queuedId);
        void cancelPromise.catch(() => undefined);
      }
    });

    await session.resumeInputs();
    expect(compactPromise).toBeDefined();
    // 撤回先于压缩完成落地（用户在压缩进行中撤回）：断言依赖这个时序
    expect(cancelPromise).toBeDefined();
    await cancelPromise;
    await compactPromise;

    // 压缩完成且没有新 Turn（撤回的消息没有发出）
    expect(events.some((event) => event.type === "context.compacted")).toBe(true);
    expect(
      session
        .state()
        .history.filter((entry) => entry.kind === "user")
        .some((entry) =>
          JSON.stringify(entry.kind === "user" ? entry.content : "").includes("压缩期间撤回的消息"),
        ),
    ).toBe(false);
    expect(session.pendingInputs()).toEqual({ items: [], paused: false });
    // 修复点：压缩开始之后再无 idle 以外的结束状态——最后一个 runtime.status 必须是 idle
    const statuses = events
      .filter((event) => event.type === "runtime.status")
      .map((event) => (event.type === "runtime.status" ? event.payload.status : ""));
    expect(statuses).toContain("compacting");
    expect(statuses.at(-1)).toBe("idle");
    // seed + busy work 之外没有为撤回的消息开第 3 个 Turn
    expect(events.filter((event) => event.type === "turn.started").length).toBe(2);
    await session.close();
  });

  it("空闲补发路径：压缩被停止时列表暂停，状态回到 idle", async () => {
    const provider = new FakeProvider({
      scripts: [
        textScript("种子回复"),
        askScript,
        textScript("忙碌轮收尾"),
        [
          { type: "wait", ms: 500 },
          { type: "text_delta", text: "late" },
          { type: "finish", reason: "stop" },
        ],
      ],
    });
    const { runtime } = await makeRuntime({ provider });
    const session = await runtime.createSession({ model: "fake/fake-model" });
    const events = collect(session);
    await session.submit({ text: "seed" });

    let compactPromise: Promise<void> | undefined;
    onQuestionWithoutAnswer(session, async () => {
      compactPromise = session.compact();
      void compactPromise.catch(() => undefined);
      await enqueue(session, "queue", { text: "停止后保留的消息" });
      session.interrupt();
    });
    expect(await session.submit({ text: "busy work" })).toBe("aborted");

    // resumeInputs 进入空闲补发路径（pumpQueue）：压缩开始时立即停止它
    session.subscribe((event) => {
      if (event.type === "runtime.status" && event.payload.status === "compacting") {
        session.interrupt();
      }
    });

    const resume = session.resumeInputs();
    expect(compactPromise).toBeDefined();
    await expect(compactPromise).rejects.toMatchObject({ code: "compaction_interrupted" });
    await resume;

    // ADR-0070 §4：压缩被停止时列表暂停，后面的条目不丢
    const pending = session.pendingInputs();
    expect(pending.paused).toBe(true);
    expect(pending.items).toHaveLength(1);
    expect(pending.items[0]?.text).toBe("停止后保留的消息");
    // 修复点：没有接续 Turn 也必须回到 idle，不能停在 compacting
    const statuses = events
      .filter((event) => event.type === "runtime.status")
      .map((event) => (event.type === "runtime.status" ? event.payload.status : ""));
    expect(statuses).toContain("compacting");
    expect(statuses.at(-1)).toBe("idle");
    await session.close();
  });
});
