/**
 * 配置加载入口（config.md 第 6 节）。
 * base = 向导配置（providers.json）+ 用户配置 + 环境变量 + 命令行参数
 * （不含项目层）；forWorkspace(root) 按会话记录的工作区加载项目层与 Grant。
 * v0.2 增补：凭据存储、providers.json 向导写入接口、recent-models.json。
 */
import {
  DEFAULT_GIT_CONFIG,
  DEFAULT_HOOK_TIMEOUT_MS,
  DEFAULT_PRUNE_LIMIT,
  DEFAULT_WORKTREE_CONFIG,
  HOOK_POINTS,
  isToolHookPoint,
  MAX_HOOK_TIMEOUT_MS,
  resolveEffectiveProtocol,
  type HookEntry,
  type HookOrigin,
  type HookOverview,
  type HookPoint,
  type ModelRef,
} from "../protocol/index.js";
import type { Platform } from "../platform/index.js";
import { envLayerConfig, cliLayerConfig } from "./env.js";
import { ConfigError } from "./errors.js";
import { loadConfigFile, writeJsonAtomic } from "./files.js";
import {
  devProviderEndpoints,
  devProviderApi,
  matchModelsDev,
  modelOverrideFromDev,
  readModelsDev,
  refreshModelsDev,
  vendorPricing,
  type ModelsDevData,
} from "./models-dev.js";
import { modelsDevSnapshot } from "./models-dev-snapshot.js";
import { createCredentialStore } from "./credentials.js";
import { describeMcp, loadMcpStore, McpSettingsError } from "./mcp.js";
import { describeExternalAgents, loadExternalAgentStore } from "./external-agents.js";
import { grantWorkspaces, sharedGrantStore, type LoadedGrantStore } from "./grants.js";
import { loadMagpieLayer, MAGPIE_FILE_NAME } from "./magpie.js";
import {
  mergeLayers,
  restrictProjectProviderAuth,
  type MergeLayer,
  type MergeResult,
} from "./merge.js";
import {
  applyModelPatch,
  buildModelSettingsViews,
  configFieldError,
  effectiveValueError,
  patchValueError,
  providerOriginHint,
} from "./model-settings.js";
import {
  describeProviderLayers,
  findProviderConflict as findLayerConflict,
  loadProviderSetup,
  RECENT_LIMIT,
  readRecentModels,
  recordRecentModel,
  refreshUpstreamLimits,
  removeSetupProvider,
  saveSetupProvider,
  saveSetupUserModels,
  writeProviderSetup,
  type DescribeLayers,
  type ProviderSetupState,
} from "./setup.js";
import { loadSettingsStore } from "./settings.js";
import { loadAppPermissions } from "./app-permissions.js";
import { createSitePermissions } from "./site-permissions.js";
import {
  decisionModelText,
  resolveEffectiveDecisionModel,
  reviewerRulesText,
  reviewerText,
} from "./reviewer.js";
import { readTrustList } from "./trust.js";
import type {
  SettingsPatch,
  ConfigFile,
  LoadConfigOptions,
  ModelSettingsPatch,
  ProviderEntryConfig,
  ProviderOverview,
  ProviderSetupFile,
  RuntimeConfig,
  SettingItem,
  WorkspaceConfig,
} from "./types.js";

const PROJECT_CONFIG_DIR = ".nocturne";
const PROJECT_CONFIG_NAME = "config.json";

/**
 * 向导层 + 用户编辑合成层（ADR-0024 第 2 节）：providers.json 条目里的
 * userModels 包成同形状的 providers 列表，插在 setup 与 user 之间参与
 * 逐字段合并；mergeLayers 在合并后丢弃仅由该层引入的清单外模型。
 */
function setupLayers(setupFile: ProviderSetupFile, providersPath: string): MergeLayer[] {
  const layers: MergeLayer[] = [{ kind: "setup", path: providersPath, file: setupFile }];
  const userModels: ProviderEntryConfig[] = [];
  for (const entry of setupFile.providers ?? []) {
    if (entry.userModels === undefined) continue;
    userModels.push({ id: entry.id, models: entry.userModels });
  }
  if (userModels.length > 0) {
    layers.push({ kind: "userModels", path: providersPath, file: { providers: userModels } });
  }
  return layers;
}

