/**
 * 会话概览的 PR（ADR-0154）在真实 Runtime 里：真实的 shell 工具与会话日志，
 * PATH 最前面是假的 gh，不访问 GitHub。
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../src/config/index.js";
import { createRuntime, type Runtime, type RuntimeSession } from "../src/index.js";
import { createPlatform } from "../src/platform/index.js";
import { FakeProvider, type FakeScript, type ModelRequest } from "../src/provider/index.js";
import { createSessionStore } from "../src/session/index.js";
import { createFakeGh, type FakeGh } from "./fake-gh.js";

const url = (number: number): string => `https://github.com/acme/app/pull/${number}`;
const MERGED = { state: "MERGED", closedAt: "2099-01-01T00:00:00Z" } as const;

let gh: FakeGh;
const roots: string[] = [];
const runtimes: Runtime[] = [];
beforeEach(() => {
  gh = createFakeGh();
  vi.stubEnv("PATH", gh.path);
});
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close().catch(() => undefined);
  vi.unstubAllEnvs();
  gh.dispose();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const say = (text: string): FakeScript => [
  { type: "text_delta", text },
  { type: "finish", reason: "stop" },
];
const call = (id: string, name: string, input: unknown): FakeScript => [
  { type: "tool_call", toolCallId: id, name, input },
  { type: "finish", reason: "tool_calls" },
];
const shell = (command: string): FakeScript => call("shell-1", "shell", { command });
const isChild = (req: ModelRequest): boolean => req.tools.some((tool) => tool.name === "finish");

interface Home {
  root: string;
  ws: string;
  sessionsDir: string;
}

function home(): Home {
  const root = mkdtempSync(path.join(tmpdir(), "nct-pulls-rt-"));
  roots.push(root);
  const ws = path.join(root, "ws");
  const sessionsDir = path.join(root, "home", "sessions");
  mkdirSync(ws);
  mkdirSync(sessionsDir, { recursive: true });
  for (const args of [
    ["init", "-b", "feature"],
    ["remote", "add", "origin", "https://github.com/acme/app.git"],
  ])
    execFileSync("git", args, { cwd: ws, stdio: "ignore" });
  return { root, ws, sessionsDir };
}

async function start(
  scripts: FakeScript[] | ((req: ModelRequest) => FakeScript | Promise<FakeScript>),
  options: { at?: Home; codeMode?: boolean; scheduler?: boolean } = {},
) {
  const at = options.at ?? home();
  const nocturneHome = path.dirname(at.sessionsDir);
  const config = await loadConfig(createPlatform(), { nocturneHome, env: () => undefined });
  if (options.codeMode === true) await config.updateSettings({ "experimental.codeMode": true });
  const queue = Array.isArray(scripts) ? [...scripts] : undefined;
  const provider = new FakeProvider({
    roleHandler: () => say("title"),
    handler: (req) =>
      typeof scripts === "function" ? scripts(req) : (queue?.shift() ?? say("done")),
  });
  const runtime = await createRuntime({
    cwd: at.ws,
    workspaceRoot: at.ws,
    sessionsDir: at.sessionsDir,
    config,
    providers: [provider],
    interactive: true,
    scheduler: options.scheduler ?? false,
  });
  runtimes.push(runtime);
  return {
    ...at,
    at,
    runtime,
    open: () => runtime.createSession({ model: "fake/fake-1", permissionPreset: "bypass" }),
    file: (id: string) => path.join(at.sessionsDir, `${id}.pulls.json`),
  };
}

const saved = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));
const numbers = async (runtime: Runtime, session: RuntimeSession | string, afterTurn = false) =>
  (
    await runtime.sessionPullRequests({
      sessionId: typeof session === "string" ? session : session.id,
      afterTurn,
    })
  ).items.map((item) => item.number);

/** 会话里开出 PR 5，并留在一个没有 PR 的分支上 */
const CREATED = { create: { stdout: `${url(5)}\n` }, pulls: { [url(5)]: { number: 5 } } };

