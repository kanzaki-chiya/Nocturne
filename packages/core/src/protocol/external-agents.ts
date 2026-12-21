import {
  isReasoningEffortLevel,
  PERMISSION_PRESET_NAMES,
  REASONING_EFFORT_LEVELS,
  type ExternalAvailableCommand,
  type PermissionPresetName,
  type ReasoningEffort,
} from "./types.js";
import type { TodoItem, TodoStatus } from "./todo.js";
import type { WorkModeName } from "./work-modes.js";

/** 用户声明的外部 ACP agent（ADR-0049 §4）；项目层永不生效。 */
export interface ExternalAgentConfig {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string> | undefined;
  /** 不透明的 ACP mode id，Core 不解释其含义。 */
  mode?: string | undefined;
  /** 不透明的 ACP config id → option value。 */
  configOptions?: Record<string, string> | undefined;
  description?: string | undefined;
  enabled: boolean;
  /**
   * 受管配方标记（ADR-0130；ADR-0132 起原生配方复用此字段）：一次性启用流程写入，
   * 表示该条目由 Nocturne 的受管配方准备；recipe 关联配方名。
   * adapterVersion 只在适配器型配方上有值；原生配方不经适配器，该字段缺省。
   * 未携带该字段的条目完全按用户手写命令处理。
   */
  managedAdapter?: { recipe: string; adapterVersion?: string | undefined } | undefined;
}

export interface ResolvedExternalAgentConfig extends ExternalAgentConfig {
  origin: "app" | "user";
  path?: string | undefined;
}

/** 受管配方对外展示的静态元数据（ADR-0130 §2）；描述本身不做进程/网络动作。 */
export interface ExternalAgentManagedMeta {
  /** 配方名（如 claude-code） */
  recipe: string;
  /** 展示名（如 Claude Code） */
  displayName: string;
  /** ACP 适配器的 npm 包名；原生配方不经适配器时为 undefined */
  adapterPackage?: string | undefined;
  /** 随 Nocturne 版本固定的适配器版本；已写入配置时是被写条目当时安装的版本 */
  adapterVersion?: string | undefined;
  /** 本机 CLI 的官方安装入口（缺失时的引导链接） */
  installUrl: string;
  /** 原生配方的 CLI 调用形态（如 omp acp），未配置行副标题用；适配器型配方缺省 */
  cliCommand?: string | undefined;
  /** 尚未保存配置、开关只决定首次启用动作 */
  unconfigured: boolean;
}

export interface ExternalAgentOverview extends ResolvedExternalAgentConfig {
  editable: boolean;
  /** 命中受管配方时携带展示元数据（含未保存的默认行） */
  managed?: ExternalAgentManagedMeta | undefined;
}

export interface ExternalAgentsDescription {
  agents: ExternalAgentOverview[];
  warnings: string[];
}

export interface ExternalAgentSaveInput {
  mode: "create" | "replace";
  name: string;
  config: Omit<ExternalAgentConfig, "name">;
}

/** 已核实的 ACP 启动命令（ADR-0049 修订）；仅供界面填入，不自动启用、不强制逐项询问参数。 */
export const EXTERNAL_AGENT_PRESETS: readonly ExternalAgentConfig[] = [
  {
    name: "omp",
    command: "omp",
    args: ["acp"],
    enabled: false,
    description: "omp ACP 子代理",
  },
  {
    name: "codex",
    command: "npx",
    args: ["@agentclientprotocol/codex-acp"],
    enabled: false,
    description: "Codex ACP 子代理",
  },
];

export type ExternalAgentProbeInput = { name: string } | { config: ExternalAgentConfig };

