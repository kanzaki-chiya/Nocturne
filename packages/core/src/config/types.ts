import type { SkillsConfig, GrantWorkspace, ProjectTrustDescription } from "../protocol/index.js";
import type { AppPermissionStore } from "./app-permissions.js";
import type { SitePermissionStore } from "./site-permissions.js";
/**
 * 配置层类型（config.md 第 1、2、6 节）。
 * 本模块只做加载、校验、合并、标注来源；规则的解释在 permission，
 * Provider 配置的解释在 provider（config 不依赖它们，字段形状按
 * RuntimeOptions.providerConfigs 的元素对齐，由 core/index 装配时分发）。
 */
import type {
  ExternalAgentConfig,
  ExternalAgentOverview,
  ExternalAgentSaveInput,
  ExternalAgentsDescription,
  ResolvedExternalAgentConfig,
  AnnotatedRule,
  EditToolKind,
  Grant,
  HookEntry,
  HookOrigin,
  HookPoint,
  HooksDescription,
  LoopGuardConfig,
  McpServerEntry,
  McpServerOverview,
  McpSaveInput,
  McpToolSearchMode,
  ModelProtocol,
  ModelRef,
  ModelPricing,
  PricingSource,
  ReasoningEffort,
  ReasoningEffortLevel,
  SubagentProfileConfig,
  PermissionPresetName,
  PermissionRule,
  ProviderAuth,
  CustomTheme,
  GoalCheckConfig,
  MemorySettings,
  GitConfig,
  GitMergeMethod,
  GitReviewView,
  ResolvedGitConfig,
  WorktreeConfig,
  ResolvedWorktreeConfig,
} from "../protocol/index.js";

export type { AnnotatedRule };
export type {
  CustomTheme,
  ExternalAgentConfig,
  ExternalAgentManagedMeta,
  ExternalAgentOverview,
  ExternalAgentPrepareInput,
  ExternalAgentPrepareResult,
  ExternalAgentPreparer,
  ExternalAgentProbeInput,
  ExternalAgentProbeResult,
  ExternalAgentRecipe,
  ExternalAgentSaveInput,
  ExternalAgentsDescription,
  ResolvedExternalAgentConfig,
  SubagentProfileConfig,
  SubagentProfileInfo,
  SubagentProfilesDescription,
} from "../protocol/index.js";
export { EXTERNAL_AGENT_RECIPES, externalAgentRecipe } from "../protocol/index.js";
export type { HookEntry, HookPoint, McpServerEntry };

export type ModelRole = "task" | "vision" | "smol";
export const MODEL_ROLES = ["task", "vision", "smol"] as const;

/** Provider 条目中模型能力的覆盖形状（对齐 provider 的 ModelOverride） */
export interface ModelOverrideShape {
  baseURL?: string | undefined;
  /** 装配派生，不接受文件直接声明。 */
  baseURLSource?: "user" | "models.dev" | "entry" | undefined;
  displayName?: string | undefined;
  contextWindow?: number | undefined;
  maxOutputTokens?: number | undefined;
  capabilities?:
    | {
        toolCalls?: boolean | undefined;
        parallelToolCalls?: boolean | undefined;
        reasoning?: "none" | "hidden" | "visible" | undefined;
        /** 逐模型可用思考档位声明（ADR-0018）；schema 校验只含合法档位 */
        reasoningEffort?: ReasoningEffortLevel[] | undefined;
        imageInput?: boolean | undefined;
        promptCache?: boolean | undefined;
        /** 编辑工具选择（ADR-0035 §5）：未声明时按内置默认表取值 */
        editTool?: EditToolKind | undefined;
        /** 是否允许 L1 上下文修剪（ADR-0066 修订）；缺省 true，false 时跳过 L1 修剪 */
        historyPrune?: boolean | undefined;
      }
    | undefined;
  /**
   * 上游声明的按量价格（USD / 每百万 token，provider-api.md 第 2 节）。
   * 只在上游或配置明确声明时存在；界面未声明时留空。
   */
  pricing?: ModelPricing | undefined;
  /** 由配置分层装配产生，不接受配置文件直接声明。 */
  pricingSource?: PricingSource | undefined;
  /**
   * 手写协议指定（ADR-0026 第 2 节，最高优先级）：声明后不再按
   * endpoints 推导或条目 type 回落。
   */
  protocol?: ModelProtocol | undefined;
  /**
   * 上游 supported_endpoints 的保存位（ADR-0026 第 2 节）；
   * 手写配置也可声明，数据层面与上游同位。
   */
  endpoints?: string[] | undefined;
}

/** userModels 中单个模型的用户编辑（ADR-0024 第 1 节；ADR-0035 起八个可编辑字段） */
export interface UserModelEntry {
  baseURL?: string | undefined;
  displayName?: string | undefined;
  contextWindow?: number | undefined;
  maxOutputTokens?: number | undefined;
  capabilities?:
    | {
        reasoning?: "none" | "hidden" | "visible" | undefined;
        imageInput?: boolean | undefined;
        /** 逐模型可用思考档位；空数组 = 明确无可用档位 */
        reasoningEffort?: ReasoningEffortLevel[] | undefined;
        /** 用户编辑的编辑工具选择（ADR-0035 §5） */
        editTool?: EditToolKind | undefined;
      }
    | undefined;
  /** 用户编辑的协议指定（ADR-0026 第 7 节）；高于 endpoints 推导、低于手写 */
  protocol?: ModelProtocol | undefined;
}

