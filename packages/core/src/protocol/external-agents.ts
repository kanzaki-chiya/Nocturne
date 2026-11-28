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
   * 受管适配器标记（ADR-0130）：一次性启用流程写入，表示该条目由 Nocturne
   * 的受管配方准备；recipe 关联配方名，adapterVersion 是写入时安装的适配器版本。
   * 未携带该字段的条目完全按用户手写命令处理。
   */
  managedAdapter?: { recipe: string; adapterVersion: string } | undefined;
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
  /** ACP 适配器的 npm 包名 */
  adapterPackage: string;
  /** 随 Nocturne 版本固定的适配器版本 */
  adapterVersion: string;
  /** 本机 CLI 的官方安装入口（缺失时的引导链接） */
  installUrl: string;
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
    args: ["--mode", "acp"],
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

/**
 * 受管配方数据表（ADR-0130 §3）：配方的行为差异全部用数据表达，
 * Core 不按配方名写分支。一次性启用按表驱动：发现 CLI → 准备适配器 → 握手 → 保存。
 */
export interface ExternalAgentRecipe {
  /** 配方名，同时是受管条目的默认 agent 名（claude-code） */
  name: string;
  /** 列表/详情展示名 */
  displayName: string;
  /** 详情页「ACP 适配器」行的展示值 */
  adapterLabel: string;
  /** 适配器 npm 包名与随版本固定的目标版本 */
  adapterPackage: string;
  adapterVersion: string;
  /** 适配器包内 ACP 入口文件（相对包根） */
  adapterEntry: string;
  /** 交给适配器、指向用户本机 CLI 的环境变量名 */
  cliExecutableEnv: string;
  /** 用户环境若已设置则透传给适配器的变量（登录目录重定向等） */
  passEnv: readonly string[];
  /** CLI 的官方安装入口（本机未装时的引导链接） */
  installUrl: string;
  /** CLI 可执行文件名（不含扩展名；发现时按平台补全） */
  cliBinaryName: string;
}

/**
 * 当前启用的受管配方。首版只有 Claude Code（ADR-0130 §1）；
 * adapterVersion 必须与 packages/acp 闭包清单的固定版本一致（有测试锁住）。
 */
export const EXTERNAL_AGENT_RECIPES: readonly ExternalAgentRecipe[] = [
  {
    name: "claude-code",
    displayName: "Claude Code",
    adapterLabel: "@agentclientprotocol/claude-agent-acp",
    adapterPackage: "@agentclientprotocol/claude-agent-acp",
    adapterVersion: "0.113.0",
    adapterEntry: "dist/index.js",
    cliExecutableEnv: "CLAUDE_CODE_EXECUTABLE",
    passEnv: ["CLAUDE_CONFIG_DIR"],
    installUrl: "https://code.claude.com/docs/en/setup",
    cliBinaryName: "claude",
  },
];

export function externalAgentRecipe(name: string): ExternalAgentRecipe | undefined {
  return EXTERNAL_AGENT_RECIPES.find((recipe) => recipe.name === name);
}

/**
 * 一次性启用（ADR-0130 §3）：为受管配方发现 CLI、准备适配器、执行真实 ACP 握手，
 * 全部成功后保存启用条目。任一步失败不写入配置，已启用状态不变。
 */
export interface ExternalAgentPrepareInput {
  /** 受管配方名（目前只有 claude-code） */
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
   * 发现本机 CLI 并把受管适配器准备到可启动状态；返回可保存的启动配置
   * （command/args/env）与安装元数据。实现负责下载、完整性校验与目录布局，
   * 失败抛错（code 挂在 Error.code 上，如 cli_not_found / adapter_install_failed）。
   */
  prepare(
    recipe: ExternalAgentRecipe,
    input: { nocturneHome: string },
  ): Promise<{
    command: string;
    args: string[];
    env?: Record<string, string> | undefined;
    adapterVersion: string;
    usedNetwork: boolean;
  }>;
}
