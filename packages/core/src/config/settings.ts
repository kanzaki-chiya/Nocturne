/**
 * settings.json —— 程序维护的设置层（ADR-0034）。
 *
 * <NOCTURNE_HOME>/settings.json 由程序原子写入、只写自己的文件；与手写
 * config.json 分层合并时手写优先。白名单设置与通用字符串偏好
 * 共用此文件；读入保留未知字段原样写回。
 */
import { inferShellKindFromPath, isShellKind, type ShellSpec } from "../platform/index.js";
import type { Platform } from "../platform/index.js";
import { enqueueConfigWrite, writeJsonAtomic } from "./files.js";
import { parseConfigFile } from "./schema.js";
import type { ConfigFile, SettingsPatch } from "./types.js";
import { MODEL_ROLES } from "./types.js";
import type { CustomTheme, MemorySettings, ReasoningEffort } from "../protocol/index.js";
import {
  GIT_SETTING_KEYS,
  WORKTREE_SETTING_KEYS,
  isValidPluginSubagentId,
  isValidSubagentProfileName,
  normalizeWorktreeRootInput,
  validateCustomThemes,
} from "../protocol/index.js";

/** settings.json 的原始 JSON 对象（未知字段保留） */
type SettingsData = Record<string, unknown>;

export interface SettingsStore {
  disabledSkills(): string[];
  setSkillEnabled(name: string, enabled: boolean): Promise<void>;
  /** ADR-0054：settings.json 顶层的服务商/模型停用集合（用户级专用读写） */
  disabledProviders(): string[];
  disabledModels(): string[];
  setProviderEnabled(provider: string, enabled: boolean): Promise<void>;
  setModelsEnabled(provider: string, models: readonly string[], enabled: boolean): Promise<void>;
  /** 删除向导服务商时清除其在两个停用列表里的条目（ADR-0054 §2） */
  clearProviderToggles(provider: string): Promise<void>;
  /** ADR-0093：全局 settings.json 的 appearance.themePreset（不枚举预设、不参与项目合并） */
  themePreset(): string | undefined;
  /** 全局 settings.json 的 appearance.customThemes（不参与项目合并） */
  customThemes(): CustomTheme[] | undefined;
  /** ADR-0098：全局 settings.json 的 memory.{global,project} 已保存原文与生效值（缺省皆 true） */
  memoryFields(): { global?: boolean | undefined; project?: boolean | undefined } | undefined;
  memorySettings(): MemorySettings;
  /** ADR-0137：全局 settings.json 的 experimental.codeMode 已保存值（缺省 undefined，生效值 false） */
  codeModeField(): boolean | undefined;
  fields(): ConfigFile;
  update(patch: SettingsPatch): Promise<void>;
  setDefaultModel(model: string, effort: ReasoningEffort | null): Promise<void>;
  /** 当前 shell 层值原文；未设置或字段无效时为 undefined */
  shellFields(): { shell?: string | undefined; shellPath?: string | undefined } | undefined;
  /** shell 层值 → ShellSpec（kind+path）；无值时 undefined */
  shellSpec(): ShellSpec | undefined;
  /** /shell 写入端：原子重写文件并更新内存态（live getter 立即可见） */
  setShell(kind: string, path?: string): Promise<void>;
  getPreference(key: string): string | undefined;
  setPreference(key: string, value: string | undefined): Promise<void>;
}

const reservedFields = new Set([
  "skills",
  "model",
  "modelRoles",
  "decisionModel",
  "goalCheck",
  "subagents",
  "reasoningEffort",
  "permissions",
  "permission",
  "shell",
  "shellPath",
  "compaction",
  "notifications",
  "appearance",
  "memory",
  "experimental",
  "git",
  "worktree",
  "disabledProviders",
  "disabledModels",
]);

/** settings.json 顶层的字符串数组字段（缺失或类型不符时为空） */
function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

