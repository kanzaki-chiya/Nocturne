/**
 * 会话公开类型：SessionState、Session、SessionStore（sessions.md、modules.md）。
 * SessionState 只由持久化事件折叠得到，不单独存储。
 */
import type {
  AssistantPart,
  DurableEvent,
  DurablePayload,
  DurableType,
  EphemeralEvent,
  EphemeralPayload,
  EphemeralType,
  GoalState,
  HistoryEntry,
  HookContextSnapshot,
  PlanConfig,
  ModelRef,
  ReasoningEffort,
  RuntimeEvent,
  SessionAgentMeta,
  SessionCreatedPayload,
  SessionClient,
  SessionSchedule,
  SessionSuiteMeta,
  Usage,
  TodoItem,
  NoteItem,
  SessionPage,
} from "../protocol/index.js";

export type { HistoryEntry };

export interface SessionMeta {
  id: string;
  cwd: string;
  workspaceRoot: string;
  createdAt: string;
  formatVersion: number;
  nocturneVersion: string;
  /** 子会话的父关联（Phase 6，subagent.md 第 5 节）；仅子会话存在 */
  parent?: { sessionId: string; callId: string } | undefined;
  forkedFrom?: { sessionId: string; seq: number } | undefined;
  /** 定时任务发起的会话的来源（ADR-0064）；客户端据此显示来源、归组 */
  schedule?: SessionSchedule | undefined;
  assistant?: AssistantPart | undefined;
  /** 外部 agent（经 MCP 桥）创建的会话来源（ADR-0074 §5） */
  client?: SessionClient | undefined;
  /** 组曲会话归属（ADR-0097） */
  suite?: SessionSuiteMeta | undefined;
  /** 外部 agent 会话元数据（ADR-0138 §1） */
  agent?: SessionAgentMeta | undefined;
}

export interface SessionConfig {
  model: ModelRef;
  permissionPreset: string;
  /** 思考档位（ADR-0018）：记录用户意图，请求组装时按当前模型可用集合就近降档；
   *  缺省按 off 处理 */
  reasoningEffort?: ReasoningEffort | undefined;
  /** 最近一次生效的 shell 切换（ADR-0022）；无切换事件时缺省 */
  shell?: { kind: string; path: string } | undefined;
  /** Last effective Git branch observation, independent of user configuration. */
  branch?: string | undefined;
  worktree?: { current: string; previous: string; branch?: string | undefined } | undefined;
}

export interface OpenTurn {
  turnId: string;
  turnIndex: number;
}

export interface UnsettledCall {
  callId: string;
  turnId: string;
  name: string;
  /** 恢复修复时区分"可能已部分执行"与"未执行"（sessions.md 第 6 节） */
  started: boolean;
  /** ADR-0137：Code Mode 嵌套调用所属 `execute` 的 callId；结算时先于所属 execute */
  parentCallId?: string | undefined;
}

/** ADR-0137：结算顺序——嵌套调用先于其所属 `execute`，其余保持原顺序 */
export function settlementOrder(calls: Iterable<UnsettledCall>): UnsettledCall[] {
  const list = [...calls];
  return [
    ...list.filter((call) => call.parentCallId !== undefined),
    ...list.filter((call) => call.parentCallId === undefined),
  ];
}

export interface SessionState {
  meta: SessionMeta;
  config: SessionConfig;
  history: HistoryEntry[];
  /** 最近记录的 MCP 可用性；缺省全部可用，配置与回退一样不撤销。 */
  mcpAvailability?: Record<string, boolean> | undefined;
  /** 目标模式（ADR-0076 §2）：按全部事件折叠；回退到设定消息时 Runtime 另写 stopped */
  goal?: GoalState | undefined;
  /** 计划模式（ADR-0076 §5）：按全部事件折叠；回退到进入消息时 Runtime 另写 plan: null */
  plan?: PlanConfig | undefined;
  /** 最近一条 session.code_mode 记录的模式（ADR-0137）；按全部事件折叠，从未记录为 undefined */
  codeMode?: boolean | undefined;
  /** 最后一次有效且持久化的 todo_write 快照 */
  todos: TodoItem[];
  /** 最后一次有效且持久化的 note_write 快照（ADR-0095） */
  notes: NoteItem[];
  /** 当前会话有效历史中的页面及版本列表（ADR-0109） */
  pages: SessionPage[];
  /** SessionStart / SubagentStart Hook 的当前会话快照（按有效事件折叠） */
  hookContext?: HookContextSnapshot | undefined;
  /** 累计 token 用量（由 message.assistant 与 permission.reviewed 的 usage 累加） */
  usage: Usage;
  lastSeq: number;
  openTurn: OpenTurn | undefined;
  unsettledCalls: ReadonlyMap<string, UnsettledCall>;
}

