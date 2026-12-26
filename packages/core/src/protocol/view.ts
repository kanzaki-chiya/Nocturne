import type { AssistantChatDelivery, AssistantPart } from "./assistant.js";
import type { AssistantInput } from "./types.js";
import { userMessageContent } from "./input.js";
import { formatQuestionAnswers } from "./question.js";
import { externalRecord, externalSessionTitle, normalizeExternalPath } from "./external-update.js";
import { visibleSessionTitle } from "./session-title.js";
import type { SkillSnapshot } from "./skills.js";
import {
  applyEnsembleMemberUpdated,
  reduceEnsembleDurable,
  type EnsemblePostDelivery,
  type EnsembleView,
} from "./ensemble.js";
import {
  applySuiteThreadUpdated,
  reduceSuiteDurable,
  type SuiteReportDelivery,
  type SuiteView,
} from "./suite.js";
import {
  normalizeWorkModeSnapshot,
  reduceGoal,
  reducePlan,
  type GoalState,
  type PlanConfig,
  type WorkModeSnapshot,
} from "./work-modes.js";
/**
 * 派生视图（docs/protocols/view.md）：把事件流折叠成 SessionView 的纯函数
 * reducer，供 TUI 与后续客户端共享（ADR-0002 第 5 条）。
 * 无 I/O、无 Node 内置依赖；entries 只由持久事件创建，live/notices 只由
 * 临时事件创建，收敛点上除 revision/notices 外重放等价（V1）。
 */
import type {
  BackgroundShellResult,
  MessageUserPayload,
  SubagentResult,
  ToolCompletedUi,
} from "./events.js";
import type { BackgroundShellTask } from "./background-shell.js";
import type {
  AttachmentDescribedPayload,
  DurableEvent,
  EphemeralEvent,
  PermissionRequestedPayload,
  PermissionResolvedPayload,
  PermissionReviewedPayload,
  ProviderRetryPayload,
  RuntimeEvent,
  RuntimeStatus,
  SubagentPendingPermission,
  TurnEndReason,
} from "./events.js";
import { isDurableEvent, isDurableEventType, isEphemeralEventType } from "./events.js";
import { todoItemsFromCompletion, type TodoItem } from "./todo.js";
import {
  externalAgentSessionRecipe,
  externalAgentTodoItems,
  externalAvailableCommands,
} from "./external-agents.js";
import { diffLines } from "./line-diff.js";
import { noteItemsFromCompletion, type NoteItem } from "./note.js";
import {
  appendSessionPageFromFile,
  filterInlinePageFiles,
  reducePageComments,
  type SessionPage,
} from "./pages.js";
import {
  appendSessionArtifactFromCompletion,
  type OpenArtifactWakeSnapshot,
  type SessionArtifact,
  type ToolCompletedArtifact,
} from "./open-artifact.js";
import type { PageCommentsSnapshot } from "./page-comments.js";
import type { MessageQuote } from "./quotes.js";
import type {
  OpenDispatch,
  SessionDispatchSource,
  SessionReportDelivery,
} from "./session-dispatch.js";
import { effectiveEvents, rewindNotification, firstUserText } from "./rewind.js";
export { firstUserText } from "./rewind.js";
import type {
  AgentDelegation,
  AssistantTiming,
  ContentBlock,
  ExternalAvailableCommand,
  ExternalContextUsage,
  ExternalPermissionOption,
  FileRef,
  FinishReason,
  ImageAttachment,
  FileAttachment,
  ModelRef,
  PermissionAction,
  PermissionOption,
  PermissionSource,
  PermissionSubject,
  QuestionItem,
  ReasoningEffort,
  SessionAgentMeta,
  ToolCallRef,
  ToolCallStatus,
  Usage,
} from "./types.js";

// ── 视图类型 ────────────────────────────────────────────────

/** 会话标题与恢复列表使用 firstUserText 派生首条用户消息的摘要。 */

export interface SessionView {
  assistantRecords?:
    | Extract<DurableEvent, { type: "assistant.notified" | "assistant.approval_expired" }>[]
    | undefined;
  /** 轮次权限来源。是否显示计划触发行只看 UserEntry.schedule。 */
  turnOrigins?: Record<string, NonNullable<AssistantInput["origin"]>> | undefined;
  /** 各轮回复发到聊天软件的结果，每个连接一条 */
  chatDeliveries?: Record<string, Omit<AssistantChatDelivery, "turnId">[]> | undefined;
  /** 尚未收到最终回报的顶层会话派发（ADR-0136 §3）。 */
  dispatches: OpenDispatch[];
  backgroundShells: BackgroundShellTask[];
  currentCwd?: string | undefined;
  title: string | undefined;
  firstTitle: string | undefined;
  generatedTitle: string | undefined;
  userTitle: string | undefined;
  /** 当前任务清单；全部完成后由下一条持久化 message.user 归档 */
  todos: TodoItem[];
  /** 当前会话笔记（ADR-0095）；不归档，由模型自行删除 */
  notes: NoteItem[];
  /** 当前会话有效页面及版本列表（ADR-0109）；从带有效 inline 标记的成功工具结果派生 */
  pages: SessionPage[];
  /** 当前会话有效 Open Artifact 作品列表（ADR-0125）；从 tool.completed.artifact 派生 */
  artifacts: SessionArtifact[];
  /** 每次归约 +1；不参与重放等价 */
  revision: number;
  meta:
    | {
        cwd: string;
        workspaceRoot: string;
        formatVersion: number;
        nocturneVersion: string;
        assistant?: AssistantPart | undefined;
        agent?: SessionAgentMeta | undefined;
      }
    | undefined;
  externalContextUsage?: ExternalContextUsage | undefined;
  externalCommands?: ExternalAvailableCommand[] | undefined;
  config: {
    model: ModelRef | undefined;
    permissionPreset: string | undefined;
    /** 思考档位（ADR-0018）；缺省按 off 处理 */
    reasoningEffort: ReasoningEffort | undefined;
  };
  status: RuntimeStatus;
  retry: ProviderRetryPayload | undefined;
  currentTurn: { turnId: string; turnIndex: number } | undefined;
  lastTurn:
    | {
        turnIndex: number;
        reason: TurnEndReason;
        steps: number;
        usage: Usage;
        recovered: boolean;
      }
    | undefined;
  turnCount: number;
  usage: Usage;
  /** Included in usage, excluded from the session cache hit rate. */
  toolUsage?: Usage | undefined;
  /** 目标模式（ADR-0076 §2）；从未设定时缺省 */
  goal?: GoalState | undefined;
  /** 计划模式（ADR-0076 §5）；不在计划模式时缺省 */
  plan?: PlanConfig | undefined;
  /** Ensemble 派生视图（ADR-0089 §5）；从未建立或分叉不继承时缺省 */
  ensemble?: EnsembleView | undefined;
  /** Suite 派生视图（ADR-0097 §3.5）；仅组曲指挥会话存在 */
  suite?: SuiteView | undefined;
  pendingPermission: PendingPermission | undefined;
  /** 子代理转发到当前父会话的待决权限快照（只由临时事件 subagent.permissions 产生，不写日志） */
  pendingSubagentPermissions: SubagentPendingPermission[];
  /**
   * 待回答的提问（ADR-0032 §3）：只由临时事件 question.requested 产生；
   * 对应 callId 的 tool.completed 或 turn.completed 到达时清除。
   */
  pendingQuestion: PendingQuestion | undefined;
  /** 只由持久事件创建（可重放） */
  entries: ViewEntry[];
  /** 只由临时事件创建；对应持久事件到达时晋升入 entries */
  live: { assistants: LiveAssistant[]; tools: LiveTool[] };
  /** 只由临时事件产生（不可重放） */
  notices: SessionNotice[];
  /**
   * MCP 服务器连接状态：由临时事件 mcp.server 归约，键为服务器名，
   * 同名以最新事件为准；stopped 表示已移除或停用，删除该键（不可重放）
   */
  mcpServers: Record<string, McpServerViewState>;
  lastSeq: number;
}

