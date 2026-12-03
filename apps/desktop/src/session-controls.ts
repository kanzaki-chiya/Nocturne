import { useCallback, useEffect, useRef, useState } from "react";

import {
  externalAgentAllowedPresets,
  externalAgentSessionRecipe,
  type ExternalAgentSessionGroup,
  type ModelRef,
  type SessionView,
} from "@nocturne/core/protocol";
import type { RpcRuntime, RpcSession } from "@nocturne/rpc/client";

import { effortOption, presetOption, presetOptions } from "./choice-info";
import { modelIconKey } from "./brand-icons";
import type { ChoiceControl, ChoiceGroup, ComposerControls } from "./Composer";
import type { ConversationPresentation, SessionControlValues } from "./conversation-presentation";
import type { PrefsStore } from "./prefs";
import { useSessionRefresh } from "./use-session-refresh";

type ModelInfo = Awaited<ReturnType<RpcRuntime["listModels"]>>[number];
type ShellInfo = Awaited<ReturnType<RpcSession["shellInfo"]>>;
type ShellEntry = Awaited<ReturnType<RpcSession["listShells"]>>[number];
type SnapshotEffort = NonNullable<SessionControlValues["effort"]>;
type SettingItem = Awaited<ReturnType<RpcRuntime["describeSettings"]>>[number];

export const refKey = (ref: ModelRef): string => `${ref.provider}/${ref.model}`;
export function shellGroups(shells: readonly ShellEntry[], effective: string): ChoiceGroup[] {
  return [
    { options: [{ value: "auto", label: "自动", detail: `按探测结果选择，当前为 ${effective}` }] },
    {
      options: shells.map((item) => ({
        value: item.kind,
        label: item.kind,
        detail: item.executable ?? item.name,
        ...(item.available ? {} : { disabled: "未安装" }),
      })),
    },
  ];
}
const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * 控件变更串行队列的超时（毫秒）：上一个变更（RPC 往返 + 刷新）在此
 * 时长内未落地视为连接异常，放行后续选择——否则一条丢失的响应会让
 * 之后的所有切换被静默吞掉，只能重进会话恢复（F-01）。测试可缩小。
 */
export const sessionMutationTimeout = { ms: 15_000 };

interface ModelCatalogCache {
  models: ModelInfo[];
  recents: ModelRef[];
}

const DEFAULT_WORKSPACE_CACHE_KEY = Symbol("default");
const modelCatalogCache = new Map<string | symbol, ModelCatalogCache>();

const workspaceCacheKey = (workspace?: string): string | symbol =>
  workspace ?? DEFAULT_WORKSPACE_CACHE_KEY;

/** 仅供测试清理模块级模型清单缓存 */
export function clearModelCatalogCache(): void {
  modelCatalogCache.clear();
}

function modelOption(info: ModelInfo) {
  return {
    value: refKey(info.ref),
    label: info.displayName ?? info.ref.model,
    detail: info.ref.provider,
    title: info.ref.model,
    icon: modelIconKey(info.ref),
    ...(info.unavailable !== undefined ? { disabled: info.unavailable.reason } : {}),
  };
}

/** 模型菜单分组：最近使用（在清单内）在前，其余按 listModels 顺序。 */
export function modelGroups(models: ModelInfo[], recents: ModelRef[]): ChoiceGroup[] {
  const byKey = new Map(models.map((info) => [refKey(info.ref), info]));
  const seen = new Set<string>();
  const recent: ModelInfo[] = [];
  for (const ref of recents) {
    const info = byKey.get(refKey(ref));
    if (info !== undefined && !seen.has(refKey(ref))) {
      seen.add(refKey(ref));
      recent.push(info);
    }
  }
  const groups: ChoiceGroup[] = [];
  if (recent.length > 0) groups.push({ label: "最近使用", options: recent.map(modelOption) });
  // 其余模型按服务商分组：listModels 已按注册表顺序平铺，组序即首见顺序（U-06）
  const byProvider = new Map<string, ModelInfo[]>();
  for (const info of models) {
    if (seen.has(refKey(info.ref))) continue;
    const bucket = byProvider.get(info.ref.provider) ?? [];
    bucket.push(info);
    byProvider.set(info.ref.provider, bucket);
  }
  for (const [provider, infos] of byProvider) {
    groups.push({ label: provider, options: infos.map(modelOption) });
  }
  return groups;
}