/**
 * 声明式 Provider 配置条目（config.md 第 2 节：
 * 形状即 RuntimeOptions.providerConfigs 的元素）。
 * 凭据值不允许出现——只允许 apiKeyEnv 指向环境变量名（v0.2 起可选，
 * 缺省时经凭据索引/系统后端解析，见 provider-setup.md 第 3 节）。
 */
export interface ProviderEntryConfig {
  id: string;
  /**
   * 显示名（U-07）：会话、模型菜单等处仍按 id 引用；仅列表/详情
   * 展示时优先用它。自定义服务商可编辑，缺省显示 id。
   */
  displayName?: string | undefined;
  /** 适配器类型；缺省 openai-compatible */
  type?: "openai-compatible" | "anthropic" | undefined;
  baseURL?: string | undefined;
  /** 环境变量名（不是凭据值）；可选——未声明时凭据经凭据索引/系统后端解析 */
  apiKeyEnv?: string | undefined;
  /** 鉴权方式；省略等同 apiKey，仅用户级声明生效（ADR-0042）。 */
  auth?: ProviderAuth | undefined;
  models?: Record<string, ModelOverrideShape> | undefined;
  allowUndeclaredModels?: boolean | undefined;
  providerOptions?: Record<string, unknown> | undefined;
  headers?: Record<string, string> | undefined;
  /**
   * 会话标识请求头名（ADR-0031 §3）：值为请求头名称（如
   * "x-opencode-session"）；请求带 sessionId 时写 `<sessionHeader>:
   * <sessionId>`，headers 里同名静态头优先；未声明不发送。
   */
  sessionHeader?: string | undefined;
  /** 请求模型 id 所在的请求头名（ADR-0042）。 */
  modelHeader?: string | undefined;
  /**
   * models.dev 服务商键（ADR-0031 §4）：如 "opencode-go"；声明后
   * models.dev 缓存/快照中该服务商的逐模型 npm 原文映射为 endpoints，
   * 以 models.dev 层身份参与逐字段合并（优先级低于上游）。未声明
   * 的条目不受影响。
   */
  modelsDevProvider?: string | undefined;
  /** 仅取价，不参与协议推断（ADR-0053）。 */
  modelsDevPricing?: string | undefined;
  /**
   * 思考参数格式由预设填写；budgets 覆盖 Anthropic 默认预算。
   * levels/source 仅为旧配置兼容读取，运行时忽略并在写回时清除。
   */
  thinking?:
    | {
        format?: "openai" | "openrouter" | undefined;
        levels?: ReasoningEffortLevel[] | undefined;
        source?: "user" | undefined;
        budgets?: Partial<Record<ReasoningEffortLevel, number>> | undefined;
      }
    | undefined;
  /**
   * 逐模型用户编辑（ADR-0024 第 1 节）：「编辑模型」/`/provider model` 写入，
   * 只在向导层 providers.json 有意义——合并时作为独立"用户编辑"层参与
   * 逐字段合并（高于上游、低于手写配置）。高层条目里的同名字段只作数据。
   */
  userModels?: Record<string, UserModelEntry> | undefined;
  /**
   * models 字段的来源标注（provider-setup.md 第 7 节）：向导 /
   * `/provider refresh` 写入上游列表时标记 "upstream" 并记录 fetchedAt。
   * 手写条目不携带这两个字段。
   */
  source?: "upstream" | undefined;
  /** ISO 8601 获取时间（仅 source="upstream"） */
  fetchedAt?: string | undefined;
}

/** Turn 参数覆盖（结构与 agent 的 TurnConfig 对齐，config 不依赖 agent） */
export interface TurnOverrides {
  maxSteps?: number | undefined;
  retryLimit?: number | undefined;
  retryBaseDelayMs?: number | undefined;
  retryMaxDelayMs?: number | undefined;
  firstEventTimeoutMs?: number | undefined;
  idleTimeoutMs?: number | undefined;
  /** 重复调用保护（ADR-0063）：false 关闭；缺省 { warnAt: 3, stopAt: 6 } */
  loopGuard?: LoopGuardConfig | false | undefined;
}

export type JevEndpoint = "opencode-zen" | "typesafe" | "custom";
export type GeminiDecisionEndpoint = "ai-studio" | "custom";
export type ReviewerCredential = { provider: string } | { env: string } | { stored: true };
export type GeminiDecisionCredential = { env: string } | { stored: true };
export interface GeminiDecisionModelConfig {
  source: "gemini";
  endpoint: GeminiDecisionEndpoint;
  baseURL?: string | undefined;
  model: string;
  credential: GeminiDecisionCredential;
}
export interface JevDecisionModelConfig {
  source: "jev";
  endpoint: JevEndpoint;
  baseURL?: string | undefined;
  model: string;
  credential: ReviewerCredential;
}
export type DecisionModelConfig = GeminiDecisionModelConfig | JevDecisionModelConfig;

export interface DecisionReviewerConfig {
  backend: "decision";
  minConfidence?: number | undefined;
}
export interface JevReviewerConfig {
  backend: "jev";
  endpoint: JevEndpoint;
  baseURL?: string | undefined;
  model: string;
  credential: ReviewerCredential;
  minConfidence?: number | undefined;
}
export type SecurityReviewerConfig =
  | { backend: "model"; model: ModelRef }
  | { backend: "off" }
  | DecisionReviewerConfig
  | JevReviewerConfig;

/** 用户追加的审查规则（ADR-0057）：两段自然语言原样拼进审查提示词，单段最多 1000 字 */
export interface ReviewerRulesConfig {
  /** 以下情况交人 */
  ask?: string | undefined;
  /** 以下情况放行 */
  allow?: string | undefined;
}

