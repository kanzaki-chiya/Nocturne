import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { FakeProvider, type FakeScript } from "@nocturne/core";
import { createSessionView, reduceSessionView, type RuntimeEvent } from "@nocturne/core/protocol";
import { trackSessionView } from "../src/client/index.js";

import {
  cleanupTmp,
  connect,
  MODEL,
  textScript,
  until,
  VISION_MODELS,
  type Harness,
} from "./harness.js";

afterEach(cleanupTmp);

const writeThenDone = (): FakeScript[] => [
  [
    {
      type: "tool_call",
      toolCallId: "w1",
      name: "write",
      input: { path: "out.txt", content: "written-by-agent" },
    },
    { type: "finish", reason: "tool_calls" },
  ],
  textScript("done"),
];

async function open(h: Harness) {
  const { session } = await h.client.runtime.createSession({ model: MODEL });
  const events: RuntimeEvent[] = [];
  await session.subscribe((e) => events.push(e));
  return { session, events };
}

describe("权限请求往返", () => {
  it("permission.requested 事件 → respondPermission(allow) → 工具执行、Turn 完成", async () => {
    const h = await connect({ scripts: writeThenDone() });
    const { session, events } = await open(h);
    const turn = session.submit({ text: "写文件" });
    await until(() => events.some((e) => e.type === "permission.requested"), "权限请求");
    const requested = events.find((e) => e.type === "permission.requested");
    if (requested?.type !== "permission.requested") throw new Error("缺少权限请求");
    expect(existsSync(path.join(h.ws, "out.txt"))).toBe(false);

    await session.respondPermission(requested.payload.requestId, { decision: "allow" });
    expect(await turn).toBe("done");
    expect(readFileSync(path.join(h.ws, "out.txt"), "utf8")).toBe("written-by-agent");
    const resolved = events.find((e) => e.type === "permission.resolved");
    expect(resolved?.type === "permission.resolved" && resolved.payload.source).toBe("user");
    h.client.close();
    await h.served;
  });

  it("deny 并附反馈：工具被拒，反馈回到模型；重复回复 unknown_request", async () => {
    const h = await connect({ scripts: writeThenDone() });
    const { session, events } = await open(h);
    const turn = session.submit({ text: "写文件" });
    await until(() => events.some((e) => e.type === "permission.requested"), "权限请求");
    const requested = events.find((e) => e.type === "permission.requested");
    if (requested?.type !== "permission.requested") throw new Error("缺少权限请求");
    const { requestId } = requested.payload;

    await session.respondPermission(requestId, { decision: "deny", feedback: "别写这里" });
    expect(await turn).toBe("done");
    expect(existsSync(path.join(h.ws, "out.txt"))).toBe(false);
    const completed = events.find((e) => e.type === "tool.completed");
    expect(completed?.type === "tool.completed" && completed.payload.status).toBe("denied");
    await expect(session.respondPermission(requestId, { decision: "allow" })).rejects.toMatchObject(
      { code: "unknown_request" },
    );
    h.client.close();
    await h.served;
  });
});

