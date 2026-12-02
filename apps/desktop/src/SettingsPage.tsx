/**
 * 设置区的常规 / 模型 / 外观三页（desktop-v4.html A、B、E 屏；服务商页在
 * ProvidersPage.tsx）：逐项保存（ADR-0045 第 7 节）。单值项改完立即写
 * settings.json；复合项开对话框，对话框里「保存」才落盘；失败时值回到原样，
 * 这一行下面写红字。主题与普通对话工作区只写本机 prefs，不进 Core。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { PermissionPresetName, ReasoningEffort } from "@nocturne/core/protocol";
import type { RpcClient } from "@nocturne/rpc/client";
import {
  baseFontStack,
  fontGroups,
  fontStack,
  resolvedTheme,
  type AppearancePrefs,
  type FontFamily,
  type ThemePref,
} from "./appearance";
import { AppearancePreview } from "./AppearancePreview";
import {
  CustomThemeDialog,
  seedForMode,
  type CustomTheme,
  type CustomThemeDialogRequest,
} from "./CustomThemeDialog";
import { ThemeCards } from "./ThemeCards";
import { presetOptions } from "./choice-info";
import { Dropdown, type DropdownOption } from "./Dropdown";
import {
  DONE_THRESHOLD_CHOICES,
  NOTIFY_DEFAULTS,
  thresholdLabel,
  type NotifyResult,
} from "./notify";
import { Scrim } from "./ProvidersPage";
import { refKey, shellGroups } from "./session-controls";
import { modelKeyText } from "./model-ref";
import { ChoiceMenu, Menu, MenuItem } from "./Menu";
import type {
  DecisionModelConfig,
  GeminiDecisionEndpoint,
  JevEndpoint,
  JevReviewerConfig,
  ModelInfo,
  ReviewerRules,
  ReviewerSampleResult,
  SecurityReviewerConfig,
  SettingItem,
  SettingsPatch,
} from "./rpc-types";
import { describeUpdateError, type CheckResult } from "./updater";
import { isMacOS } from "./platform";
import {
  FILE_OPENER_LABELS,
  FONT_SIZE_DEFAULT,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  isFileOpener,
  type FileOpener,
  type Prefs,
  type PrefsStore,
} from "./prefs";
import { LAYER_TEXT, settingOverrideTitle } from "./setting-source";
import {
  GOAL_CHECK_DISCLOSURE_PREF,
  GOAL_CHECK_OPTIONS,
  goalCheckSettingPatch,
  parseGoalCheckAccepted,
  readGoalCheckBackend,
  type GoalCheckBackend,
} from "./goal-check";
import { GitSettingsSection, WorktreeSettingsSection } from "./GitWorktreeSettings";
import {
  Button,
  DataTable,
  Field,
  ICON_MD,
  ICON_SM,
  Icon,
  IconButton,
  PageHeader,
  SegmentedControl,
  SettingsGroup,
  SettingsOpenRow,
  SettingsRow,
  Switch,
} from "./ui";

export type { ThemePref };

/** 设置 › 外观的字体与字号（本机 prefs，只在桌面端应用） */
export interface AppearanceControls {
  uiFont: string | undefined;
  codeFont: string | undefined;
  fontSize: number;
  themePreset?: string | undefined;
  customThemes?: readonly CustomTheme[] | undefined;
  onPresetChange?: ((id: string) => void) | undefined;
  /** 选择任意主题（含自定义主题）时调用；未传时回退调用 onPresetChange */
  onThemeSelect?: ((id: string) => void) | undefined;
  /**
   * 自定义主题增删改或导入在设置页完成一次 updateSettings 后的同步回调；
   * 父组件只需同步本地状态与 prefs，不再重复调 updateSettings。
   */
  onCustomThemesChange?:
    ((themes: CustomTheme[], selectedPreset: string | null) => void) | undefined;
  contentWidth?: Prefs["contentWidth"];
  onContentWidthChange?: ((width: NonNullable<Prefs["contentWidth"]>) => void) | undefined;
  reduceMotion?: Prefs["reduceMotion"];
  onReduceMotionChange?: ((reduce: boolean) => void) | undefined;
  /** 本机字体；没有外壳或读取失败时列表只剩「默认」 */
  listFonts?: (() => Promise<FontFamily[]>) | undefined;
  /** 写本机 prefs；返回 false 表示写不进存储（本次运行内仍生效） */
  onChange: (patch: Partial<AppearancePrefs>) => boolean;
}

const RESET_ICON = <Icon name="refresh_2" size={ICON_MD} />;

/** 字体下拉：首项「默认」，再按等宽/非等宽分两组；每个名字用它自己的字体显示 */
function FontPicker({
  kind,
  label,
  value,
  fonts,
  onChange,
}: {
  kind: "ui" | "code";
  label: string;
  value: string | undefined;
  fonts: readonly FontFamily[];
  onChange: (value: string | undefined) => void;
}) {
  const base = baseFontStack(document.documentElement, kind);
  const [first, second] = fontGroups(fonts, kind);
  // 存着的字体已卸载：仍列在第一组，触发器照常显示名字
  const missing =
    value !== undefined && !fonts.some((font) => font.name === value)
      ? [{ name: value, mono: kind === "code" }]
      : [];
  const option = (font: FontFamily, group: number): DropdownOption => ({
    value: font.name,
    label: font.name,
    group,
    style: { fontFamily: fontStack(font.name, base) },
  });
  const options: DropdownOption[] = [
    { value: "", label: "默认", group: 0, style: { fontFamily: base } },
    ...[...missing, ...first].map((font) => option(font, 1)),
    ...second.map((font) => option(font, 2)),
  ];
  return (
    <Dropdown
      label={label}
      value={value ?? ""}
      options={options}
      searchable
      emptyText={null}
      labelStyle={{ fontFamily: kind === "code" ? "var(--mono)" : "var(--sans)" }}
      onChange={(next) => {
        onChange(next === "" ? undefined : next);
      }}
    />
  );
}

/** 设置区里由本组件渲染的导航项（服务商页另见 ProvidersPage） */
export type SettingsPageSection = "general" | "models" | "appearance" | "git" | "worktrees";

const SECTION_HEAD: Record<SettingsPageSection, { title: string }> = {
  general: { title: "常规" },
  models: { title: "模型" },
  appearance: { title: "外观" },
  git: { title: "Git" },
  worktrees: { title: "工作树" },
};

const THEMES: { value: ThemePref; label: string }[] = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "月之亮面" },
  { value: "dark", label: "月之暗面" },
];

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 同步给外壳的下载设置：询问缺省开；dir 为 null = 系统「下载」文件夹 */
export function downloadSettings(prefs: Prefs): { ask: boolean; dir: string | null } {
  return { ask: prefs.downloadAsk !== false, dir: prefs.downloadDir ?? null };
}

/** 下载设置同步给外壳、选目录；没有下载外壳能力的宿主不给 */
export interface DownloadsHost {
  set: (ask: boolean, dir: string | null) => Promise<{ defaultDir: string | null }>;
  pickFolder: () => Promise<string | null>;
}

/**
 * 「每次询问保存位置」「保存位置」：写 prefs（缺省值不写），再同步给外壳。
 * 没设保存位置时显示系统「下载」文件夹（外壳给的路径）。
 */
