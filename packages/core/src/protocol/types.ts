import type { BackgroundShellResult, InstructionsLoadedPayload, SubagentResult } from "./events.js";
import type { SkillSnapshot } from "./skills.js";
import type { EnsemblePostDelivery } from "./ensemble.js";
import type { SuiteReportDelivery } from "./suite.js";
import type { PageCommentsSnapshot, PageCommentsSummary } from "./page-comments.js";
import type { OpenArtifactWakeSnapshot } from "./open-artifact.js";
import type { MessageQuote } from "./quotes.js";
/**
 * 公共数据类型（docs/protocols/events.md 第 4 节）。
 * 只包含类型，不包含任何行为或 I/O。
 */

/** 模型引用：Provider 名 + Provider 内模型 id */
export interface ModelRef {
  provider: string;
  model: string;
}

/** 定时任务一次运行的触发方式（ADR-0064 第 3 节） */
export type ScheduleTrigger = "schedule" | "catchup" | "manual";

/** 定时任务运行出来的会话的来源（`session.created.schedule`，ADR-0064 第 3 节） */
export interface SessionSchedule {
  taskId: string;
  /** 原计划时间（ISO 8601）；手动运行为触发时刻 */
  scheduledAt: string;
  trigger: ScheduleTrigger;
}

export type AssistantTaskKind = "briefing" | "check" | "reminder";

/** 聊天软件来源（ADR-0147 第二期）。只含本机标识，不含平台账号。 */
export interface AssistantChannel {
  /** 平台标识，如 `weixin`、`qq`。客户端遇到不认识的值按普通消息显示。 */
  platform: string;
  /** 本机分配的连接标识。断开后重连或换账号时更换，登录失效后同一个人重新扫码不变 */
  connection: string;
  /** 本机分配的来信标识。由会话回报等追溯得来的输入没有这个字段。 */
  input?: string | undefined;
  /** 平台给出的发送时间（ISO 8601） */
  sentAt?: string | undefined;
  /** 用户引用了一条消息，但取不到原文 */
  quoteMissing?: true | undefined;
}

/** ADR-0147：仅助理段写入。旧日志缺来源按 user 显示，新程序输入查不到启动轮按 schedule 执行。 */
export interface AssistantInput {
  origin?: "user" | "schedule" | undefined;
  /** 来自或追溯到聊天软件的输入。只决定回复发到哪里，不参与权限判定。 */
  channel?: AssistantChannel | undefined;
  /** 仅到点投递有触发行。继承 schedule 权限的回报、派发和唤醒没有这个字段。 */
  schedule?: (SessionSchedule & { kind: AssistantTaskKind }) | undefined;
  /** 新建助理后的开场输入。由程序写入，任何客户端都不显示正文。 */
  opening?: true | undefined;
}

/** 会话来源：外部 agent（ADR-0074）或另一个顶层会话（ADR-0136）。 */
export type SessionClient =
  | {
      kind: "agent";
      name: string;
      deviceId: string;
      id?: string | undefined;
    }
  | { kind: "session"; sessionId: string };

/** 组曲会话角色（ADR-0097） */
export type SessionSuiteRole = "coordinator" | "thread";

/** 组曲会话归属元数据（`session.created.suite`，ADR-0097） */
export interface SessionSuiteMeta {
  id: string;
  role: SessionSuiteRole;
  threadId?: string | undefined;
}

/** 外部 agent 会话元数据（ADR-0138 §1、§2）；仅外部 agent 会话存在。 */
export interface SessionAgentMeta {
  /** 受管配方名（如 "antigravity"） */
  recipe: string;
  /** 外部 ACP 会话 ID；首次 session/new 成功后记录，重连时经 session/resume 接回 */
  externalSessionId?: string | undefined;
}

/** 外部 agent 确认卡片的原生选项（ADR-0138 §3）；按钮只列对方提供的选项。 */
export interface ExternalPermissionOption {
  optionId: string;
  name: string;
  kind?: string | undefined;
}

/** 外部 agent 报告的可用斜杠命令（ADR-0138 §6，`available_commands_update`）。 */
export interface ExternalAvailableCommand {
  name: string;
  description?: string | undefined;
}

/** 外部 agent 报告的上下文窗口用量（ADR-0138 §6，`usage_update`）。 */
export interface ExternalContextUsage {
  used: number;
  size: number;
}

/** 外部 agent 原生工具产生的文件差异条目（ADR-0138 §5，`tool_call_update.content`）。 */
export interface ExternalToolDiff {
  path: string;
  oldText?: string | undefined;
  newText: string;
}

/** 用户点名外部 agent 的任务原文快照（ADR-0049 第 2 步）。 */
export interface AgentDelegation {
  agent: string;
  task: string;
}

// ── 服务协议（ADR-0026）───────────────────────────────────

