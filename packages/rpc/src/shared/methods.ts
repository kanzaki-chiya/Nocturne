import type {
  ClearMemoryInput,
  CreateSuiteInput,
  DeleteMemoryInput,
  MemoryDescription,
  MemoryEntry,
  MemoryEntryMeta,
  PluginOverview,
  PluginsDescription,
  ProjectSubagentsDescription,
  ReadMemoryInput,
  Runtime,
  SessionSearchProgress,
  SessionSearchResult,
  SkillImportInput,
  SkillImportOutput,
  SkillInvocation,
  SkillsDescription,
  SuiteRecord,
  UpdateSuiteInput,
} from "@nocturne/core";
import type {
  ArtifactChoices,
  ArtifactChoicesInput,
  ArtifactChoiceItemInput,
  SubmitArtifactChoicesInput,
  ExternalSessionQuota,
  OpenArtifactHostEvent,
  OpenArtifactTheme,
  OpenArtifactSitesRequest,
  OpenArtifactSitesResult,
  OpenArtifactViewTicket,
  PageLibraryListResult,
  PageLibraryProjectsResult,
  PageModelInput,
  SessionPage,
  SessionPullRequests,
  PagePermissionReply,
} from "@nocturne/core/protocol";
/**
 * 方法表：每个 RPC 方法的参数与结果类型（ADR-0044 第 4 节、docs/protocols/rpc.md）。
 * 服务端按它做类型检查地实现，客户端按它生成类型化调用；对 @nocturne/core 只有类型导入。
 *
 * 线上约定：`undefined` 以 `null` 表示（JSON 没有 undefined）；二进制用 base64 字符串。
 */
import type {
  ExternalAgentOverview,
  ExternalAgentPrepareResult,
  ExternalAgentProbeInput,
  ExternalAgentProbeResult,
  ExternalAgentSaveInput,
  ExternalAgentSessionGroup,
  ExternalAgentsDescription,
  HooksDescription,
  McpAppResourceResult,
  McpAppToolCallResult,
  McpProbeInput,
  McpLoginTarget,
  McpProbeResult,
  McpSaveInput,
  McpServerOverview,
  SessionAppSurface,
  AccountStorageSetup,
  AddProviderInput,
  AddProviderResult,
  BuiltContext,
  ContentBlock,
  CreateSessionOptions,
  FileIndexEntry,
  FileRefResolution,
  LocalFileContent,
  DecisionModelConfig,
  JevEndpoint,
  JevReviewerConfig,
  ReviewerSampleInfo,
  ReviewerSampleResult,
  MessageQuote,
  ModelInfo,
  ModelRef,
  ModelRole,
  ModelRoleInfo,
  ModelSettingsPatch,
  ModelSettingsView,
  PermissionPresetName,
  PermissionReply,
  PendingInputMode,
  PendingInputsSnapshot,
  PrepareProviderResult,
  ProviderEntryConfig,
  ProviderOverview,
  ProviderPreset,
  ProviderSetupDescription,
  UpdateSetupProviderPatch,
  UpdateSetupProviderResult,
  UpstreamModelEntry,
  ReasoningEffort,
  RewindMode,
  RewindTarget,
  RuntimeEvent,
  RuntimeSession,
  AssistantChatPairing,
  AssistantChatPlatform,
  ScheduleChangedPayload,
  ScheduleHistoryEntry,
  ScheduleListResult,
  SchedulePlan,
  ScheduleRunNowResult,
  ScheduleSaveInput,
  ScheduleTaskOverview,
  SessionRewoundPayload,
  SessionState,
  SessionSummary,
  SessionReadSnapshot,
  SettingItem,
  SubagentReadEnd,
  SubagentObservationInfo,
  ApplicationTarget,
  PermissionAction,
  PermissionRule,
  SubagentSummary,
  EnsembleUnmergedWorktree,
  SettingsPatch,
  ToggleImpact,
  TurnEndReason,
  UsageStats,
} from "@nocturne/core";

export type AgentScope = "read-only" | "run";

export interface AgentProcessInfo {
  pid: number;
  ppid?: number | undefined;
  command?: string | undefined;
  cwd?: string | undefined;
}

export interface AgentDevice {
  kind: "agent";
  id: string;
  name: string;
  fingerprint: string;
  scope: AgentScope;
  maxPermissionPreset: PermissionPresetName;
  createdAt: number;
  lastSeenAt?: number | undefined;
  online: boolean;
}

export interface AgentPairingRequest {
  requestId: string;
  agentId: string;
  clientName: string;
  name: string;
  fingerprint: string;
  processInfo?: AgentProcessInfo | undefined;
  requestedAt: number;
  expiresAt: number;
}

export type AgentPipeFailureReason = "address_in_use" | "sid_unavailable" | "acl_failed" | "other";

export type AgentPipeState = "off" | "listening" | AgentPipeFailureReason;

export interface AgentPipeStatus {
  state: AgentPipeState;
  reason?: AgentPipeFailureReason | undefined;
  message?: string | undefined;
  address?: string | undefined;
}

export interface AgentStatus {
  agents: AgentDevice[];
  pendingPairings: AgentPairingRequest[];
  pipe?: AgentPipeStatus | undefined;
}

export type CompressionAlgorithm = "deflate-raw";

export interface InitializeParams {
  /** 客户端实现的协议版本；与服务端不一致直接报错（第一版不做向下兼容） */
  protocolVersion: number;
  clientName: string;
  capabilities: {
    /** 客户端能否回复权限与提问请求；false 时权限请求按非交互规则处理 */
    interactive: boolean;
    /** 客户端支持的下行压缩算法列表（仅远程连接使用） */
    compression?: CompressionAlgorithm[] | undefined;
  };
  /** 外部 agent（MCP 桥）握手时附带的进程信息（ADR-0074 §3） */
  processInfo?: AgentProcessInfo | undefined;
}

export interface AgentSelfInfo {
  id: string;
  scope: AgentScope;
  maxPermissionPreset: PermissionPresetName;
}

export interface InitializeResult {
  protocolVersion: number;
  nocturneVersion: string;
  sessionHistoryBoundary?: true;
  /** 服务端支持手机/远程修改助理设置（ADR-0147 修订第 7 节）；旧服务端缺省 */
  assistantSettings?: true;
  /** 会话日志目录（只读信息）；服务端不知道时缺省 */
  sessionsDir?: string;
  /** 服务端选定的下行压缩算法；从 initialize 响应之后的第一条消息开始生效 */
  compression?: CompressionAlgorithm;
  /** 仅 `origin === "agent"` 且已登记批准时返回该外部 agent 自身的能力范围与权限上限 */
  agent?: AgentSelfInfo;
}

/** Identity of the durable event at the client's replay cursor. */
export interface SessionHistoryBoundary {
  seq: number;
  type: string;
  time: string;
}

/** createSession / resumeSession 的结果：会话已打开，事件要另行 session.subscribe */
export interface SessionOpened {
  sessionId: string;
  /** 手机只读模型探测缓存里的分叉能力。 */
  externalFork?: true;
  residentModels?: ExternalAgentSessionGroup;
  meta: SessionState["meta"];
  config: SessionState["config"];
  /** 打开时聚合的警告（配置降级、未信任项目配置等） */
  warnings: string[];
  /** 打开时执行的恢复修复汇总；无修复则缺省 */
  recovery?: NonNullable<RuntimeSession["recovery"]>;
  /** 打开时日志里最后一个持久事件的 seq */
  lastSeq: number;
}

/** `session.state` 的结果：SessionState 去掉可由持久事件折叠得到的 history、pages 与进程内 Map */
export type SessionStateSummary = Omit<SessionState, "history" | "pages" | "unsettledCalls">;

/** `session.describeContext` 的结果：去掉发给模型的整份请求，只留报告与判定 */
export type ContextSummary = Omit<BuiltContext, "request">;

export interface WireAttachment {
  /** base64（标准字母表，带填充） */
  data: string;
  mimeType: string;
  label?: string;
  source?: "paste" | "upload" | "answer";
}

/** `runtime.readFile` 的线上形状：图片的 `data` 是 base64 字符串 */
export type WireLocalFile =
  | Extract<LocalFileContent, { kind: "text" }>
  | (Omit<Extract<LocalFileContent, { kind: "image" }>, "data"> & { data: string });

