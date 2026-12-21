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
import {
  decodeDurableEvent,
  encodeDurableEvent,
  externalAgentSessionRecipe,
  reduceSessionView,
  replaySessionView,
} from "@nocturne/core/protocol";
import { createAcpConnector } from "../src/index.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url));
const roots: string[] = [];
const sessions: RuntimeSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close();
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
});

async function setup(
  args: string[] = [],
  trackHooks = false,
  interactive = true,
  options: { agents?: Record<string, unknown>[]; quota?: boolean; recipe?: string } = {},
) {
  const recipe = options.recipe ?? "antigravity";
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
          name: recipe,
          command: process.execPath,
          args: [
            fixture,
            tracePath,
            ...(options.recipe === undefined ? [] : [`--recipe=${recipe}`]),
            ...args,
          ],
          enabled: true,
          managedAdapter: { recipe, adapterVersion: "native" },
        },
        ...(options.agents ?? []),
      ],
    }),
  );
  const platform = { ...createPlatform(), homeDir: () => root, nocturneHome: () => home };
  const config = await loadConfig(platform, { nocturneHome: home, env: () => undefined });
  const acp = createAcpConnector(platform);
  assert(acp.openSession !== undefined);
  const openSession = vi.fn(acp.openSession);
  const probe = vi.fn(acp.probe);
  const readSessionQuota = vi
    .fn<NonNullable<typeof acp.readSessionQuota>>()
    .mockResolvedValue(null);
  const normal = vi.fn(() => [
    { type: "text_delta" as const, text: "Local response" },
    { type: "finish" as const, reason: "stop" as const },
  ]);
  const runtime = await createRuntime({
    config,
    cwd,
    sessionsDir: path.join(home, "sessions"),
    interactive,
    providers: [new FakeProvider({ handler: normal })],
    externalAgents:
      options.quota === false
        ? { run: acp.run.bind(acp), openSession, probe }
        : { ...acp, openSession, probe, readSessionQuota },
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
            envMatches?: boolean;
            unrelatedAbsent?: boolean;
          },
      );
  const create = async (preset = "default") => {
    const session = await runtime.createSession({
      model: "fixture-model",
      agent: { recipe },
      permissionPreset: preset,
    });
    sessions.push(session);
    return session;
  };
  return { runtime, openSession, probe, readSessionQuota, create, normal, trace, hookPath, home };
}

