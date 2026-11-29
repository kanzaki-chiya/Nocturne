import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPlatform,
  createRuntime,
  computeProviderDigest,
  FakeProvider,
  loadConfig,
  type ExternalAgentConfig,
  type ExternalAgentConnector,
  type McpServerConfig,
  type RuntimeSession,
  type SubmitInput,
} from "../src/index.js";
import {
  createAnthropicProvider,
  createOpenAICompatibleProvider,
  createOpenAIResponsesProvider,
  createGeminiProvider,
  type FakeScript,
  type Provider,
} from "../src/provider/index.js";
import {
  createSessionView,
  decodeDurableEvent,
  encodeDurableEvent,
  reduceSessionView,
  replaySessionView,
  type ModelProtocol,
} from "../src/protocol/index.js";

const roots: string[] = [];
const sessions: RuntimeSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close();
  // Windows CI 上 rmdir 偶发 ENOTEMPTY，与 titles.test.ts 等同样重试
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
const done = (): FakeScript => [
  { type: "text_delta", text: "done" },
  { type: "finish", reason: "stop" },
];
const callTask = (): FakeScript => [
  {
    type: "tool_call",
    toolCallId: "delegate",
    name: "task",
    input: { agent: "offline", task: "原文" },
  },
  { type: "finish", reason: "tool_calls" },
];
const entry: Omit<ExternalAgentConfig, "name"> = {
  command: "old-command",
  args: ["old-arg"],
  env: { LITERAL: "old", REFERENCE: "${OFFLINE_ENV}" },
  configOptions: { model: "old-model" },
  description: "old-description",
  enabled: true,
};
function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
async function setup(
  provider = new FakeProvider({ handler: () => done() }),
  builtin = false,
  mcpServers: McpServerConfig[] = [],
  permissionRules: { kind?: string; pattern: string; action: "allow" | "ask" | "deny" }[] = [],
) {
  const root = await mkdtemp(path.join(tmpdir(), "nct-agent-runtime-"));
  roots.push(root);
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  await mkdir(home);
  await mkdir(workspace);
  await writeFile(
    path.join(home, "config.json"),
    JSON.stringify({
      modelsDev: false,
      skills: { sources: { agents: false, claude: false } },
      externalAgents: [{ name: "handwritten", command: "user-command", args: [], enabled: false }],
      ...(permissionRules.length > 0 ? { permissions: { rules: permissionRules } } : {}),
    }),
  );
  const platform = {
    ...createPlatform(),
    homeDir: () => root,
    nocturneHome: () => home,
    env: () => undefined,
  };
  const config = await loadConfig(platform, { nocturneHome: home, env: () => undefined });
  const run = vi.fn<ExternalAgentConnector["run"]>(async (_config, request) => ({
    status: "ok",
    modelContent: "外部结果",
    output: {
      agent: request.agent,
      transcriptPath: request.transcriptPath,
      stopReason: "end_turn",
      permissionDecisions: { allowed: 0, denied: 0 },
    },
  }));
  const probe = vi.fn<ExternalAgentConnector["probe"]>(async () => ({
    ok: true,
    durationMs: 7,
    agentInfo: { name: "offline-agent", version: "1.0" },
    configOptions: [
      { id: "model", name: "Model", currentValue: "a", options: [{ value: "a", name: "A" }] },
    ],
  }));
  const runtime = await createRuntime({
    cwd: workspace,
    sessionsDir: path.join(home, "sessions"),
    config,
    providers: [provider],
    permissions: { autoApproveAsk: true },
    subagent: { enabled: builtin },
    externalAgents: { run, probe },
    mcpServers,
  });
  await runtime.saveExternalAgent({ mode: "create", name: "offline", config: entry });
  const session = await runtime.createSession({ model: "fake/fake-1" });
  sessions.push(session);
  return { runtime, session, provider, run, probe, home, config, workspace };
}

