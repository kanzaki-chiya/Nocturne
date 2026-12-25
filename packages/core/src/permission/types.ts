/**
 * 权限层类型（docs/architecture/permissions.md 第 2 节）。
 * 策略求值与异步权限闸门共享的契约；工具与客户端只消费判定结果。
 * 主体解析（platform.resolve）由 Tool Executor 完成；
 * `where` 由本层在求值时计算（permissions.md 4.1）。
 */

import type {
  AssistantConfig,
  Grant,
  DurablePayload,
  HookContextEntry,
  HookPoint,
  Usage,
  ToolProgressPayload,
  RuntimeWarningPayload,
  RuntimeStatusPayload,
  QuestionRequestedPayload,
  PermissionReply,
  SkillInvocation,
  SubjectRequest,
  ModelRef,
  PermissionAction,
  PermissionSource,
  PermissionSubject,
  RuleHit,
} from "../protocol/index.js";

/** 一次求值的结论（events.md：tool.started.permission / permission.resolved） */
export interface PermissionDecision {
  action: PermissionAction;
  source: PermissionSource;
  /** 可解释的原因说明，写入事件与诊断 */
  reason: string;
  /** 命中的规则及来源（permissions.md 5.3）；Grant / 兜底 ask 等无规则本体时 rule 缺省 */
  matchedRule?: RuleHit | undefined;
  /** 权限层显式指定的拒绝错误码（如 MCP App 页面调用受限时的 app_tool_not_allowed） */
  errorCode?: string | undefined;
}

/** 工具调用来源：缺省或 "model" 为模型调用；app 为 MCP App 页面调用（ADR-0101 第 3 节） */
export type PermissionCaller =
  "model" | { kind: "app"; serverId: string } | { kind: "page"; page: string };

/** 求值结果：填好 `where` 的主体列表 + 统一决定 */
export interface SubjectEvaluation {
  subjects: PermissionSubject[];
  decision: PermissionDecision;
  /** 最终仍需确认的主体；只由用户确认的主体禁止交给审查器。 */
  reviewSubjects?: ReviewSubject[] | undefined;
  userOnly?: boolean | undefined;
  resultNotice?: string | undefined;
}

/** evaluate 的可选行为开关 */
export interface EvaluateOptions {
  assistantPermissions?: AssistantConfig["alwaysAllow"];
  /** 助理在当前这一轮里允许过的主体（ADR-0147）；与会话 Grant 同样精确匹配，只在内存里 */
  turnGrants?: readonly Grant[] | undefined;
  /**
   * Hook 强制 ask 时置真（hooks.md / permissions.md 5.5）：跳过 Grant 与
   * autoApproveAsk——Hook 要求的确认不能被既有授权或 --yes 自动放行；
   * 规则层的 allow/ask/deny 判定不受影响。
   */
  skipApprovals?: boolean | undefined;
  /** 调用来源；缺省为 "model"。页面来源时按 ADR-0101 第 3 节仅放行同服务器只读工具 */
  caller?: PermissionCaller | undefined;
  /**
   * 会话状态的只读视图（ADR-0057）：gate 在 edit 主体最终放行时记录目标，
   * policy 据此判断「运行工作区代码」的命令是否仍可信。不持久化，
   * 会话恢复后重新开始；缺省视为没有任何记录。
   */
  session?:
    | {
        /** 会话 cwd；相对路径据此解析，缺省时相对路径无法解析 */
        cwd?: string | undefined;
        /** 本会话放行过的 edit 目标（target 与 resolved，均按 normalizePathText 规范化） */
        approvedEdits?: ReadonlySet<string> | undefined;
        worktrees?: { current: string; roots: readonly string[] } | undefined;
      }
    | undefined;
}

/**
 * 权限策略接口。Phase 3 将由规则排序 + Grant 实现；
 * Phase 1 为固定策略实现（workspace-read-only）。
 */
