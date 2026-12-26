/**
 * 用户自己的 Chrome / Edge（ADR-0155）：桌面外壳提供的 `user_browser` 工具来源。
 *
 * 外壳在启动后台时总是交来控制管道的名字和口令；管道只在用户打开了某个浏览器时存在，
 * 所以开关从下一轮起生效，不用重启后台。经管道拿到回环 MCP 的端口后，协议与内置浏览器
 * 相同，另外多两件事：每次调用带上权限层判定过的主机名，一轮结束时通知外壳断开调试。
 */
import { randomUUID } from "node:crypto";
import { connect } from "node:net";

import {
  siteOf,
  type McpOpenScope,
  type McpServerStatus,
  type McpSession,
  type PermissionSubject,
  type SubjectRequest,
  type ToolDefinition,
} from "@nocturne/core";

import { createMcpConnector, type RuntimeMcpSource } from "./connector.js";

const SERVER = "user_browser";
const PREFIX = `mcp__${SERVER}__`;
/** open 要给浏览器启动和扩展重连至少 40 秒，再加网页加载的 20 秒 */
const CALL_TIMEOUT_MS = 120_000;
const CONTROL_TIMEOUT_MS = 3_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_CONTROL_FRAME = 4096;

export interface UserBrowserBootstrap {
  pipe: string;
  secret: string;
}

interface Endpoint {
  port: number;
  secret: string;
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** 读出并删除启动凭证；没有或不合规都视为没有这个来源。 */
export function takeUserBrowserBootstrap(env: NodeJS.ProcessEnv): UserBrowserBootstrap | undefined {
  const raw = env.NOCTURNE_USER_BROWSER_BOOTSTRAP;
  delete env.NOCTURNE_USER_BROWSER_BOOTSTRAP;
  if (raw === undefined) return undefined;
  try {
    const { version, pipe, secret } = record(JSON.parse(raw));
    if (version !== 1 || typeof secret !== "string" || secret === "") return undefined;
    if (typeof pipe !== "string" || !/^[\w.-]+$/u.test(pipe)) return undefined;
    return { pipe, secret };
  } catch {
    return undefined;
  }
}

/** 连控制管道换取回环 MCP 的端口；管道不存在（两个开关都关着）时为 undefined。 */
function readEndpoint(bootstrap: UserBrowserBootstrap): Promise<Endpoint | undefined> {
  return new Promise((resolve) => {
    const socket = connect(`\\\\.\\pipe\\${bootstrap.pipe}`);
    let received = Buffer.alloc(0);
    const finish = (endpoint?: Endpoint) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(endpoint);
    };
    const timer = setTimeout(finish, CONTROL_TIMEOUT_MS);
    socket.on("error", () => {
      finish();
    });
    socket.on("close", () => {
      finish();
    });
    socket.on("connect", () => {
      const body = Buffer.from(JSON.stringify({ secret: bootstrap.secret }));
      const head = Buffer.alloc(4);
      head.writeUInt32LE(body.length);
      socket.write(Buffer.concat([head, body]));
    });
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (received.length < 4) return;
      const length = received.readUInt32LE();
      if (length > MAX_CONTROL_FRAME) {
        finish();
        return;
      }
      if (received.length < 4 + length) return;
      try {
        const { version, port, secret } = record(
          JSON.parse(received.subarray(4, 4 + length).toString("utf8")),
        );
        finish(
          version === 1 && typeof port === "number" && typeof secret === "string"
            ? { port, secret }
            : undefined,
        );
      } catch {
        finish();
      }
    });
  });
}

/** 绑定在外壳里的一条连接：口令只留在内存，不进网址和日志。 */
class Binding {
  constructor(
    readonly base: string,
    readonly id: string,
    readonly bearer: string,
  ) {}

