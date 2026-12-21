/**
 * 外部 agent 会话：分叉、技能、执行方式、压缩、只还原文件（ADR-0138 2026-12-22 修订）。
 * 用假的 agy（fixtures/fake-agy.mjs，按 JSON-RPC 应答）验证，不启动真实 agy。
 */
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import {
  createPlatform,
  createRuntime,
  FakeProvider,
  loadConfig,
  type RuntimeSession,
} from "@nocturne/core";
import {
  decodeDurableEvent,
  replaySessionView,
  userEntryText,
  type DurableEvent,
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

interface TraceRow {
  method: string;
  pid: number;
  sessionId?: string;
  prompt?: { type: string; text?: string }[];
}

async function setup(
  args: string[] = [],
  options: { recipe?: string; linkedParent?: boolean } = {},
) {
  const recipe = options.recipe ?? "antigravity";
  const root = await mkdtemp(path.join(os.tmpdir(), "nctrn-agy-compat-"));
  roots.push(root);
  const home = path.join(root, "home");
  const parent = options.linkedParent ? path.join(root, "alias") : root;
  if (options.linkedParent) {
    const real = path.join(root, "real");
    await mkdir(real);
    await symlink(real, parent, "junction");
  }
  const cwd = path.join(parent, "workspace");
  const tracePath = path.join(root, "wire.jsonl");
  await mkdir(cwd, { recursive: true });
  await mkdir(path.join(home, "skills", "fixture-skill"), { recursive: true });
  await mkdir(path.join(home, "skills", "compact"), { recursive: true });
  await writeFile(
    path.join(home, "skills", "fixture-skill", "SKILL.md"),
    "---\nname: fixture-skill\ndescription: Fixture skill\n---\nFixture skill body\n",
  );
  await writeFile(
    path.join(home, "skills", "compact", "SKILL.md"),
    "---\nname: compact\ndescription: Same name as the agent command\n---\nCompact skill body\n",
  );
  await writeFile(
    path.join(home, "config.json"),
    JSON.stringify({ modelsDev: false, skills: { sources: { agents: false, claude: false } } }),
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
      ],
    }),
  );
  const platform = { ...createPlatform(), homeDir: () => root, nocturneHome: () => home };
  const config = await loadConfig(platform, { nocturneHome: home, env: () => undefined });
  const acp = createAcpConnector(platform);
  assert(acp.openSession !== undefined);
  const normal = vi.fn(() => [
    { type: "text_delta" as const, text: "Local response" },
    { type: "finish" as const, reason: "stop" as const },
  ]);
  const sessionsDir = path.join(home, "sessions");
  const runtime = await createRuntime({
    config,
    cwd,
    sessionsDir,
    interactive: true,
    providers: [new FakeProvider({ handler: normal })],
    externalAgents: { ...acp, readSessionQuota: () => Promise.resolve(null) },
    sessionMcpCommand: { command: process.execPath, args: ["unused-stdio-entry"] },
  });
  const trace = async (): Promise<TraceRow[]> =>
    (await readFile(tracePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as TraceRow);
  const prompts = async () =>
    (await trace()).filter((row) => row.method === "session/prompt").map((row) => row.prompt ?? []);
  const create = async (preset = "default") => {
    const session = await runtime.createSession({
      model: "fixture-model",
      agent: { recipe },
      permissionPreset: preset,
    });
    sessions.push(session);
    return session;
  };
  const open = async (id: string) => {
    const session = await runtime.resumeSession(id);
    sessions.push(session);
    return session;
  };
  const logs = async () =>
    (await readdir(sessionsDir)).filter((name) => name.endsWith(".jsonl")).sort();
  const readLog = async (id: string): Promise<DurableEvent[]> =>
    (await readFile(path.join(sessionsDir, id + ".jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => decodeDurableEvent(line));
  return { runtime, create, open, trace, prompts, logs, readLog, home, cwd, sessionsDir, normal };
}

function lastUserSeq(session: RuntimeSession) {
  const last = session.durableEvents().findLast((event) => event.type === "message.user");
  assert(last !== undefined);
  return last.seq;
}
const userMessages = (session: RuntimeSession) =>
  session
    .durableEvents()
    .flatMap((event) => (event.type === "message.user" ? [event.payload] : []));
const promptText = (prompt: { text?: string }[]) => prompt.map((block) => block.text ?? "");

describe("分叉", () => {
  it("agent 声明 fork 时整段分叉：日志复制、配方不变、externalSessionId 换新，分叉会话的更新不进源会话", async () => {
    const f = await setup(["--fork"]);
    const session = await f.create();
    expect(await session.submit({ text: "hello" })).toBe("done");
    const [group] = await f.runtime.listExternalAgentSessionGroups();
    expect(group?.fork).toBe(true);
    const before = await f.logs();
    const snapshot = await f.runtime.observeSession(
      { sessionId: session.id },
      { onEvent: vi.fn() },
    );
    expect(snapshot.externalFork).toBe(true);
    const id = await f.runtime.forkSession(session.id, { targetSeq: lastUserSeq(session) });
    expect((await f.logs()).length).toBe(before.length + 1);
    const source = session.durableEvents();
    const copied = await f.readLog(id);
    expect(copied.slice(1, source.length).map((event) => [event.seq, event.type])).toEqual(
      source.slice(1).map((event) => [event.seq, event.type]),
    );
    expect(copied.some((event) => event.type === "session.rewound")).toBe(false);
    expect(copied.at(-1)).toMatchObject({
      type: "session.config_changed",
      payload: { agent: { recipe: "antigravity", externalSessionId: "fixture-agy-fork-1" } },
    });
    const first = copied[0];
    assert(first?.type === "session.created");
    expect(first.payload.agent?.recipe).toBe("antigravity");
    expect(first.payload.forkedFrom).toEqual({ sessionId: session.id, seq: source.at(-1)?.seq });
    // 源会话不变，分叉会话推来的命令没有写进源会话
    expect(
      source.some(
        (event) =>
          event.type === "session.config_changed" &&
          event.payload.agent?.externalSessionId?.startsWith("fixture-agy-fork-") === true,
      ),
    ).toBe(false);
    expect(JSON.stringify(source)).not.toContain("forked-only");
    const rows = await f.trace();
    expect(rows.find((row) => row.method === "session/fork")?.sessionId).toBe(
      "fixture-agy-session",
    );
    expect(rows.find((row) => row.method === "session/close")?.sessionId).toBe(
      "fixture-agy-fork-1",
    );
  });

  it("新会话第一次发送在自己的进程里用 session/resume 接回分叉会话", async () => {
    const f = await setup(["--fork"]);
    const session = await f.create();
    expect(await session.submit({ text: "hello" })).toBe("done");
    const id = await f.runtime.forkSession(session.id);
    const forked = await f.open(id);
    expect(await forked.submit({ text: "next" })).toBe("done");
    const rows = await f.trace();
    const fork = rows.find((row) => row.method === "session/fork");
    const resumed = rows.find(
      (row) => row.method === "session/resume" && row.sessionId === "fixture-agy-fork-1",
    );
    expect(resumed).toBeDefined();
    expect(resumed?.pid).not.toBe(fork?.pid);
    expect(rows.some((row) => row.method === "session/load")).toBe(false);
  });

  it("session/resume 接不回时改用 session/load，回放的更新不写日志", async () => {
    const f = await setup(["--fork", "--resume-fork-fails"]);
    const session = await f.create();
    expect(await session.submit({ text: "hello" })).toBe("done");
    const id = await f.runtime.forkSession(session.id);
    const forked = await f.open(id);
    expect(await forked.submit({ text: "next" })).toBe("done");
    const rows = await f.trace();
    expect(
      rows.filter((row) => row.sessionId === "fixture-agy-fork-1").map((row) => row.method),
    ).toEqual(["session/close", "session/resume", "session/load"]);
    const log = JSON.stringify(await f.readLog(id));
    expect(log).not.toContain("Replayed user turn");
    expect(log).not.toContain("Already persisted transcript");
  });

  it("agent 没有声明 fork 时拒绝，不留新会话", async () => {
    const f = await setup();
    const session = await f.create();
    expect(await session.submit({ text: "hello" })).toBe("done");
    expect((await f.runtime.listExternalAgentSessionGroups())[0]?.fork).toBeUndefined();
    const cached = JSON.parse(
      await readFile(path.join(f.home, "external-agent-models.json"), "utf8"),
    ) as { entries: { antigravity: { fork: boolean } } };
    expect(cached.entries.antigravity.fork).toBe(false);
    const before = await f.logs();
    await expect(f.runtime.forkSession(session.id)).rejects.toMatchObject({
      code: "invalid_command",
    });
    expect(await f.logs()).toEqual(before);
    expect((await f.trace()).some((row) => row.method === "session/fork")).toBe(false);
  });

  it("targetSeq 不是最新位置时报 invalid_command", async () => {
    const f = await setup(["--fork"]);
    const session = await f.create();
    expect(await session.submit({ text: "one" })).toBe("done");
    const first = lastUserSeq(session);
    expect((await f.runtime.listExternalAgentSessionGroups())[0]?.fork).toBe(true);
    expect(await session.submit({ text: "two" })).toBe("done");
    await expect(f.runtime.forkSession(session.id, { targetSeq: first })).rejects.toMatchObject({
      code: "invalid_command",
      message: "外部 agent 会话不支持分叉",
    });
    expect((await f.trace()).some((row) => row.method === "session/fork")).toBe(false);
  });

  it("运行中报 session_busy", async () => {
    const f = await setup(["--fork"]);
    const session = await f.create();
    expect(await session.submit({ text: "hello" })).toBe("done");
    const thinking = Promise.withResolvers<undefined>();
    session.subscribe((event) => {
      if (event.type === "runtime.status" && event.payload.status === "thinking")
        thinking.resolve(undefined);
    });
    const running = session.submit({ text: "cancel" });
    await thinking.promise;
    await expect(f.runtime.forkSession(session.id)).rejects.toMatchObject({
      code: "session_busy",
    });
    session.interrupt();
    await expect(running).resolves.toBe("aborted");
  });

  it("关闭分支失败时不写本地会话", async () => {
    const f = await setup(["--fork", "--close-fails"]);
    const session = await f.create();
    await session.submit({ text: "hello" });
    const before = await f.logs();
    await expect(f.runtime.forkSession(session.id)).rejects.toThrow("Fixture close failed");
    expect(await f.logs()).toEqual(before);
  });
  it("已关闭的源会话先接回再分叉", async () => {
    const f = await setup(["--fork"]);
    const source = await f.create();
    await source.submit({ text: "hello" });
    await source.close();
    const id = await f.runtime.forkSession(source.id);
    expect((await f.readLog(id)).at(-1)).toMatchObject({
      payload: { agent: { externalSessionId: "fixture-agy-fork-1" } },
    });
    expect(
      (await f.trace())
        .filter((r) => ["session/resume", "session/fork"].includes(r.method))
        .map((r) => r.method),
    ).toEqual(["session/resume", "session/fork"]);
  });
  it("agy 分叉失败时不留新会话", async () => {
    const f = await setup(["--fork", "--fork-fails"]);
    const session = await f.create();
    expect(await session.submit({ text: "hello" })).toBe("done");
    const before = await f.logs();
    await expect(f.runtime.forkSession(session.id)).rejects.toThrow("Fixture fork failed");
    expect(await f.logs()).toEqual(before);
  });

  it("Nocturne 写入失败时不留新会话，agy 侧分叉会话已关闭", async () => {
    const f = await setup(["--fork"]);
    const session = await f.create();
    expect(await session.submit({ text: "hello" })).toBe("done");
    // 附件目录里的链接让日志复制失败（copyDirectory 拒绝非文件非目录）
    const attachments = path.join(f.sessionsDir, "attachments", session.id);
    await mkdir(attachments, { recursive: true });
    await symlink(
      f.cwd,
      path.join(attachments, "link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const before = await f.logs();
    await expect(f.runtime.forkSession(session.id)).rejects.toThrow();
    expect(await f.logs()).toEqual(before);
    expect((await f.trace()).find((row) => row.method === "session/close")?.sessionId).toBe(
      "fixture-agy-fork-1",
    );
  });
});

describe("技能", () => {
  it("Nocturne 独有的技能按快照落盘并出现在发送正文里；与 agent 命令同名时要求直接发命令", async () => {
    const f = await setup();
    const session = await f.create();
    const described = await session.describeSkills();
    expect(described.skills.map((skill) => skill.name)).toEqual(
      expect.arrayContaining(["fixture-skill", "compact"]),
    );
    expect(await session.submit({ text: "use it", skill: { name: "fixture-skill" } })).toBe("done");
    const [message] = userMessages(session);
    expect(message?.skill).toMatchObject({ name: "fixture-skill" });
    expect(message?.skill?.body).toContain("Fixture skill body");
    const sent = promptText((await f.prompts())[0] ?? []).join("\n");
    expect(sent).toContain("use it");
    expect(sent).toContain('<skill name="fixture-skill">');
    expect(sent).toContain("Fixture skill body");
    await expect(session.submit({ text: "x", skill: { name: "compact" } })).rejects.toMatchObject({
      code: "invalid_command",
    });
  });
});

describe("执行方式", () => {
  it("命令在列表里时发送「命令 + 空格 + 正文」并记 workMode，不切预设、不设目标", async () => {
    const f = await setup(["--commands=compact,plan,grill-me,goal"]);
    const session = await f.create();
    await f.runtime.listExternalAgentSessionGroups();
    await expect(session.submit({ text: "before", workMode: "plan" })).rejects.toMatchObject({
      code: "invalid_command",
    });
    expect(await session.submit({ text: "start" })).toBe("done");
    expect(await session.submit({ text: "Draft it", workMode: "plan" })).toBe("done");
    expect(await session.submit({ text: "Finish it", workMode: "goal" })).toBe("done");
    const prompts = await f.prompts();
    expect(prompts.map((prompt) => prompt[0]?.text)).toEqual([
      "start",
      "/plan Draft it",
      "/goal Finish it",
    ]);
    const [, plan, goal] = userMessages(session);
    expect(plan?.workMode).toEqual({ name: "plan", body: "/plan" });
    expect(goal?.workMode).toEqual({ name: "goal", body: "/goal" });
    const view = replaySessionView(session.durableEvents());
    const users = view.entries.filter((entry) => entry.kind === "user");
    expect(users.map((entry) => entry.kind === "user" && userEntryText(entry))).toEqual([
      "start",
      "Draft it",
      "Finish it",
    ]);
    expect(session.state().config.permissionPreset).toBe("default");
    expect(view.goal).toBeUndefined();
    expect(view.plan).toBeUndefined();
    expect(await session.submit({ text: "details", workMode: "grill-me" })).toBe("done");
    expect((await f.prompts()).at(-1)?.[0]?.text).toBe("/grill-me details");
    await session.submit({ text: "clear-commands" });
    await expect(session.submit({ text: "again", workMode: "goal" })).rejects.toMatchObject({
      code: "invalid_command",
    });
  });

  it("命令不在列表里或没有映射时不可用", async () => {
    const f = await setup();
    const session = await f.create();
    await expect(session.submit({ text: "Draft it", workMode: "plan" })).rejects.toMatchObject({
      code: "invalid_command",
    });
    const g = await setup(["--commands=compact,plan,grill-me,goal,swarm"]);
    const other = await g.create();
    await other.submit({ text: "start" });
    expect(await other.submit({ text: "ok", workMode: "plan" })).toBe("done");
    await expect(other.submit({ text: "go", workMode: "fugue" })).rejects.toMatchObject({
      code: "invalid_command",
    });
  });
});

describe("压缩", () => {
  it("声明 compactCommand 时等价于发送这条命令", async () => {
    const f = await setup();
    const session = await f.create();
    await session.compact();
    expect((await f.prompts()).map((prompt) => promptText(prompt))).toEqual([["/compact"]]);
    expect(userMessages(session).map((message) => message.content)).toEqual([
      [{ type: "text", text: "/compact" }],
    ]);
  });

  it("没有声明时仍报 invalid_command", async () => {
    const f = await setup([], { recipe: "opencode" });
    const session = await f.create();
    await expect(session.compact()).rejects.toMatchObject({ code: "invalid_command" });
    const supported = await setup();
    await (await supported.create()).compact();
    expect((await supported.prompts())[0]?.[0]?.text).toBe("/compact");
  });
});

describe("只还原文件与每轮改动", () => {
  it("从带链接的父目录打开工作区能还原普通文件，仍跳过工作区内的链接", async () => {
    const f = await setup([], { linkedParent: true });
    const session = await f.create();
    expect(session.state().meta.cwd).toBe(f.cwd);
    expect(session.state().meta.workspaceRoot).not.toBe(f.cwd);
    const target = path.join(f.cwd, "target");
    await mkdir(target);
    await symlink(target, path.join(f.cwd, "link"), "junction");
    const regular = path.join(f.cwd, "regular.txt");
    const linked = path.join(f.cwd, "link", "nested.txt");
    const created = path.join(f.cwd, "created.txt");
    for (const file of [regular, linked]) await writeFile(file, "old");
    const ops = [
      { path: "regular.txt", oldText: "old", newText: "new", content: "new" },
      { path: "link/nested.txt", oldText: "old", newText: "new", content: "new" },
      { path: "created.txt", newText: "new", content: "new" },
    ];
    await session.submit({ text: "fs " + JSON.stringify({ ops }) });
    const seq = lastUserSeq(session);
    assert(seq !== undefined);
    expect.soft((await session.rewindTargets())[0]?.files).toMatchObject([
      { path: regular, action: "restore" },
      { path: linked, action: "untracked" },
      { path: created, action: "delete" },
    ]);
    expect.soft(await session.rewind(seq, "files")).toMatchObject([
      { path: regular, result: "restored" },
      { path: linked, result: "skipped" },
      { path: created, result: "deleted" },
    ]);
    expect.soft(await readFile(regular, "utf8")).toBe("old");
    expect(await readFile(path.join(target, "nested.txt"), "utf8")).toBe("new");
    await expect(readFile(created)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("工作区外新建和修改只计入 other，改动、预览与实际还原只包含工作区内文件", async () => {
    const f = await setup();
    const session = await f.create();
    const inside = path.join(f.cwd, "inside.txt");
    const created = path.join(f.cwd + "2", "plan.txt");
    const modified = path.join(path.dirname(f.cwd), "outside.txt");
    for (const file of [inside, modified]) await writeFile(file, "old");
    const ops = [
      { path: created, newText: "plan", content: "plan" },
      { path: modified, oldText: "old", newText: "updated", content: "updated" },
      { path: inside, oldText: "old", newText: "new", content: "new" },
    ];
    await session.submit({ text: "fs " + JSON.stringify({ ops }) });
    const seq = lastUserSeq(session);
    assert(seq !== undefined);
    const summary = {
      seq,
      files: [{ path: inside }],
      untrackedCalls: 2,
      untrackedByKind: [{ kind: "other", count: 2 }],
    };
    expect.soft(await session.turnChanges()).toMatchObject([summary]);
    expect.soft(await session.rewindTargets()).toMatchObject([summary]);
    expect.soft(await session.rewind(seq, "files")).toEqual([{ path: inside, result: "restored" }]);
    expect.soft(await readFile(inside, "utf8")).toBe("old");
    expect.soft(await readFile(modified, "utf8")).toBe("updated");
    expect(await readFile(created, "utf8")).toBe("plan");
    await expect(session.turnChangeDiff(seq, modified)).rejects.toMatchObject({
      code: "invalid_command",
    });
  });

  it("跨两轮撤销整份和片段编辑，仅跳过歧义、漂移和内容已变的新文件", async () => {
    const f = await setup();
    const session = await f.create();
    const file = (name: string) => path.join(f.cwd, name);
    const edit = (ops: object[]) => session.submit({ text: "fs " + JSON.stringify({ ops }) });
    await writeFile(file("one"), "first\n");
    await writeFile(file("two"), "aa");
    await writeFile(file("three"), "before");
    await edit([
      { path: "one", oldText: "first\n", newText: "second\n", content: "second\n" },
      { path: "two", oldText: "aa", newText: "bb", content: "bb" },
      { path: "three", oldText: "before", newText: "after", content: "after" },
      { path: "four", newText: "created", content: "created" },
    ]);
    const seq = lastUserSeq(session);
    assert(seq !== undefined);
    await edit([{ path: "one", oldText: "second", newText: "third", content: "third\n" }]);
    await writeFile(file("two"), "bbb");
    await writeFile(file("three"), "edited");
    await writeFile(file("four"), "more");
    expect((await session.turnChanges()).map((turn) => turn.seq)).toEqual([
      seq,
      lastUserSeq(session),
    ]);
    const files = await session.rewind(seq, "files");
    expect(files.map((row) => row.result)).toEqual(["restored", "skipped", "skipped", "skipped"]);
    expect(
      await Promise.all(
        ["one", "two", "three", "four"].map((name) => readFile(file(name), "utf8")),
      ),
    ).toEqual(["first\n", "bbb", "edited", "more"]);
  });

  it("列出每轮改动并按 diff 还原；conversation 与 both 被拒；还原说明只附在之后第一次发送里", async () => {
    const f = await setup();
    const session = await f.create();
    const a = path.join(f.cwd, "a.txt");
    await writeFile(a, "one\ntwo\nthree\n");
    const ops = [
      { path: "a.txt", oldText: "two", newText: "TWO", content: "one\nTWO\nthree\n" },
      { path: "b.txt", newText: "fresh\n", content: "fresh\n" },
      { kind: "execute" },
    ];
    expect(await session.submit({ text: "fs " + JSON.stringify({ ops }) })).toBe("done");
    const seq = lastUserSeq(session);
    assert(seq !== undefined);
    const [turn] = await session.turnChanges();
    expect(turn).toMatchObject({
      seq,
      untrackedCalls: 1,
      untrackedByKind: [{ kind: "shell", count: 1 }],
    });
    expect(turn?.files.map((file) => [path.basename(file.path), file.status])).toEqual([
      ["a.txt", "modified"],
      ["b.txt", "added"],
    ]);
    expect((await session.turnChangeDiff(seq, a)).diff).toContain("+TWO");
    const observed = await f.runtime.observeSession(
      { sessionId: session.id },
      { onEvent: vi.fn() },
    );
    expect(observed).toMatchObject({ turnChanges: [turn] });
    const [target] = await session.rewindTargets();
    expect(target?.files.map((file) => [path.basename(file.path), file.action])).toEqual([
      ["a.txt", "restore"],
      ["b.txt", "delete"],
    ]);
    await expect(session.rewind(seq, "conversation")).rejects.toMatchObject({
      code: "invalid_command",
    });
    await expect(session.rewind(seq, "both")).rejects.toMatchObject({ code: "invalid_command" });
    const files = await session.rewind(seq, "files");
    expect(files.map((file) => [path.basename(file.path), file.result])).toEqual([
      ["a.txt", "restored"],
      ["b.txt", "deleted"],
    ]);
    expect(await readFile(a, "utf8")).toBe("one\ntwo\nthree\n");
    await expect(readFile(path.join(f.cwd, "b.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await session.turnChanges())[0]?.reverted).toBeDefined();

    expect(await session.submit({ text: "after" })).toBe("done");
    const id = session.id;
    await session.close();
    const reopened = await f.open(id);
    expect(await reopened.submit({ text: "again" })).toBe("done");
    const sent = (await f.prompts()).slice(1).map((prompt) => promptText(prompt));
    expect(sent[0]?.[0]).toMatch(/^用户把以下文件还原到了某一轮之前的状态：/);
    expect(sent[0]?.[0]).toContain("a.txt");
    expect(sent[0]?.slice(1)).toEqual(["after"]);
    expect(sent[1]).toEqual(["again"]);
    expect(userMessages(reopened).at(-2)?.content).toEqual([{ type: "text", text: "after" }]);
  });
});

describe("普通会话不变（反向断言）", () => {
  it("普通会话仍可从中间分叉与回退对话，执行方式与技能写 Nocturne 的说明块", async () => {
    const f = await setup();
    const session = await f.runtime.createSession({ model: "fake/fake-model" });
    sessions.push(session);
    expect(await session.submit({ text: "one" })).toBe("done");
    const first = lastUserSeq(session);
    assert(first !== undefined);
    expect(await session.submit({ text: "two", skill: { name: "fixture-skill" } })).toBe("done");
    expect(await session.submit({ text: "three", workMode: "grill-me" })).toBe("done");
    const [, skill, work] = userMessages(session);
    expect(skill?.skill?.name).toBe("fixture-skill");
    expect(work?.workMode?.name).toBe("grill-me");
    expect(work?.workMode?.body).not.toBe("/grill-me");
    expect(work?.content.at(-1)).toMatchObject({ type: "text" });
    expect(JSON.stringify(work?.content.at(-1))).toContain("work-mode");
    const forked = await f.runtime.forkSession(session.id, { targetSeq: first });
    expect(JSON.stringify(await f.readLog(forked))).toContain('"fork":true');
    await expect(session.rewind(first, "conversation")).resolves.toEqual([]);
    expect(f.normal).toHaveBeenCalled();
    await session.submit({ text: "four" });
    await session.submit({ text: "five" });
    await session.compact();
    expect(session.durableEvents().some((event) => event.type === "context.compacted")).toBe(true);
    expect(userMessages(session).some((m) => JSON.stringify(m.content).includes("/compact"))).toBe(
      false,
    );
  });
});
