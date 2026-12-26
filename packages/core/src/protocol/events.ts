/**
 * 事件信封与事件类型（docs/protocols/events.md 第 2、3 节）。
 * 持久化事件构成会话日志的唯一事实来源；临时事件只发布不写日志。
 */
import type {
  AssistantPart,
  AssistantChatDelivery,
  AssistantMemoryConsolidated,
  AssistantNotification,
  AssistantApprovalExpired,
} from "./assistant.js";
import type { SkillSnapshot } from "./skills.js";
import type { HookContextEntry, HookContextPoint } from "./hook-context.js";
import type {
  EnsembleCreatedPayload,
  EnsembleEndedPayload,
  EnsembleMemberAddedPayload,
  EnsembleMemberModelChangedPayload,
  EnsembleMemberRemovedPayload,
  EnsembleMemberUpdatedPayload,
  EnsembleOverviewUpdatedPayload,
  EnsemblePostDelivery,
  EnsemblePostedPayload,
} from "./ensemble.js";
import type {
  SuiteReportDelivery,
  SuiteThreadModelChangedPayload,
  SuiteThreadReopenedPayload,
  SuiteThreadReportedPayload,
  SuiteThreadResolvedPayload,
  SuiteThreadStartedPayload,
  SuiteThreadUpdatedPayload,
} from "./suite.js";
import type { GoalConfig, PlanConfig, WorkModeSnapshot } from "./work-modes.js";
import type { PageCommentsSnapshot } from "./page-comments.js";
import type { OpenArtifactWakeSnapshot, ToolCompletedArtifact } from "./open-artifact.js";
import type { MessageQuote } from "./quotes.js";
import type {
  SessionDispatch,
  SessionWatch,
  SessionDispatchSource,
  SessionReportDelivery,
} from "./session-dispatch.js";
import type {
  AgentDelegation,
  AssistantTiming,
  ContentBlock,
  ExternalPermissionOption,
  FileRef,
  FinishReason,
  ImageAttachment,
  FileAttachment,
  ModelProtocol,
  ModelRef,
  PendingInputItem,
  PermissionAction,
  PermissionOption,
  PermissionSource,
  PermissionSubject,
  QuestionItem,
  ReasoningEffort,
  SessionAgentMeta,
  SessionClient,
  AssistantInput,
  SessionSchedule,
  SessionSuiteMeta,
  ToolCallRef,
  Usage,
} from "./types.js";

// ── 持久化事件 payload ─────────────────────────────────────

export type ImportSource = "claude-code" | "codex";
export interface ImportableSession {
  id: string;
  title: string;
  cwd: string;
  updatedAt: number;
  sessionId?: string;
}

export function isImportedTurn(turnId: string | undefined): boolean {
  return turnId?.startsWith("imported-") === true;
}

export interface SessionCreatedPayload {
  imported?: { source: ImportSource; sourceId: string; importedAt: string } | undefined;
  /** 整个日志共用的格式版本，见 LOG_FORMAT_VERSION */
  formatVersion: number;
  nocturneVersion: string;
  cwd: string;
  workspaceRoot: string;
  model: ModelRef;
  permissionPreset: string;
  /** 初始思考档位（ADR-0018）；缺省按 off 处理 */
  reasoningEffort?: ReasoningEffort | undefined;
  /** 子会话的父关联（Phase 6，subagent.md 第 5 节）；仅子会话存在 */
  parent?: { sessionId: string; callId: string } | undefined;
  forkedFrom?: { sessionId: string; seq: number } | undefined;
  /** 定时任务发起的会话的来源（ADR-0064）；旧版本读到时忽略 */
  schedule?: SessionSchedule | undefined;
  /** ADR-0147：仅助理段，旧会话缺省。 */
  assistant?: AssistantPart | undefined;
  /** 外部 agent 或顶层会话创建的来源（ADR-0074 §5、ADR-0136 §6）。 */
  client?: SessionClient | undefined;
  /** 组曲会话归属（ADR-0097）；旧版本读到时忽略 */
  suite?: SessionSuiteMeta | undefined;
  /** 外部 agent 会话元数据（ADR-0138 §1）；仅外部 agent 会话存在，旧版本读到时忽略 */
  agent?: SessionAgentMeta | undefined;
}

