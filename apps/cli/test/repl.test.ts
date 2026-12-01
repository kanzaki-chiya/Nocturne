/**
 * REPL 生命周期回归测试（cli.md 第 3 节）：EOF 与活跃 Turn 的竞态。
 * 历史缺陷：EOF 时 readline 关闭但 Turn 未收束，Turn 结束后的 finally
 * 对已关闭的 rl 调 prompt() → ERR_USE_AFTER_CLOSE。
 */
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import type { RuntimeSession, SessionSummary } from "@nocturne/core";
import type { RuntimeEvent, TurnEndReason } from "@nocturne/core/protocol";
import { createRuntimeStub } from "@nocturne/core/testing";

import { runRepl } from "../src/repl.js";

it("REPL 外部 agent 点名传递delegate和任务原文，空任务不提交", async () => {
  const { io, stdin, stdoutChunks } = makeIo();
  const base = fakeSessionWithPendingTurn({ value: false }).session;
  const submitted: unknown[] = [];
  const session: RuntimeSession = {
    ...base,
    describeExternalAgents: async () => ({
      agents: [
        { name: "Codex", command: "fake", args: [], enabled: true, origin: "app", editable: true },
      ],
      warnings: [],
    }),
    submit: async (input) => {
      submitted.push(input);
      return "done";
    },
  };
  const done = runRepl(session, fakeRuntime, io);
  await ready(stdoutChunks);
  stdin.write("/codex\n");
  await vi.waitFor(() => expect(stdoutChunks.join("")).toContain("用法：/Codex 任务"));
  expect(submitted).toEqual([]);
  stdin.write("/cOdEx 检查  两个空格\n");
  await vi.waitFor(() =>
    expect(submitted).toEqual([
      {
        text: "/cOdEx 检查  两个空格",
        delegate: { agent: "Codex", task: "检查  两个空格" },
      },
    ]),
  );
  stdin.end();
  expect(await done).toBe(0);
});

it("REPL 执行方式（ADR-0076）：带任务提交 workMode，/goal 看状态，stop 调 stopGoal", async () => {
  const { io, stdin, stdoutChunks } = makeIo();
  const base = fakeSessionWithPendingTurn({ value: false }).session;
  const submitted: unknown[] = [];
  let stopped = 0;
  let goalCancelled = 0;
  let goalStatus = "active";
  let approved = 0;
  let cancelled = 0;
  const session: RuntimeSession = {
    ...base,
    submit: async (input) => {
      submitted.push(input);
      return "done";
    },
    stopGoal: async () => {
      stopped++;
    },
    cancelGoal: async () => {
      goalCancelled++;
    },
    approvePlan: async () => {
      approved++;
    },
    cancelPlan: async () => {
      cancelled++;
    },
    state: () =>
      ({
        meta: { cwd: "/ws" },
        config: { model: { provider: "p", model: "m1" } },
        goal: {
          objective: "修好测试",
          status: goalStatus,
          maxMinutes: 60,
          maxRounds: 10,
          since: 1,
          rounds: 2,
          activeMs: 0,
        },
      }) as ReturnType<RuntimeSession["state"]>,
  };
  const done = runRepl(session, fakeRuntime, io);
  await ready(stdoutChunks);
  await enter(stdin, stdoutChunks, "/grill-me");
  expect(stdoutChunks.join("")).toContain("用法：/grill-me 需求");
  await enter(stdin, stdoutChunks, "/goal 修好测试");
  expect(submitted).toEqual([{ text: "修好测试", workMode: "goal" }]);
  await enter(stdin, stdoutChunks, "/goal");
  expect(stdoutChunks.join("")).toContain("轮数：2");
  await enter(stdin, stdoutChunks, "/goal stop");
  expect(stopped).toBe(1);
  expect(stdoutChunks.join("")).toContain("目标已停止");
  // 目标已完成时 stopGoal 不改动：回执如实说明
  goalStatus = "met";
  await enter(stdin, stdoutChunks, "/goal stop");
  expect(stopped).toBe(2);
  expect(stdoutChunks.join("")).toContain("目标已完成，无需停止");
  await enter(stdin, stdoutChunks, "/goal cancel");
  expect(goalCancelled).toBe(1);
  expect(stdoutChunks.join("")).toContain("目标已取消");
  await enter(stdin, stdoutChunks, "/plan approve");
  await enter(stdin, stdoutChunks, "/plan cancel");
  expect([approved, cancelled]).toEqual([1, 1]);
  stdin.end();
  expect(await done).toBe(0);
});

