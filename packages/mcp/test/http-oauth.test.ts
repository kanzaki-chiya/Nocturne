import { createServer, type ServerResponse } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import {
  createPlatform,
  type CredentialStore,
  type McpOpenScope,
  type ToolContext,
} from "@nocturne/core";
import { listenFetchSafe } from "../../../scripts/test/ports.mjs";
import { createMcpConnector } from "../src/index.js";

const close: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of close.splice(0).reverse()) await fn();
});
const json = (res: ServerResponse, body: unknown) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
};

async function fixture() {
  const access = randomUUID();
  const refresh = randomUUID();
  const code = randomUUID();
  let issuer = "";
  let resource = "";
  let verifier = "";
  let audience = "";
  const f = {
    registers: 0,
    refreshes: 0,
    dcr: true,
    pkce: true,
    prm: true,
    badResource: false,
    expired: false,
    invalid: false,
  };
  const auth = createServer((req, res) => {
    if (req.url?.startsWith("/.well-known/oauth-authorization-server")) {
      json(res, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/exchange`,
        ...(f.dcr && { registration_endpoint: `${issuer}/register` }),
        response_types_supported: ["code"],
        ...(f.pkce && { code_challenge_methods_supported: ["S256"] }),
      });
    } else if (req.url === "/register") {
      f.registers++;
      json(res, { client_id: "local-client", redirect_uris: [] });
    } else if (req.url === "/exchange") {
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      req.on("end", () => {
        const params = new URLSearchParams(body);
        audience = params.get("resource") ?? "";
        if (params.get("grant_type") === "refresh_token") {
          f.refreshes++;
          if (f.invalid || params.get("refresh_token") !== refresh) {
            res.statusCode = 400;
            json(res, { error: "invalid_grant" });
            return;
          }
          f.expired = false;
        } else {
          if (params.get("code") !== code) {
            res.writeHead(400).end();
            return;
          }
          verifier = params.get("code_verifier") ?? "";
        }
        json(res, { access_token: access, refresh_token: refresh, token_type: "Bearer" });
      });
    } else res.writeHead(404).end();
  });
  issuer = `http://127.0.0.1:${await listenFetchSafe(auth)}`;
  const rs = createServer((req, res) => {
    if (req.url === "/meta" && f.prm) {
      json(res, { resource: f.badResource ? issuer : resource, authorization_servers: [issuer] });
      return;
    }
    if (req.url?.startsWith("/.well-known/oauth-authorization-server") && !f.prm) {
      json(res, {
        issuer: new URL(resource).origin,
        authorization_endpoint: `${issuer}/authorize`,
        registration_endpoint: `${issuer}/register`,
        token_endpoint: `${issuer}/exchange`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
      return;
    }
    if (req.url !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${access}` || f.expired) {
      res
        .writeHead(401, {
          "WWW-Authenticate": `Bearer resource_metadata="${resource.replace(/mcp$/, "meta")}"`,
        })
        .end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      const msg = JSON.parse(body) as { method: string; id?: number };
      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      json(res, {
        jsonrpc: "2.0",
        id: msg.id,
        result:
          msg.method === "initialize"
            ? {
                protocolVersion: "2025-11-25",
                capabilities: { tools: {} },
                serverInfo: { name: "stub", version: "1" },
              }
            : msg.method === "tools/call"
              ? { content: [{ type: "text", text: "ok" }] }
              : { tools: [{ name: "echo", inputSchema: { type: "object" } }] },
      });
    });
  });
  resource = `http://127.0.0.1:${await listenFetchSafe(rs)}/mcp`;
  for (const server of [auth, rs])
    close.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
  const values = new Map<string, string>();
  const store: CredentialStore = {
    get: async (k) => values.get(k),
    set: async (k, v) => {
      values.set(k, v);
    },
    has: (k) => values.has(k),
    delete: async (k) => {
      values.delete(k);
    },
    backend: () => "memory",
  };
  const server = { name: "github", type: "http", origin: "app", url: resource } as const;
  const warnings = vi.fn();
  const record = vi.fn();
  const emit = vi.fn();
  const scope: McpOpenScope = {
    servers: [server],
    cwd: process.cwd(),
    workspaceRoot: process.cwd(),
    platform: createPlatform(),
    sessionId: "offline",
    oauthCredentials: store,
    warn: warnings,
    diagnostics: { record },
    emitServer: emit,
  };
  const connector = createMcpConnector();
  const start = () => connector.startLogin(server, store, process.cwd());
  const probe = () => connector.probe(scope);
  return {
    f,
    issuer,
    resource,
    store,
    server,
    record,
    scope,
    connector,
    start,
    probe,
    code,
    verifier: () => verifier,
    audience: () => audience,
    warnings,
    emit,
    values,
    access,
    refresh,
  };
}

it.each([true, false])(
  "被动 401 不注册；主动 PKCE 回调、资源绑定、静默刷新与失效（PRM=%s）",
  async (prm) => {
    const x = await fixture();
    x.f.prm = prm;
    const session = await x.connector.open(x.scope);
    close.push(() => session.close());
    await session.startup();
    await session.prepareTurn?.();
    expect(session.status()[0]?.state).toBe("auth_required");
    expect(x.warnings).toHaveBeenCalledTimes(1);
    expect(x.f.registers).toBe(0);
    const login = await x.start();
    close.push(async () => login.cancel());
    const url = new URL(login.authorizeUrl);
    expect(x.f.registers).toBe(1);
    expect(url.searchParams.get("resource")).toBe(x.resource);
    const callback = new URL(url.searchParams.get("redirect_uri") ?? "");
    callback.searchParams.set("code", x.code);
    callback.searchParams.set("state", "wrong");
    expect((await fetch(callback)).status).toBe(400);
    callback.searchParams.set("state", url.searchParams.get("state") ?? "");
    expect((await fetch(callback)).status).toBe(200);
    await login.completion;
    await session.reconnectOAuth?.("mcp-oauth/app/github/account");
    expect(session.status()[0]?.state).toBe("ready");
    expect([...x.values.keys()]).toEqual(["mcp-oauth/app/github/account"]);
    expect(
      await fetch(callback).then(
        (r) => r.status,
        () => 400,
      ),
    ).toBe(400);
    expect(x.verifier().length).toBeGreaterThan(40);
    expect(createHash("sha256").update(x.verifier()).digest("base64url")).toBe(
      url.searchParams.get("code_challenge"),
    );
    expect(x.audience()).toBe(x.resource);
    expect(await x.probe()).toMatchObject({ ok: true, tools: [{ name: "echo" }] });
    x.f.expired = true;
    expect((await x.probe()).ok).toBe(true);
    expect(x.f.refreshes).toBe(1);
    x.f.invalid = true;
    x.f.expired = true;
    session.applyPendingTools();
    const echo = session.tools()[0];
    if (!echo) throw new Error("missing reconnected tool");
    const ctx = { signal: new AbortController().signal, callId: "expired" } as ToolContext;
    await echo.execute({}, ctx);
    expect(session.status()[0]?.state).toBe("auth_required");
    await echo.execute({}, ctx);
    expect(x.warnings).toHaveBeenCalledTimes(2);
    const result = await x.probe();
    expect(result).toMatchObject({ ok: false, error: { code: "auth_required" } });
    expect(x.f.registers).toBe(1);
    expect([...x.values.values()].some((v) => v.includes(x.refresh))).toBe(false);
    const visible = JSON.stringify([
      result,
      x.warnings.mock.calls,
      x.emit.mock.calls,
      x.record.mock.calls,
    ]);
    for (const secret of [x.access, x.refresh, x.code, x.verifier()])
      expect(visible.includes(secret)).toBe(false);
  },
);

it.each(["dcr", "pkce", "badResource"] as const)("主动登录拒绝不兼容的 %s", async (mode) => {
  const x = await fixture();
  if (mode === "badResource") x.f.badResource = true;
  else x.f[mode] = false;
  await x.probe();
  await expect(x.start()).rejects.toThrow();
  expect(x.f.registers).toBe(0);
});

it("静态 Authorization 优先；即使服务器发布发现信息也不进入登录态", async () => {
  const x = await fixture();
  const server = { ...x.server, headers: { aUthOrIzAtIoN: "static" } };
  expect((await x.connector.probe({ ...x.scope, servers: [server] })).needsLogin).not.toBe(true);
  await expect(x.connector.startLogin(server, x.store, process.cwd())).rejects.toThrow();
  expect(x.f.registers).toBe(0);
});

it("拒绝不安全的存储、并发登录；取消后可重新登录", async () => {
  const x = await fixture();
  await x.probe();
  for (const store of [
    { ...x.store, backend: () => "none" as const },
    { ...x.store, storage: () => "plaintext" as const },
  ])
    await expect(x.connector.startLogin(x.server, store, process.cwd())).rejects.toMatchObject({
      code: "storage",
    });
  expect(x.f.registers).toBe(0);
  const login = await x.start();
  await expect(x.start()).rejects.toThrow("正在登录");
  login.cancel();
  await expect(login.completion).rejects.toMatchObject({ code: "cancelled" });
  const next = await x.start();
  next.cancel();
});

it("同名插件不使用用户令牌；改地址及退出删除客户端和令牌", async () => {
  const x = await fixture();
  const k = "mcp-oauth/app/github/account",
    p = "mcp-oauth/plugin/nocturne%3Aone%40local/github/account";
  const plugin = { ...x.server, origin: "plugin" as const, pluginId: "nocturne:one@local" };
  x.values.set(
    k,
    JSON.stringify({
      url: x.resource,
      client: { client_id: "local-client" },
      tokens: { access_token: x.access },
    }),
  );
  expect((await x.connector.probe({ ...x.scope, servers: [plugin] })).needsLogin).toBe(true);
  expect(x.f.registers).toBe(0);
  expect((await x.probe()).ok).toBe(true);
  x.values.set(p, x.values.get(k) ?? "");
  await x.connector.logout(plugin, x.store, process.cwd());
  expect(x.values.has(p)).toBe(false);
  expect(x.values.has(k)).toBe(true);
  expect(
    (
      await x.connector.oauthStatus(
        { ...x.server, url: x.resource + "/changed" },
        x.store,
        process.cwd(),
      )
    ).loggedIn,
  ).toBe(false);
  expect(x.values.has(k)).toBe(false);
});