it.each([
  {
    recipe: "opencode",
    effortId: "effort",
    levels: ["low", "medium", "high", "xhigh", "default"],
    current: "default",
    change: "xhigh",
    mcpCount: 1,
  },
  {
    recipe: "omp",
    effortId: "thinking",
    levels: ["off", "auto", "low", "medium", "high", "xhigh"],
    current: "auto",
    change: "off",
    mcpCount: 1,
  },
  {
    recipe: "pi",
    effortId: "thought_level",
    levels: ["low", "medium", "high"],
    current: "medium",
    change: "high",
    mcpCount: 0,
  },
])(
  "$recipe uses its ACP catalog and queues steering",
  async ({ recipe, effortId, levels, current, change, mcpCount }) => {
    const f = await setup([], false, true, { recipe });
    const presets = mcpCount === 0 ? [] : ["read-only", "default"];
    const groups = await f.runtime.listExternalAgentSessionGroups();
    expect(groups).toMatchObject([
      {
        recipe,
        models: [{ id: "fixture-model", reasoningEffort: levels }, { id: "fixture-second" }],
        allowedPresets: presets,
        commands: [{ name: recipe, description: "Fixture command" }],
      },
    ]);
    expect(await f.runtime.listExternalAgentSessionGroups()).toEqual(groups);
    expect(f.probe).toHaveBeenCalledTimes(1);
    const session = await f.create(mcpCount === 0 ? "default" : "read-only");
    await expect(session.compact()).rejects.toMatchObject({ code: "invalid_command" });
    expect(await session.reasoningEffortInfo()).toMatchObject({ current, available: levels });
    await session.setModel({ provider: recipe, model: "fixture-second" });
    await session.setReasoningEffort(change);
    await expect(session.setReasoningEffort("max")).rejects.toMatchObject({
      code: "invalid_command",
    });
    await expect(session.setPermissionPreset("bypass")).rejects.toMatchObject({
      code: "invalid_command",
    });
    const first = session.submit({ text: "queue-first" });
    await vi.waitFor(async () =>
      expect((await f.trace()).some((row) => row.method === "session/prompt")).toBe(true),
    );
    await session.enqueueInput("steer", { text: "second" });
    await expect(first).resolves.toBe("done");
    await vi.waitFor(async () =>
      expect((await f.trace()).filter((row) => row.method === "session/prompt")).toHaveLength(2),
    );
    const trace = await f.trace();
    const wireOrder = trace
      .map((row) => row.method)
      .filter((method) => method === "session/prompt" || method === "fixture.first-finished");
    expect(wireOrder).toEqual(["session/prompt", "fixture.first-finished", "session/prompt"]);
    expect(trace.filter((row) => row.method === "session/new").map((row) => row.mcpCount)).toEqual([
      0,
      mcpCount,
    ]);
    expect(trace).toContainEqual(
      expect.objectContaining({ configId: "model", value: "fixture-second" }),
    );
    expect(trace).toContainEqual(expect.objectContaining({ configId: effortId, value: change }));
    const modes = trace.filter((row) => row.configId === "mode").map((row) => row.value);
    expect(modes).toEqual(mcpCount === 0 ? [] : ["plan"]);
    await vi.waitFor(() =>
      expect(
        session.durableEvents().filter((event) => event.type === "external.turn_completed"),
      ).toHaveLength(2),
    );
    const events = session.durableEvents();
    const firstTurnEnd = events.findIndex((event) => event.type === "external.turn_completed");
    expect(firstTurnEnd).toBeGreaterThan(-1);
    const todos = replaySessionView(events.slice(0, firstTurnEnd + 1)).todos;
    expect(todos).toEqual(recipe === "omp" ? [{ text: "Check paths", status: "completed" }] : []);
    expect(replaySessionView(events).todos).toEqual([]);
    await session.setReasoningEffort(current);
    expect(await session.reasoningEffortInfo()).toMatchObject({ current });
    const latestConfig = session
      .durableEvents()
      .findLast((event) => event.type === "session.config_changed");
    assert(latestConfig !== undefined);
    expect(decodeDurableEvent(encodeDurableEvent(latestConfig))).toMatchObject({
      payload: { reasoningEffort: current },
    });
    if (mcpCount > 0) {
      await session.setPermissionPreset("default");
      const data = externalAgentSessionRecipe(recipe)?.session;
      expect(data?.mcpToolPrefixTemplate).toBeUndefined();
      expect(data?.todoTool).toBeUndefined();
      const unsubscribe = session.subscribe((event) => {
        if (event.type === "permission.requested") {
          void session.respondPermission(event.payload.requestId, {
            decision: "deny",
            externalOptionId: "deny",
          });
        }
      });
      await expect(session.submit({ text: "mcp" })).resolves.toBe("done");
      unsubscribe();
      expect(await f.trace()).toContainEqual(
        expect.objectContaining({
          method: "fixture.mcp-permission",
          choice: { outcome: { outcome: "selected", optionId: "deny" } },
        }),
      );
    } else {
      await session.close();
      const resumed = await f.runtime.resumeSession(session.id);
      sessions.push(resumed);
      await expect(resumed.submit({ text: "resumed" })).resolves.toBe("done");
      expect(await f.trace()).toContainEqual(
        expect.objectContaining({ method: "session/load", mcpCount: 0 }),
      );
      expect(JSON.stringify(resumed.durableEvents())).not.toContain("Already persisted transcript");
    }
  },
  15_000,
);

it("启动和恢复时忽略首个 prompt 之前的正文，保留 ACP 元数据", async () => {
  const f = await setup(["--startup"], false, true, { recipe: "pi" });
  const first = await f.create();
  await first.setModel({ provider: "pi", model: "fixture-second" });
  await expect(first.submit({ text: "initial" })).resolves.toBe("done");
  await first.close();
  const resumed = await f.runtime.resumeSession(first.id);
  sessions.push(resumed);
  await expect(resumed.submit({ text: "continued" })).resolves.toBe("done");
  const events = resumed.durableEvents();
  const updates = events.flatMap((event) =>
    event.type === "external.update" ? [event.payload.update] : [],
  );
  expect(
    updates
      .filter((item) => item.sessionUpdate === "agent_message_chunk")
      .map((item) => item.content),
  ).toEqual([
    { type: "text", text: "Fixture response: initial" },
    { type: "text", text: "Fixture response: continued" },
  ]);
  expect(updates.map((item) => item.sessionUpdate)).toEqual(
    expect.arrayContaining([
      "available_commands_update",
      "config_option_update",
      "usage_update",
      "session_info_update",
    ]),
  );
  const view = replaySessionView(events);
  expect(view.generatedTitle).toBe("Fixture title");
  expect(view.externalContextUsage).toEqual({ used: 9, size: 100 });
  expect(view.entries.flatMap((entry) => (entry.kind === "assistant" ? [entry.text] : []))).toEqual(
    ["Fixture response: initial", "Fixture response: continued"],
  );
}, 15_000);

