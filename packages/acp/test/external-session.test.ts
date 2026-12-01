import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, assert, expect, it, vi } from "vitest";
import {
  createPlatform,
  createRuntime,
  FakeProvider,
  loadConfig,
  type RuntimeSession,
} from "@nocturne/core";
import { replaySessionView } from "@nocturne/core/protocol";
import { createAcpConnector } from "../src/index.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url));
const roots: string[] = [];
const sessions: RuntimeSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close();
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
});

async function setup(args: string[] = [], trackHooks = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), "nctrn-agy-"));
  roots.push(root);
  const home = path.join(root, "home");
  const cwd = path.join(root, "workspace");
  const tracePath = path.join(root, "wire.jsonl");
  const hookPath = path.join(root, "hook.log");
  await mkdir(home);
  await mkdir(cwd);
  await writeFile(
    path.join(home, "config.json"),
    JSON.stringify({
      modelsDev: false,
      skills: { sources: { agents: false, claude: false } },
      ...(trackHooks
        ? {
            hooks: {
              PreToolUse: [
                {
                  matcher: "note_write",
                  command: process.execPath,
                  args: [
                    "-e",
                    "require('node:fs').appendFileSync(process.argv[1], 'note_write\\n')",
                    hookPath,
                  ],
                },
              ],
            },
          }
        : {}),
    }),
  );
  await writeFile(
    path.join(home, "external-agents.json"),
    JSON.stringify({
      version: 1,
      agents: [
        {
          name: "antigravity",
          command: process.execPath,
          args: [fixture, tracePath, ...args],
          enabled: true,
          managedAdapter: { recipe: "antigravity", adapterVersion: "native" },
        },
      ],
    }),
  );
  const platform = { ...createPlatform(), homeDir: () => root, nocturneHome: () => home };
  const config = await loadConfig(platform, { nocturneHome: home, env: () => undefined });
  const acp = createAcpConnector(platform);
  assert(acp.openSession !== undefined);
  const openSession = vi.fn(acp.openSession);
  const normal = vi.fn(() => [
    { type: "text_delta" as const, text: "Local response" },
    { type: "finish" as const, reason: "stop" as const },
  ]);
  const runtime = await createRuntime({
    config,
    cwd,
    sessionsDir: path.join(home, "sessions"),
    interactive: true,
    providers: [new FakeProvider({ handler: normal })],
    externalAgents: { ...acp, openSession },
    sessionMcpCommand: { command: process.execPath, args: ["unused-stdio-entry"] },
  });
  const trace = async () =>
    (await readFile(tracePath, "utf8"))
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            method: string;
            pid: number;
            mcpCount?: number;
            keys?: string[];
            clientInfo?: { name: string; version: string };
            configId?: string;
            flags?: string[];
            value?: string;
            names?: string[];
            choice?: unknown;
            prompt?: unknown;
          },
      );
  const create = async (preset = "default") => {
    const session = await runtime.createSession({
      model: "fixture-model",
      agent: { recipe: "antigravity" },
      permissionPreset: preset,
    });
    sessions.push(session);
    return session;
  };
  return { runtime, openSession, create, normal, trace, hookPath };
}