/** 通知偏好（ADR-0056）：settings.json 白名单段；与 config.json 共用 schema 逐字段合并 */
export interface NotificationsConfig {
  enabled?: boolean | undefined;
  events?:
    | {
        attention?: boolean | undefined;
        error?: boolean | undefined;
        done?: boolean | undefined;
      }
    | undefined;
  /** 完成提醒阈值（秒）：非负整数；缺省 60 */
  doneAfterSeconds?: number | undefined;
  sound?: boolean | undefined;
}

/** 各层配置字段共用的 schema（config.md 第 2 节）；程序从不改写 config.json */
export interface ConfigFile {
  skills?: SkillsConfig | undefined;
  mcpWarnings?: string[] | undefined;
  externalAgentWarnings?: string[] | undefined;
  subagentProfileWarnings?: string[] | undefined;
  /** 只接受用户级声明；重复 name 保留首条并警告。 */
  externalAgents?: ExternalAgentConfig[] | undefined;
  /** 子代理档位与插件子代理模型（ADR-0058、ADR-0105）：按名称逐条合并；不可信项目整段忽略 */
  subagents?:
    | {
        profiles?: Record<string, SubagentProfileConfig> | undefined;
        pluginModels?: Record<string, string> | undefined;
      }
    | undefined;
  compaction?:
    | {
        threshold?: string | number | undefined;
        pruneLimit?: number | undefined;
      }
    | undefined;
  notifications?: NotificationsConfig | undefined;
  git?: GitConfig | undefined;
  /** 工作树配置（仅用户级，项目配置忽略） */
  worktree?: WorktreeConfig | undefined;
  worktreeWarnings?: string[] | undefined;
  /** false 时只使用本地 models.dev 数据，不联网刷新 */
  modelsDev?: false | undefined;
  model?: string | undefined;
  modelRoles?: Partial<Record<ModelRole, string | undefined>> | undefined;
  /** 决策模型（ADR-0117）：Gemini Decisions 或 Jev；不可信项目忽略 */
  decisionModel?: DecisionModelConfig | undefined;
  /** 目标核对（ADR-0119）：off（缺省）/ decision / smol；不可信项目忽略 */
  goalCheck?: GoalCheckConfig | undefined;
  /** 会话默认思考档位（ADR-0018 第 4 节）：七档中性值之一 */
  reasoningEffort?: ReasoningEffort | undefined;
  /**
   * shell 选择（ADR-0022 第 2 节）：auto | pwsh | powershell | bash | cmd | sh。
   * 经通用配置链后写优先，保留 shell 声明边界（ADR-0034）；
   * 未声明时由平台自动选择。
   */
  shell?: string | undefined;
  /** 非标准安装位置的可执行文件；种类仍由 shell 决定（ADR-0022） */
  shellPath?: string | undefined;
  providers?: ProviderEntryConfig[] | undefined;
  permission?:
    | {
        reviewer?: SecurityReviewerConfig | undefined;
        reviewerRules?: ReviewerRulesConfig | undefined;
      }
    | undefined;
  permissions?:
    | {
        preset?: PermissionPresetName | undefined;
        rules?: PermissionRule[] | undefined;
      }
    | undefined;
  turn?: TurnOverrides | undefined;
  /** Hook 配置（hooks.md 第 2 节）：事件点 → 条目数组，层间追加 */
  hooks?: Partial<Record<HookPoint, HookEntry[]>> | undefined;
  /** MCP 配置（mcp.md 第 2 节 + ADR-0067 §4）：servers 按名字逐条合并，toolSearch 高层覆盖低层 */
  mcp?:
    | {
        servers?: Record<string, McpServerEntry> | undefined;
        toolSearch?: McpToolSearchMode | undefined;
      }
    | undefined;
}

