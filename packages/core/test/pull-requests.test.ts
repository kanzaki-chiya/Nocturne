/**
 * 会话概览的 PR（ADR-0154）：链接与命令识别、gh 查询、旁路文件、查询与自动归档的规则。
 * 只用假的 gh 与假的客户端，不访问 GitHub。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPlatform, isGitHubRemote } from "../src/platform/index.js";
import type { DurableEvent } from "../src/protocol/index.js";
import {
  createGitHubClient,
  GitHubCliError,
  type BranchPullRequest,
  type PullRequestStatus,
} from "../src/pull-requests/github.js";
import {
  createsPullRequest,
  parsePullRequestUrl,
  pullRequestLines,
  type PullRequestLink,
} from "../src/pull-requests/links.js";
import {
  createPullRequestService,
  type PullRequestServiceOptions,
} from "../src/pull-requests/service.js";
import { createPullRequestStore } from "../src/pull-requests/store.js";
import { createFakeGh, type FakeGh } from "./fake-gh.js";

const url = (number: number, repo = "acme/app"): string =>
  `https://github.com/${repo}/pull/${number}`;
function link(value: string): PullRequestLink {
  const parsed = parsePullRequestUrl(value);
  if (parsed === undefined) throw new Error(`不是 PR 链接：${value}`);
  return parsed;
}

const roots: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
function tmp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "nct-pulls-"));
  roots.push(dir);
  return dir;
}

/** 会进命令行、查询文字或终端的危险写法 */
const HOSTILE = [
  `${url(1)}"`,
  `${url(1)}'`,
  `${url(1)}\n`,
  `${url(1)}\r\nrm`,
  `${url(1)}&calc`,
  `${url(1)}|calc`,
  `${url(1)}?x=$(whoami)`,
  "https://github.com/acme/$(whoami)/pull/1",
  "https://github.com/acme/app`id`/pull/1",
  "https://github.com/acme/app%20/pull/1",
  `${url(1)}\u0000`,
  `${url(1)}\u001b[31m`,
];

describe("PR 链接", () => {
  it.each([
    url(1),
    "https://github.com/a/b.c_d-e/pull/1234567890",
    "https://github.com/Some-Org/Repo/pull/42",
  ])("认 %s", (value) => {
    expect(parsePullRequestUrl(value)?.url).toBe(value);
  });

  it.each([
    ...HOSTILE,
    "http://github.com/acme/app/pull/1",
    "https://github.example.com/acme/app/pull/1",
    "https://github.com.evil.test/acme/app/pull/1",
    "https://user@github.com/acme/app/pull/1",
    "https://gitlab.com/acme/app/pull/1",
    "https://github.com/acme/app/issues/1",
    "https://github.com/acme/app",
    `${url(1)}/files`,
    "https://github.com/acme/app/pull/0",
    "https://github.com/acme/app/pull/abc",
    "",
    undefined,
    1,
  ])("不认 %j", (value) => {
    expect(parsePullRequestUrl(value)).toBeUndefined();
  });

  it("所有者与仓库名不分大小写时算同一个", () => {
    expect(link("https://github.com/Acme/App/pull/1").key).toBe(link(url(1)).key);
  });

  it("只取单独成行的链接，去重并保持顺序", () => {
    const output = [
      "Creating pull request for feature into main in acme/app",
      "",
      url(7),
      `see ${url(8)} for details`,
      `  ${url(9)}  `,
      url(7),
      "https://gitlab.com/acme/app/pull/10",
      "https://github.com/acme/app/issues/11",
    ].join("\r\n");
    expect(pullRequestLines(output).map((item) => item.url)).toEqual([url(7), url(9)]);
  });
});

describe("gh pr create 命令", () => {
  it.each([
    "gh pr create",
    "gh pr create --fill --draft",
    "gh pr new -t x",
    "git push && gh pr create --fill",
    "cd app; gh pr create",
    "(gh pr create)",
    "URL=$(gh pr create --fill)",
    "gh.exe pr create",
    '& "C:\\Program Files\\GitHub CLI\\gh.exe" pr create',
    "/usr/local/bin/gh pr create",
    "gh -R acme/app pr create",
    "gh pr -R acme/app create",
    "gh pr --repo=acme/app create",
    "gh pr \\\n  create --fill",
    "GH_TOKEN=x gh pr create",
    "gh pr create; echo done",
  ])("认 %s", (command) => {
    expect(createsPullRequest(command)).toBe(true);
  });

  it.each([
    "gh pr view",
    "gh pr list",
    "gh issue create",
    "gh pr create-something",
    "gh repo create",
    "echo https://github.com/acme/app/pull/1",
    "sigh pr create",
    "git commit -m create",
    "",
  ])("不认 %s", (command) => {
    expect(createsPullRequest(command)).toBe(false);
  });
});