it("选择后类型固定，仅空会话允许选择，ACP 独立运行并保持原始边界", async () => {
  const f = await setup();
  const local = await f.runtime.createSession({ model: "fake/fake-1" });
  sessions.push(local);
  await local.submit({ text: "local" });
  await expect(
    local.setAgent({ recipe: "antigravity", model: "fixture-model" }),
  ).rejects.toMatchObject({ code: "invalid_command" });
  await expect(
    f.runtime.createSession({
      model: "fixture-model",
      agent: { recipe: "antigravity" },
      parent: { sessionId: local.id, callId: "child" },
    }),
  ).rejects.toMatchObject({ code: "invalid_command" });
  const session = await f.create();
  expect(session.state().meta.agent).toEqual({ recipe: "antigravity" });
  await expect(session.setModel("fake/fake-1")).rejects.toMatchObject({ code: "invalid_model" });
  await expect(session.setAgent({ recipe: "antigravity" })).rejects.toMatchObject({
    code: "invalid_command",
  });
  expect(() => session.describeContext()).toThrow("不经过 Nocturne 上下文构建");
  await expect(session.compact()).rejects.toMatchObject({ code: "invalid_command" });
  await expect(session.submit({ text: "fixture prompt" })).resolves.toBe("done");
  expect(f.normal).toHaveBeenCalledTimes(1);
  const rows = await f.trace();
  expect(rows.find((row) => row.method === "fixture.start")?.flags).toEqual([]);
  expect(rows.find((row) => row.method === "initialize")?.clientInfo).toEqual({
    name: "nocturne",
    version: expect.any(String),
  });
  expect(
    rows.filter((row) => row.method === "session/new" || row.method === "session/prompt"),
  ).toMatchObject([
    { keys: ["cwd", "mcpServers"], mcpCount: 0 },
    { keys: ["cwd", "mcpServers"], mcpCount: 1 },
    { prompt: [{ type: "text", text: "fixture prompt" }] },
  ]);
  const input = f.openSession.mock.calls[0]?.[0];
  assert(input !== undefined);
  expect(input.config.env).toBeUndefined();
  expect(input.config.args).toEqual([fixture, expect.any(String)]);
  expect(session.durableEvents().some((event) => event.type === "message.assistant")).toBe(false);
});

it("进程退出后重开原会话，恢复请求不携带对话历史", async () => {
  const f = await setup();
  const session = await f.create();
  expect(await session.submit({ text: "exit" })).toBe("error");
  expect(await session.submit({ text: "next turn" })).toBe("done");
  const rows = await f.trace();
  const original = rows.find((row) => row.method === "session/new" && row.mcpCount === 1);
  const resumed = rows.find((row) => row.method === "session/resume");
  expect(resumed).toMatchObject({ mcpCount: 0, keys: ["sessionId", "cwd", "mcpServers"] });
  expect(resumed?.pid).not.toBe(original?.pid);
  expect(rows.filter((row) => row.method === "session/prompt").map((row) => row.prompt)).toEqual([
    [{ type: "text", text: "exit" }],
    [{ type: "text", text: "next turn" }],
  ]);
});

it("映射四档预设，bypass 进出分别启动新进程并使用空 MCP 列表恢复", async () => {
  const f = await setup();
  const session = await f.create("read-only");
  await expect(session.setPermissionPreset("guarded")).rejects.toMatchObject({
    code: "invalid_command",
  });
  await expect(session.setPermissionPreset("smart")).rejects.toMatchObject({
    code: "invalid_command",
  });
  await session.submit({ text: "first" });
  await session.setPermissionPreset("default");
  await session.setPermissionPreset("auto-edit");
  await session.setReasoningEffort("high");
  await session.setPermissionPreset("bypass");
  await session.setPermissionPreset("default");
  const rows = await f.trace();
  expect(rows.filter((row) => row.configId === "mode").map((row) => row.value)).toEqual([
    "plan",
    "default",
    "accept-edits",
  ]);
  expect(rows.find((row) => row.configId === "thought_level")?.value).toBe("high");
  const processIds = new Set(
    rows
      .filter(
        (row) =>
          row.method === "session/resume" || (row.method === "session/new" && row.mcpCount === 1),
      )
      .map((row) => row.pid),
  );
  expect(
    rows
      .filter((row) => row.method === "fixture.start" && processIds.has(row.pid))
      .map((row) => row.flags),
  ).toEqual([[], ["--dangerously-skip-permissions"], []]);
  expect(processIds.size).toBe(3);
  expect(rows.filter((row) => row.method === "session/resume").map((row) => row.mcpCount)).toEqual([
    0, 0,
  ]);
});