export async function loadConfig(
  platform: Platform,
  options: LoadConfigOptions = {},
): Promise<RuntimeConfig> {
  const { fs, paths } = platform;
  const home = paths.resolve(options.nocturneHome ?? platform.nocturneHome(), ".");
  // POSIX 上以 0700 创建（会话日志含代码与对话内容，repository-layout.md 第 5 节）；
  // Windows 维持用户目录默认权限（mode 被忽略）
  await fs.mkdir(home, { mode: 0o700 });
  const sessionsDir = paths.join(home, "sessions");
  const trustPath = paths.join(home, "trust.json");
  const grantsDir = paths.join(home, "grants");
  const providersPath = paths.join(home, "providers.json");
  const userConfigPath = paths.join(home, "config.json");
  const magpiePath = paths.join(home, MAGPIE_FILE_NAME);

  const env = options.env ?? ((n: string) => platform.env(n));

  // 凭据存储（provider-setup.md 第 3 节）：按平台探测系统后端
  const credentialsInit =
    options.credentials !== undefined
      ? { store: options.credentials, warning: undefined }
      : await createCredentialStore(platform, home);
  const credentials = credentialsInit.store;
  const mcpStore = await loadMcpStore(platform, home, credentials);
  const mcpLayer = (): MergeLayer => ({
    kind: "app",
    path: paths.join(home, "mcp.json"),
    file: mcpStore.fields(),
  });
  const externalAgentStore = await loadExternalAgentStore(platform, home);
  const externalAgentLayer = (): MergeLayer => ({
    kind: "app",
    path: paths.join(home, "external-agents.json"),
    file: externalAgentStore.fields(),
  });

  // 向导配置层（providers.json）：损坏/版本不符 → 忽略 + provider_setup_invalid
  const setup = await loadProviderSetup(platform, home);
  const setupFile: ProviderSetupFile = setup.file ?? { version: 1 };

  // 用户配置：损坏即快速失败（config.md 第 2 节）
  const userFile: ConfigFile = (await loadConfigFile(fs, userConfigPath)) ?? {};
  const appPermissions = await loadAppPermissions(platform, home);
  const sitePermissions = createSitePermissions(platform, home, userFile.permissions?.rules ?? []);
  // Magpie 接入层（ADR-0062）：Magpie 维护的只读文件；损坏只告警，按未接入处理
  const magpie = await loadMagpieLayer(platform, magpiePath);
  const magpieLayers = (): MergeLayer[] =>
    magpie.file !== undefined ? [{ kind: "magpie", path: magpiePath, file: magpie.file }] : [];
  let modelsDev: ModelsDevData =
    userFile.modelsDev === false ? modelsDevSnapshot : await readModelsDev(platform, home);

  function mergeWithModelsDev(layers: MergeLayer[]): MergeResult {
    const entries = new Map<string, Set<string>>();
    // 条目的 modelsDevProvider 声明（ADR-0031 §4）：高层覆盖低层
    const devProviderKey = new Map<string, string>();
    const devPricingKey = new Map<string, string>();
    for (const layer of layers) {
      if (layer.kind === "userModels") continue;
      for (const provider of layer.file.providers ?? []) {
        const ids = entries.get(provider.id) ?? new Set<string>();
        for (const id of Object.keys(provider.models ?? {})) ids.add(id);
        entries.set(provider.id, ids);
        if (provider.modelsDevProvider !== undefined) {
          devProviderKey.set(provider.id, provider.modelsDevProvider);
        }
        if (provider.modelsDevPricing !== undefined) {
          devPricingKey.set(provider.id, provider.modelsDevPricing);
        }
      }
    }
    const providers: ProviderEntryConfig[] = [];
    for (const [id, ids] of entries) {
      const models: NonNullable<ProviderEntryConfig["models"]> = {};
      const providerKey = devProviderKey.get(id);
      const priceModels = modelsDev.providers?.[devPricingKey.get(id) ?? providerKey ?? ""]?.models;
      for (const modelId of ids) {
        const record = matchModelsDev(modelsDev.models, modelId);
        // models.dev 服务商层的 endpoints 声明（ADR-0031 §4）：与
        // 其他字段同一层参与逐字段合并，优先级低于上游/手写
        const endpoints =
          providerKey !== undefined
            ? devProviderEndpoints(modelsDev, providerKey, modelId)
            : undefined;
        // 取价：models.dev 服务商键 > 按模型厂商兜底（ADR-0053 修订）
        const keyed =
          priceModels !== undefined ? matchModelsDev(priceModels, modelId)?.cost : undefined;
        const vendor = keyed === undefined ? vendorPricing(modelsDev, modelId) : undefined;
        const override = {
          ...(providerKey !== undefined &&
          devProviderApi(modelsDev, providerKey, modelId) !== undefined
            ? { baseURL: devProviderApi(modelsDev, providerKey, modelId) }
            : {}),
          ...(record !== undefined ? modelOverrideFromDev(record) : {}),
          ...(endpoints !== undefined ? { endpoints } : {}),
          ...(keyed !== undefined ? { pricing: keyed } : {}),
          ...(vendor !== undefined ? { pricing: vendor, pricingSource: "vendor" as const } : {}),
        };
        if (record !== undefined || endpoints !== undefined || override.pricing !== undefined)
          models[modelId] = override;
      }
      if (Object.keys(models).length > 0) providers.push({ id, models });
    }
    const merged = mergeLayers([{ kind: "modelsDev", file: { providers } }, ...layers]);
    for (const entry of merged.resolved.providers) {
      for (const [modelId, model] of Object.entries(entry.models ?? {})) {
        const fields = merged.modelInfo.fields.get(entry.id)?.get(modelId);
        const addresses = fields?.get("baseURL");
        const top = addresses?.at(-1);
        // models.dev 地址仅在协议未被显式覆盖、且生效协议与 npm 一致时使用。
        const key = devProviderKey.get(entry.id);
        const endpoints =
          key === undefined ? undefined : devProviderEndpoints(modelsDev, key, modelId);
        const explicit = (fields?.get("protocol")?.length ?? 0) > 0;
        const effective = resolveEffectiveProtocol(
          model.protocol,
          model.endpoints,
          entry.type ?? "openai-compatible",
        );
        const fromDev = resolveEffectiveProtocol(
          undefined,
          endpoints,
          entry.type ?? "openai-compatible",
        );
        if (
          top?.origin.kind === "modelsDev" &&
          (explicit || endpoints === undefined || effective !== fromDev)
        ) {
          delete model.baseURL;
          fields?.delete("baseURL");
        }
        model.baseURLSource =
          model.baseURL === undefined
            ? "entry"
            : top?.origin.kind === "modelsDev"
              ? "models.dev"
              : "user";
        // 官方 Messages 地址只兜底 anthropic 协议：条目缺 baseURL 时其他协议
        // 仍由条目路由报「缺 baseURL」，不得被改投到 api.anthropic.com。
        model.baseURL ??=
          entry.baseURL ??
          (entry.type === "anthropic" && effective === "anthropic"
            ? "https://api.anthropic.com/v1"
            : undefined);
      }
    }
    return merged;
  }

  const envLayer = envLayerConfig(env);
  const cliLayer = cliLayerConfig(options.cliArgs);

  // settings.json（ADR-0034）：白名单设置参与合并，界面偏好仅保留；
  // 损坏降级为忽略 + 警告。store 持内存态，setShell 写盘后 live getter 立即可见
  const settingsPath = paths.join(home, "settings.json");
  const settings = await loadSettingsStore(platform, settingsPath);
  const workspaceLayers = new Map<string, MergeLayer[]>();
  const settingsLayer = (): MergeLayer => ({
    kind: "settings",
    path: settingsPath,
    file: settings.store.fields(),
  });

  const trust = await readTrustList(platform, trustPath);
  // trust.workspaces 对外是只读视图；内部持可变副本供 setWorkspaceTrusted 更新
  const trustedSet = new Set(trust.workspaces);

  /**
   * 某份向导文件参与的合并（ADR-0024）：base 与 forWorkspace 之外的第三处
   * 层构造点——listModelSettings/saveModelSettings 需要与 mergeLayers 同一份
   * 层列表（可信项目层才并入），并取回逐字段来源表。
   */
  async function mergeFor(sFile: ProviderSetupFile, workspaceRoot?: string): Promise<MergeResult> {
    const layers: MergeLayer[] = [
      ...setupLayers(sFile, providersPath),
      mcpLayer(),
      externalAgentLayer(),
      settingsLayer(),
      { kind: "user", path: userConfigPath, file: userFile },
      ...magpieLayers(),
    ];
    if (workspaceRoot !== undefined) {
      const project = await projectFileIfTrusted(workspaceRoot);
      if (project !== undefined) {
        layers.push({
          kind: "project",
          path: paths.join(
            await platform.resolveReal(workspaceRoot),
            PROJECT_CONFIG_DIR,
            PROJECT_CONFIG_NAME,
          ),
          file: project,
        });
      }
    }
    layers.push({ kind: "env", file: envLayer.file }, { kind: "cli", file: cliLayer.file });
    return mergeWithModelsDev(layers);
  }

  // 合并产物之外的加载期警告：base 与工作区 resolved 各加一次（合并自身
  // 的警告已在 mergeLayers 内计算，不再重复）
  const loadWarnings: string[] = [...envLayer.warnings, ...cliLayer.warnings];
  loadWarnings.push(...mcpStore.warnings);
  loadWarnings.push(...externalAgentStore.warnings);
  loadWarnings.push(...magpie.warnings);
  if (credentialsInit.warning !== undefined) loadWarnings.push(credentialsInit.warning);
  if (settings.warning !== undefined) loadWarnings.push(settings.warning);
  if (trust.warning !== undefined) loadWarnings.push(trust.warning);

  const baseLayers = (): MergeLayer[] => [
    ...setupLayers(setupFile, providersPath),
    mcpLayer(),
    externalAgentLayer(),
    settingsLayer(),
    { kind: "user", path: userConfigPath, file: userFile },
    ...magpieLayers(),
    { kind: "env", file: envLayer.file },
    { kind: "cli", file: cliLayer.file },
  ];
  const base = (): MergeResult => {
    const merged = mergeWithModelsDev(baseLayers());
    merged.resolved.warnings.push(...loadWarnings);
    return merged;
  };

  function mergedSettings(workspaceRoot?: string, shellEnv?: string): MergeResult {
    const layers = workspaceRoot !== undefined ? workspaceLayers.get(workspaceRoot) : undefined;
    const current = (layers ?? baseLayers()).map((layer) =>
      layer.kind === "settings" ? settingsLayer() : layer,
    );
    if (shellEnv !== undefined)
      current.splice(
        current.findIndex((layer) => layer.kind === "cli"),
        0,
        {
          kind: "env",
          file: envLayerConfig((name) => (name === "NOCTURNE_SHELL" ? shellEnv : undefined)).file,
        },
      );
    return mergeWithModelsDev(current);
  }
  function describeSettings(workspaceRoot?: string, shellEnv?: string): SettingItem[] {
    const merged = mergedSettings(workspaceRoot, shellEnv);
    const saved = settings.store.fields();
    const savedThemePreset = settings.store.themePreset();
    const savedCustomThemes = settings.store.customThemes();
    const serializedCustomThemes =
      savedCustomThemes === undefined ? undefined : JSON.stringify(savedCustomThemes);
    const savedMemory = settings.store.memoryFields();
    const effectiveMemory = settings.store.memorySettings();
    const savedCodeMode = settings.store.codeModeField();
    return (
      [
        [
          "compaction.threshold",
          "compaction.threshold",
          String(merged.resolved.compactionThreshold ?? "90%"),
          saved.compaction?.threshold === undefined
            ? undefined
            : String(saved.compaction.threshold),
        ],
        [
          "compaction.pruneLimit",
          "compaction.pruneLimit",
          String(merged.resolved.compactionPruneLimit ?? DEFAULT_PRUNE_LIMIT),
          saved.compaction?.pruneLimit === undefined
            ? undefined
            : String(saved.compaction.pruneLimit),
        ],
        [
          "mcp.toolSearch",
          "mcp.toolSearch",
          merged.resolved.mcpToolSearch ?? "auto",
          saved.mcp?.toolSearch,
        ],
        [
          "permissions.preset",
          "permissions.preset",
          merged.resolved.permissionPreset ?? "default",
          saved.permissions?.preset,
        ],
        ["defaultModel", "model", merged.resolved.model, saved.model],
        [
          "modelRoles.task",
          "modelRoles.task",
          merged.resolved.modelRoles?.task,
          saved.modelRoles?.task,
        ],
        [
          "modelRoles.vision",
          "modelRoles.vision",
          merged.resolved.modelRoles?.vision,
          saved.modelRoles?.vision,
        ],
        [
          "modelRoles.smol",
          "modelRoles.smol",
          merged.resolved.modelRoles?.smol,
          saved.modelRoles?.smol,
        ],
        [
          "decisionModel",
          merged.resolved.decisionModel === undefined &&
          merged.resolved.permissionReviewer?.backend === "jev"
            ? "permission.reviewer"
            : "decisionModel",
          decisionModelText(
            resolveEffectiveDecisionModel(
              merged.resolved.decisionModel,
              merged.resolved.permissionReviewer,
            ),
          ),
          saved.decisionModel ? decisionModelText(saved.decisionModel) : undefined,
        ],
        [
          "permission.reviewer",
          "permission.reviewer",
          reviewerText(
            merged.resolved.permissionReviewer,
            resolveEffectiveDecisionModel(
              merged.resolved.decisionModel,
              merged.resolved.permissionReviewer,
            ),
          ),
          saved.permission?.reviewer
            ? reviewerText(
                saved.permission.reviewer,
                resolveEffectiveDecisionModel(saved.decisionModel, saved.permission.reviewer),
              )
            : undefined,
        ],
        [
          "permission.reviewerRules",
          "permission.reviewerRules",
          reviewerRulesText(merged.resolved.permissionReviewerRules),
          saved.permission?.reviewerRules
            ? reviewerRulesText(saved.permission.reviewerRules)
            : undefined,
        ],
        [
          "goalCheck",
          "goalCheck",
          merged.resolved.goalCheck?.backend ?? "off",
          saved.goalCheck?.backend,
        ],
        [
          "reasoningEffort",
          "reasoningEffort",
          merged.resolved.reasoningEffort ?? "off",
          saved.reasoningEffort,
        ],
        [
          "shell",
          "shell",
          merged.resolved.shellPath ?? merged.resolved.shell ?? "auto",
          saved.shellPath ?? saved.shell,
        ],
        [
          "notifications.enabled",
          "notifications.enabled",
          String(merged.resolved.notifications?.enabled ?? true),
          saved.notifications?.enabled === undefined
            ? undefined
            : String(saved.notifications.enabled),
        ],
        [
          "notifications.events.attention",
          "notifications.events.attention",
          String(merged.resolved.notifications?.events.attention ?? true),
          saved.notifications?.events?.attention === undefined
            ? undefined
            : String(saved.notifications.events.attention),
        ],
        [
          "notifications.events.error",
          "notifications.events.error",
          String(merged.resolved.notifications?.events.error ?? true),
          saved.notifications?.events?.error === undefined
            ? undefined
            : String(saved.notifications.events.error),
        ],
        [
          "notifications.events.done",
          "notifications.events.done",
          String(merged.resolved.notifications?.events.done ?? true),
          saved.notifications?.events?.done === undefined
            ? undefined
            : String(saved.notifications.events.done),
        ],
        [
          "notifications.doneAfterSeconds",
          "notifications.doneAfterSeconds",
          String(merged.resolved.notifications?.doneAfterSeconds ?? 60),
          saved.notifications?.doneAfterSeconds === undefined
            ? undefined
            : String(saved.notifications.doneAfterSeconds),
        ],
        [
          "notifications.sound",
          "notifications.sound",
          String(merged.resolved.notifications?.sound ?? true),
          saved.notifications?.sound === undefined ? undefined : String(saved.notifications.sound),
        ],
        ["appearance.themePreset", "appearance.themePreset", savedThemePreset, savedThemePreset],
        [
          "appearance.customThemes",
          "appearance.customThemes",
          serializedCustomThemes,
          serializedCustomThemes,
        ],
        [
          "memory.global",
          "memory.global",
          String(effectiveMemory.global),
          savedMemory?.global === undefined ? undefined : String(savedMemory.global),
        ],
        [
          "memory.project",
          "memory.project",
          String(effectiveMemory.project),
          savedMemory?.project === undefined ? undefined : String(savedMemory.project),
        ],
        [
          "experimental.codeMode",
          "experimental.codeMode",
          String(savedCodeMode ?? false),
          savedCodeMode === undefined ? undefined : String(savedCodeMode),
        ],
        [
          "git.branchPrefix",
          "git.branchPrefix",
          merged.resolved.git?.branchPrefix ?? DEFAULT_GIT_CONFIG.branchPrefix,
          saved.git?.branchPrefix,
        ],
        [
          "git.forcePush",
          "git.forcePush",
          String(merged.resolved.git?.forcePush ?? DEFAULT_GIT_CONFIG.forcePush),
          saved.git?.forcePush === undefined ? undefined : String(saved.git.forcePush),
        ],
        [
          "git.mergeMethod",
          "git.mergeMethod",
          merged.resolved.git?.mergeMethod ?? DEFAULT_GIT_CONFIG.mergeMethod,
          saved.git?.mergeMethod,
        ],
        [
          "git.draftPr",
          "git.draftPr",
          String(merged.resolved.git?.draftPr ?? DEFAULT_GIT_CONFIG.draftPr),
          saved.git?.draftPr === undefined ? undefined : String(saved.git.draftPr),
        ],
        [
          "git.reviewView",
          "git.reviewView",
          merged.resolved.git?.reviewView ?? DEFAULT_GIT_CONFIG.reviewView,
          saved.git?.reviewView,
        ],
        [
          "git.instructions.commit",
          "git.instructions.commit",
          merged.resolved.git?.instructions.commit ?? DEFAULT_GIT_CONFIG.instructions.commit,
          saved.git?.instructions?.commit,
        ],
        [
          "git.instructions.prTitle",
          "git.instructions.prTitle",
          merged.resolved.git?.instructions.prTitle ?? DEFAULT_GIT_CONFIG.instructions.prTitle,
          saved.git?.instructions?.prTitle,
        ],
        [
          "git.instructions.prBody",
          "git.instructions.prBody",
          merged.resolved.git?.instructions.prBody ?? DEFAULT_GIT_CONFIG.instructions.prBody,
          saved.git?.instructions?.prBody,
        ],
        [
          "worktree.sessionRoot",
          "worktree.sessionRoot",
          merged.resolved.worktree?.sessionRoot ?? DEFAULT_WORKTREE_CONFIG.sessionRoot,
          saved.worktree?.sessionRoot,
        ],
        [
          "worktree.subagentRoot",
          "worktree.subagentRoot",
          merged.resolved.worktree?.subagentRoot ?? DEFAULT_WORKTREE_CONFIG.subagentRoot,
          saved.worktree?.subagentRoot,
        ],
        [
          "worktree.fetchBeforeCreate",
          "worktree.fetchBeforeCreate",
          String(
            merged.resolved.worktree?.fetchBeforeCreate ??
              DEFAULT_WORKTREE_CONFIG.fetchBeforeCreate,
          ),
          saved.worktree?.fetchBeforeCreate === undefined
            ? undefined
            : String(saved.worktree.fetchBeforeCreate),
        ],
        [
          "worktree.autoDelete",
          "worktree.autoDelete",
          String(merged.resolved.worktree?.autoDelete ?? DEFAULT_WORKTREE_CONFIG.autoDelete),
          saved.worktree?.autoDelete === undefined ? undefined : String(saved.worktree.autoDelete),
        ],
        [
          "worktree.keepCount",
          "worktree.keepCount",
          String(merged.resolved.worktree?.keepCount ?? DEFAULT_WORKTREE_CONFIG.keepCount),
          saved.worktree?.keepCount === undefined ? undefined : String(saved.worktree.keepCount),
        ],
        [
          "worktree.askBeforeDelete",
          "worktree.askBeforeDelete",
          String(
            merged.resolved.worktree?.askBeforeDelete ?? DEFAULT_WORKTREE_CONFIG.askBeforeDelete,
          ),
          saved.worktree?.askBeforeDelete === undefined
            ? undefined
            : String(saved.worktree.askBeforeDelete),
        ],
        ...Object.entries(merged.resolved.subagentProfiles ?? {}).map(
          ([name, profile]) =>
            [
              `subagents.profiles.${name}` as const,
              `subagents.profiles.${name}` as const,
              JSON.stringify(profile),
              saved.subagents?.profiles?.[name] === undefined
                ? undefined
                : JSON.stringify(saved.subagents.profiles[name]),
            ] as const,
        ),
        ...Object.entries(merged.resolved.pluginSubagentModels ?? {}).map(
          ([id, modelRef]) =>
            [
              `subagents.pluginModels.${id}` as const,
              `subagents.pluginModels.${id}` as const,
              modelRef,
              saved.subagents?.pluginModels?.[id],
            ] as const,
        ),
      ] as const
    ).map(([key, field, effective, value]) => {
      const origin =
        key === "appearance.themePreset"
          ? savedThemePreset !== undefined
            ? "settings"
            : undefined
          : key === "appearance.customThemes"
            ? savedCustomThemes !== undefined
              ? "settings"
              : undefined
            : key === "memory.global"
              ? savedMemory?.global !== undefined
                ? "settings"
                : undefined
              : key === "memory.project"
                ? savedMemory?.project !== undefined
                  ? "settings"
                  : undefined
                : key === "experimental.codeMode"
                  ? savedCodeMode !== undefined
                    ? "settings"
                    : undefined
                  : key === "shell" && merged.resolved.shellPath !== undefined
                    ? merged.origins.shellPath
                    : merged.origins[field];
      const source =
        origin === "modelsDev" ||
        origin === "app" ||
        origin === "userModels" ||
        origin === undefined
          ? "default"
          : origin;
      return {
        key,
        ...(key === "decisionModel"
          ? {
              decisionModel: {
                effective: resolveEffectiveDecisionModel(
                  merged.resolved.decisionModel,
                  merged.resolved.permissionReviewer,
                ),
                saved: saved.decisionModel,
              },
            }
          : {}),
        ...(key === "permission.reviewer"
          ? {
              reviewer: {
                effective: merged.resolved.permissionReviewer,
                saved: saved.permission?.reviewer,
              },
            }
          : {}),
        ...(key === "permission.reviewerRules"
          ? {
              reviewerRules: {
                effective: merged.resolved.permissionReviewerRules,
                saved: saved.permission?.reviewerRules,
              },
            }
          : {}),
        effective,
        saved: value,
        source,
        overridden:
          value !== undefined && ["user", "magpie", "project", "env", "cli"].includes(source),
        ...(key === "defaultModel" || key === "reasoningEffort" ? { readonly: true as const } : {}),
      };
    });
  }

  /** 可信工作区的项目层文件（describeProviders 复用；不含 Grant 加载） */
  async function projectFileIfTrusted(workspaceRoot: string) {
    const realRoot = await platform.resolveReal(workspaceRoot);
    const canonical = paths.canonicalize(realRoot);
    if (!trustedSet.has(canonical)) return undefined;
    const projectPath = paths.join(realRoot, PROJECT_CONFIG_DIR, PROJECT_CONFIG_NAME);
    try {
      return await loadConfigFile(fs, projectPath, "project");
    } catch {
      return undefined;
    }
  }

  async function grantsFor(workspaceRoot: string): Promise<LoadedGrantStore> {
    return sharedGrantStore(platform, grantsDir, await platform.resolveReal(workspaceRoot));
  }

  async function forWorkspace(
    workspaceRoot: string,
    { userOnly = false } = {},
  ): Promise<WorkspaceConfig> {
    const realRoot = await platform.resolveReal(workspaceRoot);
    const canonical = paths.canonicalize(realRoot);
    const trusted = !userOnly && trustedSet.has(canonical);
    const projectPath = paths.join(realRoot, PROJECT_CONFIG_DIR, PROJECT_CONFIG_NAME);

    const warnings: string[] = [];
    let projectFile;
    let projectPresent = false;
    try {
      projectFile = userOnly ? undefined : await loadConfigFile(fs, projectPath, "project");
      if (!trusted) {
        warnings.push(...(projectFile?.externalAgentWarnings ?? []));
        warnings.push(...(projectFile?.worktreeWarnings ?? []));
      }
      projectPresent = projectFile !== undefined;
    } catch (e) {
      // 项目配置损坏：整份忽略 + 警告，不阻塞会话（config.md 第 2 节）
      if (e instanceof ConfigError) {
        warnings.push(`项目配置 ${projectPath} 无效（${e.message}），已整份忽略`);
        projectPresent = true;
      } else {
        throw e;
      }
    }

    const layers: MergeLayer[] = [
      ...setupLayers(setupFile, providersPath),
      mcpLayer(),
      externalAgentLayer(),
      settingsLayer(),
      { kind: "user", path: userConfigPath, file: userFile },
      ...magpieLayers(),
      ...(trusted && projectFile !== undefined
        ? [{ kind: "project" as const, path: projectPath, file: projectFile }]
        : []),
      { kind: "env", file: envLayer.file },
      { kind: "cli", file: cliLayer.file },
    ];
    if (!userOnly) workspaceLayers.set(workspaceRoot, layers);
    const resolved = mergeWithModelsDev(layers).resolved;
    // mcpServers 标注来源目录：相对 cwd 按该层配置文件所在目录解析（config.md 第 2 节）
    resolved.mcpServers = resolved.mcpServers.map((s) => ({
      ...s,
      dir: s.origin === "project" ? paths.dirname(projectPath) : home,
    }));
    resolved.warnings.push(...loadWarnings, ...warnings);

    if (!trusted && projectFile !== undefined) {
      restrictProjectProviderAuth(projectFile.providers ?? [], resolved.providers, (message) => {
        resolved.providerAuthWarnings ??= [];
        resolved.providerAuthWarnings.push(message);
      });
      // 未信任项目配置：其余字段全部忽略；rules 中只保留收紧方向（permissions.md 5.2）
      for (const rule of projectFile.permissions?.rules ?? []) {
        if (rule.action === "allow") continue;
        resolved.untrustedRules.push({ rule, origin: "project-untrusted" });
      }
      // mcp / hooks 段整段忽略（ADR-0012：Hook 一旦运行就是任意代码，"运行但只收紧"
      // 约束不了副作用）；明确警告让用户知道配置没生效
      const hasMcp = Object.keys(projectFile.mcp?.servers ?? {}).length > 0;
      const hasHooks = Object.keys(projectFile.hooks ?? {}).length > 0;
      if (hasMcp || hasHooks) {
        const parts = [hasMcp ? "mcp" : "", hasHooks ? "hooks" : ""].filter(Boolean).join("、");
        resolved.warnings.push(`项目配置未信任：其中的 ${parts} 配置已忽略（nctrn trust 后生效）`);
      }
    }

    const loaded = await grantsFor(realRoot);
    if (loaded.warning !== undefined) resolved.warnings.push(loaded.warning);

    return {
      resolved,
      projectConfig: {
        present: projectPresent,
        trusted,
        path: projectPresent ? projectPath : undefined,
      },
      grants: loaded.store,
    };
  }

  // 最近模型列表：load 时预读，recentModels() 同步返回；recordRecentModel
  // 更新缓存并原子写（setModel/setAgent/新建会话时调用）
  let recent = await readRecentModels(platform, home);
  let recentWriteSeq = 0;

  async function setWorkspaceTrusted(workspaceRoot: string, trusted: boolean): Promise<void> {
    const realRoot = await platform.resolveReal(workspaceRoot);
    const canonical = paths.canonicalize(realRoot);
    const next = new Set(trustedSet);
    if (trusted) next.add(canonical);
    else next.delete(canonical);
    await writeJsonAtomic(platform.fs, paths, trustPath, {
      version: 1,
      workspaces: [...next].sort(),
    });
    trustedSet.clear();
    for (const w of next) trustedSet.add(w);
  }

  // /provider 概览与名称冲突检查共用的分层条目。向导层每次现读：本会话内
  // /provider add|remove 写入 providers.json 后立即可见（user/env/cli 层沿用
  // 加载时快照，与运行时配置一致）。
  async function describeLayersFor(
    workspaceRoot: string | undefined,
  ): Promise<{ setupNow: ProviderSetupState; layers: DescribeLayers }> {
    const setupNow = await loadProviderSetup(platform, home);
    const project =
      workspaceRoot !== undefined ? await projectFileIfTrusted(workspaceRoot) : undefined;
    const userProviders = mergeLayers([
      ...setupLayers(setupNow.file ?? { version: 1 }, providersPath),
      { kind: "user", path: userConfigPath, file: userFile },
      ...magpieLayers(),
    ]).resolved.providers;
    const projectProviders =
      project?.providers !== undefined
        ? restrictProjectProviderAuth(project.providers, userProviders, () => undefined).map(
            (entry) => {
              const userEntry = userProviders.find((provider) => provider.id === entry.id);
              // 概览按整条取最高层；受保护账号需补回被过滤掉的用户字段。
              return userEntry?.auth !== undefined && userEntry.auth.kind !== "apiKey"
                ? { ...userEntry, ...entry }
                : entry;
            },
          )
        : undefined;
    return {
      setupNow,
      layers: {
        setup: setupNow.file?.providers,
        user: userFile.providers,
        magpie: magpie.file?.providers,
        project: projectProviders,
        env: envLayer.file.providers,
        cli: cliLayer.file.providers,
      },
    };
  }

  // 用户鉴权 URL 无效时在加载阶段失败，而不是等首次读取 base。
  base();
  return {
    appPermissions,
    sitePermissions,
    reload: () => loadConfig(platform, { ...options, nocturneHome: home, credentials }),
    async listGrantWorkspaces(openWorkspaces, warn) {
      const trustNow = await readTrustList(platform, trustPath);
      if (trustNow.warning) warn(trustNow.warning);
      const roots = [
        ...(await grantWorkspaces(platform, grantsDir, warn)),
        ...trustNow.workspaces,
        ...openWorkspaces,
      ];
      const unique = new Map<string, string>();
      for (const root of roots) {
        const real = await platform.resolveReal(root);
        unique.set(paths.canonicalize(real), real);
      }
      return Promise.all(
        [...unique].map(async ([key, workspace]) => {
          const loaded = await grantsFor(workspace);
          if (loaded.warning) warn(loaded.warning);
          return {
            workspace,
            grantCount: loaded.store.list().length,
            trusted: trustNow.workspaces.has(key),
            hasProjectConfig: await fs.exists(
              paths.join(workspace, PROJECT_CONFIG_DIR, PROJECT_CONFIG_NAME),
            ),
          };
        }),
      );
    },
    async describeProject(workspace) {
      const root = await platform.resolveReal(workspace);
      const file = await loadConfigFile(
        fs,
        paths.join(root, PROJECT_CONFIG_DIR, PROJECT_CONFIG_NAME),
        "project",
      );
      return {
        mcpServers: Object.entries(file?.mcp?.servers ?? {}).map(([name, entry]) => ({
          name,
          command:
            entry.type === "http"
              ? (entry.url ?? "")
              : [entry.command, ...(entry.args ?? [])].join(" "),
        })),
        hooks: Object.entries(file?.hooks ?? {}).map(([event, entries]) => ({
          event,
          count: entries.length,
        })),
        relaxedRuleCount: (file?.permissions?.rules ?? []).filter((rule) => rule.action === "allow")
          .length,
      };
    },
    skillConfig: () => userFile.skills ?? {},
    disabledSkills: () => settings.store.disabledSkills(),
    setSkillEnabled: (name, enabled) => settings.store.setSkillEnabled(name, enabled),
    memoryConfig: () => settings.store.memorySettings(),
    codeModeEnabled: () => settings.store.codeModeField() ?? false,
    disabledProviders: () => settings.store.disabledProviders(),
    disabledModels: () => settings.store.disabledModels(),
    setProviderEnabled: (provider, enabled) => settings.store.setProviderEnabled(provider, enabled),
    setModelsEnabled: (provider, models, enabled) =>
      settings.store.setModelsEnabled(provider, models, enabled),
    async describeExternalAgents(input = {}) {
      const resolved = input.workspaceRoot
        ? (await forWorkspace(input.workspaceRoot)).resolved
        : base().resolved;
      return { agents: describeExternalAgents(resolved), warnings: resolved.warnings };
    },
    async saveExternalAgent(input) {
      if (
        input.name.toLowerCase() === "default" ||
        Object.keys(base().resolved.subagentProfiles ?? {}).some(
          (name) => name.toLowerCase() === input.name.toLowerCase(),
        )
      )
        throw new TypeError(`名称 ${input.name} 已被子代理档位使用`);
      await externalAgentStore.save(input, base().resolved);
      const agent = describeExternalAgents(base().resolved).find(
        (item) => item.name === input.name,
      );
      if (agent === undefined) throw new Error("保存后的外部 agent 不存在");
      return agent;
    },
    deleteExternalAgent: ({ name }) => externalAgentStore.remove(name, base().resolved),
    setExternalAgentEnabled: ({ name, enabled }) =>
      externalAgentStore.enabled(name, enabled, base().resolved),
    async describeMcpServers(input = {}) {
      const resolved = input.workspaceRoot
        ? (await forWorkspace(input.workspaceRoot)).resolved
        : base().resolved;
      const servers = describeMcp(resolved, home, input.workspaceRoot, credentials, platform);
      if (input.workspaceRoot) {
        const workspace = await forWorkspace(input.workspaceRoot);
        if (!workspace.projectConfig.trusted && workspace.projectConfig.path) {
          const project = await loadConfigFile(fs, workspace.projectConfig.path, "project").catch(
            () => undefined,
          );
          for (const [name, entry] of Object.entries(project?.mcp?.servers ?? {})) {
            const item = describeMcp(
              { ...resolved, mcpServers: [{ name, entry, origin: "project" }] },
              home,
              input.workspaceRoot,
              credentials,
              platform,
            )[0];
            if (item) servers.push({ ...item, trusted: false });
          }
        }
      }
      return { servers, warnings: resolved.warnings };
    },
    async describeHooks(input = {}) {
      const workspace = input.workspaceRoot ? await forWorkspace(input.workspaceRoot) : undefined;
      const resolved = workspace ? workspace.resolved : base().resolved;
      const toOverview = (
        point: HookPoint,
        entry: HookEntry,
        origin: HookOrigin,
        sourcePath: string,
        trusted: boolean,
      ): HookOverview => ({
        point,
        ...(isToolHookPoint(point) && entry.matcher !== undefined
          ? { matcher: entry.matcher }
          : {}),
        command: entry.command,
        args: [...(entry.args ?? [])],
        timeoutMs: Math.min(entry.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS, MAX_HOOK_TIMEOUT_MS),
        origin,
        path: sourcePath,
        trusted,
      });
      const byPoint = new Map<HookPoint, HookOverview[]>();
      const push = (item: HookOverview) => {
        const list = byPoint.get(item.point);
        if (list) list.push(item);
        else byPoint.set(item.point, [item]);
      };
      for (const item of resolved.hookSources) {
        push(toOverview(item.point, item.entry, item.origin, item.path || userConfigPath, true));
      }
      if (workspace && !workspace.projectConfig.trusted && workspace.projectConfig.path) {
        const project = await loadConfigFile(fs, workspace.projectConfig.path, "project").catch(
          () => undefined,
        );
        for (const [point, entries] of Object.entries(project?.hooks ?? {})) {
          const key = point as HookPoint;
          for (const entry of entries) {
            push(toOverview(key, entry, "project", workspace.projectConfig.path, false));
          }
        }
      }
      const hooks: HookOverview[] = [];
      for (const point of HOOK_POINTS) {
        const list = byPoint.get(point);
        if (list) hooks.push(...list);
      }
      return { hooks, warnings: resolved.warnings };
    },
    async saveMcpServer(input) {
      if (input.mode === "create" && input.workspaceRoot) {
        const workspace = await forWorkspace(input.workspaceRoot);
        const project = workspace.projectConfig.path
          ? await loadConfigFile(fs, workspace.projectConfig.path, "project").catch(() => undefined)
          : undefined;
        if (
          Object.keys(project?.mcp?.servers ?? {}).some(
            (id) => id.toLowerCase() === input.id.toLowerCase(),
          )
        )
          throw new McpSettingsError("id", "服务器名称已存在");
      }
      const resolved = input.workspaceRoot
        ? (await forWorkspace(input.workspaceRoot)).resolved
        : base().resolved;
      await mcpStore.save(input, resolved);
      const updated = input.workspaceRoot
        ? (await forWorkspace(input.workspaceRoot)).resolved
        : base().resolved;
      const server = describeMcp(updated, home, input.workspaceRoot, credentials, platform).find(
        (s) => s.id === input.id,
      );
      if (server === undefined) throw new Error("保存后的服务器不存在");
      return server;
    },
    async deleteMcpServer(input) {
      await mcpStore.remove(
        input.id,
        input.workspaceRoot ? (await forWorkspace(input.workspaceRoot)).resolved : base().resolved,
      );
    },
    async setMcpServerEnabled(input) {
      await mcpStore.enabled(
        input.id,
        input.enabled,
        input.workspaceRoot ? (await forWorkspace(input.workspaceRoot)).resolved : base().resolved,
      );
    },
    nocturneHome: home,
    sessionsDir,
    attachmentsDir: paths.join(sessionsDir, "attachments"),
    grantsDir,
    get base() {
      return base().resolved;
    },
    forWorkspace,
    setWorkspaceTrusted,

    providerSetupWarning: setup.warning,
    credentials,
    saveSetupProvider: (entry, opts) => saveSetupProvider(platform, home, credentials, entry, opts),
    describeSetupProvider: async (providerId) => {
      const state = await loadProviderSetup(platform, home);
      return state.file?.providers?.find((p) => p.id === providerId);
    },
    setCredential: async (providerId, key) => {
      await credentials.set(providerId, key);
      const now = await loadProviderSetup(platform, home);
      if (now.file?.providers?.some((p) => p.id === providerId)) {
        await writeProviderSetup(platform, home, now.file);
      }
    },
    refreshModelsDev: async () => {
      if (userFile.modelsDev === false) return undefined;
      const result = await refreshModelsDev(platform, home, options.modelsDevFetch);
      modelsDev = result.data;
      return result.warning;
    },
    vendorPricing: (modelId) => vendorPricing(modelsDev, modelId),
    // ADR-0024 第 3 节：来源按"实际参与合并的层"计算；trustedSet 与
    // projectFileIfTrusted 复用 forWorkspace 同一口径
    listModelSettings: async (providerId, workspaceRoot) => {
      const setupNow = await loadProviderSetup(platform, home);
      const sFile = setupNow.file ?? { version: 1 };
      const merged = await mergeFor(sFile, workspaceRoot);
      const managed = (sFile.providers ?? []).some((e) => e.id === providerId);
      return buildModelSettingsViews({
        providerId,
        entry: merged.resolved.providers.find((p) => p.id === providerId),
        managed,
        userModels: sFile.providers?.find((e) => e.id === providerId)?.userModels,
        modelInfo: merged.modelInfo,
        ...(options.builtinModel !== undefined ? { builtinModel: options.builtinModel } : {}),
      });
    },
    saveModelSettings: (providerId, modelId, patch, workspaceRoot) =>
      saveModelSettingsImpl(
        platform,
        home,
        providerId,
        modelId,
        patch,
        workspaceRoot,
        mergeFor,
        options,
      ),
    removeSetupProvider: async (providerId) => {
      await removeSetupProvider(platform, home, credentials, providerId);
      // ADR-0054 §2：删除向导服务商时一并清除它的停用条目；同名重新添加从全部启用开始。
      // 清理是第二次写盘：失败时服务商已删除，旧停用条目残留——显式报错，
      // 由调用方提示（向导提交时会幂等清理，重新添加仍从全部启用开始）。
      try {
        await settings.store.clearProviderToggles(providerId);
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        throw new ConfigError(
          "config_unavailable",
          `服务商 "${providerId}" 已删除，但它的停用条目未能从 settings.json 清理（${reason}）；` +
            `同名重新添加时会自动清理旧条目，也可手动删除 settings.json 里的 disabledProviders/disabledModels`,
        );
      }
    },
    /** ADR-0054 §2：向导提交（commitProvider）时幂等清理同名停用条目 */
    clearProviderToggles: (providerId) => settings.store.clearProviderToggles(providerId),
    async findProviderConflict(id: string, workspaceRoot?: string) {
      const { layers } = await describeLayersFor(workspaceRoot);
      return findLayerConflict(layers, id);
    },
    async describeProviders(workspaceRoot?: string): Promise<ProviderOverview[]> {
      const { setupNow, layers } = await describeLayersFor(workspaceRoot);
      const overview = describeProviderLayers(layers, credentials, env, {
        providers: settings.store.disabledProviders(),
        models: settings.store.disabledModels(),
      });
      // 凭据内容只用于计算状态，绝不返回给客户端。
      const effective = (await mergeFor(setupNow.file ?? { version: 1 }, workspaceRoot)).resolved
        .providers;
      await Promise.all(
        overview.map(async (item) => {
          const entry = effective.find((p) => p.id === item.id);
          if (entry?.auth?.kind === "external-file") {
            const auth = entry.auth;
            const file =
              auth.path.startsWith("~/") || auth.path.startsWith("~\\")
                ? paths.join(platform.homeDir(), auth.path.slice(2))
                : paths.resolve(".", auth.path);
            try {
              let value: unknown = JSON.parse(await platform.fs.readTextFile(file));
              for (const key of auth.keyPath) {
                value =
                  value !== null && typeof value === "object" && Object.hasOwn(value, key)
                    ? (value as Record<string, unknown>)[key]
                    : undefined;
              }
              item.credentialStatus =
                typeof value === "string" && value.trim() !== "" ? "valid" : "missing";
            } catch {
              item.credentialStatus = "missing";
            }
            item.auth = `CLI 凭据 ${auth.path}`;
            item.authKind = "external-file";
            item.keySource = "missing";
            delete item.credentialStorage;
          } else if (entry?.auth?.kind === "openai-siwc" || entry?.auth?.kind === "xai-oauth2") {
            const place = credentials.storage?.(entry.id);
            if (place !== undefined) item.credentialStorage = place;
            else delete item.credentialStorage;
            const label = entry.auth.kind === "xai-oauth2" ? "Grok 账号" : "ChatGPT 账号";
            item.authKind = "account";
            try {
              // 令牌刷新可能由另一个凭据存储实例写入，按盘上最新记录计算状态。
              const raw = await credentials.get(entry.id, { fresh: true });
              const record =
                raw === undefined
                  ? undefined
                  : (JSON.parse(raw) as {
                      email?: unknown;
                      expiresAt?: unknown;
                      refreshToken?: unknown;
                    });
              item.auth = `${label}${typeof record?.email === "string" ? ` ${record.email}` : ""}`;
              // 访问令牌过期后由下一次请求用刷新令牌自动续期，所以只要刷新令牌还在就是有效。
              // 终止性刷新失败（invalid_grant 等）时刷新逻辑在锁内删除整条记录
              // （provider-oauth.ts / xai-oauth.ts），这里读盘即得 missing；不发网络请求。
              item.credentialStatus =
                typeof record?.expiresAt !== "number"
                  ? "missing"
                  : typeof record.refreshToken === "string" && record.refreshToken !== ""
                    ? "valid"
                    : record.expiresAt <= Date.now()
                      ? "expired"
                      : record.expiresAt - Date.now() < 300_000
                        ? "expiring"
                        : "valid";
            } catch {
              item.credentialStatus = "missing";
            }
          }
        }),
      );
      return overview;
    },
    refreshUpstreamLimits: async (providerId: string) => {
      await refreshUpstreamLimits(
        platform,
        home,
        credentials,
        env,
        options.upstreamFetch,
        providerId,
      );
      if (userFile.modelsDev === false) return undefined;
      const result = await refreshModelsDev(platform, home, options.modelsDevFetch);
      modelsDev = result.data;
      return result.warning;
    },
    describeSettings,
    resolvedSettings: (root, shellEnv) => mergedSettings(root, shellEnv).resolved,
    updateSettings: (patch) => {
      for (const [key, value] of Object.entries(patch)) {
        if (
          value != null &&
          key.startsWith("subagents.profiles.") &&
          base().resolved.externalAgents.some(
            (agent) =>
              agent.name.toLowerCase() === key.slice("subagents.profiles.".length).toLowerCase(),
          )
        )
          throw new TypeError(
            `名称 ${key.slice("subagents.profiles.".length)} 已被外部 agent 使用`,
          );
      }
      return settings.store.update(patch);
    },
    setDefaultModel: (model, effort) => settings.store.setDefaultModel(model, effort),
    setModelRole: (role, ref) =>
      settings.store.update({ [`modelRoles.${role}`]: ref } as SettingsPatch),
    shellSetting: () => settings.store.shellFields(),
    setShellSetting: (kind, path) => settings.store.setShell(kind, path),
    getPreference: (key) => settings.store.getPreference(key),
    setPreference: (key, value) => settings.store.setPreference(key, value),
    recentModels: () => [...recent],
    recordRecentModel: async (ref: ModelRef) => {
      const seq = ++recentWriteSeq;
      const id = `${ref.provider}/${ref.model}`;
      recent = [ref, ...recent.filter((r) => `${r.provider}/${r.model}` !== id)].slice(
        0,
        RECENT_LIMIT,
      );
      try {
        await recordRecentModel(platform, home, ref);
        if (seq === recentWriteSeq) recent = await readRecentModels(platform, home);
      } catch (error) {
        if (seq === recentWriteSeq) recent = await readRecentModels(platform, home);
        throw error;
      }
    },
  };
}