export interface PermissionPolicy {
  /**
   * 对已解析主体求值。
   * 输入主体的 `resolved` 由 Executor 经 platform 预先解析；
   * 本函数计算 `where` 并返回统一决定（permissions.md 5.3：
   * 任一主体 deny 则整体 deny）。
   */
  evaluate(subjects: readonly PermissionSubject[], options?: EvaluateOptions): SubjectEvaluation;
  /** 是否只能向辅助模型提供调用状态。复用凭据与授权数据分类，不改变调用判定。 */
  sensitiveForModel?(subjects: readonly PermissionSubject[]): boolean;
}

/** Executor 可发出的持久化事件类型 */
export type ToolDurableType =
  | "tool.started"
  | "tool.completed"
  | "permission.requested"
  | "permission.resolved"
  | "permission.reviewed";

/** Executor 的事件出口；由 Agent Loop 用 session.emit 适配（tools 不依赖 session） */
export interface ToolEventSink {
  /** 持久化事件：先写后发（tool.started 必须在执行前写入成功） */
  emit<T extends ToolDurableType>(
    type: T,
    payload: DurablePayload<T>,
    options?: { turnId?: string | undefined },
  ): Promise<void>;
  emitEphemeral(
    type: "tool.progress",
    payload: ToolProgressPayload,
    options?: { turnId?: string | undefined },
  ): void;
  emitEphemeral(
    type: "runtime.warning",
    payload: RuntimeWarningPayload,
    options?: { turnId?: string | undefined },
  ): void;
  emitEphemeral(
    type: "runtime.status",
    payload: RuntimeStatusPayload,
    options?: { turnId?: string | undefined },
  ): void;
  emitEphemeral(
    type: "question.requested",
    payload: QuestionRequestedPayload,
    options?: { turnId?: string | undefined },
  ): void;
}

/** gate.check 的返回：权限决定 + 填好 where 的主体 */
export interface GateOutcome {
  subjects: PermissionSubject[];
  decision: PermissionDecision;
  /** 用户在确认中选择"拒绝并停止"（ask 流程的 deny_stop） */
  stopTurn?: boolean | undefined;
  /** gate 内部已发出 permission.resolved（ask 流程），Executor 不再补发 */
  resolvedEmitted?: boolean | undefined;
  /** 等待 ask 回复期间被中断：Executor 按 cancelled 结算该调用 */
  cancelled?: boolean | undefined;
  /** 用户拒绝时附带给模型的反馈（PermissionReply.feedback） */
  feedback?: string | undefined;
  /** 本次应答生成的 Grant 范围（permission.resolved.remember） */
  remember?: "session" | "project" | "always" | "pattern" | undefined;
  resultNotice?: string | undefined;
}

/** check 的 Turn 级上下文：ask 流程发出 permission.requested / resolved 需要它 */
export interface GateTurnContext {
  turnId: string;
  events: ToolEventSink;
  /** ADR-0137：Code Mode 嵌套调用所属 `execute` 的 callId，写进 permission.requested */
  parentCallId?: string | undefined;
  /** ADR-0137：嵌套调用的工具名，随 parentCallId 写进 permission.requested.name */
  toolName?: string | undefined;
}

/**
 * check 的 Hook 上下文（hooks.md 第 6 节）：
 * PreToolUse decision:"ask" 经 forceAsk 传入——跳过 Grant/autoApproveAsk 强制确认；
 * tool/input 供 PermissionRequest Hook 的 stdin。
 */
export interface GateHookContext {
  preview?: (() => Promise<string>) | undefined;
  forceAsk?: boolean | undefined;
  askReason?: string | undefined;
  tool?: string | undefined;
  input?: unknown;
}

/** 回复等待中权限请求的细粒度结果（供 Runtime 区分 invalid_reply 与 unknown_request） */
export type PermissionRespondOutcome = "ok" | "invalid_reply" | "unknown_request";

/**
 * 权限闸门（tools.md 第 3 步 5）：Executor 只调用 check，
 * ask 的等待与取消封装在 gate 内部；checkLexical 供枚举工具过滤结果。
 */