export interface ExternalAgentProbeResult {
  ok: boolean;
  durationMs: number;
  agentInfo?: { name: string; version: string; title?: string | undefined } | undefined;
  authMethods?: { id: string; name: string; description?: string | undefined }[] | undefined;
  commands?: ExternalAvailableCommand[] | undefined;
  /** initialize 的 agentCapabilities.sessionCapabilities 声明了 fork（ADR-0138 2026-12-22 修订 §1） */
  fork?: true | undefined;
  /** session/new 返回的模型列表（若对方提供）；用于派生单模型支持的思考档位，不携带账号等级等扩展元数据 */
  models?:
    | {
        currentModelId?: string | undefined;
        availableModels: { modelId: string; name?: string | undefined }[];
      }
    | undefined;
  configOptions: {
    id: string;
    name: string;
    description?: string | undefined;
    category?: string | undefined;
    currentValue: string;
    /** description/group 原样转交对方给的展示信息，界面用来区分同名选项 */
    options: { value: string; name: string; description?: string; group?: string }[];
  }[];
  error?: { code: string; message: string } | undefined;
}

/** 外部 agent 会话的权限预设映射项（ADR-0138 §3、§9）。 */
export type ExternalAgentPresetMapping =
  | {
      kind: "configOption";
      configId: string;
      value: string;
    }
  | {
      kind: "launchArgs";
      args: readonly string[];
    };

/** 外部 agent 的清单工具入参映射（ADR-0138 §6、§9）。 */
export interface ExternalAgentTodoToolSpec {
  /** 外部 agent 的清单工具名（如 "update_steps"） */
  toolName: string;
  /** 入参里步骤数组的字段名（如 "steps"） */
  itemsField: string;
  /** 步骤文本字段名（如 "title"） */
  contentField: string;
  /** 步骤状态字段名（如 "status"） */
  statusField: string;
  /** 外部状态值 → Nocturne TodoStatus */
  statusMap: Readonly<Record<string, TodoStatus>>;
}

/**
 * 受管配方的外部 agent 会话声明（ADR-0138 §9）。
 * 只有声明了 `session` 段的配方才能作为外部 agent 会话；Core、connector、视图全部按此数据驱动，
 * 不按配方名写分支。
 */
export interface ExternalAgentSessionRecipe {
  /** 模型选择对应的 ACP configOption id */
  modelConfigId: string;
  /** 思考档位对应的 ACP configOption id */
  reasoningEffortConfigId?: string | undefined;
  /** 支持的 Nocturne 预设 → ACP 配置项或进程启动参数；不在表中的预设不可选 */
  presetMap: Readonly<Partial<Record<PermissionPresetName, ExternalAgentPresetMapping>>>;
  /** 外部 agent 可自行切换模式，按 presetMap 反查会话预设。 */
  syncPresetFromMode?: true | undefined;
  /** 传给 session/new mcpServers[].name 的 Nocturne MCP 服务名 */
  mcpServerName?: string | undefined;
  /** 外部 agent 呈现 MCP 工具名时的前缀格式（`{server}` 替换为 mcpServerName） */
  mcpToolPrefixTemplate?: string | undefined;
  mcpForwarder?: { name: string; server: string; tool: string; arguments: string };
  /** 默认用模型变体推导档位；声明后直接使用 ACP 配置项的选项。 */
  reasoningEffortSource?: "config_option" | undefined;
  /** 只实现 session/load 的配方需忽略恢复时回放的历史。 */
  restore?: "load" | undefined;
  /** 清单工具名与入参映射；缺省时不做清单提取 */
  todoTool?: ExternalAgentTodoToolSpec | undefined;
  /** ACP plan 更新包含完整会话清单。 */
  todoFromPlan?: true | undefined;
  /** 模型列表获取方式：经 initialize + session/new 探测（零对话额度），按版本缓存 */
  modelDiscovery: "acp_probe";
  steering?: "concurrent_prompt" | undefined;
  elicitation?: "form" | undefined;
  quota?: ExternalSessionQuotaSpec | undefined;
  /**
   * 执行方式 → agent 自己的斜杠命令（ADR-0138 2026-12-22 修订 §3）。只声明实测接受后续正文的命令；
   * 当前会话最近一次报告的命令里没有这条命令时不生效。
   */
  workModes?: Readonly<Partial<Record<WorkModeName, string>>> | undefined;
  /** `session.compact` 等价于发送的斜杠命令（ADR-0138 2026-12-22 修订 §4） */
  compactCommand?: string | undefined;
}