it("计划获批后同步预设，合并两种通知与手动切换回推，并在重开后保持", async () => {
  const f = await setup([], false, true, { recipe: "omp" });
  const session = await f.create("read-only");
  const q = observeQuestions(session);
  const changes = () =>
    session
      .durableEvents()
      .flatMap((event) =>
        event.type === "session.config_changed" && event.payload.permissionPreset !== undefined
          ? [event.payload.permissionPreset]
          : [],
      );
  const running = session.submit({ text: "approve" });
  const question = await q.next();
  expect(session.state().config.permissionPreset).toBe("read-only");
  await session.respondQuestion(question.requestId, {
    answers: [{ selected: ["Approve and execute"] }],
  });
  await expect(running).resolves.toBe("done");
  expect(q.view.config.permissionPreset).toBe("default");
  expect(changes()).toEqual(["default"]);
  await session.setPermissionPreset("read-only");
  await session.submit({ text: "unmapped" });
  expect(changes()).toEqual(["default", "read-only"]);
  await session.setPermissionPreset("default");
  await session.submit({ text: "mode-only" });
  expect(session.state().config.permissionPreset).toBe("read-only");
  await session.submit({ text: "config-only" });
  expect(changes()).toEqual(["default", "read-only", "default", "read-only", "default"]);
  expect(
    (await f.trace()).filter((row) => row.configId === "mode").map((row) => row.value),
  ).toEqual(["plan", "plan", "default"]);
  q.unsubscribe();
  await session.close();
  const reopened = await f.runtime.resumeSession(session.id);
  sessions.push(reopened);
  expect(reopened.state().config.permissionPreset).toBe("default");
  await expect(reopened.submit({ text: "resume" })).resolves.toBe("done");
  expect(replaySessionView(reopened.durableEvents()).config.permissionPreset).toBe("default");
}, 15_000);

