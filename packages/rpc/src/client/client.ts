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
  SkillImportInput,
  SkillImportOutput,
  SkillsDescription,
  SuiteRecord,
  UpdateSuiteInput,
} from "@nocturne/core";
/**
 * RPC 客户端（ADR-0044）：类型化封装。运行时只依赖 `@nocturne/core/protocol`，
 * 对 `@nocturne/core` 只有类型导入（由 dependency-cruiser 规则强制），桌面端前端
 * 打包不会带进 Node 代码。
 */
import {
  createSessionView,
  reduceSessionView,
  type SessionReadSnapshot,
  type SessionSnapshotObserver,
  type SessionView,
  type ExternalSessionQuota,
  type RuntimeEvent,
  type PageModelInput,
  type PagePermissionReply,
  type DurableEvent,
  type SubagentObservation,
  type SubagentObserver,
  type SubagentSummary,
  type UsageStats,
} from "@nocturne/core/protocol";
import type {
  ExternalAgentOverview,
  ExternalAgentPrepareResult,
  ExternalAgentProbeInput,
  ExternalAgentProbeResult,
  ExternalAgentSaveInput,
  ExternalAgentSessionGroup,
  ExternalAgentsDescription,
  HooksDescription,
  McpProbeInput,
  McpProbeResult,
  McpSaveInput,
  McpServerOverview,
  ScheduleHistoryEntry,
  ScheduleListResult,
  ScheduleRunNowResult,
  ScheduleSaveInput,
  ScheduleTaskOverview,
  AccountStorageSetup,
  AddProviderResult,
  CreateSessionOptions,
  FileIndexEntry,
  FileRefResolution,
  DecisionModelConfig,
  JevEndpoint,
  JevReviewerConfig,
  ReviewerSampleInfo,
  ReviewerSampleResult,
  ModelInfo,
  ModelRef,
  ModelRole,
  ModelRoleInfo,
  ModelSettingsPatch,
  ModelSettingsView,
  PermissionReply,
  PrepareProviderResult,
  ProviderEntryConfig,
  ProviderOverview,
  ProviderPreset,
  ProviderSetupDescription,
  UpdateSetupProviderPatch,
  UpdateSetupProviderResult,
  UpstreamModelEntry,
  QuestionReply,
  ReasoningEffort,
  RewindMode,
  RewindTarget,
  SessionRewoundPayload,
  ReadAttachmentResult,
  LocalFileContent,
  PendingInputMode,
  PendingInputPatch,
  PendingInputsSnapshot,
  SettingItem,
  SettingsPatch,
  SubmitInput,
  EnsembleUnmergedWorktree,
  ToggleImpact,
  TurnEndReason,
} from "@nocturne/core";

import {
  encodeMessage,
  isRpcId,
  parseLine,
  RPC_CODE_NAMES,
  RPC_PROTOCOL_VERSION,
  type RpcErrorData,
  type RpcErrorObject,
  type RpcId,
} from "../shared/jsonrpc.js";
import type {
  AgentProcessInfo,
  CompressionAlgorithm,
  ContextSummary,
  InitializeResult,
  LoginCompleted,
  LoginStarted,
  PrepareProviderParams,
  ProvidersDescribed,
  ComputerDescription,
  RpcMethodName,
  RpcParams,
  RpcResult,
  RpcServerNotifications,
  SessionFileContent,
  SessionHistoryBoundary,
  SessionOpened,
  SessionStateSummary,
  SitesDescription,
} from "../shared/methods.js";
import type { LineTransport } from "../shared/transport.js";

/**
 * 调用失败。`code` 是进程内错误的字符串码（`session_busy`、`unknown_request` 等，
 * 来自响应的 `data.code`），客户端按它分支，与进程内按 `error.code` 分支等价；
 * `message` 是原文案；`rpcCode` 是 JSON-RPC 数字码。
 */
export class RpcError extends Error {
  readonly code: string;
  readonly rpcCode: number;
  /** 原始错误类名（RuntimeCommandError、SessionError……） */
  readonly errorName: string | undefined;
  /** ProviderSetupError 的表单字段名（-32005，data.field）；客户端据此标输入框 */
  readonly field: string | undefined;
  /** ADR-0054：invalid_model 的停用来源（data.disabled），供「重新启用」入口判断 */
  readonly disabled: "provider" | "model" | undefined;
  /** ADR-0054：不可用的模型引用（data.model） */
  readonly model: ModelRef | undefined;
  /**
   * ADR-0054 §3 双重停用（data.providerDisabled）：disabled === "model" 且其服务商
   * 也被停用时为 true；一键重新启用需同时恢复服务商与模型
   */
  readonly providerDisabled: boolean | undefined;
  /** 文件过大（file_too_large）或二进制（file_binary）时的原始文件字节大小（data.bytes） */
  readonly bytes: number | undefined;
  /** 原始 error.data 载荷 */
  readonly data: RpcErrorData | undefined;

  constructor(
    code: string,
    message: string,
    rpcCode = 0,
    errorName?: string,
    field?: string,
    disabled?: "provider" | "model",
    model?: ModelRef,
    providerDisabled?: boolean,
    bytes?: number,
    data?: RpcErrorData,
  ) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.rpcCode = rpcCode;
    this.errorName = errorName;
    this.field = field;
    this.disabled = disabled;
    this.model = model;
    this.providerDisabled = providerDisabled;
    this.bytes = bytes;
    this.data = data;
  }

  static fromObject(error: RpcErrorObject): RpcError {
    return new RpcError(
      error.data?.code ?? RPC_CODE_NAMES[error.code] ?? "server_error",
      error.message,
      error.code,
      error.data?.name,
      error.data?.field,
      error.data?.disabled,
      error.data?.model,
      error.data?.providerDisabled,
      error.data?.bytes,
      error.data,
    );
  }
}

export interface RpcClientOptions {
  clientName: string;
  /** 能否回复权限与提问请求，默认 true；false 时服务端按非交互规则处理 */
  interactive?: boolean;
  /** 声明客户端支持的下行压缩算法（仅远程连接传入）；服务端选定后在 initialize 响应处理时同步启用解压 */
  compression?: CompressionAlgorithm[] | undefined;
  /** 外部 agent（MCP 桥）握手时附带的进程信息（ADR-0074 §3） */
  processInfo?: AgentProcessInfo | undefined;
}

export type EventListener = (event: RuntimeEvent) => void;

export interface SubscribeOptions {
  /** 只要 seq 大于它的持久事件的回放；默认 0（全部） */
  afterSeq?: number;
  boundary?: SessionHistoryBoundary;
}

export interface Subscription {
  /** 回放与实时衔接完成时已推送的最后一个持久事件的 seq */
  lastSeq: number;
  /** 停止交付并通知服务端停推（已被后来的订阅替换时无操作） */
  unsubscribe(): Promise<void>;
}