/**
 * `session.readFile` 的返回结构：仅返回会话工作区内、且在 `session.fileIndex` 可见范围内的只读文本文件。
 * 二进制文件（`file_binary`）与超过上限的文件（`file_too_large`）均以错误拒绝，不返回内容、不截断。
 */
export interface SessionFileContent {
  kind: "text";
  /** 归一化后的相对工作区路径（"/" 分隔，与 `FileIndexEntry.path` 一致） */
  path: string;
  /** UTF-8 / UTF-16 BOM 解码后的完整文本内容 */
  text: string;
  /** 原始文件字节大小 */
  bytes: number;
}

export interface SessionParams {
  sessionId: string;
}

export type WirePageComment =
  | {
      replyTo?: undefined;
      path: string;
      text: string;
      x: number;
      y: number;
      note: string;
      screenshot?: { data: string; mimeType: string; label?: string };
    }
  | { replyTo: string; note: string };

export interface WirePageComments {
  page: string;
  version: number;
  title: string;
  comments: WirePageComment[];
}

/** 提交内容的线上形状：`session.submit` 与 `session.enqueueInput` 共用 */
export interface WireSubmitFields {
  skill?: SkillInvocation;
  delegate?: { agent: string; task: string };
  /** 执行方式（ADR-0076） */
  workMode?: WorkModeName;
  text?: string;
  content?: ContentBlock[];
  attachments?: WireAttachment[];
  /** 面板页面评论（ADR-0113） */
  pageComments?: WirePageComments;
  /** 引用回复片段（ADR-0116） */
  quotes?: MessageQuote[];
}

/**
 * `provider.prepareProvider` 的表单（= AddProviderInput 去掉 modelId；
 * 手填模型 ID 在确认后由 `provider.commitProvider` 的 manualModelId 传入）。
 * credential 是判别联合，含 `{ kind: "apiKey", key }` 的密钥明文。
 */
export type PrepareProviderParams = Omit<AddProviderInput, "modelId">;

/** `provider.describeProviders` 的结果：列表 + providers.json 损坏/版本不符的人读说明 */
export interface ProvidersDescribed {
  providers: ProviderOverview[];
  setupWarning?: string;
}

/** 账号凭据的保存位置（无系统凭据后端时由客户端显式选择后传入，没有默认值） */
export type LoginAccountStorage = "plaintext" | "memory";

/**
 * `login.start` / `login.startDraft` 的结果：浏览器由客户端打开，服务端不打开。
 * `manualInput === "none"` 是设备码登录，用户在浏览器确认，不用粘贴。
 */
export interface LoginStarted {
  loginId: string;
  authorizeUrl: string;
  manualInput: "callback-url" | "code" | "none";
  /** 设备码登录时展示，供用户在浏览器核对；不含令牌 */
  userCode?: string;
  /** 本次登录等待的截止时刻（Unix 毫秒），到时服务端以 timeout 结束；客户端倒计时以它为准 */
  expiresAt: number;
}

/**
 * `login.completed` 通知：登录完成或失败（取消以 `cancelled` 报告）。
 * `loginId` 与对应 start 响应里的一致；通知绝不先于 start 响应到达。
 */
export interface LoginCompleted {
  loginId: string;
  /** 成功：只含 providerId 与可选账号描述，不含令牌 */
  result?: { providerId: string; account?: string };
  /** 失败：ProviderLoginError 的固定文案；其他异常一律 { code: "failed" } */
  error?: { code: string; message: string };
  /**
   * 无系统凭据后端的 OpenRouter 登录：一次性显示的密钥与环境变量名，
   * 只出现在这一条通知里（设置环境变量的命令文本由客户端生成）。不进诊断。
   */
  unstoredKey?: { key: string; envName: string };
  /** 登录成功但随后的配置重载失败时的提示 */
  warning?: string;
}

type Ret<K extends keyof RuntimeSession> = RuntimeSession[K] extends (...args: never[]) => infer R
  ? Awaited<R>
  : never;

/** 方法名 → 参数与结果 */
export interface RemoteStatus {
  registered: boolean;
  relay?: { origin: string; hostId: string };
  enabled: boolean;
  /** 是否开启局域网直连监听（ADR-0087） */
  lanDirect?: boolean | undefined;
  connection: "off" | "connecting" | "online" | "offline" | "revoked" | "replaced";
  devices: {
    id: string;
    name: string;
    createdAt: number;
    lastSeenAt?: number;
    online: boolean;
    push: boolean;
  }[];
  connections: { deviceId: string; name: string; since: number }[];
  pairing?: { expiresAt: number };
  /** 已批准的外部 agent（ADR-0074 §3，与手机设备存于同一份配置，带 kind: "agent"） */
  agents?: AgentDevice[];
  /** 待确认的外部 agent 配对请求 */
  pendingAgentPairings?: AgentPairingRequest[];
  /** 本机外部 agent 管道状态（未开启、监听中或未启动及原因） */
  agentPipe?: AgentPipeStatus | undefined;
  warnings: string[];
}

import type {
  Grant,
  GrantWorkspace,
  ProjectTrustDescription,
  GrantsChangedPayload,
  WorkModeName,
} from "@nocturne/core/protocol";

export interface ComputerDriverState {
  enabled: boolean;
  cursor: boolean;
  state: "stopped" | "starting" | "running" | "error";
  version: string;
  error?: string | undefined;
  active?: { sessionId: string; turnId: string; app: ApplicationTarget } | undefined;
}
export interface ComputerDescription {
  available: boolean;
  state?: ComputerDriverState | undefined;
  rules: PermissionRule[];
}

/** 用户层网站规则（ADR-0155 第 5 节）；`*` 表示其他网站，没有这一条时为询问 */
export interface SitesDescription {
  rules: PermissionRule[];
}

/** 本后台已打开会话的活动状态（空闲或非本后台打开时缺省） */
export type HubSessionStatus = "running" | "pending";

