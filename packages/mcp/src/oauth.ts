import { randomBytes } from "node:crypto";
import {
  auth,
  discoverOAuthServerInfo,
  extractWWWAuthenticateParams,
  refreshAuthorization,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InvalidGrantError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import {
  checkResourceAllowed,
  resourceUrlFromServerUrl,
} from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  createLoginLifecycle,
  mcpOAuthKey,
  openLoginLoopback,
  ProviderLoginError,
  type CredentialStore,
  type McpServerConfig,
  type LoginSession,
} from "@nocturne/core";

interface Account {
  url: string;
  issuer: string;
  client: OAuthClientInformationMixed;
  tokens?: OAuthTokens | undefined;
}
interface Challenge {
  url: string;
  scope?: string;
  resourceMetadataUrl?: URL;
}

export function usesOAuth(cfg: McpServerConfig) {
  return (
    cfg.type === "http" &&
    !!cfg.url &&
    cfg.origin !== "host" &&
    !Object.keys(cfg.headers ?? {}).some((h) => h.toLowerCase() === "authorization")
  );
}

function endpoint(value: string | URL, server: URL) {
  const url = new URL(value);
  const local = (s: URL) => ["localhost", "127.0.0.1", "[::1]"].includes(s.hostname);
  if (
    url.username ||
    url.password ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && local(url) && local(server)))
  )
    throw new ProviderLoginError("network");
  return url;
}

function resource(server: string | URL, advertised?: string) {
  const canonical = resourceUrlFromServerUrl(server);
  if (!advertised) return canonical;
  const url = new URL(advertised);
  if (
    url.hash ||
    url.username ||
    url.password ||
    !checkResourceAllowed({ requestedResource: canonical, configuredResource: url })
  )
    throw new ProviderLoginError("identity");
  return url;
}

function oauthFetch(server: URL, signal: AbortSignal) {
  return (input: string | URL, init?: RequestInit) =>
    fetch(endpoint(input, server), { ...init, signal, redirect: "error" });
}

function validate(info: OAuthDiscoveryState, server: URL) {
  const metadata = info.authorizationServerMetadata;
  if (!metadata) throw new ProviderLoginError("unsupported");
  if (new URL(metadata.issuer).href !== new URL(info.authorizationServerUrl).href)
    throw new ProviderLoginError("identity");
  endpoint(metadata.authorization_endpoint, server);
  endpoint(metadata.token_endpoint, server);
  if (metadata.registration_endpoint) endpoint(metadata.registration_endpoint, server);
  resource(server, info.resourceMetadata?.resource);
  return metadata;
}