/**
 * Nocturne 已接入的服务协议：openai-compatible（Chat Completions）、
 * anthropic（Messages）与 openai-responses（Responses；ADR-0031 §1）。
 * Provider 条目的 type 同时是默认协议。
 */
export type ModelProtocol = "openai-compatible" | "anthropic" | "openai-responses" | "gemini";

/**
 * 模型的生效协议（ADR-0026 §1）：三种可用协议之一；
 * "unavailable" = 上游声明的接口无一可识别，
 * 该模型继续出现在清单中但不可发请求。
 */
export type EffectiveProtocol = ModelProtocol | "unavailable";

/** 协议对应的接口路径（按末尾比较；ADR-0026 §3、ADR-0031 §1） */
export const PROTOCOL_ENDPOINTS: Record<ModelProtocol, string> = {
  "openai-compatible": "/chat/completions",
  anthropic: "/messages",
  "openai-responses": "/responses",
  gemini: ":streamGenerateContent",
};

/** 接口路径归一化：小写、去尾斜杠、保证前导斜杠——按末尾比较 */
function normalizeEndpoint(endpoint: string): string {
  const norm = endpoint.trim().toLowerCase().replace(/\/+$/, "");
  return norm.startsWith("/") ? norm : `/${norm}`;
}

/**
 * 由上游 supported_endpoints 推导生效协议（ADR-0026 §2 + ADR-0031 §1）：
 * 1. 条目 type 对应的接口在列表中 → 条目 type；
 * 2. 含 /chat/completions → openai-compatible；
 * 3. 含 /messages → anthropic；
 * 4. 含 /responses → openai-responses；
 * 5. 否则（全部无法识别）→ "unavailable"。
 * 未声明/空列表 → undefined（按未声明处理，交给调用方继续回落）。
 * 比较按路径末尾（/v1/messages ≡ /messages）。
 */
export function deriveProtocolFromEndpoints(
  endpoints: readonly string[] | undefined,
  entryType: ModelProtocol,
): EffectiveProtocol | undefined {
  if (endpoints === undefined || endpoints.length === 0) return undefined;
  const norms = endpoints.map(normalizeEndpoint);
  const has = (path: string) => norms.some((n) => n.endsWith(path.toLowerCase()));
  if (has(PROTOCOL_ENDPOINTS[entryType])) return entryType;
  if (has(PROTOCOL_ENDPOINTS["openai-compatible"])) return "openai-compatible";
  if (has(PROTOCOL_ENDPOINTS.anthropic)) return "anthropic";
  if (has(PROTOCOL_ENDPOINTS["openai-responses"])) return "openai-responses";
  if (has(PROTOCOL_ENDPOINTS.gemini)) return "gemini";
  return "unavailable";
}

/**
 * 生效协议的最终解析（ADR-0026 §2 优先级）：
 * 显式声明（手写 models.<id>.protocol 或用户编辑）> endpoints 推导 > 条目 type。
 */
export function resolveEffectiveProtocol(
  declared: ModelProtocol | undefined,
  endpoints: readonly string[] | undefined,
  entryType: ModelProtocol,
): EffectiveProtocol {
  return declared ?? deriveProtocolFromEndpoints(endpoints, entryType) ?? entryType;
}

/**
 * 不可用说明（ADR-0026 §5）：模型列表标注、setModel 拒绝、Turn 报错与
 * 模型编辑页共用同一文本，并指向补救方式（编辑页/CLI 手动指定协议）。
 */
export function unavailableProtocolReason(endpoints: readonly string[]): string {
  // ADR-0031 §4：models.dev npm 映射的 "npm:<包名>" 标记——
  // 无法识别为已知接口时给出更具体的说明（包名原文列出）。
  const npmPkgs = endpoints.filter((e) => e.startsWith("npm:")).map((e) => e.slice(4));
  if (npmPkgs.length === endpoints.length && npmPkgs.length > 0) {
    return (
      `models.dev 标注该模型使用 ${npmPkgs.join("、")} 对应的接口，` +
      `Nocturne 暂不支持；如确认该模型可用 Chat Completions、Messages ` +
      `或 Responses，可在「编辑模型」或 /provider model 指定协议`
    );
  }
  const list = endpoints.length > 0 ? endpoints.join("、") : "未声明的可识别接口";
  return (
    `该模型没有可用的服务协议：上游只声明了 ${list} 接口，Nocturne 暂不支持；` +
    `如确认该模型可用 Chat Completions、Messages 或 Responses，` +
    `可在「编辑模型」或 /provider model 指定协议`
  );
}

/**
 * 思考强度的中性档位（ADR-0018；provider-api.md 第 2、3 节）。
 * `off` 恒可用（不发送任何思考参数），不在模型的"可用档位"声明集合中；
 * `max` 是通用最高档——openai/openrouter 格式原样发送 "max"，
 * 只有 anthropic 格式换算为 thinking.budget_tokens（默认 32768）。
 * 本轮不做 auto 档。
 */