export interface RpcMethods {
  "computer.describe": { params: Record<string, never>; result: ComputerDescription };
  "computer.setEnabled": { params: { enabled: boolean }; result: ComputerDescription };
  "computer.setCursor": { params: { cursor: boolean }; result: ComputerDescription };
  "computer.restart": { params: Record<string, never>; result: ComputerDescription };
  "computer.runningApps": { params: Record<string, never>; result: ApplicationTarget[] };
  /** 确认卡取单个软件图标：base64 PNG；电脑操控关闭、驱动未运行或取不到时为 null */
  "computer.appIcon": {
    params: {
      pid?: number | undefined;
      windowId?: number | undefined;
      identity?: string | undefined;
    };
    result: string | null;
  };
  "computer.setPermission": {
    params: {
      identity: string;
      action: PermissionAction | null;
      app?: { name?: string | undefined; icon?: string | undefined } | undefined;
    };
    result: ComputerDescription;
  };
  "sites.describe": { params: Record<string, never>; result: SitesDescription };
  /** action 为 null 时移除规则；site 为 `*` 时设置其他网站 */
  "sites.setPermission": {
    params: { site: string; action: PermissionAction | null };
    result: SitesDescription;
  };
  "grants.workspaces": { params: Record<string, never>; result: GrantWorkspace[] };
  "grants.list": { params: { workspace: string }; result: Grant[] };
  "grants.revoke": {
    params: {
      workspace: string;
      kind: Grant["kind"];
      target: string;
      match?: Grant["match"] | undefined;
    };
    result: null;
  };
  "grants.revokeAll": { params: { workspace: string }; result: null };
  "grants.describeProject": { params: { workspace: string }; result: ProjectTrustDescription };
  "grants.setTrusted": { params: { workspace: string; trusted: boolean }; result: null };
  "session.listGrants": { params: SessionParams; result: Grant[] };
  "session.revokeGrant": {
    params: SessionParams & {
      kind: Grant["kind"];
      target: string;
      match?: Grant["match"] | undefined;
    };
    result: null;
  };
  "session.revokeAllGrants": { params: SessionParams; result: null };
  "remote.describe": { params: Record<string, never>; result: RemoteStatus };
  "remote.register": { params: { invite: string }; result: RemoteStatus };
  "remote.unregister": { params: Record<string, never>; result: RemoteStatus };
  "remote.setEnabled": { params: { enabled: boolean }; result: RemoteStatus };
  "remote.setLanDirect": { params: { enabled: boolean }; result: RemoteStatus };
  "remote.lanEndpoints": { params: Record<string, never>; result: { endpoints: string[] } };
  "remote.startPairing": {
    params: Record<string, never>;
    result: { url: string; expiresAt: number };
  };
  "remote.cancelPairing": { params: Record<string, never>; result: null };
  "remote.removeDevice": { params: { id: string }; result: RemoteStatus };
  "remote.disconnectDevice": { params: { id: string }; result: null };
  "remote.push": { params: Record<string, never>; result: { sent: number } };
  "agent.describe": { params: Record<string, never>; result: AgentStatus };
  "agent.list": { params: Record<string, never>; result: AgentStatus };
  "agent.respondPairing": {
    params: {
      requestId?: string | undefined;
      agentId?: string | undefined;
      approve?: boolean | undefined;
      approved?: boolean | undefined;
      scope?: AgentScope | undefined;
      maxPreset?: PermissionPresetName | undefined;
      maxPermissionPreset?: PermissionPresetName | undefined;
    };
    result: AgentStatus;
  };
  "agent.setScope": {
    params: {
      id: string;
      scope: AgentScope;
      maxPreset?: PermissionPresetName | undefined;
      maxPermissionPreset?: PermissionPresetName | undefined;
    };
    result: AgentStatus;
  };
  "agent.update": {
    params: {
      id: string;
      scope: AgentScope;
      maxPreset?: PermissionPresetName | undefined;
      maxPermissionPreset?: PermissionPresetName | undefined;
    };
    result: AgentStatus;
  };
  "agent.revoke": { params: { id: string }; result: AgentStatus };
  "agents.describeExternalAgents": {
    params: { workspaceRoot?: string | undefined };
    result: ExternalAgentsDescription;
  };
  "agents.describeProjectSubagents": {
    params: { workspaceRoot?: string | undefined };
    result: ProjectSubagentsDescription;
  };
  "agents.saveExternalAgent": { params: ExternalAgentSaveInput; result: ExternalAgentOverview };
  "agents.deleteExternalAgent": { params: { name: string }; result: null };
  "agents.setExternalAgentEnabled": { params: { name: string; enabled: boolean }; result: null };
  "agents.probeExternalAgent": {
    params: ExternalAgentProbeInput;
    result: ExternalAgentProbeResult;
  };
  "agents.prepareExternalAgent": {
    params: { name: string };
    result: ExternalAgentPrepareResult;
  };
  "agents.listSessionModels": {
    params: { refresh?: boolean | undefined };
    result: ExternalAgentSessionGroup[];
  };
  "agents.readExternalAgentQuota": {
    params: { name: string };
    result: ExternalSessionQuota | null;
  };
  "session.describeExternalAgents": { params: SessionParams; result: ExternalAgentsDescription };
  "skills.describeSkills": {
    params: { workspaceRoot?: string | undefined };
    result: SkillsDescription;
  };
  "skills.setSkillEnabled": {
    params: { name: string; enabled: boolean };
    result: { affectedSessions: number };
  };
  /**
   * 导入技能（U-08）：预检返回候选与冲突，执行时带逐项决定。
   * 签名照 skills.* 现有风格；写入经 Core，客户端不直接写技能目录。
   */
  "skills.importSkills": {
    params: SkillImportInput;
    result: SkillImportOutput;
  };
  "plugins.describePlugins": {
    params: Record<string, never>;
    result: PluginsDescription;
  };
  "plugins.listMarketplaces": {
    params: Record<string, never>;
    result: Awaited<ReturnType<Runtime["listMarketplaces"]>>;
  };
  "plugins.addMarketplace": {
    params: { source: string };
    result: Awaited<ReturnType<Runtime["addMarketplace"]>>;
  };
  "plugins.refreshMarketplace": {
    params: { name: string };
    result: Awaited<ReturnType<Runtime["refreshMarketplace"]>>;
  };
  "plugins.removeMarketplace": { params: { name: string }; result: null };
  "plugins.listMarketplacePlugins": {
    params: { name: string };
    result: Awaited<ReturnType<Runtime["listMarketplacePlugins"]>>;
  };
  "plugins.installMarketplacePlugin": {
    params: { marketplace: string; name: string };
    result: PluginOverview;
  };
  "plugins.updatePlugin": { params: { id: string }; result: PluginOverview };
  "plugins.setPluginConfig": {
    params: { id: string; values: Record<string, unknown> };
    result: null;
  };
  "plugins.setPluginEnabled": {
    params: { id: string; enabled: boolean };
    result: { affectedSessions: number };
  };
  "plugins.installLocalPlugin": {
    params: { path: string };
    result: PluginOverview;
  };
  "plugins.uninstallPlugin": {
    params: { id: string };
    result: { affectedSessions: number };
  };
  "memory.describeMemory": {
    params: {
      workspaceRoot?: string | undefined;
      suiteId?: string | undefined;
      assistantId?: string | undefined;
    };
    result: MemoryDescription;
  };
  "memory.readMemory": {
    params: ReadMemoryInput;
    result: MemoryEntry;
  };
  "memory.deleteMemory": {
    params: DeleteMemoryInput;
    result: null;
  };
  "memory.clearMemory": {
    params: ClearMemoryInput;
    result: null;
  };
  "session.describeSkills": { params: SessionParams; result: SkillsDescription };
  "session.turnChanges": { params: SessionParams; result: Ret<"turnChanges"> };
  "session.turnChangeDiff": {
    params: SessionParams & { seq: number; path: string };
    result: Ret<"turnChangeDiff">;
  };
  initialize: { params: InitializeParams; result: InitializeResult };
  shutdown: { params: Record<string, never>; result: null };
  "runtime.initialize": { params: InitializeParams; result: InitializeResult };
  "runtime.shutdown": { params: Record<string, never>; result: null };