function visibleTitle(view: SessionView): string | undefined {
  return visibleSessionTitle(view.userTitle, view.generatedTitle, view.firstTitle);
}

export interface McpServerViewState {
  state: "standby" | "starting" | "ready" | "failed" | "auth_required" | "crashed";
  toolCount?: number;
  error?: string;
}

export type ViewEntry = UserEntry | AssistantEntry | ToolEntry | NoticeEntry;

export interface UserEntry extends AssistantInput {
  dispatch?: SessionDispatchSource | undefined;
  sessionReport?: SessionReportDelivery | undefined;
  kind: "user";
  key: string;
  seq: number;
  turnId: string;
  content: ContentBlock[];
  /** 随消息附带的图片引用（ADR-0023）；无附件时字段不出现 */
  attachments?: ImageAttachment[] | undefined;
  files?: FileAttachment[] | undefined;
  fileRefs?: FileRef[] | undefined;
  /** 技能调用的正文快照（skills.md 第 2 节）；普通消息字段不出现 */
  skill?: SkillSnapshot | undefined;
  delegate?: AgentDelegation | undefined;
  /** 运行中插话（ADR-0070），不是新 Turn 的开始 */
  steer?: true | undefined;
  subagent?: SubagentResult | undefined;
  backgroundShell?: BackgroundShellResult | undefined;
  ensemble?: EnsemblePostDelivery | undefined;
  suiteReport?: SuiteReportDelivery | undefined;
  /** 执行方式快照（ADR-0076）：界面在正文旁显示命令名 */
  workMode?: WorkModeSnapshot | undefined;
  /** 面板页面评论快照（ADR-0113）：界面在消息里显示评论标签 */
  pageComments?: PageCommentsSnapshot | undefined;
  /** Open Artifact 评论/请求唤醒快照（ADR-0125） */
  openArtifactWake?: OpenArtifactWakeSnapshot | undefined;
  /** 引用回复片段（ADR-0116）：界面在消息正文上方显示引用 */
  quotes?: MessageQuote[] | undefined;
  descriptions?: AttachmentDescribedPayload[] | undefined;
}

/**
 * 用户消息里用户亲自输入的正文（客户端显示、复制、重发用）。
 *
 * 提交时 Core 在 `content` 最前面放置引用回复文本块（`quotes` 非空时一块，ADR-0116），
 * 并在末尾按顺序追加给模型看的快照块（`src/index.ts` 的 submit 路径，经 `runTurn` 落盘）：
 * 每个非图片 `@` 引用一块（`resolveFileRefs`）、技能正文一块、委派指令一块、文件引用一块、
 * 执行方式说明一块、页面评论一块、Open Artifact 评论唤醒附带给模型的上下文块（当与可见摘要不同时追加一块）。
 * 这里先去掉角色说明，再按条数切掉首部引用块与末尾快照块，再拼接剩下的 text 块。
 * 以后新增快照种类或改变前后追加数量，必须同步改这里。
 */
export function userEntryText(
  entry: Pick<
    MessageUserPayload,
    | "content"
    | "externalRolePrompt"
    | "quotes"
    | "fileRefs"
    | "skill"
    | "delegate"
    | "files"
    | "workMode"
    | "pageComments"
    | "openArtifactWake"
  >,
): string {
  const blocks = userMessageContent(entry);
  const start = entry.quotes?.length ? 1 : 0;
  const snapshots =
    (entry.fileRefs?.filter((ref) => ref.kind !== "image").length ?? 0) +
    (entry.skill ? 1 : 0) +
    (entry.delegate ? 1 : 0) +
    (entry.files?.length ? 1 : 0) +
    (entry.workMode ? 1 : 0) +
    (entry.pageComments ? 1 : 0) +
    (entry.openArtifactWake && blocks.length > start + 1 ? 1 : 0);
  const end = Math.max(start, blocks.length - snapshots);
  const content = blocks.slice(start, end);
  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}

export function stripInlineFromFiles(
  files: readonly FileAttachment[] | undefined,
): FileAttachment[] | undefined {
  if (files === undefined) return undefined;
  return files.map(({ inline: _inline, ...rest }) => rest);
}

/**
 * 共享派生规则（ADR-0088、view.md）：仅当工具成功完成且结果 files 中带有效 inline 标记时，
 * 返回需作为内嵌页面展示的文件列表；不凭工具名判断。
 */
export function inlineFilesOfTool(
  entry: Pick<ToolEntry, "status" | "result" | "inlineFiles">,
): FileAttachment[] {
  if (entry.status !== "ok") return [];
  if (entry.inlineFiles !== undefined) return entry.inlineFiles;
  if (entry.result?.status !== "ok") return [];
  return filterInlinePageFiles(entry.result.files);
}

interface ReplyTiming {
  /** 首个非空正文分片的事件时间（毫秒），旧视图可能缺失。 */
  replyStartedAt?: number | undefined;
  /** 思考或工具接手时的正文长度；后续正文从此处另计时。 */
  replyTextOffset?: number | undefined;
}

export interface AssistantEntry extends ReplyTiming {
  kind: "assistant";
  key: string;
  turnId: string;
  messageId: string;
  seq: number;
  time: string;
  text: string;
  reasoning: string;
  toolCalls: ToolCallRef[];
  model: ModelRef;
  usage: Usage | undefined;
  /** 请求计时；旧日志没有 */
  timing?: AssistantTiming | undefined;
  finishReason: FinishReason | "aborted";
  /** 外部 agent 正在追加的助手段；段结束时移除。 */
  receivingExternal?: true;
}

export type ToolEntryStatus = "awaiting_permission" | "running" | ToolCallStatus;

export interface ToolEntry {
  descriptions?: AttachmentDescribedPayload[] | undefined;
  kind: "tool";
  key: string;
  turnId: string;
  callId: string;
  name: string | undefined;
  externalTitle?: string | undefined;
  externalKind?: string | undefined;
  externalPaths?: string[] | undefined;
  externalTodos?: TodoItem[] | undefined;
  seq: number;
  /** ADR-0137：Code Mode 嵌套调用所属 `execute` 的 callId；客户端把它缩进显示在该行之下 */
  parentCallId?: string | undefined;
  /** tool.completed 的 seq；供按 tool.completed.seq 定位该工具行 */
  completedSeq?: number | undefined;
  status: ToolEntryStatus;
  input: unknown;
  /** 经 ToolTraits.dispatch 代理调用时解析后的目标工具与输入（ADR-0067 §3） */
  target?: { name: string; input: unknown } | undefined;
  subjects: PermissionSubject[];
  permission:
    | {
        action: PermissionAction;
        source: PermissionSource;
        rule: string | undefined;
        grant?:
          | {
              scope: "session" | "project";
              createdAt: string;
              match?: "pattern" | undefined;
              pattern?: string | undefined;
            }
          | undefined;
      }
    | undefined;
  resolution: PermissionResolvedPayload | undefined;
  review?: PermissionReviewedPayload | undefined;
  /** tool.progress 累计；completed 时清空，收敛点上必为空 */
  liveOutput: string;
  /** 成功完成后带内嵌标记的页面文件（ADR-0088）；存在时图形界面隐藏原工具行直接渲染内嵌页面 */
  inlineFiles?: FileAttachment[] | undefined;
  result:
    | {
        status: ToolCallStatus;
        modelContent: string;
        output: unknown;
        error: { code: string; message: string } | undefined;
        truncated: boolean;
        spillPath: string | undefined;
        /** 工具结果附带的图片引用（ADR-0023）；无附件时字段不出现 */
        attachments?: ImageAttachment[] | undefined;
        files?: FileAttachment[] | undefined;
        ui?: ToolCompletedUi | undefined;
        artifact?: ToolCompletedArtifact | undefined;
        usage?: Usage | undefined;
        usageModel?: ModelRef | undefined;
        durationMs: number | undefined;
      }
    | undefined;
}