describe("GitHub 远程", () => {
  it.each([
    "https://github.com/acme/app.git",
    "https://user@github.com/acme/app",
    "git@github.com:acme/app.git",
    "ssh://git@github.com/acme/app.git",
    "ssh://git@ssh.github.com:443/acme/app.git",
  ])("认 %s", (remote) => {
    expect(isGitHubRemote(remote)).toBe(true);
  });
  it.each([
    "https://gitlab.com/acme/app.git",
    "git@github.example.com:acme/app.git",
    "https://github.com.evil.test/acme/app",
    "https://example.com/github.com/app",
    "/srv/github.com/app",
    "",
  ])("不认 %s", (remote) => {
    expect(isGitHubRemote(remote)).toBe(false);
  });
});

describe("gh 查询", { timeout: 30_000 }, () => {
  let gh: FakeGh;
  beforeEach(() => {
    gh = createFakeGh();
    cleanups.push(() => {
      gh.dispose();
    });
    vi.stubEnv("PATH", gh.path);
  });
  const signal = new AbortController().signal;
  const client = (timeoutMs?: number) => createGitHubClient(createPlatform(), { timeoutMs });

  it("一次请求查多个，按 GitHub 的状态归一", async () => {
    gh.set({
      pulls: {
        [url(1)]: { number: 1, title: "草稿", isDraft: true, checks: "EXPECTED" },
        [url(2)]: { number: 2, checks: "PENDING" },
        [url(3)]: { number: 3, checks: "SUCCESS" },
        [url(4)]: { number: 4, checks: "FAILURE" },
        [url(5)]: { number: 5, checks: "ERROR" },
        [url(6)]: { number: 6 },
        [url(7)]: {
          number: 7,
          state: "MERGED",
          closedAt: "2026-12-01T00:00:00Z",
          checks: "SUCCESS",
        },
        [url(8)]: {
          number: 8,
          state: "CLOSED",
          closedAt: "2026-12-01T00:00:00Z",
          checks: "FAILURE",
        },
        [url(9)]: "other",
      },
    });
    const links = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => link(url(n)));
    const found = await client().statuses(links, signal);
    expect(
      links.map(({ key }) => {
        const status = found.get(key);
        return status && [status.number, status.state, status.checks];
      }),
    ).toEqual([
      [1, "draft", "pending"],
      [2, "open", "pending"],
      [3, "open", "passed"],
      [4, "open", "failed"],
      [5, "open", "failed"],
      [6, "open", undefined],
      [7, "merged", undefined],
      [8, "closed", undefined],
      undefined,
      undefined,
    ]);
    expect(found.get(link(url(1)).key)?.title).toBe("草稿");
    const calls = gh.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      args: ["api", "graphql", "--hostname", "github.com", "--input", "-"],
      prompt: "1",
    });
    // 链接只出现在变量里
    const body = JSON.parse(calls[0]?.stdin ?? "") as { query: string; variables: object };
    expect(body.query).not.toContain("acme");
    expect(Object.values(body.variables)).toEqual(links.map((item) => item.url));
  });

  it("没有链接时不运行 gh", async () => {
    expect((await client().statuses([], signal)).size).toBe(0);
    expect(gh.calls()).toEqual([]);
  });

  it("部分 PR 无权访问、退出码非零时照用其余数据", async () => {
    gh.set({
      pulls: { [url(1)]: { number: 1 }, [url(2)]: { number: 2 } },
      denied: [url(2)],
    });
    const found = await client().statuses([link(url(1)), link(url(2))], signal);
    expect([...found.keys()]).toEqual([link(url(1)).key]);
  });

  it.each([
    [
      "没登录",
      { stderr: "To get started with GitHub CLI, please run: gh auth login", code: 4 },
      "exit",
    ],
    ["输出不是 JSON", { stdout: "<html>", code: 0 }, "invalid_output"],
    ["没有 data", { stdout: '{"message":"Bad credentials"}', code: 1 }, "exit"],
    ["data 为 null", { stdout: '{"data":null}', code: 0 }, "invalid_output"],
  ] as const)("%s：抛出原因，不带命令输出", async (_name, reply, reason) => {
    gh.set({ graphql: reply });
    const error = await client()
      .statuses([link(url(1))], signal)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubCliError);
    expect(error).toMatchObject({ reason, message: `gh ${reason}` });
  });

  it("超时与取消都结束子进程", async () => {
    gh.set({ graphql: { hang: true } });
    await expect(client(1500).statuses([link(url(1))], signal)).rejects.toMatchObject({
      reason: "timeout",
    });
    const abort = new AbortController();
    const pending = client().statuses([link(url(1))], abort.signal);
    const rejected = expect(pending).rejects.toMatchObject({ reason: "cancelled" });
    await vi.waitFor(() => expect(gh.calls()).toHaveLength(2), { timeout: 10_000 });
    abort.abort();
    await rejected;
    // POSIX 的 kill() 发出信号即返回，系统回收进程还要几毫秒
    await vi.waitFor(
      () => {
        for (const { pid } of gh.calls()) expect(() => process.kill(pid, 0)).toThrow();
      },
      { timeout: 1_000, interval: 20 },
    );
  });

  it("没装 gh", async () => {
    vi.stubEnv("PATH", tmp());
    await expect(client().statuses([link(url(1))], signal)).rejects.toMatchObject({
      reason: "unavailable",
    });
  });

  it("当前分支：有 PR、没有 PR、不在仓库、其他主机", async () => {
    const cwd = tmp();
    gh.set({
      view: {
        stdout: JSON.stringify({ url: url(3), state: "MERGED", closedAt: "2026-12-01T00:00:00Z" }),
      },
    });
    expect(await client().branch(cwd, signal)).toEqual({
      link: link(url(3)),
      open: false,
      closedAt: "2026-12-01T00:00:00Z",
    });
    gh.set({ view: { stderr: 'no pull requests found for branch "x"\n', code: 1 } });
    expect(await client().branch(cwd, signal)).toBeUndefined();
    gh.set({ view: { stdout: '{"url":"https://ghe.example.com/a/b/pull/1","state":"OPEN"}' } });
    expect(await client().branch(cwd, signal)).toBeUndefined();
    gh.set({ view: { stderr: "failed to run git: fatal: not a git repository", code: 1 } });
    await expect(client().branch(cwd, signal)).rejects.toMatchObject({ reason: "exit" });
  });
});