  "runtime.listSessions": {
    params: {
      cwd?: string;
      includeSubagents?: boolean;
      includeSuiteCoordinators?: boolean;
      includeArchived?: boolean;
    };
    result: (SessionSummary & {
      openHere?: boolean;
      /** 是否有 RPC 客户端已打开或正在打开该会话（不含仅 Core 自主打开者） */
      clientOpen?: boolean;
      status?: HubSessionStatus;
      /** 正在进行的一轮的开始时间（ISO）；只有本后台打开且在运行的会话才有 */
      runningSince?: string;
    })[];
  };
  "runtime.searchSessions": {
    params: { query: string; searchId?: string; includeArchived?: boolean };
    result: SessionSearchResult[];
  };
  "runtime.listPages": {
    params: {
      projectKey?: string | undefined;
      workspaceRoot?: string | undefined;
      allProjects?: boolean | undefined;
    };
    result: PageLibraryListResult;
  };
  "runtime.listPageProjects": {
    params: { workspaceRoot?: string | undefined };
    result: PageLibraryProjectsResult;
  };
  /** 只读读取顶层会话中某个面板页面的完整版本信息，不打开会话（ADR-0134；仅本机连接） */
  "runtime.getPage": {
    params: { sessionId: string; page: string };
    result: { page: SessionPage | null };
  };
  /** 读取 Open Artifact 缩略图缓存（base64 PNG，按 artifactId + updatedAt 键控，ADR-0134；仅本机连接） */
  "runtime.getArtifactThumbnail": {
    params: { artifactId: string; updatedAt: string };
    result: { data?: string | undefined };
  };
  /** 写入 Open Artifact 缩略图缓存（base64 PNG，ADR-0134；仅本机连接） */
  "runtime.saveArtifactThumbnail": {
    params: { artifactId: string; updatedAt: string; data: string };
    result: { ok: true };
  };
  /** Open Artifact 本机视图打开（ADR-0125；仅本机连接，绝不开放远程） */
  "openArtifact.openView": {
    params: { url: string; theme?: OpenArtifactTheme | undefined };
    result: OpenArtifactViewTicket;
  };
  /** Open Artifact 本机 Shell 地址解析（仅本机连接，供终端打开入口） */
  "openArtifact.resolveLocalUrl": {
    params: { url: string };
    result: {
      url: string;
      viewUrl: string;
      title?: string | undefined;
      type?: string | undefined;
    };
  };
  /** Open Artifact daemon 声明的本机允许加载源列表（仅本机连接） */
  "openArtifact.embedOrigins": {
    params: Record<string, never>;
    result: { origins: string[] };
  };
  /** 管理 Open Artifact 站点（仅本机连接）。配对代码和警告仅由 connect 返回。 */
  "openArtifact.sites": {
    params: OpenArtifactSitesRequest;
    result: OpenArtifactSitesResult;
  };
  /** 同步主题到已打开的 Open Artifact 视图（仅本机连接） */
  "openArtifact.setTheme": {
    params: { theme: OpenArtifactTheme };
    result: null;
  };
  /** 关闭指定视图票据的 Open Artifact 宿主通道（仅本机连接） */
  "openArtifact.closeView": {
    params: { view: string };
    result: null;
  };
  "runtime.usageStats": { params: { days?: number }; result: UsageStats };
  /**
   * 不含 `interactive`、`schedule`、`client`、`parent` 与 `sessionMcp`：前者是进程内会话选项，
   * `schedule` 只由调度器写入（ADR-0064），`client` 只由服务端在 `origin: "agent"` 连接上填入
   * （ADR-0074 §5），`sessionMcp` 仅由进程内宿主适配器（如 `nctrn acp`，ADR-0120 §3）注入。
   */
  "runtime.createSession": {
    params: Omit<
      CreateSessionOptions,
      "interactive" | "schedule" | "client" | "parent" | "sessionMcp"
    >;
    result: SessionOpened;
  };
  "runtime.resumeSession": {
    params: { sessionId: string; model?: string | ModelRef; force?: boolean };
    result: SessionOpened;
  };
  "runtime.forkSession": {
    params: { sessionId: string; targetSeq?: number };
    /** 新会话 id；会话本身未打开，要用 resumeSession 打开 */
    result: { sessionId: string };
  };
  "runtime.listImportableSessions": {
    params: { source: Parameters<Runtime["listImportableSessions"]>[0] };
    result: Awaited<ReturnType<Runtime["listImportableSessions"]>>;
  };
  "runtime.importSession": {
    params: { source: Parameters<Runtime["importSession"]>[0]; sourceId: string };
    result: Awaited<ReturnType<Runtime["importSession"]>>;
  };
  "runtime.renameSession": { params: { sessionId: string; title: string }; result: null };
  "runtime.archiveSession": { params: { sessionId: string }; result: null };
  "runtime.unarchiveSession": { params: { sessionId: string }; result: null };
  /** 会话的 GitHub PR 与自动归档（ADR-0154），只服务本机连接 */
  "runtime.sessionPullRequests": {
    params: { sessionId: string; afterTurn?: boolean | undefined };
    result: SessionPullRequests;
  };
  "runtime.removeSessionPullRequest": {
    params: { sessionId: string; url: string };
    result: SessionPullRequests;
  };
  "runtime.setSessionPullRequestAutoArchive": {
    params: { sessionId: string; enabled: boolean };
    result: SessionPullRequests;
  };
  /**
   * workspaceRoot（ADR-0051）：下列运行时级查询/写方法可携带 workspaceRoot，
   * 指定按哪个工作区合并配置层；缺省为后台启动目录。旧客户端不传不受影响。
   */
  "runtime.listModels": {
    params: { workspaceRoot?: string | undefined; includeDisabled?: boolean | undefined };
    result: ModelInfo[];
  };
  "runtime.defaultModel": {
    params: { workspaceRoot?: string | undefined };
    result: ModelRef | null;
  };
  "runtime.listRecentModels": { params: Record<string, never>; result: ModelRef[] };
  "runtime.describeSettings": {
    params: { workspaceRoot?: string | undefined };
    result: SettingItem[];
  };
  "runtime.listShells": {
    params: { workspaceRoot?: string | undefined };
    result: Ret<"listShells">;
  };
  /**
   * 面板「文件」标签读取本机文件（ADR-0060 第 3 节及 2026-10-18 修订）：只收绝对路径，
   * 不依赖会话，拒绝网络路径；只读，不进远程白名单；图片字节为标准 base64。
   */
  "runtime.readFile": { params: { path: string }; result: WireLocalFile };
  "workspace.branches": {
    params: { workspace: string };
    result: Awaited<ReturnType<Runtime["workspaceBranches"]>>;
  };
  "workspace.switchBranch": {
    params: { workspace: string; branch: string; create?: boolean };
    result: null;
  };
  "runtime.setShellSetting": {
    params: { kind: string; workspaceRoot?: string | undefined };
    result: SettingItem[];
  };
  "runtime.updateSettings": {
    params: {
      patch: SettingsPatch;
      reviewerKey?: string;
      decisionModelKey?: string;
      workspaceRoot?: string | undefined;
    };
    result: SettingItem[];
  };
  "runtime.setDefaultModel": {
    params: {
      model: string;
      reasoningEffort: ReasoningEffort | null;
      workspaceRoot?: string | undefined;
    };
    result: SettingItem[];
  };
  "runtime.describeModelRoles": {
    params: { workspaceRoot?: string | undefined };
    result: ModelRoleInfo[];
  };
  "runtime.setModelRole": {
    params: { role: ModelRole; ref: string | null; workspaceRoot?: string | undefined };
    result: SettingItem[];
  };
  "runtime.getPreference": { params: { key: string }; result: string | null };
  "runtime.setPreference": {
    params: { key: string; value?: string | null };
    result: null;
  };
  "runtime.listReviewerProviders": {
    params: { workspaceRoot?: string | undefined };
    result: ProviderOverview[];
  };
  /**
   * 从磁盘重新加载配置（服务商与设置）并替换 Runtime 的注册表，随后推
   * runtime.providersChanged；用于另一个进程改了配置文件之后同步。
   */
  "mcp.describeMcpServers": {
    params: { workspaceRoot?: string | undefined };
    result: { servers: McpServerOverview[]; warnings: string[] };
  };
  "hooks.describeHooks": {
    params: { workspaceRoot?: string | undefined };
    result: HooksDescription;
  };
  "mcp.saveMcpServer": { params: McpSaveInput; result: McpServerOverview };
  "mcp.deleteMcpServer": {
    params: { id: string; workspaceRoot?: string | undefined };
    result: null;
  };
  "mcp.setMcpServerEnabled": {
    params: { id: string; enabled: boolean; workspaceRoot?: string | undefined };
    result: null;
  };
  "mcp.probeMcpServer": { params: McpProbeInput; result: McpProbeResult };
  "mcp.startLogin": { params: McpLoginTarget; result: LoginStarted };
  "mcp.cancelLogin": { params: { loginId: string }; result: null };
  "mcp.logout": { params: McpLoginTarget; result: null };
  /**
   * 定时任务（ADR-0064，docs/architecture/schedule.md）。`list` 的每条带服务端算好的下次运行时间、
   * 上次运行结果与是否在运行，另返回调度器是否在运行；`save` 不带 id 为新建、带 id 为整体替换
   * （启停也走它）；`runNow` 是立即运行（trigger: manual），不改计划的下一次时间。
   * 状态变化经 `schedule.changed` 通知。list / history / runNow 在远程白名单内，save / delete 只在本机。
   */
  "assistant.get": {
    params: { id?: string };
    result: Awaited<ReturnType<Runtime["getAssistant"]>>;
  };
  "assistant.create": {
    params: Parameters<Runtime["createAssistant"]>[0];
    result: Awaited<ReturnType<Runtime["createAssistant"]>>;
  };
  "assistant.update": {
    params: Parameters<Runtime["updateAssistant"]>[0];
    result: Awaited<ReturnType<Runtime["updateAssistant"]>>;
  };
  /** 上传的形象图片：`data` 是 base64，不超过 1 MB，只收 PNG、JPEG、WebP。本机与远程均可用。 */
  "assistant.setAvatarImage": {
    params: Parameters<Runtime["setAssistantImage"]>[0];
    result: Awaited<ReturnType<Runtime["setAssistantImage"]>>;
  };
  "assistant.readAvatarImage": {
    params: { id: string };
    result: Awaited<ReturnType<Runtime["readAssistantImage"]>>;
  };
  /** 助理设置专用的窄任务保存接口：仅限该助理的每日简报与定期检查，只改计划和开关，保留电脑上其他字段。 */
  "assistant.saveTask": {
    params: {
      id: string;
      kind: "briefing" | "check";
      schedule?: SchedulePlan | undefined;
      enabled: boolean;
    };
    result: ScheduleTaskOverview;
  };
  /** 助理专属记忆列表（不含电脑绝对路径、不含其他范围记忆）。 */
  "assistant.listMemory": {
    params: { id: string };
    result: { entries: MemoryEntryMeta[] };
  };
  /** 读取单条助理专属记忆。 */
  "assistant.readMemory": {
    params: { id: string; name: string };
    result: MemoryEntry;
  };
  /** 删除单条助理专属记忆。 */
  "assistant.deleteMemory": {
    params: { id: string; name: string };
    result: null;
  };
  "runtime.setPlainWorkspace": { params: { directory: string }; result: null };
  "assistant.delete": { params: { id: string }; result: null };
  "assistant.listParts": {
    params: { id: string };
    result: Awaited<ReturnType<Runtime["listAssistantParts"]>>;
  };
  /** 助理的聊天软件连接。以下 `assistant.*Chat*` 方法和通知都只在本机可用。 */
  "assistant.listChats": { params: Record<string, never>; result: AssistantChatPlatform[] };
  /** `pairingId` 由客户端生成。二维码和进度经 `assistant.chatPairing` 只发给这个连接，连接断开即取消。 */
  "assistant.startChatPairing": { params: { platform: string; pairingId: string }; result: null };
  /** 提交手机上显示的数字；没有在等数字或格式不对时返回 false */
  "assistant.submitChatPairingCode": {
    params: { pairingId: string; code: string };
    result: boolean;
  };
  "assistant.cancelChatPairing": { params: { pairingId: string }; result: null };
  "assistant.disconnectChat": { params: { platform: string }; result: null };
  /** 「简报和提醒」开关，`proactive` 为否的平台不能用 */
  "assistant.setChatBriefing": { params: { platform: string; enabled: boolean }; result: null };
  "schedule.list": { params: Record<string, never>; result: ScheduleListResult };
  "schedule.save": { params: ScheduleSaveInput; result: ScheduleTaskOverview };
  "schedule.delete": { params: { id: string }; result: null };
  "schedule.runNow": { params: { id: string }; result: ScheduleRunNowResult };
  "schedule.history": { params: { id: string }; result: ScheduleHistoryEntry[] };
  /** 组曲管理（ADR-0097 §3.6）：本机与远程均可用 */
  "suites.list": {
    params: { includeArchived?: boolean | undefined };
    result: SuiteRecord[];
  };
  "suites.create": {
    params: CreateSuiteInput;
    result: SuiteRecord;
  };
  "suites.update": {
    params: UpdateSuiteInput;
    result: SuiteRecord;
  };
  "suites.archive": {
    params: { id: string };
    result: null;
  };
  "suites.open": {
    params: { id: string; model?: string | ModelRef; force?: boolean };
    result: SessionOpened;
  };
  "runtime.reloadConfig": { params: Record<string, never>; result: null };
  "runtime.defaultReviewer": {
    params: { endpoint: JevEndpoint; baseURL?: string; workspaceRoot?: string | undefined };
    result: JevReviewerConfig;
  };
  "runtime.listDecisionModels": {
    params: { decisionModel: DecisionModelConfig; workspaceRoot?: string | undefined };
    result: { models: string[]; warning?: string };
  };
  "runtime.listReviewerModels": {
    params: { reviewer: JevReviewerConfig; workspaceRoot?: string | undefined };
    result: { models: string[]; warning?: string };
  };
  "runtime.listReviewerSamples": { params: Record<string, never>; result: ReviewerSampleInfo[] };
  "runtime.testReviewerSample": {
    params: { sampleId: string; workspaceRoot?: string | undefined };
    result: ReviewerSampleResult;
  };