/** 与进程内 `RuntimeSession` 同名的方法，全部异步化；`sessionId` 已绑定 */
export interface RpcSession {
  listGrants(): Promise<RpcResult<"session.listGrants">>;
  revokeGrant(input: Omit<RpcParams<"session.revokeGrant">, "sessionId">): Promise<void>;
  revokeAllGrants(): Promise<void>;
  describeSkills(): Promise<SkillsDescription>;
  describeExternalAgents(): Promise<ExternalAgentsDescription>;
  readonly id: string;
  /**
   * 订阅：先回放 afterSeq 之后的持久事件，再接实时事件（持久与临时都推）。
   * 同一会话同一时刻只有一路订阅，再次调用替换之前的监听器；需要多个消费者时用 `RpcClient.onEvent` 分发。
   */
  subscribe(listener: EventListener, options?: SubscribeOptions): Promise<Subscription>;
  readAttachment(file: string): Promise<ReadAttachmentResult>;
  onEvent(listener: EventListener): () => void;
  getPageData(page: string, key: string): Promise<unknown>;
  setPageData(page: string, key: string, value: unknown): Promise<void>;
  deletePageData(page: string, key: string): Promise<void>;
  listPageDataKeys(page: string): Promise<string[]>;
  callPageModel(page: string, input: PageModelInput): Promise<string>;
  respondPagePermission(page: string, requestId: string, reply: PagePermissionReply): Promise<void>;
  stopPageModel(page: string): Promise<void>;
  resolvePageComment(page: string, comment: string): Promise<void>;
  /** 挂到 Turn 结束，结果与进程内 `submit()` 的 resolve 时机相同 */
  submit(input: SubmitInput): Promise<TurnEndReason>;
  /**
   * 待发输入（ADR-0070）：Turn 进行中提交插话或排队输入；空闲时与 submit
   * 等价并返回 `queued: false`。子会话以 invalid_command 拒绝。
   */
  enqueueInput(
    mode: PendingInputMode,
    input: SubmitInput,
  ): Promise<{ id: string; queued: boolean }>;
  /** 编辑待发输入：只替换文本，mode 可切换插话/排队；已消费以 input_consumed 拒绝 */
  updateInput(id: string, patch: PendingInputPatch): Promise<void>;
  /** 撤回待发输入；已消费以 input_consumed 拒绝 */
  cancelInput(id: string): Promise<void>;
  /** 解除暂停；空闲时立即发出队首 */
  resumeInputs(): Promise<void>;
  /** 停止目标（ADR-0076） */
  stopGoal(): Promise<void>;
  /** 取消目标并中断进行中的 Turn。 */
  cancelGoal(): Promise<void>;
  /** 继续目标；空闲时开新 Turn，结束时返回（ADR-0076） */
  resumeGoal(): Promise<void>;
  /** 批准计划；开新 Turn，结束时返回（ADR-0076） */
  approvePlan(): Promise<void>;
  /** 放弃计划（ADR-0076） */
  cancelPlan(): Promise<void>;
  /** 在活动 Ensemble 留言板发帖（ADR-0089） */
  postToEnsemble(input: { text: string }): Promise<{ number: number; recipients: string[] }>;
  /** 移除活动 Ensemble 成员（ADR-0089） */
  removeEnsembleMember(input: string | { name: string }): Promise<void>;
  /** 结束活动 Ensemble（ADR-0089） */
  endEnsemble(): Promise<{ unmerged: EnsembleUnmergedWorktree[] }>;
  /** 组曲总览：标记指定线程完成或重新打开（ADR-0097 §3.6） */
  resolveThread(input: { thread: string; reopen?: boolean | undefined }): Promise<void>;
  /** 组曲总览：用户绕过指挥直接向线程发消息（ADR-0097 §3.6） */
  sendToThread(input: { thread: string; text: string }): Promise<void>;
  /** 待发输入快照（`input.pending` 是临时事件，订阅后用它对齐） */
  pendingInputs(): Promise<PendingInputsSnapshot>;
  shellTasks(): Promise<RpcResult<"shell.tasks">>;
  shellOutput(taskId: string, offset?: number): Promise<RpcResult<"shell.output">>;
  shellKill(taskId: string): Promise<void>;
  /** 中断运行中的 Turn（通知，无应答）；submit 随后以 aborted 返回 */
  interrupt(): void;
  respondPermission(requestId: string, reply: PermissionReply): Promise<void>;
  respondSubagentPermission(
    childSessionId: string,
    requestId: string,
    reply: PermissionReply,
  ): Promise<void>;
  respondQuestion(requestId: string, reply: QuestionReply): Promise<void>;
  setModel(model: string | ModelRef): Promise<void>;
  setAgent(input: {
    recipe: string;
    model?: string | undefined;
    reasoningEffort?: ReasoningEffort | undefined;
  }): Promise<void>;
  setPermissionPreset(name: string): Promise<void>;
  setReasoningEffort(level: string): Promise<void>;
  setShell(kind: string): Promise<void>;
  /**
   * 手动压缩（ADR-0123 修订）：空闲立即执行；Turn 进行中进入待发列表排队，
   * 本轮 done 后按待发顺序执行。Promise 挂到压缩实际结算：完成 resolve，
   * 失败/被停止/排队中被撤回按相应错误拒绝。压缩进行中或待发已有压缩
   * 条目时以 compaction_in_progress 拒绝重复提交。
   */
  compact(): Promise<void>;
  rewindTargets(): Promise<RewindTarget[]>;
  turnChanges(): Promise<RpcResult<"session.turnChanges">>;
  turnChangeDiff(seq: number, path: string): Promise<RpcResult<"session.turnChangeDiff">>;
  rewind(targetSeq: number, mode: RewindMode): Promise<SessionRewoundPayload["files"]>;
  state(): Promise<SessionStateSummary>;
  describeContext(): Promise<ContextSummary>;
  readExternalQuota(): Promise<ExternalSessionQuota | null>;
  reasoningEffortInfo(): Promise<RpcResult<"session.reasoningEffortInfo">>;
  shellInfo(): Promise<RpcResult<"session.shellInfo">>;
  listShells(): Promise<RpcResult<"session.listShells">>;
  visionInfo(): Promise<RpcResult<"session.visionInfo">>;
  mcpServers(): Promise<RpcResult<"session.mcpServers">>;
  readAppResource(input: {
    pluginId: string;
    serverId: string;
    uri: string;
  }): Promise<RpcResult<"session.readAppResource">>;
  callAppTool(input: {
    pluginId: string;
    serverId: string;
    tool: string;
    arguments?: Record<string, unknown> | undefined;
  }): Promise<RpcResult<"session.callAppTool">>;
  listAppSurfaces(): Promise<RpcResult<"session.listAppSurfaces">>;
  fileIndex(): Promise<FileIndexEntry[]>;
  /** 只读读取本会话工作区内、且在 `fileIndex` 可见范围内的文本文件 */
  readFile(path: string): Promise<SessionFileContent>;
  /**
   * 回答内文件引用存在性检查（U-09，方案 A）：只读，按工作区解析路径。
   * 越界路径照常返回绝对路径与 exists，由客户端决定入口。
   */
  resolveFiles(paths: string[]): Promise<FileRefResolution[]>;
  readInputHistory(): Promise<string[]>;
  recordInputHistory(text: string): Promise<void>;
  close(): Promise<void>;
}

