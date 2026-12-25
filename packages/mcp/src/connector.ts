/**
 * MCP 连接器（mcp.md 第 3–5 节）：会话级生命周期。
 * - open() 并行启动全部服务器；单服务器失败降级为 failed，不阻塞会话；
 * - stdio 崩溃惰性重连至多 MAX_RESTARTS 次；HTTP 失败后冷却重连；
 * - tools/list_changed 与重连刷新的工具集先暂存，applyPendingTools()
 *   在 Turn 边界统一应用（mcp.md 第 5 节）；
 * - close() 终止全部服务器进程树。
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { Ajv } from "ajv";
import addFormatsModule from "ajv-formats";
import { createHash } from "node:crypto";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  ToolListChangedNotificationSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  MCP_IMAGE_MAX_BYTES,
  MCP_IMAGE_MAX_EDGE,
  MCP_IMAGE_MAX_COUNT,
  MCP_IMAGE_TOTAL_MAX_BYTES,
} from "@nocturne/core";
import type {
  McpAppResourceResult,
  McpAppToolCallResult,
  McpAppToolMeta,
  McpConnector,
  McpOpenScope,
  McpPrepareOptions,
  McpServerConfig,
  McpServerStatus,
  McpSession,
  McpToolDiff,
  McpProbeResult,
  McpValue,
  PipeProcess,
  ToolContext,
  ToolDefinition,
  ToolResult,
} from "@nocturne/core";

import { mcpToolName } from "./names.js";
import { waitForReconnect, HTTP_RETRY_COOLDOWN_MS } from "./reconnect.js";
import { createGoogle } from "./google.js";
import type { GoogleClient } from "./google-login.js";
import { McpOAuth, usesOAuth } from "./oauth.js";
import {
  cachedToolsEqual,
  cachedToolToAppMeta,
  PLUGIN_MCP_CACHE_SCHEMA_VERSION,
  readPluginMcpCache,
  writePluginMcpCache,
  type CachedPluginMcpTool,
  type CachedPluginMcpToolUi,
} from "./plugin-cache.js";
import { StdioPipeTransport } from "./transport.js";

const CLIENT_NAME = "nocturne";
const CLIENT_VERSION = "0.81.1";
const MCP_APPS_EXTENSION_ID = "io.modelcontextprotocol/ui";
const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
/** 页面 HTML UTF-8 解码上限：8 MiB，与 ADR-0088 MAX_INLINE_HTML_SAVED_BYTES 对齐（ADR-0101 第 2 节） */
const MAX_MCP_APP_HTML_BYTES = 8 * 1024 * 1024;
const SURFACE_ID_RE = /^[a-z0-9-]+$/;

class McpAppError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "McpAppError";
    this.code = code;
  }
}
const DEFAULT_STARTUP_MS = 15_000;
const MAX_STARTUP_MS = 60_000;
const DEFAULT_CALL_MS = 60_000;
const MAX_CALL_MS = 600_000;
/** stdio 惰性重连上限（超过后记 failed 不再尝试，mcp.md 第 4 节） */
const MAX_RESTARTS = 3;
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;

/**
 * 工具 outputSchema 的校验器：选项与 SDK 默认实例一致，只把 Ajv 的日志从 console
 * 改写进诊断日志。服务器 schema 里的非标准 format（如 uint64）会触发 warn，
 * 走 console 时会直接画进 TUI。
 */
export function createOutputSchemaValidator(
  warn: (message: string) => void,
): AjvJsonSchemaValidator {
  const ajv = new Ajv({
    strict: false,
    validateFormats: true,
    validateSchema: false,
    allErrors: true,
    logger: {
      log: () => undefined,
      warn: (...args: unknown[]) => {
        warn(args.map(String).join(" "));
      },
      error: (...args: unknown[]) => {
        warn(args.map(String).join(" "));
      },
    },
  });
  addFormats(ajv);
  return new AjvJsonSchemaValidator(ajv);
}

interface ServerRuntime {
  proc?: PipeProcess | undefined;
  transport: StdioPipeTransport | StreamableHTTPClientTransport;
  client: Client;
}

interface Server {
  oauth?: McpOAuth | undefined;
  needsLogin?: boolean | undefined;
  cfg: McpServerConfig;
  state: McpServerStatus["state"];
  error?: string | undefined;
  restarts: number;
  runtime?: ServerRuntime | undefined;
  /** 当前注册进会话的工具（注册名 → 定义） */
  tools: Map<string, ToolDefinition>;
  /** Turn 边界待应用的工具集（list_changed / 重连刷新的暂存） */
  staged?: Map<string, ToolDefinition> | undefined;
  /** HTTP 重连恢复的快照；按需池可在 Turn 内读取，普通 list_changed 仍只走 staged。 */
  recovered?: Map<string, ToolDefinition> | undefined;
  recoveredNames?: Set<string> | undefined;
  refreshing?: Promise<void> | undefined;
  restarting?: Promise<boolean> | undefined;
  closed: boolean;
  controller?: AbortController | undefined;
  fingerprint?: string | undefined;
  code?: NonNullable<McpProbeResult["error"]>["code"] | undefined;
  httpStatus?: number | undefined;
  stderrTail?: string[] | undefined;
  secrets: string[];
  listed?: McpProbeResult["tools"] | undefined;
  /**
   * 连接尝试代号：每次 connectServer 开始时自增。在途尝试发布 ready/failed
   * 前必须复核代号与 closed，避免被关闭或重配取代的尝试"复活"旧连接。
   */
  run: number;
  /** 已就本次故障发出过 mcp_server_failed：同一故障期内只警告一次 */
  announced?: boolean | undefined;
  /** HTTP：冷却结束时间戳（Date.now 毫秒）；undefined 表示无冷却 */
  retryAt?: number | undefined;
  /** 仅插件 MCP 服务器：最近一次已缓存/加载的工具快照（用于检测变化） */
  cachedTools?: readonly CachedPluginMcpTool[] | undefined;
  /** 最近一次 listTools 拉回的原始脱敏工具列表（用于写缓存与检测变化） */
  rawTools?: CachedPluginMcpTool[] | undefined;
  /** 最近一次 listTools 确认存在的远端工具名（用于判定 mcp_tool_missing） */
  liveRemoteNames?: Set<string> | undefined;
  /** 标记当前是否处于缓存加载后的未启动状态（尚未完成本会话首次连接） */
  fromCache?: boolean | undefined;
  /** 受信运行时来源（桌面浏览器）：tools/call 注入调用者 _meta；普通 MCP 为 false */
  callerMetadata?: boolean | undefined;
  callerMeta?: ((ctx: ToolContext) => Record<string, unknown>) | undefined;
  externalAgentExposed?: boolean | undefined;
  /** 运行时来源提供的条目：reconcile 时保留，不因用户配置重载被移除 */
  fromRuntime?: boolean | undefined;
  /** 会话级宿主注入条目（ADR-0120 §3）：reconcile 时保留，凭据仅来自 hostCredentials */
  fromHost?: boolean | undefined;
}

const HOST_SECRET_KEY_RE =
  /(?:auth|token|secret|password|passwd|pwd|key|cookie|cred|bearer|private|signature|hmac|jwt)/i;
const HOST_AUTH_VALUE_RE = /^(?:Bearer|Basic|Token)\s+(\S+)$/i;
const NON_SECRET_HTTP_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "connection",
  "content-type",
  "host",
  "user-agent",
]);
const NON_SECRET_ID_HEADER_RE = /^x-[a-z0-9-]*-id$/i;

function recordHostSecret(st: Server, key: string, secret: string): void {
  if (secret.length === 0) return;
  const authMatch = HOST_AUTH_VALUE_RE.exec(secret);
  if (authMatch !== null) {
    st.secrets.push(secret);
    const bare = authMatch[1];
    if (bare !== undefined && bare.length >= 3) st.secrets.push(bare);
    return;
  }
  if (HOST_SECRET_KEY_RE.test(key)) {
    if (secret.length >= 3) st.secrets.push(secret);
    return;
  }
  if (st.cfg.type === "http") {
    const lower = key.toLowerCase();
    if (
      !NON_SECRET_HTTP_HEADERS.has(lower) &&
      !NON_SECRET_ID_HEADER_RE.test(lower) &&
      secret.length >= 4
    ) {
      st.secrets.push(secret);
    }
  }
}

/** 受信运行时来源在工具定义 _meta 里声明「不改动工作区文件」的键 */
export const FILE_EFFECTS_META = "nocturne/fileEffects";

function err(code: string, message: string): ToolResult {
  return { status: "error", modelContent: message, error: { code, message } };
}

/** ${NAME} 展开；未定义变量展开为空串并告警（mcp.md 第 2 节） */
async function expandEnv(
  env: Record<string, McpValue> | undefined,
  scope: McpOpenScope,
  st: Server,
): Promise<Record<string, string> | undefined> {
  if (env === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") {
      const id = `mcp/${st.cfg.name}/${st.cfg.type === "http" ? key.toLowerCase() : key}`;
      // 宿主注入服务器只读会话级内存凭据，严禁回退用户凭据库（ADR-0120 §3）
      const secret =
        st.cfg.origin === "host"
          ? await scope.hostCredentials?.get(id)
          : await scope.credentials?.get(id, { fresh: true });
      if (secret === undefined) {
        st.code = "mcp_secret_missing";
        st.error = `MCP 服务器 ${st.cfg.name} 缺少凭据 ${key}`;
        throw new Error(`MCP 服务器 ${st.cfg.name} 缺少凭据 ${key}`);
      }
      if (st.cfg.origin === "host") recordHostSecret(st, key, secret);
      else st.secrets.push(secret);
      out[key] = secret;
      continue;
    }
    const expanded = st.cfg.pluginResolvedKeys?.includes(key)
      ? value
      : value.replaceAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
          const v = scope.platform.env(name);
          if (v === undefined) {
            scope.warn(
              "mcp_env_missing",
              `MCP 服务器 ${st.cfg.name}: ${key} 引用的环境变量 ${name} 未定义，已展开为空串`,
            );
            return "";
          }
          return v;
        });
    out[key] = expanded;
    if (expanded !== value) st.secrets.push(expanded);
  }
  return out;
}

function safeText(st: Server, text: string): string {
  for (const value of st.cfg.pluginRedact ?? []) if (value) text = text.replaceAll(value, "***");
  for (const secret of st.secrets) if (secret) text = text.replaceAll(secret, "***");
  return text
    .replace(
      /\b(?:authorization|access_token|refresh_token|code_verifier|code)\s*["']?\s*[:=]\s*(?:bearer\s+)?(?:"[^"]*"|'[^']*'|[^\s&;,]+)/gi,
      "***",
    )
    .replace(/(token|password|secret|api[_-]?key)\s*[:=]\s*\S+/gi, "$1=***");
}

function safeOutput(st: Server, value: unknown): unknown {
  if (typeof value === "string") return safeText(st, value);
  if (Array.isArray(value)) return value.map((item: unknown) => safeOutput(st, item));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [safeText(st, key), safeOutput(st, item)]),
    );
  return value;
}

function isPluginLazy(cfg: McpServerConfig, scope: McpOpenScope): boolean {
  return (
    cfg.origin === "plugin" &&
    cfg.pluginCache !== undefined &&
    scope.pluginMcpCacheDir !== undefined
  );
}

function expandEnvSilent(
  env: Record<string, McpValue> | undefined,
  scope: McpOpenScope,
): Record<string, string> | undefined {
  if (env === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    out[key] = value.replaceAll(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
      (_m, name: string) => scope.platform.env(name) ?? "",
    );
  }
  return out;
}