export function validateSettingsPatch(input: unknown): asserts input is SettingsPatch {
  const NOTIFY_KEYS = [
    "notifications.enabled",
    "notifications.events.attention",
    "notifications.events.error",
    "notifications.events.done",
    "notifications.doneAfterSeconds",
    "notifications.sound",
  ];
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    Object.keys(input).some(
      (key) =>
        key !== "decisionModel" &&
        key !== "goalCheck" &&
        key !== "permissions.preset" &&
        key !== "permission.reviewer" &&
        key !== "permission.reviewerRules" &&
        !MODEL_ROLES.some((role) => key === `modelRoles.${role}`) &&
        !key.startsWith("subagents.profiles.") &&
        !key.startsWith("subagents.pluginModels.") &&
        key !== "compaction.threshold" &&
        key !== "compaction.pruneLimit" &&
        key !== "mcp.toolSearch" &&
        key !== "appearance.themePreset" &&
        key !== "appearance.customThemes" &&
        key !== "memory.global" &&
        key !== "memory.project" &&
        key !== "experimental.codeMode" &&
        !(GIT_SETTING_KEYS as readonly string[]).includes(key) &&
        !(WORKTREE_SETTING_KEYS as readonly string[]).includes(key) &&
        !NOTIFY_KEYS.includes(key),
    )
  ) {
    throw new TypeError(
      "仅支持 decisionModel、goalCheck、permissions.preset、permission.reviewer、permission.reviewerRules、compaction.threshold、compaction.pruneLimit、mcp.toolSearch、modelRoles.*、notifications.*、subagents.profiles.*、appearance.themePreset、appearance.customThemes、memory.global、memory.project、experimental.codeMode、git.* 与 worktree.*；默认档位随默认模型经 setDefaultModel 保存",
    );
  }
  const patch = input as SettingsPatch;
  for (const key of ["memory.global", "memory.project", "experimental.codeMode"] as const) {
    const v = patch[key];
    if (v !== undefined && v !== null && typeof v !== "boolean") {
      throw new TypeError(`${key} 必须是布尔值或 null`);
    }
  }
  const themePreset = patch["appearance.themePreset"];
  if (
    themePreset !== undefined &&
    themePreset !== null &&
    (typeof themePreset !== "string" || themePreset.trim() === "")
  ) {
    throw new TypeError("appearance.themePreset 必须是非空字符串或 null");
  }
  const customThemes = patch["appearance.customThemes"];
  if (customThemes !== undefined && customThemes !== null) {
    const parsed = validateCustomThemes(customThemes);
    if (!parsed.ok) throw new TypeError(parsed.reason);
  }
  for (const [key, value] of Object.entries(patch)) {
    if (key.startsWith("subagents.profiles.")) {
      const name = key.slice("subagents.profiles.".length);
      if (!isValidSubagentProfileName(name)) throw new TypeError(`无效档位名：${name}`);
      if (value == null) continue;
      const parsed = parseConfigFile(
        { subagents: { profiles: { [name]: value } } },
        "settings.json",
      );
      if (parsed.subagentProfileWarnings?.length)
        throw new TypeError(parsed.subagentProfileWarnings.join("；"));
      continue;
    }
    if (key.startsWith("subagents.pluginModels.")) {
      const id = key.slice("subagents.pluginModels.".length);
      if (!isValidPluginSubagentId(id)) throw new TypeError(`无效插件子代理名：${id}`);
      if (value == null) continue;
      const parsed = parseConfigFile(
        { subagents: { pluginModels: { [id]: value } } },
        "settings.json",
      );
      if (parsed.subagentProfileWarnings?.length)
        throw new TypeError(parsed.subagentProfileWarnings.join("；"));
    }
  }
  const preset = patch["permissions.preset"];
  const attention = patch["notifications.events.attention"];
  const error = patch["notifications.events.error"];
  const done = patch["notifications.events.done"];
  parseConfigFile(
    {
      modelRoles: Object.fromEntries(
        MODEL_ROLES.flatMap((role) => {
          const ref = patch[`modelRoles.${role}`];
          return ref != null ? [[role, ref]] : [];
        }),
      ),
      ...(patch.decisionModel != null ? { decisionModel: patch.decisionModel } : {}),
      ...(patch.goalCheck != null ? { goalCheck: patch.goalCheck } : {}),
      ...(patch["compaction.threshold"] != null || patch["compaction.pruneLimit"] != null
        ? {
            compaction: {
              ...(patch["compaction.threshold"] != null
                ? { threshold: patch["compaction.threshold"] }
                : {}),
              ...(patch["compaction.pruneLimit"] != null
                ? { pruneLimit: patch["compaction.pruneLimit"] }
                : {}),
            },
          }
        : {}),
      ...(patch["mcp.toolSearch"] != null ? { mcp: { toolSearch: patch["mcp.toolSearch"] } } : {}),
      ...(preset !== null && preset !== undefined ? { permissions: { preset } } : {}),
      ...(patch["permission.reviewer"] != null || patch["permission.reviewerRules"] != null
        ? {
            permission: {
              ...(patch["permission.reviewer"] != null
                ? { reviewer: patch["permission.reviewer"] }
                : {}),
              ...(patch["permission.reviewerRules"] != null
                ? { reviewerRules: patch["permission.reviewerRules"] }
                : {}),
            },
          }
        : {}),
      ...(patch["notifications.enabled"] != null ||
      attention != null ||
      error != null ||
      done != null ||
      patch["notifications.doneAfterSeconds"] != null ||
      patch["notifications.sound"] != null
        ? {
            notifications: {
              ...(patch["notifications.enabled"] != null
                ? { enabled: patch["notifications.enabled"] }
                : {}),
              ...(attention != null || error != null || done != null
                ? {
                    events: {
                      ...(attention != null ? { attention } : {}),
                      ...(error != null ? { error } : {}),
                      ...(done != null ? { done } : {}),
                    },
                  }
                : {}),
              ...(patch["notifications.doneAfterSeconds"] != null
                ? { doneAfterSeconds: patch["notifications.doneAfterSeconds"] }
                : {}),
              ...(patch["notifications.sound"] != null
                ? { sound: patch["notifications.sound"] }
                : {}),
            },
          }
        : {}),
      ...(patch["git.branchPrefix"] != null ||
      patch["git.forcePush"] != null ||
      patch["git.mergeMethod"] != null ||
      patch["git.draftPr"] != null ||
      patch["git.reviewView"] != null ||
      patch["git.instructions.commit"] != null ||
      patch["git.instructions.prTitle"] != null ||
      patch["git.instructions.prBody"] != null
        ? {
            git: {
              ...(patch["git.branchPrefix"] != null
                ? { branchPrefix: patch["git.branchPrefix"] }
                : {}),
              ...(patch["git.forcePush"] != null ? { forcePush: patch["git.forcePush"] } : {}),
              ...(patch["git.mergeMethod"] != null
                ? { mergeMethod: patch["git.mergeMethod"] }
                : {}),
              ...(patch["git.draftPr"] != null ? { draftPr: patch["git.draftPr"] } : {}),
              ...(patch["git.reviewView"] != null ? { reviewView: patch["git.reviewView"] } : {}),
              ...(patch["git.instructions.commit"] != null ||
              patch["git.instructions.prTitle"] != null ||
              patch["git.instructions.prBody"] != null
                ? {
                    instructions: {
                      ...(patch["git.instructions.commit"] != null
                        ? { commit: patch["git.instructions.commit"] }
                        : {}),
                      ...(patch["git.instructions.prTitle"] != null
                        ? { prTitle: patch["git.instructions.prTitle"] }
                        : {}),
                      ...(patch["git.instructions.prBody"] != null
                        ? { prBody: patch["git.instructions.prBody"] }
                        : {}),
                    },
                  }
                : {}),
            },
          }
        : {}),
      ...(patch["worktree.sessionRoot"] != null ||
      patch["worktree.subagentRoot"] != null ||
      patch["worktree.fetchBeforeCreate"] != null ||
      patch["worktree.autoDelete"] != null ||
      patch["worktree.keepCount"] != null ||
      patch["worktree.askBeforeDelete"] != null
        ? {
            worktree: {
              ...(patch["worktree.sessionRoot"] != null
                ? {
                    sessionRoot:
                      typeof patch["worktree.sessionRoot"] === "string"
                        ? normalizeWorktreeRootInput(patch["worktree.sessionRoot"])
                        : patch["worktree.sessionRoot"],
                  }
                : {}),
              ...(patch["worktree.subagentRoot"] != null
                ? {
                    subagentRoot:
                      typeof patch["worktree.subagentRoot"] === "string"
                        ? normalizeWorktreeRootInput(patch["worktree.subagentRoot"])
                        : patch["worktree.subagentRoot"],
                  }
                : {}),
              ...(patch["worktree.fetchBeforeCreate"] != null
                ? { fetchBeforeCreate: patch["worktree.fetchBeforeCreate"] }
                : {}),
              ...(patch["worktree.autoDelete"] != null
                ? { autoDelete: patch["worktree.autoDelete"] }
                : {}),
              ...(patch["worktree.keepCount"] != null
                ? { keepCount: patch["worktree.keepCount"] }
                : {}),
              ...(patch["worktree.askBeforeDelete"] != null
                ? { askBeforeDelete: patch["worktree.askBeforeDelete"] }
                : {}),
            },
          }
        : {}),
    },
    "settings.json",
  );
}

