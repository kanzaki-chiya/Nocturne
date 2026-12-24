import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  createPlatform,
  createRuntime,
  FakeProvider,
  loadConfig,
  type Runtime,
} from "../src/index.js";
import { createSessionStore } from "../src/session/index.js";

const homes: string[] = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const runtime of runtimes.splice(0)) await runtime.close();
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const endpoint = { type: "openai-compatible" as const, baseURL: "https://fake.invalid/v1" };
async function setup(scheduler = false) {
  const home = mkdtempSync(path.join(tmpdir(), "nct-create-"));
  homes.push(home);
  vi.stubEnv("NOCTURNE_HOME", home);
  const cwd = path.join(home, "repo");
  mkdirSync(cwd);
  const sessionsDir = path.join(home, "sessions");
  const files = () => readdirSync(sessionsDir, { recursive: true, encoding: "utf8" }).sort();
  writeFileSync(path.join(home, "settings.json"), JSON.stringify({ disabledModels: ["fake/off"] }));
  const config = await loadConfig(createPlatform(), { nocturneHome: home, env: () => undefined });
  const calls: { name: string; input: object }[] = [];
  const provider = new FakeProvider({
    handler: () => {
      const call = calls.shift();
      return call
        ? [
            { type: "tool_call", toolCallId: call.name, ...call },
            { type: "finish", reason: "tool_calls" },
          ]
        : [
            { type: "text_delta", text: "ok" },
            { type: "finish", reason: "stop" },
          ];
    },
  });
  const runtime = await createRuntime({
    cwd,
    sessionsDir,
    config,
    scheduler,
    providers: [provider],
    providerConfigs: [{ ...endpoint, id: "test", models: { bad: { endpoints: ["/unknown"] } } }],
  });
  runtimes.push(runtime);
  return { home, cwd, sessionsDir, files, runtime, calls, config, provider };
}

it.each([
  ["missing/x", "未配置的 Provider: missing"],
  ["fake/off", "模型 fake/off 已停用（可在 设置 › 服务商 或 /provider 重新启用）"],
  [
    "test/bad",
    "该模型没有可用的服务协议：上游只声明了 /unknown 接口，Nocturne 暂不支持；如确认该模型可用 Chat Completions、Messages 或 Responses，可在「编辑模型」或 /provider model 指定协议",
  ],
])("session_start 拒绝 %s，目录和 session_list 只保留发起方", async (model, message) => {
  const { cwd, runtime, calls, files } = await setup();
  const source = await runtime.createSession({ model: "fake/fake-1", permissionPreset: "bypass" });
  await runtime.renameSession(source.id, "发起方");
  await source.submit({ text: "准备" });
  const before = files();
  calls.push(
    { name: "session_start", input: { cwd, prompt: "任务", model } },
    { name: "session_list", input: {} },
  );
  await source.submit({ text: "派发后列出会话" });
  const results = source.durableEvents().filter((event) => event.type === "tool.completed");
  expect(results[0]?.payload).toMatchObject({
    name: "session_start",
    status: "error",
    error: { code: "invalid_model", message },
  });
  expect.soft(files()).toEqual(before);
  expect(results[1]?.payload).toMatchObject({
    name: "session_list",
    status: "ok",
    output: [{ sessionId: source.id }],
  });
});

function repository(cwd: string) {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-q", "-b", "main");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "base",
  );
  return git;
}

it("模型错误发生在创建分支和工作树之前", async () => {
  const { runtime, cwd, files } = await setup();
  const git = repository(cwd);
  const before = files();
  const trees = git("worktree", "list", "--porcelain");
  await expect(
    runtime.createSession({ model: "missing/x", branch: { name: "topic", create: true } }),
  ).rejects.toMatchObject({ code: "invalid_model", message: "未配置的 Provider: missing" });
  expect.soft(git("branch", "--list", "topic")).toBe("");
  expect.soft(git("worktree", "list", "--porcelain")).toBe(trees);
  expect(files()).toEqual(before);
});

it("装配失败只回滚新日志、锁和旁路文件，保留已登记的工作树", async () => {
  const { runtime, config, cwd, sessionsDir, files } = await setup();
  const git = repository(cwd);
  const existing = await runtime.createSession({ model: "fake/fake-1" });
  await runtime.renameSession(existing.id, "保留");
  const snapshot = () =>
    files()
      .filter((f) => f.startsWith(existing.id))
      .map((f) => [f, readFileSync(path.join(sessionsDir, f), "utf8")]);
  const before = snapshot();
  const failure = new Error("装配失败");
  let id = "";
  vi.spyOn(config, "skillConfig").mockImplementationOnce(() => {
    const log = files().find((f) => f.endsWith(".jsonl") && !f.startsWith(existing.id));
    if (!log) throw new Error("新日志尚未写入");
    id = log.slice(0, -6);
    expect(readFileSync(path.join(sessionsDir, log), "utf8")).toContain("session.created");
    expect(files()).toContain(`${id}.lock`);
    for (const suffix of ["title", "external-title", "activity", "archive"]) {
      writeFileSync(path.join(sessionsDir, `${id}.${suffix}.json`), "{}");
    }
    throw failure;
  });
  await expect(
    runtime.createSession({ model: "fake/fake-1", branch: { name: "kept", create: true } }),
  ).rejects.toBe(failure);
  expect(snapshot()).toEqual(before);
  expect.soft(files().filter((f) => f.startsWith(id))).toEqual([]);
  expect(git("worktree", "list", "--porcelain")).toContain("branch refs/heads/kept");
  expect((await runtime.describeManagedWorktrees()).worktrees).toMatchObject([
    { branch: "kept", sourceSessionId: id, sourceExists: false, sourceTitle: id, state: "merged" },
  ]);
});

