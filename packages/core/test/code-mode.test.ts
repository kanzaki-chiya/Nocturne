/**
 * Code Mode（ADR-0137）集成与单元测试：开关的 Turn 边界、适用范围、代码目录、嵌套调用管线、
 * 上下文投影、并发、中断、回退与关闭后的历史。全部离线（FakeProvider + 临时目录）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig, type RuntimeConfig } from "../src/config/index.js";
import {
  createRuntime,
  type Runtime,
  type RuntimeOptions,
  type RuntimeSession,
} from "../src/index.js";
import { createPlatform } from "../src/platform/index.js";
import type { DurableEvent, EditToolKind, RuntimeEvent } from "../src/protocol/index.js";
import { replaySessionView } from "../src/protocol/index.js";
import { createAnthropicProvider } from "../src/provider/adapters/anthropic.js";
import { createOpenAICompatibleProvider } from "../src/provider/adapters/openai-compatible.js";
import { FakeProvider, type FakeScript, type ModelRequest } from "../src/provider/index.js";
import {
  codeCatalog,
  createBuiltinRegistry,
  createCodeModeTools,
  createExecuteTool,
  createToolRegistry,
  type CodeToolInvoker,
  type ToolContext,
  type ToolDefinition,
} from "../src/tools/index.js";
import { createMcpOnDemandTools } from "../src/tools/mcp-on-demand.js";

const roots: string[] = [];
const runtimes: Runtime[] = [];
const sessions: RuntimeSession[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const s of sessions.splice(0)) await s.close().catch(() => undefined);
  for (const rt of runtimes.splice(0)) await rt.close().catch(() => undefined);
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const stop = (text = "done"): FakeScript => [
  { type: "text_delta", text },
  { type: "finish", reason: "stop" },
];
const call = (id: string, name: string, input: unknown): FakeScript => [
  { type: "tool_call", toolCallId: id, name, input },
  { type: "finish", reason: "tool_calls" },
];
const execute = (id: string, code: string): FakeScript => call(id, "execute", { code });
const toolNames = (req: ModelRequest | undefined) => (req?.tools ?? []).map((t) => t.name);
const toolDescription = (req: ModelRequest | undefined, name: string) =>
  req?.tools.find((t) => t.name === name)?.description ?? "";
const hasToolResult = (req: ModelRequest) => req.messages.some((m) => m.role === "tool");

interface Env {
  root: string;
  home: string;
  ws: string;
  sessionsDir: string;
  config: RuntimeConfig;
  provider: FakeProvider;
  requests: ModelRequest[];
  runtime: Runtime;
}

async function setup(options: {
  handler: (req: ModelRequest, index: number) => FakeScript | Promise<FakeScript>;
  codeMode?: boolean;
  editTool?: EditToolKind;
  runtime?: Partial<RuntimeOptions>;
}): Promise<Env> {
  const platform = createPlatform();
  const root = await platform.resolveReal(mkdtempSync(path.join(tmpdir(), "nct-code-mode-")));
  roots.push(root);
  const home = path.join(root, "home");
  const ws = path.join(root, "ws");
  const sessionsDir = path.join(root, "sessions");
  for (const dir of [home, ws, sessionsDir]) mkdirSync(dir, { recursive: true });
  const config = await loadConfig(platform, { nocturneHome: home, env: () => undefined });
  if (options.codeMode ?? true) await config.updateSettings({ "experimental.codeMode": true });
  const requests: ModelRequest[] = [];
  const editTool = options.editTool;
  const provider = new FakeProvider({
    ...(editTool === undefined
      ? {}
      : {
          models: new FakeProvider({}).models().map((model) => ({
            ...model,
            capabilities: { ...model.capabilities, editTool },
          })),
        }),
    roleHandler: () => stop("title"),
    handler: async (req, index) => {
      requests.push(structuredClone(req));
      return await options.handler(req, index);
    },
  });
  const runtime = await createRuntime({
    cwd: ws,
    workspaceRoot: ws,
    sessionsDir,
    config,
    providers: [provider],
    interactive: true,
    turn: { retryBaseDelayMs: 1 },
    ...options.runtime,
  });
  runtimes.push(runtime);
  return { root, home, ws, sessionsDir, config, provider, requests, runtime };
}

async function open(env: Env, input: Partial<Parameters<Runtime["createSession"]>[0]> = {}) {
  const session = await env.runtime.createSession({ model: "fake/fake-1", ...input });
  sessions.push(session);
  return session;
}

/** 本会话 tool.* / permission.* 事件的有序摘要（断言事件序列用） */
function toolTrace(events: readonly DurableEvent[], turnId?: string): string[] {
  return events.flatMap((e) => {
    if (turnId !== undefined && e.turnId !== turnId) return [];
    switch (e.type) {
      case "tool.started":
        return [
          `started ${e.payload.name} ${e.payload.callId} parent=${e.payload.parentCallId ?? "-"}`,
        ];
      case "tool.completed":
        return [
          `completed ${e.payload.name} ${e.payload.callId} ${e.payload.status} parent=${e.payload.parentCallId ?? "-"}`,
        ];
      case "permission.requested":
        return [
          `requested ${e.payload.name ?? "?"} ${e.payload.callId} parent=${e.payload.parentCallId ?? "-"}`,
        ];
      case "permission.resolved":
        return [`resolved ${e.payload.callId} ${e.payload.action}`];
      default:
        return [];
    }
  });
}

function executeCallId(events: readonly DurableEvent[]): string {
  const started = events.find((e) => e.type === "tool.started" && e.payload.name === "execute");
  if (started?.type !== "tool.started") throw new Error("missing execute tool.started");
  return started.payload.callId;
}

describe("Code Mode 开关的 Turn 边界（ADR-0137 §1、§6）", { timeout: 30_000 }, () => {
  it("Turn 内切换不影响本 Turn；下一 Turn 按新模式装配并写一条 session.code_mode；模式不变不重复写", async () => {
    const env: Env = await setup({
      codeMode: false,
      handler: async (req) => {
        const text = JSON.stringify(req.messages);
        // 第二轮：第一次请求时打开开关，本 Turn 仍是直接工具
        if (text.includes("second") && !hasToolResult(req)) {
          await env.config.updateSettings({ "experimental.codeMode": true });
          return call("g1", "glob", { pattern: "*.txt" });
        }
        return stop();
      },
    });
    const session = await open(env);
    await session.submit({ text: "first" });
    await session.submit({ text: "second" });
    await session.submit({ text: "third" });
    await session.submit({ text: "fourth" });
    await env.config.updateSettings({ "experimental.codeMode": false });
    await session.submit({ text: "fifth" });

    const [r1, r2a, r2b, r3, r4, r5] = env.requests;
    for (const req of [r1, r2a, r2b]) {
      expect(toolNames(req)).toContain("glob");
      expect(toolNames(req)).not.toContain("execute");
    }
    for (const req of [r3, r4]) {
      expect(toolNames(req)).toContain("execute");
      expect(toolNames(req)).not.toContain("glob");
      expect(toolNames(req)).not.toContain("edit");
    }
    expect(toolNames(r5)).toContain("glob");
    expect(toolNames(r5)).not.toContain("execute");

    // 事件序列：session.code_mode 恰好写在第三、第五轮的 turn.started 之前，各一次
    const marks = session
      .durableEvents()
      .flatMap((e) =>
        e.type === "turn.started"
          ? [`turn ${e.payload.turnIndex}`]
          : e.type === "session.code_mode"
            ? [`code_mode ${e.payload.enabled}`]
            : [],
      );
    expect(marks).toEqual([
      "turn 1",
      "turn 2",
      "code_mode true",
      "turn 3",
      "turn 4",
      "code_mode false",
      "turn 5",
    ]);
    expect(session.state().codeMode).toBe(false);
  });
});

