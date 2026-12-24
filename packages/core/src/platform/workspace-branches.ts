import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import { promisify } from "node:util";
import { basename, dirname, join, relative, resolve } from "node:path";

const runFile = promisify(execFile);

function hasGitMarker(workspace: string): boolean {
  let current = resolve(workspace);
  for (;;) {
    if (existsSync(join(current, ".git"))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

async function git(
  cwd: string,
  args: string[],
  timeout = 4000,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  try {
    const { stdout } = await runFile("git", args, {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout,
      maxBuffer: 1024 * 1024,
      ...(env ? { env } : {}),
    });
    return stdout;
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr;
    if (stderr) throw new Error(stderr);
    throw error;
  }
}

/** 展开配置的工作树根目录（支持 `~/` 与当前平台绝对路径）；留空返回 undefined。 */
export function resolveWorktreeRootPath(
  configured: string | undefined,
  homeDir: string = os.homedir(),
): string | undefined {
  const trimmed = configured?.trim() ?? "";
  if (trimmed === "") return undefined;
  if (trimmed === "~") return resolve(homeDir);
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homeDir, trimmed.slice(2));
  }
  return resolve(trimmed);
}

/**
 * 创建工作树前获取上游更新：仅更新远端跟踪引用（`refs/remotes/*`），不修改任何本地分支或工作区。
 * 无 remote 时安全跳过；离线或远端失败时抛出明确可恢复的错误。
 */
export async function fetchUpstreamRefs(
  repoRoot: string,
  timeoutMs = 30_000,
): Promise<{ fetched: boolean; remotes: string[] }> {
  const remotesRaw = await git(repoRoot, ["remote"], 4000);
  const remotes = remotesRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (remotes.length === 0) return { fetched: false, remotes: [] };
  const nonInteractiveEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
  };
  try {
    await git(repoRoot, ["fetch", "--all", "--prune"], timeoutMs, nonInteractiveEnv);
    return { fetched: true, remotes };
  } catch (error) {
    const detail = error instanceof Error ? error.message.trim() : String(error);
    throw new Error(
      `创建工作树前获取上游更新失败：${detail || "无法连接远端仓库"}。请检查网络后重试，或在设置 › 工作树中关闭「创建工作树前始终获取上游更新」。`,
    );
  }
}

export async function gitRepository(workspace: string): Promise<string | null> {
  if (!hasGitMarker(workspace)) return null;
  try {
    return resolve((await git(workspace, ["rev-parse", "--show-toplevel"])).trim());
  } catch {
    return null;
  }
}

/**
 * Resolve the main repository root for a workspace directory.
 * Linked git worktrees resolve back to the main repository containing the shared `.git` directory;
 * bare repositories and non-git directories return null so callers fall back to `workspaceRoot`.
 */
export async function gitMainRepository(workspace: string): Promise<string | null> {
  if (!hasGitMarker(workspace)) return null;
  try {
    const out = await git(workspace, [
      "rev-parse",
      "--is-bare-repository",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    const lines = out.trim().split(/\r?\n/);
    if (lines.length < 2) return null;
    const [isBare, rawCommonDir] = lines;
    if (isBare?.trim() === "true") return null;
    const commonDir = rawCommonDir?.trim();
    if (!commonDir) return null;
    const resolved = resolve(commonDir);
    if (basename(resolved).toLowerCase() !== ".git") return null;
    return dirname(resolved);
  } catch {
    return null;
  }
}

export async function gitCurrentBranch(workspace: string): Promise<string | null> {
  if (!hasGitMarker(workspace)) return null;
  try {
    const name = (await git(workspace, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    if (name !== "HEAD") return name || null;
    const hash = (await git(workspace, ["rev-parse", "--verify", "HEAD"])).trim();
    return /^[0-9a-f]{40,64}$/i.test(hash) ? hash.slice(0, 8) : null;
  } catch {
    return null;
  }
}

/** 远程地址指向 github.com：https、ssh 与 scp 三种写法，可带用户名 */
export function isGitHubRemote(url: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^/@\s]+@)?(?:www\.|ssh\.)?github\.com[:/]/i.test(url);
}

/** 当前分支名；不是 Git 仓库、没有指向 github.com 的远程或不在分支上时为 null（ADR-0154 §6） */
export async function gitHubBranch(workspace: string): Promise<string | null> {
  if (!hasGitMarker(workspace)) return null;
  try {
    const remotes = await git(workspace, ["remote", "-v"]);
    if (!remotes.split(/\r?\n/).some((line) => isGitHubRemote(line.split(/\s+/)[1] ?? "")))
      return null;
    return (await git(workspace, ["symbolic-ref", "--quiet", "--short", "HEAD"])).trim() || null;
  } catch {
    return null;
  }
}

function resolveDefaultBaseRef(
  localBranches: ReadonlySet<string>,
  originHeadRaw: string | null,
): string | null {
  if (localBranches.has("main")) return "main";
  const trimmed = originHeadRaw?.trim() ?? "";
  if (trimmed.startsWith("refs/remotes/origin/")) {
    const target = trimmed.slice("refs/remotes/origin/".length);
    if (target && target !== "HEAD") {
      return localBranches.has(target) ? target : `origin/${target}`;
    }
  }
  if (localBranches.has("master")) return "master";
  return null;
}

export async function gitWorkspaceBranches(
  workspace: string,
  repository: string,
): Promise<{
  current: string | null;
  branches: { name: string; worktree?: string }[];
  defaultBranch: string | null;
}> {
  const [current, names, worktrees, originHead] = await Promise.all([
    gitCurrentBranch(workspace),
    git(workspace, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]),
    git(workspace, ["worktree", "list", "--porcelain", "-z"]),
    git(workspace, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]).catch(() => null),
  ]);
  const occupied = new Map<string, string>();
  let path: string | undefined;
  for (const line of worktrees.split("\0")) {
    if (line.startsWith("worktree ")) path = line.slice(9);
    if (line.startsWith("branch refs/heads/") && path !== undefined)
      occupied.set(line.slice(18), path);
  }
  const branchList = names.split(/\r?\n/).filter(Boolean);
  const localSet = new Set(branchList);
  return {
    current,
    defaultBranch: resolveDefaultBaseRef(localSet, originHead),
    branches: branchList.map((name) => {
      const worktree = occupied.get(name);
      const key = (value: string) =>
        process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value);
      return {
        name,
        ...(worktree !== undefined && key(worktree) !== key(repository) ? { worktree } : {}),
      };
    }),
  };
}

