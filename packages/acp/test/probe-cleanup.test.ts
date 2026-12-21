/**
 * probe 清理路径单元测试（假 platform，不起真实进程）：
 * - rm 重试参数透传与结果不被清理失败遮盖（r1128a）；
 * - finally 各步抛错不产生未处理 rejection、不改写探测结论；
 * - 过期 acp-probe-* 目录的探测前清扫。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPlatform,
  type ExternalAgentConfig,
  type PipeProcess,
  type Platform,
} from "@nocturne/core";
import { probeAgent } from "../src/probe.js";

// core 公开入口不导出 FileSystem/PipeProcess 的成员类型——测试本地定义同形状类型
type FileType = "file" | "directory" | "symlink" | "other";
interface ProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  killed: boolean;
}
interface FileStat {
  type: FileType;
  size: number;
  mtimeMs: number;
}

// ---- 未处理 rejection 侦测 ----
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => {
  unhandled.push(reason);
};
process.on("unhandledRejection", onUnhandled);
afterEach(async () => {
  // 给可能的迟到 rejection 一个事件循环周期。这里必须固定等待：
  // unhandledRejection 没有可等待的事件/Promise 句柄，只能让出事件循环。
  // eslint-disable-next-line no-restricted-syntax
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(unhandled.splice(0)).toEqual([]);
});

// ---- 假 ACP 子进程（内存版 ndjson 握手） ----
type FakeBehavior =
  | { kind: "ok" }
  | { kind: "auth"; authMethods?: { id: string; name: string; description?: string | null }[] }
  | { kind: "hang" }
  | { kind: "crash" };

function encode(message: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(message)}\n`, "utf8");
}

function createFakePipeProcess(behavior: FakeBehavior, hooks: { onKill?: () => void } = {}) {
  const queue: Buffer[] = [];
  let wake: (() => void) | undefined;
  let done = false;
  const push = (chunk: Buffer) => {
    queue.push(chunk);
    wake?.();
  };
  const close = () => {
    done = true;
    wake?.();
  };
  let requestId = 0;
  let buffer = "";
  const respond = (method: string, id: unknown) => {
    if (behavior.kind === "hang") return; // 永不响应
    if (behavior.kind === "crash") {
      close();
      return;
    }
    if (method === "initialize") {
      if (behavior.kind === "auth") {
        push(
          encode({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32000,
              message: "auth required",
              // ACP 的 -32000 载荷可携带 authMethods——opencode 实测即如此
              ...(behavior.authMethods !== undefined
                ? { data: { authMethods: behavior.authMethods } }
                : {}),
            },
          }),
        );
        return;
      }
      push(
        encode({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: "fake", version: "0.0.1" },
            agentCapabilities: { loadSession: false },
            authMethods: [],
          },
        }),
      );
      return;
    }
    if (method === "session/new") {
      push(encode({ jsonrpc: "2.0", id, result: { sessionId: "s1", configOptions: [] } }));
      return;
    }
  };
  const feed = (text: string) => {
    buffer += text;
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl === -1) break;
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line) as { id?: unknown; method?: string };
        if (message.method !== undefined) {
          requestId += 1;
          respond(message.method, message.id ?? requestId);
        }
      } catch {
        /* 非 JSON 帧忽略 */
      }
    }
  };
  const pipe: PipeProcess = {
    pid: 4321,
    stdin: {
      write(chunk: string) {
        feed(chunk);
      },
      end() {
        /* 无操作 */
      },
    },
    stdoutRaw: (async function* (): AsyncGenerator<Buffer> {
      for (;;) {
        while (queue.length > 0) {
          const chunk = queue.shift();
          if (chunk !== undefined) yield chunk;
        }
        if (done) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    })(),
    stderr: (async function* (): AsyncGenerator<string> {
      /* 空输出 */
    })(),
    wait: () =>
      Promise.resolve({
        code: 0,
        signal: null,
        timedOut: false,
        killed: false,
      } satisfies ProcessExit),
    exited: () =>
      // 进程不退出——kill 语义由测试控制（executor 故意为空）
      new Promise<ProcessExit>(() => {
        /* 永不结算：fake 进程不退出 */
      }),
    kill: () => {
      hooks.onKill?.();
      return Promise.resolve();
    },
    detachOutput() {
      /* 无操作 */
    },
  };
  return pipe;
}

