/**
 * @nocturne/rpc/client — RPC 类型化客户端（ADR-0044）。
 * 运行时只依赖 `@nocturne/core/protocol`；对 `@nocturne/core` 只有类型导入。
 */
export {
  createRpcClient,
  encodeBase64,
  RpcError,
  trackSessionView,
  type EventListener,
  type RpcClient,
  type RpcComputer,
  type RpcSites,
  type RpcClientOptions,
  type RpcLogin,
  type RpcProvider,
  type RpcRuntime,
  type RpcSession,
  type SessionViewTracker,
  type SubscribeOptions,
  type Subscription,
} from "./client.js";
export { createMemoryTransportPair, type LineTransport } from "../shared/transport.js";
export { RPC_ERROR, RPC_PROTOCOL_VERSION, type RpcErrorData } from "../shared/jsonrpc.js";
export type {
  AgentDevice,
  AgentPairingRequest,
  AgentPipeFailureReason,
  AgentPipeState,
  AgentPipeStatus,
  AgentProcessInfo,
  AgentScope,
  AgentSelfInfo,
  AgentStatus,
  ComputerDescription,
  CompressionAlgorithm,
  ComputerDriverState,
  ContextSummary,
  HubSessionStatus,
  RemoteStatus,
  InitializeParams,
  InitializeResult,
  LoginAccountStorage,
  LoginCompleted,
  LoginStarted,
  PrepareProviderParams,
  ProvidersDescribed,
  RpcMethodName,
  RpcMethods,
  RpcParams,
  RpcResult,
  SessionFileContent,
  SessionHistoryBoundary,
  SessionOpened,
  SessionStateSummary,
  SitesDescription,
  WireAttachment,
} from "../shared/methods.js";
// 视图折叠用的 reducer 就是 protocol 里的同一份
export {
  allPendingPermissions,
  createSessionView,
  reduceSessionView,
  replaySessionView,
  type AggregatedPendingPermission,
  type SubagentPendingPermission,
  type SubagentPermissionsPayload,
} from "@nocturne/core/protocol";