export interface SessionConfigChangedPayload {
  /** 外部 agent 会话设定或记录 externalSessionId（ADR-0138 §1、§2）；旧版本忽略 */
  agent?: SessionAgentMeta | undefined;
  worktree?: { current: string; previous: string; branch?: string | undefined } | undefined;
  model?: ModelRef | undefined;
  permissionPreset?: string | undefined;
  /** 思考档位切换（ADR-0018）；payload 中存在的键覆盖当前值 */
  reasoningEffort?: ReasoningEffort | undefined;
  /**
   * shell 切换（ADR-0022）：记录生效的种类与可执行文件。
   * 只记录实际发生切换的事件（上层 env/config 覆盖时不发）。
   */
  shell?: { kind: string; path: string } | undefined;
  /** First observation has no previous value; subsequent changes record the previous branch. */
  branch?: { current: string; previous?: string } | undefined;
  /** 目标模式（ADR-0076 §2、§4）：每次写完整对象；旧版本忽略，不提升日志版本。 */
  goal?: GoalConfig | null | undefined;
  /** 计划模式（ADR-0076 §2、§5）：进入时记下要恢复的预设，null 表示退出 */
  plan?: PlanConfig | null | undefined;
  /** MCP 环境可用性变化（ADR-0071）；旧版本忽略，不提升日志版本。 */
  mcp?:
    | {
        server: string;
        available: boolean;
        reason?: string | undefined;
        autoRetry?: boolean | undefined;
      }[]
    | undefined;
}

export interface TurnStartedPayload {
  turnIndex: number;
}

export interface SubagentChanges {
  branch: string;
  base: string;
  head: string;
  snapshot: boolean;
  worktree: string;
  files: {
    path: string;
    status: "added" | "modified" | "deleted";
    additions?: number;
    deletions?: number;
  }[];
}

/** 后台子代理结果（ADR-0073 §3）：`message.user.subagent` */
export interface SubagentResult {
  childSessionId: string;
  /** 启动它的那次 task 调用 */
  callId: string;
  status: "ok" | "error" | "timeout" | "cancelled" | "interrupted";
  /** error 时的错误码，同同步调用 */
  code?: string | undefined;
  /** 启动参数 profile / default，界面显示用 */
  profile?: string | undefined;
  /** 后台运行时长；interrupted 没有 */
  durationMs?: number | undefined;
  changes?: SubagentChanges | undefined;
}

import type { BackgroundShellTask } from "./background-shell.js";
export interface BackgroundShellResult {
  name?: string | undefined;
  taskId: string;
  callId: string;
  status: "exited" | "timeout" | "killed" | "interrupted";
  exitCode?: number | undefined;
  signal?: string | undefined;
}