export interface PermissionGate {
  additionalRoots?: (() => readonly string[]) | undefined;
  check(
    subjects: PermissionSubject[],
    callId: string,
    signal: AbortSignal,
    turn?: GateTurnContext,
    hookCtx?: GateHookContext,
  ): Promise<GateOutcome>;
  /** 同步词法求值：结果路径位于已解析根目录之下（permissions.md 4.4） */
  checkLexical(request: SubjectRequest): PermissionAction;
  /**
   * 回复等待中的权限请求；未知、已结算或回复校验失败均返回 false。
   * 异步：remember="project" / "pattern" 时要先完成 Grant 落盘（失败降级为会话授权）。
   */
  respond?(requestId: string, reply: PermissionReply): Promise<boolean>;
  /**
   * 回复等待中的权限请求并区分结果：
   * - "ok"：已结算；
   * - "invalid_reply"：请求仍在等待但选项或模式校验失败（不清除 pending）；
   * - "unknown_request"：请求不存在、已被其他回复接管或已结算/取消。
   */
  respondDetailed?(requestId: string, reply: PermissionReply): Promise<PermissionRespondOutcome>;
  /** 查询指定 requestId 当前是否仍在等待用户确认 */
  hasPending?(requestId: string): boolean;
  requiresUser?(requestId: string): boolean;
  /** 会话关闭时把全部等待中的请求结算为 cancelled */
  cancelAll?(): void;
}

/**
 * Hook 的 stdin JSON（hooks.md 第 3 节）：公共字段随点位出现。
 * input/subjects/permission/result 只在工具相关点位存在；
 * text 在 TurnStart（本轮提示词）、SessionStart（无）等处按文档给出。
 */
export interface HookInput {
  sessionId: string;
  cwd: string;
  workspaceRoot: string;
  turnId?: string | undefined;
  callId?: string | undefined;
  /** PreToolUse / PostToolUse / PermissionRequest：工具名（含 mcp__ 前缀） */
  tool?: string | undefined;
  /** PreToolUse / PostToolUse：经 schema 校验的规范化输入 */
  input?: unknown;
  /** PermissionRequest：本次求值的主体（已解析） */
  subjects?: PermissionSubject[] | undefined;
  /** PermissionRequest：权限层当前的决定 */
  permission?: { action: PermissionAction; reason: string; rule?: string | undefined } | undefined;
  /** PostToolUse：执行结果摘要（modelContent 截断至约 4000 字符） */
  result?:
    | {
        status: string;
        modelContent: string;
        error?: { code: string; message: string } | undefined;
      }
    | undefined;
  /** TurnStart：本轮用户提示词；UserPromptSubmit：用户原文（不含技能渲染块和文件块） */
  text?: string | undefined;
  /** UserPromptSubmit：技能斜杠调用名与参数 */
  skill?: SkillInvocation | undefined;
  /** TurnEnd / SessionEnd：结束原因 */
  reason?: string | undefined;
  /** TurnEnd */
  steps?: number | undefined;
  usage?: Usage | undefined;
  /** SessionStart：本次为恢复会话 */
  resumed?: boolean | undefined;
  /** SessionStart：触发来源（startup / resume / fork / compact） */
  source?: "startup" | "resume" | "fork" | "compact" | undefined;
  /** SubagentStart：子代理类型（档位名、general、explore 或 custom） */
  agentType?: string | undefined;
  /** 子会话标记（subagent.md 第 10 节）：仅子会话的 Hook 输入携带 */
  subagent?: { parentSessionId: string; parentCallId: string; depth: number } | undefined;
}

/**
 * Hook 的 stdout JSON（hooks.md 第 3 节）。各点位允许的字段见文档：
 * PreToolUse 只允许 decision/updatedInput（无 allow）；PermissionRequest 只允许 action；
 * PostToolUse 只允许 feedback；TurnStart/UserPromptSubmit 允许 block；
 * SessionStart/SubagentStart/UserPromptSubmit 的 additionalContext 归并进 contextEntries。
 */
