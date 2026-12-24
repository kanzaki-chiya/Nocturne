/**
 * Context Builder 的输入与输出（context.md 第 2 节）。
 * 纯数据、不做 I/O：指令文件与环境信息由调用方（agent / 会话装配层）预先读取传入。
 */
import type {
  DurableEvent,
  HistoryEntry,
  HookContextSnapshot,
  ImageAttachment,
  InstructionFile,
  LoopGuardConfig,
  MemoryContextSnapshot,
  NoteItem,
  ResolvedGitConfig,
  TodoItem,
  ToolSpec,
} from "../protocol/index.js";
import type { ModelInfo, ModelMessage, ModelRequest } from "../provider/index.js";

export type { InstructionFile } from "../protocol/index.js";

/** 项目指令集（context.md 第 3 节第 3 项） */
export interface InstructionSet {
  userOnly?: boolean;
  /** 用户级 <NOCTURNE_HOME>/AGENTS.md */
  user?: InstructionFile | undefined;
  /** 从 workspaceRoot 到 cwd 各级目录的 AGENTS.md，按层级顺序 */
  project: InstructionFile[];
}

/** 环境信息（会话级取值，不随 Step 刷新） */
export interface EnvironmentInfo {
  os: string;
  shell?: string | undefined;
  cwd: string;
  workspaceRoot: string;
  /** 会话创建日期（ISO），非当前时间 */
  sessionDate: string;
}

export interface BuildContextInput {
  memory?: MemoryContextSnapshot | undefined;
  skills?: { text: string; truncated: boolean } | undefined;
  /** SessionStart / SubagentStart Hook 注入的会话快照（context.md 第 3 节） */
  hookContext?: HookContextSnapshot | undefined;
  compactionThreshold?: string | number | undefined;
  compactionPruneLimit?: number | undefined;
  /** ADR-0067 §4：按需模式下未放进 tools 的 MCP 工具数，/context 据此注明 */
  omittedMcpTools?: number | undefined;
  /**
   * 重复调用保护（ADR-0063）：决定是否在投影里重建循环说明。
   * false 关闭；缺省 DEFAULT_LOOP_GUARD（与 Agent Loop 同一份签名实现）。
   */
  loopGuard?: LoopGuardConfig | false | undefined;
  /** 编排者提供本次请求窗口内已尝试级别（ADR-0065；摘要失败后本 Turn 保持 summaryAttempted）；强制路径不受预防阈值限制。 */
  compactionState?:
    | {
        pruneAttempted?: boolean;
        summaryAttempted?: boolean;
        force?: boolean;
        summaryOnly?: boolean;
      }
    | undefined;
  /** 折叠后的历史（SessionState.history 结构） */
  history: readonly HistoryEntry[];
  /** 当前会话清单，独立于可能被压缩的历史 */
  todos?: readonly TodoItem[] | undefined;
  /** 当前会话笔记，独立于可能被压缩的历史（ADR-0095） */
  notes?: readonly NoteItem[] | undefined;
  model: ModelInfo;
  /** 由 agent 从 ToolRegistry 取得后作为数据传入 */
  tools: ToolSpec[];
  instructions: InstructionSet;
  environment: EnvironmentInfo;
  /** 生效的 Git 偏好（未传时不注入，保持纯单测与旧行为一致） */
  gitPreferences?: ResolvedGitConfig | undefined;
  /** 本次 Turn 尚未持久化的即时消息（进行中 Step 的增量历史） */
  pendingMessages?: readonly ModelMessage[] | undefined;
  /**
   * 会话持久化事件（session.durableEvents()）；提供后用于计算
   * 闭合步骤边界，从而给出压缩计划（context.md 6.3/6.5）。
   * 缺省时 Builder 无法给出压缩计划。
   */
  events?: readonly DurableEvent[] | undefined;
  /**
   * 覆盖基础系统提示段（context.md 第 3 节第 1 项）；缺省为内置提示。
   */
  basePrompt?: string | undefined;
  /** 助理在摘要回退到文本转录时也保留基础提示。 */
  retainBasePromptInTranscript?: boolean | undefined;
  /**
   * 图片附件数据（ADR-0023）：sha256 → base64，由 Agent Loop 在构建前
   * 从 AttachmentStore 读入（Builder 不做 I/O）。
   * undefined = 估算模式（describeContext 等报告场景）：模型支持看图时
   * 按引用计数估算，不产生 images，也不计入 missingAttachments。
   */
  attachmentData?: ReadonlyMap<string, string> | undefined;
}