it("passes managed model variables only to the child process", async () => {
  vi.stubEnv("GEMINI_API_KEY", "fixture-only-model-key");
  vi.stubEnv("UNRELATED_FIXTURE_VAR", "fixture-unrelated");
  try {
    const f = await setup(["--check-env"], false, true, { recipe: "pi" });
    const groups = await f.runtime.listExternalAgentSessionGroups();
    const session = await f.create();
    await expect(session.submit({ text: "hello" })).resolves.toBe("done");
    const starts = (await f.trace()).filter((row) => row.method === "fixture.start");
    expect(starts).toHaveLength(2);
    expect(starts).toEqual(
      starts.map(() => expect.objectContaining({ envMatches: true, unrelatedAbsent: true })),
    );
    const persisted = await Promise.all(
      ["external-agents.json", "external-agent-models.json"].map((file) =>
        readFile(path.join(f.home, file), "utf8"),
      ),
    );
    expect(JSON.stringify([persisted, groups, session.durableEvents()])).not.toContain(
      "fixture-only-model-key",
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

it("额度只读取外部会话，并合并并发查询与六十秒内的重读", async () => {
  const f = await setup();
  const local = await f.runtime.createSession({ model: "fake/fake-1" });
  sessions.push(local);
  const session = await f.create();
  const quota = {
    groups: [{ name: "Models", windows: [{ label: "每周", remainingPercent: 72 }] }],
  };
  f.readSessionQuota.mockResolvedValueOnce(quota);
  const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
  try {
    await expect(local.readExternalQuota()).resolves.toBeNull();
    expect(f.readSessionQuota).not.toHaveBeenCalled();
    await expect(
      Promise.all([session.readExternalQuota(), session.readExternalQuota()]),
    ).resolves.toEqual([quota, quota]);
    clock.mockReturnValue(69_999);
    await expect(session.readExternalQuota()).resolves.toEqual(quota);
    expect(f.readSessionQuota).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(70_000);
    await expect(session.readExternalQuota()).resolves.toBeNull();
    expect(f.readSessionQuota).toHaveBeenCalledTimes(2);
    expect(f.openSession).not.toHaveBeenCalled();
    await expect(session.readExternalQuota()).resolves.toBeNull();
    expect(f.readSessionQuota).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});

const sampleQuota = {
  groups: [{ name: "Gemini", windows: [{ label: "每周", remainingPercent: 92 }] }],
};

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("设置页按名称读额度，只认已启用、已配置且配方声明 quota 的 agent", async () => {
  const f = await setup([], false, true, {
    agents: [
      {
        name: "opencode",
        command: process.execPath,
        args: ["acp"],
        enabled: true,
        managedAdapter: { recipe: "opencode" },
      },
      { name: "custom", command: process.execPath, args: [], enabled: true },
    ],
  });
  f.readSessionQuota.mockResolvedValueOnce(sampleQuota);
  await expect(f.runtime.readExternalAgentQuota({ name: "antigravity" })).resolves.toEqual(
    sampleQuota,
  );
  expect(f.readSessionQuota).toHaveBeenCalledTimes(1);
  expect(f.readSessionQuota.mock.calls[0]?.[0]).toMatchObject({
    name: "antigravity",
    command: process.execPath,
  });
  expect(f.readSessionQuota.mock.calls[0]?.[1]).toEqual(
    externalAgentSessionRecipe("antigravity")?.session.quota,
  );
  for (const name of ["opencode", "custom", "claude-code", "missing"]) {
    await expect(f.runtime.readExternalAgentQuota({ name })).resolves.toBeNull();
  }
  await f.runtime.setExternalAgentEnabled({ name: "antigravity", enabled: false });
  await expect(f.runtime.readExternalAgentQuota({ name: "antigravity" })).resolves.toBeNull();
  expect(f.readSessionQuota).toHaveBeenCalledTimes(1);
});

it("连接器不支持额度或读取命令失败时返回 null", async () => {
  const unsupported = await setup([], false, true, { quota: false });
  await expect(
    unsupported.runtime.readExternalAgentQuota({ name: "antigravity" }),
  ).resolves.toBeNull();
  const failing = await setup();
  failing.readSessionQuota.mockRejectedValueOnce(new Error("exit 1"));
  await expect(failing.runtime.readExternalAgentQuota({ name: "antigravity" })).resolves.toBeNull();
  expect(failing.readSessionQuota).toHaveBeenCalledTimes(1);
});

it("两个会话与设置页共用缓存：六十秒内只启动一次命令，并发合并，过期后重读", async () => {
  const f = await setup();
  const a = await f.create();
  const b = await f.create();
  const pending = deferred<typeof sampleQuota | null>();
  f.readSessionQuota.mockReturnValueOnce(pending.promise);
  const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
  try {
    const reads = Promise.all([
      a.readExternalQuota(),
      b.readExternalQuota(),
      f.runtime.readExternalAgentQuota({ name: "antigravity" }),
    ]);
    pending.resolve(sampleQuota);
    await expect(reads).resolves.toEqual([sampleQuota, sampleQuota, sampleQuota]);
    clock.mockReturnValue(69_999);
    await expect(
      Promise.all([
        b.readExternalQuota(),
        f.runtime.readExternalAgentQuota({ name: "antigravity" }),
      ]),
    ).resolves.toEqual([sampleQuota, sampleQuota]);
    expect(f.readSessionQuota).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(70_000);
    await expect(f.runtime.readExternalAgentQuota({ name: "antigravity" })).resolves.toBeNull();
    await expect(a.readExternalQuota()).resolves.toBeNull();
    expect(f.readSessionQuota).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});

it("会话关闭后自己不再收到结果，其他读取者不受影响", async () => {
  const f = await setup();
  const a = await f.create();
  const b = await f.create();
  const pending = deferred<typeof sampleQuota | null>();
  f.readSessionQuota.mockReturnValueOnce(pending.promise);
  const fromA = a.readExternalQuota();
  const fromB = b.readExternalQuota();
  const fromSettings = f.runtime.readExternalAgentQuota({ name: "antigravity" });
  sessions.splice(sessions.indexOf(a), 1);
  await a.close();
  await expect(fromA).resolves.toBeNull();
  expect(f.readSessionQuota.mock.calls[0]?.[2].aborted).toBe(false);
  pending.resolve(sampleQuota);
  await expect(Promise.all([fromB, fromSettings])).resolves.toEqual([sampleQuota, sampleQuota]);
  expect(f.readSessionQuota).toHaveBeenCalledTimes(1);
});

it("停用后再启用、改命令后都不返回旧键的数据", async () => {
  const f = await setup();
  f.readSessionQuota.mockResolvedValueOnce(sampleQuota);
  await expect(f.runtime.readExternalAgentQuota({ name: "antigravity" })).resolves.toEqual(
    sampleQuota,
  );
  await f.runtime.setExternalAgentEnabled({ name: "antigravity", enabled: false });
  await f.runtime.setExternalAgentEnabled({ name: "antigravity", enabled: true });
  await expect(f.runtime.readExternalAgentQuota({ name: "antigravity" })).resolves.toBeNull();
  expect(f.readSessionQuota).toHaveBeenCalledTimes(2);

  const inflight = deferred<typeof sampleQuota | null>();
  f.readSessionQuota.mockReturnValueOnce(inflight.promise);
  const agent = (await f.runtime.describeExternalAgents()).agents.find(
    (entry) => entry.name === "antigravity",
  );
  assert(agent !== undefined);
  const command = path.join(path.dirname(process.execPath), "agy-other.exe");
  await f.runtime.saveExternalAgent({
    mode: "replace",
    name: "antigravity",
    config: {
      command,
      args: agent.args,
      enabled: true,
      managedAdapter: agent.managedAdapter,
    },
  });
  const pendingRead = f.runtime.readExternalAgentQuota({ name: "antigravity" });
  expect(f.readSessionQuota).toHaveBeenCalledTimes(3);
  expect(f.readSessionQuota.mock.calls[2]?.[0]).toMatchObject({ command });
  await f.runtime.setExternalAgentEnabled({ name: "antigravity", enabled: false });
  inflight.resolve(sampleQuota);
  await expect(pendingRead).resolves.toBeNull();
});

it("Runtime 关闭中止进行中的额度读取", async () => {
  const f = await setup();
  f.readSessionQuota.mockImplementationOnce(
    (_config, _spec, signal) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            resolve(null);
          },
          { once: true },
        );
      }),
  );
  const read = f.runtime.readExternalAgentQuota({ name: "antigravity" });
  await f.runtime.close();
  await expect(read).resolves.toBeNull();
  expect(f.readSessionQuota.mock.calls[0]?.[2].aborted).toBe(true);
});

it("外部 Turn 按序发送插话，排队等下一轮，实时和重放分段一致", async () => {
  const f = await setup();
  const session = await f.create();
  const view = replaySessionView(session.durableEvents());
  session.subscribe((event) => reduceSessionView(view, event));
  const running = session.submit({ text: "steering-start" });
  await vi.waitFor(
    () => expect(view.entries).toContainEqual(expect.objectContaining({ text: "before steer" })),
    { timeout: 6_000 },
  );
  await session.enqueueInput("queue", { text: "queued next turn" });
  const edit = await session.enqueueInput("queue", { text: "edit to steer" });
  await session.enqueueInput("steer", { text: "first steer" });
  await session.updateInput(edit.id, { mode: "steer" });
  await expect(running).resolves.toBe("done");
  const events = session.durableEvents();
  expect(events.filter((event) => event.type === "turn.started")).toHaveLength(2);
  expect(
    events.filter((event) => event.type === "external.turn_completed")[0]?.payload,
  ).toMatchObject({
    stopReason: "end_turn",
    usage: { inputTokens: 30, outputTokens: 20 },
  });
  const replayed = replaySessionView(events);
  expect(view.entries).toEqual(replayed.entries);
  const turns = replayed.entries.filter(
    (entry) => entry.kind === "assistant" || entry.kind === "user",
  );
  expect(turns.slice(0, 6)).toMatchObject([
    { kind: "user", content: [{ text: "steering-start" }] },
    { kind: "assistant", text: "before steer" },
    { kind: "user", steer: true, content: [{ text: "first steer" }] },
    { kind: "user", steer: true, content: [{ text: "edit to steer" }] },
    { kind: "assistant" },
    { kind: "user", content: [{ text: "queued next turn" }] },
  ]);
  expect(
    (await f.trace()).filter((row) => row.method === "session/prompt").map((row) => row.prompt),
  ).toEqual(
    ["steering-start", "first steer", "edit to steer", "queued next turn"].map((text) => [
      { type: "text", text },
    ]),
  );
}, 15_000);

it("首请求发出前已经排入的插话紧接首请求发送", async () => {
  const f = await setup();
  const session = await f.create();
  const running = session.submit({ text: "steering-start" });
  await session.enqueueInput("steer", { text: "early steer" });
  await expect(running).resolves.toBe("done");
  expect(session.durableEvents().filter((event) => event.type === "turn.started")).toHaveLength(1);
  const promptTexts = (await f.trace())
    .filter((row) => row.method === "session/prompt")
    .map((row) => row.prompt);
  expect(promptTexts).toEqual(
    ["steering-start", "early steer"].map((text) => [{ type: "text", text }]),
  );
});

it("等待权限时保留插话，实际回写 ACP 答复后再发送", async () => {
  const f = await setup();
  const session = await f.create();
  const requested = Promise.withResolvers<string>();
  session.subscribe((event) => {
    if (event.type === "permission.requested") requested.resolve(event.payload.requestId);
  });
  const running = session.submit({ text: "steering-start-permission" });
  const id = await requested.promise;
  await session.enqueueInput("steer", { text: "after permission" });
  expect(session.pendingInputs().items).toHaveLength(1);
  await session.respondPermission(id, { decision: "allow", externalOptionId: "allow" });
  await expect(running).resolves.toBe("done");
  expect(session.pendingInputs().items).toHaveLength(0);
  const rows = (await f.trace()).filter((row) =>
    ["session/prompt", "fixture.permission"].includes(row.method),
  );
  expect(rows.map((row) => row.method)).toEqual([
    "session/prompt",
    "fixture.permission",
    "session/prompt",
  ]);
  expect(session.durableEvents().filter((event) => event.type === "turn.started")).toHaveLength(1);
});

it("插话落盘后开始等待确认，中断时警告且不重发", async () => {
  const f = await setup();
  const open = f.openSession.getMockImplementation();
  assert(open !== undefined);
  let requestPermission: (() => void) | undefined;
  f.openSession.mockImplementationOnce(async (options) => {
    const handle = await open(options);
    let waiting = false;
    vi.spyOn(handle, "waitingForReply", "get").mockImplementation(() => waiting);
    requestPermission = () => {
      // Inject the permission at the durable message boundary to avoid timing the fixture process.
      waiting = true;
      void options
        .onPermissionRequest({
          toolCallId: "permission-after-steer-log",
          title: "Fixture permission",
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        })
        .then(() => {
          waiting = false;
          options.onInteractionSettled?.();
        });
    };
    return handle;
  });
  const session = await f.create();
  const waiting = Promise.withResolvers<undefined>();
  const warnings: string[] = [];
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message.user" && event.payload.steer === true) requestPermission?.();
    if (event.type === "runtime.status" && event.payload.status === "waiting_permission") {
      waiting.resolve(undefined);
    }
    if (event.type === "runtime.warning") warnings.push(event.payload.code);
  });
  const running = session.submit({ text: "cancel" });
  try {
    await session.enqueueInput("steer", { text: "unsent steer" });
    await waiting.promise;
    session.interrupt();
    await expect(running).resolves.toBe("aborted");
    expect(warnings).toEqual(["external_steer_failed"]);
    expect(session.pendingInputs().items).toEqual([]);
    expect(session.durableEvents()).toContainEqual(
      expect.objectContaining({
        type: "message.user",
        payload: expect.objectContaining({
          steer: true,
          content: [{ type: "text", text: "unsent steer" }],
        }),
      }),
    );
    expect((await f.trace()).filter((row) => row.method === "session/prompt")).toHaveLength(1);
  } finally {
    unsubscribe();
    session.interrupt();
  }
}, 15_000);

