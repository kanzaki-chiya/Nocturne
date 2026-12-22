import type {
  McpOpenScope,
  McpServerConfig,
  McpSession,
  McpServerStatus,
  ToolDefinition,
  ToolResult,
} from "@nocturne/core";
import { GoogleLogin, services, type GoogleClient, type Service } from "./google-login.js";
import { googleConnection, GoogleCallError, object, type Data } from "./google-call.js";
import { googlePreview } from "./google-preview.js";
import { isDeepStrictEqual } from "node:util";
import { waitForReconnect, HTTP_RETRY_COOLDOWN_MS } from "./reconnect.js";
import { mcpToolName } from "./names.js";

const actions: Record<string, string> = {
  send_message: "发送邮件",
  reply: "回复邮件",
  create_draft: "写草稿",
  update_draft: "修改草稿",
  create_event: "新建日程",
  update_event: "修改日程",
  delete_event: "删除日程",
  respond_to_event: "回复邀请",
};
function source(
  client: GoogleClient,
  login: GoogleLogin,
  s: Service,
  scope: McpOpenScope,
  matches: (cfg: McpServerConfig) => boolean,
): McpSession {
  if (!scope.oauthCredentials) throw Error("需要登录");
  const store = scope.oauthCredentials;
  const api = googleConnection(client, login, s, store, scope.sessionId);
  const name = "google_" + s.id;
  let enabled = scope.servers.some(matches);
  const controller = new AbortController();
  let current: ToolDefinition[] = [],
    pending: ToolDefinition[] | undefined,
    revision = -1,
    failed = false;
  const subject = (tool: string, write: boolean) => ({
    kind: "mcp" as const,
    target: name + "/" + tool,
    ...(write && actions[tool] && { builtinAction: s.name + " · " + actions[tool] }),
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
  let retryAt = 0;
  let attempt: AbortController | undefined;
  let attemptRevision = -1;
  function stage(next: ToolDefinition[]) {
    pending =
      next.length === current.length &&
      next.every((tool, i) => {
        const prev = current[i];
        return (
          prev?.name === tool.name &&
          prev.description === tool.description &&
          isDeepStrictEqual(prev.inputSchema, tool.inputSchema)
        );
      })
        ? undefined
        : next;
  }
  function allowedTools(scopes: readonly string[]) {
    const allowed = new Map<string, boolean>();
    for (const group of s.groups)
      if (scopes.includes(group.scope)) {
        for (const tool of group.read) allowed.set(tool, false);
        for (const tool of group.write) allowed.set(tool, true);
      }
    return allowed;
  }
  async function update(task: AbortController) {
    const active = () => !task.signal.aborted && !controller.signal.aborted;
    try {
      const tokens = await login.tokens(s, store);
      if (!active()) return;
      if (!tokens) {
        stage([]);
        failed = false;
        revision = -1;
        return;
      }
      if (revision === login.revision(s) && !failed) return;
      attemptRevision = login.revision(s);
      const tools = await api.list(
        AbortSignal.any([task.signal, controller.signal, AbortSignal.timeout(15000)]),
      );
      const fresh = await login.tokens(s, store);
      if (!active()) return;
      const allowed = allowedTools(fresh?.scopes ?? []);
      const defs = new Map(tools.map((def) => [def.name, def]));
      const available = new Set([...allowed.keys()].filter((key) => defs.has(key)));
      stage(
        [...available].map((tool) =>
          wrap(object(defs.get(tool)), tool, allowed.get(tool) === true, available),
        ),
      );
      revision = login.revision(s);
      failed = false;
    } catch {
      if (!active()) return;
      const saved = await login.savedScopes(s, store).catch(() => undefined);
      if (!active()) return;
      if (saved) {
        const allowed = new Set(
          [...allowedTools(saved).keys()].map((tool) => mcpToolName(name, tool, new Set())),
        );
        stage((pending ?? current).filter((tool) => allowed.has(tool.name)));
      }
      failed = saved?.length !== 0;
      revision = login.revision(s);
      retryAt = failed ? Date.now() + HTTP_RETRY_COOLDOWN_MS : 0;
    } finally {
      if (attempt === task) attempt = undefined;
    }
  }
  // 后台仍在连接时，后续轮次沿用当前工具。登录变化和插件停用使旧结果失效。
  async function prepare(signal?: AbortSignal) {
    if (!enabled || controller.signal.aborted || signal?.aborted) return;
    const version = login.revision(s);
    if (attempt && attemptRevision === version) return;
    if (version === revision && Date.now() < retryAt) return;
    attempt?.abort();
    attemptRevision = version;
    attempt = new AbortController();
    await waitForReconnect(update(attempt), signal);
  }
  return {
    startup: prepare,
    prepareTurn: prepare,
    async reconcile(configs) {
      const next = configs.some(matches);
      if (next === enabled) return;
      attempt?.abort();
      attempt = undefined;
      enabled = next;
      revision = -1;
      failed = false;
      retryAt = 0;
      if (!enabled) {
        stage([]);
        return;
      }
      await prepare();
    },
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
  const plugins = services.map((service) => {
    const descriptor = {
      name: "google-" + service.id,
      server: "google_" + service.id,
      url: service.url,
      consent: service.id === "gmail" ? ("mail" as const) : ("calendar" as const),
    };
    // 只有内置发现路径能附上同一个对象。用户清单、配置、RPC 不能复制对象身份。
    const matches = (cfg: McpServerConfig) =>
      cfg.origin === "plugin" &&
      cfg.enabled !== false &&
      cfg.builtinClient === descriptor &&
      cfg.pluginId === "nocturne:" + descriptor.name + "@builtin" &&
      cfg.type === "http" &&
      cfg.name === descriptor.server &&
      cfg.url === service.url;
    return { descriptor, matches, service };
  });
  return {
    login,
    clients: plugins.map((p) => p.descriptor),
    match: (cfg: McpServerConfig) => plugins.find((p) => p.matches(cfg))?.service,
    open: (scope: McpOpenScope) =>
      scope.oauthCredentials
        ? plugins.map((p) => source(client, login, p.service, scope, p.matches))
        : [],
  };
}
