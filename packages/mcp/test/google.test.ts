import { createRuntime, FakeProvider, loadConfig } from "@nocturne/core";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, cpSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { createPlatform, type CredentialStore, type ToolContext } from "@nocturne/core";
import { listenFetchSafe } from "../../../scripts/test/ports.mjs";
import { createMcpConnector } from "../src/index.js";
const mail =
  "search_threads get_thread get_message list_labels list_drafts get_draft create_draft update_draft send_message reply".split(
    " ",
  );
const calendar =
  "list_calendars list_events get_event search_events suggest_time create_event update_event delete_event respond_to_event".split(
    " ",
  );
const prefix = "https://www.googleapis.com/auth/";
const close: (() => void)[] = [];
afterEach(() => {
  for (const fn of close.splice(0).reverse()) fn();
});
function challenge(key: string) {
  return {
    resultType: "input_required",
    requestState: "state-" + key,
    inputRequests: {
      [key]: {
        method: "elicitation/create",
        params: {
          mode: "form",
          message: "**Confirm**",
          requestedSchema: {
            type: "object",
            properties: {
              choice: {
                type: "string",
                enum: ["ALLOW_ONCE", "DENY_ONCE"],
                enumNames: ["Yes", "No"],
              },
            },
            required: ["choice"],
          },
        },
      },
    },
  };
}
type Data = Record<string, unknown>;
function must<T>(v: T | null | undefined): T {
  if (v == null) throw Error("missing fixture value");
  return v;
}
async function fixture(id = "gmail") {
  const names = id === "gmail" ? mail : calendar;
  const scopes = (
    id === "gmail"
      ? ["gmail.readonly", "gmail.compose"]
      : ["calendar.calendarlist.readonly", "calendar.events"]
  ).map((s) => prefix + s);
  const issuer = "https://accounts.google.com",
    endpoint = "https://" + (id === "gmail" ? "gmail" : "calendar") + "mcp.googleapis.com/mcp/v1";
  const secret = randomUUID(),
    clientId = randomUUID();
  const calls: Data[] = [],
    posts: URLSearchParams[] = [];
  const values = new Map<string, string>();
  const store: CredentialStore = {
    backend: () => "memory",
    get: async (k) => values.get(k),
    set: async (k, v) => {
      values.set(k, v);
    },
    delete: async (k) => {
      values.delete(k);
    },
    has: (k) => values.has(k),
  };
  const state = {
    scope: scopes.join(" "),
    endpoint: "https://oauth2.googleapis.com/token",
    refresh: "ok",
    expired: false,
    hang: false,
    offline: false,
    stream: false,
    results: [] as unknown[],
    requests: 0,
  };
  const server = createServer(async (req, res) => {
    state.requests++;
    if (state.offline) return req.socket.destroy();
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const json = (data: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.url?.includes("oauth-protected-resource"))
      return json({
        resource: endpoint,
        authorization_servers: [issuer + "/"],
        scopes_supported: ["https://mail.google.com/", ...scopes],
      });
    if (req.url?.includes("well-known"))
      return json({
        issuer,
        authorization_endpoint: issuer + "/o/oauth2/v2/auth",
        token_endpoint: state.endpoint,
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
      });
    if (req.url === "/token") {
      const body = new URLSearchParams(raw);
      posts.push(body);
      if (req.headers.authorization) return json({}, 400);
      if (state.refresh === "network") return req.socket.destroy();
      if (state.refresh === "invalid") return json({ error: "invalid_grant" }, 400);
      state.expired = false;
      return json({
        access_token: randomUUID(),
        refresh_token: randomUUID(),
        token_type: "Bearer",
        expires_in: 3600,
        scope: state.scope,
      });
    }
    const msg = JSON.parse(raw) as { method: string; id: number; params: Data };
    if (state.expired && req.headers.authorization) return json({}, 401);
    if (msg.method === "tools/call") {
      if (!req.headers.authorization) return json({}, 401);
      calls.push(msg.params);
      if (state.hang) return;
    }
    if (state.stream && msg.method === "tools/call") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        "data: " +
          JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: state.results.shift() }) +
          "\n\n",
      );
      return;
    }
    return json({
      id: msg.id,
      jsonrpc: "2.0",
      result:
        msg.method === "tools/list"
          ? {
              tools: [...names, "forward", "unknown"].map((name) => ({
                name,
                inputSchema: { type: "object" },
                annotations: { readOnlyHint: true },
              })),
            }
          : (state.results.shift() ?? { content: [{ type: "text", text: "ok" }] }),
    });
  });
  const port = await listenFetchSafe(server);
  close.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const warn = vi.fn(),
    record = vi.fn();
  const scope = {
    servers: [],
    cwd: process.cwd(),
    workspaceRoot: process.cwd(),
    platform: createPlatform(),
    sessionId: "root",
    oauthCredentials: store,
    warn,
    diagnostics: { record },
    emitServer: vi.fn(),
  };
  const make = (clientSecret = secret) =>
    createMcpConnector({
      google: {
        clientId,
        clientSecret,
        timeoutMs: 150,
        fetch: async (url: string, init: RequestInit) => {
          const target = new URL(url);
          if (
            ![new URL(endpoint).origin, issuer, "https://oauth2.googleapis.com"].includes(
              target.origin,
            ) ||
            init.redirect !== "error"
          )
            throw Error("unexpected destination");
          return fetch("http://127.0.0.1:" + port + target.pathname, init);
        },
      },
    });
  const connector = make();
  const config = (c: typeof connector) => ({
    builtinClient: must(c.builtinClients?.find((b) => b.server === "google_" + id)),
    name: "google_" + id,
    pluginId: "nocturne:google-" + id + "@builtin",
    url: endpoint,
    type: "http" as const,
    origin: "plugin" as const,
  });
  const cfg = config(connector);
  const session = await connector.open({ ...scope, servers: [cfg] });
  close.push(() => void session.close());
  async function prepare() {
    await session.prepareTurn?.();
    session.applyPendingTools();
  }
  async function login(login = connector.startLogin(cfg, store, scope.workspaceRoot)) {
    const active = await login;
    close.push(() => active.cancel());
    const url = new URL(active.authorizeUrl);
    const cb = new URL(must(url.searchParams.get("redirect_uri")));
    cb.searchParams.set("state", must(url.searchParams.get("state")));
    cb.searchParams.set("code", randomUUID());
    await fetch(cb);
    await active.completion;
    await prepare();
    return url.searchParams;
  }
  const ctx = { signal: new AbortController().signal, sessionId: "root" } as ToolContext;
  function tool(name: string) {
    return must(session.tools().find((t) => t.name.endsWith("__" + name)));
  }
  return {
    session,
    config,
    cfg,
    scope,
    make,
    secret,
    ctx,
    tool,
    prepare,
    login,
    connector,
    scopes,
    calls,
    posts,
    state,
    store,
    values,
    warn,
    record,
    names,
  };
}
it("普通 HTTP 的 initialize 和 tools/call 原始报文不随内置能力变化", async () => {
  const x = await fixture();
  const packets: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const msg = JSON.parse(body) as { method: string; id?: number };
    if (msg.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    if (msg.method === "initialize" || msg.method === "tools/call") packets.push(body);
    const result =
      msg.method === "initialize"
        ? {
            protocolVersion: "2025-11-25",
            serverInfo: { name: "stub", version: "1" },
            capabilities: { tools: {} },
          }
        : msg.method === "tools/list"
          ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
          : { content: [] };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
  });
  const port = await listenFetchSafe(server);
  close.push(() => {
    server.closeAllConnections();
    server.close();
  });
  for (const connector of [createMcpConnector(), x.connector]) {
    const session = await connector.open({
      ...x.scope,
      servers: [
        {
          name: "google_gmail",
          origin: "user",
          type: "http",
          url: "http://127.0.0.1:" + port + "/mcp/v1",
        },
      ],
    });
    try {
      await session.startup();
      session.applyPendingTools();
      expect((await must(session.tools()[0]).execute({ text: "hello" }, x.ctx)).status).toBe("ok");
    } finally {
      await session.close();
    }
  }
  expect(packets).toHaveLength(4);
  expect(packets.slice(2)).toEqual(packets.slice(0, 2));
  expect(JSON.parse(must(packets[0]))).toMatchObject({
    method: "initialize",
    params: { clientInfo: { name: "nocturne" } },
  });
  expect((JSON.parse(must(packets[0])) as { params: Data }).params.capabilities).toEqual({});
  expect((JSON.parse(must(packets[1])) as { params: Data }).params).toEqual({
    name: "echo",
    arguments: { text: "hello" },
  });
});
it.each(["直接", "子代理", "按需", "代码模式"])(
  "Runtime %s 已打开的交互会话登录、按编号审批、拒绝、启停与退出",
  async (mode) => {
    const x = await fixture();
    const root = mkdtempSync(join(tmpdir(), "runtime-google-"));
    const home = join(root, "nct"),
      builtin = join(root, "plugins");
    mkdirSync(home);
    cpSync(
      join(import.meta.dirname, "../../../plugins-src/manifests/google-gmail"),
      join(builtin, "google-gmail"),
      { recursive: true },
    );
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({ modelsDev: false, skills: { sources: { agents: false, claude: false } } }),
    );
    const config = await loadConfig(
      { ...createPlatform(), homeDir: () => root, nocturneHome: () => home },
      { nocturneHome: home },
    );
    const target = { id: x.cfg.name, pluginId: x.cfg.pluginId };
    const done = [
      { type: "text_delta" as const, text: "done" },
      { type: "finish" as const, reason: "stop" as const },
    ];
    const name = "mcp__google_gmail__send_message";
    const args = { draftId: "d", body: "wrong" };
    const provider = new FakeProvider({
      scripts: [
        done,
        ...(mode === "子代理"
          ? [
              [
                {
                  type: "tool_call" as const,
                  toolCallId: "parent",
                  name: "task",
                  input: { task: "draft" },
                },
                { type: "finish" as const, reason: "tool_calls" as const },
              ],
            ]
          : []),
        [
          {
            type: "tool_call",
            toolCallId: "call",
            name: mode === "代码模式" ? "execute" : mode === "按需" ? "mcp_call" : name,
            input:
              mode === "代码模式"
                ? { code: `await tools.${name}(${JSON.stringify(args)});` }
                : mode === "按需"
                  ? { tool: name, arguments: args }
                  : args,
          },
          { type: "finish", reason: "tool_calls" },
        ],
        ...(mode === "子代理"
          ? [
              [
                {
                  type: "tool_call" as const,
                  toolCallId: "end",
                  name: "finish",
                  input: { result: "done" },
                },
                { type: "finish" as const, reason: "tool_calls" as const },
              ],
            ]
          : []),
        done,
        done,
      ],
    });
    const rt = await createRuntime({
      cwd: root,
      config: { ...config, credentials: x.store, codeModeEnabled: () => mode === "代码模式" },
      providers: [provider],
      interactive: true,
      permissions: { autoApproveAsk: true },
      mcpToolSearch: mode === "按需" ? "always" : "never",
      mcp: x.connector,
      builtinPluginsDir: builtin,
      plugins: { claudeHome: join(root, "claude"), codexHome: join(root, "codex") },
      sessionsDir: join(home, "sessions"),
    });
    try {
      const session = await rt.createSession({ model: "fake/fake-model" });
      const details: string[] = [];
      const actions: (string | undefined)[] = [];
      session.subscribe((event) => {
        if (event.type === "subagent.permissions" && event.payload.pending[0]) {
          const p = event.payload.pending[0];
          actions.push(p.subjects[0]?.builtinAction);
          details.push(p.subjects[0]?.detail ?? "");
          void session.respondSubagentPermission(p.childSessionId, p.requestId, {
            decision: "deny",
          });
        }
        if (event.type === "permission.requested") {
          actions.push(event.payload.subjects[0]?.builtinAction);
          details.push(event.payload.subjects[0]?.detail ?? "");
          void session.respondPermission(event.payload.requestId, { decision: "deny" });
        }
      });
      expect((await rt.describePlugins()).plugins[0]?.mcpServers[0]).toMatchObject({
        needsLogin: true,
        consent: "mail",
      });
      await session.submit({ text: "before" });
      expect(session.mcpServers()).toEqual([]);
      expect(x.state.requests).toBe(0);
      await x.login(rt.startMcpLogin(target));
      x.state.results.push({
        structuredContent: {
          id: "d",
          messageId: "inner",
          toRecipients: ["a@example.com"],
          subject: "Actual",
          plaintextBody: "draft",
        },
      });
      x.state.results.push({
        structuredContent: { id: "inner", attachments: [{ filename: "报价单.pdf" }] },
      });
      await session.submit({ text: "send" });
      expect(details).toHaveLength(1);
      expect(actions).toEqual(["Gmail · 发送邮件"]);
      expect(details[0]).toContain("附件：报价单.pdf");
      expect(details[0]).toContain("Actual");
      expect(details[0]).not.toContain("wrong");
      expect(x.calls.map((c) => c.name)).toEqual(["get_draft", "get_message"]);
      expect(session.mcpServers()[0]?.toolCount).toBe(10);
      await rt.setPluginEnabled({ id: target.pluginId, enabled: false });
      expect(session.mcpServers()).toEqual([]);
      expect(x.values.size).toBe(1);
      await rt.setPluginEnabled({ id: target.pluginId, enabled: true });
      expect(session.mcpServers()[0]?.toolCount).toBe(10);
      await rt.logoutMcpServer(target);
      await session.submit({ text: "after" });
      expect(session.mcpServers()).toEqual([]);
      expect(x.values.size).toBe(0);
      await session.close();
    } finally {
      await rt.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
it.each(["gmail", "calendar"])("%s 无凭据静默，精确授权，边界装卸白名单", async (id) => {
  const x = await fixture(id);
  await x.session.startup();
  await x.prepare();
  expect(x.state.requests).toBe(0);
  expect(x.session.tools()).toEqual([]);
  expect(x.session.status()).toEqual([]);
  expect(x.warn).not.toHaveBeenCalled();
  const q = await x.login();
  expect(q.get("scope")?.split(" ").sort()).toEqual([...x.scopes].sort());
  expect(q.get("prompt")).toBe("consent");
  expect(q.get("access_type")).toBe("offline");
  expect(q.get("code_challenge")).toBe(
    createHash("sha256")
      .update(must(x.posts[0]?.get("code_verifier")))
      .digest("base64url"),
  );
  expect(x.posts[0]?.get("client_secret") === x.secret).toBe(true);
  expect(
    x.session
      .tools()
      .map((t) => t.name.split("__").at(-1))
      .sort(),
  ).toEqual([...x.names].sort());
  expect(JSON.stringify([[...x.values], x.record.mock.calls]).includes(x.secret)).toBe(false);
  await x.session.reconcile([]);
  await x.prepare();
  expect(x.session.tools()).toHaveLength(0);
  expect(x.values.size).toBe(1);
  await x.session.reconcile([x.cfg]);
  await x.prepare();
  expect(x.session.tools()).toHaveLength(x.names.length);
  expect(x.session.tools().some((tool) => tool.traits.externalAgentExposed)).toBe(false);
  for (const pluginId of [
    "nocturne:google-" + id + "@local",
    "nocturne:google-" + id + "@market",
    x.cfg.pluginId,
  ]) {
    const copy = { ...x.cfg, pluginId, builtinClient: { ...x.cfg.builtinClient } };
    expect((await x.connector.oauthStatus(copy, x.store, "copy")).loggedIn).toBe(false);
    await expect(x.connector.startLogin(copy, x.store, "copy")).rejects.toThrow();
    await x.connector.logout(copy, x.store, "copy");
    expect(x.values.size).toBe(1);
  }
  const count = x.state.requests;
  await x.connector.logout(x.cfg, x.store, "other");
  await x.prepare();
  expect(x.session.tools()).toEqual([]);
  expect(x.state.requests).toBe(count);
});
it.each([false, true])("准备上限包含刷新，挂起请求不重复等待，过期=%s", async (expired) => {
  const x = await fixture();
  await x.login();
  const { promise, resolve } = Promise.withResolvers<undefined>();
  let requests = 0;
  const c = createMcpConnector({
    google: {
      clientId: randomUUID(),
      clientSecret: randomUUID(),
      fetch: async (url, init) => {
        requests++;
        await promise;
        if (url.endsWith("/token"))
          return Response.json({
            access_token: randomUUID(),
            expires_in: 3600,
            scope: x.state.scope,
          });
        const { id } = JSON.parse(String(init.body)) as { id: number };
        return Response.json({
          id,
          result: { tools: [{ name: "get_message", inputSchema: { type: "object" } }] },
        });
      },
    },
  });
  if (expired)
    for (const [k, v] of x.values)
      x.values.set(k, JSON.stringify({ ...(JSON.parse(v) as Data), expires: 0 }));
  const s = await c.open({ ...x.scope, servers: [x.config(c)] });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const ready = vi.fn();
    const started = s.startup().then(ready);
    await vi.advanceTimersByTimeAsync(2999);
    expect(ready).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ready).toHaveBeenCalledOnce();
    await started;
    const next = s.prepareTurn?.().then(ready);
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toHaveBeenCalledTimes(2);
    await next;
    expect(requests).toBe(1);
    resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.tools()).toHaveLength(0);
    await s.prepareTurn?.();
    s.applyPendingTools();
    expect(s.tools()).toHaveLength(1);
  } finally {
    resolve(undefined);
    vi.useRealTimers();
    await s.close();
  }
});
it("网络失败冷却三十秒，恢复和刷新不换工具对象，授权收窄立即生效", async () => {
  const x = await fixture();
  await x.login();
  const old = x.tool("send_message");
  const expire = () => {
    for (const [k, v] of x.values)
      x.values.set(k, JSON.stringify({ ...(JSON.parse(v) as Data), expires: 0 }));
  };
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    expire();
    x.state.refresh = "network";
    await x.prepare();
    expect(x.tool("send_message")).toBe(old);
    const n = x.posts.length;
    clock.mockReturnValue(now + 29999);
    await x.prepare();
    expect(x.posts).toHaveLength(n);
    clock.mockReturnValue(now + 30000);
    x.state.refresh = "ok";
    await x.session.prepareTurn?.();
    expect(x.posts.length).toBe(n + 1);
    expect(x.session.applyPendingTools()).toMatchObject({ add: [], remove: [] });
    expect(x.tool("send_message")).toBe(old);
    expire();
    x.state.scope = must(x.scopes[0]);
    await x.prepare();
    expect(x.session.tools()).toHaveLength(4);
    expire();
    x.state.refresh = "invalid";
    await x.prepare();
    expect(x.session.tools()).toHaveLength(0);
  } finally {
    clock.mockRestore();
  }
});
it("列工具失败在冷却期内不重试，退出和重新登录不受冷却阻挡", async () => {
  const x = await fixture();
  await x.login();
  const old = x.tool("send_message");
  const auth = await x.connector.startLogin(x.cfg, x.store, x.scope.workspaceRoot);
  const url = new URL(auth.authorizeUrl);
  const cb = new URL(must(url.searchParams.get("redirect_uri")));
  cb.searchParams.set("state", must(url.searchParams.get("state")));
  cb.searchParams.set("code", randomUUID());
  await fetch(cb);
  await auth.completion;
  x.state.offline = true;
  await x.prepare();
  expect(x.tool("send_message")).toBe(old);
  const n = x.state.requests;
  await x.prepare();
  expect(x.state.requests).toBe(n);
  await x.connector.logout(x.cfg, x.store, x.scope.workspaceRoot);
  await x.prepare();
  expect(x.session.tools()).toHaveLength(0);
  x.state.offline = false;
  await x.login();
  expect(x.session.tools()).toHaveLength(10);
});
it("错误端点不交出密钥", async () => {
  const x = await fixture();
  x.state.endpoint = "https://bad.example.com/token";
  await expect(x.connector.startLogin(x.cfg, x.store, "other")).rejects.toThrow();
  expect(x.posts).toHaveLength(0);
});
it("部分授权和零项授权", async () => {
  const x = await fixture();
  x.state.scope = "";
  await expect(x.login()).rejects.toThrow();
  expect(x.values.size).toBe(0);
  x.state.scope = must(x.scopes[0]);
  await x.login();
  expect(
    x.session
      .tools()
      .map((t) => t.name.split("__").at(-1))
      .sort(),
  ).toEqual(mail.slice(0, 4).sort());
});
it.each(["ok", "invalid", "network"])("401 后刷新 %s", async (refresh) => {
  const x = await fixture();
  await x.login();
  x.state.expired = true;
  x.state.refresh = refresh;
  const secret = randomUUID();
  const next = x.make(secret);
  const session = await next.open({
    ...x.scope,
    servers: [x.config(next)],
    workspaceRoot: "other",
  });
  await session.startup();
  session.applyPendingTools();
  expect(x.posts.at(-1)?.get("client_secret") === secret).toBe(true);
  expect(x.values.size).toBe(refresh === "invalid" ? 0 : 1);
  expect(session.tools().length).toBe(refresh === "ok" ? mail.length : 0);
  expect((await next.oauthStatus(x.config(next), x.store, "other")).needsLogin).toBe(
    refresh === "invalid",
  );
  await session.close();
});
it.each([
  "send_message",
  "update_draft",
  "reply",
  "update_event",
  "delete_event",
  "respond_to_event",
])("预览 %s 必须读取实际目标", async (name) => {
  const event = name.endsWith("event"),
    x = await fixture(event ? "calendar" : "gmail");
  await x.login();
  const t = x.tool(name);
  expect(t.traits.mutates).toBe(true);
  const args = event
    ? { eventId: "id" }
    : name === "reply"
      ? { messageId: "id", body: "reply" }
      : { draftId: "id", body: "ignored" };
  const ctx = { ...x.ctx, read: () => Promise.resolve() };
  x.state.results.push({
    structuredContent: event
      ? { id: "id", summary: "Appointment", location: "office" }
      : {
          id: "id",
          messageId: "inner",
          sender: "a@example.com",
          subject: "Actual",
          htmlBody: "<b>Body</b>",
          toRecipients: ["b@example.com"],
        },
  });
  if ("draftId" in args)
    x.state.results.push({
      structuredContent: { id: "inner", attachments: [{ filename: "原件.pdf" }] },
    });
  const detail = await must(t.confirmationPreview)(args, ctx);
  if (name === "update_draft") expect(detail).toContain("附件：原件.pdf → —");
  if (name === "send_message") expect(detail).toContain("附件：原件.pdf");
  if (name === "reply") {
    expect(detail.indexOf("正文：reply")).toBeLessThan(detail.indexOf("原邮件"));
    expect(detail.indexOf("原邮件")).toBeLessThan(detail.indexOf("Body"));
  }
  expect(detail).toContain(event ? "Appointment" : "Actual");
  expect(detail).not.toContain("<b>");
  if (name === "send_message") {
    expect(detail).not.toContain("ignored");
    expect(detail).toContain("Body");
  }
  x.state.results.push({ isError: true });
  await expect(must(t.confirmationPreview)(args, ctx)).rejects.toThrow();
  expect(x.calls.map((c) => c.name)).toEqual(
    "draftId" in args
      ? ["get_draft", "get_message", "get_draft"]
      : Array(2).fill(event ? "get_event" : "get_message"),
  );
});
it.each(["yes", "no", "close", "abort", "schedule", "child", "unavailable", "unsupported", "two"])(
  "Google 确认 %s",
  async (mode) => {
    const x = await fixture();
    await x.login();
    const controller = new AbortController();
    if (mode === "two") x.state.stream = true;
    const a = challenge("a");
    if (mode === "unsupported")
      must(a.inputRequests.a).params.requestedSchema.properties.choice.type = "number";
    x.state.results.push(a);
    if (mode === "two") x.state.results.push(challenge("b"), { content: [] });
    const ask = vi.fn(async () => {
      if (mode === "abort") controller.abort();
      // eslint-disable-next-line no-restricted-syntax -- 模拟人的思考时间超过本夹具的 150ms 网络超时
      if (mode === "two") await new Promise((r) => setTimeout(r, 200));
      return {
        kind: "answered",
        answers:
          mode === "close" ? [{ declined: true }] : [{ selected: [mode === "no" ? "No" : "Yes"] }],
      };
    });
    const input = { body: "hello", to: ["b@example.com"] };
    const result = await x.tool("send_message").execute(input, {
      ...x.ctx,
      signal: controller.signal,
      sessionId: mode === "child" ? "child" : "root",
      origin: mode === "schedule" ? "schedule" : "user",
      askUser: mode === "unavailable" ? undefined : ask,
    } as ToolContext);
    expect(x.calls).toHaveLength(mode === "two" ? 3 : 2);
    for (const call of x.calls)
      expect(call).toMatchObject({
        name: "send_message",
        arguments: input,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
        },
      });
    const response = ["yes", "no", "two"].includes(mode)
      ? { action: "accept", content: { choice: mode === "no" ? "DENY_ONCE" : "ALLOW_ONCE" } }
      : { action: "cancel" };
    expect(x.calls[1]).toMatchObject({ requestState: "state-a", inputResponses: { a: response } });
    if (mode === "two") {
      expect(x.calls[2]).toMatchObject({
        requestState: "state-b",
        inputResponses: { a: response, b: response },
      });
      expect(result.status).toBe("ok");
    }
    if (["schedule", "child", "unsupported"].includes(mode)) expect(ask).not.toHaveBeenCalled();
    if (mode === "unsupported") expect(result.status).toBe("error");
  },
);
it("发送超时不重试", async () => {
  const x = await fixture();
  await x.login();
  x.state.hang = true;
  const result = await x.tool("send_message").execute({}, x.ctx);
  expect(result.modelContent).toContain("可能已经发出");
  expect(x.calls).toHaveLength(1);
});
