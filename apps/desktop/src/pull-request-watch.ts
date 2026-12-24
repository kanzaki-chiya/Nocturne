/**
 * 会话概览里 PR 的查询时机（ADR-0154 第 5 节）：只在概览可见且窗口在前台时查询；进入会话、
 * 打开概览、回到窗口和每轮结束各查一次，还有未合并的 PR 时每分钟再查一次。
 * 查询在途时的合并由 Runtime 负责；这里只保证旧会话的结果不落到新会话上。
 */
import { isPullRequestOpen, type SessionPullRequests } from "@nocturne/core/protocol";
import type { RpcClient } from "@nocturne/rpc/client";

export const PULL_REQUEST_POLL_MS = 60_000;

type PullRequestRuntime = Pick<
  RpcClient["runtime"],
  "sessionPullRequests" | "removeSessionPullRequest" | "setSessionPullRequestAutoArchive"
>;

export interface PullRequestContext {
  runtime: PullRequestRuntime | undefined;
  sessionId: string | null;
  /** 概览可见，且窗口在前台 */
  visible: boolean;
}

export class PullRequestWatcher {
  private ctx: PullRequestContext = { runtime: undefined, sessionId: null, visible: false };
  /** 各会话上次的结果：再次进入会话时先显示它，查询失败时也保留 */
  private readonly results = new Map<string, SessionPullRequests>();
  private readonly listeners = new Set<() => void>();
  private version = 0;
  /** 换会话、换连接或卸载时递增：之前发出的请求作废 */
  private generation = 0;
  private pending = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  readonly getVersion = (): number => this.version;

  resultFor(sessionId: string): SessionPullRequests | undefined {
    return this.results.get(sessionId);
  }

  private get active(): boolean {
    const { runtime, sessionId, visible } = this.ctx;
    return !this.disposed && runtime !== undefined && sessionId !== null && visible;
  }

  setContext(next: PullRequestContext): void {
    const wasActive = this.active;
    const changed = this.ctx.runtime !== next.runtime || this.ctx.sessionId !== next.sessionId;
    this.ctx = next;
    if (changed) this.invalidate();
    if (!this.active) this.clearTimer();
    else if (changed || !wasActive) this.query(false);
  }

  /** 当前会话的一轮刚结束 */
  turnCompleted(): void {
    if (this.active) this.query(true);
  }

  remove(url: string): void {
    this.request((runtime, sessionId) => runtime.removeSessionPullRequest({ sessionId, url }));
  }

  setAutoArchive(enabled: boolean): void {
    this.request((runtime, sessionId) =>
      runtime.setSessionPullRequestAutoArchive({ sessionId, enabled }),
    );
  }

  private query(afterTurn: boolean): void {
    this.request((runtime, sessionId) =>
      runtime.sessionPullRequests({ sessionId, ...(afterTurn ? { afterTurn } : {}) }),
    );
  }

  /** 失败不提示，已有的行照旧（ADR-0154 第 6 节） */
  private request(
    send: (runtime: PullRequestRuntime, sessionId: string) => Promise<SessionPullRequests>,
  ): void {
    const { runtime, sessionId } = this.ctx;
    if (this.disposed || runtime === undefined || sessionId === null) return;
    this.clearTimer();
    this.pending += 1;
    const generation = this.generation;
    const settle = (result?: SessionPullRequests): void => {
      if (generation !== this.generation) return;
      this.pending -= 1;
      if (result !== undefined) {
        this.results.set(sessionId, result);
        this.version += 1;
        for (const listener of [...this.listeners]) listener();
      }
      this.schedule(sessionId);
    };
    send(runtime, sessionId).then(settle, () => {
      settle();
    });
  }

  private schedule(sessionId: string): void {
    if (!this.active || this.pending > 0 || this.timer !== undefined) return;
    if (this.results.get(sessionId)?.items.some(isPullRequestOpen) !== true) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.query(false);
    }, PULL_REQUEST_POLL_MS);
  }

  private invalidate(): void {
    this.generation += 1;
    this.pending = 0;
    this.clearTimer();
  }

  private clearTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** 卸载：停止补查并丢弃在途响应。StrictMode 会在同一实例上先卸载再挂载，所以可 revive */
  dispose(): void {
    this.disposed = true;
    this.invalidate();
  }

  revive(): void {
    if (!this.disposed) return;
    this.disposed = false;
    if (this.active) this.query(false);
  }
}