it.each(["--steer-cancel", "--steer-stall"])(
  "两个在途请求只发送一次 cancel（%s）",
  async (flag) => {
    const f = await setup([flag]);
    const session = await f.create();
    const running = session.submit({ text: "steering-start" });
    await session.enqueueInput("steer", { text: "kill me too" });
    await vi.waitFor(async () =>
      expect((await f.trace()).filter((row) => row.method === "session/prompt")).toHaveLength(2),
    );
    session.interrupt();
    session.interrupt();
    await expect(running).resolves.toBe("aborted");
    expect((await f.trace()).filter((row) => row.method === "session/cancel")).toHaveLength(1);
    const completed = session
      .durableEvents()
      .filter((event) => event.type === "external.turn_completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]?.payload).toMatchObject({ stopReason: "cancelled" });
    if (flag === "--steer-stall") {
      await session.submit({ text: "after forced close" });
      expect((await f.trace()).some((row) => row.method === "session/resume")).toBe(true);
    } else {
      expect(completed[0]?.payload.usage).toMatchObject({ inputTokens: 19, outputTokens: 1 });
    }
  },
  15_000,
);

it("插话失败保留消息并继续首个请求", async () => {
  const f = await setup();
  const session = await f.create();
  const warnings: string[] = [];
  session.subscribe((event) => {
    if (event.type === "runtime.warning") warnings.push(event.payload.code);
  });
  const running = session.submit({ text: "steering-start" });
  await session.enqueueInput("steer", { text: "steer-reject" });
  await expect(running).resolves.toBe("done");
  expect(warnings).toContain("external_steer_failed");
  expect(replaySessionView(session.durableEvents()).entries).toContainEqual(
    expect.objectContaining({
      kind: "user",
      steer: true,
      content: [{ type: "text", text: "steer-reject" }],
    }),
  );
});

it("首个请求失败取消在途插话，已经写入的消息保留", async () => {
  const f = await setup(["--steer-primary-error"]);
  const session = await f.create();
  const running = session.submit({ text: "steering-start" });
  await session.enqueueInput("steer", { text: "overlapping steer" });
  await expect(running).resolves.toBe("error");
  expect((await f.trace()).filter((row) => row.method === "session/cancel")).toHaveLength(1);
  expect(session.durableEvents().at(-1)).toMatchObject({
    type: "external.turn_completed",
    payload: { stopReason: "error" },
  });
  expect(replaySessionView(session.durableEvents()).entries).toContainEqual(
    expect.objectContaining({ kind: "user", steer: true }),
  );
});

it("Turn 收束边界收到的插话启动下一轮", async () => {
  const f = await setup();
  const session = await f.create();
  const received = Promise.withResolvers<Promise<unknown>>();
  const unsubscribe = session.subscribe((event) => {
    if (event.type !== "external.turn_completed") return;
    unsubscribe();
    received.resolve(session.enqueueInput("steer", { text: "next turn" }));
  });
  await session.submit({ text: "first turn" });
  await received.promise;
  await vi.waitFor(() =>
    expect(
      session.durableEvents().filter((event) => event.type === "external.turn_completed"),
    ).toHaveLength(2),
  );
  expect(
    replaySessionView(session.durableEvents())
      .entries.filter((entry) => entry.kind === "user")
      .map((entry) => entry.steer),
  ).toEqual([undefined, undefined]);
});

it("未声明 steering 的配方保持轮末送达", async () => {
  const recipe = externalAgentSessionRecipe("antigravity")?.session;
  assert(recipe !== undefined);
  const previous = recipe.steering;
  recipe.steering = undefined;
  try {
    const f = await setup();
    const session = await f.create();
    const running = session.submit({ text: "steering-start" });
    await session.enqueueInput("steer", { text: "after turn" });
    await running;
    expect(session.durableEvents().filter((event) => event.type === "turn.started")).toHaveLength(
      2,
    );
    expect(
      session
        .durableEvents()
        .some((event) => event.type === "message.user" && event.payload.steer === true),
    ).toBe(false);
  } finally {
    recipe.steering = previous;
  }
}, 15_000);

function observeQuestions(session: RuntimeSession) {
  const view = replaySessionView(session.durableEvents());
  const status: string[] = [];
  const unsubscribe = session.subscribe((event) => {
    reduceSessionView(view, event);
    if (event.type === "runtime.status") status.push(event.payload.status);
  });
  function next(previous?: string) {
    return vi.waitFor(
      () => {
        const value = view.pendingQuestion;
        assert(value?.external === true && value.requestId !== previous);
        return value;
      },
      { timeout: 6_000 },
    );
  }
  return { view, status, unsubscribe, next };
}

it("结构化提问等待回复、回填配对字段，并按 toolCallId 合并重放", async () => {
  const f = await setup();
  const session = await f.create();
  const q = observeQuestions(session);
  const running = session.submit({ text: "question-start" });
  const request = await q.next();
  expect(request.questions).toEqual([
    {
      question: "Red or Blue?",
      options: [{ label: "Red" }, { label: "Blue" }],
      allowAttachments: false,
    },
  ]);
  expect(q.status.at(-1)).toBe("waiting_user");
  await expect(
    session.respondQuestion(request.requestId, { answers: [{ selected: ["outside"] }] }),
  ).rejects.toThrow();
  await expect(
    session.respondQuestion(request.requestId, {
      answers: [{ attachments: [], selected: [], text: "Mint" }],
    }),
  ).rejects.toThrow();
  await session.respondQuestion(request.requestId, {
    answers: [{ selected: ["Blue"], text: "Mint" }],
  });
  await expect(running).resolves.toBe("done");
  q.unsubscribe();
  expect(q.status).toContain("thinking");
  const events = session.durableEvents();
  expect(events.filter((event) => event.type === "external.question")).toEqual([
    expect.objectContaining({
      payload: expect.objectContaining({ action: "accept", toolCallId: "fixture-question-a" }),
    }),
  ]);
  const screen = replaySessionView(
    events.map((event) => decodeDurableEvent(encodeDurableEvent(event))),
  );
  expect(screen.entries.filter((entry) => entry.kind === "tool")).toEqual([
    expect.objectContaining({
      name: "ask_user",
      status: "ok",
      result: expect.objectContaining({ modelContent: "问：Red or Blue?\n答：Blue；补充：Mint" }),
    }),
  ]);
  expect(q.view.entries).toEqual(screen.entries);
  expect((await f.trace()).find((row) => row.method === "fixture.elicitation")).toMatchObject({
    action: "accept",
    content: { q1: "2", q1_other: "Mint" },
  });
}, 15_000);

it("非法数值重问，并发表单依次等待，拒绝全部问题可继续", async () => {
  const f = await setup();
  const session = await f.create();
  const q = observeQuestions(session);
  const attempt = session.submit({ text: "question-start required" });
  let request = await q.next();
  await session.respondQuestion(request.requestId, {
    answers: [
      { selected: [], text: "2.5" },
      { selected: [], text: "Mint" },
    ],
  });
  request = await q.next(request.requestId);
  await session.respondQuestion(request.requestId, {
    answers: [
      { selected: [], text: "3" },
      { selected: [], text: "Mint" },
    ],
  });
  await expect(attempt).resolves.toBe("done");
  const parallel = session.submit({ text: "question-start parallel" });
  request = await q.next();
  await session.respondQuestion(request.requestId, { answers: [{ declined: true }] });
  request = await q.next(request.requestId);
  await session.respondQuestion(request.requestId, { answers: [{ selected: ["Red"] }] });
  await expect(parallel).resolves.toBe("done");
  q.unsubscribe();
  expect((await f.trace()).filter((row) => row.method === "fixture.elicitation")).toEqual([
    expect.objectContaining({ action: "accept", content: { amount: 3, text: "Mint" } }),
    expect.objectContaining({ action: "decline" }),
    expect.objectContaining({ action: "accept", content: { q1: "1" } }),
  ]);
}, 15_000);

it("中断、未知字段和无人值守都结清表单", async () => {
  const f = await setup();
  const session = await f.create();
  const q = observeQuestions(session);
  const running = session.submit({ text: "question-start" });
  await q.next();
  await session.interrupt();
  await expect(running).resolves.toBe("aborted");
  expect(q.view.pendingQuestion).toBeUndefined();
  await expect(session.submit({ text: "question-start unsupported" })).resolves.toBe("done");
  expect(
    (await f.trace()).filter((row) => row.method === "fixture.elicitation").at(-1),
  ).toMatchObject({ action: "cancel" });
  q.unsubscribe();
  const offline = await setup([], false, false);
  const unattended = await offline.create();
  await expect(unattended.submit({ text: "question-start" })).resolves.toBe("done");
  expect((await offline.trace()).find((row) => row.method === "fixture.elicitation")).toMatchObject(
    { action: "cancel" },
  );
}, 20_000);

it("外部进程退出后结算仍在等待的提问", async () => {
  const f = await setup();
  const session = await f.create();
  const q = observeQuestions(session);
  const running = session.submit({ text: "question-start exit" });
  await q.next();
  expect(await running).toBe("error");
  expect(q.view.pendingQuestion).toBeUndefined();
  expect(session.durableEvents()).toContainEqual(
    expect.objectContaining({
      type: "external.question",
      payload: expect.objectContaining({ action: "cancel" }),
    }),
  );
  q.unsubscribe();
}, 15_000);

it("模型探测失败可重试，已有成功缓存时保留上次结果", async () => {
  const f = await setup();
  const timeout = {
    ok: false,
    configOptions: [],
    durationMs: 30_000,
    error: { code: "timeout", message: "Fixture timeout" },
  };
  f.probe.mockResolvedValueOnce(timeout);
  const missing = await f.runtime.listExternalAgentSessionGroups();
  expect(missing).toMatchObject([{ models: [], error: { code: "timeout" } }]);
  expect(f.probe).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ timeoutMs: 30_000 }),
  );
  const loaded = await f.runtime.listExternalAgentSessionGroups();
  expect(loaded).toMatchObject([{ models: [{ id: "fixture-model" }, { id: "fixture-second" }] }]);
  f.probe.mockResolvedValueOnce(timeout);
  expect(await f.runtime.listExternalAgentSessionGroups({ refresh: true })).toEqual(loaded);
  expect(await f.runtime.listExternalAgentSessionGroups()).toEqual(loaded);
  expect(f.probe).toHaveBeenCalledTimes(3);
});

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
  await session.compact();
  expect((await f.trace()).filter((row) => row.method === "session/prompt").at(-1)?.prompt).toEqual(
    [{ type: "text", text: "/compact" }],
  );
  expect(session.durableEvents().some((event) => event.type === "context.compacted")).toBe(false);
  expect(session.durableEvents().some((event) => event.type === "message.assistant")).toBe(false);
});