function parseToolUiMeta(st: Server, tool: Tool): CachedPluginMcpToolUi | undefined {
  if (st.cfg.origin !== "plugin") return undefined;
  const meta = tool._meta;
  if (meta === undefined) return undefined;
  const ui = meta.ui;
  if (typeof ui !== "object" || ui === null || Array.isArray(ui)) return undefined;
  const obj = ui as Record<string, unknown>;
  let resourceUri: string | undefined;
  if (typeof obj.resourceUri === "string") {
    const trimmed = safeText(st, obj.resourceUri.trim());
    if (trimmed.startsWith("ui://") && trimmed.length > "ui://".length) {
      resourceUri = trimmed;
    }
  }
  let visibility: ("model" | "app")[] | undefined;
  if (Array.isArray(obj.visibility)) {
    const seen = new Set<"model" | "app">();
    for (const v of obj.visibility as unknown[]) {
      if (v === "model" || v === "app") seen.add(v);
    }
    visibility = [...seen];
  }
  let surface: string | undefined;
  if (typeof obj.surface === "string") {
    const trimmed = safeText(st, obj.surface.trim());
    if (SURFACE_ID_RE.test(trimmed)) surface = trimmed;
  }
  if (resourceUri === undefined && visibility === undefined && surface === undefined) {
    return undefined;
  }
  return {
    ...(resourceUri !== undefined ? { resourceUri } : {}),
    ...(visibility !== undefined ? { visibility } : {}),
    ...(surface !== undefined ? { surface } : {}),
  };
}

function isModelVisible(st: Server, ui?: CachedPluginMcpToolUi): boolean {
  if (st.cfg.origin !== "plugin") return true;
  const vis = ui?.visibility ?? ["model", "app"];
  return vis.includes("model");
}

function toCachedTool(st: Server, tool: Tool): CachedPluginMcpTool {
  const ui = parseToolUiMeta(st, tool);
  return {
    name: safeText(st, tool.name),
    ...(tool.title !== undefined ? { title: safeText(st, tool.title) } : {}),
    ...(tool.description !== undefined ? { description: safeText(st, tool.description) } : {}),
    inputSchema: safeOutput(st, tool.inputSchema) as Tool["inputSchema"],
    ...(tool.annotations !== undefined
      ? { annotations: safeOutput(st, tool.annotations) as Tool["annotations"] }
      : {}),
    ...(ui !== undefined ? { ui } : {}),
  };
}

function wrapCachedTools(
  scope: McpOpenScope,
  st: Server,
  tools: readonly CachedPluginMcpTool[],
): Map<string, ToolDefinition> {
  const defs = new Map<string, ToolDefinition>();
  for (const item of tools) {
    if (!isModelVisible(st, item.ui)) continue;
    const def = wrapTool(scope, st, item, new Set(defs.keys()), item.ui);
    defs.set(def.name, def);
  }
  return defs;
}

async function persistPluginCache(scope: McpOpenScope, st: Server): Promise<void> {
  if (!isPluginLazy(st.cfg, scope) || st.rawTools === undefined) return;
  const cacheKey = st.cfg.pluginCache;
  const cacheDir = scope.pluginMcpCacheDir;
  if (cacheKey === undefined || cacheDir === undefined) return;
  const info = st.runtime?.client.getServerVersion();
  const serverInfo =
    info !== undefined
      ? { name: safeText(st, info.name), version: safeText(st, info.version) }
      : undefined;
  await writePluginMcpCache(scope.platform, cacheDir, {
    schemaVersion: PLUGIN_MCP_CACHE_SCHEMA_VERSION,
    pluginId: cacheKey.pluginId,
    serverId: st.cfg.name,
    keyKind: cacheKey.keyKind,
    keyValue: cacheKey.keyValue,
    ...(serverInfo !== undefined ? { serverInfo } : {}),
    tools: st.rawTools,
  });
  st.cachedTools = st.rawTools;
}

function fingerprint(cfg: McpServerConfig, values: Record<string, string> | undefined): string {
  const normalized = {
    type: cfg.type ?? "stdio",
    command: cfg.command,
    args: cfg.args ?? [],
    cwd: cfg.cwd ?? "",
    url: cfg.url,
    enabled: cfg.enabled !== false,
    startupTimeoutMs: cfg.startupTimeoutMs ?? DEFAULT_STARTUP_MS,
    callTimeoutMs: cfg.callTimeoutMs ?? DEFAULT_CALL_MS,
    ...(cfg.pluginCache !== undefined ? { pluginCache: cfg.pluginCache } : {}),
    values: Object.entries(values ?? {})
      .map(([key, value]) => [cfg.type === "http" ? key.toLowerCase() : key, value])
      .sort(([a], [b]) => (a ?? "").localeCompare(b ?? "")),
  };
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

/**
 * 关闭一个运行时（传输 + 客户端 + stdio 进程），不改变服务器条目的状态。
 * HTTP 有会话时先 DELETE（best-effort）；围绕 DELETE 保存/恢复 httpStatus 与
 * code，避免清理请求的状态码污染调用失败分类（并发下为 best-effort）。
 */
async function closeRuntime(st: Server, runtime: ServerRuntime): Promise<void> {
  const status = st.httpStatus;
  const code = st.code;
  if (runtime.transport instanceof StreamableHTTPClientTransport && runtime.transport.sessionId) {
    await timeout(runtime.transport.terminateSession(), 2000, "MCP 结束会话").catch(
      () => undefined,
    );
    st.httpStatus = status;
    st.code = code;
  }
  await runtime.client.close().catch(() => undefined);
  await runtime.proc?.kill().catch(() => undefined);
  if (runtime.transport instanceof StdioPipeTransport) {
    await runtime.transport.whenStderrDrained();
    st.stderrTail = safeText(st, runtime.transport.stderrText())
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-20)
      .map((line) => line.slice(0, 300));
  }
}

async function stopServer(st: Server): Promise<void> {
  st.closed = true;
  st.recovered = undefined;
  st.recoveredNames = undefined;
  st.run += 1;
  st.controller?.abort();
  const runtime = st.runtime;
  st.runtime = undefined;
  if (runtime === undefined) return;
  await closeRuntime(st, runtime);
}

/**
 * 丢弃本次尝试创建的运行时：既不标记服务器 closed，也不发布任何状态，
 * 用于在途重连已被关闭/重配取代的场景（不得复活旧连接）。
 */
async function discardRuntime(st: Server, runtime: ServerRuntime): Promise<void> {
  if (st.runtime === runtime) st.runtime = undefined;
  await closeRuntime(st, runtime);
}

function requireClient(st: Server): Client {
  const client = st.runtime?.client;
  if (client === undefined) throw new Error(`MCP 服务器 ${st.cfg.name} 重连后客户端缺失`);
  return client;
}

/**
 * 从 Node fetch 的失败链上取错误码：`TypeError("fetch failed")` 的 cause 可能是
 * 单个错误（带 code）或多个地址的 AggregateError（errors[]，可能再嵌套 cause）。
 */
function fetchFailureCode(e: unknown, depth = 0): string | undefined {
  if (depth > 4 || e === null || typeof e !== "object") return undefined;
  if ("code" in e && typeof e.code === "string") return e.code;
  if ("errors" in e && Array.isArray(e.errors) && e.errors.length > 0) {
    const codes = (e.errors as unknown[]).map((item) => fetchFailureCode(item, depth + 1));
    // 多地址连接只有全部失败原因都明确发生在发出请求前，才允许重试。
    if (codes.every((code) => code !== undefined && RETRYABLE_CONNECT_CODES[code])) return codes[0];
    return undefined;
  }
  if ("cause" in e) return fetchFailureCode(e.cause, depth + 1);
  return undefined;
}

/**
 * 连接阶段失败（请求根本没有发出）的 Node/undici 错误码白名单。
 * 只收连接建立阶段的失败：这些情况下服务器不可能执行本次 tools/call，
 * 立即重连并重试不会产生重复副作用。刻意不含 ECONNRESET/超时/HTTP 状态码：
 * 那些可能发生在请求已送达之后，重试会重复执行（mcp.md 第 4 节）。
 */
const RETRYABLE_CONNECT_CODES: Record<string, true> = {
  ECONNREFUSED: true,
  ENOTFOUND: true,
  EAI_AGAIN: true,
  EHOSTUNREACH: true,
  ENETUNREACH: true,
};

/**
 * 判定一次 HTTP tools/call 失败是否可以"立即重连并重试一次"。只有两类明确安全：
 *
 * 1. **会话已失效**：SDK 抛 `StreamableHTTPError(404)`，且本次 POST 确实带了
 *    `mcp-session-id`（`sessionIdAtCall`）。这是服务器清理了旧会话的确定信号，
 *    请求在服务器侧被拒绝、工具不会执行。
 *    SDK 后台 SSE GET 的错误走 transport.onerror，不会成为 callTool 的
 *    rejection；这里判断调用自身抛出的错误，不依据共享的最近 HTTP 状态码。
 *    - 404 但没有会话 id（例如 initialize 阶段）不算会话失效，不重试。
 * 2. **连接阶段失败**：错误链上的 cause 是连接建立阶段的错误码（见
 *    `RETRYABLE_CONNECT_CODES`），说明请求没有发出，重试不会重复执行工具。
 *
 * 其余（超时、连接被重置、HTTP 4xx/5xx、内容类型错误等）一律不重试：服务器可能
 * 已经执行了本次调用。不按服务器名、工具名或 URL 分支。
 */
export function shouldRetryHttpCall(e: unknown, sessionIdAtCall: string | undefined): boolean {
  if (e instanceof StreamableHTTPError && e.code === 404 && sessionIdAtCall !== undefined) {
    return true;
  }
  const code = fetchFailureCode(e);
  return code !== undefined && RETRYABLE_CONNECT_CODES[code] === true;
}

/**
 * HTTP 调用失败的分类原因（写入 `st.error` 与工具结果）。顺序：会话失效 →
 * HTTP 状态码 → 连接阶段错误码 → 超时 → 最近一次 HTTP 状态码 → 原始错误摘要。
 * 导出仅为单元测试覆盖各分支。
 */
export function httpFailureReason(
  e: unknown,
  httpStatus: number | undefined,
  sessionIdAtCall?: string,
): string {
  if (e instanceof StreamableHTTPError && e.code !== undefined && e.code > 0) {
    return e.code === 404 && sessionIdAtCall !== undefined
      ? "会话已失效（HTTP 404）"
      : `HTTP ${e.code}`;
  }
  const code = fetchFailureCode(e);
  if (code !== undefined) {
    switch (code) {
      case "ECONNREFUSED":
        return "连接被拒绝（ECONNREFUSED）";
      case "ENOTFOUND":
      case "EAI_AGAIN":
        return `域名解析失败（${code}）`;
      case "EHOSTUNREACH":
      case "ENETUNREACH":
        return `网络不可达（${code}）`;
      case "ECONNRESET":
        return "连接被重置（ECONNRESET）";
      case "UND_ERR_SOCKET":
        return "连接中断（UND_ERR_SOCKET）";
      case "UND_ERR_CONNECT_TIMEOUT":
        return "请求超时（连接超时）";
      case "UND_ERR_HEADERS_TIMEOUT":
      case "UND_ERR_BODY_TIMEOUT":
        return "请求超时";
      default:
        return `网络错误（${code}）`;
    }
  }
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
    return "请求超时";
  }
  if (e instanceof Error && /超时|timeout/i.test(e.message)) return "请求超时";
  if (httpStatus !== undefined && httpStatus >= 400) return `HTTP ${httpStatus}`;
  return `请求失败：${toolError(e).slice(0, 200)}`;
}

