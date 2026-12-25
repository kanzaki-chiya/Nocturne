import type { BuiltinPluginClient } from "../plugins/types.js";
import type {
  ArtifactChoices,
  ArtifactChoicesInput,
  ArtifactChoiceItemInput,
  SubmitArtifactChoicesInput,
  AssistantInput,
  ExternalAgentConfig,
  ExternalPermissionOption,
  FileAttachment,
  ImageAttachment,
  InlinePageMeta,
  ExternalAgentProbeResult,
  ExternalSessionQuota,
  ExternalSessionQuotaSpec,
  McpProbeResult,
  OpenArtifactHostEvent,
  OpenArtifactTheme,
  OpenArtifactSitesRequest,
  OpenArtifactSitesResult,
  OpenArtifactViewTicket,
  OpenArtifactWakeThread,
  PageOrigin,
  SessionPage,
  ToolCallStatus,
  ToolCompletedArtifact,
  ToolCompletedUi,
} from "../protocol/index.js";
import type { HistoryAccess } from "../protocol/history-recall.js";
import type { CredentialStore } from "../config/types.js";
import type { LoginSession } from "../protocol/index.js";
import type { SessionClient, PermissionReply, PermissionPresetName } from "../protocol/index.js";
/**
 * 工具契约（docs/protocols/tool-api.md）。
 * 内置工具与将来的 MCP / 插件工具走同一接口与同一执行管线（tools.md 第 1 节）。
 */
import type {
  FileSystem,
  PathOps,
  Platform,
  ProcessRunner,
  ShellResolution,
} from "../platform/index.js";
import type {
  PermissionGate,
  ToolEventSink,
  HookRunner,
  GateTurnContext,
} from "../permission/index.js";
export type {
  ToolDurableType,
  ToolEventSink,
  GateOutcome,
  GateTurnContext,
  GateHookContext,
  PermissionGate,
  HookInput,
  HookOutput,
  HookCallInput,
  HookRunner,
} from "../permission/index.js";
import type {
  Diagnostics,
  EditToolKind,
  ImageMimeType,
  JsonSchema,
  McpServerEntry,
  McpServerPayload,
  ModelRef,
  NoteItem,
  PermissionAction,
  PermissionSubject,
  QuestionAnswer,
  QuestionItem,
  QuestionReply,
  QuestionRequestedPayload,
  ReasoningEffort,
  ScheduleListResult,
  ScheduleSaveInput,
  ScheduleTaskOverview,
  SubjectRequest,
  ToolCallRef,
  ToolSpec,
  Usage,
} from "../protocol/index.js";
import type { AttachmentStore } from "./attachments.js";

// ── 工具定义 ──────────────────────────────────────────────

/**
 * 代理调用解析结果（ADR-0067 §2）：返回目标工具（定义或注册名）与目标输入，
 * 或在目标不存在/不在会话工具池时返回错误说明。
 */
export type ToolDispatchResult =
  | {
      tool: ToolDefinition | string;
      input: unknown;
    }
  | {
      error: string;
      code?: string | undefined;
    };

export interface ToolTraits {
  /** 执行是否可能改变外部状态 */
  mutates: boolean;
  /**
   * 声明为 "none" 表示虽可能改变外部状态（网页、远端服务），但不改动工作区文件：
   * 回退预览与每轮改动的「未追踪调用」统计不计入它（ADR-0041 修订 2026-10-24）。
   * 缺省按可能改动文件处理；拿不准的工具不要声明。
   */
  fileEffects?: "none" | undefined;
  /**
   * 工具的 `edit` 权限主体仅作目录/作用域权限闸门（如 Open Artifact 原生工具），
   * 不代表单文件落盘编辑：执行器跳过单文件 checkpoint 快照，也不将其重复经
   * `onFilesWritten` 上报。
   */
  suppressFilesWrittenNotify?: boolean | undefined;
  /** 能否与其他 concurrencySafe 调用并行执行 */
  concurrencySafe: boolean;
  /** 默认超时（毫秒） */
  timeoutMs?: number | undefined;
  /** 中断或超时后执行器等待该工具自行结束的宽限期（毫秒）；未声明用全局默认 */
  abortGraceMs?: number | undefined;
  /** 允许输入 timeoutMs 覆盖，未声明 maxTimeoutMs 时不封顶。 */
  inputTimeoutMs?: boolean | undefined;
  /** 调用方可指定超时时的上限 */
  maxTimeoutMs?: number | undefined;
  /** 模型可见输出字符上限，默认 30000 */
  maxModelChars?: number | undefined;
  /** 结构化 output 序列化后的字符上限，默认 100000 */
  maxOutputChars?: number | undefined;
  /** 结果保留在 L1 修剪后的上下文中；L2 摘要仍可压缩。 */
  pinResult?: boolean | undefined;
  /**
   * 执行时需要与用户交互输入（ADR-0032 §5）：声明后
   * ToolContext.askUser 可用；子代理（非交互）的可选工具池
   * 按此特性排除，不按名字判断。
   */
  needsUser?: boolean | undefined;
  /**
   * 执行会新建、修改或删除定时任务（ADR-0064 第 7 节）：定时任务发起的会话与子代理的
   * 可选池按此特性排除，防止任务自我复制或改写自己，不按名字判断。
   */
  mutatesSchedule?: boolean | undefined;
  /** 只在用户发起的助理轮次可见（ADR-0147）：定时、回报等程序发起的轮次按此特性排除。 */
  userTurnOnly?: boolean | undefined;
  /** 只在定时轮次可见（ADR-0147）：用户发起的轮次、会话回报与用户插话后的步骤排除。 */
  scheduledTurnOnly?: boolean | undefined;
  /**
   * 仅对顶层交互主会话开放（ADR-0088）：子代理与非交互定时任务会话按此特性排除，不按名字判断。
   */
  mainSessionOnly?: boolean | undefined;
  /** 顶层会话可用，包括非交互定时任务；任何子会话均排除。 */
  topLevelOnly?: boolean | undefined;
  /**
   * 声明工具会启动一次性子代理会话（如 `task`）：不依赖子代理的工具集按此特性排除，不按名字判断。
   */
  spawnsSubagent?: boolean | undefined;
  /**
   * Code Mode（ADR-0137 §3）：声明 false 的工具不进 `execute` 的代码目录，开启 Code Mode 后
   * 仍直接列给模型。结果由 Agent Loop 或 Turn 直接读取、或依赖「这是模型发起的调用」语义的
   * 工具必须声明。接收大段原文参数、嵌套进代码会多一层转义的工具也可声明。
   * 缺省可被代码调用（另有 needsUser / spawnsSubagent / pinResult 也排除）。
   */
  codeCallable?: false | undefined;
  /**
   * 声明工具经单会话 MCP 桥暴露给外部 agent 会话（ADR-0138 §4）。
   * 仅由工具自身声明，MCP 子命令按此特性过滤，不按工具名判断。
   */
  externalAgentExposed?: boolean | undefined;
  /**
   * 编辑工具归属（ADR-0035 §5）：声明后仅当模型的
   * capabilities.editTool 等于该值时对模型可见（specs 不列出、
   * 执行按 unknown_tool 结算）；未声明始终可见。子代理按子会话
   * 模型的同一能力值筛池。
   */
  editTool?: EditToolKind | undefined;
  /**
   * 代理调用分派（ADR-0067 §2）：管线第 1 步（查找）之后将调用解析为目标工具与目标输入，
   * 之后的 schema 校验、Hook、权限主体、调用、超时、结果预算全部按目标工具进行；
   * tool.started 额外记录 target: { name, input }。可异步准备目标，signal 中止只停止等待。
   */
  dispatch?:
    | ((input: unknown, signal?: AbortSignal) => ToolDispatchResult | Promise<ToolDispatchResult>)
    | undefined;
}