describe("提问往返（ask_user）", () => {
  const askThenDone = (): FakeScript[] => [
    [
      {
        type: "tool_call",
        toolCallId: "q1",
        name: "ask_user",
        input: {
          questions: [
            {
              question: "用哪个数据库？",
              header: "选型",
              options: [
                { label: "PostgreSQL", description: "关系型" },
                { label: "SQLite", description: "嵌入式" },
              ],
            },
          ],
        },
      },
      { type: "finish", reason: "tool_calls" },
    ],
    textScript("done"),
  ];

  it("question.requested → respondQuestion：不合法的回复 invalid_reply 且请求保持等待，合法回复后 Turn 完成", async () => {
    const h = await connect({ scripts: askThenDone() });
    const { session, events } = await open(h);
    const turn = session.submit({ text: "选库" });
    await until(() => events.some((e) => e.type === "question.requested"), "提问请求");
    const requested = events.find((e) => e.type === "question.requested");
    if (requested?.type !== "question.requested") throw new Error("缺少提问请求");
    const { requestId } = requested.payload;
    const send = h.clientTransport.send.bind(h.clientTransport);
    const malformed = vi.spyOn(h.clientTransport, "send").mockImplementation((line) => {
      const request = JSON.parse(line) as {
        method?: string;
        params?: { reply?: { answers: unknown[] } };
      };
      if (request.method === "session.respondQuestion" && request.params?.reply)
        request.params.reply.answers = [null];
      send(JSON.stringify(request));
    });
    await expect(
      session.respondQuestion(requestId, { answers: [{ selected: [] }] }),
    ).rejects.toMatchObject({ code: "invalid_reply", rpcCode: -32001 });
    malformed.mockRestore();

    await expect(
      session.respondQuestion(requestId, { answers: [{ selected: ["不存在的选项"] }] }),
    ).rejects.toMatchObject({ code: "invalid_reply", rpcCode: -32001 });
    await session.respondQuestion(requestId, { answers: [{ selected: ["PostgreSQL"] }] });
    expect(await turn).toBe("done");
    const completed = events.find((e) => e.type === "tool.completed");
    expect(completed?.type === "tool.completed" && completed.payload.status).toBe("ok");
    await expect(
      session.respondQuestion(requestId, { answers: [{ selected: ["SQLite"] }] }),
    ).rejects.toMatchObject({ code: "unknown_request" });
    h.client.close();
    await h.served;
  });

  it("提问等待中取消订阅并重新订阅（从头与从 afterSeq 续订）均补发 question.requested，结算后不再补发", async () => {
    const h = await connect({ scripts: askThenDone() });
    const { session } = await h.client.runtime.createSession({ model: MODEL });
    const initialEvents: RuntimeEvent[] = [];
    const sub0 = await session.subscribe((e) => initialEvents.push(e));
    const turn = session.submit({ text: "选库" });
    await until(() => initialEvents.some((e) => e.type === "question.requested"), "初始提问请求");
    const requested = initialEvents.find((e) => e.type === "question.requested");
    if (requested?.type !== "question.requested") throw new Error("缺少初始提问请求");

    // 1. 取消订阅后从头订阅（afterSeq = 0）：补发 eseq: 0 的 question.requested 且位于回放持久事件之后
    await sub0.unsubscribe();
    const fromStartEvents: RuntimeEvent[] = [];
    const trackerFromStart = await trackSessionView(session, (_view, event) => {
      fromStartEvents.push(event);
    });
    const lastDurableIdx = fromStartEvents.findLastIndex((e) => "seq" in e);
    const snapshotIdx = fromStartEvents.findIndex(
      (e) => e.type === "question.requested" && e.eseq === 0,
    );
    expect(snapshotIdx).toBeGreaterThan(-1);
    expect(snapshotIdx).toBeGreaterThan(lastDurableIdx);
    expect(trackerFromStart.view.pendingQuestion).toEqual({
      requestId: requested.payload.requestId,
      callId: requested.payload.callId,
      questions: requested.payload.questions,
    });
    const afterSeq = trackerFromStart.lastSeq;
    expect(afterSeq).toBeGreaterThan(0);

    // 2. 取消订阅后从 afterSeq 续订：仅归约过持久事件的视图应补回 pendingQuestion
    await trackerFromStart.stop();
    const durableOnlyView = createSessionView();
    for (const ev of fromStartEvents) {
      if ("seq" in ev) reduceSessionView(durableOnlyView, ev);
    }
    expect(durableOnlyView.pendingQuestion).toBeUndefined();
    const resumedEvents: RuntimeEvent[] = [];
    const trackerResumed = await trackSessionView(
      session,
      (_view, event) => {
        resumedEvents.push(event);
      },
      { view: durableOnlyView, afterSeq },
    );
    expect(resumedEvents.some((e) => e.type === "question.requested" && e.eseq === 0)).toBe(true);
    expect(trackerResumed.view.pendingQuestion).toEqual({
      requestId: requested.payload.requestId,
      callId: requested.payload.callId,
      questions: requested.payload.questions,
    });

    // 3. 重复订阅（未先取消直接重订）幂等覆盖，pendingQuestion 保持唯一一致
    const trackerRepeat = await trackSessionView(session);
    expect(trackerRepeat.view.pendingQuestion).toEqual({
      requestId: requested.payload.requestId,
      callId: requested.payload.callId,
      questions: requested.payload.questions,
    });

    // 4. 回答并结束 Turn 后再重新订阅，不应补发已结算的提问
    await session.respondQuestion(requested.payload.requestId, {
      answers: [{ selected: ["PostgreSQL"] }],
    });
    expect(await turn).toBe("done");
    await trackerRepeat.stop();

    const afterDoneEvents: RuntimeEvent[] = [];
    const trackerAfterDone = await trackSessionView(session, (_view, event) => {
      afterDoneEvents.push(event);
    });
    expect(afterDoneEvents.some((e) => e.type === "question.requested")).toBe(false);
    expect(trackerAfterDone.view.pendingQuestion).toBeUndefined();
    await trackerAfterDone.stop();
    h.client.close();
    await h.served;
  });

  it("分批回放期间提问被回答，缓冲顺序保证 tool.completed 晚于补发快照并清除 pendingQuestion", async () => {
    let releaseYield: (() => void) | undefined;
    let yieldHit = false;
    const h = await connect({
      scripts: askThenDone(),
      replayChunkSize: 1,
      replayYield: () => {
        if (yieldHit) return Promise.resolve();
        yieldHit = true;
        return new Promise<void>((resolve) => {
          releaseYield = resolve;
        });
      },
    });
    const { session } = await h.client.runtime.createSession({ model: MODEL });
    const initialEvents: RuntimeEvent[] = [];
    const sub0 = await session.subscribe((e) => initialEvents.push(e));
    const turn = session.submit({ text: "选库" });
    await until(() => initialEvents.some((e) => e.type === "question.requested"), "初始提问请求");
    const requested = initialEvents.find((e) => e.type === "question.requested");
    if (requested?.type !== "question.requested") throw new Error("缺少初始提问请求");
    await sub0.unsubscribe();

    // 重新订阅并在首批回放让出点暂停，此时回答问题让 tool.completed 在回放期间产生
    const seen: RuntimeEvent[] = [];
    yieldHit = false;
    const resubscribing = trackSessionView(session, (_view, event) => {
      seen.push(event);
    });
    await until(() => releaseYield !== undefined, "回放让出");
    await session.respondQuestion(requested.payload.requestId, {
      answers: [{ selected: ["PostgreSQL"] }],
    });
    expect(await turn).toBe("done");
    releaseYield?.();
    const tracker = await resubscribing;

    const snapIdx = seen.findIndex((e) => e.type === "question.requested" && e.eseq === 0);
    const doneIdx = seen.findIndex(
      (e) => e.type === "tool.completed" && e.payload.callId === requested.payload.callId,
    );
    expect(snapIdx).toBeGreaterThan(-1);
    expect(doneIdx).toBeGreaterThan(snapIdx);
    expect(tracker.view.pendingQuestion).toBeUndefined();
    await tracker.stop();
    h.client.close();
    await h.served;
  });
});

