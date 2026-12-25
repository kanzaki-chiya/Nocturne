import { userPendingCount } from "./assistant-ui";
import {
  createSessionView,
  replayPersistedSessionView,
  type MessageQuote,
  type ModelRef,
  type PendingInputsSnapshot,
  type ReasoningEffort,
  type RewindMode,
  type RuntimeEvent,
  type SessionView,
  type SuiteRecord,
  type TurnChanges,
  type TurnChangeDiff,
  type WorkModeName,
} from "@nocturne/core/protocol";
import {
  RpcError,
  trackSessionView,
  type RpcClient,
  type RpcSession,
  type SessionOpened,
  type SessionHistoryBoundary,
  type SessionViewTracker,
} from "@nocturne/rpc/client";

import type { ComposerSubmit } from "./Composer";
import {
  createConversationPresentation,
  type ConversationPresentation,
} from "./conversation-presentation";
import { shouldRefreshConversation } from "./reply-updates";
import { CompactionFeedbackStore, runSessionCompaction } from "./compaction-feedback";
import { validateDraftAttachments } from "./draft-attachments";
import {
  acceptOutgoing,
  bindPending,
  draftTextOf,
  dropOutgoing,
  emptyOutgoing,
  nextLocalId,
  pushOutgoing,
  reconcileOutgoing,
  retargetOutgoing,
  submitBody,
  userSeqs,
  type LocalOutgoing,
  type OutgoingBook,
} from "./outgoing";
import { rememberSentKeys } from "./local-sends";
import { syncShellSnapshot } from "./shell-snapshot";
import type { SessionStatus } from "./session-tree";

/**
 * 单后台（ADR-0051）：整个窗口共用一个 nctrn 后台。池子自行取普通对话
 * 工作区作为后台 cwd；会话的工作区随会话参数走。
 */
export interface ConversationBackendPool {
  ensure(): Promise<RpcClient>;
  get(): RpcClient | undefined;
}

export interface OpenConversation {
  session: RpcSession;
  client: RpcClient;
  workspace: string;
  view: SessionView;
  boundary?: SessionHistoryBoundary | undefined;
  skipHistory?: boolean;
  lastUsed?: number;
  historyNeedsReplay?: boolean;
  warnings: string[];
  busy: boolean;
  /** `trackSessionView` 完成前为 true；状态栏和控件在此期间不随回放条目刷新。 */
  replaying?: boolean;
  /** 崩溃前的视图在续接期间仍可展示。 */
  restoringDead?: true;
  turnChanges: Map<number, TurnChanges>;
  presentation?: ConversationPresentation;
  changeDiffs: Map<string, Promise<TurnChangeDiff>>;
  /**
   * 待发输入快照（ADR-0070）：运行中插话与排队。临时状态、不写日志，所以在
   * 订阅后单独取一次 `session.pendingInputs()` 对齐，之后随 `input.pending` 更新。
   */
  pendingInputs: PendingInputsSnapshot;
  /** 本会话 permission.requested 的 callId → 是否带 ruleSuggestion（Core 证据，用于模式规则匹配预览） */
  ruleEligibleCalls?: Map<string, boolean>;
  /** 点发送后、正式条目到达前的本地消息与待发行 */
  outgoing: OutgoingBook;
  /** 本地待发行在 Core 返回 id 之前被撤回 */
  outgoingCancels: Set<string>;
  /** 本地待发行在快照到达前被改过的文本 */
  outgoingPatches: Map<string, { mode?: "steer" | "queue"; text?: string }>;
  tracker?: SessionViewTracker;
  /** 关闭已经撤下订阅，重新接入前不能继续操作此句柄。 */
  unsubscribed?: boolean;
  /**
   * 所在后台已退出（崩溃或被强杀）：会话保留在 opened 里等「重启后台」恢复，
   * view 冻结在退出前的状态；session/client 句柄属于死进程，不能再用。
   * 恢复路径：resumeBackend 逐个 resumeSession 并以 view.lastSeq 续接订阅。
   */
  dead?: boolean;
  /** 每次视图折叠后回调（send 用来等待 Turn 被接受） */
  readonly listeners: Set<() => void>;
}

interface CachedConversation {
  id: string;
  workspace: string;
  view: SessionView;
  boundary: SessionHistoryBoundary;
  lastUsed: number;
  ruleEligibleCalls: Map<string, boolean> | undefined;
  keys: OutgoingBook["keys"];
  turnChanges: Map<number, TurnChanges>;
  presentation: ConversationPresentation;
}

interface ResumeSends {
  token: number;
  opening: Promise<void>;
  workspace: string;
  items: LocalOutgoing[];
  invalidated?: true;
}

const RECENT_HISTORY_LIMIT = 5;

export function conversationStatus(entry: Pick<OpenConversation, "view" | "busy">): SessionStatus {
  if (
    entry.view.pendingPermission !== undefined ||
    entry.view.pendingSubagentPermissions.length > 0 ||
    entry.view.pendingQuestion !== undefined
  ) {
    return "pending";
  }
  return entry.busy || entry.view.currentTurn !== undefined || entry.view.status !== "idle"
    ? "running"
    : "idle";
}

/** 非空闲（运行中或等待确认）的会话数；装更新前据此决定是否先确认 */
export function activeConversationCount(entries: Iterable<OpenConversation>): number {
  let count = 0;
  for (const entry of entries) if (conversationStatus(entry) !== "idle") count += 1;
  return count;
}

/** 全部打开会话里还没发出的待发输入条数（退出前的提醒用，ADR-0070 §6） */
export function pendingInputCount(entries: Iterable<OpenConversation>): number {
  let count = 0;
  for (const entry of entries) {
    count += userPendingCount(entry.pendingInputs.items);
    count += entry.outgoing.items.filter((item) => item.place === "pending").length;
  }
  return count;
}

/** 会话切换串行；Turn 不占切换队列，后台中的其他会话仍可继续运行。 */
export interface CreateSessionChoice {
  /** 草稿选中的模型；undefined 时回落后台默认模型 */
  model?: ModelRef | string | undefined;
  agent?: { recipe: string };
  reasoningEffort?: string;
  permissionPreset?: string;
  /** 新会话目标分支（ADR-0085） */
  branch?: { name: string; create?: boolean } | undefined;
}

interface DraftSendTarget {
  kind: "draft";
  token: number;
  workspace: string;
  previousWorkspace: string | null;
  creation?: Promise<OpenConversation>;
}

type SendTarget =
  { kind: "session"; entry: OpenConversation; archiveRevision: number } | DraftSendTarget;

export interface RejectedDraft {
  workspace: string;
  text: string;
  attachments: ComposerSubmit["attachments"];
  workMode?: WorkModeName | undefined;
  error: string;
}

/**
 * 打开失败的记录。code 取 RPC 错误的 data.code（RpcError.code），界面按它
 * 分支，不匹配文案：invalid_model 进「换模型」卡片，其余是「打开会话失败 + 重试」。
 * model 是这次打开携带的替代模型（换模型后仍失败时卡片沿用这个选择）。
 * disabled/disabledModel 来自 Core 的结构化错误（ADR-0054）：区分「已停用」
 * 与「已删除」，卡片据此给「重新启用」入口。
 */
export interface OpenError {
  message: string;
  workspace: string;
  code?: string;
  model?: ModelRef | string;
  disabled?: "provider" | "model";
  disabledModel?: ModelRef;
  /**
   * ADR-0054 §3 双重停用：disabled === "model" 且其服务商也被停用时为 true；
   * 一键「重新启用」需同时恢复服务商与模型（只读 Core 错误字段，不另判停用）。
   */
  providerDisabled?: boolean;
}

/**
 * 等到这条提交被接受，或在接受前失败。
 * 监听在注册后再查一次，避免视图更新落在检查和注册之间再也等不到。
 * 接受之后 Turn 自己的失败不算拒收，不把草稿放回去。
 */