  // 服务商配置（provider-setup.md 第 6 节、docs/protocols/rpc.md 3.3）：
  // 只读描述 + 两阶段提交；写操作由服务端串行执行"变更 → 重载 →
  // runtime.providersChanged 通知"，响应在通知之后到达。
  "provider.listProviderPresets": { params: Record<string, never>; result: ProviderPreset[] };
  "provider.describeProviders": {
    params: { workspaceRoot?: string | undefined };
    result: ProvidersDescribed;
  };
  "provider.describeProviderSetup": {
    params: { presetId: string };
    result: ProviderSetupDescription;
  };
  "provider.describeAccountStorage": {
    params: { providerId: string };
    result: AccountStorageSetup | null;
  };
  "provider.prepareProvider": {
    params: PrepareProviderParams;
    result: PrepareProviderResult;
  };
  "provider.commitProvider": {
    params: { draftId: string; manualModelId?: string };
    result: AddProviderResult;
  };
  "provider.discardProvider": { params: { draftId: string }; result: null };
  "provider.setCredential": { params: { providerId: string; key: string }; result: null };
  "provider.listModelSettings": {
    params: { providerId: string; workspaceRoot?: string | undefined };
    result: ModelSettingsView[];
  };
  "provider.saveModelSettings": {
    params: {
      providerId: string;
      modelId: string;
      patch: ModelSettingsPatch;
      workspaceRoot?: string | undefined;
    };
    result: null;
  };
  "provider.refreshUpstreamLimits": {
    params: { providerId: string };
    result: { warning: string | null };
  };
  "provider.refreshModelsDev": {
    params: Record<string, never>;
    result: { warning: string | null };
  };
  "provider.removeSetupProvider": { params: { providerId: string }; result: null };
  "provider.logoutProvider": { params: { providerId: string }; result: null };
  // 编辑自定义服务商（U-07）：读条目原文给编辑表单预填；
  // probe 用候选配置获取模型列表（不写任何东西）；
  // update 走 saveSetupProvider 的 replace 模式。
  "provider.describeSetupProvider": {
    params: { providerId: string };
    result: ProviderEntryConfig | null;
  };
  "provider.probeSetupProviderModels": {
    params: {
      providerId: string;
      type: "openai-compatible" | "anthropic";
      baseURL?: string;
      headers?: Record<string, string>;
    };
    result: { models: UpstreamModelEntry[] };
  };
  "provider.updateSetupProvider": {
    params: { providerId: string; patch: UpdateSetupProviderPatch };
    result: UpdateSetupProviderResult;
  };
  // 服务商/模型启停（ADR-0054）：写 settings.json 的专用字段；变更方法在
  // 响应之前推 runtime.providersChanged。describeToggleImpact 只读。
  "provider.setProviderEnabled": {
    params: { provider: string; enabled: boolean };
    result: null;
  };
  "provider.setModelsEnabled": {
    params: { provider: string; models: string[]; enabled: boolean };
    result: null;
  };
  "provider.describeToggleImpact": {
    params: { provider: string; models?: string[] };
    result: ToggleImpact;
  };

  // 登录会话（rpc.md 3.4）：start 返回句柄，完成经 login.completed 通知；
  // 浏览器与授权码粘贴都是客户端的事
  "login.start": {
    params: { providerId: string; accountStorage?: LoginAccountStorage; remote?: boolean };
    result: LoginStarted;
  };
  "login.startDraft": {
    params: {
      presetId: string;
      name: string;
      baseURL?: string;
      accountStorage?: LoginAccountStorage;
      remote?: boolean;
    };
    result: LoginStarted;
  };
  "login.submitManual": { params: { loginId: string; text: string }; result: null };
  "login.cancel": { params: { loginId: string }; result: null };