function externalModelGroups(groups: readonly ExternalAgentSessionGroup[]): ChoiceGroup[] {
  return groups
    .filter((group) => group.models.length > 0)
    .map((group) => ({
      label: group.displayName,
      options: group.models.map((model) => ({
        value: refKey({ provider: group.recipe, model: model.id }),
        label: model.name,
        icon: modelIconKey({ provider: group.recipe, model: model.id }),
      })),
    }));
}

function useExternalModelGroups(
  runtime: RpcRuntime | undefined,
  enabled: boolean,
  providersVersion: number,
) {
  const [catalog, setCatalog] = useState<{
    runtime: RpcRuntime;
    groups: ExternalAgentSessionGroup[];
  }>();
  const current = enabled && catalog?.runtime === runtime ? catalog : undefined;
  const [retry, setRetry] = useState(0);
  const failed = useRef(false);
  useEffect(() => {
    if (runtime === undefined || !enabled) return;
    let active = true;
    failed.current = false;
    void Promise.resolve()
      .then(() => runtime.listExternalAgentSessionGroups())
      .then(
        (loaded) => {
          if (!active) return;
          failed.current = loaded.some(
            (group) => group.error !== undefined && group.models.length === 0,
          );
          setCatalog({ runtime, groups: loaded });
        },
        () => {
          if (active) failed.current = true;
        },
      );
    return () => {
      active = false;
    };
  }, [runtime, enabled, providersVersion, retry]);
  return {
    groups: current?.groups ?? [],
    loaded: current !== undefined,
    onOpen: () => {
      if (failed.current) setRetry((value) => value + 1);
    },
  };
}

function sessionPresetOptions(recipe: string | undefined) {
  const session = recipe === undefined ? undefined : externalAgentSessionRecipe(recipe)?.session;
  return session === undefined
    ? presetOptions()
    : externalAgentAllowedPresets(session).map(presetOption);
}

export interface SessionControls {
  controls: ComposerControls;
  externalModelName: string | undefined;
  /** 状态栏 Shell 菜单数据（打开时先调 loadShells 探测） */
  shellControl: ChoiceControl;
  shell: ShellInfo | undefined;
  shells: readonly ShellEntry[] | undefined;
  /** 面板打开时调用；每次调用重新探测 */
  loadShells(): void;
  setShell(kind: string): Promise<void>;
  visionHint: () => Promise<string | undefined>;
}