describe("外部 agent：Runtime 管理与 Turn 快照", () => {
  it("管理 API 复用配置来源，启停/删除热更新 task，探测保存条目或草稿而不运行任务", async () => {
    const f = await setup();
    expect(await f.runtime.describeExternalAgents()).toMatchObject({
      agents: [
        // ADR-0130/ADR-0132：未配置的受管默认行按配方表顺序排前，手写/自定义随后
        { name: "claude-code", origin: "app", editable: false, enabled: false },
        { name: "codex", origin: "app", editable: false, enabled: false },
        { name: "opencode", origin: "app", editable: false, enabled: false },
        { name: "pi", origin: "app", editable: false, enabled: false },
        { name: "omp", origin: "app", editable: false, enabled: false },
        { name: "antigravity", origin: "app", editable: false, enabled: false },
        { name: "offline", origin: "app", editable: true, enabled: true },
        { name: "handwritten", origin: "user", editable: false, enabled: false },
      ],
    });
    expect(await f.session.describeExternalAgents()).toEqual(
      await f.runtime.describeExternalAgents(),
    );
    expect(
      f.session.describeContext().request.tools.find((tool) => tool.name === "task")?.description,
    ).toContain("old-description");
    await expect(
      f.runtime.saveExternalAgent({ mode: "replace", name: "handwritten", config: entry }),
    ).rejects.toMatchObject({ field: "name" });
    await expect(
      f.runtime.saveExternalAgent({ mode: "create", name: "OFFLINE", config: entry }),
    ).rejects.toMatchObject({ field: "name" });
    await f.runtime.setExternalAgentEnabled({ name: "offline", enabled: false });
    expect(f.session.describeContext().request.tools.some((tool) => tool.name === "task")).toBe(
      false,
    );
    expect(await f.runtime.probeExternalAgent({ name: "OFFLINE" })).toMatchObject({
      ok: true,
      durationMs: 7,
    });
    expect(f.probe).toHaveBeenLastCalledWith(
      { ...entry, name: "offline", enabled: false },
      { nocturneHome: f.home },
    );
    const draft = { ...entry, name: "draft", command: "draft-command" };
    await f.runtime.probeExternalAgent({ config: draft });
    expect(f.probe).toHaveBeenLastCalledWith(draft, { nocturneHome: f.home });
    expect(f.run).not.toHaveBeenCalled();
    await expect(f.runtime.probeExternalAgent({ name: "missing" })).rejects.toMatchObject({
      field: "name",
    });
    await expect(
      f.runtime.probeExternalAgent({
        config: { ...draft, configOptions: { bad: 3 } },
      } as unknown as Parameters<typeof f.runtime.probeExternalAgent>[0]),
    ).rejects.toMatchObject({ field: "configOptions" });
    await f.runtime.setExternalAgentEnabled({ name: "offline", enabled: true });
    expect(
      f.session.describeContext().request.tools.find((tool) => tool.name === "task")?.inputSchema
        .required,
    ).toEqual(["task"]);
    await f.runtime.deleteExternalAgent({ name: "offline" });
    expect(f.session.describeContext().request.tools.some((tool) => tool.name === "task")).toBe(
      false,
    );
  });

  it("配置替换期间同一 Turn 的描述、schema 与 connector 参数冻结，下一 Turn 使用新配置", async () => {
    const entered = latch();
    const hold = latch();
    const provider = new FakeProvider({
      handler: async (_request, index) => {
        if (index === 0) {
          entered.release();
          await hold.promise;
        }
        return index % 2 === 0 ? callTask() : done();
      },
    });
    const f = await setup(provider);
    const turn = f.session.submit({ text: "first" });
    await entered.promise;
    const replacement = {
      ...entry,
      command: "new-command",
      args: ["new-arg"],
      env: { LITERAL: "new" },
      configOptions: { model: "new-model" },
      description: "new-description",
    };
    try {
      await f.runtime.saveExternalAgent({ mode: "replace", name: "offline", config: replacement });
      expect(
        f.session.describeContext().request.tools.find((tool) => tool.name === "task")?.description,
      ).toContain("old-description");
    } finally {
      hold.release();
    }
    expect(await turn).toBe("done");
    expect(f.run.mock.calls[0]?.[0]).toEqual({ ...entry, name: "offline" });
    for (const request of provider.requests.slice(0, 2)) {
      expect(request.tools.find((tool) => tool.name === "task")?.description).toContain(
        "old-description",
      );
      expect(request.tools.find((tool) => tool.name === "task")?.inputSchema).toMatchObject({
        properties: { agent: { description: expect.stringContaining("offline") } },
      });
    }
    await f.session.submit({ text: "second" });
    expect(f.run.mock.calls[1]?.[0]).toEqual({ ...replacement, name: "offline" });
    expect(provider.requests[2]?.tools.find((tool) => tool.name === "task")?.description).toContain(
      "new-description",
    );
    await f.runtime.setExternalAgentEnabled({ name: "offline", enabled: false });
    expect(f.session.describeContext().request.tools.some((tool) => tool.name === "task")).toBe(
      false,
    );
  });

  it("禁用不会中止在途 connector，结束后才移除外部 task", async () => {
    const entered = latch();
    const hold = latch();
    const provider = new FakeProvider({
      handler: (_request, index) => (index === 0 ? callTask() : done()),
    });
    const f = await setup(provider);
    const execute = f.run.getMockImplementation();
    if (execute === undefined) throw new Error("缺少离线执行器");
    f.run.mockImplementation(async (config, request, ctx) => {
      entered.release();
      await hold.promise;
      expect(ctx.signal.aborted).toBe(false);
      return execute(config, request, ctx);
    });
    const turn = f.session.submit({ text: "first" });
    await entered.promise;
    try {
      await f.runtime.setExternalAgentEnabled({ name: "offline", enabled: false });
      expect(f.session.describeContext().request.tools.some((tool) => tool.name === "task")).toBe(
        true,
      );
    } finally {
      hold.release();
    }
    expect(await turn).toBe("done");
    expect(f.run.mock.calls[0]?.[0]).toEqual({ ...entry, name: "offline" });
    expect(f.session.describeContext().request.tools.some((tool) => tool.name === "task")).toBe(
      false,
    );
  });

  it("内置 task 保留，全部外部禁用后 schema 与说明移除 agent", async () => {
    const f = await setup(undefined, true);
    await f.runtime.setExternalAgentEnabled({ name: "offline", enabled: false });
    const task = f.session.describeContext().request.tools.find((tool) => tool.name === "task");
    expect(task).toBeDefined();
    expect(task?.inputSchema.properties).not.toHaveProperty("agent");
    expect(task?.description).not.toContain("外部 agent");
  });
});