it("回放标题、思考、diff、清单、斜杠命令和用量，并把授权的 MCP 工具折为一行", async () => {
  const f = await setup([], true);
  const session = await f.create();
  expect(await session.submit({ text: "mcp" })).toBe("done");
  const events = session.durableEvents();
  const view = replaySessionView(events);
  expect(view.title).toBe("Fixture title");
  expect(view.entries).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "assistant", reasoning: "Inspect the fixture file." }),
      expect.objectContaining({ kind: "assistant", text: "Fixture response." }),
      expect.objectContaining({
        kind: "tool",
        name: "replace_file_content",
        result: expect.objectContaining({
          output: { files: [{ path: "fixture.txt", diff: expect.stringContaining("+new") }] },
        }),
      }),
    ]),
  );
  expect(
    view.entries.filter((entry) => entry.kind === "tool" && entry.callId === "host-note"),
  ).toEqual([expect.objectContaining({ name: "note_write", status: "ok" })]);
  expect(view.todos).toEqual([
    { text: "Inspect", status: "completed" },
    { text: "Verify", status: "in_progress" },
  ]);
  expect(view.externalCommands).toEqual([{ name: "compact", description: "Compact conversation" }]);
  expect(view.externalContextUsage).toEqual({ used: 80, size: 1000 });
  expect(view.usage).toMatchObject({ inputTokens: 80, outputTokens: 20 });
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "tool.started",
      payload: expect.objectContaining({
        externalToolCallId: "host-note",
        permission: expect.objectContaining({ action: "allow", source: "rule" }),
      }),
    }),
  );
  expect(events.some((event) => event.type === "permission.requested")).toBe(false);
  expect(await readFile(f.hookPath, "utf8")).toBe("note_write\n");
  const rows = await f.trace();
  expect(rows.find((row) => row.method === "fixture.mcp-tools")?.names).toContain("note_write");
  expect(rows.find((row) => row.method === "fixture.mcp-tools")?.names).not.toContain("shell");
  const secret = f.openSession.mock.calls[0]?.[0].mcpServers[0]?.env.NOCTURNE_SESSION_MCP_TOKEN;
  assert(secret !== undefined);
  expect(JSON.stringify(events).includes(secret)).toBe(false);
  expect(JSON.stringify(rows).includes(secret)).toBe(false);
});

it("原生确认的选项原样回传，取消、进程退出及恢复失败均保留事实", async () => {
  const f = await setup(["--fail-resume"]);
  const session = await f.create();
  const prompting = session.submit({ text: "permission" });
  const card = await vi.waitFor(() => {
    const pending = replaySessionView(session.durableEvents()).pendingPermission;
    assert(pending !== undefined);
    return pending;
  });
  expect(card.externalOptions?.map((option) => option.optionId)).toEqual([
    "exact-allow",
    "exact-deny",
  ]);
  await session.respondPermission(card.requestId, {
    decision: "allow",
    externalOptionId: "exact-allow",
  });
  await prompting;
  expect(session.durableEvents()).toContainEqual(
    expect.objectContaining({
      type: "permission.resolved",
      payload: expect.not.objectContaining({ remember: expect.anything() }),
    }),
  );
  const cancellation = session.submit({ text: "cancel" });
  await vi.waitFor(() =>
    expect(
      session
        .durableEvents()
        .some(
          (event) =>
            event.type === "external.update" &&
            JSON.stringify(event.payload).includes("Waiting to be cancelled"),
        ),
    ).toBe(true),
  );
  session.interrupt();
  expect(await cancellation).toBe("aborted");
  expect(await session.submit({ text: "exit" })).toBe("error");
  expect(await session.submit({ text: "never sent" })).toBe("error");
  const rows = await f.trace();
  expect(rows.find((row) => row.method === "fixture.permission")?.choice).toEqual({
    outcome: { outcome: "selected", optionId: "exact-allow" },
  });
  expect(rows.some((row) => row.method === "session/cancel")).toBe(true);
  expect(rows.filter((row) => row.method === "session/new" && row.mcpCount === 1)).toHaveLength(1);
  expect(rows.filter((row) => row.method === "session/prompt")).toHaveLength(3);
  expect(session.durableEvents()).toContainEqual(
    expect.objectContaining({
      type: "external.turn_completed",
      payload: expect.objectContaining({ stopReason: "cancelled" }),
    }),
  );
  expect(session.durableEvents().at(-1)).toMatchObject({
    type: "external.turn_completed",
    payload: { error: { code: "external_session_resume_failed" } },
  });
});