/** 会话内输入框与状态栏共用的会话数据（模型/档位/预设/Shell）。 */
export function useSessionControls(
  session: RpcSession | undefined,
  runtime: RpcRuntime | undefined,
  view: SessionView,
  /** 桌面端记住上次的思考档位；手机网页不传，只改会话内档位 */
  prefs: PrefsStore | undefined,
  /** 服务商配置变更计数：变化时重新拉取模型/预设等数据 */
  providersVersion = 0,
  /** 会话自己的工作区（ADR-0051）：模型清单按它合并项目层配置 */
  workspace?: string,
  /** 历史回放期间为 true：不按条目数刷新，结束后刷新一次 */
  replaying = false,
  /** 只读观察模式（ADR-0099）：跳过 session.* 查询，按 view.config 与 runtime 模型清单派生展示 */
  observed = false,
  allowExternalSelection = true,
  presentation?: ConversationPresentation,
): SessionControls {
  const [snapshot, setSnapshot] = useState<(SessionControlValues & ModelCatalogCache) | null>(null);
  const [shells, setShells] = useState<readonly ShellEntry[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const mounted = useRef(true);
  const current = useRef(session);
  current.current = session;
  /** 控件变更串行队列：新选择排在上一个变更之后，永不静默丢弃 */
  const mutation = useRef<Promise<void>>(Promise.resolve());
  const cacheKey = workspaceCacheKey(workspace);
  const externalRecipe = view.meta?.agent?.recipe;
  const empty = view.turnCount === 0 && !view.entries.some((entry) => entry.kind === "user");
  const {
    groups: externalGroups,
    loaded: externalGroupsLoaded,
    onOpen: openModelSelector,
  } = useExternalModelGroups(
    runtime,
    session !== undefined &&
      !observed &&
      ((allowExternalSelection && empty) || externalRecipe !== undefined),
    providersVersion,
  );

  const refresh = useSessionRefresh(
    session,
    session !== undefined && !replaying,
    async (isCurrent) => {
      if (session === undefined || runtime === undefined) return;
      const targetWorkspace = workspace;
      const targetKey = workspaceCacheKey(targetWorkspace);
      try {
        if (observed) {
          const [models, recents] = await Promise.all([
            runtime.listModels(
              targetWorkspace !== undefined ? { workspaceRoot: targetWorkspace } : undefined,
            ),
            runtime.listRecentModels(),
          ]);
          if (!isCurrent()) return;
          modelCatalogCache.set(targetKey, { models, recents });
          const modelRef = view.config.model;
          const info =
            modelRef === undefined
              ? undefined
              : models.find((item) => refKey(item.ref) === refKey(modelRef));
          const available = info?.capabilities.reasoningEffort ?? [];
          const storedEffort = view.config.reasoningEffort;
          const effort: SnapshotEffort = {
            available,
            ...(storedEffort !== undefined
              ? { current: storedEffort, effective: storedEffort }
              : {}),
          };
          setSnapshot({
            recipe: externalRecipe,
            model: modelRef,
            preset: view.config.permissionPreset,
            effort,
            shell: undefined,
            models,
            recents,
          });
          setError(undefined);
          return;
        }
        const [state, effort, shell, models, recents] = await Promise.all([
          session.state(),
          session.reasoningEffortInfo(),
          session.shellInfo(),
          runtime.listModels(
            targetWorkspace !== undefined ? { workspaceRoot: targetWorkspace } : undefined,
          ),
          runtime.listRecentModels(),
        ]);
        if (!isCurrent()) return;
        modelCatalogCache.set(targetKey, { models, recents });
        const values = {
          recipe: externalRecipe,
          model: state.config.model,
          preset: state.config.permissionPreset,
          effort,
          shell,
        };
        if (presentation !== undefined) presentation.controls = values;
        setSnapshot({ ...values, models, recents });
        setError(undefined);
      } catch (failure) {
        if (isCurrent()) setError(message(failure));
      }
    },
  );

  // 持久条目、状态与配置变化时刷新
  useEffect(() => {
    void refresh();
  }, [
    refresh,
    replaying,
    observed,
    providersVersion,
    view.entries.length,
    view.status,
    view.config.model?.provider,
    view.config.model?.model,
    view.config.reasoningEffort,
    view.config.permissionPreset,
    externalRecipe,
  ]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    setSnapshot(null);
    setShells(undefined);
    setError(undefined);
    mutation.current = Promise.resolve();
  }, [session]);

  const choose = useCallback(
    (action: (target: RpcSession) => Promise<void>): Promise<void> => {
      if (session === undefined) return Promise.resolve();
      // 上一个变更超时未落地时放行——卡死的请求可能晚到，但写入幂等、
      // 最终结果以最后一次选择为准；挂起的请求不会再锁住之后的切换
      const next = Promise.race([
        mutation.current,
        new Promise<void>((resolve) => setTimeout(resolve, sessionMutationTimeout.ms)),
      ]).then(async () => {
        try {
          await action(session);
          if (current.current === session && mounted.current) await refresh();
        } catch (failure) {
          if (current.current === session && mounted.current) setError(message(failure));
        }
      });
      mutation.current = next;
      return next;
    },
    [session, refresh],
  );

  const loadShells = useCallback(() => {
    if (session === undefined) return;
    void session.listShells().then(
      (detected) => {
        if (current.current === session) setShells(detected);
      },
      (failure: unknown) => {
        if (current.current === session) setError(message(failure));
      },
    );
  }, [session]);

  const setShell = useCallback(
    async (kind: string) =>
      choose(async (session) => {
        await session.setShell(kind);
      }),
    [session, choose],
  );

  const cachedCatalog = modelCatalogCache.get(cacheKey);
  const models = snapshot?.models ?? cachedCatalog?.models ?? [];
  const recents = snapshot?.recents ?? cachedCatalog?.recents ?? [];
  const viewModel = view.config.model;
  const matchesConfig = (values: SessionControlValues | null | undefined) =>
    values !== undefined &&
    values !== null &&
    values.recipe === externalRecipe &&
    (externalRecipe === undefined ||
      viewModel === undefined ||
      (values.model?.provider === viewModel.provider && values.model.model === viewModel.model));
  const liveValues = matchesConfig(snapshot) ? snapshot : undefined;
  const cachedValues = presentation?.controls;
  const values = liveValues ?? (matchesConfig(cachedValues) ? cachedValues : undefined);
  const model = values?.model ?? viewModel;
  const busy = view.status !== "idle" && view.status !== "failed";
  const effort = values?.effort;
  const currentModel =
    model === undefined ? undefined : models.find((item) => refKey(item.ref) === refKey(model));
  const displayedExternalGroups =
    externalRecipe === undefined
      ? allowExternalSelection && empty
        ? externalGroups
        : []
      : externalGroups.filter((group) => group.recipe === externalRecipe);
  const externalModel = displayedExternalGroups
    .find((group) => group.recipe === externalRecipe)
    ?.models.find((item) => item.id === model?.model);
  const modelProvider = model?.provider;
  const modelId = model?.model;
  const liveExternalName = externalModel?.name;
  const cachedExternalModel = presentation?.externalModel;
  const externalModelName = externalGroupsLoaded
    ? liveExternalName
    : cachedExternalModel !== undefined &&
        cachedExternalModel.recipe === externalRecipe &&
        cachedExternalModel.ref.provider === modelProvider &&
        cachedExternalModel.ref.model === modelId
      ? cachedExternalModel.name
      : undefined;
  useEffect(() => {
    if (presentation === undefined || !externalGroupsLoaded || externalRecipe === undefined) return;
    presentation.externalModel =
      liveExternalName !== undefined && modelProvider !== undefined && modelId !== undefined
        ? {
            recipe: externalRecipe,
            ref: { provider: modelProvider, model: modelId },
            name: liveExternalName,
          }
        : undefined;
  }, [
    presentation,
    externalGroupsLoaded,
    externalRecipe,
    modelProvider,
    modelId,
    liveExternalName,
  ]);
  const modelLabel = externalModelName ?? currentModel?.displayName ?? modelId;
  const effortOptions =
    externalRecipe === undefined ? effort?.available : liveValues?.effort?.available;
  const modelControl: ChoiceControl = {
    onOpen: openModelSelector,
    value: model === undefined ? undefined : refKey(model),
    label: modelLabel ?? "模型 —",
    icon: model === undefined ? "box_3" : modelIconKey(currentModel?.ref ?? model),
    groups: [
      ...(externalRecipe === undefined ? modelGroups(models, recents) : []),
      ...externalModelGroups(displayedExternalGroups),
    ],
    ...(busy ? { disabled: "本轮结束后可切换" } : {}),
    onSelect: (value) =>
      choose(async (session) => {
        if (externalRecipe === undefined) {
          for (const group of displayedExternalGroups) {
            const external = group.models.find(
              (item) => refKey({ provider: group.recipe, model: item.id }) === value,
            );
            if (external !== undefined) {
              await session.setAgent({ recipe: group.recipe, model: external.id });
              return;
            }
          }
        }
        const info = models.find((item) => refKey(item.ref) === value);
        await session.setModel(info?.ref ?? value);
      }),
  };
  const effortControl: ChoiceControl = {
    value: effort?.current ?? view.config.reasoningEffort,
    label: effort?.current ?? view.config.reasoningEffort ?? "—",
    heading: `思考档位（${modelLabel ?? "—"}）`,
    groups: [
      {
        options: [...(externalRecipe === undefined ? ["off"] : []), ...(effortOptions ?? [])].map(
          effortOption,
        ),
      },
    ],
    ...(externalRecipe === undefined && effort?.available.length === 0
      ? { note: "该模型未声明可用思考档位" }
      : {}),
    onSelect: (value) =>
      choose(async (session) => {
        await session.setReasoningEffort(value);
        prefs?.update({ lastEffort: value });
      }),
  };
  const presetControl: ChoiceControl = {
    value: values?.preset ?? view.config.permissionPreset,
    label: values?.preset ?? view.config.permissionPreset ?? "—",
    groups: [{ options: sessionPresetOptions(externalRecipe) }],
    onSelect: (value) =>
      choose(async (session) => {
        await session.setPermissionPreset(value);
      }),
  };
  const controls: ComposerControls = {
    model: modelControl,
    effort: effortControl,
    preset: presetControl,
    ...(error !== undefined ? { error } : {}),
  };

  const shell = values?.shell;
  const shellControl: ChoiceControl = {
    value: shell?.selected,
    label: shell?.effective?.kind ?? shell?.selected ?? "—",
    groups: shellGroups(shells ?? [], shell?.effective?.kind ?? "—"),
    ...(() => {
      const notes = [
        shells === undefined
          ? "正在探测 Shell…"
          : shell?.overriddenBy !== undefined
            ? `选择被 ${shell.overriddenBy === "env" ? "NOCTURNE_SHELL" : "config.json"} 覆盖，当前实际使用 ${shell.effective?.kind ?? "—"}。`
            : undefined,
      ].filter((text): text is string => text !== undefined);
      return notes.length > 0 ? { note: notes.join("；") } : {};
    })(),
    onSelect: (value) =>
      choose(async (session) => {
        await session.setShell(value);
      }),
  };

  const visionHint = useCallback(async (): Promise<string | undefined> => {
    if (session === undefined) return undefined;
    const info = await session.visionInfo();
    if (info.imageInput) return undefined;
    if (info.available) {
      return `当前模型不支持图片，将由 ${info.model ?? "视觉模型"} 描述后发送`;
    }
    const currentModel = view.config.model;
    return `当前模型 ${currentModel === undefined ? "—" : `${currentModel.provider}/${currentModel.model}`} 未声明支持图片输入，图片不会发给模型`;
  }, [session, view.config.model]);

  return {
    controls,
    externalModelName,
    shellControl,
    shell,
    shells,
    loadShells,
    setShell,
    visionHint,
  };
}

