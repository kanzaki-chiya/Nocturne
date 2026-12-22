import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlatform, createRuntime, FakeProvider, type ToolContext } from "@nocturne/core";
import { api, readDaemon } from "@openartifactsai/harness-kit";
import { startFakeDaemon } from "@openartifactsai/harness-kit/testing";
import { LIBRARY_ROUTES, type ArtifactView } from "@openartifactsai/protocol";
import { expect, it, onTestFinished, vi } from "vitest";
import { createOpenArtifactConnector } from "../src/index.js";
import { deriveSessionArtifacts } from "@nocturne/core/protocol";

const url = "open-artifacts://artifact/art_test";
const source = "https://TEST.invalid:8443/asset";
const edits = [
  { action: "publish", url, files: { "a.txt": "test" } },
  {
    action: "publish",
    type_url: "open-artifacts://type/page",
    title: "test",
    library_folder: "fld_test",
  },
  { action: "move", url, library_folder: "top" },
  { action: "call", url, name: "media", args: {} },
  { action: "call", url, name: "check" },
];
const network = [
  { action: "import", source },
  { action: "call", url, name: "capture", args: { source } },
];
const media = { action: "call", url, name: "media", args: { kind: "image" } };
const remove = [
  { action: "adopt", url },
  { action: "delete", url },
];

