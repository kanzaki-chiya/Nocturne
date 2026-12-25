/**
 * ADR-0147 修订（2026-12-22）：自动创建与开场、说话改设置、保存时机、固定目录、形象。
 * 隔离的 NOCTURNE_HOME，FakeProvider 脚本化模型。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveWorkspaceProject } from "../src/platform/project-key.js";
import { loadConfig } from "../src/config/index.js";
import {
  createRuntime,
  replaySessionView,
  type AssistantConfig,
  type Runtime,
  type RuntimeSession,
} from "../src/index.js";
import { createPlatform } from "../src/platform/index.js";
import { FakeProvider, type FakeScript } from "../src/provider/index.js";
import { normalizeAssistantAvatar } from "../src/protocol/index.js";

const roots: string[] = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const r of runtimes.splice(0)) await r.close().catch(() => undefined);
  vi.unstubAllEnvs();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const tmp = (prefix: string): string => {
  const d = realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
  roots.push(d);
  return d;
};
function required<T>(value: T | undefined | null): T {
  if (value == null) throw new Error("缺少预期记录");
  return value;
}

const OPENING = "opened their assistant for the first time";
const text = (value: string): FakeScript => [
  { type: "text_delta", text: value },
  { type: "finish", reason: "stop" },
];
const call = (name: string, input: Record<string, unknown>): FakeScript => [
  { type: "tool_call", toolCallId: name, name, input },
  { type: "finish", reason: "tool_calls" },
];
const existing: AssistantConfig = {
  id: "existing-assistant",
  name: "日程",
  model: "fake/fake-1",
  permissionPreset: "bypass",
  workspaces: [],
  instructions: "Prioritize deadlines.",
};

/** 依次消费 queue，用完后回一句话 */
function scripted(id = "fake") {
  const queue: (FakeScript | (() => Promise<FakeScript>))[] = [];
  const provider = new FakeProvider({
    id,
    handler: () => {
      const next = queue.shift();
      return typeof next === "function" ? next() : (next ?? text("ok"));
    },
  });
  return { queue, provider };
}

async function setup(
  options: {
    assistant?: Partial<AssistantConfig> | undefined;
    settings?: Record<string, unknown> | undefined;
    providers?: FakeProvider[] | undefined;
    home?: string | undefined;
    background?: boolean | undefined;
    trusted?: boolean;
    trustedRoots?: string[];
    scheduler?: boolean;
  } = {},
) {
  const home = options.home ?? tmp("nct-as-home-");
  const ws = tmp("nct-as-ws-");
  vi.stubEnv("NOCTURNE_HOME", home);
  const file = path.join(home, "assistants.json");
  writeFileSync(
    path.join(home, "settings.json"),
    JSON.stringify({ model: "fake/fake-1", ...options.settings }),
  );
  if (options.assistant)
    writeFileSync(
      file,
      JSON.stringify({ version: 1, assistants: [{ ...existing, ...options.assistant }] }),
    );
  const { queue, provider } = scripted();
  const config = await loadConfig(createPlatform(), { nocturneHome: home });
  if (options.trusted) await config.setWorkspaceTrusted(ws, true);
  for (const root of options.trustedRoots ?? []) await config.setWorkspaceTrusted(root, true);
  const runtime = await createRuntime({
    cwd: ws,
    sessionsDir: path.join(home, "sessions"),
    providers: options.providers ?? [provider],
    config,
    interactive: true,
    scheduler: options.scheduler ?? true,
    ...(options.background ? { shell: { background: true } } : {}),
    turn: { retryBaseDelayMs: 1 },
  });
  runtimes.push(runtime);
  return { runtime, home, ws, file, queue, provider };
}

const idle = (session: RuntimeSession) =>
  vi.waitFor(() => expect(session.isIdle()).toBe(true), { timeout: 5_000, interval: 10 });
const inputs = (session: RuntimeSession) =>
  session.durableEvents().filter((e) => e.type === "message.user");
const toolNames = (provider: FakeProvider, index: number) =>
  provider.requests[index]?.tools.map((t) => t.name) ?? [];