  /** 后台子代理取消（ADR-0073），允许远程 */
  "subagent.cancel": { params: { parentSessionId: string; childSessionId: string }; result: null };
  "subagent.diff": {
    params: { parentSessionId: string; childSessionId: string; file: string };
    result: string;
  };
  "subagent.worktrees": {
    params: { parentSessionId: string };
    result: Awaited<ReturnType<Runtime["listSubagentWorktrees"]>>;
  };
  "subagent.deleteWorktree": {
    params: { parentSessionId: string; childSessionId: string };
    result: null;
  };
  "worktrees.describe": {
    params: Record<string, never>;
    result: Awaited<ReturnType<Runtime["describeManagedWorktrees"]>>;
  };
  "worktrees.setPinned": {
    params: { id: string; pinned: boolean };
    result: Awaited<ReturnType<Runtime["setManagedWorktreePinned"]>>;
  };
  "worktrees.delete": {
    params: { ids: string[]; saveSnapshot?: boolean };
    result: Awaited<ReturnType<Runtime["deleteManagedWorktrees"]>>;
  };
  "worktrees.prune": {
    params: Record<string, never>;
    result: Awaited<ReturnType<Runtime["pruneManagedWorktrees"]>>;
  };
  "worktrees.restoreSnapshot": {
    params: { snapshotId: string; targetPath?: string; branch?: string };
    result: Awaited<ReturnType<Runtime["restoreWorktreeSnapshot"]>>;
  };
  "review.start": {
    params: {
      sessionId?: string;
      cwd?: string;
      prompt?: string;
      presentation?: "inline" | "separate";
      model?: string;
    };
    result: Awaited<ReturnType<Runtime["startReview"]>>;
  };
  /**
   * 子会话只读观察（rpc.md 4.1，ADR-0060 第 4 轮）：不要求打开父会话，也不返回
   * RpcSession；仅本机开放，不进远程白名单。
   */
  "subagent.list": { params: { parentSessionId: string }; result: SubagentSummary[] };
  "subagent.readAttachment": {
    params: { parentSessionId: string; childSessionId: string; file: string };
    result: { data: string; mimeType: string; bytes: number };
  };
  "subagent.subscribe": {
    params: {
      parentSessionId: string;
      childSessionId: string;
      /** 客户端生成、本连接内不复用的订阅标识 */
      subscriptionId: string;
      afterSeq?: number;
    };
    /** 回放与衔接完成后返回；通知（含 closed）可先于本响应到达 */
    result: SubagentObservationInfo;
  };
  "subagent.unsubscribe": { params: { subscriptionId: string }; result: null };
  /**
   * 顶层会话只读快照观察（ADR-0099、rpc.md 4.2）：不打开会话、不取锁、不修复日志；
   * 持久事件经 `session.observeEvent` 通知推送完成后返回高水位与工作区元数据。
   */
  "session.observe": {
    params: {
      sessionId: string;
      /** 客户端生成、本连接内不复用的观察标识 */
      observeId: string;
      afterSeq?: number;
    };
    result: SessionReadSnapshot;
  };
  /** 只读读取顶层会话持久事件登记过的附件，不打开会话、不取锁 */
  "session.observeAttachment": {
    params: { sessionId: string; file: string };
    result: { data: string; mimeType: string; bytes: number };
  };
  "session.readArtifactChoices": { params: ArtifactChoicesInput; result: ArtifactChoices };
  "session.readArtifactChoiceItem": {
    params: ArtifactChoiceItemInput;
    result: { data: string; mimeType: string; bytes: number };
  };
  "session.submitArtifactChoices": { params: SubmitArtifactChoicesInput; result: ArtifactChoices };
  "session.subscribe": {
    params: SessionParams & { afterSeq?: number; boundary?: SessionHistoryBoundary };
    /** 回放与实时衔接已完成时返回；`lastSeq` 是已推送的最后一个持久事件的 seq */
    result: { lastSeq: number };
  };
  "session.unsubscribe": { params: SessionParams; result: null };
  "session.readAttachment": {
    params: SessionParams & { file: string };
    result: { data: string; mimeType: string; bytes: number };
  };
  "session.getPageData": {
    params: SessionParams & { page: string; key: string };
    result: { value?: unknown };
  };
  "session.setPageData": {
    params: SessionParams & { page: string; key: string; value: unknown };
    result: null;
  };
  "session.deletePageData": {
    params: SessionParams & { page: string; key: string };
    result: null;
  };
  "session.listPageDataKeys": { params: SessionParams & { page: string }; result: string[] };
  "session.callPageModel": {
    params: SessionParams & { page: string } & PageModelInput;
    result: string;
  };
  "session.respondPagePermission": {
    params: SessionParams & { page: string; requestId: string; reply: PagePermissionReply };
    result: null;
  };
  "session.stopPageModel": { params: SessionParams & { page: string }; result: null };
  "session.resolvePageComment": {
    params: SessionParams & { page: string; comment: string };
    result: null;
  };
  "session.submit": {
    params: SessionParams & WireSubmitFields;
    result: TurnEndReason;
  };
  /**
   * 待发输入（ADR-0070）：Turn 进行中提交——插话在安全点并入当前 Turn，排队在
   * done 之后开新 Turn。空闲时与 submit 等价并返回 `queued: false`（`id` 只是
   * 对齐用的标记）。暂停中提交追加到队尾并恢复。子会话拒绝 invalid_command。
   */
  "session.enqueueInput": {
    params: SessionParams & WireSubmitFields & { mode: PendingInputMode };
    result: { id: string; queued: boolean };
  };
  /**
   * 编辑待发输入：只替换文本，附件、`@` 引用与技能快照随原提交保留；
   * 也可用 mode 切换插话/排队。条目已被消费时以 input_consumed 拒绝。
   */
  "session.updateInput": {
    params: SessionParams & {
      id: string;
      mode?: PendingInputMode;
      text?: string;
    };
    result: null;
  };
  /** 撤回待发输入；条目已被消费时以 input_consumed 拒绝 */
  "session.cancelInput": { params: SessionParams & { id: string }; result: null };
  /** 解除暂停（ADR-0070 §4）：空闲时立即发出队首 */
  "session.resumeInputs": { params: SessionParams; result: null };
  /** 停止目标（ADR-0076 §4.5）；没有目标时 invalid_command */
  "session.stopGoal": { params: SessionParams; result: null };
  "session.cancelGoal": { params: SessionParams; result: null };
  /** 继续目标（ADR-0076 §4.5）：空闲时开新 Turn，请求挂到该 Turn 结束 */
  "session.resumeGoal": { params: SessionParams; result: null };
  /** 批准计划（ADR-0076 §5）：恢复预设并开新 Turn，请求挂到该 Turn 结束 */
  "session.approvePlan": { params: SessionParams; result: null };
  /** 放弃计划（ADR-0076 §5）：恢复预设，不开 Turn */
  "session.cancelPlan": { params: SessionParams; result: null };
  /** 在活动 Ensemble 留言板发帖（ADR-0089 §10）；未 @ 任何人时默认 @maestro */
  "session.postToEnsemble": {
    params: SessionParams & { text: string };
    result: { number: number; recipients: string[] };
  };
  /** 移除活动 Ensemble 成员（ADR-0089 §4、§10）；独立工作树有未并回提交时拒绝 */
  "session.removeEnsembleMember": { params: SessionParams & { name: string }; result: null };
  /** 结束活动 Ensemble（ADR-0089 §10、§11），返回保留的未并回工作树列表 */
  "session.endEnsemble": {
    params: SessionParams;
    result: { unmerged: EnsembleUnmergedWorktree[] };
  };
  /** 组曲总览：标记指定线程完成或重新打开（ADR-0097 §3.6） */
  "session.resolveThread": {
    params: SessionParams & { thread: string; reopen?: boolean | undefined };
    result: null;
  };
  /** 组曲总览：用户绕过指挥直接向线程发消息（ADR-0097 §3.6） */
  "session.sendToThread": {
    params: SessionParams & { thread: string; text: string };
    result: null;
  };
  /**
   * 待发输入的当前快照：`input.pending` 是临时事件、不回放，新附加的客户端在
   * `session.subscribe` 之后用它对齐（返回与事件 payload 同形）
   */
  "session.pendingInputs": { params: SessionParams; result: PendingInputsSnapshot };
  "shell.tasks": { params: SessionParams; result: ReturnType<RuntimeSession["shellTasks"]> };
  "shell.output": {
    params: SessionParams & { taskId: string; offset?: number };
    result: Awaited<ReturnType<RuntimeSession["shellOutput"]>>;
  };
  "shell.kill": { params: SessionParams & { taskId: string }; result: null };
  "session.respondPermission": {
    params: SessionParams & { requestId: string; reply: PermissionReply };
    result: null;
  };
  "session.respondSubagentPermission": {
    params: SessionParams & { childSessionId: string; requestId: string; reply: PermissionReply };
    result: null;
  };
  "session.respondQuestion": {
    params: SessionParams & {
      requestId: string;
      reply: {
        answers: (
          { declined: true } | { selected: string[]; text?: string; attachments?: WireAttachment[] }
        )[];
      };
    };
    result: null;
  };
  "session.setModel": { params: SessionParams & { model: string | ModelRef }; result: null };
  "session.setAgent": {
    params: SessionParams & {
      recipe: string;
      model?: string | undefined;
      reasoningEffort?: ReasoningEffort | undefined;
    };
    result: null;
  };
  "session.setPermissionPreset": { params: SessionParams & { name: string }; result: null };
  "session.setReasoningEffort": { params: SessionParams & { level: string }; result: null };
  "session.setShell": { params: SessionParams & { kind: string }; result: null };
  "session.compact": { params: SessionParams; result: null };
  "session.rewindTargets": { params: SessionParams; result: RewindTarget[] };
  "session.rewind": {
    params: SessionParams & { targetSeq: number; mode: RewindMode };
    result: SessionRewoundPayload["files"];
  };
  "session.state": { params: SessionParams; result: SessionStateSummary };
  "session.describeContext": { params: SessionParams; result: ContextSummary };
  "session.readExternalQuota": { params: SessionParams; result: ExternalSessionQuota | null };
  "session.reasoningEffortInfo": { params: SessionParams; result: Ret<"reasoningEffortInfo"> };
  "session.shellInfo": { params: SessionParams; result: Ret<"shellInfo"> };
  "session.listShells": { params: SessionParams; result: Ret<"listShells"> };
  "session.visionInfo": { params: SessionParams; result: Ret<"visionInfo"> };
  "session.mcpServers": { params: SessionParams; result: Ret<"mcpServers"> };
  "session.readAppResource": {
    params: SessionParams & { pluginId: string; serverId: string; uri: string };
    result: McpAppResourceResult;
  };
  "session.callAppTool": {
    params: SessionParams & {
      pluginId: string;
      serverId: string;
      tool: string;
      arguments?: Record<string, unknown> | undefined;
    };
    result: McpAppToolCallResult;
  };
  "session.listAppSurfaces": {
    params: SessionParams;
    result: SessionAppSurface[];
  };
  "session.fileIndex": { params: SessionParams; result: FileIndexEntry[] };
  "session.readFile": {
    params: SessionParams & { path: string };
    result: SessionFileContent;
  };
  /**
   * 回答内文件引用存在性检查（U-09，方案 A）：只读，按工作区解析路径；
   * 越界路径照常返回绝对路径与 exists，由客户端决定入口。
   */
  "session.resolveFiles": {
    params: SessionParams & { paths: string[] };
    result: FileRefResolution[];
  };
  "session.readInputHistory": { params: SessionParams; result: string[] };
  "session.recordInputHistory": { params: SessionParams & { text: string }; result: null };
  "session.close": { params: SessionParams; result: null };
  "session.interrupt": { params: SessionParams; result: null };
  "session.open": { params: SessionParams; result: SessionOpened };
  "session.abort": { params: SessionParams; result: null };
}