/** 与进程内 `Runtime` 同名的方法；`undefined` 的返回在线上是 `null`，这里还原 */
export interface RpcRuntime {
  listGrantWorkspaces(): Promise<RpcResult<"grants.workspaces">>;
  listGrants(input: RpcParams<"grants.list">): Promise<RpcResult<"grants.list">>;
  revokeGrant(input: RpcParams<"grants.revoke">): Promise<void>;
  revokeAllGrants(input: RpcParams<"grants.revokeAll">): Promise<void>;
  describeProject(
    input: RpcParams<"grants.describeProject">,
  ): Promise<RpcResult<"grants.describeProject">>;
  setWorkspaceTrusted(input: RpcParams<"grants.setTrusted">): Promise<void>;
  describeExternalAgents(input?: {
    workspaceRoot?: string | undefined;
  }): Promise<ExternalAgentsDescription>;
  describeProjectSubagents(input?: {
    workspaceRoot?: string | undefined;
  }): Promise<ProjectSubagentsDescription>;
  saveExternalAgent(input: ExternalAgentSaveInput): Promise<ExternalAgentOverview>;
  deleteExternalAgent(input: { name: string }): Promise<void>;
  setExternalAgentEnabled(input: { name: string; enabled: boolean }): Promise<void>;
  probeExternalAgent(input: ExternalAgentProbeInput): Promise<ExternalAgentProbeResult>;
  prepareExternalAgent(input: { name: string }): Promise<ExternalAgentPrepareResult>;
  listExternalAgentSessionGroups(input?: {
    refresh?: boolean | undefined;
  }): Promise<ExternalAgentSessionGroup[]>;
  readExternalAgentQuota(input: { name: string }): Promise<ExternalSessionQuota | null>;
  describeSkills(input?: { workspaceRoot?: string | undefined }): Promise<SkillsDescription>;
  setSkillEnabled(input: { name: string; enabled: boolean }): Promise<{ affectedSessions: number }>;
  /**
   * 导入技能（U-08）：预检返回候选与冲突，执行时带逐项决定。
   * 写入经 Core，客户端不直接写技能目录。
   */
  importSkills(input: SkillImportInput): Promise<SkillImportOutput>;
  describePlugins(): Promise<PluginsDescription>;
  listMarketplaces: Runtime["listMarketplaces"];
  addMarketplace: Runtime["addMarketplace"];
  refreshMarketplace: Runtime["refreshMarketplace"];
  removeMarketplace: Runtime["removeMarketplace"];
  listMarketplacePlugins: Runtime["listMarketplacePlugins"];
  installMarketplacePlugin: Runtime["installMarketplacePlugin"];
  updatePlugin: Runtime["updatePlugin"];
  setPluginConfig: Runtime["setPluginConfig"];
  setPluginEnabled(input: { id: string; enabled: boolean }): Promise<{ affectedSessions: number }>;
  installLocalPlugin(input: { path: string }): Promise<PluginOverview>;
  uninstallPlugin(input: { id: string }): Promise<{ affectedSessions: number }>;
  describeMemory(input?: {
    workspaceRoot?: string | undefined;
    suiteId?: string | undefined;
    assistantId?: string | undefined;
  }): Promise<MemoryDescription>;
  readMemory(input: ReadMemoryInput): Promise<MemoryEntry>;
  deleteMemory(input: DeleteMemoryInput): Promise<void>;
  clearMemory(input: ClearMemoryInput): Promise<void>;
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
  probeMcpServer(input: McpProbeInput): Promise<McpProbeResult>;
  /** 定时任务（ADR-0064）；变化经 `onNotification("schedule.changed")` 通知 */
  getAssistant: Runtime["getAssistant"];
  createAssistant: Runtime["createAssistant"];
  setAssistantImage: Runtime["setAssistantImage"];
  readAssistantImage: Runtime["readAssistantImage"];
  updateAssistant: Runtime["updateAssistant"];
  saveAssistantTask(input: RpcParams<"assistant.saveTask">): Promise<ScheduleTaskOverview>;
  listAssistantMemory(input: { id: string }): Promise<{ entries: MemoryEntryMeta[] }>;
  readAssistantMemory(input: { id: string; name: string }): Promise<MemoryEntry>;
  deleteAssistantMemory(input: { id: string; name: string }): Promise<void>;
  setPlainWorkspace(directory: string): Promise<void>;
  deleteAssistant: Runtime["deleteAssistant"];
  listAssistantParts: Runtime["listAssistantParts"];
  /** 聊天软件连接；状态经 `onNotification("assistant.chatsChanged")` 通知 */
  listAssistantChats: Runtime["listAssistantChats"];
  /** 二维码和进度经 `onNotification("assistant.chatPairing")` 通知，`pairingId` 由调用方生成 */
  startAssistantChatPairing(input: { platform: string; pairingId: string }): Promise<void>;
  submitAssistantChatPairingCode(input: { pairingId: string; code: string }): Promise<boolean>;
  cancelAssistantChatPairing(input: { pairingId: string }): Promise<void>;
  disconnectAssistantChat: Runtime["disconnectAssistantChat"];
  setAssistantChatBriefing: Runtime["setAssistantChatBriefing"];
  listSchedules(): Promise<ScheduleListResult>;
  saveSchedule(input: ScheduleSaveInput): Promise<ScheduleTaskOverview>;
  deleteSchedule(input: { id: string }): Promise<void>;
  runSchedule(input: { id: string }): Promise<ScheduleRunNowResult>;
  scheduleHistory(input: { id: string }): Promise<ScheduleHistoryEntry[]>;
  /** 组曲管理（ADR-0097 §3.6） */
  listSuites(filter?: { includeArchived?: boolean | undefined }): Promise<SuiteRecord[]>;
  createSuite(input: CreateSuiteInput): Promise<SuiteRecord>;
  updateSuite(input: UpdateSuiteInput): Promise<SuiteRecord>;
  archiveSuite(id: string): Promise<void>;
  openSuite(
    id: string,
    options?: { model?: string | ModelRef; force?: boolean },
  ): Promise<{ opened: SessionOpened; session: RpcSession }>;
  listSessions(filter?: {
    cwd?: string;
    includeSubagents?: boolean;
    includeSuiteCoordinators?: boolean;
    includeArchived?: boolean;
  }): Promise<RpcResult<"runtime.listSessions">>;
  searchSessions(
    input: RpcParams<"runtime.searchSessions">,
  ): Promise<RpcResult<"runtime.searchSessions">>;
  listPages(input?: RpcParams<"runtime.listPages">): Promise<RpcResult<"runtime.listPages">>;
  listPageProjects(
    input?: RpcParams<"runtime.listPageProjects">,
  ): Promise<RpcResult<"runtime.listPageProjects">>;
  getPage(input: RpcParams<"runtime.getPage">): Promise<RpcResult<"runtime.getPage">["page"]>;
  getArtifactThumbnail(input: {
    artifactId: string;
    updatedAt: string;
  }): Promise<Uint8Array | undefined>;
  saveArtifactThumbnail(input: {
    artifactId: string;
    updatedAt: string;
    data: Uint8Array;
  }): Promise<void>;
  openArtifactView(
    input: RpcParams<"openArtifact.openView">,
  ): Promise<RpcResult<"openArtifact.openView">>;
  resolveLocalArtifactUrl(
    input: RpcParams<"openArtifact.resolveLocalUrl">,
  ): Promise<RpcResult<"openArtifact.resolveLocalUrl">>;
  openArtifactEmbedOrigins(): Promise<RpcResult<"openArtifact.embedOrigins">>;
  openArtifactSites(
    input: RpcParams<"openArtifact.sites">,
  ): Promise<RpcResult<"openArtifact.sites">>;
  setOpenArtifactTheme(input: RpcParams<"openArtifact.setTheme">): Promise<void>;
  closeOpenArtifactView(input: RpcParams<"openArtifact.closeView">): Promise<void>;
  workspaceBranches: Runtime["workspaceBranches"];
  switchBranch: Runtime["switchBranch"];
  usageStats(input: { days?: number }): Promise<UsageStats>;
  /**
   * createSession 可携带 cwd/workspaceRoot（ADR-0051）：单后台模式下
   * 会话按自己的工作区创建；缺省为后台启动目录。
   */
  createSession(
    options: Omit<CreateSessionOptions, "interactive" | "schedule">,
  ): Promise<{ opened: SessionOpened; session: RpcSession }>;
  resumeSession(
    id: string,
    options?: { model?: string | ModelRef; force?: boolean },
  ): Promise<{ opened: SessionOpened; session: RpcSession }>;
  forkSession(id: string, options?: { targetSeq?: number }): Promise<string>;
  listImportableSessions: Runtime["listImportableSessions"];
  importSession: Runtime["importSession"];
  renameSession(sessionId: string, title: string): Promise<void>;
  archiveSession(sessionId: string): Promise<void>;
  unarchiveSession(sessionId: string): Promise<void>;
  sessionPullRequests: Runtime["sessionPullRequests"];
  removeSessionPullRequest: Runtime["removeSessionPullRequest"];
  setSessionPullRequestAutoArchive: Runtime["setSessionPullRequestAutoArchive"];
  /** 取消本父会话运行中的后台子代理（ADR-0073），结果照常交付 cancelled */
  cancelSubagent(input: { parentSessionId: string; childSessionId: string }): Promise<void>;
  readSubagentDiff: Runtime["readSubagentDiff"];
  listSubagentWorktrees: Runtime["listSubagentWorktrees"];
  deleteSubagentWorktree: Runtime["deleteSubagentWorktree"];
  describeManagedWorktrees: Runtime["describeManagedWorktrees"];
  setManagedWorktreePinned: Runtime["setManagedWorktreePinned"];
  deleteManagedWorktrees: Runtime["deleteManagedWorktrees"];
  pruneManagedWorktrees: Runtime["pruneManagedWorktrees"];
  restoreWorktreeSnapshot: Runtime["restoreWorktreeSnapshot"];
  startReview: Runtime["startReview"];
  /**
   * 只读发现父会话的直接内置子会话（含已结束；ADR-0060 第 4 轮，rpc.md 4.1）。
   * 不要求打开父会话。参数既可传 id，也可传与进程内 `Runtime.listSubagents` 相同的对象。
   */
  listSubagents(parent: string | { parentSessionId: string }): Promise<SubagentSummary[]>;
  /** 读取子会话自己的持久事件登记过的图片附件（只读，不打开 child）；字节已解码 */
  readSubagentAttachment(input: {
    parentSessionId: string;
    childSessionId: string;
    file: string;
  }): Promise<ReadAttachmentResult>;
  /**
   * 只读观察一个直接子会话：先交付 afterSeq 之后的持久事件，再接实时（持久与临时都推）。
   * 自然结束时 `observer.onEnd` 至多一次，**可先于本方法的返回**（回放期间结束，或快照读完）；
   * 返回的观察对象不是 RpcSession，没有任何命令入口。同一 (parent, child) 再次观察会替换旧观察，
   * 旧观察的迟到消息被丢弃；连接断开时不回调 onEnd（客户端用 `RpcClient.closed` 感知）。
   * `unsubscribe` 幂等，不产生 onEnd，也不关闭子会话。
   */
  observeSubagent(
    input: { parentSessionId: string; childSessionId: string; afterSeq?: number | undefined },
    observer: SubagentObserver,
  ): Promise<SubagentObservation>;
  /**
   * 顶层会话只读快照观察（ADR-0099、rpc.md 4.2）：不打开会话、不取锁、不修复日志；
   * 持久事件经 `observer.onEvent` 交付完毕后返回高水位与工作区元数据。
   */
  observeSession(
    input: { sessionId: string; afterSeq?: number | undefined },
    observer: SessionSnapshotObserver,
  ): Promise<SessionReadSnapshot>;
  /** 只读读取顶层会话持久事件登记过的附件，不打开会话、不取锁；字节已解码 */
  readSessionAttachment(input: { sessionId: string; file: string }): Promise<ReadAttachmentResult>;
  readArtifactChoices(
    input: RpcParams<"session.readArtifactChoices">,
  ): Promise<RpcResult<"session.readArtifactChoices">>;
  readArtifactChoiceItem(
    input: RpcParams<"session.readArtifactChoiceItem">,
  ): Promise<ReadAttachmentResult>;
  submitArtifactChoices(
    input: RpcParams<"session.submitArtifactChoices">,
  ): Promise<RpcResult<"session.submitArtifactChoices">>;
  /**
   * workspaceRoot（ADR-0051）：下列方法可带 `workspaceRoot` 指定按哪个工作区
   * 合并配置层；缺省为后台启动目录。
   */
  listModels(input?: {
    workspaceRoot?: string | undefined;
    includeDisabled?: boolean | undefined;
  }): Promise<ModelInfo[]>;
  defaultModel(input?: { workspaceRoot?: string | undefined }): Promise<ModelRef | undefined>;
  /** recent-models.json（全局偏好，无工作区维度） */
  listRecentModels(): Promise<ModelRef[]>;
  describeSettings(input?: { workspaceRoot?: string | undefined }): Promise<SettingItem[]>;
  listShells(input?: {
    workspaceRoot?: string | undefined;
  }): Promise<RpcResult<"runtime.listShells">>;
  /** 面板「文件」标签读取本机文件（ADR-0060）：只收绝对路径；图片字节已解码 */
  readFile(path: string): Promise<LocalFileContent>;
  setShellSetting(
    kind: string,
    input?: { workspaceRoot?: string | undefined },
  ): Promise<SettingItem[]>;
  updateSettings(
    patch: SettingsPatch,
    options?: {
      reviewerKey?: string;
      decisionModelKey?: string;
      workspaceRoot?: string | undefined;
    },
  ): Promise<SettingItem[]>;
  setDefaultModel(
    model: string,
    reasoningEffort: ReasoningEffort | null,
    options?: { workspaceRoot?: string | undefined },
  ): Promise<SettingItem[]>;
  describeModelRoles(input?: { workspaceRoot?: string | undefined }): Promise<ModelRoleInfo[]>;
  setModelRole(
    role: ModelRole,
    ref: string | null,
    options?: { workspaceRoot?: string | undefined },
  ): Promise<SettingItem[]>;
  getPreference(key: string): Promise<string | undefined>;
  setPreference(key: string, value: string | undefined): Promise<void>;
  listReviewerProviders(input?: {
    workspaceRoot?: string | undefined;
  }): Promise<ProviderOverview[]>;
  /** 从磁盘重新加载配置并替换注册表；完成前先收到 onProvidersChanged */
  reloadConfig(): Promise<void>;
  defaultReviewer(
    endpoint: JevEndpoint,
    baseURL?: string,
    input?: { workspaceRoot?: string | undefined },
  ): Promise<JevReviewerConfig>;
  listDecisionModels(
    decisionModel: DecisionModelConfig,
    input?: { workspaceRoot?: string | undefined },
  ): Promise<{ models: string[]; warning?: string }>;
  listReviewerModels(
    reviewer: JevReviewerConfig,
    input?: { workspaceRoot?: string | undefined },
  ): Promise<{ models: string[]; warning?: string }>;
  /** 内置审查样例的说明与期望（ADR-0057 §8） */
  listReviewerSamples(): Promise<ReviewerSampleInfo[]>;
  /** 用已保存的审查器配置跑一条样例；客户端逐条调用并自行汇总命中率 */
  testReviewerSample(
    sampleId: string,
    input?: { workspaceRoot?: string | undefined },
  ): Promise<ReviewerSampleResult>;
}