export interface MessageUserPayload extends AssistantInput {
  /** 助理输入落盘时的本地时间说明。仅投影给模型，客户端正文不包含它。 */
  localTimeContext?: string | undefined;
  /** 派发消息的发起方与关联 id（ADR-0136 §3）。 */
  dispatch?: SessionDispatchSource | undefined;
  /** 顶层会话自动回报；旧只读客户端按普通用户消息显示。 */
  sessionReport?: SessionReportDelivery | undefined;
  backgroundShell?: BackgroundShellResult | undefined;
  subagent?: SubagentResult | undefined;
  /** Ensemble 留言板帖子投递标记（ADR-0089 §7）；旧版本忽略未知字段，不提升 formatVersion */
  ensemble?: EnsemblePostDelivery | undefined;
  /** Ensemble Runtime 安静提醒标记（ADR-0089 §9 修订）：写进指挥日志供模型唤醒与重放，不在对话视图显示 */
  ensembleQuietReminder?: true | undefined;
  /** 首个正文块是外部指挥或协调者的角色说明。 */
  externalRolePrompt?: true | undefined;
  /** 组曲线程自动汇报投递标记（ADR-0097 §3.4）；旧版本忽略未知字段，不提升 formatVersion */
  suiteReport?: SuiteReportDelivery | undefined;
  messageId: string;
  content: ContentBlock[];
  /** 随消息附带的图片引用（ADR-0023，粘贴/拖入）；无附件时缺省 */
  attachments?: ImageAttachment[] | undefined;
  files?: FileAttachment[] | undefined;
  fileRefs?: FileRef[] | undefined;
  /** 技能调用随消息持久化的正文快照（skills.md 第 2 节）；普通消息缺省 */
  skill?: SkillSnapshot | undefined;
  /** 外部委派快照；对应的明确 task 指令同时保存在 content 中。 */
  delegate?: AgentDelegation | undefined;
  /**
   * 运行中插话（ADR-0070）：该消息由当前 Turn 的安全点插入，不是新 Turn 的开始。
   * 兼容扩展，旧版本按普通用户消息读取，不提升 formatVersion。
   */
  steer?: true | undefined;
  /**
   * 执行方式（ADR-0076 §1）：说明块正文快照，content 末尾同时含 `<work-mode>` 文本块。
   * 兼容扩展，旧版本按普通用户消息读取，不提升 formatVersion。
   */
  workMode?: WorkModeSnapshot | undefined;
  /**
   * 面板页面评论（ADR-0113）：记录页面 id、版本号、标题与评论列表，content 末尾同时含 `<page-comments>` 英文块。
   * 兼容扩展，旧版本按普通用户消息读取，不提升 formatVersion。
   */
  pageComments?: PageCommentsSnapshot | undefined;
  /**
   * Open Artifact 评论/请求唤醒快照（ADR-0125 第二批）：供界面展示来源作品与位置，正文保留完整上下文。
   * 兼容扩展，旧版本按普通用户消息读取，不提升 formatVersion。
   */
  openArtifactWake?: OpenArtifactWakeSnapshot | undefined;
  /**
   * 引用回复（ADR-0116）：记录用户选中的消息片段与来源持久事件序号，content 最前面同时含 `> ` 引用文本块。
   * 兼容扩展，旧版本按普通用户消息读取，不提升 formatVersion。
   */
  quotes?: MessageQuote[] | undefined;
}

export interface AttachmentDescribedPayload {
  attachmentRef: { seq: number; index: number };
  model: string;
  /** 空串记录已失败的描述尝试，恢复后仍不重试。 */
  text: string;
  usage?: Usage | undefined;
}

export interface PageModelCalledPayload {
  page: string;
  model: string;
  usage?: Usage | undefined;
  durationMs: number;
  outcome: "ok" | "error" | "aborted";
}

export interface PagePermissionRequestedPayload {
  requestId: string;
  page: string;
  title: string;
  model: string;
}

export interface SessionTitledPayload {
  title: string;
  /** 旧事件缺省为 generated。 */
  source?: "generated" | "user" | undefined;
  model?: string | undefined;
  usage?: Usage | undefined;
}

export interface MessageAssistantPayload {
  messageId: string;
  model: ModelRef;
  /**
   * 产生本条消息的生效协议（ADR-0026 §6）：可选，旧版本读取忽略；
   * 无协议的 Provider（FakeProvider 等）不写。缺省时跨上下文回传
   * providerData 只比较服务商，与 ADR-0026 之前的行为一致。
   */
  protocol?: ModelProtocol | undefined;
  content: ContentBlock[];
  toolCalls: ToolCallRef[];
  usage?: Usage | undefined;
  /** 请求计时（ADR-0053 修订 2026-10-11）；旧日志没有，读取方按缺省处理 */
  timing?: AssistantTiming | undefined;
  finishReason: FinishReason | "aborted";
}

