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
    results: [] as unknown[],
    requests: 0,
  };
  const server = createServer(async (req, res) => {
    state.requests++;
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
  const session = await connector.open(scope);
  close.push(() => void session.close());
  async function prepare() {
    await session.prepareTurn?.();
    session.applyPendingTools();
  }
  async function login() {
    const login = await must(connector.builtin).startLogin(id, store);
    close.push(() => login.cancel());
    const url = new URL(login.authorizeUrl);
    const cb = new URL(must(url.searchParams.get("redirect_uri")));
    cb.searchParams.set("state", must(url.searchParams.get("state")));
    cb.searchParams.set("code", randomUUID());
    await fetch(cb);
    await login.completion;
    await prepare();
    return url.searchParams;
  }
  const ctx = { signal: new AbortController().signal, sessionId: "root" } as ToolContext;
  function tool(name: string) {
    return must(session.tools().find((t) => t.name.endsWith("__" + name)));
  }
  return {
    session,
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
  const count = x.state.requests;
  await must(x.connector.builtin).logout(id, x.store);
  await x.prepare();
  expect(x.session.tools()).toEqual([]);
  expect(x.state.requests).toBe(count);
});
it("错误端点不交出密钥", async () => {
  const x = await fixture();
  x.state.endpoint = "https://bad.example.com/token";
  await expect(must(x.connector.builtin).startLogin("gmail", x.store)).rejects.toThrow();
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
  const session = await next.open({ ...x.scope, workspaceRoot: "other" });
  await session.startup();
  session.applyPendingTools();
  expect(x.posts.at(-1)?.get("client_secret") === secret).toBe(true);
  expect(x.values.size).toBe(refresh === "invalid" ? 0 : 1);
  expect(session.tools().length).toBe(refresh === "ok" ? mail.length : 0);
  expect((await must(next.builtin).describe(x.store))[0]?.needsLogin).toBe(refresh === "invalid");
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
          sender: "a@example.com",
          subject: "Actual",
          htmlBody: "<b>Body</b>",
          toRecipients: ["b@example.com"],
        },
  });
  const detail = await must(t.confirmationPreview)(args, ctx);
  expect(detail).toContain(event ? "Appointment" : "Actual");
  expect(detail).not.toContain("<b>");
  if (name === "send_message") {
    expect(detail).not.toContain("ignored");
    expect(detail).toContain("Body");
  }
  x.state.results.push({ isError: true });
  await expect(must(t.confirmationPreview)(args, ctx)).rejects.toThrow();
  expect(x.calls.map((c) => c.name)).toEqual(
    Array(2).fill(event ? "get_event" : name === "reply" ? "get_message" : "get_draft"),
  );
});
it.each(["yes", "no", "close", "abort", "schedule", "child", "unavailable", "unsupported", "two"])(
  "Google 确认 %s",
  async (mode) => {
    const x = await fixture();
    await x.login();
    const controller = new AbortController();
    const a = challenge("a");
    if (mode === "unsupported")
      must(a.inputRequests.a).params.requestedSchema.properties.choice.type = "number";
    x.state.results.push(a);
    if (mode === "two") x.state.results.push(challenge("b"));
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