it("仅目标项目声明的服务商可用，且创建仍允许清单外的模型", async () => {
  const { runtime, home, config } = await setup();
  const target = path.join(home, "other");
  mkdirSync(path.join(target, ".nocturne"), { recursive: true });
  writeFileSync(
    path.join(target, ".nocturne", "config.json"),
    JSON.stringify({ providers: [{ ...endpoint, id: "local", models: { only: {} } }] }),
  );
  await config.setWorkspaceTrusted(target, true);
  for (const model of ["only", "unlisted"]) {
    const session = await runtime.createSession({ cwd: target, model: `local/${model}` });
    expect(session.state().config.model).toEqual({ provider: "local", model });
    await session.close();
  }
});

it("执行前服务商被停用，定时历史仍记录 invalid_model", async () => {
  const { runtime, cwd, files } = await setup(true);
  const task = await runtime.saveSchedule({
    name: "手动",
    prompt: "任务",
    workspace: cwd,
    model: "fake/fake-1",
    schedule: { type: "manual" },
  });
  await runtime.setProviderEnabled({ provider: "fake", enabled: false });
  const before = files();
  await expect(runtime.runSchedule({ id: task.id })).rejects.toThrow("invalid_model");
  await vi.waitFor(async () =>
    expect(await runtime.scheduleHistory({ id: task.id })).toMatchObject([
      { result: "error", error: "invalid_model" },
    ]),
  );
  expect(files()).toEqual(before);
});

it("助理首段模型错误后换模型重试，只有第一段且只开场一次", async () => {
  const { runtime, files, provider } = await setup(true);
  const before = files();
  await expect(runtime.createAssistant({ model: "missing/x" })).rejects.toMatchObject({
    code: "invalid_model",
  });
  expect.soft(files()).toEqual(before);
  const assistant = await runtime.createAssistant({ model: "fake/fake-1" });
  const session = runtime.currentAssistantSession();
  await vi.waitFor(() => {
    expect(provider.requests).toHaveLength(1);
    expect(session?.isIdle()).toBe(true);
  });
  expect(await runtime.listAssistantParts(assistant.id)).toMatchObject([
    { part: 1, sessionId: session?.id },
  ]);
  expect(session?.durableEvents().filter((e) => e.type === "message.user")).toMatchObject([
    { payload: { opening: true } },
  ]);
  expect(await runtime.listSessions()).toMatchObject([{ id: session?.id }]);
});

it("独立审查拒绝未配置的服务商时不留标题和日志", async () => {
  const { runtime, files } = await setup();
  const before = files();
  await expect(
    runtime.startReview({ presentation: "separate", prompt: "检查", model: "missing/x" }),
  ).rejects.toMatchObject({ code: "invalid_model", message: "未配置的 Provider: missing" });
  expect(files()).toEqual(before);
});

it("组曲线程选了仅指挥工作区可用的模型，失败不留子日志", async () => {
  const { runtime, config, cwd, home, calls, files } = await setup();
  const primary = path.join(home, "primary");
  mkdirSync(path.join(primary, ".nocturne"), { recursive: true });
  writeFileSync(
    path.join(primary, ".nocturne", "config.json"),
    JSON.stringify({ providers: [{ ...endpoint, id: "local", models: { only: {} } }] }),
  );
  await config.setWorkspaceTrusted(primary, true);
  const suite = await runtime.createSuite({
    name: "跨项目",
    workspaces: [primary, cwd],
    model: "fake/fake-1",
    permissionPreset: "bypass",
  });
  const coord = await runtime.openSuite(suite.id);
  calls.push({
    name: "thread_start",
    input: {
      title: "检查",
      task: "检查",
      workspace: suite.workspaces[1],
      model: "local/only",
      isolated: false,
    },
  });
  await coord.submit({ text: "开线程" });
  const result = coord.durableEvents().find((event) => event.type === "tool.completed");
  expect(result?.payload).toMatchObject({
    name: "thread_start",
    status: "error",
    error: { code: "suite_error", message: expect.stringContaining("未配置的 Provider: local") },
  });
  expect(files().filter((f) => f.endsWith(".jsonl"))).toEqual([`${coord.id}.jsonl`]);
});

it("组曲记录保存失败不留指挥会话", async () => {
  const { runtime, home, cwd, files } = await setup();
  const before = files();
  writeFileSync(path.join(home, "suites"), "占用目录位置");
  await expect(
    runtime.createSuite({ name: "组曲", workspaces: [cwd], model: "fake/fake-1" }),
  ).rejects.toThrow();
  expect(files()).toEqual(before);
});

it("显式 ID 冲突不能覆盖或清理已有日志", async () => {
  const { runtime, cwd, sessionsDir, files } = await setup();
  const existing = await runtime.createSession({ model: "fake/fake-1" });
  await existing.close();
  const log = path.join(sessionsDir, `${existing.id}.jsonl`);
  const before = readFileSync(log, "utf8");
  const store = createSessionStore({ platform: createPlatform(), sessionsDir });
  await expect(
    store.create({
      id: existing.id,
      cwd,
      workspaceRoot: cwd,
      model: { provider: "other", model: "x" },
      permissionPreset: "default",
      nocturneVersion: "test",
    }),
  ).rejects.toMatchObject({ code: "EEXIST" });
  expect(readFileSync(log, "utf8")).toBe(before);
  expect(files()).not.toContain(`${existing.id}.lock`);
});