export const REASONING_EFFORT_LEVELS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ReasoningEffortLevel = (typeof REASONING_EFFORT_LEVELS)[number];
/** `auto` 和 `default` 仅用于由 ACP agent 解释的会话档位。 */
export type ReasoningEffort = "off" | ReasoningEffortLevel | "auto" | "default";

/**
 * 模型暴露的编辑工具（ADR-0035 §5）：
 * "edit"（默认）= edit + write；"apply_patch" = 只有 apply_patch。
 * 筛选只依据该能力值与工具声明，Agent Loop 不出现工具名/模型名分支。
 */
export type EditToolKind = "edit" | "apply_patch";

/** 档位全局顺序（含 off，循环切换与就近降档用） */
export const REASONING_EFFORT_ORDER: readonly ReasoningEffort[] = [
  "off",
  ...REASONING_EFFORT_LEVELS,
];

const REASONING_EFFORT_LEVEL_SET: ReadonlySet<string> = new Set(REASONING_EFFORT_LEVELS);
const REASONING_EFFORT_SET: ReadonlySet<string> = new Set(REASONING_EFFORT_ORDER);

export function isReasoningEffortLevel(v: string): v is ReasoningEffortLevel {
  return REASONING_EFFORT_LEVEL_SET.has(v);
}

export function isReasoningEffort(v: string): v is "off" | ReasoningEffortLevel {
  return REASONING_EFFORT_SET.has(v);
}

/** 声明集合归一化：丢弃非法值、去重、按全局档位顺序排序（ADR-0018 第 2 节） */
export function normalizeReasoningEffortLevels(
  levels: readonly string[] | undefined,
): ReasoningEffortLevel[] | undefined {
  if (levels === undefined) return undefined;
  const set = new Set(levels.filter(isReasoningEffortLevel));
  return REASONING_EFFORT_LEVELS.filter((l) => set.has(l));
}

export type ContentBlock =
  | { type: "text"; text: string; provider?: string | undefined; providerData?: unknown }
  | {
      type: "reasoning";
      text: string;
      /** providerData 只能回传给该 Provider（context.md 第 7 节） */
      provider?: string | undefined;
      providerData?: unknown;
    };

// ── 图片附件（ADR-0023 第 2 节、ADR-0090）──────────────────

export type ImageMimeType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** 单张图片原始文件硬上限：50 MB（ADR-0090） */
export const IMAGE_MAX_BYTES = 50 * 1024 * 1024;
/** 单张图片总像素硬上限：64,000,000（宽×高，ADR-0090） */
export const IMAGE_MAX_PIXELS = 64_000_000;

/** 已附带的 @ 引用快照元数据（ADR-0033）。 */
export interface FileRef {
  path: string;
  kind: "file" | "directory" | "image";
  lines?: number | undefined;
  totalLines?: number | undefined;
  chars: number;
  truncated: boolean;
}

/** 处理后结果对应在原图上的像素区域（ADR-0090） */
export interface ImageRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * 原图经自动缩小或长图切段后的派生附件（ADR-0090）。
 * 字节同样存入 <attachmentsDir>/<sessionId>/，供模型请求使用。
 */
export interface ProcessedImage {
  /** 相对 <attachmentsDir>/<sessionId>/ 的文件名，如 "img-3-1.jpg" */
  file: string;
  mimeType: ImageMimeType;
  bytes: number;
  /** 小写 hex */
  sha256: string;
  width: number;
  height: number;
  /** 对应原图上的像素区域 */
  region: ImageRegion;
}

/**
 * 图片附件的引用：字节不落进事件与历史，统一存到
 * <attachmentsDir>/<sessionId>/ 下，事件里只有这份元数据。
 * `source` 标记来源：paste（用户粘贴/拖入）、read（内置工具读图）、
 * mcp（MCP 工具结果）。
 * 超出发送预算时由 Core 自动缩小或切段，`processed` 列出实际发给模型的结果；
 * 缺省表示原图直接发送（旧日志不带该字段，不提升日志版本）。
 */
export interface ImageAttachment {
  type: "image";
  /** 相对 <attachmentsDir>/<sessionId>/ 的文件名，如 "img-3.png" */
  file: string;
  mimeType: ImageMimeType;
  bytes: number;
  /** 小写 hex */
  sha256: string;
  width?: number | undefined;
  height?: number | undefined;
  label?: string | undefined;
  source: "paste" | "read" | "mcp";
  processed?: ProcessedImage[] | undefined;
  /**
   * 交错位置提示（ADR-0127 第四阶段；兼容扩展，旧版本忽略，不提升 formatVersion）：
   * 该图片在所属 user 消息 content 文本块序列中应插入到第 N 个块（0-based）之后。
   * 取 -1 表示插入到第 0 块之前（开头）；越界位置（≥ 文本块数）追加到末尾。
   * 仅用户提交（paste/upload 来源、ACP 混合内容等保序场景）设置；
   * 缺省 = 无位置信息，投影沿用末尾追加行为。read/mcp 工具结果图不使用。
   */
  afterBlock?: number | undefined;
}

