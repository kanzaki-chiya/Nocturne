import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, assert, expect, it, vi } from "vitest";
import {
  createPlatform,
  createRuntime,
  FakeProvider,
  type FakeScript,
  type McpConnector,
  type ToolDefinition,
  loadConfig,
  type RuntimeSession,
} from "@nocturne/core";
import {
  decodeDurableEvent,
  encodeDurableEvent,
  externalAgentSessionRecipe,
  type ExternalAgentProbeResult,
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
  options: {
    agents?: Record<string, unknown>[];
    quota?: boolean;
    recipe?: string;
    scripts?: FakeScript[];
    mcp?: McpConnector;
    search?: "always" | "never";
    allowBrowser?: boolean;
  } = {},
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
      ...(options.search ? { mcp: { toolSearch: options.search } } : {}),
      ...(options.allowBrowser
        ? {
            permissions: {
              rules: [{ kind: "mcp", pattern: "desktop_browser/*", action: "allow" }],
            },
          }
        : {}),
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
  const provider = new FakeProvider(
    options.scripts
      ? { handler: () => options.scripts?.shift() ?? normal(), roleHandler: normal }
      : { handler: normal },
  );
  const runtime = await createRuntime({
    config,
    cwd,
    sessionsDir: path.join(home, "sessions"),
    mcp: options.mcp,
    interactive,
    providers: [provider],
    ...(options.scripts ? { subagent: { background: true } } : {}),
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
            cwd?: string;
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
  return {
    runtime,
    openSession,
    probe,
    readSessionQuota,
    create,
    normal,
    provider,
    trace,
    hookPath,
    home,
    cwd,
  };
}

function calls(...tools: [string, unknown][]): FakeScript {
  return [
    ...tools.map(([name, input], i) => ({
      type: "tool_call" as const,
      toolCallId: `${name}-${i}`,
      name,
      input,
    })),
    { type: "finish", reason: "tool_calls" },
  ];
}

const external = "antigravity/fixture-model";
const browserNames = [
  "open",
  "navigate",
  "screenshot",
  "read",
  "click",
  "type",
  "press",
  "scroll",
  "wait",
  "back",
  "forward",
  "list_tabs",
  "close_tab",
].map((n) => `mcp__desktop_browser__${n}`);
const openBrowser = "mcp__desktop_browser__open";
const testImage = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aTskAAAAASUVORK5CYII=",
  "base64",
);

function browserSource() {
  const calls: { actor: string; bound: string; turn: string; id: string; name: string }[] = [];
  const state = {
    ready: true,
    connected: true,
    hold: false,
    owner: "",
    images: [testImage] as Buffer[],
    /** 每个会话当前的轮次标识；外壳按它封锁和恢复 */
    turns: new Map<string, string>(),
    cancelled: "",
  };
  const release = Promise.withResolvers<undefined>();
  const start = vi.fn(async (signal?: AbortSignal) => {
    if (state.hold && !signal?.aborted)
      await new Promise<void>((resolve) =>
        signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
  });
  const mcp: McpConnector = {
    probe: async () => {
      throw new Error("unexpected probe");
    },
    async open(scope) {
      let applied = false;
      let count = 0;
      const renewBrowser = () => {
        state.turns.set(scope.sessionId, `${scope.sessionId}/${++count}`);
      };
      const tools: ToolDefinition[] = [...browserNames, "fixture_picture"].map((name) => ({
        name,
        description: name,
        inputSchema: { type: "object", properties: {} },
        origin: "mcp",
        traits: { mutates: true, concurrencySafe: false, externalAgentExposed: true },
        permissionSubjects: () => [
          { kind: "mcp", target: `desktop_browser/${name.split("__").at(-1)}` },
        ],
        async execute(input, ctx) {
          calls.push({
            actor: ctx.sessionId,
            bound: scope.sessionId,
            turn: ctx.turnId,
            id: ctx.callId,
            name,
          });
          if ((input as { wait?: boolean }).wait)
            await Promise.race([
              release.promise,
              new Promise<void>((resolve) =>
                ctx.signal.addEventListener("abort", () => resolve(), { once: true }),
              ),
            ]);
          if (state.cancelled && state.cancelled === state.turns.get(scope.sessionId))
            return {
              status: "error",
              error: { code: "user_cancelled", message: "cancelled" },
              modelContent: "cancelled",
            };
          if (!state.connected)
            return {
              status: "error",
              error: { code: "mcp_unavailable", message: "offline" },
              modelContent: "offline",
            };
          if (name === openBrowser && !state.owner) state.owner = ctx.sessionId;
          if (name.endsWith("__read") && state.owner !== ctx.sessionId)
            return {
              status: "error",
              error: { code: "tab_not_owned", message: "foreign" },
              modelContent: "foreign",
            };
          if (name.endsWith("screenshot") || name === "fixture_picture")
            return {
              status: "ok",
              modelContent: "x".repeat(40000),
              attachments: state.images.map((data) => ({ data, mimeType: "image/png" })),
            };
          return { status: "ok", modelContent: "first" };
        },
      }));
      return {
        startup: async () => undefined,
        prepareExternalTurn: async (signal, options) => {
          if (options?.renewBrowser ?? true) renewBrowser();
          await start(signal);
        },
        renewBrowser,
        reconcile: async () => undefined,
        status: () => [],
        tools: () => (applied ? tools : []),
        applyPendingTools() {
          const add = !applied && state.ready ? tools : [];
          applied ||= state.ready;
          return { add, remove: [] };
        },
        close: async () => undefined,
      };
    },
  };
  return { mcp, state, calls, release, start };
}

async function browserTurn(
  preset = "bypass",
  search: "always" | "never" = "always",
  allowBrowser = false,
) {
  const source = browserSource();
  const f = await setup([], false, true, { mcp: source.mcp, search, allowBrowser });
  const s = await f.create(preset);
  const turn = s.submit({ text: "cancel" });
  await vi.waitFor(async () =>
    expect((await f.trace()).some((row) => row.method === "session/prompt")).toBe(true),
  );
  const options = f.openSession.mock.calls[0]?.[0];
  assert.isDefined(options);
  const env = options.mcpServers[0]?.env;
  assert.isDefined(env);
  assert.isDefined(env.NOCTURNE_SESSION_MCP_ENDPOINT);
  const socket = createConnection(env.NOCTURNE_SESSION_MCP_ENDPOINT);
  const lines = createInterface({ input: socket });
  const iterator = lines[Symbol.asyncIterator]();
  let id = 0;
  const send = (method: string, params: unknown = {}) =>
    socket.write(`${JSON.stringify({ id: ++id, method, params })}\n`);
  const read = async () =>
    JSON.parse((await iterator.next()).value as string) as {
      id: number;
      error?: { code: string };
      result?: {
        isError: boolean;
        modelContent: string;
        tools: { name: string }[];
        images?: { type: string; mimeType: string; data: string }[];
      };
    };
  send("auth", { token: env.NOCTURNE_SESSION_MCP_TOKEN });
  await read();
  const call = (name = openBrowser, args: unknown = {}) =>
    send("tools.call", { name, arguments: args });
  return {
    ...source,
    s,
    turn,
    options,
    send,
    read,
    call,
    close: () => {
      socket.destroy();
      lines.close();
    },
  };
}

it.each(["always", "never"] as const)(
  "browser exposure, trusted caller and idle rejection (%s)",
  async (search) => {
    const f = await browserTurn("bypass", search);
    try {
      f.send("tools.list");
      const names = (await f.read()).result?.tools.map((t) => t.name);
      expect(names).toEqual(expect.arrayContaining(browserNames));
      expect(names).not.toContain("mcp_call");
      expect(names).not.toContain("mcp_search");
      await f.options.onUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "other",
        name: `mcp_nocturne_${openBrowser}`,
        status: "in_progress",
      });
      f.call(openBrowser, { sessionId: "other", turnId: "other", callId: "other" });
      expect((await f.read()).result?.isError).toBe(false);
      expect(f.calls[0]).toMatchObject({
        actor: f.s.id,
        bound: f.s.id,
        turn: f.s.durableEvents().find((e) => e.type === "turn.started")?.turnId,
        id: expect.stringMatching(/^ext-mcp-/),
      });
      f.s.interrupt();
      await f.turn;
      f.call();
      expect((await f.read()).error?.code).toBe("cancelled");
      expect(f.calls).toHaveLength(1);
    } finally {
      f.close();
      f.s.interrupt();
      await f.turn;
    }
  },
);

it("browser startup wait can be interrupted before launch", async () => {
  const source = browserSource();
  source.state.hold = true;
  const f = await setup([], false, true, { mcp: source.mcp });
  const s = await f.create();
  const turn = s.submit({ text: "cancel" });
  try {
    await vi.waitFor(() => expect(source.start).toHaveBeenCalled());
  } finally {
    s.interrupt();
    await turn;
  }
  expect(f.openSession).not.toHaveBeenCalled();
});

