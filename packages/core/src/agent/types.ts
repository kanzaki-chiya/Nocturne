/**
 * Agent Loop 的依赖与配置（agent-loop.md）。
 * Agent 是 Core 内唯一的编排者：不感知工具名、Provider 名、权限规则与 UI。
 */
import type { EnvironmentInfo, InstructionSet } from "../context/index.js";
import type {
  LoopGuardConfig,
  MemoryContextSnapshot,
  PreparedInput,
  ResolvedGitConfig,
  SkillInvocation,
} from "../protocol/index.js";
import type { ResolvedModel } from "../provider/index.js";
import type { Session, SessionState } from "../session/index.js";
import type { ExecutionEnvironment, ToolExecutor, ToolRegistry } from "../tools/index.js";

export interface TurnConfig {
  /**
   * 单 Turn 步数上限（agent-loop.md 3.8）：仅显式设置时生效；
   * undefined 即不限制，主对话默认如此（子会话有独立上限，subagent.md）
   */
  maxSteps?: number | undefined;
  /** Provider 重试次数上限（3.5，默认 10） */
  retryLimit: number;
  /** 重试退避基数（ms，默认 1000），指数退避并受 retryMaxDelayMs 封顶 */
  retryBaseDelayMs: number;
  /** 单次退避等待上限（ms，默认 10_000），retryAfterMs 同样受此上限约束 */
  retryMaxDelayMs: number;
  /** 请求发出后等待首个流式事件的上限（ms） */
  firstEventTimeoutMs: number;
  /** 两个流式事件之间的上限（ms） */
  idleTimeoutMs: number;
  /**
   * 重复调用保护（ADR-0063）：false 关闭；缺省 DEFAULT_LOOP_GUARD。
   * 只影响本 Turn 的停止判定与 Builder 的说明重建，不写事件。
   */
  loopGuard?: LoopGuardConfig | false | undefined;
}

export const DEFAULT_TURN_CONFIG: TurnConfig = {
  retryLimit: 10,
  retryBaseDelayMs: 1_000,
  retryMaxDelayMs: 10_000,
  firstEventTimeoutMs: 30_000,
  idleTimeoutMs: 300_000,
};

/** id 工厂：生产环境用随机 id；测试可注入确定性序列 */
export type IdFactory = (kind: "turn" | "message" | "call") => string;

export interface TurnDeps {
  /** Runtime 延后发布 idle，直到会话级收尾完成并释放提交锁；缺省由 Turn 发布。 */
  deferIdle?: ((turnId: string) => void) | undefined;
  /** Turn 开始后、首个请求前的工具边界准备；子会话和压缩不使用。 */
  prepareTools?: ((signal: AbortSignal) => Promise<void>) | undefined;
  /**
   * ADR-0070 §2：安全点取走待发插话。调用即同步从队列移除并发布快照，
   * 返回已准备好的内容；Agent Loop 随后按顺序写 `message.user(steer)`。
   * 缺省（子会话等）即没有插话。
   */
  takeSteers?: (() => readonly PreparedInput[]) | undefined;
  /**
   * 插话写入后、下一次模型请求前（ADR-0086）。只在 `takeSteers` 确实写出插话
   * 之后调用；`continueTurn` 不经过这里。Agent Loop 不区分插话来源，也不认识
   * MCP。缺省则写完插话直接进入下一次请求。
   */
  afterSteers?: ((signal: AbortSignal) => Promise<void>) | undefined;
  /**
   * agent-loop.md §3.10：只在安全点 2（模型 stop、无工具调用、无待消费插话、
   * 本来要 done）调用。返回内容时按插话写入 `message.user(steer)` 并继续下一个
   * Step；返回 undefined 照常 done。Agent Loop 不知道它来自哪个模块。
   */
  continueTurn?: ((signal: AbortSignal) => Promise<PreparedInput | undefined>) | undefined;
  skills?: { text: string; truncated: boolean } | undefined;
  /** 长期记忆索引快照（ADR-0098）：会话打开与 L2 压缩后刷新；agent 不直接读盘 */
  memory?: (() => MemoryContextSnapshot | undefined) | undefined;
  /** 当前生效的 Git 偏好（从配置实时读取，不改写日志） */
  gitPreferences?: (() => ResolvedGitConfig | undefined) | undefined;
  refreshMemory?: (() => Promise<void>) | undefined;
  compactionThreshold?: string | number | undefined;
  compactionPruneLimit?: number | undefined;
  session: Session;
  model: ResolvedModel;
  visionModel?: (() => ResolvedModel | undefined) | undefined;
  tools: ToolRegistry;
  executor: ToolExecutor;
  /** 会话级执行环境（tools 的类型；Agent 不接触 Platform） */
  execEnv: ExecutionEnvironment;
  instructions: InstructionSet;
  /** Root of the inherited system instructions when a child has a different workspace. */
  instructionWorkspaceRoot?: string | undefined;
  environment: EnvironmentInfo;
  config: TurnConfig;
  /** Turn 级中断信号（客户端 interrupt → abort） */
  signal: AbortSignal;
  newId?: IdFactory | undefined;
  /**
   * 单调时钟（毫秒），用于 message.assistant.timing；缺省 performance.now。
   * 只做差值，不当墙钟用；测试注入假时钟。
   */
  now?: (() => number) | undefined;
  /**
   * Phase 6 注入点（agent-loop.md 3.9，subagent.md 第 9 节）；缺省时行为不变：
   * - basePrompt：覆盖基础系统提示段
   * - shouldFinish：每个工具调用结算后检查，返回 true 即 finish("done")
   * - toolChoice：进入本 Turn 每个 ModelRequest（强制调用指定工具）
   */
  basePrompt?: string | undefined;
  retainBasePromptInTranscript?: boolean | undefined;
  shouldFinish?: ((state: SessionState, turnId?: string) => boolean) | undefined;
  toolChoice?: { name: string } | undefined;
  /**
   * 本轮若由用户输入发起，提供 UserPromptSubmit 所需原文与技能调用参数（hooks.md）：
   * - index.ts 从 PreparedInput（不含 appended 快照块）传入；
   * - false 表示非用户输入（子会话 / runtime / 后台投递），跳过 UserPromptSubmit。
   */
  userPrompt?: { text: string; skill?: SkillInvocation | undefined } | false | undefined;
  /**
   * 写入本 Turn 所有 ModelRequest.sessionId 的会话标识（ADR-0031 §3）：
   * 缺省取 session.id；子代理填根会话 ID（沿 parent 链到顶），保证
   * 「一个对话一个 ID」。Agent Loop 不解释其内容，原样放进请求。
   */
  rootSessionId?: string | undefined;
}