export interface AttachmentInput {
  data: Uint8Array;
  mimeType: string;
  label?: string | undefined;
  source?: "paste" | "upload" | "answer" | undefined;
  /**
   * 交错位置提示（ADR-0127 第四阶段）：见 ImageAttachment.afterBlock。
   * 由调用方按输入内容块顺序计算后传入，保存时复制到引用上。
   */
  afterBlock?: number | undefined;
}

export type InlinePageDisplay = "inline" | "panel";

/** 跨会话接着改时记录被指页面（ADR-0114 §6） */
export interface InlinePageFrom {
  session: string;
  page: string;
}

export interface InlinePageMeta {
  title: string;
  page?: string | undefined;
  version?: number | undefined;
  display?: InlinePageDisplay | undefined;
  from?: InlinePageFrom | undefined;
}

export interface FileAttachment {
  type: "file";
  file: string;
  bytes: number;
  sha256: string;
  label: string;
  mimeType?: string | undefined;
  text?: { lines: number } | undefined;
  source: "paste" | "upload" | "answer";
  /** 回复页面标记（ADR-0088、ADR-0109）：仅在 tool.completed.files 上有效，用户消息入口丢弃 */
  inline?: InlinePageMeta | undefined;
}

/** 一次工具调用的引用。callId 由 Runtime 分配、会话内唯一 */
export interface ToolCallRef {
  callId: string;
  /** Provider 返回的原始 ID，仅用于回传该 Provider，业务逻辑不得依赖 */
  providerCallId?: string | undefined;
  /** 外部 agent 会话中经 MCP 回调时对应的外部 toolCallId（ADR-0138 §5） */
  externalToolCallId?: string | undefined;
  providerData?: unknown;
  name: string;
  /** 参数解析失败时为空 */
  input?: unknown;
  /** 参数解析失败时的原文 */
  rawInput?: string | undefined;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number | undefined;
  cacheWriteTokens?: number | undefined;
  reasoningTokens?: number | undefined;
}

/**
 * 一次模型请求的计时（events.md message.assistant；单调时钟，毫秒）。
 * 起点为产生该消息的那次尝试把请求交给 Provider 的时刻；失败重试的尝试不计入。
 */
export interface AssistantTiming {
  /** 起点到首个内容事件（正文、推理或工具调用增量）；heartbeat 不算；没有内容事件时省略 */
  ttftMs?: number | undefined;
  /** 起点到消息收束（finish 或 aborted） */
  durationMs: number;
}

export type SubjectKind =
  | "read"
  | "edit"
  | "shell"
  | "network"
  | "mcp"
  | "subagent"
  | "schedule"
  | "assistant"
  | "memory"
  | "session"
  | "app"
  | "site"
  | "page";

/**
 * 每 shell 种类的高风险命令元数据（ADR-0022 第 1 节：表集中在 platform 的
 * ShellDescriptor，经工具主体随命令透传到权限层）。
 * 纯数据——不含任何权限判定；匹配语义由权限层（permissions.md 5.3）执行。
 * 与 platform/shells.ts 的同名接口结构相同：platform 不能反向依赖 protocol，
 * 两侧各自声明，结构漂移由 tools 层的赋值在编译期暴露。
 */
export interface ShellRiskProfile {
  /** 命令词与模式匹配是否不区分大小写（pwsh / powershell / cmd 为 true） */
  caseInsensitive: boolean;
  /** 段级通配符高风险模式（各 shell 共用基础表，如 "rm -rf *"） */
  basePatterns: readonly string[];
  /** 命令词与开关共存才算高危（cmd：rd/del/erase/rmdir + /s 系开关） */
  switchVerbs?:
    | {
        verbs: readonly string[];
        /** 匹配开关 token 的正则源串（权限层以不区分大小写编译） */
        switchPattern: string;
      }
    | undefined;
  /** 命令词与两个参数共存才算高危（PowerShell：Remove-Item 系 + recurse/force，允许参数前缀缩写） */
  dualParamVerbs?:
    | {
        verbs: readonly string[];
        params: readonly [string, string];
      }
    | undefined;
  /** 恒高危命令词（cmd 的 format；PowerShell 的系统破坏类 cmdlet 与动态执行别名） */
  alwaysVerbs?: readonly string[] | undefined;
}