/** 一层合并后的结果（config.md 第 1 节） */
export interface ResolvedConfig {
  modelRoles?: Partial<Record<ModelRole, string | undefined>> | undefined;
  /** 决策模型（ADR-0117）：高层覆盖低层；不可信项目忽略 */
  decisionModel?: DecisionModelConfig | undefined;
  /** 目标核对（ADR-0119）：高层覆盖低层；缺省按 off 处理；不可信项目忽略 */
  goalCheck?: GoalCheckConfig | undefined;
  /** 自定义档位合并结果（不含 `default`——default 的模型即 modelRoles.task） */
  subagentProfiles?: Record<string, SubagentProfileConfig> | undefined;
  /** 插件子代理模型选择（ADR-0105）：按 `<plugin>:<agent>` 逐条合并 */
  pluginSubagentModels?: Record<string, string> | undefined;
  compactionThreshold?: string | number | undefined;
  compactionPruneLimit?: number | undefined;
  mcpToolSearch?: McpToolSearchMode | undefined;
  /** 通知偏好（ADR-0056）：六个字段逐层合并，未声明时取缺省 */
  notifications?: Required<{ enabled: boolean; doneAfterSeconds: number; sound: boolean }> & {
    events: Required<{ attention: boolean; error: boolean; done: boolean }>;
  };
  /** Git 偏好：settings → user → trusted project 逐字段合并，未声明时取缺省 */
  git?: ResolvedGitConfig;
  /** 工作树偏好：settings → user 逐字段合并（项目层忽略），未声明时取缺省 */
  worktree?: ResolvedWorktreeConfig;
  providerThinkingWarnings?: string[] | undefined;
  /** Runtime 以 provider_auth_conflict 发出的鉴权配置警告。 */
  providerAuthWarnings?: string[] | undefined;
  model?: string | undefined;
  permissionPreset?: PermissionPresetName | undefined;
  permissionReviewer?: SecurityReviewerConfig | undefined;
  /** 用户追加的审查规则（ADR-0057）：ask / allow 两段逐层逐字段合并 */
  permissionReviewerRules?: ReviewerRulesConfig | undefined;
  /** 会话默认思考档位（ADR-0018）：未配置时 undefined（off 语义） */
  reasoningEffort?: ReasoningEffort | undefined;
  /** 手写 config.json 层的 shell 选择原文（ADR-0022）；未配置时 undefined */
  shell?: string | undefined;
  /** 手写 config.json 层的 shellPath 原文（ADR-0022） */
  shellPath?: string | undefined;
  /** 可信规则序列，按层序排列（后写优先）：user < project < env < cli */
  rules: AnnotatedRule[];
  /**
   * 未信任项目配置中仅收紧方向（ask / deny）的规则，origin 恒为
   * "project-untrusted"；与可信结果取更严格者（permissions.md 5.2）
   */
  untrustedRules: AnnotatedRule[];
  providers: ProviderEntryConfig[];
  turn: TurnOverrides;
  /** 合并后的 Hook 条目：按层序追加（user → project） */
  hooks: Partial<Record<HookPoint, HookEntry[]>>;
  /** 合并后的 Hook 来源记录：按层序排列，供 describeHooks 只读展示 */
  hookSources: {
    point: HookPoint;
    entry: HookEntry;
    origin: HookOrigin;
    path: string;
  }[];
  /** 合并后的 MCP 服务器（带来源标注）；项目层只在信任时并入 */
  mcpServers: {
    name: string;
    origin: "app" | "user" | "project";
    entry: McpServerEntry;
    /** 定义该条目的配置文件所在目录；MCP 相对 cwd 按会话工作区解析 */
    dir?: string | undefined;
  }[];
  /** 程序维护与用户级合并结果，包含未启用条目；手写层整条覆盖程序层。 */
  externalAgents: ResolvedExternalAgentConfig[];
  /** 加载与降级过程中产生的警告（人读说明） */
  warnings: string[];
}

/** 项目 Grant 的持久化句柄（config.md 第 4 节）；权限层只面对内存集合 */
export interface GrantStore {
  list(): Grant[];
  /** 追加一条并原子重写文件；失败时抛错，由调用方降级为会话 Grant */
  add(grant: Grant): Promise<void>;
  remove(kind: Grant["kind"], target: string, match?: Grant["match"]): Promise<void>;
  clear(): Promise<void>;
}

export interface WorkspaceConfig {
  /** base + 项目层（按信任裁剪）后的合并结果 */
  resolved: ResolvedConfig;
  /** 项目配置的存在性与信任状态（未信任时 CLI 提示 nctrn trust） */
  projectConfig: { present: boolean; trusted: boolean; path?: string | undefined };
  /** 工作区项目 Grant（含持久化） */
  grants: GrantStore;
}

/** 命令行参数层输入（apps/cli 把解析结果原样传入） */
export interface CliConfigArgs {
  model?: string | undefined;
  apiType?: string | undefined;
  baseUrl?: string | undefined;
  apiKeyEnv?: string | undefined;
}

// ── 凭据与向导配置（provider-setup.md 第 2、3、6 节） ──────

/** 凭据后端标识（界面提示与测试断言用） */
export type CredentialBackend =
  "dpapi" | "keychain" | "libsecret" | "plaintext" | "memory" | "none";

/**
 * 统一凭据存储接口（provider-setup.md 第 3 节）。
 * API key 只交给操作系统后端；账号记录可在无系统后端时显式选择明文或内存。
 * get 结果按 providerId 缓存，fresh 强制重读索引与后端。
 */
export interface CredentialStore {
  keysWithPrefix?(prefix: string): readonly string[];
  /** 取出该服务商的密钥；索引无此 id 或后端取出失败时返回 undefined */
  get(providerId: string, options?: { fresh?: boolean | undefined }): Promise<string | undefined>;
  /** 写入/更新密钥并登记索引；后端不可用时拒绝 */
  set(providerId: string, key: string): Promise<void>;
  /** 验证并保存账号 JSON；无系统后端时必须显式选择保存位置。 */
  setAccount?(providerId: string, record: string, storage?: "plaintext" | "memory"): Promise<void>;
  /** 不解密、不返回凭据；未登记时为 undefined。 */
  storage?(providerId: string): "system" | "plaintext" | "memory" | undefined;
  /** 删除密钥与索引条目；不存在时无操作 */
  delete(providerId: string): Promise<void>;
  /** 索引中是否登记了该服务商（不解密、不起子进程；describeProviders 用） */
  has(providerId: string): boolean;
  /** 当前后端标识 */
  backend(): CredentialBackend;
}

/** 向导写入的 <NOCTURNE_HOME>/providers.json（provider-setup.md 第 2 节） */
export interface ProviderSetupFile {
  version: 1;
  /** 默认模型，"provider/model" 形式；只在向导里选择"设为默认"时写入 */
  model?: string | undefined;
  providers?: ProviderEntryConfig[] | undefined;
}

