import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createRuntime } from "../src/index.js";
import { createPlatform } from "../src/platform/index.js";
import {
  createSessionStore,
  createSessionSearchWorker,
  type SessionSearchOptions,
  type SessionSearchResult,
} from "../src/session/index.js";
import { createSessionSearch } from "../src/session/search.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): {
  dir: string;
  platform: ReturnType<typeof createPlatform>;
  search: (query: string, options?: SessionSearchOptions) => Promise<SessionSearchResult[]>;
} {
  const dir = mkdtempSync(path.join(tmpdir(), "nct-session-search-"));
  roots.push(dir);
  const platform = createPlatform();
  const store = createSessionStore({ platform, sessionsDir: dir });
  return {
    dir,
    platform,
    search: createSessionSearch(platform, store, dir),
  };
}

function event(id: string, seq: number, type: string, payload: object): string {
  return JSON.stringify({
    type,
    sessionId: id,
    seq,
    time: "2026-10-01T00:00:00.000Z",
    ...(type.startsWith("message.") || type.startsWith("tool.") || type === "session.rewound"
      ? { turnId: "turn-1" }
      : {}),
    payload,
  });
}

function created(id: string, parent?: object): string {
  return event(id, 1, "session.created", {
    formatVersion: 1,
    nocturneVersion: "0.0.0-test",
    cwd: "Z:/workspace",
    workspaceRoot: "Z:/workspace",
    model: { provider: "fake", model: "fake-model" },
    permissionPreset: "guarded",
    ...(parent ?? {}),
  });
}

function user(id: string, seq: number, text: string): string {
  return event(id, seq, "message.user", {
    messageId: `user-${seq}`,
    content: [{ type: "text", text }],
  });
}

function assistant(id: string, seq: number, blocks: object[]): string {
  return event(id, seq, "message.assistant", {
    messageId: `assistant-${seq}`,
    model: { provider: "fake", model: "fake-model" },
    content: blocks,
    toolCalls: [],
    finishReason: "stop",
  });
}

function tool(id: string, seq: number, modelContent: string, output?: unknown): string {
  return event(id, seq, "tool.completed", {
    callId: `call-${seq}`,
    name: "read",
    status: "ok",
    modelContent,
    ...(output === undefined ? {} : { output }),
  });
}

function writeLog(dir: string, id: string, lines: string[], mtimeMs = 1000): void {
  const file = path.join(dir, `${id}.jsonl`);
  writeFileSync(file, `${lines.join("\n")}\n`);
  utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
}

