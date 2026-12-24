/**
 * 经本机 `gh` 查询 PR（ADR-0154 第 6 节）。不保存也不读取 GitHub 凭据。
 * 失败抛 `GitHubCliError`，只带原因，不带命令输出。
 */
import type { Platform } from "../platform/index.js";
import type { PullRequestChecks, PullRequestState } from "../protocol/pull-requests.js";
import { parsePullRequestUrl, type PullRequestLink } from "./links.js";

export interface PullRequestStatus {
  /** GitHub 返回的规范链接；仓库改名后可能与查询用的不同 */
  link: PullRequestLink;
  number: number;
  title: string;
  state: PullRequestState;
  closedAt?: string | undefined;
  checks?: PullRequestChecks | undefined;
}

export interface BranchPullRequest {
  link: PullRequestLink;
  open: boolean;
  closedAt?: string | undefined;
}

export type GitHubCliFailure = "unavailable" | "exit" | "timeout" | "cancelled" | "invalid_output";

export class GitHubCliError extends Error {
  constructor(
    readonly reason: GitHubCliFailure,
    readonly exitCode?: number | null,
  ) {
    super(`gh ${reason}`);
    this.name = "GitHubCliError";
  }
}

/** `gh` 的两种只读查询；测试可以替换 */
export interface GitHubClient {
  /** 工作目录当前分支对应的 PR；没有则 undefined */
  branch(cwd: string, signal: AbortSignal): Promise<BranchPullRequest | undefined>;
  /** 按链接的 key 返回查到的状态；查不到的不在结果里 */
  statuses(
    links: readonly PullRequestLink[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, PullRequestStatus>>;
}

const TIMEOUT_MS = 20_000;
/** 一次 GraphQL 请求查多少个 PR */
export const PULL_REQUEST_BATCH = 50;

const FRAGMENT =
  "fragment f on PullRequest{number title url state isDraft closedAt commits(last:1){nodes{commit{statusCheckRollup{state}}}}}";

const CHECKS: Readonly<Record<string, PullRequestChecks>> = {
  SUCCESS: "passed",
  FAILURE: "failed",
  ERROR: "failed",
  PENDING: "pending",
  EXPECTED: "pending",
};

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function parseObject(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null) return value as Record<string, unknown>;
  } catch {
    // 落到下面统一报错
  }
  throw new GitHubCliError("invalid_output");
}

function parseStatus(value: unknown): PullRequestStatus | undefined {
  const link = parsePullRequestUrl(field(value, "url"));
  const number = field(value, "number");
  const title = field(value, "title");
  const raw = field(value, "state");
  if (link === undefined || typeof number !== "number" || typeof title !== "string")
    return undefined;
  const state: PullRequestState | undefined =
    raw === "MERGED"
      ? "merged"
      : raw === "CLOSED"
        ? "closed"
        : raw === "OPEN"
          ? field(value, "isDraft") === true
            ? "draft"
            : "open"
          : undefined;
  if (state === undefined) return undefined;
  const closedAt = field(value, "closedAt");
  const nodes = field(field(value, "commits"), "nodes");
  const rollup = field(
    field(field(Array.isArray(nodes) ? nodes.at(-1) : undefined, "commit"), "statusCheckRollup"),
    "state",
  );
  const checks =
    (state === "open" || state === "draft") && typeof rollup === "string"
      ? CHECKS[rollup]
      : undefined;
  return {
    link,
    number,
    title,
    state,
    ...(typeof closedAt === "string" ? { closedAt } : {}),
    ...(checks !== undefined ? { checks } : {}),
  };
}