async function realConnector() {
  const root = await mkdtemp(join(tmpdir(), "nct-artifact-roundtrip-"));
  const children: ChildProcess[] = [];
  const connector = createOpenArtifactConnector({
    home: join(root, "oa"),
    daemon: {
      env: { ...process.env, OPEN_ARTIFACTS_HOME_WORKSPACE: join(root, "files") },
      spawn(start) {
        const child = spawn(process.execPath, [start.bin, ...start.args], {
          env: start.env,
          stdio: "ignore",
          windowsHide: true,
        });
        children.push(child);
        return child;
      },
    },
  });
  onTestFinished(async () => {
    connector.close();
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null) {
        const done = new Promise((resolve) => child.once("exit", resolve));
        child.kill();
        await done;
      }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { connector, root };
}

it("真实 daemon 读回的文件和文档原样保留本机地址", async () => {
  const { connector, root } = await realConnector();
  const tools = connector.tools({ mainSession: true });
  const ctx = {
    sessionId: "local-source",
    cwd: root,
    signal: AbortSignal.timeout(20000),
  } as ToolContext;
  async function run(name: string, args: Record<string, unknown>) {
    const tool = tools.find((entry) => entry.name === name);
    if (!tool) throw Error(name);
    const result = await tool.execute(args, ctx);
    expect(result.status).toBe("ok");
    return result;
  }
  const created = await run("Artifact", {
    action: "publish",
    type_url: "open-artifacts://type/page",
    title: "Local source",
    capabilities: { db: true },
    open: "never",
  });
  expect(created.modelContent).not.toMatch(/- view it: http|"view_url"|"embed_url"/i);
  const { url, root: folder } = created.output as { url: string; root: string };
  const files = {
    "index.html":
      '<a href="http://localhost:3000/x">Open</a>\nconst r = await fetch("http://localhost:3000/api").then(x=>x.json());',
    "notes.txt": "http://localhost:3000 begins this file\n",
  };
  await run("Artifact", { action: "publish", url, files, open: "never" });
  const paths = Object.keys(files);
  const many = await run("Artifact", { action: "read", url, paths });
  for (const [path, original] of Object.entries(files)) {
    const fromDisk = await readFile(join(folder, path), "utf8");
    expect(fromDisk).toBe(original);
    const one = await run("Artifact", { action: "read", url, path });
    expect.soft(JSON.parse(one.modelContent).content).toBe(fromDisk);
    expect.soft(one.output).toMatchObject({ content: fromDisk });
    expect
      .soft(JSON.parse(many.modelContent).files)
      .toContainEqual(expect.objectContaining({ path, content: fromDisk }));
  }
  const data = { hook: "http://localhost:3000/hook", view_url: "http://localhost:3000/value" };
  await run("ArtifactData", { action: "set", url, path: "links/local", data });
  const doc = await run("ArtifactData", { action: "get", url, path: "links/local" });
  expect(JSON.parse(doc.modelContent).data).toEqual(data);
  expect(doc.output).toMatchObject({ data });
});

it("真实 daemon 交接开始表单后，工具结果和持久事件只去掉宿主页脚地址", async () => {
  const { connector, root } = await realConnector();
  await connector.syncSession(
    {
      sessionId: "library",
      workspace: root,
      role: "main",
      may: { create: true, modify: true, remove: true, reply: true },
    },
    { ensure: true },
  );
  const daemon = await readDaemon(join(root, "oa"));
  if (!daemon) throw Error("Missing test daemon");
  const prompt =
    "http://localhost:3000/x\n---\nArtifact root: /sample. View it: http://127.0.0.1:3000/a/keep.";
  const made = await api<ArtifactView>(daemon, LIBRARY_ROUTES.create, {
    type: "page",
    title: "Brief",
    start: {},
    prompt,
  });
  expect(made.url).toMatch(/^open-artifacts:\/\/artifact\//);
  let adopted = false;
  const provider = new FakeProvider({
    handler: () => {
      if (adopted)
        return [
          { type: "text_delta", text: "done" },
          { type: "finish", reason: "stop" },
        ];
      adopted = true;
      return [
        {
          type: "tool_call",
          name: "Artifact",
          input: { action: "adopt", url: made.url },
          toolCallId: "take",
        },
        { type: "finish", reason: "tool_calls" },
      ];
    },
  });
  const runtime = await createRuntime({
    cwd: root,
    sessionsDir: join(root, "sessions"),
    providers: [provider],
    openArtifact: connector,
    interactive: false,
    permissions: { autoApproveAsk: true },
  });
  try {
    const session = await runtime.createSession({
      model: "fake/fake-1",
      permissionPreset: "auto-edit",
    });
    await session.submit({ text: "Adopt the brief." });
    const events = session.durableEvents();
    const result = events.find((e) => e.type === "tool.completed")?.payload;
    if (!result) throw Error("Missing tool.completed");
    expect(result.status).toBe("ok");
    const output = result.output as { messages: string[] };
    const model = JSON.parse(result.modelContent) as { messages: string[] };
    for (const { messages } of [output, model]) {
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatch(/^\[Open Artifacts\] The person made /);
      expect(messages[0]).toContain(prompt);
      expect.soft(messages[0]?.endsWith(`Artifact root: ${made.root}.`)).toBe(true);
    }
    expect(JSON.stringify(events).includes(daemon.url)).toBe(false);
  } finally {
    await runtime.close();
  }
});

it("真实 daemon 自动打开新作品，旧链接可写可读，删除后不再出现在会话中", async () => {
  const { connector, root } = await realConnector();
  let link = "";
  let index = 0;
  const provider = new FakeProvider({
    handler: () => {
      const input = [
        { action: "publish", type_url: "open-artifacts://type/page", title: "Tides" },
        { action: "publish", url: link, files: { "index.html": "<h1>Tides</h1>" } },
        { action: "open", url: link },
        { action: "delete", url: link },
      ][index++];
      if (!input)
        return [
          { type: "text_delta", text: "done" },
          { type: "finish", reason: "stop" },
        ];
      return [
        { type: "tool_call", name: "Artifact", input, toolCallId: `art-${index}` },
        { type: "finish", reason: "tool_calls" },
      ];
    },
  });
  const runtime = await createRuntime({
    cwd: root,
    sessionsDir: join(root, "sessions"),
    providers: [provider],
    openArtifact: connector,
    interactive: false,
    permissions: { autoApproveAsk: true },
  });
  try {
    const opened: string[] = [];
    runtime.onOpenArtifactEvent((e) => {
      if (e.kind === "open") opened.push(e.ticket.url);
    });
    const session = await runtime.createSession({
      model: "fake/fake-1",
      permissionPreset: "auto-edit",
    });
    session.subscribe((e) => {
      if (e.type === "tool.completed" && e.payload.artifact) link = e.payload.artifact.url;
    });
    await session.submit({ text: "Create a local page, edit it, open it and delete it." });
    const events = session.durableEvents();
    const results = events.filter((e) => e.type === "tool.completed");
    expect(results.map((e) => e.payload.status)).toEqual(["ok", "ok", "ok", "ok"]);
    expect(
      /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/a\/|"(?:embed_url|embedUrl)"/i.test(
        JSON.stringify(events),
      ),
    ).toBe(false);
    expect(link).toMatch(/^open-artifact:\/\/artifact\/[^#/?]+$/);
    for (const e of results) expect(e.payload.artifact?.url).toBe(link);
    expect(opened).toContain(link);
    expect(results[1]?.payload.artifact).toMatchObject({ type: "page", open: true });
    expect(results[3]?.payload.artifact?.removed).toBe(true);
    const deletion = events.findIndex(
      (e) => e.type === "tool.completed" && e.payload.artifact?.removed,
    );
    expect(deriveSessionArtifacts(events.slice(0, deletion))).toMatchObject([
      { url: link, title: "Tides" },
    ]);
    expect(deriveSessionArtifacts(events)).toEqual([]);
  } finally {
    await runtime.close();
  }
});

it("Artifact 动作清单、参数、域名和权限主体与执行一致", async () => {
  const connector = createOpenArtifactConnector({ autoStart: false });
  const tool = connector.tools({ mainSession: true }).find((t) => t.name === "Artifact");
  if (!tool) throw Error("Missing Artifact");
  const cwd = tmpdir();
  const subjects = (input: unknown) =>
    tool.permissionSubjects(input, { cwd, workspaceRoot: cwd, paths: createPlatform().paths });
  const edit = { kind: "edit", target: cwd };
  const expected = [
    "quickstart",
    "list",
    "publish",
    "move",
    "read",
    "history",
    "open",
    "call",
    "adopt",
    "import",
    "delete",
  ];
  expect(tool.inputSchema).toMatchObject({
    properties: { action: { enum: expected }, panel: { enum: ["export"] } },
  });
  expect([...tool.description.matchAll(/^- (\w+) /gm)].map((m) => m[1])).toEqual(expected);
  expect(tool.description).not.toMatch(/\bshare\b|\bcloud\b|\blan\b|\brole\b/i);
  for (const action of ["quickstart", "list", "read", "history", "open"])
    expect(subjects({ action })).toEqual([]);
  for (const args of edits) expect(subjects(args)).toEqual([edit]);
  for (const args of network)
    expect(subjects(args)).toEqual([
      edit,
      expect.objectContaining({ kind: "network", target: "test.invalid:8443" }),
    ]);
  expect(
    subjects({ action: "import", source: "https://EXAMPLE.INVALID:443/file" })[1],
  ).toMatchObject({ target: "example.invalid" });
  for (const args of remove)
    expect(subjects(args)).toEqual([
      edit,
      { kind: "mcp", target: `open-artifact/Artifact/${args.action}`, readOnly: false },
    ]);
  expect(subjects(media)).toEqual([
    edit,
    { kind: "mcp", target: "open-artifact/Artifact/media", readOnly: false },
  ]);
  for (const args of [
    { action: "share" },
    { action: "unknown" },
    { action: "unpublish" },
    { action: "publish", cloud: {} },
    { action: "publish", lan: false },
    { action: "publish", role: "viewer" },
    { action: "open", panel: "share" },
  ]) {
    expect(await tool.execute(args, {} as ToolContext)).toMatchObject({
      status: "error",
      error: { code: "not_granted" },
    });
  }
  for (const bad of [
    undefined,
    "",
    "file:///x",
    "https://",
    "http://user@example.invalid",
    "bad url",
  ]) {
    for (const args of [
      { action: "import", source: bad },
      { action: "call", name: "capture", args: { source: bad } },
    ]) {
      expect(await tool.execute(args, {} as ToolContext)).toMatchObject({
        status: "error",
        error: { code: "invalid_input" },
      });
    }
  }
  connector.close();
});

it.each(["read-only", "auto-edit"] as const)(
  "%s 不把被拒绝的操作交给上游",
  async (permissionPreset) => {
    const root = await mkdtemp(join(tmpdir(), "nct-artifact-actions-"));
    const calls = vi.fn(() => ({ url }));
    const fake = await startFakeDaemon({ onToolCall: calls });
    const connector = createOpenArtifactConnector({ home: fake.home, autoStart: false });
    const inputs =
      permissionPreset === "read-only"
        ? [...edits, ...network, media, ...remove]
        : [...network, media];
    let issued = false;
    const provider = new FakeProvider({
      handler: () => {
        if (issued)
          return [
            { type: "text_delta", text: "done" },
            { type: "finish", reason: "stop" },
          ];
        issued = true;
        return [
          ...inputs.map((input, i) => ({
            type: "tool_call" as const,
            toolCallId: `call-${i}`,
            name: "Artifact",
            input,
          })),
          { type: "finish", reason: "tool_calls" },
        ];
      },
    });
    const runtime = await createRuntime({
      cwd: root,
      sessionsDir: join(root, "sessions"),
      providers: [provider],
      openArtifact: connector,
      interactive: true,
    });
    try {
      const session = await runtime.createSession({ model: "fake/fake-1", permissionPreset });
      const asked: string[] = [];
      session.subscribe((e) => {
        if (e.type === "permission.requested") {
          asked.push(...e.payload.subjects.map((s) => s.target));
          void session.respondPermission(e.payload.requestId, { decision: "deny" });
        }
      });
      await session.submit({ text: "Exercise artifact permissions" });
      expect(calls).not.toHaveBeenCalled();
      const results = session.durableEvents().filter((e) => e.type === "tool.completed");
      expect(results).toHaveLength(inputs.length);
      for (const event of results) expect(event.payload.status).toBe("denied");
      if (permissionPreset === "auto-edit") {
        expect(asked.filter((t) => t === "test.invalid:8443")).toHaveLength(2);
        expect(asked).toContain("open-artifact/Artifact/media");
      } else expect(asked).toEqual([]);
    } finally {
      await runtime.close();
      await fake.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);
