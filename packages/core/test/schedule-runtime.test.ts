/**
 * ADR-0064：Runtime 里的定时任务装配——立即运行开出带来源的无人值守会话、标题、
 * 被拒绝的写入计入历史、补跑前缀、调度器未启用时的行为。
 * 隔离的 NOCTURNE_HOME，FakeProvider 脚本化模型。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createRuntime,
  replaySessionView,
  ScheduleError,
  type AssistantConfig,
  type Runtime,
} from "../src/index.js";
import { FakeProvider, type FakeScript } from "../src/provider/index.js";
import { createRulePolicy } from "../src/permission/index.js";
import { resolveMemoryScopeDir, writeMemoryEntry } from "../src/memory/index.js";
import { createPlatform } from "../src/platform/index.js";

const roots: string[] = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const r of runtimes.splice(0)) await r.stopScheduler().catch(() => undefined);
  vi.unstubAllEnvs();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const tmp = (prefix: string): string => {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(d);
  return d;
};

async function setup(scripts: FakeScript[] | FakeProvider, scheduler = true, background = false) {
  const home = tmp("nct-sr-home-");
  const ws = tmp("nct-sr-ws-");
  vi.stubEnv("NOCTURNE_HOME", home);
  const provider = scripts instanceof FakeProvider ? scripts : new FakeProvider({ scripts });
  const runtime = await createRuntime({
    cwd: ws,
    sessionsDir: path.join(home, "sessions"),
    providers: [provider],
    interactive: true,
    ...(background ? { shell: { background: true } } : {}),
    scheduler,
  });
  runtimes.push(runtime);
  return { runtime, home, ws, provider };
}

const writeThenDone = (rel: string): FakeScript[] => [
  [
    { type: "tool_call", toolCallId: "w", name: "write", input: { path: rel, content: "x" } },
    { type: "finish", reason: "tool_calls" },
  ],
  [
    { type: "text_delta", text: "没能写入，已列出" },
    { type: "finish", reason: "stop" },
  ],
];

async function waitForHistory(runtime: Runtime, id: string, result: string) {
  return vi.waitFor(
    async () => {
      const [entry] = await runtime.scheduleHistory({ id });
      if (entry?.result !== result) throw new Error(`等待历史 ${result} 超时`);
      return entry;
    },
    { timeout: 5_000, interval: 10 },
  );
}

function required<T>(value: T | undefined | null): T {
  if (value == null) throw new Error("缺少预期记录");
  return value;
}

describe("助理", () => {
  const config = {
    name: "日程",
    model: "fake/fake-1",
    permissionPreset: "bypass",
    workspaces: [],
    instructions: "Prioritize deadlines.",
  };
  /** 接入已有的助理：不发开场，脚本从第一次用户或定时输入开始消费 */
  const adopt = async (
    runtime: Runtime,
    given: Omit<AssistantConfig, "id">,
  ): Promise<AssistantConfig> => {
    const file = path.join(process.env.NOCTURNE_HOME ?? "", "assistants.json");
    writeFileSync(
      file,
      JSON.stringify({ version: 1, assistants: [{ ...given, id: "existing-assistant" }] }),
    );
    return runtime.updateAssistant({ id: "existing-assistant" });
  };
  const done: FakeScript = [
    { type: "text_delta", text: "ok" },
    { type: "finish", reason: "stop" },
  ];
  const call = (name: string, input: Record<string, unknown>): FakeScript => [
    { type: "tool_call", toolCallId: name, name, input },
    { type: "finish", reason: "tool_calls" },
  ];
  const memory = {
    scope: "assistant",
    name: "dates",
    description: "deadlines",
    type: "user",
    content: "example",
  };
  const check = (assistantId: string) => ({
    target: { assistantId },
    kind: "check" as const,
    name: "check",
    prompt: "review",
    schedule: { type: "manual" as const },
  });

  it.each([false, true])("调度接手：恢复当前段并投递到点提醒，客户端已打开 %s", async (opened) => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date(2026, 10, 4, 8, 59, 30));
    const { runtime: a, home, ws } = await setup([]);
    const { id } = await adopt(a, config);
    const part = required(a.currentAssistantSession()).id;
    const reminder = await a.saveSchedule({
      ...check(id),
      kind: "reminder",
      schedule: { type: "once", at: "2026-11-04T09:00" },
    });
    const b = await createRuntime({
      cwd: ws,
      sessionsDir: path.join(home, "sessions"),
      providers: [new FakeProvider({ scripts: [done, done] })],
      scheduler: true,
    });
    runtimes.push(b);
    expect((await b.listSchedules()).scheduler.reason).toBe("locked");
    await a.stopScheduler();
    const viewer = opened ? await b.resumeSession(part) : undefined;
    const events: string[] = [];
    viewer?.subscribe((event) => events.push(event.type));
    const changed = vi.fn();
    b.onAssistantChanged(changed);
    try {
      expect(b.currentAssistantSession()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(b.currentAssistantSession()?.id).toBe(part));
      const current = required(b.currentAssistantSession());
      expect(changed).toHaveBeenCalledWith(current);
      expect(await waitForHistory(b, reminder.id, "done")).toMatchObject({ sessionId: part });
      expect(current.durableEvents().filter((e) => e.type === "message.user")).toMatchObject([
        { payload: { origin: "schedule", schedule: { taskId: reminder.id } } },
      ]);
      if (viewer) {
        expect(current).toBe(viewer);
        expect(events).toContain("turn.completed");
        await viewer.submit({ text: "继续" });
        expect(events.filter((type) => type === "turn.completed")).toHaveLength(2);
      }
    } finally {
      await viewer?.close();
    }
  });

  it("调度接手：stopScheduler 停止等待中的后台", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const { runtime: a, home, ws } = await setup([]);
    const b = await createRuntime({
      cwd: ws,
      sessionsDir: path.join(home, "sessions"),
      scheduler: true,
    });
    runtimes.push(b);
    expect((await b.listSchedules()).scheduler.reason).toBe("locked");
    await b.stopScheduler();
    await a.stopScheduler();
    await vi.advanceTimersByTimeAsync(120_000);
    expect((await b.listSchedules()).scheduler).toEqual({ running: false, reason: "disabled" });
    expect(existsSync(path.join(home, "schedules", "scheduler.lock"))).toBe(false);
  });

  it("检查轮的后台命令结果继承来源并等待记忆确认", async () => {
    const { runtime, provider, home } = await setup(
      [
        call("shell", { command: "echo result", background: true, name: "review" }),
        done,
        call("memory_write", memory),
        done,
      ],
      true,
      true,
    );
    const { id } = await adopt(runtime, config);
    const session = required(runtime.currentAssistantSession());
    await runtime.runSchedule(await runtime.saveSchedule(check(id)));
    await vi.waitFor(
      () =>
        expect(
          session
            .durableEvents()
            .some(
              (e) =>
                e.type === "permission.requested" ||
                (e.type === "tool.completed" && e.payload.name === "memory_write"),
            ),
        ).toBe(true),
      { timeout: 12000 },
    );
    const result = session
      .durableEvents()
      .filter((e) => e.type === "message.user")
      .find((e) => e.payload.backgroundShell);
    expect(result?.payload.origin).toBe("schedule");
    expect(result?.payload.schedule).toBeUndefined();
    expect(provider.requests[2]?.tools.some((t) => t.name === "schedule")).toBe(false);
    expect((await runtime.getAssistant())?.awaitingApproval).toBe(true);
    expect(existsSync(path.join(home, "memory", "assistants", id, "dates.md"))).toBe(false);
    session.interrupt();
  }, 20000);

  it("失败后排队的用户输入、定时输入和新到点的定时输入按顺序继续", async () => {
    const gate = Promise.withResolvers<undefined>();
    const { runtime } = await setup(
      new FakeProvider({
        handler: async (_, index) => {
          if (index !== 0) return done;
          await gate.promise;
          return [{ type: "throw", error: new Error("simulated failure") }];
        },
      }),
    );
    const { id } = await adopt(runtime, config);
    const session = required(runtime.currentAssistantSession());
    // 每个助理的简报和检查各只有一个，三个任务取三种类别
    const a = await runtime.saveSchedule({ ...check(id), kind: "briefing" });
    const b = await runtime.saveSchedule(check(id));
    const c = await runtime.saveSchedule({ ...check(id), kind: "reminder" });
    await runtime.runSchedule(a);
    await session.enqueueInput("queue", { text: "later" });
    await runtime.runSchedule(b);
    gate.resolve(undefined);
    await waitForHistory(runtime, a.id, "error");
    await waitForHistory(runtime, b.id, "done");
    await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    await runtime.runSchedule(c);
    await vi.waitFor(async () =>
      expect(
        await Promise.all(
          [b, c].map(async (task) => (await runtime.scheduleHistory(task))[0]?.result),
        ),
      ).toEqual(["done", "done"]),
    );
    expect(session.pendingInputs()).toEqual({ items: [], paused: false });
    expect(
      session
        .durableEvents()
        .flatMap((e) => (e.type === "message.user" ? [e.payload.schedule?.kind ?? "user"] : [])),
    ).toEqual(["briefing", "user", "check", "reminder"]);
  });

  it("用户停止审批后重启不产生失效记录", async () => {
    const { runtime, ws, home } = await setup([
      call("memory_delete", { scope: "assistant", name: "dates" }),
    ]);
    const { id } = await adopt(runtime, config);
    await runtime.runSchedule(await runtime.saveSchedule(check(id)));
    await vi.waitFor(async () =>
      expect((await runtime.getAssistant())?.awaitingApproval).toBe(true),
    );
    const session = required(runtime.currentAssistantSession());
    session.interrupt();
    await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    await runtime.close();
    const next = await createRuntime({
      cwd: ws,
      sessionsDir: path.join(home, "sessions"),
      providers: [new FakeProvider({ scripts: [] })],
      scheduler: true,
    });
    runtimes.push(next);
    expect(
      required(next.currentAssistantSession())
        .durableEvents()
        .filter((e) => e.type === "assistant.approval_expired").length,
    ).toBe(0);
  });

  it("中断后排队的用户输入和定时输入按原顺序继续，不需要手动恢复", async () => {
    const { runtime, provider } = await setup([[{ type: "wait" }], done, done, done]);
    const { id } = await adopt(runtime, config);
    const session = required(runtime.currentAssistantSession());
    const running = session.submit({ text: "work" });
    await vi.waitFor(() => expect(provider.waitState.waiting).toBe(1));
    await session.enqueueInput("queue", { text: "queued" });
    const task = await runtime.saveSchedule(check(id));
    await runtime.runSchedule(task);
    session.interrupt();
    await running;
    await waitForHistory(runtime, task.id, "done");
    expect(session.pendingInputs()).toEqual({ items: [], paused: false });
    expect(provider.requests).toHaveLength(3);
    expect(provider.requests.map((r) => r.tools.some((t) => t.name === "schedule"))).toEqual([
      true,
      true,
      false,
    ]);
  });

  it.each(["approval", "executing"])("忙时提醒直接落事件，不扰动原轮 %s", async (mode) => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date(2026, 10, 4, 8, 59));
    const { runtime, provider } = await setup(
      mode === "approval" ? [call("memory_write", memory)] : [[{ type: "wait" }]],
    );
    const { id } = await adopt(runtime, config);
    const session = required(runtime.currentAssistantSession());
    const running =
      mode === "approval"
        ? runtime.runSchedule(await runtime.saveSchedule(check(id)))
        : session.submit({ text: "work" });
    await vi.waitFor(async () =>
      expect(
        mode === "approval"
          ? (await runtime.getAssistant())?.awaitingApproval
          : provider.waitState.waiting === 1,
      ).toBe(true),
    );
    const before = replaySessionView(session.durableEvents());
    const task = await runtime.saveSchedule({
      ...check(id),
      name: "time",
      kind: "reminder",
      prompt: "  notify now  ",
      schedule:
        mode === "approval"
          ? { type: "once", at: "2026-11-04T09:00" }
          : { type: "daily", time: "09:00" },
    });
    await vi.advanceTimersByTimeAsync(60000);
    expect(await waitForHistory(runtime, task.id, "done")).toMatchObject({
      sessionId: session.id,
      trigger: "schedule",
    });
    const event = required(session.durableEvents().find((e) => e.type === "assistant.notified"));
    expect(event.turnId).toBeUndefined();
    expect(event.payload).toEqual({ title: "time", body: "  notify now  " });
    expect(session.pendingInputs().items).toEqual([]);
    expect(provider.requests).toHaveLength(1);
    const after = replaySessionView(session.durableEvents());
    expect(after.pendingPermission).toEqual(before.pendingPermission);
    expect(after.turnOrigins).toEqual(before.turnOrigins);
    expect(session.state().history.filter((e) => e.kind === "user")).toHaveLength(1);
    expect((await runtime.getAssistant())?.awaitingApproval).toBe(mode === "approval");
    await vi.waitFor(async () =>
      expect((await runtime.getAssistant())?.tasks.find((t) => t.id === task.id)?.enabled).toBe(
        mode !== "approval",
      ),
    );
    session.interrupt();
    await running;
  });

  it("后台退出保留子代理转发的待批准项，不恢复审批", async () => {
    const home = tmp("nct-fwd-home-");
    const ws = tmp("nct-fwd-ws-");
    vi.stubEnv("NOCTURNE_HOME", home);
    const provider = new FakeProvider({
      handler: (req) =>
        req.tools.some((t) => t.name === "finish")
          ? call("write", { path: path.join(home, "outside.txt"), content: "x" })
          : call("task", { task: "edit" }),
    });
    const options = {
      cwd: ws,
      sessionsDir: path.join(home, "sessions"),
      providers: [provider],
      interactive: true,
      scheduler: true,
      policy: createRulePolicy({
        workspaceRoot: ws,
        caseSensitive: true,
        preset: "default",
        rules: [{ rule: { kind: "subagent", pattern: "*", action: "allow" }, origin: "user" }],
      }),
    };
    const runtime = await createRuntime(options);
    runtimes.push(runtime);
    await adopt(runtime, { ...config, permissionPreset: "default" });
    const session = required(runtime.currentAssistantSession());
    const run = session.submit({ text: "delegate" });
    await vi.waitFor(async () =>
      expect((await runtime.getAssistant())?.awaitingApproval).toBe(true),
    );
    expect(session.durableEvents().some((e) => e.type === "permission.requested")).toBe(false);
    await runtime.close();
    await run;
    const next = await createRuntime(options);
    runtimes.push(next);
    const records = required(next.currentAssistantSession())
      .durableEvents()
      .filter((e) => e.type === "assistant.approval_expired");
    expect(records).toHaveLength(1);
    expect(records[0]?.payload.targets[0]).toContain("outside.txt");
    expect((await next.getAssistant())?.awaitingApproval).toBe(false);
  });

  it.each(["tick", "client"])("锁释放后恢复原段并补发提醒 %s", async (mode) => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date(2026, 10, 4, 8, 0));
    // 失效锁判定用 Date.now() - uptime 算开机时间；假时钟前进 15 分钟时，刚开机的机器会把锁当成开机前留下的
    vi.spyOn(os, "uptime").mockReturnValue(30 * 24 * 3600);
    const { runtime, home, ws } = await setup([], false);
    const saved = await runtime.createAssistant(config);
    const { id } = saved;
    // 旧版助理已有第一段，无待投递的开场。补跑仍须把原计划时刻交给模型。
    writeFileSync(
      path.join(home, "assistants.json"),
      JSON.stringify({ version: 1, assistants: [saved] }),
    );
    const part = required((await runtime.getAssistant())?.current);
    const lock = await runtime.resumeSession(part.sessionId);
    const reminder = await runtime.saveSchedule({
      ...check(id),
      kind: "reminder",
      schedule: { type: "once", at: "2026-11-04T08:01" },
    });
    vi.setSystemTime(new Date(2026, 10, 4, 8, 15));
    const provider = new FakeProvider({ scripts: [done, done] });
    const next = await createRuntime({
      cwd: ws,
      sessionsDir: path.join(home, "sessions"),
      providers: [provider],
      scheduler: true,
    });
    runtimes.push(next);
    expect(next.currentAssistantSession()).toBeUndefined();
    expect((await next.getAssistant())?.tasks[0]?.enabled).toBe(true);
    await lock.close();
    if (mode === "client") {
      const opened = await next.resumeSession(part.sessionId);
      expect(opened).toBe(next.currentAssistantSession());
    }
    await vi.advanceTimersByTimeAsync(60000);
    await waitForHistory(next, reminder.id, "done");
    const current = required(next.currentAssistantSession());
    expect(current.id).toBe(part.sessionId);
    expect((await next.getAssistant())?.tasks[0]?.enabled).toBe(false);
    expect(provider.roleRequests).toHaveLength(0);
    expect(
      (await next.listSessions()).find((s) => s.id === part.sessionId)?.firstText,
    ).toBeUndefined();
    expect(replaySessionView(current.durableEvents()).firstTitle).toBeUndefined();
    const original = JSON.stringify(provider.requests[0]?.messages.at(-1));
    expect(original).toContain("2026-11-04 Wednesday 08:16");
    expect(original).toContain("Originally scheduled for 2026-11-04 Wednesday 08:01");
    expect(original).toContain(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(JSON.stringify(provider.requests[0]?.system)).not.toContain("Local time at input");
    vi.setSystemTime(new Date(2026, 10, 5, 9, 14));
    await current.submit({ text: "first user title" });
    const view = replaySessionView(current.durableEvents());
    expect(view.firstTitle).toBe("first user title");
    expect(provider.roleRequests.filter((r) => r.purpose === "title")).toHaveLength(1);
    expect(JSON.stringify(view.entries)).not.toContain("Local time at input");
    expect(provider.requests.at(-1)?.messages.map((m) => JSON.stringify(m))).toContain(original);
    expect(JSON.stringify(provider.requests.at(-1)?.messages.at(-1))).toContain(
      "2026-11-05 Thursday 09:14",
    );
  });

  it("assistant.update 省略档位保持原值，传 null 清除，当前段与不带档位的新会话发送一致", async () => {
    const { runtime, provider } = await setup([done, done, done]);
    const { id } = await adopt(runtime, { ...config, reasoningEffort: "high" });
    const session = required(runtime.currentAssistantSession());
    expect(session.state().config.reasoningEffort).toBe("high");
    await runtime.updateAssistant({ id, name: "日程二" });
    await runtime.updateAssistant({ id, reasoningEffort: undefined });
    expect((await runtime.getAssistant(id))?.reasoningEffort).toBe("high");
    await session.submit({ text: "one" });
    expect(provider.requests.at(-1)?.reasoningEffort).toBe("high");
    const cleared = await runtime.updateAssistant({ id, reasoningEffort: null });
    expect(cleared).not.toHaveProperty("reasoningEffort");
    expect(await runtime.getAssistant(id)).not.toHaveProperty("reasoningEffort");
    expect(
      JSON.parse(
        readFileSync(path.join(process.env.NOCTURNE_HOME ?? "", "assistants.json"), "utf8"),
      ).assistants[0],
    ).not.toHaveProperty("reasoningEffort");
    await session.submit({ text: "two" });
    const plain = await runtime.createSession({ model: config.model });
    await plain.submit({ text: "three" });
    expect(provider.requests[1]?.reasoningEffort).toBeUndefined();
    expect(provider.requests[2]?.reasoningEffort).toBeUndefined();
    await plain.close();
  });

  it("记忆概览按 assistantId 列出助理范围，单条读取与删除后计数更新", async () => {
    const { runtime, home } = await setup([]);
    const { id } = await adopt(runtime, config);
    const platform = createPlatform();
    const target = required(
      await resolveMemoryScopeDir(platform, home, { scope: "assistant", key: id }),
    );
    await writeMemoryEntry(
      platform,
      { dir: target.dir, scope: "assistant" },
      { name: "dates", description: "deadlines", type: "user", content: "example" },
    );
    expect((await runtime.describeMemory()).assistant).toBeUndefined();
    const described = await runtime.describeMemory({ assistantId: id });
    expect(described.assistant?.entries.map((e) => e.name)).toEqual(["dates"]);
    expect(described.assistant?.dir).toBe(target.dir);
    await expect(runtime.describeMemory({ assistantId: "../x" })).rejects.toThrow();
    expect((await runtime.getAssistant(id))?.memoryCount).toBe(1);
    const entry = await runtime.readMemory({ scope: "assistant", key: id, name: "dates" });
    expect(entry.content).toContain("example");
    await runtime.deleteMemory({ scope: "assistant", key: id, name: "dates" });
    expect((await runtime.describeMemory({ assistantId: id })).assistant?.entries).toEqual([]);
    expect((await runtime.getAssistant(id))?.memoryCount).toBe(0);
  });

  it("简报与检查允许空指令并只发内置指令，提醒与普通任务仍要求指令", async () => {
    const { runtime, provider } = await setup([done]);
    const { id } = await adopt(runtime, config);
    for (const kind of ["briefing", "check"] as const) {
      const saved = await runtime.saveSchedule({ ...check(id), kind, prompt: "" });
      expect(saved.prompt).toBe("");
    }
    await expect(
      runtime.saveSchedule({ ...check(id), kind: "reminder", prompt: " " }),
    ).rejects.toMatchObject({ field: "prompt" });
    await expect(
      runtime.saveSchedule({ name: "plain", prompt: "", schedule: { type: "manual" } }),
    ).rejects.toMatchObject({ field: "prompt" });
    const briefing = required(
      (await runtime.getAssistant(id))?.tasks.find((t) => t.kind === "briefing"),
    );
    await runtime.runSchedule(briefing);
    await waitForHistory(runtime, briefing.id, "done");
    const sent = JSON.stringify(provider.requests[0]?.messages.at(-1));
    expect(sent).toContain("Prepare today's briefing");
    expect(sent).not.toMatch(/notify_user\.\\n\\n/);
  });

  it("无调度器时只存配置和首段，调度后台恢复同一段并使用新配置", async () => {
    const { runtime, ws, home } = await setup([], false);
    const { id } = await runtime.createAssistant({ ...config, workspaces: [ws, home] });
    const first = required((await runtime.getAssistant(id))?.current);
    expect(runtime.currentAssistantSession()).toBeUndefined();
    const provider = new FakeProvider({ scripts: [done, done] });
    const next = await createRuntime({
      cwd: ws,
      sessionsDir: path.join(home, "sessions"),
      providers: [provider],
      scheduler: true,
    });
    runtimes.push(next);
    const current = required(next.currentAssistantSession());
    expect(current.id).toBe(first.sessionId);
    await vi.waitFor(() => expect(current.isIdle()).toBe(true));
    expect(
      current.durableEvents().filter((e) => e.type === "message.user" && e.payload.opening),
    ).toHaveLength(1);
    await next.updateAssistant({ id, instructions: "report today", permissionPreset: "default" });
    expect(current.state().config.permissionPreset).toBe("default");
    await current.submit({ text: "test" });
    const prompt = JSON.stringify(provider.requests[1]?.system);
    expect(prompt).toContain("report today");
    expect(prompt).not.toContain(config.instructions);
    await next.deleteAssistant(id);
    expect(next.currentAssistantSession()).toBeUndefined();
    expect(existsSync(path.join(home, "sessions", `${first.sessionId}.lock`))).toBe(false);
  });

  it("配置损坏时写前备份，并发创建只保留一个，逐条跳过非法项", async () => {
    const { runtime, home } = await setup([]);
    const file = path.join(home, "assistants.json");
    writeFileSync(file, "{");
    const results = await Promise.allSettled([
      runtime.createAssistant(config),
      runtime.createAssistant(config),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const backup = required(
      readdirSync(home).find((name) => name.startsWith("assistants.json.corrupt-")),
    );
    expect(readFileSync(path.join(home, backup), "utf8")).toBe("{");
    const saved = await runtime.getAssistant();
    writeFileSync(file, JSON.stringify({ version: 1, assistants: [{ id: "../" }, saved] }));
    expect((await runtime.getAssistant())?.id).toBe(saved?.id);
  });

  it("助理会话创建提醒须确认，自动绑定助理且触发后要求通知", async () => {
    const { runtime, provider } = await setup([
      call("schedule", {
        action: "create",
        name: "date",
        prompt: "report",
        schedule: { type: "once", at: "2099-12-18T09:01" },
      }),
      done,
      done,
    ]);
    const { id } = await adopt(runtime, config);
    const session = required(runtime.currentAssistantSession());
    const sent = session.submit({ text: "date" });
    await vi.waitFor(async () =>
      expect((await runtime.getAssistant())?.awaitingApproval).toBe(true),
    );
    const request = required(
      session.durableEvents().find((e) => e.type === "permission.requested"),
    );
    expect(request.payload.subjects[0]?.kind).toBe("schedule");
    await session.respondPermission(request.payload.requestId, { decision: "allow" });
    expect(await sent).toBe("done");
    const reminder = required((await runtime.getAssistant())?.tasks[0]);
    expect(reminder).toMatchObject({
      target: { assistantId: id },
      kind: "reminder",
      prompt: "report",
    });
    await runtime.runSchedule(reminder);
    await waitForHistory(runtime, reminder.id, "done");
    expect(JSON.stringify(provider.requests.at(-1)?.messages.at(-1))).toContain("notify_user");
    expect((await runtime.getAssistant())?.tasks[0]?.enabled).toBe(false);
  });

  it("用户直接写，检查即使 bypass 也等批准，用户插话收回卡片，插话后不再提供 notify_user", async () => {
    const { runtime, provider, home } = await setup([
      call("memory_write", memory),
      done,
      call("memory_write", { ...memory, content: "change" }),
      done,
      done,
      done,
    ]);
    expect(runtime.currentAssistantSession()).toBeUndefined();
    const { id } = await adopt(runtime, config);
    const session = required(runtime.currentAssistantSession());
    await session.submit({ text: "save" });
    expect(existsSync(path.join(home, "memory", "assistants", id, "dates.md"))).toBe(true);
    expect((await runtime.getAssistant())?.memoryCount).toBe(1);
    expect(provider.requests[0]?.tools.map((t) => t.name)).toContain("schedule");
    const task = await runtime.saveSchedule(check(id));
    expect(await runtime.runSchedule(task)).toEqual({ started: true, sessionId: session.id });
    await vi.waitFor(async () =>
      expect((await runtime.getAssistant())?.awaitingApproval).toBe(true),
    );
    expect(provider.requests[2]?.tools.map((t) => t.name)).not.toContain("schedule");
    const request = required(
      session.durableEvents().find((e) => e.type === "permission.requested"),
    );
    expect(request.payload.subjects[0]).toMatchObject({
      kind: "memory",
      target: "write:assistant:dates",
      detail: expect.stringContaining("change"),
    });
    expect(request.payload.options).toEqual(["allow_once", "deny"]);
    expect(await runtime.runSchedule(task)).toMatchObject({
      started: false,
      reason: "awaiting_approval",
    });
    expect(
      (await runtime.scheduleHistory(task)).some(
        (e) => e.result === "skipped" && e.reason === "awaiting_approval",
      ),
    ).toBe(true);
    await session.enqueueInput("steer", { text: "note" });
    await session.enqueueInput("queue", { text: "next" });
    await expect(
      session.respondPermission(request.payload.requestId, { decision: "allow" }),
    ).rejects.toMatchObject({ code: "unknown_request" });
    await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    expect(provider.requests[3]?.tools.map((t) => t.name)).toContain("schedule");
    expect(provider.requests[3]?.tools.map((t) => t.name)).not.toContain("notify_user");
    expect(provider.requests.at(-1)?.tools.map((t) => t.name)).toContain("schedule");
    expect(provider.requests.at(-1)?.tools.map((t) => t.name)).not.toContain("notify_user");
    const view = replaySessionView(session.durableEvents());
    const trigger = view.entries.find((e) => e.kind === "user" && e.origin === "schedule");
    expect(trigger).toMatchObject({
      schedule: {
        taskId: task.id,
        kind: "check",
        trigger: "manual",
        scheduledAt: expect.any(String),
      },
    });
    expect(view.turnOrigins?.[required(request.turnId)]).toBe("user");
    expect(
      view.entries.filter((e) => e.kind === "user" && e.steer && e.turnId === request.turnId),
    ).toHaveLength(2);
    expect(view.assistantRecords ?? []).toEqual([]);
    expect((await runtime.getAssistant())?.memoryCount).toBe(1);
    expect(await runtime.listAssistantParts(id)).toHaveLength(1);
  });

  it("用户轮后消费排队简报，后续用户轮中断不影响任务结果", async () => {
    let release: () => void = () => {
      throw new Error("首轮尚未开始");
    };
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finishBriefing: () => void = () => {
      throw new Error("简报尚未开始");
    };
    const briefing = new Promise<void>((resolve) => {
      finishBriefing = resolve;
    });
    const provider = new FakeProvider({
      handler: async (_, index) => {
        if (index === 0) await waiting;
        if (index === 1) await briefing;
        return index < 2 ? done : [{ type: "wait" }];
      },
    });
    const { runtime } = await setup(provider);
    const { id } = await adopt(runtime, config);
    const session = required(runtime.currentAssistantSession());
    const running = session.submit({ text: "first" });
    const task = await runtime.saveSchedule({ ...check(id), kind: "briefing" });
    await runtime.runSchedule(task);
    release();
    await vi.waitFor(() => expect(provider.requests).toHaveLength(2));
    finishBriefing();
    const row = await waitForHistory(runtime, task.id, "done");
    expect(row.sessionId).toBe(session.id);
    await running;
    const next = session.submit({ text: "last" });
    await vi.waitFor(() => expect(provider.requests).toHaveLength(3));
    expect(JSON.stringify(provider.requests[1]?.messages.at(-1))).toContain("briefing");
    expect(provider.requests[1]?.tools.map((t) => t.name)).not.toContain("schedule");
    session.interrupt();
    expect(await next).toBe("aborted");
    expect((await runtime.scheduleHistory(task))[0]?.result).toBe("done");
  });

  it("普通会话不写来源、不提供推送和助理记忆", async () => {
    const { runtime, provider } = await setup([call("memory_write", memory), done]);
    const session = await runtime.createSession({ model: config.model });
    await session.submit({ text: "test" });
    expect(
      session.durableEvents().find((e) => e.type === "message.user")?.payload,
    ).not.toHaveProperty("origin");
    expect(provider.requests[0]?.tools.map((t) => t.name)).not.toContain("notify_user");
    expect(session.durableEvents().find((e) => e.type === "tool.completed")?.payload.status).toBe(
      "error",
    );
    await session.close();
  });

  it("忙时入队，同一任务去重，撤回只结算对应的任务", async () => {
    const { runtime } = await setup([[{ type: "wait" }]]);
    const { id } = await adopt(runtime, config);
    const session = required(runtime.currentAssistantSession());
    const running = session.submit({ text: "busy" });
    const task = await runtime.saveSchedule(check(id));
    await runtime.runSchedule(task);
    const item = required(session.pendingInputs().items[0]);
    expect(item).toMatchObject({
      mode: "queue",
      origin: "schedule",
      schedule: { kind: "check", taskId: task.id },
    });
    expect(await runtime.runSchedule(task)).toEqual({ started: false, reason: "previous_running" });
    await session.cancelInput(item.id);
    await vi.waitFor(async () =>
      expect((await runtime.scheduleHistory(task)).some((e) => e.result === "aborted")).toBe(true),
    );
    session.interrupt();
    expect(await running).toBe("aborted");
  });

  it.each([false, true])(
    "重启后只记录一次失效的删除请求，不恢复审批队列，模拟崩溃 %s",
    async (crash) => {
      const { runtime, home, ws } = await setup([
        call("memory_delete", { scope: "assistant", name: "dates" }),
      ]);
      const { id } = await adopt(runtime, config);
      const task = await runtime.saveSchedule(check(id));
      await runtime.runSchedule(task);
      await vi.waitFor(async () =>
        expect((await runtime.getAssistant())?.awaitingApproval).toBe(true),
      );
      const log = path.join(
        home,
        "sessions",
        `${required(runtime.currentAssistantSession()).id}.jsonl`,
      );
      const pendingLog = readFileSync(log, "utf8");
      await runtime.stopScheduler();
      if (crash) writeFileSync(log, pendingLog);
      for (let i = 0; i < 2; i++) {
        const next = await createRuntime({
          cwd: ws,
          sessionsDir: path.join(home, "sessions"),
          providers: [new FakeProvider({ scripts: [] })],
          scheduler: true,
        });
        runtimes.push(next);
        expect((await next.getAssistant())?.awaitingApproval).toBe(false);
        const view = replaySessionView(required(next.currentAssistantSession()).durableEvents());
        if (crash)
          expect(required(next.currentAssistantSession()).durableEvents()).toContainEqual(
            expect.objectContaining({
              type: "turn.completed",
              payload: expect.objectContaining({
                reason: "error",
                recovered: true,
                error: expect.objectContaining({ code: "process_exited" }),
              }),
            }),
          );
        expect(view.assistantRecords).toMatchObject([
          {
            type: "assistant.approval_expired",
            payload: { targets: ["memory delete:assistant:dates"] },
          },
        ]);
        expect(view.pendingPermission).toBeUndefined();
        await next.stopScheduler();
      }
    },
  );

  it.each(["approval", "compaction", "idle"] as const)(
    "提醒到点只投递一次，结束原操作后不补发 %s",
    async (mode) => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      vi.setSystemTime(new Date(2026, 10, 4, 8, 59));
      const summary = Promise.withResolvers<FakeScript>();
      const { runtime, provider } = await setup(
        new FakeProvider({
          handler: (_, index) => {
            if (mode === "compaction") return index === 1 ? summary.promise : done;
            if (index > 0) return done;
            return mode === "approval"
              ? call("assistant_settings", { instructions: "Reply briefly." })
              : call("notify_user", { title: "from model", body: "due now" });
          },
        }),
      );
      const { id } = await adopt(runtime, config);
      const session = required(runtime.currentAssistantSession());
      const reminder = await runtime.saveSchedule({
        ...check(id),
        kind: "reminder",
        name: "once",
        prompt: "  due now  ",
        schedule: { type: "once", at: "2026-11-04T09:00" },
      });
      let requestId: string | undefined;
      let running: Promise<unknown> | undefined;
      session.subscribe((event) => {
        if (event.type === "permission.requested") requestId = event.payload.requestId;
      });
      if (mode === "approval") {
        running = session.submit({ text: "ask" });
        await vi.waitFor(() => expect(requestId).toBeDefined());
      } else if (mode === "compaction") {
        await session.submit({ text: "seed" });
        running = session.compact();
      }
      try {
        if (mode === "compaction")
          await vi.waitFor(() => expect(provider.requests).toHaveLength(2));
        const before = provider.requests.length;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(await waitForHistory(runtime, reminder.id, "done")).toMatchObject({
          sessionId: session.id,
          trigger: "schedule",
        });
        const event = required(
          session.durableEvents().find((e) => e.type === "assistant.notified"),
        );
        expect(session.pendingInputs().items).toEqual([]);
        if (mode === "idle") {
          expect(event.turnId).toBeDefined();
          expect(event.payload).toEqual({ title: "from model", body: "due now" });
          expect(provider.requests).toHaveLength(2);
        } else {
          expect(event.turnId).toBeUndefined();
          expect(event.payload).toEqual({ title: reminder.name, body: "  due now  " });
          expect(provider.requests).toHaveLength(before);
        }
        if (mode === "approval")
          await session.respondPermission(required(requestId), { decision: "allow" });
      } finally {
        summary.resolve(done);
      }
      await running;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(provider.requests).toHaveLength(2);
      expect(session.durableEvents().filter((e) => e.type === "assistant.notified")).toHaveLength(
        1,
      );
      expect(await runtime.scheduleHistory(reminder)).toHaveLength(1);
      expect((await runtime.getAssistant())?.tasks[0]?.enabled).toBe(false);
    },
  );
});

