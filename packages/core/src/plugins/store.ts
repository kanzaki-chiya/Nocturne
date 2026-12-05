/**
 * `<NOCTURNE_HOME>/plugins.json` 读写（与 mcp.json 等共用 config 写队列与原子写）。
 * 格式：
 * - 非内置插件启用：{ "enabled": true, "hash": "sha256:..." }
 * - 内置插件停用：{ "enabled": false }（默认开启，重新开启时删除条目）
 */
import { enqueueConfigWrite, writeJsonAtomic } from "../config/files.js";
import type { Platform } from "../platform/index.js";

export type StoredPluginEntry = ({ enabled: true; hash: string } | { enabled: false }) & {
  installation?: { commit: string; catalogCommit: string; version?: string | undefined };
  values?: Record<string, string | number | boolean | string[]>;
  sensitiveKeys?: string[];
};

export interface PluginStoreReadResult {
  entries: Map<string, StoredPluginEntry>;
  warnings: string[];
}

const HASH_RE = /^sha256:[0-9a-f]{64}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createPluginStore(platform: Platform, nocturneHome: string) {
  const { fs, paths } = platform;
  const filePath = paths.join(nocturneHome, "plugins.json");

  async function readState(): Promise<PluginStoreReadResult> {
    const entries = new Map<string, StoredPluginEntry>();
    const warnings: string[] = [];
    if (!(await fs.exists(filePath))) return { entries, warnings };

    let raw: unknown;
    try {
      raw = JSON.parse(await fs.readTextFile(filePath));
    } catch {
      warnings.push(`plugins_config_invalid：${filePath} 不是合法 JSON，已忽略`);
      return { entries, warnings };
    }
    if (!isPlainObject(raw) || raw.version !== 1 || !isPlainObject(raw.plugins)) {
      warnings.push(`plugins_config_invalid：${filePath} 损坏或版本不符，已忽略`);
      return { entries, warnings };
    }
    for (const [id, item] of Object.entries(raw.plugins)) {
      if (!isPlainObject(item)) {
        warnings.push(`plugins_config_invalid：${filePath} 中条目 ${id} 无效，已忽略`);
        continue;
      }
      const installation = item.installation;
      const extra = {
        ...(isPlainObject(installation) &&
        typeof installation.commit === "string" &&
        typeof installation.catalogCommit === "string"
          ? {
              installation: {
                commit: installation.commit,
                catalogCommit: installation.catalogCommit,
                version:
                  typeof installation.version === "string" ? installation.version : undefined,
              },
            }
          : {}),
        ...(isPlainObject(item.values)
          ? {
              values: Object.fromEntries(
                Object.entries(item.values).filter(
                  (kv): kv is [string, string | number | boolean | string[]] => {
                    const v = kv[1];
                    return (
                      typeof v === "string" ||
                      typeof v === "number" ||
                      typeof v === "boolean" ||
                      (Array.isArray(v) && v.every((s) => typeof s === "string"))
                    );
                  },
                ),
              ),
            }
          : {}),
        ...(Array.isArray(item.sensitiveKeys) &&
        item.sensitiveKeys.every((k) => typeof k === "string")
          ? { sensitiveKeys: item.sensitiveKeys }
          : {}),
      };
      if (item.enabled === false) {
        entries.set(id, { ...extra, enabled: false });
        continue;
      }
      if (item.enabled === true && typeof item.hash === "string" && HASH_RE.test(item.hash)) {
        entries.set(id, { ...extra, enabled: true, hash: item.hash });
        continue;
      }
      warnings.push(`plugins_config_invalid：${filePath} 中条目 ${id} 无效，已忽略`);
    }
    return { entries, warnings };
  }

  async function writeEntries(entries: Map<string, StoredPluginEntry>): Promise<void> {
    const sorted = Object.fromEntries(
      [...entries.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    await writeJsonAtomic(fs, paths, filePath, { version: 1, plugins: sorted }, { dirMode: 0o700 });
  }

  async function setEnabled(
    id: string,
    enabled: boolean,
    computeHash?: () => Promise<string>,
    options?: { builtin?: boolean | undefined },
  ): Promise<void> {
    await enqueueConfigWrite(fs, async () => {
      const { entries } = await readState();
      if (options?.builtin === true) {
        if (enabled) {
          entries.delete(id);
        } else {
          entries.set(id, { enabled: false });
        }
      } else if (enabled) {
        if (!computeHash) throw new Error("启用插件需要计算哈希");
        const hash = await computeHash();
        entries.set(id, { ...entries.get(id), enabled: true, hash });
      } else {
        const old = entries.get(id);
        if (old?.installation || old?.values || old?.sensitiveKeys) {
          const { enabled: _enabled, ...rest } = old;
          entries.set(id, { ...rest, enabled: false });
        } else entries.delete(id);
      }
      await writeEntries(entries);
    });
  }

  async function restoreEntry(id: string, entry: StoredPluginEntry): Promise<void> {
    await enqueueConfigWrite(fs, async () => {
      const { entries } = await readState();
      entries.set(id, entry);
      await writeEntries(entries);
    });
  }

  async function removeEntry(id: string) {
    await enqueueConfigWrite(fs, async () => {
      const { entries } = await readState();
      if (entries.delete(id)) await writeEntries(entries);
    });
  }
  return { filePath, readState, setEnabled, restoreEntry, removeEntry };
}