function waitAccepted(
  entry: OpenConversation,
  baseline: number,
  submission: Promise<unknown>,
): Promise<void> {
  const accepted = () =>
    entry.view.currentTurn !== undefined || entry.view.entries.length > baseline;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      entry.listeners.delete(listener);
      if (error !== undefined && !accepted()) reject(error);
      else resolve();
    };
    const listener = () => {
      if (accepted()) finish();
    };
    entry.listeners.add(listener);
    if (accepted()) finish();
    submission.then(
      () => {
        finish();
      },
      (error: unknown) => {
        finish(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function openError(error: unknown, workspace: string, model?: ModelRef | string): OpenError {
  return {
    message: error instanceof Error ? error.message : String(error),
    workspace,
    ...(error instanceof RpcError ? { code: error.code } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(error instanceof RpcError && error.disabled !== undefined
      ? { disabled: error.disabled }
      : {}),
    ...(error instanceof RpcError && error.model !== undefined
      ? { disabledModel: error.model }
      : {}),
    ...(error instanceof RpcError && error.providerDisabled === true
      ? { providerDisabled: true as const }
      : {}),
  };
}

function completionSignal(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export class Conversations {
  private readonly history = new Map<string, CachedConversation>();
  private historyPreview:
    (CachedConversation & { displayView: SessionView; discarded?: true }) | undefined;
  private selectedOpening: { id: string; token: number; promise: Promise<void> } | undefined;
  private readonly resumeSends = new Map<string, ResumeSends>();
  private readonly archiveRequests = new Map<string, Promise<void>>();

  get cachedSelection(): CachedConversation | undefined {
    const preview = this.openingPreview;
    return preview?.discarded === true ? undefined : preview;
  }

  get openingPreview() {
    return this.historyPreview?.id === this.selectedId ? this.historyPreview : undefined;
  }

  displayedOutgoing(id: string): OutgoingBook {
    const active = this.selected;
    const preview = this.openingPreview;
    const base =
      active?.session.id === id
        ? active.outgoing
        : {
            ...emptyOutgoing(),
            ...(preview?.id === id ? { keys: preview.keys } : {}),
          };
    const sends = this.resumeSends.get(id);
    return sends === undefined || sends.invalidated === true || sends.items.length === 0
      ? base
      : { ...base, items: [...base.items, ...sends.items] };
  }

  private setHistoryPreview(cached: CachedConversation | undefined): void {
    this.historyPreview =
      cached === undefined
        ? undefined
        : {
            ...cached,
            displayView: {
              ...cached.view,
              entries: [...cached.view.entries],
              status: "idle",
              currentTurn: undefined,
              pendingPermission: undefined,
              pendingQuestion: undefined,
              pendingSubagentPermissions: [],
              live: { assistants: [], tools: [] },
            },
          };
  }

  pruneHistory(keep: (id: string, workspace: string) => boolean): void {
    for (const [id, entry] of this.opened) {
      if (!keep(id, entry.workspace)) entry.skipHistory = true;
    }
    for (const [id, item] of this.history) {
      if (!keep(id, item.workspace)) this.history.delete(id);
    }
    for (const [id, sends] of this.resumeSends) {
      if (!keep(id, sends.workspace)) sends.invalidated = true;
    }
    const preview = this.historyPreview;
    if (preview !== undefined && !keep(preview.id, preview.workspace)) {
      this.historyPreview = undefined;
      this.changed();
    }
  }

  private cacheHistory(entry: OpenConversation): void {
    const id = entry.session.id;
    const { boundary } = entry;
    if (entry.skipHistory === true || boundary?.seq !== entry.view.lastSeq) return;
    const view =
      entry.historyNeedsReplay === true || entry.view.backgroundShells.length > 0
        ? replayPersistedSessionView(entry.view)
        : entry.view;
    view.live = { assistants: [], tools: [] };
    view.notices = [];
    view.retry = undefined;
    view.mcpServers = {};
    const presentation = entry.presentation ?? createConversationPresentation();
    if (presentation.fileRefs.size > 0) {
      const messages = new Set(view.entries.map((entry) => entry.key));
      for (const key of presentation.fileRefs.keys()) {
        if (!messages.has(key)) presentation.fileRefs.delete(key);
      }
    }
    this.history.delete(id);
    this.history.set(id, {
      id,
      workspace: entry.workspace,
      view,
      boundary,
      lastUsed: entry.lastUsed ?? 0,
      ruleEligibleCalls: entry.ruleEligibleCalls,
      keys: entry.outgoing.keys,
      turnChanges: entry.turnChanges,
      presentation,
    });
    if (this.history.size > RECENT_HISTORY_LIMIT) {
      const oldest = [...this.history.values()].reduce((first, item) =>
        item.lastUsed < first.lastUsed ? item : first,
      );
      this.history.delete(oldest.id);
    }
  }
  readonly opened = new Map<string, OpenConversation>();
  selectedId: string | null = null;
  draftWorkspace: string | null = null;
  /**
   * 正在执行「打开」的会话 id：界面据此显示「正在打开…」占位。
   * 只有最后一次点击的目标保留这个标记（open 的 token 守卫）。
   */
  openingId: string | null = null;
  /**
   * 最近一次打开失败按会话记录（消息、工作区与错误码）：该会话的占位区
   * 按错误码显示「换模型」卡片或错误与「重试」，不退回上一个会话。
   */
  readonly openErrors = new Map<string, OpenError>();
  /**
   * 新会话在 Core 接受前被拒：界面回到草稿页时取走，把文字和附件放回输入框。
   * 已有会话的拒收由仍挂着的输入框自己恢复。
   */
  private readonly rejectedDrafts = new WeakMap<ComposerSubmit, RejectedDraft>();
  private draftSendTarget: DraftSendTarget | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly sessionOperations = new Map<string, Promise<void>>();
  private readonly mutating = new Map<string, Promise<unknown>>();
  private readonly reattaching = new Map<string, Promise<void>>();
  private readonly archiveRevisions = new WeakMap<OpenConversation, number>();
  private readonly archiving = new Set<string>();
  private skipCloseWait: (() => void) | undefined;
  /** 每次 open 递增；被更新的点击取代的打开在串行队列里直接跳过 */
  private openToken = 0;
  /**
   * 还有活着的 agent 浏览器标签的会话（desktop-browser.md 第 7 节）：空闲且没被选中也不关，
   * 否则关会话会撤销绑定、连带关掉 agent 标签，切回来标签就没了。
   */
  private agentSessions: ReadonlySet<string> = new Set();
  /**
   * 常开会话（助理当前段，ADR-0147）：从启动起一直订阅，用于通知与侧栏的「待确认」；
   * 空闲且没被选中也不关。删除助理后旧段移出，按原规则关闭。
   */
  private pinned: ReadonlySet<string> = new Set();

  /** 桌面手动 `/compact` 反馈与耗时（ADR-0123），按会话 id 归属并在空闲关闭后保留 */
  readonly compaction: CompactionFeedbackStore;

  constructor(
    private readonly pool: ConversationBackendPool,
    private readonly plainWorkspace: () => string | null,
    private readonly changed: () => void,
    private readonly failed: (error: unknown) => void,
    /**
     * 会话事件（ADR-0056）：`live` 为 false 的是订阅起始时间之前的旧回放
     * （重放、打开历史会话），`live` 为 true 的是本次运行实时到达的事件——
     * 含订阅响应返回后的全部事件与回放窗口期内新产生的 durable
     * （event.time >= 订阅起始，恢复补写 recovered:true 也透出 live=true，
     * 由 decideNotification/sessionMarkFor 按 recovered 挡掉）。通知判定据此
     * 只认本次运行实时到达的事件。
     */
    private readonly onEvent?: (sessionId: string, event: RuntimeEvent, live: boolean) => void,
    compaction: CompactionFeedbackStore = new CompactionFeedbackStore(),
  ) {
    this.compaction = compaction;
  }

  get selected(): OpenConversation | undefined {
    if (this.selectedId === null) return undefined;
    const entry = this.opened.get(this.selectedId);
    if (
      entry?.dead !== true &&
      (entry?.unsubscribed === true || (entry?.replaying === true && entry.restoringDead !== true))
    ) {
      return undefined;
    }
    return entry;
  }

  private serial<T>(action: () => T | Promise<T>): Promise<T> {
    const next = this.queue.then(action);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private sessionOperation<T>(id: string, action: () => Promise<T>): Promise<T> {
    const result = (this.sessionOperations.get(id) ?? Promise.resolve()).then(action);
    const done = result.then(
      () => undefined,
      () => undefined,
    );
    this.sessionOperations.set(id, done);
    void done.then(() => {
      if (this.sessionOperations.get(id) === done) this.sessionOperations.delete(id);
    });
    return result;
  }

  afterClosing<T>(id: string, action: () => Promise<T>): Promise<T> {
    return this.sessionOperation(id, async () => {
      let pending = this.closing.get(id) ?? this.reattaching.get(id);
      while (pending !== undefined) {
        await pending.catch(() => undefined);
        pending = this.closing.get(id) ?? this.reattaching.get(id);
      }
      try {
        const mutation = action();
        this.mutating.set(id, mutation);
        return await mutation;
      } finally {
        this.mutating.delete(id);
        const entry = this.opened.get(id);
        if (entry !== undefined) this.checkIdle(entry);
      }
    });
  }

  archive(id: string, action: () => Promise<void>): Promise<void> {
    const archived = this.afterClosing(id, async () => {
      this.archiving.add(id);
      try {
        await action();
        const entry = this.opened.get(id);
        if (entry !== undefined)
          this.archiveRevisions.set(entry, (this.archiveRevisions.get(entry) ?? 0) + 1);
        this.pruneHistory((cachedId) => cachedId !== id);
      } finally {
        this.archiving.delete(id);
      }
    });
    this.archiveRequests.set(id, archived);
    const clear = () => {
      if (this.archiveRequests.get(id) === archived) this.archiveRequests.delete(id);
    };
    void archived.then(clear, clear);
    return archived;
  }

  private async waitForClose(id: string): Promise<void> {
    // A failed close leaves an unready entry; openWith can reattach or resume it.
    await this.closing.get(id)?.catch(() => undefined);
  }

  private checkIdle(entry: OpenConversation): void {
    void this.serial(() => {
      void this.closeIfIdle(entry).catch(this.failed);
      return Promise.resolve();
    });
  }

  /**
   * 把会话句柄接入 opened 并订阅视图。
   * continuity：后台重启后的续接——沿用崩溃前的 view（保持当前浏览位置），
   * 订阅从 view.lastSeq 之后回放，崩溃前写入但未送达的事件也会补上。
   */
  private async attach(
    client: RpcClient,
    workspace: string,
    result: { session: RpcSession; opened: Pick<SessionOpened, "warnings"> },
    continuity?: {
      view: SessionView;
      afterSeq: number;
      ruleEligibleCalls?: Map<string, boolean>;
      boundary?: SessionHistoryBoundary;
      keys?: OutgoingBook["keys"];
      turnChanges?: Map<number, TurnChanges>;
      presentation?: ConversationPresentation;
      restoringDead?: true;
    },
    retryingClose?: OpenConversation,
  ): Promise<OpenConversation> {
    const entry: OpenConversation = {
      client,
      workspace,
      session: result.session,
      view: continuity?.view ?? createSessionView(),
      boundary: continuity?.boundary ?? retryingClose?.boundary,
      lastUsed: this.openToken,
      warnings: result.opened.warnings,
      busy: false,
      replaying: true,
      ...(continuity?.restoringDead === true ? { restoringDead: true } : {}),
      turnChanges:
        continuity?.turnChanges ?? retryingClose?.turnChanges ?? new Map<number, TurnChanges>(),
      presentation:
        continuity?.presentation ?? retryingClose?.presentation ?? createConversationPresentation(),
      changeDiffs: new Map(),
      pendingInputs: { items: [], paused: false },
      ruleEligibleCalls: continuity?.ruleEligibleCalls ?? new Map<string, boolean>(),
      outgoing:
        continuity?.keys === undefined ? emptyOutgoing() : { items: [], keys: continuity.keys },
      outgoingCancels: new Set(),
      outgoingPatches: new Map(),
      listeners: new Set(),
    };
    this.opened.set(entry.session.id, entry);
    // 订阅时间边界：trackSessionView 响应返回前到达的分两种——旧回放（live=false）
    // 与回放期间的新事件（live=true）。服务端语义是先挂监听+缓冲再推回放，
    // 响应返回前无法靠「是否返回」区分两者，只能看事件时间：durable 的 time 是
    // 后端写入时生成（与本机同一时钟），早于订阅起始的是旧回放，起始时刻及之后
    // （含同 ms，取 >=）是回放窗口期内新产生的 permission.requested/turn.completed。
    // ephemeral（runtime.status/question）从不回放，订阅期间到达天然实时。
    // 恢复补写的 turn.completed（recovered:true）时间也是新的，按 live=true 透出，
    // 由 App 侧 decideNotification/sessionMarkFor 按 recovered 挡掉（不提醒不留痕）。
    // time 缺失或非法按回放处理（宁可漏提醒，不误报）。无需变协议。
    const subscribeStart = Date.now();
    let subscribed = false;
    let pendingRevision = 0;
    const seenMcpServers = new Set<string>();
    const isLive = (event: RuntimeEvent): boolean => {
      if (subscribed) return true;
      if (!("seq" in event)) return event.eseq !== 0;
      const at = Date.parse(event.time);
      if (Number.isNaN(at)) return false;
      return at >= subscribeStart;
    };
    try {
      const subscribe = (afterSeq = 0, boundary?: SessionHistoryBoundary) =>
        trackSessionView(
          entry.session,
          (_view, event) => {
            if ("seq" in event)
              entry.boundary = { seq: event.seq, type: event.type, time: event.time };
            else if (
              event.type === "ensemble.member_updated" ||
              event.type === "suite.thread_updated" ||
              event.type === "tool.progress"
            ) {
              entry.historyNeedsReplay = true;
            }
            // 待发输入的完整快照：临时事件不回放，订阅后另有一次性对齐
            if (event.type === "input.pending") {
              pendingRevision += 1;
              entry.pendingInputs = event.payload;
            } else if (event.type === "mcp.server") {
              seenMcpServers.add(event.payload.name);
            } else if (event.type === "permission.requested") {
              (entry.ruleEligibleCalls ??= new Map()).set(
                event.payload.callId,
                event.payload.ruleSuggestion !== undefined,
              );
            } else if (event.type === "context.compacted") {
              this.compaction.reconcile(entry.session.id, entry.view.entries);
            }
            if (entry.replaying !== true && shouldRefreshConversation(entry.view, event)) {
              this.syncOutgoing(entry);
              for (const listener of entry.listeners) listener();
              this.changed();
              this.checkIdle(entry);
            }
            const live = isLive(event);
            // 外部 agent 会话的一轮以 external.turn_completed 结束（ADR-0138 2026-12-22 修订 §5）
            if (
              live &&
              (event.type === "turn.completed" || event.type === "external.turn_completed")
            )
              void this.refreshTurnChanges(entry);
            this.onEvent?.(entry.session.id, event, live);
          },
          {
            view: entry.view,
            afterSeq,
            ...(boundary !== undefined ? { boundary } : {}),
          },
        );
      try {
        entry.tracker = await subscribe(continuity?.afterSeq, continuity?.boundary);
      } catch (error) {
        if (
          continuity?.boundary === undefined ||
          !(error instanceof RpcError) ||
          error.code !== "session_history_mismatch"
        )
          throw error;
        const preview = this.historyPreview;
        const presentation = { ...entry.presentation, fileRefs: new Map() };
        entry.presentation = presentation;
        entry.turnChanges = new Map();
        if (preview?.id === entry.session.id) {
          this.historyPreview = {
            ...preview,
            discarded: true,
            displayView: { ...preview.displayView, entries: [] },
            turnChanges: entry.turnChanges,
            presentation,
            keys: emptyOutgoing().keys,
          };
        }
        this.changed();
        entry.view = createSessionView();
        entry.boundary = undefined;
        entry.ruleEligibleCalls = new Map();
        entry.outgoing = emptyOutgoing();
        entry.tracker = await subscribe();
      }
      subscribed = true;
      entry.replaying = false;
      delete entry.restoringDead;
      this.syncOutgoing(entry);
      this.checkIdle(entry);
      this.compaction.reconcile(entry.session.id, entry.view.entries);
      void syncShellSnapshot(
        entry.session,
        entry.view,
        () =>
          this.opened.get(entry.session.id) === entry &&
          entry.dead !== true &&
          entry.unsubscribed !== true,
      )
        .then(() => {
          if (
            this.opened.get(entry.session.id) !== entry ||
            entry.dead === true ||
            entry.unsubscribed === true
          )
            return;
          for (const listener of entry.listeners) listener();
          this.changed();
        })
        .catch(() => undefined);
      // 待发输入是临时状态：订阅后单独取一次当前快照（与事件同形的整份快照，
      // 后到的覆盖先到的，天然幂等）。不挡打开，取回后再通知一次
      const requestedRevision = pendingRevision;
      void Promise.resolve()
        .then(() => entry.session.pendingInputs())
        .then((snapshot) => {
          // 请求在途期间收到更新快照时，以事件为准，避免旧响应覆盖新状态。
          if (
            this.opened.get(entry.session.id) !== entry ||
            entry.dead === true ||
            entry.unsubscribed === true ||
            pendingRevision !== requestedRevision
          )
            return;
          if (JSON.stringify(entry.pendingInputs) === JSON.stringify(snapshot)) return;
          entry.pendingInputs = snapshot;
          this.syncOutgoing(entry);
          this.checkIdle(entry);
          for (const listener of entry.listeners) listener();
          this.changed();
        })
        .catch(() => undefined);
      // MCP 服务器初始状态（如缓存命中进入 standby 的插件服务器）在订阅前已发出，
      // 订阅后取一次快照补齐尚未收到实时事件的条目。
      if (typeof entry.session.mcpServers === "function") {
        void Promise.resolve()
          .then(() => entry.session.mcpServers())
          .then((servers) => {
            if (
              this.opened.get(entry.session.id) !== entry ||
              entry.dead === true ||
              entry.unsubscribed === true
            )
              return;
            let updated = false;
            for (const server of servers) {
              if (server.state === "stopped" || seenMcpServers.has(server.name)) continue;
              const next = {
                state: server.state,
                toolCount: server.toolCount,
                ...(server.error !== undefined ? { error: server.error } : {}),
              };
              const prev = entry.view.mcpServers[server.name];
              if (
                prev?.state === next.state &&
                prev.toolCount === next.toolCount &&
                prev.error === next.error
              ) {
                continue;
              }
              entry.view.mcpServers[server.name] = next;
              updated = true;
            }
            if (!updated) return;
            for (const listener of entry.listeners) listener();
            this.changed();
          })
          .catch(() => undefined);
      }
      for (const listener of entry.listeners) listener();
      this.changed();
      await this.refreshTurnChanges(entry);
      return entry;
    } catch (error) {
      if (this.opened.get(entry.session.id) === entry) {
        if (retryingClose === undefined) this.opened.delete(entry.session.id);
        else this.opened.set(entry.session.id, retryingClose);
      }
      if (retryingClose === undefined) await entry.session.close().catch(this.failed);
      throw error;
    }
  }

  private async refreshTurnChanges(entry: OpenConversation): Promise<void> {
    if (entry.dead === true || entry.view.currentTurn !== undefined) return;
    const boundary = entry.view.lastSeq;
    try {
      const changes = await entry.session.turnChanges();
      if (
        this.opened.get(entry.session.id) !== entry ||
        conversationStatus(entry) === "pending" ||
        entry.view.lastSeq !== boundary
      )
        return;
      const next = new Map(changes.map((turn) => [turn.seq, turn]));
      for (const [seq, turn] of entry.turnChanges) {
        for (const file of turn.files) {
          const updated = next.get(seq)?.files.find((f) => f.path === file.path);
          if (
            !updated ||
            JSON.stringify([file.added, file.removed, file.approximate, file.unavailable]) !==
              JSON.stringify([
                updated.added,
                updated.removed,
                updated.approximate,
                updated.unavailable,
              ])
          )
            entry.changeDiffs.delete(JSON.stringify([seq, file.path]));
        }
      }
      if (JSON.stringify([...entry.turnChanges.values()]) === JSON.stringify(changes)) return;
      entry.turnChanges = next;
    } catch (error) {
      entry.turnChanges = new Map();
      entry.changeDiffs.clear();
      console.warn("[turnChanges] 查询失败", error);
    }
    this.changed();
  }

  turnChangeDiff(entry: OpenConversation, seq: number, path: string): Promise<TurnChangeDiff> {
    const key = JSON.stringify([seq, path]);
    let pending = entry.changeDiffs.get(key);
    if (!pending) {
      pending = entry.session.turnChangeDiff(seq, path);
      entry.changeDiffs.set(key, pending);
      void pending.catch(() => {
        if (entry.changeDiffs.get(key) === pending) entry.changeDiffs.delete(key);
      });
    }
    return pending;
  }

  /**
   * 选中并打开会话（ADR-0051）：选中立即生效，占位区显示「正在打开…」，
   * 会话就绪后内容替换占位。失败写 openErrors[id]，界面在该会话内显示
   * 错误与「重试」，不回退选中项。连续快速点击时 token 让被取代的打开
   * 在串行队列里跳过，先发出的请求晚返回不会覆盖界面。
   * model：会话记录的模型已无法解析（invalid_model）时携带的替代模型，原样
   * 交给 resumeSession，由 Core 先写 config_changed 再开放（sessions.md 4.2）。
   */
  open(id: string, workspace: string, force = false, model?: ModelRef | string): Promise<void> {
    return this.openWith(id, workspace, model, (client) =>
      client.runtime.resumeSession(id, {
        force,
        ...(model !== undefined ? { model } : {}),
      }),
    );
  }

  /**
   * 选中并打开组曲指挥会话（ADR-0097 §3.6）：经 `openSuite` 唤起指挥会话后按
   * 普通会话路径接入视图与事件流。
   */
  openSuite(suite: SuiteRecord, force = false, model?: ModelRef | string): Promise<void> {
    const workspace = suite.workspaces[0] ?? this.plainWorkspace() ?? "";
    return this.openWith(suite.coordinatorSessionId, workspace, model, (client) =>
      client.runtime.openSuite(suite.id, {
        force,
        ...(model !== undefined ? { model } : {}),
      }),
    );
  }

  private openWith(
    id: string,
    workspace: string,
    model: ModelRef | string | undefined,
    doOpen: (client: RpcClient) => Promise<{ session: RpcSession; opened: SessionOpened }>,
  ): Promise<void> {
    const token = ++this.openToken;
    this.skipCloseWait?.();
    const previous = this.selected;
    this.selectedId = id;
    this.draftWorkspace = null;
    this.openingId = id;
    this.openErrors.delete(id);
    this.setHistoryPreview(
      !this.opened.has(id) && this.pool.get()?.supportsSessionHistoryBoundary === true
        ? this.history.get(id)
        : undefined,
    );
    const skipped = completionSignal();
    this.skipCloseWait = skipped.resolve;
    const retained = () => this.resumeSends.get(id)?.token === token;
    const opening = this.sessionOperation(id, async () => {
      while ((token === this.openToken || retained()) && this.closing.has(id)) {
        const close = this.waitForClose(id);
        await (retained() ? close : Promise.race([close, skipped.promise]));
      }
      if (this.skipCloseWait === skipped.resolve) this.skipCloseWait = undefined;
      if (token !== this.openToken && !retained()) return;
      return this.serial(() => this.openSelected(token, id, workspace, model, doOpen));
    });
    this.selectedOpening = { id, token, promise: opening };
    this.changed();
    if (previous !== undefined && previous.session.id !== id) this.checkIdle(previous);
    return Promise.race([opening, skipped.promise]);
  }

  private async openSelected(
    token: number,
    id: string,
    workspace: string,
    model: ModelRef | string | undefined,
    doOpen: (client: RpcClient) => Promise<{ session: RpcSession; opened: SessionOpened }>,
  ): Promise<void> {
    const sends = this.resumeSends.get(id);
    if (token !== this.openToken && (sends?.token !== token || sends.invalidated === true)) return;
    const dead0 = this.opened.get(id);
    const dead = dead0?.dead === true ? dead0 : undefined;
    const target = dead?.workspace ?? workspace;
    try {
      let entry = dead0;
      if (entry?.unsubscribed === true && dead === undefined) {
        const unready = entry;
        try {
          entry = await this.attach(
            unready.client,
            unready.workspace,
            { session: unready.session, opened: { warnings: unready.warnings } },
            {
              view: unready.view,
              afterSeq: unready.view.lastSeq,
              ...(unready.ruleEligibleCalls !== undefined
                ? { ruleEligibleCalls: unready.ruleEligibleCalls }
                : {}),
            },
            unready,
          );
        } catch (error) {
          if (!(error instanceof RpcError && error.code === "unknown_session")) throw error;
          if (this.opened.get(id) === unready) this.opened.delete(id);
          entry = undefined;
        }
      }
      if (entry === undefined || dead !== undefined) {
        const client = await this.pool.ensure();
        const cached = this.history.get(id);
        this.history.delete(id);
        if (
          token === this.openToken &&
          cached !== undefined &&
          client.supportsSessionHistoryBoundary === true
        ) {
          if (this.historyPreview?.id !== id) {
            this.setHistoryPreview(cached);
            this.changed();
          }
        }
        const continuity =
          dead !== undefined
            ? { view: dead.view, afterSeq: dead.view.lastSeq, restoringDead: true as const }
            : cached !== undefined && client.supportsSessionHistoryBoundary === true
              ? {
                  view: cached.view,
                  afterSeq: cached.boundary.seq,
                  boundary: cached.boundary,
                  keys: cached.keys,
                  turnChanges: cached.turnChanges,
                  presentation: cached.presentation,
                  ...(cached.ruleEligibleCalls !== undefined
                    ? { ruleEligibleCalls: cached.ruleEligibleCalls }
                    : {}),
                }
              : undefined;
        if (continuity === undefined && this.historyPreview?.id === id) {
          this.historyPreview = undefined;
          this.changed();
        }
        const opened = await doOpen(client);
        entry = await this.attach(
          client,
          dead?.workspace ?? (opened.opened.meta.workspaceRoot || target),
          opened,
          continuity,
        );

        if (cached !== undefined && this.resumeSends.get(id)?.invalidated === true)
          entry.skipHistory = true;
      }
      // 已打开的会话（如提交被 invalid_model 拒绝后换模型）：直接 setModel，
      // 不重新 resume（ADR-0054 §4 的「重新启用 / 换模型继续」两条路共用）
      if (dead === undefined && model !== undefined) {
        await entry.session.setModel(model);
      }
      entry.lastUsed = token;
      this.openErrors.delete(id);
      // 打开期间被更新的点击取代：接上的会话不再被选中，按空闲路径关掉不留锁
      if (entry.session.id !== this.selectedId) {
        void this.closeIfIdle(entry).catch(this.failed);
      }
    } catch (error) {
      // attach 抛错时已删掉半成品条目：死会话放回原位，横幅仍可重试
      if (dead !== undefined && this.opened.get(id) === undefined) {
        this.opened.set(id, dead);
      }
      if (
        token === this.openToken ||
        sends?.token === token ||
        this.resumeSends.get(id)?.token === token
      )
        this.openErrors.set(id, openError(error, target, model));
      throw error;
    } finally {
      if (token === this.openToken) {
        this.openingId = null;
        this.historyPreview = undefined;
        this.selectedOpening = undefined;
      }
      this.changed();
    }
  }

  newConversation(workspace: string): Promise<void> {
    const token = ++this.openToken;
    this.skipCloseWait?.();
    return this.serial(() => {
      if (token !== this.openToken) return Promise.resolve();
      const previous = this.selected;
      this.selectedId = null;
      this.historyPreview = undefined;
      this.openingId = null;
      this.draftWorkspace = workspace;
      this.changed();
      if (previous !== undefined) void this.closeIfIdle(previous).catch(this.failed);
      return Promise.resolve();
    });
  }

  /**
   * 发一条消息（可带图片附件）。仅第一条消息才创建会话日志。
   * `createSession` 一返回就选中会话并挂上本地用户消息，不等 Core 接受；
   * 图片处理仍在后台的 `submit` 里进行。接受前拒绝则抛出，并撤掉本地消息
   * （新会话回到草稿页）。草稿选项里只有显式选过的字段写进 createSession。
   */
  async send(input: ComposerSubmit, create?: CreateSessionChoice): Promise<void> {
    if (this.openingPreview !== undefined) await this.sendAfterResume(input, "steer");
    else await this.submitBound(input, this.bindSendTarget(), create);
  }

  /**
   * 发送一条输入（ADR-0070）：空闲时走普通 `send`，Turn 进行中则入列。
   * 空闲还是入列在串行队列里判定，连发时第二条一定排在第一条置忙之后。
   * 输入框不等这个 Promise：它在调用前就清空。拒绝时抛出，输入框据此把草稿放回。
   */
  async submitInput(
    input: ComposerSubmit,
    mode: "steer" | "queue" = "steer",
    create?: CreateSessionChoice,
    /** 本地消息已挂上、会话已选中（新会话已建好）时回调，不等 Core 接受 */
    onStarted?: () => void,
    expectedSessionId?: string,
  ): Promise<boolean> {
    if (expectedSessionId !== undefined && this.selected?.session.id !== expectedSessionId) {
      throw new Error("页面会话已切换或断开");
    }
    if (expectedSessionId === undefined && this.openingPreview !== undefined) {
      await this.sendAfterResume(input, mode, onStarted);
    } else {
      await this.submitBound(
        input,
        this.bindSendTarget(),
        create,
        mode,
        onStarted,
        expectedSessionId,
      );
    }
    return true;
  }

  private async sendAfterResume(
    input: ComposerSubmit,
    mode: "steer" | "queue",
    onStarted?: () => void,
  ): Promise<void> {
    const preview = this.openingPreview;
    const opening = this.selectedOpening;
    if (preview === undefined || opening?.id !== preview.id) throw new Error("请先打开会话");
    const { id, workspace } = preview;
    const sends = this.resumeSends.get(id) ?? {
      token: opening.token,
      opening: opening.promise,
      workspace,
      items: [],
    };
    const optimistic: LocalOutgoing = {
      id: nextLocalId(),
      place: "turn",
      mode,
      input,
      draftText: draftTextOf(input),
      sentAt: new Date().toISOString(),
      excludeUserSeqs: [],
      excludePendingIds: [],
    };
    this.resumeSends.set(id, sends);
    sends.items.push(optimistic);
    this.changed();
    try {
      await sends.opening;
      let started: { completion: Promise<void> } | undefined;
      do {
        await this.archiveRequests.get(id)?.catch(() => undefined);
        started = await this.serial(() => {
          if (this.archiveRequests.has(id)) return undefined;
          const entry = this.opened.get(id);
          if (sends.invalidated === true || entry === undefined) throw new Error("请先打开会话");
          this.currentSendEntry(entry, this.archiveRevisions.get(entry) ?? 0);
          const queued = conversationStatus(entry) !== "idle" || entry.pendingInputs.paused;
          sends.items = sends.items.filter((item) => item !== optimistic);
          onStarted?.();
          if (!queued)
            return { completion: this.prepareTurn(input, entry, undefined, optimistic)() };
          const local = this.trackOutgoing(entry, input, "pending", mode, optimistic);
          this.changed();
          return { completion: this.finishEnqueue(entry, input, mode, local) };
        });
      } while (started === undefined);
      await started.completion;
    } finally {
      sends.items = sends.items.filter((item) => item !== optimistic);
      if (sends.items.length === 0 && this.resumeSends.get(id) === sends)
        this.resumeSends.delete(id);
      const entry = this.opened.get(id);
      if (entry !== undefined) this.checkIdle(entry);
      this.changed();
    }
  }

  private bindSendTarget(): SendTarget {
    if (this.selectedId !== null) {
      const entry = this.selected;
      if (entry?.restoringDead === true) throw new Error("会话所在的后台已退出，请先重启后台");
      if (entry !== undefined) {
        return { kind: "session", entry, archiveRevision: this.archiveRevisions.get(entry) ?? 0 };
      }
      throw new Error(this.openErrors.get(this.selectedId)?.message ?? "请先打开会话");
    }
    const workspace = this.draftWorkspace ?? this.plainWorkspace();
    if (workspace === null) throw new Error("普通对话工作区尚未就绪");
    const previous = this.draftSendTarget;
    if (previous?.token === this.openToken && previous.workspace === workspace) return previous;
    const target: DraftSendTarget = {
      kind: "draft",
      token: this.openToken,
      workspace,
      previousWorkspace: this.draftWorkspace,
    };
    this.draftSendTarget = target;
    return target;
  }

  private currentSendEntry(entry: OpenConversation, archiveRevision: number): OpenConversation {
    const id = entry.session.id;
    const current = this.opened.get(id);
    if (
      current === undefined ||
      current.unsubscribed === true ||
      this.archiving.has(id) ||
      (this.archiveRevisions.get(entry) ?? 0) !== archiveRevision
    ) {
      throw new Error("请先打开会话");
    }
    if (current.dead === true || current.restoringDead === true)
      throw new Error("会话所在的后台已退出，请先重启后台");
    if (current.replaying === true) throw new Error("请先打开会话");
    return current;
  }

  private async submitBound(
    input: ComposerSubmit,
    target: SendTarget,
    create: CreateSessionChoice | undefined,
    mode?: "steer" | "queue",
    onStarted?: () => void,
    expectedSessionId?: string,
  ): Promise<void> {
    const choice = create === undefined ? undefined : structuredClone(create);
    const start = (run: () => Promise<void>) => {
      onStarted?.();
      return { completion: run() };
    };
    try {
      const { completion } = await this.serial(async () => {
        if (
          expectedSessionId !== undefined &&
          (this.selectedId !== expectedSessionId ||
            target.kind !== "session" ||
            target.entry.dead === true)
        ) {
          throw new Error("页面会话已切换或断开");
        }
        let entry: OpenConversation;
        if (target.kind === "draft") {
          const creation = target.creation;
          if (creation === undefined) {
            target.creation = this.createDraftSession(target.workspace, choice);
            try {
              entry = await target.creation;
            } catch (error) {
              if (this.draftSendTarget === target) this.draftSendTarget = undefined;
              throw error;
            }
            return start(this.prepareTurn(input, entry, target));
          }
          entry = this.currentSendEntry(await creation, 0);
        } else {
          entry = this.currentSendEntry(target.entry, target.archiveRevision);
        }
        const queue =
          (mode !== undefined || target.kind === "draft") &&
          (conversationStatus(entry) !== "idle" || entry.pendingInputs.paused);
        if (!queue) return start(this.prepareTurn(input, entry));
        const enqueueMode = mode ?? "steer";
        const local = this.trackOutgoing(entry, input, "pending", enqueueMode);
        this.changed();
        return start(() => this.finishEnqueue(entry, input, enqueueMode, local));
      });
      await completion;
    } catch (error) {
      if (target.kind === "draft") this.rejectDraft(input, target.workspace, error);
      throw error;
    }
  }

  private async createDraftSession(
    workspace: string,
    create?: CreateSessionChoice,
  ): Promise<OpenConversation> {
    const client = await this.pool.ensure();
    const model =
      create?.model ?? (await client.runtime.defaultModel({ workspaceRoot: workspace }));
    if (model === undefined) throw new Error("尚未配置默认模型，请先用 nctrn setup 配置服务商");
    return this.attach(
      client,
      workspace,
      await client.runtime.createSession({
        // 会话的工作区随会话走（ADR-0051）：后台只有一个，项目会话
        // 用自己的目录做 cwd 与工作区根
        cwd: workspace,
        workspaceRoot: workspace,
        model,
        ...(create?.agent !== undefined ? { agent: create.agent } : {}),
        ...(create?.reasoningEffort !== undefined
          ? { reasoningEffort: create.reasoningEffort as ReasoningEffort }
          : {}),
        ...(create?.permissionPreset !== undefined
          ? { permissionPreset: create.permissionPreset }
          : {}),
        ...(create?.branch !== undefined ? { branch: create.branch } : {}),
      }),
    );
  }

  private prepareTurn(
    input: ComposerSubmit,
    selected: OpenConversation,
    draft?: DraftSendTarget,
    optimistic?: LocalOutgoing,
  ): () => Promise<void> {
    if (conversationStatus(selected) !== "idle") throw new Error("会话正在运行");
    const local = this.trackOutgoing(selected, input, "turn", "steer", optimistic);
    selected.busy = true;
    if (draft?.token === this.openToken) {
      this.selectedId = selected.session.id;
      this.draftWorkspace = null;
    }
    this.changed();
    const baseline = selected.view.entries.length;
    return () => this.finishTurn(selected, input, local, baseline, draft);
  }

  private async finishTurn(
    entry: OpenConversation,
    input: ComposerSubmit,
    local: LocalOutgoing,
    baseline: number,
    draft?: DraftSendTarget,
  ): Promise<void> {
    if (input.text !== "") void entry.session.recordInputHistory(input.text).catch(() => undefined);
    const submission = entry.session.submit(submitBody(input));
    // submission 落定（含接受前拒收）时本地消息一律收掉：不能因为对不上正式条目而一直留着
    const settle = () => {
      if (!entry.outgoing.items.some((item) => item.id === local.id)) return;
      entry.outgoing = dropOutgoing(entry.outgoing, local.id);
      this.changed();
    };
    try {
      await waitAccepted(entry, baseline, submission);
    } catch (error) {
      // submit 在接受前拒绝（如附件校验失败）：撤掉本地消息，普通关闭路径清理
      entry.outgoing = dropOutgoing(entry.outgoing, local.id);
      entry.busy = false;
      if (draft !== undefined && !entry.view.entries.some((item) => item.kind === "user")) {
        if (this.draftSendTarget === draft) this.draftSendTarget = undefined;
        if (draft.token === this.openToken && this.selectedId === entry.session.id) {
          this.selectedId = null;
          this.draftWorkspace = draft.previousWorkspace ?? draft.workspace;
        }
      } else if (error instanceof RpcError && error.code === "invalid_model") {
        // 会话模型被停用（ADR-0054 §4）：提交前即被拒，记进 openErrors 让主区显示「换模型」卡片
        this.openErrors.set(entry.session.id, openError(error, entry.workspace));
      }
      this.changed();
      this.checkIdle(entry);
      throw error;
    }
    // 接受后归还忙状态由 Turn 结束收尾；切换不会等整轮输出。
    entry.outgoing = acceptOutgoing(entry.outgoing, local.id);
    rememberSentKeys(entry.session.id, entry.outgoing.keys.keys());
    this.syncOutgoing(entry);
    this.changed();
    void submission
      .catch((error: unknown) => {
        // 运行中模型的停用（如压缩路径）同样给「换模型」卡片，不落全局错误条
        if (error instanceof RpcError && error.code === "invalid_model") {
          this.openErrors.set(entry.session.id, openError(error, entry.workspace));
          this.changed();
          return;
        }
        this.failed(error);
      })
      .finally(() => {
        settle();
        entry.busy = false;
        this.changed();
        this.checkIdle(entry);
      });
  }

  private async finishEnqueue(
    entry: OpenConversation,
    input: ComposerSubmit,
    mode: "steer" | "queue",
    local: LocalOutgoing,
  ): Promise<void> {
    if (input.text !== "") void entry.session.recordInputHistory(input.text).catch(() => undefined);
    try {
      // ADR-0076：执行方式只能排队，不能作为插话
      const result = await entry.session.enqueueInput(
        input.workMode ? "queue" : mode,
        submitBody(input),
      );
      const patch = entry.outgoingPatches.get(local.id);
      entry.outgoingPatches.delete(local.id);
      if (entry.outgoingCancels.delete(local.id)) {
        if (result.queued) await entry.session.cancelInput(result.id).catch(() => undefined);
        entry.outgoing = dropOutgoing(entry.outgoing, local.id);
        this.changed();
        return;
      }
      if (!result.queued) {
        entry.outgoing = acceptOutgoing(
          retargetOutgoing(entry.outgoing, local.id, "turn"),
          local.id,
        );
        this.syncOutgoing(entry);
        this.changed();
        // 直接开了新 Turn：enqueueInput 在 Turn 结束后才返回，到这里正式消息早已到达
        if (entry.outgoing.items.some((item) => item.id === local.id)) {
          entry.outgoing = dropOutgoing(entry.outgoing, local.id);
          this.changed();
        }
      } else {
        // 用 Core 返回的 id 绑定：快照里有就由快照显示，没有（已被取走或已投递）也不再挂着
        entry.outgoing = bindPending(entry.outgoing, local.id, result.id);
        rememberSentKeys(entry.session.id, entry.outgoing.keys.keys());
        this.changed();
        if (patch !== undefined) {
          await entry.session.updateInput(result.id, {
            ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
            ...(patch.text !== undefined ? { input: { text: patch.text } } : {}),
          });
        }
      }
    } catch (error) {
      entry.outgoing = dropOutgoing(entry.outgoing, local.id);
      entry.outgoingCancels.delete(local.id);
      entry.outgoingPatches.delete(local.id);
      this.changed();
      throw error;
    }
  }

  private trackOutgoing(
    entry: OpenConversation,
    input: ComposerSubmit,
    place: "turn" | "pending",
    mode: "steer" | "queue",
    optimistic?: LocalOutgoing,
  ): LocalOutgoing {
    const local: LocalOutgoing = {
      id: optimistic?.id ?? nextLocalId(),
      place,
      mode,
      draftText: draftTextOf(input),
      input,
      sentAt: optimistic?.sentAt ?? new Date().toISOString(),
      excludeUserSeqs: userSeqs(entry.view.entries),
      excludePendingIds: entry.pendingInputs.items.map((item) => item.id),
    };
    entry.outgoing = reconcileOutgoing(
      pushOutgoing(entry.outgoing, local),
      entry.view.entries,
      entry.pendingInputs,
    );
    rememberSentKeys(entry.session.id, entry.outgoing.keys.keys());
    return local;
  }

  private syncOutgoing(entry: OpenConversation): void {
    entry.outgoing = reconcileOutgoing(entry.outgoing, entry.view.entries, entry.pendingInputs);
    rememberSentKeys(entry.session.id, entry.outgoing.keys.keys());
  }

  private rejectDraft(input: ComposerSubmit, workspace: string, error: unknown): void {
    this.rejectedDrafts.set(input, {
      workspace,
      text: draftTextOf(input),
      attachments: input.attachments,
      ...(input.draftText === undefined && input.workMode !== undefined
        ? { workMode: input.workMode }
        : {}),
      error: error instanceof Error ? error.message : String(error),
    });
  }

  takeRejectedDraft(input: ComposerSubmit): RejectedDraft | undefined {
    const draft = this.rejectedDrafts.get(input);
    this.rejectedDrafts.delete(input);
    return draft;
  }

  private startModeTurn(call: (session: RpcSession) => Promise<void>): void {
    const entry = this.selected;
    if (entry === undefined) throw new Error("请先打开会话");
    const idle = conversationStatus(entry) === "idle";
    if (idle) {
      entry.busy = true;
      this.changed();
    }
    void call(entry.session)
      .catch(this.failed)
      .finally(() => {
        if (!idle) return;
        entry.busy = false;
        this.changed();
      });
  }

  /** 继续目标（ADR-0076 §4.5）：空闲时后台开新 Turn */
  resumeGoal(): void {
    this.startModeTurn((session) => session.resumeGoal());
  }

  /** 批准计划（ADR-0076 §5）：恢复预设并开新 Turn */
  approvePlan(): void {
    this.startModeTurn((session) => session.approvePlan());
  }

  /** 编辑待发输入（只换文本，或切换插话/排队）；已发出时提示并刷新快照 */
  async updatePendingInput(
    id: string,
    patch: { mode?: "steer" | "queue"; text?: string },
  ): Promise<void> {
    const entry = this.selected;
    if (entry === undefined) throw new Error("请先打开会话");
    const local = entry.outgoing.items.find((item) => item.id === id);
    if (local !== undefined) {
      entry.outgoingPatches.set(id, { ...entry.outgoingPatches.get(id), ...patch });
      entry.outgoing = {
        items: entry.outgoing.items.map((item) =>
          item.id !== id
            ? item
            : {
                ...item,
                ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
                ...(patch.text !== undefined ? { input: { ...item.input, text: patch.text } } : {}),
              },
        ),
        keys: entry.outgoing.keys,
      };
      this.changed();
      return;
    }
    const input = patch.text !== undefined ? { text: patch.text } : undefined;
    try {
      await entry.session.updateInput(id, {
        ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
        ...(input !== undefined ? { input } : {}),
      });
    } catch (error) {
      // 条目已被 Turn 的安全点取走：快照会随事件更新，这里只把原因交给界面
      await this.refreshPendingInputs(entry);
      throw error;
    }
  }

  /** 撤回待发输入；已发出时提示并刷新快照 */
  async cancelPendingInput(id: string): Promise<void> {
    const entry = this.selected;
    if (entry === undefined) throw new Error("请先打开会话");
    if (entry.outgoing.items.some((item) => item.id === id)) {
      entry.outgoingCancels.add(id);
      entry.outgoing = dropOutgoing(entry.outgoing, id);
      this.changed();
      return;
    }
    try {
      await entry.session.cancelInput(id);
    } catch (error) {
      await this.refreshPendingInputs(entry);
      throw error;
    }
  }

  /** 解除暂停（ADR-0070 §4）：空闲时由后台立即发出队首 */
  async resumePendingInputs(): Promise<void> {
    const entry = this.selected;
    if (entry === undefined) throw new Error("请先打开会话");
    entry.busy = true;
    this.changed();
    try {
      await entry.session.resumeInputs();
    } finally {
      entry.busy = false;
      this.changed();
      await this.refreshPendingInputs(entry);
    }
  }

  private async refreshPendingInputs(entry: OpenConversation): Promise<void> {
    if (entry.dead === true) return;
    try {
      entry.pendingInputs = await entry.session.pendingInputs();
    } catch {
      return;
    }
    this.changed();
  }

  /**
   * 重新启用后回到会话（ADR-0054 §4）：已打开的会话直接回到对话，未打开的
   * 仍留在「换模型」卡片，由用户选模型重新打开。
   */
  acknowledgeReenabled(id: string): void {
    const entry = this.opened.get(id);
    if (entry === undefined || entry.dead === true) return;
    if (this.openErrors.delete(id)) this.changed();
  }

  /**
   * 重发/编辑重发（U-01）：先 rewind 回退到目标用户消息之前，再走普通 send
   * （接受/busy/历史记录逻辑一致）。rewind 拒绝时抛出——编辑框据此保留草稿；
   * rewind 成功后 submit 被拒同样抛出，但会话视图已被回退截断。
   * 图片等附件经调用方传入并转发给 send；@文件 快照与技能/委派快照不复用；
   * 用户提交的执行方式保留（ADR-0076 §1），重发时照常走模式起始流程。
   */
  async resubmit(
    targetSeq: number,
    text: string,
    mode: RewindMode,
    workMode?: WorkModeName,
    quotes?: MessageQuote[],
    attachments?: ComposerSubmit["attachments"],
  ): Promise<void> {
    const entry = this.selected;
    if (entry === undefined) throw new Error("请先打开会话");
    const archiveRevision = this.archiveRevisions.get(entry) ?? 0;
    const list = attachments ?? [];
    const invalid = validateDraftAttachments(list);
    if (invalid !== undefined) throw new Error(invalid);
    const prepared = await this.serial(async () => {
      const current = this.currentSendEntry(entry, archiveRevision);
      await this.rewindEntry(current, targetSeq, mode);
      return this.prepareTurn(
        {
          text,
          attachments: list,
          ...(workMode ? { workMode } : {}),
          ...(quotes?.length ? { quotes } : {}),
        },
        this.currentSendEntry(entry, archiveRevision),
      );
    });
    await prepared();
  }

  /** Files-only rewind shares the serialized busy boundary, never the submit path. */
  rewindFiles(targetSeq: number): Promise<void> {
    const entry = this.selected;
    if (entry === undefined) return Promise.reject(new Error("请先打开会话"));
    const archiveRevision = this.archiveRevisions.get(entry) ?? 0;
    return this.serial(() =>
      this.rewindEntry(this.currentSendEntry(entry, archiveRevision), targetSeq, "files"),
    );
  }

  private async rewindEntry(
    entry: OpenConversation,
    targetSeq: number,
    mode: RewindMode,
  ): Promise<void> {
    if (entry.dead === true) throw new Error("会话所在的后台已退出，请先重启后台");
    if (conversationStatus(entry) !== "idle") throw new Error("会话正在运行");
    entry.busy = true;
    this.changed();
    try {
      await entry.session.rewind(targetSeq, mode);
      await this.refreshTurnChanges(entry);
    } finally {
      entry.busy = false;
      this.changed();
      this.checkIdle(entry);
    }
  }

  /**
   * 手动压缩（ADR-0123 修订）：空闲立即执行；Turn 进行中进入待发列表排队，
   * 本轮 done 后执行——因此这里不检查会话空闲，只拒绝明显的重复提交。
   * `busy` 不再横跨整个压缩：排队期间会话照常可交互，压缩真正开始
   * （runtime status compacting）后才由 runSessionCompaction 驱动在跑计时。
   */
  startCompact(): { sessionId: string; done: Promise<void> } {
    const entry = this.selected;
    if (entry === undefined) throw new Error("请先打开会话");
    if (entry.dead === true) throw new Error("会话所在的后台已退出，请先重启后台");
    if (
      this.compaction.isRunning(entry.session.id) ||
      entry.view.status === "compacting" ||
      entry.pendingInputs.items.some((item) => item.mode === "compact")
    ) {
      throw new Error("已有压缩在进行中");
    }
    const sessionId = entry.session.id;
    const { done } = runSessionCompaction(
      this.compaction,
      entry.session,
      () => entry.view.entries,
      () => {
        this.changed();
        this.checkIdle(entry);
        return Promise.resolve();
      },
    );
    this.changed();
    return { sessionId, done };
  }

  async compact(): Promise<void> {
    await this.startCompact().done;
  }

  interrupt(): void {
    this.selected?.session.interrupt();
  }

  /**
   * 后台退出：全部会话标 dead（保留 id、view 与 lastSeq，即恢复所需的
   * 会话清单与断点），不删除、不改选中——视图冻结在原位等「重启后台」。
   * 单后台只有一个进程，退出影响所有会话（ADR-0051）。
   */
  backendExited(): void {
    // The disconnected RPC client settles its pending calls. Forget their ownership
    // now so an old completion cannot affect the replacement backend's handles.
    for (const id of this.closing.keys()) {
      if (this.selectedId !== id) this.opened.delete(id);
    }
    this.closing.clear();
    for (const entry of this.opened.values()) entry.dead = true;
    this.openingId = null;
    this.changed();
  }

  /**
   * 重启后台并恢复全部标记 dead 的会话（跨项目也在同一个后台恢复，
   * 各会话的工作区由日志元数据携带）：先 resumeSession，再按崩溃前的
   * view.lastSeq 续接订阅（attach 的 continuity 路径）。会话逐个恢复，
   * 单个失败不阻塞其余；失败的保持 dead 并随结果返回 id、原因与错误码。
   * 模型已不可用（invalid_model）的会话另记进 openErrors，点开即是「换模型」
   * 卡片；其余失败点开时照常重试恢复。
   * 后台本身起不来时整个调用抛错（横幅据此显示重启失败）。
   */
  async resumeBackend(): Promise<{ failed: { id: string; message: string; code?: string }[] }> {
    return this.serial(async () => {
      const dead = [...this.opened.values()].filter((entry) => entry.dead === true);
      const client = await this.pool.ensure();
      const failed: { id: string; message: string; code?: string }[] = [];
      for (const entry of dead) {
        try {
          await this.reattachDead(client, entry);
        } catch (error) {
          const record = openError(error, entry.workspace);
          failed.push({
            id: entry.session.id,
            message: record.message,
            ...(record.code !== undefined ? { code: record.code } : {}),
          });
        }
      }
      this.changed();
      return { failed };
    });
  }

  /**
   * 在新后台上按崩溃前的 view.lastSeq 续接一个 dead 会话（attach 的 continuity 路径）。
   * 失败时把死条目放回原位并抛错；模型已不可用（invalid_model）另记进 openErrors。
   * 只在 serial 队列里调用：「重启后台」与常开会话的自动恢复因此不会重复续接。
   */
  private async reattachDead(client: RpcClient, entry: OpenConversation): Promise<void> {
    const id = entry.session.id;
    let mutation = this.mutating.get(id);
    while (mutation !== undefined) {
      await mutation.catch(() => undefined);
      mutation = this.mutating.get(id);
    }
    const reattached = completionSignal();
    this.reattaching.set(id, reattached.promise);
    try {
      await this.attach(client, entry.workspace, await client.runtime.resumeSession(id), {
        view: entry.view,
        afterSeq: entry.view.lastSeq,
        restoringDead: true,
        ...(entry.ruleEligibleCalls !== undefined
          ? { ruleEligibleCalls: entry.ruleEligibleCalls }
          : {}),
      });
      this.openErrors.delete(id);
    } catch (error) {
      // attach 抛错时已删掉新条目：把死条目放回去，会话仍可再次尝试
      this.opened.set(id, entry);
      const record = openError(error, entry.workspace);
      if (record.code === "invalid_model") this.openErrors.set(id, record);
      throw error;
    } finally {
      this.reattaching.delete(id);
      reattached.resolve();
    }
  }

  /**
   * 更新有 agent 标签的会话。标签全部关掉的会话按原规则处理：空闲且没被选中就关闭。
   */
  setAgentSessions(ids: ReadonlySet<string>): void {
    const released = [...this.agentSessions].filter((id) => !ids.has(id));
    this.agentSessions = ids;
    for (const id of released) {
      const entry = this.opened.get(id);
      if (entry !== undefined) this.checkIdle(entry);
    }
  }

  /** 更新常开会话。移出的会话按原规则处理：空闲且没被选中就关闭。 */
  setPinned(ids: ReadonlySet<string>): void {
    const released = [...this.pinned].filter((id) => !ids.has(id));
    this.pinned = ids;
    for (const id of released) {
      const entry = this.opened.get(id);
      if (entry !== undefined) this.checkIdle(entry);
    }
  }

  /**
   * 在后台打开并订阅会话，不改变选中（助理当前段常开订阅）。已打开时不重复打开，
   * 只清掉上次的打开错误；正在关闭的等关闭结束后重新打开。dead 条目在新后台已经
   * 可用时从断点续接；后台没在运行时保持原样，不为它拉起后台。
   */
  ensureOpen(id: string, workspace: string): Promise<void> {
    return this.sessionOperation(id, async () => {
      await this.waitForClose(id);
      await this.serial(async () => {
        const existing = this.opened.get(id);
        if (existing?.dead === true) {
          const client = this.pool.get();
          if (client === undefined || client === existing.client) return;
          try {
            await this.reattachDead(client, existing);
          } finally {
            this.changed();
          }
          return;
        }
        if (existing !== undefined && existing.unsubscribed !== true) {
          if (this.openErrors.delete(id)) this.changed();
          return;
        }
        if (existing !== undefined) {
          await this.attach(
            existing.client,
            existing.workspace,
            { session: existing.session, opened: { warnings: existing.warnings } },
            { view: existing.view, afterSeq: existing.view.lastSeq },
            existing,
          );
          return;
        }
        const client = await this.pool.ensure();
        const opened = await client.runtime.resumeSession(id);
        await this.attach(client, opened.opened.meta.workspaceRoot || workspace, opened);
        this.openErrors.delete(id);
        this.changed();
      });
    });
  }

  private closeIfIdle(entry: OpenConversation): Promise<void> {
    const id = entry.session.id;
    const pending = this.closing.get(id);
    if (pending !== undefined) return pending;
    if (
      id === this.selectedId ||
      this.mutating.has(id) ||
      this.agentSessions.has(id) ||
      this.pinned.has(id) ||
      (this.resumeSends.get(id)?.items.length ?? 0) > 0 ||
      entry.dead === true ||
      entry.replaying === true ||
      conversationStatus(entry) !== "idle" ||
      // ADR-0070 §6：有待发输入的会话不随切走关掉，否则这些输入会无声丢失
      entry.pendingInputs.items.length > 0 ||
      entry.outgoing.items.some((item) => item.place === "pending") ||
      // ADR-0089：活动 Ensemble 的指挥不随切走关掉，否则成员会话与整个 Ensemble 一起被收掉；
      // 结束（status === "ended"）后照常按空闲规则关闭
      entry.view.ensemble?.status === "active" ||
      // ADR-0136 §3：有未结派发的发起方不随切走关掉，否则回报无处送达
      entry.view.dispatches.length > 0 ||
      (entry.view.suite?.threads.some(
        (t) => t.status === "working" || t.pendingPermissions.length > 0 || t.hasPendingQuestion,
      ) ??
        false) ||
      this.opened.get(id) !== entry
    )
      return Promise.resolve();
    entry.unsubscribed = true;
    const closing = Promise.resolve().then(async () => {
      await entry.tracker?.stop();
      await entry.session.close();
      if (this.closing.get(id) === closing && this.opened.get(id) === entry) {
        this.opened.delete(id);
        this.cacheHistory(entry);
        this.changed();
      }
    });
    this.closing.set(id, closing);
    const finish = () => {
      if (this.closing.get(id) === closing) this.closing.delete(id);
    };
    void closing.then(finish, finish);
    return closing;
  }
}