describe("认出会话里新开的 PR", { timeout: 60_000 }, () => {
  it("普通命令：记到会话名下；只运行命令本身，不因此查询", async () => {
    gh.set(CREATED);
    const s = await start([shell("gh pr create --fill")]);
    const session = await s.open();
    await session.submit({ text: "开 PR" });
    await vi.waitFor(() =>
      expect(saved(s.file(session.id))).toEqual({
        pulls: [url(5)],
        removed: [],
        autoArchive: false,
      }),
    );
    expect(gh.calls().map(({ args }) => args)).toEqual([["pr", "create", "--fill"]]);
    expect(await numbers(s.runtime, session)).toEqual([5]);
  });

  it("命令失败但单独打印了已有 PR 的链接：照样记", async () => {
    gh.set({
      create: {
        stderr: `a pull request for branch "feature" into branch "main" already exists:\n${url(5)}\n`,
        code: 1,
      },
    });
    const s = await start([shell("gh pr create")]);
    const session = await s.open();
    await session.submit({ text: "开 PR" });
    await vi.waitFor(() => expect(saved(s.file(session.id))).toMatchObject({ pulls: [url(5)] }));
  });

  it("没有 gh pr create、链接夹在句子里、不是 github.com：都不记", async () => {
    gh.set({
      create: { stdout: `see ${url(6)} for details\nhttps://gitlab.com/acme/app/pull/7\n` },
    });
    const s = await start([shell(`echo ${url(8)}`), say("ok"), shell("gh pr create"), say("ok")]);
    const session = await s.open();
    await session.submit({ text: "一" });
    await session.submit({ text: "二" });
    const outputs = session
      .durableEvents()
      .flatMap((event) => (event.type === "tool.completed" ? [event.payload.modelContent] : []));
    expect(outputs[0]).toContain(url(8));
    expect(outputs[1]).toContain(url(6));
    await s.runtime.close();
    expect(existsSync(s.file(session.id))).toBe(false);
  });

  it("代码模式里嵌套的命令", async () => {
    gh.set(CREATED);
    const s = await start(
      [
        call("code", "execute", {
          code: 'const r = await tools.shell({ command: "gh pr create --fill" }); return r.status;',
        }),
      ],
      { codeMode: true },
    );
    const session = await s.open();
    await session.submit({ text: "开 PR" });
    const nested = session
      .durableEvents()
      .find((event) => event.type === "tool.completed" && event.payload.name === "shell");
    expect(nested?.payload).toMatchObject({ parentCallId: expect.any(String) });
    await vi.waitFor(() => expect(saved(s.file(session.id))).toMatchObject({ pulls: [url(5)] }));
  });

  it("子代理开的 PR 记到最上层会话", async () => {
    gh.set(CREATED);
    const s = await start((req) => {
      const answered = req.messages.some((message) => message.role === "tool");
      if (isChild(req))
        return answered ? call("f", "finish", { result: "ok" }) : shell("gh pr create --fill");
      return answered ? say("done") : call("t", "task", { task: "开 PR" });
    });
    const session = await s.open();
    await session.submit({ text: "派给子代理" });
    await vi.waitFor(() => expect(saved(s.file(session.id))).toMatchObject({ pulls: [url(5)] }));
    expect(readdirSync(s.sessionsDir).filter((name) => name.endsWith(".pulls.json"))).toEqual([
      `${session.id}.pulls.json`,
    ]);
  });

  it("回退与重发后仍在，重启后仍在，分叉不带过去；日志不增加内容", async () => {
    gh.set(CREATED);
    const s = await start([shell("gh pr create"), say("ok"), say("重发")]);
    const session = await s.open();
    await session.submit({ text: "开 PR" });
    await vi.waitFor(() => expect(existsSync(s.file(session.id))).toBe(true));
    const fork = await s.runtime.forkSession(session.id);
    const first = session.durableEvents().find((event) => event.type === "message.user");
    await session.rewind(first?.seq ?? 0, "conversation");
    expect(await numbers(s.runtime, session)).toEqual([5]);
    await session.submit({ text: "改一下再发" });
    expect(await numbers(s.runtime, session)).toEqual([5]);
    expect(await numbers(s.runtime, fork)).toEqual([]);
    expect(existsSync(s.file(fork))).toBe(false);
    const log = path.join(s.sessionsDir, `${session.id}.jsonl`);
    const before = readFileSync(log, "utf8");
    await s.runtime.setSessionPullRequestAutoArchive({ sessionId: session.id, enabled: true });
    expect(readFileSync(log, "utf8")).toBe(before);
    await session.close();
    await s.runtime.close();
    const next = await start([], { at: s.at });
    // 没打开的会话（只读观察）同样能查
    expect(await numbers(next.runtime, session.id)).toEqual([5]);
    await next.runtime.removeSessionPullRequest({ sessionId: session.id, url: url(5) });
    expect(await numbers(next.runtime, session.id)).toEqual([]);
  });
});

