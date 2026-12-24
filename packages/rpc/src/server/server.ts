/**
 * RPC 服务端（ADR-0044）：给定一个 Runtime，把公开 API 映射成 JSON-RPC 方法，
 * 把会话事件推成 `event` 通知。与传输无关：只接收按行收发的 LineTransport。
 *
 * 后台级共享状态在 `Hub`（hub.ts），`Connection` 只保留单条连接自己的状态。
 * 一个服务端共享 Runtime，服务一条本机连接与多条远程连接。权限判定仍只在
 * Runtime 的权限层——这里只转发 `permission.requested` 事件与回复（AGENTS.md 硬性约束）。
 */
import { randomUUID } from "node:crypto";

import {
  commitProvider,
  describeAccountStorage,
  describeProviderSetup,
  discardDraftLogin,
  discardProvider,
  isMemoryScope,
  isValidMemoryName,
  externalAgentSessionRecipe,
  isReasoningEffort,
  isExternalAgentReasoningEffort,
  isWorkModeName,
  listProviderPresets,
  logoutProvider,
  MODEL_ROLES,
  prepareProvider,
  probeSetupProviderModels,
  ProviderLoginError,
  normalizeSite,
  READ_FILE_MAX_BYTES,
  SessionError,
  startDraftProviderLogin,
  startProviderLogin,
  updateSetupProvider,
  type AddProviderInput,
  type ApplicationTarget,
  type AssistantUpdate,
  type ChatPairingHandle,
  type ContentBlock,
  type CreateSessionOptions,
  type CreateSuiteInput,
  type DecisionModelConfig,
  type JevEndpoint,
  type JevReviewerConfig,
  type LoginResult,
  type LoginSession,
  type ModelRef,
  type ModelRole,
  type PendingInputPatch,
  type PermissionPresetName,
  type PermissionReply,
  type ProviderCredentialInput,
  type ProviderLoginOptions,
  type QuestionReply,
  type RewindMode,
  type MemoryScope,
  type Runtime,
  type RuntimeConfig,
  type RuntimeEvent,
  type RuntimeSession,
  type SchedulePlan,
  type ScheduleSaveInput,
  type SessionClient,
  type SettingsPatch,
  type SubagentObservation,
  type SubmitInput,
  type SuiteThreadDefaults,
  type UpdateSetupProviderPatch,
  type UpdateSuiteInput,
  isHighestPermissionPreset,
  lowerPermissionPreset,
  presetRank,
} from "@nocturne/core";

import {
  encodeMessage,
  invalidRequestFailure,
  isRpcId,
  parseLine,
  RPC_PROTOCOL_VERSION,
  type RpcErrorObject,
  type RpcFailure,
  type RpcId,
  type RpcMessage,
} from "../shared/jsonrpc.js";
import {
  RPC_METHOD_NAMES,
  type AgentProcessInfo,
  type CompressionAlgorithm,
  type LoginCompleted,
  type LoginStarted,
  type RemoteStatus,
  type RpcMethodName,
  type RpcMethods,
  type RpcResult,
  type SessionFileContent,
  type SessionOpened,
  type WireAttachment,
} from "../shared/methods.js";
import type { LineTransport } from "../shared/transport.js";
import { AgentHost, parsePermissionPreset, type AgentConnectionContext } from "./agent/host.js";
import { MethodNotFoundError, RpcProtocolError, toRpcError } from "./errors.js";
import { Hub, type HubPeer, type ProviderState, type RpcRuntimeHandle } from "./hub.js";
import { createDeflateRawCompressor } from "./remote/compression.js";
import { RemoteHost, type RemoteHostOptions } from "./remote/host.js";
import { readSessionFile, sessionErrorWithBytes } from "./session-file.js";
import { MAX_MESSAGE } from "@nocturne/remote";
import {
  asParams,
  decodeBase64,
  InvalidParamsError,
  optBool,
  optInt,
  optString,
  reqInt,
  reqModel,
  reqObject,
  reqString,
  type Params,
} from "./params.js";

export type { RpcRuntimeHandle } from "./hub.js";

/**
 * 参数里可能含秘密值的方法（ADR-0044 第 6 节：密钥明文只在两个进程的管道里）：
 * 请求失败时把错误 message 与 data 各字符串中出现的每个非空秘密值替换为
 * `[redacted]`，避免密钥随报错文本回流客户端或进入日志。诊断记录本来就不含参数。
 */
export const SENSITIVE_METHODS: Partial<Record<RpcMethodName, (p: Params) => string[]>> = {
  "remote.register": (p) => (typeof p.invite === "string" ? [p.invite] : []),
  "runtime.updateSettings": (p) => [
    ...(typeof p.reviewerKey === "string" ? [p.reviewerKey] : []),
    ...(typeof p.decisionModelKey === "string" ? [p.decisionModelKey] : []),
  ],
  "provider.prepareProvider": (p) => {
    const credential = p.credential;
    if (typeof credential !== "object" || credential === null) return [];
    const { kind, key } = credential as { kind?: unknown; key?: unknown };
    return kind === "apiKey" && typeof key === "string" ? [key] : [];
  },
  "provider.setCredential": (p) => (typeof p.key === "string" ? [p.key] : []),
  // 自定义请求头值可能含密钥：报错文本里按秘密值遮蔽
  "provider.updateSetupProvider": (p) => headerSecrets(p.patch),
  "provider.probeSetupProviderModels": (p) => headerSecrets(p),
  "login.submitManual": (p) => (typeof p.text === "string" ? [p.text] : []),
};

function headerSecrets(p: unknown): string[] {
  if (typeof p !== "object" || p === null) return [];
  const headers = (p as { headers?: unknown }).headers;
  if (typeof headers !== "object" || headers === null) return [];
  return Object.values(headers as Record<string, unknown>).filter(
    (v): v is string => typeof v === "string" && v !== "",
  );
}

export { AGENT_READONLY_METHODS, AGENT_RUN_METHODS } from "./agent/host.js";

export interface RpcServerOptions {
  remote?: RemoteHostOptions | undefined;
  /** 本机外部 agent 管道（ADR-0074 §2）：true 使用默认地址，字符串指定管道路径，false/undefined 不监听 */
  agentPipe?: boolean | string | undefined;
  /** 外部 agent 配对确认超时毫秒数（默认 120_000 = 2 分钟） */
  agentPairingTimeoutMs?: number | undefined;
  nocturneVersion: string;
  /**
   * 握手后创建 Runtime：客户端声明的 `interactive` 能力决定 Runtime 的 `interactive`
   * （权限请求能否交给客户端；false 时按非交互规则处理）。
   */
  createRuntime(init: { clientName: string; interactive: boolean }): Promise<RpcRuntimeHandle>;
  /** 订阅回放每批推送的事件数，批间让出事件循环（默认 256） */
  replayChunkSize?: number | undefined;
  /** 回放批间的让出点，默认 setImmediate；测试可注入以在回放中途暂停，制造"回放期间有新事件" */
  replayYield?: (() => Promise<void>) | undefined;
  /** 诊断记录：只含方法名与结果，永远不含参数（参数里可能有密钥明文） */
  diagnostics?: ((record: RpcDiagnostic) => void) | undefined;
  /** 远程单条报文上限（缺省 REMOTE_MESSAGE_LIMIT）；测试可缩小 */
  remoteMessageLimit?: number | undefined;
}

export type RpcDiagnostic =
  | { kind: "connection"; state: "open" | "closed"; origin: "local" | "remote" | "agent" }
  | { kind: "request"; id: RpcId; method: string }
  | { kind: "agent.persistence_failed"; code: string }
  | { kind: "notification"; method: string }
  | { kind: "response"; id: RpcId | null; ok: boolean; errorCode?: string };

export interface ServeConnectionOptions {
  origin?: "local" | "remote" | "agent" | undefined;
  /** 测试或自定义传输接入 `origin: "agent"` 时指定的桥身份信息 */
  agent?:
    | {
        id: string;
        publicKey?: string | undefined;
        fingerprint?: string | undefined;
        name?: string | undefined;
        processInfo?: AgentProcessInfo | undefined;
      }
    | undefined;
  /** 内部管道连接上下文 */
  _agentContext?: AgentConnectionContext | undefined;
}

export interface RpcServer {
  /** 本服务端实现的请求方法（不含通知）；覆盖测试用它与公开 API 对照 */
  readonly methods: readonly RpcMethodName[];
  /** 本机外部 agent 管道监听地址（仅当开启 agentPipe 且完成启动后有值） */
  readonly agentPipeAddress?: string | undefined;
  /**
   * 一条传输对应一条连接，缺省本机；本机断开收尾整个后台，远程/外部 agent 只释放自身引用。
   * 本机 shutdown 先清理再回复，远程不得 shutdown。
   */
  serve(transport: LineTransport, options?: ServeConnectionOptions): Promise<void>;
}

/**
 * ADR-0052 修订（2026-10-15）：显式能力白名单，新增方法默认不开放给远程连接。
 * 原则是撤销手机后不留后患：会话内操作放开，设置、凭据、持久授权、项目信任只在本机。
 * 例外：ADR-0147 修订（2026-12-25）第 7 节开放手机修改助理设置（`assistant.update`、
 * `assistant.setAvatarImage`、`assistant.saveTask`、`assistant.listMemory` / `readMemory` /
 * `deleteMemory`），由服务端白名单与窄方法严格约束范围；`schedule.save`、`schedule.delete`、
 * 全部 `memory.*`、`assistant.create`/`delete`/聊天软件接口仍只在本机。
 * `session.setShell` 会写 settings.json（与 `runtime.setShellSetting` 同一处），不放开。
 */
export const REMOTE_METHODS = [
  // ADR-0073 §6、ADR-0084：取消后台子代理与本连接已打开父会话下的子会话只读观察允许远程
  "subagent.cancel",
  "subagent.list",
  "subagent.subscribe",
  "subagent.unsubscribe",
  "grants.workspaces",
  "grants.list",
  "grants.revoke",
  "grants.revokeAll",
  "session.listGrants",
  "session.revokeGrant",
  "session.revokeAllGrants",
  "initialize",
  "remote.lanEndpoints",
  "runtime.listSessions",
  "runtime.listPages",
  "runtime.listPageProjects",
  "runtime.usageStats",
  "runtime.createSession",
  "runtime.resumeSession",
  "runtime.forkSession",
  "runtime.renameSession",
  "runtime.listModels",
  "runtime.defaultModel",
  "runtime.listRecentModels",
  "runtime.describeSettings",
  "runtime.describeModelRoles",
  "runtime.listShells",
  "skills.describeSkills",
  // ADR-0064：手机能看任务与历史、立即运行（不改任务、跑完不留撤销后仍生效的东西，等同会话内操作）；
  // schedule.save / schedule.delete 改持久配置（含启停），只在本机；
  // 助理的简报与检查通过窄方法 assistant.saveTask 修改（ADR-0147 修订第 7 节）
  "assistant.get",
  "assistant.update",
  "assistant.setAvatarImage",
  "assistant.listParts",
  "assistant.readAvatarImage",
  "assistant.saveTask",
  "assistant.listMemory",
  "assistant.readMemory",
  "assistant.deleteMemory",
  "schedule.list",
  "schedule.history",
  "schedule.runNow",
  "suites.list",
  "suites.create",
  "suites.update",
  "suites.archive",
  "suites.open",
  "session.observe",
  "session.observeAttachment",
  "session.readArtifactChoices",
  "session.readArtifactChoiceItem",
  "session.submitArtifactChoices",
  "session.subscribe",
  "session.unsubscribe",
  "session.open",
  "session.close",
  "session.state",
  "session.submit",
  "session.enqueueInput",
  "session.updateInput",
  "session.cancelInput",
  "session.resumeInputs",
  // ADR-0076 §7：执行方式的会话内操作
  "session.stopGoal",
  "session.cancelGoal",
  "session.resumeGoal",
  "session.approvePlan",
  "session.cancelPlan",
  "session.postToEnsemble",
  "session.removeEnsembleMember",
  "session.endEnsemble",
  "session.resolveThread",
  "session.sendToThread",
  "session.pendingInputs",
  "shell.tasks",
  "shell.output",
  "shell.kill",
  "session.interrupt",
  "session.abort",
  "session.respondPermission",
  "session.respondSubagentPermission",
  "session.respondQuestion",
  "session.setModel",
  "session.setReasoningEffort",
  "session.setPermissionPreset",
  "session.compact",
  "session.rewind",
  "session.rewindTargets",
  "session.turnChanges",
  "session.turnChangeDiff",
  "session.describeContext",
  "session.describeSkills",
  "session.describeExternalAgents",
  "session.mcpServers",
  "session.listShells",
  "session.shellInfo",
  "session.reasoningEffortInfo",
  "session.visionInfo",
  "session.fileIndex",
  "session.readFile",
  "session.resolveFiles",
  "session.readAttachment",
  "session.getPageData",
  "session.setPageData",
  "session.deletePageData",
  "session.listPageDataKeys",
  "session.callPageModel",
  "session.respondPagePermission",
  "session.stopPageModel",
  "session.resolvePageComment",
  "session.readInputHistory",
  "session.recordInputHistory",
] as const satisfies readonly RpcMethodName[];

/**
 * 远程单条报文的上限：加密通道单条消息超过 MAX_MESSAGE 会整条关闭，
 * 这里留 64 KiB 给 JSON 包装与转义余量。
 */
export const REMOTE_MESSAGE_LIMIT = MAX_MESSAGE - 64 * 1024;
/** 远程读取附件的原始字节上限：base64 后仍在报文上限之内 */
export function remoteAttachmentLimit(messageLimit = REMOTE_MESSAGE_LIMIT): number {
  return Math.floor((messageLimit * 3) / 4) - 1024;
}

const DEFAULT_REPLAY_CHUNK = 256;

/** 本连接已打开的会话及其订阅状态（会话本身登记在 Hub） */
interface OpenSession {
  session: RuntimeSession;
  unsubscribe: (() => void) | undefined;
  /** 每次 subscribe/unsubscribe/close 递增；回放循环发现自己过期就停手 */
  generation: number;
}

/** 进行中的登录会话：saved 是已保存服务商的重新登录，draft 是表单里未保存的草稿登录 */
interface LoginEntry {
  session: LoginSession;
  kind: "saved" | "draft" | "mcp";
  /** 创建登录时用的配置对象（草稿登录的暂存凭据按它登记） */
  config: RuntimeConfig;
  /** 对应 start/startDraft 响应写出后 resolve——login.completed 绝不先于它到达 */
  started: Promise<void>;
  resolveStarted: () => void;
  /** 无系统后端时经 onUnstoredKey 记录的密钥（只记第一次；随 login.completed 发出后丢弃） */
  unstored: { value: { key: string; envName: string } | undefined };
}

/** 本连接对一个子会话的只读观察（含还在建立中的）；与 RuntimeSession 订阅互不相干 */
interface SubagentWatch {
  subscriptionId: string;
  parentSessionId: string;
  childSessionId: string;
  /** 取消尚在建立中的观察；建立完成后改用 observation.unsubscribe */
  controller: AbortController;
  observation: SubagentObservation | undefined;
  /** unsubscribe / 替换 / 父会话关闭 / 断线 / shutdown 已撤销；迟到的异步结果据此立即退订 */
  cancelled: boolean;
  /** 已自然结束（closed 已发出），表项随即释放 */
  ended: boolean;
}

type Handler<K extends RpcMethodName> = (
  params: Params,
) => Promise<RpcMethods[K]["result"]> | RpcMethods[K]["result"];
type HandlerTable = { [K in RpcMethodName]: Handler<K> };

export function createRpcServer(options: RpcServerOptions): RpcServer {
  const hub = new Hub();
  let serving = false;
  const attachAgentsToStatus = (status: RemoteStatus): RemoteStatus => {
    const agentStatus = agentHost.describe();
    return {
      ...status,
      agents: agentStatus.agents,
      pendingAgentPairings: agentStatus.pendingPairings,
      ...(agentStatus.pipe !== undefined ? { agentPipe: agentStatus.pipe } : {}),
    };
  };
  const remote = options.remote
    ? new RemoteHost(
        options.remote,
        (message) => {
          if (
            "method" in message &&
            message.method === "remote.statusChanged" &&
            typeof message.params === "object" &&
            message.params !== null &&
            "status" in message.params
          ) {
            hub.notifyLocal({
              ...message,
              params: {
                status: attachAgentsToStatus((message.params as { status: RemoteStatus }).status),
              },
            });
            return;
          }
          hub.notifyLocal(message);
        },
        (transport) => server.serve(transport, { origin: "remote" }),
        (message) => {
          hub.notifyRemotes(message);
        },
      )
    : undefined;
  const agentHost = new AgentHost({
    home: options.remote?.home,
    credentials: options.remote?.credentials,
    pipe: options.agentPipe,
    pairingTimeoutMs: options.agentPairingTimeoutMs,
    onPersistenceError: (code) => options.diagnostics?.({ kind: "agent.persistence_failed", code }),
    serve: (transport, ctx) => server.serve(transport, { origin: "agent", _agentContext: ctx }),
    notify: (method, params) => {
      hub.notifyLocal({ jsonrpc: "2.0", method, params });
    },
    onStatusChanged: () => {
      if (remote) {
        void remote.describe().then((status) => {
          hub.notifyLocal({
            jsonrpc: "2.0",
            method: "remote.statusChanged",
            params: { status: attachAgentsToStatus(status) },
          });
        });
      }
    },
  });
  const server: RpcServer = {
    methods: RPC_METHOD_NAMES,
    get agentPipeAddress(): string | undefined {
      return agentHost.pipeAddress;
    },
    async serve(transport, connectionOptions) {
      const origin = connectionOptions?.origin ?? "local";
      if (hub.stopping) throw new RpcProtocolError("shutting_down", "服务端正在关闭");
      if (origin === "local" && serving)
        throw new Error("RPC 服务端同一时刻只接一个客户端（本机连接）");
      if (origin === "local") serving = true;
      let agentCtx = connectionOptions?._agentContext;
      let createdCustomCtx = false;
      if (origin === "agent" && agentCtx === undefined) {
        const info = connectionOptions?.agent;
        agentCtx = {
          connectionId: `custom:${Math.random().toString(36).slice(2)}`,
          agentId: info?.id ?? "agent-default",
          publicKey: info?.publicKey ?? "test-pub",
          fingerprint: info?.fingerprint ?? "0000:0000:0000:0000",
          name: info?.name ?? "MCP Bridge",
          ...(info?.processInfo !== undefined ? { processInfo: info.processInfo } : {}),
          close: () => {
            transport.close();
          },
        };
        agentHost.registerConnection(agentCtx);
        createdCustomCtx = true;
      }
      const connection = new Connection(
        options,
        hub,
        transport,
        origin,
        remote,
        agentHost,
        agentCtx,
        attachAgentsToStatus,
      );
      hub.attach(connection);
      try {
        await connection.run();
      } finally {
        hub.detach(connection);
        if (createdCustomCtx && agentCtx !== undefined) {
          agentHost.unregisterConnection(agentCtx.connectionId);
        }
        if (origin === "local") serving = false;
      }
    },
  };
  return server;
}