describe("跨会话全文搜索", () => {
  it("索引头部之外的外部生成标题，用户覆盖及清除按日志顺序生效", async () => {
    const { dir, search } = fixture();
    const id = "external-title";
    const log = [
      created(id, { agent: { recipe: "antigravity" } }),
      user(id, 2, "首句"),
      event(id, 3, "external.update", {
        recipe: "antigravity",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "cmd", description: "x".repeat(65536) }],
        },
      }),
      event(id, 4, "session.titled", { source: "user", title: "自定义标题" }),
      event(id, 5, "external.update", {
        recipe: "antigravity",
        update: { sessionUpdate: "session_info_update", title: " 外部生成标题 " },
      }),
    ];
    writeLog(dir, id, log);
    expect(await search("外部生成标题")).toEqual([]);
    expect(await search("自定义标题")).toEqual([{ sessionId: id, mtimeMs: 1000 }]);
    appendFileSync(
      path.join(dir, `${id}.jsonl`),
      `${event(id, 6, "session.titled", { source: "user", title: "" })}\n`,
    );
    expect(await search("自定义标题")).toEqual([]);
    expect(await search("外部生成标题")).toEqual([{ sessionId: id, mtimeMs: expect.any(Number) }]);
  });

  it("先交付标题和正文，再追加工具命中并原位补齐标题行", async () => {
    const { dir, search, platform } = fixture();
    const read = vi.spyOn(platform.fs, "readLines");
    writeLog(dir, "title", [created("title"), tool("title", 2, "工具 needle")], 3000);
    writeFileSync(path.join(dir, "title.title.json"), JSON.stringify({ title: "needle", seq: 3 }));
    writeLog(dir, "tool", [created("tool"), tool("tool", 2, "工具 needle")], 4000);
    writeLog(
      dir,
      "body",
      [created("body"), tool("body", 2, "工具 needle"), user("body", 3, "正文 needle")],
      2000,
    );
    const first: SessionSearchResult[] = [];
    const second: SessionSearchResult[] = [];
    const updates: SessionSearchResult[] = [];
    let firstDone = false;
    const results = await search("needle", {
      onProgress: (batch, progress) => {
        (firstDone ? second : first).push(...batch);
        firstDone ||= progress?.firstBatchComplete === true;
        updates.push(...(progress?.updates ?? []));
      },
    });
    expect(first.map(({ sessionId, seq }) => [sessionId, seq])).toEqual([
      ["title", undefined],
      ["body", 3],
    ]);
    expect(second.map((row) => row.sessionId)).toEqual(["tool"]);
    expect(updates).toMatchObject([{ sessionId: "title", snippet: "工具 needle", seq: 2 }]);
    expect(results.map(({ sessionId, seq }) => [sessionId, seq])).toEqual([
      ["title", 2],
      ["body", 3],
      ["tool", 2],
    ]);
    expect(read.mock.calls.map(([file]) => path.basename(file)).sort()).toEqual([
      "body.jsonl",
      "title.jsonl",
      "tool.jsonl",
    ]);
  });

  it("工具原文预过滤在冷扫描与热扫描中逐行保留完整解析的匹配", async () => {
    const { dir, platform } = fixture();
    const store = createSessionStore({ platform, sessionsDir: dir });
    const ids = ["literal", "escaped", "rewound", "noise"];
    const lines = [
      [tool("literal", 2, '先与 AbCd\nEf "Quote" \\Path \u0001 CTRL 中文😀 Kelvin İST')],
      [
        tool("escaped", 2, 'AbCd\nEf "Quote" \\Path \u0001 CTRL 中文😀 Kelvin İST')
          .replaceAll("AbCd", "\\u0041b\\u0043d")
          .replaceAll("中文😀", "\\u4e2d\\u6587\\ud83d\\ude00")
          .replaceAll('\\"Quote\\"', "\\u0022Quote\\u0022"),
      ],
      [
        tool("rewound", 2, 'AbCd\nEf "Quote" \\Path \u0001 CTRL 中文😀 Kelvin İST'),
        event("rewound", 3, "session.rewound", { targetSeq: 2, mode: "conversation", files: [] }),
        tool("rewound", 4, "Kelvin"),
      ],
      [tool("noise", 2, "unrelated", "Quote 中文 Kelvin")],
    ];
    ids.forEach((id, index) =>
      writeLog(dir, id, [created(id), ...(lines[index] ?? [])], 5000 - index),
    );
    const cases = [
      ["abcd\nef", ["literal", "escaped"]],
      ['"quote"', ["literal", "escaped"]],
      ["\\PATH", ["literal", "escaped"]],
      ["\u0001 ctrl", ["literal", "escaped"]],
      ["ABcD", ["literal", "escaped"]],
      ["中文😀", ["literal", "escaped"]],
      ["kelvin", ["literal", "escaped", "rewound"]],
      ["i\u0307st", ["literal", "escaped"]],
      ["no-match", []],
    ] as const;
    for (const [query, expectedIds] of cases) {
      const search = createSessionSearch(platform, store, dir);
      const unfiltered = createSessionSearch(platform, store, dir, () => () => true);
      const expected = await unfiltered(query);
      expect(expected.map(({ sessionId }) => sessionId)).toEqual(expectedIds);
      expect(await search(query)).toEqual(expected);
      expect(await search(query)).toEqual(await unfiltered(query));
    }
  });

  it("追加时分段读工具输出，尾部回退清除已越过边界的前缀命中", async () => {
    const { dir, search, platform } = fixture();
    const id = "tool-tail";
    const file = path.join(dir, `${id}.jsonl`);
    const prefix = [created(id), tool(id, 2, "first needle")];
    writeLog(dir, id, prefix);
    expect(await search("needle")).toMatchObject([{ seq: 2 }]);
    appendFileSync(
      file,
      `${event(id, 3, "session.rewound", { targetSeq: 2, mode: "conversation", files: [] })}\n${tool(id, 4, "later needle")}\n`,
    );
    const read = vi.spyOn(platform.fs, "readLines");
    expect(await search("needle")).toMatchObject([{ seq: 4, snippet: "later needle" }]);
    const boundary = Buffer.byteLength(`${prefix.join("\n")}\n`);
    expect(read.mock.calls.map(([, , range]) => range)).toEqual([
      { start: boundary, end: expect.any(Number) },
      { start: 0, end: boundary },
    ]);
  });

  it("正文命中复用缓存，追加仅从旧文件末尾读取，回退撤掉正文命中", async () => {
    const { dir, search, platform } = fixture();
    const file = path.join(dir, "incremental.jsonl");
    const lines = [
      created("incremental"),
      user("incremental", 2, "常规"),
      user("incremental", 3, "needle"),
    ];
    writeLog(dir, "incremental", lines);
    const read = vi.spyOn(platform.fs, "readLines");
    expect((await search("needle"))[0]?.seq).toBe(3);
    read.mockClear();
    expect((await search("NEEDLE"))[0]?.seq).toBe(3);
    expect(read).not.toHaveBeenCalled();
    appendFileSync(file, `${user("incremental", 4, "another")}\n`);
    expect((await search("another"))[0]?.seq).toBe(4);
    expect(read.mock.calls[0]?.slice(2)).toEqual([
      expect.objectContaining({ start: Buffer.byteLength(`${lines.join("\n")}\n`) }),
    ]);
    appendFileSync(
      file,
      `${event("incremental", 5, "session.rewound", { targetSeq: 3, mode: "conversation", files: [] })}\n`,
    );
    expect(await search("needle")).toEqual([]);
  });

  it("前排文件未完成时，缓冲中的命中达到上限也停止打开更旧日志", async () => {
    const { dir, platform, search } = fixture();
    const gate = Promise.withResolvers<undefined>();
    for (let i = 0; i < 500; i++)
      writeLog(dir, `s${i}`, [created(`s${i}`), user(`s${i}`, 2, "目标")], 500 - i);
    const opened: string[] = [];
    const readLines = platform.fs.readLines;
    platform.fs.readLines = async function* (file, signal, range) {
      const id = path.basename(file, ".jsonl");
      opened.push(id);
      if (id === "s0") await gate.promise;
      yield* readLines(file, signal, range);
    };
    const batches: SessionSearchResult[][] = [];
    const pending = search("目标", {
      onProgress: (batch) => batches.push(batch),
    });
    await vi.waitFor(() => expect(opened.length).toBeGreaterThanOrEqual(200));
    expect(opened.length).toBeLessThanOrEqual(203);
    expect(batches).toEqual([]);
    gate.resolve(undefined);
    const results = await pending;
    expect(results.map((item) => item.sessionId)).toEqual(
      Array.from({ length: 200 }, (_, i) => `s${i}`),
    );
    expect(batches.flat()).toEqual(results);
    expect(opened.length).toBeLessThanOrEqual(203);
  });
  it("乱序完成只交出已确定的前缀，同轮合批，拼接等于最终结果", async () => {
    const { dir, platform, search } = fixture();
    const gates = Array.from({ length: 5 }, (_, i) => {
      writeLog(dir, `s${i}`, [created(`s${i}`), user(`s${i}`, 2, "目标")], 5 - i);
      return Promise.withResolvers<undefined>();
    });
    const started: string[] = [];
    const readLines = platform.fs.readLines;
    platform.fs.readLines = async function* (file, signal, range) {
      const id = path.basename(file, ".jsonl");
      started.push(id);
      await gates[Number(id.slice(1))]?.promise;
      yield* readLines(file, signal, range);
    };
    const batches: SessionSearchResult[][] = [];
    const pending = search("目标", {
      onProgress: (batch) => batches.push(batch),
    });
    await vi.waitFor(() => expect(started).toHaveLength(4));
    gates[1]?.resolve(undefined);
    gates[2]?.resolve(undefined);
    await vi.waitFor(() => expect(started).toHaveLength(5));
    expect(batches).toEqual([]);
    gates[0]?.resolve(undefined);
    await vi.waitFor(() => expect(batches).toHaveLength(1));
    expect(batches[0]?.map((item) => item.sessionId)).toEqual(["s0", "s1", "s2"]);
    gates[4]?.resolve(undefined);
    await Promise.resolve(undefined);
    gates[3]?.resolve(undefined);
    const results = await pending;
    expect(batches.flat()).toEqual(results);
    expect(results.map((item) => item.sessionId)).toEqual(["s0", "s1", "s2", "s3", "s4"]);
  });

  it("冷扫描达到上限就停，后续查询按需补较旧的会话", async () => {
    const { dir, platform, search } = fixture();
    for (let i = 0; i < 205; i++) {
      const id = `newer-${i}`;
      writeLog(dir, id, [created(id), user(id, 2, "needle")], 5000 - i);
    }
    writeLog(dir, "older", [created("older"), user("older", 2, "another")]);
    const read = vi.spyOn(platform.fs, "readLines");
    expect(await search("needle")).toHaveLength(200);
    expect(read.mock.calls.length).toBeLessThanOrEqual(203);
    expect(read.mock.calls.some(([file]) => path.basename(file) === "older.jsonl")).toBe(false);
    read.mockClear();
    expect(await search("another")).toMatchObject([{ sessionId: "older", seq: 2 }]);
    const files = read.mock.calls.map(([file]) => path.basename(file));
    expect(files).toContain("older.jsonl");
    expect(files).not.toContain("newer-0.jsonl");
  });

  it("工具读取尚未完成时，新查询先交付正文，旧查询不再发进度", async () => {
    const { dir, platform, search } = fixture();
    writeLog(dir, "s", [created("s"), user("s", 2, "新目标"), tool("s", 3, "旧目标")]);
    await search("新目标");
    const gate = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    const readLines = platform.fs.readLines;
    platform.fs.readLines = async function* (file, signal) {
      started.resolve(undefined);
      await gate.promise;
      yield* readLines(file, signal);
    };
    const controller = new AbortController();
    const onProgress = vi.fn();
    const pending = search("旧目标", { signal: controller.signal, onProgress });
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await started.promise;
    expect(onProgress).toHaveBeenCalledExactlyOnceWith([], { firstBatchComplete: true });
    onProgress.mockClear();
    controller.abort();
    try {
      expect(await search("新目标")).toMatchObject([{ sessionId: "s", seq: 2 }]);
    } finally {
      gate.resolve(undefined);
    }
    await rejected;
    expect(onProgress).not.toHaveBeenCalled();
  });
  it("搜索当前标题、用户消息、助手正文和工具展示文本；每会话至多一条并按批次、更新时间排序", async () => {
    const { dir, search } = fixture();
    writeLog(
      dir,
      "title",
      [
        created("title"),
        user("title", 2, "原始标题"),
        event("title", 3, "session.titled", { title: "发布检查", source: "user" }),
      ],
      1000,
    );
    writeFileSync(
      path.join(dir, "title.title.json"),
      JSON.stringify({ title: "发布检查", seq: 3 }),
    );
    writeLog(dir, "user", [created("user"), user("user", 2, "请检查发布检查脚本")], 3000);
    writeLog(
      dir,
      "assistant",
      [
        created("assistant"),
        user("assistant", 2, "普通问题"),
        assistant("assistant", 3, [{ type: "text", text: "发布检查已经通过" }]),
      ],
      2000,
    );
    writeLog(
      dir,
      "tool",
      [
        created("tool"),
        user("tool", 2, "普通问题"),
        tool("tool", 3, "读取到 发布检查 配置", { modelContent: "不应搜这个键" }),
      ],
      4000,
    );

    const results = await search("发布检查");
    expect(results.map((result) => result.sessionId)).toEqual([
      "user",
      "assistant",
      "title",
      "tool",
    ]);
    expect(results.find((result) => result.sessionId === "title")).toEqual({
      sessionId: "title",
      mtimeMs: 1000,
    });
    expect(results.find((result) => result.sessionId === "tool")?.snippet).toContain(
      "读取到 发布检查 配置",
    );
    expect(results.find((result) => result.sessionId === "tool")?.snippet).not.toContain(
      "不应搜这个键",
    );
    expect(await search("不应搜这个键")).toEqual([]);
  });

  it("不区分大小写，支持中文、引号与换行，并返回片段范围和事件 seq", async () => {
    const { dir, search } = fixture();
    writeLog(dir, "quoted", [
      created("quoted"),
      user("quoted", 2, '前面内容\n他说："Neo 需要检查"，后面还有内容'),
    ]);
    const [result] = await search("neo 需要");
    expect(result?.seq).toBe(2);
    expect(result?.snippet).toBe('前面内容 他说："Neo 需要检查"，后面还有内容');
    expect(result?.ranges).toEqual([{ start: 9, end: 15 }]);
    expect(result?.snippet?.slice(9, 15)).toBe("Neo 需要");
    expect(await search("发布检查".toLowerCase())).toEqual([]);
  });

  it("片段在命中词前最多保留 14 个字，并标出片段内全部命中", async () => {
    const { dir, search } = fixture();
    writeLog(dir, "long", [
      created("long"),
      user("long", 2, `${"前".repeat(30)}命中 中间 命中${"后".repeat(200)}`),
    ]);
    const [result] = await search("命中");
    expect(result?.snippet?.startsWith(`…${"前".repeat(14)}命中`)).toBe(true);
    expect(result?.ranges).toHaveLength(2);
    for (const range of result?.ranges ?? []) {
      expect(result?.snippet?.slice(range.start, range.end)).toBe("命中");
    }
  });

  it("不搜思考内容，排除子会话和回退丢弃的事件，损坏行不拖垮搜索", async () => {
    const { dir, search } = fixture();
    writeLog(dir, "reasoning", [
      created("reasoning"),
      user("reasoning", 2, "普通问题"),
      assistant("reasoning", 3, [{ type: "reasoning", text: "秘密目标词" }]),
    ]);
    writeLog(dir, "child", [
      created("child", { parent: { sessionId: "parent", callId: "call-1" } }),
      user("child", 2, "秘密目标词"),
    ]);
    writeLog(dir, "rewound", [
      created("rewound"),
      user("rewound", 2, "原始消息"),
      assistant("rewound", 3, [{ type: "text", text: "秘密目标词" }]),
      event("rewound", 4, "session.rewound", {
        targetSeq: 3,
        mode: "conversation",
        files: [],
      }),
      user("rewound", 5, "回退后的消息"),
    ]);
    writeLog(dir, "damaged", [created("damaged"), "{broken", user("damaged", 3, "秘密目标词")]);

    const results = await search("秘密目标词");
    expect(results.map((result) => result.sessionId)).toEqual(["damaged"]);
    expect(results[0]?.seq).toBe(3);
  });

  it("助理段跳过定时输入与工具结果，用户消息和回复照常命中，回退照常裁剪", async () => {
    const { dir, search } = fixture();
    const id = "assistant-part";
    writeLog(dir, id, [
      created(id, { assistant: { assistantId: "a", part: 1 } }),
      event(id, 2, "message.user", {
        messageId: "user-2",
        origin: "schedule",
        schedule: {
          taskId: "briefing",
          kind: "briefing",
          trigger: "schedule",
          scheduledAt: "2026-10-01T00:00:00.000Z",
        },
        content: [{ type: "text", text: "Compose the morning digest for the owner. 任务正文" }],
      }),
      user(id, 3, "帮我记下域名续费"),
      assistant(id, 4, [{ type: "text", text: "已经写进待办清单" }]),
      tool(id, 5, "todo.md 里有报税截止日"),
    ]);
    expect(await search("morning digest")).toEqual([]);
    expect(await search("任务正文")).toEqual([]);
    expect(await search("域名续费")).toEqual([
      expect.objectContaining({ sessionId: id, seq: 3, snippet: "帮我记下域名续费" }),
    ]);
    expect(await search("待办清单")).toEqual([
      expect.objectContaining({ sessionId: id, seq: 4, snippet: "已经写进待办清单" }),
    ]);
    expect(await search("报税截止日")).toEqual([]);
    appendFileSync(
      path.join(dir, `${id}.jsonl`),
      `${event(id, 6, "session.rewound", { targetSeq: 4, mode: "conversation", files: [] })}\n`,
    );
    expect(await search("待办清单")).toEqual([]);
    expect(await search("域名续费")).toEqual([expect.objectContaining({ sessionId: id, seq: 3 })]);
  });

  it("助理段冷查、缓存追加和归档后只搜标题与正文，编码会话仍搜工具", async () => {
    const { dir, platform, search } = fixture();
    const store = createSessionStore({ platform, sessionsDir: dir });
    const id = "part";
    writeLog(dir, id, [
      created(id, { assistant: { assistantId: "a", part: 2 } }),
      user(id, 2, "观测日程"),
      assistant(id, 3, [{ type: "text", text: "周四看星星" }]),
      tool(id, 4, "内部文件名"),
    ]);
    writeLog(dir, "code", [created("code"), tool("code", 2, "内部文件名")]);
    const onlyCode = [{ sessionId: "code", seq: 2 }];
    expect(await search("内部文件名")).toMatchObject(onlyCode);
    expect(await search("内部文件名")).toMatchObject(onlyCode);
    appendFileSync(path.join(dir, `${id}.jsonl`), `${tool(id, 5, "新工具输出")}\n`);
    expect(await search("新工具输出")).toEqual([]);
    await store.setArchivedAt(id, "2026-12-04T00:00:00Z");
    writeFileSync(
      path.join(dir, `${id}.title.json`),
      JSON.stringify({ title: "观星计划", seq: 6 }),
    );
    const all = { includeArchived: true };
    expect(await search("内部文件名", all)).toMatchObject(onlyCode);
    expect(await search("新工具输出", all)).toEqual([]);
    expect(await search("观星计划", all)).toMatchObject([{ sessionId: id }]);
    expect(await search("周四看星星", all)).toMatchObject([{ sessionId: id, seq: 3 }]);
  });

  it("只有 origin 为 schedule、没有 schedule 字段的消息仍按正文搜索", async () => {
    const { dir, search } = fixture();
    const id = "report";
    writeLog(dir, id, [
      created(id, { assistant: { assistantId: "a", part: 1 } }),
      event(id, 2, "message.user", {
        messageId: "user-2",
        origin: "schedule",
        content: [{ type: "text", text: "后台任务回报：备份已完成" }],
      }),
    ]);
    expect(await search("备份已完成")).toEqual([
      expect.objectContaining({ sessionId: id, seq: 2, snippet: "后台任务回报：备份已完成" }),
    ]);
  });

  it("最早的命中被回退后取回退之后的命中，未被裁掉的最早命中不受后续回退影响", async () => {
    const { dir, search } = fixture();
    const rewound = (id: string, seq: number, targetSeq: number) =>
      event(id, seq, "session.rewound", { targetSeq, mode: "both", files: [] });
    writeLog(dir, "redo", [
      created("redo"),
      user("redo", 2, "目标词 第一次"),
      user("redo", 3, "目标词 第二次"),
      rewound("redo", 4, 2),
      user("redo", 5, "目标词 重新问"),
    ]);
    writeLog(dir, "keep", [
      created("keep"),
      user("keep", 2, "目标词 保留"),
      user("keep", 3, "其它"),
      user("keep", 4, "目标词 被裁掉"),
      rewound("keep", 5, 3),
    ]);
    const results = await search("目标词");
    expect(results.find((item) => item.sessionId === "redo")?.seq).toBe(5);
    expect(results.find((item) => item.sessionId === "keep")?.seq).toBe(2);
  });

  it("读取完整日志，能命中 64 KiB 头部之外的尾部", async () => {
    const { dir, search } = fixture();
    writeLog(dir, "deep", [
      created("deep"),
      user("deep", 2, "标题"),
      ...Array.from({ length: 100 }, (_, index) =>
        event("deep", index + 3, "session.titled", { title: `填充 ${index}` }),
      ),
      tool("deep", 103, `${"x".repeat(70 * 1024)}尾部目标`),
    ]);
    const [result] = await search("尾部目标");
    expect(result?.sessionId).toBe("deep");
    expect(result?.seq).toBe(103);
  });

  it("最多返回 200 条，空查询不扫描", async () => {
    const { dir, search } = fixture();
    for (let index = 0; index < 205; index += 1) {
      const id = `session-${index}`;
      writeLog(dir, id, [created(id), user(id, 2, "共同命中")], index + 1);
    }
    const batches: SessionSearchResult[][] = [];
    const results = await search("共同命中", { onProgress: (batch) => batches.push(batch) });
    expect(batches.flat()).toEqual(results);
    expect(results).toHaveLength(200);
    expect(results[0]?.sessionId).toBe("session-204");
    expect(results.at(-1)?.sessionId).toBe("session-5");
    expect(await search("")).toEqual([]);
  });

  it("两批共用 200 条上限，排在工具列表末尾的标题仍可补片段", async () => {
    const { dir, search } = fixture();
    writeLog(dir, "title", [created("title"), tool("title", 2, "needle")], 1000);
    writeFileSync(path.join(dir, "title.title.json"), JSON.stringify({ title: "needle", seq: 3 }));
    for (let i = 0; i < 200; i++) {
      const id = `tool-${i}`;
      writeLog(dir, id, [created(id), tool(id, 2, "needle")], 2000 + i);
    }
    const results = await search("needle");
    expect(results).toHaveLength(200);
    expect(results[0]).toMatchObject({ sessionId: "title", seq: 2, snippet: "needle" });
    expect(results.slice(1).map(({ sessionId }) => sessionId)).toEqual(
      Array.from({ length: 199 }, (_, i) => `tool-${199 - i}`),
    );
  });

  it("缓存只提交完整行，补齐剩余字节之后仍能命中跨边界的中文", async () => {
    const { dir, search } = fixture();
    const file = path.join(dir, "partial.jsonl");
    writeLog(dir, "partial", [created("partial"), user("partial", 2, "普通消息")]);
    const message = Buffer.from(`${user("partial", 3, "中文目标")}\n`);
    const offset = message.indexOf("目标") + 1;
    appendFileSync(file, message.subarray(0, offset));
    expect(await search("目标")).toEqual([]);
    appendFileSync(file, message.subarray(offset));
    expect(await search("目标")).toMatchObject([
      { sessionId: "partial", seq: 3, snippet: "中文目标" },
    ]);
  });

  it("识别缓存后的新增、删除、替换、标题旁路与归档状态变化", async () => {
    const { dir, platform, search } = fixture();
    const store = createSessionStore({ platform, sessionsDir: dir });
    writeLog(dir, "one", [created("one"), user("one", 2, "needle")]);
    writeLog(dir, "child", [
      created("child", { parent: { sessionId: "one", callId: "call" } }),
      user("child", 2, "needle"),
    ]);
    expect(await search("needle")).toMatchObject([{ sessionId: "one" }]);
    await store.setArchivedAt("one", "2026-12-04T00:00:00Z");
    expect(await search("needle")).toEqual([]);
    expect(await search("needle", { includeArchived: true })).toMatchObject([{ sessionId: "one" }]);
    await store.removeArchivedAt("one");
    writeFileSync(path.join(dir, "one.title.json"), JSON.stringify({ title: "foobar", seq: 3 }));
    expect(await search("foobar")).toEqual([{ sessionId: "one", mtimeMs: 1000 }]);
    rmSync(path.join(dir, "one.jsonl"));
    writeLog(dir, "two", [created("two"), user("two", 2, "needle")], 2000);
    expect(await search("needle")).toMatchObject([{ sessionId: "two" }]);
    writeLog(dir, "two", [created("two"), user("two", 2, "foobar")], 3000);
    expect(await search("needle")).toEqual([]);
  });

  it("worker 按需启动，崩溃后重建，并拒绝关闭后的搜索", async () => {
    const start = vi
      .fn()
      .mockImplementationOnce(() => new Worker('throw new Error("boom")', { eval: true }))
      .mockImplementation(
        () =>
          new Worker(
            `
        const { parentPort } = require("node:worker_threads");
        parentPort.on("message", ({ id }) => parentPort.postMessage({ type: "done", id, results: [] }));
      `,
            { eval: true },
          ),
      );
    const search = createSessionSearchWorker("unused", start);
    expect(start).not.toHaveBeenCalled();
    await expect(search.search("needle")).rejects.toThrow("worker 已退出");
    expect(await search.search("needle")).toEqual([]);
    expect(await search.search("another")).toEqual([]);
    expect(start).toHaveBeenCalledTimes(2);
    const worker = start.mock.results[1]?.value as Worker;
    await search.close();
    expect(worker.threadId).toBe(-1);
    await expect(search.search("needle")).rejects.toThrow("会话搜索已关闭");
  });

  it("关闭 Runtime 时终止搜索 worker", async () => {
    const { dir } = fixture();
    const runtime = await createRuntime({ cwd: dir, sessionsDir: dir });
    writeLog(dir, "one", [created("one"), user("one", 2, "needle")]);
    const terminate = vi.spyOn(Worker.prototype, "terminate");
    try {
      expect(await runtime.searchSessions("needle")).toMatchObject([{ sessionId: "one", seq: 2 }]);
      await runtime.close();
      expect(terminate).toHaveBeenCalledTimes(1);
      expect((terminate.mock.contexts[0] as Worker | undefined)?.threadId).toBe(-1);
    } finally {
      terminate.mockRestore();
      await runtime.close();
    }
  });
});