/**
 * 服务商配置（provider-setup.md 第 6 节、rpc.md 3.3）：方法名与 Core 数据接口一致。
 * 写操作由服务端串行执行"变更 → 重载 → providersChanged"，所以响应返回时
 * `runtime.listModels()` 读到的已是新值；响应之前先收到 `onProvidersChanged`。
 */
export interface RpcProvider {
  listProviderPresets(): Promise<ProviderPreset[]>;
  describeProviders(input?: { workspaceRoot?: string | undefined }): Promise<ProvidersDescribed>;
  describeProviderSetup(presetId: string): Promise<ProviderSetupDescription>;
  /** 无系统凭据后端且为账号型登录时返回保存位置描述；否则 undefined */
  describeAccountStorage(providerId: string): Promise<AccountStorageSetup | undefined>;
  /** 校验 + 获取模型列表并暂存草稿（draftId 绑定服务端配置对象，15 分钟过期）；不落盘 */
  prepareProvider(input: PrepareProviderParams): Promise<PrepareProviderResult>;
  /** 保存草稿（可带手填模型 ID）；失败可重试同一 draftId */
  commitProvider(draftId: string, manualModelId?: string): Promise<AddProviderResult>;
  discardProvider(draftId: string): Promise<void>;
  setCredential(providerId: string, key: string): Promise<void>;
  listModelSettings(
    providerId: string,
    input?: { workspaceRoot?: string | undefined },
  ): Promise<ModelSettingsView[]>;
  saveModelSettings(
    providerId: string,
    modelId: string,
    patch: ModelSettingsPatch,
    input?: { workspaceRoot?: string | undefined },
  ): Promise<void>;
  /** 重新获取上游模型列表与限额；返回提示文案或 undefined */
  refreshUpstreamLimits(providerId: string): Promise<string | undefined>;
  /** 刷新 models.dev 缓存；返回提示文案或 undefined */
  refreshModelsDev(): Promise<string | undefined>;
  /** 删除向导条目及凭据；本连接任一会话正在使用时拒绝（provider_in_use） */
  removeSetupProvider(providerId: string): Promise<void>;
  /**
   * 启停服务商（ADR-0054）：写 settings.json 的 disabledProviders；响应之前
   * 先收到 onProvidersChanged，listModels/describeProviders 读到的已是新值。
   */
  setProviderEnabled(provider: string, enabled: boolean): Promise<void>;
  /** 批量启停某服务商下的模型（models 为模型 id） */
  setModelsEnabled(provider: string, models: string[], enabled: boolean): Promise<void>;
  /** 停用前的影响面：受影响的打开会话数、默认模型、模型角色（models 省略 = 整个服务商） */
  describeToggleImpact(provider: string, models?: string[]): Promise<ToggleImpact>;
  logoutProvider(providerId: string): Promise<void>;
  /**
   * 编辑自定义服务商（U-07）：现读 providers.json 条目原文给编辑表单预填；
   * 条目不在向导层时为 null。
   */
  describeSetupProvider(providerId: string): Promise<ProviderEntryConfig | null>;
  /**
   * 用候选配置发一次 GET /models（不写任何东西，凭据按条目现有规则解析）；
   * 失败抛错，由界面决定是否「仍然保存」。
   */
  probeSetupProviderModels(params: {
    providerId: string;
    type: "openai-compatible" | "anthropic";
    baseURL?: string;
    headers?: Record<string, string>;
  }): Promise<{ models: UpstreamModelEntry[] }>;
  /**
   * 保存自定义条目编辑（id 锁定；显示名/Base URL/协议/请求头可改；
   * patch.models 存在时同时更新模型清单）。只对 providers.json 里的自定义条目开放。
   */
  updateSetupProvider(
    providerId: string,
    patch: UpdateSetupProviderPatch,
  ): Promise<UpdateSetupProviderResult>;
}

/**
 * 登录会话（rpc.md 3.4）：start/startDraft 返回 `authorizeUrl`（浏览器由客户端打开）
 * 与 `loginId`，完成或失败经 `onLoginCompleted` 通知。`remote` 模式不占用本机
 * 回环端口；`accountStorage` 只在服务端没有系统凭据后端时需要。
 */
export interface RpcLogin {
  /** 已保存服务商重新登录/补登；loginId 由服务端生成 */
  start(params: {
    providerId: string;
    accountStorage?: "plaintext" | "memory";
    remote?: boolean;
  }): Promise<LoginStarted>;
  /** 表单里未保存的草稿登录；`name` 必填 */
  startDraft(params: {
    presetId: string;
    name: string;
    baseURL?: string;
    accountStorage?: "plaintext" | "memory";
    remote?: boolean;
  }): Promise<LoginStarted>;
  /** 粘贴回调 URL 或授权码（manualInput 为 "callback-url"/"code" 时） */
  submitManual(loginId: string, text: string): Promise<void>;
  /**
   * 进行中 → 取消（随后收到带 `cancelled` 的 login.completed）；
   * 已完成未提交的草稿登录 → 丢弃暂存凭据（无通知）
   */
  cancel(loginId: string): Promise<void>;
}

export interface RpcComputer {
  describe(): Promise<ComputerDescription>;
  setEnabled(enabled: boolean): Promise<ComputerDescription>;
  setCursor(cursor: boolean): Promise<ComputerDescription>;
  restart(): Promise<ComputerDescription>;
  runningApps(): Promise<RpcResult<"computer.runningApps">>;
  appIcon(app: RpcParams<"computer.appIcon">): Promise<RpcResult<"computer.appIcon">>;
  setPermission(input: RpcParams<"computer.setPermission">): Promise<ComputerDescription>;
  onChanged(handler: (description: ComputerDescription) => void): () => void;
}
export interface RpcSites {
  describe(): Promise<SitesDescription>;
  setPermission(input: RpcParams<"sites.setPermission">): Promise<SitesDescription>;
  onChanged(handler: (description: SitesDescription) => void): () => void;
}
export interface RpcClient {
  readonly supportsSessionHistoryBoundary?: boolean;
  readonly computer: RpcComputer;
  readonly sites: RpcSites;
  onNotification<M extends keyof RpcServerNotifications>(
    method: M,
    handler: (params: RpcServerNotifications[M]) => void,
  ): () => void;
  /** 握手：必须是第一个调用；协议版本不一致时抛 `protocol_version_mismatch` */
  initialize(): Promise<InitializeResult>;
  readonly runtime: RpcRuntime;
  /** 服务商配置（provider.* 方法） */
  readonly provider: RpcProvider;
  /** 登录会话（login.* 方法 + login.completed 通知） */
  readonly login: RpcLogin;
  /** 已打开会话的句柄（`createSession`/`resumeSession` 返回的就是它） */
  session(sessionId: string): RpcSession;
  /** 任意方法的类型化调用（上面的封装都建立在它上面） */
  call<M extends RpcMethodName>(method: M, params: RpcParams<M>): Promise<RpcResult<M>>;
  /** 收到任意会话的事件 */
  onEvent(handler: (sessionId: string, event: RuntimeEvent) => void): () => void;
  /**
   * 服务商配置变更完成（Runtime 已用重载后配置重建）：在对应写方法的
   * 响应之前到达一次。桌面端据此刷新服务商/模型相关视图。
   */
  onProvidersChanged(handler: () => void): () => void;
  /**
   * 设置成功写入或显式重载配置后，在对应请求的响应之前到达一次（ADR-0093）。
   * 客户端据此重读 `runtime.describeSettings()`。
   */
  onSettingsChanged(handler: () => void): () => void;
  /** 登录会话完成或失败（含取消）；绝不先于对应 start/startDraft 的返回到达 */
  onLoginCompleted(handler: (notification: LoginCompleted) => void): () => void;
  /** 请求服务端清理并退出，回复后关闭传输 */
  shutdown(): Promise<void>;
  /** 直接关闭传输（服务端按"连接断开"清理） */
  close(): void;
  /** 连接结束（对端关闭、进程退出、本端 close）时 resolve */
  readonly closed: Promise<void>;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: unknown): void;
  onResult?: ((value: unknown) => void) | undefined;
}

interface SubagentWatch {
  subscriptionId: string;
  parentSessionId: string;
  childSessionId: string;
  observer: SubagentObserver;
  /** 已退订或被同一 child 的新观察替换 */
  cancelled: boolean;
  /** 已收到 closed */
  ended: boolean;
}

const subagentPairKey = (parentSessionId: string, childSessionId: string): string =>
  `${parentSessionId}\u0000${childSessionId}`;