export async function validateGitBranchName(workspace: string, branch: string): Promise<void> {
  await git(workspace, ["check-ref-format", "--branch", branch]);
  // Prefixing the ref makes checkout-history expressions literal so Git rejects them itself.
  if (/@\{-[0-9]+\}/.test(branch))
    await git(workspace, ["check-ref-format", "--branch", `refs/heads/${branch}`]);
}

export async function gitSwitchBranch(
  workspace: string,
  branch: string,
  create: boolean,
): Promise<void> {
  await validateGitBranchName(workspace, branch);
  await git(workspace, create ? ["switch", "-c", branch, "--"] : ["switch", "--", branch], 60000);
}

async function sessionWorktreeDirectory(
  repoReal: string,
  dirName: string,
  sessionRoot?: string,
): Promise<string> {
  const customRoot = resolveWorktreeRootPath(sessionRoot);
  if (customRoot === undefined) {
    return resolve(dirname(repoReal), `${basename(repoReal)}-wt`, dirName);
  }
  const repoName = basename(repoReal);
  const candidate = resolve(customRoot, repoName, dirName);
  // 若同名仓库已在自定义根下占用该路径但归属不同主仓库，按仓库路径哈希消歧避免覆盖
  if (existsSync(candidate)) {
    const owner = await gitMainRepository(candidate).catch(() => null);
    const key = (value: string) =>
      process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value);
    if (owner !== null && key(owner) !== key(repoReal)) {
      const suffix = createHash("sha256").update(key(repoReal)).digest("hex").slice(0, 6);
      return resolve(customRoot, `${repoName}-${suffix}`, dirName);
    }
  }
  return candidate;
}

/**
 * 新会话分支解析与工作树准备（ADR-0085）：
 * - 选当前分支：返回 undefined（不建工作树，留在项目目录）
 * - 选已在某个工作树检出的分支：返回该工作树（含子目录映射）
 * - 选已有未检出分支：在配置的新会话根目录或 `<repoParent>/<repoName>-wt/<branchWithHyphen>` 建工作树检出该分支
 * - 新建分支（create = true）：从基准分支（main → origin/HEAD → master）开出并在上述位置建工作树
 * - 开启 fetchBeforeCreate 时仅在需要新建工作树前执行 `git fetch`，更新远端跟踪引用而不改动本地分支
 */
export async function prepareSessionBranchWorktree(input: {
  projectCwd: string;
  branch: string;
  create: boolean;
  sessionRoot?: string | undefined;
  fetchBeforeCreate?: boolean | undefined;
}): Promise<
  | {
      targetCwd: string;
      branch: string;
      repository: string;
      createdWorktreeRoot?: string | undefined;
      ownsBranch: boolean;
    }
  | undefined