/** /provider 列表条目（不含密钥；provider-setup.md 第 1 节） */
export interface ProviderOverview {
  /** 仅用于显示的鉴权描述，不含令牌。 */
  auth?: string | undefined;
  /**
   * 鉴权方式（客户端据此决定入口，不再自行推断）：apiKey = 密钥在凭据存储；
   * env = 由环境变量提供（或声明了 apiKeyEnv 但尚未设置）；account = 账号登录；
   * external-file = 外部登录凭据文件；none = 没有任何密钥来源。
   */
  authKind: "apiKey" | "env" | "account" | "external-file" | "none";
  credentialStatus?: "valid" | "expiring" | "expired" | "missing" | undefined;
  credentialStorage?: "system" | "plaintext" | "memory" | undefined;
  id: string;
  /** 条目声明的显示名（U-07）；未声明时界面显示 id */
  displayName?: string | undefined;
  type: "openai-compatible" | "anthropic";
  /** baseURL 的主机名；无 baseURL（Anthropic 官方端点）时为 undefined */
  host?: string | undefined;
  /** baseURL 原文（去掉用户名密码，保留路径、端口、末尾斜杠与查询串）；无 baseURL 时为 undefined */
  baseURL?: string | undefined;
  /** 密钥来源：凭据文件 / 环境变量（envName 给出变量名）/ 缺失 */
  keySource: "credential" | "env" | "missing";
  /** keySource="env" 或条目声明了 apiKeyEnv 时的变量名 */
  keyEnvName?: string | undefined;
  /** 定义该条目的最高层（后写优先的胜出者） */
  origin: "setup" | "user" | "magpie" | "project" | "env" | "cli";
  /** 向导条目被更高层同名条目覆盖（/provider 标注"被 config.json 覆盖"） */
  overridden: boolean;
  /** 声明的模型数 */
  modelCount: number;
  /** 条目可由向导管理（写入 providers.json）；其他层的条目只读 */
  managed: boolean;
  /**
   * ADR-0054 §3：服务商是否启用。Core 恒提供实际值；可选是为兼容旧数据——
   * 缺省按启用处理（`=== false` 才算停用），旧客户端/旧测试的字面量可不写。
   */
  enabled?: boolean | undefined;
  /**
   * ADR-0054 §3：已启用模型数（服务商停用或模型被逐个停用时相应减少；
   * 服务商停用为 0）。Core 恒提供；缺省时客户端用声明总数代替。
   */
  enabledModelCount?: number | undefined;
}

/** `describeToggleImpact` 的结果（ADR-0054 §3）：停用前的确认数据 */
export interface ToggleImpact {
  /** 当前模型落入停用集合的已打开会话数（不含未受影响的会话） */
  affectedSessions: number;
  /** 默认模型是否落入停用集合（停用后按未设置处理） */
  defaultModel: boolean;
  /** 指向停用集合中模型的模型角色 */
  roles: ModelRole[];
}

/** 上游模型信息（provider-setup.md 第 7 节字段映射的产物；纯数据） */
export interface UpstreamModelEntry {
  id: string;
  displayName?: string | undefined;
  contextWindow?: number | undefined;
  maxOutputTokens?: number | undefined;
  pricing?: ModelPricing | undefined;
  capabilities?:
    | {
        reasoning?: "none" | "hidden" | "visible" | undefined;
        imageInput?: boolean | undefined;
      }
    | undefined;
  /** 上游 supported_endpoints 原文（ADR-0026 第 2 节；协议推导的输入事实） */
  endpoints?: string[] | undefined;
}

/** 内置模型目录查询（provider 层 BUILTIN_MODEL_CATALOG 的注入点——config 不依赖 provider） */
export type BuiltinModelLookup = (
  providerId: string,
  modelId: string,
) =>
  | {
      displayName?: string | undefined;
      contextWindow?: number | undefined;
      maxOutputTokens?: number | undefined;
      capabilities?:
        | {
            reasoning?: "none" | "hidden" | "visible" | undefined;
            imageInput?: boolean | undefined;
            /** 内置目录声明的编辑工具（ADR-0035 §5） */
            editTool?: EditToolKind | undefined;
          }
        | undefined;
    }
  | undefined;

/**
 * 上游模型列表获取器（provider 模块的 fetchModels 注入点——
 * config 不依赖 provider，上游字段映射的解释在 provider 层）。
 */
export type UpstreamFetch = (
  entry: ProviderEntryConfig,
  key: string | undefined,
  signal?: AbortSignal,
) => Promise<UpstreamModelEntry[]>;

// ── 模型设置编辑（ADR-0024 第 2、3 节） ─────────────────────

/** 单个字段生效值的来源标注（编辑页/CLI 问答显示用） */
export type ModelFieldSource =
  | { kind: "modelsDev" }
  | { kind: "upstream" }
  | { kind: "user" }
  | { kind: "config"; layer: "user" | "project" | "env" | "cli"; path?: string | undefined }
  | { kind: "builtin" }
  | { kind: "default" }
  /** reasoningEffort：由 reasoning ≠ "none" 推导的全档；protocol：由 endpoints 推导 */
  | { kind: "derived" }
  /** 仅 protocol（ADR-0026 第 2 节）：回落到服务商条目 type */
  | { kind: "entryType" };

/** 一个可编辑字段：生效值、来源、可否在编辑页修改、当前用户编辑值 */
export interface ModelField<T> {
  value: T | undefined;
  source: ModelFieldSource;
  editable: boolean;
  /** userModels 中该字段的用户编辑值（未编辑为 undefined） */
  userValue?: T | undefined;
  /**
   * 清空用户编辑后回落到的值（= userModels 层不参与合并时的生效值；
   * 编辑页「跟随」行的灰色提示）
   */
  lowerValue?: T | undefined;
}

