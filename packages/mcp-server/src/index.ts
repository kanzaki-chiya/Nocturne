/**
 * `@nocturne/mcp-server` — 对外 MCP 服务器桥（ADR-0074）。
 *
 * 对外是 stdio MCP 服务器（`@modelcontextprotocol/sdk`），对内是连接本机桌面后台的
 * RPC 客户端（`@nocturne/rpc/client` + `@nocturne/remote`）。不依赖 Core 运行时，
 * 不直接读写会话日志或凭据存储。
 */
export {
  DESKTOP_NOT_RUNNING_MESSAGE,
  McpBridge,
  PAIRING_PENDING_MESSAGE,
  SUBAGENT_DENIED_MESSAGE,
  type McpBridgeOptions,
  type McpProgressUpdate,
  type McpToolCallContext,
  type McpToolCallResult,
} from "./bridge.js";
export {
  agentPipeAddress,
  connectAgentPipe,
  createSocketFrameTransport,
  currentUserSid,
  resetCurrentUserSidCache,
  resolveNocturneHome,
  setCurrentUserSidResolverForTest,
  WindowsSidError,
  type ConnectAgentPipeOptions,
  type CurrentUserSidOptions,
} from "./pipe.js";
export { loadOrCreateBridgeIdentity, type BridgeIdentityResult } from "./identity.js";
export { runSessionMcpStdioServer } from "./session.js";
export {
  createNocturneMcpServer,
  NOCTURNE_MCP_TOOLS,
  runNocturneMcpStdioServer,
  type NocturneMcpServerHandle,
  type NocturneMcpServerOptions,
} from "./server.js";
export {
  deriveMcpSessionStatus,
  extractFoldedTurns,
  extractIncrementalWaitTurn,
  formatReadSessionOutput,
  MAX_MCP_OUTPUT_BYTES,
  MAX_WAIT_PROCESS_TEXT_CHARS,
  MAX_WAIT_TOOL_TARGET_CHARS,
  MAX_WAIT_TOOLS_PER_CALL,
  MAX_WAIT_USER_TEXT_CHARS,
  summarizeWaitToolEntry,
  truncateMcpOutput,
  type FoldedTurn,
  type IncrementalWaitTurnOptions,
  type IncrementalWaitTurnResult,
  type McpSessionStatus,
  type ReadSessionFormatOptions,
  type WaitFoldedTurn,
  type WaitToolCursor,
} from "./view-format.js";