export interface DraftCreateOptions {
  model: ModelRef | undefined;
  agent?: { recipe: string };
  reasoningEffort?: string;
  permissionPreset?: string;
  branch?: { name: string; create?: boolean };
}

export interface DraftControls {
  controls: ComposerControls;
  /** 第一条消息建会话用的选项；未触碰的预设/档位省略，让 Core 解析项目默认 */
  createOptions(): DraftCreateOptions;
  /** 模型列表与默认模型尚未读到 */
  loading: boolean;
  error?: string;
}

function pickDefaultModel(
  models: ModelInfo[],
  recents: ModelRef[],
  configured: ModelRef | undefined,
): ModelRef | undefined {
  const byKey = new Map(models.map((info) => [refKey(info.ref), info]));
  for (const ref of recents) {
    const info = byKey.get(refKey(ref));
    if (info !== undefined && info.unavailable === undefined) return info.ref;
  }
  if (configured !== undefined) {
    const info = byKey.get(refKey(configured));
    if (info?.unavailable === undefined) return configured;
  }
  return models.find((info) => info.unavailable === undefined)?.ref;
}

/**
 * 空状态（未建会话）的草稿控件：数据来自常驻后台的 runtime。
 * workspace 是草稿目标工作区（ADR-0051）：模型/设置查询按它合并项目层。
 */
