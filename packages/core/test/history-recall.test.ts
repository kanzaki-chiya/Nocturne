import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createRuntime, FakeProvider, type RuntimeSession } from "../src/index.js";
import type { ModelRequest, ModelStreamEvent } from "../src/provider/index.js";
import { internalSession } from "./internal-session.js";

const roots: string[] = [];
const opened: RuntimeSession[] = [];
afterEach(async () => {
  for (const session of opened.splice(0).reverse()) await session.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function setup(
  provider: FakeProvider,
  options?: { scheduled?: boolean; allowTask?: boolean },
) {
  const cwd = mkdtempSync(path.join(tmpdir(), "nct-history-recall-"));
  roots.push(cwd);
  const runtime = await createRuntime({
    cwd,
    sessionsDir: path.join(cwd, "sessions"),
    providers: [provider],
  });
  const session = await runtime.createSession({
    model: "fake/fake-1",
    permissionPreset: options?.allowTask ? "bypass" : "read-only",
    ...(options?.scheduled
      ? {
          schedule: {
            taskId: "test",
            scheduledAt: new Date().toISOString(),
            trigger: "manual" as const,
          },
        }
      : {}),
  });
  opened.push(session);
  return { cwd, runtime, session };
}

function call(toolCallId: string, name: string, input: unknown): ModelStreamEvent {
  return { type: "tool_call", toolCallId, name, input };
}

const calls: ModelStreamEvent = { type: "finish", reason: "tool_calls" };
const done: ModelStreamEvent[] = [
  { type: "text_delta", text: "ok" },
  { type: "finish", reason: "stop" },
];
const historyTools = ["history_read", "history_search"];

function toolNames(request: ModelRequest | undefined) {
  return request?.tools.map((tool) => tool.name) ?? [];
}

function results(session: RuntimeSession, name: string) {
  return session
    .durableEvents()
    .filter((event) => event.type === "tool.completed" && event.payload.name === name);
}

it.each(["prune", "summary"] as const)(
  "%s 后回读原 modelContent、可搜索，回读只追加且保持请求前缀",
  async (kind) => {
    let readSeq = 0;
    const provider = new FakeProvider({
      handler: (_request, index) => {
        if (index === 0) return [call("file", "read", { path: "data.txt" }), calls];
        if (index === 2)
          return [
            call("recall", "history_read", { fromSeq: readSeq, toSeq: readSeq }),
            call("search", "history_search", { query: "aBc-741" }),
            calls,
          ];
        return done;
      },
    });
    const { cwd, session } = await setup(provider);
    const file = path.join(cwd, "data.txt");
    writeFileSync(file, "Original ABC-741\n  exact second line\n");
    expect(await session.submit({ text: "Inspect the file" })).toBe("done");
    const original = results(session, "read")[0];
    if (original?.type !== "tool.completed") throw new Error("missing read result");
    readSeq = original.seq;
    writeFileSync(file, "Current contents have changed.");
    const throughSeq = session
      .durableEvents()
      .findLast((event) => event.type === "turn.completed")?.seq;
    if (throughSeq === undefined) throw new Error("missing closed turn");
    await internalSession(session).emit("context.compacted", {
      kind,
      throughSeq,
      ...(kind === "summary" ? { summary: "A file was inspected." } : {}),
    });

    expect(await session.submit({ text: "Check the original" })).toBe("done");
    expect(results(session, "history_read")).toMatchObject([
      {
        payload: {
          status: "ok",
          output: {
            text: expect.stringContaining(
              `[seq ${readSeq}] [tool read] ${original.payload.modelContent}`,
            ),
          },
        },
      },
    ]);
    expect(results(session, "history_search")).toMatchObject([
      {
        payload: {
          status: "ok",
          output: { hits: [{ seq: readSeq, kind: "tool", name: "read" }], hasMore: false },
        },
      },
    ]);
    const before = provider.requests[2];
    const after = provider.requests[3];
    if (before === undefined || after === undefined) throw new Error("missing recall requests");
    expect(JSON.stringify(before.messages)).not.toContain("Original ABC-741");
    expect(JSON.stringify(after.messages)).toContain("Original ABC-741");
    expect(JSON.stringify(after.messages.slice(0, before.messages.length))).toBe(
      JSON.stringify(before.messages),
    );
    expect(JSON.stringify(after.system)).toBe(JSON.stringify(before.system));
    expect(JSON.stringify(after.tools)).toBe(JSON.stringify(before.tools));
    expect(toolNames(before)).toEqual(toolNames(provider.requests[0]));
    expect(toolNames(after)).toEqual(expect.arrayContaining(historyTools));
    expect(JSON.stringify(session.describeContext().request.messages)).toBe(
      JSON.stringify(session.describeContext().request.messages),
    );
  },
);

it("回退撤销的 seq 既不能读也不能搜，按边界分叉能读继承前缀", async () => {
  let kept = 0;
  let removed = 0;
  const provider = new FakeProvider({
    handler: (_request, index) => {
      if (index === 2) return [call("fork", "history_read", { fromSeq: kept, toSeq: kept }), calls];
      if (index === 4)
        return [
          call("invalid", "history_read", { fromSeq: removed }),
          call("search", "history_search", { query: "removed-historical-marker" }),
          calls,
        ];
      return done;
    },
  });
  const { runtime, session } = await setup(provider);
  await session.submit({ text: "inherited historical marker" });
  await session.submit({ text: "removed-historical-marker" });
  const users = session.durableEvents().filter((event) => event.type === "message.user");
  kept = users[0]?.seq ?? 0;
  removed = users[1]?.seq ?? 0;
  expect(kept).toBeGreaterThan(0);
  expect(removed).toBeGreaterThan(kept);
  const fork = await runtime.resumeSession(
    await runtime.forkSession(session.id, { targetSeq: removed }),
  );
  opened.push(fork);
  expect(await fork.submit({ text: "Inspect inherited text" })).toBe("done");
  expect(results(fork, "history_read")).toMatchObject([
    {
      payload: { status: "ok", modelContent: `[seq ${kept}] [user]\ninherited historical marker` },
    },
  ]);

  await session.rewind(removed, "conversation");
  expect(await session.submit({ text: "Inspect withdrawn text" })).toBe("done");
  expect(results(session, "history_read")).toMatchObject([
    {
      payload: {
        status: "error",
        error: { code: "invalid_input", message: expect.stringContaining("有效 seq 范围") },
      },
    },
  ]);
  expect(results(session, "history_search")).toMatchObject([
    { payload: { status: "ok", output: { hits: [], hasMore: false } } },
  ]);
});

it("explore 子代理只能回读自己的日志，模型请求中两个工具保持可用", async () => {
  const provider = new FakeProvider({
    scripts: [
      [call("delegate", "task", { task: "child-only-marker", preset: "explore" }), calls],
      [
        call("read", "history_read", { fromSeq: 1 }),
        call("search", "history_search", { query: "parent-only-marker" }),
        calls,
      ],
      [call("finish", "finish", { result: "done" }), calls],
      done,
    ],
  });
  const { session } = await setup(provider, { allowTask: true });
  expect(await session.submit({ text: "parent-only-marker" })).toBe("done");
  expect(results(session, "task")).toMatchObject([{ payload: { status: "ok" } }]);
  const initial = provider.requests[1];
  const next = provider.requests[2];
  expect(toolNames(initial)).toEqual(expect.arrayContaining([...historyTools, "finish"]));
  expect(toolNames(next)).toEqual(toolNames(initial));
  expect(initial?.system[0]?.text).toContain("自己的历史只剩占位或摘要");
  const childResults = next?.messages.filter((message) => message.role === "tool");
  expect(childResults).toMatchObject([
    { name: "history_read", isError: false, content: expect.stringContaining("child-only-marker") },
    { name: "history_search", isError: false, content: "没有匹配的历史。" },
  ]);
  expect(JSON.stringify(childResults)).not.toContain("parent-only-marker");
});

it("定时会话压缩前后工具单一致，搜索 limit 上限由执行器校验", async () => {
  const provider = new FakeProvider({
    scripts: [
      done,
      [call("limit", "history_search", { query: "scheduled", limit: 51 }), calls],
      done,
    ],
  });
  const { session } = await setup(provider, { scheduled: true });
  expect(await session.submit({ text: "scheduled" })).toBe("done");
  const throughSeq = session
    .durableEvents()
    .findLast((event) => event.type === "turn.completed")?.seq;
  if (throughSeq === undefined) throw new Error("missing closed turn");
  await internalSession(session).emit("context.compacted", {
    kind: "summary",
    throughSeq,
    summary: "Scheduled summary",
  });
  expect(await session.submit({ text: "search scheduled history" })).toBe("done");
  expect(toolNames(provider.requests[0])).toEqual(expect.arrayContaining(historyTools));
  expect(toolNames(provider.requests[1])).toEqual(toolNames(provider.requests[0]));
  expect(results(session, "history_search")).toMatchObject([
    { payload: { status: "error", error: { code: "invalid_input" } } },
  ]);
});