export interface HookOutput {
  /** PreToolUse：ask（强制确认，绕过 Grant/--yes）或 deny */
  decision?: "ask" | "deny" | undefined;
  reason?: string | undefined;
  /** PreToolUse：替换输入；执行器收到后重新做 schema 校验与主体解析 */
  updatedInput?: unknown;
  /** PermissionRequest：allow（放行该 ask）或 deny */
  action?: "allow" | "deny" | undefined;
  /** PostToolUse：追加给模型的反馈文本 */
  feedback?: string | undefined;
  /** TurnStart / UserPromptSubmit：非空时中止对应 Turn */
  block?: boolean | undefined;
  /** SessionStart / SubagentStart / UserPromptSubmit：已截断并限流后的上下文条目 */
  contextEntries?: HookContextEntry[] | undefined;
}

/**
 * 调用方提供的 Hook 输入：sessionId / cwd / workspaceRoot 由 Runner 注入
 *（它由 Runtime 按会话创建，这三个字段对该会话恒定）。
 */
export type HookCallInput = Omit<HookInput, "sessionId" | "cwd" | "workspaceRoot">;

/**
 * Hook 执行器接口（hooks.md）：由 hooks 模块实现、经 RuntimeOptions 注入
 * agent/tools/permission；无配置时字段缺省，行为与未启用完全一致。
 * run 返回 undefined 表示"无意见"（无匹配条目、超时、失败等降级均吞掉）。
 */
export interface HookRunner {
  run(
    point: HookPoint,
    input: HookCallInput,
    signal?: AbortSignal,
  ): Promise<HookOutput | undefined>;
}

export interface ReviewSubject {
  kind: PermissionSubject["kind"];
  target: string;
  where?: PermissionSubject["where"] | undefined;
  rule?: RuleHit | undefined;
}
/** 权限层预先查好的补充事实（review-facts.ts）：查询失败的项不给 */
export interface ReviewFacts {
  /** `git status --porcelain` 的行数（reset --hard / clean / checkout -- . 时给） */
  uncommittedChanges?: number | undefined;
  /** 推送类命令的目标 */
  push?: { remote?: string | undefined; branch?: string | undefined; trusted: boolean } | undefined;
}

/** 用户追加的审查规则（permission.reviewerRules）：自然语言，原样拼进提示词 */
export interface ReviewerRules {
  /** 以下情况交人 */
  ask?: string | undefined;
  /** 以下情况放行 */
  allow?: string | undefined;
}

export interface ReviewInput {
  subjects: ReviewSubject[];
  cwd: string;
  /** 全部用户消息（按时间顺序；总预算 8000 字，超出时保留第一条与最近几条，中间插入省略标记） */
  userMessages: string[];
  /** 已加载的项目指令文件拼接后的前 2000 字 */
  projectNotes?: string | undefined;
  /** 会话开始时 `git remote -v` 的结果（每项 `name url`）；拿不到为空列表 */
  trustedRemotes?: string[] | undefined;
  facts?: ReviewFacts | undefined;
  environment?:
    | { workspaceRoot: string; nocturneHome: string; additionalRoots?: readonly string[] }
    | undefined;
  reviewerRules?: ReviewerRules | undefined;
}
export interface ReviewResult {
  verdict: "allow" | "block" | "unsure";
  reason: string;
  /** 放行是否可按精确主体缓存；缺省 true，依赖用户授权的内置审查放行设为 false。 */
  cacheable?: boolean | undefined;
  /** 与主模型分开记录，不进入上下文。 */
  usage?: Usage | undefined;
}
export interface SecurityReviewer {
  readonly backend?: string | undefined;
  readonly model?: ModelRef | undefined;
  review(input: ReviewInput, signal: AbortSignal): Promise<ReviewResult>;
}