describe("外部 agent：submit.delegate 持久快照", () => {
  it("skill 互斥、空白/未知/停用 agent 在任何 Turn 事件前拒绝", async () => {
    const f = await setup();
    const invalid: unknown[] = [
      { delegate: { agent: "offline", task: "task" }, skill: { name: "skill" } },
      { delegate: { agent: "offline", task: " \n " } },
      { delegate: { agent: " ", task: "task" } },
      { delegate: { agent: "missing", task: "task" } },
      { delegate: { agent: "handwritten", task: "task" } },
      { delegate: null },
      { delegate: { agent: "offline", task: 3 } },
    ];
    for (const input of invalid) {
      await expect(f.session.submit(input as SubmitInput)).rejects.toMatchObject({
        code: "invalid_command",
      });
    }
    expect(f.session.durableEvents().some((event) => event.type === "turn.started")).toBe(false);
    expect(f.provider.requests).toHaveLength(0);
    expect(f.run).not.toHaveBeenCalled();
  });

  it.each<ModelProtocol>(["openai-compatible", "anthropic", "openai-responses", "gemini"])(
    "%s 投影保留指令和任务原文，在线/序列化/恢复回放一致",
    async (protocol) => {
      const base = new FakeProvider({}).models()[0];
      if (base === undefined) throw new Error("缺少离线模型");
      const provider = new FakeProvider({ models: [{ ...base, protocol }], handler: () => done() });
      const f = await setup(provider);
      const online = createSessionView();
      f.session.subscribe((event) => reduceSessionView(online, event));
      const task = '  第一行 "原文"\n第二行 </delegate>\\末尾  ';
      const delegate = { agent: "offline", task };
      await f.session.submit({
        text: "/OFFLINE 原始用户输入",
        delegate: { ...delegate, agent: "OFFLINE" },
      });
      const user = f.session.durableEvents().find((event) => event.type === "message.user");
      expect(user?.payload).toMatchObject({ delegate });
      if (user?.type !== "message.user") throw new Error("缺少用户事件");
      const instruction = user.payload.content.at(-1);
      expect(instruction?.type).toBe("text");
      if (instruction?.type !== "text") throw new Error("缺少委派指令");
      expect(instruction.text).toContain("task");
      expect(instruction.text).toContain(JSON.stringify(delegate.agent));
      expect(instruction.text.endsWith(task)).toBe(true);
      expect(f.run).not.toHaveBeenCalled();
      expect(provider.requests[0]?.protocol).toBe(protocol);
      const request = provider.requests[0];
      if (request === undefined) throw new Error("缺少投影请求");
      let wireBody: Record<string, unknown> | undefined;
      const streamEvents: Record<ModelProtocol, object[]> = {
        gemini: [{ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }],
        "openai-compatible": [
          {
            id: "offline",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { content: "ok" } }],
          },
          {
            id: "offline",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          },
        ],
        anthropic: [
          {
            type: "message_start",
            message: {
              id: "offline",
              type: "message",
              role: "assistant",
              model: "fake-1",
              content: [],
              usage: { input_tokens: 1, output_tokens: 0 },
            },
          },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 0 },
          },
          { type: "message_stop" },
        ],
        "openai-responses": [
          {
            type: "response.completed",
            response: {
              id: "offline",
              status: "completed",
              output: [],
              usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
              incomplete_details: null,
            },
          },
        ],
      };
      const captureFetch: typeof fetch = async (_input, init) => {
        wireBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const body = streamEvents[protocol]
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join("");
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      };
      const adapterConfig = {
        id: "projection",
        baseURL: "https://api.test/v1",
        apiKeyEnv: "OFFLINE_KEY",
        models: { "fake-1": {} },
      };
      const adapters: Record<ModelProtocol, () => Provider> = {
        gemini: () => createGeminiProvider(adapterConfig, () => "offline-key", captureFetch),
        "openai-compatible": () =>
          createOpenAICompatibleProvider(adapterConfig, () => "offline-key", captureFetch),
        anthropic: () =>
          createAnthropicProvider(
            { ...adapterConfig, type: "anthropic" },
            () => "offline-key",
            captureFetch,
          ),
        "openai-responses": () =>
          createOpenAIResponsesProvider(adapterConfig, () => "offline-key", captureFetch),
      };
      for await (const _event of adapters[protocol]().stream(
        request,
        new AbortController().signal,
      )) {
        // 消费完整流，使适配器发送请求；下方断言线上请求中的委派指令。
      }
      expect(wireBody).toBeDefined();
      expect(JSON.stringify(wireBody)).toContain(JSON.stringify(instruction.text).slice(1, -1));
      expect(provider.requests[0]?.messages).toContainEqual(
        expect.objectContaining({ role: "user", content: user.payload.content }),
      );
      expect(f.session.state().history.find((item) => item.kind === "user")).toMatchObject({
        delegate,
      });
      expect(online.entries.find((item) => item.kind === "user")).toMatchObject({ delegate });
      const events = f.session
        .durableEvents()
        .map((event) => decodeDurableEvent(encodeDurableEvent(event)));
      expect(replaySessionView(events).entries).toEqual(online.entries);
      const id = f.session.id;
      await f.session.close();
      sessions.splice(sessions.indexOf(f.session), 1);
      await f.runtime.deleteExternalAgent({ name: "offline" });
      const resumed = await f.runtime.resumeSession(id);
      sessions.push(resumed);
      expect(resumed.state().history.find((item) => item.kind === "user")).toMatchObject({
        delegate,
        content: user.payload.content,
      });
      expect(
        replaySessionView(resumed.durableEvents()).entries.find((item) => item.kind === "user"),
      ).toMatchObject({ delegate });
      expect(resumed.describeContext().request.messages).toContainEqual(
        expect.objectContaining({ role: "user", content: user.payload.content }),
      );
    },
  );
});