/**
 * 工具结果携带的图片附件（ADR-0023 第 2 节）：原始字节由执行器
 * 经 AttachmentStore 落盘，事件与历史里只保留引用；字节不得进入
 * 事件、HistoryEntry 或 Hook 输入。
 */
export interface ToolResultAttachment {
  mimeType: ImageMimeType;
  data: Uint8Array;
  label?: string | undefined;
}

export type ToolResult<Output = unknown> =
  | {
      status: "ok";
      modelContent: string;
      output?: Output | undefined;
      attachments?: ToolResultAttachment[] | undefined;
      files?: FileAttachment[] | undefined;
      savedImages?: ImageAttachment[] | undefined;
      /** Open Artifact 作品元数据（ADR-0125；仅稳定 open-artifact:// 标识） */
      artifact?: ToolCompletedArtifact | undefined;
      /** 工具执行期间产生的辅助模型用量（ADR-0119 §7）；由执行器透传到 tool.completed */
      usage?: Usage | undefined;
      /** 产生 `usage` 的辅助模型（用于跨会话按模型拆分用量与费用，省略时回落会话当前模型） */
      usageModel?: ModelRef | undefined;
    }
  | {
      status: "error";
      modelContent: string;
      output?: Output | undefined;
      attachments?: ToolResultAttachment[] | undefined;
      files?: FileAttachment[] | undefined;
      savedImages?: ImageAttachment[] | undefined;
      artifact?: ToolCompletedArtifact | undefined;
      /** 工具执行期间产生的辅助模型用量（ADR-0119 §7）；由执行器透传到 tool.completed */
      usage?: Usage | undefined;
      /** 产生 `usage` 的辅助模型（用于跨会话按模型拆分用量与费用，省略时回落会话当前模型） */
      usageModel?: ModelRef | undefined;
      error: { code: string; message: string };
    };

/** 求值权限主体时可用的最少信息（tool-api.md 第 2 节） */
export interface ToolScope {
  /** 发起调用的会话（子代理为其自己的会话）；执行管线总是提供。 */
  sessionId?: string;
  /** ADR-0147：仅助理段，取本轮首条输入的来源。 */
  origin?: AssistantInput["origin"];
  /** 会话工作目录（绝对路径） */
  cwd: string;
  /** 已解析为真实路径的工作区根目录 */
  workspaceRoot: string;
  /** 词法路径操作（无 I/O），供 permissionSubjects 规范化目标 */
  paths: PathOps;
  /**
   * 当前生效 shell 的解析结果（ADR-0022）：scope 组装时按次取值，
   * permissionSubjects / validateInput 用它选择分词方言与分页器名单；
   * 缺省（未装配 provider）按 POSIX 保守处理。
   */
  shell?: ShellResolution | undefined;
  /** Runtime-only, read-capability backed access for session tools. */
  sessions?: SessionToolsAccess | undefined;
}

/** "先读后写"所需的已读记录（tools.md 第 6 节；read 与用户 @文件 文本引用记录） */
export interface ReadStateRecord {
  mtimeMs: number;
  size: number;
  /** 文件内容的 sha256 十六进制（文本按 utf8 哈希） */
  hash: string;
  /** 完整读取且 ≤64KB 时保留的原文；部分读取、大文件或被淘汰时缺省 */
  text?: string | undefined;
}

export interface ReadStateStore {
  record(path: string, stat: ReadStateRecord): void;
  get(path: string): ReadStateRecord | undefined;
}

/** 项目页面库中的面板页面条目（ADR-0114 §5；供 list_pages 使用） */
export interface ProjectPageEntry {
  ref: string;
  origin: PageOrigin;
  sessionId: string;
  sessionTitle: string;
  page: string;
  title: string;
  version: number;
  updatedAt: string;
  path: string;
}

/** 跨会话解析出的目标面板页面（ADR-0114 §5；供 render_html 接着改使用） */
export interface ProjectPageTarget {
  ref: string;
  sessionId: string;
  page: string;
  title: string;
  version: number;
  origin: PageOrigin;
  path: string;
  readHtml(): Promise<Uint8Array | undefined>;
  copyPageDataTo(targetSessionId: string, targetPage: string): Promise<void>;
}

/** 项目页面库访问能力（ADR-0114 §5）：由 Runtime 注入，tools 不依赖 session */
export interface ProjectPagesAccess {
  listPages(): Promise<ProjectPageEntry[]>;
  resolvePage(ref: string): Promise<ProjectPageTarget | undefined>;
}

export interface SessionModelChange {
  model?: string | undefined;
  reasoningEffort?: string | undefined;
}

/** Runtime 注入的会话间工具能力；tools 只依赖此契约，不依赖 session 模块。 */
export interface SessionToolsAccess {
  list(input: {
    cwd?: string | undefined;
    archived?: boolean | undefined;
    limit?: number | undefined;
  }): Promise<unknown>;
  read(input: { sessionId: string; turns?: number | undefined }): Promise<unknown>;
  models(): Promise<unknown>;
  start(input: {
    cwd: string;
    prompt: string;
    title?: string | undefined;
    model?: string | undefined;
    reasoningEffort?: string | undefined;
    permissionPreset?: string | undefined;
    dispatchId: string;
    fromSessionId: string;
  }): Promise<unknown>;
  send(input: {
    sessionId: string;
    prompt: string;
    dispatchId: string;
    fromSessionId: string;
  }): Promise<unknown>;
  interrupt(input: { sessionId: string }): Promise<unknown>;
  answer(input: {
    sessionId: string;
    requestId: string;
    answers: QuestionAnswer[];
  }): Promise<unknown>;
  respondPermission(input: {
    sessionId: string;
    requestId: string;
    childSessionId?: string | undefined;
    reply: PermissionReply;
  }): Promise<unknown>;
  /** 盯着一个会话直到它停下来（ADR-0147 修订 2026-12-25） */
  watch(input: { sessionId: string; dispatchId: string }): Promise<unknown>;
  unwatch(input: { sessionId: string }): Promise<unknown>;
  /** 换模型或思考档位；正在跑的一轮会停下，换好后接着做 */
  setModel(input: SessionModelChange & { sessionId: string; dispatchId: string }): Promise<unknown>;
  resolve(input: {
    action: string;
    target: string;
    permissionPreset?: string | undefined;
    title?: string | undefined;
  }): Promise<
    | {
        sessionId: string;
        cwd: string;
        title: string;
        permissionPreset: PermissionPresetName;
        client?: SessionClient | undefined;
        parentSessionId?: string | undefined;
        elevated: boolean;
        ownDispatch: boolean;
        model?: string | undefined;
        reasoningEffort?: string | undefined;
        /** 有轮次正在进行 */
        running?: boolean | undefined;
      }
    | undefined
  >;
}

