import type {
  McpOpenScope,
  McpSession,
  McpServerStatus,
  ToolDefinition,
  ToolResult,
} from "@nocturne/core";
import type { RuntimeMcpSource } from "./connector.js";
import { GoogleLogin, services, type GoogleClient, type Service } from "./google-login.js";
import { googleConnection, GoogleCallError, object, type Data } from "./google-call.js";
import { googlePreview } from "./google-preview.js";
import { mcpToolName, sanitizeSegment } from "./names.js";

function source(
  client: GoogleClient,
  login: GoogleLogin,
  s: Service,
  scope: McpOpenScope,
): McpSession {
  if (!scope.oauthCredentials) throw Error("需要登录");
  const store = scope.oauthCredentials;
  const api = googleConnection(client, login, s, store, scope.sessionId);
  const names = new Set(scope.servers.map((cfg) => sanitizeSegment(cfg.name)));
  let name = "google_" + s.id;
  while (names.has(name)) name += "_builtin";
  const controller = new AbortController();
  let current: ToolDefinition[] = [],
    pending: ToolDefinition[] | undefined,
    revision = -1,
    failed = false;
  const subject = (tool: string, write: boolean) => ({
    kind: "mcp" as const,
    target: name + "/" + tool,
    builtinAccess: write ? ("write" as const) : ("read" as const),
  });
  function wrap(def: Data, remote: string, write: boolean, available: Set<string>): ToolDefinition {
    return {
      name: mcpToolName(name, remote, new Set()),
      origin: "mcp",
      description: typeof def.description === "string" ? def.description : remote,
      inputSchema: object(def.inputSchema),
      traits: { mutates: write, concurrencySafe: false, fileEffects: "none" },
      permissionSubjects: () => [subject(remote, write)],
      ...(write
        ? {
            confirmationPreview: async (input, ctx) => {
              try {
                return await googlePreview(remote, object(input), async (tool, args) => {
                  if (!available.has(tool)) throw new GoogleCallError("无法读取确认内容");
                  await ctx.read(subject(tool, false));
                  return api.call(tool, args, ctx);
                });
              } catch (error) {
                throw error instanceof GoogleCallError ? error : new Error("无法读取确认内容");
              }
            },
          }
        : {}),
      async execute(input, ctx): Promise<ToolResult> {
        try {
          const res = await api.call(remote, object(input), ctx);
          const blocks = Array.isArray(res.content)
            ? res.content
                .map(object)
                .map((b) => b.text)
                .filter((t) => typeof t === "string")
            : [];
          const modelContent =
            "[External content: " +
            s.name +
            "]\n" +
            (blocks.join("\n") || JSON.stringify(res.structuredContent ?? {}));
          if (res.isError)
            return {
              status: "error",
              modelContent,
              error: { code: "mcp_error", message: "调用失败" },
            };
          return { status: "ok", modelContent, output: res.structuredContent };
        } catch (error) {
          const message =
            error instanceof GoogleCallError
              ? error.message
              : remote === "send_message" || remote === "reply"
                ? "连接失败，邮件可能已经发出"
                : "连接失败";
          return { status: "error", modelContent: message, error: { code: "mcp_error", message } };
        }
      },
    };
  }
  async function update(signal?: AbortSignal) {
    if (controller.signal.aborted || signal?.aborted) return;
    try {
      const tokens = await login.tokens(s, store);
      if (!tokens) {
        pending = [];
        failed = false;
        revision = -1;
        return;
      }
      if (revision === login.revision(s) && !failed) return;
      const tools = await api.list(
        AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(15000),
          ...(signal ? [signal] : []),
        ]),
      );
      const fresh = await login.tokens(s, store);
      if (!fresh) {
        pending = [];
        return;
      }
      const allowed = new Map<string, boolean>();
      for (const group of s.groups)
        if (fresh.scopes.includes(group.scope)) {
          for (const tool of group.read) allowed.set(tool, false);
          for (const tool of group.write) allowed.set(tool, true);
        }
      const defs = new Map(tools.map((def) => [def.name, def]));
      const available = new Set([...allowed.keys()].filter((key) => defs.has(key)));
      pending = [...available].map((tool) =>
        wrap(object(defs.get(tool)), tool, allowed.get(tool) === true, available),
      );
      revision = login.revision(s);
      failed = false;
    } catch {
      pending = [];
      failed = !!(await login.describe(store).catch(() => [])).find((x) => x.id === s.id)?.loggedIn;
    }
  }
  return {
    startup: update,
    prepareTurn: update,
    reconcile: () => Promise.resolve(),
    tools: () => current,
    status(): McpServerStatus[] {
      return current.length || failed
        ? [
            {
              name,
              state: failed ? "failed" : "ready",
              toolCount: current.length,
              restarts: 0,
              autoRetry: failed,
            },
          ]
        : [];
    },
    applyPendingTools() {
      if (!pending) return { add: [], remove: [] };
      const previous = current;
      current = pending;
      pending = undefined;
      if (previous.length || current.length)
        scope.emitServer({
          name,
          state: current.length ? "ready" : "stopped",
          toolCount: current.length,
        });
      return { remove: previous.map((t) => t.name), add: [...current] };
    },
    close: () => {
      controller.abort();
      return Promise.resolve();
    },
  };
}
export function createGoogle(client: GoogleClient) {
  const login = new GoogleLogin(client);
  const sources = services.map((s): RuntimeMcpSource => ({
    open(scope) {
      const connection = scope.oauthCredentials ? source(client, login, s, scope) : undefined;
      return Promise.resolve({
        servers: [],
        credentials: { get: () => Promise.resolve(undefined) },
        callerMetadata: false,
        connection,
        close: () => connection?.close() ?? Promise.resolve(),
      });
    },
  }));
  return { login, sources };
}