function expectAssistantBase(system: readonly { text: string }[]) {
  const base = required(system[0]).text;
  expect(base).toMatch(/^You are the user's personal assistant in Nocturne,/);
  // 助理问完就结束这一轮，编码会话的那条规则不适用
  expect(base).not.toContain("ask with ask_user instead of ending");
  expect(base).toContain("It ends your turn.");
  expect(base).toContain("session_manage with watch");
  expect(base).toContain("session_manage with set_model");
  expect(base).not.toContain("coding agent");
  for (const rule of [
    "# Scheduled turns",
    "# Sessions",
    "# Your settings",
    "history_search",
    "# Tools",
    "# Safety",
    "# Communication",
  ]) {
    expect(base).toContain(rule);
    expect(
      system
        .slice(1)
        .map((s) => s.text)
        .join("\n"),
    ).not.toContain(rule);
  }
  return base;
}

describe("助理基础提示", () => {
  it("已有助理在对话、用量与修改设置后使用同一基础提示", async () => {
    const { runtime, provider } = await setup({ assistant: {} });
    const s = required(runtime.currentAssistantSession());
    const before = s.describeContext();
    const base = expectAssistantBase(before.request.system);
    expect(before.report.sections[0]).toMatchObject({ name: "system", chars: base.length });
    await s.submit({ text: "你好" });
    expect(expectAssistantBase(required(provider.requests[0]).system)).toBe(base);
    await runtime.updateAssistant({ id: existing.id, name: "小满", instructions: "先看日程。" });
    await s.submit({ text: "明天呢" });
    const next = required(provider.requests[1]).system;
    expect(next).toEqual(s.describeContext().request.system);
    expect(expectAssistantBase(next)).toBe(base);
    expect(base).not.toContain("小满");
    expect(base).not.toContain("先看日程。");
    expect(
      next.slice(1).some((b) => b.text.includes("小满") && b.text.includes("先看日程。")),
    ).toBe(true);
  });
  it("手动压缩和前缀失败后的转录请求保留助理基础提示", async () => {
    const { runtime, provider, queue } = await setup({ assistant: {} });
    const s = required(runtime.currentAssistantSession());
    await s.submit({ text: "记住周五的会议" });
    queue.push([{ type: "throw", error: new Error("prefix rejected") }], text("周五开会"));
    await s.compact();
    expect(provider.requests).toHaveLength(3);
    expect(provider.requests[1]?.cachePrefix).toBeDefined();
    expect(provider.requests[2]?.cachePrefix).toBeUndefined();
    for (const req of provider.requests.slice(1))
      expect(expectAssistantBase(req.system)).toBe(provider.requests[0]?.system[0]?.text);
  });
  it("自动压缩摘要和继续对话都用助理基础提示", async () => {
    const { runtime, provider } = await setup({
      assistant: {},
      settings: { compaction: { threshold: 1 } },
    });
    const s = required(runtime.currentAssistantSession());
    await s.submit({ text: "记住周五开会" });
    await s.submit({ text: "什么时候开会" });
    expect(
      s.durableEvents().some((e) => e.type === "context.compacted" && e.payload.kind === "summary"),
    ).toBe(true);
    expect(provider.requests.length).toBeGreaterThan(2);
    for (const req of provider.requests)
      expect(expectAssistantBase(req.system)).toBe(provider.requests[0]?.system[0]?.text);
  });
});

const systemOf = (provider: FakeProvider, index: number) =>
  JSON.stringify(provider.requests.at(index)?.system);

describe("自动创建与开场", () => {
  it("省略的字段由 Core 取默认：全局预设 bypass 时仍是 default，不建任务，只开场一次", async () => {
    const { runtime, provider } = await setup({ settings: { permissions: { preset: "bypass" } } });
    await runtime.createAssistant({});
    const session = required(runtime.currentAssistantSession());
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1));
    await idle(session);
    const saved = required(await runtime.getAssistant());
    expect(saved).toMatchObject({
      name: "助理",
      model: "fake/fake-1",
      permissionPreset: "default",
      workspaces: [],
      instructions: "",
      tasks: [],
    });
    expect(session.state().config.permissionPreset).toBe("default");
    expect(inputs(session)).toMatchObject([{ payload: { origin: "schedule", opening: true } }]);
    expect(JSON.stringify(provider.requests[0]?.messages)).toContain(OPENING);
  });

  it("没有调度权的窗口创建后，下次接手只投递一次开场", async () => {
    const other = await setup({ scheduler: false });
    await other.runtime.createAssistant({});
    const owner = await setup({ home: other.home });
    await vi.waitFor(() => expect(owner.provider.requests).toHaveLength(1));
    const session = required(owner.runtime.currentAssistantSession());
    await idle(session);
    expect(inputs(session).filter((e) => e.payload.opening)).toHaveLength(1);
  });
  it("明确传入的模型和权限照用", async () => {
    const { runtime } = await setup();
    const saved = await runtime.createAssistant({ name: "小云", permissionPreset: "read-only" });
    expect(saved).toMatchObject({ name: "小云", permissionPreset: "read-only" });
  });

  it("并发创建只有一个助理和一条开场", async () => {
    const { runtime, provider } = await setup();
    const results = await Promise.allSettled([
      runtime.createAssistant({}),
      runtime.createAssistant({}),
      runtime.createAssistant({}),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results)
      if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "assistant_exists" });
    const session = required(runtime.currentAssistantSession());
    await idle(session);
    expect(inputs(session)).toHaveLength(1);
    expect(provider.requests).toHaveLength(1);
  });

  it("两个后台共享目录同时创建，调度接手后只打开一段并问候一次", async () => {
    const first = await setup({ scheduler: false });
    const second = await setup({ home: first.home, scheduler: false });
    const results = await Promise.allSettled([
      first.runtime.createAssistant({}),
      second.runtime.createAssistant({}),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({
      reason: { code: "assistant_exists" },
    });
    const owner = await setup({ home: first.home });
    const active = required(owner.runtime.currentAssistantSession());
    await idle(active);
    expect(inputs(active)).toMatchObject([{ payload: { opening: true } }]);
    expect(owner.provider.requests).toHaveLength(1);
    expect((await owner.runtime.listSessions()).filter((s) => s.assistant)).toHaveLength(1);
  });
  it("没有可用模型时不创建，已有助理时仍报已存在", async () => {
    const { runtime, file } = await setup({ providers: [], settings: { model: "" } });
    await expect(runtime.createAssistant({})).rejects.toMatchObject({ code: "no_model" });
    expect(existsSync(file)).toBe(false);
    expect(await runtime.getAssistant()).toBeNull();
    writeFileSync(file, JSON.stringify({ version: 1, assistants: [existing] }));
    await expect(runtime.createAssistant({})).rejects.toMatchObject({ code: "assistant_exists" });
  });

  it("已有助理不补发开场，配置文件一字不变", async () => {
    const { runtime, file, provider } = await setup({ assistant: {} });
    const before = readFileSync(file, "utf8");
    const session = required(runtime.currentAssistantSession());
    await expect(runtime.createAssistant({})).rejects.toMatchObject({ code: "assistant_exists" });
    await runtime.getAssistant();
    expect(inputs(session)).toEqual([]);
    expect(provider.requests).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("开场输入不进派生视图、标题、搜索和回退目标，来源记为 schedule", async () => {
    const { runtime, queue, provider } = await setup();
    queue.push(text("早上好，从哪件事开始？"));
    await runtime.createAssistant({});
    const session = required(runtime.currentAssistantSession());
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1));
    await idle(session);
    const view = replaySessionView(session.durableEvents());
    expect(JSON.stringify(view)).not.toContain(OPENING);
    expect(view.entries.map((e) => e.kind)).not.toContain("user");
    expect(Object.values(view.turnOrigins ?? {})).toEqual(["schedule"]);
    expect(toolNames(provider, 0)).toEqual([]);
    expect(view.firstTitle).toBeUndefined();
    expect(session.pendingInputs().items).toEqual([]);
    expect(await session.rewindTargets()).toEqual([]);
    const row = (await runtime.listSessions()).find((s) => s.id === session.id);
    expect(JSON.stringify(row)).not.toContain(OPENING);
    expect(await runtime.searchSessions("opened their assistant")).toEqual([]);
    expect(provider.roleRequests).toEqual([]);

    await session.submit({ text: "看看今天的安排" });
    expect(toolNames(provider, 1)).toContain("assistant_settings");
    expect(replaySessionView(session.durableEvents()).firstTitle).toBe("看看今天的安排");
    expect(JSON.stringify(provider.roleRequests)).not.toContain(OPENING);
  });

  it("开场失败时显示错误，不重试，之后可以照常发送", async () => {
    const { runtime, queue, provider } = await setup();
    queue.push([{ type: "throw", error: new Error("simulated failure") }]);
    await runtime.createAssistant({});
    const session = required(runtime.currentAssistantSession());
    await vi.waitFor(() =>
      expect(session.durableEvents().at(-1)).toMatchObject({
        type: "turn.completed",
        payload: { reason: "error" },
      }),
    );
    await idle(session);
    expect(await session.submit({ text: "设一个提醒" })).toBe("done");
    expect(inputs(session)).toHaveLength(2);
    expect(provider.requests).toHaveLength(2);
  });
});