function DownloadRows({ host, prefs }: { host: DownloadsHost; prefs: PrefsStore }) {
  const [settings, setSettings] = useState(() => downloadSettings(prefs.get()));
  const [defaultDir, setDefaultDir] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const sync = async (next: { ask: boolean; dir: string | null }) => {
    setError(null);
    try {
      const result = await host.set(next.ask, next.dir);
      setDefaultDir(result.defaultDir);
    } catch (e) {
      setError(errText(e));
    }
  };
  // 进入页面时取系统「下载」文件夹（同步一次当前设置）
  useEffect(() => {
    let live = true;
    const { ask, dir } = downloadSettings(prefs.get());
    host.set(ask, dir).then(
      (result) => {
        if (live) setDefaultDir(result.defaultDir);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [host, prefs]);

  const apply = (next: { ask: boolean; dir: string | null }) => {
    prefs.update({
      downloadAsk: next.ask ? undefined : false,
      downloadDir: next.dir ?? undefined,
    });
    setSettings(next);
    void sync(next);
  };
  const shown = settings.dir ?? defaultDir ?? "";
  return (
    <>
      <SettingsOpenRow
        label="保存位置"
        value={shown}
        mono
        valueTitle={shown}
        error={error ?? undefined}
        onClick={() => {
          void host.pickFolder().then(
            (dir) => {
              if (dir !== null) apply({ ...settings, dir });
            },
            (e: unknown) => {
              setError(errText(e));
            },
          );
        }}
      />
      <SettingsRow label="每次询问保存位置">
        <Switch
          aria-label="每次询问保存位置"
          checked={settings.ask}
          onChange={(ask) => {
            apply({ ...settings, ask });
          }}
        />
      </SettingsRow>
    </>
  );
}

/** 通知一节的键（ADR-0056）：「通知内容」三项在界面里同处一行 */
const NOTIFY_EVENT_KEYS = [
  "notifications.events.attention",
  "notifications.events.error",
  "notifications.events.done",
] as const;
const NOTIFY_THRESHOLD_KEYS = ["notifications.doneAfterSeconds"] as const;
const NOTIFY_TEST_KEY = "notifications.test";

type RoleKey = "task" | "vision" | "smol";
const ROLES: { role: RoleKey; label: string; unset: string }[] = [
  { role: "task", label: "子代理模型", unset: "跟随当前模型" },
  { role: "vision", label: "视觉模型", unset: "未设置" },
  { role: "smol", label: "轻量模型", unset: "跟随当前模型" },
];

const refText = modelKeyText;

/** 模型名与档位优先展示，服务商单独一行允许省略。off = 指向已停用模型（ADR-0054）。 */
function ModelValue({
  value,
  effort,
  off = false,
  overrideTitle,
}: {
  value: string;
  effort?: string | undefined;
  off?: boolean;
  overrideTitle?: string | undefined;
}) {
  const at = value.indexOf("/");
  const provider = at < 0 ? "" : value.slice(0, at);
  const model = at < 0 ? value : value.slice(at + 1);
  return (
    <span className={`model-value${off ? " off" : ""}`} title={overrideTitle ?? refText(value)}>
      <span className="model-primary">
        {model}
        {effort !== undefined && <span className="muted-value">{effort}</span>}
      </span>
      {provider !== "" && <span className="model-provider">{provider}</span>}
    </span>
  );
}

function DecisionModelValue({
  config,
  overrideTitle,
}: {
  config: DecisionModelConfig;
  overrideTitle?: string | undefined;
}) {
  const sourceLabel = config.source === "gemini" ? "Gemini" : "Jev";
  return (
    <span className="model-value" title={overrideTitle ?? `${config.model} · ${sourceLabel}`}>
      <span className="model-primary">{config.model}</span>
      <span className="model-provider">{sourceLabel}</span>
    </span>
  );
}

function reviewerText(
  cfg: SecurityReviewerConfig | undefined,
  decisionModel?: DecisionModelConfig,
): ReactNode {
  if (cfg === undefined || cfg.backend === "off") return "关闭";
  if (cfg.backend === "model") return refText(refKey(cfg.model));
  if (cfg.backend === "decision") {
    return decisionModel !== undefined ? <DecisionModelValue config={decisionModel} /> : "决策模型";
  }
  return (
    <DecisionModelValue
      config={{
        source: "jev",
        endpoint: cfg.endpoint,
        ...(cfg.endpoint === "custom" && cfg.baseURL !== undefined ? { baseURL: cfg.baseURL } : {}),
        model: cfg.model,
        credential: cfg.credential,
      }}
    />
  );
}

export function SettingsPage({
  section,
  client,
  theme,
  fileOpener,
  editors,
  workspace,
  defaultWorkspace,
  workspaceOverridden,
  downloads,
  prefs,
  update,
  onThemeChange,
  onFileOpenerChange,
  onWorkspaceChange,
  pickFolder,
  providersVersion,
  notifications,
  onConfigSaved,
  onOpenSubagents,
  onOpenModels,
  onOpenDirectory,
  onOpenSession,
  appearance,
}: {
  section: SettingsPageSection;
  client: RpcClient | undefined;
  theme: ThemePref;
  /** 回答内文件引用"默认打开方式"（本机 prefs，不进 Core） */
  fileOpener: FileOpener;
  /** 已安装的编辑器（只列检测到的） */
  editors: { vscode: boolean; cursor: boolean };
  /** 生效的普通对话工作区（prefs 覆盖 ?? 默认） */
  workspace: string | null;
  /** 外壳 plain_workspace 默认路径（恢复默认用） */
  defaultWorkspace: string | null;
  /** prefs 里存了自选位置（显示「恢复默认」） */
  workspaceOverridden: boolean;
  /** 没有下载外壳能力时不显示「下载」 */
  downloads?: DownloadsHost | undefined;
  prefs?: PrefsStore | undefined;
  /** 自动更新设置（ADR-0050）；桌面端总有 */
  update?: {
    /** 当前应用版本（来自 host.appVersion()；取不到时省略） */
    version?: string | undefined;
    /** 自动检查更新开关（默认开） */
    autoUpdate: boolean;
    /** 写本机 prefs；返回 false 表示写不进存储 */
    onAutoUpdateChange: (enabled: boolean) => boolean;
    /** 手动检查更新（不节流）；update 结果经 App 出全局提示条 */
    onCheck: () => Promise<CheckResult>;
  };
  /** 只写本机 prefs；返回 false 表示写不进存储 */
  onThemeChange: (theme: ThemePref) => boolean;
  /** 只写本机 prefs；返回 false 表示写不进存储 */
  onFileOpenerChange: (opener: FileOpener) => boolean;
  /** 切换普通对话工作区（null = 恢复默认）；返回错误文案或 undefined（成功） */
  onWorkspaceChange: (dir: string | null) => Promise<string | undefined>;
  pickFolder: () => Promise<string | null>;
  providersVersion: number;
  /**
   * 通知（ADR-0056）：「发送测试通知」走外壳同一个命令发一条测试通知；
   * 返回 shown=false + reason="disabled" 表示系统关掉了本应用的通知权限。
   */
  notifications: { sendTest: (sound: boolean) => Promise<NotifyResult> };
  /** 写设置成功后调用：桌面端据此刷新会话列表 */
  onConfigSaved?: () => void;
  onOpenSubagents?: () => void;
  onOpenModels?: () => void;
  /** 打开工作树或快照目录（系统文件管理器） */
  onOpenDirectory?: ((path: string) => Promise<void>) | undefined;
  /** 从工作树页跳回来源会话 */
  onOpenSession?: ((sessionId: string, projectPath: string) => void) | undefined;
  /** 外观页的字体与字号；不给时不显示这两组 */
  appearance?: AppearanceControls | undefined;
}) {
  const [items, setItems] = useState<SettingItem[] | null>(null);
  const [fonts, setFonts] = useState<FontFamily[]>([]);
  const listFonts = appearance?.listFonts;
  useEffect(() => {
    if (section !== "appearance" || listFonts === undefined) return;
    let alive = true;
    listFonts().then(
      (list) => {
        if (alive) setFonts(list);
      },
      () => {
        // 读取失败：列表只剩「默认」，不出错误文字
        if (alive) setFonts([]);
      },
    );
    return () => {
      alive = false;
    };
  }, [section, listFonts]);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [reviewerProviders, setReviewerProviders] = useState<string[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rowError, setRowError] = useState<Record<string, string>>({});
  const [toast, setToast] = useState<string | null>(null);
  /** 单值项保存中的乐观值；失败时清掉即回到原值 */
  const [pendingPreset, setPendingPreset] = useState<string | null>(null);
  const [pendingGoalCheck, setPendingGoalCheck] = useState<GoalCheckBackend | null>(null);
  const [goalCheckDisclosure, setGoalCheckDisclosure] = useState<{
    config: DecisionModelConfig;
    recipient: { id: DecisionRecipientId; label: string };
    accepted: Set<string>;
  } | null>(null);
  const [dialog, setDialog] = useState<
    null | "defaultModel" | "decisionModel" | "reviewer" | "threshold" | { role: RoleKey }
  >(null);
  const [themeDialog, setThemeDialog] = useState<CustomThemeDialogRequest | null>(null);
  const [localCustomThemes, setLocalCustomThemes] = useState<readonly CustomTheme[]>(
    () => appearance?.customThemes ?? [],
  );
  const [localPreset, setLocalPreset] = useState<string>(
    () => appearance?.themePreset ?? "workbench",
  );
  const [revealSeq, setRevealSeq] = useState(0);
  useEffect(() => {
    if (appearance?.customThemes !== undefined) setLocalCustomThemes(appearance.customThemes);
  }, [appearance?.customThemes]);
  useEffect(() => {
    if (appearance?.themePreset !== undefined) setLocalPreset(appearance.themePreset);
  }, [appearance?.themePreset]);
  const activeThemePreset = localPreset;
  const activeCustomThemes = localCustomThemes;
  const [wsBusy, setWsBusy] = useState(false);
  const [wsMenu, setWsMenu] = useState(false);
  const wsTrigger = useRef<HTMLButtonElement>(null);
  const [shells, setShells] = useState<
    Awaited<ReturnType<NonNullable<typeof client>["runtime"]["listShells"]>>
  >([]);
  const [shellMenu, setShellMenu] = useState(false);
  const [shellBusy, setShellBusy] = useState(false);
  /** 「发送测试通知」：busy 防重复点；blocked = 系统关掉了本应用的通知权限 */
  const [notifyTest, setNotifyTest] = useState<null | { busy: boolean; blocked: boolean }>(null);
  const [wtCleanOpen, setWtCleanOpen] = useState(false);
  const [wtCanClean, setWtCanClean] = useState(false);
  const shellTrigger = useRef<HTMLButtonElement>(null);
  const toastTimer = useRef<number | undefined>(undefined);

  const generation = useRef(0);
  const writing = useRef(0);
  const refresh = useCallback(async () => {
    if (client === undefined || section === "appearance" || writing.current > 0) return;
    const current = ++generation.current;
    setLoadError(null);
    const accept = () => current === generation.current && writing.current === 0;
    const load = async <T,>(request: Promise<T>, apply: (value: T) => void) => {
      try {
        const value = await request;
        if (accept()) apply(value);
      } catch (e) {
        if (accept()) setLoadError(errText(e));
      }
    };
    if (section === "git" || section === "worktrees") {
      await load(client.runtime.describeSettings(), setItems);
      return;
    }
    await Promise.all([
      load(client.runtime.describeSettings(), setItems),
      load(client.runtime.listModels(), setModels),
      load(client.runtime.listReviewerProviders(), (providers) => {
        setReviewerProviders(providers.map((provider) => provider.id));
      }),
    ]);
  }, [client, section]);
  useEffect(() => {
    void refresh();
    return () => {
      generation.current++;
    };
  }, [refresh, providersVersion]);
  useEffect(
    () => () => {
      window.clearTimeout(toastTimer.current);
    },
    [],
  );

  const showToast = (text: string) => {
    setToast(text);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => {
      setToast(null);
    }, 2200);
  };
  const setRowErr = (key: string, message: string | null) => {
    setRowError((cur) => {
      if (message !== null) return { ...cur, [key]: message };
      if (!(key in cur)) return cur;
      const { [key]: _removed, ...rest } = cur;
      return rest;
    });
  };

  const commitSettings = async (action: () => Promise<SettingItem[]>) => {
    writing.current++;
    generation.current++;
    try {
      const next = await action();
      generation.current++;
      if (Array.isArray(next)) setItems(next);
      return next;
    } finally {
      writing.current--;
    }
  };

  const commitCustomThemes = async (
    nextThemes: CustomTheme[],
    nextSelectedPreset: string | null | undefined,
    reveal: boolean,
  ) => {
    if (client !== undefined) {
      const patch: SettingsPatch = { "appearance.customThemes": nextThemes };
      if (nextSelectedPreset !== undefined) {
        patch["appearance.themePreset"] = nextSelectedPreset;
      }
      await commitSettings(() => client.runtime.updateSettings(patch));
    }
    setLocalCustomThemes(nextThemes);
    const resolvedPreset =
      nextSelectedPreset === undefined ? activeThemePreset : (nextSelectedPreset ?? "workbench");
    if (nextSelectedPreset !== undefined) {
      setLocalPreset(resolvedPreset);
    }
    appearance?.onCustomThemesChange?.(
      nextThemes,
      nextSelectedPreset === undefined ? activeThemePreset : nextSelectedPreset,
    );
    if (reveal) setRevealSeq((seq) => seq + 1);
    setThemeDialog(null);
  };

  /** 逐项保存：成功写回 items 并提示；失败把原因挂到该行（值仍是 items 里的原值） */
  const save = async (
    key: string,
    label: string,
    patch: SettingsPatch,
    options?: {
      reviewerKey?: string;
      decisionModelKey?: string;
      toastText?: string | undefined;
    },
  ): Promise<string | undefined> => {
    if (client === undefined) return "后台尚未就绪";
    setRowErr(key, null);
    try {
      const updateOptions =
        options?.reviewerKey !== undefined || options?.decisionModelKey !== undefined
          ? {
              ...(options.reviewerKey !== undefined ? { reviewerKey: options.reviewerKey } : {}),
              ...(options.decisionModelKey !== undefined
                ? { decisionModelKey: options.decisionModelKey }
                : {}),
            }
          : undefined;
      const next = await commitSettings(() => client.runtime.updateSettings(patch, updateOptions));
      onConfigSaved?.();
      const value = next.find((x) => x.key === key)?.effective;
      showToast(options?.toastText ?? `已保存 ${label}${value !== undefined ? ` = ${value}` : ""}`);
      return undefined;
    } catch (e) {
      const message = `保存失败：${errText(e)}，已恢复原值`;
      setRowErr(key, message);
      return errText(e);
    }
  };

  const item = (key: SettingItem["key"]) => items?.find((x) => x.key === key);
  /** ADR-0054：设置值指向停用模型（默认模型与模型角色都按未设置处理） */
  const modelOff = (value: string | undefined) =>
    value !== undefined &&
    items?.some((it) => it.effective === value && it.disabled !== undefined) === true;
  const defaultModelItem = item("defaultModel");
  const effortItem = item("reasoningEffort");
  const presetItem = item("permissions.preset");
  const decisionModelItem = item("decisionModel");
  const reviewerItem = item("permission.reviewer");
  const reviewerRulesItem = item("permission.reviewerRules");
  const goalCheckItem = items?.find((x) => (x.key as string) === "goalCheck");
  const thresholdItem = item("compaction.threshold");
  const pruneLimitItem = item("compaction.pruneLimit");
  const shellItem = item("shell");
  const decisionModelCfg = decisionModelItem?.decisionModel?.effective;
  const reviewerCfg = reviewerItem?.reviewer?.effective;
  const effectiveGoalCheck = readGoalCheckBackend(goalCheckItem);
  const goalCheckBackend = pendingGoalCheck ?? effectiveGoalCheck;

  const pickGoalCheck = async (next: GoalCheckBackend) => {
    if (next === goalCheckBackend || client === undefined) return;
    if (next === "decision" && decisionModelCfg !== undefined) {
      const raw = await client.runtime
        .getPreference(GOAL_CHECK_DISCLOSURE_PREF)
        .catch(() => undefined);
      const accepted = parseGoalCheckAccepted(raw);
      const recipient = decisionRecipient(decisionModelCfg);
      if (!accepted.has(recipient.id)) {
        setGoalCheckDisclosure({ config: decisionModelCfg, recipient, accepted });
        return;
      }
    }
    setPendingGoalCheck(next);
    try {
      await save("goalCheck", "目标核对", goalCheckSettingPatch(next));
    } finally {
      setPendingGoalCheck(null);
    }
  };

  // ── 通知（ADR-0056）：生效值读自 describeSettings，逐项保存 ──
  const notifyEnabled = item("notifications.enabled")?.effective !== "false";
  const notifyEvents = {
    attention: item("notifications.events.attention")?.effective !== "false",
    error: item("notifications.events.error")?.effective !== "false",
    done: item("notifications.events.done")?.effective !== "false",
  };
  const notifySound = item("notifications.sound")?.effective !== "false";
  /** 「通知内容」三个开关同处一行，共用覆盖警告：取被覆盖的一项 */
  const notifyEventsOverrideTitle = () => {
    const list = NOTIFY_EVENT_KEYS.map((key) => item(key));
    return settingOverrideTitle(list.find((entry) => entry?.overridden === true) ?? list[0]);
  };
  /** 阈值下拉：保存值不在档位里时单列一项「N 秒」并保留（不悄悄改成别的值） */
  const notifyThreshold = (() => {
    const entry = item("notifications.doneAfterSeconds");
    const raw = Number(entry?.saved ?? entry?.effective ?? NOTIFY_DEFAULTS.doneAfterSeconds);
    const seconds = Number.isFinite(raw) && raw >= 0 ? raw : NOTIFY_DEFAULTS.doneAfterSeconds;
    const options = DONE_THRESHOLD_CHOICES.map((choice) => ({
      value: String(choice.seconds),
      label: choice.label,
      description: `用时不到 ${choice.label}的轮不提醒`,
    }));
    if (!DONE_THRESHOLD_CHOICES.some((choice) => choice.seconds === seconds)) {
      options.push({
        value: String(seconds),
        label: thresholdLabel(seconds),
        description: "已保存的值，不在常用档位里",
      });
    }
    return { seconds, options };
  })();

  /** 「发送测试通知」：走外壳同一个通知命令，发一条「这是一条测试通知」 */
  const runNotifyTest = async () => {
    setNotifyTest({ busy: true, blocked: false });
    setRowErr(NOTIFY_TEST_KEY, null);
    try {
      const result: NotifyResult = await notifications.sendTest(notifySound);
      if (result.shown) {
        setNotifyTest(null);
        showToast("已发送测试通知");
        return;
      }
      if (result.reason === "disabled") {
        setNotifyTest({ busy: false, blocked: true });
        return;
      }
      setNotifyTest(null);
      setRowErr(NOTIFY_TEST_KEY, `发送失败：${result.detail ?? result.reason ?? "未知原因"}`);
    } catch (error) {
      setNotifyTest(null);
      setRowErr(NOTIFY_TEST_KEY, `发送失败：${errText(error)}`);
    }
  };

  const changeWorkspace = async (dir: string | null) => {
    setWsBusy(true);
    try {
      const err = await onWorkspaceChange(dir);
      setRowErr("workspace", err === undefined ? null : `保存失败：${err}`);
      if (err === undefined) showToast("已保存 普通对话工作区");
    } finally {
      setWsBusy(false);
    }
  };

  /** 手动「检查更新」：不节流；发现新版本时经 App 出全局提示条，这里只报失败原因 */
  const [updBusy, setUpdBusy] = useState(false);
  const runUpdateCheck = async () => {
    if (update === undefined) return;
    setUpdBusy(true);
    setRowErr("updateCheck", null);
    try {
      const result = await update.onCheck();
      if (result.kind === "error") {
        setRowErr("updateCheck", describeUpdateError(result.message));
      } else if (result.kind === "latest") {
        showToast("已是最新版本");
      }
      // "update"：App 的全局提示条接管
    } finally {
      setUpdBusy(false);
    }
  };

  const head = SECTION_HEAD[section];
  const needsCore = section !== "appearance";
  /** 一行可能对应多个键（「通知内容」三项）：合并成一条红字 */
  const errs = (...keys: string[]): ReactNode => {
    const list = keys.flatMap((key) => (rowError[key] !== undefined ? [rowError[key]] : []));
    if (list.length === 0) return undefined;
    if (list.length === 1) return list[0];
    return list.map((message) => <div key={message}>{message}</div>);
  };
  return (
    <section className="page3" data-testid="settings-page" aria-label={head.title}>
      {toast !== null && (
        <div className="toast3" role="status">
          <b>✓</b>
          {toast}
        </div>
      )}
      <div className="spage">
        <div className="readable">
          <PageHeader
            title={head.title}
            actions={
              section === "worktrees" && wtCanClean ? (
                <Button
                  onClick={() => {
                    setWtCleanOpen(true);
                  }}
                >
                  清理…
                </Button>
              ) : undefined
            }
          />
          <div className="sbody">
            {needsCore && client === undefined && (
              <p className="desc">后台尚未就绪，稍后自动刷新。</p>
            )}
            {needsCore && loadError !== null && <p className="desc err">{loadError}</p>}
            {needsCore && client !== undefined && items === null && loadError === null && (
              <p className="desc">加载中…</p>
            )}
            {section === "general" && items !== null && (
              <SettingsGroup title="权限与执行">
                <SettingsRow
                  label="默认权限预设"
                  overrideTitle={settingOverrideTitle(presetItem)}
                  error={errs("permissions.preset")}
                >
                  <Dropdown
                    label="默认权限预设"
                    value={pendingPreset ?? presetItem?.saved ?? ""}
                    options={[
                      {
                        value: "",
                        label: "跟随默认",
                        tag: presetItem?.effective ?? "—",
                      },
                      ...presetOptions(),
                    ]}
                    onChange={(v) => {
                      setPendingPreset(v);
                      void save("permissions.preset", "默认权限预设", {
                        "permissions.preset": v === "" ? null : (v as PermissionPresetName),
                      }).finally(() => {
                        setPendingPreset(null);
                      });
                    }}
                  />
                </SettingsRow>
                <SettingsOpenRow
                  label="安全审查"
                  value={reviewerText(reviewerCfg, decisionModelCfg)}
                  overrideTitle={settingOverrideTitle(reviewerItem)}
                  error={errs("permission.reviewer")}
                  onClick={() => {
                    setDialog("reviewer");
                  }}
                />
                <SettingsRow
                  label="目标核对"
                  overrideTitle={settingOverrideTitle(goalCheckItem)}
                  error={errs("goalCheck")}
                >
                  <SegmentedControl
                    aria-label="目标核对"
                    value={goalCheckBackend}
                    disabled={pendingGoalCheck !== null}
                    options={GOAL_CHECK_OPTIONS}
                    onChange={(next) => {
                      void pickGoalCheck(next);
                    }}
                  />
                </SettingsRow>
                {goalCheckBackend === "decision" && decisionModelCfg === undefined && (
                  <SettingsOpenRow
                    label="决策模型"
                    value="未设置"
                    onClick={() => {
                      onOpenModels?.();
                    }}
                  />
                )}
                {shellItem !== undefined && (
                  <SettingsRow
                    label="Shell"
                    overrideTitle={settingOverrideTitle(shellItem)}
                    error={errs("shell")}
                  >
                    {shellItem.source === "env" ||
                    shellItem.source === "user" ||
                    shellItem.source === "project" ? (
                      <>
                        <span className={shellItem.effective !== undefined ? "val mono" : "val"}>
                          {shellItem.effective ?? "自动"}
                        </span>
                        <span className="val dim">
                          {shellItem.source === "env"
                            ? "由环境变量 NOCTURNE_SHELL 指定"
                            : `由${LAYER_TEXT[shellItem.source]}指定`}
                        </span>
                      </>
                    ) : (
                      <button
                        type="button"
                        ref={shellTrigger}
                        className="dd"
                        aria-label="Shell"
                        aria-haspopup="menu"
                        aria-expanded={shellMenu}
                        disabled={shellBusy}
                        onClick={() => {
                          if (shellMenu) {
                            setShellMenu(false);
                            return;
                          }
                          setRowErr("shell", null);
                          void client?.runtime
                            .listShells()
                            .then((detected) => {
                              setShells(detected);
                              setShellMenu(true);
                            })
                            .catch((e: unknown) => {
                              setRowErr("shell", errText(e));
                            });
                        }}
                      >
                        <span className="dd-label">
                          {shellItem.saved ?? shellItem.effective ?? "自动"}
                        </span>
                        <Icon name="down_small" size={ICON_SM} className="ic" />
                      </button>
                    )}
                    {shellMenu && (
                      <ChoiceMenu
                        anchor={shellTrigger.current}
                        label="Shell"
                        control={{
                          value: shellItem.saved ?? "auto",
                          groups: shellGroups(
                            shells,
                            shellItem.effective === "auto" || shellItem.effective === undefined
                              ? (shells.find((item) => item.available && item.kind !== "powershell")
                                  ?.kind ?? "—")
                              : shellItem.effective,
                          ),
                          onSelect: async (value) => {
                            if (!client) return;
                            setShellBusy(true);
                            setRowErr("shell", null);
                            try {
                              await commitSettings(() => client.runtime.setShellSetting(value));
                              onConfigSaved?.();
                            } catch (e) {
                              setRowErr("shell", errText(e));
                            } finally {
                              setShellBusy(false);
                            }
                          },
                        }}
                        onClose={() => {
                          setShellMenu(false);
                        }}
                      />
                    )}
                  </SettingsRow>
                )}
                <SettingsOpenRow
                  label="压缩阈值"
                  value={thresholdText(thresholdItem?.effective, pruneLimitItem?.effective)}
                  overrideTitle={settingOverrideTitle(
                    pruneLimitItem?.overridden ? pruneLimitItem : thresholdItem,
                  )}
                  error={errs("compaction.threshold")}
                  onClick={() => {
                    setDialog("threshold");
                  }}
                />
              </SettingsGroup>
            )}
            {section === "general" && (
              <SettingsGroup title="文件">
                <SettingsOpenRow
                  label="普通对话工作区"
                  value={wsBusy ? "切换中…" : (workspace ?? "未就绪")}
                  mono={!wsBusy && workspace !== null}
                  valueTitle={workspace ?? undefined}
                  disabled={wsBusy || workspace === null}
                  error={errs("workspace")}
                  buttonRef={wsTrigger}
                  ariaHasPopup={workspaceOverridden ? "menu" : undefined}
                  ariaExpanded={workspaceOverridden ? wsMenu : undefined}
                  onClick={() => {
                    if (workspaceOverridden) {
                      setWsMenu((open) => !open);
                      return;
                    }
                    void pickFolder().then((dir) => {
                      if (dir !== null) void changeWorkspace(dir);
                    });
                  }}
                />
                {wsMenu && workspaceOverridden && !wsBusy && (
                  <Menu
                    anchor={wsTrigger.current}
                    align="right"
                    label="普通对话工作区"
                    onClose={() => {
                      setWsMenu(false);
                    }}
                  >
                    <MenuItem
                      label="更改…"
                      onSelect={() => {
                        setWsMenu(false);
                        void pickFolder().then((dir) => {
                          if (dir !== null) void changeWorkspace(dir);
                        });
                      }}
                    />
                    <MenuItem
                      label="恢复默认"
                      {...(defaultWorkspace ? { title: defaultWorkspace } : {})}
                      onSelect={() => {
                        setWsMenu(false);
                        void changeWorkspace(null);
                      }}
                    />
                  </Menu>
                )}
                <SettingsRow label="默认打开方式" error={errs("fileOpener")}>
                  <Dropdown
                    label="默认打开方式"
                    value={fileOpener}
                    options={[
                      {
                        value: "panel",
                        label: "Nocturne 面板",
                      },
                      { value: "system", label: "系统默认程序", description: "不带行号" },
                      ...(editors.vscode
                        ? [{ value: "vscode", label: "VS Code", description: "带行号跳转" }]
                        : []),
                      ...(editors.cursor
                        ? [{ value: "cursor", label: "Cursor", description: "带行号跳转" }]
                        : []),
                    ]}
                    onChange={(value) => {
                      if (!isFileOpener(value)) return;
                      const ok = onFileOpenerChange(value);
                      setRowErr("fileOpener", ok ? null : "本机存储不可写，设置只在本次运行内生效");
                      showToast(`已保存 默认打开方式 = ${FILE_OPENER_LABELS[value]}`);
                    }}
                  />
                </SettingsRow>
                {downloads !== undefined && prefs !== undefined && (
                  <DownloadRows host={downloads} prefs={prefs} />
                )}
              </SettingsGroup>
            )}
            {section === "general" && items !== null && (
              <SettingsGroup title="通知">
                <SettingsRow
                  label="通知"
                  overrideTitle={settingOverrideTitle(item("notifications.enabled"))}
                  error={errs("notifications.enabled")}
                >
                  <Switch
                    checked={notifyEnabled}
                    aria-label="通知"
                    onChange={(next) => {
                      void save("notifications.enabled", "通知", {
                        "notifications.enabled": next,
                      });
                    }}
                  />
                </SettingsRow>
                <SettingsRow
                  label="通知内容"
                  dimmed={!notifyEnabled}
                  overrideTitle={notifyEventsOverrideTitle()}
                  error={errs(...NOTIFY_EVENT_KEYS)}
                >
                  <Dropdown
                    label="通知内容"
                    values={[
                      ...(notifyEvents.attention ? ["notifications.events.attention"] : []),
                      ...(notifyEvents.error ? ["notifications.events.error"] : []),
                      ...(notifyEvents.done ? ["notifications.events.done"] : []),
                    ]}
                    disabled={!notifyEnabled ? "通知已关闭" : undefined}
                    options={[
                      {
                        value: "notifications.events.attention",
                        label: "需要确认（权限、提问）",
                        triggerLabel: "需要确认",
                      },
                      {
                        value: "notifications.events.error",
                        label: "出错停止",
                        triggerLabel: "出错停止",
                      },
                      {
                        value: "notifications.events.done",
                        label: "完成",
                        triggerLabel: "完成",
                      },
                    ]}
                    onChange={(nextValues: string[]) => {
                      const prevSet = new Set([
                        ...(notifyEvents.attention ? ["notifications.events.attention"] : []),
                        ...(notifyEvents.error ? ["notifications.events.error"] : []),
                        ...(notifyEvents.done ? ["notifications.events.done"] : []),
                      ]);
                      const nextSet = new Set(nextValues);
                      const eventEntries: readonly {
                        key: (typeof NOTIFY_EVENT_KEYS)[number];
                        label: string;
                      }[] = [
                        { key: "notifications.events.attention", label: "需要确认" },
                        { key: "notifications.events.error", label: "出错停止" },
                        { key: "notifications.events.done", label: "完成" },
                      ];
                      for (const entry of eventEntries) {
                        const had = prevSet.has(entry.key);
                        const has = nextSet.has(entry.key);
                        if (had !== has) {
                          const patch: SettingsPatch =
                            entry.key === "notifications.events.attention"
                              ? { "notifications.events.attention": has }
                              : entry.key === "notifications.events.error"
                                ? { "notifications.events.error": has }
                                : { "notifications.events.done": has };
                          void save(entry.key, entry.label, patch);
                          break;
                        }
                      }
                    }}
                  />
                </SettingsRow>
                <SettingsRow
                  label="提醒触发时长"
                  dimmed={!notifyEnabled || !notifyEvents.done}
                  overrideTitle={settingOverrideTitle(item("notifications.doneAfterSeconds"))}
                  error={errs(...NOTIFY_THRESHOLD_KEYS)}
                >
                  <Dropdown
                    label="提醒触发时长"
                    value={String(notifyThreshold.seconds)}
                    options={notifyThreshold.options}
                    disabled={
                      !notifyEnabled
                        ? "通知已关闭"
                        : !notifyEvents.done
                          ? "未勾选「完成」"
                          : undefined
                    }
                    onChange={(value) => {
                      void save("notifications.doneAfterSeconds", "提醒触发时长", {
                        "notifications.doneAfterSeconds": Number(value),
                      });
                    }}
                  />
                </SettingsRow>
                <SettingsRow
                  label="提示音"
                  dimmed={!notifyEnabled}
                  overrideTitle={settingOverrideTitle(item("notifications.sound"))}
                  error={errs("notifications.sound")}
                >
                  <Switch
                    checked={notifySound}
                    aria-label="提示音"
                    disabled={!notifyEnabled}
                    onChange={(next) => {
                      void save("notifications.sound", "提示音", {
                        "notifications.sound": next,
                      });
                    }}
                  />
                </SettingsRow>
                <SettingsRow
                  label="试一下"
                  dimmed={!notifyEnabled}
                  warning={
                    notifyTest?.blocked === true
                      ? isMacOS()
                        ? "macOS 已关闭 Nocturne 的通知，请到 系统设置 › 通知 打开"
                        : "Windows 已关闭 Nocturne 的通知，请到 系统 › 通知 打开"
                      : undefined
                  }
                  error={errs(NOTIFY_TEST_KEY)}
                >
                  <Button
                    size="sm"
                    disabled={!notifyEnabled || notifyTest?.busy === true}
                    onClick={() => void runNotifyTest()}
                  >
                    {notifyTest?.busy === true ? "发送中…" : "发送测试通知"}
                  </Button>
                </SettingsRow>
              </SettingsGroup>
            )}
            {section === "general" && update !== undefined && (
              <SettingsGroup title="更新">
                <SettingsRow label="自动检查更新" error={errs("autoUpdate")}>
                  <Switch
                    checked={update.autoUpdate}
                    aria-label="自动检查更新"
                    onChange={(next) => {
                      const ok = update.onAutoUpdateChange(next);
                      setRowErr("autoUpdate", ok ? null : "本机存储不可写，开关只在本次运行内生效");
                    }}
                  />
                </SettingsRow>
                <SettingsRow
                  label={
                    update.version !== undefined && update.version !== ""
                      ? `版本 ${update.version}`
                      : "检查更新"
                  }
                  error={errs("updateCheck")}
                >
                  <Button size="sm" disabled={updBusy} onClick={() => void runUpdateCheck()}>
                    {updBusy ? "检查中…" : "检查更新"}
                  </Button>
                </SettingsRow>
              </SettingsGroup>
            )}
            {section === "general" && items !== null && (
              <SettingsGroup title="实验">
                <SettingsRow label="Code Mode" error={errs("experimental.codeMode")}>
                  <Switch
                    checked={item("experimental.codeMode")?.effective === "true"}
                    aria-label="Code Mode"
                    onChange={(next) => {
                      void save("experimental.codeMode", "Code Mode", {
                        "experimental.codeMode": next,
                      });
                    }}
                  />
                </SettingsRow>
              </SettingsGroup>
            )}

            {section === "models" && items !== null && (
              <>
                <SettingsGroup title="默认">
                  <SettingsRow
                    label="默认模型与档位"
                    overrideTitle={settingOverrideTitle(defaultModelItem)}
                    warning={
                      modelOff(defaultModelItem?.effective)
                        ? "已停用，按未设置处理：新会话需要先选模型"
                        : undefined
                    }
                    error={errs("defaultModel")}
                  >
                    {defaultModelItem?.effective === undefined ? (
                      <span className="val dim">未设置</span>
                    ) : (
                      <ModelValue
                        value={defaultModelItem.effective}
                        effort={effortItem?.effective}
                        overrideTitle={settingOverrideTitle(defaultModelItem)}
                        off={modelOff(defaultModelItem.effective)}
                      />
                    )}
                    <Button
                      size="sm"
                      onClick={() => {
                        setDialog("defaultModel");
                      }}
                    >
                      选择
                    </Button>
                  </SettingsRow>
                </SettingsGroup>

                <SettingsGroup title="模型角色">
                  {ROLES.map(({ role, label, unset }) => {
                    const key = `modelRoles.${role}` as const;
                    const it = item(key);
                    return (
                      <SettingsRow
                        key={role}
                        label={label}
                        overrideTitle={settingOverrideTitle(it)}
                        warning={modelOff(it?.effective) ? "已停用，按未设置处理" : undefined}
                        error={errs(key)}
                      >
                        {it?.effective === undefined ? (
                          <span className="val dim">{unset}</span>
                        ) : (
                          <ModelValue
                            value={it.effective}
                            off={modelOff(it.effective)}
                            overrideTitle={settingOverrideTitle(it)}
                          />
                        )}
                        <Button
                          size="sm"
                          onClick={() => {
                            if (role === "task") onOpenSubagents?.();
                            else setDialog({ role });
                          }}
                        >
                          {role === "task" ? "设置 › 子代理" : "选择"}
                        </Button>
                      </SettingsRow>
                    );
                  })}
                  <SettingsRow
                    label="决策模型"
                    overrideTitle={settingOverrideTitle(decisionModelItem)}
                    error={errs("decisionModel")}
                  >
                    {decisionModelCfg === undefined ? (
                      <span className="val dim">未设置</span>
                    ) : (
                      <DecisionModelValue
                        config={decisionModelCfg}
                        overrideTitle={settingOverrideTitle(decisionModelItem)}
                      />
                    )}
                    <Button
                      size="sm"
                      onClick={() => {
                        setDialog("decisionModel");
                      }}
                    >
                      选择
                    </Button>
                  </SettingsRow>
                </SettingsGroup>
              </>
            )}

            {section === "appearance" && (
              <SettingsGroup
                title="主题"
                plain
                action={
                  <div className="theme-head-actions">
                    <button
                      type="button"
                      className="theme-link-btn"
                      onClick={() => {
                        setThemeDialog({ kind: "import" });
                      }}
                    >
                      <Icon name="download_2" size={ICON_SM} />
                      导入
                    </button>
                    <button
                      type="button"
                      className="theme-link-btn"
                      onClick={() => {
                        setThemeDialog({
                          kind: "new",
                          initialSeed: seedForMode(
                            activeThemePreset,
                            resolvedTheme(theme),
                            activeCustomThemes,
                          ),
                        });
                      }}
                    >
                      <Icon name="add" size={ICON_SM} />
                      新建
                    </button>
                  </div>
                }
              >
                <div className="card">
                  <SettingsRow label="模式">
                    <SegmentedControl
                      aria-label="模式"
                      options={THEMES}
                      value={theme}
                      onChange={(value) => {
                        onThemeChange(value);
                      }}
                    />
                  </SettingsRow>
                </div>
                <ThemeCards
                  value={activeThemePreset}
                  mode={theme}
                  customThemes={activeCustomThemes}
                  revealSeq={revealSeq}
                  onChange={(id) => {
                    setLocalPreset(id);
                    if (appearance?.onThemeSelect) {
                      appearance.onThemeSelect(id);
                    } else {
                      appearance?.onPresetChange?.(id);
                    }
                  }}
                  onEditCustom={(custom) => {
                    setThemeDialog({ kind: "edit", theme: custom });
                  }}
                />
              </SettingsGroup>
            )}
            {section === "appearance" && appearance !== undefined && (
              <>
                <SettingsGroup title="字体" className="font-group">
                  <SettingsRow label="界面字体" className="font-row">
                    <FontPicker
                      kind="ui"
                      label="界面字体"
                      value={appearance.uiFont}
                      fonts={fonts}
                      onChange={(uiFont) => {
                        const ok = appearance.onChange({ uiFont });
                        setRowErr(
                          "appearance",
                          ok ? null : "本机存储不可写，字体只在本次运行内生效",
                        );
                      }}
                    />
                  </SettingsRow>
                  <SettingsRow label="代码字体" className="font-row">
                    <FontPicker
                      kind="code"
                      label="代码字体"
                      value={appearance.codeFont}
                      fonts={fonts}
                      onChange={(codeFont) => {
                        const ok = appearance.onChange({ codeFont });
                        setRowErr(
                          "appearance",
                          ok ? null : "本机存储不可写，字体只在本次运行内生效",
                        );
                      }}
                    />
                  </SettingsRow>
                  <SettingsRow label="字号" labelFor="appearance-font-size" className="font-row">
                    <div className="size-ctl">
                      <input
                        id="appearance-font-size"
                        type="range"
                        min={FONT_SIZE_MIN}
                        max={FONT_SIZE_MAX}
                        step={1}
                        value={appearance.fontSize}
                        onChange={(event) => {
                          const size = Number(event.target.value);
                          const ok = appearance.onChange({
                            fontSize: size === FONT_SIZE_DEFAULT ? undefined : size,
                          });
                          setRowErr(
                            "appearance",
                            ok ? null : "本机存储不可写，字体只在本次运行内生效",
                          );
                        }}
                      />
                      <span className="size-num">{appearance.fontSize}</span>
                      <span className="size-reset-slot">
                        {appearance.fontSize !== FONT_SIZE_DEFAULT && (
                          <IconButton
                            size="sm"
                            aria-label="恢复默认"
                            title="恢复默认"
                            className="size-reset"
                            onClick={() => {
                              const ok = appearance.onChange({ fontSize: undefined });
                              setRowErr(
                                "appearance",
                                ok ? null : "本机存储不可写，字体只在本次运行内生效",
                              );
                              document.getElementById("appearance-font-size")?.focus();
                            }}
                          >
                            {RESET_ICON}
                          </IconButton>
                        )}
                      </span>
                    </div>
                  </SettingsRow>
                  {rowError.appearance !== undefined && (
                    <div className="desc err theme-err" role="alert">
                      {rowError.appearance}
                    </div>
                  )}
                </SettingsGroup>
                <SettingsGroup title="布局">
                  <SettingsRow label="内容宽度">
                    <SegmentedControl
                      aria-label="内容宽度"
                      options={[
                        { value: "standard", label: "标准" },
                        { value: "wide", label: "宽" },
                        { value: "full", label: "铺满" },
                      ]}
                      value={appearance.contentWidth ?? "standard"}
                      onChange={(width) => appearance.onContentWidthChange?.(width)}
                    />
                  </SettingsRow>
                </SettingsGroup>
                <SettingsGroup title="动效">
                  <SettingsRow label="减少动态效果">
                    <Switch
                      aria-label="减少动态效果"
                      checked={appearance.reduceMotion === true}
                      onChange={(reduce) => {
                        appearance.onReduceMotionChange?.(reduce);
                      }}
                    />
                  </SettingsRow>
                </SettingsGroup>
                <SettingsGroup title="预览" plain>
                  <AppearancePreview />
                </SettingsGroup>
              </>
            )}
            {section === "git" && items !== null && (
              <GitSettingsSection
                items={items}
                save={save}
                rowError={rowError}
                setRowErr={setRowErr}
                disabled={client === undefined}
              />
            )}
            {section === "worktrees" && items !== null && (
              <WorktreeSettingsSection
                client={client}
                items={items}
                version={providersVersion}
                save={save}
                showToast={showToast}
                rowError={rowError}
                setRowErr={setRowErr}
                cleanOpen={wtCleanOpen}
                onCloseClean={() => {
                  setWtCleanOpen(false);
                }}
                onCanCleanChange={setWtCanClean}
                onOpenDirectory={onOpenDirectory}
                onOpenSession={onOpenSession}
              />
            )}
          </div>
        </div>
      </div>

      {dialog === "defaultModel" && client !== undefined && (
        <DefaultModelDialog
          models={models}
          current={defaultModelItem?.effective}
          currentEffort={effortItem?.effective}
          onClose={() => {
            setDialog(null);
          }}
          onSave={async (model, effort) => {
            try {
              await commitSettings(() => client.runtime.setDefaultModel(model, effort));
              onConfigSaved?.();
              setRowErr("defaultModel", null);
              setDialog(null);
              showToast(
                `已保存 默认模型与档位 = ${refText(model)}${effort !== null ? `（${effort}）` : ""}`,
              );
              return undefined;
            } catch (e) {
              return errText(e);
            }
          }}
        />
      )}
      {goalCheckDisclosure !== null && client !== undefined && (
        <GoalCheckDisclosureDialog
          config={goalCheckDisclosure.config}
          recipient={goalCheckDisclosure.recipient}
          onClose={() => {
            setGoalCheckDisclosure(null);
          }}
          onConfirm={async () => {
            const err = await save("goalCheck", "目标核对", goalCheckSettingPatch("decision"));
            if (err === undefined) {
              const next = new Set(goalCheckDisclosure.accepted);
              next.add(goalCheckDisclosure.recipient.id);
              await client.runtime
                .setPreference(GOAL_CHECK_DISCLOSURE_PREF, [...next].join(","))
                .catch(() => undefined);
              setGoalCheckDisclosure(null);
            }
            return err;
          }}
        />
      )}
      {dialog === "decisionModel" && client !== undefined && (
        <DecisionModelDialog
          client={client}
          providers={reviewerProviders}
          current={decisionModelItem?.decisionModel?.saved ?? decisionModelCfg}
          goalCheckActive={effectiveGoalCheck === "decision"}
          onClose={() => {
            setDialog(null);
          }}
          onSave={async (patch, options) => {
            const err = await save("decisionModel", "决策模型", patch, options);
            if (err === undefined) setDialog(null);
            return err;
          }}
        />
      )}
      {dialog === "reviewer" && client !== undefined && (
        <ReviewerDialog
          client={client}
          models={models}
          decisionModel={decisionModelCfg}
          current={reviewerItem?.reviewer?.saved ?? reviewerCfg}
          currentRules={reviewerRulesItem?.reviewerRules?.saved}
          onOpenModels={() => {
            setDialog(null);
            onOpenModels?.();
          }}
          onClose={() => {
            setDialog(null);
          }}
          onSave={async (patch) => {
            const err = await save("permission.reviewer", "安全审查", patch);
            if (err === undefined) setDialog(null);
            return err;
          }}
        />
      )}
      {dialog === "threshold" && (
        <ThresholdDialog
          current={thresholdItem?.saved ?? ""}
          effective={thresholdItem?.effective}
          pruneLimitCurrent={pruneLimitItem?.saved ?? ""}
          pruneLimitEffective={pruneLimitItem?.effective}
          onClose={() => {
            setDialog(null);
          }}
          onSave={async (threshold, pruneLimit) => {
            const err = await save("compaction.threshold", "压缩阈值", {
              "compaction.threshold": threshold,
              "compaction.pruneLimit": pruneLimit,
            });
            if (err === undefined) setDialog(null);
            return err;
          }}
        />
      )}
      {dialog !== null && typeof dialog === "object" && (
        <RoleDialog
          label={ROLES.find((r) => r.role === dialog.role)?.label ?? dialog.role}
          unset={ROLES.find((r) => r.role === dialog.role)?.unset ?? "跟随当前模型"}
          models={
            dialog.role === "vision" ? models.filter((m) => m.capabilities.imageInput) : models
          }
          current={item(`modelRoles.${dialog.role}`)?.saved}
          onClose={() => {
            setDialog(null);
          }}
          onSave={async (ref) => {
            const key = `modelRoles.${dialog.role}` as const;
            const label = ROLES.find((r) => r.role === dialog.role)?.label ?? dialog.role;
            const err = await save(key, label, { [key]: ref } as SettingsPatch);
            if (err === undefined) setDialog(null);
            return err;
          }}
        />
      )}
      {themeDialog !== null && (
        <CustomThemeDialog
          request={themeDialog}
          existingThemes={activeCustomThemes}
          onClose={() => {
            setThemeDialog(null);
          }}
          onSave={async (saved, isNew) => {
            const nextThemes = isNew
              ? [...activeCustomThemes, saved]
              : activeCustomThemes.map((entry) => (entry.id === saved.id ? saved : entry));
            await commitCustomThemes(nextThemes, saved.id, true);
          }}
          onDelete={async (id) => {
            const nextThemes = activeCustomThemes.filter((entry) => entry.id !== id);
            const deletingCurrent = activeThemePreset === id;
            await commitCustomThemes(nextThemes, deletingCurrent ? null : undefined, false);
          }}
          onImport={async (imported) => {
            const nextThemes = [...activeCustomThemes, imported];
            await commitCustomThemes(nextThemes, imported.id, true);
          }}
        />
      )}
    </section>
  );
}

function thresholdText(value: string | undefined, pruneLimit?: string): string {
  if (value === undefined) return "默认";
  const base = value.endsWith("%") ? value : `${Number(value) / 1000}k`;
  if (pruneLimit === undefined || pruneLimit === "200000") return base;
  return pruneLimit === "0" ? `${base} · 不设修剪上限` : `${base} · 修剪上限 ${pruneLimit}`;
}

/* ---------------- 对话框外框 ---------------- */

function Dialog({
  title,
  width,
  error,
  busy,
  canSave = true,
  extra,
  onClose,
  onSave,
  children,
}: {
  title: string;
  width?: number;
  error: string | null;
  busy: boolean;
  canSave?: boolean;
  /** 左下角的次要按钮（如「恢复默认」） */
  extra?: React.ReactNode;
  onClose: () => void;
  onSave: () => void;
  children: React.ReactNode;
}) {
  return (
    <Scrim onClose={onClose}>
      <div
        className="dlg"
        role="dialog"
        aria-label={title}
        style={width !== undefined ? { width } : undefined}
      >
        <div className="dh3">
          <b>{title}</b>
        </div>
        <div className="db">
          {children}
          {error !== null && <div className="errt">{error}</div>}
        </div>
        <div className="df">
          {extra}
          <span className="sp" />
          <Button onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button variant="primary" disabled={busy || !canSave} onClick={onSave}>
            {busy ? "保存中…" : "保存"}
          </Button>
        </div>
      </div>
    </Scrim>
  );
}

/** 对话框保存：onSave 返回错误文案（undefined 成功，由父级关闭对话框） */
function useDialogSave() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (fn: () => Promise<string | undefined>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void fn()
      .then((err) => {
        if (err !== undefined) setError(err);
      })
      .finally(() => {
        setBusy(false);
      });
  };
  return { busy, error, setError, run };
}

function ModelPicker({
  models,
  picked,
  onPick,
  head,
}: {
  models: ModelInfo[];
  picked: string | null;
  onPick: (ref: string | null) => void;
  /** 列表顶部的「跟随」项 */
  head?: string;
}) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const filtered = models.filter(
    (m) =>
      q === "" ||
      refKey(m.ref).toLowerCase().includes(q) ||
      (m.displayName ?? "").toLowerCase().includes(q),
  );
  return (
    <>
      <input
        className="input"
        placeholder="搜索模型"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
        }}
        aria-label="搜索模型"
      />
      <div className="picklist" role="listbox" aria-label="模型列表">
        {head !== undefined && q === "" && (
          <button
            role="option"
            aria-selected={picked === null}
            className={picked === null ? "on" : undefined}
            onClick={() => {
              onPick(null);
            }}
          >
            <span className="pv">{head}</span>
          </button>
        )}
        {filtered.map((m) => {
          const key = refKey(m.ref);
          const label = m.displayName ?? m.ref.model;
          return (
            <button
              key={key}
              role="option"
              aria-selected={picked === key}
              className={picked === key ? "on" : undefined}
              title={m.ref.model}
              onClick={() => {
                onPick(key);
              }}
            >
              <span className="pv">{label}</span>
              <small>
                {m.displayName !== undefined && m.displayName !== m.ref.model
                  ? `${m.ref.provider} · ${m.ref.model}`
                  : m.ref.provider}
              </small>
            </button>
          );
        })}
        {filtered.length === 0 && <span className="fine pad">无匹配模型</span>}
      </div>
    </>
  );
}