export interface NoticeEntry {
  kind: "notice";
  key: string;
  seq: number;
  subtype: "permission" | "turn_end" | "compacted" | "config" | "rewound";
  /** 已格式化的单行摘要（与 CLI 同文案口径） */
  message: string;
  payload: unknown;
}

export interface LiveAssistant extends ReplyTiming {
  kind: "assistant";
  messageId: string;
  turnId: string | undefined;
  text: string;
  reasoning: string;
}

export interface LiveTool {
  kind: "tool";
  callId: string;
  name: string;
  turnId: string | undefined;
  inputText: string;
  /** 包含该调用的 message.assistant 已到达（参数完整，排队等待执行） */
  queued?: boolean | undefined;
}

export interface PendingPermission {
  requestId: string;
  callId: string;
  toolName: string | undefined;
  subjects: PermissionSubject[];
  reason: string;
  options: PermissionOption[];
  externalOptions?: ExternalPermissionOption[] | undefined;
  externalTool?: PermissionRequestedPayload["externalTool"];
  ruleSuggestion?: { pattern: string } | undefined;
  review?: PermissionReviewedPayload | undefined;
  /** 持久 permission.requested 的 seq，用于与子代理待决请求按到达顺序混排 */
  seq?: number | undefined;
}

export type { SubagentPendingPermission };

export type AggregatedPendingPermission =
  | { kind: "session"; permission: PendingPermission }
  | { kind: "subagent"; permission: SubagentPendingPermission };

/** 将父会话自身待决权限与子代理转发的待决权限按全局到达顺序合并。 */
export function allPendingPermissions(
  view: Pick<SessionView, "pendingPermission" | "pendingSubagentPermissions">,
): AggregatedPendingPermission[] {
  const items: { primary: number; secondary: number; entry: AggregatedPendingPermission }[] = [];
  if (view.pendingPermission !== undefined) {
    items.push({
      primary: view.pendingPermission.seq ?? 0,
      secondary: 0,
      entry: { kind: "session", permission: view.pendingPermission },
    });
  }
  for (const sub of view.pendingSubagentPermissions) {
    items.push({
      primary: sub.afterSeq,
      secondary: sub.order,
      entry: { kind: "subagent", permission: sub },
    });
  }
  items.sort((a, b) => a.primary - b.primary || a.secondary - b.secondary);
  return items.map((item) => item.entry);
}

/** 待回答的提问（ADR-0032）：客户端据此渲染提问面板并 respondQuestion */
export interface PendingQuestion {
  requestId: string;
  callId: string;
  questions: QuestionItem[];
  external?: true | undefined;
}

export interface SessionNotice {
  level: "info" | "warning" | "error";
  code: string;
  message: string;
  /** 产生时 view.entries.length，供客户端把提示固定在当时的位置 */
  afterEntry?: number | undefined;
}

// ── 归约器内部簿记（不进 JSON；符号键 + 不可枚举） ──────────

interface Bookkeeping {
  events: DurableEvent[];
  attachments: Map<number, UserEntry | ToolEntry>;
  /** callId → entries 中的工具条目（O(1) 查找） */
  tools: Map<string, ToolEntry>;
  /** callId → 最近的 permission.resolved payload（供晚到的 started/completed 回填） */
  resolved: Map<string, PermissionResolvedPayload>;
  externalAssistant?: AssistantEntry | undefined;
  ownedExternalCalls?: Set<string> | undefined;
}

const BOOKKEEPING = Symbol("nocturne.view.bookkeeping");
const entryVersions = new WeakMap<ViewEntry, number>();

/** Invalidation counter for this object only. Capture the number when consuming a mutable entry. */
export function entryVersion(entry: ViewEntry): number {
  return entryVersions.get(entry) ?? 0;
}

function markEntryChanged(entry: ViewEntry): void {
  entryVersions.set(entry, entryVersion(entry) + 1);
}

type InternalView = SessionView & { [BOOKKEEPING]?: Bookkeeping };

function book(view: SessionView): Bookkeeping {
  const iv = view as InternalView;
  let b = iv[BOOKKEEPING];
  if (b === undefined) {
    b = { events: [], tools: new Map(), resolved: new Map(), attachments: new Map() };
    Object.defineProperty(iv, BOOKKEEPING, { value: b, enumerable: false });
  }
  return b;
}

// ── API ────────────────────────────────────────────────────

/** 正在追加的外部助手段。权限等事件可在它之后插入其他条目。 */
export function currentExternalAssistant(view: SessionView): AssistantEntry | undefined {
  return (view as InternalView)[BOOKKEEPING]?.externalAssistant;
}

export function createSessionView(): SessionView {
  return {
    dispatches: [],
    title: undefined,
    firstTitle: undefined,
    generatedTitle: undefined,
    userTitle: undefined,
    todos: [],
    notes: [],
    pages: [],
    artifacts: [],
    backgroundShells: [],
    revision: 0,
    meta: undefined,
    config: { model: undefined, permissionPreset: undefined, reasoningEffort: undefined },
    status: "idle",
    retry: undefined,
    currentTurn: undefined,
    lastTurn: undefined,
    turnCount: 0,
    usage: { inputTokens: 0, outputTokens: 0 },
    pendingPermission: undefined,
    pendingSubagentPermissions: [],
    pendingQuestion: undefined,
    entries: [],
    live: { assistants: [], tools: [] },
    notices: [],
    mcpServers: {},
    lastSeq: 0,
  };
}

export function reduceSessionView(view: SessionView, event: RuntimeEvent): void {
  view.revision += 1;
  if (isDurableEvent(event)) {
    book(view).events.push(event);
    view.lastSeq = event.seq;
    if (isDurableEventType(event.type)) {
      // ADR-0076 §2：目标按全部事件推进，回退重建不重算
      const goal = reduceGoal(view.goal, event, view.currentTurn !== undefined);
      if (goal !== view.goal) view.goal = goal;
      const plan = reducePlan(view.plan, event);
      if (plan !== view.plan) view.plan = plan;
      const suite = reduceSuiteDurable(view.suite, event);
      if (suite !== view.suite) view.suite = suite;
      reduceDurable(view, event);
      const createdEv = book(view).events[0];
      const forkSeq =
        createdEv?.type === "session.created" ? (createdEv.payload.forkedFrom?.seq ?? 0) : 0;
      const ensemble = reduceEnsembleDurable(view.ensemble, event, {
        forkSeq,
        maestroModel: view.config.model,
      });
      if (ensemble !== view.ensemble) view.ensemble = ensemble;
    }
  } else if (isEphemeralEventType(event.type)) {
    reduceEphemeral(view, event);
  }
  // 未知类型：忽略（events.md §8）
}

export function replaySessionView(events: readonly DurableEvent[]): SessionView {
  const view = createSessionView();
  for (const ev of events) reduceSessionView(view, ev);
  return view;
}

/** Read-only event history already delivered to this view, including rewind markers. */
export function sessionViewDurableEvents(view: SessionView): readonly DurableEvent[] {
  return (view as InternalView)[BOOKKEEPING]?.events ?? [];
}

/** Rebuild from the events already delivered to this view, excluding live overlays and snapshots. */
export function replayPersistedSessionView(view: SessionView): SessionView {
  return replaySessionView(sessionViewDurableEvents(view));
}

// ── 持久事件 ────────────────────────────────────────────────

