/**
 * 假的 `gh`（ADR-0154 测试用）：放在 PATH 最前面的真实可执行文件，按 state.json 回答，
 * 把每次调用记进 calls.jsonl。不访问网络。
 */
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface FakePull {
  number: number;
  title?: string;
  state?: "OPEN" | "MERGED" | "CLOSED";
  isDraft?: boolean;
  closedAt?: string;
  /** statusCheckRollup.state；缺省表示没有检查 */
  checks?: "SUCCESS" | "FAILURE" | "ERROR" | "PENDING" | "EXPECTED";
  /** 仓库改名后返回的规范链接 */
  url?: string;
}

export interface FakeReply {
  stdout?: string;
  stderr?: string;
  code?: number;
  /** 不退出，直到被结束 */
  hang?: boolean;
}

export interface FakeGhState {
  /** 链接 → PR；不在表里的返回 null，"other" 表示链接指向仓库或 issue */
  pulls?: Record<string, FakePull | "other">;
  /** 分支 → PR 链接；不在表里的报「no pull requests found」 */
  branches?: Record<string, string>;
  /** 无权访问的链接：值为 null、附带 errors、退出码 1，其余照常返回 */
  denied?: string[];
  view?: FakeReply;
  graphql?: FakeReply;
  create?: FakeReply;
}

export interface FakeGhCall {
  args: string[];
  cwd: string;
  stdin: string;
  pid: number;
  prompt: string | null;
}

export interface FakeGh {
  dir: string;
  /** 放在最前面的 PATH */
  path: string;
  set(state: FakeGhState): void;
  calls(kind?: "view" | "graphql" | "create"): FakeGhCall[];
  dispose(): void;
}

const SCRIPT = `
import { appendFileSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
const dir = import.meta.dirname;
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(path.join(dir, "state.json"), "utf8"));
const api = args[0] === "api";
const stdin = api ? readFileSync(0, "utf8") : "";
appendFileSync(path.join(dir, "calls.jsonl"), JSON.stringify({
  args, cwd: process.cwd(), stdin, pid: process.pid, prompt: process.env.GH_PROMPT_DISABLED ?? null,
}) + "\\n");
const reply = (value) => {
  if (value.hang) { setInterval(() => {}, 1000); return; }
  process.stdout.write(value.stdout ?? "");
  process.stderr.write(value.stderr ?? "");
  process.exitCode = value.code ?? 0;
};
const node = (url) => {
  const pull = state.pulls?.[url];
  if (pull === undefined || state.denied?.includes(url)) return null;
  if (pull === "other") return {};
  return {
    number: pull.number, title: pull.title ?? "PR " + pull.number, url: pull.url ?? url,
    state: pull.state ?? "OPEN", isDraft: pull.isDraft ?? false, closedAt: pull.closedAt ?? null,
    commits: { nodes: [{ commit: { statusCheckRollup: pull.checks ? { state: pull.checks } : null } }] },
  };
};
if (args[0] === "pr" && (args[1] === "create" || args[1] === "new")) reply(state.create ?? {});
else if (args[0] === "pr" && args[1] === "view") {
  if (state.view) reply(state.view);
  else {
    const branch = execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { encoding: "utf8" }).trim();
    const url = state.branches?.[branch];
    if (url === undefined) reply({ stderr: 'no pull requests found for branch "' + branch + '"\\n', code: 1 });
    else {
      const { state: value, closedAt } = node(url);
      reply({ stdout: JSON.stringify({ url, state: value, closedAt }) + "\\n" });
    }
  }
} else if (api) {
  if (state.graphql) reply(state.graphql);
  else {
    const { variables } = JSON.parse(stdin);
    const data = Object.fromEntries(Object.entries(variables).map(([name, url]) => [name, node(url)]));
    const denied = Object.values(variables).some((url) => state.denied?.includes(url));
    reply(denied
      ? { stdout: JSON.stringify({ data, errors: [{ type: "FORBIDDEN" }] }), stderr: "gh: Resource not accessible\\n", code: 1 }
      : { stdout: JSON.stringify({ data }) });
  }
} else reply({ stderr: "unexpected gh call\\n", code: 2 });
`;

export function createFakeGh(): FakeGh {
  const dir = mkdtempSync(path.join(tmpdir(), "nct-fake-gh-"));
  writeFileSync(path.join(dir, "gh.mjs"), SCRIPT);
  // POSIX 与 Git Bash 用无扩展名脚本，cmd、PowerShell 与 Runtime 用 .cmd
  const shell = path.join(dir, "gh");
  writeFileSync(shell, `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/gh.mjs" "$@"\n`);
  chmodSync(shell, 0o755);
  if (process.platform === "win32")
    writeFileSync(path.join(dir, "gh.cmd"), `@"${process.execPath}" "%~dp0gh.mjs" %*\r\n`);
  const log = path.join(dir, "calls.jsonl");
  const set = (state: FakeGhState): void => {
    writeFileSync(path.join(dir, "state.tmp"), JSON.stringify(state));
    renameSync(path.join(dir, "state.tmp"), path.join(dir, "state.json"));
  };
  set({});
  return {
    dir,
    path: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
    set,
    calls(kind) {
      const all = existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => JSON.parse(line) as FakeGhCall)
        : [];
      return all.filter(
        ({ args }) => kind === undefined || (args[0] === "api" ? "graphql" : args[1]) === kind,
      );
    },
    dispose() {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}
