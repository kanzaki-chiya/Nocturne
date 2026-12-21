import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRuntime, type Runtime } from "../src/index.js";
import * as io from "../src/platform/index.js";
import { FakeProvider } from "../src/provider/index.js";
import { replaySessionView } from "../src/protocol/index.js";
import { buildContext, renderTranscript } from "../src/context/build.js";

let runtime: Runtime, root: string, dir: string, provider: FakeProvider, platform: io.Platform;
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const timestamp = "2025-02-10T10:00:00.000Z";
function record(uuid: string, parentUuid: string | null, content: unknown, type = "user") {
  return {
    uuid,
    parentUuid,
    type,
    timestamp,
    cwd: root,
    message: { content, model: "source-model" },
  };
}
function fixture(rows: unknown[], id = "one") {
  writeFileSync(
    join(dir, id + ".jsonl"),
    rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row))).join("\n") + "\n",
  );
}
function fakeCodex(model: string | null, summary?: string, items?: unknown[]) {
  const script = join(root, "server.cjs");
  if (!items) writeFileSync(join(root, "plot.png"), Buffer.from(png, "base64"));
  const thread = {
    id: "thread",
    cwd: root,
    name: "蓝图",
    model,
    createdAt: 1700000000,
    updatedAt: 1700000010,
    source: "cli",
    turns: [
      {
        id: "t",
        startedAt: 1700000001,
        completedAt: 1700000009,
        items: items ?? [
          {
            type: "userMessage",
            content: [
              { type: "text", text: "正文" },
              { type: "image", url: "data:image/png;base64," + png },
            ],
          },
          { type: "reasoning", summary: ["hidden"] },
          { type: "agentMessage", text: "答复" },
          {
            type: "commandExecution",
            command: "echo abc",
            cwd: root,
            aggregatedOutput: "abc",
            status: "completed",
          },
          { type: "fileChange", changes: [{ path: "a", diff: "+text" }], status: "completed" },
          {
            type: "mcpToolCall",
            server: "s",
            tool: "lookup",
            arguments: { q: 42 },
            result: { content: ["value"] },
            status: "completed",
          },
          { type: "webSearch", query: "stars", results: ["orion"] },
          { type: "imageView", path: "plot.png" },
          { type: "contextCompaction", summary },
          { type: "futureItem" },
        ],
      },
    ],
  };
  writeFileSync(
    script,
    `const thread=${JSON.stringify(thread)};
 require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const {method,id,params}=JSON.parse(line); if(id==null)return;
 const result=method==='initialize'?{userAgent:'fixture'}:method==='thread/list'?
 (params.cursor?{data:[{...thread,turns:[]}],nextCursor:null}:{data:[{...thread,id:'child',parentThreadId:'thread',turns:[]}],nextCursor:'p'}):
 method==='thread/read'&&params.threadId==='thread'&&params.includeTurns?{thread}:null;
 const reply=JSON.stringify({id,result})+'\\n';process.stdout.write(reply.slice(0,51));process.stdout.write(reply.slice(51));});`,
  );
  const spawn = platform.process.spawnPipe.bind(platform.process);
  vi.spyOn(platform.process, "spawnPipe").mockImplementation((cmd, args, opts) => {
    if (cmd !== "codex" || !args.includes("app-server")) throw Error("unexpected process");
    return spawn(process.execPath, [script], opts);
  });
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "nct-import-"));
  dir = join(root, "projects", "sample");
  mkdirSync(dir, { recursive: true });
  vi.stubEnv("CLAUDE_CONFIG_DIR", root);
  platform = io.createPlatform();
  vi.spyOn(io, "createPlatform").mockReturnValue(platform);
  provider = new FakeProvider({
    scripts: [
      [
        { type: "text_delta", text: "继续绘制" },
        { type: "finish", reason: "stop" },
      ],
    ],
  });
  runtime = await createRuntime({
    cwd: root,
    sessionsDir: join(root, "sessions"),
    providers: [provider],
  });
});
afterEach(async () => {
  await runtime.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
const first = () => record("a", null, "首行\n次行");
const claude = () => runtime.importSession("claude-code", "one");
it.each([1, 3])("Claude 跨 %i 次压缩保留全部主线消息及每个摘要的位置", async (count) => {
  const rows: unknown[] = [];
  const expected: string[] = [];
  let parent: string | null = null;
  for (let i = 0; i <= count; i++) {
    if (i > 0) {
      rows.push(
        record(`fork${i}`, parent, "另一个分支"),
        {
          type: "system",
          subtype: "compact_boundary",
          uuid: `b${i}`,
          parentUuid: null,
          logicalParentUuid: parent,
        },
        { ...record(`s${i}`, `b${i}`, `摘要${i}`), isCompactSummary: true },
      );
      expected.push(`摘要${i}`);
      parent = `s${i}`;
    }
    rows.push(
      record(`u${i}`, parent, `问题${i}`),
      record(`a${i}`, `u${i}`, `回答${i}`, "assistant"),
    );
    expected.push(`问题${i}`, `回答${i}`);
    parent = `a${i}`;
  }
  fixture(rows);
  const { sessionId } = await claude();
  const events = (await runtime.resumeSession(sessionId)).durableEvents();
  const actual: string[] = [];
  for (const e of events) {
    if (e.type === "context.compacted") {
      actual.push(e.payload.summary ?? "");
    } else if (e.type === "message.user" || e.type === "message.assistant") {
      for (const block of e.payload.content) if (block.type === "text") actual.push(block.text);
    }
  }
  expect(actual).toEqual(expected);
  expect(replaySessionView(events).title).toBe("问题0");
  for (const [index, e] of events.entries()) {
    if (e.type !== "context.compacted") continue;
    expect(events[index - 1]?.type).toBe("turn.completed");
    expect(e.payload).toMatchObject({ kind: "summary", throughSeq: events[index - 1]?.seq });
    expect(events[index + 1]?.type).toBe("turn.started");
  }
});
it("Codex localImage 与内嵌图片共存，缺失文件计数且回放不依赖原图", async () => {
  const file = join(root, "本地 图片.gif");
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  writeFileSync(file, gif);
  fakeCodex("fixture", undefined, [
    {
      type: "userMessage",
      content: [
        { type: "image", url: "data:image/png;base64," + png },
        { type: "localImage", path: file },
        { type: "localImage", path: join(root, "missing.png") },
      ],
    },
  ]);
  const { sessionId, skipped } = await runtime.importSession("codex", "thread");
  rmSync(file);
  const session = await runtime.resumeSession(sessionId);
  const images = session.durableEvents().find((e) => e.type === "message.user")
    ?.payload.attachments;
  expect(images).toHaveLength(2);
  expect(skipped).toBe(1);
  const saved = await Promise.all(
    (images ?? []).map((image) => session.readAttachment(image.file)),
  );
  expect(saved.map((image) => image.data)).toEqual([Buffer.from(png, "base64"), gif]);
});
it("Codex imageView 按线程目录保存工具图片，路径失效时保留工具行并计数", async () => {
  const file = join(root, "preview.png");
  writeFileSync(file, Buffer.from(png, "base64"));
  fakeCodex("fixture", undefined, [
    { type: "userMessage", content: [{ type: "text", text: "预览" }] },
    { type: "imageView", path: "preview.png" },
    { type: "imageView", path: "missing.png" },
  ]);
  const { sessionId, skipped } = await runtime.importSession("codex", "thread");
  rmSync(file);
  const session = await runtime.resumeSession(sessionId);
  const events = session.durableEvents();
  const tools = events.filter((e) => e.type === "tool.completed");
  expect(tools).toHaveLength(2);
  expect(tools[0]?.payload.attachments).toHaveLength(1);
  expect(tools[1]?.payload.attachments).toBeUndefined();
  expect(skipped).toBe(1);
  const image = replaySessionView(events).entries.find((e) => e.kind === "tool")?.result
    ?.attachments?.[0];
  if (!image) throw Error("工具行缺少图片");
  expect(image.source).toBe("read");
  expect((await session.readAttachment(image.file)).data).toEqual(Buffer.from(png, "base64"));
});
it("Claude 分支、隐藏记录、坏行、未知记录与标题三级回退", async () => {
  const rows = [
    first(),
    record("b", "a", "discard"),
    { ...record("c", "a", "meta"), isMeta: true },
    record("d", "c", [{ type: "text", text: "保留" }, { type: "future" }], "assistant"),
    { ...record("e", "d", "side"), isSidechain: true },
    "{",
    { type: "new-record" },
    { type: "attachment" },
  ];
  fixture(rows);
  fixture([...rows, { type: "ai-title", aiTitle: "生成" }], "two");
  fixture(
    [
      ...rows,
      { type: "custom-title", customTitle: "旧" },
      { type: "custom-title", customTitle: "新" },
      { type: "ai-title", aiTitle: "生成" },
    ],
    "three",
  );
  expect((await runtime.listImportableSessions("claude-code")).map((s) => s.title).sort()).toEqual(
    ["新", "生成", "首行"].sort(),
  );
  const result = await claude();
  expect(result.skipped).toBe(3);
  const events = (await runtime.resumeSession(result.sessionId)).durableEvents();
  expect(events[0]).toMatchObject({
    time: timestamp,
    payload: {
      cwd: root,
      workspaceRoot: root,
      model: { provider: "fake", model: "fake-1" },
      imported: { source: "claude-code", sourceId: "one", importedAt: expect.any(String) },
    },
  });
  expect(replaySessionView(events).title).toBe("首行");
  expect(JSON.stringify(events)).not.toMatch(/discard|meta|side/);
  expect(events.find((e) => e.type === "message.assistant")?.payload).toMatchObject({
    model: { provider: "claude-code", model: "source-model" },
    content: [{ text: "保留" }],
  });
});
it("Claude 图片、压缩摘要与工具调用结果按原文回放，续聊只发送文字", async () => {
  fixture([
    first(),
    { ...record("b", "a", "摘要"), isCompactSummary: true },
    record("c", "b", [
      { type: "text", text: "第二轮" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: png } },
    ]),
    record(
      "d",
      "c",
      [
        { type: "thinking", thinking: "private" },
        { type: "tool_use", id: "x", name: "Draw", input: { color: "blue" } },
      ],
      "assistant",
    ),
    record("e", "d", [{ type: "tool_result", tool_use_id: "x", content: "painted" }]),
  ]);
  const { sessionId } = await claude();
  const s = await runtime.resumeSession(sessionId);
  const events = s.durableEvents();
  expect(events.filter((e) => e.type === "turn.completed")).toHaveLength(2);
  expect(events.find((e) => e.type === "context.compacted")?.payload).toMatchObject({
    kind: "summary",
    summary: "摘要",
  });
  expect(events.findLast((e) => e.type === "message.user")?.payload.attachments).toHaveLength(1);
  expect(events.find((e) => e.type === "tool.started")?.payload).toMatchObject({
    name: "Draw",
    input: { color: "blue" },
    imported: true,
  });
  expect(events.find((e) => e.type === "tool.completed")?.payload).toMatchObject({
    output: "painted",
    imported: true,
  });
  expect(JSON.stringify(events)).not.toContain("private");
  expect(await s.turnChanges()).toEqual([]);
  expect(await s.rewindTargets()).toEqual([]);
  expect(await runtime.searchSessions("第二轮")).toContainEqual(
    expect.objectContaining({ sessionId }),
  );
  expect(
    replaySessionView(events).entries.some(
      (e) => e.kind === "tool" && e.result?.modelContent === "painted",
    ),
  ).toBe(true);
  await s.submit({ text: "继续" });
  expect(s.durableEvents().filter((e) => e.type === "session.titled")).toHaveLength(1);
  const messages = provider.requests[0]?.messages ?? [];
  expect(JSON.stringify(messages)).toMatch(/摘要.*Draw.*blue.*painted/s);
  expect(
    messages.some((m) => m.role === "tool" || (m.role === "assistant" && m.toolCalls.length > 0)),
  ).toBe(false);
  const seq = events.find((e) => e.type === "message.user")?.seq;
  if (seq === undefined) throw Error("未导入用户消息");
  await expect(s.rewind(seq, "files")).rejects.toMatchObject({ code: "invalid_command" });
  const next = s.durableEvents().findLast((e) => e.type === "message.user")?.seq;
  if (next === undefined || next <= seq) throw Error("未写入续聊消息");
  expect(await runtime.forkSession(sessionId, { targetSeq: next })).toBeTruthy();
  await s.rewind(next, "conversation");
});
it("Codex 分页、主线程、图片、五种工具、空摘要跳过且空模型为 unknown", async () => {
  fakeCodex(null);
  expect(await runtime.listImportableSessions("codex")).toMatchObject([
    { id: "thread", title: "蓝图" },
  ]);
  const result = await runtime.importSession("codex", "thread");
  expect(result.skipped).toBe(2);
  const s = await runtime.resumeSession(result.sessionId);
  const events = s.durableEvents();
  expect(events.find((e) => e.type === "message.user")?.payload.attachments).toHaveLength(1);
  expect(events.find((e) => e.type === "message.assistant")?.payload.model).toEqual({
    provider: "codex",
    model: "unknown",
  });
  expect(events.filter((e) => e.type === "tool.started").map((e) => e.payload.name)).toEqual([
    "commandExecution",
    "fileChange",
    "lookup",
    "webSearch",
    "imageView",
  ]);
  expect(events.filter((e) => e.type === "tool.completed" && e.payload.imported)).toHaveLength(5);
  expect(events.some((e) => e.type === "context.compacted")).toBe(false);
  expect(events.find((e) => e.type === "turn.completed")).toMatchObject({
    time: "2023-11-14T22:13:29.000Z",
    payload: { reason: "done" },
  });
  expect(renderTranscript(s.state().history, "fake")).toMatch(
    /正文.*答复.*echo abc.*abc.*text.*42.*value.*orion.*plot.png/s,
  );
  expect(JSON.stringify(events)).not.toContain("hidden");
});
it("Codex 有正文的摘要与线程模型", async () => {
  fakeCodex("original", "压缩正文");
  const result = await runtime.importSession("codex", "thread");
  expect(result.skipped).toBe(1);
  const events = (await runtime.resumeSession(result.sessionId)).durableEvents();
  expect(events.find((e) => e.type === "message.assistant")?.payload.model).toEqual({
    provider: "codex",
    model: "original",
  });
  expect(events.find((e) => e.type === "context.compacted")?.payload).toMatchObject({
    kind: "summary",
    summary: "压缩正文",
  });
});
it("来源 provider 不影响用量、模型列表、当前模型和 Context 同源判定", async () => {
  fakeCodex("foreign");
  const models = runtime.listModels();
  const { sessionId } = await runtime.importSession("codex", "thread");
  const s = await runtime.resumeSession(sessionId);
  expect(runtime.listModels()).toEqual(models);
  expect(s.state().config.model).toEqual({ provider: "fake", model: "fake-1" });
  expect((await runtime.usageStats({})).models).toEqual([]);
  const entry = s.state().history.find((e) => e.kind === "assistant");
  const model = new FakeProvider({ id: "codex" }).models()[0];
  if (!entry || !model) throw Error("缺少回复或测试模型");
  const built = buildContext({
    history: [
      {
        ...entry,
        content: [
          { type: "text", text: "ok", provider: "codex", providerData: { signature: "x" } },
        ],
      },
    ],
    model,
    tools: [],
    instructions: { project: [] },
    environment: {
      os: "test",
      shell: "pwsh",
      cwd: root,
      workspaceRoot: root,
      sessionDate: "2026-01-01",
    },
  });
  expect(built.request.messages.find((m) => m.role === "assistant")?.content).toEqual([
    { type: "text", text: "ok" },
  ]);
});
it("Codex 命令缺失时列表为空", async () => {
  const spawn = platform.process.spawnPipe.bind(platform.process);
  const spy = vi
    .spyOn(platform.process, "spawnPipe")
    .mockImplementation(() => spawn(join(root, "missing"), []));
  expect(await runtime.listImportableSessions("codex")).toEqual([]);
  expect(spy).toHaveBeenCalled();
});
it("并发去重、归档仍可打开、删除后可再次导入", async () => {
  fixture([first()]);
  const [a, b] = await Promise.all([claude(), claude()]);
  expect(a.sessionId).toBe(b.sessionId);
  expect(await runtime.listSessions()).toMatchObject([{ firstText: "首行" }]);
  expect((await runtime.listSessions())[0]?.lastUserMs).toBe(Date.parse(timestamp));
  await runtime.archiveSession(a.sessionId);
  expect((await claude()).sessionId).toBe(a.sessionId);
  expect(await runtime.listImportableSessions("claude-code")).toMatchObject([
    { sessionId: a.sessionId },
  ]);
  rmSync(join(root, "sessions", a.sessionId + ".jsonl"));
  expect((await claude()).sessionId).not.toBe(a.sessionId);
});
it("写日志中途失败清理附件、锁和临时日志", async () => {
  fixture([
    first(),
    record("b", "a", [
      { type: "image", source: { type: "base64", media_type: "image/png", data: png } },
    ]),
  ]);
  const append = platform.fs.appendFile.bind(platform.fs);
  vi.spyOn(platform.fs, "appendFile").mockImplementation(async (path, ...args) => {
    if (path.endsWith(".import")) {
      await append(path, args[0].slice(0, 100));
      throw Error("disk full");
    }
    return append(path, ...args);
  });
  await expect(claude()).rejects.toThrow("disk full");
  expect(readdirSync(join(root, "sessions"), { recursive: true })).not.toContainEqual(
    expect.stringMatching(/\.import|\.jsonl|\.lock|img-|\.title/),
  );
});
it("未标记的原生工具仍以工具块发给模型", async () => {
  const s = await runtime.createSession({ model: "fake/fake-1" });
  const history = s.state().history;
  const text = renderTranscript(
    [
      ...history,
      {
        kind: "assistant",
        seq: 2,
        turnId: "t",
        messageId: "a",
        model: { provider: "fake", model: "fake-1" },
        content: [],
        toolCalls: [{ callId: "c", name: "Draw", input: {} }],
        finishReason: "tool_calls",
        usage: undefined,
      },
      {
        kind: "tool",
        seq: 3,
        turnId: "t",
        callId: "c",
        name: "Draw",
        status: "ok",
        modelContent: "done",
      },
    ],
    "fake",
  );
  expect(text).toContain("[tool");
  expect(text).toContain("done");
});