/** 工具声明的、未解析的权限主体（tool-api.md 第 1 节；permissionSubjects 纯函数产出） */
export interface ApplicationTarget {
  pid?: number | undefined;
  windowId?: number | undefined;
  name?: string | undefined;
  title?: string | undefined;
  icon?: string | undefined;
  identity?: string | undefined;
  packageFamilyName?: string | undefined;
}

export interface SubjectRequest {
  kind: SubjectKind;
  /** 由内置来源声明的操作类型，独立于 MCP 服务器的 readOnlyHint。 */
  builtinAccess?: "read" | "write" | undefined;
  builtinAction?: string | undefined;
  /** session 主体的事实标记；判定只由权限层执行（ADR-0136）。 */
  elevated?: boolean | undefined;
  ownDispatch?: boolean | undefined;
  replyClass?: "deny" | "allow" | "persistent" | undefined;
  app?: ApplicationTarget | undefined;
  appUnresolved?: boolean | undefined;
  /** 词法规范化后的目标（绝对路径、命令字符串、URL） */
  target: string;
  /** 仅供用户查看，不参与规则、Grant 或 Hook 判定（ADR-0033）。 */
  detail?: string | undefined;
  /** site 主体：操作所在的用户浏览器（ADR-0155），仅用于工具行显示，不参与规则或授权 */
  browser?: "chrome" | "edge" | undefined;
  /**
   * shell 主体：执行命令的 shell 种类（ADR-0022 的 ShellKind）。
   * 权限层据此选择分词方言；缺省按 POSIX 保守处理。
   */
  shell?: string | undefined;
  shellCwd?: string | undefined;
  /** shell 主体：生效描述符携带的高风险元数据；缺省时权限层按 POSIX 基础表保守处理 */
  shellRisk?: ShellRiskProfile | undefined;
  /**
   * shell 主体：各方言的高风险元数据（posix / cmd / powershell），供权限层检查
   * `pwsh -c "…"`、`cmd /c "…"`、`bash -c "…"` 这类嵌套调用的命令体
   */
  shellRiskByDialect?: Readonly<Record<string, ShellRiskProfile>> | undefined;
  /**
   * mcp 主体：服务器经 `readOnlyHint: true` 自我声明为只读（ADR-0057）。
   * 权限层只在 smart 预设下据此直接放行；声明不可信，用户配置的服务器本就在本机运行。
   */
  readOnly?: boolean | undefined;
  /**
   * read 主体：目标是切换当前工作树（ADR-0081），权限判定按 read 进行，
   * 但不附加「文件位于其他工作树」的结果提示。
   */
  switchesWorktree?: boolean | undefined;
}

export type SubjectWhere = "workspace" | "outside";

/** 解析后的权限主体（permissions.md 第 2 节） */
export interface PermissionSubject {
  kind: SubjectKind;
  builtinAccess?: "read" | "write" | undefined;
  builtinAction?: string | undefined;
  /** session 主体的事实标记，含义同 SubjectRequest（ADR-0136）。 */
  elevated?: boolean | undefined;
  ownDispatch?: boolean | undefined;
  replyClass?: "deny" | "allow" | "persistent" | undefined;
  app?: ApplicationTarget | undefined;
  appUnresolved?: boolean | undefined;
  /** 工具给出的目标（规范化后的路径、命令、URL） */
  target: string;
  /** 仅供用户查看，不参与规则、Grant 或 Hook 判定（ADR-0033）。 */
  detail?: string | undefined;
  /** site 主体：操作所在的用户浏览器（ADR-0155），仅用于工具行显示，不参与规则或授权 */
  browser?: "chrome" | "edge" | undefined;
  /** 路径类主体：解析符号链接 / junction 后的真实路径 */
  resolved?: string | undefined;
  where?: SubjectWhere | undefined;
  /** shell 主体：执行该命令的 shell 种类（ADR-0022） */
  shell?: string | undefined;
  shellCwd?: string | undefined;
  /** shell 主体：生效描述符携带的高风险元数据（由 tools 层从 ShellDescriptor 透传） */
  shellRisk?: ShellRiskProfile | undefined;
  /** shell 主体：各方言的高风险元数据，用于嵌套 shell 调用的命令体（见 SubjectRequest） */
  shellRiskByDialect?: Readonly<Record<string, ShellRiskProfile>> | undefined;
  /** mcp 主体：服务器自我声明只读（见 SubjectRequest.readOnly） */
  readOnly?: boolean | undefined;
  /** read 主体：目标是切换当前工作树（见 SubjectRequest.switchesWorktree） */
  switchesWorktree?: boolean | undefined;
}

export type PermissionAction = "allow" | "ask" | "deny";

/**
 * 判定来源（permissions.md 5.5、hooks.md）：`hook` 表示 PreToolUse /
 * PermissionRequest Hook 的判定进入了最终决定（收紧，或经信任的 Hook 放行 ask）。
 */