it("browser late readiness resumes once, temporary disconnect keeps tools", async () => {
  const source = browserSource();
  source.state.ready = false;
  const f = await setup(["--resident"], false, true, { mcp: source.mcp, search: "always" });
  const s = await f.create("bypass");
  for (const [ready, connected] of [
    [false, true],
    [true, true],
    [true, false],
    [true, true],
  ] as const) {
    Object.assign(source.state, { ready, connected });
    await s.submit({ text: "fixture-browser" });
  }
  const lists = (await f.trace()).filter((r) => r.method === "fixture.mcp-tools");
  expect(lists[0]?.names).not.toContain(openBrowser);
  expect(lists.slice(2).map((r) => r.names?.includes(openBrowser))).toEqual(Array(6).fill(true));
  expect(f.openSession).toHaveBeenCalledTimes(2);
  expect(f.openSession.mock.calls[1]?.[0].resumeSessionId).toBe("fixture-agy-session");
  expect(
    s
      .durableEvents()
      .flatMap((e) =>
        e.type === "tool.completed" && e.payload.name === openBrowser ? [e.payload.status] : [],
      ),
  ).toEqual(["ok", "error", "ok"]);
});

it.each(["default", "auto-edit", "read-only", "bypass", "rule"])(
  "browser permission and session grant (%s)",
  async (preset) => {
    const f = await browserTurn(
      preset === "rule" ? "default" : preset,
      "always",
      preset === "rule",
    );
    const prompts: string[] = [];
    f.s.subscribe((e) => {
      if (e.type === "permission.requested") {
        prompts.push(e.payload.requestId);
        void f.s.respondPermission(e.payload.requestId, { decision: "allow", remember: "session" });
      }
    });
    try {
      const name = `mcp_nocturne_${openBrowser}`;
      const choice = await f.options.onPermissionRequest({
        toolCallId: "browser",
        name,
        options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
      });
      expect(choice).toEqual({ outcome: "selected", optionId: "yes" });
      for (let i = 0; i < 2; i++) {
        f.call();
        expect((await f.read()).result?.isError).toBe(false);
      }
      expect(prompts).toHaveLength(["bypass", "rule"].includes(preset) ? 0 : 1);
      expect(f.calls).toHaveLength(2);
    } finally {
      f.close();
      f.s.interrupt();
      await f.turn;
    }
  },
);

it.each([false, true])("browser serial queue interrupt=%s", async (interrupt) => {
  const f = await browserTurn();
  try {
    f.call(openBrowser, { wait: true });
    f.call();
    f.send("tools.list");
    expect((await f.read()).id).toBe(4);
    await vi.waitFor(() => expect(f.calls).toHaveLength(1));
    if (interrupt) {
      f.s.interrupt();
      f.call();
    }
    f.release.resolve(undefined);
    await f.read();
    await f.read();
    if (interrupt) await f.read();
    expect(f.calls).toHaveLength(interrupt ? 1 : 2);
  } finally {
    f.release.resolve(undefined);
    f.close();
    f.s.interrupt();
    await f.turn;
  }
});

it.each(["client", "socket", "acp"])(
  "browser %s cancellation withdraws confirmation",
  async (source) => {
    const f = await browserTurn("default");
    let requestId = "";
    let resolved = false;
    f.s.subscribe((e) => {
      if (e.type === "permission.requested") requestId = e.payload.requestId;
      if (e.type === "permission.resolved" && e.payload.requestId === requestId) resolved = true;
    });
    try {
      const toolCallId = "pending";
      await f.options.onUpdate({
        sessionUpdate: "tool_call",
        toolCallId,
        name: `mcp_nocturne_${openBrowser}`,
        kind: "other",
        title: openBrowser,
        status: "in_progress",
      });
      f.call();
      await vi.waitFor(() => expect(requestId).not.toBe(""));
      const entries = replaySessionView(f.s.durableEvents()).entries.filter(
        (e) => e.kind === "tool",
      );
      expect(entries).toHaveLength(1);
      expect(entries[0]?.name).toBe(openBrowser);
      expect(entries[0]?.externalKind).toBeUndefined();
      if (source === "socket") f.close();
      else if (source === "acp")
        await f.options.onUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "failed",
        });
      else f.send("cancel", { requestId: 2 });
      await vi.waitFor(() => expect(resolved).toBe(true));
      await f.s.respondPermission(requestId, { decision: "allow" }).catch(() => undefined);
      expect(f.calls).toEqual([]);
    } finally {
      f.close();
      f.s.interrupt();
      await f.turn;
    }
  },
);

it("browser images survive text truncation and ACP echo", async () => {
  const f = await browserTurn();
  try {
    const name = "mcp__desktop_browser__screenshot";
    const toolCallId = "capture";
    await f.options.onUpdate({
      sessionUpdate: "tool_call",
      toolCallId,
      name: `mcp_nocturne_${name}`,
      title: name,
      status: "in_progress",
    });
    f.call(name);
    const result = (await f.read()).result;
    const image = { type: "image", mimeType: "image/png", data: testImage.toString("base64") };
    expect(result?.images).toEqual([image]);
    expect(result?.modelContent.length).toBeLessThan(40000);
    await f.options.onUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "completed",
      content: [{ type: "content", content: image }],
    });
    const events = f.s.durableEvents();
    expect(JSON.stringify(events)).not.toContain(image.data);
    expect(
      events.flatMap((e) =>
        e.type === "tool.completed" || e.type === "external.update"
          ? (e.payload.attachments ?? [])
          : [],
      ),
    ).toHaveLength(1);
    expect(replaySessionView(events).entries.filter((e) => e.kind === "tool")).toHaveLength(1);
    const copy = path.join(f.options.cwd, "snapshot.png");
    await writeFile(copy, testImage);
    await f.options.onUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "native-read",
      kind: "read",
      status: "completed",
      locations: [{ path: copy }],
    });
    expect(
      f.s
        .durableEvents()
        .filter((e) => e.type === "external.update")
        .flatMap((e) => e.payload.attachments ?? []),
    ).toHaveLength(0);
  } finally {
    f.close();
    f.s.interrupt();
    await f.turn;
  }
});

it("browser bridge uses MCP limits for non-browser images", async () => {
  const f = await browserTurn();
  const padded = (n: number) => {
    const data = Buffer.alloc(n);
    testImage.copy(data);
    return data;
  };
  const wide = Buffer.from(testImage);
  wide.writeUInt32BE(8001, 16);
  try {
    const mb = 1024 * 1024;
    for (const [images, count] of [
      [Array<Buffer>(5).fill(testImage), 4],
      [[padded(5 * mb + 1), wide, testImage], 1],
      [[padded(5 * mb), padded(3 * mb), testImage], 2],
    ] as const) {
      f.state.images = [...images];
      f.call("fixture_picture");
      expect((await f.read()).result?.images).toHaveLength(count);
    }
  } finally {
    f.close();
    f.s.interrupt();
    await f.turn;
  }
});

it("browser actor isolation between external member and thread", async () => {
  const source = browserSource();
  const scripts = [
    calls(["ensemble_init", { title: "Example" }], ["ensemble_add_member", memberInput]),
  ];
  const f = await setup(["--resident"], false, true, {
    scripts,
    mcp: source.mcp,
    allowBrowser: true,
    search: "always",
  });
  await f.runtime.listExternalAgentSessionGroups();
  const model = "fake/fake-1";
  const parent = await f.runtime.createSession({ model });
  const view = track(parent);
  await parent.submit({ text: "start", workMode: "ensemble" });
  await parent.postToEnsemble({ text: "@worker fixture-browser" });
  await vi.waitFor(() => expect(source.calls).toHaveLength(2));
  scripts.push(
    calls(["thread_start", { title: "task", task: "fixture-browser", model: external }]),
  );
  const coord = await f.runtime.openSuite(
    (await f.runtime.createSuite({ name: "Test", workspaces: [f.cwd], model })).id,
  );
  const suite = track(coord);
  await coord.submit({ text: "start" });
  await vi.waitFor(() => expect(source.calls).toHaveLength(4));
  const member = view.ensemble?.members[0]?.childSessionId;
  const thread = suite.suite?.threads[0]?.childSessionId;
  assert.isDefined(thread);
  expect(source.calls.map((c) => c.actor)).toEqual([member, member, thread, thread]);
  expect(thread).not.toBe(member);
  const child = await f.runtime.resumeSession(thread);
  await vi.waitFor(() =>
    expect(
      child
        .durableEvents()
        .filter((e) => e.type === "tool.completed")
        .find((e) => e.payload.name.endsWith("__read"))?.payload.error?.code,
    ).toBe("tab_not_owned"),
  );
});