/** Builder 给出的压缩计划（context.md 6.2） */
export interface CompactionPlan {
  kind: "prune" | "summary";
  /** 闭合步骤边界的 seq（context.md 6.3） */
  throughSeq: number;
  /** kind="summary" 时已组装好的摘要请求；执行方直接交给 Provider */
  summaryRequest?: ModelRequest | undefined;
  /** 前缀请求失败后重建转录时使用，与预算计算一致。 */
  transcriptBasePrompt?: string | undefined;
}

/** 一项内容在上下文中的体量：字符数与按统一口径估算的 token */
export interface ContextSize {
  chars: number;
  estimatedTokens: number;
}

/**
 * history section 的对话历史细分（ADR-0046 第 5 节）。
 * 四项之和等于该 section 的 chars / estimatedTokens：
 * history 的总数即由这四项相加得出。图片附件不属任何一项——
 * 按每张固定 token 计入 report.images；其占位/描述文字随所在消息归类。
 */
export interface ContextHistoryBreakdown {
  /** 用户消息与以 user 角色注入的 note（含其中的文字附件说明） */
  user: ContextSize;
  /** 助手回答文字、回传的推理文本，以及这些块上的 providerData */
  assistant: ContextSize;
  /** 工具调用参数与工具结果（含 L1 修剪后的占位文本） */
  tool: ContextSize;
  /** L2 压缩摘要注入的内容（含最近文件提示） */
  summary: ContextSize;
}

/** ContextReport 中的一个部分（context.md 第 4 节"可解释"） */
export interface ContextSection {
  name:
    | "system"
    | "tools"
    | "instructions"
    | "memory"
    | "skills"
    | "hooks"
    | "environment"
    | "subdirInstructions"
    | "notes"
    | "todos"
    | "history";
  /** 来源说明（版本、文件路径、条目数） */
  source: string;
  chars: number;
  estimatedTokens: number;
  /** 仅 name === "history"：对话历史细分（ADR-0046 第 5 节） */
  breakdown?: ContextHistoryBreakdown | undefined;
  truncated?: boolean | undefined;
}

export interface ContextReport {
  sections: ContextSection[];
  totalChars: number;
  estimatedTokens: number;
  /** 本次请求可用输入预算（token） */
  budgetTokens: number;
  /**
   * ADR-0016：模型限额未声明时本地预算使用的兜底值标注
   * （/context 报告据此显示"哪些值是默认的"）
   */
  modelDefaults?:
    | {
        contextWindow?: boolean | undefined;
        maxOutputTokens?: boolean | undefined;
      }
    | undefined;
  /**
   * 本次请求以图片形式发出的附件（ADR-0023）：仅在 count > 0 时出现；
   * 本地估算为 count × 1600，已计入上方 estimatedTokens 总数（明细之和大于总量时随各项按比例缩放）。
   * 估算模式下同样给出（按将发送的引用数）。
   */
  images?: { count: number; estimatedTokens: number } | undefined;
  /**
   * 总量比各 section 与图片的本地估算之和多出的 token。
   * 仅在差额为正时出现；明细之和更大时省略，并将报告中的各项估算按比例缩小至与总量相等。
   * 压缩判定用 estimatedTokens，不用本字段。
   */
  unattributedTokens?: number | undefined;
}

export interface BuiltContext {
  request: ModelRequest;
  report: ContextReport;
  /** 当前请求超出可用预算 */
  overBudget: boolean;
  /**
   * 建议或必须执行的压缩（context.md 6.5）：估算超过阈值时给出。
   * 调用方执行后应重新构建。
   */
  compaction?: CompactionPlan | undefined;
  /**
   * 不压缩就无法发出请求（context.md 6.5）。
   * 调用方在无可行压缩计划时遇到它必须明确报错（6.6），
   * 不得静默截断历史。
   */
  mustCompact: boolean;
  /**
   * 引用了但未能取回字节的附件（ADR-0023）：Builder 不做诊断，
   * 由调用方（Agent Loop）记 context.attachment_missing。
   */
  missingAttachments?: ImageAttachment[] | undefined;
}