  static async create(endpoint: Endpoint, rootSessionId: string): Promise<Binding | undefined> {
    const base = `http://127.0.0.1:${endpoint.port}`;
    try {
      const response = await fetch(`${base}/bindings`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${endpoint.secret}` },
        body: JSON.stringify({ rootSessionId }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) return undefined;
      const { bindingId, bearer } = record(await response.json());
      if (typeof bindingId !== "string" || typeof bearer !== "string") return undefined;
      return bindingId !== "" && bearer !== "" ? new Binding(base, bindingId, bearer) : undefined;
    } catch {
      return undefined;
    }
  }

  private request(path: string, method: string, body?: unknown): Promise<Response> {
    return fetch(`${this.base}/bindings/${encodeURIComponent(this.id)}${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${this.bearer}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }

  async release(): Promise<void> {
    await this.request("", "DELETE").catch(() => undefined);
  }

  async finishTurn(sessionId: string): Promise<void> {
    await this.request("/finish", "POST", { sessionId }).catch(() => undefined);
  }

  /** 标签此刻所在的网站；标签不能操作时抛出外壳给的原因。 */
  async tabSite(
    sessionId: string,
    tabId: string,
  ): Promise<{ site: string; path: string; browser?: "chrome" | "edge" | undefined }> {
    let answer: Record<string, unknown>;
    try {
      const response = await this.request("/tab-site", "POST", { sessionId, tabId });
      answer = record(await response.json());
    } catch {
      throw unavailable();
    }
    const error = record(answer.error);
    if (typeof error.code === "string")
      throw Object.assign(new Error(String(error.message)), { code: error.code });
    if (typeof answer.site !== "string" || typeof answer.path !== "string") throw unavailable();
    const browser = parseBrowser(answer.browser);
    return { site: answer.site, path: answer.path, ...(browser !== undefined ? { browser } : {}) };
  }

  /** 查操作所在浏览器（open 没指定或 navigate 用已有标签）；查不到时返回 undefined，不拦截操作。 */
  async browser(
    sessionId: string,
    options: { tabId?: string | undefined; browser?: string | undefined },
  ): Promise<"chrome" | "edge" | undefined> {
    try {
      const response = await this.request("/browser", "POST", {
        sessionId,
        ...(options.tabId !== undefined ? { tabId: options.tabId } : {}),
        ...(options.browser !== undefined ? { browser: options.browser } : {}),
      });
      if (!response.ok) return undefined;
      return parseBrowser(record(await response.json()).browser);
    } catch {
      return undefined;
    }
  }
}

const unavailable = () =>
  Object.assign(new Error("浏览器操作已关闭或 Nocturne 正在重启"), { code: "browser_disabled" });

interface Inner {
  key: string;
  binding: Binding;
  connection: McpSession;
}

async function openInner(
  key: string,
  endpoint: Endpoint,
  scope: McpOpenScope,
  rootTurn: () => string,
): Promise<Inner | undefined> {
  const binding = await Binding.create(endpoint, scope.sessionId);
  if (binding === undefined) return undefined;
  const connection = await createMcpConnector({
    runtimeServers: [
      {
        open: () =>
          Promise.resolve({
            servers: [
              {
                name: SERVER,
                origin: "app",
                type: "http",
                url: `${binding.base}/mcp/${binding.id}`,
                headers: { authorization: { stored: true } },
                callTimeoutMs: CALL_TIMEOUT_MS,
              },
            ],
            credentials: {
              get: (id) =>
                Promise.resolve(
                  id === `mcp/${SERVER}/authorization` ? `Bearer ${binding.bearer}` : undefined,
                ),
            },
            callerMetadata: true,
            callerMeta: (ctx) => {
              const title = scope.sessionTitle?.();
              return {
                rootTurn: rootTurn(),
                sites: ctx.subjects
                  .filter((subject) => subject.kind === "site")
                  .map((subject) => subject.target),
                ...(title !== undefined ? { title } : {}),
              };
            },
            externalAgentExposed: true,
            close: () => binding.release(),
          }),
      },
    ],
  }).open({ ...scope, servers: [], hostCredentials: undefined, strictHostMcp: undefined });
  await connection.startup();
  return { key, binding, connection };
}

function parseBrowser(value: unknown): "chrome" | "edge" | undefined {
  return value === "chrome" || value === "edge" ? value : undefined;
}

/** 判定对象（ADR-0155 第 5 节）：open、navigate 按目标网址，其余带标签的工具按标签当前网址。 */
function targetOf(url: unknown): { site: string; path: string } | undefined {
  const site = typeof url === "string" ? siteOf(url.trim()) : undefined;
  return site === undefined ? undefined : { site, path: new URL(String(url).trim()).pathname };
}

const subject = ({
  site,
  path,
  browser,
}: {
  site: string;
  path: string;
  browser?: "chrome" | "edge" | undefined;
}): SubjectRequest => ({
  kind: "site",
  target: site,
  // 确认卡只显示主机名和路径，不带查询参数
  ...(path !== "/" ? { detail: path } : {}),
  ...(browser !== undefined ? { browser } : {}),
});

export function createUserBrowserSource(bootstrap: UserBrowserBootstrap): RuntimeMcpSource {
  return {
    open(scope) {
      let inner: Inner | undefined;
      let closed = false;
      let applied = new Map<string, ToolDefinition>();
      let pending: Promise<void> = Promise.resolve();
      /** 根会话这一轮的用户消息标识；用户发下一条消息时换新，子代理共用 */
      let rootTurn = randomUUID();
      const renewBrowser = () => {
        rootTurn = randomUUID();
      };
      const wrappers = new WeakMap<ToolDefinition, ToolDefinition>();
      /** 本轮用过这组工具的会话（含子代理） */
      const used = new Set<string>();

      const finishTurn = async (sessionId: string) => {
        if (used.delete(sessionId)) await inner?.binding.finishTurn(sessionId);
      };
      const wrap = (tool: ToolDefinition): ToolDefinition => {
        const existing = wrappers.get(tool);
        if (existing !== undefined) return existing;
        const name = tool.name.slice(PREFIX.length);
        const byUrl = name === "open" || name === "navigate";
        const unasked = name === "list_tabs" || name === "close_tab";
        const wrapped: ToolDefinition = {
          ...tool,
          ...(byUrl
            ? {
                validateInput: (input) =>
                  targetOf(record(input).url) === undefined
                    ? "url 必须是完整的 http 或 https 网址"
                    : undefined,
              }
            : {}),
          permissionSubjects: (input) => {
            if (unasked) return [];
            const rec = record(input);
            const target = byUrl ? targetOf(rec.url) : undefined;
            const browser = name === "open" ? parseBrowser(rec.browser) : undefined;
            // 标签所在的网站要问外壳，留给 resolveSubject；没解析出来的空身份由权限层拒绝
            return [
              target === undefined ? { kind: "site", target: "" } : subject({ ...target, browser }),
            ];
          },
          ...(!unasked
            ? {
                resolveSubject: async (request, toolScope, input): Promise<PermissionSubject> => {
                  const rec = record(input);
                  const actor = toolScope.sessionId ?? scope.sessionId;
                  if (byUrl) {
                    if (request.browser !== undefined || inner === undefined) return request;
                    const browser = await inner.binding.browser(
                      actor,
                      name === "navigate"
                        ? { tabId: typeof rec.tabId === "string" ? rec.tabId : undefined }
                        : { browser: typeof rec.browser === "string" ? rec.browser : undefined },
                    );
                    return browser !== undefined ? { ...request, browser } : request;
                  }
                  if (inner === undefined) throw unavailable();
                  return subject(await inner.binding.tabSite(actor, String(rec.tabId)));
                },
              }
            : {}),
          finishTurn,
          execute: (input, ctx) => {
            used.add(ctx.sessionId);
            return tool.execute(input, ctx);
          },
        };
        wrappers.set(tool, wrapped);
        return wrapped;
      };

      /** 跟上开关：管道没了就收掉这组工具，外壳换了端口就重新连接。 */
      const sync = (): Promise<void> => {
        pending = pending.then(async () => {
          const endpoint = closed ? undefined : await readEndpoint(bootstrap);
          const key = endpoint && `${endpoint.port}/${endpoint.secret}`;
          if (key !== inner?.key) {
            const previous = inner;
            inner = undefined;
            await previous?.connection.close().catch(() => undefined);
          }
          if (endpoint === undefined || key === undefined || inner !== undefined) return;
          inner = await openInner(key, endpoint, scope, () => rootTurn).catch(() => undefined);
        });
        return pending;
      };
      const stopped: McpServerStatus = {
        name: SERVER,
        state: "stopped",
        toolCount: 0,
        restarts: 0,
      };
      const lease: McpSession = {
        startup: sync,
        async prepareTurn(signal, options) {
          if (signal?.aborted) return;
          if (options?.renewBrowser ?? true) renewBrowser();
          await sync();
          await inner?.connection.prepareTurn?.(signal, options);
        },
        async prepareExternalTurn(signal, options) {
          if (signal.aborted) return;
          if (options?.renewBrowser ?? true) renewBrowser();
          await sync();
          await inner?.connection.prepareExternalTurn?.(signal, options);
        },
        renewBrowser,
        finishTurn,
        tools: () => [...applied.values()],
        status: () => inner?.connection.status() ?? [stopped],
        applyPendingTools() {
          inner?.connection.applyPendingTools();
          const next = new Map((inner?.connection.tools() ?? []).map((t) => [t.name, wrap(t)]));
          const diff = {
            add: [...next].filter(([name, tool]) => applied.get(name) !== tool).map(([, t]) => t),
            remove: [...applied.keys()].filter((name) => !next.has(name)),
          };
          applied = next;
          return diff;
        },
        reconcile: () => Promise.resolve(),
        async close() {
          closed = true;
          await sync();
          applied.clear();
        },
      };
      return Promise.resolve({
        servers: [],
        credentials: { get: () => Promise.resolve(undefined) },
        callerMetadata: false,
        connection: lease,
        close: () => lease.close(),
      });
    },
  };
}