it("browser absence and disabled source keep the same session tools, Pi receives no service", async () => {
  const source = browserSource();
  source.state.ready = false;
  const lists = [];
  for (const mcp of [undefined, source.mcp]) {
    const f = await setup(["--resident"], false, true, { ...(mcp ? { mcp } : {}) });
    const s = await f.create();
    await s.submit({ text: "list" });
    const names = (await f.trace()).find((r) => r.method === "fixture.mcp-tools")?.names;
    expect(names).toContain("note_write");
    expect(names).not.toContain(openBrowser);
    lists.push(names);
  }
  expect(lists[0]).toEqual(lists[1]);
  source.state.ready = true;
  const pi = await setup([], false, true, { mcp: source.mcp, recipe: "pi" });
  const s = await pi.create();
  await s.submit({ text: "list" });
  expect(pi.openSession.mock.calls[0]?.[0].mcpServers).toEqual([]);
});

it.each(["always", "never"] as const)(
  "browser ordinary session keeps the original registry and result (%s)",
  async (search) => {
    const source = browserSource();
    const scripts = [
      search === "always"
        ? calls(["mcp_call", { tool: openBrowser, arguments: {} }])
        : calls([openBrowser, {}]),
    ];
    const f = await setup([], false, true, { mcp: source.mcp, search, scripts });
    const s = await f.runtime.createSession({ model: "fake/fake-1", permissionPreset: "bypass" });
    track(s);
    await s.submit({ text: "open" });
    const names = f.provider.requests[0]?.tools.map((t) => t.name);
    expect(names?.includes(openBrowser)).toBe(search === "never");
    expect(names?.includes("mcp_call")).toBe(search === "always");
    expect(s.durableEvents().find((e) => e.type === "tool.completed")?.payload).toMatchObject({
      status: "ok",
      modelContent: "first",
    });
    expect(source.start).not.toHaveBeenCalled();
  },
);
const memberInput = {
  name: "worker",
  charter: { owns: "sample", handsOff: "other", doneWhen: "checked" },
  model: external,
};
function track(session: RuntimeSession) {
  sessions.push(session);
  const view = replaySessionView(session.durableEvents());
  session.subscribe((event) => reduceSessionView(view, event));
  return view;
}

function checkCatalog(provider: FakeProvider, toolName: string, key: string) {
  const description = provider.requests
    .flatMap((r) => r.tools)
    .find((tool) => tool.name === toolName)?.description;
  const line = description?.split("\n").find((l) => l.includes(key));
  assert.isDefined(line);
  expect(line).not.toContain("$");
  expect(description).not.toContain("External ACP agents cannot be ensemble members");
}

async function resident(
  isolated = false,
  recipe = "antigravity",
  flags: string[] = [],
  options: Parameters<typeof setup>[3] = {},
) {
  const scripts = [
    calls(
      ["ensemble_init", { title: "Example" }],
      [
        "ensemble_add_member",
        { ...memberInput, isolated, model: `${recipe}/fixture-model`, effort: "low" },
      ],
    ),
  ];
  const f = await setup(["--resident", "--fork", ...flags], false, true, {
    ...options,
    scripts,
    recipe,
  });
  await f.runtime.listExternalAgentSessionGroups();
  if (isolated) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: f.cwd });
    git("init", "-b", "main");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@localhost",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "base",
    );
  }
  const parent = await f.runtime.createSession({
    model: "fake/fake-1",
    permissionPreset: "default",
  });
  const view = track(parent);
  await parent.submit({ text: "start", workMode: "ensemble" });
  const member = () => view.ensemble?.members[0];
  const id = member()?.childSessionId;
  assert.isDefined(id);
  for (const toolName of ["ensemble_add_member", "ensemble_change_model"])
    checkCatalog(f.provider, toolName, `${recipe}/fixture-model`);
  const child = await f.runtime.resumeSession(id);
  expect(child.state().meta).toMatchObject({
    parent: { sessionId: parent.id, callId: "ensemble:worker" },
    agent: { recipe },
  });
  const post = (text: string) => parent.postToEnsemble({ text: `@worker ${text}` });
  return { ...f, parent, child, member, view, post, scripts };
}

const probeFailure: ExternalAgentProbeResult = { ok: false, durationMs: 0, configOptions: [] };
function catalogProbe(id: string): ExternalAgentProbeResult {
  return {
    ok: true,
    durationMs: 0,
    configOptions: [
      { id: "model", name: "Model", currentValue: id, options: [{ value: id, name: id }] },
    ],
  };
}

async function ordinaryLeader(suite = false, agents: Record<string, unknown>[] = []) {
  const scripts = suite ? [] : [calls(["ensemble_init", { title: "Test" }])];
  const f = await setup([], false, true, { scripts, agents, recipe: "opencode" });
  const model = "fake/fake-1";
  const leader = suite
    ? await f.runtime.openSuite(
        (await f.runtime.createSuite({ name: "Test", model, workspaces: [f.cwd] })).id,
      )
    : await f.runtime.createSession({ model });
  track(leader);
  const catalog = () =>
    f.provider.requests
      .at(-1)
      ?.tools.find((t) => t.name === (suite ? "thread_start" : "ensemble_add_member"))?.description;
  const start = () =>
    leader.submit({ text: "start", ...(!suite ? { workMode: "ensemble" as const } : {}) });
  return { ...f, leader, catalog, start };
}

it.each([false, true])(
  "resident probe does not block ordinary turns or hide warm groups (suite=%s)",
  async (suite) => {
    const f = await ordinaryLeader(suite, [
      {
        name: "antigravity",
        command: process.execPath,
        args: [fixture],
        enabled: true,
        managedAdapter: { recipe: "antigravity", adapterVersion: "native" },
      },
    ]);
    f.probe.mockResolvedValueOnce(catalogProbe("warm"));
    await f.runtime.probeExternalAgent({ name: "antigravity" });
    f.probe.mockClear();
    const blocked = Promise.withResolvers<ExternalAgentProbeResult>();
    f.probe.mockReturnValue(blocked.promise);
    const turn = f.start();
    try {
      await vi.waitFor(() => expect(f.probe).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(f.leader.isIdle()).toBe(true));
      expect(await turn).toBe("done");
      expect(f.catalog()).toContain("antigravity/warm");
      await f.leader.submit({ text: "continue" });
      expect(f.probe).toHaveBeenCalledTimes(1);
    } finally {
      blocked.resolve(probeFailure);
      await turn;
    }
  },
);

it("resident probe allows interrupt during startup before the provider runs", async () => {
  const f = await ordinaryLeader();
  const blocked = Promise.withResolvers<ExternalAgentProbeResult>();
  f.probe.mockImplementation(() => {
    f.leader.interrupt();
    return blocked.promise;
  });
  const turn = f.start();
  try {
    await vi.waitFor(() => expect(f.probe).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(f.leader.isIdle()).toBe(true));
    expect(await turn).toBe("aborted");
    expect(f.provider.requests).toHaveLength(0);
  } finally {
    blocked.resolve(probeFailure);
    await turn;
  }
});

it("resident probe backs off failures but permits picker retry and recipe changes", async () => {
  const f = await ordinaryLeader();
  f.probe.mockResolvedValue(probeFailure);
  await f.start();
  await f.leader.submit({ text: "retry" });
  await f.leader.submit({ text: "retry again" });
  expect(f.probe).toHaveBeenCalledOnce();
  await f.runtime.setExternalAgentEnabled({ name: "opencode", enabled: false });
  await f.runtime.setExternalAgentEnabled({ name: "opencode", enabled: true });
  await f.leader.submit({ text: "re-enabled" });
  expect(f.probe).toHaveBeenCalledTimes(2);
  f.probe.mockResolvedValue(catalogProbe("retried"));
  await f.runtime.listExternalAgentSessionGroups();
  expect(f.probe).toHaveBeenCalledTimes(3);
  await f.leader.submit({ text: "cached" });
  expect(f.catalog()).toContain("opencode/retried");
  await f.runtime.setExternalAgentEnabled({ name: "opencode", enabled: false });
  await f.leader.submit({ text: "disabled" });
  expect(f.catalog()).not.toContain("opencode/retried");
});