describe("中断", () => {
  it("interrupt 通知中断运行中的 Turn，submit 随后以 aborted 返回；Turn 进行中再 submit 报 session_busy", async () => {
    // 脚本按内容匹配而非消费顺序：中断可能落在首个模型请求之前（此时首个 Turn
    // 不消费任何脚本），若按顺序消费，下一次 submit 会吃到本应 60s 等待的脚本并超时。
    const h = await connect({
      provider: new FakeProvider({
        models: VISION_MODELS,
        handler: (request) => {
          // 只按最后一条 user 消息判定：上下文里会保留历史消息（如首轮的"慢"）。
          let text = "";
          for (const message of request.messages) {
            if (message.role === "user") {
              text = message.content
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join("\n");
            }
          }
          return text.includes("慢") ? [{ type: "wait", ms: 60_000 }] : textScript("好了");
        },
      }),
    });
    const { session, events } = await open(h);
    let phase = "submit";
    const watchdog = setTimeout(() => {
      console.error(
        "[interrupt watchdog]",
        JSON.stringify({
          pid: process.pid,
          phase,
          events: events.map((event) => ({
            type: event.type,
            seq: "seq" in event ? event.seq : null,
          })),
          diagnostics: h.diagnostics,
          provider: {
            requests: h.provider.requests.length,
            roleRequests: h.provider.roleRequests.length,
            ...h.provider.waitState,
          },
          openTurn: h.coreSession(session.id)?.state().openTurn ?? null,
          interruptReceived: h.diagnostics.some(
            (record) => record.kind === "notification" && record.method === "session.interrupt",
          ),
        }),
      );
    }, 20_000);
    try {
      const turn = session.submit({ text: "慢" });
      await until(() => events.some((e) => e.type === "turn.started"), "Turn 开始");
      await expect(session.submit({ text: "再来" })).rejects.toMatchObject({
        code: "session_busy",
        message: "会话正忙（Turn 或压缩进行中）",
      });
      phase = "interrupt";
      session.interrupt();
      phase = "await aborted";
      expect(await turn).toBe("aborted");
      const completed = events.find((e) => e.type === "turn.completed");
      expect(completed?.type === "turn.completed" && completed.payload.reason).toBe("aborted");
      // 中断后会话空闲，可继续提交
      phase = "second submit";
      expect(await session.submit({ text: "好了" })).toBe("done");
      h.client.close();
      phase = "server cleanup";
      await h.served;
    } finally {
      clearTimeout(watchdog);
    }
  });

  it("interrupt 也可以请求形式发送，无运行中的 Turn 时无操作", async () => {
    const h = await connect();
    const { session } = await open(h);
    session.interrupt();
    await expect(
      h.client.call("session.interrupt" as "session.close", { sessionId: session.id }),
    ).resolves.toBeNull();
    h.client.close();
    await h.served;
  });
});