export interface ToolStartedPayload {
  imported?: true;
  callId: string;
  /** 外部 agent 会话中经 MCP 回调时对应的外部 toolCallId（ADR-0138 §5），用于视图合并成一行 */
  externalToolCallId?: string | undefined;
  name: string;
  /** 规范化后的输入 */
  input: unknown;
  /** 经 ToolTraits.dispatch 代理调用时记录解析后的目标工具与输入（ADR-0067 §3） */
  target?: { name: string; input: unknown } | undefined;
  /** 解析后的权限主体 */
  subjects: PermissionSubject[];
  /** `rule` 为命中规则的人读说明（permissions.md 5.3） */
  permission: {
    action: PermissionAction;
    source: PermissionSource;
    rule?: string | undefined;
    grant?:
      | {
          scope: "session" | "project";
          createdAt: string;
          match?: "pattern" | undefined;
          pattern?: string | undefined;
        }
      | undefined;
  };
  /** 工具声明其结果参与历史折叠（tools.md 第 4 节 pinResult）；缺省同 false */
  pinResult?: boolean | undefined;
  mutates?: boolean | undefined;
  /**
   * 工具声明不改动工作区文件（tool-api.md 的 traits.fileEffects）：未追踪调用统计据此
   * 排除；缺省（含旧日志）按可能改动处理。
   */
  fileEffects?: "none" | undefined;
  /**
   * ADR-0137：Code Mode 嵌套调用所属 `execute` 调用的 callId。带此字段的调用不是模型发起的，
   * 不进入模型请求；缺省为模型直接发起的调用。
   */
  parentCallId?: string | undefined;
}

export interface PermissionRequestedPayload {
  requestId: string;
  callId: string;
  /** ADR-0137：嵌套调用所属 `execute` 的 callId（客户端据此在 tool.started 之前归组） */
  parentCallId?: string | undefined;
  /**
   * ADR-0137：嵌套调用的工具名。嵌套调用没有模型流式参数，客户端据此给等待确认的行命名；
   * 只随 parentCallId 出现，模型发起的调用不带。
   */
  name?: string | undefined;
  subjects: PermissionSubject[];
  reason: string;
  options: PermissionOption[];
  ruleSuggestion?: { pattern: string } | undefined;
  /** 外部 agent 确认请求的原始选项（ADR-0138 §3）；存在时按钮只列这些选项 */
  externalOptions?: ExternalPermissionOption[] | undefined;
  /** 外部 agent 确认请求关联的工具元数据 */
  externalTool?:
    | {
        toolCallId: string;
        name?: string | undefined;
        title?: string | undefined;
        kind?: string | undefined;
        paths?: string[] | undefined;
        rawInput?: unknown;
      }
    | undefined;
}

export interface PermissionReviewedPayload {
  callId: string;
  requestId?: string | undefined;
  backend: string;
  model?: ModelRef | undefined;
  verdict: "allow" | "block" | "unsure";
  reason: string;
  durationMs: number;
  cached: boolean;
  /** 来源为安全审查的独立用量；不计入上下文。 */
  usage?: Usage | undefined;
}

export function permissionReviewLabel(verdict: PermissionReviewedPayload["verdict"]): string {
  return { allow: "放行", block: "拦截", unsure: "交给你确认" }[verdict];
}

export interface PermissionResolvedPayload {
  requestId?: string | undefined;
  callId: string;
  action: "allow" | "deny";
  source: PermissionSource;
  code?: "other_worktree" | undefined;
  rule?: string | undefined;
  remember?: "session" | "project" | "always" | "pattern" | undefined;
  grant?:
    | {
        scope: "session" | "project";
        createdAt: string;
        match?: "pattern" | undefined;
        pattern?: string | undefined;
      }
    | undefined;
  feedback?: string | undefined;
  /** 外部 agent 确认请求用户选中的原始 optionId（ADR-0138 §3） */
  externalOptionId?: string | undefined;
  /** 外部 agent 确认请求用户选中的选项展示名 */
  externalOptionName?: string | undefined;
}

import type { ToolCallStatus } from "./types.js";