class Connection implements HubPeer {
  private initPromise: Promise<void> | undefined;
  /** 远程连接 initialize 响应发出后再开启发送压缩并置 initialized = true，避免响应前混入广播或压缩自身 */
  private pendingInitCompletion:
    { compression?: CompressionAlgorithm; resolve: () => void } | undefined;
  /** 本连接已完成握手（Hub 的广播只发给已握手的连接） */
  initialized = false;
  private shuttingDown = false;
  private closed = false;
  private inputEnded = false;
  private readonly requests = new Set<Promise<void>>();
  private cleanupPromise: Promise<void> | undefined;
  private readonly sessions = new Map<string, OpenSession>();
  /** 子会话只读观察表：subscriptionId → 观察；pair 表用于「同一 child 再订阅替换旧观察」 */
  private readonly subagentWatches = new Map<string, SubagentWatch>();
  private readonly subagentPairs = new Map<string, string>();
  /** 顶层会话只读快照观察（进行中）：observeId → AbortController（断线/关闭时立即取消） */
  private readonly sessionObserves = new Map<string, AbortController>();
  private readonly opening = new Set<Promise<unknown>>();
  private readonly openingIds = new Set<string>();
  private readonly abort = new AbortController();
  private sessionSearch: AbortController | undefined;
  private readonly handlers: HandlerTable;
  /** draftId → 创建草稿时的配置对象（与该登录的创建配置一致；见 buildHandlers 的 prepareProvider） */
  private readonly providerDrafts = new Map<
    string,
    { config: RuntimeConfig; loginId?: string | undefined }
  >();
  /** loginId → 本连接 login.startDraft 创建时的配置对象（进行中或已完成未提交） */
  private readonly draftLogins = new Map<string, RuntimeConfig>();
  /** 进行中的登录会话（loginId → 条目）；完成或取消时移出并推 login.completed */
  private readonly logins = new Map<string, LoginEntry>();
  /** 本连接发起的聊天软件扫码（pairingId → 句柄）；断开时全部取消 */
  private readonly chatPairings = new Map<string, ChatPairingHandle>();

  constructor(
    private readonly options: RpcServerOptions,
    private readonly hub: Hub,
    private readonly transport: LineTransport,
    readonly origin: "local" | "remote" | "agent",
    private readonly remote: RemoteHost | undefined,
    private readonly agentHost: AgentHost,
    private readonly agentContext: AgentConnectionContext | undefined,
    private readonly attachAgentsToStatus: (status: RemoteStatus) => RemoteStatus,
  ) {
    if (this.origin === "agent" && this.agentContext !== undefined) {
      this.agentContext.notifySelf = (info) => {
        this.send({ jsonrpc: "2.0", method: "agent.selfChanged", params: info });
      };
    }
    this.handlers = this.buildHandlers();
  }