export interface ExternalSessionQuotaSpec {
  args: readonly string[];
  format: "usage_command_json";
}

export interface ExternalSessionQuota {
  groups: {
    name: string;
    models?: string[];
    windows: { label: string; remainingPercent: number; resetsAt?: string }[];
  }[];
}

/** 外部 agent 会话模型选择器中的单个模型选项（ADR-0138 §1）。 */
export interface ExternalAgentSessionModel {
  id: string;
  name: string;
  description?: string | undefined;
  reasoningEffort?: ReasoningEffort[] | undefined;
  defaultReasoningEffort?: ReasoningEffort | undefined;
}

/** 模型选择器中已启用外部 agent 配方的一个分组（ADR-0138 §1）。 */
export interface ExternalAgentSessionGroup {
  recipe: string;
  displayName: string;
  defaultModel?: string | undefined;
  allowedPresets: PermissionPresetName[];
  models: ExternalAgentSessionModel[];
  commands?: ExternalAvailableCommand[] | undefined;
  /** 探测时 agent 声明了 session/fork（ADR-0138 2026-12-22 修订 §1） */
  fork?: true | undefined;
  agentVersion?: string | undefined;
  error?: { code: string; message: string } | undefined;
}

/**
 * 受管配方数据表（ADR-0130 §3；ADR-0132 扩展为两类）：配方的行为差异全部用数据
 * 表达，Core 不按配方名写分支。一次性启用按表驱动：发现 CLI →（适配器型）准备
 * 适配器 → 握手 → 保存。两类配方：
 * - adapter：CLI 自身不说 ACP，由随版本固定的 npm 适配器桥接（ADR-0130 原始形态）；
 * - native：CLI 自带 ACP 子命令（如 `omp acp`），直接用 CLI 本身做 agent 进程，
 *   不下载任何东西，启用流程没有 install 阶段的网络动作。
 */
interface ExternalAgentRecipeBase {
  /** 配方名，同时是受管条目的默认 agent 名（claude-code） */
  name: string;
  /** 列表/详情展示名 */
  displayName: string;
  /** CLI 的官方安装入口（本机未装时的引导链接） */
  installUrl: string;
  /** CLI 可执行文件名（不含扩展名；发现时按平台补全） */
  cliBinaryName: string;
  /**
   * npm 全局 shim 目录内 node_modules 下的原生二进制相对路径（无扩展名，按平台补全；
   * 如 opencode-ai 的 bin/opencode）。命中 shim 时优先解析到原生二进制——
   * 不依赖 .cmd shim 布局与 COMSPEC 解释。
   */
  cliNativePaths?: readonly string[] | undefined;
  /**
   * PATH 无命中时按序尝试的官方安装目录（${VAR} 环境变量与 ~ 可在发现时展开；
   * 如 Antigravity 的 ${LOCALAPPDATA}/agy/bin）。PATH 之后、声明顺序之前
   * 还会尝试通用的 ~/.local/bin 与 /usr/local/bin。
   */
  cliExtraDirs?: readonly string[] | undefined;
  /** 可选：外部 agent 会话能力与协议映射（ADR-0138 §9）；仅声明此段的配方可作为会话运行 */
  session?: ExternalAgentSessionRecipe | undefined;
}

