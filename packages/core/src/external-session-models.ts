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

export interface ExternalSessionModelsOptions {
  platform: Platform;
  nocturneHome: string;
  connector: ExternalAgentConnector | undefined;
  listConfiguredAgents: () => readonly ExternalAgentConfig[];
}

export interface ExternalSessionModelsService {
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
  const inflight = new Map<string, Promise<ExternalAgentSessionGroup>>();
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
    refresh: boolean,
    cacheOnly = false,
  ): Promise<ExternalAgentSessionGroup | undefined> {
    const recipeName = config.managedAdapter?.recipe;
    if (recipeName === undefined) return undefined;
    const recipe = externalAgentSessionRecipe(recipeName);
    if (recipe === undefined) return undefined;
    const sessionRecipe = recipe.session;
    const key = await fingerprintConfig(config);

    const cached = (await readCache()).entries[recipe.name];
    if (
      !refresh &&
      cached?.cacheKey === key &&
      cached.models.length > 0 &&
      Array.isArray(cached.commands) &&
      typeof cached.fork === "boolean"
    ) {
      return buildGroupFromCache(recipe.name, recipe.displayName, sessionRecipe, cached);
    }

    if (cacheOnly) return undefined;
    const existing = inflight.get(recipe.name);
    if (existing !== undefined) return existing;

    const promise = (async (): Promise<ExternalAgentSessionGroup> => {
      if (options.connector === undefined) {
        return {
          recipe: recipe.name,
          displayName: recipe.displayName,
          allowedPresets: externalAgentAllowedPresets(sessionRecipe),
          models: [],
          error: { code: "external_agent_unavailable", message: "外部 agent 连接器未启用" },
        };
      }
      const probe = await options.connector.probe(config, { nocturneHome, timeoutMs: 30_000 });
      const derived = deriveExternalAgentModelsFromProbe(sessionRecipe, probe);
      if (!probe.ok || derived.models.length === 0) {
        if (cached !== undefined && cached.models.length > 0) {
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
      await recordEntry(entry);
      return buildGroupFromCache(recipe.name, recipe.displayName, sessionRecipe, entry);
    })();

    inflight.set(recipe.name, promise);
    try {
      return await promise;
    } finally {
      if (inflight.get(recipe.name) === promise) inflight.delete(recipe.name);
    }
  }

  return {
    async listGroups(opts = {}): Promise<ExternalAgentSessionGroup[]> {
      const enabled = options
        .listConfiguredAgents()
        .filter((agent) => agent.enabled && agent.managedAdapter?.recipe !== undefined);
      const groups: ExternalAgentSessionGroup[] = [];
      for (const agent of enabled) {
        const group = await resolveForAgent(agent, opts.refresh === true, opts.cacheOnly);
        if (group !== undefined) groups.push(group);
      }
      return groups;
    },

    async getGroup(recipeName, opts = {}): Promise<ExternalAgentSessionGroup | undefined> {
      const agent = options
        .listConfiguredAgents()
        .find((item) => item.enabled && item.managedAdapter?.recipe === recipeName);
      if (agent === undefined) return undefined;
      return resolveForAgent(agent, opts.refresh === true);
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