// ---- 假文件系统 ----
interface FakeFsOptions {
  /** 探测目录收尾 rm 的错误序列：按"实际执行次数"逐个消费，耗尽后成功 */
  rmFailures?: { code: string }[];
  /** readdir 抛错（测试清扫容错） */
  readdirError?: boolean;
  /** 预置目录（含 mtime 控制），键为名称 */
  homeEntries?: { name: string; type: FileType; mtimeMs: number }[];
}

interface FakeFsState {
  rmCalls: { target: string; options: Record<string, unknown> | undefined }[];
  rmExecutions: { target: string; options: Record<string, unknown> | undefined }[];
  deletedTargets: string[];
  entries: { name: string; type: FileType; mtimeMs: number }[];
}

function createFakeFs(base: Platform["fs"], options: FakeFsOptions) {
  const state: FakeFsState = {
    rmCalls: [],
    rmExecutions: [],
    deletedTargets: [],
    entries: [...(options.homeEntries ?? [])],
  };
  const failures = [...(options.rmFailures ?? [])];
  const retriable = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);
  const fakeFs: Platform["fs"] = {
    ...base,
    stat: async (): Promise<FileStat> => ({ type: "file", size: 1, mtimeMs: 0 }),
    mkdir: async () => undefined,
    mkdtemp: async (prefix) => {
      const dir = `${prefix}FAKE01`;
      state.entries.push({ name: "acp-probe-FAKE01", type: "directory", mtimeMs: Date.now() });
      return dir;
    },
    readdir: async (target) => {
      if (options.readdirError === true) throw new Error("readdir blown up");
      return state.entries.map((entry) => ({
        name: entry.name,
        path: `${target.replace(/[/\\]$/, "")}/${entry.name}`,
        type: entry.type,
      }));
    },
    lstat: async (target): Promise<FileStat> => {
      const name = target.split(/[/\\]/).pop() ?? "";
      const entry = state.entries.find((candidate) => candidate.name === name);
      return {
        type: entry?.type ?? "directory",
        size: 0,
        mtimeMs: entry?.mtimeMs ?? Date.now(),
      };
    },
    rm: async (target, rmOptions) => {
      state.rmCalls.push({
        target,
        options: rmOptions as Record<string, unknown> | undefined,
      });
      // 只模拟 node:fs 的契约：maxRetries/retryDelay 是调用方传进来的；
      // 假实现按它们驱动内部重试，probe 不传就不会有第二次机会。
      const maxRetries = typeof rmOptions?.maxRetries === "number" ? rmOptions.maxRetries : 0;
      const attempts = 1 + maxRetries;
      for (let execution = 1; execution <= attempts; execution++) {
        state.rmExecutions.push({
          target,
          options: rmOptions as Record<string, unknown> | undefined,
        });
        const failure = failures.shift();
        if (failure === undefined) {
          state.deletedTargets.push(target);
          const name = target.split(/[/\\]/).pop() ?? "";
          state.entries = state.entries.filter((entry) => entry.name !== name);
          return;
        }
        if (!retriable.has(failure.code) || execution === attempts) {
          throw Object.assign(new Error(`${failure.code}: simulated`), { code: failure.code });
        }
      }
    },
  };
  return { fakeFs, state };
}

// ---- 假 platform 装配 ----
function createFakePlatform(
  behavior: FakeBehavior,
  fsOptions: FakeFsOptions,
  extras: {
    killThrows?: boolean;
    detachThrows?: boolean;
    stdinEndThrows?: boolean;
    abortInputThrows?: boolean;
  } = {},
) {
  const base = createPlatform();
  const home = "Z:/fake-home";
  const { fakeFs, state } = createFakeFs(base.fs, fsOptions);
  const pipe = createFakePipeProcess(behavior);
  if (extras.killThrows === true) {
    pipe.kill = () => Promise.reject(new Error("kill exploded"));
  }
  if (extras.detachThrows === true) {
    pipe.detachOutput = () => {
      throw new Error("detach exploded");
    };
  }
  if (extras.stdinEndThrows === true) {
    pipe.stdin.end = () => {
      throw new Error("stdin end exploded");
    };
  }
  const platform: Platform = {
    ...base,
    fs: fakeFs,
    process: {
      ...base.process,
      spawnPipe: () => pipe,
    },
  };
  const config: ExternalAgentConfig = {
    name: "fake",
    command: "C:\\fake\\agent.exe",
    args: [],
    enabled: true,
  };
  const records: { kind: string; data: Record<string, unknown> | undefined }[] = [];
  const diagnostics = {
    record(kind: string, data?: Record<string, unknown>) {
      records.push({ kind, data });
    },
  };
  return { platform, config, home, state, records, diagnostics };
}