/** 适配器型配方：经固定版本的 npm ACP 适配器桥接（ADR-0130 §3） */
export interface ExternalAgentAdapterRecipe extends ExternalAgentRecipeBase {
  kind: "adapter";
  /** 详情页「ACP 适配器」行的展示值 */
  adapterLabel: string;
  /** 适配器 npm 包名与随版本固定的目标版本 */
  adapterPackage: string;
  adapterVersion: string;
  /** 适配器包内 ACP 入口文件（相对包根） */
  adapterEntry: string;
  /**
   * 交给适配器、指向用户本机 CLI 的环境变量名。适配器没有此类变量时缺省，
   * 改用 prependCliDirToPath 让适配器按自己的方式找到 CLI（pi-acp 走 PATH）。
   */
  cliExecutableEnv?: string | undefined;
  /** 适配器靠 PATH 找 CLI 时置真：把发现的 CLI 所在目录前置到适配器进程 PATH */
  prependCliDirToPath?: boolean | undefined;
  /** 启动时从用户环境透传给适配器的变量名。 */
  passEnv: readonly string[];
}

/** 原生配方：CLI 自带 ACP 子命令，直接用 CLI 做 agent 进程（ADR-0132） */
export interface ExternalAgentNativeRecipe extends ExternalAgentRecipeBase {
  kind: "native";
  /** 启动 ACP 模式的固定参数（如 ["acp"]） */
  args: readonly string[];
  /** 未配置行副标题展示用的 CLI 调用形态（如 "omp acp"） */
  cliCommand: string;
  /** 启动时从用户环境透传给 CLI 进程的变量名。 */
  passEnv: readonly string[];
}

export type ExternalAgentRecipe = ExternalAgentAdapterRecipe | ExternalAgentNativeRecipe;

/**
 * 当前启用的受管配方（顺序即设置页未配置行的展示顺序，ADR-0132 §配方表）。
 * 适配器型配方的 adapterVersion 必须与 packages/acp 对应闭包清单的固定版本一致
 * （有测试锁住）；清单由 scripts/build-acp-adapter-manifest.mjs 重新生成。
 */
