/**
 * 会话的 PR：识别新开的 PR、查询状态、移除与自动归档（ADR-0154）。
 * 会话的取得、归档与定时进程的判定由 core/index 注入；本模块不依赖 agent 与 tools。
 */
import { fsErrorCode, gitHubBranch, type Platform } from "../platform/index.js";
import {
  isPullRequestOpen,
  type SessionPullRequest,
  type SessionPullRequests,
} from "../protocol/pull-requests.js";
import type { DurableEvent } from "../protocol/index.js";
import {
  assertSafeSessionId,
  foldEvents,
  readLogReadonly,
  SessionError,
  type Session,
} from "../session/index.js";
import {
  createGitHubClient,
  GitHubCliError,
  PULL_REQUEST_BATCH,
  type GitHubClient,
  type PullRequestStatus,
} from "./github.js";
import {
  createsPullRequest,
  parsePullRequestUrl,
  pullRequestLines,
  type PullRequestLink,
} from "./links.js";
import { createPullRequestStore, type PullRequestRecord } from "./store.js";

/** 心跳间隔：定时进程的身份可能中途才取得，所以比检查间隔短 */
const HEARTBEAT_MS = 60_000;
/** 每 5 次心跳检查一次开着自动归档的会话 */
const CHECK_EVERY = 5;

interface SessionFacts {
  createdAt: number;
  cwd: string;
  archivable: boolean;
}

export interface PullRequestServiceOptions {
  platform: Platform;
  sessionsDir: string;
  assistantWorkspace: string;
  /** 本 Runtime 已打开的会话；没打开时改读日志 */
  openSession: (id: string) => { events: readonly DurableEvent[]; cwd: string } | undefined;
  archivedAt: (id: string) => Promise<string | undefined>;
  /** 走 ADR-0080 的归档接口；成功后由调用方通知 `archived` */
  archive: (id: string) => Promise<void>;
  /** 归档因会话正忙被拒，留到下次再试 */
  isBusyError: (error: unknown) => boolean;
  /** 本进程此刻是否负责定时任务 */
  enabled: () => boolean;
  record: (kind: string, data: Record<string, unknown>) => void;
  client?: GitHubClient | undefined;
  setInterval?: ((fn: () => void, ms: number) => () => void) | undefined;
}

export interface PullRequestService {
  /** 会话打开时挂上监听，认出其中新开的 PR */
  observe(session: Session): void;
  query(id: string, options?: { afterTurn?: boolean | undefined }): Promise<SessionPullRequests>;
  remove(id: string, url: string): Promise<SessionPullRequests>;
  setAutoArchive(id: string, enabled: boolean): Promise<SessionPullRequests>;
  /** 会话已归档（手动或自动）：关掉开关 */
  archived(id: string): Promise<void>;
  /** 开始定时检查，立即先查一次 */
  startChecks(): void;
  stopChecks(): void;
  /** 停止检查，结束正在运行的 gh，等写入落定 */
  close(): Promise<void>;
}

function realInterval(fn: () => void, ms: number): () => void {
  const timer = setInterval(fn, ms);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}

function isOpen(status: PullRequestStatus): boolean {
  return isPullRequestOpen(status);
}