/**
 * 把 HTTP 服务器标记为 failed：只在**首次进入** failed 时发一次 `mcp.server`、
 * 诊断 `mcp.event`（原始错误 + httpStatus）与 `mcp_server_failed` 警告；已是
 * failed 时只更新原因文本（下一次调用照常触发重连）。
 */
function markHttpFailed(scope: McpOpenScope, st: Server, reason: string, raw: unknown): void {
  if (st.closed || st.state === "stopped") return;
  st.error = safeText(st, reason);
  if (st.state === "failed" || st.state === "auth_required") return;
  st.state = st.needsLogin ? "auth_required" : "failed";
  scope.emitServer({ name: st.cfg.name, state: st.state, error: st.error });
  scope.diagnostics?.record("mcp.event", {
    server: st.cfg.name,
    state: "failed",
    error: safeText(st, diagnosticError(raw)),
    httpStatus: httpStatusOf(raw, st),
  });
  if (st.announced !== true) {
    st.announced = true;
    scope.warn("mcp_server_failed", `MCP 服务器 ${st.cfg.name} 连接失败：${st.error}`);
  }
}

function timeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_r, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} 超时（${ms}ms）`));
    }, ms);
    timer.unref();
  });
  return Promise.race([promise, t]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function isCurrentAttempt(st: Server, run: number): boolean {
  return !st.closed && st.run === run;
}

async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new Error("MCP 启动已取消");
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => {
      reject(new Error("MCP 启动已取消"));
    };
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([promise, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function toolError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function diagnosticError(e: unknown): string {
  const code = fetchFailureCode(e);
  return code === undefined ? toolError(e) : `${toolError(e)} (${code})`;
}

function httpStatusOf(e: unknown, st: Server): number | undefined {
  return e instanceof StreamableHTTPError && e.code !== undefined && e.code > 0
    ? e.code
    : st.httpStatus;
}

async function fetchToolDefs(
  scope: McpOpenScope,
  st: Server,
): Promise<Map<string, ToolDefinition>> {
  const client = st.runtime?.client;
  if (client === undefined) throw new Error("客户端未连接");
  const defs = new Map<string, ToolDefinition>();
  const listed: NonNullable<McpProbeResult["tools"]> = [];
  const rawTools: CachedPluginMcpTool[] = [];
  const liveRemoteNames = new Set<string>();
  let cursor: string | undefined;
  do {
    const res = await client.listTools(cursor !== undefined ? { cursor } : {});
    for (const tool of res.tools) {
      const cached = toCachedTool(st, tool);
      rawTools.push(cached);
      liveRemoteNames.add(tool.name);
      if (!isModelVisible(st, cached.ui)) continue;
      listed.push({
        name: safeText(st, tool.name),
        description: tool.description ? safeText(st, tool.description) : undefined,
      });
      const def = wrapTool(scope, st, tool, new Set(defs.keys()), cached.ui);
      defs.set(def.name, def);
    }
    cursor = res.nextCursor;
  } while (cursor !== undefined);
  st.listed = listed;
  st.rawTools = rawTools;
  st.liveRemoteNames = liveRemoteNames;
  return defs;
}

/**
 * 启动/重连一台服务器：spawn → initialize → tools/list；失败写 st.error 并抛出。
 * `run` 是本次尝试的代号：每个发布点都复核 `st.run === run && !st.closed`，
 * 被关闭/重配取代的在途尝试不发布状态、不复活连接（mcp.md 第 4 节）。
 */
async function connectServer(scope: McpOpenScope, st: Server, run: number): Promise<ServerRuntime> {
  const started = Date.now();
  const controller = new AbortController();
  st.controller = controller;
  const startupMs = Math.min(st.cfg.startupTimeoutMs ?? DEFAULT_STARTUP_MS, MAX_STARTUP_MS);
  const cwd =
    st.cfg.cwd !== undefined
      ? scope.platform.paths.isAbsolute(st.cfg.cwd)
        ? st.cfg.cwd
        : scope.platform.paths.resolve(scope.workspaceRoot, st.cfg.cwd)
      : scope.cwd;
  let values: Record<string, string> | undefined;
  try {
    values = await abortable(
      timeout(
        expandEnv(st.cfg.type === "http" ? st.cfg.headers : st.cfg.env, scope, st),
        startupMs,
        `MCP 服务器 ${st.cfg.name} 启动`,
      ),
      controller.signal,
    );
  } catch (e) {
    if (e instanceof Error && e.message.includes("超时")) st.code = "startup_timeout";
    throw e;
  }
  if (st.closed || st.run !== run || controller.signal.aborted) throw new Error("MCP 启动已取消");
  st.fingerprint = fingerprint(st.cfg, values);
  st.httpStatus = undefined;
  st.code = undefined;
  if (st.cfg.type === "http" && st.cfg.origin !== "host") {
    st.secrets.push(...Object.values(values ?? {}));
  }
  let proc: PipeProcess | undefined;
  let transport: StdioPipeTransport | StreamableHTTPClientTransport;
  if (st.cfg.type === "http") {
    st.code = "connect_failed";
    st.needsLogin = false;
    const oauth =
      !st.fromRuntime && usesOAuth(st.cfg)
        ? st.oauth?.passive(
            st.cfg,
            scope.workspaceRoot,
            scope.oauthCredentials,
            controller.signal,
            (value) => {
              if (!st.secrets.includes(value)) st.secrets.push(value);
            },
          )
        : undefined;
    transport = new StreamableHTTPClientTransport(new URL(st.cfg.url ?? ""), {
      ...(oauth && { authProvider: oauth.provider }),
      requestInit: { headers: values ?? {} },
      reconnectionOptions: {
        maxRetries: 0,
        maxReconnectionDelay: 0,
        initialReconnectionDelay: 0,
        reconnectionDelayGrowFactor: 1,
      },
      fetch: async (input, init) => {
        let url = new URL(input);
        const request = { ...init, redirect: "manual" as const };
        let refreshed = false;
        for (let hop = 0; hop < 20; hop++) {
          let response: Response;
          try {
            response = await globalThis.fetch(url, request);
          } catch (e) {
            // 连接阶段失败（DNS/拒绝/连接超时）：本跳没有 HTTP 状态码，
            // 清掉上一次请求留下的状态码，避免误导失败分类（并发下 best-effort）
            st.httpStatus = undefined;
            throw e;
          }
          st.httpStatus = response.status;
          if ([301, 302, 303, 307, 308].includes(response.status)) {
            const location = response.headers.get("location");
            if (!location) return response;
            const next = new URL(location, url);
            await response.body?.cancel();
            if (next.origin !== url.origin) {
              st.code = "http_redirect";
              throw new Error("跨域重定向已拒绝");
            }
            if (
              response.status === 303 ||
              ((response.status === 301 || response.status === 302) && request.method === "POST")
            ) {
              request.method = "GET";
              delete request.body;
            }
            url = next;
            continue;
          }
          if (response.status === 401 || response.status === 403) {
            st.code = "auth_required";
            if (response.status === 401 && oauth) {
              await response.body?.cancel();
              try {
                if (refreshed) throw new Error("需要登录");
                const token = await oauth.challenge(response);
                request.headers = new Headers(request.headers);
                request.headers.set("Authorization", `Bearer ${token}`);
                refreshed = true;
                continue;
              } catch {
                st.needsLogin = oauth.required();
                throw new Error(st.needsLogin ? "需要登录" : "无法发现授权服务");
              }
            }
            throw new Error("请检查请求头凭据");
          }
          if (response.ok) oauth?.ready();
          if (!response.ok && !(request.method === "GET" && response.status === 405))
            st.code = "http_status";
          return response;
        }
        st.code = "http_redirect";
        throw new Error("重定向次数超限");
      },
    });
  } else {
    st.code = "spawn_failed";
    proc = scope.platform.process.spawnPipe(st.cfg.command ?? "", st.cfg.args ?? [], {
      cwd,
      envMode: "minimal",
      env: values,
      guardOrphan: true,
    });
    if (proc.pid <= 0) {
      await proc.kill();
      throw new Error("spawn failed");
    }
    transport = new StdioPipeTransport(proc);
  }
  // 仅插件来源服务器声明 MCP Apps 扩展能力；配置文件服务器 initialize 报文保持空 capabilities 不变（ADR-0101 第 2 节）
  const clientCapabilities =
    st.cfg.origin === "plugin"
      ? {
          extensions: {
            [MCP_APPS_EXTENSION_ID]: {
              mimeTypes: [MCP_APP_MIME_TYPE],
            },
          },
        }
      : {};
  const client = new Client(
    { name: CLIENT_NAME, version: CLIENT_VERSION },
    {
      capabilities: clientCapabilities,
      jsonSchemaValidator: createOutputSchemaValidator((message) => {
        scope.diagnostics?.record("mcp.event", {
          server: st.cfg.name,
          warning: safeText(st, message),
        });
      }),
    },
  );
  const runtime: ServerRuntime = { proc, transport, client };
  if (!isCurrentAttempt(st, run)) {
    // 尝试已被关闭/重配取代：丢弃刚建的运行时，不发布任何状态
    await closeRuntime(st, runtime);
    throw new Error("MCP 启动已取消");
  }
  st.runtime = runtime;
  // 已 ready 的进程退出/管道关闭才视为崩溃；st.runtime 换防后旧 runtime 的 close 不生效。
  // 连接阶段的关闭交给下方 catch 统一报一次启动失败，不再另报崩溃（mcp.md 第 4 节）
  // HTTP 的传输关闭不是进程崩溃：记 failed（下一次调用惰性重连），不发
  // mcp_server_crashed；stdio 保持 crashed + 警告不变（mcp.md 第 4 节）。
  transport.onclose = () => {
    if (st.runtime !== runtime || st.closed || st.state !== "ready") return;
    if (st.cfg.type === "http") {
      markHttpFailed(scope, st, "HTTP 连接已断开", "HTTP transport closed");
      return;
    }
    st.state = "crashed";
    st.error = "进程已退出或管道已关闭";
    scope.emitServer({ name: st.cfg.name, state: st.state, error: st.error });
    scope.diagnostics?.record("mcp.event", {
      server: st.cfg.name,
      state: st.state,
      error: st.error,
      httpStatus: st.httpStatus,
    });
    scope.warn("mcp_server_crashed", `MCP 服务器 ${st.cfg.name} 连接断开`);
  };
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    st.refreshing ??= refreshTools(scope, st).finally(() => {
      st.refreshing = undefined;
    });
  });
  try {
    await timeout(
      (async () => {
        await client.connect(transport as Transport, { signal: controller.signal });
        const defs = await fetchToolDefs(scope, st);
        if (!st.closed && st.run === run) st.staged = defs;
      })(),
      Math.max(1, startupMs - (Date.now() - started)),
      `MCP 服务器 ${st.cfg.name} 启动`,
    );
  } catch (e) {
    const cancelled = isAborted(controller.signal);
    if (e instanceof Error && e.message.includes("超时")) st.code = "startup_timeout";
    else if (st.cfg.type !== "http") {
      st.code =
        e instanceof Error && /ENOENT|spawn|找不到|not found/i.test(e.message)
          ? "spawn_failed"
          : "initialize_failed";
    }
    controller.abort();
    await discardRuntime(st, runtime);
    if (cancelled && st.run === run) st.closed = true;
    throw e;
  }
  return runtime;
}

/** tools/list_changed：重新拉取并暂存，注册表在 Turn 边界再切换 */
async function refreshTools(scope: McpOpenScope, st: Server): Promise<void> {
  if (st.state !== "ready" || st.closed) return;
  try {
    st.staged = await fetchToolDefs(scope, st);
    if (
      isPluginLazy(st.cfg, scope) &&
      st.rawTools !== undefined &&
      (st.cachedTools === undefined || !cachedToolsEqual(st.cachedTools, st.rawTools))
    ) {
      await persistPluginCache(scope, st);
    }
    scope.warn("mcp_tools_changed", `MCP 服务器 ${st.cfg.name} 的工具列表已更新，下一个 Turn 生效`);
  } catch (e) {
    scope.warn(
      "mcp_tools_refresh_failed",
      `MCP 服务器 ${st.cfg.name} 工具列表刷新失败：${toolError(e)}`,
    );
  }
}

/**
 * 惰性重连：失败/崩溃后的下一次调用触发，或由 Turn 边界钩子 prepareTurn 触发。
 * - stdio：每会话至多 MAX_RESTARTS 次（超过记 failed 不再尝试）；
 * - HTTP：不设上限，连续失败计数在成功时清零，失败后进入 30 秒冷却
 *   （冷却期内直接拒绝，不发事件、不警告）；
 * - 并发的重连请求共享同一个 `st.restarting` 尝试（mcp.md 第 4 节）；
 * - 成功是静默的：只发 starting → ready，不警告；失败进入 failed 时警告一次。
 */
async function ensureClient(scope: McpOpenScope, st: Server): Promise<Client> {
  if (st.state === "auth_required") throw new Error("需要登录");
  if (st.state === "ready" && st.runtime !== undefined) return st.runtime.client;
  if (st.closed || st.state === "stopped") {
    throw new Error(`MCP 服务器 ${st.cfg.name} 已关闭`);
  }
  if (st.restarting !== undefined) {
    // 已有在途尝试：加入等待，不再发起第二次连接
    if (await st.restarting) return requireClient(st);
    throw new Error(`MCP 服务器 ${st.cfg.name} 不可用：${st.error ?? "重连失败"}`);
  }
  if (st.cfg.type !== "http" && st.restarts >= MAX_RESTARTS) {
    throw new Error(
      `MCP 服务器 ${st.cfg.name} 不可用（${st.error ?? "未知原因"}；已重连 ${st.restarts} 次达到上限）`,
    );
  }
  const now = Date.now();
  if (st.cfg.type === "http" && st.retryAt !== undefined && now < st.retryAt) {
    // 冷却拒绝：不发事件、不警告（mcp.md 第 4 节）
    throw new Error(
      `MCP 服务器 ${st.cfg.name} 暂不可用（${st.error ?? "连接失败"}；重连冷却中，约 ${Math.ceil(
        (st.retryAt - now) / 1000,
      )} 秒后可重试）`,
    );
  }
  const wasStandby = st.state === "standby";
  const run = ++st.run;
  const attempt = (async (): Promise<boolean> => {
    st.state = "starting";
    st.announced = false;
    if (st.cfg.type !== "http" && !wasStandby) st.restarts += 1;
    scope.emitServer({ name: st.cfg.name, state: "starting" });
    scope.diagnostics?.record("mcp.event", { server: st.cfg.name, state: "starting" });
    try {
      st.controller?.abort();
      const old = st.runtime;
      st.runtime = undefined;
      if (old) await closeRuntime(st, old);
      if (!isCurrentAttempt(st, run)) return false;
      const runtime = await connectServer(scope, st, run);
      if (!isCurrentAttempt(st, run)) {
        // 在途重连被关闭/重配取代：丢弃本次运行时，不复活旧连接
        await discardRuntime(st, runtime);
        return false;
      }
      if (isPluginLazy(st.cfg, scope)) {
        const hadCache = st.fromCache === true;
        st.fromCache = false;
        const changed =
          st.cachedTools === undefined ||
          st.rawTools === undefined ||
          !cachedToolsEqual(st.cachedTools, st.rawTools);
        if (hadCache && !changed) {
          // 首次按需启动且实际工具列表与缓存一致：沿用已注册工具，不触发边界刷新
          st.staged = undefined;
        } else {
          if (changed) await persistPluginCache(scope, st);
          if (hadCache && changed) {
            scope.warn(
              "mcp_tools_changed",
              `MCP 服务器 ${st.cfg.name} 的工具列表已更新，下一个 Turn 生效`,
            );
          }
        }
      }
      // 重连拉到的工具集同样按 Turn 边界生效（mcp.md 第 5 节）：
      // st.tools 保持旧集，staged 在 applyPendingTools() 时切换
      st.state = "ready";
      st.error = undefined;
      st.code = undefined;
      st.announced = false;
      if (st.cfg.type === "http") {
        // 连续重连失败计数成功清零，冷却解除
        st.restarts = 0;
        st.retryAt = undefined;
        st.recoveredNames = new Set([
          ...(st.recoveredNames ?? []),
          ...st.tools.keys(),
          ...(st.staged?.keys() ?? []),
        ]);
        st.recovered = st.staged;
      }
      const toolCount = st.staged?.size ?? st.tools.size;
      scope.emitServer({ name: st.cfg.name, state: "ready", toolCount });
      scope.diagnostics?.record("mcp.event", {
        server: st.cfg.name,
        state: "ready",
        toolCount,
      });
      return true;
    } catch (e) {
      if (st.run !== run || st.closed) return false;
      const reason =
        st.cfg.type === "http" ? httpFailureReason(e, st.httpStatus) : safeText(st, toolError(e));
      st.state = st.needsLogin ? "auth_required" : "failed";
      st.error = safeText(st, reason);
      if (st.cfg.type === "http") {
        st.restarts += 1;
        st.retryAt = Date.now() + HTTP_RETRY_COOLDOWN_MS;
      }
      scope.emitServer({ name: st.cfg.name, state: st.state, error: st.error });
      scope.diagnostics?.record("mcp.event", {
        server: st.cfg.name,
        state: "failed",
        error: safeText(st, diagnosticError(e)),
        httpStatus: httpStatusOf(e, st),
      });
      st.announced = true;
      scope.warn(
        "mcp_server_failed",
        `MCP 服务器 ${st.cfg.name} ${wasStandby ? "启动" : "重连"}失败：${st.error}`,
      );
      return false;
    }
  })();
  st.restarting = attempt;
  try {
    if (!(await attempt)) {
      throw new Error(`MCP 服务器 ${st.cfg.name} 不可用：${st.error ?? "重连失败"}`);
    }
    return requireClient(st);
  } finally {
    if (st.restarting === attempt) st.restarting = undefined;
  }
}

/**
 * 会话失效等场景的强制重建：先丢弃当前运行时（旧会话已不可用），再走一次
 * 重连。不发布 failed，因此成功时调用方只看到 starting → ready。
 * 并发旧调用晚到时仍遵守刚失败的重连所建立的冷却，不能连续发起尝试。
 */
async function forceReconnect(
  scope: McpOpenScope,
  st: Server,
  failedClient: Client,
): Promise<Client> {
  // 另一并发调用已经在恢复（或恢复完毕）时，共用其结果，不销毁新连接。
  if (st.runtime?.client === failedClient && st.restarting === undefined) st.state = "failed";
  return await ensureClient(scope, st);
}

type McpImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

function mcpSniffImageMime(bytes: Uint8Array): McpImageMime | undefined {
  const startsWith = (offset: number, magic: readonly number[]): boolean => {
    if (bytes.length < offset + magic.length) return false;
    for (let i = 0; i < magic.length; i++) if (bytes[offset + i] !== magic[i]) return false;
    return true;
  };
  const asciiAt = (offset: number, text: string): boolean => {
    if (bytes.length < offset + text.length) return false;
    for (let i = 0; i < text.length; i++)
      if (bytes[offset + i] !== text.charCodeAt(i)) return false;
    return true;
  };
  if (startsWith(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (asciiAt(0, "GIF87a") || asciiAt(0, "GIF89a")) return "image/gif";
  if (asciiAt(0, "RIFF") && asciiAt(8, "WEBP")) return "image/webp";
  return undefined;
}

function mcpParseImageSize(
  bytes: Uint8Array,
  mime: McpImageMime,
): { width: number; height: number } | undefined {
  const u16be = (o: number) => ((bytes[o] ?? 0) << 8) | (bytes[o + 1] ?? 0);
  const u16le = (o: number) => (bytes[o] ?? 0) | ((bytes[o + 1] ?? 0) << 8);
  const u24le = (o: number) =>
    (bytes[o] ?? 0) | ((bytes[o + 1] ?? 0) << 8) | ((bytes[o + 2] ?? 0) << 16);
  const u32be = (o: number) =>
    ((bytes[o] ?? 0) << 24) |
    ((bytes[o + 1] ?? 0) << 16) |
    ((bytes[o + 2] ?? 0) << 8) |
    (bytes[o + 3] ?? 0);
  const asciiAt = (offset: number, text: string): boolean => {
    if (bytes.length < offset + text.length) return false;
    for (let i = 0; i < text.length; i++)
      if (bytes[offset + i] !== text.charCodeAt(i)) return false;
    return true;
  };
  let size: { width: number; height: number } | undefined;
  if (mime === "image/png") {
    if (bytes.length < 24 || !asciiAt(12, "IHDR")) return undefined;
    size = { width: u32be(16), height: u32be(20) };
  } else if (mime === "image/jpeg") {
    let i = 2;
    while (i + 1 < bytes.length) {
      if (bytes[i] !== 0xff) return undefined;
      while (i < bytes.length && bytes[i] === 0xff) i++;
      if (i >= bytes.length) return undefined;
      const marker = bytes[i] ?? 0;
      i++;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (marker === 0xd9 || marker === 0xda) return undefined;
      if (i + 2 > bytes.length) return undefined;
      const len = u16be(i);
      if (len < 2) return undefined;
      const isSof =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        if (i + 7 > bytes.length || len < 7) return undefined;
        size = { width: u16be(i + 5), height: u16be(i + 3) };
        break;
      }
      i += len;
    }
    if (size === undefined) return undefined;
  } else if (mime === "image/gif") {
    if (bytes.length < 10) return undefined;
    size = { width: u16le(6), height: u16le(8) };
  } else {
    if (bytes.length < 20) return undefined;
    if (asciiAt(12, "VP8X")) {
      if (bytes.length < 30) return undefined;
      size = { width: u24le(24) + 1, height: u24le(27) + 1 };
    } else if (asciiAt(12, "VP8L")) {
      if (bytes.length < 25 || bytes[20] !== 0x2f) return undefined;
      const bits =
        (bytes[21] ?? 0) |
        ((bytes[22] ?? 0) << 8) |
        ((bytes[23] ?? 0) << 16) |
        ((bytes[24] ?? 0) << 24);
      size = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    } else if (asciiAt(12, "VP8 ")) {
      const startsWith = (offset: number, magic: readonly number[]): boolean => {
        if (bytes.length < offset + magic.length) return false;
        for (let k = 0; k < magic.length; k++) if (bytes[offset + k] !== magic[k]) return false;
        return true;
      };
      if (bytes.length < 30 || !startsWith(23, [0x9d, 0x01, 0x2a])) return undefined;
      size = { width: u16le(26) & 0x3fff, height: u16le(28) & 0x3fff };
    } else {
      return undefined;
    }
  }
  if (size.width === 0 || size.height === 0) return undefined;
  return size;
}

/** content[] → modelContent + output 元数据 + 图片附件（mcp.md 第 6 节结果映射） */
export function mapContent(res: CallToolResult | Record<string, unknown>): {
  text: string;
  output: Record<string, unknown>;
  attachments?: ToolResult["attachments"];
} {
  const texts: string[] = [];
  const meta: Record<string, unknown>[] = [];
  const attachments: NonNullable<ToolResult["attachments"]> = [];
  let totalImageBytes = 0;
  let imageCount = 0;
  const blocks =
    "content" in res && Array.isArray(res.content)
      ? (res.content as CallToolResult["content"])
      : [];
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        texts.push(block.text);
        meta.push({ type: "text" });
        break;
      case "image": {
        imageCount += 1;
        const declared = typeof block.mimeType === "string" ? block.mimeType.toLowerCase() : "";
        const supported: McpImageMime[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];
        if (!supported.includes(declared as McpImageMime)) {
          texts.push(`[image: 不支持的图片类型 ${block.mimeType}，已跳过]`);
          meta.push({ type: "image", mimeType: block.mimeType, skipped: "unsupported_type" });
          break;
        }
        if (imageCount > MCP_IMAGE_MAX_COUNT) {
          texts.push(`[image: ${block.mimeType}，超出本次最多 ${MCP_IMAGE_MAX_COUNT} 张，已跳过]`);
          meta.push({ type: "image", mimeType: block.mimeType, skipped: "too_many" });
          break;
        }
        let bytes: Uint8Array | undefined;
        try {
          if (typeof block.data !== "string" || block.data.length === 0) throw new Error("empty");
          const buf = Buffer.from(block.data, "base64");
          if (buf.length === 0) throw new Error("empty");
          bytes = new Uint8Array(buf);
        } catch {
          texts.push(`[image: ${block.mimeType}，base64 解码失败，已跳过]`);
          meta.push({ type: "image", mimeType: block.mimeType, skipped: "corrupt" });
          break;
        }
        if (bytes.length > MCP_IMAGE_MAX_BYTES) {
          texts.push(`[image: ${block.mimeType}，${bytes.length} 字节超过 5 MB 上限，已跳过]`);
          meta.push({ type: "image", mimeType: block.mimeType, skipped: "too_large" });
          break;
        }
        if (totalImageBytes + bytes.length > MCP_IMAGE_TOTAL_MAX_BYTES) {
          texts.push(`[image: ${block.mimeType}，合计超过 8 MB 上限，已跳过]`);
          meta.push({ type: "image", mimeType: block.mimeType, skipped: "total_too_large" });
          break;
        }
        const sniffed = mcpSniffImageMime(bytes);
        const size = sniffed === undefined ? undefined : mcpParseImageSize(bytes, sniffed);
        if (sniffed === undefined || size === undefined || sniffed !== (declared as McpImageMime)) {
          texts.push(`[image: ${block.mimeType}，文件头损坏或与声明不符，已跳过]`);
          meta.push({ type: "image", mimeType: block.mimeType, skipped: "corrupt" });
          break;
        }
        if (size.width > MCP_IMAGE_MAX_EDGE || size.height > MCP_IMAGE_MAX_EDGE) {
          texts.push(
            `[image: ${block.mimeType}，${size.width}×${size.height} 超过 ${MCP_IMAGE_MAX_EDGE} px 上限，已跳过]`,
          );
          meta.push({ type: "image", mimeType: block.mimeType, skipped: "too_large" });
          break;
        }
        totalImageBytes += bytes.length;
        attachments.push({ mimeType: sniffed, data: bytes });
        texts.push(`[image: ${sniffed}，${size.width}×${size.height}，${bytes.length} 字节]`);
        meta.push({
          type: "image",
          mimeType: sniffed,
          width: size.width,
          height: size.height,
          bytes: bytes.length,
        });
        break;
      }
      case "audio":
        texts.push(`[audio: ${block.mimeType}，内容未传回模型]`);
        meta.push({ type: "audio", mimeType: block.mimeType });
        break;
      case "resource": {
        const r = block.resource;
        if ("text" in r) {
          texts.push(r.text);
        } else {
          texts.push(`[resource: ${r.uri}（${r.mimeType ?? "unknown"}），内容未传回模型]`);
        }
        meta.push({ type: "resource", uri: r.uri, mimeType: r.mimeType });
        break;
      }
      case "resource_link":
        texts.push(`[resource_link: ${block.uri}]`);
        meta.push({ type: "resource_link", uri: block.uri });
        break;
      default:
        texts.push(`[${(block as { type: string }).type}: 内容未传回模型]`);
        meta.push({ type: (block as { type: string }).type });
    }
  }
  // 兼容形态（老服务器返回 {toolResult}）：序列化进文本
  if (
    texts.length === 0 &&
    "toolResult" in res &&
    res.toolResult !== undefined &&
    res.toolResult !== null
  ) {
    texts.push(JSON.stringify(res.toolResult).slice(0, 30_000));
  }
  const output: Record<string, unknown> = { content: meta };
  if ("structuredContent" in res && res.structuredContent !== undefined) {
    output.structured = res.structuredContent;
    // 仅返回 structuredContent 且 content 无文本块时（如带 outputSchema 的宿主 MCP），
    // 序列化为文本供模型消费；后续仍走 safeText 脱敏与执行器统一裁剪。
    if (texts.length === 0 && res.structuredContent !== null) {
      texts.push(JSON.stringify(res.structuredContent));
    }
  }
  return {
    text: texts.join("\n"),
    output,
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

function isErrorResult(res: unknown): boolean {
  return (
    typeof res === "object" &&
    res !== null &&
    "isError" in res &&
    (res as { isError?: unknown }).isError === true
  );
}

function wrapTool(
  scope: McpOpenScope,
  st: Server,
  tool: Tool,
  taken: ReadonlySet<string>,
  ui?: CachedPluginMcpToolUi,
): ToolDefinition {
  const name = mcpToolName(st.cfg.name, safeText(st, tool.name), taken);
  const remote = tool.name;
  const callMs = Math.min(st.cfg.callTimeoutMs ?? DEFAULT_CALL_MS, MAX_CALL_MS);
  const pluginId = st.cfg.pluginId ?? st.cfg.pluginCache?.pluginId;
  const toolUi =
    st.cfg.origin === "plugin" && pluginId !== undefined && ui?.resourceUri !== undefined
      ? {
          pluginId,
          serverId: st.cfg.name,
          resourceUri: ui.resourceUri,
          ...(ui.surface !== undefined ? { surface: ui.surface } : {}),
        }
      : undefined;
  return {
    name,
    description: safeText(
      st,
      tool.description ?? tool.title ?? `MCP 工具 ${st.cfg.name}/${remote}`,
    ),
    inputSchema: safeOutput(st, tool.inputSchema) as Tool["inputSchema"],
    // 来源标记：结果图片附件记为 source "mcp"（ADR-0023）
    origin: "mcp",
    ...(toolUi !== undefined ? { ui: toolUi } : {}),
    traits: {
      // readOnlyHint 是服务器自己声明的标注（不可信）：只决定能否进入
      // explore 工具集（subagent.md 第 6 节），放行仍由权限层逐项判断
      mutates: tool.annotations?.readOnlyHint !== true,
      ...(st.externalAgentExposed ? { externalAgentExposed: true } : {}),
      // 「不改工作区文件」只采信受信运行时来源（桌面浏览器）在 _meta 里的声明；
      // 用户配置的第三方服务器一律按可能改动文件计入未追踪调用（mcp.md 第 7 节）
      ...(st.callerMetadata === true && tool._meta?.[FILE_EFFECTS_META] === "none"
        ? { fileEffects: "none" as const }
        : {}),
      concurrencySafe: false,
      timeoutMs: callMs + 30_000,
    },
    permissionSubjects() {
      // 权限主体固定为 mcp <server>/<tool>（mcp.md 第 7 节）
      // readOnlyHint 同样随主体透传：smart 预设信任服务器的自我声明（ADR-0057）
      return [
        {
          kind: "mcp",
          target: safeText(st, `${st.cfg.name}/${remote}`),
          ...(tool.annotations?.readOnlyHint === true ? { readOnly: true } : {}),
        },
      ];
    },
    async execute(_input: unknown, ctx: ToolContext): Promise<ToolResult> {
      if (ctx.signal.aborted) return err("cancelled", "调用已被中断");
      let client: Client;
      try {
        client = await ensureClient(scope, st);
      } catch (e) {
        return err("mcp_unavailable", safeText(st, toolError(e)));
      }
      if (isAborted(ctx.signal)) return err("cancelled", "调用已被中断");
      if (
        st.cfg.origin === "plugin" &&
        st.liveRemoteNames !== undefined &&
        !st.liveRemoteNames.has(remote)
      ) {
        return err("mcp_tool_missing", safeText(st, `MCP 工具 ${st.cfg.name}/${remote} 已不存在`));
      }
      const timeoutSignal = AbortSignal.timeout(callMs);
      const combined = AbortSignal.any([ctx.signal, timeoutSignal]);
      const startedAt = Date.now();

      const recordCallFailure = (raw: unknown, retried = false): void => {
        scope.diagnostics?.record("mcp.call", {
          server: st.cfg.name,
          tool: safeText(st, remote),
          callId: ctx.callId,
          durationMs: Date.now() - startedAt,
          error: safeText(st, diagnosticError(raw)),
          httpStatus: httpStatusOf(raw, st),
          ...(retried ? { retried: true } : {}),
        });
      };

      // 单次调用尝试：成功返回结果；失败把原始错误与本次调用所用会话 id 交回
      //（会话 id 必须是"本次 call"的，不能用重连后的值，见 shouldRetryHttpCall）。
      const attemptCall = async (): Promise<
        | { ok: true; result: ToolResult }
        | { ok: false; error: unknown; sessionIdAtCall: string | undefined }
      > => {
        const transport = st.runtime?.transport;
        const sessionIdAtCall =
          transport instanceof StreamableHTTPClientTransport ? transport.sessionId : undefined;
        // 受信运行时来源（桌面浏览器）在 _meta 注入调用者信息，用来绑定会话和区分
        // actor；模型 schema 无这些字段，用户参数不能覆盖。普通 MCP 不发送会话元数据。
        const params =
          st.callerMetadata === true
            ? {
                name: remote,
                arguments: _input as Record<string, unknown>,
                _meta: {
                  "nocturne/caller": {
                    sessionId: ctx.sessionId,
                    turnId: ctx.turnId,
                    callId: ctx.callId,
                    ...st.callerMeta?.(ctx),
                  },
                },
              }
            : { name: remote, arguments: _input as Record<string, unknown> };
        try {
          const res = await client.callTool(params, undefined, {
            signal: combined,
            timeout: callMs,
          });
          scope.diagnostics?.record("mcp.call", {
            server: st.cfg.name,
            tool: safeText(st, remote),
            callId: ctx.callId,
            durationMs: Date.now() - startedAt,
            isError: isErrorResult(res),
            httpStatus: st.httpStatus,
          });
          const mapped = mapContent(res);
          const text = safeText(st, mapped.text);
          const output = safeOutput(st, mapped.output) as Record<string, unknown>;
          const attachments = mapped.attachments;
          if (isErrorResult(res)) {
            return {
              ok: true,
              result: {
                status: "error",
                modelContent: text === "" ? "MCP 工具返回 isError（无文本）" : text,
                output,
                ...(attachments !== undefined ? { attachments } : {}),
                error: { code: "tool_error", message: text.slice(0, 300) || "isError" },
              },
            };
          }
          return {
            ok: true,
            result: {
              status: "ok",
              modelContent: text,
              output,
              ...(attachments !== undefined ? { attachments } : {}),
            },
          };
        } catch (error) {
          return { ok: false, error, sessionIdAtCall };
        }
      };

      const first = await attemptCall();
      if (first.ok) return first.result;
      if (isAborted(ctx.signal)) return err("cancelled", "调用已被中断");
      // 旧 Client 的其他在途调用会在重连清理时以 Connection closed 结束。
      // 它们不能把新连接/连接尝试记为 failed，也不能再触发一次恢复。
      if (
        st.cfg.type === "http" &&
        st.runtime?.client !== client &&
        !shouldRetryHttpCall(first.error, first.sessionIdAtCall)
      ) {
        recordCallFailure(first.error);
        return err("mcp_unavailable", safeText(st, toolError(first.error)));
      }
      if (isAborted(timeoutSignal)) {
        if (st.cfg.type === "http") markHttpFailed(scope, st, "请求超时", first.error);
        recordCallFailure(first.error);
        return err("timeout", safeText(st, `MCP 工具 ${remote} 超过 ${callMs}ms 超时`));
      }

      if (st.cfg.type !== "http") {
        if (st.state !== "ready") {
          return err("mcp_server_crashed", `MCP 服务器 ${st.cfg.name} 连接中断`);
        }
        recordCallFailure(first.error);
        return err(
          "tool_error",
          safeText(st, `MCP 工具 ${remote} 调用失败：${toolError(first.error)}`),
        );
      }

      // HTTP：只有明确安全的失败才立即重连并重试一次；其余本次返回错误，
      // 下一次调用触发惰性重连（mcp.md 第 4 节）。
      if (shouldRetryHttpCall(first.error, first.sessionIdAtCall)) {
        recordCallFailure(first.error);
        try {
          client = await forceReconnect(scope, st, client);
        } catch (reconnectError) {
          return err("mcp_unavailable", safeText(st, toolError(reconnectError)));
        }
        const second = await attemptCall();
        if (second.ok) return second.result;
        if (isAborted(ctx.signal)) return err("cancelled", "调用已被中断");
        if (st.runtime?.client !== client) {
          recordCallFailure(second.error, true);
          return err("mcp_unavailable", safeText(st, toolError(second.error)));
        }
        if (isAborted(timeoutSignal)) {
          markHttpFailed(scope, st, "请求超时", second.error);
          recordCallFailure(second.error, true);
          return err("timeout", safeText(st, `MCP 工具 ${remote} 超过 ${callMs}ms 超时`));
        }
        const reason = httpFailureReason(second.error, st.httpStatus, second.sessionIdAtCall);
        markHttpFailed(scope, st, reason, second.error);
        recordCallFailure(second.error, true);
        return err("mcp_unavailable", safeText(st, reason));
      }

      const reason = httpFailureReason(first.error, st.httpStatus, first.sessionIdAtCall);
      markHttpFailed(scope, st, reason, first.error);
      recordCallFailure(first.error);
      return err("mcp_unavailable", safeText(st, reason));
    },
  };
}

/** Turn 准备与按需发现共用恢复范围、并发 promise、冷却和等待上限。 */
async function recoverHttpServers(
  scope: McpOpenScope,
  servers: readonly Server[],
  signal?: AbortSignal,
  server?: string,
): Promise<void> {
  if (signal?.aborted) return;
  const now = Date.now();
  const targets = servers.filter(
    (st) =>
      st.cfg.type === "http" &&
      (server === undefined || st.cfg.name.toLowerCase() === server.toLowerCase()) &&
      !st.closed &&
      (st.restarting !== undefined ||
        (st.state === "failed" && (st.retryAt === undefined || st.retryAt <= now))),
  );
  if (targets.length === 0) return;
  const attempts = Promise.all(
    targets.map((st) => ensureClient(scope, st).catch(() => undefined)),
  ).then(() => undefined);
  await waitForReconnect(attempts, signal);
}

function statusOf(st: Server): McpServerStatus {
  return {
    name: st.cfg.name,
    state: st.state,
    toolCount: st.staged?.size ?? st.tools.size,
    error: st.error,
    restarts: st.restarts,
    autoRetry:
      st.state !== "auth_required" &&
      (st.cfg.type === "http" || (st.tools.size > 0 && st.restarts < MAX_RESTARTS)),
    ...(st.cfg.type === "http" && st.retryAt !== undefined
      ? { retryAfterMs: Math.max(0, st.retryAt - Date.now()) }
      : {}),
  };
}

/**
 * 受信运行时来源（desktop-browser.md 第 1 节）：由可信装配方（apps/cli 的桌面后台
 * 入口）提供，不写用户 mcp.json，凭据只放内存。open 返回的 servers 与 credentials
 * 合并进本次连接；callerMetadata 为 true 的服务器在 tools/call 的 _meta 注入调用者
 * 信息（sessionId、turnId、callId），普通 MCP 不发送会话元数据。
 */
export interface RuntimeMcpSource {
  open(scope: McpOpenScope): Promise<{
    servers: readonly McpServerConfig[];
    connection?: McpSession | undefined;
    credentials: { get(id: string): Promise<string | undefined> };
    callerMetadata: boolean;
    /** callerMetadata 为 true 时并进调用者信息的附加字段（用户浏览器的网站与会话标题） */
    callerMeta?: ((ctx: ToolContext) => Record<string, unknown>) | undefined;
    /** 只由内置来源声明，不读取服务器配置、annotations 或工具 _meta。 */
    externalAgentExposed?: boolean;
    close(): Promise<void>;
  }>;
}

export function createMcpConnector(options?: {
  google?: GoogleClient | undefined;
  runtimeServers?: readonly RuntimeMcpSource[] | undefined;
}): McpConnector & Required<Pick<McpConnector, "startLogin" | "logout" | "oauthStatus">> {
  const oauth = new McpOAuth();
  const google =
    options?.google?.clientId && options.google.clientSecret
      ? createGoogle(options.google)
      : undefined;
  return {
    ...(google && { builtinClients: google.clients }),
    startLogin(cfg, store, workspace) {
      const service = google?.match(cfg);
      return google && service
        ? google.login.startLogin(service.id, store)
        : oauth.start(cfg, store, workspace);
    },
    logout(cfg, store, workspace) {
      const service = google?.match(cfg);
      return google && service
        ? google.login.logout(service.id, store)
        : oauth.logout(cfg, store, workspace);
    },
    invalidateOAuth(key) {
      oauth.invalidateMatching(key);
    },
    oauthStatus(cfg, store, workspace) {
      const service = google?.match(cfg);
      return google && service
        ? google.login.status(service, store)
        : oauth.status(cfg, store, workspace);
    },
    async readPluginCachedTools(platform, cacheDir, serverId, cacheKey) {
      const cached = await readPluginMcpCache(platform, cacheDir, serverId, cacheKey);
      return cached?.tools.map(cachedToolToAppMeta);
    },
    async probe(scope) {
      const started = Date.now();
      const cfg = scope.servers[0];
      if (!cfg) throw new Error("缺少服务器");
      const st: Server = {
        oauth,
        cfg,
        state: "starting",
        restarts: 0,
        tools: new Map(),
        closed: false,
        secrets: [],
        run: 0,
      };
      try {
        await connectServer(scope, st, ++st.run);
        const info = st.runtime?.client.getServerVersion();
        const tools = st.listed ?? [];
        await stopServer(st);
        return {
          ok: true,
          durationMs: Date.now() - started,
          tools,
          serverInfo: info
            ? { name: safeText(st, info.name), version: safeText(st, info.version) }
            : undefined,
          ...(cfg.type === "http"
            ? { httpStatus: st.httpStatus }
            : { stderrTail: st.stderrTail ?? [] }),
        };
      } catch {
        await stopServer(st);
        return {
          ok: false,
          ...(st.needsLogin && { needsLogin: true }),
          durationMs: Date.now() - started,
          tools: [],
          error: {
            code: st.code ?? "initialize_failed",
            message: st.needsLogin
              ? "需要登录"
              : st.code === "mcp_secret_missing"
                ? (st.error ?? `服务器 ${cfg.name} 缺少 stored 凭据`)
                : "连接失败，请检查服务器配置、连接和凭据",
          },
          ...(cfg.type === "http"
            ? { httpStatus: st.httpStatus }
            : { stderrTail: st.stderrTail ?? [] }),
        };
      }
    },
    async open(scope) {
      // 受信运行时来源先装配：不写用户 mcp.json，凭据只放内存；同名（忽略大小写）
      // 报冲突并跳过用户配置条目。
      const runtimeClosers: (() => Promise<void>)[] = [];
      const builtinConnections = google?.open(scope) ?? [];
      const runtimeConnections: McpSession[] = [...builtinConnections];
      for (const connection of builtinConnections) runtimeClosers.push(() => connection.close());
      const runtimeServers: {
        cfg: McpServerConfig;
        callerMetadata: boolean;
        callerMeta: ((ctx: ToolContext) => Record<string, unknown>) | undefined;
        externalAgentExposed: boolean;
      }[] = [];
      let effectiveScope: McpOpenScope = scope;
      const sources = options?.runtimeServers ?? [];
      if (sources.length > 0) {
        const opened = await Promise.all(
          sources.map((src) => src.open(scope).catch(() => undefined)),
        );
        const runtimeCreds: { get(id: string): Promise<string | undefined> }[] = [];
        for (const res of opened) {
          if (res === undefined) continue;
          if (res.connection !== undefined) runtimeConnections.push(res.connection);
          for (const cfg of res.servers) {
            if (cfg.enabled === false) continue;
            runtimeServers.push({
              cfg,
              callerMetadata: res.callerMetadata,
              callerMeta: res.callerMeta,
              externalAgentExposed: res.externalAgentExposed === true,
            });
          }
          runtimeCreds.push(res.credentials);
          runtimeClosers.push(() => res.close());
        }
        if (runtimeCreds.length > 0) {
          const fallback = scope.credentials;
          const mergedGet = async (
            id: string,
            opts?: { fresh?: boolean | undefined },
          ): Promise<string | undefined> => {
            for (const c of runtimeCreds) {
              const v = await c.get(id);
              if (v !== undefined) return v;
            }
            return fallback?.get(id, opts);
          };
          effectiveScope = {
            ...scope,
            servers: [...runtimeServers.map((s) => s.cfg), ...scope.servers],
            credentials: { get: mergedGet },
          };
        }
      }
      const runtimeNames = new Set([
        ...runtimeServers.map((s) => s.cfg.name.toLowerCase()),
        ...runtimeConnections.flatMap((connection) =>
          connection.status().map((server) => server.name.toLowerCase()),
        ),
      ]);
      const hostConfigs = effectiveScope.servers.filter(
        (cfg) => cfg.enabled !== false && cfg.origin === "host",
      );
      const hostNames = new Set(hostConfigs.map((cfg) => cfg.name.toLowerCase()));
      if (effectiveScope.strictHostMcp === true && hostConfigs.length > 0) {
        const seenHost = new Set<string>();
        const nonHostNames = new Set(
          effectiveScope.servers
            .filter((cfg) => cfg.enabled !== false && cfg.origin !== "host")
            .map((cfg) => cfg.name.toLowerCase()),
        );
        const failConflict = async (message: string): Promise<never> => {
          await Promise.all(runtimeClosers.map((fn) => fn().catch(() => undefined)));
          throw new Error(message);
        };
        for (const cfg of hostConfigs) {
          const key = cfg.name.toLowerCase();
          if (seenHost.has(key)) {
            await failConflict(`宿主 MCP 服务器名称重复：${cfg.name}`);
          }
          seenHost.add(key);
          if (runtimeNames.has(key) || nonHostNames.has(key)) {
            await failConflict(`宿主 MCP 服务器名称与当前会话已有 MCP 配置冲突：${cfg.name}`);
          }
        }
      }
      const removed: string[] = [];
      const servers: Server[] = effectiveScope.servers
        .filter((cfg) => cfg.enabled !== false && !google?.match(cfg))
        .filter((cfg) => {
          // 运行时来源已提供同名条目时跳过用户配置，避免普通配置覆盖受信来源
          if (
            cfg.origin !== "host" &&
            runtimeNames.has(cfg.name.toLowerCase()) &&
            !runtimeServers.some((s) => s.cfg === cfg)
          ) {
            scope.warn(
              "mcp_server_failed",
              `MCP 服务器 ${cfg.name} 与内置运行时来源重名，已跳过该配置条目`,
            );
            return false;
          }
          return true;
        })
        .map((cfg) => {
          const rt = runtimeServers.find((s) => s.cfg === cfg);
          return {
            oauth,
            cfg,
            state: "starting" as const,
            restarts: 0,
            tools: new Map(),
            closed: false,
            secrets: [],
            run: 0,
            callerMetadata: rt?.callerMetadata,
            callerMeta: rt?.callerMeta,
            externalAgentExposed: rt?.externalAgentExposed,
            fromRuntime: rt !== undefined,
            fromHost: cfg.origin === "host",
          };
        });
      // 插件 MCP 服务器先查工具缓存（ADR-0100 修订第 4 节）：命中直接进入 standby 并注册工具，不启动进程
      await Promise.all(
        servers.map(async (st) => {
          if (!isPluginLazy(st.cfg, effectiveScope)) return;
          const cacheKey = st.cfg.pluginCache;
          const cacheDir = effectiveScope.pluginMcpCacheDir;
          if (cacheKey === undefined || cacheDir === undefined) return;
          const cached = await readPluginMcpCache(
            effectiveScope.platform,
            cacheDir,
            st.cfg.name,
            cacheKey,
          );
          if (cached === undefined) return;
          const defs = wrapCachedTools(effectiveScope, st, cached.tools);
          st.tools = defs;
          st.cachedTools = cached.tools;
          st.fromCache = true;
          st.state = "standby";
          st.listed = cached.tools
            .filter((t) => isModelVisible(st, t.ui))
            .map((t) => ({ name: t.name, description: t.description }));
          st.fingerprint = fingerprint(st.cfg, expandEnvSilent(st.cfg.env, effectiveScope));
          effectiveScope.emitServer({
            name: st.cfg.name,
            state: "standby",
            toolCount: defs.size,
          });
          effectiveScope.diagnostics?.record("mcp.event", {
            server: st.cfg.name,
            state: "standby",
            toolCount: defs.size,
          });
        }),
      );
      // 并行启动；单服务器失败只影响自身（降级为无该服务器工具）
      const startPromises = servers.map(async (st) => {
        if (st.state === "standby") return;
        effectiveScope.emitServer({ name: st.cfg.name, state: "starting" });
        effectiveScope.diagnostics?.record("mcp.event", {
          server: st.cfg.name,
          state: "starting",
        });
        try {
          const run = ++st.run;
          await connectServer(effectiveScope, st, run);
          if (!isCurrentAttempt(st, run)) return;
          await persistPluginCache(effectiveScope, st);
          if (!isCurrentAttempt(st, run)) return;
          st.state = "ready";
          st.error = undefined;
          st.announced = false;
          effectiveScope.emitServer({
            name: st.cfg.name,
            state: "ready",
            toolCount: st.staged?.size ?? 0,
          });
          effectiveScope.diagnostics?.record("mcp.event", {
            server: st.cfg.name,
            state: "ready",
            toolCount: st.staged?.size ?? 0,
          });
        } catch (e) {
          if (st.closed && st.controller?.signal.aborted) return;
          st.state = st.needsLogin ? "auth_required" : "failed";
          st.error =
            st.code === "mcp_secret_missing"
              ? safeText(st, toolError(e))
              : st.cfg.type === "http"
                ? safeText(st, httpFailureReason(e, st.httpStatus))
                : "连接失败，请检查服务器配置、连接和凭据";
          if (st.cfg.type === "http") {
            st.restarts += 1;
            st.retryAt = Date.now() + HTTP_RETRY_COOLDOWN_MS;
          }
          effectiveScope.emitServer({ name: st.cfg.name, state: st.state, error: st.error });
          effectiveScope.diagnostics?.record("mcp.event", {
            server: st.cfg.name,
            state: "failed",
            error: safeText(st, diagnosticError(e)),
            httpStatus: httpStatusOf(e, st),
          });
          if (st.announced !== true) {
            st.announced = true;
            effectiveScope.warn(
              st.code === "mcp_secret_missing" ? "mcp_secret_missing" : "mcp_server_failed",
              `MCP 服务器 ${st.cfg.name} 启动失败：${st.error}`,
            );
          }
        }
      });
      const initialStartup = Promise.all(startPromises);
      const externalServers = servers.filter((st) => st.externalAgentExposed);
      const externalStartup = Promise.all(
        startPromises.filter((_, i) => servers[i]?.externalAgentExposed),
      );
      const hostStartup = Promise.all(
        startPromises.filter((_, index) => servers[index]?.fromHost === true),
      );

      const waitWithAbort = async (work: Promise<unknown>, signal?: AbortSignal): Promise<void> => {
        if (signal?.aborted) return;
        let aborted: (() => void) | undefined;
        const cancel = new Promise<void>((resolve) => {
          aborted = () => {
            resolve();
          };
          signal?.addEventListener("abort", aborted, { once: true });
        });
        try {
          await Promise.race([work, cancel]);
        } finally {
          if (aborted) signal?.removeEventListener("abort", aborted);
        }
      };

      return Promise.resolve<McpSession>({
        async startup(signal?: AbortSignal) {
          await waitWithAbort(
            Promise.all([
              initialStartup,
              ...runtimeConnections.map((connection) => connection.startup(signal)),
            ]),
            signal,
          );
        },
        async startupHost(signal?: AbortSignal) {
          await waitWithAbort(hostStartup, signal);
        },
        async prepareExternalTurn(signal: AbortSignal, options?: McpPrepareOptions) {
          await waitWithAbort(externalStartup, signal);
          await Promise.all([
            ...runtimeConnections.map((connection) =>
              connection.prepareExternalTurn?.(signal, options),
            ),
            recoverHttpServers(effectiveScope, externalServers, signal),
          ]);
        },
        async reconnectOAuth(key: string) {
          for (const st of servers)
            if (usesOAuth(st.cfg) && oauth.key(st.cfg, scope.workspaceRoot) === key && !st.closed) {
              st.state = "failed";
              st.retryAt = undefined;
              await ensureClient(effectiveScope, st).catch(() => undefined);
            }
        },
        async reconcile(configs: readonly McpServerConfig[]) {
          await initialStartup;
          await Promise.all(builtinConnections.map((connection) => connection.reconcile(configs)));
          const wanted = new Map(
            configs
              .filter((cfg) => cfg.enabled !== false && !google?.match(cfg))
              .map((cfg) => [cfg.name, cfg]),
          );
          // 运行时与宿主注入条目不受用户配置重载影响：只移除非运行时/非宿主且不在新配置中的条目
          for (const st of [...servers]) {
            if (st.fromRuntime === true || st.fromHost === true) continue;
            if (wanted.has(st.cfg.name)) continue;
            removed.push(...st.tools.keys());
            await stopServer(st);
            servers.splice(servers.indexOf(st), 1);
            effectiveScope.emitServer({ name: st.cfg.name, state: "stopped" });
          }
          for (const cfg of wanted.values()) {
            const lowerName = cfg.name.toLowerCase();
            if (runtimeNames.has(lowerName) || hostNames.has(lowerName)) {
              effectiveScope.warn(
                "mcp_server_failed",
                runtimeNames.has(lowerName)
                  ? `MCP 服务器 ${cfg.name} 与内置运行时来源重名，已跳过该配置条目`
                  : `MCP 服务器 ${cfg.name} 与宿主注入服务器重名，已跳过该配置条目`,
              );
              continue;
            }
            const signature: Server = {
              oauth,
              cfg,
              state: "starting",
              restarts: 0,
              tools: new Map(),
              closed: false,
              secrets: [],
              run: 0,
            };
            const values = await expandEnv(
              cfg.type === "http" ? cfg.headers : cfg.env,
              effectiveScope,
              signature,
            ).catch(() => undefined);
            const digest = fingerprint(cfg, values);
            let st = servers.find((s) => s.cfg.name === cfg.name);
            if (st?.fingerprint === digest) continue;
            if (st) await stopServer(st);
            else {
              st = signature;
              servers.push(st);
            }
            st.cfg = cfg;
            st.closed = false;
            st.fingerprint = digest;
            st.cachedTools = undefined;
            st.rawTools = undefined;
            st.liveRemoteNames = undefined;
            st.fromCache = undefined;
            // 新配置是新故障期：清掉冷却与失败计数/警告标记
            st.retryAt = undefined;
            st.restarts = 0;
            st.announced = false;
            if (
              isPluginLazy(cfg, effectiveScope) &&
              cfg.pluginCache !== undefined &&
              effectiveScope.pluginMcpCacheDir !== undefined
            ) {
              const cached = await readPluginMcpCache(
                effectiveScope.platform,
                effectiveScope.pluginMcpCacheDir,
                cfg.name,
                cfg.pluginCache,
              );
              if (cached !== undefined) {
                const defs = wrapCachedTools(effectiveScope, st, cached.tools);
                st.staged = defs;
                st.cachedTools = cached.tools;
                st.fromCache = true;
                st.state = "standby";
                st.error = undefined;
                st.listed = cached.tools
                  .filter((t) => isModelVisible(st, t.ui))
                  .map((t) => ({ name: t.name, description: t.description }));
                effectiveScope.emitServer({
                  name: cfg.name,
                  state: "standby",
                  toolCount: defs.size,
                });
                continue;
              }
            }
            st.state = "starting";
            effectiveScope.emitServer({ name: cfg.name, state: "starting" });
            try {
              await connectServer(effectiveScope, st, ++st.run);
              await persistPluginCache(effectiveScope, st);
              st.state = "ready";
              st.error = undefined;
            } catch (e) {
              st.state = st.needsLogin ? "auth_required" : "failed";
              st.error =
                st.code === "mcp_secret_missing"
                  ? (st.error ?? `MCP 服务器 ${cfg.name} 缺少凭据`)
                  : cfg.type === "http"
                    ? safeText(st, httpFailureReason(e, st.httpStatus))
                    : "连接失败，请检查配置和凭据";
              if (cfg.type === "http") {
                st.restarts += 1;
                st.retryAt = Date.now() + HTTP_RETRY_COOLDOWN_MS;
              }
              st.staged = new Map();
              st.announced = true;
              effectiveScope.warn(
                st.code === "mcp_secret_missing" ? st.code : "mcp_server_failed",
                `MCP 服务器 ${cfg.name} 启动失败：${st.error}`,
              );
            }
            effectiveScope.emitServer({
              name: cfg.name,
              state: st.state,
              toolCount: st.staged?.size ?? 0,
              error: st.error,
            });
          }
        },
        tools() {
          return [
            ...servers.flatMap((st) => [...st.tools.values()]),
            ...runtimeConnections.flatMap((connection) => [...connection.tools()]),
          ];
        },
        /**
         * Turn 边界恢复（mcp.md 第 4 节）：对 failed 且已过冷却的 HTTP 服务器
         * 并行发起一次重连，最多等 TURN_RECONNECT_WAIT_MS；超时后转入后台继续，
         * 工具仍只在 applyPendingTools() 时切换（本次边界内完成的才本次生效）。
         * 空闲 reconcile 不经过这里，因此不会触发 Turn 外的重试。
         */
        async prepareTurn(signal?: AbortSignal, options?: McpPrepareOptions) {
          if (signal?.aborted) return;
          await Promise.all([
            ...runtimeConnections.map((connection) => connection.prepareTurn?.(signal, options)),
            recoverHttpServers(effectiveScope, servers, signal),
          ]);
        },
        renewBrowser() {
          for (const connection of runtimeConnections) connection.renewBrowser?.();
        },
        async recoverTools(server, signal) {
          const [runtimeDiffs] = await Promise.all([
            Promise.all(
              runtimeConnections.map(async (connection) =>
                connection.recoverTools?.(server, signal),
              ),
            ),
            recoverHttpServers(effectiveScope, servers, signal, server),
          ]);
          const diff: McpToolDiff = {
            add: runtimeDiffs.flatMap((change) => change?.add ?? []),
            remove: runtimeDiffs.flatMap((change) => change?.remove ?? []),
          };
          for (const st of servers) {
            if (st.closed || st.state !== "ready" || st.recovered === undefined) continue;
            if (server !== undefined && st.cfg.name.toLowerCase() !== server.toLowerCase())
              continue;
            diff.remove.push(...(st.recoveredNames ?? []));
            diff.add.push(...st.recovered.values());
          }
          return diff;
        },
        status() {
          return [
            ...servers.map(statusOf),
            ...runtimeConnections.flatMap((connection) => connection.status()),
          ];
        },
        applyPendingTools(): McpToolDiff {
          const runtimeDiffs = runtimeConnections.map((connection) =>
            connection.applyPendingTools(),
          );
          const diff: McpToolDiff = {
            add: runtimeDiffs.flatMap((change) => change.add),
            remove: [...removed.splice(0), ...runtimeDiffs.flatMap((change) => change.remove)],
          };
          let reordered = false;
          for (const st of servers) {
            if (st.staged !== undefined) {
              const staged = st.staged;
              const previousNames = new Set([...st.tools.keys(), ...(st.recoveredNames ?? [])]);
              st.staged = undefined;
              st.recovered = undefined;
              st.recoveredNames = undefined;
              for (const name of previousNames) {
                if (!staged.has(name)) diff.remove.push(name);
              }
              for (const [name, def] of staged) {
                diff.remove.push(name);
                diff.add.push(def);
              }
              st.tools = staged;
              reordered = true;
            } else if (reordered && st.cfg.origin === "plugin" && st.tools.size > 0) {
              // 靠前服务器工具变化时，只重放靠后已注册的插件服务器（如缓存命中的 standby 插件）以保持声明顺序
              for (const [name, def] of st.tools) {
                diff.remove.push(name);
                diff.add.push(def);
              }
            }
          }
          return diff;
        },
        listServerTools(serverId: string): readonly McpAppToolMeta[] | undefined {
          const st = servers.find((s) => s.cfg.name === serverId && s.cfg.origin === "plugin");
          if (st === undefined) return undefined;
          const source = st.rawTools ?? st.cachedTools;
          if (source === undefined) return undefined;
          return source.map(cachedToolToAppMeta);
        },
        getAppToolMeta(serverId: string, toolName: string): McpAppToolMeta | undefined {
          const st = servers.find((s) => s.cfg.name === serverId && s.cfg.origin === "plugin");
          if (st === undefined) return undefined;
          const source = st.rawTools ?? st.cachedTools;
          const found = source?.find((t) => t.name === toolName);
          return found !== undefined ? cachedToolToAppMeta(found) : undefined;
        },
        async ensurePluginServerReady(serverId: string, signal?: AbortSignal): Promise<void> {
          if (signal?.aborted) throw new McpAppError("cancelled", "调用已被中断");
          const st = servers.find((s) => s.cfg.name === serverId && s.cfg.origin === "plugin");
          if (st === undefined) {
            throw new McpAppError("mcp_unavailable", `插件 MCP 服务器 "${serverId}" 不可用`);
          }
          try {
            await ensureClient(effectiveScope, st);
          } catch (e) {
            throw new McpAppError("mcp_unavailable", safeText(st, toolError(e)));
          }
          if (signal?.aborted) throw new McpAppError("cancelled", "调用已被中断");
        },
        async readAppResource(
          serverId: string,
          uri: string,
          signal?: AbortSignal,
        ): Promise<McpAppResourceResult> {
          if (signal?.aborted) throw new McpAppError("cancelled", "读取已被中断");
          if (!uri.startsWith("ui://") || uri.length <= "ui://".length) {
            throw new McpAppError("invalid_resource_uri", `只允许读取 ui:// 资源：${uri}`);
          }
          const st = servers.find((s) => s.cfg.name === serverId && s.cfg.origin === "plugin");
          if (st === undefined) {
            throw new McpAppError("mcp_unavailable", `插件 MCP 服务器 "${serverId}" 不可用`);
          }
          let client: Client;
          try {
            client = await ensureClient(effectiveScope, st);
          } catch (e) {
            throw new McpAppError("mcp_unavailable", safeText(st, toolError(e)));
          }
          if (signal?.aborted) throw new McpAppError("cancelled", "读取已被中断");
          const callMs = Math.min(st.cfg.callTimeoutMs ?? DEFAULT_CALL_MS, MAX_CALL_MS);
          const timeoutSignal = AbortSignal.timeout(callMs);
          const combined =
            signal !== undefined ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
          let res;
          try {
            res = await client.readResource({ uri }, { signal: combined, timeout: callMs });
          } catch (e) {
            if (signal?.aborted) throw new McpAppError("cancelled", "读取已被中断");
            throw new McpAppError("resource_read_failed", safeText(st, toolError(e)));
          }
          const item = res.contents[0];
          if (item === undefined) {
            throw new McpAppError("resource_empty", `资源 "${uri}" 未返回内容`);
          }
          if (item.mimeType !== MCP_APP_MIME_TYPE) {
            throw new McpAppError(
              "invalid_resource_mime",
              `资源 "${uri}" 的 MIME 类型必须为 ${MCP_APP_MIME_TYPE}（实际：${item.mimeType ?? "缺失"}）`,
            );
          }
          let html: string;
          if ("text" in item && typeof item.text === "string") {
            html = item.text;
          } else if ("blob" in item && typeof item.blob === "string") {
            if (item.blob.length > Math.ceil((MAX_MCP_APP_HTML_BYTES * 4) / 3) + 8) {
              throw new McpAppError(
                "resource_too_large",
                `资源 "${uri}" 超过 ${MAX_MCP_APP_HTML_BYTES} 字节上限`,
              );
            }
            html = Buffer.from(item.blob, "base64").toString("utf8");
          } else {
            throw new McpAppError("resource_empty", `资源 "${uri}" 缺少 text 或 blob 内容`);
          }
          const bytes = Buffer.byteLength(html, "utf8");
          if (bytes > MAX_MCP_APP_HTML_BYTES) {
            throw new McpAppError(
              "resource_too_large",
              `资源 "${uri}" 解码后 ${bytes} 字节，超过 ${MAX_MCP_APP_HTML_BYTES} 字节上限`,
            );
          }
          const resolvedUri =
            typeof item.uri === "string" && item.uri.startsWith("ui://") ? item.uri : uri;
          return { uri: resolvedUri, mimeType: MCP_APP_MIME_TYPE, html, bytes };
        },
        async callAppTool(
          serverId: string,
          toolName: string,
          args: Record<string, unknown>,
          signal?: AbortSignal,
        ): Promise<McpAppToolCallResult> {
          if (signal?.aborted) throw new McpAppError("cancelled", "调用已被中断");
          const st = servers.find((s) => s.cfg.name === serverId && s.cfg.origin === "plugin");
          if (st === undefined) {
            throw new McpAppError("mcp_unavailable", `插件 MCP 服务器 "${serverId}" 不可用`);
          }
          let client: Client;
          try {
            client = await ensureClient(effectiveScope, st);
          } catch (e) {
            throw new McpAppError("mcp_unavailable", safeText(st, toolError(e)));
          }
          if (signal?.aborted) throw new McpAppError("cancelled", "调用已被中断");
          if (st.liveRemoteNames !== undefined && !st.liveRemoteNames.has(toolName)) {
            throw new McpAppError(
              "mcp_tool_missing",
              safeText(st, `MCP 工具 ${st.cfg.name}/${toolName} 已不存在`),
            );
          }
          const callMs = Math.min(st.cfg.callTimeoutMs ?? DEFAULT_CALL_MS, MAX_CALL_MS);
          const timeoutSignal = AbortSignal.timeout(callMs);
          const combined =
            signal !== undefined ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
          const startedAt = Date.now();
          try {
            const res = await client.callTool({ name: toolName, arguments: args }, undefined, {
              signal: combined,
              timeout: callMs,
            });
            effectiveScope.diagnostics?.record("mcp.call", {
              server: st.cfg.name,
              tool: safeText(st, toolName),
              caller: "app",
              durationMs: Date.now() - startedAt,
              isError: isErrorResult(res),
            });
            const content =
              "content" in res && Array.isArray(res.content)
                ? (safeOutput(st, res.content) as unknown[])
                : [];
            const structured =
              "structuredContent" in res &&
              typeof res.structuredContent === "object" &&
              res.structuredContent !== null &&
              !Array.isArray(res.structuredContent)
                ? (safeOutput(st, res.structuredContent) as Record<string, unknown>)
                : undefined;
            return {
              content,
              ...(structured !== undefined ? { structuredContent: structured } : {}),
              ...(isErrorResult(res) ? { isError: true } : {}),
            };
          } catch (e) {
            effectiveScope.diagnostics?.record("mcp.call", {
              server: st.cfg.name,
              tool: safeText(st, toolName),
              caller: "app",
              durationMs: Date.now() - startedAt,
              error: safeText(st, diagnosticError(e)),
            });
            if (signal?.aborted) throw new McpAppError("cancelled", "调用已被中断");
            throw new McpAppError("tool_error", safeText(st, toolError(e)));
          }
        },
        async finishTurn(sessionId) {
          await Promise.all(
            runtimeConnections.map(async (connection) => {
              await connection.finishTurn?.(sessionId);
            }),
          );
        },
        async close() {
          await Promise.all(
            servers.map(async (st) => {
              await stopServer(st);
              st.state = "stopped";
            }),
          );
          await Promise.all(runtimeClosers.map((fn) => fn().catch(() => undefined)));
        },
      });
    },
  };
}