export const EXTERNAL_AGENT_RECIPES: readonly ExternalAgentRecipe[] = [
  {
    kind: "adapter",
    name: "claude-code",
    displayName: "Claude Code",
    adapterLabel: "@agentclientprotocol/claude-agent-acp",
    adapterPackage: "@agentclientprotocol/claude-agent-acp",
    adapterVersion: "0.113.0",
    adapterEntry: "dist/index.js",
    cliExecutableEnv: "CLAUDE_CODE_EXECUTABLE",
    passEnv: [
      "CLAUDE_CONFIG_DIR",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
    ],
    installUrl: "https://code.claude.com/docs/en/setup",
    cliBinaryName: "claude",
    cliNativePaths: ["node_modules/@anthropic-ai/claude-code/bin/claude"],
    cliExtraDirs: ["${LOCALAPPDATA}/Programs/claude"],
  },
  {
    kind: "adapter",
    name: "codex",
    displayName: "Codex",
    adapterLabel: "@agentclientprotocol/codex-acp",
    adapterPackage: "@agentclientprotocol/codex-acp",
    adapterVersion: "2.12.1",
    adapterEntry: "dist/index.js",
    cliExecutableEnv: "CODEX_PATH",
    passEnv: ["CODEX_HOME"],
    installUrl: "https://developers.openai.com/codex/cli",
    cliBinaryName: "codex",
  },
  {
    kind: "native",
    name: "opencode",
    displayName: "opencode",
    installUrl: "https://opencode.ai/docs/",
    cliBinaryName: "opencode",
    cliNativePaths: [
      "node_modules/@opencode/cli/bin/opencode",
      "node_modules/opencode-ai/bin/opencode",
    ],
    args: ["acp"],
    cliCommand: "opencode acp",
    passEnv: [
      "GEMINI_API_KEY",
      "GOOGLE_GENERATIVE_AI_API_KEY",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
    ],
    session: {
      modelConfigId: "model",
      reasoningEffortConfigId: "effort",
      reasoningEffortSource: "config_option",
      presetMap: {
        "read-only": { kind: "configOption", configId: "mode", value: "plan" },
        default: { kind: "configOption", configId: "mode", value: "build" },
      },
      mcpServerName: "nocturne",
      syncPresetFromMode: true,
      modelDiscovery: "acp_probe",
      elicitation: "form",
    },
  },
  {
    kind: "adapter",
    name: "pi",
    displayName: "Pi",
    adapterLabel: "pi-acp",
    adapterPackage: "pi-acp",
    adapterVersion: "0.0.35",
    adapterEntry: "dist/index.js",
    // pi-acp 没有 CLI 路径变量：它按 PATH 找 pi（Windows 为 pi.cmd），
    // 因此把发现的 pi 所在目录前置到适配器进程 PATH。
    prependCliDirToPath: true,
    passEnv: ["PI_CODING_AGENT_DIR", "GEMINI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"],
    installUrl: "https://pi.dev/",
    cliBinaryName: "pi",
    session: {
      modelConfigId: "model",
      reasoningEffortConfigId: "thought_level",
      reasoningEffortSource: "config_option",
      presetMap: {},
      modelDiscovery: "acp_probe",
      restore: "load",
    },
  },
  {
    kind: "native",
    name: "omp",
    displayName: "Oh My Pi",
    installUrl: "https://omp.sh/",
    cliBinaryName: "omp",
    args: ["acp"],
    // Windows 安装器（omp.sh/install.ps1）默认落在 %LOCALAPPDATA%\omp\omp.exe（不经 npm、不进 PATH 时靠它命中）
    cliExtraDirs: ["${LOCALAPPDATA}/omp"],
    cliCommand: "omp acp",
    // omp 继承 pi-mono 的配置目录变量：用户自定义 PI_CONFIG_DIR 时沿用，否则用默认 ~/.omp（omp.sh/install.ps1 注释佐证）
    passEnv: ["PI_CONFIG_DIR", "GEMINI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"],
    session: {
      modelConfigId: "model",
      reasoningEffortConfigId: "thinking",
      reasoningEffortSource: "config_option",
      presetMap: {
        "read-only": { kind: "configOption", configId: "mode", value: "plan" },
        default: { kind: "configOption", configId: "mode", value: "default" },
      },
      mcpServerName: "nocturne",
      syncPresetFromMode: true,
      todoFromPlan: true,
      modelDiscovery: "acp_probe",
      elicitation: "form",
    },
  },
  {
    kind: "native",
    name: "antigravity",
    displayName: "Antigravity",
    installUrl: "https://antigravity.google/docs/getting-started",
    cliBinaryName: "agy",
    cliExtraDirs: ["${LOCALAPPDATA}/agy/bin"],
    args: ["acp"],
    cliCommand: "agy acp",
    passEnv: [],
    session: {
      modelConfigId: "model",
      reasoningEffortConfigId: "thought_level",
      presetMap: {
        "read-only": { kind: "configOption", configId: "mode", value: "plan" },
        default: { kind: "configOption", configId: "mode", value: "default" },
        "auto-edit": { kind: "configOption", configId: "mode", value: "accept-edits" },
        bypass: { kind: "launchArgs", args: ["--dangerously-skip-permissions"] },
      },
      mcpServerName: "nocturne",
      mcpToolPrefixTemplate: "mcp_{server}_",
      mcpForwarder: {
        name: "call_mcp_tool",
        server: "ServerName",
        tool: "ToolName",
        arguments: "Arguments",
      },
      todoTool: {
        toolName: "update_steps",
        itemsField: "steps",
        contentField: "title",
        statusField: "status",
        statusMap: {
          pending: "pending",
          in_progress: "in_progress",
          done: "completed",
        },
      },
      modelDiscovery: "acp_probe",
      steering: "concurrent_prompt",
      elicitation: "form",
      quota: { args: ["-p", "/usage", "--output-format", "json"], format: "usage_command_json" },
      workModes: { "grill-me": "/grill-me", plan: "/plan", goal: "/goal", fugue: "/boost" },
      compactCommand: "/compact",
    },
  },
];