it("进程退出后恢复原会话和 MCP，更换令牌且不重放历史", async () => {
  const f = await setup();
  const session = await f.create();
  expect(await session.submit({ text: "exit" })).toBe("error");
  expect(await session.submit({ text: "mcp" })).toBe("done");
  const rows = await f.trace();
  const original = rows.find((row) => row.method === "session/new" && row.mcpCount === 1);
  const resumed = rows.find((row) => row.method === "session/resume");
  expect(resumed).toMatchObject({ mcpCount: 1, keys: ["sessionId", "cwd", "mcpServers"] });
  expect(resumed?.pid).not.toBe(original?.pid);
  expect(rows.filter((row) => row.method === "session/prompt").map((row) => row.prompt)).toEqual([
    [{ type: "text", text: "exit" }],
    [{ type: "text", text: "mcp" }],
  ]);
  const originalServer = f.openSession.mock.calls[0]?.[0].mcpServers[0];
  const resumedServer = f.openSession.mock.calls[1]?.[0].mcpServers[0];
  assert(originalServer !== undefined && resumedServer !== undefined);
  expect(resumedServer).toMatchObject({
    name: originalServer.name,
    command: originalServer.command,
    args: originalServer.args,
  });
  const originalToken = originalServer.env.NOCTURNE_SESSION_MCP_TOKEN;
  const resumedToken = resumedServer.env.NOCTURNE_SESSION_MCP_TOKEN;
  assert(originalToken !== undefined && resumedToken !== undefined);
  expect(resumedToken === originalToken).toBe(false);
  expect(JSON.stringify(session.durableEvents()).includes(resumedToken)).toBe(false);
  expect(session.durableEvents()).toContainEqual(
    expect.objectContaining({
      type: "tool.completed",
      payload: expect.objectContaining({ name: "note_write", status: "ok" }),
    }),
  );
});

