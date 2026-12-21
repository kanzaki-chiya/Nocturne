import { expect, it } from "vitest";
import type { DurableEvent, DurablePayload, DurableType } from "../src/protocol/index.js";
import { foldEvents } from "../src/session/fold.js";
import { readHistory, searchHistory } from "../src/context/history-recall.js";

function event<T extends DurableType>(seq: number, type: T, payload: DurablePayload<T>) {
  return { seq, type, payload, sessionId: "s", turnId: "t", time: "2026-11-30" } as DurableEvent;
}

const events = [
  event(2, "message.user", {
    messageId: "u",
    content: [{ type: "text", text: "Reference: ERROR" }],
  }),
  event(3, "message.assistant", {
    messageId: "a",
    model: { provider: "fake", model: "m" },
    content: [
      { type: "reasoning", text: "private reasoning" },
      { type: "text", text: "Reading", providerData: { hidden: "provider detail" } },
    ],
    toolCalls: [
      { name: "read", callId: "c1", input: { path: "a" } },
      { name: "read", callId: "c2", input: { path: "b" } },
    ],
    usage: undefined,
    finishReason: "tool_calls",
  }),
  event(4, "tool.completed", {
    name: "read",
    callId: "c1",
    status: "ok",
    modelContent: "read ERROR\n  indented",
    output: { difference: "structured only" },
    durationMs: 0,
  }),
  event(6, "tool.completed", {
    name: "read",
    callId: "c2",
    status: "ok",
    modelContent: "diagram",
    durationMs: 0,
    attachments: [
      {
        type: "image",
        file: "pic.png",
        label: "figure",
        mimeType: "image/png",
        bytes: 3,
        sha256: "a".repeat(64),
        source: "read",
      },
    ],
  }),
  event(7, "context.compacted", { kind: "prune", throughSeq: 6 }),
  event(8, "context.compacted", {
    kind: "summary",
    throughSeq: 6,
    summary: "Error: first summary",
  }),
  event(9, "context.compacted", { kind: "summary", throughSeq: 8, summary: "latest ERROR" }),
];

const entries = foldEvents(events).history;
const toolStep = `[seq 3] [assistant]
Reading
调用工具 read({"path":"a"})
调用工具 read({"path":"b"})

[seq 4] [tool read] read ERROR
  indented

[seq 6] [tool read] diagram
[image: figure]`;

it("以 seq 转录原文、调用及并行结果、图片标记，跳过思考与结构化数据", () => {
  expect(readHistory(events, entries, { fromSeq: 4, toSeq: 4 })).toEqual({ text: toolStep });
});

it("maxChars 只在完整步骤处截断，nextSeq 精确续到下一组", () => {
  const first = "[seq 2] [user]\nReference: ERROR";
  expect(readHistory(events, entries, { fromSeq: 2, toSeq: 6, maxChars: first.length })).toEqual({
    text: first,
    nextSeq: 3,
  });
  expect(readHistory(events, entries, { fromSeq: 3, toSeq: 6, maxChars: toolStep.length })).toEqual(
    { text: toolStep },
  );
  expect(readHistory(events, entries, { fromSeq: 3, maxChars: toolStep.length - 1 })).toEqual({
    error: expect.stringContaining(`需要 ${toolStep.length} 字符`),
  });
});

it("非法区间和有效区间内的缺口返回有效 seq 范围", () => {
  for (const input of [
    { fromSeq: 4, toSeq: 2 },
    { fromSeq: 5 },
    { fromSeq: 1 },
    { fromSeq: 2, toSeq: 10 },
  ]) {
    expect(readHistory(events, entries, input)).toEqual({
      error: expect.stringContaining("有效 seq 范围为 2–9"),
    });
  }
});

it("大小写无关的历史搜索按 seq 降序分页，包含历次摘要和命中范围", () => {
  const first = searchHistory(events, { query: "eRRoR", limit: 2 });
  expect(first).toEqual({
    hits: [
      { seq: 9, kind: "summary", snippet: "latest ERROR", ranges: [{ start: 7, end: 12 }] },
      { seq: 8, kind: "summary", snippet: "Error: first summary", ranges: [{ start: 0, end: 5 }] },
    ],
    hasMore: true,
  });
  expect(searchHistory(events, { query: "error", before: 8 })).toEqual({
    hits: [
      {
        seq: 4,
        kind: "tool",
        name: "read",
        snippet: "read ERROR indented",
        ranges: [{ start: 5, end: 10 }],
      },
      { seq: 2, kind: "user", snippet: "Reference: ERROR", ranges: [{ start: 11, end: 16 }] },
    ],
    hasMore: false,
  });
  expect(searchHistory(events, { query: "ERROR\n  indented" }).hits[0]?.snippet).toContain(
    "ERROR\n  indented",
  );
  expect(searchHistory(events, { query: "private reasoning" })).toEqual({
    hits: [],
    hasMore: false,
  });
});

it("模型的历史搜索与回读照常包含带 schedule 的定时输入", () => {
  const scheduled = [
    event(2, "message.user", {
      messageId: "u",
      origin: "schedule",
      schedule: {
        taskId: "briefing",
        kind: "briefing",
        trigger: "schedule",
        scheduledAt: "2026-11-30T00:00:00.000Z",
      },
      content: [{ type: "text", text: "Compose the morning digest" }],
    }),
  ];
  expect(searchHistory(scheduled, { query: "morning digest" })).toEqual({
    hits: [
      {
        seq: 2,
        kind: "user",
        snippet: "Compose the morning digest",
        ranges: [{ start: 12, end: 26 }],
      },
    ],
    hasMore: false,
  });
  expect(readHistory(scheduled, foldEvents(scheduled).history, { fromSeq: 2 })).toEqual({
    text: "[seq 2] [user]\nCompose the morning digest",
  });
});

it("搜索最多返回指定的 50 条，默认返回 20 条", () => {
  const many = Array.from({ length: 51 }, (_, i) =>
    event(i + 1, "message.user", {
      messageId: `u${i}`,
      content: [{ type: "text", text: "repeat" }],
    }),
  );
  expect(searchHistory(many, { query: "repeat" }).hits).toHaveLength(20);
  const page = searchHistory(many, { query: "repeat", limit: 50 });
  expect(page.hits).toHaveLength(50);
  expect(page.hits.at(-1)?.seq).toBe(2);
  expect(page.hasMore).toBe(true);
});

it("external role history search omits role, quoted text and work mode snapshot", () => {
  const raw = [
    event(1, "message.user", {
      messageId: "visible",
      externalRolePrompt: true,
      quotes: [{ text: "cited" }],
      workMode: { name: "plan", body: "/plan" },
      content: [
        { type: "text", text: "coordinator-only" },
        { type: "text", text: "> cited\n\n" },
        { type: "text", text: "searchable" },
        { type: "text", text: "/plan" },
      ],
    }),
  ];
  expect(searchHistory(raw, { query: "coordinator-only" }).hits).toEqual([]);
  expect(searchHistory(raw, { query: "searchable" }).hits).toMatchObject([
    { snippet: "searchable" },
  ]);
  expect(foldEvents(raw).history).toMatchObject([
    {
      kind: "user",
      content: [
        { type: "text", text: "> cited\n\n" },
        { type: "text", text: "searchable" },
        { type: "text", text: "/plan" },
      ],
    },
  ]);
});