export function externalAgentRecipe(name: string): ExternalAgentRecipe | undefined {
  return EXTERNAL_AGENT_RECIPES.find((recipe) => recipe.name === name);
}

export function externalAgentSessionRecipe(
  name: string,
): (ExternalAgentRecipe & { session: ExternalAgentSessionRecipe }) | undefined {
  const recipe = externalAgentRecipe(name);
  if (recipe?.session === undefined) return undefined;
  return recipe as ExternalAgentRecipe & { session: ExternalAgentSessionRecipe };
}

/** 按全局预设顺序返回该配方允许的权限预设列表（ADR-0138 §3）。 */
export function externalAgentAllowedPresets(
  session: ExternalAgentSessionRecipe,
): PermissionPresetName[] {
  return PERMISSION_PRESET_NAMES.filter((name) => session.presetMap[name] !== undefined);
}

/** 指定预设需要附加到外部 agent 进程的启动参数（如 bypass）。 */
export function externalAgentPresetLaunchArgs(
  session: ExternalAgentSessionRecipe,
  preset: string,
): readonly string[] {
  const mapping = session.presetMap[preset as PermissionPresetName];
  return mapping?.kind === "launchArgs" ? mapping.args : [];
}

/** 指定预设对应的 ACP configOption 映射（如 read-only/default/auto-edit）。 */
export function externalAgentPresetConfigOption(
  session: ExternalAgentSessionRecipe,
  preset: string,
): { configId: string; value: string } | undefined {
  const mapping = session.presetMap[preset as PermissionPresetName];
  return mapping?.kind === "configOption"
    ? { configId: mapping.configId, value: mapping.value }
    : undefined;
}

/** 外部 agent 调用 Nocturne MCP 工具时呈现的工具名前缀（如 "mcp_nocturne_"）。 */
export function externalAgentMcpToolPrefix(
  session: ExternalAgentSessionRecipe,
): string | undefined {
  if (session.mcpServerName === undefined) return undefined;
  return session.mcpToolPrefixTemplate?.replace("{server}", session.mcpServerName);
}

/** 若该工具名属于 Nocturne 注入给外部 agent 的 MCP 工具，返回原始 Nocturne 工具名。 */
export function parseExternalAgentMcpToolName(
  session: ExternalAgentSessionRecipe,
  toolName: string | undefined,
  rawInput?: unknown,
): string | undefined {
  if (toolName === undefined) return undefined;
  const forward = session.mcpForwarder;
  if (toolName === forward?.name) {
    if (
      !session.mcpServerName ||
      !rawInput ||
      typeof rawInput !== "object" ||
      Array.isArray(rawInput)
    )
      return undefined;
    const fields = rawInput as Record<string, unknown>;
    const target = fields[forward.tool];
    return fields[forward.server] === session.mcpServerName &&
      typeof target === "string" &&
      target.length > 0
      ? target
      : undefined;
  }
  const prefix = externalAgentMcpToolPrefix(session);
  if (prefix === undefined || !toolName.startsWith(prefix)) return undefined;
  const inner = toolName.slice(prefix.length);
  return inner.length > 0 ? inner : undefined;
}

/**
 * 按配方的 todoTool 映射把外部 agent 清单工具的入参转为 Nocturne TodoItem[]（ADR-0138 §6）。
 * 不匹配该配方的清单工具名或入参不合法时返回 undefined。
 */