it("映射四档预设，bypass 进出分别重启并恢复 MCP", async () => {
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
    1, 1,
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
        name: "edit_file",
        result: expect.objectContaining({
          output: {
            files: [
              { path: expect.stringMatching(/notes\.txt$/), diff: expect.stringContaining("+new") },
            ],
          },
        }),
      }),
    ]),
  );
  expect(
    view.entries.filter((entry) => entry.kind === "tool" && entry.callId.startsWith("host-note-")),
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
        externalToolCallId: expect.stringMatching(/^host-note-/),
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
  const { promise: answered, resolve, reject } = Promise.withResolvers<undefined>();
  const unsubscribe = session.subscribe((event) => {
    if (event.type !== "permission.requested") return;
    void session
      .respondPermission(event.payload.requestId, {
        decision: "allow",
        externalOptionId: "allow",
      })
      .then(() => {
        resolve(undefined);
      }, reject);
  });
  await Promise.all([answered, session.submit({ text: "permission" })]);
  unsubscribe();
  expect(session.durableEvents()).toContainEqual(
    expect.objectContaining({
      type: "permission.requested",
      payload: expect.objectContaining({
        externalTool: expect.objectContaining({
          kind: "edit",
          paths: [expect.stringMatching(/notes\.txt$/)],
        }),
        externalOptions: [
          { optionId: "allow", kind: "allow_once", name: "Allow" },
          { optionId: "deny", kind: "reject_once", name: "Deny" },
        ],
      }),
    }),
  );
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
    outcome: { outcome: "selected", optionId: "allow" },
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