export function createGitHubClient(
  platform: Platform,
  options: { timeoutMs?: number | undefined } = {},
): GitHubClient {
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;

  async function run(
    args: string[],
    input: { cwd?: string | undefined; stdin?: string | undefined; signal: AbortSignal },
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const { signal } = input;
    const aborted = (): boolean => signal.aborted;
    if (aborted()) throw new GitHubCliError("cancelled");
    const child = platform.process.spawnPipe("gh", args, {
      cwd: input.cwd ?? platform.homeDir(),
      env: {
        GH_PROMPT_DISABLED: "1",
        GH_NO_UPDATE_NOTIFIER: "1",
        GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
        GIT_TERMINAL_PROMPT: "0",
        NO_COLOR: "1",
      },
      // 会改变查询对象或输出格式的用户变量不带给 gh
      envStrip: ["GH_REPO", "GH_HOST", "GH_DEBUG", "GH_FORCE_TTY", "CLICOLOR_FORCE"],
    });
    let release: () => void = () => undefined;
    const stopped = new Promise<"timeout" | "cancelled">((resolve) => {
      const timer = setTimeout(() => {
        resolve("timeout");
      }, timeoutMs);
      const onAbort = (): void => {
        resolve("cancelled");
      };
      signal.addEventListener("abort", onAbort, { once: true });
      release = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      };
    });
    const collect = async (): Promise<{ code: number | null; stdout: string; stderr: string }> => {
      const readStdout = async (): Promise<string> => {
        const chunks: Buffer[] = [];
        for await (const chunk of child.stdoutRaw) chunks.push(chunk);
        return Buffer.concat(chunks).toString("utf8");
      };
      const readStderr = async (): Promise<string> => {
        let text = "";
        for await (const chunk of child.stderr) text += chunk;
        return text;
      };
      const [stdout, stderr, exit] = await Promise.all([readStdout(), readStderr(), child.wait()]);
      return { code: exit.code, stdout, stderr };
    };
    const finished = collect();
    finished.catch(() => undefined);
    try {
      child.stdin.write(input.stdin ?? "");
      child.stdin.end();
      const result = await Promise.race([finished, stopped]);
      if (typeof result === "string") {
        // 等整棵进程树结束再返回：Runtime 关闭后不留子进程
        await child.kill();
        child.detachOutput();
        throw new GitHubCliError(result);
      }
      if (child.spawnError !== undefined) throw new GitHubCliError("unavailable");
      return result;
    } finally {
      release();
    }
  }

  return {
    async branch(cwd, signal) {
      const result = await run(["pr", "view", "--json", "url,state,closedAt"], { cwd, signal });
      if (result.code !== 0) {
        if (/no pull requests found/i.test(result.stderr)) return undefined;
        throw new GitHubCliError("exit", result.code);
      }
      const value = parseObject(result.stdout);
      const link = parsePullRequestUrl(value.url);
      // 企业版或其他主机上的 PR 不处理
      if (link === undefined) return undefined;
      return {
        link,
        open: value.state === "OPEN",
        ...(typeof value.closedAt === "string" ? { closedAt: value.closedAt } : {}),
      };
    },
    async statuses(links, signal) {
      const found = new Map<string, PullRequestStatus>();
      if (links.length === 0) return found;
      const names = links.map((_, index) => `p${index}`);
      const query = `query(${names.map((name) => `$${name}:URI!`).join(",")}){${names
        .map((name) => `${name}:resource(url:$${name}){...f}`)
        .join(" ")}} ${FRAGMENT}`;
      const variables = Object.fromEntries(names.map((name, index) => [name, links[index]?.url]));
      // 整个请求体走标准输入：链接只作为 GraphQL 变量，不进命令行也不进查询文字
      const result = await run(["api", "graphql", "--hostname", "github.com", "--input", "-"], {
        stdin: JSON.stringify({ query, variables }),
        signal,
      });
      let data: unknown;
      try {
        data = field(parseObject(result.stdout), "data");
      } catch (error) {
        if (result.code !== 0) throw new GitHubCliError("exit", result.code);
        throw error;
      }
      // 部分 PR 无权访问时退出码非零，但其余的数据仍然可用
      if (typeof data !== "object" || data === null)
        throw new GitHubCliError(result.code !== 0 ? "exit" : "invalid_output", result.code);
      for (const [index, link] of links.entries()) {
        const status = parseStatus(field(data, `p${index}`));
        if (status !== undefined) found.set(link.key, status);
      }
      return found;
    },
  };
}