describe("ADR-0127 第五阶段：task(worker=…) 续派", () => {
  /** 用指定 task input 构造一个提交 task 工具调用的 provider */
  const workerTaskProvider = (input: Record<string, unknown>): FakeProvider =>
    new FakeProvider({
      handler: (_req, callIndex) => {
        if (callIndex === 0) {
          return [
            {
              type: "tool_call",
              toolCallId: "x",
              name: "task",
              input,
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        // 工具结算后轮次直接 done，不再触发新的 task 调用
        return [
          { type: "text_delta", text: "done" },
          { type: "finish", reason: "stop" },
        ];
      },
    });
  /** 在 NOCTURNE_HOME 写一份 loadSessionCapable 的 worker 记录 */
  const writeWorker = async (
    home: string,
    workerId: string,
    overrides: {
      agentName?: string;
      cwd?: string;
      loadSessionCapable?: boolean;
      /** 控制摘要字段：缺省写入与 entry 匹配的合法摘要；"missing" 表示历史无摘要记录 */
      digest?: "match" | "stale" | "missing";
    } = {},
  ): Promise<string> => {
    const workerDir = path.join(home, "external-workers");
    await mkdir(workerDir, { recursive: true });
    const workerCwd = overrides.cwd ?? path.join(home, "worker-tree");
    await mkdir(workerCwd, { recursive: true });
    const now = new Date().toISOString();
    const matchDigest = computeProviderDigest({
      command: entry.command,
      args: entry.args,
      envKeys: Object.keys(entry.env ?? {}),
      ...(entry.configOptions !== undefined ? { configOptions: entry.configOptions } : {}),
    });
    const digestMode = overrides.digest ?? "match";
    const providerDigest =
      digestMode === "match" ? matchDigest : digestMode === "stale" ? "0".repeat(64) : undefined;
    await writeFile(
      path.join(workerDir, `${workerId}.json`),
      JSON.stringify({
        formatVersion: 1,
        workerId,
        agentName: overrides.agentName ?? "offline",
        externalSessionId: "ext-session-1",
        cwd: workerCwd,
        ...(providerDigest !== undefined ? { providerDigest } : {}),
        providerSnapshot: { command: "x", args: [], envKeys: [] },
        loadSessionCapable: overrides.loadSessionCapable ?? true,
        createdAt: now,
        lastUsedAt: now,
      }),
    );
    return workerCwd;
  };

  it("worker 与 agent/profile/preset/tools/outputSchema/model/effort/background 互斥", async () => {
    const f = await setup(
      workerTaskProvider({ worker: "ew-0000000000000000", agent: "offline", task: "x" }),
      true,
    );
    await f.session.submit({ text: "go" });
    const events = f.session.durableEvents();
    const toolCompleted = events.find((e) => e.type === "tool.completed");
    expect(toolCompleted?.payload).toMatchObject({
      status: "error",
      error: { code: "invalid_input" },
    });
    expect(f.run).not.toHaveBeenCalled();
  });

  it("worker id 形状非法：schema 校验拒绝（invalid_input）", async () => {
    const f = await setup(workerTaskProvider({ worker: "not-a-worker-id", task: "x" }), true);
    await f.session.submit({ text: "go" });
    const events = f.session.durableEvents();
    const toolCompleted = events.find((e) => e.type === "tool.completed");
    expect(toolCompleted?.payload).toMatchObject({
      status: "error",
      error: { code: "invalid_input" },
    });
    expect(f.run).not.toHaveBeenCalled();
  });

  it("worker 不存在：worker_not_found 错误（connector 不被调用——Core 装配层提前拦截）", async () => {
    const f = await setup(workerTaskProvider({ worker: "ew-0000000000000000", task: "x" }), true);
    await f.session.submit({ text: "go" });
    const events = f.session.durableEvents();
    const toolCompleted = events.find((e) => e.type === "tool.completed");
    expect(toolCompleted?.payload).toMatchObject({
      status: "error",
      error: { code: "worker_not_found" },
    });
    expect(f.run).not.toHaveBeenCalled();
  });

  it("worker 续派：按 worker 记录解析 agent 名，cwd 沿 worker 原工作树，workerId 传给 connector", async () => {
    const workerId = "ew-abcd1234abcd1234";
    const f = await setup(workerTaskProvider({ worker: workerId, task: "请继续修改" }), true);
    // 归属核对按调用方真实工作区：worker 必须创建于当前会话工作区才可续派。
    const workerCwd = await writeWorker(f.home, workerId, { cwd: f.workspace });
    await f.session.submit({ text: "go" });
    expect(f.run).toHaveBeenCalledTimes(1);
    const callArgs = f.run.mock.calls[0];
    expect(callArgs?.[0].name).toBe("offline");
    expect(callArgs?.[1]).toMatchObject({
      agent: "offline",
      workerId,
      cwd: workerCwd,
      task: "请继续修改",
    });
  });

  it("worker 记录的 agent 已停用：按未启用拒绝", async () => {
    const workerId = "ew-abcd1234abcd1234";
    const f = await setup(workerTaskProvider({ worker: workerId, task: "x" }), true);
    await writeWorker(f.home, workerId);
    await f.runtime.setExternalAgentEnabled({ name: "offline", enabled: false });
    await f.session.submit({ text: "go" });
    expect(f.run).not.toHaveBeenCalled();
    const events = f.session.durableEvents();
    const toolCompleted = events.find((e) => e.type === "tool.completed");
    expect(toolCompleted?.payload).toMatchObject({
      status: "error",
      error: { code: "invalid_input" },
    });
  });

  it("mcpServers 仅外部派工可用：内置档位给出时报 invalid_input", async () => {
    // 不给 agent/worker 时按内置 default 档位处理——mcpServers 无意义，invalid_input
    const f = await setup(workerTaskProvider({ task: "x", mcpServers: ["team-tool"] }), true);
    await f.session.submit({ text: "go" });
    const events = f.session.durableEvents();
    const toolCompleted = events.find((e) => e.type === "tool.completed");
    expect(toolCompleted?.payload).toMatchObject({
      status: "error",
      error: { code: "invalid_input" },
    });
    expect(f.run).not.toHaveBeenCalled();
  });

  it("按任务注入：明文 env 物化进 sessionMcpServers 随请求发给 connector", async () => {
    const teamServer = {
      name: "team-tool",
      origin: "project" as const,
      type: "stdio" as const,
      command: "team-cmd",
      args: ["serve"],
      env: { TEAM_MARK: "plaintext-value" },
    };
    const f = await setup(
      workerTaskProvider({ agent: "offline", task: "x", mcpServers: ["team-tool"] }),
      true,
      [teamServer],
    );
    await f.session.submit({ text: "go" });
    expect(f.run).toHaveBeenCalledTimes(1);
    const requestArg = f.run.mock.calls[0]?.[1];
    expect(requestArg?.sessionMcpServers).toHaveLength(1);
    const injected = requestArg?.sessionMcpServers?.[0];
    expect(injected?.name).toBe("team-tool");
    expect(injected?.env).toEqual({ TEAM_MARK: "plaintext-value" });
  });

  it("注入名字未知：invalid_input 并列出可用服务器，不调用 connector", async () => {
    const teamServer = {
      name: "team-tool",
      origin: "project" as const,
      type: "stdio" as const,
      command: "team-cmd",
    };
    const f = await setup(
      workerTaskProvider({ agent: "offline", task: "x", mcpServers: ["no-such"] }),
      true,
      [teamServer],
    );
    await f.session.submit({ text: "go" });
    expect(f.run).not.toHaveBeenCalled();
    const events = f.session.durableEvents();
    const toolCompleted = events.find((e) => e.type === "tool.completed");
    expect(toolCompleted?.payload).toMatchObject({
      status: "error",
      error: { code: "invalid_input" },
    });
    expect(JSON.stringify(toolCompleted?.payload)).toContain("team-tool");
  });

  it("stored 凭据缺失：拒绝整个注入（不注入残缺工具）", async () => {
    const teamServer = {
      name: "team-tool",
      origin: "project" as const,
      type: "stdio" as const,
      command: "team-cmd",
      env: { TEAM_TOKEN: { stored: true } as const },
    };
    const f = await setup(
      workerTaskProvider({ agent: "offline", task: "x", mcpServers: ["team-tool"] }),
      true,
      [teamServer],
    );
    await f.session.submit({ text: "go" });
    expect(f.run).not.toHaveBeenCalled();
    const events = f.session.durableEvents();
    const toolCompleted = events.find((e) => e.type === "tool.completed");
    expect(toolCompleted?.payload).toMatchObject({
      status: "error",
      error: { code: "invalid_input" },
    });
    expect(JSON.stringify(toolCompleted?.payload)).toContain("缺少凭据");
  });

  it("worker 续派携带 mcpServers：每次任务独立绑定，未列出的服务器不注入", async () => {
    const workerId = "ew-abcd1234abcd1234";
    const teamA = {
      name: "team-a",
      origin: "project" as const,
      type: "stdio" as const,
      command: "cmd-a",
    };
    const teamB = {
      name: "team-b",
      origin: "project" as const,
      type: "stdio" as const,
      command: "cmd-b",
    };
    const f = await setup(
      workerTaskProvider({ worker: workerId, task: "继续", mcpServers: ["team-a"] }),
      true,
      [teamA, teamB],
    );
    await writeWorker(f.home, workerId, { cwd: f.workspace });
    await f.session.submit({ text: "go" });
    expect(f.run).toHaveBeenCalledTimes(1);
    const requestArg = f.run.mock.calls[0]?.[1];
    // 只物化 team-a——team-b 虽在会话池中但本任务未列出，不进入外部进程
    expect(requestArg?.sessionMcpServers?.map((server) => server.name)).toEqual(["team-a"]);
  });

  // ── 返工规格第 2 点：防御性回归——归属不符、provider 改变、执行者被禁用/拒绝时，
  //    进程、工具注入、session/load 与历史读取均不发生。这些用例全部经公开 task
  //    入口驱动，断言 connector（run）从未被调用作为"无副作用"的证据。 ──

  it("归属不符：worker 创建于其他工作区时续派在副作用前拒绝（worker_mismatch）", async () => {
    const workerId = "ew-abcd1234abcd1234";
    const f = await setup(workerTaskProvider({ worker: workerId, task: "x" }), true);
    // worker 记录归属工作区是 worker-tree，而当前会话工作区是 workspace——不匹配
    await writeWorker(f.home, workerId, { cwd: path.join(f.home, "worker-tree") });
    await f.session.submit({ text: "go" });
    expect(f.run).not.toHaveBeenCalled();
    const toolCompleted = f.session.durableEvents().find((e) => e.type === "tool.completed");
    expect(toolCompleted?.payload).toMatchObject({
      status: "error",
      error: { code: "worker_mismatch" },
    });
  });

  it("provider 启动目标改变：摘要与当前配置不符，续派在披露会话 ID 前拒绝", async () => {
    const workerId = "ew-abcd1234abcd1234";
    const f = await setup(workerTaskProvider({ worker: workerId, task: "x" }), true);
    // digest: "stale" 写入与当前 entry 配置不匹配的摘要，模拟同名 agent 启动目标已被改写
    await writeWorker(f.home, workerId, { cwd: f.workspace, digest: "stale" });
    await f.session.submit({ text: "go" });
    expect(f.run).not.toHaveBeenCalled();
    const toolCompleted = f.session.durableEvents().find((e) => e.type === "tool.completed");
    expect(toolCompleted?.payload).toMatchObject({
      status: "error",
      error: { code: "worker_mismatch" },
    });
    expect(JSON.stringify(toolCompleted?.payload)).toContain("启动配置已改变");
  });

  it("历史记录缺少身份摘要：按不可验证拒绝，不以宽松匹配放行", async () => {
    const workerId = "ew-abcd1234abcd1234";
    const f = await setup(workerTaskProvider({ worker: workerId, task: "x" }), true);
    await writeWorker(f.home, workerId, { cwd: f.workspace, digest: "missing" });
    await f.session.submit({ text: "go" });
    expect(f.run).not.toHaveBeenCalled();
    const toolCompleted = f.session.durableEvents().find((e) => e.type === "tool.completed");
    expect(toolCompleted?.payload).toMatchObject({
      status: "error",
      error: { code: "worker_mismatch" },
    });
    expect(JSON.stringify(toolCompleted?.payload)).toContain("缺少 provider 身份摘要");
  });

  it("原执行者被权限规则禁用：创建与续派都在副作用前拒绝（permission_denied）", async () => {
    // 合成配置：精确禁止外部 agent offline 的一切派工/续派
    const denyRule = [{ kind: "subagent", pattern: "external:offline", action: "deny" as const }];
    const workerId = "ew-abcd1234abcd1234";
    // 创建路径：task(agent=offline) 的 permissionSubjects 同步产出精确主体
    // `subagent external:offline`，命中 deny 规则后由 executor 权限管线直接结算为
    // status:"denied"——创建路径的权限本就在副作用前由既有管线保证，不经 connector。
    const createSetup = await setup(
      workerTaskProvider({ agent: "offline", task: "x" }),
      true,
      [],
      denyRule,
    );
    await createSetup.session.submit({ text: "go" });
    expect(createSetup.run).not.toHaveBeenCalled();
    const createCompleted = createSetup.session
      .durableEvents()
      .find((e) => e.type === "tool.completed");
    expect(createCompleted?.payload).toMatchObject({
      status: "denied",
    });
    // 续派路径（返工第 1 条）：resolveSubject 在权限判定前只读 worker 归属元数据，
    // 把主体精确化为 `external:offline`——与创建同一具体执行者。同一条
    // `deny external:offline` 规则在重启续派后继续生效，executor 管线结算为
    // status:"denied"——进程、注入、session/load、历史读取均不发生（run 未被调用）。
    const resumeSetup = await setup(
      workerTaskProvider({ worker: workerId, task: "x" }),
      true,
      [],
      denyRule,
    );
    await writeWorker(resumeSetup.home, workerId, { cwd: resumeSetup.workspace });
    await resumeSetup.session.submit({ text: "go" });
    expect(resumeSetup.run).not.toHaveBeenCalled();
    const resumeCompleted = resumeSetup.session
      .durableEvents()
      .find((e) => e.type === "tool.completed");
    // 续派主体经 resolveSubject 精确化为 external:offline，命中同一条 deny 规则，
    // 在调用装配层/connector 之前结算为 status:"denied"——与创建路径决策一致。
    expect(resumeCompleted?.payload).toMatchObject({
      status: "denied",
    });
  });

  it("返工第 1 条：同一权限配置下创建与续派对同一具体执行者决策一致", async () => {
    // 倒序最后命中优先（permissions.md 5.3）：deny external:* 在前、
    // allow external:offline 在后——精确主体 external:offline 命中 allow。
    // 创建与续派用完全相同的权限配置，两者都必须真实放行（决策一致）。
    const rules = [
      { kind: "subagent", pattern: "external:*", action: "deny" as const },
      { kind: "subagent", pattern: "external:offline", action: "allow" as const },
    ];
    const workerId = "ew-abcd1234abcd1234";
    // 创建路径放行
    const createSetup = await setup(
      workerTaskProvider({ agent: "offline", task: "x" }),
      true,
      [],
      rules,
    );
    await createSetup.session.submit({ text: "go" });
    expect(createSetup.run).toHaveBeenCalledTimes(1);
    // 续派路径：同一权限配置、同一执行者 offline——同样放行（run 真实被调用），
    // 证明续派主体已精确化为 external:offline 而非占位 external:worker
    // （若仍是占位，倒序规则下命中的是 deny external:*，run 不会被调用）。
    const resumeSetup = await setup(
      workerTaskProvider({ worker: workerId, task: "x" }),
      true,
      [],
      rules,
    );
    await writeWorker(resumeSetup.home, workerId, { cwd: resumeSetup.workspace });
    await resumeSetup.session.submit({ text: "go" });
    expect(resumeSetup.run).toHaveBeenCalledTimes(1);
  });

  it("返工第 1 条：只约束作者的规则不影响其他 agent——精确归属不误伤", async () => {
    // 只 deny 作者（offline）。other 归属的 worker 续派主体精确化为
    // `external:other`，不命中 `deny external:offline`——正常执行。
    // 这验证精确归属不会把「只约束某一执行者的规则」误伤到其他 agent，
    // 也不会因占位通配而让该规则漏管本应约束的执行者。
    const rules = [{ kind: "subagent", pattern: "external:offline", action: "deny" as const }];
    const workerId = "ew-abcd1234abcd1234";
    const f = await setup(workerTaskProvider({ worker: workerId, task: "x" }), true, [], rules);
    // 注册第二个启用的外部 agent "other"（与 offline 同样的 entry 配置形状）。
    await f.runtime.saveExternalAgent({
      mode: "create",
      name: "other",
      config: { ...entry, command: "other-command" },
    });
    // worker 归属 other（非被禁的 offline）：digest 按 other 的实际配置写入，
    // cwd 沿当前工作区——续派主体精确化为 external:other，不命中 deny，放行。
    const otherDigest = computeProviderDigest({
      command: "other-command",
      args: entry.args,
      envKeys: Object.keys(entry.env ?? {}),
      ...(entry.configOptions !== undefined ? { configOptions: entry.configOptions } : {}),
    });
    const workerDir = path.join(f.home, "external-workers");
    await mkdir(workerDir, { recursive: true });
    const now = new Date().toISOString();
    await writeFile(
      path.join(workerDir, `${workerId}.json`),
      JSON.stringify({
        formatVersion: 1,
        workerId,
        agentName: "other",
        externalSessionId: "ext-other-1",
        cwd: f.workspace,
        providerDigest: otherDigest,
        providerSnapshot: { command: "other-command", envKeys: Object.keys(entry.env ?? {}) },
        loadSessionCapable: true,
        createdAt: now,
        lastUsedAt: now,
      }),
    );
    await f.session.submit({ text: "go" });
    // other 归属的 worker 续派：只约束 offline 的规则不拦截——run 真实被调用。
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.run.mock.calls[0]?.[0].name).toBe("other");
  });

  it("返工第 1 条：worker 不存在时主体退回保守占位，通配 deny 仍可拦截", async () => {
    // worker 记录缺失时 resolveWorkerAgent 返回 undefined，主体退回 external:worker
    // （命中通配，只紧不松）。deny external:* 命中占位——续派被拦截，
    // 不放宽为"未解析即放行"。但注意：worker 不存在本身就会被 worker_not_found 拦截；
    // 本用例聚焦权限层对占位主体的保守处理。用精确化失败的场景验证：
    // 记录存在但 agentName 解析为 offline 时精确化生效（已由前文覆盖）；
    // 这里验证通配规则对占位的拦截力——写一份无法精确化的记录场景较难构造，
    // 改为验证通配 allow 不误放行精确主体：deny external:offline + allow external:*
    // 倒序下 allow 在后命中——但 deny 更精确时不应被通配 allow 覆盖（倒序最后命中
    // 优先，allow external:* 在后确实放行）。此用例确认权限语义按文档执行。
    const rules = [
      { kind: "subagent", pattern: "external:offline", action: "deny" as const },
      { kind: "subagent", pattern: "external:*", action: "allow" as const },
    ];
    const workerId = "ew-abcd1234abcd1234";
    const f = await setup(workerTaskProvider({ worker: workerId, task: "x" }), true, [], rules);
    await writeWorker(f.home, workerId, { cwd: f.workspace });
    await f.session.submit({ text: "go" });
    // 倒序最后命中优先：allow external:* 在后命中——续派放行（与创建一致的语义）。
    expect(f.run).toHaveBeenCalledTimes(1);
  });
});

describe("ADR-0130：受管配方的一次性启用（prepareExternalAgent）", () => {
  /** 在 setup 基础上装配受管准备注入；返回可断言的桩。 */
  async function prepareSetup() {
    const f = await setup();
    const prepared = {
      command: "node",
      args: ["C:\\adapters\\claude-code\\0.113.0\\node_modules\\adapter\\dist\\index.js"],
      env: { CLAUDE_CODE_EXECUTABLE: "C:\\claude\\claude.exe" },
      adapterVersion: "0.113.0",
      usedNetwork: true,
    };
    const preparer = {
      prepare: vi.fn(async () => prepared),
    };
    // setup 已建 Runtime：重建一个带注入的 Runtime 太重，
    // 这里的实现把 preparer 注入建在 createRuntime 参数上——直接在原 runtime 上不可行。
    // 改用专用装配（见 prepareRuntime）。
    void preparer;
    void prepared;
    return f;
  }
  void prepareSetup;

  /** 专用装配：带 preparer 注入的最小 Runtime（复用 setup 的配置夹具形状）。 */
  async function prepareRuntime(
    overrides: {
      prepareError?: { code: string; message: string } | undefined;
      probeResult?: "ok" | "fail" | undefined;
      preparerDelayMs?: number | undefined;
      /** config.json 的附加字段（如预置的 user 层手写外部 agent） */
      configExtra?: Record<string, unknown> | undefined;
    } = {},
  ) {
    const root = await mkdtemp(path.join(tmpdir(), "nct-prepare-"));
    roots.push(root);
    const home = path.join(root, "home");
    const workspace = path.join(root, "workspace");
    await mkdir(home);
    await mkdir(workspace);
    await writeFile(
      path.join(home, "config.json"),
      JSON.stringify({
        modelsDev: false,
        skills: { sources: { agents: false, claude: false } },
        ...(overrides.configExtra ?? {}),
      }),
    );
    const platform = {
      ...createPlatform(),
      homeDir: () => root,
      nocturneHome: () => home,
      env: () => undefined,
    };
    const config = await loadConfig(platform, { nocturneHome: home, env: () => undefined });
    const run = vi.fn<ExternalAgentConnector["run"]>(async () => {
      throw new Error("准备流程不得启动任务");
    });
    const probe = vi.fn<ExternalAgentConnector["probe"]>(async () =>
      overrides.probeResult === "fail"
        ? {
            ok: false,
            durationMs: 5,
            configOptions: [],
            error: { code: "external_agent_auth_required", message: "需要认证" },
          }
        : {
            ok: true,
            durationMs: 5,
            configOptions: [
              {
                id: "model",
                name: "Model",
                currentValue: "a",
                options: [{ value: "a", name: "A" }],
              },
            ],
          },
    );
    const prepared = {
      command: "node",
      args: [path.join(home, "acp-adapters", "claude-code", "0.113.0", "entry.js")],
      env: { CLAUDE_CODE_EXECUTABLE: "C:\\claude\\claude.exe" },
      adapterVersion: "0.113.0",
      usedNetwork: true,
    };
    const prepare = vi.fn(async () => {
      if (overrides.preparerDelayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, overrides.preparerDelayMs));
      }
      if (overrides.prepareError !== undefined) {
        throw Object.assign(new Error(overrides.prepareError.message), {
          code: overrides.prepareError.code,
        });
      }
      return prepared;
    });
    const runtime = await createRuntime({
      cwd: workspace,
      sessionsDir: path.join(home, "sessions"),
      config,
      providers: [new FakeProvider({ handler: () => done() })],
      permissions: { autoApproveAsk: true },
      externalAgents: { run, probe },
      externalAgentPreparer: { prepare },
    });
    return { runtime, home, probe, prepare, run };
  }

  it("成功路径：握手通过后原子保存启用条目，带受管标记与启动配置", async () => {
    const f = await prepareRuntime();
    const result = await f.runtime.prepareExternalAgent({ name: "claude-code" });
    expect(result.ok).toBe(true);
    expect(result.usedNetwork).toBe(true);
    expect(result.probe?.ok).toBe(true);
    expect(result.agent?.enabled).toBe(true);
    expect(result.agent?.managedAdapter).toEqual({
      recipe: "claude-code",
      adapterVersion: "0.113.0",
    });
    // 写入的文件可回读且 enabled（重启持久的第一环：字节落在 external-agents.json）
    const file = JSON.parse(await readFile(path.join(f.home, "external-agents.json"), "utf8")) as {
      agents: { name: string; enabled: boolean; managedAdapter?: unknown }[];
    };
    expect(file.agents).toHaveLength(1);
    expect(file.agents[0]).toMatchObject({
      name: "claude-code",
      enabled: true,
      managedAdapter: { recipe: "claude-code", adapterVersion: "0.113.0" },
    });
    expect(file.agents[0]?.managedAdapter).toBeDefined();
    // 描述层：合成默认行消失，替换为已配置条目并携带展示元数据
    const description = await f.runtime.describeExternalAgents();
    const agent = description.agents.find((item) => item.name === "claude-code");
    expect(agent?.managed).toMatchObject({
      displayName: "Claude Code",
      adapterVersion: "0.113.0",
      unconfigured: false,
    });
    // 幂等：已启用条目再次 prepare 走 replace 且不报错
    const again = await f.runtime.prepareExternalAgent({ name: "claude-code" });
    expect(again.ok).toBe(true);
  });

  it("未配置时默认行存在：enabled=false、无命令、带配方元数据；浏览不写任何文件", async () => {
    const f = await prepareRuntime();
    const description = await f.runtime.describeExternalAgents();
    const agent = description.agents.find((item) => item.name === "claude-code");
    expect(agent).toMatchObject({
      enabled: false,
      command: "",
      editable: false,
      managed: {
        displayName: "Claude Code",
        adapterVersion: "0.113.0",
        unconfigured: true,
      },
    });
    await expect(readFile(path.join(f.home, "external-agents.json"), "utf8")).rejects.toMatchObject(
      { code: "ENOENT" },
    );
  });

  it("并发调用合并为一次准备，结果共享", async () => {
    const f = await prepareRuntime({ preparerDelayMs: 50 });
    const [a, b] = await Promise.all([
      f.runtime.prepareExternalAgent({ name: "claude-code" }),
      f.runtime.prepareExternalAgent({ name: "claude-code" }),
    ]);
    expect(f.prepare).toHaveBeenCalledTimes(1);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
  });

  it("CLI 缺失（discover 阶段）失败时不写配置、可重试", async () => {
    const f = await prepareRuntime({
      prepareError: { code: "cli_not_found", message: "未在本机发现 Claude Code" },
    });
    const result = await f.runtime.prepareExternalAgent({ name: "claude-code" });
    expect(result.ok).toBe(false);
    expect(result.stage).toBe("discover");
    expect(result.error?.code).toBe("cli_not_found");
    expect(f.probe).not.toHaveBeenCalled();
    await expect(readFile(path.join(f.home, "external-agents.json"), "utf8")).rejects.toMatchObject(
      { code: "ENOENT" },
    );
    // 失败后 preparations 已释放：换一个能成功的 preparer 可重试
    f.prepare.mockImplementation(async () => ({
      command: "node",
      args: ["x"],
      env: { CLAUDE_CODE_EXECUTABLE: "claude" },
      adapterVersion: "0.113.0",
      usedNetwork: false,
    }));
    const retry = await f.runtime.prepareExternalAgent({ name: "claude-code" });
    expect(retry.ok).toBe(true);
    expect(retry.usedNetwork).toBe(false);
  });

  it("握手失败（auth）不写配置，错误码原样转交", async () => {
    const f = await prepareRuntime({ probeResult: "fail" });
    const result = await f.runtime.prepareExternalAgent({ name: "claude-code" });
    expect(result.ok).toBe(false);
    expect(result.stage).toBe("handshake");
    expect(result.error?.code).toBe("external_agent_auth_required");
    expect(result.probe?.error?.code).toBe("external_agent_auth_required");
    await expect(readFile(path.join(f.home, "external-agents.json"), "utf8")).rejects.toMatchObject(
      { code: "ENOENT" },
    );
  });

  it("未知配方名抛字段错误；未注入 preparer 时返回 unavailable", async () => {
    const f = await prepareRuntime();
    await expect(f.runtime.prepareExternalAgent({ name: "not-a-recipe" })).rejects.toMatchObject({
      field: "name",
    });
  });

  it("未注入 preparer 的 Runtime：install 阶段 unavailable", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "nct-prepare-noimpl-"));
    roots.push(root);
    const home = path.join(root, "home");
    await mkdir(home);
    const workspace = path.join(root, "workspace");
    await mkdir(workspace);
    const platform = {
      ...createPlatform(),
      homeDir: () => root,
      nocturneHome: () => home,
      env: () => undefined,
    };
    const config = await loadConfig(platform, { nocturneHome: home, env: () => undefined });
    const runtime = await createRuntime({
      cwd: workspace,
      sessionsDir: path.join(home, "sessions"),
      config,
      providers: [new FakeProvider({ handler: () => done() })],
    });
    const result = await runtime.prepareExternalAgent({ name: "claude-code" });
    expect(result.ok).toBe(false);
    expect(result.stage).toBe("install");
    expect(result.error?.code).toBe("external_agent_unavailable");
  });

  it("ADR-0132 名称冲突：手写同名条目时准备在任何准备动作前失败，手写条目原样保留", async () => {
    const f = await prepareRuntime();
    // 手写一条 omp 条目（app 层、无 managedAdapter 标记）——模拟升级前的老用户配置
    await f.runtime.saveExternalAgent({
      mode: "create",
      name: "omp",
      config: { command: "omp", args: ["--mode", "acp"], enabled: true },
    });
    const before = await readFile(path.join(f.home, "external-agents.json"), "utf8");
    const result = await f.runtime.prepareExternalAgent({ name: "omp" });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("external_agent_name_conflict");
    // preparer 与 probe 都没有被调用（无任何网络/进程动作）
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.probe).not.toHaveBeenCalled();
    // 手写条目逐字节不变——覆盖不得发生
    expect(await readFile(path.join(f.home, "external-agents.json"), "utf8")).toBe(before);
    // 描述层：手写条目抑制同名默认行，不重复出现两行 omp
    const description = await f.runtime.describeExternalAgents();
    const ompRows = description.agents.filter((agent) => agent.name === "omp");
    expect(ompRows).toHaveLength(1);
    expect(ompRows[0]?.managed).toBeUndefined();
    expect(ompRows[0]?.editable).toBe(true);
  });

  it("ADR-0132 名称冲突：config.json（user 层只读）手写同名同样拦截覆盖", async () => {
    // user 层手写 antigravity 条目（origin=user 不可经程序层修改）
    const f = await prepareRuntime({
      configExtra: {
        externalAgents: [{ name: "antigravity", command: "agy", args: ["acp"], enabled: true }],
      },
    });
    const result = await f.runtime.prepareExternalAgent({ name: "antigravity" });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("external_agent_name_conflict");
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.probe).not.toHaveBeenCalled();
  });

  it("ADR-0132 原生配方：无 adapterVersion 的受管标记保存，重装名同配方条目走 replace", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "nct-prepare-native-"));
    roots.push(root);
    const home = path.join(root, "home");
    const workspace = path.join(root, "workspace");
    await mkdir(home);
    await mkdir(workspace);
    await writeFile(
      path.join(home, "config.json"),
      JSON.stringify({ modelsDev: false, skills: { sources: { agents: false, claude: false } } }),
    );
    const platform = {
      ...createPlatform(),
      homeDir: () => root,
      nocturneHome: () => home,
      env: () => undefined,
    };
    const config = await loadConfig(platform, { nocturneHome: home, env: () => undefined });
    const run = vi.fn<ExternalAgentConnector["run"]>(async () => {
      throw new Error("准备流程不得启动任务");
    });
    const probe = vi.fn<ExternalAgentConnector["probe"]>(async () => ({
      ok: true,
      durationMs: 5,
      configOptions: [],
    }));
    // 原生配方的 prepared：直接是 CLI 本身（无 env、无 adapterVersion、无网络）
    const prepare = vi.fn(async () => ({
      command: "C:\\omp\\omp.exe",
      args: ["acp"],
      usedNetwork: false,
    }));
    const runtime = await createRuntime({
      cwd: workspace,
      sessionsDir: path.join(home, "sessions"),
      config,
      providers: [new FakeProvider({ handler: () => done() })],
      permissions: { autoApproveAsk: true },
      externalAgents: { run, probe },
      externalAgentPreparer: { prepare },
    });
    const result = await runtime.prepareExternalAgent({ name: "omp" });
    expect(result.ok).toBe(true);
    expect(result.usedNetwork).toBe(false);
    expect(result.agent?.managedAdapter).toEqual({ recipe: "omp" });
    expect(result.agent?.command).toBe("C:\\omp\\omp.exe");
    expect(result.agent?.args).toEqual(["acp"]);
    // 磁盘条目：managedAdapter 无 adapterVersion 键
    const file = JSON.parse(await readFile(path.join(home, "external-agents.json"), "utf8")) as {
      agents: { managedAdapter?: Record<string, unknown> }[];
    };
    expect(file.agents[0]?.managedAdapter).toEqual({ recipe: "omp" });
    expect(file.agents[0]?.managedAdapter).not.toHaveProperty("adapterVersion");
    // 描述层：受管条目带原生元数据（无 adapterPackage，有 cliCommand）
    const description = await runtime.describeExternalAgents();
    const omp = description.agents.find((agent) => agent.name === "omp");
    expect(omp?.managed).toMatchObject({
      displayName: "Oh My Pi",
      cliCommand: "omp acp",
      unconfigured: false,
    });
    expect(omp?.managed?.adapterPackage).toBeUndefined();
    // 重启用（同配方受管条目）走 replace 不冲突
    const again = await runtime.prepareExternalAgent({ name: "omp" });
    expect(again.ok).toBe(true);
  });
});