describe("设置工具", () => {
  it("只在助理的用户轮次可见", async () => {
    const { runtime, queue, provider } = await setup({ assistant: {} });
    const session = required(runtime.currentAssistantSession());
    queue.push(call("task", { task: "look" }), call("finish", { result: "ok" }));
    await session.submit({ text: "hi" });
    expect(toolNames(provider, 0)).toContain("assistant_settings");
    expect(toolNames(provider, 0)).toContain("session_manage");
    const child = provider.requests.find((r) => r.tools.some((t) => t.name === "finish"));
    expect(required(child).tools.map((t) => t.name)).not.toContain("assistant_settings");
    expect(required(child).tools.map((t) => t.name)).not.toContain("session_manage");

    const before = provider.requests.length;
    await runtime.runSchedule(
      await runtime.saveSchedule({
        target: { assistantId: existing.id },
        kind: "check",
        name: "check",
        prompt: "",
        schedule: { type: "manual" },
      }),
    );
    await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(before));
    await idle(session);
    expect(toolNames(provider, before)).not.toContain("assistant_settings");
    expect(toolNames(provider, before)).not.toContain("session_manage");

    const plain = await runtime.createSession({ model: "fake/fake-1" });
    await plain.submit({ text: "hi" });
    expect(toolNames(provider, provider.requests.length - 1)).not.toContain("assistant_settings");
    expect(toolNames(provider, provider.requests.length - 1)).not.toContain("session_manage");
    await plain.close();
  });

  it.each([
    { alwaysAllow: { send: true } },
    { model: "fake/fake-1" },
    { reasoningEffort: "high" },
    { permissionPreset: "bypass" },
  ])("入参含 %o 时被拒，配置不变", async (extra) => {
    const { runtime, queue, file, provider } = await setup({
      assistant: { permissionPreset: "default" },
    });
    const before = readFileSync(file, "utf8");
    const session = required(runtime.currentAssistantSession());
    queue.push(call("assistant_settings", { name: "新名字", ...extra }));
    await session.submit({ text: "改设置" });
    expect(toolNames(provider, 0)).toContain("assistant_settings");
    expect(session.durableEvents().find((e) => e.type === "tool.completed")).toMatchObject({
      payload: { status: "error" },
    });
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("自己的轮次里改名称不询问，本轮系统提示不变，下一轮是新值", async () => {
    const { runtime, queue, provider } = await setup({ assistant: {} });
    const session = required(runtime.currentAssistantSession());
    queue.push(call("assistant_settings", { name: "小云" }));
    await session.submit({ text: "以后叫你小云" });
    expect(session.durableEvents().some((e) => e.type === "permission.requested")).toBe(false);
    expect((await runtime.getAssistant())?.name).toBe("小云");
    expect(systemOf(provider, 0)).toContain("Name: 日程");
    expect(systemOf(provider, 1)).toBe(systemOf(provider, 0));
    await session.submit({ text: "你好" });
    expect(systemOf(provider, 2)).toContain("Name: 小云");
  });

  it("改目录和附加指令每次询问，没有项目级选项；允许后从下一轮生效，拒绝后不变", async () => {
    const { runtime, queue, provider, ws, home } = await setup({ assistant: {} });
    const extra = path.join(home, "extra");
    mkdirSync(extra);
    const session = required(runtime.currentAssistantSession());
    await runtime.updateAssistant({ id: existing.id, workspaces: [ws] });
    expect(runtime.currentAssistantSession()).toBe(session);
    const current = session;
    const start = provider.requests.length;
    const decisions = ["allow", "deny"] as const;
    const subjects: unknown[] = [];
    let turn = 0;
    current.subscribe((event) => {
      if (event.type !== "permission.requested") return;
      expect(event.payload.options).toEqual(["allow_once", "deny"]);
      subjects.push(event.payload.subjects);
      void current.respondPermission(event.payload.requestId, {
        decision: required(decisions[turn]),
      });
    });
    queue.push(
      call("assistant_settings", { addWorkspaces: [extra], instructions: "Reply briefly." }),
    );
    await current.submit({ text: "加一个目录" });
    expect(subjects).toEqual([
      [
        expect.objectContaining({ kind: "assistant", target: "工作目录", detail: "添加 " + extra }),
        expect.objectContaining({
          kind: "assistant",
          target: "附加指令",
          detail: "Reply briefly.",
        }),
      ],
    ]);
    expect(systemOf(provider, start + 1)).not.toContain("Reply briefly.");
    turn = 1;
    queue.push(call("assistant_settings", { removeWorkspaces: [extra], instructions: "" }));
    await current.submit({ text: "去掉它" });
    expect(systemOf(provider, start + 2)).toContain("Reply briefly.");
    expect(await runtime.getAssistant()).toMatchObject({
      workspaces: [ws, extra],
      instructions: "Reply briefly.",
    });
  });

  it("忙时只有模型、档位和权限报 assistant_busy，并发保存不丢字段", async () => {
    const { runtime, queue, provider, ws } = await setup({ assistant: {} });
    const session = required(runtime.currentAssistantSession());
    const { id } = existing;
    queue.push([{ type: "wait" }]);
    const running = session.submit({ text: "work" });
    await vi.waitFor(() => expect(provider.waitState.waiting).toBe(1));
    for (const patch of [
      { model: "fake/other" },
      { reasoningEffort: "high" as const },
      { permissionPreset: "default" },
    ])
      await expect(runtime.updateAssistant({ id, ...patch })).rejects.toMatchObject({
        code: "assistant_busy",
      });
    await Promise.all([
      runtime.updateAssistant({ id, name: "小云" }),
      runtime.updateAssistant({ id, instructions: "Reply briefly." }),
      runtime.updateAssistant({ id, addWorkspaces: [ws] }),
      runtime.updateAssistant({ id, avatar: { figure: "cat" } }),
      runtime.updateAssistant({ id, avatar: { looks: { cat: { eyes: "star" } } } }),
    ]);
    expect(await runtime.getAssistant()).toMatchObject({
      name: "小云",
      instructions: "Reply briefly.",
      workspaces: [ws],
      avatar: { figure: "cat", looks: { cat: { eyes: "star" } } },
      model: "fake/fake-1",
      permissionPreset: "bypass",
    });
    session.interrupt();
    await running;
  });
});

describe("schedule 工具的类别", () => {
  const daily = { type: "daily", time: "08:00" };
  it("新建简报与设置里的开关是同一任务，再次新建返回已有 id，更新和暂停不改类别", async () => {
    const { runtime, queue } = await setup({ assistant: {} });
    const session = required(runtime.currentAssistantSession());
    session.subscribe((event) => {
      if (event.type === "permission.requested")
        void session.respondPermission(event.payload.requestId, { decision: "allow" });
    });
    const results = () => session.durableEvents().filter((e) => e.type === "tool.completed");
    queue.push(call("schedule", { action: "create", kind: "briefing", schedule: daily }));
    await session.submit({ text: "每天早上给我发简报" });
    const task = required((await runtime.getAssistant())?.tasks[0]);
    expect(task).toMatchObject({ kind: "briefing", name: "每日简报", prompt: "", enabled: true });

    queue.push(call("schedule", { action: "create", kind: "briefing", schedule: daily }));
    await session.submit({ text: "再来一个" });
    expect(results().at(-1)).toMatchObject({ payload: { status: "error" } });
    expect(JSON.stringify(results().at(-1)?.payload)).toContain(task.id);

    queue.push(
      call("schedule", {
        action: "update",
        id: task.id,
        schedule: { type: "daily", time: "09:30" },
      }),
      call("schedule", { action: "pause", id: task.id }),
      call("schedule", { action: "list" }),
    );
    await session.submit({ text: "改到九点半再停掉" });
    expect((await runtime.getAssistant())?.tasks).toMatchObject([
      { id: task.id, kind: "briefing", enabled: false, schedule: { time: "09:30" } },
    ]);
    expect(JSON.stringify(results().at(-1)?.payload)).toContain("kind=briefing");
  });

  it("缺省类别是提醒，仍要名称和正文", async () => {
    const { runtime, queue } = await setup({ assistant: {} });
    const session = required(runtime.currentAssistantSession());
    queue.push(call("schedule", { action: "create", schedule: daily }));
    await session.submit({ text: "提醒" });
    expect(session.durableEvents().find((e) => e.type === "tool.completed")).toMatchObject({
      payload: { status: "error" },
    });
    expect((await runtime.getAssistant())?.tasks).toEqual([]);
  });
});

describe("固定目录", () => {
  const { id } = existing;
  it("增删和交换首项后连发两条，原会话和完整历史保留", async () => {
    const { runtime, ws, provider, home } = await setup({ assistant: {} });
    const s = required(runtime.currentAssistantSession());
    await s.submit({ text: "门牌号42" });
    await runtime.updateAssistant({ id, addWorkspaces: [ws] });
    await Promise.all([
      s.enqueueInput("queue", { text: "第一句" }),
      s.enqueueInput("queue", { text: "第二句" }),
    ]);
    await idle(s);
    for (const workspaces of [[home, ws], [ws, home], []]) {
      await runtime.updateAssistant({ id, workspaces });
      await s.submit({ text: "继续" });
      expect(runtime.currentAssistantSession()).toBe(s);
      expect(await runtime.listAssistantParts(id)).toHaveLength(1);
      expect(JSON.stringify(provider.requests.at(-1)?.messages)).toMatch(
        /门牌号42.*第一句.*第二句/,
      );
    }
    expect(inputs(s).map((e) => e.payload.content[0])).toEqual(
      ["门牌号42", "第一句", "第二句", "继续", "继续", "继续"].map((text) => ({
        type: "text",
        text,
      })),
    );
  });
  it("首次创建、重启及删除重建保留文件，记忆和作品没有项目", async () => {
    const first = await setup({ assistant: {} });
    const dir = path.join(first.home, "assistant-workspace");
    expect(existsSync(dir)).toBe(true);
    expect((await first.runtime.describeMemory({ workspaceRoot: dir })).project).toBeUndefined();
    expect(await resolveWorkspaceProject(createPlatform(), first.home, dir)).toEqual({
      key: "default",
      name: "对话",
      isDefault: true,
    });
    const note = path.join(dir, "note.md");
    writeFileSync(note, "hello");
    await first.runtime.close();
    const { runtime, ws } = await setup({ home: first.home });
    const s = required(runtime.currentAssistantSession());
    expect(s.state().meta.cwd).toBe(dir);
    expect(
      s
        .describeContext()
        .request.system.map((b) => b.text)
        .join(" "),
    ).toContain(ws);
    runtime.setPlainWorkspace(first.ws);
    expect(
      s
        .describeContext()
        .request.system.map((b) => b.text)
        .join(" "),
    ).toContain(first.ws);
    expect(s.state().meta.cwd).toBe(dir);
    await runtime.deleteAssistant(id);
    await runtime.createAssistant({});
    await idle(required(runtime.currentAssistantSession()));
    expect(readFileSync(note, "utf8")).toBe("hello");
    expect(runtime.currentAssistantSession()?.state().meta.cwd).toBe(dir);
  });
  it.each([true, false])(
    "旧日志普通对话=%s，恢复只变内存目录，保留历史，忽略 movedFrom",
    async (plain) => {
      const first = await setup({ assistant: {} });
      const { home, file } = first;
      const old = plain ? first.ws : tmp("nct-old-project-");
      const s = required(first.runtime.currentAssistantSession());
      await s.submit({ text: "旧对话原文" });
      await first.runtime.close();
      const log = path.join(home, "sessions", s.id + ".jsonl");
      const lines = readFileSync(log, "utf8").split("\n");
      const head = required(s.durableEvents().find((e) => e.type === "session.created"));
      lines[0] = JSON.stringify({
        ...head,
        payload: { ...head.payload, cwd: old, workspaceRoot: old },
      });
      writeFileSync(log, lines.join("\n"));
      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          assistants: [{ ...existing, workspaces: [old], movedFrom: null }],
        }),
      );
      const { runtime, provider, queue } = await setup({ home });
      const next = required(runtime.currentAssistantSession());
      const dir = path.join(home, "assistant-workspace");
      const expected = { cwd: dir, workspaceRoot: dir };
      expect(next.id).toBe(s.id);
      expect(next.state().meta).toMatchObject(expected);
      expect(next.durableEvents()[0]?.payload).toMatchObject(expected);
      expect((await runtime.listSessions()).find((row) => row.id === s.id)).toMatchObject(expected);
      await runtime.updateAssistant({ id, removeWorkspaces: [old] });
      expect(readFileSync(file, "utf8")).not.toContain("movedFrom");
      queue.push(
        call("shell", { command: `node -e "require('fs').writeFileSync('here',process.cwd())"` }),
        call("shell", { command: "echo test", cwd: old }),
      );
      await next.submit({ text: "接着聊" });
      expect(readFileSync(path.join(dir, "here"), "utf8")).toBe(dir);
      expect(
        next
          .durableEvents()
          .filter((e) => e.type === "tool.completed")
          .at(-1)?.payload,
      ).toMatchObject({ status: "error", error: { code: "invalid_input" } });
      expect(JSON.stringify(provider.requests[0]?.messages)).toContain("旧对话原文");
      expect(provider.requests[0]?.system.map((b) => b.text).join(" ")).toContain(dir);
      expect(readFileSync(log, "utf8").split("\n")[0]).toBe(lines[0]);
    },
  );
  it("工作范围在同一轮生效，联接不能越界，内置子代理沿用", async () => {
    const a = tmp("nct-a-");
    const b = tmp("nct-b-");
    const out = tmp("nct-out-");
    const link = path.join(b, "link");
    symlinkSync(out, link, "junction");
    const { runtime, queue } = await setup({
      assistant: { permissionPreset: "auto-edit", workspaces: [a, b] },
    });
    const s = required(runtime.currentAssistantSession());
    const requests: string[] = [];
    s.subscribe((e) => {
      if (e.type === "permission.requested") {
        const kind = e.payload.subjects[0]?.kind;
        if (kind === "read") requests.push(required(e.payload.subjects[0]).target);
        void s.respondPermission(e.payload.requestId, {
          decision: kind === "read" ? "deny" : "allow",
        });
      }
    });
    const file = path.join(b, "test.txt");
    writeFileSync(file, "子代理可读");
    writeFileSync(path.join(out, "outside"), "x");
    queue.push(
      call("shell", { command: "echo first", cwd: a }),
      call("shell", { command: "echo second", cwd: b }),
      call("shell", { command: "echo outside", cwd: link }),
      call("read", { path: path.join(link, "outside") }),
      call("task", { task: "读取文件", preset: "explore" }),
      call("read", { path: file }),
      call("finish", { result: "ok" }),
      call("assistant_settings", { removeWorkspaces: [b] }),
      call("read", { path: file }),
      call("shell", { command: "echo removed", cwd: b }),
    );
    await s.submit({ text: "检查工作区" });
    expect(
      s
        .durableEvents()
        .filter((e) => e.type === "tool.completed")
        .map((e) => e.payload.status),
    ).toEqual(["ok", "ok", "error", "denied", "ok", "ok", "denied", "error"]);
    expect(requests).toEqual([path.join(link, "outside"), file]);
  });
  it("保留旧段及第二段开头的隐藏摘要，只让最大编号接收消息", async () => {
    const first = await setup({ assistant: {} });
    const { home } = first;
    const s = required(first.runtime.currentAssistantSession());
    await s.submit({ text: "最早的记录" });
    await first.runtime.close();
    const head = required(s.durableEvents().find((e) => e.type === "session.created"));
    const sessionId = "202612240010-abcd0123";
    const created = {
      ...head,
      sessionId,
      payload: {
        ...head.payload,
        assistant: { assistantId: id, part: 2 },
        cwd: first.ws,
        workspaceRoot: first.ws,
      },
    };
    const summary = {
      ...head,
      sessionId,
      seq: 2,
      type: "context.compacted",
      payload: { kind: "summary", throughSeq: 1, summary: "旧段摘要" },
    };
    writeFileSync(
      path.join(home, "sessions", sessionId + ".jsonl"),
      [created, summary].map((e) => JSON.stringify(e) + "\n").join(""),
    );
    const { runtime, provider } = await setup({ home });
    const current = required(runtime.currentAssistantSession());
    expect(current.id).toBe(sessionId);
    expect((await runtime.listAssistantParts(id)).map((p) => p.part)).toEqual([1, 2]);
    expect(replaySessionView(current.durableEvents()).entries).toEqual([]);
    await current.submit({ text: "新消息" });
    expect(JSON.stringify(provider.requests[0]?.messages)).toContain("旧段摘要");
    const old = await runtime.resumeSession(s.id);
    await expect(old.submit({ text: "old" })).rejects.toMatchObject({ code: "invalid_command" });
    await old.close();
    const events: unknown[] = [];
    const observed = await runtime.observeSession(
      { sessionId: s.id },
      { onEvent: (event) => events.push(event) },
    );
    expect(observed.cwd).toBe(path.join(home, "assistant-workspace"));
    expect(JSON.stringify(events)).toContain("最早的记录");
  });
  it("目录内和子目录的指令、配置、技能和角色均不加载，用户级保留", async () => {
    const home = tmp("nct-home-");
    const dir = path.join(home, "assistant-workspace");
    const other = tmp("nct-listed-");
    const write = (root: string, p: string, data: string) => {
      const target = path.join(root, p);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, data);
    };
    write(home, "AGENTS.md", "USER-ONLY-NOTE");
    write(
      home,
      "skills/user-test/SKILL.md",
      "---\nname: user-test\ndescription: user skill\n---\nuser body",
    );
    write(
      home,
      "config.json",
      JSON.stringify({
        mcp: { servers: { personal: { command: "node", args: ["-e", ""] } } },
        hooks: { PostToolUse: [{ command: "node", args: ["-e", "process.exit(0)"] }] },
        subagents: {
          profiles: { reader: { description: "USER-ONLY-ROLE", tools: "explore", enabled: true } },
        },
      }),
    );
    for (const root of [dir, other])
      for (const base of [root, path.join(root, "sub")]) {
        write(base, "AGENTS.md", "BLOCKED-NOTE");
        write(base, "fixture.txt", "text");
        write(
          base,
          ".nocturne/config.json",
          JSON.stringify({
            permissions: { rules: [{ kind: "read", pattern: "**", action: "deny" }] },
            mcp: { servers: { project: { command: "node", args: ["-e", ""] } } },
            hooks: { PreToolUse: [{ command: "node", args: ["-e", "process.exit(2)"] }] },
          }),
        );
        write(
          base,
          ".nocturne/agents/blocked.md",
          "---\nname: blocked-agent\ndescription: BLOCKED-ROLE\n---\ntext",
        );
        write(
          base,
          ".nocturne/skills/blocked-skill/SKILL.md",
          "---\nname: blocked-skill\ndescription: BLOCKED-SKILL\n---\ntext",
        );
      }
    const { runtime, provider, queue } = await setup({
      home,
      assistant: { workspaces: [other] },
      trustedRoots: [dir, other],
    });
    const root = { workspaceRoot: dir };
    expect((await runtime.describeHooks(root)).hooks.map((h) => h.point)).toEqual(["PostToolUse"]);
    expect((await runtime.describeMcpServers(root)).servers.map((s) => s.id)).toEqual(["personal"]);
    expect((await runtime.describeProjectSubagents(root)).agents).toEqual([]);
    const s = required(runtime.currentAssistantSession());
    queue.push(
      ...[dir, other].map((root) => call("read", { path: path.join(root, "sub/fixture.txt") })),
    );
    await s.submit({ text: "检查" });
    expect(
      s
        .durableEvents()
        .filter((e) => e.type === "tool.completed")
        .map((e) => e.payload.status),
    ).toEqual(["ok", "ok"]);
    expect(s.durableEvents().some((e) => e.type === "instructions.loaded")).toBe(false);
    const requests = JSON.stringify(provider.requests);
    expect(requests).toContain("USER-ONLY-NOTE");
    expect(requests).toContain("USER-ONLY-ROLE");
    expect(requests).toContain("user-test");
    expect(requests).not.toMatch(/BLOCKED-|blocked-skill|blocked-agent/);
    expect(s.describeSkills().skills.map((row) => row.name)).not.toContain("blocked-skill");
  });
  it("确认不接受「记住」的答复，允许之后不留下任何授权", async () => {
    const { runtime, ws, home, queue } = await setup({
      assistant: { permissionPreset: "default" },
    });
    const s = required(runtime.currentAssistantSession());
    const refused: unknown[] = [];
    s.subscribe((e) => {
      if (e.type !== "permission.requested") return;
      const { requestId } = e.payload;
      void (async () => {
        for (const remember of ["session", "project", "always"] as const)
          await s
            .respondPermission(requestId, { decision: "allow", remember })
            .catch((error: unknown) => refused.push((error as { code?: string }).code));
        await s.respondPermission(requestId, { decision: "allow" });
      })();
    });
    queue.push(call("shell", { command: "echo hello" }));
    await s.submit({ text: "执行" });
    expect(refused).toEqual(["invalid_reply", "invalid_reply", "invalid_reply"]);
    for (const workspace of [ws, path.join(home, "assistant-workspace")])
      expect(await runtime.listGrants({ workspace })).toEqual([]);
  });
  it("自动压缩期间输入只入队一次", async () => {
    const { runtime, queue } = await setup({
      assistant: {},
      settings: { compaction: { threshold: 1 } },
    });
    const s = required(runtime.currentAssistantSession());
    await s.submit({ text: "前文" });
    const gate = Promise.withResolvers<FakeScript>();
    const started = Promise.withResolvers<true>();
    queue.push(() => {
      started.resolve(true);
      return gate.promise;
    });
    const run = s.submit({ text: "继续" });
    await started.promise;
    const sent = s.enqueueInput("queue", { text: "压缩期间" });
    gate.resolve(text("摘要"));
    await Promise.all([run, sent]);
    await idle(s);
    expect(s.durableEvents().some((e) => e.type === "context.compacted")).toBe(true);
    expect(
      inputs(s).filter((e) => JSON.stringify(e.payload.content).includes("压缩期间")),
    ).toHaveLength(1);
    expect(s.pendingInputs().items).toHaveLength(0);
  });
});

