/**
 * 向导配置层（provider-setup.md 第 2 节）：<NOCTURNE_HOME>/providers.json
 * 是机器维护文件（原子写），分层顺序为 内置默认 < 向导 < 用户 < 项目 <
 * 环境变量 < 命令行参数。同 id 条目高层覆盖低层（与 config.json 同规则）。
 * 本文件还含 recent-models.json（最近使用模型，最多 10 条）。
 */
import { z } from "zod";

import type { Platform } from "../platform/index.js";
import { type ModelRef } from "../protocol/index.js";
import { ConfigError } from "./errors.js";
import { enqueueConfigWrite, writeJsonAtomic } from "./files.js";
import { providerEntrySchema, rejectCredentialKeys } from "./schema.js";
import type {
  CredentialStore,
  ProviderEntryConfig,
  ProviderOverview,
  ProviderSetupFile,
  UpstreamFetch,
} from "./types.js";

const SETUP_FILE_VERSION = 1;
export const RECENT_LIMIT = 10;

const setupFileSchema = z.object({
  version: z.literal(SETUP_FILE_VERSION),
  model: z.string().min(1).optional(),
  providers: z.array(providerEntrySchema).optional(),
});

const recentFileSchema = z.object({
  version: z.literal(1),
  models: z.array(z.string()),
});

export interface ProviderSetupState {
  /** 解析后的 providers.json（无效时为 undefined） */
  file: ProviderSetupFile | undefined;
  /** 文件损坏/版本不符的人读警告（provider_setup_invalid） */
  warning?: string | undefined;
}

/** 读取 providers.json：损坏/版本不符 → 忽略 + 警告（不阻塞启动） */
export async function loadProviderSetup(
  platform: Platform,
  nocturneHome: string,
): Promise<ProviderSetupState> {
  const { fs, paths } = platform;
  const path = paths.join(nocturneHome, "providers.json");
  if (!(await fs.exists(path))) return { file: undefined };
  try {
    const raw: unknown = JSON.parse(await fs.readTextFile(path));
    // 与 config.json 同一套凭据字段硬拒绝：providers.json 同样不许内联密钥
    rejectCredentialKeys(raw, path);
    const parsed = setupFileSchema.safeParse(raw);
    if (!parsed.success) throw new Error("schema mismatch");
    return { file: parsed.data };
  } catch {
    return {
      file: undefined,
      warning: `向导配置 ${path} 损坏或版本不符，已忽略（可运行 nctrn setup 重新配置）`,
    };
  }
}

/** 整文件原子写 providers.json（目录以 0700 创建） */
export async function writeProviderSetup(
  platform: Platform,
  nocturneHome: string,
  file: ProviderSetupFile,
): Promise<void> {
  await enqueueConfigWrite(platform.fs, () =>
    writeJsonAtomic(
      platform.fs,
      platform.paths,
      platform.paths.join(nocturneHome, "providers.json"),
      {
        ...file,
        version: SETUP_FILE_VERSION,
        providers: file.providers?.map((entry) => {
          if (entry.thinking === undefined) return entry;
          const { levels: _levels, source: _source, ...thinking } = entry.thinking;
          return {
            ...entry,
            ...(Object.keys(thinking).length > 0 ? { thinking } : { thinking: undefined }),
          };
        }),
      },
      { dirMode: 0o700 },
    ),
  );
}

/** 从 baseURL 提取主机名（/provider 列表只显示主机名） */
export function hostOf(baseURL: string | undefined): string | undefined {
  if (baseURL === undefined || baseURL === "") return undefined;
  try {
    return new URL(baseURL).host;
  } catch {
    return undefined;
  }
}