function configFields(data: SettingsData, warn?: (message: string) => void): ConfigFile {
  let result: ConfigFile = {};
  for (const key of [
    "model",
    "modelRoles",
    "decisionModel",
    "goalCheck",
    "subagents",
    "reasoningEffort",
    "shell",
    "shellPath",
    "permissions",
  ] as const) {
    if (!Object.hasOwn(data, key)) continue;
    const value =
      key === "permissions" &&
      typeof data.permissions === "object" &&
      data.permissions !== null &&
      !Array.isArray(data.permissions)
        ? { preset: (data.permissions as { preset?: unknown }).preset }
        : data[key];
    try {
      result = { ...result, ...parseConfigFile({ [key]: value }, "settings.json") };
    } catch {
      warn?.(`settings.json 的 ${key} 无效，已忽略`);
    }
  }
  if (Object.hasOwn(data, "compaction")) {
    const compaction = data.compaction;
    if (typeof compaction !== "object" || compaction === null || Array.isArray(compaction)) {
      warn?.("settings.json 的 compaction 无效，已忽略");
    } else {
      for (const key of ["threshold", "pruneLimit"] as const) {
        const value = (compaction as Record<string, unknown>)[key];
        if (value === undefined) continue;
        try {
          const parsed = parseConfigFile({ compaction: { [key]: value } }, "settings.json");
          result = {
            ...result,
            compaction: { ...result.compaction, ...parsed.compaction },
          };
        } catch {
          warn?.(`settings.json 的 compaction.${key} 无效，已忽略`);
        }
      }
    }
  }
  if (Object.hasOwn(data, "mcp")) {
    const mcp = data.mcp;
    if (typeof mcp !== "object" || mcp === null || Array.isArray(mcp)) {
      warn?.("settings.json 的 mcp 无效，已忽略");
    } else {
      const toolSearch = (mcp as Record<string, unknown>).toolSearch;
      if (toolSearch !== undefined) {
        try {
          const parsed = parseConfigFile({ mcp: { toolSearch } }, "settings.json");
          result = { ...result, mcp: { ...result.mcp, ...parsed.mcp } };
        } catch {
          warn?.("settings.json 的 mcp.toolSearch 无效，已忽略");
        }
      }
    }
  }
  // permission 的两个字段各自校验：追加规则写坏不能连累已配置的审查器
  if (Object.hasOwn(data, "permission")) {
    const permission = data.permission;
    if (typeof permission !== "object" || permission === null || Array.isArray(permission)) {
      warn?.("settings.json 的 permission 无效，已忽略");
    } else {
      for (const key of ["reviewer", "reviewerRules"] as const) {
        const value = (permission as Record<string, unknown>)[key];
        if (value === undefined) continue;
        try {
          const parsed = parseConfigFile({ permission: { [key]: value } }, "settings.json");
          result = {
            ...result,
            permission: { ...result.permission, ...parsed.permission },
          };
        } catch {
          warn?.(`settings.json 的 permission.${key} 无效，已忽略`);
        }
      }
    }
  }
  if (Object.hasOwn(data, "notifications")) {
    const notification = data.notifications;
    if (typeof notification !== "object" || notification === null || Array.isArray(notification)) {
      warn?.("settings.json 的 notifications 无效，已忽略");
    } else {
      const fields = notification as Record<string, unknown>;
      for (const key of ["enabled", "doneAfterSeconds", "sound"] as const) {
        if (!Object.hasOwn(fields, key)) continue;
        try {
          const parsed = parseConfigFile(
            { notifications: { [key]: fields[key] } },
            "settings.json",
          );
          result.notifications = { ...result.notifications, ...parsed.notifications };
        } catch {
          warn?.(`settings.json 的 notifications.${key} 无效，已忽略`);
        }
      }
      if (Object.hasOwn(fields, "events")) {
        const events = fields.events;
        if (typeof events !== "object" || events === null || Array.isArray(events)) {
          warn?.("settings.json 的 notifications.events 无效，已忽略");
        } else {
          const eventFields = events as Record<string, unknown>;
          for (const key of ["attention", "error", "done"] as const) {
            if (!Object.hasOwn(eventFields, key)) continue;
            try {
              const parsed = parseConfigFile(
                { notifications: { events: { [key]: eventFields[key] } } },
                "settings.json",
              );
              result.notifications = {
                ...result.notifications,
                events: { ...result.notifications?.events, ...parsed.notifications?.events },
              };
            } catch {
              warn?.(`settings.json 的 notifications.events.${key} 无效，已忽略`);
            }
          }
        }
      }
    }
  }
  if (Object.hasOwn(data, "git")) {
    const git = data.git;
    if (typeof git !== "object" || git === null || Array.isArray(git)) {
      warn?.("settings.json 的 git 无效，已忽略");
    } else {
      const fields = git as Record<string, unknown>;
      for (const key of [
        "branchPrefix",
        "forcePush",
        "mergeMethod",
        "draftPr",
        "reviewView",
      ] as const) {
        if (!Object.hasOwn(fields, key) || fields[key] === undefined) continue;
        try {
          const parsed = parseConfigFile({ git: { [key]: fields[key] } }, "settings.json");
          result.git = { ...result.git, ...parsed.git };
        } catch {
          warn?.(`settings.json 的 git.${key} 无效，已忽略`);
        }
      }
      if (Object.hasOwn(fields, "instructions")) {
        const instructions = fields.instructions;
        if (
          typeof instructions !== "object" ||
          instructions === null ||
          Array.isArray(instructions)
        ) {
          warn?.("settings.json 的 git.instructions 无效，已忽略");
        } else {
          const insFields = instructions as Record<string, unknown>;
          for (const key of ["commit", "prTitle", "prBody"] as const) {
            if (!Object.hasOwn(insFields, key) || insFields[key] === undefined) continue;
            try {
              const parsed = parseConfigFile(
                { git: { instructions: { [key]: insFields[key] } } },
                "settings.json",
              );
              result.git = {
                ...result.git,
                instructions: { ...result.git?.instructions, ...parsed.git?.instructions },
              };
            } catch {
              warn?.(`settings.json 的 git.instructions.${key} 无效，已忽略`);
            }
          }
        }
      }
    }
  }
  if (Object.hasOwn(data, "worktree")) {
    const worktree = data.worktree;
    if (typeof worktree !== "object" || worktree === null || Array.isArray(worktree)) {
      warn?.("settings.json 的 worktree 无效，已忽略");
    } else {
      const fields = worktree as Record<string, unknown>;
      for (const key of [
        "sessionRoot",
        "subagentRoot",
        "fetchBeforeCreate",
        "autoDelete",
        "keepCount",
        "askBeforeDelete",
      ] as const) {
        if (!Object.hasOwn(fields, key) || fields[key] === undefined) continue;
        try {
          const value =
            (key === "sessionRoot" || key === "subagentRoot") && typeof fields[key] === "string"
              ? normalizeWorktreeRootInput(fields[key])
              : fields[key];
          const parsed = parseConfigFile({ worktree: { [key]: value } }, "settings.json");
          result.worktree = { ...result.worktree, ...parsed.worktree };
        } catch {
          warn?.(`settings.json 的 worktree.${key} 无效，已忽略`);
        }
      }
    }
  }
  if (
    result.shell === undefined &&
    result.shellPath !== undefined &&
    inferShellKindFromPath(result.shellPath) === undefined
  ) {
    delete result.shellPath;
  }
  return result;
}