function reduceDurable(view: SessionView, event: DurableEvent, rebuilding = false): void {
  const b = book(view);
  const turnId = event.turnId;
  const created = b.events[0];
  const forkSeq = created?.type === "session.created" ? (created.payload.forkedFrom?.seq ?? 0) : 0;
  if (
    event.seq > forkSeq &&
    event.type === "tool.completed" &&
    event.payload.name === "shell" &&
    event.payload.status === "ok"
  ) {
    const output = event.payload.output as
      { background?: unknown; taskId?: unknown; logPath?: unknown } | undefined;
    if (
      output?.background === true &&
      typeof output.taskId === "string" &&
      typeof output.logPath === "string"
    ) {
      const started = b.events.find(
        (item) => item.type === "tool.started" && item.payload.callId === event.payload.callId,
      );
      const input =
        started?.type === "tool.started"
          ? (started.payload.input as { name?: string; command?: string })
          : undefined;
      const old = view.backgroundShells.find((task) => task.taskId === output.taskId);
      if (old) old.startedAt = started?.time ?? event.time;
      if (!old)
        view.backgroundShells.push({
          taskId: output.taskId,
          callId: event.payload.callId,
          command: input?.command ?? "",
          name: input?.name?.length ? input.name : (input?.command?.split(/\r?\n/)[0] ?? ""),
          logPath: output.logPath,
          outputChars: 0,
          startedAt: started?.time ?? event.time,
          status: "running",
        });
    }
  }
  if (
    event.type === "shell.result_discarded" ||
    event.type === "shell.task_stopped" ||
    (event.type === "message.user" && event.payload.backgroundShell)
  ) {
    const result = event.type === "message.user" ? event.payload.backgroundShell : event.payload;
    if (!result) return;
    const task = view.backgroundShells.find((item) => item.taskId === result.taskId);
    if (task) {
      task.status = result.status;
      task.endedAt = event.time;
      if (result.exitCode !== undefined) task.exitCode = result.exitCode;
      if (result.signal !== undefined) task.signal = result.signal;
    }
  }
  reducePageComments(view.pages, event);
  switch (event.type) {
    case "session.dispatched": {
      if (
        event.seq > forkSeq &&
        !view.dispatches.some((d) => d.dispatchId === event.payload.dispatchId)
      )
        view.dispatches.push({ ...event.payload });
      break;
    }
    case "session.watched": {
      if (
        event.seq > forkSeq &&
        !view.dispatches.some((d) => d.dispatchId === event.payload.dispatchId)
      )
        view.dispatches.push({ ...event.payload, action: "watch" });
      break;
    }
    case "session.unwatched": {
      view.dispatches = view.dispatches.filter((d) => d.dispatchId !== event.payload.dispatchId);
      break;
    }
    case "session.rewound": {
      if (!rebuilding && event.payload.mode !== "files") {
        // ponytail: rebuild only on explicit rewind; normal event delivery stays O(1).
        const rebuilt = createSessionView();
        book(rebuilt).events = b.events;
        const createdEv = b.events[0];
        const forkSeq =
          createdEv?.type === "session.created" ? (createdEv.payload.forkedFrom?.seq ?? 0) : 0;
        for (const ev of effectiveEvents(b.events)) {
          reduceDurable(rebuilt, ev, true);
          const ensemble = reduceEnsembleDurable(rebuilt.ensemble, ev, {
            forkSeq,
            maestroModel: rebuilt.config.model,
          });
          if (ensemble !== rebuilt.ensemble) rebuilt.ensemble = ensemble;
        }
        view.entries = rebuilt.entries;
        if (view.meta?.assistant) {
          view.turnOrigins = rebuilt.turnOrigins;
          view.assistantRecords = rebuilt.assistantRecords;
        }
        view.dispatches = rebuilt.dispatches;
        view.backgroundShells = rebuilt.backgroundShells;
        view.currentCwd = rebuilt.currentCwd;
        view.firstTitle = rebuilt.firstTitle;
        // 标题是会话元数据，不随对话回退；保留当前两个显式来源。
        view.title = visibleTitle(view);
        view.todos = rebuilt.todos;
        view.notes = rebuilt.notes;
        view.pages = rebuilt.pages;
        view.artifacts = rebuilt.artifacts;
        if (rebuilt.ensemble !== undefined) {
          view.ensemble = rebuilt.ensemble;
        } else if (event.payload.fork === true || view.ensemble?.status !== "active") {
          view.ensemble = undefined;
        }
        view.lastTurn = rebuilt.lastTurn;
        view.currentTurn = undefined;
        view.pendingPermission = undefined;
        view.pendingSubagentPermissions = [];
        view.pendingQuestion = undefined;
        view.live = { assistants: [], tools: [] };
        view.status = "idle";
        view.retry = undefined;
        b.attachments = book(rebuilt).attachments;
        b.tools = book(rebuilt).tools;
        b.resolved = book(rebuilt).resolved;
      } else if (event.payload.fork !== true) {
        // 分叉追加的回退只截断对话，不提示（新会话本就从那条消息之前开始）
        pushNotice(
          view,
          event.seq,
          "rewound",
          rewindNotification(event.payload, b.events),
          event.payload,
        );
      }
      break;
    }
    case "session.created": {
      const p = event.payload;
      view.currentCwd = p.cwd;
      view.meta = {
        cwd: p.cwd,
        workspaceRoot: p.workspaceRoot,
        formatVersion: p.formatVersion,
        nocturneVersion: p.nocturneVersion,
        ...(p.assistant ? { assistant: p.assistant } : {}),
        ...(p.agent !== undefined ? { agent: p.agent } : {}),
      };
      view.config = {
        model: p.model,
        permissionPreset: p.permissionPreset,
        reasoningEffort: p.reasoningEffort,
      };
      break;
    }
    case "session.config_changed": {
      const p = event.payload;
      if (p.agent !== undefined && view.meta !== undefined) view.meta.agent = p.agent;
      if (p.worktree !== undefined) view.currentCwd = p.worktree.current;
      if (p.model !== undefined) view.config.model = p.model;
      if (p.permissionPreset !== undefined) view.config.permissionPreset = p.permissionPreset;
      if (p.reasoningEffort !== undefined) view.config.reasoningEffort = p.reasoningEffort;
      if (view.meta?.agent !== undefined) break;
      const lines: string[] = [];
      if (p.model !== undefined) lines.push(`模型已切换为 ${p.model.provider}/${p.model.model}`);
      if (p.permissionPreset !== undefined) lines.push(`权限预设已切换为 ${p.permissionPreset}`);
      // ADR-0018 §3：Turn 进行中切档只改持久化意图，下一 Turn 才生效——
      // 回放重建时 status=idle，该标注只出现在实时的 Turn 内切换场景
      if (p.reasoningEffort !== undefined)
        lines.push(
          `思考档位已切换为 ${p.reasoningEffort}` +
            (view.status !== "idle" ? "（下一 Turn 生效）" : ""),
        );
      // ADR-0022：shell 切换立即生效（下一次 shell 调用起）
      if (p.shell !== undefined) lines.push(`shell 已切换为 ${p.shell.kind}（${p.shell.path}）`);
      if (lines.length > 0) pushNotice(view, event.seq, "config", lines.join("\n"), p);
      break;
    }
    case "turn.started": {
      view.currentTurn = { turnId: turnId ?? "", turnIndex: event.payload.turnIndex };
      view.turnCount = Math.max(view.turnCount, event.payload.turnIndex);
      break;
    }
    case "assistant.notified":
    case "assistant.approval_expired":
      (view.assistantRecords ??= []).push(event);
      if (event.type === "assistant.approval_expired")
        pushNotice(
          view,
          event.seq,
          "permission",
          `未获批准：${event.payload.targets.join("、")}`,
          event.payload,
        );
      break;
    case "assistant.chat_delivery": {
      const { turnId: target, ...delivery } = event.payload;
      const all = (view.chatDeliveries ??= {});
      all[target] = [
        ...(all[target] ?? []).filter(
          (d) => !(d.connection === delivery.connection && d.requestId === delivery.requestId),
        ),
        delivery,
      ];
      break;
    }
    case "message.user": {
      if (
        turnId &&
        event.payload.origin &&
        (!event.payload.steer ||
          (event.payload.origin === "user" &&
            !event.payload.sessionReport &&
            !event.payload.subagent &&
            !event.payload.backgroundShell))
      )
        (view.turnOrigins ??= {})[turnId] = event.payload.origin;
      if (event.payload.steer === true && b.externalAssistant !== undefined) {
        finishExternalReply(b.externalAssistant);
        b.externalAssistant.finishReason = "stop";
        b.externalAssistant = undefined;
      }
      if (event.payload.sessionReport?.kind === "final") {
        const report = event.payload.sessionReport;
        view.dispatches = view.dispatches.filter(
          (d) => d.dispatchId !== report.dispatchId || d.targetSessionId !== report.targetSessionId,
        );
      }
      // ADR-0070 §7：任务清单归档只由非插话的用户消息触发
      if (
        event.payload.steer !== true &&
        view.todos.length > 0 &&
        view.todos.every((item) => item.status === "completed")
      )
        view.todos = [];
      // ADR-0089 修订：Runtime 安静提醒写进指挥日志供模型唤醒与重放，不在对话视图显示
      if (event.payload.ensembleQuietReminder === true) break;
      // ADR-0147：开场输入不显示，来源仍记入 turnOrigins
      if (event.payload.opening) break;
      if (
        event.payload.origin !== "schedule" &&
        view.firstTitle === undefined &&
        !view.entries.some((entry) => entry.kind === "user" && entry.origin !== "schedule")
      )
        view.firstTitle = firstUserText(event.payload);
      view.title = visibleTitle(view);
      const userFiles = stripInlineFromFiles(event.payload.files);
      view.entries.push({
        kind: "user",
        ...(event.payload.origin ? { origin: event.payload.origin } : {}),
        ...(event.payload.channel ? { channel: event.payload.channel } : {}),
        ...(event.payload.schedule ? { schedule: event.payload.schedule } : {}),
        key: `u:${event.payload.messageId}`,
        seq: event.seq,
        turnId: turnId ?? "",
        content: userMessageContent(event.payload),
        ...(userFiles !== undefined ? { files: userFiles } : {}),
        ...(event.payload.fileRefs !== undefined ? { fileRefs: event.payload.fileRefs } : {}),
        ...(event.payload.skill !== undefined ? { skill: event.payload.skill } : {}),
        ...(event.payload.delegate !== undefined ? { delegate: event.payload.delegate } : {}),
        ...(event.payload.steer === true ? { steer: true as const } : {}),
        ...(event.payload.subagent !== undefined ? { subagent: event.payload.subagent } : {}),
        ...(event.payload.backgroundShell !== undefined
          ? { backgroundShell: event.payload.backgroundShell }
          : {}),
        ...(event.payload.ensemble !== undefined ? { ensemble: event.payload.ensemble } : {}),
        ...(event.payload.suiteReport !== undefined
          ? { suiteReport: event.payload.suiteReport }
          : {}),
        ...(event.payload.dispatch !== undefined ? { dispatch: event.payload.dispatch } : {}),
        ...(event.payload.sessionReport !== undefined
          ? { sessionReport: event.payload.sessionReport }
          : {}),
        ...(event.payload.workMode !== undefined
          ? { workMode: normalizeWorkModeSnapshot(event.payload.workMode) }
          : {}),
        ...(event.payload.pageComments !== undefined
          ? { pageComments: event.payload.pageComments }
          : {}),
        ...(event.payload.openArtifactWake !== undefined
          ? { openArtifactWake: event.payload.openArtifactWake }
          : {}),
        ...(event.payload.quotes?.length ? { quotes: event.payload.quotes } : {}),
        ...(event.payload.attachments !== undefined
          ? { attachments: event.payload.attachments }
          : {}),
      });
      const entry = view.entries.at(-1);
      if (entry?.kind === "user") b.attachments.set(event.seq, entry);
      break;
    }
    case "page.model_called": {
      if (event.payload.usage && event.sessionId === created?.sessionId) {
        view.usage = addUsage(view.usage, event.payload.usage);
      }
      break;
    }
    case "attachment.described": {
      const entry = b.attachments.get(event.payload.attachmentRef.seq);
      if (entry !== undefined && event.payload.text !== "") {
        (entry.descriptions ??= []).push(event.payload);
        markEntryChanged(entry);
      }
      break;
    }
    case "session.titled": {
      if (event.payload.source === "user") view.userTitle = event.payload.title;
      else view.generatedTitle = event.payload.title;
      view.title = visibleTitle(view);
      break;
    }
    case "message.assistant": {
      const p = event.payload;
      view.live.assistants = view.live.assistants.filter((a) => a.messageId !== p.messageId);
      if (view.live.tools.length > 0 && p.toolCalls.length > 0) {
        const callIds = new Set(p.toolCalls.map((c) => c.callId));
        for (const tool of view.live.tools) {
          if (callIds.has(tool.callId)) tool.queued = true;
        }
      }
      view.entries.push({
        kind: "assistant",
        key: `a:${p.messageId}`,
        turnId: turnId ?? "",
        messageId: p.messageId,
        seq: event.seq,
        time: event.time,
        text: p.content
          .filter((c): c is Extract<ContentBlock, { type: "text" }> => c.type === "text")
          .map((c) => c.text)
          .join(""),
        reasoning: p.content
          .filter((c): c is Extract<ContentBlock, { type: "reasoning" }> => c.type === "reasoning")
          .map((c) => c.text)
          .join(""),
        toolCalls: p.toolCalls,
        model: p.model,
        usage: p.usage,
        ...(p.timing !== undefined ? { timing: p.timing } : {}),
        finishReason: p.finishReason,
      });
      break;
    }
    case "permission.reviewed": {
      const entry = promoteTool(view, b, event.payload.callId, turnId ?? "", event.seq);
      entry.review = event.payload;
      markEntryChanged(entry);
      break;
    }
    case "permission.requested": {
      const p = event.payload;
      const liveTool = view.live.tools.find((t) => t.callId === p.callId);
      const entry = promoteTool(view, b, p.callId, turnId ?? "", event.seq, p.parentCallId);
      entry.status = "awaiting_permission";
      entry.subjects = p.subjects;
      // ADR-0137：嵌套调用没有流式参数，用请求里的工具名命名等待确认的行
      if (entry.name === undefined && p.name !== undefined) entry.name = p.name;
      if (p.externalTool !== undefined) {
        entry.name ??= p.externalTool.name;
        entry.externalTitle ??= p.externalTool.title;
        entry.externalKind ??= p.externalTool.kind;
        entry.externalPaths ??= p.externalTool.paths?.map(normalizeExternalPath);
        entry.input ??= p.externalTool.rawInput;
      }
      if (entry.target === undefined && liveTool !== undefined) {
        const parsedTarget = parseDispatchedLiveTarget(liveTool.inputText);
        if (parsedTarget !== undefined) entry.target = parsedTarget;
      }
      markEntryChanged(entry);
      const mcpTarget = p.subjects.find((s) => s.kind === "mcp")?.target;
      // ACP 可能已创建带转发器名称的工具行。权限主体确定后即沿用执行器的名称。
      if (view.meta?.agent && mcpTarget !== undefined && p.externalTool === undefined) {
        entry.name = `mcp__${mcpTarget.replace("/", "__")}`;
        delete entry.externalTitle;
        delete entry.externalKind;
        delete entry.externalPaths;
        delete entry.input;
      }
      const resolvedToolName =
        entry.target?.name ??
        (mcpTarget !== undefined ? `mcp__${mcpTarget.replace("/", "__")}` : undefined) ??
        entry.name ??
        liveTool?.name;
      view.pendingPermission = {
        requestId: p.requestId,
        callId: p.callId,
        toolName: resolvedToolName,
        subjects: p.subjects,
        reason: p.reason,
        options: p.options,
        ...(p.externalOptions !== undefined ? { externalOptions: p.externalOptions } : {}),
        ...(p.externalTool !== undefined
          ? { externalTool: { ...p.externalTool, paths: entry.externalPaths } }
          : {}),
        ...(p.ruleSuggestion !== undefined ? { ruleSuggestion: p.ruleSuggestion } : {}),
        review: entry.review,
        seq: event.seq,
      };
      break;
    }
    case "permission.resolved": {
      const p = event.payload;
      b.resolved.set(p.callId, p);
      const entry = b.tools.get(p.callId);
      if (entry !== undefined) {
        entry.resolution = p;
        markEntryChanged(entry);
      }
      if (
        view.pendingPermission !== undefined &&
        ((p.requestId !== undefined && view.pendingPermission.requestId === p.requestId) ||
          view.pendingPermission.callId === p.callId)
      ) {
        view.pendingPermission = undefined;
      }
      // 审查结论由 permission.reviewed 展示，ADR-0139 的工作树拒绝无需通知行。
      if (p.source === "reviewer" || p.code === "other_worktree") break;
      const detail = p.rule !== undefined ? `${p.source}：${p.rule}` : p.source;
      const remembered =
        p.remember === "project" || p.remember === "pattern"
          ? "，已写入项目授权"
          : p.remember === "session"
            ? "，本会话内有效"
            : "";
      const fb = p.feedback !== undefined && p.feedback !== "" ? `（反馈：${p.feedback}）` : "";
      pushNotice(
        view,
        event.seq,
        "permission",
        `权限：${p.action}（${detail}）${remembered}${fb}`,
        p,
      );
      break;
    }
    case "tool.started": {
      const p = event.payload;
      for (const live of view.live.assistants) {
        if (live.turnId === turnId) pauseReply(live);
      }
      const id = p.externalToolCallId ?? p.callId;
      const entry = promoteTool(view, b, id, turnId ?? "", event.seq, p.parentCallId);
      if (p.externalToolCallId !== undefined) {
        (b.ownedExternalCalls ??= new Set()).add(id);
        delete entry.externalTitle;
        delete entry.externalKind;
        delete entry.externalPaths;
        b.tools.set(p.callId, entry);
        if (id !== p.callId) {
          const duplicate = view.entries.find(
            (item) => item.kind === "tool" && item.callId === p.callId,
          );
          if (duplicate !== undefined) view.entries.splice(view.entries.indexOf(duplicate), 1);
        }
      }
      entry.status = "running";
      entry.name = p.name;
      entry.input = p.input;
      if (p.target !== undefined) entry.target = p.target;
      entry.subjects = p.subjects;
      entry.permission = {
        action: p.permission.action,
        source: p.permission.source,
        rule: p.permission.rule,
        grant: p.permission.grant,
      };
      markEntryChanged(entry);
      break;
    }
    case "tool.completed": {
      const p = event.payload;
      if (!p.imported) {
        view.todos = todoItemsFromCompletion(p) ?? view.todos;
        view.notes = noteItemsFromCompletion(p) ?? view.notes;
      }
      // 未执行即终态：丢弃 preparing 残片（inputText 不属于可重放视图）
      view.live.tools = view.live.tools.filter((t) => t.callId !== p.callId);
      const entry = promoteTool(view, b, p.callId, turnId ?? "", event.seq, p.parentCallId);
      if (view.meta?.agent !== undefined) {
        (b.ownedExternalCalls ??= new Set()).add(p.callId);
        delete entry.externalTitle;
        delete entry.externalKind;
        delete entry.externalPaths;
      }
      entry.completedSeq = event.seq;
      entry.name = p.name;
      entry.status = p.status;
      entry.liveOutput = "";
      entry.result = {
        status: p.status,
        modelContent: p.modelContent,
        output: p.output,
        error: p.error,
        truncated: p.truncated === true,
        spillPath: p.spillPath,
        ...(p.attachments !== undefined ? { attachments: p.attachments } : {}),
        ...(p.files !== undefined ? { files: p.files } : {}),
        ...(p.ui !== undefined ? { ui: p.ui } : {}),
        ...(p.artifact !== undefined ? { artifact: p.artifact } : {}),
        ...(p.usage !== undefined ? { usage: p.usage } : {}),
        ...(p.usageModel !== undefined ? { usageModel: p.usageModel } : {}),
        durationMs: p.durationMs,
      };
      if (
        !rebuilding &&
        p.usage !== undefined &&
        (created?.type !== "session.created" || event.sessionId === created.sessionId)
      ) {
        view.usage = addUsage(view.usage, p.usage);
        view.toolUsage = view.toolUsage === undefined ? p.usage : addUsage(view.toolUsage, p.usage);
      }
      const inlineFiles = p.status === "ok" ? filterInlinePageFiles(p.files) : [];
      if (inlineFiles.length > 0) {
        entry.inlineFiles = inlineFiles;
        const createdEv = b.events[0];
        const sessionId =
          createdEv?.type === "session.created" ? createdEv.sessionId : event.sessionId;
        const forkedFrom =
          createdEv?.type === "session.created" ? createdEv.payload.forkedFrom : undefined;
        for (const file of inlineFiles) {
          appendSessionPageFromFile(view.pages, file, event.seq, {
            sessionId,
            eventSessionId: event.sessionId,
            forkedFrom,
          });
        }
      } else {
        delete entry.inlineFiles;
      }
      if (p.status === "ok" && p.artifact !== undefined) {
        appendSessionArtifactFromCompletion(view.artifacts, p.artifact, event.seq, event.time);
      }
      markEntryChanged(entry);
      b.attachments.set(event.seq, entry);
      // ADR-0032 §3：待回答的提问随对应调用的结算清除
      if (view.pendingQuestion?.callId === p.callId) view.pendingQuestion = undefined;
      break;
    }
    case "external.update":
      reduceExternalUpdate(view, b, event);
      break;
    case "external.question": {
      const p = event.payload;
      const callId = p.toolCallId ?? p.requestId;
      if (view.pendingQuestion?.requestId === p.requestId) view.pendingQuestion = undefined;
      const entry = promoteTool(view, b, callId, turnId ?? "", event.seq);
      (b.ownedExternalCalls ??= new Set()).add(callId);
      delete entry.externalTitle;
      delete entry.externalKind;
      delete entry.externalPaths;
      entry.name = "ask_user";
      entry.input = { questions: p.questions };
      entry.completedSeq = event.seq;
      entry.status = p.action === "cancel" ? "cancelled" : "ok";
      const answers = p.answers ?? [];
      entry.result = {
        status: entry.status,
        modelContent: formatQuestionAnswers(p.questions, answers),
        output: {
          answers: answers.map((answer, index) => ({
            ...answer,
            question: p.questions[index]?.question,
          })),
        },
        error: undefined,
        truncated: false,
        spillPath: undefined,
        durationMs: undefined,
      };
      markEntryChanged(entry);
      break;
    }
    case "external.turn_completed": {
      const p = event.payload;
      const reason = p.stopReason === "cancelled" ? "aborted" : p.error ? "error" : "done";
      if (b.externalAssistant !== undefined) {
        finishExternalReply(b.externalAssistant);
        b.externalAssistant.finishReason = reason === "aborted" ? "aborted" : "stop";
        b.externalAssistant = undefined;
      }
      for (const entry of b.tools.values()) {
        if (
          entry.turnId === turnId &&
          (entry.status === "running" || entry.status === "awaiting_permission")
        ) {
          entry.status = reason === "aborted" ? "cancelled" : "interrupted";
          markEntryChanged(entry);
        }
      }
      const turnIndex = view.currentTurn?.turnIndex ?? view.turnCount;
      const usage = p.usage ?? { inputTokens: 0, outputTokens: 0 };
      view.lastTurn = { turnIndex, reason, steps: 0, usage, recovered: p.recovered === true };
      view.usage = addUsage(view.usage, usage);
      view.currentTurn = undefined;
      view.status = "idle";
      view.pendingPermission = undefined;
      view.pendingQuestion = undefined;
      view.live = { assistants: [], tools: [] };
      if (p.error !== undefined) pushNotice(view, event.seq, "turn_end", p.error.message, p);
      break;
    }
    case "context.compacted": {
      const p = event.payload;
      // 助理换段时摘要写在新段开头，不是一次可见的压缩
      if (p.kind === "summary" && !(view.meta?.assistant && view.entries.length === 0))
        pushNotice(view, event.seq, "compacted", compactedNoticeText(), p);
      break;
    }
    case "turn.completed": {
      const p = event.payload;
      const closing =
        view.currentTurn !== undefined && view.currentTurn.turnId === turnId
          ? view.currentTurn
          : undefined;
      if (closing !== undefined) view.currentTurn = undefined;
      view.turnCount = Math.max(view.turnCount, closing?.turnIndex ?? 0);
      view.lastTurn = {
        turnIndex: closing?.turnIndex ?? view.turnCount,
        reason: p.reason,
        steps: p.steps,
        usage: p.usage,
        recovered: p.recovered === true,
      };
      view.usage = addUsage(view.usage, p.usage);
      view.status = "idle";
      view.retry = undefined;
      view.pendingPermission = undefined;
      view.pendingQuestion = undefined;
      // 串行管线同一时刻至多一个 Turn；LiveTool.turnId 可空，
      // 按 turnId 筛会留下无持久落点的孤儿（view.md §3）
      view.live = { assistants: [], tools: [] };
      if (p.reason !== "done") {
        const detail = p.error !== undefined ? `${p.error.code} ${p.error.message}` : "";
        const message =
          p.recovered === true
            ? `上次进程退出，已按 ${p.error?.code ?? "error"} 收束：${p.error?.message ?? ""}`
            : `Turn 结束（${p.reason}）${detail !== "" ? `：${detail}` : ""}`;
        pushNotice(view, event.seq, "turn_end", message, p);
      }
      break;
    }
  }
}