describe("/context 的工具视图", { timeout: 30_000 }, () => {
  it.each([false, true])("空闲预览与 Turn 请求逐项相等（Code Mode：%s）", async (codeMode) => {
    const described: ModelRequest["tools"][] = [];
    const env = await setup({
      codeMode,
      editTool: "apply_patch",
      handler: () => {
        described.push(session.describeContext().request.tools);
        return stop();
      },
    });
    const session = await open(env);
    const events = [...session.durableEvents()];
    const preview = session.describeContext().request.tools;
    expect(session.durableEvents()).toEqual(events);
    await session.submit({ text: "compare" });
    expect(preview.map((tool) => tool.name).includes("execute")).toBe(codeMode);
    expect(preview).toEqual(env.requests[0]?.tools);
    expect(described).toEqual([env.requests[0]?.tools]);
  });

  it("本轮冻结开关，空闲预览与下一轮一起改用新定义", async () => {
    const described: ModelRequest["tools"][] = [];
    const env: Env = await setup({
      handler: async (_req, index) => {
        if (index === 0) await env.config.updateSettings({ "experimental.codeMode": false });
        described.push(session.describeContext().request.tools);
        return index === 0 ? execute("read", 'await tools.glob({ pattern: "*.txt" });') : stop();
      },
    });
    const session = await open(env);
    const enabled = session.describeContext().request.tools;
    expect(await session.submit({ text: "toggle" })).toBe("done");
    const disabled = session.describeContext().request.tools;
    expect(await session.submit({ text: "next" })).toBe("done");
    expect(toolNames(env.requests[0])).toContain("execute");
    expect(toolNames(env.requests[2])).not.toContain("execute");
    expect(env.requests.map((req) => req.tools)).toEqual([enabled, enabled, disabled]);
    expect(described).toEqual([enabled, enabled, disabled]);
  });

  it("插话刷新 MCP 目录，同轮的报告跟随请求变化", async () => {
    const described: ModelRequest["tools"][] = [];
    const target: ToolDefinition = {
      name: "mcp__fake__echo",
      description: "Offline echo",
      inputSchema: { type: "object" },
      traits: { mutates: false, concurrencySafe: false },
      permissionSubjects: () => [],
      execute: async () => ({ status: "ok", modelContent: "echo" }),
    };
    let staged = false;
    let applied = false;
    const prepareTurn = vi.fn(async () => undefined);
    const env = await setup({
      handler: async (_req, index) => {
        described.push(session.describeContext().request.tools);
        if (index === 0) {
          staged = true;
          await session.enqueueInput("steer", { text: "refresh" });
        }
        return stop();
      },
      runtime: {
        mcp: {
          probe: async () => ({ ok: true, durationMs: 0, tools: [] }),
          open: async () => ({
            startup: async () => undefined,
            prepareTurn,
            tools: () => (applied ? [target] : []),
            status: () => [],
            applyPendingTools: () => {
              const add = staged && !applied ? [target] : [];
              applied ||= staged;
              return { add, remove: [] };
            },
            reconcile: async () => undefined,
            close: async () => undefined,
          }),
        },
      },
    });
    const session = await open(env);
    const preview = session.describeContext().request.tools;
    expect(prepareTurn).not.toHaveBeenCalled();
    expect(await session.submit({ text: "start" })).toBe("done");
    expect(env.requests).toHaveLength(2);
    expect(toolDescription(env.requests[0], "execute")).not.toContain(target.name);
    expect(toolDescription(env.requests[1], "execute")).toContain(target.name);
    expect(described).toEqual(env.requests.map((req) => req.tools));
    expect(preview).toEqual(env.requests[0]?.tools);
  });
});