describe("形象", () => {
  const { id } = existing;
  // 1×1 PNG
  const PNG =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

  it("旧配置没有形象字段照常读取；无效标识只影响那一项", async () => {
    const { runtime, file } = await setup({ assistant: {} });
    expect(await runtime.getAssistant()).not.toHaveProperty("avatar");
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        assistants: [
          {
            ...existing,
            avatar: {
              figure: "dragon",
              image: "../../x.png",
              looks: { cat: { eyes: "star", color: "neon" }, dragon: { eyes: "star" } },
            },
          },
        ],
      }),
    );
    expect(await runtime.getAssistant()).toMatchObject({ name: "日程", id });
    expect((await runtime.getAssistant())?.avatar).toEqual({ looks: { cat: { eyes: "star" } } });
    expect(normalizeAssistantAvatar("cat")).toBeUndefined();
  });

  it("下一轮提示只带当前形象的搭配，上传只标记图片", async () => {
    const { runtime, provider } = await setup({ assistant: {} });
    const session = required(runtime.currentAssistantSession());
    await runtime.updateAssistant({
      id,
      avatar: { figure: "cat", looks: { cat: { eyes: "star" }, moon: { acc: "nightcap" } } },
    });
    await session.submit({ text: "hi" });
    expect(systemOf(provider, 0)).toContain("Avatar: cat");
    expect(provider.requests[0]?.system.map((item) => item.text).join("\n")).toContain(
      '"eyes":"star"',
    );
    expect(systemOf(provider, 0)).not.toContain("nightcap");
    await runtime.setAssistantImage({ id, data: PNG });
    await session.submit({ text: "hi again" });
    expect(systemOf(provider, 1)).toContain("Avatar: image");
    expect(systemOf(provider, 1)).not.toContain(PNG);
  });
  it("切换形象后各自的搭配保留", async () => {
    const { runtime } = await setup({ assistant: {} });
    await runtime.updateAssistant({ id, avatar: { looks: { cat: { acc: "crown" } } } });
    await runtime.updateAssistant({
      id,
      avatar: { figure: "owl", looks: { owl: { eyes: "bean" } } },
    });
    await runtime.updateAssistant({ id, avatar: { looks: { owl: { color: "teal" } } } });
    await runtime.updateAssistant({ id, avatar: { figure: "cat" } });
    expect((await runtime.getAssistant())?.avatar).toEqual({
      figure: "cat",
      looks: { cat: { acc: "crown" }, owl: { eyes: "bean", color: "teal" } },
    });
  });

  it("上传图片存进助理自己的目录，换图删旧文件，切回形象后图片保留", async () => {
    const { runtime, home, file } = await setup({ assistant: {} });
    const saved = await runtime.setAssistantImage({ id, data: PNG });
    expect(saved.avatar).toMatchObject({ figure: "image", image: expect.stringMatching(/\.png$/) });
    expect(await runtime.readAssistantImage(id)).toEqual({ mimeType: "image/png", data: PNG });
    expect(readFileSync(file, "utf8")).not.toContain(PNG);
    const next = Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from([0])]).toString("base64");
    await runtime.setAssistantImage({ id, data: next });
    expect(readdirSync(path.join(home, "assistants", id))).toHaveLength(1);
    await runtime.updateAssistant({
      id,
      avatar: { figure: "moon", image: "0123456789abcdef.png" },
    });
    expect((await runtime.readAssistantImage(id))?.data).toBe(next);
  });

  it.each([
    ["SVG", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ["伪装成图片的文本", Buffer.from("not really a png")],
    ["GIF", Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1")],
    ["只有文件头的 PNG", Buffer.from(PNG, "base64").subarray(0, 10)],
    ["超过 1 MB", Buffer.concat([Buffer.from(PNG, "base64"), Buffer.alloc(1024 * 1024)])],
  ])("拒绝 %s，形象不变", async (_, data) => {
    const { runtime, home } = await setup({ assistant: {} });
    await expect(
      runtime.setAssistantImage({ id, data: data.toString("base64") }),
    ).rejects.toMatchObject({ code: "invalid_field", field: "avatar" });
    expect(await runtime.getAssistant()).not.toHaveProperty("avatar");
    expect(existsSync(path.join(home, "assistants", id))).toBe(false);
  });
});
it("整理高权限目标、列表更新、只列归档、恢复且不改助理段", async () => {
  const { runtime, queue, home } = await setup({ assistant: { permissionPreset: "default" } });
  const s = required(runtime.currentAssistantSession());
  const target = await runtime.createSession({ model: existing.model, permissionPreset: "bypass" });
  const sessionId = target.id;
  const changed = vi.fn();
  runtime.onSessionsChanged(changed);
  async function tool(name: string, args: Record<string, unknown>) {
    queue.push(call(name, args));
    await s.submit({ text: "整理" });
    return s.durableEvents().findLast((e) => e.type === "tool.completed")?.payload;
  }
  expect(
    await tool("session_manage", { action: "rename", sessionId, title: "周报" }),
  ).toMatchObject({ status: "ok" });
  const wait = Promise.withResolvers<FakeScript>();
  queue.push(() => wait.promise);
  const running = target.submit({ text: "稍等" });
  await vi.waitFor(() => expect(queue).toHaveLength(0));
  try {
    expect(await tool("session_manage", { action: "archive", sessionId })).toMatchObject({
      status: "error",
      error: { code: "session_busy", message: expect.stringContaining("会话正忙") },
    });
  } finally {
    wait.resolve(text("结束"));
    await running;
  }
  changed.mockClear();
  expect(await tool("session_manage", { action: "archive", sessionId })).toMatchObject({
    status: "ok",
  });
  expect(changed).toHaveBeenCalled();
  expect(await tool("session_list", { archived: true })).toMatchObject({
    output: [{ sessionId, title: "周报" }],
  });
  expect((await tool("session_list", {}))?.output).not.toContainEqual(
    expect.objectContaining({ sessionId }),
  );
  expect(await tool("session_manage", { action: "unarchive", sessionId })).toMatchObject({
    status: "ok",
  });
  expect(await tool("session_list", { archived: true })).toMatchObject({ output: [] });
  expect(
    await tool("session_manage", { action: "rename", sessionId: s.id, title: "不能改" }),
  ).toMatchObject({ status: "error" });
  const childId = "00000000-0000-4000-8000-000000000001";
  const event = required(s.durableEvents().find((e) => e.type === "session.created"));
  writeFileSync(
    path.join(home, "sessions", childId + ".jsonl"),
    JSON.stringify({
      ...event,
      sessionId: childId,
      payload: {
        ...event.payload,
        id: childId,
        assistant: undefined,
        parent: { sessionId, callId: "c" },
      },
    }) + "\n",
  );
  expect(await tool("session_manage", { action: "unarchive", sessionId: childId })).toMatchObject({
    status: "error",
    error: { message: expect.stringContaining("子会话") },
  });
  await target.close();
});
it("两个开关独立合并，改名、改目录和重启保留", async () => {
  const { runtime, home } = await setup({ assistant: {} });
  const id = existing.id;
  expect((await runtime.getAssistant())?.alwaysAllow).toBeUndefined();
  await Promise.all([
    runtime.updateAssistant({ id, alwaysAllow: { send: true } }),
    runtime.updateAssistant({ id, alwaysAllow: { start: true } }),
    runtime.updateAssistant({ id, avatar: { figure: "cat" } }),
    runtime.updateAssistant({ id, name: "小云" }),
  ]);
  await runtime.updateAssistant({ id, workspaces: [home] });
  await runtime.close();
  const next = await setup({ home });
  expect(await next.runtime.getAssistant()).toMatchObject({
    name: "小云",
    alwaysAllow: { send: true, start: true },
  });
});
async function dispatchFixture() {
  const main = scripted(),
    target = scripted("target");
  const { runtime, home } = await setup({
    assistant: { permissionPreset: "default", alwaysAllow: { send: true } },
    providers: [main.provider, target.provider],
  });
  const session = required(runtime.currentAssistantSession());
  const other = await runtime.createSession({
    model: "target/fake-1",
    permissionPreset: "default",
  });
  const send = () => call("session_send", { sessionId: other.id, prompt: "处理" });
  const result = Promise.withResolvers<FakeScript>();
  target.queue.push(() => result.promise);
  const requests: string[][] = [];
  session.subscribe((e) => {
    if (e.type === "permission.requested") {
      requests.push(e.payload.options);
      void session.respondPermission(e.payload.requestId, { decision: "deny" });
    }
  });
  main.queue.push(send());
  const reports = () => inputs(session).filter((e) => e.payload.sessionReport);
  return { main, home, session, other, result, requests, runtime, send, reports };
}
it.each(["停止", "出错"] as const)(
  "%s前未消费的消息和回报接着处理，不需要手动恢复，失败不重试",
  async (mode) => {
    const { main, session, result, reports } = await dispatchFixture();
    const finish = Promise.withResolvers<FakeScript>();
    main.queue.push(
      mode === "停止" ? [{ type: "wait" }] : () => finish.promise,
      mode === "出错" ? [{ type: "throw", error: new Error("failure") }] : text("收到"),
      text("好"),
    );
    const submitted = session.submit({ text: "开始" });
    await vi.waitFor(() => expect(main.provider.requests.length).toBe(2));
    await session.enqueueInput("queue", { text: "接着做" });
    result.resolve(text("完成"));
    await vi.waitFor(() =>
      expect(session.pendingInputs().items.some((i) => i.mode === "session")).toBe(true),
    );
    if (mode === "停止") session.interrupt();
    else finish.resolve([{ type: "throw", error: new Error("failure") }]);
    await submitted;
    await vi.waitFor(() => expect(reports()).toHaveLength(1));
    await idle(session);
    expect(session.pendingInputs()).toEqual({ items: [], paused: false });
    // 「接着做」开启下一轮；回报在那一轮的安全点并入，或在它出错后自己开一轮
    expect(main.provider.requests).toHaveLength(4);
    const after = inputs(session).slice(-2);
    expect(after[0]?.payload.content).toEqual([{ type: "text", text: "接着做" }]);
    expect(after[1]?.payload.sessionReport).toBeDefined();
  },
);
it("停止后才送达的回报不等待，回报轮次不能使用始终允许", async () => {
  const { main, session, result, requests, send, reports } = await dispatchFixture();
  main.queue.push([{ type: "wait" }], send());
  const submitted = session.submit({ text: "开始" });
  await vi.waitFor(() => expect(main.provider.waitState.waiting).toBe(1));
  session.interrupt();
  await submitted;
  result.resolve(text("完成"));
  await vi.waitFor(() => expect(reports()).toHaveLength(1));
  await idle(session);
  expect(requests).toHaveLength(1);
  expect(requests[0]).not.toContain("allow_always");
  expect(reports()[0]?.payload.origin).toBe("user");
});
it("用户轮中途收到回报后失效，下次说话恢复授权", async () => {
  const { main, session, result, requests, send, reports } = await dispatchFixture();
  const finish = Promise.withResolvers<FakeScript>();
  main.queue.push(() => finish.promise, send());
  const submitted = session.submit({ text: "开始" });
  await vi.waitFor(() => expect(main.provider.requests.length).toBe(2));
  result.resolve(text("完成"));
  await vi.waitFor(() =>
    expect(session.pendingInputs().items.some((i) => i.mode === "session")).toBe(true),
  );
  finish.resolve(text("继续"));
  await submitted;
  await idle(session);
  expect(reports()[0]?.payload.steer).toBe(true);
  expect(requests).toHaveLength(1);
  expect(requests[0]).not.toContain("allow_always");
  main.queue.push(send());
  await session.submit({ text: "再发" });
  await vi.waitFor(() => expect(reports()).toHaveLength(2));
  expect(requests).toHaveLength(1);
});
it("重启同时补报的两条派发只消费一次，不产生空轮次", async () => {
  const { runtime, home } = await setup({ assistant: {} });
  const s = required(runtime.currentAssistantSession());
  await s.submit({ text: "开始" });
  const last = required(s.durableEvents().at(-1));
  const id = s.id;
  await runtime.close();
  const log = path.join(home, "sessions", id + ".jsonl");
  const records = [1, 2].map((n) =>
    JSON.stringify({
      ...last,
      type: "session.dispatched",
      seq: last.seq + n,
      payload: { dispatchId: "d" + n, targetSessionId: "missing" + n, action: "send" },
    }),
  );
  writeFileSync(log, records.join("\n") + "\n", { flag: "a" });
  const next = await setup({ home });
  const current = required(next.runtime.currentAssistantSession());
  await vi.waitFor(() =>
    expect(inputs(current).flatMap((e) => e.payload.sessionReport?.dispatchId ?? [])).toEqual([
      "d1",
      "d2",
    ]),
  );
  await idle(current);
  expect(current.pendingInputs().items).toEqual([]);
  expect(current.durableEvents().filter((e) => e.type === "turn.started").length).toBe(2);
  expect(next.provider.requests.length).toBeLessThanOrEqual(2);
});
it.each(["briefing", "check", "reminder", "shell"] as const)(
  "%s 开启的轮次不能使用用户长期授权",
  async (kind) => {
    const { runtime, queue, ws } = await setup({
      trusted: true,
      assistant: { permissionPreset: "default", alwaysAllow: { start: true } },
      background: true,
    });
    const s = required(runtime.currentAssistantSession());
    const asked: string[][] = [];
    s.subscribe((e) => {
      if (e.type === "permission.requested") {
        const shell = e.payload.subjects[0]?.kind === "shell";
        if (!shell) asked.push(e.payload.options);
        void s.respondPermission(e.payload.requestId, { decision: shell ? "allow" : "deny" });
      }
    });
    if (kind === "shell")
      queue.push(
        call("shell", { command: 'node -e "setTimeout(()=>{},300)"', background: true, name: "w" }),
        text("收到"),
      );
    queue.push(call("session_start", { cwd: ws, prompt: "整理记录", permissionPreset: "default" }));
    if (kind === "shell") await s.submit({ text: "执行" });
    else
      await runtime.runSchedule(
        await runtime.saveSchedule({
          target: { assistantId: existing.id },
          kind,
          name: "任务",
          prompt: kind === "reminder" ? "提醒我" : "",
          schedule: { type: "manual" },
        }),
      );
    await vi.waitFor(() => expect(asked).toHaveLength(1), { timeout: 4000 });
    expect(asked[0]).not.toContain("allow_always");
    await idle(s);
  },
);
it("面板里打开始终允许立即生效，关掉后下一次再问", async () => {
  const { runtime, queue, ws } = await setup({
    trusted: true,
    assistant: { permissionPreset: "default" },
  });
  const s = required(runtime.currentAssistantSession());
  const requests: string[][] = [];
  const changed = vi.fn();
  runtime.onAssistantChanged(changed);
  s.subscribe((e) => {
    if (e.type === "permission.requested") {
      requests.push(e.payload.options);
      void s.respondPermission(e.payload.requestId, { decision: "deny" });
    }
  });
  const start = async (count?: number) => {
    queue.push(call("session_start", { cwd: ws, prompt: "整理记录", permissionPreset: "default" }));
    await s.submit({ text: "开始" });
    if (count)
      await vi.waitFor(() =>
        expect(inputs(s).filter((e) => e.payload.sessionReport)).toHaveLength(count),
      );
    await idle(s);
  };
  await start();
  expect(requests).toEqual([["allow_once", "deny"]]);
  await runtime.updateAssistant({ id: existing.id, alwaysAllow: { start: true } });
  expect(changed).toHaveBeenCalled();
  await start(1);
  expect(requests).toHaveLength(1);
  await runtime.updateAssistant({ id: existing.id, alwaysAllow: { start: false } });
  await start();
  expect(requests).toHaveLength(2);
});