function appendReply(entry: LiveAssistant | AssistantEntry, delta: string, time: string): void {
  if (!delta) return;
  if (entry.text.length === (entry.replyTextOffset ?? 0)) {
    const started = Date.parse(time);
    if (Number.isFinite(started)) entry.replyStartedAt = started;
  }
  entry.text += delta;
}

function pauseReply(entry: LiveAssistant | AssistantEntry): void {
  if (!entry.text) return;
  delete entry.replyStartedAt;
  entry.replyTextOffset = entry.text.length;
}

function finishExternalReply(entry: AssistantEntry): void {
  delete entry.receivingExternal;
  delete entry.replyStartedAt;
  delete entry.replyTextOffset;
  markEntryChanged(entry);
}

function reduceExternalUpdate(
  view: SessionView,
  book: Bookkeeping,
  event: DurableEvent<"external.update">,
): void {
  const update = event.payload.update;
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const content = externalRecord(update.content);
      if (
        content?.type !== "text" ||
        typeof content.text !== "string" ||
        view.config.model === undefined
      )
        return;
      let entry = book.externalAssistant;
      if (entry?.turnId !== (event.turnId ?? "")) {
        if (entry !== undefined) finishExternalReply(entry);
        const messageId = `external:${event.seq}`;
        entry = {
          kind: "assistant",
          key: `a:${messageId}`,
          messageId,
          receivingExternal: true,
          turnId: event.turnId ?? "",
          seq: event.seq,
          time: event.time,
          text: "",
          reasoning: "",
          toolCalls: [],
          model: view.config.model,
          usage: undefined,
          finishReason: "stop",
        };
        book.externalAssistant = entry;
        view.entries.push(entry);
      }
      if (content.text) {
        if (update.sessionUpdate === "agent_message_chunk")
          appendReply(entry, content.text, event.time);
        else {
          pauseReply(entry);
          entry.reasoning += content.text;
        }
        markEntryChanged(entry);
      }
      break;
    }
    case "tool_call":
    case "tool_call_update": {
      const callId = update.toolCallId;
      if (typeof callId !== "string") return;
      if (update.sessionUpdate === "tool_call" && book.externalAssistant !== undefined) {
        finishExternalReply(book.externalAssistant);
        book.externalAssistant = undefined;
      }
      const name = typeof update.name === "string" ? update.name : undefined;
      const input = update.rawInput ?? update.args;
      const entry = promoteTool(view, book, callId, event.turnId ?? "", event.seq);
      if (book.ownedExternalCalls?.has(callId)) return;
      markEntryChanged(entry);
      const recipe = externalAgentSessionRecipe(event.payload.recipe)?.session;
      const todos =
        recipe === undefined
          ? undefined
          : externalAgentTodoItems(recipe, name ?? entry.name, input);
      if (todos !== undefined) {
        view.todos = todos;
        entry.externalTodos = todos;
      }
      entry.name = name ?? entry.name;
      if (typeof update.title === "string") entry.externalTitle = update.title;
      if (typeof update.kind === "string") entry.externalKind = update.kind;
      if (Array.isArray(update.locations)) {
        const paths = update.locations.flatMap((item: unknown) => {
          const location = externalRecord(item);
          return typeof location?.path === "string" ? [normalizeExternalPath(location.path)] : [];
        });
        if (paths.length > 0) entry.externalPaths = paths;
      }
      entry.input = input ?? entry.input;
      const status =
        update.status === "completed" ? "ok" : update.status === "failed" ? "error" : undefined;
      if (status === undefined) {
        if (entry.status !== "awaiting_permission" || update.status === "in_progress")
          entry.status = "running";
        return;
      }
      const content = Array.isArray(update.content) ? update.content.map(externalRecord) : [];
      const files = content.flatMap((item) => {
        if (
          item?.type !== "diff" ||
          typeof item.path !== "string" ||
          typeof item.newText !== "string"
        )
          return [];
        const path = normalizeExternalPath(item.path);
        return [
          {
            path,
            diff: diffLines(
              typeof item.oldText === "string" ? item.oldText : "",
              item.newText,
              path,
            ),
          },
        ];
      });
      if (files.length > 0) entry.externalPaths = files.map((file) => file.path);
      const modelContent = content
        .flatMap((item) => {
          const block = item?.type === "content" ? externalRecord(item.content) : undefined;
          return block?.type === "text" && typeof block.text === "string" ? [block.text] : [];
        })
        .join("\n");
      entry.status = status;
      entry.result = {
        status,
        modelContent,
        output: files.length > 0 ? { files } : update.rawOutput,
        error: undefined,
        truncated: false,
        spillPath: undefined,
        ...(event.payload.attachments !== undefined
          ? { attachments: event.payload.attachments }
          : {}),
        durationMs: undefined,
      };
      break;
    }
    case "session_info_update": {
      const title = externalSessionTitle(update);
      if (title !== undefined) {
        view.generatedTitle = title;
        view.title = visibleTitle(view);
      }
      break;
    }
    case "usage_update":
      if (typeof update.used === "number" && typeof update.size === "number") {
        view.externalContextUsage = { used: update.used, size: update.size };
      }
      break;
    case "available_commands_update":
      view.externalCommands = externalAvailableCommands(update) ?? view.externalCommands;
      break;
    case "plan":
      if (
        externalAgentSessionRecipe(event.payload.recipe)?.session.todoFromPlan === true &&
        Array.isArray(update.entries)
      ) {
        view.todos = update.entries.flatMap((item: unknown) => {
          const entry = externalRecord(item);
          if (typeof entry?.content !== "string") return [];
          const status = entry.status;
          if (status !== "pending" && status !== "in_progress" && status !== "completed") return [];
          return [{ text: entry.content, status }];
        });
      }
      break;
  }
}