function readShellFields(data: SettingsData):
  | {
      shell?: string | undefined;
      shellPath?: string | undefined;
    }
  | undefined {
  const shell = typeof data.shell === "string" ? data.shell : undefined;
  const shellPath = typeof data.shellPath === "string" ? data.shellPath : undefined;
  if (shell === undefined && shellPath === undefined) return undefined;
  return { shell, shellPath };
}

function toSpec(fields: {
  shell?: string | undefined;
  shellPath?: string | undefined;
}): ShellSpec | undefined {
  if (fields.shell !== undefined) {
    const lower = fields.shell.toLowerCase();
    if (lower === "auto") return { kind: "auto" };
    if (isShellKind(lower)) {
      return {
        kind: lower,
        ...(fields.shellPath !== undefined ? { path: fields.shellPath } : {}),
      };
    }
    // 无效种类名：忽略整个字段（加载时已警告），回退由上层/自动决定
    return undefined;
  }
  // 只有 shellPath：按文件名推断种类（与 specFromConfigFields 同一规则）
  if (fields.shellPath !== undefined) {
    const stem = inferShellKindFromPath(fields.shellPath);
    if (stem !== undefined) return { kind: stem, path: fields.shellPath };
  }
  return undefined;
}

function readAppearanceObject(
  data: SettingsData,
  warn?: (message: string) => void,
): Record<string, unknown> | undefined {
  if (!Object.hasOwn(data, "appearance")) return undefined;
  const appearance = data.appearance;
  if (typeof appearance !== "object" || appearance === null || Array.isArray(appearance)) {
    warn?.("settings.json 的 appearance 无效，已忽略");
    return undefined;
  }
  return appearance as Record<string, unknown>;
}

function readAppearanceThemePreset(
  data: SettingsData,
  warn?: (message: string) => void,
): string | undefined {
  const record = readAppearanceObject(data, warn);
  if (record === undefined) return undefined;
  if (!Object.hasOwn(record, "themePreset") || record.themePreset === undefined) {
    return undefined;
  }
  const preset = record.themePreset;
  if (typeof preset !== "string" || preset.trim() === "") {
    warn?.("settings.json 的 appearance.themePreset 无效，已忽略");
    return undefined;
  }
  return preset;
}

function readAppearanceCustomThemes(
  data: SettingsData,
  warn?: (message: string) => void,
): CustomTheme[] | undefined {
  const record = readAppearanceObject(data, warn);
  if (record === undefined) return undefined;
  if (!Object.hasOwn(record, "customThemes") || record.customThemes === undefined) {
    return undefined;
  }
  const parsed = validateCustomThemes(record.customThemes);
  if (!parsed.ok) {
    warn?.(`settings.json 的 appearance.customThemes 无效（${parsed.reason}），已忽略`);
    return undefined;
  }
  return parsed.themes;
}

