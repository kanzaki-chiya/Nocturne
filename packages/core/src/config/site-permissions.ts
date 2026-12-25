import { normalizeSite } from "../protocol/index.js";
import type { PermissionAction, PermissionRule } from "../protocol/index.js";
import { fsErrorCode, type Platform } from "../platform/index.js";
import { enqueueConfigWrite, writeJsonAtomic } from "./files.js";
import { parseConfigFile } from "./schema.js";

/** 用户层网站规则（ADR-0155 第 5 节）；存法与软件规则相同。 */
export interface SitePermissionStore {
  list(): PermissionRule[];
  /** action 为 undefined 时移除；site 为 `*` 时表示其他网站 */
  set(site: string, action: PermissionAction | undefined): Promise<void>;
  subscribe(listener: () => void): () => void;
}

export function createSitePermissions(
  platform: Platform,
  home: string,
  initial: readonly PermissionRule[],
): SitePermissionStore {
  const file = platform.paths.join(home, "config.json");
  async function read(): Promise<Record<string, unknown>> {
    try {
      return JSON.parse(await platform.fs.readTextFile(file)) as Record<string, unknown>;
    } catch (error) {
      if (fsErrorCode(error) === "ENOENT") return {};
      throw error;
    }
  }
  const rulesOf = (raw: Record<string, unknown>) =>
    parseConfigFile(raw, file).permissions?.rules ?? [];
  let rules = initial.filter((rule) => rule.kind === "site");
  const listeners = new Set<() => void>();
  return {
    list: () => rules.map((rule) => ({ ...rule })),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async set(input, action) {
      const site = normalizeSite(input);
      if (site === undefined) throw new Error("无效的网站主机名");
      await enqueueConfigWrite(platform.fs, async () => {
        const raw = await read();
        const previous = rulesOf(raw);
        const sites = previous.filter(
          (rule) => rule.kind === "site" && (normalizeSite(rule.pattern) ?? rule.pattern) !== site,
        );
        if (action !== undefined) sites.push({ kind: "site", pattern: site, action });
        // 后写优先：「其他网站」排在最前，具体网站才能覆盖它
        sites.sort((a, b) => Number(b.pattern === "*") - Number(a.pattern === "*"));
        const permissions = raw.permissions as Record<string, unknown> | undefined;
        await writeJsonAtomic(platform.fs, platform.paths, file, {
          ...raw,
          permissions: {
            ...permissions,
            rules: [...previous.filter((rule) => rule.kind !== "site"), ...sites],
          },
        });
        rules = sites;
      });
      for (const listener of listeners) listener();
    },
  };
}
