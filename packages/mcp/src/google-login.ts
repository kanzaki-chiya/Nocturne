import { createHash, randomBytes } from "node:crypto";
import {
  createLoginLifecycle,
  mcpOAuthKey,
  openLoginLoopback,
  ProviderLoginError,
  type CredentialStore,
  type LoginSession,
} from "@nocturne/core";

export interface GoogleClient {
  clientId: string;
  clientSecret: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}
const issuer = "https://accounts.google.com";
const authorize = issuer + "/o/oauth2/v2/auth";
const tokenUrl = "https://oauth2.googleapis.com/token";
const prefix = "https://www.googleapis.com/auth/";
export const services = [
  {
    id: "gmail",
    name: "Gmail",
    url: "https://gmailmcp.googleapis.com/mcp/v1",
    groups: [
      {
        scope: prefix + "gmail.readonly",
        read: ["search_threads", "get_thread", "get_message", "list_labels"],
        write: [],
      },
      {
        scope: prefix + "gmail.compose",
        read: ["list_drafts", "get_draft"],
        write: ["create_draft", "update_draft", "send_message", "reply"],
      },
    ],
  },
  {
    id: "calendar",
    name: "Google 日历",
    url: "https://calendarmcp.googleapis.com/mcp/v1",
    groups: [
      { scope: prefix + "calendar.calendarlist.readonly", read: ["list_calendars"], write: [] },
      {
        scope: prefix + "calendar.events",
        read: ["list_events", "get_event", "search_events", "suggest_time"],
        write: ["create_event", "update_event", "delete_event", "respond_to_event"],
      },
    ],
  },
];
export type Service = (typeof services)[number];
interface Tokens {
  access: string;
  refresh?: string | undefined;
  scopes: string[];
  expires: number;
}
function serviceFor(id: string) {
  const s = services.find((item) => item.id === id);
  if (!s) throw new ProviderLoginError("unsupported");
  return s;
}
function key(s: Service) {
  return mcpOAuthKey("builtin", s.id, "");
}
function secure(store: CredentialStore, s: Service) {
  return (
    !["none", "plaintext"].includes(store.backend()) && store.storage?.(key(s)) !== "plaintext"
  );
}
async function stored(s: Service, store: CredentialStore): Promise<Tokens | undefined> {
  if (!secure(store, s)) return;
  const raw = await store.get(key(s));
  if (!raw) return;
  try {
    return JSON.parse(raw) as Tokens;
  } catch {
    throw new ProviderLoginError("storage");
  }
}
export class GoogleLogin {
  private pending = new Map<string, () => void>();
  private refreshing = new Map<string, Promise<Tokens>>();
  private revisions = new Map<string, number>();
  private writes = new Map<string, Promise<void>>();
  constructor(private readonly client: GoogleClient) {}
  revision(s: Service) {
    return this.revisions.get(s.id) ?? 0;
  }
  private async save(s: Service, store: CredentialStore, revision: number, tokens?: Tokens) {
    const work = (this.writes.get(s.id) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        if (this.revision(s) !== revision) throw new ProviderLoginError("cancelled");
        if (tokens) await store.set(key(s), JSON.stringify(tokens));
        else await store.delete(key(s));
        this.revisions.set(s.id, revision + 1);
      });
    this.writes.set(s.id, work);
    await work;
  }
  async savedScopes(s: Service, store: CredentialStore) {
    return (await stored(s, store))?.scopes ?? [];
  }
  async status(s: Service, store: CredentialStore) {
    const loggedIn = !!(await stored(s, store))?.access;
    return { loggedIn, needsLogin: !loggedIn };
  }
  async logout(id: string, store: CredentialStore) {
    const s = serviceFor(id);
    this.pending.get(id)?.();
    this.refreshing.delete(id);
    const version = this.revision(s) + 1;
    this.revisions.set(id, version);
    await this.save(s, store, version);
  }
  private async request(url: string, init: RequestInit) {
    try {
      return await (this.client.fetch ?? fetch)(url, { ...init, redirect: "error" });
    } catch {
      throw new ProviderLoginError("network");
    }
  }
  private async exchange(
    s: Service,
    store: CredentialStore,
    params: Record<string, string>,
    signal: AbortSignal,
    revision: number,
    old?: Tokens,
  ) {
    const res = await this.request(tokenUrl, {
      method: "POST",
      body: new URLSearchParams({
        ...params,
        client_id: this.client.clientId,
        client_secret: this.client.clientSecret,
      }),
      signal,
    });
    const data = (await res.json().catch(() => undefined)) as
      | {
          access_token?: string;
          refresh_token?: string;
          expires_in?: number;
          scope?: string;
          error?: string;
        }
      | undefined;
    signal.throwIfAborted();
    if (!res.ok || !data?.access_token) {
      if (old && res.status === 400 && data?.error === "invalid_grant")
        await this.save(s, store, revision);
      throw new ProviderLoginError(res.status >= 500 ? "network" : "exchange");
    }
    const granted = data.scope?.split(/\s+/u) ?? old?.scopes ?? [];
    const scopes = s.groups.map((g) => g.scope).filter((scope) => granted.includes(scope));
    if (!scopes.length) {
      if (old) await this.save(s, store, revision);
      throw new ProviderLoginError("exchange");
    }
    const tokens = {
      access: data.access_token,
      refresh: data.refresh_token ?? old?.refresh,
      scopes,
      expires: Date.now() + 1000 * (data.expires_in ?? 3600),
    };
    await this.save(s, store, revision, tokens);
    return tokens;
  }
  async tokens(s: Service, store: CredentialStore, refused?: string) {
    const version = this.revision(s);
    const old = await stored(s, store);
    if (!old?.access) return;
    if (refused !== old.access && old.expires > Date.now() + 10000) return old;
    if (!old.refresh) {
      await this.save(s, store, version);
      return;
    }
    const running = this.refreshing.get(s.id);
    if (running) return running;
    const promise = this.exchange(
      s,
      store,
      { grant_type: "refresh_token", refresh_token: old.refresh },
      AbortSignal.timeout(15000),
      version,
      old,
    );
    this.refreshing.set(s.id, promise);
    try {
      return await promise;
    } finally {
      if (this.refreshing.get(s.id) === promise) this.refreshing.delete(s.id);
    }
  }
  async startLogin(id: string, store: CredentialStore): Promise<LoginSession> {
    const s = serviceFor(id);
    if (!secure(store, s)) throw new ProviderLoginError("storage");
    if (this.pending.has(id)) throw new Error("该服务器正在登录");
    const life = createLoginLifecycle();
    this.pending.set(id, life.cancel);
    life.addCleanup(() => this.pending.delete(id));
    try {
      const metadata = async (url: string) => {
        const r = await this.request(url, {
          signal: AbortSignal.any([life.signal, AbortSignal.timeout(15000)]),
        });
        if (!r.ok) throw new ProviderLoginError("network");
        return (await r.json()) as Record<string, unknown>;
      };
      const resource = await metadata(
        new URL("/.well-known/oauth-protected-resource/mcp/v1", s.url).href,
      );
      if (
        resource.resource !== s.url ||
        !Array.isArray(resource.authorization_servers) ||
        resource.authorization_servers.length !== 1 ||
        (resource.authorization_servers[0] !== issuer &&
          resource.authorization_servers[0] !== issuer + "/")
      )
        throw new ProviderLoginError("identity");
      const info = await metadata(issuer + "/.well-known/openid-configuration");
      if (
        info.issuer !== issuer ||
        info.authorization_endpoint !== authorize ||
        info.token_endpoint !== tokenUrl
      )
        throw new ProviderLoginError("identity");
      if (
        !Array.isArray(info.code_challenge_methods_supported) ||
        !info.code_challenge_methods_supported.includes("S256") ||
        !Array.isArray(info.token_endpoint_auth_methods_supported) ||
        !info.token_endpoint_auth_methods_supported.includes("client_secret_post")
      )
        throw new ProviderLoginError("unsupported");
      const state = randomBytes(32).toString("base64url"),
        verifier = randomBytes(48).toString("base64url");
      const loop = await openLoginLoopback({
        state,
        path: "/callback",
        dualStack: false,
        accept: (url) => {
          if (!life.accepting) return false;
          if (url.searchParams.has("error")) {
            setImmediate(() => {
              life.fail(new ProviderLoginError("exchange"));
            });
            return true;
          }
          const codes = url.searchParams.getAll("code"),
            code = codes[0];
          if (codes.length !== 1 || !code || code.length > 4096 || /\s/u.test(code)) return false;
          void life
            .run(async () => {
              await this.exchange(
                s,
                store,
                {
                  grant_type: "authorization_code",
                  code,
                  redirect_uri: loop.callbackUrl,
                  code_verifier: verifier,
                },
                life.signal,
                this.revision(s),
              );
              return { providerId: id };
            })
            .catch(() => undefined);
          return true;
        },
      });
      life.addCleanup(loop.close);
      life.signal.throwIfAborted();
      const query = new URLSearchParams({
        client_id: this.client.clientId,
        redirect_uri: loop.callbackUrl,
        response_type: "code",
        state,
        scope: s.groups.map((g) => g.scope).join(" "),
        access_type: "offline",
        prompt: "consent",
        code_challenge_method: "S256",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      });
      return {
        authorizeUrl: authorize + "?" + query.toString(),
        manualInput: "none",
        expiresAt: life.expiresAt,
        cancel: life.cancel,
        completion: life.completion,
        submitManual: () => Promise.reject(new ProviderLoginError("input")),
      };
    } catch (e) {
      const error = e instanceof ProviderLoginError ? e : new ProviderLoginError("exchange");
      life.fail(error);
      throw error;
    }
  }
}