/** SubmitInput → 线上形状（submit / enqueueInput 共用，附件转 base64） */
function wireSubmitInput(input: SubmitInput): RpcParams<"session.submit"> {
  const attachments = input.attachments?.map((a) => ({
    data: encodeBase64(a.data),
    mimeType: a.mimeType,
    ...(a.label !== undefined ? { label: a.label } : {}),
    ...(a.source !== undefined ? { source: a.source } : {}),
  }));
  const pageComments =
    input.pageComments === undefined
      ? undefined
      : {
          page: input.pageComments.page,
          version: input.pageComments.version,
          title: input.pageComments.title,
          comments: input.pageComments.comments.map((c) =>
            c.replyTo !== undefined
              ? { replyTo: c.replyTo, note: c.note }
              : {
                  path: c.path,
                  text: c.text,
                  x: c.x,
                  y: c.y,
                  note: c.note,
                  ...(c.screenshot !== undefined
                    ? {
                        screenshot: {
                          data: encodeBase64(c.screenshot.data),
                          mimeType: c.screenshot.mimeType,
                          ...(c.screenshot.label !== undefined
                            ? { label: c.screenshot.label }
                            : {}),
                        },
                      }
                    : {}),
                },
          ),
        };
  return {
    ...(input.skill !== undefined ? { skill: input.skill } : {}),
    ...(input.delegate !== undefined ? { delegate: input.delegate } : {}),
    ...(input.workMode !== undefined ? { workMode: input.workMode } : {}),
    ...(input.text !== undefined ? { text: input.text } : {}),
    ...(input.content !== undefined ? { content: input.content } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
    ...(pageComments !== undefined ? { pageComments } : {}),
    ...(input.quotes?.length ? { quotes: input.quotes } : {}),
  } as RpcParams<"session.submit">;
}

export function createRpcClient(transport: LineTransport, options: RpcClientOptions): RpcClient {
  let nextId = 1;
  let isClosed = false;
  const pending = new Map<RpcId, Pending>();
  const sessionListeners = new Map<string, Set<EventListener>>();
  const globalListeners = new Set<(sessionId: string, event: RuntimeEvent) => void>();
  const providersChangedListeners = new Set<() => void>();
  const settingsChangedListeners = new Set<() => void>();
  const loginCompletedListeners = new Set<(n: LoginCompleted) => void>();
  const notificationListeners = new Map<string, Set<(params: never) => void>>();
  /** 子会话只读观察表：subscriptionId → 观察；pair 表用于「同一 child 再观察替换旧观察」 */
  const subagentWatches = new Map<string, SubagentWatch>();
  const subagentPairs = new Map<string, string>();
  const sessionObserves = new Map<
    string,
    { sessionId: string; onEvent: (event: DurableEvent) => void }
  >();
  let nextSubscriptionId = 1;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const connectionClosed = () => new RpcError("connection_closed", "与 Nocturne 后台的连接已断开");

  const dispatchEvent = (sessionId: string, event: RuntimeEvent): void => {
    for (const listener of [...(sessionListeners.get(sessionId) ?? [])]) {
      try {
        listener(event);
      } catch {
        // 订阅者异常不影响其他订阅者（events.md 第 6 节）
      }
    }
    for (const handler of [...globalListeners]) {
      try {
        handler(sessionId, event);
      } catch {
        // 同上
      }
    }
  };

  transport.onLine((line) => {
    if (line.trim() === "") return;
    const parsed = parseLine(line);
    if (parsed.kind === "error") return;
    const message = parsed.message;
    if (typeof message.method === "string" && !isRpcId(message.id)) {
      for (const handler of notificationListeners.get(message.method) ?? []) {
        try {
          handler(message.params as never);
        } catch {
          /* 监听器异常不影响其他监听器 */
        }
      }
    }
    const id = message.id;
    if (isRpcId(id) && ("result" in message || "error" in message)) {
      const entry = pending.get(id);
      if (entry === undefined) return;
      pending.delete(id);
      const error = message.error as RpcErrorObject | undefined;
      if (error !== undefined) entry.reject(RpcError.fromObject(error));
      else {
        entry.onResult?.(message.result);
        entry.resolve(message.result);
      }
      return;
    }
    if (message.method === "event") {
      const params = message.params as { sessionId?: unknown; event?: unknown } | undefined;
      if (typeof params?.sessionId === "string" && typeof params.event === "object") {
        dispatchEvent(params.sessionId, params.event as RuntimeEvent);
      }
    }
    if (message.method === "runtime.providersChanged") {
      for (const handler of [...providersChangedListeners]) {
        try {
          handler();
        } catch {
          // 监听器异常不影响其他监听器
        }
      }
    }
    if (message.method === "runtime.settingsChanged") {
      for (const handler of [...settingsChangedListeners]) {
        try {
          handler();
        } catch {
          // 监听器异常不影响其他监听器
        }
      }
    }
    if (message.method === "login.completed") {
      const params = message.params as LoginCompleted | undefined;
      if (typeof params?.loginId === "string") {
        for (const handler of [...loginCompletedListeners]) {
          try {
            handler(params);
          } catch {
            // 监听器异常不影响其他监听器
          }
        }
      }
    }
  });
  transport.onClose(() => {
    isClosed = true;
    subagentWatches.clear();
    subagentPairs.clear();
    sessionObserves.clear();
    for (const entry of pending.values()) entry.reject(connectionClosed());
    pending.clear();
    resolveClosed();
  });

  const call = <M extends RpcMethodName>(
    method: M,
    params: RpcParams<M>,
    onResult?: (value: RpcResult<M>) => void,
  ): Promise<RpcResult<M>> => {
    if (isClosed) return Promise.reject(connectionClosed());
    const id = nextId++;
    return new Promise<RpcResult<M>>((resolve, reject) => {
      pending.set(id, {
        resolve: resolve,
        reject,
        ...(onResult !== undefined ? { onResult: onResult as (value: unknown) => void } : {}),
      });
      try {
        transport.send(encodeMessage({ jsonrpc: "2.0", id, method, params }));
      } catch (error) {
        pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  const dropSubagentWatch = (watch: SubagentWatch): void => {
    if (subagentWatches.get(watch.subscriptionId) === watch) {
      subagentWatches.delete(watch.subscriptionId);
    }
    const pair = subagentPairKey(watch.parentSessionId, watch.childSessionId);
    if (subagentPairs.get(pair) === watch.subscriptionId) subagentPairs.delete(pair);
  };
  // 通知路由：按 subscriptionId 找观察；已替换/已退订/已结束的迟到消息直接丢弃
  const routeSubagent = <M extends "subagent.event" | "subagent.closed">(
    method: M,
    handler: (watch: SubagentWatch, params: RpcServerNotifications[M]) => void,
  ): void => {
    const listeners = notificationListeners.get(method) ?? new Set<(params: never) => void>();
    notificationListeners.set(method, listeners);
    listeners.add((params: RpcServerNotifications[M]) => {
      const watch = subagentWatches.get(params.subscriptionId);
      if (
        watch === undefined ||
        watch.cancelled ||
        watch.ended ||
        watch.parentSessionId !== params.parentSessionId ||
        watch.childSessionId !== params.childSessionId
      )
        return;
      handler(watch, params);
    });
  };
  routeSubagent("subagent.event", (watch, params) => {
    watch.observer.onEvent(params.event);
  });
  routeSubagent("subagent.closed", (watch, params) => {
    // 缓存终止状态：closed 可能先于 subscribe 响应到达，响应后也不能再当作 live
    watch.ended = true;
    dropSubagentWatch(watch);
    watch.observer.onEnd(params.end);
  });
  {
    const listeners =
      notificationListeners.get("session.observeEvent") ?? new Set<(params: never) => void>();
    notificationListeners.set("session.observeEvent", listeners);
    listeners.add((params: RpcServerNotifications["session.observeEvent"]) => {
      const watch = sessionObserves.get(params.observeId);
      if (watch?.sessionId !== params.sessionId) return;
      try {
        watch.onEvent(params.event as DurableEvent);
      } catch {
        // 观察者异常不影响连接
      }
    });
  }

  const notify = (method: string, params: unknown): void => {
    if (isClosed) return;
    transport.send(encodeMessage({ jsonrpc: "2.0", method, params }));
  };

  const sessionHandles = new Map<string, RpcSession>();
  const session = (sessionId: string): RpcSession => {
    const existing = sessionHandles.get(sessionId);
    if (existing !== undefined) return existing;
    const p = { sessionId };
    const handle: RpcSession = {
      id: sessionId,
      listGrants: () => call("session.listGrants", p),
      revokeGrant: async (input) => {
        await call("session.revokeGrant", { ...p, ...input });
      },
      revokeAllGrants: async () => {
        await call("session.revokeAllGrants", p);
      },
      async subscribe(listener, subscribeOptions) {
        // 同一会话同一时刻一个订阅：再次订阅替换之前的监听器（重连、换视图时用）。
        // 回放是推给"这一路订阅"的，保留旧监听器会让它收到重复的回放
        const listeners = new Set<EventListener>([listener]);
        sessionListeners.set(sessionId, listeners);
        try {
          const { lastSeq } = await call("session.subscribe", {
            ...p,
            afterSeq: subscribeOptions?.afterSeq ?? 0,
            ...(subscribeOptions?.boundary !== undefined
              ? { boundary: subscribeOptions.boundary }
              : {}),
          });
          return {
            lastSeq,
            async unsubscribe() {
              // 已被后来的订阅替换：什么都不做
              if (sessionListeners.get(sessionId) !== listeners) return;
              sessionListeners.delete(sessionId);
              if (!isClosed) await call("session.unsubscribe", p).catch(() => undefined);
            },
          };
        } catch (error) {
          if (sessionListeners.get(sessionId) === listeners) sessionListeners.delete(sessionId);
          throw error;
        }
      },
      async readAttachment(file) {
        const result = await call("session.readAttachment", { ...p, file });
        return { data: decodeBase64(result.data), mimeType: result.mimeType, bytes: result.bytes };
      },
      onEvent(listener) {
        const handle = (id: string, event: RuntimeEvent) => {
          if (id === sessionId) listener(event);
        };
        globalListeners.add(handle);
        return () => {
          globalListeners.delete(handle);
        };
      },
      async getPageData(page, key) {
        return (await call("session.getPageData", { ...p, page, key })).value;
      },
      async setPageData(page, key, value) {
        await call("session.setPageData", { ...p, page, key, value });
      },
      async deletePageData(page, key) {
        await call("session.deletePageData", { ...p, page, key });
      },
      listPageDataKeys: (page) => call("session.listPageDataKeys", { ...p, page }),
      callPageModel: (page, input) =>
        call("session.callPageModel", {
          ...p,
          page,
          prompt: input.prompt,
          system: input.system,
          maxTokens: input.maxTokens,
        }),
      async respondPagePermission(page, requestId, reply) {
        await call("session.respondPagePermission", { ...p, page, requestId, reply });
      },
      async stopPageModel(page) {
        await call("session.stopPageModel", { ...p, page });
      },
      async resolvePageComment(page, comment) {
        await call("session.resolvePageComment", { ...p, page, comment });
      },
      submit: async (input) => {
        return await call("session.submit", { ...p, ...wireSubmitInput(input) });
      },
      enqueueInput: async (mode, input) => {
        return await call("session.enqueueInput", { ...p, mode, ...wireSubmitInput(input) });
      },
      updateInput: async (id, patch) => {
        await call("session.updateInput", {
          ...p,
          id,
          ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
          ...(patch.input?.text !== undefined ? { text: patch.input.text } : {}),
        });
      },
      cancelInput: async (id) => {
        await call("session.cancelInput", { ...p, id });
      },
      resumeInputs: async () => {
        await call("session.resumeInputs", p);
      },
      stopGoal: async () => {
        await call("session.stopGoal", p);
      },
      cancelGoal: async () => {
        await call("session.cancelGoal", p);
      },
      resumeGoal: async () => {
        await call("session.resumeGoal", p);
      },
      approvePlan: async () => {
        await call("session.approvePlan", p);
      },
      cancelPlan: async () => {
        await call("session.cancelPlan", p);
      },
      postToEnsemble: (input) => call("session.postToEnsemble", { ...p, text: input.text }),
      removeEnsembleMember: async (input) => {
        const name = typeof input === "string" ? input : input.name;
        await call("session.removeEnsembleMember", { ...p, name });
      },
      endEnsemble: () => call("session.endEnsemble", p),
      resolveThread: async (input) => {
        await call("session.resolveThread", { ...p, ...input });
      },
      sendToThread: async (input) => {
        await call("session.sendToThread", { ...p, ...input });
      },
      pendingInputs: () => call("session.pendingInputs", p),
      shellTasks: () => call("shell.tasks", p),
      shellOutput: (taskId, offset) =>
        call("shell.output", { ...p, taskId, ...(offset !== undefined ? { offset } : {}) }),
      shellKill: async (taskId) => {
        await call("shell.kill", { ...p, taskId });
      },
      interrupt: () => {
        notify("session.interrupt", p);
      },
      respondPermission: async (requestId, reply) => {
        await call("session.respondPermission", { ...p, requestId, reply });
      },
      respondSubagentPermission: async (childSessionId, requestId, reply) => {
        await call("session.respondSubagentPermission", {
          ...p,
          childSessionId,
          requestId,
          reply,
        });
      },
      respondQuestion: async (requestId, reply) => {
        await call("session.respondQuestion", {
          ...p,
          requestId,
          reply: {
            answers: reply.answers.map((a) =>
              "declined" in a
                ? a
                : {
                    selected: a.selected,
                    ...(a.text !== undefined ? { text: a.text } : {}),
                    ...(a.attachments !== undefined
                      ? {
                          attachments:
                            wireSubmitInput({ attachments: a.attachments }).attachments ?? [],
                        }
                      : {}),
                  },
            ),
          },
        });
      },
      setModel: async (model) => {
        await call("session.setModel", { ...p, model });
      },
      setAgent: async (input) => {
        await call("session.setAgent", { ...p, ...input });
      },
      setPermissionPreset: async (name) => {
        await call("session.setPermissionPreset", { ...p, name });
      },
      setReasoningEffort: async (level) => {
        await call("session.setReasoningEffort", { ...p, level });
      },
      setShell: async (kind) => {
        await call("session.setShell", { ...p, kind });
      },
      compact: async () => {
        await call("session.compact", p);
      },
      rewindTargets: () => call("session.rewindTargets", p),
      turnChanges: () => call("session.turnChanges", p),
      turnChangeDiff: (seq, path) => call("session.turnChangeDiff", { ...p, seq, path }),
      rewind: (targetSeq, mode) => call("session.rewind", { ...p, targetSeq, mode }),
      state: () => call("session.state", p),
      describeContext: () => call("session.describeContext", p),
      readExternalQuota: () => call("session.readExternalQuota", p),
      reasoningEffortInfo: () => call("session.reasoningEffortInfo", p),
      shellInfo: () => call("session.shellInfo", p),
      listShells: () => call("session.listShells", p),
      visionInfo: () => call("session.visionInfo", p),
      mcpServers: () => call("session.mcpServers", p),
      readAppResource: (input) => call("session.readAppResource", { ...p, ...input }),
      callAppTool: (input) => call("session.callAppTool", { ...p, ...input }),
      listAppSurfaces: () => call("session.listAppSurfaces", p),
      describeSkills: () => call("session.describeSkills", p),
      describeExternalAgents: () => call("session.describeExternalAgents", p),
      fileIndex: () => call("session.fileIndex", p),
      readFile: (path) => call("session.readFile", { ...p, path }),
      resolveFiles: (paths) => call("session.resolveFiles", { ...p, paths }),
      readInputHistory: () => call("session.readInputHistory", p),
      recordInputHistory: async (text) => {
        await call("session.recordInputHistory", { ...p, text });
      },
      close: async () => {
        try {
          await call("session.close", p);
        } finally {
          sessionHandles.delete(sessionId);
          sessionListeners.delete(sessionId);
        }
      },
    };
    sessionHandles.set(sessionId, handle);
    return handle;
  };

  const runtime: RpcRuntime = {
    listGrantWorkspaces: () => call("grants.workspaces", {}),
    listGrants: (input) => call("grants.list", input),
    revokeGrant: async (input) => {
      await call("grants.revoke", input);
    },
    revokeAllGrants: async (input) => {
      await call("grants.revokeAll", input);
    },
    describeProject: (input) => call("grants.describeProject", input),
    setWorkspaceTrusted: async (input) => {
      await call("grants.setTrusted", input);
    },
    describeExternalAgents: (input = {}) => call("agents.describeExternalAgents", input),
    describeProjectSubagents: (input = {}) => call("agents.describeProjectSubagents", input),
    saveExternalAgent: (input) => call("agents.saveExternalAgent", input),
    deleteExternalAgent: async (input) => {
      await call("agents.deleteExternalAgent", input);
    },
    setExternalAgentEnabled: async (input) => {
      await call("agents.setExternalAgentEnabled", input);
    },
    probeExternalAgent: (input) => call("agents.probeExternalAgent", input),
    prepareExternalAgent: (input) => call("agents.prepareExternalAgent", input),
    listExternalAgentSessionGroups: (input = {}) => call("agents.listSessionModels", input),
    readExternalAgentQuota: (input) => call("agents.readExternalAgentQuota", input),
    describeMcpServers: (input = {}) => call("mcp.describeMcpServers", input),
    describeHooks: (input = {}) => call("hooks.describeHooks", input),
    describeSkills: (input = {}) => call("skills.describeSkills", input),
    setSkillEnabled: (input) => call("skills.setSkillEnabled", input),
    importSkills: (input) => call("skills.importSkills", input),
    describePlugins: () => call("plugins.describePlugins", {}),
    setPluginEnabled: (input) => call("plugins.setPluginEnabled", input),
    installLocalPlugin: (input) => call("plugins.installLocalPlugin", input),
    listMarketplaces: () => call("plugins.listMarketplaces", {}),
    addMarketplace: (input) => call("plugins.addMarketplace", input),
    refreshMarketplace: (input) => call("plugins.refreshMarketplace", input),
    removeMarketplace: async (input) => {
      await call("plugins.removeMarketplace", input);
    },
    listMarketplacePlugins: (input) => call("plugins.listMarketplacePlugins", input),
    installMarketplacePlugin: (input) => call("plugins.installMarketplacePlugin", input),
    updatePlugin: (input) => call("plugins.updatePlugin", input),
    setPluginConfig: async (input) => {
      await call("plugins.setPluginConfig", input);
    },
    uninstallPlugin: (input) => call("plugins.uninstallPlugin", input),
    describeMemory: (input = {}) => call("memory.describeMemory", input),
    readMemory: (input) => call("memory.readMemory", input),
    deleteMemory: async (input) => {
      await call("memory.deleteMemory", input);
    },
    clearMemory: async (input) => {
      await call("memory.clearMemory", input);
    },
    saveMcpServer: (input) => call("mcp.saveMcpServer", input),
    deleteMcpServer: async (input) => {
      await call("mcp.deleteMcpServer", input);
    },
    setMcpServerEnabled: async (input) => {
      await call("mcp.setMcpServerEnabled", input);
    },
    probeMcpServer: (input) => call("mcp.probeMcpServer", input),
    getAssistant: (id) => call("assistant.get", id ? { id } : {}),
    createAssistant: (input) => call("assistant.create", input),
    updateAssistant: (input) => call("assistant.update", input),
    setAssistantImage: (input) => call("assistant.setAvatarImage", input),
    readAssistantImage: (id) => call("assistant.readAvatarImage", { id }),
    saveAssistantTask: (input) => call("assistant.saveTask", input),
    listAssistantMemory: (input) => call("assistant.listMemory", input),
    readAssistantMemory: (input) => call("assistant.readMemory", input),
    deleteAssistantMemory: async (input) => {
      await call("assistant.deleteMemory", input);
    },
    setPlainWorkspace: async (directory) => {
      await call("runtime.setPlainWorkspace", { directory });
    },
    deleteAssistant: async (id) => {
      await call("assistant.delete", { id });
    },
    listAssistantParts: (id) => call("assistant.listParts", { id }),
    listAssistantChats: () => call("assistant.listChats", {}),
    startAssistantChatPairing: async (input) => {
      await call("assistant.startChatPairing", input);
    },
    submitAssistantChatPairingCode: (input) => call("assistant.submitChatPairingCode", input),
    cancelAssistantChatPairing: async (input) => {
      await call("assistant.cancelChatPairing", input);
    },
    disconnectAssistantChat: async (platform) => {
      await call("assistant.disconnectChat", { platform });
    },
    setAssistantChatBriefing: async (input) => {
      await call("assistant.setChatBriefing", input);
    },
    listSchedules: () => call("schedule.list", {}),
    saveSchedule: (input) => call("schedule.save", input),
    deleteSchedule: async (input) => {
      await call("schedule.delete", input);
    },
    runSchedule: (input) => call("schedule.runNow", input),
    scheduleHistory: (input) => call("schedule.history", input),
    listSuites: (filter) => call("suites.list", filter ?? {}),
    createSuite: (input) => call("suites.create", input),
    updateSuite: (input) => call("suites.update", input),
    archiveSuite: async (id) => {
      await call("suites.archive", { id });
    },
    openSuite: async (id, resumeOptions) => {
      const opened = await call("suites.open", { id, ...resumeOptions });
      return { opened, session: session(opened.sessionId) };
    },
    listSessions: (filter) => call("runtime.listSessions", filter ?? {}),
    searchSessions: (input) => call("runtime.searchSessions", input),
    listPages: (input) => call("runtime.listPages", input ?? {}),
    listPageProjects: (input) => call("runtime.listPageProjects", input ?? {}),
    async getPage(input) {
      const result = await call("runtime.getPage", input);
      return result.page;
    },
    async getArtifactThumbnail(input) {
      const result = await call("runtime.getArtifactThumbnail", input);
      return result.data !== undefined ? decodeBase64(result.data) : undefined;
    },
    async saveArtifactThumbnail(input) {
      await call("runtime.saveArtifactThumbnail", {
        artifactId: input.artifactId,
        updatedAt: input.updatedAt,
        data: encodeBase64(input.data),
      });
    },
    openArtifactView: (input) => call("openArtifact.openView", input),
    resolveLocalArtifactUrl: (input) => call("openArtifact.resolveLocalUrl", input),
    openArtifactEmbedOrigins: () => call("openArtifact.embedOrigins", {}),
    openArtifactSites: (input) => call("openArtifact.sites", input),
    setOpenArtifactTheme: async (input) => {
      await call("openArtifact.setTheme", input);
    },
    closeOpenArtifactView: async (input) => {
      await call("openArtifact.closeView", input);
    },
    workspaceBranches: (input) => call("workspace.branches", input),
    switchBranch: async (input) => {
      await call("workspace.switchBranch", input);
    },
    usageStats: (input) => call("runtime.usageStats", input),
    createSession: async (createOptions) => {
      const opened = await call("runtime.createSession", createOptions);
      return { opened, session: session(opened.sessionId) };
    },
    resumeSession: async (id, resumeOptions) => {
      const opened = await call("runtime.resumeSession", { sessionId: id, ...resumeOptions });
      return { opened, session: session(opened.sessionId) };
    },
    forkSession: async (id, forkOptions) =>
      (await call("runtime.forkSession", { sessionId: id, ...forkOptions })).sessionId,
    listImportableSessions: (source) => call("runtime.listImportableSessions", { source }),
    importSession: (source, sourceId) => call("runtime.importSession", { source, sourceId }),
    renameSession: async (sessionId, title) => {
      await call("runtime.renameSession", { sessionId, title });
    },
    archiveSession: async (sessionId) => {
      await call("runtime.archiveSession", { sessionId });
    },
    unarchiveSession: async (sessionId) => {
      await call("runtime.unarchiveSession", { sessionId });
    },
    sessionPullRequests: (input) => call("runtime.sessionPullRequests", input),
    removeSessionPullRequest: (input) => call("runtime.removeSessionPullRequest", input),
    setSessionPullRequestAutoArchive: (input) =>
      call("runtime.setSessionPullRequestAutoArchive", input),
    readSubagentDiff: (input) => call("subagent.diff", input),
    listSubagentWorktrees: (input) => call("subagent.worktrees", input),
    async deleteSubagentWorktree(input) {
      await call("subagent.deleteWorktree", input);
    },
    describeManagedWorktrees: () => call("worktrees.describe", {}),
    setManagedWorktreePinned: (input) => call("worktrees.setPinned", input),
    deleteManagedWorktrees: (input) =>
      call("worktrees.delete", {
        ids: input.ids,
        ...(input.saveSnapshot !== undefined ? { saveSnapshot: input.saveSnapshot } : {}),
      }),
    pruneManagedWorktrees: () => call("worktrees.prune", {}),
    restoreWorktreeSnapshot: (input) =>
      call("worktrees.restoreSnapshot", {
        snapshotId: input.snapshotId,
        ...(input.targetPath !== undefined ? { targetPath: input.targetPath } : {}),
        ...(input.branch !== undefined ? { branch: input.branch } : {}),
      }),
    startReview: (input) =>
      call("review.start", {
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
        ...(input.presentation !== undefined ? { presentation: input.presentation } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
      }),
    async cancelSubagent(input) {
      await call("subagent.cancel", input);
    },
    listSubagents: (parent) =>
      call("subagent.list", {
        parentSessionId: typeof parent === "string" ? parent : parent.parentSessionId,
      }),
    async readSubagentAttachment(input) {
      const result = await call("subagent.readAttachment", input);
      return { data: decodeBase64(result.data), mimeType: result.mimeType, bytes: result.bytes };
    },
    async observeSubagent(input, observer) {
      const { parentSessionId, childSessionId } = input;
      const subscriptionId = `subagent-${nextSubscriptionId++}`;
      const pair = subagentPairKey(parentSessionId, childSessionId);
      const previous = subagentPairs.get(pair);
      const previousWatch = previous === undefined ? undefined : subagentWatches.get(previous);
      if (previousWatch !== undefined) {
        previousWatch.cancelled = true;
        dropSubagentWatch(previousWatch);
      }
      const watch: SubagentWatch = {
        subscriptionId,
        parentSessionId,
        childSessionId,
        observer: {
          onEvent: (event) => {
            try {
              observer.onEvent(event);
            } catch {
              // 观察者异常不影响其他观察
            }
          },
          onEnd: (end) => {
            try {
              observer.onEnd(end);
            } catch {
              // 同上
            }
          },
        },
        cancelled: false,
        ended: false,
      };
      subagentWatches.set(subscriptionId, watch);
      subagentPairs.set(pair, subscriptionId);
      let info;
      try {
        info = await call("subagent.subscribe", {
          parentSessionId,
          childSessionId,
          subscriptionId,
          ...(input.afterSeq !== undefined ? { afterSeq: input.afterSeq } : {}),
        });
      } catch (error) {
        watch.cancelled = true;
        dropSubagentWatch(watch);
        throw error;
      }
      let unsubscribed = false;
      return {
        lastSeq: info.lastSeq,
        summary: info.summary,
        mode: info.mode,
        unsubscribe() {
          if (unsubscribed) return;
          unsubscribed = true;
          // 已结束或已被替换：服务端表项早已释放，不再发请求
          if (watch.cancelled || watch.ended) return;
          watch.cancelled = true;
          dropSubagentWatch(watch);
          if (!isClosed)
            void call("subagent.unsubscribe", { subscriptionId }).catch(() => undefined);
        },
      };
    },
    async observeSession(input, observer) {
      const observeId = `observe-${nextSubscriptionId++}`;
      sessionObserves.set(observeId, {
        sessionId: input.sessionId,
        onEvent: (event) => {
          observer.onEvent(event);
        },
      });
      try {
        return await call("session.observe", {
          sessionId: input.sessionId,
          observeId,
          ...(input.afterSeq !== undefined ? { afterSeq: input.afterSeq } : {}),
        });
      } finally {
        sessionObserves.delete(observeId);
      }
    },
    readArtifactChoices: (input) => call("session.readArtifactChoices", input),
    submitArtifactChoices: (input) => call("session.submitArtifactChoices", input),
    async readArtifactChoiceItem(input) {
      const result = await call("session.readArtifactChoiceItem", input);
      return { ...result, data: decodeBase64(result.data) };
    },
    async readSessionAttachment(input) {
      const result = await call("session.observeAttachment", input);
      return { data: decodeBase64(result.data), mimeType: result.mimeType, bytes: result.bytes };
    },
    listModels: (input) => call("runtime.listModels", input ?? {}),
    defaultModel: async (input) => (await call("runtime.defaultModel", input ?? {})) ?? undefined,
    listRecentModels: () => call("runtime.listRecentModels", {}),
    describeSettings: (input) => call("runtime.describeSettings", input ?? {}),
    listShells: (input) => call("runtime.listShells", input ?? {}),
    async readFile(path) {
      const result = await call("runtime.readFile", { path });
      if (result.kind === "text") return result;
      return { ...result, data: decodeBase64(result.data) };
    },
    setShellSetting: (kind, input) => call("runtime.setShellSetting", { kind, ...input }),
    updateSettings: (patch, updateOptions) =>
      call("runtime.updateSettings", {
        patch,
        ...(updateOptions?.reviewerKey !== undefined
          ? { reviewerKey: updateOptions.reviewerKey }
          : {}),
        ...(updateOptions?.decisionModelKey !== undefined
          ? { decisionModelKey: updateOptions.decisionModelKey }
          : {}),
        ...(updateOptions?.workspaceRoot !== undefined
          ? { workspaceRoot: updateOptions.workspaceRoot }
          : {}),
      }),
    setDefaultModel: (model, reasoningEffort, setOptions) =>
      call("runtime.setDefaultModel", {
        model,
        reasoningEffort,
        ...(setOptions?.workspaceRoot !== undefined
          ? { workspaceRoot: setOptions.workspaceRoot }
          : {}),
      }),
    describeModelRoles: (input) => call("runtime.describeModelRoles", input ?? {}),
    setModelRole: (role, ref, setOptions) =>
      call("runtime.setModelRole", {
        role,
        ref,
        ...(setOptions?.workspaceRoot !== undefined
          ? { workspaceRoot: setOptions.workspaceRoot }
          : {}),
      }),
    getPreference: async (key) => (await call("runtime.getPreference", { key })) ?? undefined,
    setPreference: async (key, value) => {
      await call("runtime.setPreference", { key, value: value ?? null });
    },
    listReviewerProviders: (input) => call("runtime.listReviewerProviders", input ?? {}),
    reloadConfig: async () => {
      await call("runtime.reloadConfig", {});
    },
    defaultReviewer: (endpoint, baseURL, input) =>
      call("runtime.defaultReviewer", {
        endpoint,
        ...(baseURL !== undefined ? { baseURL } : {}),
        ...(input?.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
      }),
    listDecisionModels: (decisionModel, input) =>
      call("runtime.listDecisionModels", {
        decisionModel,
        ...(input?.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
      }),
    listReviewerModels: (reviewer, input) =>
      call("runtime.listReviewerModels", {
        reviewer,
        ...(input?.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
      }),
    listReviewerSamples: () => call("runtime.listReviewerSamples", {}),
    testReviewerSample: (sampleId, input) =>
      call("runtime.testReviewerSample", {
        sampleId,
        ...(input?.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
      }),
  };

  const provider: RpcProvider = {
    listProviderPresets: () => call("provider.listProviderPresets", {}),
    describeProviders: (input) => call("provider.describeProviders", input ?? {}),
    describeProviderSetup: (presetId) => call("provider.describeProviderSetup", { presetId }),
    describeAccountStorage: async (providerId) =>
      (await call("provider.describeAccountStorage", { providerId })) ?? undefined,
    prepareProvider: (input) => call("provider.prepareProvider", input),
    commitProvider: (draftId, manualModelId) =>
      call("provider.commitProvider", {
        draftId,
        ...(manualModelId !== undefined ? { manualModelId } : {}),
      }),
    discardProvider: async (draftId) => {
      await call("provider.discardProvider", { draftId });
    },
    setCredential: async (providerId, key) => {
      await call("provider.setCredential", { providerId, key });
    },
    listModelSettings: (providerId, input) =>
      call("provider.listModelSettings", {
        providerId,
        ...(input?.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
      }),
    saveModelSettings: async (providerId, modelId, patch, input) => {
      await call("provider.saveModelSettings", {
        providerId,
        modelId,
        patch,
        ...(input?.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
      });
    },
    refreshUpstreamLimits: async (providerId) =>
      (await call("provider.refreshUpstreamLimits", { providerId })).warning ?? undefined,
    refreshModelsDev: async () =>
      (await call("provider.refreshModelsDev", {})).warning ?? undefined,
    removeSetupProvider: async (providerId) => {
      await call("provider.removeSetupProvider", { providerId });
    },
    setProviderEnabled: async (provider, enabled) => {
      await call("provider.setProviderEnabled", { provider, enabled });
    },
    setModelsEnabled: async (provider, models, enabled) => {
      await call("provider.setModelsEnabled", { provider, models, enabled });
    },
    describeToggleImpact: (provider, models) =>
      call("provider.describeToggleImpact", {
        provider,
        ...(models !== undefined ? { models } : {}),
      }),
    logoutProvider: async (providerId) => {
      await call("provider.logoutProvider", { providerId });
    },
    describeSetupProvider: (providerId) => call("provider.describeSetupProvider", { providerId }),
    probeSetupProviderModels: (params) => call("provider.probeSetupProviderModels", params),
    updateSetupProvider: (providerId, patch) =>
      call("provider.updateSetupProvider", { providerId, patch }),
  };

  const login: RpcLogin = {
    start: (params) => call("login.start", params),
    startDraft: (params) => call("login.startDraft", params),
    submitManual: async (loginId, text) => {
      await call("login.submitManual", { loginId, text });
    },
    cancel: async (loginId) => {
      await call("login.cancel", { loginId });
    },
  };

  let supportsSessionHistoryBoundary = false;
  return {
    get supportsSessionHistoryBoundary() {
      return supportsSessionHistoryBoundary;
    },
    computer: {
      describe: () => call("computer.describe", {}),
      setEnabled: (enabled) => call("computer.setEnabled", { enabled }),
      setCursor: (cursor) => call("computer.setCursor", { cursor }),
      restart: () => call("computer.restart", {}),
      runningApps: () => call("computer.runningApps", {}),
      appIcon: (app) => call("computer.appIcon", app),
      setPermission: (input) => call("computer.setPermission", input),
      onChanged: (handler) => {
        const listeners =
          notificationListeners.get("computer.changed") ?? new Set<(params: never) => void>();
        notificationListeners.set("computer.changed", listeners);
        listeners.add(handler);
        return () => {
          listeners.delete(handler);
        };
      },
    },
    sites: {
      describe: () => call("sites.describe", {}),
      setPermission: (input) => call("sites.setPermission", input),
      onChanged: (handler) => {
        const listeners =
          notificationListeners.get("sites.changed") ?? new Set<(params: never) => void>();
        notificationListeners.set("sites.changed", listeners);
        listeners.add(handler);
        return () => {
          listeners.delete(handler);
        };
      },
    },
    onNotification(method, handler) {
      const listeners = notificationListeners.get(method) ?? new Set<(params: never) => void>();
      notificationListeners.set(method, listeners);
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
    async initialize() {
      const advertisedCompression =
        options.compression !== undefined && options.compression.length > 0
          ? options.compression
          : undefined;
      const result = await call(
        "initialize",
        {
          protocolVersion: RPC_PROTOCOL_VERSION,
          clientName: options.clientName,
          capabilities: {
            interactive: options.interactive ?? true,
            ...(advertisedCompression !== undefined ? { compression: advertisedCompression } : {}),
          },
          ...(options.processInfo !== undefined ? { processInfo: options.processInfo } : {}),
        },
        (res) => {
          // 在 transport.onLine 同步回调内立刻启用解压，确保紧随 initialize 响应之后的下一帧可直接解压
          if (res.compression === "deflate-raw" && advertisedCompression?.includes("deflate-raw")) {
            transport.enableReceiveCompression?.("deflate-raw");
          }
        },
      );
      if (result.protocolVersion !== RPC_PROTOCOL_VERSION) {
        throw new RpcError(
          "protocol_version_mismatch",
          `协议版本不一致：客户端 ${RPC_PROTOCOL_VERSION}，服务端 ${result.protocolVersion}`,
        );
      }
      supportsSessionHistoryBoundary = result.sessionHistoryBoundary === true;
      return result;
    },
    runtime,
    provider,
    login,
    session,
    call,
    onEvent(handler) {
      globalListeners.add(handler);
      return () => {
        globalListeners.delete(handler);
      };
    },
    onProvidersChanged(handler) {
      providersChangedListeners.add(handler);
      return () => {
        providersChangedListeners.delete(handler);
      };
    },
    onSettingsChanged(handler) {
      settingsChangedListeners.add(handler);
      return () => {
        settingsChangedListeners.delete(handler);
      };
    },
    onLoginCompleted(handler) {
      loginCompletedListeners.add(handler);
      return () => {
        loginCompletedListeners.delete(handler);
      };
    },
    async shutdown() {
      try {
        await call("shutdown", {});
      } finally {
        transport.close();
      }
    },
    close() {
      transport.close();
    },
    closed,
  };
}

/** 浏览器与 Node 都有 btoa；分块拼接避免大数组展开超出调用栈 */
export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export function decodeBase64(text: string): Uint8Array {
  const binary = atob(text);
  const data = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
  return data;
}

export interface SessionViewTracker {
  /** 当前视图；每个事件归约后原地更新 */
  readonly view: SessionView;
  /** 回放与实时衔接已完成时已处理到的最后一个持久事件 seq */
  readonly lastSeq: number;
  stop(): Promise<void>;
}

/**
 * 订阅会话并用 protocol 的同一个 reducer 折叠视图（view.md 第 6 节）；
 * 每处理一个事件调用 `onChange`。重连时用 `afterSeq` 与已有 `view` 续接。
 */
export async function trackSessionView(
  session: RpcSession,
  onChange?: (view: SessionView, event: RuntimeEvent) => void,
  options: SubscribeOptions & { view?: SessionView } = {},
): Promise<SessionViewTracker> {
  const view = options.view ?? createSessionView();
  const subscription = await session.subscribe(
    (event) => {
      reduceSessionView(view, event);
      onChange?.(view, event);
    },
    {
      afterSeq: options.afterSeq ?? 0,
      ...(options.boundary !== undefined ? { boundary: options.boundary } : {}),
    },
  );
  return {
    view,
    lastSeq: subscription.lastSeq,
    stop: () => subscription.unsubscribe(),
  };
}