> {
  const repoRoot = await gitRepository(input.projectCwd);
  if (repoRoot === null) throw new Error("Project directory is not a git repository");
  await validateGitBranchName(repoRoot, input.branch);

  const repoReal = await realpath(repoRoot).catch(() => resolve(repoRoot));
  const mainRepo = (await gitMainRepository(repoReal)) ?? repoReal;
  const mainRepoReal = await realpath(mainRepo).catch(() => resolve(mainRepo));
  const projectReal = await realpath(input.projectCwd).catch(() => resolve(input.projectCwd));
  const subRel = relative(repoReal, projectReal);
  const pathKey = (value: string) =>
    process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value);

  let info = await gitWorkspaceBranches(projectReal, repoReal);
  let localBranches = new Set(info.branches.map((b) => b.name));

  let worktreeRoot: string;
  let createdWorktreeRoot: string | undefined;
  let ownsBranch = false;
  if (input.create) {
    if (localBranches.has(input.branch)) {
      throw new Error(`分支已存在：${input.branch}`);
    }
    if (input.fetchBeforeCreate === true) {
      await fetchUpstreamRefs(repoReal);
      info = await gitWorkspaceBranches(projectReal, repoReal);
      localBranches = new Set(info.branches.map((b) => b.name));
    }
    const baseRef = info.defaultBranch;
    if (baseRef === null) {
      throw new Error("无法确定新建分支的基准分支（未找到 main、origin/HEAD 或 master）");
    }
    const dirName = input.branch.replaceAll("/", "-");
    if (!dirName || dirName === "." || dirName === "..") {
      throw new Error(`无效的分支目录名：${input.branch}`);
    }
    worktreeRoot = await sessionWorktreeDirectory(mainRepoReal, dirName, input.sessionRoot);
    if (existsSync(worktreeRoot)) {
      throw new Error(`目标工作树目录已存在：${worktreeRoot}`);
    }
    await mkdir(dirname(worktreeRoot), { recursive: true });
    await git(repoReal, ["worktree", "add", "-b", input.branch, worktreeRoot, baseRef], 60000);
    createdWorktreeRoot = await realpath(worktreeRoot).catch(() => resolve(worktreeRoot));
    ownsBranch = true;
  } else {
    if (info.current === input.branch) {
      return undefined;
    }
    const matched = info.branches.find((b) => b.name === input.branch);
    if (matched === undefined) {
      throw new Error(`分支不存在：${input.branch}`);
    }
    if (matched.worktree !== undefined) {
      worktreeRoot = matched.worktree;
    } else {
      if (input.fetchBeforeCreate === true) {
        await fetchUpstreamRefs(repoReal);
      }
      const dirName = input.branch.replaceAll("/", "-");
      if (!dirName || dirName === "." || dirName === "..") {
        throw new Error(`无效的分支目录名：${input.branch}`);
      }
      worktreeRoot = await sessionWorktreeDirectory(mainRepoReal, dirName, input.sessionRoot);
      if (existsSync(worktreeRoot)) {
        throw new Error(`目标工作树目录已存在且不是分支 ${input.branch} 的工作树：${worktreeRoot}`);
      }
      await mkdir(dirname(worktreeRoot), { recursive: true });
      await git(repoReal, ["worktree", "add", worktreeRoot, input.branch], 60000);
      createdWorktreeRoot = await realpath(worktreeRoot).catch(() => resolve(worktreeRoot));
    }
  }

  const realWorktreeRoot = await realpath(worktreeRoot).catch(() => resolve(worktreeRoot));
  const targetCwd = subRel ? resolve(realWorktreeRoot, subRel) : realWorktreeRoot;
  const targetStat = await stat(targetCwd).catch(() => undefined);
  if (!targetStat?.isDirectory()) {
    throw new Error(`Target worktree is missing subdirectory ${subRel}: ${targetCwd}`);
  }
  const realTargetCwd = await realpath(targetCwd).catch(() => resolve(targetCwd));
  if (pathKey(realTargetCwd) === pathKey(projectReal)) {
    return undefined;
  }
  const actualBranch = (await gitCurrentBranch(realTargetCwd)) ?? input.branch;
  return {
    targetCwd: realTargetCwd,
    branch: actualBranch,
    repository: mainRepoReal,
    ...(createdWorktreeRoot !== undefined ? { createdWorktreeRoot } : {}),
    ownsBranch,
  };
}

export async function gitWorktrees(workspace: string): Promise<string[]> {
  if (!hasGitMarker(workspace)) return [];
  try {
    const out = await git(workspace, ["worktree", "list", "--porcelain", "-z"]);
    return out
      .split("\0")
      .flatMap((line) => (line.startsWith("worktree ") ? [resolve(line.slice(9))] : []));
  } catch {
    return [];
  }
}
