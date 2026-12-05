import { z } from "zod";
import type { Platform } from "../platform/index.js";
import type { PluginOption, PluginOptionValue } from "../protocol/index.js";
import { createPluginStore, type StoredPluginEntry } from "./store.js";
import type { PluginDiscoveryOptions } from "./types.js";

const value = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);
const field = z
  .object({
    type: z.enum(["string", "number", "boolean", "file", "directory"]),
    title: z.string(),
    description: z.string(),
    required: z.boolean().optional(),
    sensitive: z.boolean().optional(),
    multiple: z.boolean().optional(),
    default: value.optional(),
    options: z.array(z.string().min(1).max(64)).min(1).optional(),
    min: z.number().optional(),
    max: z.number().optional(),
  })
  .strict();
export function parsePluginOptions(raw: unknown): Record<string, PluginOption> {
  if (raw === undefined) return {};
  const result = z.record(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/), field).safeParse(raw);
  if (!result.success) throw new Error("userConfig 字段无效");
  for (const f of Object.values(result.data)) {
    if (
      f.options &&
      (f.type !== "string" || f.multiple || f.sensitive || (!f.required && f.default === undefined))
    )
      throw new Error("userConfig 选项无效");
    if (f.default !== undefined) validate(f, f.default);
  }
  return result.data;
}
function validate(f: PluginOption, v: unknown): asserts v is PluginOptionValue {
  const ok =
    f.type === "string" && f.multiple
      ? Array.isArray(v) && v.every((s) => typeof s === "string")
      : f.type === "number"
        ? typeof v === "number" &&
          Number.isFinite(v) &&
          (f.min === undefined || v >= f.min) &&
          (f.max === undefined || v <= f.max)
        : f.type === "boolean"
          ? typeof v === "boolean"
          : typeof v === "string" && (!f.options || f.options.includes(v));
  if (!ok) throw new Error("插件配置值无效");
}
const keyFor = (id: string, key: string) => `plugin/${id}/${key}`;
const present = (v: PluginOptionValue | undefined) =>
  v !== undefined && v !== "" && (!Array.isArray(v) || v.length > 0);
export function optionOverview(
  id: string,
  fields: Record<string, PluginOption>,
  stored: StoredPluginEntry | undefined,
  options: PluginDiscoveryOptions,
) {
  return Object.fromEntries(
    Object.entries(fields).map(([k, f]) => {
      const { default: def, ...rest } = f;
      const val = stored?.values?.[k] ?? def;
      return [
        k,
        f.sensitive
          ? { ...rest, filled: !!options.credentials?.has(keyFor(id, k)) || present(def) }
          : { ...f, filled: present(val), value: val },
      ];
    }),
  );
}
export async function resolveOptionValues(
  id: string,
  fields: Record<string, PluginOption>,
  stored: StoredPluginEntry | undefined,
  options: PluginDiscoveryOptions,
) {
  const values: Record<string, string> = Object.create(null) as Record<string, string>;
  const text: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, f] of Object.entries(fields)) {
    let v = stored?.values?.[key] ?? f.default;
    if (f.sensitive) {
      if (!options.credentials || ["none", "plaintext"].includes(options.credentials.backend()))
        throw new Error("系统凭据后端不可用");
      const secret = await options.credentials.get(keyFor(id, key));
      v =
        secret === undefined
          ? f.default
          : (f.type === "string" && !f.multiple) || f.type === "file" || f.type === "directory"
            ? secret
            : (JSON.parse(secret) as PluginOptionValue);
    }
    if (f.required && !present(v)) throw new Error(`必填项尚未填写：${f.title}`);
    if (v !== undefined) validate(f, v);
    values[key] = v === undefined ? "" : Array.isArray(v) ? JSON.stringify(v) : String(v);
    text[key] = f.sensitive ? "[敏感值]" : (values[key] ?? "");
  }
  return { values, text };
}
export async function savePluginOptions(
  platform: Platform,
  options: PluginDiscoveryOptions,
  id: string,
  fields: Record<string, PluginOption>,
  patch: Record<string, unknown>,
) {
  const store = createPluginStore(platform, options.nocturneHome);
  const old = (await store.readState()).entries.get(id) ?? { enabled: false };
  const values = new Map(Object.entries(old.values ?? {}));
  const sensitive = new Set(old.sensitiveKeys);
  const previous = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(patch)) {
    const f = Object.hasOwn(fields, k) ? fields[k] : undefined;
    if (!f) throw new Error("未知插件配置字段");
    if (v !== null) validate(f, v);
    if (f.required && (v === null || !present(v))) throw new Error(`必填项尚未填写：${f.title}`);
  }
  try {
    for (const [k, v] of Object.entries(patch)) {
      const f = fields[k];
      if (!f) throw new Error("未知插件配置字段");
      if (f.sensitive) {
        const creds = options.credentials;
        if (!creds || ["none", "plaintext"].includes(creds.backend()))
          throw new Error("系统凭据后端不可用");
        const key = keyFor(id, k);
        previous.set(key, await creds.get(key));
        if (v === null) {
          await creds.delete(key);
          sensitive.delete(k);
        } else {
          await creds.set(key, typeof v === "string" ? v : JSON.stringify(v));
          sensitive.add(k);
        }
        values.delete(k);
      } else if (v === null) values.delete(k);
      else values.set(k, v as PluginOptionValue);
    }
    await store.restoreEntry(id, {
      ...old,
      values: Object.fromEntries(values),
      sensitiveKeys: [...sensitive],
    });
  } catch (e) {
    for (const [k, v] of previous) {
      if (v === undefined) await options.credentials?.delete(k);
      else await options.credentials?.set(k, v);
    }
    throw e;
  }
}