function readMemoryFields(
  data: SettingsData,
  warn?: (message: string) => void,
): { global?: boolean | undefined; project?: boolean | undefined } | undefined {
  if (!Object.hasOwn(data, "memory")) return undefined;
  const memory = data.memory;
  if (typeof memory !== "object" || memory === null || Array.isArray(memory)) {
    warn?.("settings.json 的 memory 无效，已忽略");
    return undefined;
  }
  const record = memory as Record<string, unknown>;
  const out: { global?: boolean | undefined; project?: boolean | undefined } = {};
  for (const key of ["global", "project"] as const) {
    if (!Object.hasOwn(record, key) || record[key] === undefined) continue;
    if (typeof record[key] !== "boolean") {
      warn?.(`settings.json 的 memory.${key} 无效，已忽略`);
      continue;
    }
    out[key] = record[key];
  }
  return out.global !== undefined || out.project !== undefined ? out : undefined;
}

/** ADR-0137：settings.json 的 experimental.codeMode 已保存值；非法类型警告并忽略 */
function readCodeModeField(
  data: SettingsData,
  warn?: (message: string) => void,
): boolean | undefined {
  if (!Object.hasOwn(data, "experimental")) return undefined;
  const experimental = data.experimental;
  if (typeof experimental !== "object" || experimental === null || Array.isArray(experimental)) {
    warn?.("settings.json 的 experimental 无效，已忽略");
    return undefined;
  }
  const record = experimental as Record<string, unknown>;
  if (!Object.hasOwn(record, "codeMode") || record.codeMode === undefined) return undefined;
  if (typeof record.codeMode !== "boolean") {
    warn?.("settings.json 的 experimental.codeMode 无效，已忽略");
    return undefined;
  }
  return record.codeMode;
}

function readMemorySettings(data: SettingsData): MemorySettings {
  const fields = readMemoryFields(data);
  return {
    global: fields?.global ?? true,
    project: fields?.project ?? true,
  };
}

/**
 * 加载 settings.json：文件不存在 → 空设置；损坏 → 忽略并给警告
 * （设置层降级不阻塞启动，与项目配置损坏同一处理）。
 */