describe("Runtime 定时任务", () => {
  it("立即运行：新会话带 meta.schedule、标题「任务名 · 月-日 时:分」，被拒绝的写入计入历史", async () => {
    const { runtime, ws } = await setup(writeThenDone("out.txt"));
    const task = await runtime.saveSchedule({
      name: "每日提交汇总",
      prompt: "汇总提交",
      workspace: ws,
      model: "fake/fake-1",
      schedule: { type: "manual" },
    });
    const started = await runtime.runSchedule({ id: task.id });
    expect(started.started).toBe(true);

    const entry = await waitForHistory(runtime, task.id, "done");
    expect(entry).toMatchObject({ trigger: "manual", denied: 1 });
    expect(existsSync(path.join(ws, "out.txt"))).toBe(false);

    const sessions = await runtime.listSessions();
    const session = sessions.find((s) => s.id === entry.sessionId);
    expect(session?.schedule).toMatchObject({ taskId: task.id, trigger: "manual" });
    expect(session?.firstText).toMatch(/^每日提交汇总 · \d{2}-\d{2} \d{2}:\d{2}$/);
  });

  it("启动时补跑：用户消息开头附原计划时间，历史 trigger 为 catchup，错过的记 missed", async () => {
    const home = tmp("nct-sr-home-");
    const ws = tmp("nct-sr-ws-");
    vi.stubEnv("NOCTURNE_HOME", home);
    mkdirSync(home, { recursive: true });
    const anchor = new Date(Date.now() - (3 * 60 + 30) * 60_000).toISOString();
    writeFileSync(
      path.join(home, "schedules.json"),
      JSON.stringify({
        version: 1,
        tasks: [
          {
            id: "tcatch",
            name: "每小时汇总",
            prompt: "汇总提交",
            workspace: ws,
            model: "fake/fake-1",
            schedule: { type: "interval", minutes: 60 },
            enabled: true,
            maxDurationMinutes: 60,
            createdAt: anchor,
            anchorAt: anchor,
          },
        ],
      }),
    );
    const runtime = await createRuntime({
      cwd: ws,
      sessionsDir: path.join(home, "sessions"),
      providers: [new FakeProvider({ scripts: writeThenDone("out.txt") })],
      interactive: true,
      scheduler: true,
    });
    runtimes.push(runtime);

    const entry = await waitForHistory(runtime, "tcatch", "done");
    expect(entry.trigger).toBe("catchup");
    const history = await runtime.scheduleHistory({ id: "tcatch" });
    expect(history.filter((h) => h.reason === "missed")).toHaveLength(2);

    const session = await runtime.resumeSession(entry.sessionId as string);
    const first = session.durableEvents().find((e) => e.type === "message.user");
    const text =
      first?.type === "message.user"
        ? first.payload.content.map((b) => (b.type === "text" ? b.text : "")).join("")
        : "";
    expect(text).toMatch(
      /^原计划 \d{2}-\d{2} 周. \d{2}:\d{2}，当时 Nocturne 没开，现在补跑。\n汇总提交$/,
    );
    expect(session.state().meta.schedule?.trigger).toBe("catchup");
    await session.close();
  });

  it("任务指令、模型缺省：用默认模型；没有默认模型时历史记 error 且 runNow 抛错", async () => {
    const { runtime, ws } = await setup([]);
    const task = await runtime.saveSchedule({
      name: "无模型",
      prompt: "p",
      workspace: ws,
      schedule: { type: "manual" },
    });
    await expect(runtime.runSchedule({ id: task.id })).rejects.toThrow("no_model");
    const entry = await waitForHistory(runtime, task.id, "error");
    expect(entry.error).toBe("no_model");
  });

  it("工作区不存在：记 error（workspace_missing）", async () => {
    const { runtime } = await setup([]);
    const gone = tmp("nct-sr-gone-");
    const task = await runtime.saveSchedule({
      name: "n",
      prompt: "p",
      workspace: gone,
      model: "fake/fake-1",
      schedule: { type: "manual" },
    });
    rmSync(gone, { recursive: true, force: true });
    await expect(runtime.runSchedule({ id: task.id })).rejects.toThrow("workspace_missing");
  });

  it("保存时拒绝未知模型与非法字段：抛 ScheduleError，带出错的字段名", async () => {
    const { runtime } = await setup([]);
    await expect(
      runtime.saveSchedule({
        name: "n",
        prompt: "p",
        model: "nope/none",
        schedule: { type: "manual" },
      }),
    ).rejects.toMatchObject({ field: "model" });
    await expect(
      runtime.saveSchedule({ name: "", prompt: "p", schedule: { type: "manual" } }),
    ).rejects.toMatchObject({ field: "name" });
    await expect(
      runtime.saveSchedule({
        name: "n",
        prompt: "p",
        schedule: { type: "interval", minutes: 5 },
      }),
    ).rejects.toBeInstanceOf(ScheduleError);
  });

  it("删除：任务和历史消失，已有会话还在；删除不存在的任务不报错", async () => {
    const { runtime, ws } = await setup(writeThenDone("out.txt"));
    const task = await runtime.saveSchedule({
      name: "n",
      prompt: "p",
      workspace: ws,
      model: "fake/fake-1",
      schedule: { type: "manual" },
    });
    await runtime.runSchedule({ id: task.id });
    const entry = await waitForHistory(runtime, task.id, "done");
    await runtime.deleteSchedule({ id: task.id });
    await runtime.deleteSchedule({ id: task.id });
    expect((await runtime.listSchedules()).tasks).toEqual([]);
    expect(await runtime.scheduleHistory({ id: task.id })).toEqual([]);
    expect((await runtime.listSessions()).some((s) => s.id === entry.sessionId)).toBe(true);
  });

  it("schedule.changed：保存与运行状态变化都通知；取消订阅后不再通知", async () => {
    const { runtime, ws } = await setup(writeThenDone("out.txt"));
    const seen: (string | undefined)[] = [];
    const off = runtime.onScheduleChanged((p) => seen.push(p.taskId));
    const task = await runtime.saveSchedule({
      name: "n",
      prompt: "p",
      workspace: ws,
      model: "fake/fake-1",
      schedule: { type: "manual" },
    });
    expect(seen).toContain(task.id);
    await runtime.runSchedule({ id: task.id });
    await waitForHistory(runtime, task.id, "done");
    const count = seen.length;
    expect(count).toBeGreaterThan(2);
    off();
    await runtime.deleteSchedule({ id: task.id });
    expect(seen).toHaveLength(count);
  });

  it("调度器没启用：任务可管理，列表标明 disabled，立即运行被拒", async () => {
    const { runtime, ws } = await setup([], false);
    const task = await runtime.saveSchedule({
      name: "n",
      prompt: "p",
      workspace: ws,
      model: "fake/fake-1",
      schedule: { type: "daily", time: "09:00" },
    });
    const listed = await runtime.listSchedules();
    expect(listed.scheduler).toEqual({ running: false, reason: "disabled" });
    expect(listed.tasks[0]?.nextRunAt).toBeDefined();
    await expect(runtime.runSchedule({ id: task.id })).rejects.toMatchObject({
      field: "scheduler",
    });
  });

  it("启用调度器时拿锁；停止后释放", async () => {
    const { runtime, home } = await setup([]);
    expect((await runtime.listSchedules()).scheduler).toEqual({ running: true });
    expect(existsSync(path.join(home, "schedules", "scheduler.lock"))).toBe(true);
    await runtime.stopScheduler();
    expect(existsSync(path.join(home, "schedules", "scheduler.lock"))).toBe(false);
  });
});