it("resident probe populates a cold catalog on later turns and refreshes changed CLI files", async () => {
  const f = await ordinaryLeader();
  const binary = path.join(f.cwd, "fixture-cli.cjs");
  await writeFile(binary, "// first");
  await f.runtime.saveExternalAgent({
    mode: "replace",
    name: "opencode",
    config: {
      command: process.execPath,
      args: [binary],
      enabled: true,
      managedAdapter: { recipe: "opencode", adapterVersion: "native" },
    },
  });
  for (const version of ["first", "second"]) {
    if (version === "second") await writeFile(binary, "// second version");
    const pending = Promise.withResolvers<ExternalAgentProbeResult>();
    f.probe.mockReturnValue(pending.promise);
    const turn = version === "first" ? f.start() : f.leader.submit({ text: "upgrade" });
    try {
      await vi.waitFor(() => expect(f.leader.isIdle()).toBe(true));
      expect(f.catalog()).not.toContain("opencode/");
    } finally {
      pending.resolve(catalogProbe(version));
      await turn;
    }
    await vi.waitFor(async () =>
      expect(await f.runtime.listExternalAgentSessionGroups({ cacheOnly: true })).toMatchObject([
        { models: [{ id: version }] },
      ]),
    );
    await f.leader.submit({ text: "next" });
    expect(f.catalog()).toContain(`opencode/${version}`);
  }
  expect(f.probe).toHaveBeenCalledTimes(2);
  await writeFile(binary, "// broken upgrade");
  f.probe.mockResolvedValue(probeFailure);
  await f.leader.submit({ text: "broken" });
  await f.leader.submit({ text: "again" });
  expect(f.catalog()).not.toContain("opencode/second");
  expect(f.probe).toHaveBeenCalledTimes(3);
});

it.each(["working", "model", "effort"])(
  "resident change_model returns a structured error when %s",
  async (failure) => {
    const working = failure === "working";
    const f = await resident(false, "antigravity", working ? [] : [`--reject-${failure}`]);
    await f.post(working ? "fixture-ask" : "ready");
    await vi.waitFor(() => expect(f.member()?.status).toBe(working ? "working" : "waiting"));
    if (working) await vi.waitFor(() => expect(f.member()?.pendingPermissions).toHaveLength(1));
    else await vi.waitFor(() => expect(f.child.isIdle()).toBe(true));
    f.scripts.push(
      calls([
        "ensemble_change_model",
        { name: "worker", model: "antigravity/fixture-second", effort: "high" },
      ]),
    );
    try {
      await f.parent.submit({ text: "change" });
      const result = f.parent
        .durableEvents()
        .filter((e) => e.type === "tool.completed")
        .find((e) => e.payload.name === "ensemble_change_model");
      expect(result?.payload).toMatchObject({ status: "error", error: { code: "ensemble_error" } });
      expect(result?.payload.error?.message).toContain(
        working ? "会话正忙" : `Fixture rejected ${failure}`,
      );
      for (const state of [f.member(), f.child.state().config])
        expect(state).toMatchObject({
          model: { provider: "antigravity", model: "fixture-model" },
          reasoningEffort: "low",
        });
      expect(f.parent.durableEvents().some((e) => e.type === "ensemble.member_model_changed")).toBe(
        false,
      );
      if (failure === "effort") {
        await f.post("continue");
        await vi.waitFor(() => expect(f.child.isIdle()).toBe(true));
        const trace = await f.trace();
        const resumed = trace.find((row) => row.method === "session/resume");
        assert.isDefined(resumed);
        const applied = trace.filter(
          (row) => row.pid === resumed.pid && row.method === "session/set_config_option",
        );
        expect(applied.map((row) => row.value)).toEqual(
          expect.arrayContaining(["fixture-model", "low"]),
        );
      }
    } finally {
      const permission = f.member()?.pendingPermissions[0];
      if (permission)
        await f.child.respondPermission(permission.requestId, {
          decision: "deny",
          externalOptionId: "deny",
        });
    }
  },
);

it.each([false, true])(
  "resident member MCP, cwd and first post (isolated=%s)",
  async (isolated) => {
    const f = await resident(isolated);
    await f.post("fixture-post");
    await vi.waitFor(() =>
      expect(
        f.view.ensemble?.posts.some((p) => p.from === "worker" && p.text === "fixture-reply"),
      ).toBe(true),
    );
    await vi.waitFor(() => expect(f.member()?.status).toBe("waiting"));
    const trace = await f.trace();
    const names = trace.find((x) => x.method === "fixture.mcp-tools")?.names;
    expect(names).toContain("ensemble_post");
    expect(names?.includes("ensemble_checkout")).toBe(isolated);
    expect(names).not.toContain("ensemble_read");
    const pid = trace.find((x) => x.method === "session/prompt")?.pid;
    expect(trace.find((x) => x.pid === pid && x.method === "session/new")?.cwd).toBe(
      isolated ? f.member()?.worktree?.path : f.cwd,
    );
    const first = f.child.durableEvents().find((e) => e.type === "message.user");
    expect(first?.payload.ensemble?.from).toBe("user");
    for (const body of [
      first?.payload.content,
      trace.find((x) => x.method === "session/prompt")?.prompt,
    ]) {
      expect(JSON.stringify(body)).toMatch(/persistent member.*<ensemble-post.*fixture-post/);
      expect(JSON.stringify(body)).not.toContain("ensemble_read");
    }
  },
);

it.each(["antigravity", "opencode"])("resident %s steering and idle delivery", async (recipe) => {
  const f = await resident(false, recipe);
  await f.post("fixture-hold");
  await vi.waitFor(() => expect(f.member()?.toolActivity?.tool).toBe("Fixture read"));
  expect(f.member()?.status).toBe("working");
  await f.post("second");
  const users = () => f.child.durableEvents().filter((e) => e.type === "message.user");
  await vi.waitFor(() => expect(users()).toHaveLength(2));
  expect(users()[1]?.payload.ensemble?.from).toBe("user");
  expect(Boolean(users()[1]?.payload.steer)).toBe(recipe === "antigravity");
  expect(users()[1]?.turnId === users()[0]?.turnId).toBe(recipe === "antigravity");
  await vi.waitFor(() => expect(f.member()?.status).toBe("waiting"));
  await f.post("third");
  await vi.waitFor(() => expect(users()).toHaveLength(3));
  expect(users()[2]?.turnId).not.toBe(users()[1]?.turnId);
  expect(JSON.stringify(users()[2]?.payload.content)).not.toContain("persistent member");
  await vi.waitFor(() => expect(f.member()?.status).toBe("waiting"));
  await vi.waitFor(() => expect(f.child.isIdle()).toBe(true));
  const first = users()[0];
  const last = users()[2];
  assert.isDefined(first);
  assert.isDefined(last);
  await expect(f.child.rewind(last.seq, "conversation")).rejects.toMatchObject({
    code: "invalid_command",
  });
  await expect(f.runtime.forkSession(f.child.id, { targetSeq: first.seq })).rejects.toMatchObject({
    code: "invalid_command",
  });
  const branch = await f.runtime.forkSession(f.child.id, { targetSeq: last.seq });
  const copy = await f.runtime.resumeSession(branch);
  sessions.push(copy);
  expect(copy.state().meta.parent).toBeUndefined();
  expect(copy.state().meta.agent?.recipe).toBe(recipe);
});

it("resident native permission and failed turn", async () => {
  const f = await resident();
  await f.post("fixture-ask");
  await vi.waitFor(() => expect(f.view.ensemble?.awaitingPermissionMembers).toEqual(["worker"]));
  const permission = f.member()?.pendingPermissions[0];
  assert.isDefined(permission);
  await f.parent.respondSubagentPermission(f.child.id, permission.requestId, {
    decision: "deny",
    externalOptionId: "deny",
  });
  await vi.waitFor(() => expect(f.member()?.status).toBe("waiting"));
  expect(f.view.ensemble?.awaitingPermissionMembers).toEqual([]);
  await f.post("fixture-error");
  await vi.waitFor(() => expect(f.member()?.status).toBe("paused"));
  expect(f.member()?.pauseError?.message).toContain("fixture-error");
});

it("resident model change keeps recipe and validates effort", async () => {
  const f = await resident();
  await f.post("fixture-post");
  await vi.waitFor(() =>
    expect(f.child.durableEvents().some((e) => e.type === "external.turn_completed")).toBe(true),
  );
  await vi.waitFor(() => expect(f.member()?.status).toBe("waiting"));
  await vi.waitFor(() => expect(f.parent.isIdle()).toBe(true));
  f.scripts.push(
    calls(
      ...["antigravity/fixture-second", "fake/fake-1", "opencode/fixture-model"].map(
        (model): [string, unknown] => [
          "ensemble_change_model",
          { name: "worker", model, effort: "high" },
        ],
      ),
    ),
  );
  await f.parent.submit({ text: "change" });
  const changes = f.parent
    .durableEvents()
    .filter((e) => e.type === "tool.completed")
    .filter((e) => e.payload.name === "ensemble_change_model");
  expect(changes.map((e) => e.payload.error?.code)).toEqual([
    undefined,
    "invalid_input",
    "invalid_input",
  ]);
  expect(f.child.state().config.model.model).toBe("fixture-second");
  for (const value of ["fixture-second", "high"])
    expect(await f.trace()).toContainEqual(
      expect.objectContaining({ method: "session/set_config_option", value }),
    );
  for (const model of ["fake/fake-1", "opencode/fixture-model"])
    await expect(f.child.setModel(model)).rejects.toMatchObject({ code: "invalid_input" });
  await expect(f.child.setReasoningEffort("max")).rejects.toMatchObject({ code: "invalid_input" });
  expect(f.child.state().config.model.model).toBe("fixture-second");
  await f.child.setModel(external);
  await vi.waitFor(() => expect(f.member()?.model.model).toBe("fixture-model"));
});