export class McpOAuth {
  private challenges = new Map<string, Challenge>();
  private pending = new Map<string, () => void>();
  private refreshing = new Map<string, Promise<OAuthTokens>>();
  private generation = new Map<string, number>();
  key(cfg: McpServerConfig, workspace: string) {
    return mcpOAuthKey(cfg.origin, cfg.name, workspace, cfg.pluginId);
  }
  private permitted(store: CredentialStore, key: string) {
    return !["none", "plaintext"].includes(store.backend()) && store.storage?.(key) !== "plaintext";
  }
  private async account(
    store: CredentialStore | undefined,
    key: string,
    url: string,
  ): Promise<Account | undefined> {
    if (!store || !this.permitted(store, key)) return;
    const raw = await store.get(key);
    if (!raw) return;
    let account: Account;
    try {
      account = JSON.parse(raw) as Account;
    } catch {
      throw new ProviderLoginError("storage");
    }
    if (account.url === url) return account;
    this.invalidate(key);
    await store.delete(key);
    return undefined;
  }
  private invalidate(key: string) {
    this.generation.set(key, (this.generation.get(key) ?? 0) + 1);
    this.pending.get(key)?.();
    this.challenges.delete(key);
  }
  async logout(cfg: McpServerConfig, store: CredentialStore, workspace: string) {
    const key = this.key(cfg, workspace);
    this.invalidate(key);
    await store.delete(key);
  }
  invalidateMatching(keyOrPrefix: string) {
    if (!keyOrPrefix.endsWith("/")) {
      this.invalidate(keyOrPrefix);
      return;
    }
    for (const key of new Set([
      ...this.pending.keys(),
      ...this.refreshing.keys(),
      ...this.challenges.keys(),
    ]))
      if (key.startsWith(keyOrPrefix)) this.invalidate(key);
  }
  async status(cfg: McpServerConfig, store: CredentialStore, workspace: string) {
    const key = this.key(cfg, workspace);
    const old = this.challenges.get(key);
    if (old && old.url !== cfg.url) this.invalidate(key);
    const account = await this.account(store, key, cfg.url ?? "");
    return {
      loggedIn: usesOAuth(cfg) && !!account?.tokens && this.challenges.get(key)?.url !== cfg.url,
      needsLogin: usesOAuth(cfg) && this.challenges.get(key)?.url === cfg.url,
    };
  }
  passive(
    cfg: McpServerConfig,
    workspace: string,
    store: CredentialStore | undefined,
    signal: AbortSignal,
    mask: (value: string) => void,
  ) {
    const address = cfg.url;
    if (!address) throw new ProviderLoginError("missing");
    const key = this.key(cfg, workspace),
      server = new URL(address);
    const get = async () => {
      const a = await this.account(store, key, address);
      if (a?.tokens) {
        mask(a.tokens.access_token);
        if (a.tokens.refresh_token) mask(a.tokens.refresh_token);
      }
      return a;
    };
    const denied = () => {
      throw new ProviderLoginError("unsupported");
    };
    const provider: OAuthClientProvider = {
      redirectUrl: undefined,
      clientMetadata: { redirect_uris: [] },
      tokens: async () => (await get())?.tokens,
      clientInformation: denied,
      saveTokens: denied,
      saveCodeVerifier: denied,
      codeVerifier: denied,
      redirectToAuthorization: denied,
    };
    return {
      provider,
      required: () => this.challenges.get(key)?.url === cfg.url,
      challenge: async (response: Response) => {
        const c = extractWWWAuthenticateParams(response);
        const fetchFn = oauthFetch(server, signal);
        try {
          const info = await discoverOAuthServerInfo(server, { ...c, fetchFn });
          const metadata = validate(info, server);
          const account = await get();
          signal.throwIfAborted();
          this.challenges.set(key, { ...c, url: address });
          if (!store || !account?.tokens?.refresh_token || account.issuer !== metadata.issuer)
            throw new ProviderLoginError("exchange");
          const generation = this.generation.get(key);
          const refreshToken = account.tokens.refresh_token;
          let refresh = this.refreshing.get(key);
          if (!refresh) {
            refresh = (async () => {
              try {
                const tokens = await refreshAuthorization(info.authorizationServerUrl, {
                  metadata,
                  clientInformation: account.client,
                  refreshToken,
                  resource: resource(server, info.resourceMetadata?.resource),
                  fetchFn,
                });
                signal.throwIfAborted();
                if (generation !== this.generation.get(key))
                  throw new ProviderLoginError("cancelled");
                await store.set(key, JSON.stringify({ ...account, tokens }));
                return tokens;
              } catch (error) {
                if (error instanceof InvalidGrantError && generation === this.generation.get(key))
                  await store.set(key, JSON.stringify({ ...account, tokens: undefined }));
                throw new ProviderLoginError("exchange");
              }
            })();
            this.refreshing.set(key, refresh);
          }
          try {
            const tokens = await refresh;
            mask(tokens.access_token);
            if (tokens.refresh_token) mask(tokens.refresh_token);
            return tokens.access_token;
          } finally {
            if (this.refreshing.get(key) === refresh) this.refreshing.delete(key);
          }
        } catch {
          throw new Error(
            this.challenges.get(key)?.url === cfg.url ? "需要登录" : "无法发现授权服务",
          );
        }
      },
      ready: () => {
        if (this.challenges.get(key)?.url === cfg.url) this.challenges.delete(key);
      },
    };
  }
  async start(
    cfg: McpServerConfig,
    store: CredentialStore,
    workspace: string,
  ): Promise<LoginSession> {
    const key = this.key(cfg, workspace);
    const challenge = this.challenges.get(key);
    if (!usesOAuth(cfg) || !challenge || challenge.url !== cfg.url)
      throw new ProviderLoginError("unsupported");
    if (!this.permitted(store, key)) throw new ProviderLoginError("storage");
    if (this.pending.has(key)) throw new Error("该服务器正在登录");
    const life = createLoginLifecycle(),
      server = new URL(challenge.url),
      fetchFn = oauthFetch(server, life.signal);
    this.pending.set(key, life.cancel);
    life.addCleanup(() => this.pending.delete(key));
    try {
      const info = await discoverOAuthServerInfo(server, { ...challenge, fetchFn });
      const metadata = validate(info, server);
      if (!metadata.code_challenge_methods_supported?.includes("S256"))
        throw new ProviderLoginError("unsupported");
      const old = await this.account(store, key, challenge.url);
      let client = old?.issuer === metadata.issuer ? old.client : undefined;
      if (!client && !metadata.registration_endpoint) throw new ProviderLoginError("unsupported");
      const state = randomBytes(32).toString("base64url");
      let verifier = "",
        authorizeUrl = "";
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
          const codes = url.searchParams.getAll("code");
          const code = codes[0];
          if (codes.length !== 1 || !code || code.length > 4096 || /\s/.test(code)) return false;
          void life
            .run(async () => {
              await transport.finishAuth(code);
              this.challenges.delete(key);
              return { providerId: cfg.name };
            })
            .catch(() => undefined);
          return true;
        },
      });
      life.addCleanup(loop.close);
      // Each interactive attempt has a fresh loopback port. Re-register when the old redirect URI is no longer valid.
      if (
        client &&
        "redirect_uris" in client &&
        Array.isArray(client.redirect_uris) &&
        !client.redirect_uris.includes(loop.callbackUrl) &&
        metadata.registration_endpoint
      )
        client = undefined;
      const provider: OAuthClientProvider = {
        redirectUrl: loop.callbackUrl,
        clientMetadata: {
          client_name: "Nocturne",
          redirect_uris: [loop.callbackUrl],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        },
        state: () => state,
        discoveryState: () => info,
        validateResourceURL: (s, r) => Promise.resolve(resource(s, r)),
        clientInformation: () => client,
        saveClientInformation: (c) => {
          client = c;
        },
        tokens: () => undefined,
        saveTokens: async (tokens) => {
          life.signal.throwIfAborted();
          if (!client) throw new ProviderLoginError("storage");
          await store.set(
            key,
            JSON.stringify({
              url: challenge.url,
              issuer: metadata.issuer,
              client,
              tokens,
            } satisfies Account),
          );
        },
        saveCodeVerifier: (v) => {
          verifier = v;
        },
        codeVerifier: () => verifier,
        redirectToAuthorization: (url) => {
          authorizeUrl = endpoint(url, server).href;
        },
      };
      life.addCleanup(() => {
        verifier = "";
      });
      const transport = new StreamableHTTPClientTransport(server, {
        authProvider: provider,
        fetch: fetchFn,
      });
      if (
        (await auth(provider, { serverUrl: server, ...challenge, fetchFn })) !== "REDIRECT" ||
        !authorizeUrl
      )
        throw new ProviderLoginError("exchange");
      life.signal.throwIfAborted();
      return {
        authorizeUrl,
        expiresAt: life.expiresAt,
        manualInput: "none",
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