/** listModelSettings 返回的逐模型视图 */
export interface ModelSettingsView {
  providerId: string;
  modelId: string;
  /** 服务商条目不在 providers.json：整页只读 */
  readonly: boolean;
  /** 只读时的说明（如 "该服务商定义在 <path>，请编辑该文件"） */
  readonlyHint?: string | undefined;
  fields: {
    displayName: ModelField<string>;
    contextWindow: ModelField<number>;
    maxOutputTokens: ModelField<number>;
    reasoning: ModelField<"none" | "hidden" | "visible">;
    imageInput: ModelField<boolean>;
    reasoningEffort: ModelField<ReasoningEffortLevel[]>;
    /**
     * 生效协议（ADR-0026 第 7 节）：value 为生效的协议；
     * 推导结果为 unavailable 时 value 为 undefined、unavailable 给出原因。
     */
    protocol: ModelField<ModelProtocol>;
    baseURL: ModelField<string>;
    /** 编辑工具（ADR-0035 §5）：value 恒有值（默认表兜底） */
    editTool: ModelField<EditToolKind>;
  };
  /** 模型当前不可用时的原因（协议推导为 unavailable，ADR-0026 第 5 节） */
  unavailable?: { reason: string } | undefined;
}

/**
 * saveModelSettings 的补丁：键存在才处理——
 * undefined 值保留现状（不写），null 清除该字段的用户编辑，其余写为用户编辑。
 */
export type ModelSettingsPatch = {
  [K in keyof ModelSettingsView["fields"]]?: ModelSettingsView["fields"][K]["value"] | null;
};

export interface SettingItem {
  /** 模型设置值的停用来源，由 Runtime 经注册表解析派生。 */
  disabled?: "provider" | "model" | undefined;
  /** decisionModel 行：生效值与 settings.json 已保存值（ADR-0117） */
  decisionModel?: {
    effective: DecisionModelConfig | undefined;
    saved: DecisionModelConfig | undefined;
  };
  reviewer?: {
    effective: SecurityReviewerConfig | undefined;
    saved: SecurityReviewerConfig | undefined;
  };
  /** permission.reviewerRules 行：生效值与 settings.json 已保存值（ADR-0057） */
  reviewerRules?: {
    effective: ReviewerRulesConfig | undefined;
    saved: ReviewerRulesConfig | undefined;
  };
  key:
    | "decisionModel"
    | "permission.reviewer"
    | "permission.reviewerRules"
    | "goalCheck"
    | "permissions.preset"
    | "reasoningEffort"
    | "shell"
    | "defaultModel"
    | `modelRoles.${ModelRole}`
    | "compaction.threshold"
    | "compaction.pruneLimit"
    | "mcp.toolSearch"
    | "notifications.enabled"
    | "notifications.events.attention"
    | "notifications.events.error"
    | "notifications.events.done"
    | "notifications.doneAfterSeconds"
    | "notifications.sound"
    | "appearance.themePreset"
    | "appearance.customThemes"
    | "memory.global"
    | "memory.project"
    | "experimental.codeMode"
    | "git.branchPrefix"
    | "git.forcePush"
    | "git.mergeMethod"
    | "git.draftPr"
    | "git.reviewView"
    | "git.instructions.commit"
    | "git.instructions.prTitle"
    | "git.instructions.prBody"
    | "worktree.sessionRoot"
    | "worktree.subagentRoot"
    | "worktree.fetchBeforeCreate"
    | "worktree.autoDelete"
    | "worktree.keepCount"
    | "worktree.askBeforeDelete"
    /** 子代理档位逐条：effective/saved 为档位 JSON（ADR-0058） */
    | `subagents.profiles.${string}`
    /** 插件子代理模型逐条：effective/saved 为 provider/model（ADR-0105） */
    | `subagents.pluginModels.${string}`;
  effective: string | undefined;
  source: "default" | "setup" | "settings" | "user" | "magpie" | "project" | "env" | "cli";
  saved: string | undefined;
  overridden: boolean;
  readonly?: true;
}

/** 默认档位随默认模型经 setDefaultModel 成对保存，不在此单独修改（ADR-0034 修订） */
export type SettingsPatch = Partial<{
  decisionModel: DecisionModelConfig | null;
  goalCheck: GoalCheckConfig | null;
  "modelRoles.task": string | null;
  "modelRoles.vision": string | null;
  "modelRoles.smol": string | null;
  "compaction.threshold": string | number | null;
  "compaction.pruneLimit": number | null;
  "mcp.toolSearch": McpToolSearchMode | null;
  "permissions.preset": PermissionPresetName | null;
  "permission.reviewer": SecurityReviewerConfig | null;
  /** ask / allow 为空字符串或 null 时删除该段；整体为 null 删除两段 */
  "permission.reviewerRules": ReviewerRulesConfig | null;
  "notifications.enabled": boolean | null;
  "notifications.events.attention": boolean | null;
  "notifications.events.error": boolean | null;
  "notifications.events.done": boolean | null;
  "notifications.doneAfterSeconds": number | null;
  "notifications.sound": boolean | null;
  "appearance.themePreset": string | null;
  "appearance.customThemes": CustomTheme[] | null;
  "memory.global": boolean | null;
  "memory.project": boolean | null;
  "experimental.codeMode": boolean | null;
  "git.branchPrefix": string | null;
  "git.forcePush": boolean | null;
  "git.mergeMethod": GitMergeMethod | null;
  "git.draftPr": boolean | null;
  "git.reviewView": GitReviewView | null;
  "git.instructions.commit": string | null;
  "git.instructions.prTitle": string | null;
  "git.instructions.prBody": string | null;
  "worktree.sessionRoot": string | null;
  "worktree.subagentRoot": string | null;
  "worktree.fetchBeforeCreate": boolean | null;
  "worktree.autoDelete": boolean | null;
  "worktree.keepCount": number | null;
  "worktree.askBeforeDelete": boolean | null;
}> &
  /** 子代理档位逐条补丁：null 删除设置层条目（ADR-0058） */
  Partial<Record<`subagents.profiles.${string}`, SubagentProfileConfig | null>> &
  /** 插件子代理模型逐条补丁：null 恢复跟随默认（ADR-0105） */
  Partial<Record<`subagents.pluginModels.${string}`, string | null>>;