/** 保留条目填写的完整 baseURL（保留路径、端口、末尾斜杠与查询串），仅去掉用户名密码 */
export function baseURLOf(baseURL: string | undefined): string | undefined {
  if (baseURL === undefined || baseURL === "") return undefined;
  try {
    const url = new URL(baseURL);
    if (url.username === "" && url.password === "") return baseURL;
    const schemeSep = baseURL.indexOf("://");
    if (schemeSep !== -1) {
      const authStart = schemeSep + 3;
      const pathStart = baseURL.slice(authStart).search(/[/?#]/);
      const authEnd = pathStart === -1 ? baseURL.length : authStart + pathStart;
      const at = baseURL.lastIndexOf("@", authEnd - 1);
      if (at >= authStart) {
        return baseURL.slice(0, authStart) + baseURL.slice(at + 1);
      }
    }
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return baseURL;
  }
}

export interface DescribeLayers {
  /** 各层 providers 条目（低→高）：向导、用户、项目（可信）、环境变量、命令行 */
  setup?: readonly ProviderEntryConfig[] | undefined;
  user?: readonly ProviderEntryConfig[] | undefined;
  /** Magpie 接入层（magpie.json，ADR-0062）；只读，由 Magpie 维护 */
  magpie?: readonly ProviderEntryConfig[] | undefined;
  project?: readonly ProviderEntryConfig[] | undefined;
  env?: readonly ProviderEntryConfig[] | undefined;
  cli?: readonly ProviderEntryConfig[] | undefined;
}

const LAYER_ORDER = ["setup", "user", "magpie", "project", "env", "cli"] as const;
type LayerName = (typeof LAYER_ORDER)[number];

/** 名称冲突报错里给用户看的层名（provider-setup.md「名称唯一性」） */
const LAYER_LABEL: Record<LayerName, string> = {
  setup: "providers.json",
  user: "config.json",
  magpie: "magpie.json",
  project: "项目配置",
  env: "环境变量",
  cli: "命令行参数",
};

/**
 * 新建服务商的名称冲突：任一层已有同名条目（不区分大小写）时返回该条目原名与层的人读标签，
 * 取最高层（用户眼里生效的那份）；无冲突时 undefined。
 */
export function findProviderConflict(
  layers: DescribeLayers,
  id: string,
): { id: string; layer: string } | undefined {
  const wanted = id.toLowerCase();
  let found: { id: string; layer: string } | undefined;
  for (const layer of LAYER_ORDER) {
    for (const entry of layers[layer] ?? []) {
      if (entry.id.toLowerCase() === wanted) found = { id: entry.id, layer: LAYER_LABEL[layer] };
    }
  }
  return found;
}

/**
 * /provider 列表数据：按分层顺序合并各层 Provider 条目并标注来源。
 * 同 id 高层胜出；向导层条目被更高层同名覆盖时标 overridden。
 */
export function describeProviderLayers(
  layers: DescribeLayers,
  credentials: CredentialStore,
  env: (name: string) => string | undefined,
  disabled: { providers: readonly string[]; models: readonly string[] } = {
    providers: [],
    models: [],
  },
): ProviderOverview[] {
  const disabledProviders = new Set(disabled.providers);
  const disabledModels = new Set(disabled.models);
  const byId = new Map<string, { entry: ProviderEntryConfig; layer: LayerName }>();
  const setupIds = new Set<string>();
  for (const layer of LAYER_ORDER) {
    for (const entry of layers[layer] ?? []) {
      if (layer === "setup") setupIds.add(entry.id);
      byId.set(entry.id, { entry, layer });
    }
  }
  return [...byId.values()].map(({ entry, layer }) => {
    const kind = entry.auth?.kind ?? "apiKey";
    const apiKeyEnv = kind === "apiKey" ? entry.apiKeyEnv : undefined;
    const envSet = apiKeyEnv !== undefined && env(apiKeyEnv) !== undefined && env(apiKeyEnv) !== "";
    const keySource = envSet
      ? ("env" as const)
      : credentials.has(entry.id)
        ? ("credential" as const)
        : ("missing" as const);
    const modelIds = Object.keys(entry.models ?? {});
    const enabled = !disabledProviders.has(entry.id);
    const baseURL = baseURLOf(entry.baseURL);
    return {
      enabled,
      enabledModelCount: enabled
        ? modelIds.filter((id) => !disabledModels.has(`${entry.id}/${id}`)).length
        : 0,
      authKind:
        kind === "external-file"
          ? ("external-file" as const)
          : kind === "openai-siwc" || kind === "xai-oauth2"
            ? ("account" as const)
            : envSet
              ? ("env" as const)
              : keySource === "credential"
                ? ("apiKey" as const)
                : apiKeyEnv !== undefined
                  ? ("env" as const)
                  : ("none" as const),
      auth:
        kind === "external-file"
          ? `外部登录凭据 ${entry.auth?.kind === "external-file" ? entry.auth.path : ""}`
          : kind === "openai-siwc"
            ? "ChatGPT 账号"
            : kind === "xai-oauth2"
              ? "Grok 账号"
              : `API key（${envSet ? `环境变量 ${apiKeyEnv}` : keySource === "credential" ? "凭据存储" : "未配置"}）`,
      credentialStatus: keySource === "missing" ? "missing" : "valid",
      ...(keySource === "credential"
        ? {
            credentialStorage:
              credentials.backend() === "memory" ? ("memory" as const) : ("system" as const),
          }
        : {}),
      id: entry.id,
      ...(entry.displayName !== undefined ? { displayName: entry.displayName } : {}),
      type: entry.type ?? "openai-compatible",
      host: hostOf(entry.baseURL),
      ...(baseURL !== undefined ? { baseURL } : {}),
      keySource,
      keyEnvName: apiKeyEnv,
      origin: layer,
      overridden: setupIds.has(entry.id) && layer !== "setup",
      modelCount: Object.keys(entry.models ?? {}).length,
      // 向导可管理 = 定义它的最高层是向导层（config.json 同名覆盖后不接管）
      managed: layer === "setup",
    };
  });
}

/**
 * 保存/更新向导条目；key 经凭据存储写入后端。
 * - mode "replace"（默认）：同 id 条目整体替换（换密钥、重新登录、刷新模型等更新路径）。
 * - mode "create"：新建；现读文件后发现同 id（不区分大小写）即拒绝，绝不覆盖
 *   （provider-setup.md「名称唯一性」，只有 commitProvider 用）。
 */
export async function saveSetupProvider(
  platform: Platform,
  nocturneHome: string,
  credentials: CredentialStore,
  entry: ProviderEntryConfig,
  opts?: {
    key?: string | undefined;
    mode?: "create" | "replace" | undefined;
  },
): Promise<void> {
  const state = await loadProviderSetup(platform, nocturneHome);
  if (opts?.mode === "create") {
    const wanted = entry.id.toLowerCase();
    const existing = (state.file?.providers ?? []).find((p) => p.id.toLowerCase() === wanted);
    if (existing !== undefined) {
      throw new ConfigError(
        "provider_exists",
        `已有同名服务商 ${existing.id}（${LAYER_LABEL.setup}）`,
      );
    }
  }
  const previous = (state.file?.providers ?? []).find((p) => p.id === entry.id);
  const providers = (state.file?.providers ?? []).filter((p) => p.id !== entry.id);
  // 同 id 整换时保留逐模型用户编辑（ADR-0024 第 1 节）：向导没有重答
  // userModels 的步骤，不带 userModels 的新条目沿用旧编辑。
  providers.push(
    entry.userModels === undefined && previous?.userModels !== undefined
      ? { ...entry, userModels: previous.userModels }
      : entry,
  );
  const file: ProviderSetupFile = {
    version: SETUP_FILE_VERSION,
    ...(state.file?.model !== undefined ? { model: state.file.model } : {}),
    providers,
  };
  // 先写凭据（后端不可用时直接拒绝，不留半截条目）
  if (opts?.key !== undefined) {
    await credentials.set(entry.id, opts.key);
  }
  await writeProviderSetup(platform, nocturneHome, file);
}

/** 删除向导条目与凭据；条目不由向导层定义时拒绝 */
export async function removeSetupProvider(
  platform: Platform,
  nocturneHome: string,
  credentials: CredentialStore,
  providerId: string,
): Promise<void> {
  const state = await loadProviderSetup(platform, nocturneHome);
  const entries = state.file?.providers ?? [];
  if (!entries.some((p) => p.id === providerId)) {
    throw new ConfigError(
      "config_invalid",
      `服务商 "${providerId}" 不是向导写入的条目；手写在 config.json 或其他层的条目请编辑对应文件`,
    );
  }
  await credentials.delete(providerId);
  await writeProviderSetup(platform, nocturneHome, {
    version: SETUP_FILE_VERSION,
    ...(state.file?.model !== undefined ? { model: state.file.model } : {}),
    providers: entries.filter((p) => p.id !== providerId),
  });
}

/**
 * 写入向导条目的逐模型用户编辑（ADR-0024 第 3 节）：整体替换该条目的
 * userModels——校验与 patch 合成在 load.ts 完成，这里只做现读 + 原子写；
 * undefined 时删除 userModels 字段。条目不在 providers.json 时拒绝，
 * 绝不写 config.json。
 */
export async function saveSetupUserModels(
  platform: Platform,
  nocturneHome: string,
  providerId: string,
  userModels: ProviderEntryConfig["userModels"],
): Promise<void> {
  const state = await loadProviderSetup(platform, nocturneHome);
  const entries = state.file?.providers ?? [];
  const entry = entries.find((p) => p.id === providerId);
  if (entry === undefined) {
    throw new ConfigError(
      "config_invalid",
      `服务商 "${providerId}" 不是向导写入的条目；手写在 config.json 的条目请编辑对应文件`,
    );
  }
  const updated: ProviderEntryConfig =
    userModels !== undefined ? { ...entry, userModels } : { ...entry };
  if (userModels === undefined) delete updated.userModels;
  await writeProviderSetup(platform, nocturneHome, {
    version: SETUP_FILE_VERSION,
    ...(state.file?.model !== undefined ? { model: state.file.model } : {}),
    providers: entries.map((p) => (p.id === providerId ? updated : p)),
  });
}

/**
 * /provider refresh：重新获取上游模型列表与限额，写回 providers.json。
 * upstreamFetch 由 core/index 注入 provider 层的 fetchModels（config 不依赖 provider）。
 */
export async function refreshUpstreamLimits(
  platform: Platform,
  nocturneHome: string,
  credentials: CredentialStore,
  env: (name: string) => string | undefined,
  upstreamFetch: UpstreamFetch | undefined,
  providerId: string,
): Promise<void> {
  const state = await loadProviderSetup(platform, nocturneHome);
  const entry = state.file?.providers?.find((p) => p.id === providerId);
  if (entry === undefined) {
    throw new ConfigError(
      "config_invalid",
      `服务商 "${providerId}" 不是向导写入的条目，无法 refresh`,
    );
  }
  if (upstreamFetch === undefined) {
    throw new ConfigError("config_unavailable", "上游获取不可用（缺少 fetchModels 注入）");
  }
  // 凭据解析顺序与适配器一致：apiKeyEnv 非空 → 环境变量；否则凭据索引
  const envKey = entry.apiKeyEnv !== undefined ? env(entry.apiKeyEnv) : undefined;
  const key =
    entry.auth !== undefined && entry.auth.kind !== "apiKey"
      ? undefined
      : envKey !== undefined && envKey !== ""
        ? envKey
        : await credentials.get(providerId);
  const upstream = await upstreamFetch(entry, key);
  const models: NonNullable<ProviderEntryConfig["models"]> = {};
  for (const m of upstream) {
    models[m.id] = {
      ...(entry.auth?.kind === "openai-siwc" ? { protocol: "openai-responses" as const } : {}),
      ...(m.displayName !== undefined ? { displayName: m.displayName } : {}),
      ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
      ...(m.maxOutputTokens !== undefined ? { maxOutputTokens: m.maxOutputTokens } : {}),
      ...(m.pricing !== undefined ? { pricing: m.pricing } : {}),
      ...(m.capabilities !== undefined
        ? {
            capabilities: {
              ...(m.capabilities.reasoning !== undefined
                ? { reasoning: m.capabilities.reasoning }
                : {}),
              ...(m.capabilities.imageInput !== undefined
                ? { imageInput: m.capabilities.imageInput }
                : {}),
            },
          }
        : {}),
      // ADR-0026 第 2 节：上游 supported_endpoints 原文随模型列表保存
      ...(m.endpoints !== undefined ? { endpoints: m.endpoints } : {}),
    };
  }
  const updated: ProviderEntryConfig = {
    ...entry,
    models,
    source: "upstream",
    fetchedAt: new Date().toISOString(),
  };
  const providers = (state.file?.providers ?? []).map((p) => (p.id === providerId ? updated : p));
  await writeProviderSetup(platform, nocturneHome, {
    version: SETUP_FILE_VERSION,
    ...(state.file?.model !== undefined ? { model: state.file.model } : {}),
    providers,
  });
}

// ── recent-models.json ───────────────────────────────────

/** 读取最近模型列表（损坏时按空处理——最坏后果是最近列表为空） */
export async function readRecentModels(
  platform: Platform,
  nocturneHome: string,
): Promise<ModelRef[]> {
  const { fs, paths } = platform;
  const path = paths.join(nocturneHome, "recent-models.json");
  if (!(await fs.exists(path))) return [];
  try {
    const raw: unknown = JSON.parse(await fs.readTextFile(path));
    const parsed = recentFileSchema.safeParse(raw);
    if (!parsed.success) return [];
    const out: ModelRef[] = [];
    for (const s of parsed.data.models) {
      const i = s.indexOf("/");
      if (i > 0 && i < s.length - 1) {
        out.push({ provider: s.slice(0, i), model: s.slice(i + 1) });
      }
    }
    return out.slice(0, RECENT_LIMIT);
  } catch {
    return [];
  }
}

/** 记录一次模型使用：去重置顶、最多 10 条、原子写 */
export async function recordRecentModel(
  platform: Platform,
  nocturneHome: string,
  ref: ModelRef,
): Promise<void> {
  await enqueueConfigWrite(platform.fs, async () => {
    const current = await readRecentModels(platform, nocturneHome);
    const id = `${ref.provider}/${ref.model}`;
    const models = [
      id,
      ...current.map((r) => `${r.provider}/${r.model}`).filter((s) => s !== id),
    ].slice(0, RECENT_LIMIT);
    await writeJsonAtomic(
      platform.fs,
      platform.paths,
      platform.paths.join(nocturneHome, "recent-models.json"),
      { version: 1, models },
      { dirMode: 0o700 },
    );
  });
}