export type PermissionSource =
  "user" | "rule" | "grant" | "hook" | "reviewer" | "non_interactive" | "cancelled";

/** 权限预设名（permissions.md 第 6 节） */
export const PERMISSION_PRESET_NAMES = [
  "read-only",
  "default",
  "auto-edit",
  "guarded",
  "smart",
  "bypass",
] as const;
export type PermissionPresetName = (typeof PERMISSION_PRESET_NAMES)[number];

/** 旧配置与日志的别名只在输入边界归一化。 */
export function normalizePermissionPreset(name: string): string {
  return name === "full-access" ? "guarded" : name;
}

/**
 * 一条权限规则（permissions.md 第 2、5 节）。
 * `kind` 缺省或 "*" 匹配全部类别；`label` 是给人看的短说明，
 * 命中时进入规则解释文本与 permission.resolved.rule。
 */
export interface PermissionRule {
  kind?: SubjectKind | "*" | undefined;
  app?: { name?: string | undefined; icon?: string | undefined } | undefined;
  /**
   * 匹配模式：路径类为 glob（相对模式拼接到 workspaceRoot 之下），
   * shell / network / mcp 为字符串通配符（permissions.md 5.1）
   */
  pattern: string;
  action: PermissionAction;
  /** 只匹配该范围的主体；缺省匹配全部范围 */
  where?: SubjectWhere | undefined;
  /** 人读短说明（如"受保护路径""修改 Nocturne 授权配置"） */
  label?: string | undefined;
  /** 预设中的保护标记：只能由用户确认，显示名称不参与判定。 */
  userOnly?: boolean | undefined;
}

export interface PageModelInput {
  prompt: string;
  system?: string | undefined;
  maxTokens?: number | undefined;
}

export interface PagePermissionReply {
  action: "allow" | "deny";
  remember?: "project" | undefined;
}

/** 精确用户授权；项目级 Grant 落盘（permissions.md 5.4、config.md 第 4 节）。 */
export interface Grant {
  kind: SubjectKind;
  title?: string | undefined;
  /** 授权键：路径类为解析后的真实路径（canonical），shell 为完整命令字符串或模式 */
  target: string;
  /** ISO 8601 */
  createdAt: string;
  /** 缺省为精确匹配；"pattern" 仅用于项目级 shell 模式授权 */
  match?: "pattern" | undefined;
}

/** 命中规则的来源层（permissions.md 5.3 的 matchedRule.origin） */
export type RuleOrigin =
  "preset" | "user" | "project" | "project-untrusted" | "cli" | "grant" | "default";

/**
 * 命中规则的可解释信息（permissions.md 5.3）：
 * `rule` 为规则本体（Grant / 兜底 ask 没有本体时缺省），
 * `description` 是人读说明（"预设 default 第 3 条""用户配置第 1 条"……）。
 */
export interface RuleHit {
  origin: RuleOrigin;
  /** 该来源内的序号（1 起）；preset / grant / default 缺省 */
  index?: number | undefined;
  rule?: PermissionRule | undefined;
  description: string;
  grant?:
    | {
        scope: "session" | "project";
        createdAt: string;
        match?: "pattern" | undefined;
        pattern?: string | undefined;
      }
    | undefined;
}

/** 带来源标注的权限规则：config 合并产物，permission 求值输入 */
export interface AnnotatedRule {
  rule: PermissionRule;
  origin: RuleOrigin;
}

/** permission.requested 中提供给客户端的选项（permissions.md 第 7 节） */
export type PermissionOption =
  "allow_once" | "allow_session" | "allow_project" | "allow_always" | "deny" | "deny_stop";

/** Provider 流式响应的结束原因（provider-api.md 第 4 节） */
export type FinishReason = "stop" | "tool_calls" | "length" | "content_filter" | "other";

/**
 * 工具输入的 JSON Schema（tool-api.md：inputSchema）。
 * 该 Schema 同时发给模型并用于运行时校验（AJV）。
 */
export type JsonSchema = Record<string, unknown>;

/** 模型可见的工具规格（tool-api.md 第 4 节）：由 tools 产出，经 ModelRequest 交给 Provider */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

/** tool.completed.status（events.md 第 3.1 节） */
export type ToolCallStatus =
  | "ok"
  | "error"
  | "denied"
  | "cancelled"
  /** 仅恢复修复产生 */
  | "interrupted";

/**
 * 会话历史条目：持久化事件折叠出的投影（sessions.md），
 * session 与 context 共用同一份定义，避免两份漂移。
 */