it("开场进行中用户插话：同一轮继续，工具和来源从下一步按用户算", async () => {
  const { runtime, queue, provider } = await setup();
  const held = Promise.withResolvers<FakeScript>();
  queue.push(() => held.promise, text("好，之后说简短些。"));
  await runtime.createAssistant({});
  const session = required(runtime.currentAssistantSession());
  await vi.waitFor(() => expect(provider.requests).toHaveLength(1));
  expect(toolNames(provider, 0)).not.toContain("assistant_settings");
  await session.enqueueInput("queue", { text: "以后简短点" });
  expect(session.pendingInputs().items.map((item) => item.mode)).toEqual(["steer"]);
  held.resolve(text("你好，我是新助理。"));
  await vi.waitFor(() => expect(provider.requests).toHaveLength(2), { timeout: 5_000 });
  expect(toolNames(provider, 1)).toContain("assistant_settings");
  await idle(session);
  expect(provider.requests).toHaveLength(2);
  expect(inputs(session).filter((e) => e.payload.opening)).toHaveLength(1);
  expect(inputs(session).at(-1)?.payload).toMatchObject({ origin: "user", steer: true });
  expect(Object.values(replaySessionView(session.durableEvents()).turnOrigins ?? {})).toEqual([
    "user",
  ]);
});