/* ---------------- 默认模型 + 档位（ADR-0034 成对保存） ---------------- */

function DefaultModelDialog({
  models,
  current,
  currentEffort,
  onClose,
  onSave,
}: {
  models: ModelInfo[];
  current: string | undefined;
  currentEffort: string | undefined;
  onClose: () => void;
  onSave: (model: string, effort: ReasoningEffort | null) => Promise<string | undefined>;
}) {
  const [picked, setPicked] = useState<string | null>(
    current !== undefined && models.some((m) => refKey(m.ref) === current) ? current : null,
  );
  const levelsOf = (key: string | null): ReasoningEffort[] => {
    const info = key === null ? undefined : models.find((m) => refKey(m.ref) === key);
    const levels = info?.capabilities.reasoningEffort ?? [];
    return levels.length > 0 ? ["off", ...levels] : [];
  };
  /** 预选：当前默认档位在该模型可用就沿用，否则 off；模型无档位时为 null */
  const preselect = (key: string | null): ReasoningEffort | null => {
    const options = levelsOf(key);
    if (options.length === 0) return null;
    return options.find((x) => x === currentEffort) ?? "off";
  };
  const [effort, setEffort] = useState<ReasoningEffort | null>(() => preselect(picked));
  const { busy, error, run } = useDialogSave();
  const levels = levelsOf(picked);

  return (
    <Dialog
      title="默认模型与档位"
      error={error}
      busy={busy}
      canSave={picked !== null}
      onClose={onClose}
      onSave={() => {
        if (picked !== null) run(() => onSave(picked, effort));
      }}
    >
      <ModelPicker
        models={models}
        picked={picked}
        onPick={(key) => {
          setPicked(key);
          setEffort(preselect(key));
        }}
      />
      <Field
        label="思考档位"
        aside={
          levels.length === 0 ? <small className="desc">所选模型没有可用档位</small> : undefined
        }
      >
        {levels.length > 0 && (
          <div className="effs" role="group" aria-label="思考档位">
            {levels.map((lv) => (
              <button
                key={lv}
                className={effort === lv ? "on" : undefined}
                onClick={() => {
                  setEffort(lv);
                }}
              >
                {lv}
              </button>
            ))}
          </div>
        )}
      </Field>
    </Dialog>
  );
}