it.each(["remove", "end", "rewind", "resume"])(
  "resident closes and restores on %s",
  async (action) => {
    const f = await resident();
    await f.post("fixture-post");
    await vi.waitFor(() =>
      expect(f.child.durableEvents().some((e) => e.type === "external.turn_completed")).toBe(true),
    );
    await vi.waitFor(() => expect(f.parent.isIdle()).toBe(true));
    const pid = (await f.trace()).find((x) => x.method === "session/prompt")?.pid;
    assert.isDefined(pid);
    if (action === "remove") await f.parent.removeEnsembleMember({ name: "worker" });
    if (action === "end") await f.parent.endEnsemble();
    if (action === "rewind") {
      const anchor = f.parent.durableEvents().find((e) => e.type === "message.user");
      assert.isDefined(anchor);
      await f.parent.rewind(anchor.seq, "conversation");
    }
    if (action === "resume") {
      await f.parent.close();
      const resumed = await f.runtime.resumeSession(f.parent.id);
      sessions.push(resumed);
      expect((await f.trace()).some((x) => x.method === "session/resume")).toBe(false);
      await resumed.postToEnsemble({ text: "@worker again" });
      await vi.waitFor(async () =>
        expect((await f.trace()).some((x) => x.method === "session/resume")).toBe(true),
      );
    }
    expect(await f.trace()).toContainEqual(
      expect.objectContaining({ pid, method: "session/close" }),
    );
    expect(() => process.kill(pid, 0)).toThrow();
  },
);

it.each([true, false])(
  "resident thread defaults=%s, MCP scope, report, resolve and reopen",
  async (defaults) => {
    const scripts: FakeScript[] = [];
    const f = await setup(["--resident", "--fork"], false, true, { scripts });
    await f.runtime.listExternalAgentSessionGroups();
    const second = path.join(f.cwd, "second");
    await mkdir(second);
    const workspace = await createPlatform().resolveReal(second);
    scripts.push(
      calls([
        "thread_start",
        {
          title: "sample",
          task: "fixture-thread",
          workspace,
          ...(defaults ? {} : { model: external }),
        },
      ]),
    );
    const suite = await f.runtime.createSuite({
      name: "Test",
      workspaces: [f.cwd, workspace],
      model: "fake/fake-1",
      threadDefaults: defaults ? { model: external } : {},
    });
    const coord = await f.runtime.openSuite(suite.id);
    const view = track(coord);
    await coord.submit({ text: "start" });
    checkCatalog(f.provider, "thread_start", external);
    const thread = view.suite?.threads[0];
    assert.isDefined(thread);
    const child = await f.runtime.resumeSession(thread.childSessionId);
    expect(child.state().meta).toMatchObject({
      parent: { sessionId: coord.id, callId: `suite:${thread.threadId}` },
      agent: { recipe: "antigravity" },
    });
    await vi.waitFor(() =>
      expect(
        coord.durableEvents().find((e) => e.type === "suite.thread_reported")?.payload.report,
      ).toBe("final answer"),
    );
    await vi.waitFor(() =>
      expect(
        JSON.stringify(coord.durableEvents().filter((e) => e.type === "message.user")),
      ).toMatch(/<thread-report.*final answer/),
    );
    const wire = await f.trace();
    expect(JSON.stringify(wire.find((x) => x.method === "session/prompt")?.prompt)).toMatch(
      /persistent thread.*fixture-thread/,
    );
    expect(
      wire
        .find((x) => x.method === "fixture.mcp-tools")
        ?.names?.filter((n) => n.startsWith("ensemble_")),
    ).toEqual([]);
    expect(wire).toContainEqual(expect.objectContaining({ method: "session/new", cwd: workspace }));
    await vi.waitFor(() => expect(child.isIdle() && coord.isIdle()).toBe(true));
    expect(
      JSON.stringify(child.durableEvents().find((e) => e.type === "message.user")?.payload.content),
    ).toMatch(/persistent thread.*fixture-thread/);
    await child.setModel("antigravity/fixture-second");
    await vi.waitFor(() => expect(view.suite?.threads[0]?.model.model).toBe("fixture-second"));
    await expect(child.setModel("fake/fake-1")).rejects.toMatchObject({ code: "invalid_input" });
    await expect(child.setModel("opencode/fixture-model")).rejects.toMatchObject({
      code: "invalid_input",
    });
    expect(child.state().config.model.model).toBe("fixture-second");
    await coord.resolveThread({ thread: thread.threadId });
    const pid = wire.find((x) => x.method === "session/prompt")?.pid;
    assert.isDefined(pid);
    expect(await f.trace()).toContainEqual(
      expect.objectContaining({ method: "session/close", pid }),
    );
    expect(() => process.kill(pid, 0)).toThrow();
    await coord.resolveThread({ thread: thread.threadId, reopen: true });
    await coord.sendToThread({ thread: thread.threadId, text: "continue" });
    await vi.waitFor(async () =>
      expect((await f.trace()).some((x) => x.method === "session/resume")).toBe(true),
    );
  },
);