/** 摘要回执文案，供 CLI 渲染行与共享视图的 notice 使用。 */
export function compactedNoticeText(): string {
  return "上下文已压缩为摘要";
}

function parseDispatchedLiveTarget(
  inputText: string,
): { name: string; input: unknown } | undefined {
  if (inputText === "") return undefined;
  try {
    const parsed = JSON.parse(inputText) as { tool?: unknown; arguments?: unknown } | null;
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      typeof parsed.tool === "string" &&
      parsed.tool !== ""
    ) {
      return { name: parsed.tool, input: parsed.arguments ?? {} };
    }
  } catch {
    // 流式半截 JSON 忽略
  }
  return undefined;
}

function promoteTool(
  view: SessionView,
  b: Bookkeeping,
  callId: string,
  turnId: string,
  seq: number,
  parentCallId?: string,
): ToolEntry {
  const liveIdx = view.live.tools.findIndex((t) => t.callId === callId);
  const live = liveIdx >= 0 ? view.live.tools.splice(liveIdx, 1)[0] : undefined;
  let entry = b.tools.get(callId);
  if (entry === undefined) {
    entry = {
      kind: "tool",
      key: `t:${callId}`,
      turnId,
      callId,
      name: live?.name,
      seq,
      status: "running",
      input: undefined,
      subjects: [],
      permission: undefined,
      resolution: b.resolved.get(callId),
      liveOutput: "",
      result: undefined,
      ...(parentCallId !== undefined ? { parentCallId } : {}),
    };
    b.tools.set(callId, entry);
    // ADR-0137：嵌套调用排在所属 execute 及其已有嵌套行之后，不被同轮其他条目隔开
    const after =
      parentCallId === undefined
        ? -1
        : view.entries.findLastIndex(
            (e) =>
              e.kind === "tool" && (e.callId === parentCallId || e.parentCallId === parentCallId),
          );
    if (after >= 0) view.entries.splice(after + 1, 0, entry);
    else view.entries.push(entry);
  } else if (parentCallId !== undefined && entry.parentCallId !== parentCallId) {
    entry.parentCallId = parentCallId;
    markEntryChanged(entry);
  }
  if (entry.name === undefined && live !== undefined) {
    entry.name = live.name;
    markEntryChanged(entry);
  }
  return entry;
}

