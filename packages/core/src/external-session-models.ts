/**
 * 外部 agent 会话的模型列表探测与按版本缓存（ADR-0138 §1、§9）。
 *
 * 采用 `acp_probe`（`initialize` + `session/new`，绝不调用 `session/prompt`，零对话额度），
 * 缓存写入 `<nocturneHome>/external-agent-models.json`，按 CLI 路径、参数、二进制指纹与
 * agentInfo.version 复用，避免每次打开模型选择器都重启外部进程。
 */
import {
  deriveExternalAgentModelsFromProbe,
  externalAgentAllowedPresets,
  externalAgentSessionRecipe,
  type ExternalAgentConfig,
  type ExternalAgentProbeResult,
  type ExternalAgentSessionGroup,
  type ExternalAgentSessionModel,
  type ExternalAgentSessionRecipe,
  type ExternalAvailableCommand,
} from "./protocol/index.js";
import type { Platform } from "./platform/index.js";
import type { ExternalAgentConnector } from "./tools/types.js";

interface CachedModelEntry {
  cacheKey: string;
  recipe: string;
  agentVersion?: string | undefined;
  checkedAt: string;
  defaultModel?: string | undefined;
  models: ExternalAgentSessionModel[];
  commands?: ExternalAvailableCommand[];
  /** initialize 是否声明 session/fork；旧缓存没有这一项时重新探测（ADR-0138 2026-12-22 修订 §1） */
  fork?: boolean;
}

interface ModelCacheFile {
  version: 1;
  entries: Record<string, CachedModelEntry>;
}

const CACHE_FILE_NAME = "external-agent-models.json";
const BACKGROUND_RETRY_MS = 5 * 60_000;

export interface ExternalSessionModelsOptions {
  platform: Platform;
  nocturneHome: string;
  connector: ExternalAgentConnector | undefined;
  closeSignal?: AbortSignal;
  listConfiguredAgents: () => readonly ExternalAgentConfig[];
}

export interface ExternalSessionModelsService {
  /** 常驻工具清单只等本地缓存。缺失的配方在后台独立探测，下一轮重新读取。 */
  listResidentGroups(signal: AbortSignal): Promise<ExternalAgentSessionGroup[]>;
  retainEnabled(): void;
  listGroups(options?: {
    refresh?: boolean | undefined;
    cacheOnly?: boolean;
  }): Promise<ExternalAgentSessionGroup[]>;
  getGroup(
    recipeName: string,
    options?: { refresh?: boolean | undefined },
  ): Promise<ExternalAgentSessionGroup | undefined>;
  recordProbe(
    recipeName: string,
    config: ExternalAgentConfig,
    probe: ExternalAgentProbeResult,
  ): Promise<void>;
}