describe("当前分支与自动归档", { timeout: 60_000 }, () => {
  it("在会话目录里查当前分支；看一眼不写，结束一轮才写，切换分支后仍显示", async () => {
    gh.set({
      branches: { feature: url(3) },
      pulls: { [url(3)]: { number: 3, checks: "SUCCESS" } },
    });
    const s = await start([]);
    const session = await s.open();
    const other = await s.open();
    await session.submit({ text: "一" });
    expect(await s.runtime.sessionPullRequests({ sessionId: session.id })).toEqual({
      items: [{ url: url(3), number: 3, title: "PR 3", state: "open", checks: "passed" }],
      autoArchive: false,
    });
    expect(existsSync(s.file(session.id))).toBe(false);
    expect(gh.calls("view")[0]).toMatchObject({
      args: ["pr", "view", "--json", "url,state,closedAt"],
      prompt: "1",
    });
    expect(path.basename(gh.calls("view")[0]?.cwd ?? "")).toBe("ws");
    await numbers(s.runtime, session, true);
    expect(saved(s.file(session.id))).toMatchObject({ pulls: [url(3)] });
    execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/other"], { cwd: s.ws });
    expect(await numbers(s.runtime, session)).toEqual([3]);
    expect(await numbers(s.runtime, other)).toEqual([]);
  });

  it("合并后归档并通知列表；开关关掉，继续发消息不会再被归档", async () => {
    gh.set(CREATED);
    const s = await start([shell("gh pr create")]);
    const session = await s.open();
    await session.submit({ text: "开 PR" });
    await numbers(s.runtime, session);
    await s.runtime.setSessionPullRequestAutoArchive({ sessionId: session.id, enabled: true });
    const changed = vi.fn();
    s.runtime.onSessionsChanged(changed);
    gh.set({ pulls: { [url(5)]: { number: 5, ...MERGED } } });
    expect(await s.runtime.sessionPullRequests({ sessionId: session.id })).toMatchObject({
      items: [{ number: 5, state: "merged" }],
      autoArchive: false,
    });
    expect(changed).toHaveBeenCalled();
    expect(await s.runtime.listSessions()).toEqual([]);
    // 正在查看的会话保持打开
    await session.submit({ text: "继续" });
    await numbers(s.runtime, session, true);
    expect((await s.runtime.listSessions()).map((item) => item.id)).toEqual([session.id]);
  });

  it("会话正在运行时不归档、开关保留，结束后再归档", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    gh.set({ pulls: { [url(5)]: { number: 5, ...MERGED } } });
    const s = await start(async () => {
      started = true;
      await gate;
      return say("done");
    });
    const session = await s.open();
    writeFileSync(s.file(session.id), JSON.stringify({ pulls: [url(5)], autoArchive: true }));
    const turn = session.submit({ text: "运行中" });
    await vi.waitFor(() => expect(started).toBe(true));
    expect(await s.runtime.sessionPullRequests({ sessionId: session.id })).toMatchObject({
      autoArchive: true,
    });
    release();
    await turn;
    expect(await s.runtime.sessionPullRequests({ sessionId: session.id })).toMatchObject({
      autoArchive: false,
    });
    expect(await s.runtime.listSessions()).toEqual([]);
  });

  it("手动归档时关掉开关", async () => {
    gh.set(CREATED);
    const s = await start([shell("gh pr create")]);
    const session = await s.open();
    await session.submit({ text: "开 PR" });
    await numbers(s.runtime, session);
    await s.runtime.setSessionPullRequestAutoArchive({ sessionId: session.id, enabled: true });
    await s.runtime.archiveSession(session.id);
    expect(saved(s.file(session.id))).toMatchObject({ autoArchive: false });
  });

  it("重启后补查没打开的会话；不持有定时任务的进程不查", async () => {
    gh.set({ pulls: { [url(5)]: { number: 5 } } });
    const s = await start([say("ok")]);
    const session = await s.open();
    await session.submit({ text: "一" });
    await session.close();
    await s.runtime.close();
    writeFileSync(s.file(session.id), JSON.stringify({ pulls: [url(5)], autoArchive: true }));

    const owner = await start([], { at: s.at, scheduler: true });
    await vi.waitFor(() => expect(gh.calls("graphql")).toHaveLength(1), { timeout: 10_000 });
    expect((await owner.runtime.listSchedules()).scheduler.running).toBe(true);
    gh.set({ pulls: { [url(5)]: { number: 5, ...MERGED } } });
    const second = await start([], { at: s.at, scheduler: true });
    expect((await second.runtime.listSchedules()).scheduler.running).toBe(false);
    await start([], { at: s.at });
    // 等各实例已启动的检查全部结算，再断言没有别的查询。
    for (const runtime of runtimes.splice(0)) await runtime.close();
    expect(gh.calls("graphql")).toHaveLength(1);

    const again = await start([], { at: s.at, scheduler: true });
    await vi.waitFor(async () => expect(await again.runtime.listSessions()).toEqual([]), {
      timeout: 10_000,
    });
    expect(await again.runtime.listSessions({ includeArchived: true })).toHaveLength(1);
    expect(gh.calls("view")).toEqual([]);
  });

  it("关闭 Runtime 时结束正在运行的 gh，不等超时", async () => {
    gh.set({ graphql: { hang: true } });
    const s = await start([]);
    const session = await s.open();
    writeFileSync(s.file(session.id), JSON.stringify({ pulls: [url(5)] }));
    const query = s.runtime.sessionPullRequests({ sessionId: session.id });
    await vi.waitFor(() => expect(gh.calls("graphql")).toHaveLength(1), { timeout: 10_000 });
    const began = Date.now();
    await s.runtime.close();
    expect(Date.now() - began).toBeLessThan(10_000);
    expect((await query).items).toEqual([]);
    const pid = gh.calls("graphql")[0]?.pid ?? 0;
    // POSIX 的 kill() 发出信号即返回，系统回收进程还要几毫秒
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), {
      timeout: 1_000,
      interval: 20,
    });
  });

  it("gh 卡住时会话照常发送", async () => {
    gh.set({ view: { hang: true } });
    const s = await start([say("ok")]);
    const session = await s.open();
    const query = s.runtime.sessionPullRequests({ sessionId: session.id });
    await vi.waitFor(() => expect(gh.calls("view")).toHaveLength(1), { timeout: 10_000 });
    expect(await session.submit({ text: "一" })).toBe("done");
    await s.runtime.close();
    await query;
  });

  it("不存在或不合法的会话 id 报错，不运行 gh", async () => {
    const s = await start([]);
    for (const sessionId of ["missing", "../x", "a/b"]) {
      await expect(
        Promise.resolve().then(() => s.runtime.sessionPullRequests({ sessionId })),
      ).rejects.toThrow();
      await expect(
        s.runtime.setSessionPullRequestAutoArchive({ sessionId, enabled: true }),
      ).rejects.toThrow();
      await expect(
        s.runtime.removeSessionPullRequest({ sessionId, url: url(1) }),
      ).rejects.toThrow();
    }
    expect(gh.calls()).toEqual([]);
    expect(readdirSync(s.sessionsDir).filter((name) => name.includes("pulls"))).toEqual([]);
  });

  it("新建会话失败被丢弃时一并删除旁路文件", async () => {
    const { sessionsDir, ws } = home();
    const store = createSessionStore({ platform: createPlatform(), sessionsDir });
    await expect(
      store.createAndOpen(
        {
          cwd: ws,
          workspaceRoot: ws,
          model: { provider: "fake", model: "fake-1" },
          permissionPreset: "default",
          nocturneVersion: "0.0.0-test",
        },
        (session) => {
          writeFileSync(path.join(sessionsDir, `${session.id}.pulls.json`), "{}");
          return Promise.reject(new Error("打开失败"));
        },
      ),
    ).rejects.toThrow("打开失败");
    expect(readdirSync(sessionsDir)).toEqual([]);
  });
});