function makeIo() {
  const stdin = new PassThrough();
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.on("data", (c) => stdoutChunks.push(String(c)));
  stderr.on("data", (c) => stderrChunks.push(String(c)));
  return {
    io: {
      stdin: stdin as NodeJS.ReadableStream & { isTTY?: boolean },
      stdout: stdout as NodeJS.WritableStream,
      stderr: stderr as NodeJS.WritableStream,
    },
    stdin,
    stdoutChunks,
    stderrChunks,
  };
}

interface TurnControl {
  resolve(reason: TurnEndReason): void;
  reject(e: unknown): void;
}

function fakeSessionWithPendingTurn(interrupted: { value: boolean }) {
  let control: TurnControl | undefined;
  const session = {
    describeSkills: () => ({ skills: [] }),
    describeExternalAgents: async () => ({ agents: [], warnings: [] }),
    id: "s1",
    subscribe: (_fn: (ev: RuntimeEvent) => void) => () => undefined,
    submit: (_input: { text: string }) =>
      new Promise<TurnEndReason>((resolve, reject) => {
        control = { resolve, reject };
      }),
    interrupt: () => {
      interrupted.value = true;
      queueMicrotask(() => control?.resolve("aborted"));
    },
    respondPermission: () => Promise.resolve(),
    state: () =>
      ({
        meta: { cwd: "/ws" },
        config: { model: { provider: "p", model: "m1" } },
      }) as ReturnType<RuntimeSession["state"]>,
  } as unknown as RuntimeSession;
  return { session, settle: () => control };
}

const fakeRuntime = createRuntimeStub({
  listModels: () => [],
});

/** 提示符写出次数：REPL 每处理完一行（或启动）重新就绪时写一次 */
const prompts = (stdoutChunks: string[]) => (stdoutChunks.join("").match(/nctrn> /g) ?? []).length;
/** 就绪：readline 建好后写出的第一条提示符（非 TTY 直写，TTY 走刷新序列） */
const ready = (stdoutChunks: string[]) => vi.waitFor(() => expect(prompts(stdoutChunks)).toBe(1));
/** 写一行并等到 REPL 再次就绪——上一行的处理（含异步回执）到这拍已落盘 */
async function enter(stdin: PassThrough, stdoutChunks: string[], text: string): Promise<void> {
  const before = prompts(stdoutChunks);
  stdin.write(`${text}\n`);
  await vi.waitFor(() => expect(prompts(stdoutChunks)).toBe(before + 1));
}