export function createExternalSessionModelsService(
  options: ExternalSessionModelsOptions,
): ExternalSessionModelsService {
  const { platform, nocturneHome } = options;
  const cachePath = platform.paths.join(nocturneHome, CACHE_FILE_NAME);
  const inflight = new Map<string, { key: string; promise: Promise<ExternalAgentSessionGroup> }>();
  const retryAfter = new Map<string, { key: string; time: number }>();
  let cacheWrites = Promise.resolve();

  async function fingerprintConfig(config: ExternalAgentConfig): Promise<string> {
    const parts: string[] = [config.command, ...config.args];
    const statPart = async (target: string): Promise<string> => {
      try {
        const s = await platform.fs.stat(target);
        if (s.type === "file") return `${s.size}:${Math.trunc(s.mtimeMs)}`;
      } catch {
        /* 可能在 PATH 里或非文件路径 */
      }
      return "-";
    };
    parts.push(`cmd=${await statPart(config.command)}`);
    const firstArg = config.args[0];
    if (firstArg !== undefined && /[/\\.]/.test(firstArg)) {
      parts.push(`arg0=${await statPart(firstArg)}`);
    }
    return parts.join("|");
  }

  async function readCache(): Promise<ModelCacheFile> {
    try {
      const text = await platform.fs.readTextFile(cachePath);
      const parsed: unknown = JSON.parse(text);
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        (parsed as { version?: unknown }).version === 1 &&
        typeof (parsed as { entries?: unknown }).entries === "object" &&
        (parsed as { entries?: unknown }).entries !== null
      ) {
        return parsed as ModelCacheFile;
      }
    } catch {
      /* 缓存缺失或损坏时视为空缓存 */
    }
    return { version: 1, entries: {} };
  }

  async function writeCache(cache: ModelCacheFile): Promise<void> {
    try {
      await platform.fs.mkdir(nocturneHome, { mode: 0o700 });
      const tmp = `${cachePath}.${platform.pid()}.${Date.now()}.tmp`;
      await platform.fs.writeFile(tmp, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 });
      try {
        await platform.fs.rename(tmp, cachePath);
      } finally {
        await platform.fs.unlink(tmp).catch(() => undefined);
      }
    } catch {
      /* 缓存写失败不影响正常使用 */
    }
  }

  function recordEntry(entry: CachedModelEntry): Promise<void> {
    cacheWrites = cacheWrites.then(async () => {
      const cache = await readCache();
      cache.entries[entry.recipe] = entry;
      await writeCache(cache);
    });
    return cacheWrites;
  }

  function buildGroupFromCache(
    recipeName: string,
    displayName: string,
    sessionRecipe: ExternalAgentSessionRecipe,
    entry: CachedModelEntry,
  ): ExternalAgentSessionGroup {
    return {
      recipe: recipeName,
      displayName,
      ...(entry.defaultModel !== undefined ? { defaultModel: entry.defaultModel } : {}),
      allowedPresets: externalAgentAllowedPresets(sessionRecipe),
      models: entry.models,
      ...(entry.commands !== undefined ? { commands: entry.commands } : {}),
      ...(entry.fork === true ? { fork: true as const } : {}),
      ...(entry.agentVersion !== undefined ? { agentVersion: entry.agentVersion } : {}),
    };
  }

  async function resolveForAgent(
    config: ExternalAgentConfig,
    opts: {
      refresh?: boolean | undefined;
      cacheOnly?: boolean;
      background?: { cache: ModelCacheFile; signal: AbortSignal };
    },
  ): Promise<ExternalAgentSessionGroup | undefined> {
    const recipeName = config.managedAdapter?.recipe;
    if (recipeName === undefined) return undefined;
    const recipe = externalAgentSessionRecipe(recipeName);
    if (recipe === undefined) return undefined;
    const sessionRecipe = recipe.session;
    const key = await fingerprintConfig(config);

    const cached = (opts.background?.cache ?? (await readCache())).entries[recipe.name];
    if (
      !opts.refresh &&
      cached?.cacheKey === key &&
      Array.isArray(cached.models) &&
      cached.models.length > 0 &&
      Array.isArray(cached.commands) &&
      typeof cached.fork === "boolean"
    ) {
      return buildGroupFromCache(recipe.name, recipe.displayName, sessionRecipe, cached);
    }

    if (opts.cacheOnly) return undefined;
    const existing = inflight.get(recipe.name);
    if (existing?.key === key) return opts.background ? undefined : existing.promise;
    if (opts.background) {
      const retry = retryAfter.get(recipe.name);
      if (
        opts.background.signal.aborted ||
        options.closeSignal?.aborted ||
        (retry?.key === key && retry.time > Date.now())
      )
        return undefined;
    }

    // 选择器探测失败可回退到旧缓存，但旧缓存不能算作新 CLI 探测成功。
    let succeeded = false;
    const probeModels = async (): Promise<ExternalAgentSessionGroup> => {
      if (options.connector === undefined) {
        return {
          recipe: recipe.name,
          displayName: recipe.displayName,
          allowedPresets: externalAgentAllowedPresets(sessionRecipe),
          models: [],
          error: { code: "external_agent_unavailable", message: "外部 agent 连接器未启用" },
        };
      }
      const probe = await options.connector.probe(config, {
        nocturneHome,
        timeoutMs: 30_000,
        ...(opts.background && options.closeSignal ? { signal: options.closeSignal } : {}),
      });
      const derived = deriveExternalAgentModelsFromProbe(sessionRecipe, probe);
      if (!probe.ok || derived.models.length === 0) {
        if (Array.isArray(cached?.models) && cached.models.length > 0) {
          return buildGroupFromCache(recipe.name, recipe.displayName, sessionRecipe, cached);
        }
        return {
          recipe: recipe.name,
          displayName: recipe.displayName,
          allowedPresets: externalAgentAllowedPresets(sessionRecipe),
          models: [],
          error: probe.error ?? { code: "external_agent_failed", message: "获取模型列表失败" },
        };
      }
      const entry: CachedModelEntry = {
        cacheKey: key,
        recipe: recipe.name,
        ...(probe.agentInfo?.version !== undefined
          ? { agentVersion: probe.agentInfo.version }
          : {}),
        checkedAt: new Date().toISOString(),
        ...(derived.defaultModel !== undefined ? { defaultModel: derived.defaultModel } : {}),
        models: derived.models,
        commands: probe.commands ?? [],
        fork: probe.fork === true,
      };
      if (inflight.get(recipe.name)?.promise === promise) await recordEntry(entry);
      succeeded = true;
      return buildGroupFromCache(recipe.name, recipe.displayName, sessionRecipe, entry);
    };

    const promise = probeModels();
    inflight.set(recipe.name, { key, promise });
    const finish = () => {
      if (inflight.get(recipe.name)?.promise !== promise) return;
      inflight.delete(recipe.name);
      if (succeeded) retryAfter.delete(recipe.name);
      else retryAfter.set(recipe.name, { key, time: Date.now() + BACKGROUND_RETRY_MS });
    };
    void promise.then(finish, finish);
    return opts.background ? undefined : promise;
  }

  const enabledAgents = () =>
    options
      .listConfiguredAgents()
      .filter((agent) => agent.enabled && agent.managedAdapter?.recipe !== undefined);
  return {
    retainEnabled() {
      const enabled = new Set(enabledAgents().map((a) => a.managedAdapter?.recipe));
      for (const name of retryAfter.keys()) if (!enabled.has(name)) retryAfter.delete(name);
      for (const name of inflight.keys()) if (!enabled.has(name)) inflight.delete(name);
    },
    async listResidentGroups(signal) {
      const agents = enabledAgents();
      if (signal.aborted || !agents.length) return [];
      const load = async () => {
        const cache = await readCache();
        const groups = await Promise.all(
          agents.map((agent) => resolveForAgent(agent, { background: { cache, signal } })),
        );
        return groups.filter((group) => group !== undefined);
      };
      return new Promise<ExternalAgentSessionGroup[]>((resolve, reject) => {
        const onAbort = () => {
          resolve([]);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        void load()
          .finally(() => {
            signal.removeEventListener("abort", onAbort);
          })
          .then(resolve, reject);
      });
    },
    async listGroups(opts = {}): Promise<ExternalAgentSessionGroup[]> {
      const groups: ExternalAgentSessionGroup[] = [];
      for (const agent of enabledAgents()) {
        const group = await resolveForAgent(agent, opts);
        if (group !== undefined) groups.push(group);
      }
      return groups;
    },

    async getGroup(recipeName, opts = {}): Promise<ExternalAgentSessionGroup | undefined> {
      const agent = options
        .listConfiguredAgents()
        .find((item) => item.enabled && item.managedAdapter?.recipe === recipeName);
      if (agent === undefined) return undefined;
      return resolveForAgent(agent, opts);
    },

    async recordProbe(recipeName, config, probe): Promise<void> {
      if (!probe.ok) return;
      const recipe = externalAgentSessionRecipe(recipeName);
      if (recipe === undefined) return;
      const derived = deriveExternalAgentModelsFromProbe(recipe.session, probe);
      if (derived.models.length === 0) return;
      const key = await fingerprintConfig(config);
      await recordEntry({
        cacheKey: key,
        recipe: recipe.name,
        ...(probe.agentInfo?.version !== undefined
          ? { agentVersion: probe.agentInfo.version }
          : {}),
        checkedAt: new Date().toISOString(),
        ...(derived.defaultModel !== undefined ? { defaultModel: derived.defaultModel } : {}),
        models: derived.models,
        commands: probe.commands ?? [],
        fork: probe.fork === true,
      });
    },
  };
}