/**
 * loadConfig 的产物（config.md 第 6 节）。
 * base 不含项目层；forWorkspace 按会话 workspaceRoot 加载项目层与 Grant。
 */
export interface RuntimeConfig {
  appPermissions?: AppPermissionStore | undefined;
  /** 用户层网站规则（ADR-0155 第 5 节） */
  sitePermissions?: SitePermissionStore | undefined;
  listGrantWorkspaces(
    openWorkspaces: string[],
    warn: (message: string) => void,
  ): Promise<GrantWorkspace[]>;
  describeProject(workspace: string): Promise<ProjectTrustDescription>;
  skillConfig(): SkillsConfig;
  disabledSkills(): string[];
  setSkillEnabled(name: string, enabled: boolean): Promise<void>;
  /** ADR-0098：用户级 settings.json 的长期记忆开关（默认皆为 true，不参与项目配置合并） */
  memoryConfig(): MemorySettings;
  /**
   * ADR-0137：用户级 settings.json 的 experimental.codeMode（缺省 false，不参与项目配置合并）。
   * 适用会话在每个 Turn 开始时读取；未实现视为 false。
   */
  codeModeEnabled?(): boolean;
  /**
   * ADR-0054：settings.json 顶层的停用集合（用户级专用读写，与技能启停同一
   * 文件同一写队列，不进入 ADR-0034 的白名单通用合并）。指向不存在服务商/
   * 模型的条目无害。disabledProviders 区分大小写；disabledModels 用
   * `"<provider>/<model>"`。
   */
  disabledProviders(): string[];
  disabledModels(): string[];
  /** 启停一个服务商：停用时保留其 disabledModels 条目，重新启用后逐个模型设置仍生效 */
  setProviderEnabled(provider: string, enabled: boolean): Promise<void>;
  /** 批量启停某服务商下的模型（models 为模型 id，不带 provider 前缀） */
  setModelsEnabled(provider: string, models: readonly string[], enabled: boolean): Promise<void>;
  reload(): Promise<RuntimeConfig>;
  describeExternalAgents(input?: {
    workspaceRoot?: string | undefined;
  }): Promise<ExternalAgentsDescription>;
  saveExternalAgent(input: ExternalAgentSaveInput): Promise<ExternalAgentOverview>;
  deleteExternalAgent(input: { name: string }): Promise<void>;
  setExternalAgentEnabled(input: { name: string; enabled: boolean }): Promise<void>;
  describeMcpServers(input?: {
    workspaceRoot?: string | undefined;
  }): Promise<{ servers: McpServerOverview[]; warnings: string[] }>;
  describeHooks(input?: { workspaceRoot?: string | undefined }): Promise<HooksDescription>;
  saveMcpServer(input: McpSaveInput): Promise<McpServerOverview>;
  deleteMcpServer(input: { id: string; workspaceRoot?: string | undefined }): Promise<void>;
  setMcpServerEnabled(input: {
    id: string;
    enabled: boolean;
    workspaceRoot?: string | undefined;
  }): Promise<void>;
  readonly nocturneHome: string;
  readonly sessionsDir: string;
  /** 工具输出落盘根目录（sessionsDir 推导，tools.md 第 4 节） */
  readonly attachmentsDir: string;
  readonly grantsDir: string;
  /** providers.json 损坏/版本不符时的人读说明（runtime.warning 的 provider_setup_invalid） */
  readonly providerSetupWarning?: string | undefined;
  base: ResolvedConfig;
  forWorkspace(workspaceRoot: string, options?: { userOnly: boolean }): Promise<WorkspaceConfig>;
  /** nctrn trust / untrust：原子写 <NOCTURNE_HOME>/trust.json */
  setWorkspaceTrusted(workspaceRoot: string, trusted: boolean): Promise<void>;