/** 执行时可用的能力（tool-api.md 第 2 节） */
export interface ToolContext extends ToolScope {
  sessionId: string;
  turnId: string;
  /** Runtime 分配的调用标识 */
  callId: string;
  /** 中断或超时触发；工具必须响应 */
  signal: AbortSignal;
  /** 已批准的、解析后的主体 */
  subjects: PermissionSubject[];
  /** 只读策略查询：枚举类工具逐条过滤结果；词法判定，不触发确认 */
  permissions: {
    check(subject: SubjectRequest): PermissionAction;
    additionalRoots?: (() => readonly string[]) | undefined;
  };
  fs: FileSystem;
  process: ProcessRunner;
  readState: ReadStateStore;
  /**
   * shell 子进程环境中要剥离的变量名（provider-setup.md 第 4 节：
   * 凭据变量不进模型驱动的子进程环境）
   */
  shellEnvStrip?: readonly string[] | undefined;
  /** 产生 tool.progress 临时事件；stdout/stderr 可为半行，info 是无末尾换行的独立行 */
  progress(chunk: string, stream?: "stdout" | "stderr" | "info"): void;
  /**
   * 向用户提问的能力（ADR-0032 §3）：发出 question.requested 并等待
   * respondQuestion 命令。非交互环境返回 unavailable（不发事件）；
   * 中断/超时经 signal 使返回的 Promise 拒绝，由执行器统一结算。
   * 缺省 = 运行环境未提供提问通道，工具按 not_interactive 结算。
   */
  askUser?(request: AskUserRequest): Promise<AskUserReply>;
  /**
   * 定时任务的读写能力（ADR-0064 第 7 节）：由 Runtime 经 ExecutionEnvironment 注入，
   * tools 不依赖 schedule 模块。缺省 = 运行环境未提供，声明 mutatesSchedule 的工具按
   * schedule_unavailable 结算。
   */
  schedule?: ScheduleAccess;
  /** 读取当前会话持久化笔记（ADR-0095）；子会话独立 */
  notes?: (() => readonly NoteItem[]) | undefined;
  history?: HistoryAccess | undefined;
  /** 读取当前会话有效历史中的页面列表（ADR-0109） */
  pages?: (() => readonly SessionPage[]) | undefined;
  /** 顶层会话派发工具能力（ADR-0136）；仅 Runtime 为顶层会话注入。 */
  sessions?: SessionToolsAccess | undefined;
  /** 访问当前项目的面板页面库（ADR-0114 §5）；仅主会话注入 */
  projectPages?: ProjectPagesAccess | undefined;
  /** 等待用户权限确认期间暂停外层显式超时计时（支持嵌套计数）；返回成对恢复函数 */
  pauseTimeouts?: (() => () => void) | undefined;
  /**
   * 将工具产出的内容保存为会话文件附件（ADR-0088、ADR-0109）：经 AttachmentStore.saveFile
   * 落盘为 `file-<n>.<ext>`，返回 FileAttachment 引用。缺省 = 当前环境未挂载附件存储。
   */
  saveFileAttachment?(input: {
    data: Uint8Array;
    mimeType?: string | undefined;
    label: string;
    inline?: InlinePageMeta | undefined;
  }): Promise<FileAttachment>;
  /** 读取当前会话已保存的文件附件字节（校验 sha256）；缺省 = 未挂载附件存储 */
  loadFileAttachment?(
    att: Pick<FileAttachment, "file" | "sha256">,
  ): Promise<Uint8Array | undefined>;
  /** 返回当前会话附件的绝对路径（供工具在结果中告知模型以便 read） */
  attachmentPath?(file: string): string;
  /**
   * 保存工具读取/抓取的图片为会话图片附件（ADR-0023、ADR-0090）：
   * 经 AttachmentStore.save 落盘（超预算时在 worker 中自动缩小或切段）。
   */
  saveImageAttachment?(input: {
    data: Uint8Array;
    mimeType: ImageMimeType;
    label?: string | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<ImageAttachment>;
}

export interface ToolDefinition<Input = unknown, Output = unknown> {
  /** 模型可见的唯一名称：小写字母、数字、下划线 */
  name: string;
  description: string;
  inputSchema: JsonSchema;
  traits: ToolTraits;
  /**
   * 工具来源标记（ADR-0023）：MCP 连接器包装的工具为 "mcp"，
   * 用于给结果附件标注 ImageAttachment.source；缺省为内置/本地来源。
   */
  origin?: "mcp" | undefined;
  /** 插件 MCP 工具关联的 MCP App 页面信息（ADR-0101 第 2 节） */
  ui?: ToolCompletedUi | undefined;
  /** 纯函数：本次调用会碰到什么；不得做 I/O */
  permissionSubjects(input: Input, scope: ToolScope): SubjectRequest[];
  confirmationPreview?(
    input: Input,
    ctx: Pick<ToolContext, "sessionId" | "origin" | "signal" | "askUser"> & {
      read(subject: SubjectRequest): Promise<void>;
    },
  ): Promise<string>;
  resolveSubject?:
    | ((request: SubjectRequest, scope: ToolScope, input?: unknown) => Promise<PermissionSubject>)
    | undefined;
  finishTurn?: ((sessionId: string, turnId: string) => Promise<void>) | undefined;
  /**
   * 可选的额外输入预检（纯函数，无 I/O）：在 schema 校验与 PreToolUse Hook
   * （含 updatedInput 重新校验）之后、权限主体求值之前调用；返回非空的
   * 错误说明即以 invalid_input 拒绝该调用——不请求权限，不执行工具。
   * scope 参数（ADR-0022）携带当前生效 shell，供分页器等按种类的检查使用。
   */
  validateInput?(input: Input, scope?: ToolScope): string | undefined;
  /** 只在权限允许后被调用 */
  execute(input: Input, ctx: ToolContext): Promise<ToolResult<Output>>;
}

// ── 注册表 ────────────────────────────────────────────────

export interface ToolRegistry {
  /** 名称重复时抛错，不静默覆盖 */
  register(tool: ToolDefinition): void;
  unregister(name: string): void;
  /**
   * 按名称取工具；携带 editTool 时同时按 ADR-0035 §5 的可见性
   * 筛选——未对当前模型暴露的工具返回 undefined（执行按
   * unknown_tool 结算）。不带能力值时不筛选。
   */
  get(name: string, editTool?: EditToolKind): ToolDefinition | undefined;
  /** 全部已注册工具（不经可见性筛选） */
  list(): ToolDefinition[];
  /**
   * 交给 Context Builder / Provider 的模型可见部分（ADR-0035 §5）：
   * 携带 editTool 时只列出对当前模型暴露的工具。
   */
  specs(editTool?: EditToolKind): ToolSpec[];
}

// ── 执行管线 ──────────────────────────────────────────────

// ── 定时任务（ADR-0064）───────────────────────────────────

/**
 * ToolContext.schedule：schedule 工具读写任务的唯一入口。校验（字段、最小间隔、模型）在
 * 实现侧，失败抛带 field 的错误（Core 的 ScheduleError），工具把它转成 invalid_input。
 */
export interface ScheduleAccess {
  /** 全部任务与调度器状态（本进程是否在调度） */
  list(): Promise<ScheduleListResult>;
  /** 新建（不带 id）或整体替换（带 id） */
  save(input: ScheduleSaveInput): Promise<ScheduleTaskOverview>;
  /** 删除任务及其历史；任务不存在时不报错 */
  remove(id: string): Promise<void>;
}

// ── 向用户提问（ADR-0032）─────────────────────────────────

/** ToolContext.askUser 的入参：按 ADR-0032 §1 规范化的问题集（1–4 题） */
export interface AskUserRequest {
  questions: QuestionItem[];
  externalRequestId?: string | undefined;
}

/**
 * ToolContext.askUser 的返回（ADR-0032 §3）：answered 包含逐题回答或拒绝
 * 提问；unavailable 表示当前环境不可提问（非交互——不发 question.requested）；
 * suspended 表示宿主把等待中的提问挂起交还（ADR-0127 第三阶段：文本宿主
 * 已把问题展示给用户，当前轮按 handoff_suspended 收尾，下一轮由用户作答后继续）。
 * 中断与超时不经返回值表达：实现按 signal 拒绝返回的 Promise，
 * 由执行器统一结算为 cancelled / timeout。
 */
export type AskUserReply =
  | {
      kind: "answered";
      answers: (QuestionAnswer & {
        files?: FileAttachment[];
        images?: ImageAttachment[];
        references?: string;
      })[];
    }
  | { kind: "unavailable" }
  | { kind: "suspended" };

/** 当前仍在等待回复的提问只读快照（用于新订阅补发 eseq: 0 快照） */
export interface PendingQuestionSnapshot {
  readonly turnId: string;
  readonly payload: QuestionRequestedPayload;
}

/**
 * 提问请求的路由（ADR-0032 §3）：等待中的请求与会话命令
 * respondQuestion 按 requestId 配对。经 ExecutionEnvironment
 * 注入执行器（与 PermissionGate 同一手法），工具侧只见 askUser 能力，
 * 不接触会话或事件发布器。
 */
export interface QuestionBroker {
  /** 登记并等待回复；signal 中断时拒绝返回的 Promise */
  ask(
    callId: string,
    request: AskUserRequest,
    turn: GateTurnContext,
    signal: AbortSignal,
  ): Promise<AskUserReply>;
  /**
   * 客户端命令侧：回复等待中的请求。回复校验不通过返回
   * "invalid_reply" 且请求保持等待；未知或已结算返回 "unknown_request"。
   */
  respond(requestId: string, reply: QuestionReply): "ok" | "invalid_reply" | "unknown_request";
  /**
   * 宿主挂起（ADR-0127 第三阶段）：把等待中的请求结算为 `{ kind: "suspended" }`，
   * 使 ask_user 以 `handoff_suspended` 收尾。只有文本宿主展示问题后正常交还控制
   * 时使用；用户明确拒绝走 `respond`（`declined: true`），取消/断连仍由 signal 中断。
   * 未知或已结算返回 "unknown_request"。
   */
  suspend(requestId: string): "ok" | "unknown_request";
  /**
   * 被宿主挂起的提问所属 turnId 集（ADR-0127 第三阶段返工）。
   * Agent Loop 的 shouldFinish 注入点据此识别本 turn 已交还宿主，
   * 有序收尾而不再发起下一次推理；turnId 唯一，无需清理。
   */
  suspendedTurns(): IterableIterator<string>;
  /** 指定 turn 是否已有提问被宿主挂起（shouldFinish 判定用） */
  isTurnSuspended(turnId: string): boolean;
  /** 当前仍在等待回复的提问只读快照（用于新订阅补发 eseq: 0 快照） */
  snapshots(): readonly PendingQuestionSnapshot[];
  /** 测试用：当前等待中的 requestId 集（不保证顺序） */
  pendingKeys(): IterableIterator<string>;
  /** 会话关闭：取消全部等待中的请求（ask 返回的 Promise 拒绝） */
  cancelAll(): void;
}

// ── Hooks（hooks.md）──────────────────────────────────────

// ── MCP 装配点（mcp.md 第 8 节）──────────────────────────

/** 插件 MCP 服务器按需启动的工具缓存键（ADR-0100） */
export interface PluginMcpCacheKey {
  pluginId: string;
  /** 内置插件按版本号失效，已安装插件按目录指纹失效 */
  keyKind: "version" | "fingerprint";
  keyValue: string;
}

/** 合并配置层后交给装配点的单服务器配置 */
export interface McpServerConfig extends McpServerEntry {
  builtinClient?: BuiltinPluginClient | undefined;
  /** Runtime-only: plugin option values for redaction, and fields already interpolated. */
  pluginRedact?: readonly string[] | undefined;
  pluginResolvedKeys?: readonly string[] | undefined;
  name: string;
  origin: "app" | "user" | "project" | "plugin" | "host";
  /** 定义该条目的配置文件所在目录；相对 cwd 按 workspaceRoot 解析 */
  dir?: string | undefined;
  /** 仅插件 MCP 服务器设置：所属插件 id（ADR-0101） */
  pluginId?: string | undefined;
  /** 仅插件 MCP 服务器设置：按需启动工具缓存键 */
  pluginCache?: PluginMcpCacheKey | undefined;
}

/** MCP Apps 页面工具元数据（ADR-0101 第 2、3 节） */
export interface McpAppToolMeta {
  name: string;
  readOnly: boolean;
  visibility: readonly ("model" | "app")[];
  resourceUri?: string | undefined;
  surface?: string | undefined;
}

/** MCP Apps 页面资源读取结果（ADR-0101 第 2 节） */
export interface McpAppResourceResult {
  uri: string;
  mimeType: "text/html;profile=mcp-app";
  html: string;
  bytes: number;
}

/** MCP Apps 页面调用工具返回的原始 CallToolResult（ADR-0101 第 3 节） */
export interface McpAppToolCallResult {
  content: unknown[];
  structuredContent?: Record<string, unknown> | undefined;
  isError?: boolean | undefined;
}

/** 会话内服务器状态（mcp.md 第 5 节；status() 返回值） */
export interface McpServerStatus {
  name: string;
  state: McpServerPayload["state"];
  toolCount: number;
  /** failed / crashed 的人读原因 */
  error?: string | undefined;
  /**
   * 惰性重连计数。stdio：会话内已发生的重连次数（达到上限后不再尝试）；
   * HTTP：连续重连失败次数（成功即清零，不设上限，失败后进入冷却）。
   */
  restarts: number;
  /** 无需用户操作，Runtime 后续仍会自行重连：HTTP 恒为 true；stdio 须保留工具且未达重连上限。 */
  autoRetry?: boolean | undefined;
  /** HTTP 重连剩余冷却时间；仅查询时计算，不写入可用性环境说明。 */
  retryAfterMs?: number | undefined;
}

/** open() 的运行环境：由 index.ts（Runtime 装配处）构造 */
export interface McpOpenScope {
  oauthCredentials?: CredentialStore | undefined;
  servers: readonly McpServerConfig[];
  cwd: string;
  workspaceRoot: string;
  sessionId: string;
  /** 会话当前的标题；还没有标题时为 undefined */
  sessionTitle?: (() => string | undefined) | undefined;
  platform: Platform;
  /** 插件 MCP 工具缓存目录：<NOCTURNE_HOME>/plugins/cache/mcp-tools（ADR-0100） */
  pluginMcpCacheDir?: string | undefined;
  credentials?:
    | { get(id: string, options?: { fresh?: boolean | undefined }): Promise<string | undefined> }
    | undefined;
  /** 仅对应 origin === "host" 服务器的会话级内存凭据（ADR-0120 §3）；与用户凭据库隔离 */
  hostCredentials?: { get(id: string): Promise<string | undefined> } | undefined;
  /** 为 true 时，宿主服务器同名冲突（不区分大小写）立即报错而非静默跳过 */
  strictHostMcp?: boolean | undefined;
  /** 发出 mcp.server 临时事件 */
  emitServer(payload: McpServerPayload): void;
  /** 发出 runtime.warning 临时事件 */
  warn(code: string, message: string): void;
  diagnostics?: Diagnostics | undefined;
}

/** Turn 边界应用暂存的工具集变化（mcp.md 第 5 节 list_changed / 重连暂存） */
export interface McpToolDiff {
  add: ToolDefinition[];
  remove: string[];
}

/**
 * 会话级 MCP 连接集合。tools() 返回当前生效的包装工具；
 * list_changed 与惰性重连刷新的工具集先暂存，applyPendingTools()
 * 在 Turn 边界由 Runtime 调用并应用到会话注册表。
 */
/** Turn 边界准备时可带的输入性质，供需要按新输入恢复状态的来源使用。 */
export interface McpPrepareOptions {
  /** 本轮来自用户或定时任务的新输入（不是后台结果自动唤起）；缺省按新输入处理。 */
  renewBrowser?: boolean | undefined;
}

export interface McpSession {
  reconnectOAuth?(key: string): Promise<void>;
  /** 等待初始启动结束；中止只停止等待，不取消后台连接。 */
  startup(signal?: AbortSignal): Promise<void>;
  /** 仅等待 origin === "host" 服务器的初始启动结束（ADR-0120 §3）。 */
  startupHost?(signal?: AbortSignal): Promise<void>;
  /** 仅等待向外部会话提供工具的运行时来源，沿用初始启动和 HTTP 恢复预算。 */
  prepareExternalTurn?(signal: AbortSignal, options?: McpPrepareOptions): Promise<void>;
  /**
   * 边界准备（可选）：Runtime 在每个主 Turn 开始，以及用户插话写入后、下一次
   * 模型请求前，于 `applyPendingTools()` 之前调用。用于对失败且已过冷却的
   * HTTP 服务器发起一次恢复尝试。实现最多等待 3 秒，超时后转入后台；工具集
   * 仍只在 `applyPendingTools()` 时切换。工具集合与模式都没变时，随后请求的
   * `specs()` 保持逐字节稳定（ADR-0086）。空闲 `reconcile` 不调用它。
   * 未实现时行为与本钩子不存在时一致。
   */
  prepareTurn?(signal?: AbortSignal, options?: McpPrepareOptions): Promise<void>;
  /**
   * 一轮进行中收到用户的新输入、但不经过边界准备时调用：只恢复用户取消过的浏览器操作。
   * 同步完成，不重连、不改工具、不抛错。
   */
  renewBrowser?(): void;
  /** 仅按需模式：复用 HTTP 恢复策略，最多等 3 秒；返回恢复工具供私有池更新，不消费边界暂存。 */
  recoverTools?(server?: string, signal?: AbortSignal): Promise<McpToolDiff>;
  finishTurn?(sessionId: string): Promise<void>;
  reconcile(servers: readonly McpServerConfig[]): Promise<void>;
  tools(): readonly ToolDefinition[];
  status(): McpServerStatus[];
  applyPendingTools(): McpToolDiff;
  /** 查询指定插件服务器已发现/缓存的工具元数据（含仅 app 可见工具，ADR-0101） */
  listServerTools?(serverId: string): readonly McpAppToolMeta[] | undefined;
  /** 按远端工具名查询指定插件服务器的工具元数据（ADR-0101） */
  getAppToolMeta?(serverId: string, toolName: string): McpAppToolMeta | undefined;
  /** 确保插件服务器已连接就绪并完成 tools/list（按需拉起 standby 服务器） */
  ensurePluginServerReady?(serverId: string, signal?: AbortSignal): Promise<void>;
  /** 经 resources/read 读取插件服务器的 ui:// 页面资源（ADR-0101 第 2 节） */
  readAppResource?(
    serverId: string,
    uri: string,
    signal?: AbortSignal,
  ): Promise<McpAppResourceResult>;
  /** 直接向插件服务器发起 tools/call，返回原始 CallToolResult（调用方须先经权限层判定） */
  callAppTool?(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpAppToolCallResult>;
  close(): Promise<void>;
}

/**
 * RuntimeOptions.mcp 注入点（modules.md：Core 不依赖 mcp 模块）：
 * packages/mcp 提供实现，CLI/TUI 装配时传入。
 */
export interface McpConnector {
  builtinClients?: readonly BuiltinPluginClient[] | undefined;
  startLogin?(
    cfg: McpServerConfig,
    store: CredentialStore,
    workspace: string,
  ): Promise<LoginSession>;
  logout?(cfg: McpServerConfig, store: CredentialStore, workspace: string): Promise<void>;
  invalidateOAuth?(keyOrPrefix: string): void;
  oauthStatus?(
    cfg: McpServerConfig,
    store: CredentialStore,
    workspace: string,
  ): Promise<{ loggedIn: boolean; needsLogin: boolean }>;
  probe(scope: McpOpenScope): Promise<McpProbeResult>;
  open(scope: McpOpenScope): Promise<McpSession>;
  /** 读取插件 MCP 工具缓存中的工具元数据（供 describePlugins 校验 open.tool） */
  readPluginCachedTools?(
    platform: Platform,
    cacheDir: string,
    serverId: string,
    cacheKey: PluginMcpCacheKey,
  ): Promise<readonly McpAppToolMeta[] | undefined>;
}

export interface OpenArtifactSessionAccess {
  sessionId: string;
  workspace: string;
  title?: string | undefined;
  role: "main" | "subagent" | "read-only";
  may: {
    create: boolean;
    modify: boolean;
    remove: boolean;
    reply: boolean;
  };
}

export interface OpenArtifactWakeDelivery {
  sessionId: string | null;
  workspace: string | null;
  artifactUrl: string;
  artifactId: string;
  title: string;
  text: string;
  reason: "comment" | "request" | "task" | (string & {});
  fromKind: "owner" | "collaborator" | "system" | (string & {});
  fromName?: string | undefined;
  summary: string;
  threads?: OpenArtifactWakeThread[] | undefined;
  dedupeKey: string;
}

export interface OpenArtifactWakeResult {
  status: "delivered" | "resumed" | "queued" | "drafted" | "failed";
  session?: string | undefined;
}

/**
 * RuntimeOptions.openArtifact 注入点（ADR-0125）：
 * Core 不依赖 @openartifactsai/harness-kit；packages/open-artifact 提供实现，由 CLI/桌面后台装配。
 */
export interface OpenArtifactConnector {
  choices?: {
    read(input: ArtifactChoicesInput): Promise<ArtifactChoices>;
    readItem(
      input: ArtifactChoiceItemInput,
    ): Promise<{ data: Uint8Array; mimeType: string; bytes: number }>;
    submit(input: SubmitArtifactChoicesInput): Promise<ArtifactChoices>;
  };
  tools(scope: { mainSession: boolean }): ToolDefinition[];
  bindRuntime?(handlers: {
    choiceOwner?(
      sessionId: string,
      key: string,
    ): Promise<{ canSubmit: boolean; received: boolean }>;
    onWake: (wake: OpenArtifactWakeDelivery) => Promise<OpenArtifactWakeResult>;
    /** 已知标题，用于重连时比较完整作品列表。 */
    artifactTitles?(): ReadonlyMap<string, { title: string; at: number }>;
    /** 作品更新时间仅用于本地标题排序，不写入宿主事件。 */
    onHostEvent: (event: OpenArtifactHostEvent, updatedAt?: string) => void;
  }): void;
  syncSession(access: OpenArtifactSessionAccess, options?: { ensure?: boolean }): Promise<void>;
  setSessionStatus(sessionId: string, workspace: string, status: "running" | "idle"): Promise<void>;
  renameSession(sessionId: string, workspace: string, title: string): Promise<void>;
  detachSession(sessionId: string, workspace: string): Promise<void>;
  notifyFilesWritten(
    paths: readonly string[],
    caller: { sessionId: string; workspace: string },
  ): Promise<void>;
  readSelectionContext(
    url: string,
    caller: { sessionId: string; workspace: string },
  ): Promise<string | undefined>;
  openView(
    url: string,
    options?: { theme?: OpenArtifactTheme | undefined },
  ): Promise<OpenArtifactViewTicket>;
  resolveLocalUrl(url: string): Promise<{
    url: string;
    viewUrl: string;
    title?: string | undefined;
    type?: string | undefined;
  }>;
  getEmbedOrigins(): Promise<string[]>;
  sites?(input: OpenArtifactSitesRequest): Promise<OpenArtifactSitesResult>;
  setTheme(theme: OpenArtifactTheme): Promise<void>;
  closeView(view: string): void;
  close(): Promise<void> | void;
}

/** Agent Loop 提供给 Executor 的运行环境；工具看不到它 */
export interface ExecutionScope extends ToolScope {
  /** 外部会话转发 MCP 时单独生成工具上下文编号，ACP 编号仅用于关联事件。 */
  contextCallId?: string;
  checkpoint?: ExecutionEnvironment["checkpoint"];
  /** 写文件类工具成功完成后的统一通知（按 edit 主体提取真实路径，不按工具名分支） */
  onFilesWritten?: ExecutionEnvironment["onFilesWritten"];
  sessionId: string;
  turnId: string;
  /** Turn 级中断信号 */
  signal: AbortSignal;
  platform: Platform;
  gate: PermissionGate;
  readState: ReadStateStore;
  events: ToolEventSink;
  /** 超预算输出落盘根目录：<sessionsDir>/attachments（tools.md 第 4 节） */
  attachmentsDir?: string | undefined;
  /** 会话级图片附件存储（ADR-0023）；缺省时附件保存按失败降级并注明 */
  attachments?: AttachmentStore | undefined;
  /** 会话级 Hook 执行器；缺省时执行管线与未启用一致（hooks.md 第 8 节） */
  hooks?: HookRunner | undefined;
  /** 诊断通道；缺省为 no-op（observability.md） */
  diagnostics?: Diagnostics | undefined;
  /** shell 子进程环境中要剥离的变量名（凭据变量；provider-setup.md 第 4 节） */
  shellEnvStrip?: readonly string[] | undefined;
  /** 提问通道（ADR-0032）：缺省时声明 needsUser 的工具按 not_interactive 结算 */
  askUser?: QuestionBroker | undefined;
  /** 定时任务读写（ADR-0064）：缺省时声明 mutatesSchedule 的工具按 schedule_unavailable 结算 */
  schedule?: ScheduleAccess | undefined;
  /** 读取当前会话持久化笔记（ADR-0095） */
  notes?: (() => readonly NoteItem[]) | undefined;
  history?: HistoryAccess | undefined;
  /** 读取当前会话有效历史中的页面列表（ADR-0109） */
  pages?: (() => readonly SessionPage[]) | undefined;
  /** 访问当前项目的面板页面库（ADR-0114 §5）；仅主会话注入 */
  projectPages?: ProjectPagesAccess | undefined;
  /** 等待用户权限确认期间暂停外层显式超时计时（支持嵌套计数）；返回成对恢复函数 */
  pauseTimeouts?: (() => () => void) | undefined;
  /**
   * 当前会话模型的编辑工具能力（ADR-0035 §5）：Agent Loop 每次调用
   * 按当时模型取值，模型切换后下一次调用即生效；缺省不筛选。
   */
  editTool?: EditToolKind | undefined;
  /**
   * Code Mode 嵌套调用所属 `execute` 的 callId（ADR-0137 §6）：执行器把它写进
   * tool.started / tool.completed / permission.requested；缺省为模型直接发起的调用。
   */
  parentCallId?: string | undefined;
}

/**
 * 当前生效 shell 的延迟解析（ADR-0022）：每次工具调用组装 scope 时
 * 求值，运行中经 /shell 切换从下一次调用起生效，不在 Turn 开始快照。
 */
export interface ShellProvider {
  current(): ShellResolution;
}

/**
 * 会话级执行环境：Agent Loop 只持有本类型（tools 的公开类型），
 * 不直接接触 Platform——平台能力经 ExecutionScope 进入工具。
 */
export interface ExecutionEnvironment {
  assistantOrigin?: (() => NonNullable<AssistantInput["origin"]>) | undefined;
  currentDirectory?: (() => { cwd: string; workspaceRoot: string }) | undefined;
  /** ADR-0041: root-session recorder; executors supply resolved subjects. */
  checkpoint?:
    | ((
        phase: "before" | "after",
        callId: string,
        subjects: readonly PermissionSubject[],
        sessionId: string,
      ) => Promise<void>)
    | undefined;
  /** 写文件类工具成功完成后的统一通知（按 edit 主体提取真实路径，供 Open Artifact agent.wrote 使用） */
  onFilesWritten?:
    | ((paths: readonly string[], sessionId: string, cwd: string) => Promise<void> | void)
    | undefined;
  platform: Platform;
  gate: PermissionGate;
  readState: ReadStateStore;
  /** 超预算输出落盘根目录；缺省时不落盘（只截断） */
  attachmentsDir?: string | undefined;
  /** 会话级图片附件存储（ADR-0023）；缺省时结果附件按保存失败降级 */
  attachments?: AttachmentStore | undefined;
  hooks?: HookRunner | undefined;
  diagnostics?: Diagnostics | undefined;
  /** shell 子进程环境中要剥离的变量名（凭据变量；provider-setup.md 第 4 节） */
  shellEnvStrip?: readonly string[] | undefined;
  /** 生效 shell 的延迟解析（ADR-0022）；缺省时工具按平台默认 shell 执行 */
  shell?: ShellProvider | undefined;
  /** 提问通道（ADR-0032）：缺省时声明 needsUser 的工具按 not_interactive 结算 */
  askUser?: QuestionBroker | undefined;
  /** 定时任务读写（ADR-0064）；缺省时 schedule 工具按 schedule_unavailable 结算 */
  schedule?: ScheduleAccess | undefined;
  /** 读取当前会话持久化笔记（ADR-0095） */
  notes?: (() => readonly NoteItem[]) | undefined;
  history?: HistoryAccess | undefined;
  /** 读取当前会话有效历史中的页面列表（ADR-0109） */
  pages?: (() => readonly SessionPage[]) | undefined;
  sessions?: SessionToolsAccess | undefined;
  /** 访问当前项目的面板页面库（ADR-0114 §5）；仅主会话注入 */
  projectPages?: ProjectPagesAccess | undefined;
  /** 等待用户权限确认期间暂停外层显式超时计时（支持嵌套计数）；返回成对恢复函数 */
  pauseTimeouts?: (() => () => void) | undefined;
}
export interface TurnCallScope {
  cwd: string;
  workspaceRoot: string;
  sessionId: string;
  turnId: string;
  signal: AbortSignal;
  events: ToolEventSink;
  /** 当前模型的编辑工具能力（ADR-0035 §5）；缺省不筛选 */
  editTool?: EditToolKind | undefined;
}

export type ToolExecutionStatus = "ok" | "error" | "denied" | "cancelled";

export interface ToolExecution {
  status: ToolExecutionStatus;
  result: ToolResult;
  /** Resolved permission subjects of a successfully completed call. */
  approvedSubjects?: readonly PermissionSubject[] | undefined;
  /** 用户选择了"拒绝并停止" */
  stopTurn: boolean;
  /** 已进入工具实现。中断发生在校验、等待权限等阶段时省略。 */
  started?: true;
  /** 代理解析出的目标。input 保留调用参数，不引入校验默认值或 Hook 改写。 */
  target?: { name: string; input: unknown; mutates: boolean };
  /** 结果预算截断之前的完整模型可见文本（ADR-0137：交给代码的 content） */
  fullModelContent?: string | undefined;
  /** tool.completed 记录的图片附件引用（ADR-0137：并入所属 execute 的结果） */
  attachments?: ImageAttachment[] | undefined;
}

// ── Code Mode 装配点（ADR-0137）──────────────────────────

/** 嵌套调用交给代码的结果：`status` 即 tool.completed.status */
export interface CodeToolCallResult {
  status: ToolCallStatus;
  content: string;
  output?: unknown;
  error?: { code: string };
  attachments?: ImageAttachment[] | undefined;
}

/**
 * 嵌套调用的执行能力（ADR-0137 §4）。与 SubagentLauncher 同一注入手法：
 * execute 工具只持有接口，实现由 Runtime 装配——用会话执行环境为本次 execute
 * 调用组装 ExecutionScope（带 parentCallId），再交给 ToolExecutor.execute 走完整管线。
 * tools 不依赖 session；拒绝、校验失败、超时都以 status 返回，不抛异常。
 */
export interface CodeToolInvoker {
  invoke(
    call: { callId: string; name: string; input: unknown },
    ctx: ToolContext,
  ): Promise<CodeToolCallResult & Pick<ToolExecution, "started" | "target">>;
}

export interface ToolExecutor {
  /** 运行执行管线，保证发出恰好一个 tool.completed（tools.md 第 3 节） */
  execute(call: ToolCallRef, scope: ExecutionScope): Promise<ToolExecution>;
}

// ── Subagent 装配点（subagent.md 第 3 节）─────────────────

/**
 * 启动子会话的请求（subagent.md 第 1、3 节）。`preset`/`tools` 互斥，
 * 具体工具集由 launcher 在可选池上解析（explore 按 traits 筛选需要池
 * 的可见性）；task 工具只做输入预检与结果映射。
 */
export interface SubagentRequest {
  model?: string | undefined;
  effort?: ReasoningEffort | undefined;
  isolation?: "none" | "worktree" | undefined;
  background?: boolean | undefined;
  profile?: string | undefined;
  reason?: string | undefined;
  /** 交给子代理的完整任务描述（子会话看不到父会话历史，必须自包含） */
  task: string;
  /** 工具集预设：general（可选池全部）/ explore（只读工具）；缺省 general */
  preset?: "general" | "explore" | undefined;
  /** 显式工具名白名单（与 preset 互斥）；未知名 → invalid_input */
  tools?: readonly string[] | undefined;
  /** 结构化结果 schema；缺省时 finish 提交字符串结果 */
  outputSchema?: JsonSchema | undefined;
  /** 本次调用的超时上限（毫秒）；缺省由 launcher 的默认值接管 */
  timeoutMs?: number | undefined;
}

/** task 工具结果的 output 形状（subagent.md 第 1 节） */
export interface SubagentStats {
  reasoningEffort?: ReasoningEffort | undefined;
  model: string;
  childSessionId: string;
  childLogPath: string;
  turns: number;
  steps: number;
  usage?: Usage | undefined;
  /** outputSchema 生效时子代理提交的结构化结果原文 */
  structured?: unknown;
}

export interface BackgroundSubagentStarted {
  reasoningEffort?: ReasoningEffort | undefined;
  childSessionId: string;
  childLogPath: string;
  model: string;
  background: true;
}

export type SubagentOutcome =
  | { status: "ok"; resultText: string; stats: SubagentStats | BackgroundSubagentStarted }
  | {
      status: "error";
      error: { code: string; message: string };
      /** 子会话最后的文本尾部（subagent_no_result 时供父模型利用） */
      tailText?: string | undefined;
      stats?: SubagentStats | undefined;
    };

/**
 * 子会话启动器接口（subagent.md 第 3 节）。与 HookRunner 同一注入手法：
 * tools 只持有接口，实现在 agent（createSubagentLauncher），由 core/index
 * 装配注入——tools 不 import agent，无循环依赖。
 * launch 只受 ctx.signal 约束返回；取消/超时由执行器统一结算。
 */
export interface SubagentLauncher {
  /** 纯输入解析；由会话注册表提供精确模型匹配与可选项，不做权限判定。 */
  resolveModel?(ref: string): { model: string } | { error: string };
  launch(request: SubagentRequest, ctx: ToolContext): Promise<SubagentOutcome>;
}

/** ACP 外部 agent 的注入契约；Core 不依赖协议 SDK。 */
export interface ExternalAgentInfo {
  name: string;
  description?: string | undefined;
}

export interface ExternalAgentPermissionDecision {
  decision: "allow" | "deny";
  source: string;
}

export interface ExternalAgentRequest {
  agent: string;
  task: string;
  timeoutMs?: number | undefined;
  cwd: string;
  transcriptPath: string;
  /**
   * 续派目标 worker（ADR-0127 第五阶段）。
   * 提供时尝试复用已有 worker 的 ACP 会话（进程存活则复用；宿主重启后
   * 若 provider 声明 loadSession 则重启进程并恢复同一外部会话）；
   * 缺省时创建一次性调用，但若 agent 支持会话恢复仍登记一个新 worker
   * 并把 id 放进 `output.workerId` 供后续续派。
   */
  workerId?: string | undefined;
  /**
   * 本次任务显式限定的宿主注入 MCP 服务器（ADR-0127 第五阶段）。
   * 只在调用方明确传入时生效，缺省时沿用既有空注入（无宿主 MCP）。
   */
  sessionMcpServers?: readonly McpServerConfig[] | undefined;
  requestPermission(subjects: SubjectRequest[]): Promise<ExternalAgentPermissionDecision>;
}

export interface ExternalAgentOutput {
  agent: string;
  agentVersion?: string | undefined;
  transcriptPath: string;
  transcriptError?: true;
  stopReason: string;
  permissionDecisions: { allowed: number; denied: number };
  /** 本次调用关联的稳定 worker ID（ADR-0127 第五阶段）；一次性旧语义调用缺省 */
  workerId?: string | undefined;
  /** 外部 ACP 会话 ID（session/new 返回或 session/load 恢复） */
  externalSessionId?: string | undefined;
  /** true 表示本次是 session/load 恢复后继续；false/缺省表示新建 */
  resumed?: boolean | undefined;
  /** 恢复失败/不可恢复时的原因说明（不可恢复时仍为 error 结果） */
  resumeFailure?: string | undefined;
}

export type ExternalAgentOutcome = ToolResult<ExternalAgentOutput>;

export interface ExternalSessionMcpServerSpec {
  name: string;
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}

export interface ExternalSessionPermissionRequest {
  toolCallId: string;
  name?: string | undefined;
  title?: string | undefined;
  kind?: string | undefined;
  paths?: string[] | undefined;
  rawInput?: unknown;
  options: readonly ExternalPermissionOption[];
}

export type ExternalSessionPermissionOutcome =
  { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

export interface ExternalSessionElicitation {
  mode: string;
  message: string;
  inSession: boolean;
  toolCallId?: string | undefined;
  requestedSchema?: unknown;
}

export type ExternalSessionElicitationReply =
  | { action: "accept"; content: Record<string, string | string[] | number | boolean> }
  | { action: "decline" | "cancel" };

export type ExternalSessionPromptBlock =
  { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface ExternalSessionPromptResult {
  stopReason: string;
  usage?: Usage | undefined;
  rawUsage?: Record<string, unknown> | undefined;
}

export interface ExternalSessionOpenOptions {
  config: ExternalAgentConfig;
  /** 额外启动参数（如 bypass 预设参数，来自配方 presetMap） */
  extraArgs?: readonly string[] | undefined;
  cwd: string;
  mcpServers: readonly ExternalSessionMcpServerSpec[];
  /** 存在时接回已有外部会话；缺省时走 session/new */
  resumeSessionId?: string | undefined;
  /** 仅支持 session/load 的适配器使用它恢复，并跳过对方回放的历史。 */
  restore?: "load" | undefined;
  /**
   * session/resume 接不回时改用 agent 声明的 session/load，回放的更新不交给 onUpdate
   * （ADR-0138 2026-12-22 修订 §1：分叉出的会话）。
   */
  loadFallback?: boolean | undefined;
  /** 建立或恢复成功后按序同步的 ACP configOptions */
  initialConfigOptions?: readonly { configId: string; value: string }[] | undefined;
  /** 客户端名称与版本号（ADR-0138 §8.5：如实报告 Nocturne） */
  clientInfo: { name: string; version: string };
  /** 外部 agent 推送原始 session/update 时的回调（已保留完整载荷） */
  onUpdate(update: Record<string, unknown>): Promise<void> | void;
  /** 外部 agent 发来 session/request_permission 时的回调（交由 Core 权限层处理） */
  onPermissionRequest(
    request: ExternalSessionPermissionRequest,
  ): Promise<ExternalSessionPermissionOutcome>;
  /** Called after a permission or elicitation response has been written to the connection. */
  onInteractionSettled?(): void;
  onElicitation?(request: ExternalSessionElicitation): Promise<ExternalSessionElicitationReply>;
  /** 外部 agent 进程意外退出时回调 */
  onExit?(info: { code: number | null; signal: string | null }): void;
}

export interface ExternalSessionPromptTurn {
  prompt(blocks: readonly ExternalSessionPromptBlock[]): Promise<ExternalSessionPromptResult>;
  steer(blocks: readonly ExternalSessionPromptBlock[]): Promise<ExternalSessionPromptResult>;
  close(): void;
}

export interface ExternalAgentSessionHandle {
  readonly externalSessionId: string;
  readonly agentInfo?: { name: string; version: string; title?: string | undefined } | undefined;
  readonly configOptions: ExternalAgentProbeResult["configOptions"];
  readonly alive: boolean;
  readonly waitingForReply?: boolean;
  /** initialize 声明了 sessionCapabilities.fork */
  readonly canFork?: boolean;
  /**
   * 在本进程上 `session/fork` 当前会话，并立即 `session/close` 分叉出的会话，返回它的 id
   * （ADR-0138 2026-12-22 修订 §1）。
   */
  fork?(mcpServers: readonly ExternalSessionMcpServerSpec[]): Promise<string>;

  beginPromptTurn?(signal: AbortSignal): ExternalSessionPromptTurn;
  prompt(
    blocks: readonly ExternalSessionPromptBlock[],
    signal: AbortSignal,
  ): Promise<ExternalSessionPromptResult>;
  setConfigOption(
    configId: string,
    value: string,
  ): Promise<ExternalAgentProbeResult["configOptions"]>;
  cancel(): Promise<void>;
  close(closeSession?: boolean): Promise<void>;
}

export interface ExternalAgentConnector {
  run(
    config: ExternalAgentConfig,
    request: ExternalAgentRequest,
    ctx: ToolContext,
  ): Promise<ExternalAgentOutcome>;
  probe(
    config: ExternalAgentConfig,
    input: { nocturneHome: string; timeoutMs?: number | undefined; signal?: AbortSignal },
  ): Promise<ExternalAgentProbeResult>;
  /** 启动并持有单个外部 agent 会话进程（ADR-0138 §2） */
  openSession?(options: ExternalSessionOpenOptions): Promise<ExternalAgentSessionHandle>;
  readSessionQuota?(
    config: ExternalAgentConfig,
    spec: ExternalSessionQuotaSpec,
    signal: AbortSignal,
  ): Promise<ExternalSessionQuota | null>;
}