export async function loadSettingsStore(
  platform: Platform,
  settingsPath: string,
): Promise<{ store: SettingsStore; warning?: string | undefined }> {
  const { fs } = platform;
  let data: SettingsData = {};
  let warning: string | undefined;
  if (await fs.exists(settingsPath)) {
    try {
      const raw: unknown = JSON.parse(await fs.readTextFile(settingsPath));
      if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
        data = { ...(raw as SettingsData) };
      } else {
        warning = `settings.json 不是 JSON 对象，设置已忽略（${settingsPath}）`;
      }
    } catch (e) {
      warning = `settings.json 无法解析（${e instanceof Error ? e.message : String(e)}），设置已忽略`;
    }
  }
  const appendWarning = (message: string) => {
    warning = warning ? `${warning}\n${message}` : message;
  };
  configFields(data, appendWarning);
  if (readAppearanceObject(data, appendWarning) !== undefined) {
    readAppearanceThemePreset(data, appendWarning);
    readAppearanceCustomThemes(data, appendWarning);
  }
  readMemoryFields(data, appendWarning);
  readCodeModeField(data, appendWarning);
  const fields = readShellFields(data);
  if (
    fields?.shell !== undefined &&
    fields.shell.toLowerCase() !== "auto" &&
    !isShellKind(fields.shell.toLowerCase())
  ) {
    warning =
      (warning !== undefined ? `${warning}\n` : "") +
      `settings.json 的 shell="${fields.shell}" 无法识别（可选：auto | pwsh | powershell | bash | cmd | sh），已忽略`;
  }
  // shellPath 单独存在而文件名识别不出种类：不是有效声明，忽略并警告
  // （ADR-0022：shellPath 的语义是给指定种类换可执行文件；文件名推断
  // 只是兼容写法，识别不了不能静默回退自动）
  if (
    fields?.shell === undefined &&
    fields?.shellPath !== undefined &&
    inferShellKindFromPath(fields.shellPath) === undefined
  ) {
    warning =
      (warning !== undefined ? `${warning}\n` : "") +
      `settings.json 的 shellPath="${fields.shellPath}" 无法识别为支持的 shell 可执行文件，已忽略`;
  }

  let pending = Promise.resolve();
  function write(update: (next: SettingsData) => void): Promise<void> {
    const operation = pending.then(() =>
      enqueueConfigWrite(fs, async () => {
        const next = { ...data };
        update(next);
        await writeJsonAtomic(fs, platform.paths, settingsPath, next);
        data = next;
      }),
    );
    pending = operation.catch(() => undefined);
    return operation;
  }

  return {
    warning,
    store: {
      disabledSkills: () => {
        const value = (data.skills as { disabled?: unknown } | undefined)?.disabled;
        return Array.isArray(value)
          ? value.filter((name): name is string => typeof name === "string")
          : [];
      },
      async setSkillEnabled(name, enabled) {
        if (typeof name !== "string" || !name.trim() || typeof enabled !== "boolean")
          throw new TypeError("无效的技能开关");
        await write((next) => {
          const skills =
            typeof next.skills === "object" && next.skills !== null && !Array.isArray(next.skills)
              ? { ...(next.skills as Record<string, unknown>) }
              : {};
          const disabled = Array.isArray(skills.disabled)
            ? skills.disabled.filter(
                (item): item is string =>
                  typeof item === "string" && item.toLowerCase() !== name.toLowerCase(),
              )
            : [];
          if (!enabled) disabled.push(name);
          next.skills = { ...skills, disabled };
        });
      },
      disabledProviders: () => stringList(data.disabledProviders),
      disabledModels: () => stringList(data.disabledModels),
      async setProviderEnabled(provider, enabled) {
        if (typeof provider !== "string" || !provider.trim() || typeof enabled !== "boolean")
          throw new TypeError("无效的服务商开关");
        const id = provider.trim();
        await write((next) => {
          const kept = stringList(next.disabledProviders).filter((item) => item !== id);
          next.disabledProviders = enabled ? kept : [...kept, id];
        });
      },
      async setModelsEnabled(provider, models, enabled) {
        const list: unknown = models;
        if (
          typeof provider !== "string" ||
          !provider.trim() ||
          !Array.isArray(list) ||
          list.some((model: unknown) => typeof model !== "string" || model.trim() === "") ||
          typeof enabled !== "boolean"
        )
          throw new TypeError("无效的模型开关");
        const keys = new Set(
          (list as string[]).map((model) => `${provider.trim()}/${model.trim()}`),
        );
        await write((next) => {
          const kept = stringList(next.disabledModels).filter((item) => !keys.has(item));
          next.disabledModels = enabled ? kept : [...kept, ...keys];
        });
      },
      async clearProviderToggles(provider) {
        const id = provider.trim();
        const prefix = `${id}/`;
        await write((next) => {
          next.disabledProviders = stringList(next.disabledProviders).filter((item) => item !== id);
          next.disabledModels = stringList(next.disabledModels).filter(
            (item) => !item.startsWith(prefix),
          );
        });
      },
      themePreset: () => readAppearanceThemePreset(data),
      customThemes: () => readAppearanceCustomThemes(data),
      memoryFields: () => readMemoryFields(data),
      memorySettings: () => readMemorySettings(data),
      codeModeField: () => readCodeModeField(data),
      fields: () => configFields(data),
      async update(patch) {
        validateSettingsPatch(patch);
        const preset = patch["permissions.preset"];
        await write((next) => {
          const roles = { ...(next.modelRoles as Record<string, unknown> | undefined) };
          for (const role of MODEL_ROLES) {
            const ref = patch[`modelRoles.${role}`];
            if (ref === undefined) continue;
            if (ref === null) Reflect.deleteProperty(roles, role);
            else roles[role] = ref;
            next.modelRoles = roles;
          }
          for (const [key, value] of Object.entries(patch)) {
            if (key.startsWith("subagents.profiles.") && value !== undefined) {
              const name = key.slice("subagents.profiles.".length);
              const subagents =
                typeof next.subagents === "object" &&
                next.subagents !== null &&
                !Array.isArray(next.subagents)
                  ? { ...(next.subagents as Record<string, unknown>) }
                  : {};
              const profiles =
                typeof subagents.profiles === "object" &&
                subagents.profiles !== null &&
                !Array.isArray(subagents.profiles)
                  ? { ...(subagents.profiles as Record<string, unknown>) }
                  : {};
              if (value === null) Reflect.deleteProperty(profiles, name);
              else profiles[name] = value;
              if (Object.keys(profiles).length > 0) subagents.profiles = profiles;
              else delete subagents.profiles;
              if (Object.keys(subagents).length > 0) next.subagents = subagents;
              else delete next.subagents;
              continue;
            }
            if (key.startsWith("subagents.pluginModels.") && value !== undefined) {
              const id = key.slice("subagents.pluginModels.".length);
              const subagents =
                typeof next.subagents === "object" &&
                next.subagents !== null &&
                !Array.isArray(next.subagents)
                  ? { ...(next.subagents as Record<string, unknown>) }
                  : {};
              const pluginModels =
                typeof subagents.pluginModels === "object" &&
                subagents.pluginModels !== null &&
                !Array.isArray(subagents.pluginModels)
                  ? { ...(subagents.pluginModels as Record<string, unknown>) }
                  : {};
              if (value === null) Reflect.deleteProperty(pluginModels, id);
              else pluginModels[id] = value;
              if (Object.keys(pluginModels).length > 0) subagents.pluginModels = pluginModels;
              else delete subagents.pluginModels;
              if (Object.keys(subagents).length > 0) next.subagents = subagents;
              else delete next.subagents;
            }
          }
          const threshold = patch["compaction.threshold"];
          const pruneLimit = patch["compaction.pruneLimit"];
          if (threshold !== undefined || pruneLimit !== undefined) {
            const compaction =
              typeof next.compaction === "object" &&
              next.compaction !== null &&
              !Array.isArray(next.compaction)
                ? { ...(next.compaction as Record<string, unknown>) }
                : {};
            if (threshold !== undefined) {
              if (threshold === null) delete compaction.threshold;
              else compaction.threshold = threshold;
            }
            if (pruneLimit !== undefined) {
              if (pruneLimit === null) delete compaction.pruneLimit;
              else compaction.pruneLimit = pruneLimit;
            }
            next.compaction = compaction;
          }
          const toolSearch = patch["mcp.toolSearch"];
          if (toolSearch !== undefined) {
            const mcp =
              typeof next.mcp === "object" && next.mcp !== null && !Array.isArray(next.mcp)
                ? { ...(next.mcp as Record<string, unknown>) }
                : {};
            if (toolSearch === null) delete mcp.toolSearch;
            else mcp.toolSearch = toolSearch;
            next.mcp = mcp;
          }
          const decisionModel = patch.decisionModel;
          if (decisionModel !== undefined) {
            if (decisionModel === null) delete next.decisionModel;
            else next.decisionModel = decisionModel;
          }
          const goalCheck = patch.goalCheck;
          if (goalCheck !== undefined) {
            if (goalCheck === null) delete next.goalCheck;
            else next.goalCheck = goalCheck;
          }
          const reviewer = patch["permission.reviewer"];
          if (reviewer !== undefined) {
            const permission =
              typeof next.permission === "object" &&
              next.permission !== null &&
              !Array.isArray(next.permission)
                ? { ...(next.permission as Record<string, unknown>) }
                : {};
            if (reviewer === null) delete permission.reviewer;
            else permission.reviewer = reviewer;
            next.permission = permission;
          }
          const reviewerRules = patch["permission.reviewerRules"];
          if (reviewerRules !== undefined) {
            const permission =
              typeof next.permission === "object" &&
              next.permission !== null &&
              !Array.isArray(next.permission)
                ? { ...(next.permission as Record<string, unknown>) }
                : {};
            // 整段替换；空串视为删除该段，两段都空则删除 reviewerRules
            const rules: Record<string, string> = {};
            for (const field of ["ask", "allow"] as const) {
              const text = reviewerRules?.[field];
              if (text !== undefined && text.trim() !== "") rules[field] = text;
            }
            if (Object.keys(rules).length === 0) delete permission.reviewerRules;
            else permission.reviewerRules = rules;
            if (Object.keys(permission).length > 0) next.permission = permission;
            else delete next.permission;
          }
          if (preset !== undefined) {
            const permissions =
              typeof next.permissions === "object" &&
              next.permissions !== null &&
              !Array.isArray(next.permissions)
                ? { ...(next.permissions as Record<string, unknown>) }
                : {};
            if (preset === null) delete permissions.preset;
            else permissions.preset = preset;
            next.permissions = permissions;
          }
          const notifyEnabled = patch["notifications.enabled"];
          const notifyAttention = patch["notifications.events.attention"];
          const notifyError = patch["notifications.events.error"];
          const notifyDone = patch["notifications.events.done"];
          const notifyAfter = patch["notifications.doneAfterSeconds"];
          const notifySound = patch["notifications.sound"];
          if (
            notifyEnabled !== undefined ||
            notifyAttention !== undefined ||
            notifyError !== undefined ||
            notifyDone !== undefined ||
            notifyAfter !== undefined ||
            notifySound !== undefined
          ) {
            const raw = next.notifications;
            const notifications: Record<string, unknown> =
              typeof raw === "object" && raw !== null && !Array.isArray(raw)
                ? { ...(raw as Record<string, unknown>) }
                : {};
            const rawEvents = notifications.events;
            const events: Record<string, unknown> =
              typeof rawEvents === "object" && rawEvents !== null && !Array.isArray(rawEvents)
                ? { ...(rawEvents as Record<string, unknown>) }
                : {};
            if (notifyEnabled === null) delete notifications.enabled;
            else if (notifyEnabled !== undefined) notifications.enabled = notifyEnabled;
            if (notifyAttention === null) delete events.attention;
            else if (notifyAttention !== undefined) events.attention = notifyAttention;
            if (notifyError === null) delete events.error;
            else if (notifyError !== undefined) events.error = notifyError;
            if (notifyDone === null) delete events.done;
            else if (notifyDone !== undefined) events.done = notifyDone;
            if (Object.keys(events).length > 0) notifications.events = events;
            else delete notifications.events;
            if (notifyAfter === null) delete notifications.doneAfterSeconds;
            else if (notifyAfter !== undefined) notifications.doneAfterSeconds = notifyAfter;
            if (notifySound === null) delete notifications.sound;
            else if (notifySound !== undefined) notifications.sound = notifySound;
            if (Object.keys(notifications).length > 0) next.notifications = notifications;
            else delete next.notifications;
          }
          const themePreset = patch["appearance.themePreset"];
          const customThemes = patch["appearance.customThemes"];
          if (themePreset !== undefined || customThemes !== undefined) {
            const raw = next.appearance;
            const appearance: Record<string, unknown> =
              typeof raw === "object" && raw !== null && !Array.isArray(raw)
                ? { ...(raw as Record<string, unknown>) }
                : {};
            if (themePreset === null) delete appearance.themePreset;
            else if (themePreset !== undefined) appearance.themePreset = themePreset;
            if (customThemes === null) delete appearance.customThemes;
            else if (customThemes !== undefined) {
              const parsed = validateCustomThemes(customThemes);
              if (!parsed.ok) throw new TypeError(parsed.reason);
              appearance.customThemes = parsed.themes;
            }
            if (Object.keys(appearance).length > 0) next.appearance = appearance;
            else delete next.appearance;
          }
          const memoryGlobal = patch["memory.global"];
          const memoryProject = patch["memory.project"];
          if (memoryGlobal !== undefined || memoryProject !== undefined) {
            const raw = next.memory;
            const memory: Record<string, unknown> =
              typeof raw === "object" && raw !== null && !Array.isArray(raw)
                ? { ...(raw as Record<string, unknown>) }
                : {};
            if (memoryGlobal === null) delete memory.global;
            else if (memoryGlobal !== undefined) memory.global = memoryGlobal;
            if (memoryProject === null) delete memory.project;
            else if (memoryProject !== undefined) memory.project = memoryProject;
            if (Object.keys(memory).length > 0) next.memory = memory;
            else delete next.memory;
          }
          const codeMode = patch["experimental.codeMode"];
          if (codeMode !== undefined) {
            const raw = next.experimental;
            const experimental: Record<string, unknown> =
              typeof raw === "object" && raw !== null && !Array.isArray(raw)
                ? { ...(raw as Record<string, unknown>) }
                : {};
            if (codeMode === null) delete experimental.codeMode;
            else experimental.codeMode = codeMode;
            if (Object.keys(experimental).length > 0) next.experimental = experimental;
            else delete next.experimental;
          }
          const gitBranchPrefix = patch["git.branchPrefix"];
          const gitForcePush = patch["git.forcePush"];
          const gitMergeMethod = patch["git.mergeMethod"];
          const gitDraftPr = patch["git.draftPr"];
          const gitReviewView = patch["git.reviewView"];
          const gitInsCommit = patch["git.instructions.commit"];
          const gitInsPrTitle = patch["git.instructions.prTitle"];
          const gitInsPrBody = patch["git.instructions.prBody"];
          if (
            gitBranchPrefix !== undefined ||
            gitForcePush !== undefined ||
            gitMergeMethod !== undefined ||
            gitDraftPr !== undefined ||
            gitReviewView !== undefined ||
            gitInsCommit !== undefined ||
            gitInsPrTitle !== undefined ||
            gitInsPrBody !== undefined
          ) {
            const raw = next.git;
            const git: Record<string, unknown> =
              typeof raw === "object" && raw !== null && !Array.isArray(raw)
                ? { ...(raw as Record<string, unknown>) }
                : {};
            const rawIns = git.instructions;
            const instructions: Record<string, unknown> =
              typeof rawIns === "object" && rawIns !== null && !Array.isArray(rawIns)
                ? { ...(rawIns as Record<string, unknown>) }
                : {};
            if (gitBranchPrefix === null) delete git.branchPrefix;
            else if (gitBranchPrefix !== undefined) git.branchPrefix = gitBranchPrefix;
            if (gitForcePush === null) delete git.forcePush;
            else if (gitForcePush !== undefined) git.forcePush = gitForcePush;
            if (gitMergeMethod === null) delete git.mergeMethod;
            else if (gitMergeMethod !== undefined) git.mergeMethod = gitMergeMethod;
            if (gitDraftPr === null) delete git.draftPr;
            else if (gitDraftPr !== undefined) git.draftPr = gitDraftPr;
            if (gitReviewView === null) delete git.reviewView;
            else if (gitReviewView !== undefined) git.reviewView = gitReviewView;
            if (gitInsCommit === null || gitInsCommit === "") delete instructions.commit;
            else if (gitInsCommit !== undefined) instructions.commit = gitInsCommit;
            if (gitInsPrTitle === null || gitInsPrTitle === "") delete instructions.prTitle;
            else if (gitInsPrTitle !== undefined) instructions.prTitle = gitInsPrTitle;
            if (gitInsPrBody === null || gitInsPrBody === "") delete instructions.prBody;
            else if (gitInsPrBody !== undefined) instructions.prBody = gitInsPrBody;
            if (Object.keys(instructions).length > 0) git.instructions = instructions;
            else delete git.instructions;
            if (Object.keys(git).length > 0) next.git = git;
            else delete next.git;
          }
          const wtSessionRoot = patch["worktree.sessionRoot"];
          const wtSubagentRoot = patch["worktree.subagentRoot"];
          const wtFetch = patch["worktree.fetchBeforeCreate"];
          const wtAutoDelete = patch["worktree.autoDelete"];
          const wtKeepCount = patch["worktree.keepCount"];
          const wtAskDelete = patch["worktree.askBeforeDelete"];
          if (
            wtSessionRoot !== undefined ||
            wtSubagentRoot !== undefined ||
            wtFetch !== undefined ||
            wtAutoDelete !== undefined ||
            wtKeepCount !== undefined ||
            wtAskDelete !== undefined
          ) {
            const raw = next.worktree;
            const worktree: Record<string, unknown> =
              typeof raw === "object" && raw !== null && !Array.isArray(raw)
                ? { ...(raw as Record<string, unknown>) }
                : {};
            if (wtSessionRoot === null) delete worktree.sessionRoot;
            else if (wtSessionRoot !== undefined) {
              const normalized = normalizeWorktreeRootInput(wtSessionRoot);
              if (normalized === "") delete worktree.sessionRoot;
              else worktree.sessionRoot = normalized;
            }
            if (wtSubagentRoot === null) delete worktree.subagentRoot;
            else if (wtSubagentRoot !== undefined) {
              const normalized = normalizeWorktreeRootInput(wtSubagentRoot);
              if (normalized === "") delete worktree.subagentRoot;
              else worktree.subagentRoot = normalized;
            }
            if (wtFetch === null) delete worktree.fetchBeforeCreate;
            else if (wtFetch !== undefined) worktree.fetchBeforeCreate = wtFetch;
            if (wtAutoDelete === null) delete worktree.autoDelete;
            else if (wtAutoDelete !== undefined) worktree.autoDelete = wtAutoDelete;
            if (wtKeepCount === null) delete worktree.keepCount;
            else if (wtKeepCount !== undefined) worktree.keepCount = wtKeepCount;
            if (wtAskDelete === null) delete worktree.askBeforeDelete;
            else if (wtAskDelete !== undefined) worktree.askBeforeDelete = wtAskDelete;
            if (Object.keys(worktree).length > 0) next.worktree = worktree;
            else delete next.worktree;
          }
        });
      },
      async setDefaultModel(model, effort) {
        parseConfigFile(
          { model, ...(effort !== null ? { reasoningEffort: effort } : {}) },
          settingsPath,
        );
        await write((next) => {
          next.model = model;
          if (effort === null) delete next.reasoningEffort;
          else next.reasoningEffort = effort;
        });
      },
      shellFields: () => readShellFields(data),
      shellSpec: () => {
        const f = readShellFields(data);
        return f === undefined ? undefined : toSpec(f);
      },
      async setShell(kind, path) {
        await write((next) => {
          if (kind === "auto") {
            delete next.shell;
            delete next.shellPath;
          } else {
            next.shell = kind;
            if (path !== undefined) next.shellPath = path;
            else delete next.shellPath;
          }
        });
      },
      getPreference: (key) => {
        const value = Object.hasOwn(data, key) ? data[key] : undefined;
        return typeof value === "string" ? value : undefined;
      },
      async setPreference(key, value) {
        if (
          typeof key !== "string" ||
          !/^[a-z][a-z\d_-]*$/iu.test(key) ||
          reservedFields.has(key)
        ) {
          throw new TypeError(`不能写入保留或无效的偏好字段：${key}`);
        }
        if (value !== undefined && typeof value !== "string") {
          throw new TypeError(`偏好 ${key} 的值必须是字符串或 undefined`);
        }
        await write((next) => {
          if (value === undefined) Reflect.deleteProperty(next, key);
          else next[key] = value;
        });
      },
    },
  };
}