export type SessionHealth = "ok" | "failed" | "closed";

/** 本次打开发生的修复汇总（sessions.md 第 6 节末）；无修复时缺省 */
export interface SessionRecovery {
  /** 被截断的损坏尾部另存到的文件名 */
  truncatedTail?: string | undefined;
  /** 补齐为 interrupted 的工具调用数 */
  interruptedCalls: number;
  /** 以 process_exited 收束的未完成 Turn 数 */
  recoveredTurns: number;
}

export type SessionListener = (event: RuntimeEvent) => void;

export interface EmitOptions {
  turnId?: string | undefined;
  pageCommentScreenshotIndices?: ReadonlySet<number> | undefined;
}

/**
 * 会话对象：事件日志 + 派生状态 + 订阅分发（modules.md：session 公开接口）。
 * 会话不决定下一步做什么（那是 agent），只保证先写后发。
 */
export interface Session {
  readonly id: string;
  /** 本次打开生成；临时事件的归属标识 */
  readonly runId: string;
  readonly logPath: string;
  readonly health: SessionHealth;
  /** 日志写入失败时触发——Agent Loop 把它并入 Turn 的中断信号 */
  readonly failedSignal: AbortSignal;
  /** 打开时执行的修复汇总（sessions.md 第 6 节）；无修复则 undefined */
  readonly recovery?: SessionRecovery | undefined;

  /** 由持久化事件折叠出的当前状态 */
  state(): SessionState;
  /** 已持久化事件的只读视图（恢复后包含历史事件） */
  durableEvents(): readonly DurableEvent[];

  /** 持久化事件：分配 seq → 写日志 → 成功后发布。写入失败会话进入 failed */
  emit<T extends DurableType>(
    type: T,
    payload: DurablePayload<T>,
    options?: EmitOptions,
  ): Promise<DurableEvent<T>>;
  emitGeneratedTitle(
    payload: DurablePayload<"session.titled">,
  ): Promise<DurableEvent<"session.titled"> | undefined>;
  emitExternalUpdate(
    payload: DurablePayload<"external.update">,
    options?: EmitOptions,
  ): Promise<void>;
  /** 临时事件：只发布不写日志 */
  emitEphemeral<T extends EphemeralType>(
    type: T,
    payload: EphemeralPayload<T>,
    options?: EmitOptions,
  ): EphemeralEvent<T>;

  /** 订阅事件流。订阅者异常被捕获记录，不影响执行（events.md 第 6 节） */
  subscribe(listener: SessionListener): () => void;
  /** 订阅者异常记录（诊断用，环形缓冲） */
  diagnostics(): readonly { event: RuntimeEvent; error: unknown }[];

  /** 把已写数据刷到操作系统（Turn 结束时调用，sessions.md 第 5 节） */
  flush(): Promise<void>;
  close(): Promise<void>;
}

export interface SessionSearchRange {
  /** snippet 内的 UTF-16 起止偏移，end 不包含在命中范围内 */
  start: number;
  end: number;
}

export interface SessionSearchResult {
  sessionId: string;
  /** 会话日志最后修改时间，每批结果按它倒序 */
  mtimeMs: number;
  /** 正文命中时的单行片段；只命中标题时不出现 */
  snippet?: string | undefined;
  /** snippet 内所有命中词的范围 */
  ranges?: SessionSearchRange[] | undefined;
  /** 命中的持久事件序号；只命中标题时不出现 */
  seq?: number | undefined;
}

export interface SessionSearchOptions {
  signal?: AbortSignal | undefined;
  /** 已确定的有序增量，以及给已交付标题行原位补齐的工具命中。 */
  onProgress?:
    ((batch: SessionSearchResult[], progress?: SessionSearchProgress) => void) | undefined;
  /** 默认 false：不搜索已归档会话（ADR-0080） */
  includeArchived?: boolean | undefined;
}

export interface SessionSearchProgress {
  updates?: SessionSearchResult[] | undefined;
  firstBatchComplete?: true | undefined;
}