describe("旁路文件", () => {
  function open(onProblem?: (id: string, problem: string) => void) {
    const dir = tmp();
    return {
      dir,
      file: path.join(dir, "s1.pulls.json"),
      store: createPullRequestStore({ platform: createPlatform(), sessionsDir: dir, onProblem }),
    };
  }

  it("没有内容时不建文件，变空后删掉", async () => {
    const { dir, file, store } = open();
    await store.update("s1", (record) => ({ ...record, autoArchive: false }));
    expect(readdirSync(dir)).toEqual([]);
    await store.update("s1", (record) => ({ ...record, autoArchive: true }));
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      pulls: [],
      removed: [],
      autoArchive: true,
    });
    await store.update("s1", (record) => ({ ...record, autoArchive: false }));
    expect(readdirSync(dir)).toEqual([]);
  });

  it("只读观察者与会话所属进程同时写入，保留两边的修改", async () => {
    const { dir, store } = open();
    const observer = createPullRequestStore({ platform: createPlatform(), sessionsDir: dir });
    await Promise.all([
      store.update("s1", (record) => ({ ...record, pulls: [link(url(1))] })),
      observer.update("s1", (record) => ({ ...record, removed: [link(url(2))] })),
    ]);
    expect(await observer.read("s1")).toEqual({
      pulls: [link(url(1))],
      removed: [link(url(2))],
      autoArchive: false,
    });
    expect(readdirSync(dir)).toEqual(["s1.pulls.json"]);
  });

  it("同时写入依次生效，不留临时文件", async () => {
    const { dir, store } = open();
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        store.update("s1", (record) => ({
          ...record,
          pulls: [...record.pulls, link(url(index + 1))],
        })),
      ),
    );
    expect((await store.read("s1")).pulls).toHaveLength(20);
    expect(readdirSync(dir)).toEqual(["s1.pulls.json"]);
  });

  it.each(["{", "[]", "null", '{"pulls":"x"}', '{"pulls":[],"autoArchive":"yes"}'])(
    "损坏的 %s 当作没有记录并写诊断，之后可以正常写",
    async (content) => {
      const problems: string[] = [];
      const { file, store } = open((id, problem) => problems.push(`${id} ${problem}`));
      writeFileSync(file, content);
      expect(await store.read("s1")).toEqual({ pulls: [], removed: [], autoArchive: false });
      expect(problems).toEqual(["s1 invalid_sidecar"]);
      await store.update("s1", (record) => ({ ...record, pulls: [link(url(1))] }));
      expect((await store.read("s1")).pulls).toEqual([link(url(1))]);
    },
  );

  it("文件里的非法链接被丢弃，其余保留", async () => {
    const { file, store } = open();
    writeFileSync(
      file,
      JSON.stringify({ pulls: [...HOSTILE, url(2)], removed: [3], autoArchive: true }),
    );
    expect(await store.read("s1")).toEqual({
      pulls: [link(url(2))],
      removed: [],
      autoArchive: true,
    });
  });

  it.each(["../x", "a/b", "a\\b", "", ".."])("非法会话 id %j 被拒绝，不碰文件", async (id) => {
    const { dir, store } = open();
    await expect(store.read(id)).rejects.toThrow();
    await expect(
      store.update(id, (record) => ({ ...record, autoArchive: true })),
    ).rejects.toThrow();
    await expect(store.delete(id)).rejects.toThrow();
    expect(readdirSync(dir)).toEqual([]);
    expect(existsSync(path.join(dir, "..", "x.pulls.json"))).toBe(false);
  });
});