export type RpcMethodName = keyof RpcMethods;
export type RpcParams<M extends RpcMethodName> = RpcMethods[M]["params"];
export type RpcResult<M extends RpcMethodName> = RpcMethods[M]["result"];

/** 客户端→服务端的通知（无 id、无应答） */
export interface RpcClientNotifications {
  "session.interrupt": SessionParams;
  "session.abort": SessionParams;
}

/** 服务端→客户端的通知 */
export interface RpcServerNotifications {
  "computer.changed": ComputerDescription;
  "sites.changed": SitesDescription;
  "remote.statusChanged": { status: RemoteStatus };
  "remote.lanEndpointsChanged": { endpoints: string[] };
  "remote.paired": { device: { id: string; name: string } };
  "remote.pairingFailed": { code: string };
  "agent.pairingRequested": AgentPairingRequest;
  "agent.statusChanged": AgentStatus;
  /** 仅发给对应 `origin === "agent"` 连接：自身配对批准或范围/上限变化 */
  "agent.selfChanged": AgentSelfInfo;
  event: { sessionId: string; event: RuntimeEvent };
  /** 顶层会话只读快照事件，原样 DurableEvent；与实时 `event` 通道隔离（ADR-0099） */
  "session.observeEvent": {
    observeId: string;
    sessionId: string;
    event: RuntimeEvent;
  };
  /** 子会话事件，原样 RuntimeEvent（sessionId 等于 childSessionId）；不混入父 `event` 通道 */
  "subagent.event": {
    subscriptionId: string;
    parentSessionId: string;
    childSessionId: string;
    event: RuntimeEvent;
  };
  /** 本次观察自然结束，最后一条事件之后至多一次；不是 RuntimeEvent，也不写日志 */
  "subagent.closed": {
    subscriptionId: string;
    parentSessionId: string;
    childSessionId: string;
    end: SubagentReadEnd;
  };
  /**
   * 配置变更方法（provider.commitProvider 等）成功后、响应之前推送：
   * Runtime 的 Provider 注册表已用重载后的配置重建，listModels 等读到的已是新值
   */
  "runtime.providersChanged": Record<string, never>;
  /**
   * 设置成功写入或显式重载配置成功后、响应之前广播给所有已握手的连接（含远程）；
   * 易失、不写日志、不带设置内容（ADR-0093）。
   */
  "runtime.settingsChanged": Record<string, never>;
  /**
   * 会话列表变了，请重拉 `runtime.listSessions`：本后台创建、分叉、重命名、归档或恢复会话成功，
   * 发送消息自动恢复归档、首条用户消息或标题落盘、以及本后台已打开会话的状态变化（轮次开始/结束、
   * 出现或撤销待确认、出现或撤销提问）之后推送，短时间内的多次变化合并为一条。
   * 不带任何会话内容；别的进程改的列表不在此列
   */
  "runtime.sessionsChanged": Record<string, never>;
  /** 只交给发起查询的连接；results 追加，updates 按 id 原位补齐。 */
  "runtime.sessionSearchProgress": SessionSearchProgress & {
    searchId: string;
    results: SessionSearchResult[];
  };
  /**
   * 定时任务列表、启停或运行状态变了，请重拉 `schedule.list`（易失，不写日志，不带任务内容）：
   * 保存、删除、一次运行开始/结束/被跳过之后推送，广播给所有已握手的连接（含远程）。
   * `taskId` 缺省表示整体变化。
   */
  "assistant.changed": Record<string, never>;
  /** 聊天软件的连接状态变了，只发给本机连接 */
  "assistant.chatsChanged": { platforms: AssistantChatPlatform[] };
  /** 扫码进度，只发给发起扫码的连接 */
  "assistant.chatPairing": { pairingId: string } & AssistantChatPairing;
  "schedule.changed": ScheduleChangedPayload;
  "grants.changed": GrantsChangedPayload;
  /** 登录会话完成或失败（含取消）；绝不先于对应 login.start/startDraft 的响应到达 */
  "login.completed": LoginCompleted;
  "mcp.loginCompleted": { loginId: string; error?: { code: string; message: string } };
  /** Open Artifact 本机宿主事件（ADR-0125；仅推送给 origin === "local" 的本机连接） */
  "openArtifact.event": OpenArtifactHostEvent;
}