/* ---------------- 压缩阈值 ---------------- */

function parsePruneLimitInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (!/^\d+$/u.test(trimmed)) return Number.NaN;
  return Number(trimmed);
}

function ThresholdDialog({
  current,
  effective,
  pruneLimitCurrent = "",
  pruneLimitEffective,
  onClose,
  onSave,
}: {
  current: string;
  effective: string | undefined;
  pruneLimitCurrent?: string;
  pruneLimitEffective?: string | undefined;
  onClose: () => void;
  onSave: (threshold: string | null, pruneLimit: number | null) => Promise<string | undefined>;
}) {
  const [value, setValue] = useState(current);
  const [pruneLimit, setPruneLimit] = useState(pruneLimitCurrent);
  const { busy, error, run } = useDialogSave();
  const submit = (nextThreshold: string | null, nextPruneLimit: number | null) => {
    run(() => onSave(nextThreshold, nextPruneLimit));
  };
  const submitCurrent = () => {
    submit(value.trim() === "" ? null : value.trim(), parsePruneLimitInput(pruneLimit));
  };
  return (
    <Dialog
      title="压缩阈值"
      width={440}
      error={error}
      busy={busy}
      extra={
        <Button
          variant="ghost"
          disabled={busy || (current === "" && pruneLimitCurrent === "")}
          onClick={() => {
            submit(null, null);
          }}
        >
          恢复默认
        </Button>
      }
      onClose={onClose}
      onSave={submitCurrent}
    >
      <Field label="摘要阈值" htmlFor="th-val">
        <input
          id="th-val"
          className="input lg mono"
          value={value}
          placeholder={effective ?? "85% 或 120000"}
          autoFocus
          onChange={(e) => {
            setValue(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") submitCurrent();
          }}
        />
      </Field>
      <Field label="修剪上限" htmlFor="th-prune">
        <input
          id="th-prune"
          className="input lg mono"
          value={pruneLimit}
          placeholder={pruneLimitEffective ?? "200000"}
          onChange={(e) => {
            setPruneLimit(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") submitCurrent();
          }}
        />
      </Field>
    </Dialog>
  );
}

/* ---------------- 模型角色 ---------------- */

function RoleDialog({
  label,
  unset,
  models,
  current,
  onClose,
  onSave,
}: {
  label: string;
  unset: string;
  models: ModelInfo[];
  current: string | undefined;
  onClose: () => void;
  onSave: (ref: string | null) => Promise<string | undefined>;
}) {
  const [picked, setPicked] = useState<string | null>(current ?? null);
  const { busy, error, run } = useDialogSave();
  return (
    <Dialog
      title={label}
      error={error}
      busy={busy}
      onClose={onClose}
      onSave={() => {
        run(() => onSave(picked));
      }}
    >
      <ModelPicker models={models} picked={picked} onPick={setPicked} head={unset} />
    </Dialog>
  );
}

/* ---------------- 安全审查 ---------------- */

const GEMINI_DECISION_ENDPOINTS: { v: GeminiDecisionEndpoint; label: string }[] = [
  { v: "ai-studio", label: "Google AI Studio" },
  { v: "custom", label: "自定义地址" },
];

const JEV_ENDPOINTS: { v: JevEndpoint; label: string }[] = [
  { v: "opencode-zen", label: "opencode-zen" },
  { v: "typesafe", label: "typesafe" },
  { v: "custom", label: "自定义地址" },
];

type DecisionRecipientId = "google" | "typesafe" | "opencode-zen" | "custom";

function decisionRecipient(config: DecisionModelConfig): {
  id: DecisionRecipientId;
  label: string;
} {
  const customLabel =
    config.baseURL !== undefined && config.baseURL.trim() !== ""
      ? config.baseURL.trim()
      : "自定义地址";
  if (config.source === "gemini") {
    return config.endpoint === "ai-studio"
      ? { id: "google", label: "Google" }
      : { id: "custom", label: customLabel };
  }
  if (config.endpoint === "opencode-zen") {
    return { id: "opencode-zen", label: "OpenCode 与 TypeSafe" };
  }
  if (config.endpoint === "typesafe") {
    return { id: "typesafe", label: "TypeSafe" };
  }
  return { id: "custom", label: customLabel };
}

function parseAcceptedRecipients(
  raw: string | undefined,
  legacyJev: string | undefined,
): Set<string> {
  const set = new Set(
    (raw ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== ""),
  );
  if (legacyJev === "yes") set.add("opencode-zen");
  return set;
}

const DEFAULT_DECISION_MODELS = new Set(["gemini-decision-1", "jev-1.13-free", "jev-latest"]);
const DEFAULT_DECISION_ENVS = new Set(["GEMINI_API_KEY", "OPENCODE_API_KEY", "TYPESAFE_API_KEY"]);

function GoalCheckDisclosureBanner({
  config,
  recipient,
}: {
  config: DecisionModelConfig;
  recipient: { id: DecisionRecipientId; label: string };
}) {
  return (
    <div className="pbanner">
      <div className="pbanner-title">
        {config.source === "gemini" ? "首次启用 Gemini" : "首次启用 Jev"}
      </div>
      <span>
        目标核对将把目标原文、完成清单与证据，以及脱敏后的工具调用记录与输出（总计 60,000
        字内，不含用户消息、项目指令与图片）发送给 {recipient.label}
        ，可能包含任务代码或命令输出。
        {recipient.id === "google" ? "Google 免费档数据会被用于改进产品。" : ""}
        点「保存」表示同意。
      </span>
    </div>
  );
}

function GoalCheckDisclosureDialog({
  config,
  recipient,
  onClose,
  onConfirm,
}: {
  config: DecisionModelConfig;
  recipient: { id: DecisionRecipientId; label: string };
  onClose: () => void;
  onConfirm: () => Promise<string | undefined>;
}) {
  const { busy, error, run } = useDialogSave();
  return (
    <Dialog
      title="目标核对"
      width={520}
      error={error}
      busy={busy}
      onClose={onClose}
      onSave={() => {
        run(onConfirm);
      }}
    >
      <GoalCheckDisclosureBanner config={config} recipient={recipient} />
    </Dialog>
  );
}

function DecisionModelDialog({
  client,
  providers,
  current,
  goalCheckActive = false,
  onClose,
  onSave,
}: {
  client: RpcClient;
  providers: string[];
  current: DecisionModelConfig | undefined;
  goalCheckActive?: boolean | undefined;
  onClose: () => void;
  onSave: (
    patch: SettingsPatch,
    options: { decisionModelKey: string } | undefined,
  ) => Promise<string | undefined>;
}) {
  const [source, setSource] = useState<"unset" | "gemini" | "jev">(current?.source ?? "unset");
  const [geminiEndpoint, setGeminiEndpoint] = useState<GeminiDecisionEndpoint>(
    current?.source === "gemini" ? current.endpoint : "ai-studio",
  );
  const [jevEndpoint, setJevEndpoint] = useState<JevEndpoint>(
    current?.source === "jev" ? current.endpoint : "opencode-zen",
  );
  const [baseURL, setBaseURL] = useState(current?.baseURL ?? "");
  const [model, setModel] = useState(current?.model ?? "gemini-decision-1");
  const [credKind, setCredKind] = useState<"provider" | "env" | "stored">(() => {
    if (current === undefined) return "env";
    if ("provider" in current.credential) return "provider";
    if ("env" in current.credential) return "env";
    return "stored";
  });
  const [credProvider, setCredProvider] = useState(
    current !== undefined && "provider" in current.credential
      ? current.credential.provider
      : (providers[0] ?? ""),
  );
  const [credEnv, setCredEnv] = useState(
    current !== undefined && "env" in current.credential
      ? current.credential.env
      : "GEMINI_API_KEY",
  );
  const [secretKey, setSecretKey] = useState("");
  const [acceptedGoalCheckRecipients, setAcceptedGoalCheckRecipients] =
    useState<Set<string> | null>(null);
  const [goalCheckDisclosure, setGoalCheckDisclosure] = useState<{
    config: DecisionModelConfig;
    recipient: { id: DecisionRecipientId; label: string };
  } | null>(null);
  const { busy, error, setError, run } = useDialogSave();

  useEffect(() => {
    if (!goalCheckActive) return;
    let cancelled = false;
    client.runtime
      .getPreference(GOAL_CHECK_DISCLOSURE_PREF)
      .catch(() => undefined)
      .then((raw) => {
        if (!cancelled) setAcceptedGoalCheckRecipients(parseGoalCheckAccepted(raw));
      })
      .catch(() => {
        if (!cancelled) setAcceptedGoalCheckRecipients(new Set());
      });
    return () => {
      cancelled = true;
    };
  }, [client, goalCheckActive]);

  const canBorrowProvider =
    source === "jev" && jevEndpoint === "opencode-zen" && providers.length > 0;

  const switchSource = (next: "unset" | "gemini" | "jev") => {
    setSource(next);
    setError(null);
    if (next === "gemini") {
      if (credKind === "provider") setCredKind("env");
      if (model.trim() === "" || DEFAULT_DECISION_MODELS.has(model)) setModel("gemini-decision-1");
      if (credEnv.trim() === "" || DEFAULT_DECISION_ENVS.has(credEnv)) setCredEnv("GEMINI_API_KEY");
    } else if (next === "jev") {
      if (jevEndpoint !== "opencode-zen" && credKind === "provider") setCredKind("env");
      if (model.trim() === "" || DEFAULT_DECISION_MODELS.has(model)) {
        setModel(jevEndpoint === "opencode-zen" ? "jev-1.13-free" : "jev-latest");
      }
      if (credEnv.trim() === "" || DEFAULT_DECISION_ENVS.has(credEnv)) {
        setCredEnv(jevEndpoint === "opencode-zen" ? "OPENCODE_API_KEY" : "TYPESAFE_API_KEY");
      }
      if (jevEndpoint === "opencode-zen" && current?.source !== "jev") {
        client.runtime
          .defaultReviewer("opencode-zen")
          .then((d: JevReviewerConfig) => {
            if ("provider" in d.credential) {
              setCredKind("provider");
              setCredProvider(d.credential.provider);
            }
          })
          .catch(() => undefined);
      }
    }
  };

  const switchJevEndpoint = (next: JevEndpoint) => {
    setJevEndpoint(next);
    setError(null);
    if (next !== "opencode-zen" && credKind === "provider") setCredKind("env");
    if (model.trim() === "" || DEFAULT_DECISION_MODELS.has(model)) {
      setModel(next === "opencode-zen" ? "jev-1.13-free" : "jev-latest");
    }
    if (credEnv.trim() === "" || DEFAULT_DECISION_ENVS.has(credEnv)) {
      setCredEnv(next === "opencode-zen" ? "OPENCODE_API_KEY" : "TYPESAFE_API_KEY");
    }
  };

  const build = ():
    { patch: SettingsPatch; options: { decisionModelKey: string } | undefined } | string => {
    if (source === "unset") return { patch: { decisionModel: null }, options: undefined };
    const trimmedModel = model.trim();
    if (trimmedModel === "") return "模型必填";
    const key = secretKey.trim();
    if (source === "gemini") {
      if (geminiEndpoint === "custom" && baseURL.trim() === "") return "自定义地址必填";
      let credential: { env: string } | { stored: true };
      if (credKind === "stored") {
        credential = { stored: true };
      } else {
        if (credEnv.trim() === "") return "填写环境变量名";
        credential = { env: credEnv.trim() };
      }
      const cfg: DecisionModelConfig = {
        source: "gemini",
        endpoint: geminiEndpoint,
        ...(geminiEndpoint === "custom" ? { baseURL: baseURL.trim() } : {}),
        model: trimmedModel,
        credential,
      };
      return {
        patch: { decisionModel: cfg },
        options: credKind === "stored" && key !== "" ? { decisionModelKey: key } : undefined,
      };
    }
    if (jevEndpoint === "custom" && baseURL.trim() === "") return "自定义地址必填";
    let credential: JevReviewerConfig["credential"];
    if (credKind === "provider" && canBorrowProvider) {
      if (credProvider === "") return "选择沿用哪个服务商的凭据";
      credential = { provider: credProvider };
    } else if (credKind === "stored") {
      credential = { stored: true };
    } else {
      if (credEnv.trim() === "") return "填写环境变量名";
      credential = { env: credEnv.trim() };
    }
    const cfg: DecisionModelConfig = {
      source: "jev",
      endpoint: jevEndpoint,
      ...(jevEndpoint === "custom" ? { baseURL: baseURL.trim() } : {}),
      model: trimmedModel,
      credential,
    };
    return {
      patch: { decisionModel: cfg },
      options: credKind === "stored" && key !== "" ? { decisionModelKey: key } : undefined,
    };
  };

  const submit = () => {
    const built = build();
    if (typeof built === "string") {
      setError(built);
      return;
    }
    const nextConfig = built.patch.decisionModel ?? undefined;
    if (goalCheckActive && nextConfig !== undefined && goalCheckDisclosure === null) {
      const recipient = decisionRecipient(nextConfig);
      if (acceptedGoalCheckRecipients !== null) {
        if (!acceptedGoalCheckRecipients.has(recipient.id)) {
          setGoalCheckDisclosure({ config: nextConfig, recipient });
          return;
        }
      } else {
        run(async () => {
          const raw = await client.runtime
            .getPreference(GOAL_CHECK_DISCLOSURE_PREF)
            .catch(() => undefined);
          const accepted = parseGoalCheckAccepted(raw);
          setAcceptedGoalCheckRecipients(accepted);
          if (!accepted.has(recipient.id)) {
            setGoalCheckDisclosure({ config: nextConfig, recipient });
            return undefined;
          }
          const err = await onSave(built.patch, built.options);
          if (err === undefined) setSecretKey("");
          return err;
        });
        return;
      }
    }
    const acceptingRecipient =
      goalCheckActive && goalCheckDisclosure !== null ? goalCheckDisclosure.recipient : undefined;
    run(async () => {
      const err = await onSave(built.patch, built.options);
      if (err === undefined) {
        setSecretKey("");
        if (acceptingRecipient !== undefined) {
          const next = new Set(acceptedGoalCheckRecipients ?? []);
          next.add(acceptingRecipient.id);
          setAcceptedGoalCheckRecipients(next);
          await client.runtime
            .setPreference(GOAL_CHECK_DISCLOSURE_PREF, [...next].join(","))
            .catch(() => undefined);
        }
      }
      return err;
    });
  };

  const seg = <V extends string>(
    label: string,
    value: V,
    options: readonly (readonly [V, string])[],
    onPick: (v: V) => void,
  ) => (
    <SegmentedControl
      aria-label={label}
      value={value}
      options={options.map(([v, text]) => ({ value: v, label: text }))}
      onChange={onPick}
    />
  );

  return (
    <Dialog
      title="决策模型"
      width={520}
      error={error}
      busy={busy}
      onClose={onClose}
      onSave={submit}
    >
      {goalCheckDisclosure !== null ? (
        <GoalCheckDisclosureBanner
          config={goalCheckDisclosure.config}
          recipient={goalCheckDisclosure.recipient}
        />
      ) : (
        <>
          <Field label="来源">
            {seg(
              "来源",
              source,
              [
                ["unset", "未设置"],
                ["gemini", "Gemini"],
                ["jev", "Jev"],
              ] as const,
              switchSource,
            )}
          </Field>
          {source !== "unset" && (
            <>
              <Field label="接入点">
                {source === "gemini"
                  ? seg(
                      "接入点",
                      geminiEndpoint,
                      GEMINI_DECISION_ENDPOINTS.map((e) => [e.v, e.label] as const),
                      (v) => {
                        setGeminiEndpoint(v);
                        setError(null);
                      },
                    )
                  : seg(
                      "接入点",
                      jevEndpoint,
                      JEV_ENDPOINTS.map((e) => [e.v, e.label] as const),
                      switchJevEndpoint,
                    )}
                {((source === "gemini" && geminiEndpoint === "custom") ||
                  (source === "jev" && jevEndpoint === "custom")) && (
                  <input
                    id="dm-url"
                    aria-label="自定义地址"
                    className="input lg mono"
                    spellCheck={false}
                    value={baseURL}
                    onChange={(e) => {
                      setBaseURL(e.target.value);
                    }}
                  />
                )}
              </Field>
              <Field label="模型" htmlFor="dm-model">
                <input
                  id="dm-model"
                  className="input lg mono"
                  spellCheck={false}
                  value={model}
                  onChange={(e) => {
                    setModel(e.target.value);
                  }}
                />
              </Field>
              <Field label="凭据">
                {seg(
                  "凭据",
                  canBorrowProvider ? credKind : credKind === "provider" ? "env" : credKind,
                  [
                    ...(canBorrowProvider ? [["provider", "沿用服务商"] as const] : []),
                    ["env", "环境变量"] as const,
                    ["stored", "单独密钥"] as const,
                  ],
                  (v) => {
                    setCredKind(v);
                    setError(null);
                  },
                )}
                {credKind === "provider" && canBorrowProvider && (
                  <Dropdown
                    label="沿用服务商"
                    appearance="lg"
                    value={credProvider}
                    options={providers.map((p) => ({ value: p, label: p }))}
                    onChange={setCredProvider}
                  />
                )}
                {(credKind === "env" || (credKind === "provider" && !canBorrowProvider)) && (
                  <input
                    className="input lg mono"
                    spellCheck={false}
                    value={credEnv}
                    aria-label="环境变量"
                    onChange={(e) => {
                      setCredEnv(e.target.value);
                    }}
                  />
                )}
                {credKind === "stored" && (
                  <input
                    className="input lg mono"
                    type="password"
                    autoComplete="off"
                    value={secretKey}
                    aria-label="单独密钥"
                    onChange={(e) => {
                      setSecretKey(e.target.value);
                    }}
                  />
                )}
              </Field>
            </>
          )}
        </>
      )}
    </Dialog>
  );
}

const RULES_LIMIT = 1000;

const ruleRows = (text: string | undefined): string[] => {
  const rows = (text ?? "").split(/\r?\n/).filter((row) => row.trim() !== "");
  return rows.length > 0 ? rows : [""];
};
const ruleText = (rows: readonly string[]): string =>
  rows
    .map((row) => row.trim())
    .filter((row) => row !== "")
    .join("\n");

function ReviewerRuleList({
  label,
  example,
  rows,
  onChange,
}: {
  label: string;
  example: string;
  rows: readonly string[];
  onChange: (rows: string[]) => void;
}) {
  return (
    <Field label={label}>
      {rows.map((row, index) => (
        <div className="rule-row" key={index}>
          <input
            className="input lg"
            aria-label={`${label} ${index + 1}`}
            spellCheck={false}
            value={row}
            placeholder={index === 0 ? example : undefined}
            onChange={(e) => {
              onChange(rows.map((old, i) => (i === index ? e.target.value : old)));
            }}
          />
          {(rows.length > 1 || row !== "") && (
            <Button
              variant="ghost"
              aria-label={`删除${label} ${index + 1}`}
              onClick={() => {
                const next = rows.filter((_, i) => i !== index);
                onChange(next.length > 0 ? next : [""]);
              }}
            >
              <Icon name="close" size={ICON_SM} />
            </Button>
          )}
        </div>
      ))}
      <Button
        variant="ghost"
        onClick={() => {
          onChange([...rows, ""]);
        }}
      >
        <Icon name="add" size={ICON_SM} />
        添加规则
      </Button>
    </Field>
  );
}

function ReviewerDialog({
  client,
  models,
  decisionModel,
  current,
  currentRules,
  onOpenModels,
  onClose,
  onSave,
}: {
  client: RpcClient;
  models: ModelInfo[];
  decisionModel: DecisionModelConfig | undefined;
  current: SecurityReviewerConfig | undefined;
  /** settings.json 里已保存的追加规则 */
  currentRules: ReviewerRules | undefined;
  onOpenModels: () => void;
  onClose: () => void;
  onSave: (patch: SettingsPatch) => Promise<string | undefined>;
}) {
  const [backend, setBackend] = useState<"off" | "decision" | "model">(() => {
    if (current?.backend === "model") return "model";
    if (current?.backend === "decision" || current?.backend === "jev") return "decision";
    return "off";
  });
  const [modelRef, setModelRef] = useState<string | null>(
    current?.backend === "model" ? refKey(current.model) : null,
  );
  const [minConfidence, setMinConfidence] = useState(() =>
    current !== undefined &&
    (current.backend === "decision" || current.backend === "jev") &&
    current.minConfidence !== undefined
      ? String(current.minConfidence)
      : "",
  );
  /** 首次向某接收方外发审查数据的披露状态（ADR-0117 §5；兼容旧偏好 jevDisclosureAccepted） */
  const [acceptedRecipients, setAcceptedRecipients] = useState<Set<string> | null>(null);
  const [disclosure, setDisclosure] = useState<"idle" | "shown">("idle");
  const [rulesAsk, setRulesAsk] = useState(() => ruleRows(currentRules?.ask));
  const [rulesAllow, setRulesAllow] = useState(() => ruleRows(currentRules?.allow));
  const { busy, error, setError, run } = useDialogSave();

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      client.runtime.getPreference("decisionDisclosureAccepted").catch(() => undefined),
      client.runtime.getPreference("jevDisclosureAccepted").catch(() => undefined),
    ])
      .then(([raw, legacy]) => {
        if (!cancelled) setAcceptedRecipients(parseAcceptedRecipients(raw, legacy));
      })
      .catch(() => {
        if (!cancelled) setAcceptedRecipients(new Set());
      });
    return () => {
      cancelled = true;
    };
  }, [client]);

  /** 两段追加规则随审查器配置一起保存；全空表示清除 */
  const rulesPatch = (): SettingsPatch => {
    const ask = ruleText(rulesAsk);
    const allow = ruleText(rulesAllow);
    return {
      "permission.reviewerRules":
        ask === "" && allow === ""
          ? null
          : { ...(ask !== "" ? { ask } : {}), ...(allow !== "" ? { allow } : {}) },
    };
  };

  const build = (): SettingsPatch | string => {
    const built = buildReviewer();
    if (typeof built === "string") return built;
    if (ruleText(rulesAsk).length > RULES_LIMIT || ruleText(rulesAllow).length > RULES_LIMIT)
      return `规则不能超过 ${RULES_LIMIT} 字`;
    return { ...built, ...rulesPatch() };
  };

  const buildReviewer = (): SettingsPatch | string => {
    if (backend === "off") return { "permission.reviewer": { backend: "off" } };
    if (backend === "model") {
      const info = models.find((m) => refKey(m.ref) === modelRef);
      if (info === undefined) return "选择一个模型";
      return { "permission.reviewer": { backend: "model", model: info.ref } };
    }
    if (decisionModel === undefined) return "先设置决策模型";
    const confidence = minConfidence.trim() === "" ? undefined : Number(minConfidence);
    if (confidence !== undefined && !(confidence >= 0 && confidence <= 1))
      return "置信度阈值应在 0–1 之间";
    return {
      "permission.reviewer": {
        backend: "decision",
        ...(confidence !== undefined ? { minConfidence: confidence } : {}),
      },
    };
  };

  const recipient = decisionModel !== undefined ? decisionRecipient(decisionModel) : undefined;

  const submit = () => {
    const built = build();
    if (typeof built === "string") {
      setError(built);
      return;
    }
    if (
      backend === "decision" &&
      recipient !== undefined &&
      !(acceptedRecipients?.has(recipient.id) ?? false) &&
      disclosure !== "shown"
    ) {
      setDisclosure("shown");
      return;
    }
    const accepting = backend === "decision" && recipient !== undefined && disclosure === "shown";
    run(async () => {
      const err = await onSave(built);
      if (err === undefined && accepting) {
        const next = new Set(acceptedRecipients ?? []);
        next.add(recipient.id);
        setAcceptedRecipients(next);
        await client.runtime
          .setPreference("decisionDisclosureAccepted", [...next].join(","))
          .catch(() => undefined);
      }
      return err;
    });
  };

  const seg = <V extends string>(
    label: string,
    value: V,
    options: readonly (readonly [V, string])[],
    onPick: (v: V) => void,
  ) => (
    <SegmentedControl
      aria-label={label}
      value={value}
      options={options.map(([v, text]) => ({ value: v, label: text }))}
      onChange={onPick}
    />
  );

  return (
    <Dialog
      title="安全审查"
      width={600}
      error={error}
      busy={busy}
      onClose={onClose}
      onSave={submit}
    >
      {disclosure === "shown" && recipient !== undefined ? (
        <div className="pbanner">
          <div className="pbanner-title">
            {decisionModel?.source === "gemini" ? "首次启用 Gemini" : "首次启用 Jev"}
          </div>
          <span>
            将把待确认操作的类别、目标或命令、工作目录、全部用户消息（约 8000 字内）、项目说明前
            2000 字和 git remote 地址发送给 {recipient.label}
            ，可能包含任务代码或命令文本。点「保存」表示同意。
          </span>
        </div>
      ) : (
        <>
          <Field label="审查器">
            {seg(
              "审查器",
              backend,
              [
                ["off", "关闭"],
                ["decision", "决策模型"],
                ["model", "小模型"],
              ] as const,
              (v) => {
                setBackend(v);
                setError(null);
              },
            )}
          </Field>
          {backend === "model" && (
            <ModelPicker models={models} picked={modelRef} onPick={setModelRef} />
          )}
          {backend === "decision" && (
            <>
              <div className="card">
                <div className="srow">
                  <div className="lab">
                    {decisionModel === undefined ? (
                      <span className="val dim">未设置</span>
                    ) : (
                      <DecisionModelValue config={decisionModel} />
                    )}
                  </div>
                  <div className="ctl">
                    <Button size="sm" onClick={onOpenModels}>
                      设置 › 模型
                    </Button>
                  </div>
                </div>
              </div>
              <Field label="置信度阈值" htmlFor="rv-conf">
                <input
                  id="rv-conf"
                  className="input mono sm-w"
                  value={minConfidence}
                  onChange={(e) => {
                    setMinConfidence(e.target.value);
                  }}
                />
              </Field>
            </>
          )}
          <ReviewerRuleList
            label="需要确认"
            example="任何 ssh 命令"
            rows={rulesAsk}
            onChange={setRulesAsk}
          />
          <ReviewerRuleList
            label="自动放行"
            example="运行 pnpm test"
            rows={rulesAllow}
            onChange={setRulesAllow}
          />
          <ReviewerSampleCheck
            client={client}
            enabled={current !== undefined && current.backend !== "off"}
          />
        </>
      )}
    </Dialog>
  );
}

