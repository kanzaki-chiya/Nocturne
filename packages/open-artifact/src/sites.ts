import { api, readDaemon } from "@openartifactsai/harness-kit";
import { httpAllowance } from "@openartifactsai/protocol";
import type {
  OpenArtifactSite,
  OpenArtifactSitesRequest,
  OpenArtifactSitesResult,
} from "@nocturne/core/protocol";

export type SiteApi = (method: string, body?: Record<string, unknown>) => Promise<unknown>;

export function daemonSiteApi(home: string | undefined): SiteApi {
  return async (method, body) => {
    const daemon = await readDaemon(home);
    if (daemon === null) throw new Error("Open Artifact 未连接");
    return api(daemon, method, body, { signal: AbortSignal.timeout(15_000) });
  };
}

export function siteOrigin(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.hostname.includes("*")) return undefined;
    if (
      url.protocol === "https:" ||
      (url.protocol === "http:" && httpAllowance(url.hostname) !== "refused")
    ) {
      return url.origin;
    }
  } catch {
    // Invalid URL.
  }
  return undefined;
}

function siteName(host: string, used: Set<string>): string {
  const label = (new URL(host).hostname.split(".")[0] ?? "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+/, "")
    .slice(0, 28);
  const word = label === "" ? "web" : label;
  let name = word;
  for (let index = 2; used.has(name.toLowerCase()); index++) name = `${word}-${index}`;
  return name;
}

export function createSites(call: SiteApi) {
  async function request<T>(method: string, body?: Record<string, unknown>): Promise<T> {
    const result = await call(method, body);
    if (result && typeof result === "object" && "code" in result && "message" in result) {
      // OAuth failures can contain host-supplied text. Keep those details off Nocturne's channels.
      if (method === "remotes.add" || method === "remotes.add.wait") throw new Error("连接失败");
      throw new Error(String(result.message));
    }
    return result as T;
  }

  async function list() {
    const { remotes, cloud } = await request<{
      remotes: { name: string; host: string; signedIn: boolean; default?: boolean }[];
      cloud?: { default?: string | null };
    }>("remotes");
    const sites: OpenArtifactSite[] = [];
    for (const remote of remotes) {
      const origin = siteOrigin(remote.host);
      if (origin && remote.signedIn) {
        sites.push({
          name: remote.name,
          origin,
          isDefault: cloud?.default === remote.name || remote.default === true,
        });
      }
    }
    return { sites, remotes };
  }

  return {
    async origins(): Promise<string[]> {
      return [...new Set((await list()).sites.map((site) => site.origin))];
    },
    async update(input: OpenArtifactSitesRequest): Promise<OpenArtifactSitesResult> {
      switch (input.action) {
        case "connect": {
          const raw = input.address.trim();
          if (!raw) throw new Error("地址无效");
          let host = siteOrigin(raw);
          if (!host && !raw.includes("://")) {
            host = siteOrigin(`http://${raw}`) ?? siteOrigin(`https://${raw}`);
          }
          if (!host) throw new Error("地址无效");
          const { remotes, sites } = await list();
          if (sites.some((site) => site.origin === host)) return { sites };
          const name =
            remotes.find((remote) => siteOrigin(remote.host) === host)?.name ??
            siteName(host, new Set(remotes.map((remote) => remote.name.toLowerCase())));
          const { opened, user_code, warning } = await request<{
            opened: boolean;
            user_code?: string;
            warning?: string;
          }>("remotes.add", { name, host, browse: true });
          if (!opened) {
            await request("remotes.add.cancel", { name });
            if (warning !== undefined) return { sites, warning };
            throw new Error("连接失败");
          }
          return {
            sites,
            pending: name,
            ...(user_code === undefined ? {} : { userCode: user_code }),
            ...(warning === undefined ? {} : { warning }),
          };
        }
        case "wait": {
          const { status } = await request<{ status: "pending" | "done" }>("remotes.add.wait", {
            name: input.name,
            ms: 5_000,
          });
          return {
            sites: (await list()).sites,
            ...(status === "pending" ? { pending: input.name } : {}),
          };
        }
        case "cancel":
          await request("remotes.add.cancel", { name: input.name });
          break;
        case "disconnect":
          await request("remotes.remove", { name: input.name });
          break;
        case "default":
          await request("cloud.settings", { default: input.name });
          break;
        case "list":
          break;
      }
      return { sites: (await list()).sites };
    },
  };
}