describe("REPL 生命周期", () => {
  it("TTY readline 读取 Core 历史并记录新输入", async () => {
    const { io, stdin, stdoutChunks } = makeIo();
    io.stdin.isTTY = true;
    (io.stdin as typeof io.stdin & { setRawMode: (enabled: boolean) => void }).setRawMode = () =>
      undefined;
    const submitted: string[] = [];
    const recorded: string[] = [];
    let reads = 0;
    const { session } = fakeSessionWithPendingTurn({ value: false });
    session.readInputHistory = async () => {
      reads++;
      return ["上次输入"];
    };
    session.recordInputHistory = async (text) => {
      recorded.push(text);
    };
    session.submit = async ({ text }) => {
      submitted.push(text ?? "");
      return "done";
    };
    const done = runRepl(session, fakeRuntime, io);
    await ready(stdoutChunks);
    stdin.write("新输入\n");
    // 行进入 Turn 并写入历史后才结束 stdin：否则 readline 可能先关闭
    await vi.waitFor(() => expect(submitted).toEqual(["新输入"]));
    await vi.waitFor(() => expect(recorded).toEqual(["新输入"]));
    stdin.end();
    expect(await done).toBe(0);
    expect(reads).toBe(1);
    expect(submitted).toEqual(["新输入"]);
    expect(recorded).toEqual(["新输入"]);
  });

  it("EOF（Ctrl+D / stdin 结束）时 Turn 进行中：中断并等待收束后退出，无 prompt-after-close", async () => {
    const { io, stdin, stderrChunks } = makeIo();
    const interrupted = { value: false };
    const { session, settle } = fakeSessionWithPendingTurn(interrupted);

    const done = runRepl(session, fakeRuntime, io);
    stdin.write("修一个 bug\n");
    // 让 line 处理进入 Turn（busy）
    await vi.waitFor(() => expect(settle()).toBeDefined());
    stdin.end(); // Turn 尚未结束时 EOF
    const code = await done; // 修复前：这里返回后 finally 再 rl.prompt() → ERR_USE_AFTER_CLOSE
    expect(code).toBe(0);
    expect(interrupted.value).toBe(true);
    expect(stderrChunks.join("")).not.toContain("ERR_USE_AFTER_CLOSE");
    // 进程已返回，不应再有遗留回调抛错（让事件循环跑一拍）
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it("空闲时 EOF：直接退出", async () => {
    const { io, stdin } = makeIo();
    const { session } = fakeSessionWithPendingTurn({ value: false });
    const done = runRepl(session, fakeRuntime, io);
    stdin.end();
    expect(await done).toBe(0);
  });

  it("Turn 正常结束后 EOF：不重复中断，直接退出", async () => {
    const { io, stdin, stdoutChunks } = makeIo();
    const interrupted = { value: false };
    const { session, settle } = fakeSessionWithPendingTurn(interrupted);
    const done = runRepl(session, fakeRuntime, io);
    await ready(stdoutChunks);
    stdin.write("hi\n");
    await vi.waitFor(() => expect(settle()).toBeDefined());
    settle()?.resolve("done");
    // Turn 收束后 REPL 重新提示；此时 EOF 走空闲路径
    await vi.waitFor(() => expect(stdoutChunks.join("").match(/nctrn> /g)).toHaveLength(2));
    stdin.end();
    expect(await done).toBe(0);
    expect(interrupted.value).toBe(false);
  });

  it("忙时 /preset 照常切换，普通输入给忙时提示（ADR-0036 修订）", async () => {
    const { io, stdin, stdoutChunks } = makeIo();
    const interrupted = { value: false };
    const { session, settle } = fakeSessionWithPendingTurn(interrupted);
    const presets: string[] = [];
    session.setPermissionPreset = async (name: string) => {
      presets.push(name);
    };
    const done = runRepl(session, fakeRuntime, io);
    stdin.write("hi\n");
    // 进入 Turn（busy）
    await vi.waitFor(() => expect(settle()).toBeDefined());
    stdin.write("/preset bypass\n");
    await vi.waitFor(() => expect(presets).toEqual(["bypass"]));
    stdin.write("再一句\n");
    await vi.waitFor(() =>
      expect(stdoutChunks.join("")).toContain("会话忙（本轮进行中）；Ctrl+C 可中断"),
    );
    settle()?.resolve("done");
    stdin.end();
    expect(await done).toBe(0);
  });

  it("权限确认五键：a/s/p/d/x 映射到 PermissionReply（cli.md 第 6 节）", async () => {
    const { io, stdin, stdoutChunks } = makeIo();
    let listener: ((ev: RuntimeEvent) => void) | undefined;
    const replies: { requestId: string; reply: unknown }[] = [];
    const session = {
      describeSkills: () => ({ skills: [] }),
      describeExternalAgents: async () => ({ agents: [], warnings: [] }),
      id: "s1",
      subscribe: (fn: (ev: RuntimeEvent) => void) => {
        listener = fn;
        return () => undefined;
      },
      submit: () => new Promise<TurnEndReason>(() => undefined),
      interrupt: () => undefined,
      respondPermission: (requestId: string, reply: unknown) => {
        replies.push({ requestId, reply });
        return Promise.resolve();
      },
      state: () =>
        ({ meta: { cwd: "/ws" }, config: { model: { provider: "p", model: "m1" } } }) as ReturnType<
          RuntimeSession["state"]
        >,
    } as unknown as RuntimeSession;

    const done = runRepl(session, fakeRuntime, io);
    await ready(stdoutChunks);
    const requested = (id: string, restricted = false) =>
      listener?.({
        type: "permission.requested",
        sessionId: "s1",
        seq: 9,
        time: "t",
        payload: {
          requestId: id,
          callId: "c1",
          subjects: [{ kind: "edit", target: "/x/a.ts" }],
          reason: "命中规则：工作区外编辑",
          options: restricted
            ? ["allow_once", "deny", "deny_stop"]
            : ["allow_once", "allow_session", "allow_project", "deny", "deny_stop"],
        },
      } as RuntimeEvent);

    const cases: [string, unknown][] = [
      ["a", { decision: "allow" }],
      ["s", { decision: "allow", remember: "session" }],
      ["p", { decision: "allow", remember: "project" }],
      ["d 先别改", { decision: "deny", feedback: "先别改" }],
      ["x", { decision: "deny", stop: true }],
    ];
    for (const [i, [key, expected]] of cases.entries()) {
      requested(`req-${i}`);
      stdin.write(`${key}\n`);
      await vi.waitFor(() =>
        expect(replies.at(-1)).toEqual({ requestId: `req-${i}`, reply: expected }),
      );
    }
    requested("restricted", true);
    // s/p 不在该请求的选项里：两次都应重提示且不产生回复
    stdin.write("s\n");
    stdin.write("p\n");
    await vi.waitFor(() =>
      expect(stdoutChunks.join("").match(/请输入当前确认框中的选项/g)).toHaveLength(2),
    );
    expect(replies).toHaveLength(5);
    stdin.write("a\n");
    await vi.waitFor(() =>
      expect(replies.at(-1)).toEqual({ requestId: "restricted", reply: { decision: "allow" } }),
    );
    // 提示块列出了全部五个选项
    const prompt = stdoutChunks.join("");
    expect(prompt).toContain("本会话内允许");
    expect(prompt).toContain("拒绝并停止");
    stdin.end();
    expect(await done).toBe(0);
  });

  it("子代理权限请求：按到达顺序与父请求混排、标明来源并路由到 respondSubagentPermission", async () => {
    const { io, stdin, stdoutChunks } = makeIo();
    let listener: ((ev: RuntimeEvent) => void) | undefined;
    const parentReplies: { requestId: string; reply: unknown }[] = [];
    const subReplies: { childSessionId: string; requestId: string; reply: unknown }[] = [];
    const session = {
      describeSkills: () => ({ skills: [] }),
      describeExternalAgents: async () => ({ agents: [], warnings: [] }),
      id: "s1",
      subscribe: (fn: (ev: RuntimeEvent) => void) => {
        listener = fn;
        return () => undefined;
      },
      submit: () => new Promise<TurnEndReason>(() => undefined),
      interrupt: () => undefined,
      respondPermission: (requestId: string, reply: unknown) => {
        parentReplies.push({ requestId, reply });
        return Promise.resolve();
      },
      respondSubagentPermission: (childSessionId: string, requestId: string, reply: unknown) => {
        subReplies.push({ childSessionId, requestId, reply });
        return Promise.resolve();
      },
      state: () =>
        ({
          config: { model: { provider: "p", model: "m1" } },
          openTurn: undefined,
          meta: { cwd: "/ws" },
        }) as unknown as ReturnType<RuntimeSession["state"]>,
      warnings: [],
    } as unknown as RuntimeSession;

    const done = runRepl(session, fakeRuntime, io);
    await ready(stdoutChunks);

    const childReq1 = {
      childSessionId: "c1",
      parentCallId: "call-1",
      profile: "explore",
      taskSummary: "检查日志",
      afterSeq: 5,
      order: 1,
      requestId: "r-c1",
      callId: "sc1",
      toolName: "shell",
      subjects: [{ kind: "shell" as const, target: "git status" }],
      reason: "需确认",
      options: [
        "allow_once" as const,
        "allow_session" as const,
        "deny" as const,
        "deny_stop" as const,
      ],
    };
    const childReq2 = {
      childSessionId: "c2",
      parentCallId: "call-2",
      profile: "",
      taskSummary: "写回测试",
      afterSeq: 7,
      order: 2,
      requestId: "r-c2",
      callId: "sc2",
      toolName: "edit",
      subjects: [{ kind: "edit" as const, target: "/x/b.ts" }],
      reason: "工作区外",
      options: ["allow_once" as const, "deny" as const],
    };

    // 先到 child1，再收到父自身请求（seq: 6 夹在 c1 afterSeq=5 与 c2 afterSeq=7 之间）
    listener?.({
      type: "subagent.permissions",
      sessionId: "s1",
      runId: "run-1",
      eseq: 1,
      afterSeq: 7,
      time: "t",
      payload: { pending: [childReq1, childReq2] },
    });
    listener?.({
      type: "permission.requested",
      sessionId: "s1",
      seq: 6,
      time: "t",
      payload: {
        requestId: "r-parent",
        callId: "pc1",
        subjects: [{ kind: "edit", target: "/x/parent.ts" }],
        reason: "父请求",
        options: ["allow_once", "deny"],
      },
    } as RuntimeEvent);

    // 首先提示 child1（afterSeq=5 < seq=6）
    expect(stdoutChunks.join("")).toContain("子代理 [explore] · 检查日志");
    stdin.write("s\n");
    await vi.waitFor(() =>
      expect(subReplies).toEqual([
        {
          childSessionId: "c1",
          requestId: "r-c1",
          reply: { decision: "allow", remember: "session" },
        },
      ]),
    );

    // 紧接着按顺序提示父请求（seq=6 < afterSeq=7）
    expect(stdoutChunks.join("")).toContain("/x/parent.ts");
    stdin.write("a\n");
    await vi.waitFor(() =>
      expect(parentReplies).toEqual([{ requestId: "r-parent", reply: { decision: "allow" } }]),
    );

    // 最后提示 child2（afterSeq=7）
    expect(stdoutChunks.join("")).toContain("子代理 · 写回测试");
    stdin.write("d 换只读方案\n");
    await vi.waitFor(() =>
      expect(subReplies.at(-1)).toEqual({
        childSessionId: "c2",
        requestId: "r-c2",
        reply: { decision: "deny", feedback: "换只读方案" },
      }),
    );

    stdin.end();
    expect(await done).toBe(0);
  });
});

describe("REPL /resume 会话切换", () => {
  const fakeSession = (id: string) =>
    ({
      describeSkills: () => ({ skills: [] }),
      describeExternalAgents: async () => ({ agents: [], warnings: [] }),
      id,
      subscribe: (_fn: (ev: RuntimeEvent) => void) => () => undefined,
      submit: () => new Promise<TurnEndReason>(() => undefined),
      interrupt: () => undefined,
      respondPermission: () => Promise.resolve(),
      state: () =>
        ({
          config: { model: { provider: "p", model: "m1" } },
          openTurn: undefined,
          meta: { cwd: "/ws" },
        }) as unknown as ReturnType<RuntimeSession["state"]>,
      warnings: [],
      session: { durableEvents: () => [] },
    }) as unknown as RuntimeSession;

  const summary = (id: string, mtimeMs: number, locked = false) =>
    ({
      id,
      createdAt: "2026-09-24 10:00",
      cwd: "C:\\ws",
      workspaceRoot: "C:\\ws",
      model: { provider: "p", model: "m1" },
      mtimeMs,
      ...(locked ? { locked: true } : {}),
    }) as SessionSummary;

  it("/new 与 /clear 切换新会话且事件订阅换绑", async () => {
    const { io, stdin, stdoutChunks } = makeIo();
    const s1 = fakeSession("s1");
    const s2 = fakeSession("s2");
    const s3 = fakeSession("s3");
    let count = 0;
    const done = runRepl(s1, createRuntimeStub({ listModels: () => [] }), io, {
      newSession: async () => ({ kind: "ok", session: ++count === 1 ? s2 : s3 }),
    });
    await ready(stdoutChunks);
    stdin.write("/new\n");
    await vi.waitFor(() => expect(stdoutChunks.join("")).toContain("新会话 s2"));
    stdin.write("/clear\n");
    await vi.waitFor(() => expect(stdoutChunks.join("")).toContain("新会话 s3"));
    expect(count).toBe(2);
    stdin.end();
    expect(await done).toBe(0);
  });

  it("/resume 列编号列表，输入编号切换并打印分隔线", async () => {
    const { io, stdin, stdoutChunks } = makeIo();
    const s1 = fakeSession("s1");
    const s2 = fakeSession("s2");
    const rt = createRuntimeStub({
      listModels: () => [],
      listSessions: (filter) => {
        expect(filter?.cwd).toBe("/ws");
        return Promise.resolve([summary("s2", 100), summary("s1", 200)]);
      },
    });
    const calls: string[] = [];
    const done = runRepl(s1, rt, io, {
      switchSession: async (id) => {
        calls.push(id);
        return { kind: "ok", session: s2 };
      },
    });
    await ready(stdoutChunks);
    stdin.write("/resume\n");
    await vi.waitFor(() => expect(stdoutChunks.join("")).toContain("2. s2"));
    stdin.write("2\n");
    await vi.waitFor(() => expect(stdoutChunks.join("")).toContain("已切换到会话 s2"));
    const out = stdoutChunks.join("");
    expect(out).toContain("1. s1");
    expect(out).toContain("2. s2");
    expect(out).toContain("已切换到会话 s2");
    expect(calls).toEqual(["s2"]);
    stdin.end();
    expect(await done).toBe(0);
  });

  it("/resume 空行取消；/resume <id> 直接切换", async () => {
    const { io, stdin, stdoutChunks } = makeIo();
    const s1 = fakeSession("s1");
    const s2 = fakeSession("s2");
    const rt = createRuntimeStub({
      listModels: () => [],
      listSessions: (filter) => {
        expect(filter?.cwd).toBe("/ws");
        return Promise.resolve([summary("s2", 100), summary("s1", 200)]);
      },
    });
    const calls: string[] = [];
    const done = runRepl(s1, rt, io, {
      switchSession: async (id) => {
        calls.push(id);
        return { kind: "ok", session: s2 };
      },
    });
    await ready(stdoutChunks);
    stdin.write("/resume\n");
    await vi.waitFor(() => expect(stdoutChunks.join("")).toContain("2. s2"));
    stdin.write("\n"); // 空行取消
    await vi.waitFor(() => expect(stdoutChunks.join("")).toContain("已取消"));
    expect(calls).toEqual([]);
    stdin.write("/resume s2\n");
    await vi.waitFor(() => expect(stdoutChunks.join("")).toContain("已切换到会话 s2"));
    expect(calls).toEqual(["s2"]);
    stdin.end();
    expect(await done).toBe(0);
  });

  it("跨目录：先询问，y 后以 allowForeign 重试；n 取消", async () => {
    const { io, stdin, stdoutChunks } = makeIo();
    const s1 = fakeSession("s1");
    const s2 = fakeSession("s2");
    const calls: { id: string; foreign: boolean }[] = [];
    const done = runRepl(s1, fakeRuntime, io, {
      switchSession: async (id, opts) => {
        const foreign = opts?.allowForeign === true;
        calls.push({ id, foreign });
        if (!foreign) return { kind: "foreign", workspaceRoot: "D:\\other" };
        return { kind: "ok", session: s2 };
      },
    });
    await ready(stdoutChunks);
    stdin.write("/resume s2\n");
    await vi.waitFor(() => expect(stdoutChunks.join("")).toContain("与当前目录不同"));
    stdin.write("y\n");
    await vi.waitFor(() => expect(stdoutChunks.join("")).toContain("已切换到会话 s2"));
    expect(calls).toEqual([
      { id: "s2", foreign: false },
      { id: "s2", foreign: true },
    ]);
    stdin.end();
    expect(await done).toBe(0);
  });

  it("切换失败（锁冲突）：打印原因并留在原会话", async () => {
    const { io, stdin, stdoutChunks } = makeIo();
    const s1 = fakeSession("s1");
    const done = runRepl(s1, fakeRuntime, io, {
      switchSession: () =>
        Promise.resolve({ kind: "error", message: "会话被另一个进程占用（锁文件…）" }),
    });
    await ready(stdoutChunks);
    stdin.write("/resume s2\n");
    await vi.waitFor(() => expect(stdoutChunks.join("")).toContain("占用"));
    expect(stdoutChunks.join("")).not.toContain("已切换");
    stdin.end();
    expect(await done).toBe(0);
  });
});