describe("查询与自动归档", { timeout: 30_000 }, () => {
  const CREATED = "2026-12-20T00:00:00.000Z";
  const BEFORE = "2026-12-19T00:00:00Z";
  const AFTER = "2026-12-21T00:00:00Z";

  function git(cwd: string, ...args: string[]): void {
    execFileSync("git", args, { cwd, stdio: "ignore" });
  }

  function repo(remote = "https://github.com/acme/app.git"): string {
    const dir = tmp();
    git(dir, "init", "-b", "feature");
    git(dir, "remote", "add", "origin", remote);
    return dir;
  }

  type State = PullRequestStatus["state"];

  function setup(overrides: Partial<PullRequestServiceOptions> = {}) {
    const sessionsDir = tmp();
    const sessions = new Map<string, { events: DurableEvent[]; cwd: string }>();
    const pulls = new Map<string, { state: State; closedAt?: string }>();
    const branch: { current?: BranchPullRequest | undefined } = {};
    const archived = new Map<string, string>();
    const calls = { branch: 0, statuses: [] as string[][] };
    let failing = false;
    let beat: (() => void) | undefined;
    const records: { kind: string; data: Record<string, unknown> }[] = [];
    const archive = vi.fn(async (id: string) => {
      archived.set(id, new Date().toISOString());
      await service.archived(id);
    });
    const service = createPullRequestService({
      platform: createPlatform(),
      sessionsDir,
      assistantWorkspace: sessionsDir,
      openSession: (id) => sessions.get(id),
      archivedAt: (id) => Promise.resolve(archived.get(id)),
      archive,
      isBusyError: (error) => error instanceof Error && error.message === "busy",
      enabled: () => true,
      record: (kind, data) => records.push({ kind, data }),
      setInterval: (fn) => {
        beat = fn;
        return () => {
          beat = undefined;
        };
      },
      client: {
        branch: () => {
          calls.branch += 1;
          return failing
            ? Promise.reject(new GitHubCliError("timeout"))
            : Promise.resolve(branch.current);
        },
        statuses: (links) => {
          calls.statuses.push(links.map((item) => item.url));
          if (failing) return Promise.reject(new GitHubCliError("timeout"));
          return Promise.resolve(
            new Map(
              links.flatMap((item) => {
                const pull = pulls.get(item.url);
                if (pull === undefined) return [];
                const number = Number(item.url.split("/").at(-1));
                return [[item.key, { link: item, number, title: `PR ${number}`, ...pull }]];
              }),
            ),
          );
        },
      },
      ...overrides,
    });
    cleanups.push(() => service.close());
    const file = (id: string): string => path.join(sessionsDir, `${id}.pulls.json`);
    return {
      service,
      sessionsDir,
      sessions,
      archived,
      archive,
      records,
      calls,
      file,
      add(id: string, cwd: string, extra: Record<string, unknown> = {}) {
        sessions.set(id, {
          cwd,
          events: [
            {
              type: "session.created",
              time: CREATED,
              payload: { cwd, ...extra },
            } as unknown as DurableEvent,
          ],
        });
      },
      pull(number: number, state: State, closedAt?: string) {
        pulls.set(url(number), { state, ...(closedAt !== undefined ? { closedAt } : {}) });
      },
      forget(number: number) {
        pulls.delete(url(number));
      },
      onBranch(number: number | undefined, open = true, closedAt?: string) {
        branch.current =
          number === undefined ? undefined : { link: link(url(number)), open, closedAt };
      },
      fail(value: boolean) {
        failing = value;
      },
      seed(id: string, record: object) {
        writeFileSync(file(id), JSON.stringify(record));
      },
      saved: (id: string): unknown => JSON.parse(readFileSync(file(id), "utf8")),
      beat: () => beat?.(),
      numbers: async (id: string, afterTurn = false) =>
        (await service.query(id, { afterTurn })).items.map((item) => item.number),
    };
  }

  it("当前分支未合并：显示；看一眼不写文件，结束一轮后才写", async () => {
    const s = setup();
    const cwd = repo();
    s.add("a", cwd);
    s.add("b", cwd);
    s.pull(5, "open");
    s.onBranch(5);
    expect(await s.numbers("a")).toEqual([5]);
    expect(readdirSync(s.sessionsDir)).toEqual([]);
    expect(await s.numbers("a", true)).toEqual([5]);
    expect(s.saved("a")).toEqual({ pulls: [url(5)], removed: [], autoArchive: false });
    // 切到没有 PR 的分支：结束过一轮的会话仍显示，同目录另一个会话不留
    git(cwd, "symbolic-ref", "HEAD", "refs/heads/other");
    s.onBranch(undefined);
    expect(await s.numbers("a")).toEqual([5]);
    expect(await s.numbers("b")).toEqual([]);
    expect(existsSync(s.file("b"))).toBe(false);
  });

  it("会话创建后才合并或关闭的显示但不记录，更早的不显示", async () => {
    const s = setup();
    s.add("a", repo());
    s.pull(5, "merged", AFTER);
    s.onBranch(5, false, AFTER);
    expect(await s.numbers("a", true)).toEqual([5]);
    s.pull(6, "closed", AFTER);
    s.onBranch(6, false, AFTER);
    expect(await s.numbers("a", true)).toEqual([6]);
    s.pull(7, "merged", BEFORE);
    s.onBranch(7, false, BEFORE);
    expect(await s.numbers("a", true)).toEqual([]);
    expect(readdirSync(s.sessionsDir)).toEqual([]);
  });

  it("不是仓库、没有 GitHub 远程时不查当前分支", async () => {
    const s = setup();
    s.add("a", tmp());
    s.add("b", repo("https://gitlab.com/acme/app.git"));
    s.onBranch(5);
    expect(await s.numbers("a")).toEqual([]);
    expect(await s.numbers("b")).toEqual([]);
    expect(s.calls).toEqual({ branch: 0, statuses: [] });
  });

  it("未合并的在前，同组编号大的在前；同一个 PR 只有一行", async () => {
    const s = setup();
    s.add("a", repo());
    s.seed("a", { pulls: [url(1), url(9), url(3), url(4), url(2)] });
    s.pull(1, "open");
    s.pull(9, "merged", AFTER);
    s.pull(3, "closed", BEFORE);
    s.pull(4, "draft");
    s.pull(2, "open");
    s.onBranch(2);
    expect(await s.numbers("a")).toEqual([4, 2, 1, 9, 3]);
  });

  it("失败和查不到时保留上次的结果，不抛错；没有结果就没有行", async () => {
    const s = setup();
    s.add("a", repo());
    s.seed("a", { pulls: [url(1), url(2)] });
    s.fail(true);
    expect(await s.numbers("a")).toEqual([]);
    s.fail(false);
    s.pull(1, "open");
    s.onBranch(3);
    s.pull(3, "open");
    expect(await s.numbers("a")).toEqual([3, 1]);
    s.fail(true);
    expect(await s.numbers("a")).toEqual([3, 1]);
    s.fail(false);
    s.forget(1);
    expect(await s.numbers("a")).toEqual([3, 1]);
    expect(s.records.map(({ kind, data }) => [kind, data.reason])).toContainEqual([
      "pull_requests.query_failed",
      "timeout",
    ]);
  });

  it("移除后不再出现，重新查询、结束一轮与重启后也不出现", async () => {
    const s = setup();
    s.add("a", repo());
    s.pull(5, "open");
    s.onBranch(5);
    await s.numbers("a", true);
    const before = s.calls.statuses.length;
    expect((await s.service.remove("a", url(5))).items).toEqual([]);
    expect(s.calls.statuses).toHaveLength(before);
    expect(await s.numbers("a", true)).toEqual([]);
    expect(s.saved("a")).toEqual({ pulls: [], removed: [url(5)], autoArchive: false });
    const next = setup({ sessionsDir: s.sessionsDir });
    next.add("a", repo());
    next.pull(5, "open");
    next.onBranch(5);
    expect(await next.numbers("a", true)).toEqual([]);
  });

  it("remove 只收 PR 链接", async () => {
    const s = setup();
    s.add("a", repo());
    for (const value of HOSTILE)
      await expect(s.service.remove("a", value)).rejects.toMatchObject({ code: "invalid_command" });
    expect(readdirSync(s.sessionsDir)).toEqual([]);
  });

  it("打开开关时记下当前显示的 PR", async () => {
    const s = setup();
    s.add("a", repo());
    s.seed("a", { pulls: [url(1)] });
    s.pull(1, "open");
    s.pull(5, "open");
    s.onBranch(5);
    await s.numbers("a");
    expect((await s.service.setAutoArchive("a", true)).autoArchive).toBe(true);
    expect(s.saved("a")).toEqual({ pulls: [url(1), url(5)], removed: [], autoArchive: true });
    expect((await s.service.setAutoArchive("a", false)).autoArchive).toBe(false);
  });

  it("子会话、助理与组曲指挥没有开关，也不能打开", async () => {
    const s = setup();
    s.add("child", repo(), { parent: { sessionId: "a" } });
    s.add("assistant", repo(), { assistant: { id: "x" } });
    s.add("coordinator", repo(), { suite: { role: "coordinator" } });
    for (const id of ["child", "assistant", "coordinator"]) {
      expect(await s.service.query(id)).not.toHaveProperty("autoArchive");
      await expect(s.service.setAutoArchive(id, true)).rejects.toMatchObject({
        code: "invalid_command",
      });
    }
  });

  it("全部合并或关闭才归档；归档后关掉开关，不再归档", async () => {
    const s = setup();
    s.add("a", repo());
    s.seed("a", { pulls: [url(1), url(2)], autoArchive: true });
    s.pull(1, "merged", AFTER);
    s.pull(2, "open");
    await s.service.query("a");
    expect(s.archive).not.toHaveBeenCalled();
    s.pull(2, "closed", AFTER);
    expect((await s.service.query("a")).autoArchive).toBe(false);
    expect(s.archive).toHaveBeenCalledExactlyOnceWith("a");
    // 继续发消息回到列表
    s.archived.clear();
    await s.service.query("a", { afterTurn: true });
    expect(s.archive).toHaveBeenCalledOnce();
  });

  it("有一个查不到，或这次查询失败时不归档，即使上次查到的都已合并", async () => {
    const s = setup();
    s.add("a", repo());
    s.seed("a", { pulls: [url(1), url(2)] });
    s.pull(1, "merged", AFTER);
    s.pull(2, "merged", AFTER);
    await s.service.query("a");
    s.seed("a", { pulls: [url(1), url(2)], autoArchive: true });
    s.fail(true);
    expect((await s.service.query("a")).autoArchive).toBe(true);
    s.fail(false);
    s.forget(2);
    expect((await s.service.query("a")).autoArchive).toBe(true);
    expect(s.archive).not.toHaveBeenCalled();
  });

  it("名下没有 PR 时不归档", async () => {
    const s = setup();
    s.add("a", repo());
    s.seed("a", { pulls: [], autoArchive: true });
    await s.service.query("a");
    expect(s.archive).not.toHaveBeenCalled();
  });

  it.each(["busy", "disk"])("归档失败（%s）保留开关，下次再试", async (message) => {
    const s = setup();
    s.add("a", repo());
    s.seed("a", { pulls: [url(1)], autoArchive: true });
    s.pull(1, "merged", AFTER);
    s.archive.mockRejectedValueOnce(new Error(message));
    expect((await s.service.query("a")).autoArchive).toBe(true);
    expect(s.records.map(({ kind }) => kind)).toEqual(
      message === "busy" ? [] : ["pull_requests.auto_archive_failed"],
    );
    expect((await s.service.query("a")).autoArchive).toBe(false);
    expect(s.archive).toHaveBeenCalledTimes(2);
  });

  it("移除最后一个未合并的 PR 时关掉开关，还有未合并的则保留", async () => {
    const s = setup();
    s.add("a", repo());
    s.seed("a", { pulls: [url(1), url(2), url(3)], autoArchive: true });
    s.pull(1, "open");
    s.pull(2, "open");
    s.pull(3, "merged", AFTER);
    await s.service.query("a");
    expect((await s.service.remove("a", url(1))).autoArchive).toBe(true);
    expect((await s.service.remove("a", url(2))).autoArchive).toBe(false);
    expect(s.archive).not.toHaveBeenCalled();
  });

  it("定时检查：启动先查一次，之后每 5 分钟一次；多个会话合成一次查询", async () => {
    const s = setup();
    for (const id of ["a", "b", "off"]) s.add(id, repo());
    s.seed("a", { pulls: [url(1)], autoArchive: true });
    s.seed("b", { pulls: [url(1), url(2)], autoArchive: true });
    s.seed("off", { pulls: [url(3)], autoArchive: false });
    s.pull(1, "merged", AFTER);
    s.pull(2, "open");
    s.pull(3, "merged", AFTER);
    s.service.startChecks();
    await vi.waitFor(() => expect(s.archive).toHaveBeenCalledExactlyOnceWith("a"));
    expect(s.calls.statuses).toEqual([[url(1), url(2)]]);
    expect(s.calls.branch).toBe(0);
    s.pull(2, "merged", AFTER);
    for (let i = 0; i < 4; i += 1) s.beat();
    expect(s.calls.statuses).toHaveLength(1);
    s.beat();
    await vi.waitFor(() => expect(s.archive).toHaveBeenCalledTimes(2));
    expect(s.calls.statuses[1]).toEqual([url(1), url(2)]);
    expect(s.archived.has("off")).toBe(false);
  });

  it("没有会话开着自动归档时，定时检查不运行 gh", async () => {
    const s = setup();
    s.add("a", repo());
    s.seed("a", { pulls: [url(1)] });
    s.service.startChecks();
    await s.service.close();
    expect(s.calls.statuses).toEqual([]);
  });

  it("不负责定时任务的进程不检查；接手后马上查", async () => {
    let owner = false;
    const s = setup({ enabled: () => owner });
    s.add("a", repo());
    s.seed("a", { pulls: [url(1)], autoArchive: true });
    s.pull(1, "merged", AFTER);
    s.service.startChecks();
    for (let i = 0; i < 6; i += 1) s.beat();
    expect(s.calls.statuses).toEqual([]);
    owner = true;
    s.beat();
    await vi.waitFor(() => expect(s.archive).toHaveBeenCalledOnce());
  });

  it("用户已手动归档的会话：关掉开关，不再查询", async () => {
    const s = setup();
    s.add("a", repo());
    s.seed("a", { pulls: [url(1)], autoArchive: true });
    s.archived.set("a", AFTER);
    s.service.startChecks();
    await vi.waitFor(() => expect(s.saved("a")).toMatchObject({ autoArchive: false }));
    expect(s.calls.statuses).toEqual([]);
    expect(s.archive).not.toHaveBeenCalled();
  });

  it("会话已不存在时清掉旁路文件，损坏的文件不影响其他会话", async () => {
    const s = setup();
    s.add("a", repo());
    s.add("broken", repo());
    s.seed("a", { pulls: [url(1)], autoArchive: true });
    s.seed("gone", { pulls: [url(2)], autoArchive: true });
    writeFileSync(s.file("broken"), "{");
    s.pull(1, "merged", AFTER);
    s.service.startChecks();
    await vi.waitFor(() => expect(s.archive).toHaveBeenCalledExactlyOnceWith("a"));
    expect(existsSync(s.file("gone"))).toBe(false);
    expect(s.calls.statuses).toEqual([[url(1)]]);
  });

  it("超过一批时分开查，一批失败不影响另一批", async () => {
    const s = setup();
    s.add("a", repo());
    s.seed("a", { pulls: Array.from({ length: 60 }, (_, index) => url(index + 1)) });
    for (let n = 1; n <= 60; n += 1) s.pull(n, "open");
    expect(await s.numbers("a")).toHaveLength(60);
    expect(s.calls.statuses.map((batch) => batch.length)).toEqual([50, 10]);

    let batches = 0;
    const partial = setup({
      sessionsDir: s.sessionsDir,
      client: {
        branch: () => Promise.resolve(undefined),
        statuses: (links) => {
          batches += 1;
          if (batches === 1) return Promise.reject(new GitHubCliError("timeout"));
          return Promise.resolve(
            new Map(
              links.map((item) => [
                item.key,
                { link: item, number: 1, title: "x", state: "open" as const },
              ]),
            ),
          );
        },
      },
    });
    partial.add("a", repo());
    expect(await partial.numbers("a")).toHaveLength(10);
  });

  it("同一会话同时只有一个查询；轮次结束的查询排在后面再查一次", async () => {
    let active = 0;
    const gate = Promise.withResolvers<true>();
    let most = 0;
    let total = 0;
    const s = setup({
      client: {
        branch: async () => {
          total += 1;
          active += 1;
          most = Math.max(most, active);
          await gate.promise;
          active -= 1;
          return { link: link(url(5)), open: true };
        },
        statuses: () =>
          Promise.resolve(
            new Map([
              [
                link(url(5)).key,
                { link: link(url(5)), number: 5, title: "x", state: "open" as const },
              ],
            ]),
          ),
      },
    });
    s.add("a", repo());
    const queries = Promise.all([
      s.service.query("a"),
      s.service.query("a"),
      s.service.query("a", { afterTurn: true }),
      s.service.query("a", { afterTurn: true }),
    ]);
    await vi.waitFor(() => expect(active).toBe(1));
    gate.resolve(true);
    await queries;
    expect([most, total]).toEqual([1, 2]);
    expect(s.saved("a")).toMatchObject({ pulls: [url(5)] });
  });

  it("关闭时中止正在运行的查询，之后不再查", async () => {
    let aborted = false;
    let started = false;
    const s = setup({
      client: {
        branch: () => Promise.resolve(undefined),
        statuses: (_links, signal) =>
          new Promise((_resolve, reject) => {
            started = true;
            signal.addEventListener("abort", () => {
              aborted = true;
              reject(new GitHubCliError("cancelled"));
            });
          }),
      },
    });
    s.add("a", repo());
    s.seed("a", { pulls: [url(1)], autoArchive: true });
    s.service.startChecks();
    const query = s.service.query("a");
    await vi.waitFor(() => expect(started).toBe(true));
    await s.service.close();
    expect(aborted).toBe(true);
    expect((await query).items).toEqual([]);
    expect(s.archive).not.toHaveBeenCalled();
    expect(s.records).toEqual([]);
  });

  it("仓库改名后按返回的规范链接合并显示，移除时两个链接一起移除", async () => {
    const renamed = url(1, "acme/new-app");
    const status = { link: link(renamed), number: 1, title: "x", state: "open" as const };
    const s = setup({
      client: {
        branch: () => Promise.resolve({ link: link(renamed), open: true }),
        statuses: (links) => Promise.resolve(new Map(links.map((item) => [item.key, status]))),
      },
    });
    s.add("a", repo());
    s.seed("a", { pulls: [url(1)] });
    expect((await s.service.query("a")).items.map((item) => item.url)).toEqual([renamed]);
    expect((await s.service.remove("a", renamed)).items).toEqual([]);
    expect((await s.service.query("a", { afterTurn: true })).items).toEqual([]);
  });
});