export type { ToolCallStatus };

/** 工具关联的 MCP App 页面信息（ADR-0101 第 2 节） */
export interface ToolCompletedUi {
  pluginId: string;
  serverId: string;
  resourceUri: string;
  surface?: string | undefined;
}

export interface ToolCompletedPayload {
  imported?: true;
  callId: string;
  name: string;
  status: ToolCallStatus;
  /** 交给模型的文本，已按大小上限截断 */
  modelContent: string;
  /** 结构化结果，供客户端渲染，不发送给模型 */
  output?: unknown;
  error?: { code: string; message: string } | undefined;
  truncated?: boolean | undefined;
  /** 超预算输出的落盘文件绝对路径（tools.md 第 4 节） */
  spillPath?: string | undefined;
  /** 工具结果附带的图片引用（ADR-0023）；字节已落盘，事件只含引用 */
  attachments?: ImageAttachment[] | undefined;
  files?: FileAttachment[] | undefined;
  /** 插件工具声明了 _meta.ui.resourceUri 时附带的页面定位信息（ADR-0101） */
  ui?: ToolCompletedUi | undefined;
  /** Open Artifact 作品元数据（ADR-0125 第二批；仅稳定 open-artifact:// 标识，不含回环地址） */
  artifact?: ToolCompletedArtifact | undefined;
  /** 凭据或授权数据类主体，独立目标核对只读取工具名与状态。 */
  sensitiveForModel?: true | undefined;
  /** 工具执行期间产生的辅助模型用量。 */
  usage?: Usage | undefined;
  /** 计费所用模型，缺省使用当时的会话模型。 */
  usageModel?: ModelRef | undefined;
  durationMs?: number | undefined;
  /** ADR-0137：嵌套调用所属 `execute` 的 callId；同 tool.started.parentCallId */
  parentCallId?: string | undefined;
}

/** ADR-0137：适用会话本 Turn 的工具装配模式（与上次记录不同时在 Turn 开始写入） */
export interface SessionCodeModePayload {
  enabled: boolean;
}

export interface ContextCompactedPayload {
  kind: "prune" | "summary";
  throughSeq: number;
  summary?: string | undefined;
  usage?: Usage | undefined;
  model?: ModelRef | undefined;
}

export type TurnEndReason = "done" | "truncated" | "refused" | "aborted" | "max_steps" | "error";

export interface TurnCompletedPayload {
  reason: TurnEndReason;
  steps: number;
  usage: Usage;
  error?: { code: string; message: string } | undefined;
  /** 恢复修复补写时为 true */
  recovered?: boolean | undefined;
}

/** 外部 agent 推送的 session/update，图片字节单独保存（ADR-0138 §5）。 */
export interface ExternalUpdatePayload {
  recipe: string;
  update: Record<string, unknown>;
  attachments?: ImageAttachment[] | undefined;
}

/** 外部 agent 单轮 session/prompt 的结束结果（ADR-0138 §5）。 */
export interface ExternalTurnCompletedPayload {
  recipe: string;
  stopReason: string;
  usage?: Usage | undefined;
  rawUsage?: Record<string, unknown> | undefined;
  error?: { code: string; message: string } | undefined;
  /** 恢复修复补写时为 true */
  recovered?: boolean | undefined;
}

// ── 临时事件 payload ───────────────────────────────────────

export interface AssistantDeltaPayload {
  messageId: string;
  kind: "text" | "reasoning";
  delta: string;
}

export interface ToolInputDeltaPayload {
  callId: string;
  name: string;
  /** 参数 JSON 片段，仅供显示 */
  delta: string;
}

export interface ToolProgressPayload {
  callId: string;
  stream: "stdout" | "stderr" | "info";
  chunk: string;
}

export type RuntimeStatus =
  | "idle"
  | "thinking"
  | "running_tool"
  | "waiting_permission"
  /** 等待用户回答 ask_user（ADR-0032 §3） */
  | "waiting_user"
  | "retrying"
  | "compacting"
  | "describing_images"
  | "failed";