function pushNotice(
  view: SessionView,
  seq: number,
  subtype: NoticeEntry["subtype"],
  message: string,
  payload: unknown,
): void {
  view.entries.push({
    kind: "notice",
    key: `n:${seq}`,
    seq,
    subtype,
    message,
    payload,
  });
}

/**
 * 会话累计用量的即时值：已结束 Turn 的累计（`view.usage`，turn.completed 时累加）
 * 加上进行中 Turn 已写入的 assistant 消息用量，客户端不必等 Turn 结束才更新。
 * Turn 结束后以 turn.completed 的用量为准。
 */
export function sessionUsageSoFar(view: SessionView): Usage {
  const turnId = view.currentTurn?.turnId;
  if (turnId === undefined) return view.usage;
  let usage = view.usage;
  for (const entry of view.entries) {
    if (entry.kind === "assistant" && entry.turnId === turnId && entry.usage !== undefined)
      usage = addUsage(usage, entry.usage);
  }
  return usage;
}

export function sessionCacheUsageSoFar(
  view: SessionView,
  usage: Usage = sessionUsageSoFar(view),
): Usage {
  const tool = view.toolUsage;
  if (tool === undefined) return usage;
  return {
    inputTokens: usage.inputTokens - tool.inputTokens,
    outputTokens: usage.outputTokens - tool.outputTokens,
    cacheReadTokens:
      usage.cacheReadTokens === undefined
        ? undefined
        : usage.cacheReadTokens - (tool.cacheReadTokens ?? 0),
    cacheWriteTokens:
      usage.cacheWriteTokens === undefined
        ? undefined
        : usage.cacheWriteTokens - (tool.cacheWriteTokens ?? 0),
  };
}

