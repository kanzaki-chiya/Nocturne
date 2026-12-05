import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { isPlainObject } from "./discovery.js";

export type Manifest = Record<string, unknown>;
export type MarketEntry = Manifest & { name: string; source: unknown };
export function safeMarketName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    /^[a-z0-9-]+$/.test(name) &&
    !["local", "builtin"].includes(name) &&
    safeComponent(name)
  );
}
export function safeComponent(s: string) {
  return (
    !!s &&
    !/[\\/:*?"<>|\p{Cc}]/u.test(s) &&
    !/[ .]$/.test(s) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)
  );
}
export async function resolveMarketPath(
  root: string,
  value: string,
  pluginRoot?: string,
): Promise<string> {
  if (value !== "." && !value.startsWith("./")) {
    if (pluginRoot === undefined || !safeComponent(value)) throw new Error("无效的相对路径");
    const base = await resolveMarketPath(root, pluginRoot);
    return resolveMarketPath(base, `./${value}`);
  }
  const parts = value.split("/").filter((s) => s !== "" && s !== ".");
  if (parts.some((p) => !safeComponent(p))) throw new Error("路径不可越出市场目录");
  const base = await realpath(root);
  const target = await realpath(path.resolve(base, ...parts));
  const rel = path.relative(base, target);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))
    throw new Error("真实路径越出市场目录");
  return target;
}

export async function readMarketManifest(root: string) {
  for (const [format, file] of [
    ["claude", "./.claude-plugin/marketplace.json"],
    ["codex", "./.agents/plugins/marketplace.json"],
  ] as const) {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(await resolveMarketPath(root, file), "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    if (
      !isPlainObject(raw) ||
      !safeMarketName(raw.name) ||
      !Array.isArray(raw.plugins) ||
      (format === "claude" &&
        (!isPlainObject(raw.owner) || typeof raw.owner.name !== "string" || !raw.owner.name.trim()))
    )
      throw new Error("市场清单无效或名称保留");
    const entries: MarketEntry[] = [];
    const seen = new Set<string>();
    for (const item of raw.plugins) {
      if (
        !isPlainObject(item) ||
        typeof item.name !== "string" ||
        !safeComponent(item.name) ||
        item.name.startsWith(".") ||
        item.name.includes("@") ||
        !Object.hasOwn(item, "source") ||
        seen.has(item.name.toLowerCase())
      )
        continue;
      seen.add(item.name.toLowerCase());
      entries.push({ ...item, name: item.name, source: item.source });
    }
    const pluginRoot =
      isPlainObject(raw.metadata) && typeof raw.metadata.pluginRoot === "string"
        ? raw.metadata.pluginRoot
        : undefined;
    return { format, name: raw.name, entries, pluginRoot };
  }
  throw new Error("未找到市场清单");
}

const components = ["commands", "agents", "skills", "hooks", "outputStyles", "themes"] as const;
export function combineMarketplaceManifest(
  entry: MarketEntry,
  manifest: Manifest | undefined,
): Manifest {
  const { source: _source, strict, ...fields } = entry;
  if (fields.hooks !== undefined && !isPlainObject(fields.hooks))
    throw new Error("市场条目 hooks 必须为内联对象");
  if (!manifest) return fields;
  const out = { ...manifest };
  for (const key of components) {
    if (!Object.hasOwn(fields, key)) continue;
    if (strict === false) throw new Error("市场条目与插件清单组件冲突");
    const prev = out[key],
      next = fields[key];
    if (key === "hooks" && isPlainObject(next)) {
      if (prev === undefined || isPlainObject(prev)) {
        out[key] = { ...(prev ?? {}), ...next };
        continue;
      }
      // 文件形式的清单 hooks 需在安装副本中读取后按事件合并。
      throw new Error("合并前需解析清单 hooks 文件");
    }
    out[key] =
      prev === undefined
        ? next
        : [
            ...(Array.isArray(prev) ? (prev as unknown[]) : [prev]),
            ...(Array.isArray(next) ? (next as unknown[]) : [next]),
          ];
  }
  for (const k of [
    "displayName",
    "description",
    "author",
    "homepage",
    "repository",
    "license",
    "keywords",
    "defaultEnabled",
  ])
    if (Object.hasOwn(fields, k)) out[k] = fields[k];
  if (out.version === undefined && fields.version !== undefined) out.version = fields.version;
  return out;
}