it("resident admission rejects explore, unsupported effort and agent names", async () => {
  const scripts = [
    calls(
      ["ensemble_init", { title: "Test" }],
      ...[
        { preset: "explore" },
        { effort: "max" },
        { model: "antigravity" },
        { model: "fake/fake-1" },
      ].map((item, i): [string, unknown] => [
        "ensemble_add_member",
        { ...memberInput, name: `m-${i}`, ...item },
      ]),
      ["ensemble_change_model", { name: "m-3", model: external }],
    ),
  ];
  const f = await setup(["--resident"], false, true, { scripts });
  await f.runtime.listExternalAgentSessionGroups();
  const s = await f.runtime.createSession({ model: "fake/fake-1" });
  const view = track(s);
  await s.submit({ text: "start", workMode: "ensemble" });
  const results = s
    .durableEvents()
    .filter((e) => e.type === "tool.completed")
    .map((e) => e.payload);
  expect(results.map((e) => e.error?.code)).toEqual([
    undefined,
    "invalid_input",
    "invalid_input",
    "invalid_input",
    undefined,
    "invalid_input",
  ]);
  expect(results[2]?.error?.message).toContain("max");
  expect(results[3]?.error?.message).toContain(external);
  const normal = view.ensemble?.members.find((m) => m.name === "m-3");
  assert.isDefined(normal);
  const child = await f.runtime.resumeSession(normal.childSessionId);
  await expect(
    child.setAgent({ recipe: "antigravity", model: "fixture-model" }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  expect(child.state().meta.agent).toBeUndefined();
  expect(child.state().config.model.provider).toBe("fake");
  const suite = { name: "test", workspaces: [f.cwd], model: "fake/fake-1" };
  await expect(f.runtime.createSuite({ ...suite, model: external })).resolves.toMatchObject({
    name: "test",
  });
  await expect(
    f.runtime.createSuite({ ...suite, threadDefaults: { model: external, preset: "explore" } }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  const created = await f.runtime.createSuite(suite);
  await expect(
    f.runtime.updateSuite({
      id: created.id,
      threadDefaults: { model: external, reasoningEffort: "max" },
    }),
  ).rejects.toMatchObject({ code: "invalid_input" });
  const coord = await f.runtime.openSuite(created.id);
  track(coord);
  scripts.push(
    calls(
      ...[
        { preset: "explore" },
        { model: "antigravity" },
        { effort: "max" },
        { model: "antigravity/absent" },
      ].map((overrides, i): [string, unknown] => [
        "thread_start",
        { title: `case-${i}`, task: "check", model: external, ...overrides },
      ]),
    ),
  );
  await coord.submit({ text: "test" });
  const errors = coord
    .durableEvents()
    .filter((e) => e.type === "tool.completed")
    .map((e) => e.payload.error);
  expect(errors.map((e) => e?.code)).toEqual(Array(4).fill("invalid_input"));
  expect(errors[3]?.message).toContain(external);
  expect(errors[3]?.message).toContain("fake/fake-1");
  const top = await f.create();
  await expect(top.submit({ text: "start", workMode: "ensemble" })).resolves.toBe("done");
  await top.submit({ text: "scope" });
  expect(
    (await f.trace())
      .findLast((x) => x.method === "fixture.mcp-tools")
      ?.names?.filter((n) => n.startsWith("ensemble_") || n === "apply_subagent_changes"),
  ).toEqual([]);
});

it("resident fugue maps only a reported boost command", async () => {
  const f = await setup(["--commands=boost,swarm,teamwork"]);
  const top = await f.create();
  await top.submit({ text: "start" });
  await top.submit({ text: "sample", workMode: "fugue" });
  expect((await f.trace()).filter((x) => x.method === "session/prompt").at(-1)?.prompt).toEqual([
    { type: "text", text: "/boost sample" },
  ]);
  await top.submit({ text: "clear-commands" });
  await expect(top.submit({ text: "sample", workMode: "fugue" })).rejects.toMatchObject({
    code: "invalid_command",
  });
});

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

it.each(["工具出现", "准备失败", "准备卡住"])(
  "插话不准备工具，连发两条都在本轮送达（%s）",
  async (when) => {
    const source = browserSource();
    source.state.ready = false;
    const f = await setup([], false, true, { mcp: source.mcp });
    const session = await f.create();
    const view = track(session);
    const running = session.submit({ text: "steering-start" });
    try {
      await vi.waitFor(
        () =>
          expect(view.entries).toContainEqual(expect.objectContaining({ text: "before steer" })),
        { timeout: 6_000 },
      );
      if (when === "工具出现") source.state.ready = true;
      if (when === "准备失败") source.start.mockRejectedValueOnce(new Error("prepare failed"));
      if (when === "准备卡住") source.state.hold = true;
      await session.enqueueInput("steer", { text: "first steer" });
      await session.enqueueInput("steer", { text: "second steer" });
      await expect(running).resolves.toBe("done");
    } finally {
      session.interrupt();
    }
    const events = session.durableEvents();
    expect(events.filter((event) => event.type === "turn.started")).toHaveLength(1);
    expect(
      events.flatMap((event) =>
        event.type === "message.user" && event.payload.steer ? [event.payload.content] : [],
      ),
    ).toEqual(["first steer", "second steer"].map((text) => [{ type: "text", text }]));
    expect(session.pendingInputs().items).toEqual([]);
    const prompts = (await f.trace()).filter((row) => row.method === "session/prompt");
    expect(prompts).toHaveLength(3);
    expect(source.start).toHaveBeenCalledTimes(1);

    if (when !== "工具出现") return;
    // 工具变动留到下一轮：重启 agent 并接回原会话
    expect(f.openSession).toHaveBeenCalledTimes(1);
    await session.submit({ text: "next turn" });
    expect(source.start).toHaveBeenCalledTimes(2);
    expect(f.openSession).toHaveBeenCalledTimes(2);
    expect(f.openSession.mock.calls[1]?.[0].resumeSessionId).toBe("fixture-agy-session");
  },
  12_000,
);

const browserResults = (session: RuntimeSession) =>
  session
    .durableEvents()
    .flatMap((event) =>
      event.type === "tool.completed" && event.payload.name.startsWith("mcp__desktop_browser__")
        ? [event.payload.error?.code ?? event.payload.status]
        : [],
    );

it("用户在浏览器上取消后插话，本轮就能继续操作，不重新准备工具", async () => {
  const source = browserSource();
  const f = await setup(["--resident"], false, true, { mcp: source.mcp, allowBrowser: true });
  const session = await f.create();
  const view = track(session);
  const running = session.submit({ text: "fixture-hold fixture-browser" });
  const before = source.state.turns;
  await vi.waitFor(() => expect(before.get(session.id)).toBeDefined());
  source.state.cancelled = before.get(session.id) ?? "";
  await vi.waitFor(() => expect(browserResults(session)).toHaveLength(2));
  expect(browserResults(session)).toEqual(["user_cancelled", "user_cancelled"]);
  await session.enqueueInput("steer", { text: "fixture-browser" });
  await expect(running).resolves.toBe("done");
  expect(browserResults(session).slice(2)).toEqual(["ok", "ok"]);
  expect(view.entries.filter((entry) => entry.kind === "user").map((e) => e.steer)).toEqual([
    undefined,
    true,
  ]);
  expect(source.start).toHaveBeenCalledTimes(1);
});

it("用户在浏览器上取消后，自动送达的插话不恢复操作", async () => {
  const source = browserSource();
  const f = await resident(false, "antigravity", [], { mcp: source.mcp, allowBrowser: true });
  await f.post("fixture-hold");
  await vi.waitFor(() => expect(f.member()?.toolActivity?.tool).toBe("Fixture read"));
  // 成员的首条消息来自留言板，不换标识；没有标识时按空标识封锁
  source.state.turns.set(f.child.id, "blocked");
  source.state.cancelled = "blocked";
  const prepared = source.start.mock.calls.length;
  f.scripts.push(calls(["ensemble_post", { text: "@worker fixture-browser" }]));
  await f.parent.submit({ text: "continue" });
  await vi.waitFor(() => expect(browserResults(f.child)).toHaveLength(2));
  expect(browserResults(f.child)).toEqual(["user_cancelled", "user_cancelled"]);
  const users = f.child.durableEvents().filter((event) => event.type === "message.user");
  expect(users.map((event) => [event.payload.ensemble?.from, event.payload.steer])).toEqual([
    ["user", undefined],
    ["maestro", true],
  ]);
  expect(source.state.turns.get(f.child.id)).toBe("blocked");
  expect(source.start).toHaveBeenCalledTimes(prepared);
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

async function leaderFixture(recipe = "antigravity", scripts: FakeScript[] = []) {
  const f = await setup(["--leader", "--fork"], false, true, { recipe, scripts });
  await f.runtime.listExternalAgentSessionGroups();
  const s = await f.create();
  const view = track(s);
  const start = (text = "do-init") => s.submit({ workMode: "ensemble", text });
  const users = () => s.durableEvents().filter((e) => e.type === "message.user");
  const prompts = async () => (await f.trace()).filter((r) => r.method === "session/prompt");
  return { ...f, s, view, start, users, prompts };
}

it("external leader switches MCP tools before resume, closes role and forks without board", async () => {
  const f = await leaderFixture();
  await f.s.submit({ text: "first" });
  await f.start();
  await vi.waitFor(() => expect(f.s.isIdle()).toBe(true));
  const prompt = JSON.stringify((await f.prompts())[1]?.prompt);
  expect(prompt).toContain("do-init");
  expect(prompt).toContain("work-mode name=");
  expect(prompt).toContain("Maestro");
  expect(prompt).not.toMatch(/\/ensemble|disabled while|via .shell./);
  expect(f.users()[1]?.payload.workMode?.body).toContain("Maestro");
  const wire = await f.trace();
  const lists = wire.filter((r) => r.method === "fixture.mcp-tools");
  expect(lists[0]?.names).not.toContain("apply_subagent_changes");
  expect(lists[1]?.names).toEqual(
    expect.arrayContaining([
      "ensemble_init",
      "ensemble_post",
      "ensemble_add_member",
      "ensemble_read",
      "ensemble_overview",
      "ensemble_end",
      "apply_subagent_changes",
    ]),
  );
  expect(lists[1]?.pid).not.toBe(lists[0]?.pid);
  const resume = wire.findIndex((r) => r.method === "session/resume");
  expect(resume).toBeGreaterThan(0);
  expect(wire[resume]).toMatchObject({ sessionId: "fixture-agy-session", pid: lists[1]?.pid });
  expect(resume).toBeLessThan(
    wire.findIndex((r) => r.method === "session/prompt" && r.pid === lists[1]?.pid),
  );
  await f.s.compact();
  await f.s.submit({ text: "resume board" });
  const replay = (await f.prompts()).slice(-2).map((row) => JSON.stringify(row.prompt));
  expect(replay[0]).toContain("/compact");
  expect(replay[1]).toContain("Maestro");
  expect(f.view.entries.filter((e) => e.kind === "user").at(-1)?.content).toEqual([
    { type: "text", text: "resume board" },
  ]);
  const copy = await f.runtime.resumeSession(await f.runtime.forkSession(f.s.id));
  expect(track(copy).ensemble).toBeUndefined();
  await f.s.submit({ text: "do-end" });
  await f.s.submit({ text: "after" });
  const after = await f.trace();
  expect(after.findLast((r) => r.method === "fixture.result")).toMatchObject({
    name: "ensemble_read",
    status: "failed",
  });
  expect(after.findLast((r) => r.method === "fixture.mcp-tools")?.names).toEqual(lists[0]?.names);
  expect(after.filter((r) => r.method === "session/resume")).toHaveLength(2);
});

it("external leader inherits external member, wakes on local member post and hides one quiet reminder", async () => {
  const scripts: FakeScript[] = [];
  const f = await leaderFixture("antigravity", scripts);
  await f.start("do-team");
  await vi.waitFor(() =>
    expect(f.users().filter((e) => e.payload.ensembleQuietReminder)).toHaveLength(1),
  );
  await vi.waitFor(() => expect(f.s.isIdle()).toBe(true));
  expect(f.view.entries.filter((e) => e.kind === "user")).toHaveLength(1);
  expect(f.view.ensemble?.members.map((m) => m.model.provider)).toEqual(["antigravity", "fake"]);
  expect(f.users().filter((e) => e.payload.ensembleQuietReminder)).toHaveLength(1);
  const member = f.view.ensemble?.members[0];
  assert.isDefined(member);
  expect((await f.runtime.resumeSession(member.childSessionId)).state().meta.agent?.recipe).toBe(
    "antigravity",
  );
  scripts.push(calls(["ensemble_post", { text: "@maestro checked" }]));
  await f.s.postToEnsemble({ text: "@two verify" });
  await vi.waitFor(() =>
    expect(f.users().some((e) => e.payload.ensemble?.from === "two" && !e.payload.steer)).toBe(
      true,
    ),
  );
  await vi.waitFor(() => expect(f.s.isIdle()).toBe(true));
  expect(JSON.stringify(await f.prompts())).toContain("<ensemble-post");
});

it.each(["antigravity", "opencode"])(
  "external leader delivers busy posts per recipe %s",
  async (recipe) => {
    const f = await leaderFixture(recipe);
    await f.start();
    await vi.waitFor(() => expect(f.s.isIdle()).toBe(true));
    const turn = f.s.submit({ text: "do-hold" });
    await vi.waitFor(async () => expect(JSON.stringify(await f.prompts())).toContain("do-hold"));
    await f.s.postToEnsemble({ text: "@maestro check" });
    await turn;
    const post = f.users().find((e) => e.payload.ensemble);
    assert.isDefined(post);
    expect(!!post.payload.steer).toBe(recipe === "antigravity");
    expect(JSON.stringify(post.payload.content)).toContain("<ensemble-post");
  },
);

it("external leader coordinator prefixes only first, edited and post-compact messages and receives report", async () => {
  const f = await leaderFixture();
  const suite = await f.runtime.createSuite({
    name: "Music",
    instructions: "original",
    workspaces: [f.cwd],
    model: external,
  });
  const coord = await f.runtime.openSuite(suite.id);
  const view = track(coord);
  await coord.submit({ text: "do-thread" });
  await vi.waitFor(() =>
    expect(
      coord.durableEvents().some((e) => e.type === "message.user" && e.payload.suiteReport),
    ).toBe(true),
  );
  await vi.waitFor(() => expect(coord.isIdle()).toBe(true));
  expect(view.suite?.threads).toHaveLength(1);
  expect((await f.trace()).find((r) => r.method === "fixture.mcp-tools")?.names).toEqual(
    expect.arrayContaining([
      "thread_start",
      "thread_list",
      "thread_read",
      "thread_resolve",
      "thread_send",
      "apply_subagent_changes",
    ]),
  );
  const users = () => coord.durableEvents().filter((e) => e.type === "message.user");
  expect(JSON.stringify(users()[0]?.payload.content)).toMatch(
    /Music.*original.*thread_list.*do-thread/,
  );
  expect(JSON.stringify(users()[1]?.payload.content)).toContain("<thread-report");
  await f.runtime.updateSuite({ id: suite.id, instructions: "revised" });
  await coord.submit({ text: "next" });
  await coord.submit({ text: "again" });
  await coord.compact();
  await coord.submit({ text: "after" });
  const wire = (await f.prompts()).map((r) => JSON.stringify(r.prompt));
  expect(wire.map((r) => r.includes("# Suite Overview"))).toEqual([
    true,
    false,
    true,
    false,
    false,
    true,
  ]);
  expect(wire[2]).toContain("revised");
  expect(wire[5]).toContain("revised");
  expect(wire.join("")).not.toContain("# Current Threads");
  await expect(f.runtime.forkSession(coord.id)).rejects.toThrow();
});

it("external leader inherits external thread with no coordinator tools", async () => {
  const f = await leaderFixture();
  const suite = await f.runtime.createSuite({
    name: "Suite",
    workspaces: [f.cwd],
    model: external,
  });
  const c = await f.runtime.openSuite(suite.id);
  const view = track(c);
  await c.submit({ text: "do-inherit" });
  await vi.waitFor(() =>
    expect(
      c.durableEvents().some((e) => e.type === "message.user" && !!e.payload.suiteReport),
    ).toBe(true),
  );
  await vi.waitFor(() => expect(c.isIdle()).toBe(true));
  expect(view.suite?.threads[0]?.model).toEqual({
    provider: "antigravity",
    model: "fixture-model",
  });
  const lists = (await f.trace()).filter((row) => row.method === "fixture.mcp-tools");
  const thread = lists.find((row) => row.pid !== lists[0]?.pid);
  assert.isDefined(thread);
  expect(thread.names).toContain("memory_read");
  expect(
    thread.names?.filter((name) => /^(thread_|ensemble_|apply_subagent_changes)/.test(name)),
  ).toEqual([]);
});

it("external leader empty coordinator converts, active sessions keep model and inherited explore fails", async () => {
  const f = await leaderFixture();
  const create = async () => {
    const c = await f.runtime.openSuite(
      (await f.runtime.createSuite({ name: "Test", model: "fake/fake-1", workspaces: [f.cwd] })).id,
    );
    track(c);
    return c;
  };
  const agent = { recipe: "antigravity", model: "fixture-model" };
  const normal = await create();
  await normal.submit({ text: "first" });
  await expect(normal.setAgent(agent)).rejects.toThrow();
  await expect(normal.setModel(external)).rejects.toMatchObject({ code: "invalid_input" });
  expect(normal.state().config.model).toEqual({ provider: "fake", model: "fake-1" });
  const c = await create();
  await c.setAgent(agent);
  await c.submit({ text: "do-explore" });
  await f.start("do-reject");
  await vi.waitFor(() => expect(f.s.isIdle()).toBe(true));
  for (const s of [c, f.s]) {
    expect(
      s.durableEvents().findLast((e) => e.type === "tool.completed")?.payload.error?.code,
    ).toBe("invalid_input");
    for (const model of ["fake/fake-1", "opencode/fixture-model"])
      await expect(s.setModel(model)).rejects.toThrow();
    expect(s.state().config.model).toEqual({ provider: "antigravity", model: "fixture-model" });
    await s.setModel("fixture-second");
    expect(s.state().config.model.model).toBe("fixture-second");
  }
});

it("external leader requires MCP for maestro, coordinator and member but not thread", async () => {
  const scripts: FakeScript[] = [];
  const f = await leaderFixture("pi", scripts);
  const model = "pi/fixture-model";
  await expect(f.start()).rejects.toMatchObject({ code: "invalid_input" });
  const input = { name: "test", workspaces: [f.cwd], model };
  await expect(f.runtime.createSuite(input)).rejects.toMatchObject({ code: "invalid_input" });
  const normal = await f.runtime.createSession({ model: "fake/fake-1" });
  track(normal);
  scripts.push(
    calls(["ensemble_init", { title: "Test" }], ["ensemble_add_member", { ...memberInput, model }]),
  );
  await normal.submit({ text: "start", workMode: "ensemble" });
  expect(
    normal.durableEvents().findLast((e) => e.type === "tool.completed")?.payload.error?.code,
  ).toBe("invalid_input");
  expect(
    f.provider.requests.flatMap((r) => r.tools).find((t) => t.name === "ensemble_add_member")
      ?.description,
  ).not.toContain(model);
  const c = await f.runtime.openSuite(
    (await f.runtime.createSuite({ ...input, model: "fake/fake-1" })).id,
  );
  const v = track(c);
  await expect(c.setAgent({ recipe: "pi", model: "fixture-model" })).rejects.toMatchObject({
    code: "invalid_input",
  });
  scripts.push(calls(["thread_start", { title: "Test", task: "sample", model }]));
  await c.submit({ text: "start" });
  await vi.waitFor(() => expect(v.suite?.threads[0]?.model.provider).toBe("pi"));
});

it.each(["do-forward", "do-other", "do-unknown"])(
  "external leader forwarded permission and row %s",
  async (text) => {
    const f = await leaderFixture();
    const requests: string[] = [];
    f.s.subscribe((e) => {
      if (e.type === "permission.requested") {
        requests.push(e.payload.requestId);
        void f.s.respondPermission(e.payload.requestId, { decision: "deny" });
      }
    });
    await f.s.submit({ text });
    expect(requests).toHaveLength(text === "do-forward" ? 0 : 1);
    if (text === "do-forward")
      expect(f.view.entries.filter((e) => e.kind === "tool")).toEqual([
        expect.objectContaining({
          name: "note_write",
          status: "ok",
          callId: expect.stringMatching(/^forward-/),
        }),
      ]);
  },
);

it.each(["ensemble", "suite"])(
  "external leader %s reopens lazily and pauses missed delivery",
  async (kind) => {
    const f = await leaderFixture();
    const suite =
      kind === "suite"
        ? await f.runtime.createSuite({ name: "test", model: external, workspaces: [f.cwd] })
        : undefined;
    const leader = suite ? await f.runtime.openSuite(suite.id) : f.s;
    if (suite) {
      track(leader);
      await leader.submit({ text: "do-thread" });
      await vi.waitFor(() =>
        expect(leader.durableEvents().some((e) => e.type === "suite.thread_reported")).toBe(true),
      );
    } else {
      await f.start();
      await vi.waitFor(() => expect(leader.isIdle()).toBe(true));
      await leader.postToEnsemble({ text: "@maestro check" });
    }
    await vi.waitFor(() => expect(leader.isIdle()).toBe(true));
    const events = leader.durableEvents();
    const index = events.findLastIndex(
      (e) => e.type === (suite ? "suite.thread_reported" : "ensemble.posted"),
    );
    expect(index).toBeGreaterThan(0);
    await leader.close();
    // 模拟投递源事件已落盘、目标消息尚未写入时退出。
    await writeFile(
      path.join(f.home, "sessions", leader.id + ".jsonl"),
      events
        .slice(0, index + 1)
        .map((e) => encodeDurableEvent(e))
        .join("\n") + "\n",
    );
    const resumed = suite
      ? await f.runtime.openSuite(suite.id)
      : await f.runtime.resumeSession(leader.id);
    track(resumed);
    expect(resumed.pendingInputs().items).toMatchObject([{ mode: kind, paused: true }]);
    expect((await f.trace()).some((r) => r.method === "session/resume")).toBe(false);
    await resumed.resumeInputs();
    await vi.waitFor(async () =>
      expect((await f.trace()).find((r) => r.method === "session/resume")).toMatchObject({
        sessionId: "fixture-agy-session",
      }),
    );
    await vi.waitFor(() => expect(resumed.isIdle()).toBe(true));
    expect(
      resumed
        .durableEvents()
        .filter(
          (e) => e.type === "message.user" && (suite ? e.payload.suiteReport : e.payload.ensemble),
        ),
    ).toHaveLength(1);
  },
);

async function roleSession(maestro = false) {
  const f = await setup(["--leader", "--commands=plan,compact,inspect"], false, true, {
    scripts: [],
  });
  await f.runtime.listExternalAgentSessionGroups();
  const suite = maestro
    ? undefined
    : await f.runtime.createSuite({
        name: "Score",
        instructions: "initial-role",
        model: external,
        workspaces: [f.cwd],
      });
  const s = suite ? await f.runtime.openSuite(suite.id) : await f.create();
  const view = track(s);
  const latest = async () => {
    const row = (await f.trace()).findLast((e) => e.method === "session/prompt");
    const msg = s.durableEvents().findLast((e) => e.type === "message.user");
    assert.isDefined(msg);
    const prompt = row?.prompt;
    assert(Array.isArray(prompt));
    return { message: msg.payload, blocks: prompt.map((b: { text: string }) => b.text) };
  };
  const edit = async () => {
    assert.isDefined(suite);
    await f.runtime.updateSuite({ id: suite.id, instructions: "edited-role" });
  };
  if (maestro) {
    await s.submit({ text: "do-init", workMode: "ensemble" });
    await vi.waitFor(() => expect(s.isIdle()).toBe(true));
    await s.compact();
  }
  return { s, view, latest, edit, runtime: f.runtime };
}

it.each(["first", "edited", "compact", "maestro"])(
  "external role mapped command first: %s",
  async (when) => {
    const f = await roleSession(when === "maestro");
    if (when === "edited" || when === "compact") {
      await f.s.submit({ text: "start" });
      if (when === "edited") await f.edit();
      else await f.s.compact();
    }
    await f.s.submit({ workMode: "plan", text: "sample" });
    const { message, blocks } = await f.latest();
    expect(blocks[0]).toBe("/plan sample");
    expect(blocks[1]).toContain(
      when === "maestro" ? "Maestro" : when === "edited" ? "edited-role" : "initial-role",
    );
    expect(message.externalRolePrompt).toBe(true);
    await f.s.submit({ text: "continue" });
    expect((await f.latest()).blocks).toEqual(["continue"]);
  },
);

it.each(["first", "edited", "compact", "maestro"])(
  "external role reported command defers: %s",
  async (when) => {
    const f = await roleSession(when === "maestro");
    if (when === "edited" || when === "compact") {
      await f.s.submit({ text: "start" });
      if (when === "edited") await f.edit();
      else await f.s.compact();
    }
    const text = when === "edited" ? "/inspect sample" : "/plan hello";
    await f.s.submit({ text });
    const { message, blocks } = await f.latest();
    expect(blocks).toEqual([text]);
    expect(message).not.toHaveProperty("externalRolePrompt");
    await f.s.submit({ text: "continue" });
    const next = await f.latest();
    expect(next.blocks[0]).toContain(
      when === "maestro" ? "Maestro" : when === "edited" ? "edited-role" : "initial-role",
    );
    expect(next.message.externalRolePrompt).toBe(true);
    expect(next.blocks[1]).toBe("continue");
  },
);

it("external role steer keeps reported commands before quotes and defers", async () => {
  const f = await roleSession();
  const turn = f.s.submit({ text: "do-hold" });
  await vi.waitFor(async () => expect((await f.latest()).blocks).toContain("do-hold"));
  await f.edit();
  await f.s.enqueueInput("steer", { text: "/inspect check", quotes: [{ text: "quote" }] });
  await turn;
  const { message, blocks } = await f.latest();
  expect(message.steer).toBe(true);
  expect(blocks).toEqual(["/inspect check", "> quote\n\n"]);
  expect(message).not.toHaveProperty("externalRolePrompt");
  await f.s.submit({ text: "continue" });
  expect((await f.latest()).blocks[0]).toContain("edited-role");
});

it.each(["plain", "mapped", "quote", "path"])(
  "external role rewind text and first line: %s",
  async (kind) => {
    const f = await roleSession();
    const text = kind === "path" ? "/plan/notes.txt" : "line one\nline two";
    const quotes = kind === "quote" ? [{ text: "quoted line" }] : undefined;
    if (kind === "mapped") {
      await f.s.submit({ text: "start" });
      await f.edit();
    }
    await f.s.submit({
      text,
      ...(kind === "mapped" ? { workMode: "plan" as const } : {}),
      ...(quotes ? { quotes } : {}),
    });
    const { message, blocks } = await f.latest();
    expect(message.externalRolePrompt).toBe(true);
    if (kind === "path") expect(blocks[0]).toContain("initial-role");
    const target = (await f.s.rewindTargets())[0];
    const shown = kind === "mapped" ? "/plan " + text : text;
    expect(target).toMatchObject({ text: shown, firstLine: shown.split("\n")[0] });
    expect(target?.quotes).toEqual(quotes);
    expect(f.view.entries.filter((e) => e.kind === "user").at(-1)?.content).toContainEqual({
      type: "text",
      text,
    });
  },
);

it("external role session search indexes user text but not the reattached maestro prompt", async () => {
  const f = await roleSession(true);
  await f.s.submit({ text: "find-this-line" });
  expect(await f.runtime.searchSessions("find-this-line")).toContainEqual(
    expect.objectContaining({ sessionId: f.s.id }),
  );
  expect(await f.runtime.searchSessions("Delegate file changes to members")).toEqual([]);
});

it("external role unreported compact name remains plain text", async () => {
  const f = await setup(["--leader", "--commands=plan"], false, true, { scripts: [] });
  const suite = await f.runtime.createSuite({
    name: "Score",
    model: external,
    workspaces: [f.cwd],
  });
  const s = await f.runtime.openSuite(suite.id);
  const view = track(s);
  await s.submit({ text: "/compact" });
  expect(view.externalCommands?.map((command) => command.name)).toEqual(["plan"]);
  const messages = () => s.durableEvents().filter((e) => e.type === "message.user");
  expect(messages()[0]?.payload.externalRolePrompt).toBe(true);
  await s.submit({ text: "continue" });
  expect(messages()[1]?.payload.externalRolePrompt).toBeUndefined();
});