function addUsage(a: Usage, b: Usage): Usage {
  const out: Usage = {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
  const cr = (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0);
  const cw = (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0);
  const rt = (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0);
  if (cr > 0) out.cacheReadTokens = cr;
  if (cw > 0) out.cacheWriteTokens = cw;
  if (rt > 0) out.reasoningTokens = rt;
  return out;
}

// ── 临时事件 ────────────────────────────────────────────────

function reduceEphemeral(view: SessionView, event: EphemeralEvent): void {
  if (event.type === "shell.task_updated") {
    const task = { ...event.payload.task };
    const index = view.backgroundShells.findIndex((item) => item.taskId === task.taskId);
    if (index < 0) view.backgroundShells.push(task);
    else {
      task.startedAt = view.backgroundShells[index]?.startedAt ?? task.startedAt;
      view.backgroundShells[index] = task;
    }
    return;
  }
  if (event.type === "ensemble.member_updated") {
    applyEnsembleMemberUpdated(view.ensemble, event.payload);
    return;
  }
  if (event.type === "suite.thread_updated") {
    applySuiteThreadUpdated(view.suite, event.payload);
    return;
  }
  if (event.type === "subagent.permissions") {
    view.pendingSubagentPermissions = event.payload.pending.map((item) => ({ ...item }));
    return;
  }
  switch (event.type) {
    case "runtime.status": {
      view.status = event.payload.status;
      if (view.status !== "retrying") view.retry = undefined;
      break;
    }
    case "provider.retry": {
      view.retry = event.payload;
      view.status = "retrying";
      const discarded = event.payload.discarded;
      if (discarded !== undefined) {
        view.live.assistants = view.live.assistants.filter(
          (a) => a.messageId !== discarded.messageId,
        );
        view.live.tools = view.live.tools.filter((t) => !discarded.callIds.includes(t.callId));
      }
      break;
    }
    case "runtime.warning": {
      view.notices.push({
        level: "warning",
        code: event.payload.code,
        message: event.payload.message,
        afterEntry: view.entries.length,
      });
      break;
    }
    case "runtime.error": {
      view.notices.push({
        level: "error",
        code: event.payload.code,
        message: event.payload.message,
        afterEntry: view.entries.length,
      });
      if (event.payload.code === "session_failed") view.status = "failed";
      break;
    }
    case "message.assistant.delta": {
      const p = event.payload;
      let a = view.live.assistants.find((x) => x.messageId === p.messageId);
      if (a === undefined) {
        a = {
          kind: "assistant",
          messageId: p.messageId,
          turnId: event.turnId,
          text: "",
          reasoning: "",
        };
        view.live.assistants.push(a);
      }
      if (p.kind === "text") appendReply(a, p.delta, event.time);
      else if (p.delta) {
        pauseReply(a);
        a.reasoning += p.delta;
      }
      break;
    }
    case "tool.input.delta": {
      const p = event.payload;
      let t = view.live.tools.find((x) => x.callId === p.callId);
      if (t === undefined) {
        for (const live of view.live.assistants) {
          if (live.turnId === event.turnId) pauseReply(live);
        }
        t = { kind: "tool", callId: p.callId, name: p.name, turnId: event.turnId, inputText: "" };
        view.live.tools.push(t);
      }
      t.inputText += p.delta;
      break;
    }
    case "tool.progress": {
      const b = book(view);
      const entry = b.tools.get(event.payload.callId);
      if (entry !== undefined) {
        const { chunk, stream } = event.payload;
        if (stream === "info") {
          if (entry.liveOutput !== "" && !entry.liveOutput.endsWith("\n")) entry.liveOutput += "\n";
          entry.liveOutput += `${chunk}\n`;
        } else {
          entry.liveOutput += chunk;
        }
        markEntryChanged(entry);
      }
      break;
    }
    case "mcp.server": {
      const { name, state, toolCount, error } = event.payload;
      if (state === "stopped") {
        // 重建对象而非 delete（no-dynamic-delete）
        view.mcpServers = Object.fromEntries(
          Object.entries(view.mcpServers).filter(([key]) => key !== name),
        );
        break;
      }
      view.mcpServers[name] = {
        state,
        ...(toolCount !== undefined ? { toolCount } : {}),
        ...(error !== undefined ? { error } : {}),
      };
      break;
    }
    case "question.requested": {
      // ADR-0032 §3：待回答的提问只来自此临时事件，不进持久化 entries
      const p = event.payload;
      view.pendingQuestion = {
        requestId: p.requestId,
        callId: p.callId,
        questions: p.questions,
        ...(p.external === true ? { external: true } : {}),
      };
      break;
    }
  }
}