export type HistoryEntry =
  | {
      kind: "user";
      localTimeContext?: string | undefined;
      seq: number;
      turnId: string;
      messageId: string;
      content: ContentBlock[];
      /** 随用户消息附带的图片引用（ADR-0023）；旧日志无此字段 */
      attachments?: ImageAttachment[] | undefined;
      files?: FileAttachment[] | undefined;
      fileRefs?: FileRef[] | undefined;
      /** 技能调用的正文快照（skills.md 第 2 节）；旧日志无此字段 */
      skill?: SkillSnapshot | undefined;
      delegate?: AgentDelegation | undefined;
      /** 运行中插话（ADR-0070）；旧日志无此字段，缺省按普通用户消息处理 */
      steer?: true | undefined;
      subagent?: SubagentResult | undefined;
      backgroundShell?: BackgroundShellResult | undefined;
      ensemble?: EnsemblePostDelivery | undefined;
      ensembleQuietReminder?: true | undefined;
      opening?: true | undefined;
      suiteReport?: SuiteReportDelivery | undefined;
      /** 面板页面评论快照（ADR-0113）；旧日志无此字段 */
      pageComments?: PageCommentsSnapshot | undefined;
      /** 引用回复片段（ADR-0116）；旧日志无此字段 */
      quotes?: MessageQuote[] | undefined;
    }
  | {
      kind: "assistant";
      seq: number;
      turnId: string;
      messageId: string;
      model: ModelRef;
      /**
       * 产生本条消息的生效协议（ADR-0026 §6）；旧日志无此字段——
       * 缺省时 providerData 回传只比较服务商。
       */
      protocol?: ModelProtocol | undefined;
      content: ContentBlock[];
      toolCalls: ToolCallRef[];
      usage: Usage | undefined;
      finishReason: FinishReason | "aborted";
    }
  | {
      kind: "tool";
      seq: number;
      turnId: string;
      callId: string;
      name: string;
      status: ToolCallStatus;
      modelContent: string;
      /**
       * 参数摘要（来自 tool.started.input 的折叠，events.md 第 8 节兼容字段）；
       * L1 修剪后用作占位说明的一部分（context.md 6.5）
       */
      inputSummary?: string | undefined;
      /** 结果参与历史折叠的声明（tool.started 透传，skills.md 第 3 节）；旧日志无此字段 */
      pinResult?: boolean | undefined;
      /** 工具结果附带的图片引用（ADR-0023）；旧日志无此字段 */
      attachments?: ImageAttachment[] | undefined;
      files?: FileAttachment[] | undefined;
    }
  | {
      kind: "compaction";
      seq: number;
      turnId: string | undefined;
      compactKind: "prune" | "summary";
      throughSeq: number;
      summary: string | undefined;
    }
  | {
      /**
       * 会话内环境变更说明（ADR-0022 第 4 节）：由 session.config_changed
       * 的 shell 字段折叠产生，Context Builder 在该位置以 user 消息注入，
       * 让模型知道切换发生在哪一步；恢复会话后旧说明原样保留。
       */
      kind: "note";
      seq: number;
      turnId: string | undefined;
      text: string;
      instructions?: InstructionsLoadedPayload | undefined;
    };

// ── Hooks（hooks.md）─────────────────────────────────────

/** Hook 事件点（hooks.md 第 1 节） */
export type HookPoint =
  | "PreToolUse"
  | "PostToolUse"
  | "PermissionRequest"
  | "TurnStart"
  | "TurnEnd"
  | "UserPromptSubmit"
  | "SessionStart"
  | "SubagentStart"
  | "SessionEnd";

/**
 * 一条 Hook 配置（hooks.md 第 2 节）：外部命令，stdin 传 JSON、stdout 返回 JSON。
 * `matcher` 只用于 PreToolUse / PostToolUse / PermissionRequest，
 * 为工具名的字符串通配符（与权限规则同一套匹配），缺省或 "*" 匹配全部。
 */
export interface HookEntry {
  matcher?: string | undefined;
  command: string;
  args?: string[] | undefined;
  /** 毫秒；缺省 5000，硬上限 60000 */
  timeoutMs?: number | undefined;
}

// ── MCP（mcp.md 第 2 节）─────────────────────────────────

/**
 * 一个 MCP stdio 服务器配置（mcp.md 第 2 节）。
 * env 值支持 `${NAME}` 展开；未配置 env 时子进程只拿到平台白名单基线
 * 环境（不含 Provider API Key 等敏感变量）。
 */
export type McpValue = string | { stored: true };

export interface McpServerEntry {
  type?: "stdio" | "http" | undefined;
  command?: string | undefined;
  args?: string[] | undefined;
  env?: Record<string, McpValue> | undefined;
  url?: string | undefined;
  headers?: Record<string, McpValue> | undefined;
  /** 相对路径按会话 workspaceRoot 解析（mcp.md） */
  cwd?: string | undefined;
  /** 缺省 true */
  enabled?: boolean | undefined;
  /** 启动 + initialize + tools/list 超时；缺省 15000，上限 60000 */
  startupTimeoutMs?: number | undefined;
  /** 单次 tools/call 超时；缺省 120000，上限 600000 */
  callTimeoutMs?: number | undefined;
}