export function externalAgentTodoItems(
  session: ExternalAgentSessionRecipe,
  toolName: string | undefined,
  input: unknown,
): TodoItem[] | undefined {
  const spec = session.todoTool;
  if (spec === undefined || toolName !== spec.toolName) return undefined;
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const rawItems = (input as Record<string, unknown>)[spec.itemsField];
  if (!Array.isArray(rawItems)) return undefined;
  const items: TodoItem[] = [];
  for (const raw of rawItems) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    const rawText = record[spec.contentField];
    const rawStatus = record[spec.statusField];
    if (typeof rawText !== "string" || typeof rawStatus !== "string") continue;
    const text = rawText.trim();
    const status = spec.statusMap[rawStatus];
    if (text === "" || status === undefined) continue;
    items.push({ text, status });
  }
  return items;
}

/** `available_commands_update` 里的命令列表；其他更新返回 undefined。 */
export function externalAvailableCommands(
  update: Record<string, unknown>,
): ExternalAvailableCommand[] | undefined {
  if (update.sessionUpdate !== "available_commands_update") return undefined;
  const list: unknown = update.availableCommands;
  if (!Array.isArray(list)) return undefined;
  return list.flatMap((item: unknown) => {
    if (item === null || typeof item !== "object") return [];
    const { name, description } = item as { name?: unknown; description?: unknown };
    if (typeof name !== "string") return [];
    return [{ name, ...(typeof description === "string" ? { description } : {}) }];
  });
}