export function createPullRequestService(options: PullRequestServiceOptions): PullRequestService {
  const { platform, sessionsDir } = options;
  const client = options.client ?? createGitHubClient(platform);
  const store = createPullRequestStore({
    platform,
    sessionsDir,
    onProblem: (sessionId, problem) => {
      options.record(`pull_requests.${problem}`, { sessionId });
    },
  });
  const closing = new AbortController();
  /** 上次查到的状态：查询失败时已有的行照旧 */
  const statuses = new Map<string, PullRequestStatus>();
  /** 会话当前分支的 PR；scope 是目录加分支，换了就不再沿用 */
  const branches = new Map<string, { scope: string; link?: PullRequestLink | undefined }>();
  /** 子会话 → 父会话 */
  const parents = new Map<string, string>();
  const closedFacts = new Map<string, { version: string; facts: SessionFacts }>();
  const queries = new Map<
    string,
    { current: Promise<SessionPullRequests>; next?: Promise<SessionPullRequests> | undefined }
  >();
  const background = new Set<Promise<unknown>>();
  /** 正在进行的定时检查及其涉及的会话 */
  let check: { ids: Set<string>; done: Promise<void> } | undefined;
  let stopTimer: (() => void) | undefined;

  function track<T>(work: Promise<T>): Promise<T> {
    background.add(work);
    const settle = (): void => {
      background.delete(work);
    };
    work.then(settle, settle);
    return work;
  }

  function failed(stage: "branch" | "status", error: unknown): void {
    if (closing.signal.aborted) return;
    options.record("pull_requests.query_failed", {
      stage,
      reason: error instanceof GitHubCliError ? error.reason : "error",
      ...(error instanceof GitHubCliError && error.exitCode !== undefined
        ? { exitCode: error.exitCode }
        : {}),
    });
  }

  // ── 会话 ──

  function factsOf(created: DurableEvent | undefined, cwd: string): SessionFacts {
    if (created?.type !== "session.created")
      throw new SessionError("session_log_corrupt", "日志第一行不是 session.created");
    const { parent, assistant, suite } = created.payload;
    return {
      createdAt: Date.parse(created.time),
      cwd: assistant !== undefined ? options.assistantWorkspace : cwd,
      archivable: parent === undefined && assistant === undefined && suite?.role !== "coordinator",
    };
  }

  function logPath(id: string): string {
    assertSafeSessionId(id);
    return platform.paths.join(sessionsDir, `${id}.jsonl`);
  }

  async function facts(id: string): Promise<SessionFacts> {
    const open = options.openSession(id);
    if (open !== undefined) return factsOf(open.events[0], open.cwd);
    // 只读观察的会话：日志没变就不重读
    const path = logPath(id);
    const stat = await platform.fs.stat(path).catch(() => undefined);
    const version = `${stat?.size}:${stat?.mtimeMs}`;
    const cached = closedFacts.get(id);
    if (stat !== undefined && cached?.version === version) return cached.facts;
    const { events } = await readLogReadonly(platform.fs, path, id);
    const state = foldEvents(events);
    const value = factsOf(events[0], state.config.worktree?.current ?? state.meta.cwd);
    closedFacts.set(id, { version, facts: value });
    return value;
  }

  // ── 会话里新开的 PR ──

  function observe(session: Session): void {
    const parent = session.state().meta.parent?.sessionId;
    if (parent !== undefined) parents.set(session.id, parent);
    const creating = new Set<string>();
    session.subscribe((event) => {
      if (event.type === "tool.started") {
        // 按工具声明的权限主体认出命令执行，不看工具名
        if (!event.payload.subjects.some((subject) => subject.kind === "shell")) return;
        const command = (event.payload.input as { command?: unknown } | undefined)?.command;
        if (typeof command === "string" && createsPullRequest(command))
          creating.add(event.payload.callId);
      } else if (event.type === "tool.completed" && creating.delete(event.payload.callId)) {
        const links = pullRequestLines(event.payload.modelContent);
        if (links.length > 0) void track(addPulls(session.id, links));
      }
    });
  }

  async function rootOf(id: string): Promise<string> {
    let root = id;
    const seen = new Set<string>();
    while (!seen.has(root)) {
      seen.add(root);
      const parent = parents.get(root) ?? (await parentInLog(root));
      if (parent === undefined) break;
      parents.set(root, parent);
      root = parent;
    }
    return root;
  }

  async function parentInLog(id: string): Promise<string | undefined> {
    const events =
      options.openSession(id)?.events ??
      (await readLogReadonly(platform.fs, logPath(id), id)).events;
    const first = events[0];
    return first?.type === "session.created" ? first.payload.parent?.sessionId : undefined;
  }

  async function addPulls(id: string, links: readonly PullRequestLink[]): Promise<void> {
    try {
      await store.update(await rootOf(id), (record) => withPulls(record, links));
    } catch (error) {
      options.record("pull_requests.record_failed", {
        sessionId: id,
        error: fsErrorCode(error) ?? "error",
      });
    }
  }

  function withPulls(
    record: PullRequestRecord,
    links: readonly PullRequestLink[],
  ): PullRequestRecord {
    const removed = new Set(record.removed.map((link) => link.key));
    return {
      ...record,
      pulls: [...record.pulls, ...links.filter((link) => !removed.has(link.key))],
    };
  }

  // ── 查询 ──

  /** 分批查状态；一批失败不影响其他批。只返回这次查到的 */
  async function fetchStatuses(
    links: readonly PullRequestLink[],
  ): Promise<Map<string, PullRequestStatus>> {
    const fresh = new Map<string, PullRequestStatus>();
    const unique = [...new Map(links.map((link) => [link.key, link])).values()];
    for (let at = 0; at < unique.length; at += PULL_REQUEST_BATCH) {
      if (closing.signal.aborted) break;
      try {
        const batch = unique.slice(at, at + PULL_REQUEST_BATCH);
        for (const [key, status] of await client.statuses(batch, closing.signal))
          fresh.set(key, status);
      } catch (error) {
        failed("status", error);
      }
    }
    for (const [key, status] of fresh) statuses.set(key, status);
    return fresh;
  }

  /** 会话创建之前就合并或关闭的是旧 PR */
  function belongs(pull: { open: boolean; closedAt?: string | undefined }, createdAt: number) {
    return pull.open || (pull.closedAt !== undefined && Date.parse(pull.closedAt) >= createdAt);
  }

  async function branchLink(
    id: string,
    session: SessionFacts,
  ): Promise<PullRequestLink | undefined> {
    const branch = await gitHubBranch(session.cwd);
    if (branch === null) {
      branches.delete(id);
      return undefined;
    }
    const scope = `${session.cwd}\0${branch}`;
    if (branches.get(id)?.scope !== scope) branches.delete(id);
    try {
      const found = await client.branch(session.cwd, closing.signal);
      const link =
        found !== undefined && belongs(found, session.createdAt) ? found.link : undefined;
      branches.set(id, { scope, link });
    } catch (error) {
      failed("branch", error);
    }
    return branches.get(id)?.link;
  }

  async function refresh(id: string, afterTurn: boolean): Promise<SessionPullRequests> {
    const session = await facts(id);
    if (closing.signal.aborted) return view(id, session);
    if (check?.ids.has(id) === true) await check.done;
    const branch = await branchLink(id, session);
    const record = await store.read(id);
    const removed = new Set(record.removed.map((link) => link.key));
    const fresh = await fetchStatuses(
      [...record.pulls, ...(branch !== undefined ? [branch] : [])].filter(
        (link) => !removed.has(link.key),
      ),
    );
    const branchStatus = branch !== undefined ? fresh.get(branch.key) : undefined;
    if (afterTurn && branch !== undefined && branchStatus !== undefined && isOpen(branchStatus))
      await addPulls(id, [branch]);
    await archiveIfSettled(id, fresh);
    return view(id, session);
  }

  function query(
    id: string,
    { afterTurn = false }: { afterTurn?: boolean | undefined } = {},
  ): Promise<SessionPullRequests> {
    assertSafeSessionId(id);
    const active = queries.get(id);
    if (active === undefined) {
      const entry: NonNullable<ReturnType<typeof queries.get>> = {
        current: track(refresh(id, afterTurn)),
      };
      queries.set(id, entry);
      const settle = (): void => {
        if (entry.next === undefined) queries.delete(id);
      };
      entry.current.then(settle, settle);
      return entry.current;
    }
    // 正在进行的那次可能早于这一轮结束，轮次后的查询排在它后面再查一次
    if (!afterTurn) return active.next ?? active.current;
    active.next ??= active.current
      .catch(() => undefined)
      .then(() => {
        queries.delete(id);
        return query(id, { afterTurn: true });
      });
    return active.next;
  }

  /** 用内存里的状态拼出要显示的行；不运行 gh */
  async function view(id: string, session: SessionFacts): Promise<SessionPullRequests> {
    const record = await store.read(id);
    const removed = new Set(record.removed.map((link) => link.key));
    const items = new Map<string, SessionPullRequest>();
    const add = (link: PullRequestLink, accept: (status: PullRequestStatus) => boolean): void => {
      const status = statuses.get(link.key);
      if (status === undefined || !accept(status)) return;
      if (removed.has(link.key) || removed.has(status.link.key)) return;
      if (items.has(status.link.key)) return;
      items.set(status.link.key, {
        url: status.link.url,
        number: status.number,
        title: status.title,
        state: status.state,
        ...(status.checks !== undefined ? { checks: status.checks } : {}),
      });
    };
    for (const link of record.pulls) add(link, () => true);
    const branch = branches.get(id)?.link;
    if (branch !== undefined)
      add(branch, (status) =>
        belongs({ open: isOpen(status), closedAt: status.closedAt }, session.createdAt),
      );
    const rank = (item: SessionPullRequest): number => (isPullRequestOpen(item) ? 0 : 1);
    return {
      items: [...items.values()].sort(
        (a, b) => rank(a) - rank(b) || b.number - a.number || a.url.localeCompare(b.url),
      ),
      ...(session.archivable ? { autoArchive: record.autoArchive } : {}),
    };
  }

  // ── 自动归档 ──

  /** 查不到状态的按未合并算：不能据此归档或关掉开关 */
  function maybeOpen(link: PullRequestLink): boolean {
    const status = statuses.get(link.key);
    return status === undefined || isOpen(status);
  }

  async function switchOff(id: string): Promise<void> {
    await store.update(id, (record) => ({ ...record, autoArchive: false }));
  }

  /** 只认这次查到的状态；失败只记诊断，开关保留到下次 */
  async function archiveIfSettled(
    id: string,
    fresh: ReadonlyMap<string, PullRequestStatus>,
  ): Promise<void> {
    try {
      const record = await store.read(id);
      if (!record.autoArchive) return;
      if ((await options.archivedAt(id)) !== undefined) {
        await switchOff(id);
        return;
      }
      const settled =
        record.pulls.length > 0 &&
        record.pulls.every((link) => {
          const status = fresh.get(link.key);
          return status !== undefined && !isOpen(status);
        });
      if (settled && !closing.signal.aborted) await options.archive(id);
    } catch (error) {
      if (options.isBusyError(error)) return;
      options.record("pull_requests.auto_archive_failed", {
        sessionId: id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function sessionMissing(id: string): Promise<boolean> {
    if (options.openSession(id) !== undefined) return false;
    try {
      await platform.fs.stat(logPath(id));
      return false;
    } catch (error) {
      return fsErrorCode(error) === "ENOENT";
    }
  }

  async function checkAll(ids: Set<string>): Promise<void> {
    const links: PullRequestLink[] = [];
    for (const id of await store.list()) {
      try {
        if (await sessionMissing(id)) {
          await store.delete(id);
          continue;
        }
        const record = await store.read(id);
        // 概览正在查的会话由那次查询判断，同一会话不同时查两次
        if (!record.autoArchive || queries.has(id)) continue;
        if ((await options.archivedAt(id)) !== undefined) {
          await switchOff(id);
          continue;
        }
        if (queries.has(id)) continue;
        ids.add(id);
        links.push(...record.pulls);
      } catch (error) {
        options.record("pull_requests.check_failed", {
          sessionId: id,
          error: fsErrorCode(error) ?? "error",
        });
      }
    }
    if (links.length === 0) return;
    const fresh = await fetchStatuses(links);
    for (const id of ids) await archiveIfSettled(id, fresh);
  }

  function runCheck(): void {
    if (check !== undefined || closing.signal.aborted) return;
    const ids = new Set<string>();
    const done = track(
      checkAll(ids).catch((error: unknown) => {
        options.record("pull_requests.check_failed", { error: fsErrorCode(error) ?? "error" });
      }),
    );
    check = { ids, done };
    void done.then(() => {
      check = undefined;
    });
  }

  return {
    observe,
    query,
    async remove(id, url) {
      const link = parsePullRequestUrl(url);
      if (link === undefined) throw new SessionError("invalid_command", "不是 GitHub PR 链接");
      const session = await facts(id);
      await store.update(id, (record) => {
        // 仓库改名后，记录里的旧链接和返回的规范链接指向同一个 PR
        const same = (item: PullRequestLink): boolean =>
          item.key === link.key || statuses.get(item.key)?.link.key === link.key;
        const pulls = record.pulls.filter((item) => !same(item));
        return {
          pulls,
          removed: [...record.removed, link, ...record.pulls.filter(same)],
          autoArchive: record.autoArchive && pulls.some(maybeOpen),
        };
      });
      return view(id, session);
    },
    async setAutoArchive(id, enabled) {
      const session = await facts(id);
      if (enabled && !session.archivable)
        throw new SessionError("invalid_command", "这个会话不能归档");
      if (enabled) {
        // 当前分支的 PR 一并记下，切换分支后仍能查到
        const shown = (await view(id, session)).items.flatMap(
          (item) => parsePullRequestUrl(item.url) ?? [],
        );
        await store.update(id, (record) => {
          const known = new Set(
            record.pulls.map((link) => statuses.get(link.key)?.link.key ?? link.key),
          );
          const next = withPulls(
            record,
            shown.filter((link) => !known.has(link.key)),
          );
          return { ...next, autoArchive: next.pulls.some(maybeOpen) };
        });
      } else await switchOff(id);
      return view(id, session);
    },
    archived: switchOff,
    startChecks() {
      if (stopTimer !== undefined || closing.signal.aborted) return;
      let beats = 0;
      const beat = (): void => {
        if (!options.enabled()) {
          beats = 0;
          return;
        }
        // 刚成为定时进程时立即查一次
        if (beats % CHECK_EVERY === 0) runCheck();
        beats += 1;
      };
      stopTimer = (options.setInterval ?? realInterval)(beat, HEARTBEAT_MS);
      beat();
    },
    stopChecks() {
      stopTimer?.();
      stopTimer = undefined;
    },
    async close() {
      stopTimer?.();
      stopTimer = undefined;
      closing.abort();
      while (background.size > 0) await Promise.allSettled([...background]);
      await store.settle();
    },
  };
}