describe("probe 清理：rm 重试与结果保护", () => {
  it("关闭 Runtime 时中止挂起的后台握手并清理探测目录", async () => {
    const { platform, config, home, state } = createFakePlatform({ kind: "hang" }, {});
    const controller = new AbortController();
    const spawn = vi.spyOn(platform.process, "spawnPipe");
    const pending = probeAgent(platform, config, { nocturneHome: home, signal: controller.signal });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    controller.abort();
    await vi.waitFor(() => expect(state.deletedTargets).toHaveLength(1));
    expect((await pending).ok).toBe(false);
  });

  it("rm 前两次 EBUSY、第三次成功：结果 ok:true，目录已删，重试参数已透传", async () => {
    const { platform, config, home, state, records, diagnostics } = createFakePlatform(
      { kind: "ok" },
      { rmFailures: [{ code: "EBUSY" }, { code: "EBUSY" }] },
    );
    const result = await probeAgent(platform, config, { nocturneHome: home }, diagnostics);
    expect(result.ok).toBe(true);
    // 收尾 rm 调用带重试参数，且实际执行了 3 次（前两次 EBUSY）
    const cleanupCalls = state.rmCalls.filter((call) => call.target.includes("acp-probe-"));
    expect(cleanupCalls.length).toBeGreaterThan(0);
    const last = cleanupCalls.at(-1);
    expect(last?.options).toMatchObject({ recursive: true, force: true });
    expect(typeof last?.options?.maxRetries).toBe("number");
    expect((last?.options?.maxRetries as number) > 0).toBe(true);
    const executions = state.rmExecutions.filter((call) => call.target === last?.target);
    expect(executions).toHaveLength(3);
    expect(state.deletedTargets).toContain(last?.target);
    // 清理最终成功：没有清理失败诊断
    expect(
      records.filter((entry) => entry.kind === "external_agent.probe_cleanup_failed"),
    ).toHaveLength(0);
  });

  it("rm 一直失败：探测成功仍返回 ok:true，且有一条清理诊断", async () => {
    const { platform, config, home, records, diagnostics } = createFakePlatform(
      { kind: "ok" },
      {
        rmFailures: Array.from({ length: 40 }, () => ({ code: "EBUSY" })),
      },
    );
    const result = await probeAgent(platform, config, { nocturneHome: home }, diagnostics);
    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
    const cleanup = records.filter((entry) => entry.kind === "external_agent.probe_cleanup_failed");
    expect(cleanup).toHaveLength(1);
    expect(cleanup[0]?.data?.errorCode).toBe("EBUSY");
  });

  it("rm 一直失败：探测失败仍返回原错误码（认证），不被 EBUSY 遮盖", async () => {
    const { platform, config, home, records, diagnostics } = createFakePlatform(
      { kind: "auth" },
      {
        rmFailures: Array.from({ length: 40 }, () => ({ code: "EBUSY" })),
      },
    );
    const result = await probeAgent(platform, config, { nocturneHome: home }, diagnostics);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("external_agent_auth_required");
    expect(
      records.filter((entry) => entry.kind === "external_agent.probe_cleanup_failed"),
    ).toHaveLength(1);
  });

  it("ADR-0132 认证引导：authMethods 的原文描述逐字进入错误消息", async () => {
    // opencode 实测形态：-32000 载荷里 authMethods[0].description 是
    // "Run `opencode auth login` in the terminal"——界面/命令行原样展示，不编造。
    const { platform, config, home, diagnostics } = createFakePlatform(
      {
        kind: "auth",
        authMethods: [
          {
            id: "opencode-login",
            name: "Login with opencode",
            description: "Run `opencode auth login` in the terminal",
          },
        ],
      },
      {},
    );
    const result = await probeAgent(platform, config, { nocturneHome: home }, diagnostics);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("external_agent_auth_required");
    expect(result.error?.message).toContain("Run `opencode auth login` in the terminal");
  });

  it("ADR-0132 认证引导：无 authMethods 描述时退回通用登录提示", async () => {
    const { platform, config, home, diagnostics } = createFakePlatform({ kind: "auth" }, {});
    const result = await probeAgent(platform, config, { nocturneHome: home }, diagnostics);
    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain("登录后重试");
    expect(result.error?.message).not.toContain("auth required");
  });

  it("握手超时 + 清理也失败：返回 timeout 错误而不是 EBUSY", async () => {
    const { platform, config, home, records, diagnostics } = createFakePlatform(
      { kind: "hang" },
      {
        rmFailures: Array.from({ length: 40 }, () => ({ code: "EBUSY" })),
      },
    );
    const result = await probeAgent(
      platform,
      config,
      { nocturneHome: home, timeoutMs: 120 },
      diagnostics,
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("timeout");
    expect(result.error?.message).not.toContain("EBUSY");
    expect(
      records.filter((entry) => entry.kind === "external_agent.probe_cleanup_failed"),
    ).toHaveLength(1);
  });

  it("kill / detachOutput / stdin.end 抛错不影响结果，也无未处理 rejection", async () => {
    const { platform, config, home } = createFakePlatform(
      { kind: "ok" },
      {},
      { killThrows: true, detachThrows: true, stdinEndThrows: true },
    );
    const result = await probeAgent(platform, config, { nocturneHome: home });
    expect(result.ok).toBe(true);
  });
});

describe("probe 清理：过期目录清扫", () => {
  it("过期 acp-probe-* 被清扫，未过期的保留；readdir 出错不影响探测", async () => {
    const stale = Date.now() - 11 * 60 * 1000;
    const fresh = Date.now() - 60 * 1000;
    const { platform, config, home, state, diagnostics } = createFakePlatform(
      { kind: "ok" },
      {
        homeEntries: [
          { name: "acp-probe-stale1", type: "directory", mtimeMs: stale },
          { name: "acp-probe-fresh1", type: "directory", mtimeMs: fresh },
          { name: "acp-probe-notadir", type: "file", mtimeMs: stale },
          { name: "unrelated-dir", type: "directory", mtimeMs: stale },
        ],
      },
    );
    const result = await probeAgent(platform, config, { nocturneHome: home }, diagnostics);
    expect(result.ok).toBe(true);
    expect(state.deletedTargets.some((target) => target.includes("acp-probe-stale1"))).toBe(true);
    expect(state.deletedTargets.some((target) => target.includes("acp-probe-fresh1"))).toBe(false);
    expect(state.deletedTargets.some((target) => target.includes("acp-probe-notadir"))).toBe(false);
    expect(state.deletedTargets.some((target) => target.includes("unrelated-dir"))).toBe(false);
    // 本次探测目录仍以收尾 rm 删除
    expect(state.deletedTargets.some((target) => target.includes("acp-probe-FAKE01"))).toBe(true);
  });

  it("readdir 抛错时探测照常进行", async () => {
    const { platform, config, home } = createFakePlatform({ kind: "ok" }, { readdirError: true });
    const result = await probeAgent(platform, config, { nocturneHome: home });
    expect(result.ok).toBe(true);
  });

  it("清扫 rm 失败被忽略，不影响探测结果", async () => {
    const stale = Date.now() - 11 * 60 * 1000;
    // 前几次失败消费在清扫 rm 上（maxRetries:2 → 每个目录 3 次执行），收尾 rm 成功
    const { platform, config, home, state } = createFakePlatform(
      { kind: "ok" },
      {
        homeEntries: [{ name: "acp-probe-stuck", type: "directory", mtimeMs: stale }],
        rmFailures: Array.from({ length: 3 }, () => ({ code: "EBUSY" })),
      },
    );
    const result = await probeAgent(platform, config, { nocturneHome: home });
    expect(result.ok).toBe(true);
    // 清扫确实尝试过（失败了），但收尾目录删除成功
    expect(state.rmExecutions.some((call) => call.target.includes("acp-probe-stuck"))).toBe(true);
    expect(state.deletedTargets.some((target) => target.includes("acp-probe-FAKE01"))).toBe(true);
  });
});