/** 斜杠命令名比较键：去掉前导斜杠，不区分大小写。 */
function externalCommandKey(name: string): string {
  return name.replace(/^\//, "").toLowerCase();
}

/** agent 报告的命令里是否有这条斜杠命令（不区分大小写，忽略前导斜杠）。 */
export function hasExternalCommand(
  commands: readonly ExternalAvailableCommand[] | undefined,
  command: string,
): boolean {
  const key = externalCommandKey(command);
  return commands?.some((item) => externalCommandKey(item.name) === key) === true;
}

/**
 * 当前会话可用的执行方式映射（ADR-0138 2026-12-22 修订 §3）：配方声明且最近一次报告的命令里有。
 * 返回执行方式 → 实际发送的斜杠命令。
 */
export function externalWorkModeCommands(
  session: ExternalAgentSessionRecipe | undefined,
  commands: readonly ExternalAvailableCommand[] | undefined,
): Partial<Record<WorkModeName, string>> {
  const out: Partial<Record<WorkModeName, string>> = {};
  for (const [name, command] of Object.entries(session?.workModes ?? {}) as [
    WorkModeName,
    string,
  ][]) {
    if (hasExternalCommand(commands, command)) out[name] = command;
  }
  return out;
}

export function isExternalAgentReasoningEffort(value: string): value is ReasoningEffort {
  return (
    value === "off" || value === "auto" || value === "default" || isReasoningEffortLevel(value)
  );
}

export function externalAgentReasoningEfforts(
  session: ExternalAgentSessionRecipe,
  configOptions: ExternalAgentProbeResult["configOptions"],
): ReasoningEffort[] | undefined {
  const option = configOptions.find((item) => item.id === session.reasoningEffortConfigId);
  if (option === undefined) return undefined;
  const values = option.options.map((item) => item.value.trim().toLowerCase());
  return session.reasoningEffortSource === "config_option"
    ? [...new Set(values.filter(isExternalAgentReasoningEffort))]
    : REASONING_EFFORT_LEVELS.filter((level) => values.includes(level));
}

/** 从 ACP probe（configOptions + 可选 models.availableModels）派生模型与思考档位选项。 */
export function deriveExternalAgentModelsFromProbe(
  session: ExternalAgentSessionRecipe,
  probe: Pick<ExternalAgentProbeResult, "configOptions" | "models">,
): { models: ExternalAgentSessionModel[]; defaultModel?: string | undefined } {
  const modelOption = probe.configOptions.find((opt) => opt.id === session.modelConfigId);
  const effortOption =
    session.reasoningEffortConfigId !== undefined
      ? probe.configOptions.find((opt) => opt.id === session.reasoningEffortConfigId)
      : undefined;
  const globalEfforts = externalAgentReasoningEfforts(session, probe.configOptions) ?? [];
  const rawDefaultEffort = effortOption?.currentValue.trim().toLowerCase();
  const defaultEffort =
    rawDefaultEffort !== undefined && isExternalAgentReasoningEffort(rawDefaultEffort)
      ? rawDefaultEffort
      : undefined;
  const availableModelIds = new Set(
    (probe.models?.availableModels ?? []).map((entry) => entry.modelId),
  );
  const models: ExternalAgentSessionModel[] = (modelOption?.options ?? []).map((opt) => {
    let efforts: ReasoningEffort[] | undefined;
    if (globalEfforts.length > 0) {
      if (availableModelIds.size > 0 && session.reasoningEffortSource !== "config_option") {
        const matched = globalEfforts.filter((level) =>
          availableModelIds.has(`${opt.value}-${level}`),
        );
        if (matched.length > 0) {
          efforts = matched;
        } else if (!availableModelIds.has(opt.value)) {
          efforts = globalEfforts;
        }
      } else {
        efforts = globalEfforts;
      }
    }
    const modelDefaultEffort =
      efforts !== undefined && efforts.length > 0
        ? defaultEffort !== undefined && efforts.includes(defaultEffort)
          ? defaultEffort
          : efforts[efforts.length - 1]
        : undefined;
    return {
      id: opt.value,
      name: opt.name || opt.value,
      ...(opt.description !== undefined ? { description: opt.description } : {}),
      ...(efforts !== undefined && efforts.length > 0 ? { reasoningEffort: efforts } : {}),
      ...(modelDefaultEffort !== undefined ? { defaultReasoningEffort: modelDefaultEffort } : {}),
    };
  });
  const defaultModel =
    modelOption?.currentValue && models.some((m) => m.id === modelOption.currentValue)
      ? modelOption.currentValue
      : models[0]?.id;
  return {
    models,
    ...(defaultModel !== undefined ? { defaultModel } : {}),
  };
}

/**
 * 一次性启用（ADR-0130 §3）：为受管配方发现 CLI、准备适配器、执行真实 ACP 握手，
 * 全部成功后保存启用条目。任一步失败不写入配置，已启用状态不变。
 */
export interface ExternalAgentPrepareInput {
  /** 受管配方名 */
  name: string;
}

export interface ExternalAgentPrepareResult {
  ok: boolean;
  /** 准备耗时（毫秒，含下载与握手） */
  durationMs: number;
  /** 本次是否为取得适配器使用了网络（复用已安装适配器时为 false） */
  usedNetwork: boolean;
  /** 失败阶段：本机 CLI 发现 / 适配器准备 / ACP 握手 / 配置保存 */
  stage?: "discover" | "install" | "handshake" | "save" | undefined;
  error?: { code: string; message: string } | undefined;
  /** 成功后保存的条目（含 managedAdapter 标记）；失败时缺省 */
  agent?: ExternalAgentOverview | undefined;
  /** 握手结果（成功时等价于一次连接测试） */
  probe?: ExternalAgentProbeResult | undefined;
}

/** 受管配方准备的实现注入点（modules.md：Core 不依赖 acp，装配方注入）。 */
export interface ExternalAgentPreparer {
  /**
   * 发现本机 CLI 并把配方准备到可启动状态；返回可保存的启动配置
   * （command/args/env）与安装元数据。适配器型配方的实现负责下载、完整性校验
   * 与目录布局；原生配方不经适配器，adapterVersion 缺省且 usedNetwork 恒 false。
   * 失败抛错（code 挂在 Error.code 上，如 cli_not_found / adapter_install_failed）。
   */
  prepare(
    recipe: ExternalAgentRecipe,
    input: { nocturneHome: string },
  ): Promise<{
    command: string;
    args: string[];
    env?: Record<string, string> | undefined;
    adapterVersion?: string | undefined;
    usedNetwork: boolean;
  }>;
}