  run(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.diagnose({ kind: "connection", state: "open", origin: this.origin });
      this.transport.onLine((line) => {
        this.onLine(line);
      });
      this.transport.onClose(() => {
        this.inputEnded = true;
        this.sessionSearch?.abort();
        // 子会话观察不等在途请求：断线时立即撤监听、取消尚在建立的回放
        this.cancelSubagentWatches();
        this.cancelSessionObserves();
        if (this.origin === "local") {
          if (this.cleanupPromise === undefined) this.hub.stopping = true;
          this.remote?.stop();
          void this.agentHost.stop();
          void this.hub.closeRemotes();
          this.hub.interruptAll();
        } else {
          this.closed = true;
        }
        void (async () => {
          if (this.origin === "local") await Promise.allSettled([...this.requests]);
          await this.transport.flush?.();
          await this.cleanup();
          this.closed = true;
          this.diagnose({ kind: "connection", state: "closed", origin: this.origin });
          resolve();
        })();
      });
    });
  }

  // ── 报文收发 ─────────────────────────────────────────────

  disconnect(): Promise<void> {
    this.closed = true;
    this.sessionSearch?.abort();
    this.transport.close();
    return this.cleanup();
  }

  private diagnose(record: RpcDiagnostic): void {
    try {
      this.options.diagnostics?.(record);
    } catch {
      // 诊断回调出错不影响服务
    }
  }

  send(message: RpcMessage): void {
    this.sendLine(encodeMessage(message));
  }

  private sendLine(line: string): void {
    if (this.closed) return;
    try {
      this.transport.send(line);
    } catch {
      // 传输已断开：由 onClose 收尾
    }
  }

  private fail(failure: RpcFailure): void {
    this.diagnose({
      kind: "response",
      id: failure.id,
      ok: false,
      ...(failure.error.data?.code !== undefined ? { errorCode: failure.error.data.code } : {}),
    });
    this.send(failure);
  }

  private onLine(line: string): void {
    if (line.trim() === "") return;
    const parsed = parseLine(line);
    if (parsed.kind === "error") {
      this.fail(parsed.failure);
      return;
    }
    const message = parsed.message;
    const id = message.id;
    const method = message.method;
    if (message.jsonrpc !== "2.0") {
      this.fail(invalidRequestFailure(isRpcId(id) ? id : null, 'jsonrpc 必须是 "2.0"'));
      return;
    }
    if (typeof method !== "string") {
      // 客户端发来的应答：服务端不发请求，直接忽略
      if ("result" in message || "error" in message) return;
      this.fail(invalidRequestFailure(isRpcId(id) ? id : null, "缺少 method"));
      return;
    }
    if (id === undefined) {
      this.onNotification(method, message.params);
      return;
    }
    if (!isRpcId(id)) {
      this.fail(invalidRequestFailure(null, "id 必须是字符串或数字"));
      return;
    }
    const request = this.onRequest(id, method, message.params);
    this.requests.add(request);
    void request.finally(() => this.requests.delete(request));
  }

  private onNotification(method: string, params: unknown): void {
    this.diagnose({ kind: "notification", method });
    if (method === "session.interrupt" || method === "session.abort") {
      if (this.origin === "agent") {
        try {
          if (this.agentContext === undefined) return;
          this.agentHost.checkMethod(this.agentContext, method);
        } catch {
          return;
        }
      }
      this.interrupt(params);
    }
    // 其他通知没有定义，忽略
  }

  private interrupt(params: unknown): void {
    try {
      const sessionId = reqString(asParams(params), "sessionId");
      this.sessions.get(sessionId)?.session.interrupt();
    } catch {
      // 通知没有应答：参数不对就当没发
    }
  }

  private async onRequest(id: RpcId, method: string, params: unknown): Promise<void> {
    this.diagnose({ kind: "request", id, method });
    try {
      if (this.origin === "remote") await this.checkRemote(method, params);
      if (this.origin === "agent") await this.checkAgent(method, params);
      let result: unknown;
      if (method === "session.interrupt" || method === "session.abort") {
        // 允许以请求形式发中断（便于需要确认送达的客户端）
        this.interrupt(params);
        result = null;
      } else {
        result = await this.dispatch(method, params);
      }
      const line = encodeMessage({ jsonrpc: "2.0", id, result: result ?? null });
      this.checkRemoteSize(method, line, result);
      this.diagnose({ kind: "response", id, ok: true });
      this.sendLine(line);
      if (
        (method === "initialize" || method === "runtime.initialize") &&
        this.pendingInitCompletion !== undefined
      ) {
        const completion = this.pendingInitCompletion;
        this.pendingInitCompletion = undefined;
        if (completion.compression === "deflate-raw") {
          this.transport.enableSendCompression?.(createDeflateRawCompressor());
        }
        this.initialized = true;
        completion.resolve();
      }
      // login.completed 绝不先于对应 start 响应到达（rpc.md 3.4）
      if (
        method === "login.start" ||
        method === "login.startDraft" ||
        method === "mcp.startLogin"
      ) {
        const loginId = (result as { loginId?: unknown } | null)?.loginId;
        if (typeof loginId === "string") this.logins.get(loginId)?.resolveStarted();
      }
      if (method === "shutdown" || method === "runtime.shutdown") this.transport.close();
    } catch (error) {
      if (
        (method === "initialize" || method === "runtime.initialize") &&
        this.pendingInitCompletion !== undefined
      ) {
        const completion = this.pendingInitCompletion;
        this.pendingInitCompletion = undefined;
        this.initialized = false;
        this.initPromise = undefined;
        completion.resolve();
      }
      const err = this.redactSecrets(method, params, toRpcError(error));
      this.fail({ jsonrpc: "2.0", id, error: err });
    }
  }

  private async dispatch(method: string, params: unknown): Promise<unknown> {
    if (
      (this.origin === "remote" || this.origin === "agent") &&
      (this.inputEnded || this.closed || this.hub.stopping)
    ) {
      throw new RpcProtocolError("shutting_down", "连接正在关闭");
    }
    if (!Object.hasOwn(this.handlers, method)) {
      throw new MethodNotFoundError(method);
    }
    const name = method as RpcMethodName;
    if (
      name !== "initialize" &&
      name !== "runtime.initialize" &&
      name !== "shutdown" &&
      name !== "runtime.shutdown"
    ) {
      // 管线化的客户端可能在 initialize 未返回时就发后续请求：等握手结束
      if (this.initPromise !== undefined) await this.initPromise.catch(() => undefined);
      if (!this.initialized) {
        throw new RpcProtocolError("not_initialized", "第一条请求必须是 initialize");
      }
      if (this.shuttingDown) throw new RpcProtocolError("shutting_down", "服务端正在关闭");
    }
    const handler = this.handlers[name] as (p: Params) => unknown;
    const result = handler(asParams(params));
    // EOF 可能发生在等待 initialize 时；刚开始的 Turn/压缩同样必须中断。
    if (this.inputEnded && this.origin === "local") this.hub.interruptAll();
    return await result;
  }

  private async checkRemote(method: string, params: unknown): Promise<void> {
    const deny = (message: string): never => {
      throw new RpcProtocolError("remote_not_allowed", message);
    };
    if (!(REMOTE_METHODS as readonly string[]).includes(method)) {
      deny(`远程连接不允许调用 ${method}`);
    }
    const p = asParams(params);
    if (
      method !== "initialize" &&
      method !== "runtime.initialize" &&
      this.initPromise !== undefined
    )
      await this.initPromise.catch(() => undefined);
    if (
      (method === "session.setModel" ||
        method === "session.setReasoningEffort" ||
        method === "session.setPermissionPreset") &&
      this.session(p).session.state().meta.assistant
    )
      deny("助理设置只读");
    // 持久授权（写入项目 Grant）只能在电脑上选；会话级与单次批准照常
    if (
      (method === "session.respondPermission" ||
        method === "session.respondSubagentPermission" ||
        method === "session.respondPagePermission") &&
      ["project", "always", "pattern"].includes(String(reqObject(p, "reply").remember))
    ) {
      deny("远程连接不能保存项目级授权；请求仍待处理，请在本机回复");
    }
    if (method === "runtime.createSession") {
      if (p.agent !== undefined && p.agent !== null) {
        deny("远程连接暂不支持新建外部 agent 会话");
      }
      if (p.branch !== undefined && p.branch !== null) {
        deny("远程连接不允许指定分支创建会话");
      }
      if (this.initialized && this.hub.available) {
        await this.hub.checkRemoteWorkspace(optString(p, "cwd"), optString(p, "workspaceRoot"));
      }
    }
    if (method === "skills.describeSkills" && this.initialized && this.hub.available) {
      await this.hub.checkRemoteWorkspace(undefined, reqString(p, "workspaceRoot"));
    }
    if (
      (method === "suites.create" || method === "suites.update") &&
      this.initialized &&
      this.hub.available &&
      Array.isArray(p.workspaces)
    ) {
      for (const ws of p.workspaces) {
        if (typeof ws === "string" && ws.trim() !== "") {
          await this.hub.checkRemoteWorkspace(undefined, ws);
        }
      }
    }
    if (method === "assistant.update") {
      assertAllowedKeys(p, REMOTE_ASSISTANT_UPDATE_KEYS, deny);
      if (p.alwaysAllow !== undefined) {
        assertPlainObjectKeys(
          p.alwaysAllow,
          REMOTE_ASSISTANT_ALWAYS_ALLOW_KEYS,
          "alwaysAllow",
          deny,
        );
      }
      if (p.avatar !== undefined) {
        assertPlainObjectKeys(p.avatar, REMOTE_ASSISTANT_AVATAR_KEYS, "avatar", deny);
      }
      if (p.addWorkspaces !== undefined) {
        const dirs = requireStringArray(p.addWorkspaces, "addWorkspaces");
        if (this.initialized && this.hub.available) {
          for (const dir of dirs) {
            await this.hub.checkRemoteAssistantWorkspace(dir);
          }
        }
      }
      if (p.removeWorkspaces !== undefined) {
        requireStringArray(p.removeWorkspaces, "removeWorkspaces");
      }
    }
    if (method === "assistant.setAvatarImage") {
      assertAllowedKeys(p, REMOTE_ASSISTANT_IMAGE_KEYS, deny);
    }
    if (method === "assistant.saveTask") {
      assertAllowedKeys(p, REMOTE_ASSISTANT_SAVE_TASK_KEYS, deny);
      const kind = p.kind;
      if (kind !== "briefing" && kind !== "check") {
        deny("远程连接只能修改助理的每日简报或定期检查");
      }
    }
    if (method === "assistant.listMemory") {
      assertAllowedKeys(p, REMOTE_ASSISTANT_LIST_MEMORY_KEYS, deny);
    }
    if (method === "assistant.readMemory" || method === "assistant.deleteMemory") {
      assertAllowedKeys(p, REMOTE_ASSISTANT_MEMORY_ITEM_KEYS, deny);
      const name = reqString(p, "name");
      if (!isValidMemoryName(name)) {
        deny(`无效的记忆名称：${name}`);
      }
    }
  }

  private async checkAgent(method: string, params: unknown): Promise<void> {
    if (this.agentContext === undefined) {
      throw new RpcProtocolError("agent_not_allowed", "未登记外部 agent 连接上下文");
    }
    if (
      method !== "initialize" &&
      method !== "runtime.initialize" &&
      method !== "shutdown" &&
      method !== "runtime.shutdown" &&
      this.initPromise !== undefined
    ) {
      await this.initPromise.catch(() => undefined);
    }
    const agentDevice = this.agentHost.checkMethod(this.agentContext, method);
    if (
      method === "runtime.createSession" &&
      this.initialized &&
      this.hub.available &&
      agentDevice
    ) {
      const p = asParams(params);
      const rawPreset = optString(p, "permissionPreset");
      if (rawPreset !== undefined) {
        const normalized = parsePermissionPreset(rawPreset);
        if (normalized === undefined) {
          throw new InvalidParamsError(`无效的权限预设：${rawPreset}`);
        }
        if (presetRank(normalized) > presetRank(agentDevice.maxPermissionPreset)) {
          throw new InvalidParamsError(
            `权限预设 ${normalized} 超过外部 agent 的权限上限 ${agentDevice.maxPermissionPreset}`,
          );
        }
      }
      await this.hub.checkRemoteWorkspace(optString(p, "cwd"), optString(p, "workspaceRoot"));
    }
    if (
      (method === "runtime.renameSession" || method === "session.respondQuestion") &&
      this.initialized &&
      this.hub.available &&
      agentDevice
    ) {
      const p = asParams(params);
      const sessionId = reqString(p, "sessionId");
      const client = await this.resolveSessionClient(sessionId);
      if (client?.kind !== "agent" || client.id !== agentDevice.id) {
        const action =
          method === "runtime.renameSession"
            ? "重命名自己创建的会话"
            : "回答自己创建的会话中的提问";
        throw new RpcProtocolError("agent_not_allowed", `外部 agent 只能${action}`);
      }
    }
    if (
      (method === "session.respondPermission" || method === "session.respondSubagentPermission") &&
      this.initialized &&
      this.hub.available &&
      agentDevice
    ) {
      const p = asParams(params);
      const sessionId = reqString(p, "sessionId");
      // 子代理审批时 sessionId 即为父会话 ID，按父会话归属判定
      const client = await this.resolveSessionClient(sessionId);
      if (client?.kind !== "agent" || client.id !== agentDevice.id) {
        throw new RpcProtocolError(
          "agent_not_allowed",
          "外部 agent 只能处理自己创建的会话中的权限审批",
        );
      }
      const reply = reqObject(p, "reply");
      const remember = reply.remember;
      if (remember === "project" || remember === "always" || remember === "pattern") {
        throw new RpcProtocolError(
          "agent_not_allowed",
          "外部 agent 不能保存持久授权（project / always / pattern）",
        );
      }
      if (remember !== undefined && remember !== "session") {
        const desc = typeof remember === "string" ? remember : typeof remember;
        throw new InvalidParamsError(`无效的 reply.remember：${desc}`);
      }
      const decision = reply.decision;
      if (decision === "deny") {
        return;
      }
      if (decision === "allow") {
        if (!isHighestPermissionPreset(agentDevice.maxPermissionPreset)) {
          throw new RpcProtocolError(
            "agent_not_allowed",
            `仅权限上限为 bypass 的外部 agent 可批准权限请求（当前上限：${agentDevice.maxPermissionPreset}）`,
          );
        }
        return;
      }
      throw new InvalidParamsError("reply.decision 必须为 allow 或 deny");
    }
  }

  private async resolveSessionClient(sessionId: string): Promise<SessionClient | undefined> {
    const own = this.sessions.get(sessionId);
    if (own !== undefined) {
      return own.session.state().meta.client;
    }
    for (const open of this.hub.openSessions()) {
      if (open.id === sessionId) {
        return open.state().meta.client;
      }
    }
    const summaries = await this.runtime().listSessions({
      includeArchived: true,
      includeSubagents: true,
    });
    return summaries.find((s) => s.id === sessionId)?.client;
  }

  private get remoteLimit(): number {
    return this.options.remoteMessageLimit ?? REMOTE_MESSAGE_LIMIT;
  }

  /** 远程连接的结果超过通道上限时改报错误，避免整条加密通道被关闭 */
  private checkRemoteSize(method: string, line: string, result?: unknown): void {
    if (this.origin !== "remote" || Buffer.byteLength(line, "utf8") <= this.remoteLimit) return;
    if (method === "session.readFile") {
      const bytes = (result as SessionFileContent | null | undefined)?.bytes;
      throw sessionErrorWithBytes("file_too_large", "文件过大，无法经远程连接传输", bytes);
    }
    throw new RpcProtocolError(
      "response_too_large",
      `${method} 的结果过大，无法经远程连接传输，请在电脑上查看`,
    );
  }

  // ── 生命周期 ─────────────────────────────────────────────

  /** 中断运行中的 Turn、关闭全部会话、释放 Runtime 资源；幂等 */
  private cleanup(): Promise<void> {
    this.cleanupPromise ??= (async () => {
      this.shuttingDown = true;
      if (this.origin === "local") {
        this.hub.stopping = true;
        this.remote?.stop();
        await this.agentHost.stop();
        await this.hub.closeRemotes();
        this.hub.interruptAll();
      }
      this.abort.abort();
      // 握手与会话打开可能还在途中：等它们落定，新打开的会话在 register 里被直接关闭
      await this.initPromise?.catch(() => undefined);
      await Promise.allSettled([...this.opening]);
      // 进行中的登录先取消（关闭回环端口）；其 login.completed 仍照常推送
      for (const entry of this.logins.values()) {
        entry.resolveStarted();
        entry.session.cancel();
      }
      for (const pairing of this.chatPairings.values()) pairing.cancel();
      this.chatPairings.clear();
      // 本连接的未提交草稿绑定其创建配置；丢弃只释放内存，不写盘也不消费登录
      for (const [draftId, record] of this.providerDrafts) {
        discardProvider(record.config, draftId);
      }
      this.providerDrafts.clear();
      // 完成未提交的草稿登录：丢弃暂存凭据
      for (const [loginId, config] of this.draftLogins) {
        discardDraftLogin(config, loginId);
      }
      this.draftLogins.clear();
      // 子会话观察：撤监听、取消回放、丢缓冲；不触碰子会话的运行、锁与并发槽
      this.cancelSubagentWatches();
      this.cancelSessionObserves();
      for (const entry of this.sessions.values()) {
        entry.generation++;
        entry.unsubscribe?.();
      }
      const sessionIds = [...this.sessions.keys()];
      this.sessions.clear();
      if (this.origin === "remote" || this.origin === "agent") this.requests.clear();
      // 整个后台收尾：中断并关闭全部会话、释放 Runtime 资源
      if (this.origin === "local") await this.hub.shutdown();
      else await Promise.all(sessionIds.map((id) => this.hub.release(id)));
    })();
    return this.cleanupPromise;
  }

  private runtime(): Runtime {
    return this.hub.runtime();
  }

  private providerConfig(): ProviderState {
    return this.hub.providerConfig();
  }

  private workspaceOf(p: Params): Promise<string | undefined> {
    return this.hub.workspaceOf(p);
  }

  private async parseMemoryTarget(
    p: Params,
  ): Promise<{ scope: MemoryScope; key?: string; workspaceRoot?: string }> {
    const scope = reqString(p, "scope");
    if (!isMemoryScope(scope)) {
      throw new InvalidParamsError(`无效的记忆范围：${scope}`);
    }
    const key = optString(p, "key");
    const workspaceRoot = await this.workspaceOf(p);
    return {
      scope,
      ...(key !== undefined ? { key } : {}),
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    };
  }

  private enqueueConfig<T>(task: (config: RuntimeConfig) => Promise<T>): Promise<T> {
    return this.hub.enqueueConfig(task);
  }

  private readonly commitMarketplace = <T>(write: () => Promise<T>) => this.enqueueConfig(write);

  private reloadProviders(notify = true): Promise<void> {
    return this.hub.reloadProviders(notify);
  }

  private mutateAndReload<T>(
    mutate: (config: RuntimeConfig) => Promise<T>,
    notify = true,
  ): Promise<T> {
    return this.hub.mutateAndReload(mutate, notify);
  }

  // ── 登录会话 ─────────────────────────────────────────────

  private loginOptions(p: Params, unstored: LoginEntry["unstored"]): ProviderLoginOptions {
    const options: ProviderLoginOptions = {
      onUnstoredKey: (key, envName) => {
        unstored.value ??= { key, envName };
      },
    };
    const remote = optBool(p, "remote");
    if (remote !== undefined) options.remote = remote;
    const accountStorage = optString(p, "accountStorage");
    if (accountStorage !== undefined) {
      if (accountStorage !== "plaintext" && accountStorage !== "memory") {
        throw new InvalidParamsError(`accountStorage 必须是 "plaintext" 或 "memory"`);
      }
      options.accountStorage = accountStorage;
    }
    return options;
  }

  private loginStarted(loginId: string, session: LoginSession): LoginStarted {
    return {
      loginId,
      authorizeUrl: session.authorizeUrl,
      manualInput: session.manualInput,
      ...(session.userCode !== undefined ? { userCode: session.userCode } : {}),
      expiresAt: session.expiresAt,
    };
  }

  private registerLogin(
    loginId: string,
    kind: LoginEntry["kind"],
    config: RuntimeConfig,
    session: LoginSession,
    unstored: LoginEntry["unstored"],
  ): void {
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    this.logins.set(loginId, { session, kind, config, started, resolveStarted, unstored });
    void session.completion.then(
      (result) => this.finishLogin(loginId, result),
      (error: unknown) => this.finishLogin(loginId, undefined, error),
    );
  }

  /**
   * 登录完成：移出进行中表，先等对应 start 响应写出（顺序保证），
   * saved 成功时先串行重载（providersChanged），最后推 login.completed。
   */
  private async finishLogin(loginId: string, result?: LoginResult, error?: unknown): Promise<void> {
    const entry = this.logins.get(loginId);
    if (entry === undefined) return;
    if (result === undefined) this.draftLogins.delete(loginId);
    await entry.started;
    this.logins.delete(loginId);
    let warning: string | undefined;
    if (result !== undefined && entry.kind === "saved") {
      try {
        await this.enqueueConfig(() => this.reloadProviders());
      } catch (e) {
        // 凭据已写入但 Runtime 仍用旧配置：结果照常推，附重载失败提示
        warning = e instanceof Error ? e.message : String(e);
      }
    }
    const params: LoginCompleted = { loginId };
    if (result !== undefined) {
      params.result = {
        providerId: result.providerId,
        ...(result.account !== undefined ? { account: result.account } : {}),
      };
    } else {
      // ProviderLoginError 只有固定文案；其他异常不能把授权内容带给客户端（同 safeLoginError）
      params.error =
        error instanceof ProviderLoginError
          ? { code: error.code, message: error.message }
          : { code: "failed", message: "登录未完成，请重新登录" };
    }
    if (entry.unstored.value !== undefined) {
      params.unstoredKey = entry.unstored.value;
      entry.unstored.value = undefined;
    }
    if (warning !== undefined) params.warning = warning;
    if (entry.kind === "mcp")
      this.send({
        jsonrpc: "2.0",
        method: "mcp.loginCompleted",
        params: { loginId, ...(params.error && { error: params.error }) },
      });
    else this.send({ jsonrpc: "2.0", method: "login.completed", params });
  }

  /** 请求失败时把敏感参数值从错误文本中抹掉（SENSITIVE_METHODS） */
  private redactSecrets(method: string, params: unknown, error: RpcErrorObject): RpcErrorObject {
    const extract = SENSITIVE_METHODS[method as RpcMethodName];
    if (extract === undefined) return error;
    const p =
      typeof params === "object" && params !== null && !Array.isArray(params)
        ? (params as Params)
        : {};
    const secrets = extract(p).filter((secret) => secret !== "");
    if (secrets.length === 0) return error;
    const redact = (text: string): string =>
      secrets.reduce((out, secret) => out.split(secret).join("[redacted]"), text);
    const data =
      error.data === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(error.data).map(([key, value]) => [
              key,
              typeof value === "string" ? redact(value) : value,
            ]),
          );
    return {
      code: error.code,
      message: redact(error.message),
      ...(data !== undefined ? { data } : {}),
    };
  }

  private session(p: Params): OpenSession {
    const sessionId = reqString(p, "sessionId");
    const entry = this.sessions.get(sessionId);
    if (entry === undefined) {
      throw new RpcProtocolError("unknown_session", `没有打开的会话：${sessionId}`);
    }
    return entry;
  }

  /** 登记一个新打开的会话；服务端已在关闭时直接关掉它 */
  private async register(session: RuntimeSession, acquired = false): Promise<SessionOpened> {
    if (!acquired) this.hub.addSession(session);
    if (this.shuttingDown) {
      await this.hub.release(session.id).catch(() => undefined);
      throw new RpcProtocolError("shutting_down", "服务端正在关闭");
    }
    this.sessions.set(session.id, { session, unsubscribe: undefined, generation: 0 });
    const state = session.state();
    const recipe = state.meta.agent?.recipe;
    const externalGroup =
      this.origin === "remote" &&
      recipe !== undefined &&
      (
        await this.runtime()
          .listExternalAgentSessionGroups({ cacheOnly: true })
          .catch(() => [])
      ).find((group) => group.recipe === recipe);
    const residentModels =
      externalGroup &&
      (state.meta.parent ||
        state.meta.suite?.role === "coordinator" ||
        session
          .durableEvents()
          .findLast((e) => e.type === "ensemble.created" || e.type === "ensemble.ended")?.type ===
          "ensemble.created")
        ? {
            recipe: externalGroup.recipe,
            displayName: externalGroup.displayName,
            allowedPresets: externalGroup.allowedPresets,
            models: externalGroup.models,
          }
        : undefined;
    return {
      sessionId: session.id,
      ...(externalGroup && externalGroup.fork ? { externalFork: true } : {}),
      ...(residentModels ? { residentModels } : {}),
      meta: state.meta,
      config: state.config,
      warnings: [...session.warnings],
      ...(session.recovery !== undefined ? { recovery: session.recovery } : {}),
      lastSeq: state.lastSeq,
    };
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.opening.add(promise);
    const done = () => {
      this.opening.delete(promise);
    };
    promise.then(done, done);
    return promise;
  }

  // ── 订阅与回放 ───────────────────────────────────────────

  /**
   * 先挂监听并缓冲，再推 seq > afterSeq 的持久事件（分批，批间让出事件循环），
   * 之后按 seq 去重冲刷缓冲，再转实时（events.md 第 1 节、ADR-0044 第 5 节）。
   * 临时事件不回放，只推订阅时由 Core 补发的快照（eseq: 0）及订阅之后发生的事件。
   */
  private async subscribe(entry: OpenSession, afterSeq: number): Promise<number> {
    entry.unsubscribe?.();
    const generation = ++entry.generation;
    const sessionId = entry.session.id;
    const chunk = Math.max(1, this.options.replayChunkSize ?? DEFAULT_REPLAY_CHUNK);
    let lastSeq = afterSeq;
    let replaying = true;
    const buffer: RuntimeEvent[] = [];

    const push = (event: RuntimeEvent): void => {
      if (entry.generation !== generation) return;
      if ("seq" in event) {
        // 持久事件按 seq 去重：已在回放里推过的（含"已写日志、尚未分发给监听器"的）跳过
        if (event.seq <= lastSeq) return;
        lastSeq = event.seq;
      }
      this.send({ jsonrpc: "2.0", method: "event", params: { sessionId, event } });
    };

    entry.unsubscribe = entry.session.subscribe((event) => {
      if (replaying) buffer.push(event);
      else push(event);
    });

    const snapshot = entry.session.durableEvents().filter((event) => event.seq > afterSeq);
    for (let i = 0; i < snapshot.length; i += chunk) {
      if (entry.generation !== generation) return lastSeq;
      for (const event of snapshot.slice(i, i + chunk)) push(event);
      if (i + chunk < snapshot.length) {
        await (this.options.replayYield?.() ?? new Promise<void>((r) => setImmediate(r)));
      }
    }
    replaying = false;
    for (const event of buffer.splice(0)) push(event);
    return lastSeq;
  }

  // ── 子会话只读观察 ────────────────────────────────────────

  private releaseSubagentWatch(watch: SubagentWatch): void {
    if (this.subagentWatches.get(watch.subscriptionId) === watch) {
      this.subagentWatches.delete(watch.subscriptionId);
    }
    const pair = subagentPairKey(watch.parentSessionId, watch.childSessionId);
    if (this.subagentPairs.get(pair) === watch.subscriptionId) this.subagentPairs.delete(pair);
  }

  private cancelSubagentWatch(watch: SubagentWatch): void {
    if (!watch.cancelled) {
      watch.cancelled = true;
      watch.controller.abort();
      watch.observation?.unsubscribe();
    }
    this.releaseSubagentWatch(watch);
  }

  private cancelSubagentWatches(match?: (watch: SubagentWatch) => boolean): void {
    for (const watch of [...this.subagentWatches.values()]) {
      if (match === undefined || match(watch)) this.cancelSubagentWatch(watch);
    }
  }

  private cancelSessionObserves(): void {
    for (const controller of this.sessionObserves.values()) {
      controller.abort();
    }
    this.sessionObserves.clear();
  }

  private async observeSession(p: Params): Promise<RpcMethods["session.observe"]["result"]> {
    const sessionId = reqString(p, "sessionId");
    const observeId = reqString(p, "observeId");
    if (observeId === "" || observeId.length > 128) {
      throw new InvalidParamsError("observeId 必须是 1 到 128 个字符的非空字符串");
    }
    const afterSeq = optInt(p, "afterSeq");
    if (afterSeq !== undefined && (!Number.isSafeInteger(afterSeq) || afterSeq < 0)) {
      throw new InvalidParamsError("afterSeq 必须是非负整数");
    }
    if (this.sessionObserves.has(observeId)) {
      throw new InvalidParamsError("observeId 已在使用");
    }
    if (this.shuttingDown || this.closed) {
      throw new RpcProtocolError("shutting_down", "服务端正在关闭");
    }
    const controller = new AbortController();
    this.sessionObserves.set(observeId, controller);
    try {
      return await this.runtime().observeSession(
        {
          sessionId,
          ...(afterSeq !== undefined ? { afterSeq } : {}),
          signal: controller.signal,
        },
        {
          onEvent: (event) => {
            if (controller.signal.aborted || this.closed) return;
            this.send({
              jsonrpc: "2.0",
              method: "session.observeEvent",
              params: { observeId, sessionId, event },
            });
          },
        },
      );
    } catch (error) {
      if (error instanceof SessionError && error.code === "invalid_after_seq") {
        throw new InvalidParamsError(error.message);
      }
      throw error;
    } finally {
      if (this.sessionObserves.get(observeId) === controller) {
        this.sessionObserves.delete(observeId);
      }
    }
  }

  private requireRemoteParentSession(parentSessionId: string): void {
    if (this.origin === "remote" && !this.sessions.has(parentSessionId)) {
      throw new RpcProtocolError("unknown_session", `没有打开的会话：${parentSessionId}`);
    }
  }

  private async subscribeSubagent(p: Params): Promise<RpcMethods["subagent.subscribe"]["result"]> {
    const parentSessionId = reqString(p, "parentSessionId");
    const childSessionId = reqString(p, "childSessionId");
    const subscriptionId = reqString(p, "subscriptionId");
    if (subscriptionId === "" || subscriptionId.length > 128) {
      throw new InvalidParamsError("subscriptionId 必须是 1 到 128 个字符的非空字符串");
    }
    const afterSeq = optInt(p, "afterSeq");
    if (afterSeq !== undefined && (!Number.isSafeInteger(afterSeq) || afterSeq < 0)) {
      throw new InvalidParamsError("afterSeq 必须是非负整数");
    }
    if (this.subagentWatches.has(subscriptionId)) {
      throw new InvalidParamsError("subscriptionId 已在使用");
    }
    if (this.shuttingDown || this.closed) {
      throw new RpcProtocolError("shutting_down", "服务端正在关闭");
    }
    this.requireRemoteParentSession(parentSessionId);
    // 同一 (parent, child) 再订阅替换旧观察；其他 child 与其他连接互不影响
    const pair = subagentPairKey(parentSessionId, childSessionId);
    const previous = this.subagentPairs.get(pair);
    const previousWatch = previous === undefined ? undefined : this.subagentWatches.get(previous);
    if (previousWatch !== undefined) this.cancelSubagentWatch(previousWatch);

    const watch: SubagentWatch = {
      subscriptionId,
      parentSessionId,
      childSessionId,
      controller: new AbortController(),
      observation: undefined,
      cancelled: false,
      ended: false,
    };
    this.subagentWatches.set(subscriptionId, watch);
    this.subagentPairs.set(pair, subscriptionId);
    const cancelled = (): RpcProtocolError =>
      new RpcProtocolError("subscription_cancelled", "子会话观察已被取消或替换");
    try {
      const observation = await this.runtime().observeSubagent(
        {
          parentSessionId,
          childSessionId,
          ...(afterSeq !== undefined ? { afterSeq } : {}),
          signal: watch.controller.signal,
        },
        {
          onEvent: (event) => {
            if (watch.cancelled || watch.ended || event.sessionId !== childSessionId) return;
            this.send({
              jsonrpc: "2.0",
              method: "subagent.event",
              params: { subscriptionId, parentSessionId, childSessionId, event },
            });
          },
          onEnd: (end) => {
            if (watch.cancelled || watch.ended) return;
            watch.ended = true;
            this.send({
              jsonrpc: "2.0",
              method: "subagent.closed",
              params: { subscriptionId, parentSessionId, childSessionId, end },
            });
            // 自然 closed 后释放表项
            this.releaseSubagentWatch(watch);
          },
        },
      );
      if (watch.cancelled) {
        // 建立期间被撤销：返回的观察不得复活
        observation.unsubscribe();
        throw cancelled();
      }
      watch.observation = observation;
      return {
        lastSeq: observation.lastSeq,
        summary: observation.summary,
        mode: observation.mode,
      };
    } catch (error) {
      if (watch.cancelled) throw cancelled();
      this.cancelSubagentWatch(watch);
      if (error instanceof SessionError && error.code === "invalid_after_seq") {
        throw new InvalidParamsError(error.message);
      }
      throw error;
    }
  }

  // ── 方法表 ───────────────────────────────────────────────

  private buildHandlers(): HandlerTable {
    const remote = (): RemoteHost => {
      if (!this.remote)
        throw new RpcProtocolError("remote_unavailable", "服务端未提供远程主机功能");
      return this.remote;
    };
    const handleInitialize = async (p: Params) => {
      if (this.initPromise !== undefined) {
        throw new RpcProtocolError("already_initialized", "initialize 只能调用一次");
      }
      const version = reqInt(p, "protocolVersion");
      if (version !== RPC_PROTOCOL_VERSION) {
        throw new RpcProtocolError(
          "protocol_version_mismatch",
          `协议版本不一致：客户端 ${version}，服务端 ${RPC_PROTOCOL_VERSION}`,
        );
      }
      const clientName = reqString(p, "clientName");
      const capabilities = reqObject(p, "capabilities");
      const interactive = optBool(capabilities, "interactive") ?? false;
      const requestedCompression = Array.isArray(capabilities.compression)
        ? capabilities.compression
        : undefined;
      const selectedCompression: CompressionAlgorithm | undefined =
        this.origin === "remote" &&
        this.transport.enableSendCompression !== undefined &&
        requestedCompression?.includes("deflate-raw")
          ? "deflate-raw"
          : undefined;
      if ((this.origin === "remote" || this.origin === "agent") && !this.hub.available) {
        throw new RpcProtocolError(
          "runtime_unavailable",
          "本机连接尚未完成握手，Runtime 不可用；可稍后重试",
        );
      }
      let finishInit!: () => void;
      const initFinished = new Promise<void>((resolve) => {
        finishInit = resolve;
      });
      const init = (
        this.origin === "local" && !this.hub.available
          ? this.options.createRuntime({ clientName, interactive })
          : Promise.resolve(undefined)
      )
        .then(async (handle) => {
          if (handle !== undefined) this.hub.setHandle(handle);
          if (this.origin !== "remote") {
            this.initialized = true;
          }
          if (this.origin === "local" && !this.hub.stopping) {
            try {
              await this.remote?.start();
            } catch (err) {
              console.error(
                `[remote] 启动远程主机失败: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
            try {
              await this.agentHost.start();
            } catch (err) {
              const failure = this.agentHost.recordStartFailure(err);
              console.error(
                `[agent-pipe] ${failure.message} (${err instanceof Error ? err.message : String(err)})`,
              );
            }
          }
          if (this.origin === "agent" && this.agentContext !== undefined) {
            this.agentHost.onInitialize(this.agentContext, {
              clientName,
              processInfo: parseAgentProcessInfo(p.processInfo),
            });
          }
        })
        .catch((error: unknown) => {
          // 创建失败：允许客户端修正后重试
          this.initialized = false;
          this.initPromise = undefined;
          this.pendingInitCompletion = undefined;
          finishInit();
          throw error;
        });
      this.initPromise = this.origin === "remote" ? init.then(() => initFinished) : init;
      if (this.origin === "remote") {
        this.pendingInitCompletion = {
          ...(selectedCompression !== undefined ? { compression: selectedCompression } : {}),
          resolve: finishInit,
        };
      }
      await init;
      const registeredAgent =
        this.origin === "agent" && this.agentContext !== undefined
          ? this.agentHost.getRegisteredAgent(this.agentContext.agentId)
          : undefined;
      return {
        protocolVersion: RPC_PROTOCOL_VERSION,
        nocturneVersion: this.options.nocturneVersion,
        sessionHistoryBoundary: true as const,
        assistantSettings: true as const,
        ...(this.hub.sessionsDir !== undefined ? { sessionsDir: this.hub.sessionsDir } : {}),
        ...(selectedCompression !== undefined ? { compression: selectedCompression } : {}),
        ...(registeredAgent !== undefined
          ? {
              agent: {
                id: registeredAgent.id,
                scope: registeredAgent.scope,
                maxPermissionPreset: registeredAgent.maxPermissionPreset,
              },
            }
          : {}),
      };
    };
    const handleShutdown = async () => {
      await this.cleanup();
      return null;
    };
    const handleAgentDescribe = () => this.agentHost.describe();
    const handleAgentSetScope = (p: Params) => {
      const id = reqString(p, "id");
      const scopeRaw = reqString(p, "scope");
      if (scopeRaw !== "read-only" && scopeRaw !== "run") {
        throw new InvalidParamsError("scope 必须是 read-only 或 run");
      }
      const maxPresetRaw = optString(p, "maxPreset") ?? optString(p, "maxPermissionPreset");
      let maxPermissionPreset: PermissionPresetName | undefined;
      if (maxPresetRaw !== undefined) {
        const normalized = parsePermissionPreset(maxPresetRaw);
        if (normalized === undefined) {
          throw new InvalidParamsError(`无效的权限上限预设：${maxPresetRaw}`);
        }
        maxPermissionPreset = normalized;
      }
      return this.agentHost.setScope({
        id,
        scope: scopeRaw,
        ...(maxPermissionPreset !== undefined ? { maxPermissionPreset } : {}),
      });
    };
    return {
      "remote.describe": async () => this.attachAgentsToStatus(await remote().describe()),
      "remote.register": async (p) =>
        this.attachAgentsToStatus(await remote().register(reqString(p, "invite"))),
      "remote.unregister": async () => this.attachAgentsToStatus(await remote().unregister()),
      "remote.setEnabled": async (p) => {
        const enabled = optBool(p, "enabled");
        if (enabled === undefined) throw new InvalidParamsError("enabled 必须是布尔值");
        return this.attachAgentsToStatus(await remote().setEnabled(enabled));
      },
      "remote.setLanDirect": async (p) => {
        const enabled = optBool(p, "enabled");
        if (enabled === undefined) throw new InvalidParamsError("enabled 必须是布尔值");
        return this.attachAgentsToStatus(await remote().setLanDirect(enabled));
      },
      "remote.lanEndpoints": () => remote().lanEndpoints(),
      "remote.startPairing": () => remote().startPairing(),
      "remote.cancelPairing": () => remote().cancelPairing(),
      "remote.removeDevice": async (p) =>
        this.attachAgentsToStatus(await remote().removeDevice(reqString(p, "id"))),
      "remote.disconnectDevice": (p) => remote().disconnectDevice(reqString(p, "id")),
      "remote.push": () => remote().push(),
      "agent.describe": handleAgentDescribe,
      "agent.list": handleAgentDescribe,
      "agent.respondPairing": (p) => {
        const approved = optBool(p, "approve") ?? optBool(p, "approved");
        if (approved === undefined) {
          throw new InvalidParamsError("approve/approved 必须是布尔值");
        }
        const requestId = optString(p, "requestId");
        const agentId = optString(p, "agentId");
        const scopeRaw = optString(p, "scope");
        if (scopeRaw !== undefined && scopeRaw !== "read-only" && scopeRaw !== "run") {
          throw new InvalidParamsError("scope 必须是 read-only 或 run");
        }
        const maxPresetRaw = optString(p, "maxPreset") ?? optString(p, "maxPermissionPreset");
        let maxPermissionPreset: PermissionPresetName | undefined;
        if (maxPresetRaw !== undefined) {
          const normalized = parsePermissionPreset(maxPresetRaw);
          if (normalized === undefined) {
            throw new InvalidParamsError(`无效的权限上限预设：${maxPresetRaw}`);
          }
          maxPermissionPreset = normalized;
        }
        return this.agentHost.respondPairing({
          ...(requestId !== undefined ? { requestId } : {}),
          ...(agentId !== undefined ? { agentId } : {}),
          approved,
          ...(scopeRaw !== undefined ? { scope: scopeRaw } : {}),
          ...(maxPermissionPreset !== undefined ? { maxPermissionPreset } : {}),
        });
      },
      "agent.setScope": handleAgentSetScope,
      "agent.update": handleAgentSetScope,
      "agent.revoke": (p) => this.agentHost.revoke(reqString(p, "id")),
      initialize: handleInitialize,
      "runtime.initialize": handleInitialize,
      shutdown: handleShutdown,
      "runtime.shutdown": handleShutdown,

      "runtime.listSessions": async (p) => {
        const cwd = optString(p, "cwd");
        const includeSubagents = optBool(p, "includeSubagents");
        const includeSuiteCoordinators = optBool(p, "includeSuiteCoordinators");
        const includeArchived = this.origin === "local" && optBool(p, "includeArchived") === true;
        const summaries = await this.runtime().listSessions({
          includeArchived,
          ...(cwd !== undefined ? { cwd } : {}),
          ...(includeSubagents !== undefined ? { includeSubagents } : {}),
          ...(includeSuiteCoordinators !== undefined ? { includeSuiteCoordinators } : {}),
        });
        return summaries.map((summary) => {
          const status = this.hub.sessionStatus(summary.id);
          const runningSince = this.hub.sessionRunningSince(summary.id);
          return {
            ...summary,
            openHere: this.hub.isOpenHere(summary.id),
            clientOpen: this.hub.isClientOpen(summary.id),
            ...(status !== undefined ? { status } : {}),
            ...(runningSince !== undefined ? { runningSince } : {}),
          };
        });
      },
      "runtime.searchSessions": async (p) => {
        const query = reqString(p, "query");
        const searchId = optString(p, "searchId");
        this.sessionSearch?.abort();
        const controller = new AbortController();
        this.sessionSearch = controller;
        let pending: RpcResult<"runtime.searchSessions"> = [];
        let updates: RpcResult<"runtime.searchSessions"> = [];
        let firstBatchComplete = false;
        let trailing: RpcResult<"runtime.searchSessions"> = [];
        let timer: ReturnType<typeof setTimeout> | undefined;
        const flush = () => {
          timer = undefined;
          if (controller.signal.aborted || searchId === undefined) return;
          if (pending.length === 0 && updates.length === 0 && !firstBatchComplete) return;
          this.send({
            jsonrpc: "2.0",
            method: "runtime.sessionSearchProgress",
            params: {
              searchId,
              results: pending,
              ...(!firstBatchComplete && updates.length > 0 ? { updates } : {}),
              ...(firstBatchComplete ? { firstBatchComplete: true } : {}),
            },
          });
          if (firstBatchComplete && (trailing.length > 0 || updates.length > 0)) {
            this.send({
              jsonrpc: "2.0",
              method: "runtime.sessionSearchProgress",
              params: { searchId, results: trailing, ...(updates.length > 0 ? { updates } : {}) },
            });
          }
          pending = [];
          updates = [];
          trailing = [];
          firstBatchComplete = false;
        };
        const clear = () => {
          if (timer !== undefined) clearTimeout(timer);
          timer = undefined;
          pending = [];
          updates = [];
          trailing = [];
          firstBatchComplete = false;
        };
        controller.signal.addEventListener("abort", clear, { once: true });
        try {
          const results = await this.runtime().searchSessions(query, {
            includeArchived: this.origin === "local" && optBool(p, "includeArchived") === true,
            signal: controller.signal,
            onProgress: (batch, progress) => {
              if (controller.signal.aborted || searchId === undefined) return;
              (firstBatchComplete ? trailing : pending).push(...batch);
              if (progress?.updates !== undefined) updates.push(...progress.updates);
              firstBatchComplete ||= progress?.firstBatchComplete === true;
              timer ??= setTimeout(flush, 100);
            },
          });
          if (timer !== undefined) clearTimeout(timer);
          flush();
          return controller.signal.aborted ? [] : results;
        } catch (error) {
          if (controller.signal.aborted) return [];
          throw error;
        } finally {
          clear();
          controller.signal.removeEventListener("abort", clear);
          if (this.sessionSearch === controller) this.sessionSearch = undefined;
        }
      },
      "runtime.listPages": async (p) => {
        const projectKey = optString(p, "projectKey");
        const workspaceRoot = optString(p, "workspaceRoot");
        const allProjects = optBool(p, "allProjects");
        return this.runtime().listPages({
          ...(projectKey !== undefined ? { projectKey } : {}),
          ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
          ...(allProjects !== undefined ? { allProjects } : {}),
        });
      },
      "runtime.listPageProjects": async (p) => {
        const workspaceRoot = optString(p, "workspaceRoot");
        return this.runtime().listPageProjects({
          ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
        });
      },
      "runtime.getPage": async (p) => {
        const sessionId = reqString(p, "sessionId");
        const page = reqString(p, "page");
        const found = await this.runtime().getPage({ sessionId, page });
        return { page: found ?? null };
      },
      "runtime.getArtifactThumbnail": async (p) => {
        const artifactId = reqString(p, "artifactId");
        const updatedAt = reqString(p, "updatedAt");
        const bytes = await this.runtime().getArtifactThumbnail({ artifactId, updatedAt });
        return bytes === undefined ? {} : { data: Buffer.from(bytes).toString("base64") };
      },
      "runtime.saveArtifactThumbnail": async (p) => {
        const artifactId = reqString(p, "artifactId");
        const updatedAt = reqString(p, "updatedAt");
        const data = Buffer.from(reqString(p, "data"), "base64");
        await this.runtime().saveArtifactThumbnail({ artifactId, updatedAt, data });
        return { ok: true };
      },
      "openArtifact.openView": async (p) => {
        const url = reqString(p, "url");
        const rawTheme = p.theme;
        let theme: { scheme: "light" | "dark"; accent?: string | undefined } | undefined;
        if (rawTheme !== undefined && rawTheme !== null) {
          if (typeof rawTheme !== "object" || Array.isArray(rawTheme)) {
            throw new InvalidParamsError("theme 必须是对象");
          }
          const t = rawTheme as Record<string, unknown>;
          if (t.scheme !== "light" && t.scheme !== "dark") {
            throw new InvalidParamsError("theme.scheme 必须是 light 或 dark");
          }
          const accent = typeof t.accent === "string" ? t.accent : undefined;
          theme = { scheme: t.scheme, ...(accent !== undefined ? { accent } : {}) };
        }
        return this.runtime().openArtifactView(url, theme !== undefined ? { theme } : undefined);
      },
      "openArtifact.resolveLocalUrl": async (p) => {
        const url = reqString(p, "url");
        return this.runtime().resolveLocalArtifactUrl(url);
      },
      "openArtifact.embedOrigins": async () => {
        const origins = await this.runtime().openArtifactEmbedOrigins();
        return { origins };
      },
      "openArtifact.sites": (p) => {
        const action = reqString(p, "action");
        switch (action) {
          case "list":
            return this.runtime().openArtifactSites({ action });
          case "connect":
            return this.runtime().openArtifactSites({ action, address: reqString(p, "address") });
          case "wait":
          case "cancel":
          case "disconnect":
          case "default":
            return this.runtime().openArtifactSites({ action, name: reqString(p, "name") });
          default:
            throw new InvalidParamsError("action 无效");
        }
      },
      "openArtifact.setTheme": async (p) => {
        const rawTheme = p.theme;
        if (
          rawTheme === undefined ||
          rawTheme === null ||
          typeof rawTheme !== "object" ||
          Array.isArray(rawTheme)
        ) {
          throw new InvalidParamsError("theme 必须是对象");
        }
        const t = rawTheme as Record<string, unknown>;
        if (t.scheme !== "light" && t.scheme !== "dark") {
          throw new InvalidParamsError("theme.scheme 必须是 light 或 dark");
        }
        const accent = typeof t.accent === "string" ? t.accent : undefined;
        await this.runtime().setOpenArtifactTheme({
          scheme: t.scheme,
          ...(accent !== undefined ? { accent } : {}),
        });
        return null;
      },
      "openArtifact.closeView": (p) => {
        this.runtime().closeOpenArtifactView(reqString(p, "view"));
        return null;
      },
      "runtime.usageStats": (p) => {
        const days = p.days;
        if (
          days !== undefined &&
          (typeof days !== "number" || !Number.isInteger(days) || days <= 0)
        )
          throw new InvalidParamsError("days 必须是正整数");
        return this.runtime().usageStats(days === undefined ? {} : { days });
      },
      "runtime.createSession": (p) =>
        this.track(
          (async () => {
            const sessionCwd = optString(p, "cwd");
            const sessionRoot = optString(p, "workspaceRoot");
            const targetWorkspace =
              (await this.workspaceOf(p)) ??
              (sessionCwd !== undefined
                ? await this.hub.workspaceOf({ workspaceRoot: sessionCwd })
                : undefined);

            let resolvedModel: ModelRef | string;
            if (p.model !== undefined && p.model !== null) {
              resolvedModel = reqModel(p, "model");
            } else if (this.origin === "agent") {
              const fallbackModel =
                this.runtime().defaultModel(
                  targetWorkspace !== undefined ? { workspaceRoot: targetWorkspace } : undefined,
                ) ??
                this.runtime().listModels(
                  targetWorkspace !== undefined ? { workspaceRoot: targetWorkspace } : undefined,
                )[0]?.ref;
              if (fallbackModel === undefined) {
                throw new InvalidParamsError("未指定 model 且未找到可用的默认模型");
              }
              resolvedModel = fallbackModel;
            } else {
              resolvedModel = reqModel(p, "model");
            }

            const options: CreateSessionOptions = { model: resolvedModel };
            const preset = optString(p, "permissionPreset");
            if (preset !== undefined) options.permissionPreset = preset;
            const effort = optString(p, "reasoningEffort");
            if (effort !== undefined) {
              if (!isReasoningEffort(effort)) {
                throw new InvalidParamsError(`reasoningEffort 不是已知档位：${effort}`);
              }
              options.reasoningEffort = effort;
            }
            // 会话级工作区（ADR-0051）：单后台模式下客户端按会话传 cwd
            if (sessionCwd !== undefined) options.cwd = sessionCwd;
            if (sessionRoot !== undefined) options.workspaceRoot = sessionRoot;
            if (p.agent !== undefined && p.agent !== null) {
              if (this.origin === "remote") {
                throw new RpcProtocolError(
                  "remote_not_allowed",
                  "远程连接暂不支持新建外部 agent 会话",
                );
              }
              const agentObj = reqObject(p, "agent");
              const recipe = reqString(agentObj, "recipe").trim();
              if (recipe === "") {
                throw new InvalidParamsError("agent.recipe 不能为空");
              }
              options.agent = { recipe };
            }
            if (p.branch !== undefined && p.branch !== null) {
              if (this.origin !== "local") {
                throw new RpcProtocolError(
                  this.origin === "remote" ? "remote_not_allowed" : "agent_not_allowed",
                  "非本机连接不允许指定分支创建会话",
                );
              }
              const branchObj = reqObject(p, "branch");
              const branchName = reqString(branchObj, "name").trim();
              if (branchName === "") {
                throw new InvalidParamsError("branch.name 不能为空");
              }
              const createBranch = optBool(branchObj, "create");
              options.branch = {
                name: branchName,
                ...(createBranch !== undefined ? { create: createBranch } : {}),
              };
            }

            if (this.origin === "agent" && this.agentContext !== undefined) {
              const agentDevice = this.agentHost.getRegisteredAgent(this.agentContext.agentId);
              if (agentDevice === undefined) {
                throw new RpcProtocolError(
                  "agent_pairing_pending",
                  "请在 Nocturne 桌面端确认外部 agent 接入请求后重试",
                );
              }
              if (preset !== undefined) {
                const normalized = parsePermissionPreset(preset);
                if (normalized === undefined) {
                  throw new InvalidParamsError(`无效的权限预设：${preset}`);
                }
                if (presetRank(normalized) > presetRank(agentDevice.maxPermissionPreset)) {
                  throw new InvalidParamsError(
                    `权限预设 ${normalized} 超过外部 agent 的权限上限 ${agentDevice.maxPermissionPreset}`,
                  );
                }
                options.permissionPreset = normalized;
              } else {
                const settings = this.runtime().describeSettings(
                  targetWorkspace !== undefined ? { workspaceRoot: targetWorkspace } : undefined,
                );
                const presetItem = settings.find((s) => s.key === "permissions.preset");
                const userDefault =
                  parsePermissionPreset(
                    typeof presetItem?.effective === "string" ? presetItem.effective : "default",
                  ) ?? "default";
                options.permissionPreset = lowerPermissionPreset(
                  userDefault,
                  agentDevice.maxPermissionPreset,
                );
              }
              options.client = {
                kind: "agent",
                name: agentDevice.name,
                deviceId: agentDevice.id,
                id: agentDevice.id,
              };
            }

            const opened = await this.register(await this.runtime().createSession(options));
            this.hub.notifySessionsChanged();
            return opened;
          })(),
        ),
      "runtime.resumeSession": (p) =>
        this.track(
          (async () => {
            const sessionId = reqString(p, "sessionId");
            if (this.sessions.has(sessionId) || this.openingIds.has(sessionId)) {
              throw new RpcProtocolError(
                "session_already_open",
                `会话已在本连接中打开：${sessionId}`,
              );
            }
            const isReadOnlyAgent =
              this.origin === "agent" &&
              this.agentContext !== undefined &&
              this.agentHost.getRegisteredAgent(this.agentContext.agentId)?.scope === "read-only";
            const force = isReadOnlyAgent ? undefined : optBool(p, "force");
            const model =
              isReadOnlyAgent || p.model === undefined || p.model === null
                ? undefined
                : reqModel(p, "model");
            this.openingIds.add(sessionId);
            try {
              const session = await this.hub.resume(sessionId, {
                ...(force !== undefined ? { force } : {}),
                ...(model !== undefined ? { model } : {}),
              });
              if (this.origin === "agent" && session.state().meta.parent !== undefined) {
                await this.hub.release(session.id).catch(() => undefined);
                throw new RpcProtocolError(
                  "subagent_session_not_allowed",
                  "不能直接操作子代理会话，请通过父会话观察",
                );
              }
              return await this.register(session, true);
            } finally {
              this.openingIds.delete(sessionId);
            }
          })(),
        ),
      "runtime.listImportableSessions": async (p) =>
        this.runtime().listImportableSessions(importSource(reqString(p, "source"))),
      "runtime.importSession": async (p) => {
        const result = await this.runtime().importSession(
          importSource(reqString(p, "source")),
          reqString(p, "sourceId"),
        );
        this.hub.notifySessionsChanged();
        return result;
      },
      "runtime.forkSession": async (p) => {
        const targetSeq = optInt(p, "targetSeq");
        const sessionId = await this.runtime().forkSession(reqString(p, "sessionId"), {
          ...(targetSeq !== undefined ? { targetSeq } : {}),
        });
        this.hub.notifySessionsChanged();
        return { sessionId };
      },
      "runtime.renameSession": async (p) => {
        const sessionId = reqString(p, "sessionId");
        const title = reqString(p, "title");
        await this.runtime().renameSession(sessionId, title);
        this.hub.notifySessionsChanged();
        return null;
      },
      "runtime.archiveSession": async (p) => {
        await this.runtime().archiveSession(reqString(p, "sessionId"));
        this.hub.notifySessionsChanged();
        return null;
      },
      "runtime.unarchiveSession": async (p) => {
        await this.runtime().unarchiveSession(reqString(p, "sessionId"));
        this.hub.notifySessionsChanged();
        return null;
      },
      // 不在 REMOTE_METHODS：会运行本机的 gh，只服务桌面端的会话概览（ADR-0154）
      "runtime.sessionPullRequests": (p) =>
        this.runtime().sessionPullRequests({
          sessionId: reqString(p, "sessionId"),
          afterTurn: optBool(p, "afterTurn"),
        }),
      "runtime.removeSessionPullRequest": (p) =>
        this.runtime().removeSessionPullRequest({
          sessionId: reqString(p, "sessionId"),
          url: reqString(p, "url"),
        }),
      "runtime.setSessionPullRequestAutoArchive": (p) => {
        const enabled = p.enabled;
        if (typeof enabled !== "boolean") {
          throw new InvalidParamsError("参数 enabled 必须是布尔值");
        }
        return this.runtime().setSessionPullRequestAutoArchive({
          sessionId: reqString(p, "sessionId"),
          enabled,
        });
      },
      "runtime.listModels": async (p) => {
        const includeDisabled = optBool(p, "includeDisabled");
        return this.runtime().listModels({
          workspaceRoot: await this.workspaceOf(p),
          ...(includeDisabled !== undefined ? { includeDisabled } : {}),
        });
      },
      "runtime.defaultModel": async (p) =>
        this.runtime().defaultModel({ workspaceRoot: await this.workspaceOf(p) }) ?? null,
      "runtime.listRecentModels": () => this.runtime().listRecentModels(),
      "runtime.describeSettings": async (p) =>
        this.runtime().describeSettings({ workspaceRoot: await this.workspaceOf(p) }),
      "runtime.listShells": async (p) =>
        this.runtime().listShells({ workspaceRoot: await this.workspaceOf(p) }),
      // 不在 REMOTE_METHODS：只服务本机面板（ADR-0060），远程调用报 remote_not_allowed
      "runtime.readFile": async (p) => {
        const file = await this.runtime().readFile(reqString(p, "path"));
        if (file.kind === "text") return file;
        return { ...file, data: Buffer.from(file.data).toString("base64") };
      },
      "workspace.branches": (p) =>
        this.runtime().workspaceBranches({ workspace: reqString(p, "workspace") }),
      "workspace.switchBranch": async (p) => {
        const create = optBool(p, "create");
        await this.runtime().switchBranch({
          workspace: reqString(p, "workspace"),
          branch: reqString(p, "branch"),
          ...(create !== undefined ? { create } : {}),
        });
        return null;
      },
      "runtime.setShellSetting": async (p) => {
        const result = await this.runtime().setShellSetting(reqString(p, "kind"), {
          workspaceRoot: await this.workspaceOf(p),
        });
        this.hub.notifySettingsChanged();
        return result;
      },
      "runtime.updateSettings": async (p) => {
        const reviewerKey = optString(p, "reviewerKey");
        const decisionModelKey = optString(p, "decisionModelKey");
        const workspaceRoot = await this.workspaceOf(p);
        const result = await this.runtime().updateSettings(
          reqObject(p, "patch") as SettingsPatch,
          reviewerKey !== undefined || decisionModelKey !== undefined || workspaceRoot !== undefined
            ? {
                ...(reviewerKey !== undefined ? { reviewerKey } : {}),
                ...(decisionModelKey !== undefined ? { decisionModelKey } : {}),
                ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
              }
            : undefined,
        );
        this.hub.notifySettingsChanged();
        return result;
      },
      "runtime.setDefaultModel": async (p) => {
        const effort = optString(p, "reasoningEffort");
        if (effort !== undefined && !isReasoningEffort(effort)) {
          throw new InvalidParamsError(`reasoningEffort 不是已知档位：${effort}`);
        }
        const workspaceRoot = await this.workspaceOf(p);
        const result = await this.runtime().setDefaultModel(
          reqString(p, "model"),
          effort ?? null,
          workspaceRoot !== undefined ? { workspaceRoot } : undefined,
        );
        this.hub.notifySettingsChanged();
        return result;
      },
      "runtime.describeModelRoles": async (p) =>
        this.runtime().describeModelRoles({ workspaceRoot: await this.workspaceOf(p) }),
      "runtime.setModelRole": async (p) => {
        const role = reqString(p, "role");
        if (!(MODEL_ROLES as readonly string[]).includes(role)) {
          throw new InvalidParamsError(`role 必须是 ${MODEL_ROLES.join("/")} 之一`);
        }
        const workspaceRoot = await this.workspaceOf(p);
        const result = await this.runtime().setModelRole(
          role as ModelRole,
          optString(p, "ref") ?? null,
          workspaceRoot !== undefined ? { workspaceRoot } : undefined,
        );
        this.hub.notifySettingsChanged();
        return result;
      },
      "runtime.getPreference": (p) => this.runtime().getPreference(reqString(p, "key")) ?? null,
      "runtime.setPreference": async (p) => {
        await this.runtime().setPreference(reqString(p, "key"), optString(p, "value"));
        return null;
      },
      "runtime.listReviewerProviders": async (p) =>
        this.runtime().listReviewerProviders({ workspaceRoot: await this.workspaceOf(p) }),
      // 与配置变更方法走同一串行队列；完成后照常推 providersChanged 与 settingsChanged。多后台客户端
      // 不能再拿这条通知去触发别处的 reloadConfig，否则成环（rpc.md 3.1）
      "runtime.reloadConfig": async () => {
        await this.enqueueConfig(async () => {
          await this.reloadProviders();
          this.hub.notifySettingsChanged();
        });
        return null;
      },
      "mcp.describeMcpServers": (p) => this.runtime().describeMcpServers(p),
      // 只读 Hook 概览（返回本机配置文件路径，与 mcp.describeMcpServers 一致，不在 REMOTE_METHODS）
      "hooks.describeHooks": (p) =>
        this.runtime().describeHooks({ workspaceRoot: optString(p, "workspaceRoot") }),
      "agents.describeExternalAgents": (p) =>
        this.runtime().describeExternalAgents({ workspaceRoot: optString(p, "workspaceRoot") }),
      "agents.describeProjectSubagents": (p) =>
        this.runtime().describeProjectSubagents({ workspaceRoot: optString(p, "workspaceRoot") }),
      "agents.saveExternalAgent": (p) =>
        this.enqueueConfig(async () => {
          const result = await this.runtime().saveExternalAgent(
            p as unknown as Parameters<Runtime["saveExternalAgent"]>[0],
          );
          this.hub.notifyProvidersChanged();
          return result;
        }),
      "agents.deleteExternalAgent": (p) =>
        this.enqueueConfig(async () => {
          await this.runtime().deleteExternalAgent({ name: reqString(p, "name") });
          this.hub.notifyProvidersChanged();
          return null;
        }),
      "agents.setExternalAgentEnabled": (p) =>
        this.enqueueConfig(async () => {
          const enabled = optBool(p, "enabled");
          if (enabled === undefined) throw new InvalidParamsError("enabled 必须是布尔值");
          await this.runtime().setExternalAgentEnabled({ name: reqString(p, "name"), enabled });
          this.hub.notifyProvidersChanged();
          return null;
        }),
      "agents.probeExternalAgent": (p) =>
        this.runtime().probeExternalAgent(
          p as unknown as Parameters<Runtime["probeExternalAgent"]>[0],
        ),
      // ADR-0130：受管配方一次性启用（下载/握手可能耗分钟级），不进 enqueueConfig
      // 以免阻塞其他配置方法；内部的保存步骤仍走 Core 的 settingsPending 串行，
      // 同配方并发由 Core 合并为一次准备。
      "agents.prepareExternalAgent": async (p) => {
        const result = await this.runtime().prepareExternalAgent({ name: reqString(p, "name") });
        if (result.ok) this.hub.notifyProvidersChanged();
        return result;
      },
      "agents.listSessionModels": (p) => {
        const refresh = optBool(p, "refresh");
        return this.runtime().listExternalAgentSessionGroups(
          refresh !== undefined ? { refresh } : undefined,
        );
      },
      "agents.readExternalAgentQuota": (p) =>
        this.runtime().readExternalAgentQuota({ name: reqString(p, "name") }),
      "session.describeExternalAgents": (p) => this.session(p).session.describeExternalAgents(),
      "skills.describeSkills": (p) =>
        this.runtime().describeSkills({ workspaceRoot: optString(p, "workspaceRoot") }),
      "skills.setSkillEnabled": (p) => {
        const enabled = optBool(p, "enabled");
        if (enabled === undefined) throw new InvalidParamsError("enabled 必须是布尔值");
        return this.enqueueConfig(async () => {
          const result = await this.runtime().setSkillEnabled({
            name: reqString(p, "name"),
            enabled,
          });
          this.hub.notifyProvidersChanged();
          return result;
        });
      },
      "skills.importSkills": (p) => {
        const mode = reqString(p, "mode");
        if (mode === "preview") {
          const workspaceRoot = optString(p, "workspaceRoot");
          return this.runtime().importSkills({
            mode: "preview",
            sourceDir: reqString(p, "sourceDir"),
            target: parseImportTarget(p),
            ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
          });
        }
        if (mode === "commit") {
          const workspaceRoot = optString(p, "workspaceRoot");
          return this.enqueueConfig(async () => {
            const result = await this.runtime().importSkills({
              mode: "commit",
              target: parseImportTarget(p),
              ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
              decisions: parseImportDecisions(p),
            });
            this.hub.notifyProvidersChanged();
            return result;
          });
        }
        throw new InvalidParamsError("mode 必须是 preview 或 commit");
      },
      "plugins.describePlugins": () => this.runtime().describePlugins(),
      "plugins.listMarketplaces": () => this.runtime().listMarketplaces(),
      "plugins.addMarketplace": (p) =>
        this.runtime().addMarketplace({ source: reqString(p, "source") }, this.commitMarketplace),
      "plugins.refreshMarketplace": (p) =>
        this.runtime().refreshMarketplace({ name: reqString(p, "name") }, this.commitMarketplace),
      "plugins.removeMarketplace": async (p) => {
        await this.runtime().removeMarketplace(
          { name: reqString(p, "name") },
          this.commitMarketplace,
        );
        this.hub.notifyProvidersChanged();
        return null;
      },
      "plugins.listMarketplacePlugins": (p) =>
        this.runtime().listMarketplacePlugins(
          { name: reqString(p, "name") },
          this.commitMarketplace,
        ),
      "plugins.installMarketplacePlugin": async (p) => {
        const result = await this.runtime().installMarketplacePlugin(
          {
            marketplace: reqString(p, "marketplace"),
            name: reqString(p, "name"),
          },
          this.commitMarketplace,
        );
        this.hub.notifyProvidersChanged();
        return result;
      },
      "plugins.updatePlugin": async (p) => {
        const result = await this.runtime().updatePlugin(
          { id: reqString(p, "id") },
          this.commitMarketplace,
        );
        this.hub.notifyProvidersChanged();
        return result;
      },
      "plugins.setPluginConfig": async (p) => {
        if (!p.values || typeof p.values !== "object" || Array.isArray(p.values))
          throw new InvalidParamsError("values 必须是对象");
        await this.runtime().setPluginConfig(
          {
            id: reqString(p, "id"),
            values: p.values as Record<string, unknown>,
          },
          this.commitMarketplace,
        );
        this.hub.notifyProvidersChanged();
        return null;
      },
      "plugins.setPluginEnabled": async (p) => {
        const enabled = optBool(p, "enabled");
        if (enabled === undefined) throw new InvalidParamsError("enabled 必须是布尔值");
        const result = await this.runtime().setPluginEnabled(
          {
            id: reqString(p, "id"),
            enabled,
          },
          this.commitMarketplace,
        );
        this.hub.notifyProvidersChanged();
        return result;
      },
      "plugins.installLocalPlugin": (p) => {
        const path = reqString(p, "path");
        if (path.trim() === "") throw new InvalidParamsError("path 不能为空");
        return this.enqueueConfig(async () => {
          const result = await this.runtime().installLocalPlugin({ path });
          this.hub.notifyProvidersChanged();
          return result;
        });
      },
      "plugins.uninstallPlugin": async (p) => {
        const id = reqString(p, "id");
        if (id.trim() === "") throw new InvalidParamsError("id 不能为空");
        const result = await this.runtime().uninstallPlugin({ id }, this.commitMarketplace);
        this.hub.notifyProvidersChanged();
        return result;
      },
      // 长期记忆管理（ADR-0098 §7）：只在本机连接开放（返回绝对路径，不在 REMOTE_METHODS）
      "memory.describeMemory": async (p) => {
        const suiteId = optString(p, "suiteId");
        const assistantId = optString(p, "assistantId");
        return this.runtime().describeMemory({
          workspaceRoot: await this.workspaceOf(p),
          ...(suiteId !== undefined ? { suiteId } : {}),
          ...(assistantId !== undefined ? { assistantId } : {}),
        });
      },
      "memory.readMemory": async (p) => {
        const target = await this.parseMemoryTarget(p);
        return this.runtime().readMemory({ ...target, name: reqString(p, "name") });
      },
      "memory.deleteMemory": async (p) => {
        const target = await this.parseMemoryTarget(p);
        await this.runtime().deleteMemory({ ...target, name: reqString(p, "name") });
        return null;
      },
      "memory.clearMemory": async (p) => {
        const target = await this.parseMemoryTarget(p);
        await this.runtime().clearMemory(target);
        return null;
      },
      "session.describeSkills": (p) => this.session(p).session.describeSkills(),
      "mcp.saveMcpServer": (p) =>
        this.mutateAndReload(
          () =>
            this.runtime().saveMcpServer(p as unknown as Parameters<Runtime["saveMcpServer"]>[0]),
          false,
        ),
      "mcp.deleteMcpServer": (p) =>
        this.mutateAndReload(async () => {
          await this.runtime().deleteMcpServer(
            p as unknown as Parameters<Runtime["deleteMcpServer"]>[0],
          );
          return null;
        }, false),
      "mcp.setMcpServerEnabled": (p) =>
        this.mutateAndReload(async () => {
          await this.runtime().setMcpServerEnabled(
            p as unknown as Parameters<Runtime["setMcpServerEnabled"]>[0],
          );
          return null;
        }, false),
      "mcp.probeMcpServer": (p) =>
        this.runtime().probeMcpServer(p as unknown as Parameters<Runtime["probeMcpServer"]>[0]),
      "mcp.startLogin": async (p) => {
        const { current } = this.providerConfig();
        const session = await this.runtime().startMcpLogin({
          id: reqString(p, "id"),
          pluginId: optString(p, "pluginId"),
          workspaceRoot: optString(p, "workspaceRoot"),
        });
        const loginId = randomUUID();
        this.registerLogin(loginId, "mcp", current, session, { value: undefined });
        return this.loginStarted(loginId, session);
      },
      "mcp.cancelLogin": (p) => {
        const entry = this.logins.get(reqString(p, "loginId"));
        if (entry?.kind !== "mcp")
          throw new RpcProtocolError("unknown_login", "登录会话不存在或已结束");
        entry.session.cancel();
        return null;
      },
      "mcp.logout": async (p) => {
        await this.runtime().logoutMcpServer({
          id: reqString(p, "id"),
          pluginId: optString(p, "pluginId"),
          workspaceRoot: optString(p, "workspaceRoot"),
        });
        return null;
      },
      "grants.workspaces": () => this.runtime().listGrantWorkspaces(),
      "grants.list": (p) => this.runtime().listGrants({ workspace: reqString(p, "workspace") }),
      "grants.revoke": async (p) => {
        await this.runtime().revokeGrant(p as unknown as Parameters<Runtime["revokeGrant"]>[0]);
        return null;
      },
      "grants.revokeAll": async (p) => {
        await this.runtime().revokeAllGrants({ workspace: reqString(p, "workspace") });
        return null;
      },
      "grants.describeProject": (p) =>
        this.runtime().describeProject({ workspace: reqString(p, "workspace") }),
      "grants.setTrusted": async (p) => {
        await this.runtime().setWorkspaceTrusted(
          p as unknown as Parameters<Runtime["setWorkspaceTrusted"]>[0],
        );
        return null;
      },
      "session.listGrants": (p) =>
        this.runtime().listSessionGrants({ sessionId: reqString(p, "sessionId") }),
      "session.revokeGrant": async (p) => {
        await this.runtime().revokeSessionGrant(
          p as unknown as Parameters<Runtime["revokeSessionGrant"]>[0],
        );
        return null;
      },
      "session.revokeAllGrants": async (p) => {
        await this.runtime().revokeAllSessionGrants({ sessionId: reqString(p, "sessionId") });
        return null;
      },
      "assistant.get": (p) => this.runtime().getAssistant(optString(p, "id")),
      "assistant.create": (p) => this.runtime().createAssistant(p),
      "assistant.update": (p) => {
        const id = reqString(p, "id");
        if (this.origin === "remote") {
          return this.runtime().updateAssistant(pickRemoteAssistantUpdate(id, p));
        }
        return this.runtime().updateAssistant({ ...p, id });
      },
      "assistant.setAvatarImage": (p) =>
        this.runtime().setAssistantImage({ id: reqString(p, "id"), data: reqString(p, "data") }),
      "assistant.readAvatarImage": (p) => this.runtime().readAssistantImage(reqString(p, "id")),
      "assistant.saveTask": async (p) => {
        const id = reqString(p, "id");
        const kind = reqString(p, "kind");
        if (kind !== "briefing" && kind !== "check") {
          throw new RpcProtocolError("remote_not_allowed", "只能修改助理的每日简报或定期检查");
        }
        const enabled = optBool(p, "enabled");
        if (enabled === undefined) throw new InvalidParamsError("参数 enabled 必须是布尔值");
        const overview = await this.runtime().getAssistant(id);
        if (overview === null) {
          throw new RpcProtocolError("assistant_not_found", "助理不存在");
        }
        const existing = overview.tasks
          .filter((task) => (task.kind ?? "reminder") === kind)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
        const schedule = parseAssistantTaskSchedule(kind, p.schedule, existing?.schedule);
        const input: ScheduleSaveInput = {
          target: { assistantId: id },
          kind,
          schedule,
          enabled,
          name: existing?.name ?? (kind === "briefing" ? "每日简报" : "定期检查"),
          prompt: existing?.prompt ?? "",
          ...(existing
            ? {
                id: existing.id,
                workspace: existing.workspace,
                model: existing.model,
                permissionPreset: existing.permissionPreset,
                reasoningEffort: existing.reasoningEffort,
                maxDurationMinutes: existing.maxDurationMinutes,
              }
            : {}),
        };
        return this.runtime().saveSchedule(input);
      },
      "assistant.listMemory": async (p) => {
        const id = reqString(p, "id");
        if ((await this.runtime().getAssistant(id)) === null) {
          throw new RpcProtocolError("assistant_not_found", "助理不存在");
        }
        const desc = await this.runtime().describeMemory({ assistantId: id });
        return { entries: desc.assistant?.entries ?? [] };
      },
      "assistant.readMemory": async (p) => {
        const id = reqString(p, "id");
        const name = reqString(p, "name");
        if (!isValidMemoryName(name)) {
          throw new InvalidParamsError(`无效的记忆名称：${name}`);
        }
        if ((await this.runtime().getAssistant(id)) === null) {
          throw new RpcProtocolError("assistant_not_found", "助理不存在");
        }
        return this.runtime().readMemory({ scope: "assistant", key: id, name });
      },
      "assistant.deleteMemory": async (p) => {
        const id = reqString(p, "id");
        const name = reqString(p, "name");
        if (!isValidMemoryName(name)) {
          throw new InvalidParamsError(`无效的记忆名称：${name}`);
        }
        if ((await this.runtime().getAssistant(id)) === null) {
          throw new RpcProtocolError("assistant_not_found", "助理不存在");
        }
        await this.runtime().deleteMemory({ scope: "assistant", key: id, name });
        return null;
      },
      "runtime.setPlainWorkspace": (p) => {
        this.runtime().setPlainWorkspace(reqString(p, "directory"));
        return null;
      },
      "assistant.delete": async (p) => {
        await this.runtime().deleteAssistant(reqString(p, "id"));
        return null;
      },
      "assistant.listParts": (p) => this.runtime().listAssistantParts(reqString(p, "id")),
      "assistant.listChats": () => this.runtime().listAssistantChats(),
      "assistant.startChatPairing": (p) => {
        const pairingId = reqString(p, "pairingId");
        if (this.chatPairings.has(pairingId))
          throw new InvalidParamsError("参数 pairingId 已在使用");
        const handle = this.runtime().pairAssistantChat(reqString(p, "platform"), (state) => {
          if (state.state === "connected" || state.state === "failed")
            this.chatPairings.delete(pairingId);
          this.send({
            jsonrpc: "2.0",
            method: "assistant.chatPairing",
            params: { pairingId, ...state },
          });
        });
        this.chatPairings.set(pairingId, handle);
        return null;
      },
      "assistant.submitChatPairingCode": (p) =>
        this.chatPairings.get(reqString(p, "pairingId"))?.submitCode(reqString(p, "code")) ?? false,
      "assistant.cancelChatPairing": (p) => {
        const pairingId = reqString(p, "pairingId");
        this.chatPairings.get(pairingId)?.cancel();
        this.chatPairings.delete(pairingId);
        return null;
      },
      "assistant.disconnectChat": async (p) => {
        await this.runtime().disconnectAssistantChat(reqString(p, "platform"));
        return null;
      },
      "assistant.setChatBriefing": async (p) => {
        const enabled = optBool(p, "enabled");
        if (enabled === undefined) throw new InvalidParamsError("参数 enabled 必须是布尔值");
        await this.runtime().setAssistantChatBriefing({
          platform: reqString(p, "platform"),
          enabled,
        });
        return null;
      },
      "schedule.list": () => this.runtime().listSchedules(),
      "schedule.save": (p) =>
        this.runtime().saveSchedule(p as unknown as Parameters<Runtime["saveSchedule"]>[0]),
      "schedule.delete": async (p) => {
        await this.runtime().deleteSchedule({ id: reqString(p, "id") });
        return null;
      },
      "schedule.runNow": async (p) => {
        const id = reqString(p, "id");
        if (
          this.origin === "remote" &&
          !(await this.runtime().listSchedules()).tasks.some((t) => t.id === id)
        )
          throw new RpcProtocolError("remote_not_allowed", "不能远程运行助理任务");
        return this.runtime().runSchedule({ id });
      },
      "schedule.history": (p) => this.runtime().scheduleHistory({ id: reqString(p, "id") }),
      "suites.list": (p) => {
        const includeArchived = optBool(p, "includeArchived");
        return this.runtime().listSuites(
          includeArchived !== undefined ? { includeArchived } : undefined,
        );
      },
      "suites.create": (p) => {
        const input = parseCreateSuiteInput(p);
        if (this.origin === "remote" && input.model) {
          const key =
            typeof input.model === "string"
              ? input.model
              : `${input.model.provider}/${input.model.model}`;
          const provider = key.split("/")[0];
          if (
            provider &&
            externalAgentSessionRecipe(provider) &&
            !this.runtime()
              .listModels({ workspaceRoot: input.workspaces[0] })
              .some((m) => `${m.ref.provider}/${m.ref.model}` === key)
          )
            throw new RpcProtocolError("remote_not_allowed", "远程连接暂不支持新建外部 agent 会话");
        }
        return this.runtime().createSuite(input);
      },
      "suites.update": (p) => this.runtime().updateSuite(parseUpdateSuiteInput(p)),
      "suites.archive": async (p) => {
        await this.runtime().archiveSuite(reqString(p, "id"));
        return null;
      },
      "suites.open": (p) =>
        this.track(
          (async () => {
            const id = reqString(p, "id");
            const force = optBool(p, "force");
            const model =
              p.model !== undefined && p.model !== null ? reqModel(p, "model") : undefined;
            const suite = (await this.runtime().listSuites({ includeArchived: true })).find(
              (item) => item.id === id,
            );
            if (suite === undefined) {
              const session = await this.runtime().openSuite(id, {
                ...(force !== undefined ? { force } : {}),
                ...(model !== undefined ? { model } : {}),
              });
              return await this.register(session);
            }
            const sessionId = suite.coordinatorSessionId;
            const existing = this.sessions.get(sessionId);
            if (existing !== undefined) {
              const state = existing.session.state();
              return {
                sessionId: existing.session.id,
                meta: state.meta,
                config: state.config,
                warnings: [...existing.session.warnings],
                ...(existing.session.recovery !== undefined
                  ? { recovery: existing.session.recovery }
                  : {}),
                lastSeq: state.lastSeq,
              };
            }
            if (this.openingIds.has(sessionId)) {
              throw new RpcProtocolError(
                "session_already_open",
                `会话已在本连接中打开：${sessionId}`,
              );
            }
            this.openingIds.add(sessionId);
            try {
              const session = await this.hub.resume(sessionId, {
                ...(force !== undefined ? { force } : {}),
                ...(model !== undefined ? { model } : {}),
              });
              return await this.register(session, true);
            } finally {
              this.openingIds.delete(sessionId);
            }
          })(),
        ),
      "runtime.defaultReviewer": async (p) => {
        const baseURL = optString(p, "baseURL");
        const workspaceRoot = await this.workspaceOf(p);
        return this.runtime().defaultReviewer(
          reqString(p, "endpoint") as JevEndpoint,
          baseURL,
          workspaceRoot !== undefined ? { workspaceRoot } : undefined,
        );
      },
      "runtime.listReviewerSamples": () => this.runtime().listReviewerSamples(),
      "runtime.testReviewerSample": async (p) => {
        const workspaceRoot = await this.workspaceOf(p);
        return this.runtime().testReviewerSample(
          reqString(p, "sampleId"),
          this.abort.signal,
          workspaceRoot !== undefined ? { workspaceRoot } : undefined,
        );
      },
      "runtime.listDecisionModels": async (p) => {
        const workspaceRoot = await this.workspaceOf(p);
        return this.runtime().listDecisionModels(
          reqObject(p, "decisionModel") as unknown as DecisionModelConfig,
          this.abort.signal,
          workspaceRoot !== undefined ? { workspaceRoot } : undefined,
        );
      },
      "runtime.listReviewerModels": async (p) => {
        const workspaceRoot = await this.workspaceOf(p);
        return this.runtime().listReviewerModels(
          reqObject(p, "reviewer") as unknown as JevReviewerConfig,
          this.abort.signal,
          workspaceRoot !== undefined ? { workspaceRoot } : undefined,
        );
      },

      // 服务商配置（rpc.md 3.3）：只读方法用最近一次重载出的配置对象；
      // Core 的预设/凭据判断不在此复制，RPC 层只做形状校验与转发。
      "provider.listProviderPresets": () => {
        this.providerConfig();
        return listProviderPresets();
      },
      "provider.describeProviders": async (p) => {
        const { current, workspaceRoot } = this.providerConfig();
        const providers = await current.describeProviders(
          (await this.workspaceOf(p)) ?? workspaceRoot,
        );
        const setupWarning = current.providerSetupWarning;
        return {
          providers,
          ...(setupWarning !== undefined ? { setupWarning } : {}),
        };
      },
      "provider.describeProviderSetup": (p) =>
        describeProviderSetup(this.providerConfig().current, reqString(p, "presetId")),
      "provider.describeAccountStorage": (p) => {
        const { current } = this.providerConfig();
        const providerId = reqString(p, "providerId");
        const entry = current.base.providers.find((item) => item.id === providerId);
        return describeAccountStorage(current, entry ?? {}) ?? null;
      },
      "provider.prepareProvider": async (p) => {
        const input = parsePrepareInput(p);
        // 引用本连接草稿登录时用该登录创建时的配置对象：Core 的暂存凭据
        // 按 RuntimeConfig 对象登记，重载出的新对象上找不到它
        let config = this.providerConfig().current;
        if (input.credential.kind === "login") {
          config = this.draftLogins.get(input.credential.loginId) ?? config;
        }
        const result = await prepareProvider(config, input, {
          signal: this.abort.signal,
          workspaceRoot: this.providerConfig().workspaceRoot,
        });
        this.providerDrafts.set(result.draftId, {
          config,
          ...(input.credential.kind === "login" ? { loginId: input.credential.loginId } : {}),
        });
        return result;
      },
      "provider.commitProvider": async (p) => {
        const draftId = reqString(p, "draftId");
        const manualModelId = optString(p, "manualModelId");
        return await this.mutateAndReload(async () => {
          const record = this.providerDrafts.get(draftId);
          const config = record?.config ?? this.providerConfig().current;
          const result = await commitProvider(
            config,
            draftId,
            manualModelId !== undefined ? { manualModelId } : {},
          );
          // 只在保存成功后移除草稿记录（Core 侧草稿随之失效）；失败可重试
          this.providerDrafts.delete(draftId);
          if (record?.loginId !== undefined) this.draftLogins.delete(record.loginId);
          return result;
        });
      },
      "provider.discardProvider": (p) => {
        const draftId = reqString(p, "draftId");
        const record = this.providerDrafts.get(draftId);
        discardProvider(record?.config ?? this.providerConfig().current, draftId);
        this.providerDrafts.delete(draftId);
        return null;
      },
      "provider.setCredential": async (p) => {
        const providerId = reqString(p, "providerId");
        const key = reqString(p, "key");
        return await this.mutateAndReload(async (config) => {
          await config.setCredential(providerId, key);
          return null;
        });
      },
      "provider.listModelSettings": async (p) => {
        const { current, workspaceRoot } = this.providerConfig();
        return current.listModelSettings(
          reqString(p, "providerId"),
          (await this.workspaceOf(p)) ?? workspaceRoot,
        );
      },
      "provider.saveModelSettings": async (p) => {
        const providerId = reqString(p, "providerId");
        const modelId = reqString(p, "modelId");
        const patch = reqObject(p, "patch");
        const workspaceRoot = await this.workspaceOf(p);
        return await this.mutateAndReload(async (config) => {
          await config.saveModelSettings(
            providerId,
            modelId,
            patch,
            workspaceRoot ?? this.providerConfig().workspaceRoot,
          );
          return null;
        });
      },
      "provider.refreshUpstreamLimits": async (p) => {
        const providerId = reqString(p, "providerId");
        return await this.mutateAndReload(async (config) => ({
          warning: (await config.refreshUpstreamLimits(providerId)) ?? null,
        }));
      },
      "provider.refreshModelsDev": async () =>
        await this.mutateAndReload(async (config) => ({
          warning: (await config.refreshModelsDev()) ?? null,
        })),
      "provider.removeSetupProvider": async (p) => {
        const providerId = reqString(p, "providerId");
        return await this.mutateAndReload(async (config) => {
          // "正在使用拒绝删除"是客户端规则（同 CLI/TUI）；服务端持有会话，
          // 所以在服务端对后台全部已打开会话判断——Core 不判断这条
          for (const session of this.hub.openSessions()) {
            if (session.state().config.model.provider === providerId) {
              throw new RpcProtocolError(
                "provider_in_use",
                `当前会话正在使用 ${providerId}，不能删除；先切换到其他服务商的模型`,
              );
            }
          }
          await config.removeSetupProvider(providerId);
          return null;
        });
      },
      "provider.logoutProvider": async (p) => {
        const providerId = reqString(p, "providerId");
        return await this.mutateAndReload(async (config) => {
          await logoutProvider(config, providerId);
          return null;
        });
      },
      // 编辑自定义服务商（U-07）：条目原文只含配置形状，凭据不经此返回
      "provider.describeSetupProvider": async (p) =>
        (await this.providerConfig().current.describeSetupProvider(reqString(p, "providerId"))) ??
        null,
      "provider.probeSetupProviderModels": async (p) => {
        const type = reqString(p, "type");
        if (type !== "openai-compatible" && type !== "anthropic") {
          throw new InvalidParamsError(`type 必须是 openai-compatible 或 anthropic`);
        }
        const headers = p.headers;
        if (
          headers !== undefined &&
          (typeof headers !== "object" || headers === null || Array.isArray(headers))
        ) {
          throw new InvalidParamsError("headers 必须是对象");
        }
        if (headers !== undefined) {
          for (const [name, value] of Object.entries(headers)) {
            if (typeof value !== "string") {
              throw new InvalidParamsError(`headers.${name} 必须是字符串`);
            }
          }
        }
        const models = await probeSetupProviderModels(
          this.providerConfig().current,
          {
            providerId: reqString(p, "providerId"),
            type,
            ...(optString(p, "baseURL") !== undefined ? { baseURL: optString(p, "baseURL") } : {}),
            ...(headers !== undefined ? { headers: headers as Record<string, string> } : {}),
          },
          { signal: this.abort.signal },
        );
        return { models };
      },
      "provider.updateSetupProvider": async (p) => {
        const providerId = reqString(p, "providerId");
        const patch = parseUpdatePatch(reqObject(p, "patch"));
        return await this.mutateAndReload(async (config) =>
          updateSetupProvider(config, providerId, patch),
        );
      },
      // 服务商/模型启停（ADR-0054 §3）：写 settings.json 专用字段，不重载配置
      // （写入落在当前配置对象的 settings store，registry 随 providersChanged 重建）
      "provider.setProviderEnabled": (p) => {
        const enabled = optBool(p, "enabled");
        if (enabled === undefined) throw new InvalidParamsError("enabled 必须是布尔值");
        return this.enqueueConfig(async () => {
          await this.runtime().setProviderEnabled({ provider: reqString(p, "provider"), enabled });
          this.hub.notifyProvidersChanged();
          return null;
        });
      },
      "provider.setModelsEnabled": (p) => {
        const enabled = optBool(p, "enabled");
        if (enabled === undefined) throw new InvalidParamsError("enabled 必须是布尔值");
        const models = p.models;
        if (
          !Array.isArray(models) ||
          models.length === 0 ||
          models.some((model) => typeof model !== "string" || model.trim() === "")
        )
          throw new InvalidParamsError("models 必须是非空字符串数组");
        return this.enqueueConfig(async () => {
          await this.runtime().setModelsEnabled({
            provider: reqString(p, "provider"),
            models: models as string[],
            enabled,
          });
          this.hub.notifyProvidersChanged();
          return null;
        });
      },
      "provider.describeToggleImpact": (p) => {
        const models = p.models;
        if (
          models !== undefined &&
          (!Array.isArray(models) ||
            models.some((model) => typeof model !== "string" || model.trim() === ""))
        )
          throw new InvalidParamsError("models 必须是字符串数组");
        return this.runtime().describeToggleImpact({
          provider: reqString(p, "provider"),
          ...(models !== undefined ? { models: models as string[] } : {}),
        });
      },

      // 登录会话（rpc.md 3.4）：start 返回句柄，完成经 login.completed 通知
      "login.start": async (p) => {
        const { current } = this.providerConfig();
        const unstored: LoginEntry["unstored"] = { value: undefined };
        const session = await startProviderLogin(
          current,
          reqString(p, "providerId"),
          this.loginOptions(p, unstored),
        );
        // 已保存服务商的 loginId 由服务端生成（rpc.md 3.4）
        const loginId = randomUUID();
        this.registerLogin(loginId, "saved", current, session, unstored);
        return this.loginStarted(loginId, session);
      },
      "login.startDraft": async (p) => {
        const { current } = this.providerConfig();
        const name = reqString(p, "name");
        const baseURL = optString(p, "baseURL");
        const unstored: LoginEntry["unstored"] = { value: undefined };
        const session = await startDraftProviderLogin(
          current,
          {
            presetId: reqString(p, "presetId"),
            name,
            ...(baseURL !== undefined ? { baseURL } : {}),
          },
          this.loginOptions(p, unstored),
        );
        // 草稿登录沿用 Core 分配的 loginId——暂存凭据按它登记
        const loginId = session.loginId;
        this.draftLogins.set(loginId, current);
        this.registerLogin(loginId, "draft", current, session, unstored);
        return this.loginStarted(loginId, session);
      },
      "login.submitManual": async (p) => {
        this.providerConfig();
        const entry = this.logins.get(reqString(p, "loginId"));
        if (entry === undefined) {
          throw new RpcProtocolError("unknown_login", "登录会话不存在或已结束");
        }
        await entry.session.submitManual(reqString(p, "text"));
        return null;
      },
      "login.cancel": (p) => {
        this.providerConfig();
        const loginId = reqString(p, "loginId");
        const entry = this.logins.get(loginId);
        if (entry !== undefined) {
          // 进行中：取消后照常推带 cancelled 错误的 login.completed
          entry.session.cancel();
          return null;
        }
        const draftConfig = this.draftLogins.get(loginId);
        if (draftConfig !== undefined) {
          // 已完成但未提交的草稿登录：丢弃暂存凭据，不推通知
          discardDraftLogin(draftConfig, loginId);
          this.draftLogins.delete(loginId);
          return null;
        }
        throw new RpcProtocolError("unknown_login", "登录会话不存在或已结束");
      },

      // ADR-0073：取消是会话内操作，远程允许；下方观察方法仍只服务本机面板
      "computer.describe": () => {
        this.runtime();
        return this.hub.describeComputer();
      },
      "computer.setEnabled": async (p) => {
        this.runtime();
        const enabled = optBool(p, "enabled");
        if (enabled === undefined) throw new InvalidParamsError("参数 enabled 必须是布尔值");
        await this.hub.computer()?.setEnabled(enabled);
        return this.hub.describeComputer();
      },
      "computer.setCursor": async (p) => {
        this.runtime();
        const cursor = optBool(p, "cursor");
        if (cursor === undefined) throw new InvalidParamsError("参数 cursor 必须是布尔值");
        await this.hub.computer()?.setCursor(cursor);
        return this.hub.describeComputer();
      },
      "computer.restart": async () => {
        this.runtime();
        await this.hub.computer()?.restart();
        return this.hub.describeComputer();
      },
      "computer.runningApps": () => {
        this.runtime();
        return this.hub.computer()?.runningApps() ?? Promise.resolve([]);
      },
      "computer.appIcon": async (p) => {
        this.runtime();
        const pid = optInt(p, "pid");
        const windowId = optInt(p, "windowId");
        const identity = optString(p, "identity");
        const computer = this.hub.computer();
        const state = computer?.getState();
        if (computer === undefined || !state?.enabled || state.state !== "running") return null;
        const app: ApplicationTarget = {
          ...(pid !== undefined ? { pid } : {}),
          ...(windowId !== undefined ? { windowId } : {}),
          ...(identity !== undefined ? { identity } : {}),
        };
        return (await computer.resolveIcon(app, identity).catch(() => undefined)) ?? null;
      },
      "computer.setPermission": async (p) => {
        this.runtime();
        const identity = reqString(p, "identity");
        const action = p.action === null ? undefined : optString(p, "action");
        if (action !== undefined && action !== "allow" && action !== "ask" && action !== "deny")
          throw new InvalidParamsError("参数 action 必须是 allow / ask / deny / null");
        const app = p.app === undefined || p.app === null ? undefined : reqObject(p, "app");
        await this.providerConfig().current.appPermissions?.set(
          identity,
          action,
          app === undefined
            ? undefined
            : { name: optString(app, "name"), icon: optString(app, "icon") },
        );
        return this.hub.describeComputer();
      },
      "sites.describe": () => {
        this.runtime();
        return this.hub.describeSites();
      },
      "sites.setPermission": async (p) => {
        this.runtime();
        const site = normalizeSite(reqString(p, "site"));
        if (site === undefined) throw new InvalidParamsError("参数 site 必须是主机名或 *");
        const action = p.action === null ? undefined : reqString(p, "action");
        if (action !== undefined && action !== "allow" && action !== "ask" && action !== "deny")
          throw new InvalidParamsError("参数 action 必须是 allow / ask / deny / null");
        const sites = this.providerConfig().current.sitePermissions;
        if (sites === undefined) throw new Error("用户规则存储不可用");
        await sites.set(site, action);
        return this.hub.describeSites();
      },
      "subagent.cancel": async (p) => {
        await this.runtime().cancelSubagent({
          parentSessionId: reqString(p, "parentSessionId"),
          childSessionId: reqString(p, "childSessionId"),
        });
        return null;
      },
      "subagent.diff": (p) =>
        this.runtime().readSubagentDiff({
          parentSessionId: reqString(p, "parentSessionId"),
          childSessionId: reqString(p, "childSessionId"),
          file: reqString(p, "file"),
        }),
      "subagent.worktrees": (p) =>
        this.runtime().listSubagentWorktrees({ parentSessionId: reqString(p, "parentSessionId") }),
      "subagent.deleteWorktree": async (p) => {
        await this.runtime().deleteSubagentWorktree({
          parentSessionId: reqString(p, "parentSessionId"),
          childSessionId: reqString(p, "childSessionId"),
        });
        return null;
      },
      "worktrees.describe": () => this.runtime().describeManagedWorktrees(),
      "worktrees.setPinned": (p) => {
        const pinned = p.pinned;
        if (typeof pinned !== "boolean") {
          throw new InvalidParamsError("参数 pinned 必须是布尔值");
        }
        return this.runtime().setManagedWorktreePinned({
          id: reqString(p, "id"),
          pinned,
        });
      },
      "worktrees.delete": (p) => {
        const rawIds = p.ids;
        if (!Array.isArray(rawIds) || !rawIds.every((item) => typeof item === "string")) {
          throw new InvalidParamsError("参数 ids 必须是字符串数组");
        }
        const saveSnapshot = optBool(p, "saveSnapshot");
        return this.runtime().deleteManagedWorktrees({
          ids: rawIds,
          ...(saveSnapshot !== undefined ? { saveSnapshot } : {}),
        });
      },
      "worktrees.prune": () => this.runtime().pruneManagedWorktrees(),
      "worktrees.restoreSnapshot": (p) => {
        const targetPath = optString(p, "targetPath");
        const branch = optString(p, "branch");
        return this.runtime().restoreWorktreeSnapshot({
          snapshotId: reqString(p, "snapshotId"),
          ...(targetPath !== undefined ? { targetPath } : {}),
          ...(branch !== undefined ? { branch } : {}),
        });
      },
      "review.start": (p) => {
        const sessionId = optString(p, "sessionId");
        const cwd = optString(p, "cwd");
        const prompt = optString(p, "prompt");
        const presentation = optString(p, "presentation");
        if (
          presentation !== undefined &&
          presentation !== "inline" &&
          presentation !== "separate"
        ) {
          throw new InvalidParamsError("参数 presentation 必须是 inline 或 separate");
        }
        const model = optString(p, "model");
        return this.runtime().startReview({
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(prompt !== undefined ? { prompt } : {}),
          ...(presentation !== undefined ? { presentation } : {}),
          ...(model !== undefined ? { model } : {}),
        });
      },
      "subagent.list": (p) => {
        const parentSessionId = reqString(p, "parentSessionId");
        this.requireRemoteParentSession(parentSessionId);
        return this.runtime().listSubagents({ parentSessionId });
      },
      "subagent.readAttachment": async (p) => {
        const attachment = await this.runtime().readSubagentAttachment({
          parentSessionId: reqString(p, "parentSessionId"),
          childSessionId: reqString(p, "childSessionId"),
          file: reqString(p, "file"),
        });
        return {
          data: Buffer.from(attachment.data).toString("base64"),
          mimeType: attachment.mimeType,
          bytes: attachment.bytes,
        };
      },
      "subagent.subscribe": (p) => this.subscribeSubagent(p),
      "subagent.unsubscribe": (p) => {
        const watch = this.subagentWatches.get(reqString(p, "subscriptionId"));
        if (watch !== undefined) this.cancelSubagentWatch(watch);
        return null;
      },
      "session.observe": (p) => this.observeSession(p),
      "session.readArtifactChoices": (p) =>
        this.runtime().readArtifactChoices({
          sessionId: reqString(p, "sessionId"),
          artifactId: reqString(p, "artifactId"),
        }),
      "session.readArtifactChoiceItem": async (p) => {
        const result = await this.runtime().readArtifactChoiceItem({
          sessionId: reqString(p, "sessionId"),
          artifactId: reqString(p, "artifactId"),
          group: reqInt(p, "group"),
          item: reqInt(p, "item"),
        });
        if (this.origin === "remote" && result.bytes > remoteAttachmentLimit(this.remoteLimit)) {
          throw new RpcProtocolError("attachment_too_large", "附件过大，请在电脑上查看");
        }
        return { ...result, data: Buffer.from(result.data).toString("base64") };
      },
      "session.submitArtifactChoices": async (p) => {
        const input = {
          sessionId: reqString(p, "sessionId"),
          artifactId: reqString(p, "artifactId"),
        };
        if (!Array.isArray(p.answers)) throw new InvalidParamsError("answers 必须是数组");
        const answers = p.answers.map((answer: unknown) => {
          const row = asParams(answer);
          return { choice: reqInt(row, "choice"), comment: reqString(row, "comment") };
        });
        if (
          !this.sessions.has(input.sessionId) &&
          (await this.runtime().readArtifactChoices(input)).ownerHere
        )
          this.session(p);
        return this.runtime().submitArtifactChoices({ ...input, answers });
      },
      "session.observeAttachment": async (p) => {
        const attachment = await this.runtime().readSessionAttachment({
          sessionId: reqString(p, "sessionId"),
          file: reqString(p, "file"),
        });
        if (
          this.origin === "remote" &&
          attachment.bytes > remoteAttachmentLimit(this.remoteLimit)
        ) {
          throw new RpcProtocolError("attachment_too_large", "附件过大，请在电脑上查看");
        }
        return {
          data: Buffer.from(attachment.data).toString("base64"),
          mimeType: attachment.mimeType,
          bytes: attachment.bytes,
        };
      },
      "session.subscribe": async (p) => {
        const entry = this.session(p);
        const afterSeq = optInt(p, "afterSeq") ?? 0;
        if (p.boundary !== undefined) {
          const boundary = reqObject(p, "boundary");
          const seq = reqInt(boundary, "seq");
          const type = reqString(boundary, "type");
          const time = reqString(boundary, "time");
          const events = entry.session.durableEvents();
          const indexed = events[seq - 1];
          const event = indexed?.seq === seq ? indexed : events.find((item) => item.seq === seq);
          if (seq !== afterSeq || event?.type !== type || event.time !== time) {
            throw new RpcProtocolError("session_history_mismatch", "会话历史已变化");
          }
        }
        const lastSeq = await this.subscribe(entry, afterSeq);
        return { lastSeq };
      },
      "session.interrupt": (p) => {
        this.interrupt(p);
        return null;
      },
      "session.abort": (p) => {
        this.interrupt(p);
        return null;
      },
      "session.open": (p) =>
        this.track(
          (async () => {
            const sessionId = reqString(p, "sessionId");
            const existing = this.sessions.get(sessionId);
            if (existing !== undefined) {
              const state = existing.session.state();
              return {
                sessionId: existing.session.id,
                meta: state.meta,
                config: state.config,
                warnings: [...existing.session.warnings],
                ...(existing.session.recovery !== undefined
                  ? { recovery: existing.session.recovery }
                  : {}),
                lastSeq: state.lastSeq,
              };
            }
            if (this.openingIds.has(sessionId)) {
              throw new RpcProtocolError(
                "session_already_open",
                `会话已在本连接中打开：${sessionId}`,
              );
            }
            this.openingIds.add(sessionId);
            try {
              const session = await this.hub.resume(sessionId, {});
              if (this.origin === "agent" && session.state().meta.parent !== undefined) {
                await this.hub.release(session.id).catch(() => undefined);
                throw new RpcProtocolError(
                  "subagent_session_not_allowed",
                  "不能直接操作子代理会话，请通过父会话观察",
                );
              }
              return await this.register(session, true);
            } finally {
              this.openingIds.delete(sessionId);
            }
          })(),
        ),
      "session.unsubscribe": (p) => {
        const entry = this.session(p);
        entry.generation++;
        entry.unsubscribe?.();
        entry.unsubscribe = undefined;
        return null;
      },
      "session.readAttachment": async (p) => {
        const attachment = await this.session(p).session.readAttachment(reqString(p, "file"));
        if (
          this.origin === "remote" &&
          attachment.bytes > remoteAttachmentLimit(this.remoteLimit)
        ) {
          throw new RpcProtocolError("attachment_too_large", "附件过大，请在电脑上查看");
        }
        return {
          data: Buffer.from(attachment.data).toString("base64"),
          mimeType: attachment.mimeType,
          bytes: attachment.bytes,
        };
      },
      "session.getPageData": async (p) => {
        const value = await this.session(p).session.getPageData(
          reqString(p, "page"),
          reqString(p, "key"),
        );
        return value === undefined ? {} : { value };
      },
      "session.setPageData": async (p) => {
        if (!Object.hasOwn(p, "value")) throw new InvalidParamsError("缺少 value");
        await this.session(p).session.setPageData(
          reqString(p, "page"),
          reqString(p, "key"),
          p.value,
        );
        return null;
      },
      "session.deletePageData": async (p) => {
        await this.session(p).session.deletePageData(reqString(p, "page"), reqString(p, "key"));
        return null;
      },
      "session.listPageDataKeys": (p) =>
        this.session(p).session.listPageDataKeys(reqString(p, "page")),
      "session.callPageModel": (p) => {
        const { session } = this.session(p);
        const prompt = reqString(p, "prompt");
        const system = optString(p, "system");
        const maxTokens = p.maxTokens;
        if (maxTokens !== undefined && typeof maxTokens !== "number") {
          throw new InvalidParamsError("maxTokens 必须是数字");
        }
        return this.hub.operate(session, () =>
          session.callPageModel(
            reqString(p, "page"),
            { prompt, system, maxTokens },
            this.abort.signal,
          ),
        );
      },
      "session.respondPagePermission": async (p) => {
        const { action, remember } = reqObject(p, "reply");
        if (
          (action !== "allow" && action !== "deny") ||
          (remember !== undefined && remember !== "project")
        ) {
          throw new InvalidParamsError("无效的页面确认回复");
        }
        await this.session(p).session.respondPagePermission(
          reqString(p, "page"),
          reqString(p, "requestId"),
          { action, remember },
        );
        return null;
      },
      "session.stopPageModel": (p) => {
        this.session(p).session.stopPageModel(reqString(p, "page"));
        return null;
      },
      "session.resolvePageComment": async (p) => {
        await this.session(p).session.resolvePageComment(
          reqString(p, "page"),
          reqString(p, "comment"),
        );
        return null;
      },
      "session.submit": async (p) => {
        const { session } = this.session(p);
        const input = parseSubmitInput(p);
        if (
          this.origin === "remote" &&
          submitAttachmentBytes(input) > remoteAttachmentLimit(this.remoteLimit)
        )
          throw new RpcProtocolError("attachment_too_large", "附件过大");
        return await this.hub.operate(session, () => session.submit(input));
      },
      "session.enqueueInput": async (p) => {
        const { session } = this.session(p);
        const mode = p.mode;
        if (mode !== "steer" && mode !== "queue")
          throw new InvalidParamsError("mode 只能是 steer 或 queue");
        const input = parseSubmitInput(p);
        if (
          this.origin === "remote" &&
          submitAttachmentBytes(input) > remoteAttachmentLimit(this.remoteLimit)
        )
          throw new RpcProtocolError("attachment_too_large", "附件过大");
        return await this.hub.operate(session, () => session.enqueueInput(mode, input));
      },
      "session.updateInput": async (p) => {
        const { session } = this.session(p);
        const id = reqString(p, "id");
        if (p.mode !== undefined && p.mode !== null && p.mode !== "steer" && p.mode !== "queue")
          throw new InvalidParamsError("mode 只能是 steer 或 queue");
        const patch: PendingInputPatch = {};
        if (p.mode === "steer" || p.mode === "queue") patch.mode = p.mode;
        const text = optString(p, "text");
        if (text !== undefined) patch.input = { text };
        await this.hub.operate(session, () => session.updateInput(id, patch));
        return null;
      },
      "session.cancelInput": async (p) => {
        const { session } = this.session(p);
        const id = reqString(p, "id");
        await this.hub.operate(session, () => session.cancelInput(id));
        return null;
      },
      "session.resumeInputs": async (p) => {
        const { session } = this.session(p);
        await this.hub.operate(session, () => session.resumeInputs());
        return null;
      },
      "session.stopGoal": async (p) => {
        const { session } = this.session(p);
        await this.hub.operate(session, () => session.stopGoal());
        return null;
      },
      "session.cancelGoal": async (p) => {
        const { session } = this.session(p);
        await this.hub.operate(session, () => session.cancelGoal());
        return null;
      },
      "session.resumeGoal": async (p) => {
        const { session } = this.session(p);
        await this.hub.operate(session, () => session.resumeGoal());
        return null;
      },
      "session.approvePlan": async (p) => {
        const { session } = this.session(p);
        await this.hub.operate(session, () => session.approvePlan());
        return null;
      },
      "session.cancelPlan": async (p) => {
        const { session } = this.session(p);
        await this.hub.operate(session, () => session.cancelPlan());
        return null;
      },
      "session.postToEnsemble": async (p) => {
        const { session } = this.session(p);
        const text = reqString(p, "text");
        return await this.hub.operate(session, () => session.postToEnsemble({ text }));
      },
      "session.removeEnsembleMember": async (p) => {
        const { session } = this.session(p);
        const name = reqString(p, "name");
        await this.hub.operate(session, () => session.removeEnsembleMember({ name }));
        return null;
      },
      "session.endEnsemble": async (p) => {
        const { session } = this.session(p);
        return await this.hub.operate(session, () => session.endEnsemble());
      },
      "session.resolveThread": async (p) => {
        const { session } = this.session(p);
        const thread = reqString(p, "thread");
        const reopen = optBool(p, "reopen");
        await this.hub.operate(session, () =>
          session.resolveThread({
            thread,
            ...(reopen !== undefined ? { reopen } : {}),
          }),
        );
        return null;
      },
      "session.sendToThread": async (p) => {
        const { session } = this.session(p);
        const thread = reqString(p, "thread");
        const text = reqString(p, "text");
        await this.hub.operate(session, () => session.sendToThread({ thread, text }));
        return null;
      },
      "shell.tasks": (p) => this.session(p).session.shellTasks(),
      "shell.output": (p) => {
        const offset = p.offset;
        if ("since" in p) throw new InvalidParamsError("since");
        if (
          offset !== undefined &&
          (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0)
        )
          throw new InvalidParamsError("offset");
        return this.session(p).session.shellOutput(reqString(p, "taskId"), offset);
      },
      "shell.kill": async (p) => {
        await this.session(p).session.shellKill(reqString(p, "taskId"));
        return null;
      },
      "session.pendingInputs": (p) => this.session(p).session.pendingInputs(),
      "session.respondPermission": async (p) => {
        await this.session(p).session.respondPermission(
          reqString(p, "requestId"),
          reqObject(p, "reply") as unknown as PermissionReply,
        );
        return null;
      },
      "session.respondSubagentPermission": async (p) => {
        await this.session(p).session.respondSubagentPermission(
          reqString(p, "childSessionId"),
          reqString(p, "requestId"),
          reqObject(p, "reply") as unknown as PermissionReply,
        );
        return null;
      },
      "session.respondQuestion": async (p) => {
        const reply = reqObject(p, "reply") as unknown as QuestionReply;
        if (Array.isArray(reply.answers)) {
          for (const answer of reply.answers) {
            const value: unknown = answer;
            if (
              typeof value === "object" &&
              value !== null &&
              !("declined" in answer) &&
              answer.attachments !== undefined
            )
              answer.attachments = parseAttachments(answer.attachments);
          }
          if (
            this.origin === "remote" &&
            reply.answers.reduce(
              (sum, a) =>
                sum +
                (typeof (a as unknown) !== "object" || (a as unknown) === null || "declined" in a
                  ? 0
                  : (a.attachments ?? []).reduce((n, att) => n + att.data.byteLength, 0)),
              0,
            ) > remoteAttachmentLimit(this.remoteLimit)
          )
            throw new RpcProtocolError("attachment_too_large", "附件过大");
        }
        await this.session(p).session.respondQuestion(reqString(p, "requestId"), reply);
        return null;
      },
      "session.setModel": async (p) => {
        await this.session(p).session.setModel(reqModel(p, "model"));
        return null;
      },
      "session.setAgent": async (p) => {
        const recipe = reqString(p, "recipe").trim();
        const model = optString(p, "model");
        const effort = optString(p, "reasoningEffort");
        if (effort !== undefined && !isReasoningEffort(effort)) {
          throw new InvalidParamsError(`reasoningEffort 不是已知档位：${effort}`);
        }
        await this.session(p).session.setAgent({
          recipe,
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { reasoningEffort: effort } : {}),
        });
        return null;
      },
      "session.setPermissionPreset": async (p) => {
        await this.session(p).session.setPermissionPreset(reqString(p, "name"));
        return null;
      },
      "session.setReasoningEffort": async (p) => {
        await this.session(p).session.setReasoningEffort(reqString(p, "level"));
        return null;
      },
      "session.setShell": async (p) => {
        await this.session(p).session.setShell(reqString(p, "kind"));
        this.hub.notifySettingsChanged();
        return null;
      },
      "session.compact": async (p) => {
        const { session } = this.session(p);
        await this.hub.operate(session, () => session.compact());
        return null;
      },
      "session.rewindTargets": (p) => this.session(p).session.rewindTargets(),
      "session.turnChanges": (p) => this.session(p).session.turnChanges(),
      "session.turnChangeDiff": (p) => {
        const seq = reqInt(p, "seq");
        const path = reqString(p, "path");
        if (!Number.isSafeInteger(seq) || seq < 1 || !path.trim())
          throw new InvalidParamsError("seq 必须是正整数，path 不能为空");
        return this.session(p).session.turnChangeDiff(seq, path);
      },
      "session.rewind": (p) => {
        const mode = reqString(p, "mode");
        const { session } = this.session(p);
        return this.hub.operate(session, () =>
          session.rewind(reqInt(p, "targetSeq"), mode as RewindMode),
        );
      },
      "session.state": (p) => {
        const state = this.session(p).session.state();
        return {
          meta: state.meta,
          config: state.config,
          todos: state.todos,
          notes: state.notes,
          usage: state.usage,
          lastSeq: state.lastSeq,
          openTurn: state.openTurn,
        };
      },
      "session.describeContext": (p) => {
        const built = this.session(p).session.describeContext();
        return {
          report: built.report,
          overBudget: built.overBudget,
          mustCompact: built.mustCompact,
          ...(built.compaction !== undefined ? { compaction: built.compaction } : {}),
          ...(built.missingAttachments !== undefined
            ? { missingAttachments: built.missingAttachments }
            : {}),
        };
      },
      "session.reasoningEffortInfo": (p) => this.session(p).session.reasoningEffortInfo(),
      "session.readExternalQuota": (p) => this.session(p).session.readExternalQuota(),
      "session.shellInfo": (p) => this.session(p).session.shellInfo(),
      "session.listShells": (p) => this.session(p).session.listShells(),
      "session.visionInfo": (p) => this.session(p).session.visionInfo(),
      "session.mcpServers": (p) => this.session(p).session.mcpServers(),
      // MCP Apps 仅本地开放（ADR-0101 第 7 节；不在 REMOTE_METHODS 与 AGENT_*_METHODS）
      "session.readAppResource": (p) =>
        this.session(p).session.readAppResource({
          pluginId: reqString(p, "pluginId"),
          serverId: reqString(p, "serverId"),
          uri: reqString(p, "uri"),
        }),
      "session.callAppTool": (p) => {
        const pluginId = reqString(p, "pluginId");
        const serverId = reqString(p, "serverId");
        const tool = reqString(p, "tool");
        const rawArgs: unknown = p.arguments;
        if (
          rawArgs !== undefined &&
          (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))
        ) {
          throw new InvalidParamsError("arguments 必须是对象");
        }
        return this.session(p).session.callAppTool({
          pluginId,
          serverId,
          tool,
          ...(rawArgs !== undefined ? { arguments: rawArgs as Record<string, unknown> } : {}),
        });
      },
      "session.listAppSurfaces": (p) => this.session(p).session.listAppSurfaces(),
      "session.fileIndex": (p) => this.session(p).session.fileIndex(),
      "session.readFile": async (p) => {
        const { session } = this.session(p);
        const path = reqString(p, "path");
        const maxBytes =
          this.origin === "remote"
            ? Math.min(READ_FILE_MAX_BYTES, this.remoteLimit)
            : READ_FILE_MAX_BYTES;
        return await readSessionFile(session, path, { maxBytes });
      },
      "session.resolveFiles": (p) => {
        const paths: unknown = p.paths;
        if (!Array.isArray(paths) || paths.some((item: unknown) => typeof item !== "string")) {
          throw new InvalidParamsError("paths 必须是非空字符串数组");
        }
        return this.session(p).session.resolveFiles(paths as string[]);
      },
      "session.readInputHistory": (p) => this.session(p).session.readInputHistory(),
      "session.recordInputHistory": async (p) => {
        await this.session(p).session.recordInputHistory(reqString(p, "text"));
        return null;
      },
      "session.close": async (p) => {
        const entry = this.session(p);
        this.sessions.delete(entry.session.id);
        entry.generation++;
        entry.unsubscribe?.();
        // 父会话关闭：以它为 parent 的子会话观察一并撤销
        this.cancelSubagentWatches((watch) => watch.parentSessionId === entry.session.id);
        await this.hub.release(entry.session.id);
        return null;
      },
    };
  }
}

function importSource(value: string) {
  if (value !== "claude-code" && value !== "codex") throw new InvalidParamsError("无效的会话来源");
  return value;
}

const subagentPairKey = (parentSessionId: string, childSessionId: string): string =>
  `${parentSessionId}\u0000${childSessionId}`;

/** skills.importSkills 的 target：只有用户级与项目两处 */
function parseImportTarget(p: Params): "user" | "project" {
  const target = p.target;
  if (target !== "user" && target !== "project") {
    throw new InvalidParamsError("target 必须是 user 或 project");
  }
  return target;
}

/** skills.importSkills commit 的逐项决定：至少一项，action 逐项校验 */
function parseImportDecisions(
  p: Params,
): { sourcePath: string; name?: string; action: "rename" | "overwrite" | "skip" }[] {
  const decisions = p.decisions;
  if (!Array.isArray(decisions) || decisions.length === 0) {
    throw new InvalidParamsError("decisions 必须是非空数组");
  }
  return decisions.map((item, i) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new InvalidParamsError(`decisions[${i}] 必须是对象`);
    }
    const record = item as Record<string, unknown>;
    if (typeof record.sourcePath !== "string" || record.sourcePath === "") {
      throw new InvalidParamsError(`decisions[${i}].sourcePath 必须是非空字符串`);
    }
    const action = record.action;
    if (action !== "rename" && action !== "overwrite" && action !== "skip") {
      throw new InvalidParamsError(`decisions[${i}].action 必须是 rename、overwrite 或 skip`);
    }
    if (record.name !== undefined && typeof record.name !== "string") {
      throw new InvalidParamsError(`decisions[${i}].name 必须是字符串`);
    }
    return {
      sourcePath: record.sourcePath,
      ...(typeof record.name === "string" ? { name: record.name } : {}),
      action,
    };
  });
}

/** provider.updateSetupProvider 的 patch 形状：逐字段校验，未提供的保留原值 */
function parseUpdatePatch(p: Params): UpdateSetupProviderPatch {
  const patch: UpdateSetupProviderPatch = {};
  for (const key of ["displayName", "baseURL", "sessionHeader"] as const) {
    const value = p[key];
    if (value !== undefined) {
      if (typeof value !== "string") throw new InvalidParamsError(`patch.${key} 必须是字符串`);
      patch[key] = value;
    }
  }
  const type = p.type;
  if (type !== undefined) {
    if (type !== "openai-compatible" && type !== "anthropic") {
      throw new InvalidParamsError(`patch.type 必须是 openai-compatible 或 anthropic`);
    }
    patch.type = type;
  }
  const headers = p.headers;
  if (headers !== undefined) {
    if (typeof headers !== "object" || headers === null || Array.isArray(headers)) {
      throw new InvalidParamsError("patch.headers 必须是对象");
    }
    for (const [name, value] of Object.entries(headers)) {
      if (typeof value !== "string") {
        throw new InvalidParamsError(`patch.headers.${name} 必须是字符串`);
      }
    }
    patch.headers = headers as Record<string, string>;
  }
  const models = p.models;
  if (models !== undefined) {
    if (!Array.isArray(models)) throw new InvalidParamsError("patch.models 必须是数组");
    for (const m of models) {
      if (typeof m !== "object" || m === null || typeof (m as { id?: unknown }).id !== "string") {
        throw new InvalidParamsError("patch.models 的每一项必须带字符串 id");
      }
    }
    patch.models = models as UpdateSetupProviderPatch["models"];
  }
  return patch;
}

/** provider.prepareProvider 的入参形状：presetId 必填，其余字段按 credential.kind 判别 */
function parsePrepareInput(p: Params): AddProviderInput {
  const input: AddProviderInput = {
    presetId: reqString(p, "presetId"),
    credential: parseCredential(p.credential),
  };
  const name = optString(p, "name");
  if (name !== undefined) input.name = name;
  const baseURL = optString(p, "baseURL");
  if (baseURL !== undefined) input.baseURL = baseURL;
  const sessionHeader = optString(p, "sessionHeader");
  if (sessionHeader !== undefined) input.sessionHeader = sessionHeader;
  return input;
}

function parseCredential(value: unknown): ProviderCredentialInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InvalidParamsError("参数 credential 必须是对象");
  }
  const o = value as Params;
  switch (o.kind) {
    case "apiKey":
      return { kind: "apiKey", key: reqString(o, "key") };
    case "env":
      return { kind: "env", name: reqString(o, "name") };
    case "login":
      return { kind: "login", loginId: reqString(o, "loginId") };
    case "external-file":
      return { kind: "external-file" };
    default:
      throw new InvalidParamsError("credential.kind 必须是 apiKey/env/login/external-file 之一");
  }
}

function parseContent(value: unknown): ContentBlock[] {
  if (!Array.isArray(value)) throw new InvalidParamsError("content 必须是数组");
  for (const block of value) {
    if (
      typeof block !== "object" ||
      block === null ||
      typeof (block as { type?: unknown }).type !== "string"
    ) {
      throw new InvalidParamsError("content 的每一项必须是带 type 的对象");
    }
  }
  return value as ContentBlock[];
}

function parseAttachments(value: unknown): NonNullable<SubmitInput["attachments"]> {
  if (!Array.isArray(value)) throw new InvalidParamsError("attachments 必须是数组");
  return value.map((raw: unknown, i) => {
    const o = asParams(raw) as Partial<Record<keyof WireAttachment, unknown>>;
    if (typeof o.data !== "string") {
      throw new InvalidParamsError(`attachments[${i}].data 必须是 base64 字符串`);
    }
    if (typeof o.mimeType !== "string") {
      throw new InvalidParamsError(`attachments[${i}].mimeType 必须是字符串`);
    }
    if (o.label !== undefined && typeof o.label !== "string") {
      throw new InvalidParamsError(`attachments[${i}].label 必须是字符串`);
    }
    return {
      data: decodeBase64(o.data, `attachments[${i}].data`),
      mimeType: o.mimeType,
      ...(o.label !== undefined ? { label: o.label } : {}),
      ...(o.source !== undefined ? { source: o.source as "paste" | "upload" | "answer" } : {}),
    };
  });
}

function parseAgentProcessInfo(raw: unknown): AgentProcessInfo | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.pid !== "number" || !Number.isInteger(o.pid)) return undefined;
  return {
    pid: o.pid,
    ...(typeof o.ppid === "number" && Number.isInteger(o.ppid) ? { ppid: o.ppid } : {}),
    ...(typeof o.command === "string" ? { command: o.command } : {}),
    ...(typeof o.cwd === "string" ? { cwd: o.cwd } : {}),
  };
}

function submitAttachmentBytes(input: SubmitInput): number {
  return (input.attachments ?? []).reduce((sum, a) => sum + a.data.byteLength, 0);
}

function parseQuotes(value: unknown): NonNullable<SubmitInput["quotes"]> {
  if (!Array.isArray(value)) throw new InvalidParamsError("quotes 必须是数组");
  return value.map((item, i) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new InvalidParamsError(`quotes[${i}] 必须是对象`);
    }
    const q = item as Params;
    if (typeof q.text !== "string") {
      throw new InvalidParamsError(`quotes[${i}].text 必须是字符串`);
    }
    if (
      q.seq !== undefined &&
      (typeof q.seq !== "number" || !Number.isInteger(q.seq) || q.seq < 1)
    ) {
      throw new InvalidParamsError(`quotes[${i}].seq 必须是正整数`);
    }
    return {
      text: q.text,
      ...(typeof q.seq === "number" ? { seq: q.seq } : {}),
    };
  });
}

/** `session.submit` / `session.enqueueInput` 共用的提交内容解析（ADR-0070） */
function parseSubmitInput(p: {
  skill?: unknown;
  delegate?: unknown;
  workMode?: unknown;
  text?: unknown;
  content?: unknown;
  attachments?: unknown;
  pageComments?: unknown;
  quotes?: unknown;
}): SubmitInput {
  const input: SubmitInput = {};
  if (p.skill !== undefined) {
    const skill = reqObject(p, "skill");
    input.skill = {
      name: reqString(skill, "name"),
      arguments: optString(skill, "arguments"),
    };
  }
  if (p.delegate !== undefined) {
    const delegate = reqObject(p, "delegate");
    input.delegate = {
      agent: reqString(delegate, "agent"),
      task: reqString(delegate, "task"),
    };
  }
  if (p.workMode !== undefined && p.workMode !== null) {
    if (!isWorkModeName(p.workMode)) throw new InvalidParamsError("workMode 不是已知的执行方式");
    input.workMode = p.workMode;
  }
  const text = optString(p, "text");
  if (text !== undefined) input.text = text;
  if (p.content !== undefined && p.content !== null) {
    input.content = parseContent(p.content);
  }
  if (p.attachments !== undefined && p.attachments !== null) {
    input.attachments = parseAttachments(p.attachments);
  }
  if (p.pageComments !== undefined && p.pageComments !== null) {
    throw new InvalidParamsError("旧面板页面已转为只读，不能提交页面评论");
  }
  if (p.quotes !== undefined && p.quotes !== null) {
    input.quotes = parseQuotes(p.quotes);
  }
  return input;
}

function parseSuiteWorkspaces(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
    throw new InvalidParamsError("参数 workspaces 必须是字符串数组");
  }
  return raw as string[];
}

function parseSuiteThreadDefaults(raw: unknown): SuiteThreadDefaults {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new InvalidParamsError("参数 threadDefaults 必须是对象");
  }
  const o = raw as Params;
  const out: SuiteThreadDefaults = {};
  const model = optString(o, "model");
  if (model !== undefined) out.model = model;
  const effort = optString(o, "reasoningEffort");
  if (effort !== undefined) {
    if (!isExternalAgentReasoningEffort(effort)) {
      throw new InvalidParamsError(`threadDefaults.reasoningEffort 不是已知档位：${effort}`);
    }
    out.reasoningEffort = effort;
  }
  const preset = optString(o, "preset");
  if (preset !== undefined) out.preset = preset;
  const isolated = optBool(o, "isolated");
  if (isolated !== undefined) out.isolated = isolated;
  return out;
}

function parseCreateSuiteInput(p: Params): CreateSuiteInput {
  const name = reqString(p, "name");
  const workspaces = parseSuiteWorkspaces(p.workspaces);
  const goal = optString(p, "goal");
  const instructions = optString(p, "instructions");
  const permissionPreset = optString(p, "permissionPreset");
  const effort = optString(p, "reasoningEffort");
  if (effort !== undefined && !isExternalAgentReasoningEffort(effort)) {
    throw new InvalidParamsError(`reasoningEffort 不是已知档位：${effort}`);
  }
  return {
    name,
    workspaces,
    ...(goal !== undefined ? { goal } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
    ...(p.threadDefaults !== undefined && p.threadDefaults !== null
      ? { threadDefaults: parseSuiteThreadDefaults(p.threadDefaults) }
      : {}),
    ...(p.model !== undefined && p.model !== null ? { model: reqModel(p, "model") } : {}),
    ...(permissionPreset !== undefined ? { permissionPreset } : {}),
    ...(effort !== undefined ? { reasoningEffort: effort } : {}),
  };
}

function parseUpdateSuiteInput(p: Params): UpdateSuiteInput {
  const id = reqString(p, "id");
  const name = optString(p, "name");
  const goal = p.goal === null ? null : optString(p, "goal");
  const instructions = optString(p, "instructions");
  return {
    id,
    ...(name !== undefined ? { name } : {}),
    ...(goal !== undefined ? { goal } : {}),
    ...(p.workspaces !== undefined && p.workspaces !== null
      ? { workspaces: parseSuiteWorkspaces(p.workspaces) }
      : {}),
    ...(instructions !== undefined ? { instructions } : {}),
    ...(p.threadDefaults !== undefined && p.threadDefaults !== null
      ? { threadDefaults: parseSuiteThreadDefaults(p.threadDefaults) }
      : {}),
  };
}

/** 远程 `assistant.update` 允许的字段白名单（ADR-0147 修订第 7 节；不含 `workspaces`，未来新字段默认不开放） */
const REMOTE_ASSISTANT_UPDATE_KEYS = new Set([
  "id",
  "name",
  "model",
  "reasoningEffort",
  "permissionPreset",
  "alwaysAllow",
  "addWorkspaces",
  "removeWorkspaces",
  "instructions",
  "avatar",
]);
const REMOTE_ASSISTANT_ALWAYS_ALLOW_KEYS = new Set(["start", "send"]);
const REMOTE_ASSISTANT_AVATAR_KEYS = new Set(["figure", "looks"]);
const REMOTE_ASSISTANT_IMAGE_KEYS = new Set(["id", "data"]);
const REMOTE_ASSISTANT_SAVE_TASK_KEYS = new Set(["id", "kind", "schedule", "enabled"]);
const REMOTE_ASSISTANT_LIST_MEMORY_KEYS = new Set(["id"]);
const REMOTE_ASSISTANT_MEMORY_ITEM_KEYS = new Set(["id", "name"]);

function assertAllowedKeys(
  obj: Params,
  allowed: ReadonlySet<string>,
  deny: (message: string) => never,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      deny(`远程连接不允许修改字段：${key}`);
    }
  }
}

function assertPlainObjectKeys(
  value: unknown,
  allowed: ReadonlySet<string>,
  field: string,
  deny: (message: string) => never,
): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InvalidParamsError(`参数 ${field} 必须是对象`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      deny(`远程连接不允许修改字段：${field}.${key}`);
    }
  }
}

function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new InvalidParamsError(`参数 ${field} 必须是字符串数组`);
  }
  return value as string[];
}

function pickRemoteAssistantUpdate(id: string, p: Params): AssistantUpdate {
  const out: Record<string, unknown> = { id };
  for (const key of REMOTE_ASSISTANT_UPDATE_KEYS) {
    if (key !== "id" && p[key] !== undefined) {
      out[key] = p[key];
    }
  }
  if (out.alwaysAllow !== undefined) {
    const raw = out.alwaysAllow as Record<string, unknown>;
    const clean: Record<string, unknown> = {};
    for (const key of REMOTE_ASSISTANT_ALWAYS_ALLOW_KEYS) {
      if (raw[key] !== undefined) clean[key] = raw[key];
    }
    out.alwaysAllow = clean;
  }
  if (out.avatar !== undefined) {
    const raw = out.avatar as Record<string, unknown>;
    const clean: Record<string, unknown> = {};
    for (const key of REMOTE_ASSISTANT_AVATAR_KEYS) {
      if (raw[key] !== undefined) clean[key] = raw[key];
    }
    out.avatar = clean;
  }
  return out as unknown as AssistantUpdate;
}

function parseAssistantTaskSchedule(
  kind: "briefing" | "check",
  raw: unknown,
  existing: SchedulePlan | undefined,
): SchedulePlan {
  if (raw === undefined) {
    if (existing !== undefined) return existing;
    throw new InvalidParamsError("参数 schedule 必填");
  }
  if (existing !== undefined && JSON.stringify(raw) === JSON.stringify(existing)) {
    return existing;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new InvalidParamsError("参数 schedule 必须是对象");
  }
  const obj = raw as Record<string, unknown>;
  if (kind === "briefing") {
    if (
      obj.type !== "daily" ||
      typeof obj.time !== "string" ||
      Object.keys(obj).some((k) => k !== "type" && k !== "time")
    ) {
      throw new RpcProtocolError("remote_not_allowed", "每日简报只能修改每日时间");
    }
    return { type: "daily", time: obj.time };
  }
  if (
    obj.type !== "interval" ||
    typeof obj.minutes !== "number" ||
    Object.keys(obj).some((k) => k !== "type" && k !== "minutes")
  ) {
    throw new RpcProtocolError("remote_not_allowed", "定期检查只能修改固定间隔");
  }
  return { type: "interval", minutes: obj.minutes };
}