  /** 统一凭据存储（provider-setup.md 第 3 节）；get 结果进程内缓存 */
  readonly credentials: CredentialStore;
  /**
   * 向导写入/更新服务商条目（providers.json）。key 存在时经
   * credentials.set 写入系统后端并登记索引。旧 model 只保留，不再写入。
   * entry.models 携带上游声明的能力/价格字段（第 7 节）。
   */
  saveSetupProvider(
    entry: ProviderEntryConfig,
    opts?: { key?: string | undefined; mode?: "create" | "replace" | undefined },
  ): Promise<void>;
  /**
   * 现读 providers.json 中该 id 的向导条目原文（U-07 编辑表单的预填与
   * 更新保存使用）；条目不在向导层时返回 undefined。
   */
  describeSetupProvider(providerId: string): Promise<ProviderEntryConfig | undefined>;
  /** 更新密钥（经 credentials.set；缓存失效后下一次请求即用新密钥） */
  setCredential(providerId: string, key: string): Promise<void>;
  /** 添加/刷新模型列表时更新 models.dev 缓存；失败返回一行提示。 */
  refreshModelsDev(): Promise<string | undefined>;
  /**
   * 按模型 ID 取厂商价（ADR-0053 修订），供统计里已不在当前配置中的服务商使用；
   * 规则同配置装配的最后一级兜底。
   */
  vendorPricing?(modelId: string): ModelPricing | undefined;
  /**
   * 模型设置编辑（ADR-0024）：按字段返回生效值/来源/可编辑标记的清单
   * （只含合并结果清单内的模型）。workspaceRoot 决定项目层是否参与。
   */
  listModelSettings(providerId: string, workspaceRoot?: string): Promise<ModelSettingsView[]>;
  /**
   * 模型设置编辑的写入端：patch 应用到 providers.json 条目的 userModels。
   * 校验失败抛 ConfigError("config_invalid") 且不写文件；绝不写 config.json。
   */
  saveModelSettings(
    providerId: string,
    modelId: string,
    patch: ModelSettingsPatch,
    workspaceRoot?: string,
  ): Promise<void>;
  /**
   * 删除向导写入的条目及其凭据。条目不在 providers.json（由更高层
   * 定义或不存在）时抛 ConfigError("config_invalid")，由调用方提示。
   * ADR-0054 §2：成功后调用方还需清理该服务商的停用条目（见 clearProviderToggles）。
   */
  removeSetupProvider(providerId: string): Promise<void>;
  /**
   * ADR-0054 §2：幂等清理某服务商在 disabledProviders/disabledModels 里的条目。
   * 删除服务商的清理失败时由 removeSetupProvider 显式报错；向导提交
   * （commitProvider）时调用，保证同名重新添加从全部启用开始。
   */
  clearProviderToggles(providerId: string): Promise<void>;
  /**
   * 新建服务商的名称冲突检查（provider-setup.md「名称唯一性」）：合并各层（向导层现读、
   * 项目层按 workspaceRoot 且可信时参与）中有同名条目（不区分大小写）时返回原名与层标签。
   * 不读凭据，不发网络请求。
   */
  findProviderConflict(
    id: string,
    workspaceRoot?: string,
  ): Promise<{ id: string; layer: string } | undefined>;
  /**
   * /provider 列表数据：逐层合并后的服务商总览（密钥来源、来源层、
   * 模型数、是否被高层覆盖）。给 workspaceRoot 时并入该工作区可信
   * 项目层的条目。
   */
  describeProviders(workspaceRoot?: string): Promise<ProviderOverview[]>;
  /** /provider refresh：重新从上游获取模型列表与限额并写回 providers.json */
  refreshUpstreamLimits(providerId: string): Promise<string | undefined>;
  describeSettings(workspaceRoot?: string, shellEnv?: string): SettingItem[];
  resolvedSettings(workspaceRoot?: string, shellEnv?: string): ResolvedConfig;
  updateSettings(patch: SettingsPatch): Promise<void>;
  setDefaultModel(model: string, reasoningEffort: ReasoningEffort | null): Promise<void>;
  setModelRole(role: ModelRole, ref: string | null): Promise<void>;

  /**
   * settings.json 当前的 shell 层值原文（ADR-0022 第 3 节；live 快照——
   * setShellSetting 写盘后立即可见）。未设置时返回 undefined。
   */
  shellSetting(): { shell?: string | undefined; shellPath?: string | undefined } | undefined;
  /**
   * /shell 的写入端（ADR-0022 第 4 节）：原子写 settings.json。
   * kind 为种类名或 "auto"——auto 时清除 shell/shellPath 字段；
   * 具体种类时写 shell（path 存在时同写 shellPath，否则清除）。
   */
  setShellSetting(kind: string, path?: string): Promise<void>;
  /** settings.json 顶层字符串偏好；无值或非字符串时返回 undefined。 */
  getPreference(key: string): string | undefined;
  /** 原子写入或删除普通偏好；拒绝 shell、shellPath 等保留字段。 */
  setPreference(key: string, value: string | undefined): Promise<void>;
  /** recent-models.json 当前内容（"provider/model" 形式，新→旧，最多 10 条；loadConfig 时预读的缓存） */
  recentModels(): ModelRef[];
  /** setModel/新建会话时记录最近使用（去重、置顶、原子写） */
  recordRecentModel(ref: ModelRef): Promise<void>;
}

export interface LoadConfigOptions {
  /** 测试注入 models.dev fetch；默认使用全局 fetch。 */
  modelsDevFetch?: typeof fetch | undefined;
  cliArgs?: CliConfigArgs | undefined;
  /** 测试注入；缺省取 platform.nocturneHome() */
  nocturneHome?: string | undefined;
  /** 测试注入环境变量读取器；缺省 platform.env */
  env?: ((name: string) => string | undefined) | undefined;
  /** 测试注入凭据存储；缺省按平台探测系统后端 */
  credentials?: CredentialStore | undefined;
  /**
   * /provider refresh 的上游获取实现（core/index 注入 provider 层的
   * fetchModels）；缺省时 refreshUpstreamLimits 拒绝并说明。
   */
  upstreamFetch?: UpstreamFetch | undefined;
  /**
   * 内置模型目录查询（core 侧注入 provider/catalog 的 BUILTIN_MODEL_CATALOG）：
   * listModelSettings 标 "builtin" 来源用；缺省时内置层视为不存在（字段落"默认"）。
   */
  builtinModel?: BuiltinModelLookup | undefined;
}