it("始终允许随插话来回切换：回报后失效，用户再插话重新生效", async () => {
  const { main, session, result, requests, runtime, other, send, reports } =
    await dispatchFixture();
  const r2 = Promise.withResolvers<FakeScript>();
  const r4 = Promise.withResolvers<FakeScript>();
  // dispatchFixture 已排了第一条 send，它按始终允许直接执行
  main.queue.push(
    () => r2.promise,
    send(),
    () => r4.promise,
    send(),
    text("结束"),
  );
  void other;
  void runtime;
  const submitted = session.submit({ text: "开始" });
  await vi.waitFor(() => expect(main.provider.requests).toHaveLength(2));
  result.resolve(text("完成"));
  await vi.waitFor(() =>
    expect(session.pendingInputs().items.some((item) => item.mode === "session")).toBe(true),
  );
  r2.resolve(call("session_list", {}));
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]).toEqual(["allow_once", "deny"]);
  await vi.waitFor(() => expect(main.provider.requests).toHaveLength(4));
  await session.enqueueInput("queue", { text: "接着来" });
  expect(session.pendingInputs().items.map((item) => item.mode)).toEqual(["steer"]);
  r4.resolve(text("好的"));
  await vi.waitFor(() => expect(main.provider.requests.length).toBeGreaterThanOrEqual(5));
  await idle(session);
  expect(requests).toHaveLength(1);
  expect(reports().length).toBeGreaterThanOrEqual(1);
  await submitted;
});