export interface SessionSummary {
  imported?: SessionCreatedPayload["imported"];
  id: string;
  forkedFrom?: { sessionId: string; seq: number } | undefined;
  createdAt: string;
  cwd: string;
  workspaceRoot: string;
  model: ModelRef;
  /** 日志文件修改时间 */
  mtimeMs: number;
  /** 最后一条由用户发出的消息的时间戳（ms）；旁路缺失或无效时不出现 */
  lastUserMs?: number | undefined;
  /** 归档时间（ISO）；未归档或缺省（ADR-0080） */
  archivedAt?: string | undefined;
  /** 锁文件存在且持有者看起来存活（只读探测，不取得锁） */
  locked?: boolean | undefined;
  /** 子会话的父关联；仅子会话存在（默认不进入列表，见 list 的 includeSubagents） */
  parent?: { sessionId: string; callId: string } | undefined;
  /** 定时任务发起的会话的来源（ADR-0064）；侧栏据此归入「定时任务」分组 */
  schedule?: SessionSchedule | undefined;
  assistant?: AssistantPart | undefined;
  /** 外部 agent（经 MCP 桥）创建的会话来源（ADR-0074 §5） */
  client?: SessionClient | undefined;
  /** 组曲会话归属（ADR-0097）；指挥会话默认不进列表，见 list 的 includeSuiteCoordinators */
  suite?: SessionSuiteMeta | undefined;
  /** 外部 agent 会话元数据（ADR-0138 §1） */
  agent?: SessionAgentMeta | undefined;
  /**
   * 首条 message.user 的首行文本（TUI 欢迎框"最近会话"摘要，v0.3）；
   * 无用户消息或日志损坏时缺省
   */
  firstText?: string | undefined;
}

export interface CreateSessionInput {
  /** Reserved by the launcher before creating an isolated workspace. */
  id?: string | undefined;
  cwd: string;
  workspaceRoot: string;
  model: ModelRef;
  permissionPreset: string;
  nocturneVersion: string;
  /** 初始思考档位（ADR-0018）；写入 session.created.reasoningEffort */
  reasoningEffort?: ReasoningEffort | undefined;
  /** 子会话的父关联（Phase 6）；写入 session.created.parent */
  parent?: { sessionId: string; callId: string } | undefined;
  /** 定时任务来源（ADR-0064）；写入 session.created.schedule */
  schedule?: SessionSchedule | undefined;
  assistant?: AssistantPart | undefined;
  /** 外部 agent 来源（ADR-0074 §5）；写入 session.created.client */
  client?: SessionClient | undefined;
  /** 组曲会话归属（ADR-0097）；写入 session.created.suite */
  suite?: SessionSuiteMeta | undefined;
  /** 外部 agent 会话元数据（ADR-0138 §1）；写入 session.created.agent */
  agent?: SessionAgentMeta | undefined;
}

export interface LoadSessionOptions {
  /** --force-unlock：先删锁再走正常流程（sessions.md 第 4 节） */
  force?: boolean | undefined;
}

export interface SessionStore {
  create(input: CreateSessionInput): Promise<Session>;
  /** 只取得锁、校验/截尾并追加标题；不修复 Turn 或解析模型。 */
  renameClosed(id: string, title: string): Promise<void>;
  /** 读取归档旁路；文件不存在或内容损坏时返回 undefined（损坏记诊断，ADR-0080）。 */
  archivedAt(id: string): Promise<string | undefined>;
  /** 原子写入归档旁路；`archivedAt` 为 undefined 时删除。只校验 ID，不取锁。 */
  setArchivedAt(id: string, archivedAt: string | undefined): Promise<void>;
  /** 删除归档旁路；返回是否实际删除。删除失败记诊断并抛出。 */
  removeArchivedAt(id: string): Promise<boolean>;
  /** 未打开会话归档：先取得排他锁，再只读首行校验根会话，写旁路（不修复日志）。 */
  archiveClosed(id: string): Promise<string>;
  /** 未打开会话恢复：只校验 ID 与日志首行根会话，删除旁路（不取锁、不修复日志）。 */
  unarchiveClosed(id: string): Promise<void>;
  /**
   * 复制日志为新会话。外部 agent 会话必须给出 agent 分叉出的 `externalSessionId`，只能整段分叉
   * （ADR-0138 2026-12-22 修订 §1）。
   */
  fork(
    source: Session,
    targetSeq?: number,
    options?: { externalSessionId?: string | undefined },
  ): Promise<string>;
  /**
   * 打开会话：先取得排他锁，再读取日志——截断损坏尾部、校验、
   * 追加恢复修复事件（sessions.md 第 4 节顺序不可调换）
   */
  load(id: string, options?: LoadSessionOptions): Promise<Session>;
  /**
   * 列出会话摘要。`includeSubagents` 缺省 false：子会话（session.created.parent
   * 存在者）不进入列表——它是子代理运行痕迹而非可交互会话（sessions.md 第 8 节）。
   */
  list(filter?: {
    cwd?: string | undefined;
    includeSubagents?: boolean | undefined;
    /** 默认 false：不列出组曲指挥会话（ADR-0097） */
    includeSuiteCoordinators?: boolean | undefined;
    /** 默认 false：不列出已归档会话（ADR-0080） */
    includeArchived?: boolean | undefined;
  }): Promise<SessionSummary[]>;
}