export function useDraftControls(
  runtime: RpcRuntime | undefined,
  prefs: PrefsStore | undefined,
  /** 服务商配置变更计数：变化时重新拉取模型列表 */
  providersVersion = 0,
  workspace?: string | null,
  /**
   * false：不读设置（手机远程连接不开放 describeSettings）。未选过的档位与预设
   * 显示「默认」，建会话时省略，由 Core 按项目默认解析。
   */
  readSettings = true,
): DraftControls {
  const [data, setData] = useState<{
    models: ModelInfo[];
    recents: ModelRef[];
    configured: ModelRef | undefined;
    settings: SettingItem[];
  } | null>(null);
  const { groups: externalGroups, onOpen: openModelSelector } = useExternalModelGroups(
    runtime,
    readSettings,
    providersVersion,
  );
  const [picked, setPicked] = useState<{
    model?: string;
    effort?: string;
    preset?: string;
  }>({});
  const [error, setError] = useState<string | undefined>(undefined);
  const request = useRef(0);
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const settingsLabel = readSettings ? undefined : "默认";

  useEffect(() => {
    if (runtime === undefined) return;
    const id = ++request.current;
    let cancelled = false;
    const scope = workspace !== undefined && workspace !== null ? { workspaceRoot: workspace } : {};
    void Promise.all([
      runtime.listModels(scope),
      runtime.listRecentModels(),
      runtime.defaultModel(scope),
      readSettings ? runtime.describeSettings(scope) : Promise.resolve([]),
    ]).then(
      ([models, recents, configured, settings]) => {
        if (cancelled || id !== request.current) return;
        setData({ models, recents, configured, settings });
        setError(undefined);
        // lastEffort 作为初始（已选）档位；后续按所选模型的可用集合过滤
        const lastEffort = prefsRef.current?.get().lastEffort;
        if (lastEffort !== undefined) {
          setPicked((current) => ({ ...current, effort: current.effort ?? lastEffort }));
        }
      },
      (failure: unknown) => {
        if (!cancelled && id === request.current) setError(message(failure));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [runtime, providersVersion, workspace, readSettings]);

  const models = data?.models ?? [];
  const byKey = new Map(models.map((info) => [refKey(info.ref), info]));
  const defaultRef = pickDefaultModel(models, data?.recents ?? [], data?.configured);
  const modelKey = picked.model ?? (defaultRef === undefined ? undefined : refKey(defaultRef));
  const model = modelKey === undefined ? undefined : byKey.get(modelKey);
  const externalGroup = externalGroups.find((group) =>
    group.models.some(
      (item) => refKey({ provider: group.recipe, model: item.id }) === picked.model,
    ),
  );
  const externalModel = externalGroup?.models.find(
    (item) => refKey({ provider: externalGroup.recipe, model: item.id }) === picked.model,
  );
  const levels =
    externalModel === undefined
      ? ["off", ...(model?.capabilities.reasoningEffort ?? [])]
      : (externalModel.reasoningEffort ?? []);
  const settingsEffort = data?.settings.find((item) => item.key === "reasoningEffort")?.effective;
  const fallbackEffort =
    externalModel?.defaultReasoningEffort ??
    (settingsEffort !== undefined && levels.includes(settingsEffort) ? settingsEffort : "off");
  // 显式档位 = 用户选过或来自 prefs.lastEffort；模型切换后不在可用集合内则回落默认
  const effortExplicit = picked.effort !== undefined && levels.includes(picked.effort);
  const effort =
    picked.effort !== undefined && levels.includes(picked.effort) ? picked.effort : fallbackEffort;
  const pickedPreset =
    picked.preset ?? data?.settings.find((item) => item.key === "permissions.preset")?.effective;
  const presets = sessionPresetOptions(externalGroup?.recipe);
  const preset =
    externalGroup === undefined || presets.some((item) => item.value === pickedPreset)
      ? pickedPreset
      : "default";
  const effortNote =
    model !== undefined && (model.capabilities.reasoningEffort?.length ?? 0) === 0
      ? "该模型未声明可用思考档位"
      : undefined;

  const draftModelRef =
    externalGroup !== undefined && externalModel !== undefined
      ? { provider: externalGroup.recipe, model: externalModel.id }
      : (model?.ref ?? defaultRef);
  const draftModelLabel = externalModel?.name ?? model?.displayName ?? model?.ref.model;
  const controls: ComposerControls = {
    model: {
      onOpen: openModelSelector,
      value: modelKey,
      label: draftModelLabel ?? "模型 —",
      icon: draftModelRef === undefined ? "box_3" : modelIconKey(draftModelRef),
      groups: [...modelGroups(models, data?.recents ?? []), ...externalModelGroups(externalGroups)],
      onSelect: (value) => {
        setPicked((current) => ({ ...current, model: value }));
      },
    },
    effort: {
      value: effortExplicit || settingsLabel === undefined ? effort : undefined,
      label: effortExplicit ? effort : (settingsLabel ?? effort),
      heading: `思考档位（${draftModelLabel ?? "—"}）`,
      groups: [{ options: levels.map(effortOption) }],
      ...(effortNote !== undefined ? { note: effortNote } : {}),
      onSelect: (value) => {
        setPicked((current) => ({ ...current, effort: value }));
        prefs?.update({ lastEffort: value });
      },
    },
    preset: {
      value: preset,
      label: preset ?? settingsLabel ?? "—",
      groups: [{ options: presets }],
      onSelect: (value) => {
        setPicked((current) => ({ ...current, preset: value }));
      },
    },
    ...(error !== undefined ? { error } : {}),
  };

  const createOptions = (): DraftCreateOptions => ({
    model: draftModelRef,
    ...(externalGroup !== undefined ? { agent: { recipe: externalGroup.recipe } } : {}),
    ...(effortExplicit ? { reasoningEffort: effort } : {}),
    ...(picked.preset !== undefined && preset !== undefined ? { permissionPreset: preset } : {}),
  });

  return {
    controls,
    createOptions,
    loading: data === null && error === undefined,
    ...(error !== undefined ? { error } : {}),
  };
}