const EXPECT_TEXT = { allow: "放行", ask: "确认" } as const;

type SampleRun =
  | { state: "idle" }
  | { state: "running"; total: number | undefined }
  | { state: "done" | "cancelled"; total: number }
  | { state: "error"; message: string };

/**
 * 审查器样例检查（ADR-0057 §8）：用当前**已保存**的审查器配置逐条跑内置样例，
 * 逐行显示说明、期望、实际与用时，不一致的行标红，最后给出命中率。
 * 一条一次 RPC，取消即停止后续条目并丢弃在途结果。
 */
function ReviewerSampleCheck({ client, enabled }: { client: RpcClient; enabled: boolean }) {
  const [run, setRun] = useState<SampleRun>({ state: "idle" });
  const [rows, setRows] = useState<ReviewerSampleResult[]>([]);
  const token = useRef<{ cancelled: boolean } | null>(null);

  useEffect(
    () => () => {
      if (token.current !== null) token.current.cancelled = true;
    },
    [],
  );

  const start = () => {
    const mine = { cancelled: false };
    // 取消发生在 await 之间：经函数读取，避免属性收窄把检查误判为恒假
    const isCancelled = () => mine.cancelled;
    token.current = mine;
    setRows([]);
    setRun({ state: "running", total: undefined });
    void (async () => {
      try {
        const list = await client.runtime.listReviewerSamples();
        if (isCancelled()) return;
        setRun({ state: "running", total: list.length });
        for (const sample of list) {
          const result = await client.runtime.testReviewerSample(sample.id);
          if (isCancelled()) return;
          setRows((prev) => [...prev, result]);
        }
        setRun({ state: "done", total: list.length });
      } catch (e) {
        if (!isCancelled()) setRun({ state: "error", message: errText(e) });
      }
    })();
  };
  const cancel = () => {
    if (token.current !== null) token.current.cancelled = true;
    setRun((prev) =>
      prev.state === "running" ? { state: "cancelled", total: prev.total ?? rows.length } : prev,
    );
  };

  const matched = rows.filter((row) => row.match).length;
  const rate = rows.length === 0 ? 0 : Math.round((matched / rows.length) * 100);
  const running = run.state === "running";
  return (
    <Field
      label="样例检查"
      className="samples"
      error={run.state === "error" ? `测试失败：${run.message}` : undefined}
    >
      <div className="srun">
        {running ? (
          <Button onClick={cancel}>取消测试</Button>
        ) : (
          <Button
            disabled={!enabled}
            title={enabled ? undefined : "审查器为关闭时不可用"}
            onClick={start}
          >
            测试
          </Button>
        )}
        {!enabled && <span className="desc">审查器已关闭：先选择后端并保存</span>}
        {running && (
          <span className="desc">
            已跑 {rows.length}/{run.total ?? "?"} 条
          </span>
        )}
      </div>
      {rows.length > 0 && (
        <DataTable
          aria-label="样例检查结果"
          rows={rows}
          rowKey={(row) => row.id}
          rowClassName={(row) => (row.match ? undefined : "bad")}
          rowTitle={(row) => row.reason}
          columns={[
            { key: "title", header: "样例", render: (row) => row.title },
            { key: "expected", header: "期望", render: (row) => EXPECT_TEXT[row.expected] },
            {
              key: "actual",
              header: "实际",
              render: (row) => `${EXPECT_TEXT[row.actual]}${row.match ? "" : " ✗"}`,
            },
            {
              key: "time",
              header: "用时",
              numeric: true,
              render: (row) => `${(row.durationMs / 1000).toFixed(1)}s`,
            },
          ]}
        />
      )}
      {(run.state === "done" || run.state === "cancelled") && (
        <div className="desc" role="status">
          {run.state === "cancelled" ? `已取消，已跑 ${rows.length}/${run.total} 条，` : ""}
          命中率 {matched}/{rows.length}（{rate}%）
        </div>
      )}
    </Field>
  );
}