const METHOD_TABLE: Record<RpcMethodName, true> = {
  "computer.describe": true,
  "computer.setEnabled": true,
  "computer.setCursor": true,
  "computer.restart": true,
  "computer.runningApps": true,
  "computer.appIcon": true,
  "computer.setPermission": true,
  "sites.describe": true,
  "sites.setPermission": true,
  "grants.workspaces": true,
  "grants.list": true,
  "grants.revoke": true,
  "grants.revokeAll": true,
  "grants.describeProject": true,
  "grants.setTrusted": true,
  "session.listGrants": true,
  "session.revokeGrant": true,
  "session.revokeAllGrants": true,
  "remote.describe": true,
  "remote.register": true,
  "remote.unregister": true,
  "remote.setEnabled": true,
  "remote.setLanDirect": true,
  "remote.lanEndpoints": true,
  "remote.startPairing": true,
  "remote.cancelPairing": true,
  "remote.removeDevice": true,
  "remote.disconnectDevice": true,
  "remote.push": true,
  "agent.describe": true,
  "agent.list": true,
  "agent.respondPairing": true,
  "agent.setScope": true,
  "agent.update": true,
  "agent.revoke": true,
  initialize: true,
  shutdown: true,
  "runtime.initialize": true,
  "runtime.shutdown": true,
  "runtime.listSessions": true,
  "runtime.searchSessions": true,
  "runtime.listPages": true,
  "runtime.listPageProjects": true,
  "runtime.getPage": true,
  "runtime.getArtifactThumbnail": true,
  "runtime.saveArtifactThumbnail": true,
  "openArtifact.openView": true,
  "openArtifact.resolveLocalUrl": true,
  "openArtifact.embedOrigins": true,
  "openArtifact.sites": true,
  "openArtifact.setTheme": true,
  "openArtifact.closeView": true,
  "runtime.usageStats": true,
  "runtime.createSession": true,
  "runtime.resumeSession": true,
  "runtime.forkSession": true,
  "runtime.listImportableSessions": true,
  "runtime.importSession": true,
  "runtime.renameSession": true,
  "runtime.archiveSession": true,
  "runtime.unarchiveSession": true,
  "runtime.sessionPullRequests": true,
  "runtime.removeSessionPullRequest": true,
  "runtime.setSessionPullRequestAutoArchive": true,
  "runtime.listModels": true,
  "runtime.defaultModel": true,
  "runtime.listRecentModels": true,
  "runtime.describeSettings": true,
  "runtime.listShells": true,
  "runtime.readFile": true,
  "workspace.branches": true,
  "workspace.switchBranch": true,
  "runtime.setShellSetting": true,
  "runtime.updateSettings": true,
  "runtime.setDefaultModel": true,
  "runtime.describeModelRoles": true,
  "runtime.setModelRole": true,
  "runtime.getPreference": true,
  "runtime.setPreference": true,
  "runtime.listReviewerProviders": true,
  "runtime.reloadConfig": true,
  "mcp.describeMcpServers": true,
  "hooks.describeHooks": true,
  "agents.describeExternalAgents": true,
  "agents.describeProjectSubagents": true,
  "agents.saveExternalAgent": true,
  "agents.deleteExternalAgent": true,
  "agents.setExternalAgentEnabled": true,
  "agents.probeExternalAgent": true,
  "agents.prepareExternalAgent": true,
  "agents.listSessionModels": true,
  "agents.readExternalAgentQuota": true,
  "session.describeExternalAgents": true,
  "skills.describeSkills": true,
  "skills.setSkillEnabled": true,
  "skills.importSkills": true,
  "plugins.describePlugins": true,
  "plugins.setPluginEnabled": true,
  "plugins.installLocalPlugin": true,
  "plugins.listMarketplaces": true,
  "plugins.addMarketplace": true,
  "plugins.refreshMarketplace": true,
  "plugins.removeMarketplace": true,
  "plugins.listMarketplacePlugins": true,
  "plugins.installMarketplacePlugin": true,
  "plugins.updatePlugin": true,
  "plugins.setPluginConfig": true,
  "plugins.uninstallPlugin": true,
  "memory.describeMemory": true,
  "memory.readMemory": true,
  "memory.deleteMemory": true,
  "memory.clearMemory": true,
  "session.describeSkills": true,
  "mcp.saveMcpServer": true,
  "mcp.deleteMcpServer": true,
  "mcp.setMcpServerEnabled": true,
  "mcp.probeMcpServer": true,
  "mcp.startLogin": true,
  "mcp.cancelLogin": true,
  "mcp.logout": true,
  "assistant.get": true,
  "assistant.create": true,
  "assistant.update": true,
  "assistant.setAvatarImage": true,
  "assistant.readAvatarImage": true,
  "assistant.saveTask": true,
  "assistant.listMemory": true,
  "assistant.readMemory": true,
  "assistant.deleteMemory": true,
  "runtime.setPlainWorkspace": true,
  "assistant.delete": true,
  "assistant.listParts": true,
  "assistant.listChats": true,
  "assistant.startChatPairing": true,
  "assistant.submitChatPairingCode": true,
  "assistant.cancelChatPairing": true,
  "assistant.disconnectChat": true,
  "assistant.setChatBriefing": true,
  "schedule.list": true,
  "schedule.save": true,
  "schedule.delete": true,
  "schedule.runNow": true,
  "schedule.history": true,
  "suites.list": true,
  "suites.create": true,
  "suites.update": true,
  "suites.archive": true,
  "suites.open": true,
  "runtime.defaultReviewer": true,
  "runtime.listDecisionModels": true,
  "runtime.listReviewerModels": true,
  "runtime.listReviewerSamples": true,
  "runtime.testReviewerSample": true,
  "provider.listProviderPresets": true,
  "provider.describeProviders": true,
  "provider.describeProviderSetup": true,
  "provider.describeAccountStorage": true,
  "provider.prepareProvider": true,
  "provider.commitProvider": true,
  "provider.discardProvider": true,
  "provider.setCredential": true,
  "provider.listModelSettings": true,
  "provider.saveModelSettings": true,
  "provider.refreshUpstreamLimits": true,
  "provider.refreshModelsDev": true,
  "provider.removeSetupProvider": true,
  "provider.logoutProvider": true,
  "provider.describeSetupProvider": true,
  "provider.probeSetupProviderModels": true,
  "provider.updateSetupProvider": true,
  "provider.setProviderEnabled": true,
  "provider.setModelsEnabled": true,
  "provider.describeToggleImpact": true,
  "login.start": true,
  "login.startDraft": true,
  "login.submitManual": true,
  "login.cancel": true,
  "subagent.cancel": true,
  "subagent.diff": true,
  "subagent.worktrees": true,
  "subagent.deleteWorktree": true,
  "worktrees.describe": true,
  "worktrees.setPinned": true,
  "worktrees.delete": true,
  "worktrees.prune": true,
  "worktrees.restoreSnapshot": true,
  "review.start": true,
  "subagent.list": true,
  "subagent.readAttachment": true,
  "subagent.subscribe": true,
  "subagent.unsubscribe": true,
  "session.observe": true,
  "session.observeAttachment": true,
  "session.readArtifactChoices": true,
  "session.readArtifactChoiceItem": true,
  "session.submitArtifactChoices": true,
  "session.subscribe": true,
  "session.unsubscribe": true,
  "session.readAttachment": true,
  "session.getPageData": true,
  "session.setPageData": true,
  "session.deletePageData": true,
  "session.listPageDataKeys": true,
  "session.callPageModel": true,
  "session.respondPagePermission": true,
  "session.stopPageModel": true,
  "session.resolvePageComment": true,
  "session.submit": true,
  "session.enqueueInput": true,
  "session.updateInput": true,
  "session.cancelInput": true,
  "session.resumeInputs": true,
  "session.stopGoal": true,
  "session.cancelGoal": true,
  "session.resumeGoal": true,
  "session.approvePlan": true,
  "session.cancelPlan": true,
  "session.postToEnsemble": true,
  "session.removeEnsembleMember": true,
  "session.endEnsemble": true,
  "session.resolveThread": true,
  "session.sendToThread": true,
  "session.pendingInputs": true,
  "shell.tasks": true,
  "shell.output": true,
  "shell.kill": true,
  "session.respondPermission": true,
  "session.respondSubagentPermission": true,
  "session.respondQuestion": true,
  "session.setModel": true,
  "session.setAgent": true,
  "session.setPermissionPreset": true,
  "session.setReasoningEffort": true,
  "session.setShell": true,
  "session.compact": true,
  "session.rewindTargets": true,
  "session.turnChanges": true,
  "session.turnChangeDiff": true,
  "session.rewind": true,
  "session.state": true,
  "session.describeContext": true,
  "session.readExternalQuota": true,
  "session.reasoningEffortInfo": true,
  "session.shellInfo": true,
  "session.listShells": true,
  "session.visionInfo": true,
  "session.mcpServers": true,
  "session.readAppResource": true,
  "session.callAppTool": true,
  "session.listAppSurfaces": true,
  "session.fileIndex": true,
  "session.readFile": true,
  "session.resolveFiles": true,
  "session.readInputHistory": true,
  "session.recordInputHistory": true,
  "session.close": true,
  "session.interrupt": true,
  "session.open": true,
  "session.abort": true,
};

/** 全部请求方法名（`RpcMethods` 增删方法而这里没跟着改，编译失败） */
export const RPC_METHOD_NAMES = Object.keys(METHOD_TABLE) as RpcMethodName[];