export interface RuntimeStatusPayload {
  status: RuntimeStatus;
}

export interface ProviderRetryPayload {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  error: { kind: string; message: string };
  discarded?: { messageId: string; callIds: string[] };
}

export interface RuntimeWarningPayload {
  code: string;
  message: string;
}

export interface RuntimeErrorPayload {
  code: string;
  message: string;
}

/**
 * MCP 服务器状态变化（mcp.md 第 5 节）：临时事件，不持久化。
 * `failed`/`crashed` 同时伴随 runtime.warning 供客户端显示原因。
 */
export interface McpServerPayload {
  name: string;
  state: "standby" | "starting" | "ready" | "failed" | "auth_required" | "crashed" | "stopped";
  toolCount?: number | undefined;
  error?: string | undefined;
}

/**
 * 待发输入快照（ADR-0070 §6）：临时事件，每次变化整份下发；待发输入不写日志。
 * 新附加的客户端经 `session.pendingInputs()` 取当前快照（临时事件不回放）。
 */
export interface InputPendingPayload {
  items: PendingInputItem[];
  /** 列表处于暂停（非 done 结束后的状态，ADR-0070 §4）；空列表为 false */
  paused: boolean;
}

/**
 * ask_user 待回答的问题（ADR-0032 §3）：临时事件——问题已记录在
 * tool.started.input、回答记录在 tool.completed.output，不持久化。
 */
export interface QuestionRequestedPayload {
  requestId: string;
  callId: string;
  questions: QuestionItem[];
  external?: true | undefined;
}

export type ExternalQuestionAnswer =
  { declined: true } | { selected: string[]; text?: string | undefined };

export interface ExternalQuestionPayload {
  requestId: string;
  toolCallId?: string | undefined;
  message: string;
  questions: QuestionItem[];
  action: "accept" | "decline" | "cancel";
  answers?: ExternalQuestionAnswer[] | undefined;
}

// ── 类型映射与信封 ─────────────────────────────────────────

export type CheckpointBefore = { sha256: string; size: number } | null | { untracked: string };
export interface SessionRewoundPayload {
  targetSeq: number;
  mode: "both" | "conversation" | "files";
  files: {
    path: string;
    result: "restored" | "deleted" | "skipped" | "failed";
    reason?: string | undefined;
  }[];
  /** 分叉时在复制日志末尾追加的回退（ADR-0041 修订 2026-11-02）：视图不显示回退提示 */
  fork?: true | undefined;
}
export type CheckpointFilePayload = {
  callId: string;
  path: string;
  sessionId?: string;
} & ({ phase: "before"; before: CheckpointBefore } | { phase: "after"; sha256: string | null });

export interface HookContextPayload {
  point: HookContextPoint;
  source?: string | undefined;
  entries: HookContextEntry[];
}

export interface InstructionFile {
  source: string;
  content: string;
  truncated?: boolean | undefined;
}

export interface InstructionsLoadedPayload {
  files: InstructionFile[];
  skipped?: string[] | undefined;
}