describe("适用范围（ADR-0137 §1）", { timeout: 60_000 }, () => {
  it("非交互运行、外部 agent 会话、定时任务会话在开关打开时仍是直接工具", async () => {
    const nonInteractive = await setup({ handler: () => stop(), runtime: { interactive: false } });
    await (await open(nonInteractive)).submit({ text: "hi" });
    expect(toolNames(nonInteractive.requests[0])).toContain("grep");
    expect(toolNames(nonInteractive.requests[0])).not.toContain("execute");

    const env = await setup({ handler: () => stop() });
    const agent = await open(env, {
      client: { kind: "agent", name: "codex", deviceId: "device-1" },
    });
    await agent.submit({ text: "hi" });
    const scheduled = await open(env, {
      schedule: { taskId: "t1", scheduledAt: new Date().toISOString(), trigger: "manual" },
    });
    await scheduled.submit({ text: "hi" });
    const main = await open(env);
    await main.submit({ text: "hi" });
    const [agentReq, scheduledReq, mainReq] = env.requests;
    expect(agent.describeContext().request.tools).toEqual(agentReq?.tools);
    for (const req of [agentReq, scheduledReq]) {
      expect(toolNames(req)).toContain("grep");
      expect(toolNames(req)).not.toContain("execute");
    }
    expect(toolNames(mainReq)).toContain("execute");
    for (const s of [agent, scheduled])
      expect(s.durableEvents().some((e) => e.type === "session.code_mode")).toBe(false);
  });

  it("子代理：父会话打开 Code Mode 后，task 仍直接列出，子会话是直接工具", async () => {
    const env = await setup({
      handler: (req) => {
        if (toolNames(req).includes("finish"))
          return call("f1", "finish", { result: "child done" });
        if (!hasToolResult(req)) return call("t1", "task", { task: "inspect the repo" });
        return stop();
      },
      codeMode: true,
      runtime: { permissions: { autoApproveAsk: true } },
    });
    const session = await open(env);
    await session.submit({ text: "delegate" });
    const parent = env.requests[0];
    expect(toolNames(parent)).toEqual(expect.arrayContaining(["execute", "task"]));
    const child = env.requests.find((req) => toolNames(req).includes("finish"));
    expect(child).toBeDefined();
    expect(toolNames(child)).toContain("grep");
    expect(toolNames(child)).not.toContain("execute");
  });

  it("合奏成员：开关打开后成员会话仍是直接工具（指挥本轮切换后开出的成员）", async () => {
    const charter = { owns: "a.txt", handsOff: "others", doneWhen: "reported" };
    const env: Env = await setup({
      codeMode: false,
      runtime: { subagent: { background: true } },
      handler: async (req) => {
        const system = req.system.map((s) => s.text).join("\n");
        if (/persistent ensemble member/.test(system)) return stop("member done");
        if (!hasToolResult(req)) {
          // 指挥本 Turn 内打开开关：本 Turn 不受影响，之后开出的成员 Turn 读到的是「开」
          await env.config.updateSettings({ "experimental.codeMode": true });
          return [
            { type: "tool_call", toolCallId: "i1", name: "ensemble_init", input: { title: "T" } },
            {
              type: "tool_call",
              toolCallId: "a1",
              name: "ensemble_add_member",
              input: { name: "impl", charter },
            },
            {
              type: "tool_call",
              toolCallId: "p1",
              name: "ensemble_post",
              input: { text: "@impl go" },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        return stop();
      },
    });
    const maestro = await open(env, { permissionPreset: "bypass" });
    await maestro.submit({ text: "build", workMode: "ensemble" });
    await vi.waitFor(
      () => {
        expect(
          env.requests.some((req) =>
            req.system.some((s) => /persistent ensemble member/.test(s.text)),
          ),
        ).toBe(true);
      },
      { timeout: 20_000, interval: 50 },
    );
    const member = env.requests.find((req) =>
      req.system.some((s) => /persistent ensemble member/.test(s.text)),
    );
    expect(toolNames(member)).toContain("grep");
    expect(toolNames(member)).not.toContain("execute");
  });

  it("组曲：指挥会话的代码调用不到 edit；组曲线程仍是直接工具", async () => {
    let coordinatorTurn = 0;
    const env: Env = await setup({
      codeMode: false,
      runtime: { subagent: { background: true, maxConcurrent: 4 } },
      handler: async (req) => {
        const system = req.system.map((s) => s.text).join("\n");
        if (system.includes("working in a persistent thread of a Suite")) return stop("thread");
        if (!system.includes("persistent coordinator of a long-running Suite")) return stop();
        if (hasToolResult(req) && !JSON.stringify(req.messages).includes("tools?")) return stop();
        coordinatorTurn += 1;
        if (coordinatorTurn === 1) {
          await env.config.updateSettings({ "experimental.codeMode": true });
          return call("ts1", "thread_start", { title: "Inspect", task: "look around" });
        }
        return execute(
          "x1",
          "return [typeof tools.edit, typeof tools.write, typeof tools.thread_start].join(',')",
        );
      },
    });
    const suite = await env.runtime.createSuite({
      name: "S",
      workspaces: [env.ws],
      threadDefaults: { model: "fake/fake-1", preset: "general", isolated: false },
      model: "fake/fake-1",
      permissionPreset: "bypass",
    });
    const coordinator = await env.runtime.openSuite(suite.id);
    sessions.push(coordinator);
    await coordinator.submit({ text: "start" });
    await vi.waitFor(
      () => {
        expect(
          env.requests.some((req) =>
            req.system.some((s) => s.text.includes("working in a persistent thread of a Suite")),
          ),
        ).toBe(true);
      },
      { timeout: 20_000, interval: 50 },
    );
    const thread = env.requests.find((req) =>
      req.system.some((s) => s.text.includes("working in a persistent thread of a Suite")),
    );
    expect(toolNames(thread)).not.toContain("execute");

    await coordinator.submit({ text: "tools?" });
    const coordinatorCodeReq = env.requests.findLast(
      (req) =>
        req.system.some((s) => s.text.includes("persistent coordinator")) &&
        toolNames(req).includes("execute"),
    );
    expect(toolDescription(coordinatorCodeReq, "execute")).toContain("### thread_start");
    expect(toolDescription(coordinatorCodeReq, "execute")).not.toContain("### edit");
    const result = coordinator
      .durableEvents()
      .findLast((e) => e.type === "tool.completed" && e.payload.name === "execute");
    expect(result?.type === "tool.completed" ? result.payload.modelContent : "").toBe(
      "undefined,undefined,function",
    );
  });
});

describe("视图（ADR-0137 §7）", () => {
  it("嵌套行排在所属 execute 及其已有嵌套行之后，不被同轮其他调用隔开；等待确认的行带工具名", () => {
    const ev = (seq: number, type: string, payload: Record<string, unknown>) =>
      ({ type, seq, time: "t", sessionId: "s", turnId: "t1", payload }) as unknown as DurableEvent;
    const allow = { action: "allow", source: "rule" };
    const view = replaySessionView([
      ev(1, "turn.started", { turnIndex: 1 }),
      ev(2, "tool.started", {
        callId: "x",
        name: "execute",
        input: {},
        subjects: [],
        permission: allow,
      }),
      ev(3, "tool.started", {
        callId: "x-n1",
        parentCallId: "x",
        name: "grep",
        input: {},
        subjects: [],
        permission: allow,
      }),
      ev(4, "tool.started", {
        callId: "other",
        name: "todo_write",
        input: {},
        subjects: [],
        permission: allow,
      }),
      ev(5, "permission.requested", {
        requestId: "r",
        callId: "x-n2",
        parentCallId: "x",
        name: "edit",
        subjects: [{ kind: "edit", target: "a.txt" }],
        reason: "r",
        options: ["allow_once", "deny"],
      }),
    ]);
    const tools = view.entries.flatMap((e) =>
      e.kind === "tool" ? [[e.callId, e.name, e.parentCallId]] : [],
    );
    expect(tools).toEqual([
      ["x", "execute", undefined],
      ["x-n1", "grep", "x"],
      ["x-n2", "edit", "x"],
      ["other", "todo_write", undefined],
    ]);
    expect(view.pendingPermission?.toolName).toBe("edit");
  });
});

describe("代码目录（ADR-0137 §3）", () => {
  const tool = (name: string, traits: Partial<ToolDefinition["traits"]> = {}): ToolDefinition => ({
    name,
    description: `${name} tool`,
    inputSchema: { type: "object" },
    traits: { mutates: false, concurrencySafe: true, ...traits },
    permissionSubjects: () => [],
    execute: () => Promise.resolve({ status: "ok", modelContent: "" }),
  });

  it("只取本会话工具池且对当前模型可见的工具；needsUser、spawnsSubagent、pinResult、codeCallable:false 排除", () => {
    const pool = createToolRegistry();
    for (const t of [
      tool("grep"),
      tool("edit", { editTool: "edit" }),
      tool("apply_patch", { editTool: "apply_patch" }),
      tool("ask_user", { needsUser: true }),
      tool("task", { spawnsSubagent: true }),
      tool("todo_write", { pinResult: true }),
      tool("history_read", { codeCallable: false }),
    ])
      pool.register(t);
    expect(codeCatalog(pool, "edit").map((t) => t.name)).toEqual(["grep", "edit"]);
    expect(codeCatalog(pool, "apply_patch").map((t) => t.name)).toEqual(["grep", "apply_patch"]);
  });

  it("真实 apply_patch：直接规格保留原 schema，两个工具族的代码目录正确筛选", () => {
    const pool = createBuiltinRegistry();
    const invoker = {
      invoke: () => {
        throw new Error("catalog test does not execute tools");
      },
    };
    const patchModel = createCodeModeTools(pool, { invoker, editTool: () => "apply_patch" });
    const editModel = createCodeModeTools(pool, { invoker, editTool: () => "edit" });
    const plainSpec = pool.specs("apply_patch").find((spec) => spec.name === "apply_patch");
    expect(plainSpec?.inputSchema).toMatchObject({ required: ["input"] });
    const editCatalog = editModel.catalog().map((tool) => tool.name);
    expect(editCatalog).toEqual(expect.arrayContaining(["edit", "write"]));
    expect(editCatalog).not.toContain("apply_patch");
    expect(editModel.model.specs("edit").map((spec) => spec.name)).not.toContain("apply_patch");
    expect(patchModel.catalog().map((tool) => tool.name)).not.toContain("apply_patch");
    expect(patchModel.model.specs("apply_patch")).toContainEqual(plainSpec);
  });

  it("主会话：目录内的工具只出现在 execute 的说明里，目录外的工具照旧直接列出", async () => {
    const env = await setup({ handler: () => stop() });
    await (await open(env)).submit({ text: "hi" });
    const req = env.requests[0];
    const names = toolNames(req);
    expect(names[0]).toBe("execute");
    for (const direct of ["ask_user", "todo_write", "note_write", "history_read", "update_goal"])
      if (names.includes(direct))
        expect(toolDescription(req, "execute")).not.toContain(`### ${direct}\n`);
    expect(names).toEqual(expect.arrayContaining(["ask_user", "todo_write", "note_write"]));
    for (const hidden of ["read", "grep", "glob", "edit", "write", "shell", "web_fetch"]) {
      expect(names).not.toContain(hidden);
      expect(toolDescription(req, "execute")).toContain(`### ${hidden}\n`);
    }
    expect(toolDescription(req, "execute")).not.toContain("### apply_patch\n");
  });

  it.each([false, true])("主会话的 apply_patch 模型请求（Code Mode：%s）", async (codeMode) => {
    const env = await setup({ codeMode, editTool: "apply_patch", handler: () => stop() });
    await (await open(env)).submit({ text: "hi" });
    const req = env.requests[0];
    const names = toolNames(req);
    expect(names).toContain("apply_patch");
    expect(names.includes("execute")).toBe(codeMode);
    expect(names).not.toContain("edit");
    expect(names).not.toContain("write");
    expect(toolDescription(req, "execute")).not.toContain("apply_patch");
    for (const name of ["read", "shell"]) {
      expect(names.includes(name)).toBe(!codeMode);
      expect(toolDescription(req, "execute").includes("### " + name + "\n")).toBe(codeMode);
    }
  });
});

describe("顶层 apply_patch", { timeout: 30_000 }, () => {
  const addPatch = (lines: string[]) =>
    [
      "*** Begin Patch",
      "*** Add File: a.txt",
      ...lines.map((line) => "+" + line),
      "*** End Patch",
    ].join("\n");
  const updatePatch = [
    "*** Begin Patch",
    "*** Update File: a.txt",
    "@@",
    "-one",
    "+two",
    "*** End Patch",
  ].join("\n");
  const readCode = 'return (await tools.read({ path: "a.txt" })).content;';
  const allow = { permissions: { autoApproveAsk: true } };

  it("补丁原文里的反引号、插值、字面换行转义和行尾反斜杠逐字符保留", async () => {
    const lines = ["`backticks`", "${config.name}", "literal \\n", "trailing \\"];
    const env = await setup({
      editTool: "apply_patch",
      handler: (_, index) =>
        index === 0 ? call("p", "apply_patch", { input: addPatch(lines) }) : stop(),
      runtime: allow,
    });
    const session = await open(env);
    await session.submit({ text: "add text" });
    expect(
      session.durableEvents().find((event) => event.type === "tool.completed")?.payload,
    ).toMatchObject({
      name: "apply_patch",
      status: "ok",
    });
    expect(readFileSync(path.join(env.ws, "a.txt"), "utf8")).toBe(lines.join("\n") + "\n");
  });

  it.each([false, true])("代码内 read 后顶层 patch（外部修改：%s）", async (changed) => {
    const env = await setup({
      editTool: "apply_patch",
      handler: (_, index) => {
        if (index === 0) return execute("read", readCode);
        if (index !== 1) return stop();
        if (changed) writeFileSync(file, "changed externally\n");
        return call("p", "apply_patch", { input: updatePatch });
      },
      runtime: allow,
    });
    const file = path.join(env.ws, "a.txt");
    writeFileSync(file, "one\n");
    const session = await open(env);
    await session.submit({ text: "update text" });
    const events = session.durableEvents();
    expect(
      events.find((event) => event.type === "tool.completed" && event.payload.name === "read")
        ?.payload,
    ).toMatchObject({
      status: "ok",
      parentCallId: executeCallId(events),
    });
    expect(
      events.find(
        (event) => event.type === "tool.completed" && event.payload.name === "apply_patch",
      )?.payload,
    ).toMatchObject(
      changed ? { status: "error", error: { code: "stale_file" } } : { status: "ok" },
    );
    expect(readFileSync(file, "utf8")).toBe(changed ? "changed externally\n" : "two\n");
  });

  it.each([false, true])(
    "同一消息先结算 apply_patch，再由 execute 读文件（补丁失败：%s）",
    async (fail) => {
      const env = await setup({
        editTool: "apply_patch",
        handler: (_, index) =>
          index === 0
            ? [
                {
                  type: "tool_call",
                  toolCallId: "p",
                  name: "apply_patch",
                  input: { input: addPatch(["new content"]) },
                },
                ...execute("read", readCode),
              ]
            : stop(),
        runtime: allow,
      });
      const file = path.join(env.ws, "a.txt");
      if (fail) writeFileSync(file, "existing content\n");
      const session = await open(env);
      await session.submit({ text: "add and read text" });
      const events = session.durableEvents();
      const completed = events.filter((event) => event.type === "tool.completed");
      expect(completed.map((event) => event.payload.name)).toEqual([
        "apply_patch",
        "read",
        "execute",
      ]);
      const [patch, , code] = completed;
      expect(patch?.payload).toMatchObject(
        fail ? { status: "error", error: { code: "file_exists" } } : { status: "ok" },
      );
      const started = events.find(
        (event) => event.type === "tool.started" && event.payload.name === "execute",
      );
      expect(patch?.seq).toBeLessThan(started?.seq ?? 0);
      expect(readFileSync(file, "utf8")).toBe(fail ? "existing content\n" : "new content\n");
      const results = env.requests[1]?.messages.filter((message) => message.role === "tool");
      expect(results).toMatchObject([
        {
          name: "apply_patch",
          callId: patch?.payload.callId,
          isError: fail,
          content: patch?.payload.modelContent,
        },
        {
          name: "execute",
          callId: code?.payload.callId,
          isError: false,
          content: expect.stringContaining(fail ? "existing content" : "new content"),
        },
      ]);
    },
  );

  it("权限请求没有 parentCallId，拒绝结果回传给模型", async () => {
    const env = await setup({
      editTool: "apply_patch",
      handler: (_, index) =>
        index === 0 ? call("p", "apply_patch", { input: addPatch(["new content"]) }) : stop(),
    });
    const session = await open(env);
    session.subscribe((event) => {
      if (event.type === "permission.requested")
        void session.respondPermission(event.payload.requestId, { decision: "deny" });
    });
    await session.submit({ text: "request a patch" });
    const events = session.durableEvents();
    const requested = events.filter((event) => event.type === "permission.requested");
    expect(requested).toHaveLength(1);
    expect(requested[0]?.payload).not.toHaveProperty("parentCallId");
    const result = events.find((event) => event.type === "tool.completed")?.payload;
    expect(result).toMatchObject({
      name: "apply_patch",
      callId: requested[0]?.payload.callId,
      status: "denied",
      error: { code: "permission_denied" },
    });
    expect(env.requests[1]?.messages.filter((message) => message.role === "tool")).toMatchObject([
      {
        name: "apply_patch",
        callId: result?.callId,
        isError: true,
        content: expect.stringContaining("权限拒绝"),
      },
    ]);
    expect(existsSync(path.join(env.ws, "a.txt"))).toBe(false);
  });

  it("回退与本轮改动仅计入顶层补丁，execute 不重复计入", async () => {
    const env = await setup({
      editTool: "apply_patch",
      handler: (_, index) => {
        if (index === 0) return execute("read", readCode);
        return index === 1 ? call("p", "apply_patch", { input: updatePatch }) : stop();
      },
      runtime: allow,
    });
    const file = path.join(env.ws, "a.txt");
    writeFileSync(file, "one\n");
    const session = await open(env);
    await session.submit({ text: "update text and track changes" });
    const events = session.durableEvents();
    const user = events.find((event) => event.type === "message.user");
    if (user === undefined) throw new Error("missing user message");
    expect(await session.turnChanges()).toMatchObject([
      {
        seq: user.seq,
        files: [{ path: file, status: "modified", added: 1, removed: 1 }],
        untrackedCalls: 0,
        untrackedByKind: [],
      },
    ]);
    expect(await session.rewindTargets()).toMatchObject([
      { seq: user.seq, files: [{ path: file, action: "restore" }], untrackedCalls: 0 },
    ]);
    const patch = events.find(
      (event) => event.type === "tool.started" && event.payload.name === "apply_patch",
    );
    if (patch?.type !== "tool.started") throw new Error("missing apply_patch tool.started");
    expect(
      events
        .filter((event) => event.type === "checkpoint.file")
        .map((event) => [event.payload.callId, event.payload.phase]),
    ).toEqual([
      [patch.payload.callId, "before"],
      [patch.payload.callId, "after"],
    ]);
    expect(await session.rewind(user.seq, "both")).toMatchObject([
      { path: file, result: "restored" },
    ]);
    expect(readFileSync(file, "utf8")).toBe("one\n");
  });

  it("代码调用 tools.apply_patch 抛 TypeError，以 code_error 结算且文件不变", async () => {
    const input = JSON.stringify({ input: addPatch(["new content"]) });
    const env = await setup({
      editTool: "apply_patch",
      handler: (_, index) =>
        index === 0 ? execute("p", "return await tools.apply_patch(" + input + ");") : stop(),
      runtime: allow,
    });
    const session = await open(env);
    await session.submit({ text: "try applying a patch from code" });
    const completed = session.durableEvents().filter((event) => event.type === "tool.completed");
    expect(completed.find((event) => event.payload.name === "execute")?.payload).toMatchObject({
      status: "error",
      error: { code: "code_error", message: expect.stringContaining("TypeError") },
      output: { calls: 0 },
    });
    expect(completed.map((event) => event.payload.name)).toEqual(["execute"]);
    expect(existsSync(path.join(env.ws, "a.txt"))).toBe(false);
  });
});

describe("嵌套调用（ADR-0137 §4、§6）", { timeout: 30_000 }, () => {
  const CODE = [
    'const g = await tools.grep({ pattern: "hello" });',
    'const e = await tools.edit({ path: "a.txt", old: "hello", new: "bye" });',
    'return { grep: g.status, hasMatch: g.content.includes("a.txt"), edit: e.status };',
  ].join("\n");

  async function runGrepThenEdit() {
    const env = await setup({
      handler: (req) => (hasToolResult(req) ? stop() : execute("x1", CODE)),
    });
    writeFileSync(path.join(env.ws, "a.txt"), "hello world\n");
    const session = await open(env);
    const requested: string[] = [];
    session.subscribe((event: RuntimeEvent) => {
      if (event.type !== "permission.requested") return;
      requested.push(event.payload.callId);
      void session.respondPermission(event.payload.requestId, { decision: "deny" });
    });
    await session.submit({ text: "change hello" });
    return { env, session, requested };
  }

  it("先 grep 再 edit：两次调用都带 parentCallId，edit 按规则弹确认，拒绝后代码拿到 status", async () => {
    const { env, session, requested } = await runGrepThenEdit();
    const events = session.durableEvents();
    const exec = executeCallId(events);
    expect(toolTrace(events)).toEqual([
      `started execute ${exec} parent=-`,
      `started grep ${exec}-n1 parent=${exec}`,
      `completed grep ${exec}-n1 ok parent=${exec}`,
      `requested edit ${exec}-n2 parent=${exec}`,
      `resolved ${exec}-n2 deny`,
      `completed edit ${exec}-n2 denied parent=${exec}`,
      `completed execute ${exec} ok parent=-`,
    ]);
    expect(requested).toEqual([`${exec}-n2`]);
    const completed = events.findLast((e) => e.type === "tool.completed");
    expect(completed?.type === "tool.completed" ? completed.payload.modelContent : "").toBe(
      '{"grep":"ok","hasMatch":true,"edit":"denied"}',
    );
    expect(readFileSync(path.join(env.ws, "a.txt"), "utf8")).toBe("hello world\n");

    // 视图：嵌套行归到 execute 之下，各一行不重复
    const view = replaySessionView(events);
    const tools = view.entries.filter((e) => e.kind === "tool");
    expect(tools.map((t) => [t.name, t.parentCallId])).toEqual([
      ["execute", undefined],
      ["grep", exec],
      ["edit", exec],
    ]);
  });

  it("上下文：请求里只有 execute 的调用与结果；Anthropic 与 OpenAI 消息格式的邻接约束都成立", async () => {
    const { env, session } = await runGrepThenEdit();
    const exec = executeCallId(session.durableEvents());
    const after = env.requests[1];
    if (after === undefined) throw new Error("missing follow-up request");
    const calls = after.messages.flatMap((m) =>
      m.role === "assistant" ? (m.toolCalls ?? []).map((c) => c.name) : [],
    );
    const results = after.messages.flatMap((m) => (m.role === "tool" ? [m.callId] : []));
    expect(calls).toEqual(["execute"]);
    expect(results).toEqual([exec]);
    expect(JSON.stringify(after.messages)).not.toContain(`${exec}-n1`);

    // Anthropic Messages：tool_use 之后紧跟的 user 消息给出全部 tool_result，且没有孤立结果
    const anthropicBody = await captureWire("anthropic", after);
    const aMessages = anthropicBody.messages as {
      role: string;
      content: string | { type: string; id?: string; tool_use_id?: string }[];
    }[];
    aMessages.forEach((m, i) => {
      const blocks = typeof m.content === "string" ? [] : m.content;
      const uses = blocks.filter((b) => b.type === "tool_use").map((b) => b.id);
      const resultsHere = blocks.filter((b) => b.type === "tool_result").map((b) => b.tool_use_id);
      if (resultsHere.length > 0) {
        const prev = aMessages[i - 1];
        const prevUses =
          prev === undefined || typeof prev.content === "string"
            ? []
            : prev.content.filter((b) => b.type === "tool_use").map((b) => b.id);
        expect(prev?.role).toBe("assistant");
        for (const id of resultsHere) expect(prevUses).toContain(id);
      }
      if (uses.length > 0) {
        const next = aMessages[i + 1];
        expect(next?.role).toBe("user");
        const nextResults =
          next === undefined || typeof next.content === "string"
            ? []
            : next.content.filter((b) => b.type === "tool_result").map((b) => b.tool_use_id);
        expect(nextResults.sort()).toEqual([...uses].sort());
      }
    });
    expect(
      aMessages.flatMap((m) =>
        typeof m.content === "string"
          ? []
          : m.content.filter((b) => b.type === "tool_use").map(() => m.role),
      ),
    ).toEqual(["assistant"]);

    // OpenAI Chat Completions：assistant.tool_calls 之后紧跟对应的 tool 消息，tool 消息不孤立
    const openaiBody = await captureWire("openai", after);
    const oMessages = openaiBody.messages as {
      role: string;
      tool_calls?: { id: string; function: { name: string } }[];
      tool_call_id?: string;
    }[];
    oMessages.forEach((m, i) => {
      if (m.role === "tool") {
        let j = i - 1;
        while (oMessages[j]?.role === "tool") j--;
        const owner = oMessages[j];
        expect(owner?.role).toBe("assistant");
        expect((owner?.tool_calls ?? []).map((c) => c.id)).toContain(m.tool_call_id);
      }
      if (m.tool_calls !== undefined && m.tool_calls.length > 0) {
        const following = oMessages.slice(i + 1, i + 1 + m.tool_calls.length);
        expect(following.map((f) => f.role)).toEqual(m.tool_calls.map(() => "tool"));
        expect(following.map((f) => f.tool_call_id).sort()).toEqual(
          m.tool_calls.map((c) => c.id).sort(),
        );
      }
    });
    expect(oMessages.flatMap((m) => (m.tool_calls ?? []).map((c) => c.function.name))).toEqual([
      "execute",
    ]);
  });
});

async function captureWire(
  kind: "anthropic" | "openai",
  request: ModelRequest,
): Promise<Record<string, unknown>> {
  const capture: { body?: Record<string, unknown> } = {};
  const respond = (events: object[], tail: string) => {
    return async (_input: unknown, init?: RequestInit): Promise<Response> => {
      capture.body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const payload = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + tail;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode(payload));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
  };
  const env = (name: string) => (name === "TEST_KEY" ? "sk-test" : undefined);
  const provider =
    kind === "anthropic"
      ? createAnthropicProvider(
          {
            id: "claude",
            type: "anthropic",
            baseURL: "https://api.test/v1",
            apiKeyEnv: "TEST_KEY",
            models: { "claude-x": {} },
          },
          env,
          respond(
            [
              {
                type: "message_start",
                message: { id: "m", model: "claude-x", usage: { input_tokens: 1 } },
              },
              {
                type: "message_delta",
                delta: { stop_reason: "end_turn" },
                usage: { output_tokens: 1 },
              },
              { type: "message_stop" },
            ],
            "",
          ),
        )
      : createOpenAICompatibleProvider(
          {
            id: "oai",
            type: "openai-compatible",
            baseURL: "https://api.test/v1",
            apiKeyEnv: "TEST_KEY",
            models: { "gpt-x": {} },
          },
          env,
          respond(
            [
              {
                id: "c1",
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }],
              },
              {
                id: "c1",
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                usage: { prompt_tokens: 1, completion_tokens: 1 },
              },
            ],
            "data: [DONE]\n\n",
          ),
        );
  const model = kind === "anthropic" ? "claude-x" : "gpt-x";
  for await (const _ of provider.stream({ ...request, model }, new AbortController().signal)) {
    // 消费流
  }
  if (capture.body === undefined) throw new Error("no request body captured");
  return capture.body;
}

describe("并发（ADR-0137 §4）", { timeout: 30_000 }, () => {
  function fakeTool(name: string, concurrencySafe: boolean): ToolDefinition {
    return {
      name,
      description: name,
      inputSchema: { type: "object" },
      traits: { mutates: !concurrencySafe, concurrencySafe },
      permissionSubjects: () => [],
      execute: () => Promise.resolve({ status: "ok", modelContent: "" }),
    };
  }

  it.each([false, true])("mcp_call 独占执行（从空池恢复：%s）", async (recover) => {
    let ready = !recover;
    const target: ToolDefinition = {
      ...fakeTool("mcp__fake__work", false),
      async execute() {
        // 给同一批工具消息留出进入执行管线的时间。
        // eslint-disable-next-line no-restricted-syntax
        await new Promise((resolve) => setTimeout(resolve, 150));
        return { status: "ok", modelContent: "worked" };
      },
    };
    const recoverTools = vi.fn(async () => {
      ready = true;
      return { add: [target], remove: [] };
    });
    const env = await setup({
      handler: (req) =>
        hasToolResult(req)
          ? stop()
          : execute(
              "proxy",
              'const call = () => tools.mcp_call({ tool: "mcp__fake__work" });' +
                'return await Promise.all([call(), call(), tools.read({ path: "a.txt" })]);',
            ),
      runtime: {
        mcpToolSearch: "always",
        mcp: {
          probe: async () => ({ ok: true, durationMs: 0, tools: [] }),
          open: async () => ({
            startup: async () => undefined,
            tools: () => (recover ? [] : [target]),
            status: () => [
              {
                name: "fake",
                state: ready ? "ready" : "failed",
                restarts: 0,
                toolCount: ready ? 1 : 0,
              },
            ],
            recoverTools,
            applyPendingTools: () => ({ add: [], remove: [] }),
            reconcile: async () => undefined,
            close: async () => undefined,
          }),
        },
      },
    });
    writeFileSync(path.join(env.ws, "a.txt"), "hello");
    const session = await open(env, { permissionPreset: "bypass" });
    await session.submit({ text: "run the batch" });
    const calls = session.durableEvents().flatMap((event) => {
      if (event.type === "tool.started" && event.payload.parentCallId !== undefined)
        return ["start " + (event.payload.target?.name ?? event.payload.name)];
      if (event.type === "tool.completed" && event.payload.parentCallId !== undefined)
        return ["end " + event.payload.name + " " + event.payload.status];
      return [];
    });
    expect(calls).toEqual([
      "start mcp__fake__work",
      "end mcp_call ok",
      "start mcp__fake__work",
      "end mcp_call ok",
      "start read",
      "end read ok",
    ]);
    expect(recoverTools).toHaveBeenCalledTimes(recover ? 1 : 0);
  });

  it("mcp_search 保持可并发", () => {
    const { searchTool } = createMcpOnDemandTools([]);
    expect(searchTool.traits.concurrencySafe).toBe(true);
  });

  it("两个 concurrencySafe 调用重叠执行；非并发安全调用独占执行", async () => {
    const timeline: string[] = [];
    let active = 0;
    let maxSafeOverlap = 0;
    const invoker: CodeToolInvoker = {
      async invoke(c) {
        active += 1;
        if (c.name === "safe") maxSafeOverlap = Math.max(maxSafeOverlap, active);
        timeline.push(`start ${c.name} active=${active}`);
        // 测试替身延时：让调用持续一段时间，才能观察到是否重叠执行
        // eslint-disable-next-line no-restricted-syntax
        await new Promise((resolve) => setTimeout(resolve, 150));
        timeline.push(`end ${c.name}`);
        active -= 1;
        return { status: "ok", content: c.name };
      },
    };
    const tool = createExecuteTool({
      catalog: [fakeTool("safe", true), fakeTool("exclusive", false)],
      invoker,
    });
    const ctx = {
      callId: "x",
      signal: new AbortController().signal,
      progress: () => undefined,
    } as unknown as ToolContext;
    const result = await tool.execute(
      {
        code: [
          "await Promise.all([tools.safe({}), tools.safe({})]);",
          "await Promise.all([tools.exclusive({}), tools.safe({}), tools.exclusive({})]);",
          "return 'ok';",
        ].join("\n"),
      },
      ctx,
    );
    expect(result).toMatchObject({ status: "ok", modelContent: "ok", output: { calls: 5 } });
    expect(maxSafeOverlap).toBe(2);
    // 第二组按到达顺序：独占、并发安全、独占——每个都在前一个结束后才开始
    expect(timeline.slice(4)).toEqual([
      "start exclusive active=1",
      "end exclusive",
      "start safe active=1",
      "end safe",
      "start exclusive active=1",
      "end exclusive",
    ]);
  });
});

describe("中断（ADR-0137 §4、§5）", { timeout: 30_000 }, () => {
  it("死循环 while (true) {} 能被 Turn 中断停下，execute 恰好一个 tool.completed", async () => {
    const env = await setup({
      handler: (req) => (hasToolResult(req) ? stop() : execute("x1", "while (true) {}")),
    });
    const session = await open(env);
    session.subscribe((event: RuntimeEvent) => {
      if (event.type === "tool.started" && event.payload.name === "execute")
        setTimeout(() => session.interrupt(), 200);
    });
    await session.submit({ text: "spin" });
    const events = session.durableEvents();
    const exec = executeCallId(events);
    expect(toolTrace(events)).toEqual([
      `started execute ${exec} parent=-`,
      `completed execute ${exec} cancelled parent=-`,
    ]);
    expect(events.findLast((e) => e.type === "turn.completed")?.payload).toMatchObject({
      reason: "aborted",
    });
  });

  it("中断时正在执行的嵌套调用与 execute 各自恰好一个 tool.completed，嵌套先结算", async () => {
    const server = createServer(() => {
      // 永不应答
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const env = await setup({
      handler: (req) =>
        hasToolResult(req)
          ? stop()
          : execute(
              "x1",
              `const r = await tools.web_fetch({ url: "http://127.0.0.1:${port}/slow" }); return r.status;`,
            ),
      runtime: { permissions: { autoApproveAsk: true } },
    });
    const session = await open(env);
    session.subscribe((event: RuntimeEvent) => {
      if (event.type === "tool.started" && event.payload.parentCallId !== undefined)
        setTimeout(() => session.interrupt(), 200);
    });
    await session.submit({ text: "fetch" });
    const events = session.durableEvents();
    const exec = executeCallId(events);
    const trace = toolTrace(events).filter((line) => !line.startsWith("re"));
    expect(trace).toEqual([
      `started execute ${exec} parent=-`,
      `started web_fetch ${exec}-n1 parent=${exec}`,
      `completed web_fetch ${exec}-n1 cancelled parent=${exec}`,
      `completed execute ${exec} cancelled parent=-`,
    ]);
    expect(session.state().unsettledCalls.size).toBe(0);
  });
});

describe("execute 调用摘要与错误码", { timeout: 30_000 }, () => {
  const heading = "[嵌套调用摘要]";
  const proxyTarget: ToolDefinition = {
    name: "mcp__fake__write",
    description: "write in the mock MCP server",
    inputSchema: {
      type: "object",
      properties: {
        label: { type: "string" },
        defaulted: { type: "string", default: "host-default" },
      },
      required: ["label"],
    },
    traits: { mutates: true, concurrencySafe: false },
    permissionSubjects: () => [],
    execute: async () => ({ status: "ok", modelContent: "written" }),
  };
  const historyResult = (req: ModelRequest | undefined) =>
    req?.messages.findLast((message) => message.role === "tool")?.content ?? "";

  it.each([false, true])("下一轮历史保留已写入状态（中断：%s）", async (interrupt) => {
    const blocker: ToolDefinition = {
      name: "mcp__fake__wait",
      description: "wait until interrupted",
      inputSchema: { type: "object" },
      traits: { mutates: false, concurrencySafe: false },
      permissionSubjects: () => [],
      execute: async () => {
        session.interrupt();
        return { status: "ok", modelContent: "done" };
      },
    };
    const env = await setup({
      handler: (_req, index) =>
        index === 0
          ? execute(
              "write-then-fail",
              'await tools.write({ path: "created.txt", content: "written" });' +
                (interrupt ? "await tools.mcp__fake__wait({});" : 'throw Error("after write");'),
            )
          : stop(),
      runtime: { mcp: staticMcp([blocker]) },
    });
    const session = await open(env, { permissionPreset: "bypass" });
    expect(await session.submit({ text: "start" })).toBe(interrupt ? "aborted" : "done");
    expect(readFileSync(path.join(env.ws, "created.txt"), "utf8")).toBe("written");
    await session.submit({ text: "inspect the previous result" });
    const text = historyResult(env.requests.at(-1));
    expect(text).toContain(heading);
    expect(text).toContain("write path=created.txt content=written — ok");
    if (interrupt) expect(text).toContain("mcp__fake__wait {} — cancelled");
    else expect(text).toContain("after write");
  });

  it.each([
    [
      "只读",
      'await tools.glob({ pattern: "*.txt" }); throw Error("oops");',
      "另有 1 次只读调用成功",
    ],
    ["语法错误", "const =", ""],
    ["成功", 'await tools.glob({ pattern: "*.txt" }); return "fine";', ""],
  ])("只读计数与无摘要分支（%s）", async (_label, code, summary) => {
    const env = await setup({
      handler: (_req, index) => (index === 0 ? execute("code", code) : stop()),
    });
    await (await open(env)).submit({ text: "start" });
    const text = historyResult(env.requests[1]);
    expect(text.includes(heading)).toBe(summary !== "");
    if (summary !== "") expect(text.split(heading)[1]?.trim()).toBe(summary);
  });

  it("代码收到拒绝、无效输入和未知目标的错误码，目录外名字仍抛 TypeError", async () => {
    const env = await setup({
      handler: (_req, index) =>
        index === 0
          ? execute(
              "codes",
              [
                'const missing = await tools.mcp_call({ tool: "mcp__fake__missing" });',
                "const invalid = await tools.read({});",
                'const denied = await tools.write({ path: "denied.txt", content: "text" });',
                "let thrown; try { await tools.不存在的名字({}); } catch (e) { thrown = e.name; }",
                "return [missing.error?.code, invalid.error?.code, denied.error?.code, thrown];",
              ].join("\n"),
            )
          : stop(),
      runtime: { mcp: staticMcp([proxyTarget]), mcpToolSearch: "always" },
    });
    const session = await open(env);
    session.subscribe((event) => {
      if (event.type === "permission.requested")
        void session.respondPermission(event.payload.requestId, { decision: "deny" });
    });
    await session.submit({ text: "start" });
    expect(historyResult(env.requests[1])).toBe(
      '["unknown_tool","invalid_input","permission_denied","TypeError"]',
    );
  });

  it("长结果落盘，模型仍收到完整摘要，代理按目标与原始目标参数汇报", async () => {
    const reader = {
      ...proxyTarget,
      name: "mcp__fake__read",
      traits: { ...proxyTarget.traits, mutates: false },
    };
    const env = await setup({
      handler: (_req, index) =>
        index === 0
          ? execute(
              "long",
              [
                'await tools.mcp_call({ tool: "mcp__fake__write", arguments: { label: "write" } });',
                'await tools.mcp_call({ tool: "mcp__fake__read", arguments: { label: "read" } });',
                'await tools.mcp_call({ tool: "mcp__fake__write", arguments: { label: 5 } });',
                'await tools.mcp_call({ tool: "mcp__fake__missing" });',
                'console.log("x".repeat(50_000)); throw Error("after log");',
              ].join("\n"),
            )
          : stop(),
      runtime: { mcp: staticMcp([proxyTarget, reader]), mcpToolSearch: "always" },
    });
    const session = await open(env, { permissionPreset: "bypass" });
    await session.submit({ text: "start" });
    const summary = [
      heading,
      "- mcp__fake__write label=write — ok",
      "- mcp__fake__write label=5 — error (invalid_input)",
      "- mcp_call tool=mcp__fake__missing — error (unknown_tool)",
      "另有 1 次只读调用成功",
    ].join("\n");
    expect(historyResult(env.requests[1])).toContain(summary);
    const completed = session.durableEvents().findLast((event) => event.type === "tool.completed");
    expect(completed?.payload).toMatchObject({
      name: "execute",
      output: { calls: 4 },
      truncated: true,
    });
    if (completed?.payload.spillPath === undefined) throw new Error("missing spill file");
    expect(readFileSync(completed.payload.spillPath, "utf8")).toContain(summary);
  });

  it("调度器排队时取消写未执行，已经开始的调用写 cancelled", async () => {
    const controller = new AbortController();
    const invoke = vi.fn<CodeToolInvoker["invoke"]>(async () => {
      controller.abort();
      return { status: "cancelled", content: "interrupted", started: true };
    });
    const tool = createExecuteTool({
      catalog: [proxyTarget],
      invoker: { invoke },
      async run({ onCall }) {
        await Promise.all([
          onCall(proxyTarget.name, { label: "running" }),
          onCall(proxyTarget.name, { label: "queued" }),
        ]);
        return { kind: "aborted" };
      },
    });
    const result = await tool.execute({ code: "" }, {
      callId: "x",
      signal: controller.signal,
      progress: () => undefined,
    } as unknown as ToolContext);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(result.modelContent).toContain(
      [
        heading,
        "- mcp__fake__write label=running — cancelled",
        "- mcp__fake__write label=queued — 未执行",
      ].join("\n"),
    );
  });

  it("QuickJS 堆超限后仍汇报已经完成的状态变更", async () => {
    const tool = createExecuteTool({
      catalog: [proxyTarget],
      invoker: { invoke: async () => ({ status: "ok", content: "written" }) },
      memoryLimitBytes: 8 * 1024 * 1024,
    });
    const result = await tool.execute(
      {
        code: 'await tools.mcp__fake__write({ label: "first" }); const a = []; while (true) a.push("x".repeat(1024));',
      },
      {
        callId: "x",
        signal: new AbortController().signal,
        progress: () => undefined,
      } as unknown as ToolContext,
    );
    expect(result).toMatchObject({
      status: "error",
      error: { code: "tool_failed" },
      output: { calls: 1 },
    });
    expect(result.modelContent).toContain("运行环境内存超出上限");
    expect(result.modelContent).toContain("- mcp__fake__write label=first — ok");
  });

  it.each([2, 100])("大批调用先保留失败，再保留最近的成功变更（%s 个失败）", async (failures) => {
    const tool = createExecuteTool({
      catalog: [proxyTarget],
      invoker: {
        async invoke({ input }) {
          return (input as { label: string }).label.startsWith("fail")
            ? { status: "error", content: "failed", error: { code: "fake_failure" } }
            : { status: "ok", content: "written" };
        },
      },
      async run({ onCall }) {
        for (let index = 0; index < 100 + failures; index++) {
          const prefix = index < 100 ? "write" : "fail";
          await onCall(proxyTarget.name, { label: `${prefix}-${index} ${"x".repeat(80)}` });
        }
        return { kind: "error", failure: "crashed", message: "mock worker exit" };
      },
    });
    const result = await tool.execute({ code: "" }, {
      callId: "x",
      signal: new AbortController().signal,
      progress: () => undefined,
    } as unknown as ToolContext);
    expect(result).toMatchObject({
      status: "error",
      error: { code: "tool_failed" },
      output: { calls: 100 + failures },
    });
    const summary = result.modelContent.slice(result.modelContent.indexOf(heading));
    expect(summary.length).toBeLessThanOrEqual(4_000);
    expect(summary).not.toContain("label=write-0 ");
    const indices = [...summary.matchAll(/label=(?:write|fail)-([0-9]+)/g)].map((match) =>
      Number(match[1]),
    );
    expect(indices).toEqual([...indices].sort((a, b) => a - b));
    const changedShown = indices.filter((index) => index < 100).length;
    const failuresShown = indices.length - changedShown;
    expect(summary).toContain(
      `省略 ${100 - changedShown} 次成功状态变更、${failures - failuresShown} 次未成功调用`,
    );
    expect(summary).toContain("label=fail-100 ");
    if (failures === 2) {
      expect(failuresShown).toBe(2);
      expect(summary).toContain("label=write-99 ");
    } else {
      expect(failuresShown).toBeLessThan(failures);
      expect(changedShown).toBe(0);
    }
  });

  function staticMcp(tools: ToolDefinition[]): NonNullable<RuntimeOptions["mcp"]> {
    return {
      probe: async () => ({ ok: true, durationMs: 0, tools: [] }),
      open: async () => ({
        startup: async () => undefined,
        tools: () => tools,
        status: () => [],
        applyPendingTools: () => ({ add: [], remove: [] }),
        reconcile: async () => undefined,
        close: async () => undefined,
      }),
    };
  }
});

describe("回退与关闭后的历史（ADR-0137 §6）", { timeout: 30_000 }, () => {
  it("回退到含嵌套 edit 的 Turn 之前，文件按检查点恢复", async () => {
    const env = await setup({
      handler: (req) =>
        hasToolResult(req)
          ? stop()
          : execute(
              "x1",
              [
                'await tools.read({ path: "a.txt" });',
                'const r = await tools.edit({ path: "a.txt", old: "one", new: "two" });',
                "return r.status;",
              ].join("\n"),
            ),
      runtime: { permissions: { autoApproveAsk: true } },
    });
    const file = path.join(env.ws, "a.txt");
    writeFileSync(file, "one\n");
    const session = await open(env);
    await session.submit({ text: "edit it" });
    expect(readFileSync(file, "utf8")).toBe("two\n");
    const events = session.durableEvents();
    const exec = executeCallId(events);
    const checkpoints = events.filter((e) => e.type === "checkpoint.file");
    expect(checkpoints.map((e) => e.payload.phase)).toEqual(["before", "after"]);
    expect(toolTrace(events).filter((l) => l.startsWith("completed"))).toEqual([
      `completed read ${exec}-n1 ok parent=${exec}`,
      `completed edit ${exec}-n2 ok parent=${exec}`,
      `completed execute ${exec} ok parent=-`,
    ]);
    const user = events.find((e) => e.type === "message.user");
    if (user === undefined) throw new Error("missing user message");
    await session.rewind(user.seq, "both");
    expect(readFileSync(file, "utf8")).toBe("one\n");
  });

  it("关闭后：历史中的 execute 调用与结果原样进入请求，邻接成立，不再列出 execute", async () => {
    const env: Env = await setup({
      handler: (req) => {
        if (toolNames(req).includes("execute") && !hasToolResult(req))
          return execute("x1", "return 40 + 2;");
        return stop();
      },
    });
    const session = await open(env);
    await session.submit({ text: "compute" });
    await env.config.updateSettings({ "experimental.codeMode": false });
    await session.submit({ text: "again" });
    const last = env.requests.at(-1);
    if (last === undefined) throw new Error("missing request");
    expect(toolNames(last)).not.toContain("execute");
    expect(toolNames(last)).toContain("grep");
    const shape = last.messages.map((m) =>
      m.role === "assistant"
        ? `assistant[${(m.toolCalls ?? []).map((c) => c.name).join(",")}]`
        : m.role === "tool"
          ? `tool:${m.name}:${typeof m.content === "string" ? m.content : ""}`
          : m.role,
    );
    expect(shape).toEqual(["user", "assistant[execute]", "tool:execute:42", "assistant[]", "user"]);
    expect(
      session.durableEvents().findLast((e) => e.type === "turn.completed")?.payload,
    ).toMatchObject({
      reason: "done",
    });
  });
});

it("嵌套权限选择拒绝并停止时结算当前调用、中断代码和 Turn", { timeout: 30_000 }, async () => {
  const env = await setup({
    handler: (req) =>
      hasToolResult(req)
        ? stop()
        : execute(
            "x1",
            [
              'await tools.edit({ path: "a.txt", old: "before", new: "after" });',
              'await tools.grep({ pattern: "before" });',
            ].join("\n"),
          ),
  });
  const file = path.join(env.ws, "a.txt");
  writeFileSync(file, "before\n");
  const session = await open(env);
  session.subscribe((event: RuntimeEvent) => {
    if (event.type === "permission.requested") {
      void session.respondPermission(event.payload.requestId, { decision: "deny", stop: true });
    }
  });
  await session.submit({ text: "edit a.txt" });

  const events = session.durableEvents();
  const exec = executeCallId(events);
  expect(toolTrace(events)).toEqual([
    `started execute ${exec} parent=-`,
    `requested edit ${exec}-n1 parent=${exec}`,
    `resolved ${exec}-n1 deny`,
    `completed edit ${exec}-n1 denied parent=${exec}`,
    `completed execute ${exec} cancelled parent=-`,
  ]);
  expect(events.findLast((event) => event.type === "turn.completed")?.payload).toMatchObject({
    reason: "aborted",
  });
  expect(env.requests).toHaveLength(1);
  expect(session.state().unsettledCalls.size).toBe(0);
  expect(readFileSync(file, "utf8")).toBe("before\n");
});