/**
 * 模型设置写入端（ADR-0024 第 3 节）：校验 → 应用到 userModels → 原子写
 * providers.json。校验一律以"保存后的最终生效值"计算；config.json 绝不写。
 * mergeFor 复用 loadConfig 的层构造（可信项目层才参与）。
 */
async function saveModelSettingsImpl(
  platform: Platform,
  nocturneHome: string,
  providerId: string,
  modelId: string,
  patch: ModelSettingsPatch,
  workspaceRoot: string | undefined,
  mergeFor: (sFile: ProviderSetupFile, workspaceRoot?: string) => Promise<MergeResult>,
  options: LoadConfigOptions,
): Promise<void> {
  const invalid = (msg: string): never => {
    throw new ConfigError("config_invalid", msg);
  };
  const valueError = patchValueError(patch);
  if (valueError !== undefined) invalid(valueError);

  const setupNow = await loadProviderSetup(platform, nocturneHome);
  const sFile = setupNow.file ?? { version: 1 };
  const entry = sFile.providers?.find((e) => e.id === providerId);
  if (entry === undefined) {
    const merged = await mergeFor(sFile, workspaceRoot);
    invalid(providerOriginHint(providerId, merged.modelInfo.providers.get(providerId)));
  }

  // 当前视图：模型须在清单内；来源为 config 的字段不接受编辑
  const current = await mergeFor(sFile, workspaceRoot);
  const currentEntry = current.resolved.providers.find((p) => p.id === providerId);
  if (currentEntry?.models?.[modelId] === undefined) {
    invalid(`模型 "${modelId}" 不在服务商 "${providerId}" 的清单中`);
  }
  const currentView = buildModelSettingsViews({
    providerId,
    entry: currentEntry,
    managed: true,
    userModels: entry?.userModels,
    modelInfo: current.modelInfo,
    ...(options.builtinModel !== undefined ? { builtinModel: options.builtinModel } : {}),
  }).find((v) => v.modelId === modelId);
  if (currentView === undefined) {
    throw new ConfigError(
      "config_invalid",
      `模型 "${modelId}" 不在服务商 "${providerId}" 的清单中`,
    );
  }
  const cfgError = configFieldError(currentView, patch);
  if (cfgError !== undefined) invalid(cfgError);

  // 候选 userModels → 重新合并 → 以最终生效值校验
  const nextUserModels = applyModelPatch(entry?.userModels, modelId, patch);
  const candidateFile: ProviderSetupFile = {
    ...sFile,
    providers: (sFile.providers ?? []).map((e) =>
      e.id === providerId
        ? nextUserModels !== undefined
          ? { ...e, userModels: nextUserModels }
          : (() => {
              const { userModels: _dropped, ...rest } = e;
              return rest;
            })()
        : e,
    ),
  };
  const candidate = await mergeFor(candidateFile, workspaceRoot);
  const candidateView = buildModelSettingsViews({
    providerId,
    entry: candidate.resolved.providers.find((p) => p.id === providerId),
    managed: true,
    userModels: nextUserModels,
    modelInfo: candidate.modelInfo,
    ...(options.builtinModel !== undefined ? { builtinModel: options.builtinModel } : {}),
  }).find((v) => v.modelId === modelId);
  if (candidateView === undefined) {
    throw new ConfigError(
      "config_invalid",
      `模型 "${modelId}" 不在服务商 "${providerId}" 的清单中`,
    );
  }
  const effError = effectiveValueError(candidateView);
  if (effError !== undefined) invalid(effError);

  await saveSetupUserModels(platform, nocturneHome, providerId, nextUserModels);
}