export interface DurablePayloadMap {
  "session.dispatched": SessionDispatch;
  "session.watched": SessionWatch;
  "session.unwatched": SessionWatch;
  "shell.task_stopped": BackgroundShellResult & { status: "killed"; source: "user" | "model" };
  "shell.result_discarded": BackgroundShellResult;
  "session.rewound": SessionRewoundPayload;
  "checkpoint.file": CheckpointFilePayload;
  "session.created": SessionCreatedPayload;
  "session.config_changed": SessionConfigChangedPayload;
  "session.titled": SessionTitledPayload;
  "session.code_mode": SessionCodeModePayload;
  "page.model_called": PageModelCalledPayload;
  "page.comment_resolved": { page: string; comment: string };
  "turn.started": TurnStartedPayload;
  "assistant.notified": AssistantNotification;
  "assistant.chat_delivery": AssistantChatDelivery;
  /** 转发等待变化，或后台退出前的未决操作。仅供恢复，不代表可答复的请求。 */
  "assistant.approval_snapshot": { pending: AssistantApprovalExpired[] };
  "assistant.approval_expired": AssistantApprovalExpired;
  "assistant.memory_consolidated": AssistantMemoryConsolidated;
  "message.user": MessageUserPayload;
  "attachment.described": AttachmentDescribedPayload;
  "message.assistant": MessageAssistantPayload;
  "tool.started": ToolStartedPayload;
  "permission.requested": PermissionRequestedPayload;
  "permission.resolved": PermissionResolvedPayload;
  "permission.reviewed": PermissionReviewedPayload;
  "tool.completed": ToolCompletedPayload;
  "instructions.loaded": InstructionsLoadedPayload;
  "context.compacted": ContextCompactedPayload;
  "hook.context": HookContextPayload;
  "turn.completed": TurnCompletedPayload;
  "ensemble.created": EnsembleCreatedPayload;
  "ensemble.member_added": EnsembleMemberAddedPayload;
  "ensemble.posted": EnsemblePostedPayload;
  "ensemble.member_model_changed": EnsembleMemberModelChangedPayload;
  "ensemble.member_removed": EnsembleMemberRemovedPayload;
  "ensemble.overview_updated": EnsembleOverviewUpdatedPayload;
  "ensemble.ended": EnsembleEndedPayload;
  "suite.thread_started": SuiteThreadStartedPayload;
  "suite.thread_reported": SuiteThreadReportedPayload;
  "suite.thread_resolved": SuiteThreadResolvedPayload;
  "suite.thread_reopened": SuiteThreadReopenedPayload;
  "suite.thread_model_changed": SuiteThreadModelChangedPayload;
  "external.update": ExternalUpdatePayload;
  "external.question": ExternalQuestionPayload;
  "external.turn_completed": ExternalTurnCompletedPayload;
}

export interface SubagentPendingPermission {
  /** 子会话 ID（调用 respondSubagentPermission 时作为 childSessionId 传入） */
  childSessionId: string;
  /** 根父会话中发起该子代理链路最外层 task 的 callId */
  parentCallId: string;
  /** 子代理档位名（与 SubagentSummary.profile 同口径；缺省为空串） */
  profile: string;
  /** 子代理任务摘要（与 SubagentSummary.taskSummary 同口径） */
  taskSummary: string;
  /** 请求到达父转发池时父会话的最后持久 seq */
  afterSeq: number;
  /** 单调递增到达序号（从 1 开始） */
  order: number;
  requestId: string;
  callId: string;
  toolName: string | undefined;
  subjects: PermissionSubject[];
  reason: string;
  options: PermissionOption[];
  ruleSuggestion?: { pattern: string } | undefined;
  review?: PermissionReviewedPayload | undefined;
}

export interface SubagentPermissionsPayload {
  pending: SubagentPendingPermission[];
}

export interface EphemeralPayloadMap {
  "shell.task_updated": { task: BackgroundShellTask };
  "ensemble.member_updated": EnsembleMemberUpdatedPayload;
  "suite.thread_updated": SuiteThreadUpdatedPayload;
  "subagent.permissions": SubagentPermissionsPayload;
  "message.assistant.delta": AssistantDeltaPayload;
  "tool.input.delta": ToolInputDeltaPayload;
  "tool.progress": ToolProgressPayload;
  "runtime.status": RuntimeStatusPayload;
  "provider.retry": ProviderRetryPayload;
  "runtime.warning": RuntimeWarningPayload;
  "runtime.error": RuntimeErrorPayload;
  "mcp.server": McpServerPayload;
  "question.requested": QuestionRequestedPayload;
  "input.pending": InputPendingPayload;
  "page.permission_requested": PagePermissionRequestedPayload;
}

export type DurableType = keyof DurablePayloadMap;
export type EphemeralType = keyof EphemeralPayloadMap;