// ── 诊断（observability.md）─────────────────────────────

/**
 * 诊断通道（observability.md 第 3 节）：各模块写入 JSONL 记录；
 * 未启用时注入 no-op。写入方负责脱敏（密钥、Authorization、env 值不落盘）。
 */
export interface Diagnostics {
  record(kind: string, data?: Record<string, unknown>): void;
}

// ── 向用户提问（ADR-0032 §1/§2）──────────────────────────

/**
 * ask_user 的一个候选选项（ADR-0032 §1）：label 去首尾空白后非空、
 * 至多 60 字符、同一问题内不可重复；description 至多 200 字符。
 * 客户端始终额外提供「其他」，选项里不得自行加入。
 */
export interface QuestionOption {
  label: string;
  description?: string | undefined;
}

/**
 * ask_user 的一个问题（ADR-0032 §1）：question.requested 临时事件、
 * 工具输入与待回答派生状态共用此形状。
 * options 省略或为空表示自由文本题；multiSelect 为真可多选。
 */
export interface QuestionItem {
  externalMarkdown?: true | undefined;
  /** 去掉首尾空白后非空 */
  question: string;
  /** 短标签（至多 12 字符），界面显示为问题前的小标记 */
  header?: string | undefined;
  /** 省略或为空 = 自由文本题。ask_user 工具输入另有限制。 */
  options?: QuestionOption[] | undefined;
  /** true 时同一题可选多个 label */
  multiSelect?: boolean | undefined;
  allowText?: false | undefined;
  allowAttachments?: false | undefined;
}

/**
 * 一道题的回答（ADR-0032 §2/§3）：selected 是已提供选项的 label，
 * text 是「其他」/自由文本（去首尾空白、至多 2000 字符）；
 * selected 与 text 可同时存在，二者都为空表示该题没答；declined 只表示拒绝本题。
 */
export type QuestionAnswer =
  | { declined: true }
  | {
      /** 已提供选项中被选中的 label 集 */
      selected: string[];
      /** 「其他」自由文本；省略 = 没有文字补充 */
      text?: string | undefined;
      attachments?: AttachmentInput[] | undefined;
    };

/** MCP 工具按需加载模式（ADR-0067 §4）：auto（默认，超过 10,000 token 时按需）、always、never */
export type McpToolSearchMode = "auto" | "always" | "never";

// ── 待发输入（ADR-0070）──────────────────────────────────

/**
 * 待发输入的方式（ADR-0070 §1）：插话并入当前 Turn，排队在 done 后开新 Turn。
 * `compact` 是排队压缩条目（ADR-0123 修订）：不是用户输入，不产生 message.user，
 * 在 done 之后按待发顺序执行压缩；只能取消，不能编辑或转成插话。
 */
export type PendingInputMode =
  "steer" | "queue" | "subagent" | "shell" | "ensemble" | "suite" | "session" | "compact";

/**
 * 一条待发输入的展示快照（ADR-0070 §6）：待发输入是 Runtime 内存中的会话状态，
 * 不写日志；`input.pending` 临时事件与 `session.pendingInputs` 都给出完整列表，
 * 客户端看到的是同一份。
 */
export interface PendingInputItem extends AssistantInput {
  shellName?: string | undefined;
  /** Runtime 分配的条目 id（会话内唯一） */
  id: string;
  mode: PendingInputMode;
  /** 用户输入的文本（原文，未截断；界面自行按单行省略）；压缩条目为 `/compact` */
  text: string;
  /** 已附图的数量；附件、@ 引用与技能快照随原提交保留，编辑只替换文本 */
  attachments: number;
  files?: { label: string; bytes: number }[] | undefined;
  /** 提交时刻（ISO 8601） */
  createdAt: string;
  /** 暂停期间不自动发送（ADR-0070 §4） */
  paused: boolean;
  /** 执行方式名（ADR-0076）：界面在文本前显示 `/名字` */
  workMode?: string | undefined;
  /** 面板页面评论摘要（ADR-0113）：界面在待发条目显示标签 */
  pageComments?: PageCommentsSummary | undefined;
  /** Open Artifact 评论/请求唤醒快照（ADR-0125） */
  openArtifactWake?: OpenArtifactWakeSnapshot | undefined;
  /** 引用回复片段（ADR-0116）：编辑文本时原样保留 */
  quotes?: MessageQuote[] | undefined;
}

/** 待发输入的完整快照（`input.pending` payload 与 `pendingInputs()` 的返回） */
export interface PendingInputsSnapshot {
  items: PendingInputItem[];
  /** 列表处于暂停：全部条目都带 paused（空列表为 false） */
  paused: boolean;
}