export type DurablePayload<T extends DurableType = DurableType> = DurablePayloadMap[T];
export type EphemeralPayload<T extends EphemeralType = EphemeralType> = EphemeralPayloadMap[T];

/** 持久化事件：写入日志，seq 从 1 连续递增（events.md 第 2 节） */
export interface DurableEventFor<T extends DurableType> {
  type: T;
  sessionId: string;
  seq: number;
  /** ISO 8601 */
  time: string;
  /** Turn 内的事件必须携带；会话级事件没有 */
  turnId?: string | undefined;
  payload: DurablePayloadMap[T];
}

/** 临时事件：只发布不写日志，不占用 seq */
export interface EphemeralEventFor<T extends EphemeralType> {
  type: T;
  sessionId: string;
  /** 本次打开会话时生成，每次恢复都不同 */
  runId: string;
  /** 运行内从 1 开始递增 */
  eseq: number;
  /** 发出时最后一个持久化事件的 seq，用于对齐顺序 */
  afterSeq: number;
  time: string;
  turnId?: string | undefined;
  payload: EphemeralPayloadMap[T];
}

/** 分布为可判别联合：按 event.type 收窄 payload 类型 */
export type DurableEvent<T extends DurableType = DurableType> = T extends unknown
  ? DurableEventFor<T>
  : never;
export type EphemeralEvent<T extends EphemeralType = EphemeralType> = T extends unknown
  ? EphemeralEventFor<T>
  : never;

export type RuntimeEvent = DurableEvent | EphemeralEvent;

export const DURABLE_EVENT_TYPES: readonly DurableType[] = [
  "shell.task_stopped",
  "shell.result_discarded",
  "session.rewound",
  "checkpoint.file",
  "session.created",
  "session.dispatched",
  "session.watched",
  "session.unwatched",
  "session.config_changed",
  "session.titled",
  "session.code_mode",
  "page.model_called",
  "page.comment_resolved",
  "turn.started",
  "message.user",
  "attachment.described",
  "message.assistant",
  "tool.started",
  "assistant.notified",
  "assistant.chat_delivery",
  "assistant.approval_snapshot",
  "assistant.approval_expired",
  "assistant.memory_consolidated",
  "permission.requested",
  "permission.resolved",
  "permission.reviewed",
  "tool.completed",
  "instructions.loaded",
  "context.compacted",
  "hook.context",
  "turn.completed",
  "ensemble.created",
  "ensemble.member_added",
  "ensemble.posted",
  "ensemble.member_model_changed",
  "ensemble.member_removed",
  "ensemble.overview_updated",
  "ensemble.ended",
  "suite.thread_started",
  "suite.thread_reported",
  "suite.thread_resolved",
  "suite.thread_reopened",
  "suite.thread_model_changed",
  "external.update",
  "external.question",
  "external.turn_completed",
];

const DURABLE_TYPE_SET: ReadonlySet<string> = new Set(DURABLE_EVENT_TYPES);

export function isDurableEventType(type: string): type is DurableType {
  return DURABLE_TYPE_SET.has(type);
}

export const EPHEMERAL_EVENT_TYPES: readonly EphemeralType[] = [
  "message.assistant.delta",
  "tool.input.delta",
  "tool.progress",
  "runtime.status",
  "provider.retry",
  "runtime.warning",
  "runtime.error",
  "mcp.server",
  "question.requested",
  "input.pending",
  "shell.task_updated",
  "ensemble.member_updated",
  "suite.thread_updated",
  "subagent.permissions",
  "page.permission_requested",
];

const EPHEMERAL_TYPE_SET: ReadonlySet<string> = new Set(EPHEMERAL_EVENT_TYPES);

export function isEphemeralEventType(type: string): type is EphemeralType {
  return EPHEMERAL_TYPE_SET.has(type);
}

export function isDurableEvent(event: RuntimeEvent): event is DurableEvent {
  return typeof (event as { seq?: unknown }).seq === "number";
}

/** 当前实现支持的日志格式版本（events.md 第 8 节） */
export const LOG_FORMAT_VERSION = 1;
