import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useReducer,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { listen } from "@tauri-apps/api/event";
import {
  RpcError,
  type ComputerDescription,
  type RpcClient,
  type RpcRuntime,
  type RpcSession,
} from "@nocturne/rpc/client";
import type {
  ApplicationTarget,
  ExternalAgentOverview,
  MessageQuote,
  ModelRef,
  OpenArtifactHostEvent,
  PageLibraryItem,
  PendingInputsSnapshot,
  RewindMode,
  RuntimeEvent,
  ScheduleTaskOverview,
  SessionView,
  SkillOverview,
  SuiteRecord,
  TurnChanges,
  TurnChangeDiff,
  UpdateSuiteInput,
  WorkModeName,
  WorkspaceBranches,
} from "@nocturne/core/protocol";
import {
  filterInlinePageFiles,
  goalStatusLines,
  parseWorkModeSlash,
  resolveInlinePageDisplay,
  resolveInlinePageId,
} from "@nocturne/core/protocol";

import { applyAppearance, applyContentWidth, applyReduceMotion, watchTheme } from "./appearance";
import { addDraftQuote, removeDraftQuote } from "./quote-reply";
import { runThemeTransition } from "./motion";
import { subscribeThemeSettings } from "./theme-sync";
import { PRESETS, type CustomTheme } from "./theme-presets";
import { appIconResolver } from "./app-icon";
import { siteIconResolver } from "./site-icon";
import { ArchivePage } from "./ArchivePage";
import { ImportPage } from "./ImportPage";
import { createAttachmentImageSource, type AttachmentImageSource } from "./attachment-images";
import {
  pendingDraft,
  localTurnEntries,
  mergePending,
  outgoingTitle,
  type OutgoingBook,
} from "./outgoing";
import { replyLinkOpener } from "./external-url";
import {
  BackendLogsPage,
  EXIT_LOG_ID,
  KEY_DIAG_ID,
  SHELL_LOG_ID,
  type BackendLogTarget,
} from "./BackendLogsPage";
import { useQuestionComposerLayout } from "./card-focus";
import {
  Composer,
  type ComposerDraft,
  type ComposerSubmit,
  type ComposerSubmitResult,
  type DraftRecovery,
  type RejectedComposerDraft,
  type RestoredComposerDraft,
  type DraftBranchChoice,
  type WorkspaceChoice,
} from "./Composer";
import {
  Conversation,
  Markdown,
  QuestionCard,
  type AssistantChat,
  type ConversationProps,
  type FileLinkHooks,
  type ReadOnlySessionRef,
  type SubagentLinks,
} from "./Conversation";
import { ImageViewerProvider } from "./ImageViewer";
import { createFileLinkHooks } from "./FileRefMenu";
import {
  activeConversationCount,
  Conversations,
  conversationStatus,
  pendingInputCount,
  type CreateSessionChoice,
} from "./conversations";
import {
  CompactionFeedbackContext,
  useCompactionFeedback,
  useCompactionFeedbackStore,
} from "./compaction-feedback";
import { parseSlash } from "./commands";
import { openForkedSession } from "./fork-session";
import { hasPrimaryMod, hasPrimaryModOrMetaOnOther, isMacOS } from "./platform";
import { ContextUsage, type StatusPanel } from "./ContextUsage";
import type { ConversationPresentation } from "./conversation-presentation";
import { BranchMenu } from "./BranchMenu";
import { useAssistant } from "./use-assistant";
import {
  AssistantPanel,
  AssistantRail,
  assistantTarget,
  type AssistantDrafts,
} from "./AssistantPanel";
import { AssistantFace } from "./AssistantFace";
import { useAssistantImage } from "./AssistantFigure";
import {
  assistantActivity,
  assistantMood,
  assistantSessionRow,
  reportOutcomes,
  type AssistantSessionSource,
} from "./assistant-activity";
import {
  displayPart,
  useAssistantHistory,
  type AssistantHistory,
  type Hit,
} from "./assistant-history";
import { assistantPending, isAssistantSession, isOwnMessage } from "./assistant-ui";
import { sentByOtherDevice, sentByThisDevice } from "./local-sends";
import type { AssistantOverview } from "@nocturne/core/protocol";
import { ComputerStatus, ConversationHeader } from "./ConversationHeader";
import { PaneErrorBoundary } from "./ErrorBoundary";
import { ProvidersPage } from "./ProvidersPage";
import { McpPage } from "./McpPage";
import { PluginsPage } from "./PluginsPage";
import { HooksPage } from "./HooksPage";
import { GrantsPage } from "./GrantsPage";
import { SessionGrants, useSessionGrants } from "./SessionGrants";
import { desktopWarningText } from "./open-warnings";
import { ModelRecoveryCard } from "./ModelRecoveryCard";
import { ExternalAgentsPage } from "./ExternalAgentsPage";
import { SubagentProfilesPage } from "./SubagentProfilesPage";
import { MemoryPage } from "./MemoryPage";
import { SkillsPage } from "./SkillsPage";
import { SettingsPage, downloadSettings, type DownloadsHost } from "./SettingsPage";
import { ComputerSettingsPage } from "./ComputerSettingsPage";
import { BrowserSettingsPage, type BrowsingDataHost } from "./BrowserSettingsPage";
import { SettingsDeck } from "./SettingsDeck";
import { AgentPairingDialog, RemotePage } from "./RemotePage";
import { ArtifactSitesSettings } from "./ArtifactSitesSettings";
import { useRemoteStatus } from "./remote";
import { UsagePage } from "./UsagePage";
import { SchedulePage, type ScheduleWorkspaceOption } from "./SchedulePage";
import { SuitesPage, type SuiteWorkspaceOption } from "./SuitesPage";
import { PageLibraryPage } from "./PageLibraryPage";
import { SearchDialog, type SearchItem, type SettledSearch } from "./SearchDialog";
import { catchupPreface } from "./schedule-format";
import { Button, MoonMark } from "./ui";

import { BackendPool } from "./backends";
import type { DesktopHost } from "./host";
import { NodeHelp } from "./NodeHelp";
import {
  ChatDeliveryGate,
  decideNotification,
  recordNotification,
  reportTarget,
  decideEnsembleMemberNotification,
  decideSubagentPermissionNotification,
  NOTIFY_DEFAULTS,
  notifyPrefsFrom,
  sessionMarkFor,
  pushRemoteNotification,
  type NotifyDecision,
} from "./notify";
import { abbreviateHome } from "./paths";
import { useSidePanel, type SidePanelController } from "./PanelHost";
import {
  createPrefsStore,
  FONT_SIZE_DEFAULT,
  migrateLegacyProjectOrder,
  type PrefsStore,
} from "./prefs";
import {
  sessionWorkModes,
  useDraftControls,
  useExternalSessionGroup,
  useSessionControls,
} from "./session-controls";
import { SidebarSplitter } from "./SidebarSplitter";
import {
  activityMs,
  buildSessionTree,
  DEFAULT_LIMIT,
  EXPAND_STEP,
  moveProjectKey,
  projectKey,
  projectName,
  resolveOpenTarget,
  resolveSidebarStatuses,
  type SessionMark,
  type SessionSummary,
  type SessionTree,
} from "./session-tree";
import { Sidebar, type SettingsSection, type SidebarSuiteItem } from "./Sidebar";
import { readSessionsCache, writeSessionsCache } from "./sessions-cache";
import type { NodeProbe } from "./types";
import { createUpdateService, describeUpdateError, type UpdateNotice } from "./updater";

type Phase =
  | { kind: "probing" }
  | { kind: "probe-error"; message: string }
  | { kind: "node-help"; probe: NodeProbe; checking: boolean }
  | { kind: "ready" };

type ConnectResult = { ok: true } | { ok: false; message: string };

function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 归档当前会话后去哪（ADR-0080）：
 * 1. 同项目侧栏顺序里的下一条（包括折叠没显示的）；
 * 2. 同项目的上一条；
 * 3. 侧栏第一条；
 * 4. 都没有就是 undefined（回新会话页）。
 * 不显示在项目行里的置顶会话沿用同项目第一条。
 */
function nextSidebarSession(
  tree: SessionTree,
  sessions: readonly SessionSummary[],
  id: string,
  workspace: string,
  plainKeys: ReadonlySet<string>,
): SessionSummary | undefined {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const summary = byId.get(id);
  const key = projectKey(workspace);
  const pinnedIds = new Set(tree.pinned.map((row) => row.id));
  const sectionVisible =
    summary?.schedule !== undefined ||
    plainKeys.has(key) ||
    tree.projects.some((project) => project.key === key);
  const sameProject = sectionVisible
    ? sessions
        .filter((session) => {
          if (session.archivedAt !== undefined || pinnedIds.has(session.id)) return false;
          const hasText = session.firstText !== undefined && session.firstText.trim() !== "";
          if (!hasText && session.locked !== true && session.client === undefined) return false;
          if (summary?.schedule !== undefined) return session.schedule !== undefined;
          if (session.schedule !== undefined) return false;
          const sessionKey = projectKey(session.cwd);
          return plainKeys.has(key) ? plainKeys.has(sessionKey) : sessionKey === key;
        })
        .sort((a, b) => activityMs(b) - activityMs(a))
    : [];
  const index = sameProject.findIndex((session) => session.id === id);
  const sameTarget =
    index >= 0 ? (sameProject[index + 1] ?? sameProject[index - 1]) : sameProject[0];
  if (sameTarget !== undefined) return sameTarget;
  const fallback = [
    ...tree.pinned,
    ...tree.chats.rows,
    ...tree.scheduled.rows,
    ...tree.projects.flatMap((project) => project.sessions),
  ].find((row) => {
    if (row.id === id) return false;
    const item = byId.get(row.id);
    return item !== undefined && item.archivedAt === undefined;
  });
  return fallback === undefined ? undefined : byId.get(fallback.id);
}

interface StartupError {
  message: string;
}

const FOCUS_THROTTLE_MS = 2_000;
/** 崩溃横幅里 stderr 默认只显示最后几行 */
const CRASH_STDERR_PREVIEW = 5;

export function shouldBlockGlobalRefresh(
  event: KeyboardEvent,
  isDev = import.meta.env.DEV,
): boolean {
  if (
    isDev ||
    event.isComposing ||
    event.key === "Process" ||
    event.altKey ||
    event.shiftKey ||
    !hasPrimaryMod(event) ||
    event.key.toLowerCase() !== "r"
  ) {
    return false;
  }
  if (
    (event.target instanceof Element && event.target.closest(".xterm") !== null) ||
    (document.activeElement instanceof Element && document.activeElement.closest(".xterm") !== null)
  ) {
    return false;
  }
  return true;
}

export function App({ host }: { host: DesktopHost }) {
  const prefs = useMemo(() => createPrefsStore(globalThis.localStorage), []);
  const workspaceRef = useRef<string | null>(null);
  const pool = useMemo(() => new BackendPool(host, () => workspaceRef.current), [host]);
  const remoteStatus = useRemoteStatus(pool.get());
  const remoteRef = useRef(remoteStatus);
  remoteRef.current = remoteStatus;
  const images = useMemo(() => createAttachmentImageSource(), []);
  const p = prefs.get();
  const [customThemes, setCustomThemes] = useState<CustomTheme[]>(() =>
    p.customTheme ? [p.customTheme] : [],
  );
  useEffect(
    () => () => {
      images.dispose();
    },
    [images],
  );

  const [phase, setPhase] = useState<Phase>({ kind: "probing" });
  const [cachedSessions] = useState(() => readSessionsCache(() => globalThis.localStorage, host));
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const sessionsRef = useRef<SessionSummary[]>(sessions);
  sessionsRef.current = sessions;
  /** 首帧缓存只参与渲染；listed 仍只表示已取得真实列表。 */
  const [sessionsVisible, setSessionsVisible] = useState(cachedSessions !== undefined);
  const [listed, setListed] = useState(false);
  const pendingSelection = useRef<{
    id: string;
    workspace: string;
    force: boolean;
    model?: ModelRef | undefined;
  } | null>(null);
  /** 最近一次权威会话树（「打开项目」判断项目是否已可见） */
  const treeRef = useRef<SessionTree | null>(null);
  const pendingProjects = useRef<string[]>([]);
  /** 外壳 plain_workspace 的默认路径（恢复默认用）；生效路径另看 prefs.plainWorkspace */
  const [defaultWorkspace, setDefaultWorkspace] = useState<string | null>(
    cachedSessions === undefined ? null : (host.sessionPaths?.plainWorkspace ?? null),
  );
  const [home, setHome] = useState<string | null>(null);
  const [prefsVersion, setPrefsVersion] = useState(0);
  /** 已安装的编辑器（设置页"默认打开方式"只列检测到的；失败按都没装） */
  const [editors, setEditors] = useState<{ vscode: boolean; cursor: boolean }>({
    vscode: false,
    cursor: false,
  });
  useEffect(() => {
    let alive = true;
    void host
      .detectEditors()
      .then((result) => {
        if (alive) setEditors(result);
      })
      .catch(() => {
        if (alive) setEditors({ vscode: false, cursor: false });
      });
    return () => {
      alive = false;
    };
  }, [host]);
  const browserDownloads = useMemo<DownloadsHost | undefined>(() => {
    const set = host.browsers?.setDownloads;
    return set === undefined ? undefined : { set, pickFolder: () => host.pickFolder() };
  }, [host]);
  const browsingData = useMemo<BrowsingDataHost | undefined>(() => {
    const sizes = host.browsers?.dataSizes;
    const clear = host.browsers?.clearData;
    return sizes === undefined || clear === undefined ? undefined : { sizes, clear };
  }, [host]);
  // 下载设置启动时同步给外壳一次（ADR-0078）；之后由设置页在改动时同步
  useEffect(() => {
    const { ask, dir } = downloadSettings(prefs.get());
    void host.browsers?.setDownloads?.(ask, dir).catch(() => undefined);
  }, [host, prefs]);
  /**
   * 回答内文件引用的打开能力（U-09）：左键按"默认打开方式"设置打开，右键菜单
   * 列出资源管理器与检测到的编辑器。prefsVersion 驱动设置变更后重算。
   */
  const panelRef = useRef<SidePanelController | null>(null);
  const openArtifactEventRef = useRef<(event: OpenArtifactHostEvent) => void>(() => undefined);
  const fileLinks: FileLinkHooks = useMemo(
    () =>
      createFileLinkHooks({
        host,
        prefs,
        editors,
        getPanel: () => panelRef.current,
      }),
    // prefsVersion 驱动「默认打开方式」变更后重算
    [host, prefs, prefsVersion, editors],
  );
  /**
   * 模型回复里的链接（设置 › 浏览器 › 打开方式，ADR-0078）：选了 Nocturne 面板就在当前会话
   * 面板开浏览器标签；没有可用面板时退回系统浏览器，不提示。其他外链照旧用系统浏览器。
   */
  const openReplyLink = useCallback(
    (url: string) => {
      if (replyLinkOpener(url, prefs.get()) === "panel" && panelRef.current?.openUrl(url) === true)
        return;
      void host.openUrl(url);
    },
    [host, prefs],
  );
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(p.collapsedProjects),
  );
  /** 分叉出的新会话首次挂载输入框时填入的原消息；取用后清掉，不随恢复或重开再填 */
  const [forkDraft, setForkDraft] = useState<{ id: string; text: string } | null>(null);
  const composerDrafts = useRef(
    new Map<string, { workspace: string; draft: ComposerDraft; error?: string }>(),
  );
  const composerDraftReset = useRef<{ id: string; revision: number } | null>(null);
  /** 新会话被拒后放回草稿页的输入 */
  const draftSendOrder = useRef(0);
  const [draftRestores, setDraftRestores] = useState(
    new Map<string, readonly RejectedComposerDraft[]>(),
  );
  const [restoredDrafts, setRestoredDrafts] = useState(new Map<string, RestoredComposerDraft>());
  /** 不带错误的草稿预填（插件详情「立即试用」） */
  const [draftPrefill, setDraftPrefill] = useState<{ text: string; seq: number } | null>(null);
  /** 插件页面 ui/message 写入对应会话输入框草稿（ADR-0101 第 6 节） */
  const appDraftSeqRef = useRef(1);
  const [appDrafts, setAppDrafts] = useState<
    ReadonlyMap<string, { text: string; seq: number; append: true }>
  >(() => new Map());
  const onAppMessage = useCallback((targetSessionId: string, text: string) => {
    setAppDrafts((prev) => {
      const existing = prev.get(targetSessionId);
      const merged =
        existing !== undefined && existing.text !== ""
          ? `${existing.text}${/\s$/.test(existing.text) ? "" : "\n"}${text}`
          : text;
      return new Map(prev).set(targetSessionId, {
        text: merged,
        seq: appDraftSeqRef.current++,
        append: true,
      });
    });
  }, []);
  /** 已有会话在换模型卡片盖住输入框时被拒，卡片关掉后放回 */
  const [sessionRestore, setSessionRestore] = useState<{
    id: string;
    text: string;
    attachments: ComposerSubmit["attachments"];
    workMode?: WorkModeName | undefined;
    error: string;
  } | null>(null);
  const [projectLimits, setProjectLimits] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [chatsLimit, setChatsLimit] = useState(DEFAULT_LIMIT);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(selectedId);
  const navigationRequest = useRef(0);
  selectedIdRef.current = selectedId;
  const [startupError, setStartupError] = useState<StartupError | null>(null);
  /**
   * 最近一次后台退出（单后台只有一个）：workspace 是启动它的工作区（诊断
   * 用），stderr 是 closed 消息携带的尾部日志；restarting/restartError/
   * sessionErrors 是「重启后台」的进度与按会话的失败明细。
   */
  const [backendExit, setBackendExit] = useState<{
    workspace: string;
    code: number | null;
    stderr: string[];
    restarting?: boolean;
    restartError?: string;
    sessionErrors?: { id: string; message: string; code?: string }[];
    /** stderr 块默认只显示最后几行，展开看全部 */
    expanded?: boolean;
  } | null>(null);
  const [computerActive, setComputerActive] = useState<{
    sessionId: string;
    app: ApplicationTarget;
  } | null>(null);
  const [computerHotkeyBound, setComputerHotkeyBound] = useState(true);
  const computerActiveRef = useRef<{
    sessionId: string;
    app: ApplicationTarget;
  } | null>(null);
  computerActiveRef.current = computerActive;
  const lastFocusRefresh = useRef(0);
  const [conversationVersion, setConversationVersion] = useState(0);
  const [providersVersion, setProvidersVersion] = useState(0);
  const [panel, setPanel] = useState<StatusPanel | null>(null);
  const [commandOutput, setCommandOutput] = useState<string | null>(null);
  /** 会话被别处占用；model 是这次打开携带的替代模型，「强制打开」时一并带上 */
  const [lockedSession, setLockedSession] = useState<{
    id: string;
    cwd: string;
    model?: ModelRef;
  } | null>(null);
  const [dirMenuOpen, setDirMenuOpen] = useState(false);
  /**
   * 设置区当前导航项；null = 会话或空状态。设置区盖在会话区之上，会话区保持挂载
   * （inert），返回时还是原来的会话和滚动位置。
   */
  const [page, setPage] = useState<SettingsSection | null>(null);
  const [pluginJump, setPluginJump] = useState<{ id: string; seq: number }>();
  /** 定时任务页盖在会话区上，左栏会话树保持显示（不同于设置区） */
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [assistantHit, setAssistantHit] = useState<Hit | null>(null);
  /** 自动创建失败；再次点「助理」或「重试」时才重新创建 */
  const [assistantFailure, setAssistantFailure] = useState<{ message: string; noModel: boolean }>();
  const creatingAssistant = useRef(false);
  /** 由名称按钮打开面板时把焦点移进去；启动时恢复的面板不抢焦点 */
  const [assistantPanelFocus, setAssistantPanelFocus] = useState(false);
  const assistantDrafts = useRef<AssistantDrafts>({ text: {}, errors: {} });
  const [, tickAssistant] = useReducer((n: number) => n + 1, 0);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  /** 组曲列表页盖在会话区上，左栏会话树保持显示 */
  const [suitesOpen, setSuitesOpen] = useState(false);
  /** 项目页面库盖在会话区上，左栏会话树保持显示（ADR-0114） */
  const [pagesOpen, setPagesOpen] = useState(false);
  const [pageLibraryProjectKey, setPageLibraryProjectKey] = useState("");
  const [pagesVersion, setPagesVersion] = useState(0);
  const [suites, setSuites] = useState<SuiteRecord[]>([]);
  const [suitesVersion, setSuitesVersion] = useState(0);
  const [scheduleTasks, setScheduleTasks] = useState<ScheduleTaskOverview[]>([]);
  const [scheduleRevision, setScheduleRevision] = useState(0);
  const [scheduleTarget, setScheduleTarget] = useState<{ id: string } | undefined>();
  const [searchOpen, setSearchOpenState] = useState(false);
  const searchOpenRef = useRef(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchSettled, setSearchSettled] = useState<SettledSearch>({ query: "", matches: [] });
  const [searchTarget, setSearchTarget] = useState<{
    sessionId: string;
    seq?: number | undefined;
    nonce: number;
  } | null>(null);
  const setSearchOpen = useCallback((open: boolean) => {
    searchOpenRef.current = open;
    setSearchOpenState(open);
  }, []);
  const [scheduledLimit, setScheduledLimit] = useState(DEFAULT_LIMIT);
  const [enabledScheduleCount, setEnabledScheduleCount] = useState<number | undefined>();
  const [scheduleNames, setScheduleNames] = useState<ReadonlyMap<string, string>>(() => new Map());
  const settingsRef = useRef<HTMLDivElement>(null);
  // ── 自动更新（ADR-0050）：提示不打断会话，装前确认运行中的 Turn ──
  const appVersionRef = useRef<string | undefined>(undefined);
  const [appVersion, setAppVersion] = useState<string | undefined>(undefined);
  const updateSvc = useMemo(
    () =>
      createUpdateService({
        host,
        prefs,
        currentVersion: () => appVersionRef.current,
      }),
    [host, prefs],
  );
  /** 待提示的新版本；「稍后」只清这个 state，prefs.pendingUpdate 保留到下次启动 */
  const [updateNotice, setUpdateNotice] = useState<UpdateNotice | null>(null);
  /** 本次启动期间用户已「稍后」的版本号，避免飞行中的 autoCheck 结束后把刚关掉的同一版本弹窗再顶出来 */
  const dismissedUpdateVersionRef = useRef<string | null>(null);
  const [updateFlow, setUpdateFlow] = useState<
    | null
    | { stage: "confirm"; running: number }
    | { stage: "working"; text: string }
    | { stage: "error"; message: string }
  >(null);
  /** 关闭或重启请求有待发输入时的提醒（ADR-0070 §6）：null = 没有待确认的关闭/重启 */
  const [quitPrompt, setQuitPrompt] = useState<{
    count: number;
    action: "quit" | "restart";
  } | null>(null);
  // 生效的普通对话工作区 = prefs 覆盖 ?? 外壳默认
  const effectiveWorkspace = p.plainWorkspace ?? defaultWorkspace;
  workspaceRef.current = effectiveWorkspace;
  // ── 通知（ADR-0056）：判定规则在 src/notify.ts，这里只备实时输入与外壳调用 ──
  /**
   * 判定用的实时输入：事件回调里读（闭包快照会过期）。focused 与 selectedId
   * 是「在看」的两个条件，prefs 是 settings.json 的生效值，turnStarts 记
   * 每个会话当前 Turn 的开始时间（事件只有完成时刻，用时靠它相减）。
   */
  const notifyState = useRef({
    focused: true,
    selectedId: null as string | null,
    /** 设置区当前导航；非 null 时会话区被盖住，不算「在看」任何会话 */
    page: null as SettingsSection | null,
    schedulesOpen: false,
    suitesOpen: false,
    pagesOpen: false,
    prefs: NOTIFY_DEFAULTS,
    /** 会话标题来源（treeSessions：会话标题 ?? 首条用户消息首行） */
    sessions: [] as SessionSummary[],
    seen: new Map<string, Set<string>>(),
    turnStarts: new Map<string, number>(),
    ensembleSeenRequests: new Map<string, Set<string>>(),
    subagentSeenRequests: new Map<string, Set<string>>(),
    ensembleNotifyMember: new Map<string, string>(),
    chatGate: new ChatDeliveryGate(),
  });
  notifyState.current.selectedId = selectedId;
  notifyState.current.page = page;
  notifyState.current.schedulesOpen = schedulesOpen;
  notifyState.current.suitesOpen = suitesOpen;
  notifyState.current.pagesOpen = pagesOpen;
  /** 侧栏留痕：本次运行里「没看到」的出错 / 已完成，打开会话即清除（不持久化） */
  const [sessionMarks, setSessionMarks] = useState<Record<string, SessionMark>>({});

  /** 用户已经看到这个会话：撤掉它的系统通知，并清掉侧栏留痕 */
  const markSeen = useCallback(
    (id: string | null) => {
      if (id === null) return;
      notifyState.current.chatGate.clearSession(id);
      void host.dismissNotification(id);
      setSessionMarks((cur) => {
        if (!(id in cur)) return cur;
        const { [id]: _seen, ...rest } = cur;
        return rest;
      });
    },
    [host],
  );
  useEffect(() => {
    const gate = notifyState.current.chatGate;
    return () => {
      gate.clear();
    };
  }, []);

  // Conversations 只建一次：事件回调经 ref 读最新实现，避免闭包停在首帧
  const onSessionEventRef = useRef<(sessionId: string, event: RuntimeEvent, live: boolean) => void>(
    () => undefined,
  );
  const conversations = useMemo(
    () =>
      new Conversations(
        pool,
        () => workspaceRef.current,
        () => {
          setConversationVersion((v) => v + 1);
        },
        (error) => {
          setStartupError({ message: errMessage(error) });
        },
        (sessionId, event, live) => {
          onSessionEventRef.current(sessionId, event, live);
        },
      ),
    [pool],
  );
  const assistant = useAssistant(pool, conversations);
  const [assistantSummaries, setAssistantSummaries] = useState<SessionSummary[]>([]);
  const assistantIds = useRef(new Set<string>());
  const overview = assistant.overview;
  const current = overview?.current;
  const assistantEntry = current ? conversations.opened.get(current.sessionId) : undefined;
  const assistantStatus = assistantEntry ? conversationStatus(assistantEntry) : undefined;
  const waiting = assistantPending(overview?.awaitingApproval === true, assistantStatus);
  const assistantBusy = waiting || assistantStatus === "running";
  const assistantVisible =
    assistantOpen && !schedulesOpen && !suitesOpen && !pagesOpen && page === null;
  // 当前段已选中、视图可显示、没有打开错误时才由会话区显示；其余情况（创建、正在打开、
  // 打不开）都由覆盖层显示，形象和名称按钮始终在
  const currentPartId = current?.sessionId;
  const assistantReady =
    currentPartId !== undefined &&
    selectedId === currentPartId &&
    conversations.selected?.session.id === currentPartId &&
    !conversations.openErrors.has(currentPartId);
  const assistantCovered =
    assistantVisible && (!assistantReady || !!assistant.openError || !!assistant.error);
  const assistantProblem =
    (!overview ? assistantFailure?.message : undefined) ??
    assistant.error ??
    assistant.openError ??
    (current ? conversations.openErrors.get(current.sessionId)?.message : undefined) ??
    (overview && !current ? "助理不可用" : undefined);
  const history = useAssistantHistory(pool.get()?.runtime, overview, assistantOpen, assistantHit);
  const assistantTimes = useRef(new Map<string, Map<number, string>>());
  const assistantState = useRef({ overview, assistantVisible, assistantCovered, searchOpen });
  assistantState.current = { overview, assistantVisible, assistantCovered, searchOpen };
  const stopActiveComputer = useCallback(() => {
    const activeComputer = computerActiveRef.current;
    if (activeComputer) conversations.opened.get(activeComputer.sessionId)?.session.interrupt();
    else conversations.interrupt();
  }, [conversations]);
  useEffect(() => host.onComputerStopHotkey?.(stopActiveComputer), [host, stopActiveComputer]);
  /**
   * 关闭窗口（ADR-0070 §6）：有待发输入时先提醒「还有 N 条没发出」；没有就
   * 直接退出。关闭请求由外壳拦下后经 `app-close-requested` 交到这里。
   */
  const pendingInputsRef = useRef(0);
  pendingInputsRef.current = pendingInputCount(conversations.opened.values());
  const runRestart = useCallback(
    () => (host.restartApp !== undefined ? host.restartApp() : host.relaunch()),
    [host],
  );
  const requestRestart = useCallback(async () => {
    if (pendingInputsRef.current === 0) {
      await runRestart();
      return;
    }
    setQuitPrompt({ count: pendingInputsRef.current, action: "restart" });
  }, [runRestart]);
  useEffect(() => {
    if (host.onCloseRequested === undefined) return;
    return host.onCloseRequested(() => {
      if (pendingInputsRef.current === 0) {
        void host.quitApp?.();
        return;
      }
      setQuitPrompt({ count: pendingInputsRef.current, action: "quit" });
    });
  }, [host]);
  /**
   * 会话事件 → 通知判定：只对本次运行实时到达的事件（live）判，重放与恢复不算；
   * 在看（窗口有焦点且正显示该会话）时不提醒。留痕另算，与通知开关无关。
   * 标题与侧栏一致：已打开会话的生成标题优先，否则首条用户消息首行，
   * 再没有回退 Nocturne（notify.ts sessionTitle）。
   */
  const onSessionEvent = useCallback(
    (sessionId: string, event: RuntimeEvent, live: boolean) => {
      const state = notifyState.current;
      const context = assistantState.current;
      const assistantView = conversations.opened.get(sessionId)?.view;
      const isAssistant =
        context.overview?.current?.sessionId === sessionId || !!assistantView?.meta?.assistant;
      if (
        isAssistant &&
        "seq" in event &&
        (event.type === "message.user" ||
          event.type === "message.assistant" ||
          event.type === "tool.started" ||
          event.type === "session.created")
      ) {
        let times = assistantTimes.current.get(sessionId);
        if (!times) {
          times = new Map();
          assistantTimes.current.clear();
          assistantTimes.current.set(sessionId, times);
        }
        times.set(event.seq, event.time);
      }
      const source = isAssistant
        ? {
            name: context.overview?.name ?? "助理",
            view: () => assistantView,
            ...(event.turnId && assistantView
              ? {
                  sentByThisDevice: sentByThisDevice(sessionId, assistantView, event.turnId),
                  sentByOtherDevice: sentByOtherDevice(sessionId, assistantView, event.turnId),
                }
              : {}),
            target: (id: string) =>
              reportTarget(
                conversations.opened.get(id)?.view,
                state.focused &&
                  state.page === null &&
                  !state.schedulesOpen &&
                  !state.pagesOpen &&
                  !state.suitesOpen &&
                  !context.assistantVisible &&
                  state.selectedId === id,
              ),
            turnOrigin: event.turnId ? assistantView?.turnOrigins?.[event.turnId] : undefined,
          }
        : undefined;
      if (live && (event.type === "turn.completed" || event.type === "external.turn_completed"))
        panelRef.current?.onLiveTurnCompleted(sessionId);
      if (live && event.type === "tool.completed" && event.payload.ui !== undefined) {
        const entry = conversations.opened.get(sessionId);
        const toolEntry = entry?.view.entries.find(
          (item) => item.kind === "tool" && item.callId === event.payload.callId,
        );
        const toolInput =
          toolEntry?.kind === "tool"
            ? toolEntry.target !== undefined
              ? toolEntry.target.input
              : toolEntry.input
            : undefined;
        const resolvedToolName =
          toolEntry?.kind === "tool" && toolEntry.target !== undefined
            ? toolEntry.target.name
            : event.payload.name;
        panelRef.current?.onToolCompletedUi(sessionId, event.payload, toolInput, resolvedToolName);
      }
      if (
        live &&
        sessionId === state.selectedId &&
        event.type === "tool.completed" &&
        event.payload.status === "ok"
      ) {
        const entry = conversations.opened.get(sessionId);
        const panelFiles = filterInlinePageFiles(event.payload.files).filter((file) => {
          const pageId = resolveInlinePageId(file);
          const sessionPage = entry?.view.pages.find((p) => p.page === pageId);
          return (sessionPage?.display ?? resolveInlinePageDisplay(file)) === "panel";
        });
        const lastPanelFile = panelFiles.at(-1);
        if (lastPanelFile !== undefined) {
          panelRef.current?.onLivePanelPage(sessionId, resolveInlinePageId(lastPanelFile));
          setPagesVersion((v) => v + 1);
        }
      }
      if (
        live &&
        (event.type === "session.rewound" ||
          event.type === "session.titled" ||
          event.type === "page.comment_resolved" ||
          (event.type === "message.user" && event.payload.pageComments !== undefined) ||
          (event.type === "tool.completed" && event.payload.artifact !== undefined) ||
          (event.type === "tool.completed" &&
            event.payload.name === "reply_page_comment" &&
            event.payload.status === "ok"))
      ) {
        setPagesVersion((v) => v + 1);
      }
      if (event.type === "turn.started") {
        if (live) state.seen.delete(sessionId);
        const started = Date.parse(event.time);
        if (!Number.isNaN(started)) state.turnStarts.set(sessionId, started);
        // 新 Turn 开始：旧的出错 / 已完成留痕已过时，直接清掉（跑起来后也不再显示旧标签）
        if (live) {
          setSessionMarks((cur) => {
            if (!(sessionId in cur)) return cur;
            const { [sessionId]: _stale, ...rest } = cur;
            return rest;
          });
        }
        return;
      }
      if (live && isAssistant) state.chatGate.onEvent(sessionId, event);
      // 在看 = 窗口有焦点 + 正显示该会话 + 没被设置区盖住（page === null）
      const isCurrentlyWatching = () => {
        const cur = notifyState.current;
        const ctx = assistantState.current;
        return (
          cur.focused &&
          cur.page === null &&
          !cur.schedulesOpen &&
          !cur.suitesOpen &&
          !cur.pagesOpen &&
          cur.selectedId === sessionId &&
          (isAssistant
            ? ctx.assistantVisible && !ctx.assistantCovered && !ctx.searchOpen
            : !ctx.assistantVisible)
        );
      };
      const watching = isCurrentlyWatching();
      if (!isAssistant && live && !watching) {
        const mark = sessionMarkFor(event);
        if (mark !== null) {
          setSessionMarks((cur) => (cur[sessionId] === mark ? cur : { ...cur, [sessionId]: mark }));
        }
      }
      const summary = state.sessions.find((s) => s.id === sessionId);
      const notifySession = {
        title: source?.name ?? conversations.opened.get(sessionId)?.view.title,
        firstText: summary?.firstText,
      };
      let seenRequests = state.ensembleSeenRequests.get(sessionId);
      if (seenRequests === undefined) {
        seenRequests = new Set<string>();
        state.ensembleSeenRequests.set(sessionId, seenRequests);
      }
      const ensembleDecision = decideEnsembleMemberNotification({
        event,
        prefs: state.prefs,
        live,
        watching,
        session: notifySession,
        seenRequestIds: seenRequests,
      });
      if (ensembleDecision !== null) {
        state.ensembleNotifyMember.set(sessionId, ensembleDecision.memberName);
        void host.notify({
          sessionId,
          title: ensembleDecision.title,
          body: ensembleDecision.body,
          sound: state.prefs.sound,
        });
        void host.requestAttention();
        void pushRemoteNotification(pool.get(), remoteRef.current, host.note);
        return;
      }
      let subagentSeen = state.subagentSeenRequests.get(sessionId);
      if (subagentSeen === undefined) {
        subagentSeen = new Set<string>();
        state.subagentSeenRequests.set(sessionId, subagentSeen);
      }
      const subagentDecision = decideSubagentPermissionNotification({
        event,
        prefs: state.prefs,
        live,
        watching,
        session: notifySession,
        seenRequestIds: subagentSeen,
      });
      const deliverDesktopNotice = (resolved: NotifyDecision) => {
        if (resolved.remoteOnly) {
          void pushRemoteNotification(pool.get(), remoteRef.current, host.note);
          return;
        }
        recordNotification(state.seen, sessionId, resolved.kind);
        state.ensembleNotifyMember.delete(sessionId);
        void host.notify({
          sessionId,
          title: resolved.title,
          body: resolved.body,
          sound: state.prefs.sound,
        });
        void host.requestAttention();
        void pushRemoteNotification(pool.get(), remoteRef.current, host.note);
      };
      if (subagentDecision !== null) {
        if (isAssistant) {
          const parentCallId =
            event.type === "subagent.permissions"
              ? event.payload.pending.find((p) => p.requestId === subagentDecision.requestId)
                  ?.parentCallId
              : undefined;
          const launchEntry =
            parentCallId !== undefined
              ? assistantView?.entries.findLast(
                  (entry) => entry.kind === "tool" && entry.callId === parentCallId,
                )
              : undefined;
          const launchTurnId = launchEntry?.kind === "tool" ? launchEntry.turnId : undefined;
          state.chatGate.handle({
            sessionId,
            event,
            view: assistantView,
            decision: subagentDecision,
            requestId: subagentDecision.requestId,
            parentCallId,
            sentByThisDevice:
              launchTurnId && assistantView
                ? sentByThisDevice(sessionId, assistantView, launchTurnId)
                : false,
            sentByOtherDevice:
              launchTurnId && assistantView
                ? sentByOtherDevice(sessionId, assistantView, launchTurnId)
                : false,
            isWatching: isCurrentlyWatching,
            fire: deliverDesktopNotice,
          });
          return;
        }
        deliverDesktopNotice(subagentDecision);
        return;
      }
      const decision = decideNotification({
        seen: state.seen,
        assistant: source,
        event,
        prefs: state.prefs,
        live,
        watching,
        session: notifySession,
        turnStartedAt: state.turnStarts.get(sessionId),
      });
      if (decision === null) return;
      if (isAssistant) {
        state.chatGate.handle({
          sessionId,
          event,
          view: assistantView,
          decision,
          sentByThisDevice: source?.sentByThisDevice,
          sentByOtherDevice: source?.sentByOtherDevice,
          isWatching: isCurrentlyWatching,
          fire: deliverDesktopNotice,
        });
        return;
      }
      deliverDesktopNotice(decision);
    },
    [host, conversations, pool],
  );
  onSessionEventRef.current = onSessionEvent;

  const bumpPrefs = useCallback(() => {
    setPrefsVersion((v) => v + 1);
  }, []);

  const refreshSuites = useCallback(
    async (targetClient = pool.get()): Promise<SuiteRecord[]> => {
      if (targetClient === undefined) return [];
      try {
        const list = await targetClient.runtime.listSuites();
        setSuites(list);
        setSuitesVersion((v) => v + 1);
        return list;
      } catch {
        return [];
      }
    },
    [pool],
  );

  const refresh = useCallback(async (): Promise<SessionSummary[]> => {
    const client = pool.get();
    if (client === undefined) return [];
    void refreshSuites(client);
    try {
      // 归档页与项目存在判定也要归档摘要；侧栏树自己剔除（ADR-0080）
      const all = await client.runtime.listSessions({ includeArchived: true });
      const list = all.filter((s) => !isAssistantSession(s));
      const segments = all.filter(isAssistantSession);
      setAssistantSummaries(segments);
      for (const s of segments) assistantIds.current.add(s.id);
      const previouslyListed = new Set(sessionsRef.current.map((session) => session.id));
      const available = new Set(
        list.filter((session) => session.archivedAt === undefined).map((session) => session.id),
      );
      const hiddenWorkspaces = new Set(prefs.get().hidden.map(projectKey));
      const keep = (id: string, workspace: string) =>
        !hiddenWorkspaces.has(projectKey(workspace)) &&
        (!previouslyListed.has(id) || available.has(id));
      conversations.pruneHistory(keep);
      for (const [id, { workspace }] of composerDrafts.current) {
        if (!id.startsWith("assistant:") && !keep(id, workspace)) composerDrafts.current.delete(id);
      }
      sessionsRef.current = list;
      setSessions(list);
      setPagesVersion((v) => v + 1);
      setListed(true);
      setSessionsVisible(true);
      writeSessionsCache(() => globalThis.localStorage, host, list);
      setStartupError(null);
      return list;
    } catch (error) {
      setStartupError({ message: errMessage(error) });
      return [];
    }
  }, [pool, host, refreshSuites, conversations, prefs]);

  const connect = useCallback(async (): Promise<ConnectResult> => {
    try {
      await pool.ensure();
      return { ok: true };
    } catch (error) {
      // DesktopError/RpcError/Error 的 message 直接给用户看
      // （如 backend_script_missing 提示先 pnpm build、protocol_version_mismatch、invalid_workspace）
      return { ok: false, message: errMessage(error) };
    }
  }, [pool]);

  // 启动链：普通对话工作区（外壳创建，prefs.plainWorkspace 可覆盖）→ 常驻后台 → 会话列表。
  // plain_workspace 或 ensure 失败都显示真实错误，「重试」重走这条链。
  const boot = useCallback(async () => {
    let fallback: string;
    try {
      fallback = (await host.invoke("plain_workspace")) as string;
    } catch (error) {
      setStartupError({ message: errMessage(error) });
      return;
    }
    setDefaultWorkspace(fallback);
    // 记进用过的普通对话工作区列表（cwd 命中任意一个的会话都归「对话」区）
    const current = prefs.get();
    const override = current.plainWorkspace;
    const known = current.plainWorkspaces;
    const next = [fallback, ...(override !== undefined ? [override] : [])].filter(
      (path) => !known.some((entry) => projectKey(entry) === projectKey(path)),
    );
    if (next.length > 0) {
      prefs.update({ plainWorkspaces: [...known, ...next] });
      bumpPrefs();
    }
    workspaceRef.current = override ?? fallback;
    const result = await connect();
    if (!result.ok) {
      setStartupError({ message: result.message });
      return;
    }
    setBackendExit(null);
    await refresh();
  }, [host, connect, refresh, prefs, bumpPrefs]);

  const probe = useCallback(async () => {
    let result: NodeProbe;
    try {
      result = (await host.invoke("node_probe")) as NodeProbe;
    } catch (error) {
      setPhase({ kind: "probe-error", message: errMessage(error) });
      return;
    }
    if (result.ok) {
      setPhase({ kind: "ready" });
      void boot();
    } else {
      setPhase({ kind: "node-help", probe: result, checking: false });
    }
  }, [host, boot]);

  const reprobe = useCallback(() => {
    setPhase((p) => (p.kind === "node-help" ? { ...p, checking: true } : p));
    void probe();
  }, [probe]);

  // 只在挂载时探测一次
  useEffect(() => {
    void probe();
  }, [probe]);

  // 启动后检查一次更新（之后由 24h 节流控制）；失败只写外壳日志，不出 UI
  const updateBooted = useRef(false);
  useEffect(() => {
    if (phase.kind !== "ready" || updateBooted.current) return;
    updateBooted.current = true;
    void (async () => {
      try {
        const currentVersion = await host.appVersion();
        appVersionRef.current = currentVersion;
        setAppVersion(currentVersion);
      } catch {
        // 版本号取不到不阻塞更新流程（pendingUpdate 的版本过滤跳过）
      }
      const pending = updateSvc.pendingNotice();
      if (pending !== undefined) {
        dismissedUpdateVersionRef.current = null;
        setUpdateNotice(pending);
      }
      const found = await updateSvc.autoCheck();
      if (found !== undefined && dismissedUpdateVersionRef.current !== found.version) {
        setUpdateNotice(found);
      }
    })();
  }, [phase.kind, host, updateSvc]);

  // 主题：prefs.theme 覆盖系统外观，立即生效；跟随系统则删掉属性回到 media query
  useLayoutEffect(
    () =>
      watchTheme(
        document.documentElement,
        p.theme ?? "system",
        p.themePreset ?? "workbench",
        undefined,
        customThemes,
      ),
    [p.theme, p.themePreset, customThemes],
  );

  useLayoutEffect(() => {
    applyContentWidth(document.documentElement, p.contentWidth);
  }, [p.contentWidth]);

  useLayoutEffect(() => {
    applyReduceMotion(document.documentElement, p.reduceMotion);
  }, [p.reduceMotion]);

  // 字体与字号（设置 › 外观）：覆盖根元素上的 --sans / --mono / --fs-*，立即生效
  useLayoutEffect(() => {
    applyAppearance(document.documentElement, {
      uiFont: p.uiFont,
      codeFont: p.codeFont,
      fontSize: p.fontSize,
    });
  }, [p.uiFont, p.codeFont, p.fontSize]);

  // 后台的 providersChanged：刷新会话列表并 bump providersVersion，
  // 状态栏与空状态的模型菜单、打开中的服务商页随之重取数据。
  // 单后台没有跨后台协调（ADR-0051）：写操作由同一个后台串行「变更→重载→通知」。
  useEffect(
    () =>
      pool.onClient((client) => {
        const currentPrefs = prefs.get();
        void client.computer
          .setCursor(currentPrefs.computerCursor !== false)
          .catch(() => undefined);
        void client.computer
          .setEnabled(currentPrefs.computerEnabled === true)
          .catch(() => undefined);
        // 新后台出现也刷新一次渲染：「后台日志」页的后台条目才有候选
        setConversationVersion((v) => v + 1);
        const stopProviders = client.onProvidersChanged(() => {
          setProvidersVersion((v) => v + 1);
          void refresh();
        });
        let alive = true;
        const stopSettings = subscribeThemeSettings(
          client,
          ({ id, customThemes: nextCustomThemes }) => {
            if (!alive) return;
            const activeCustom = PRESETS.some((preset) => preset.id === id)
              ? undefined
              : nextCustomThemes.find((entry) => entry.id === id);
            setCustomThemes(nextCustomThemes);
            prefs.update({ themePreset: id, customTheme: activeCustom });
            bumpPrefs();
          },
        );
        const loadSchedules = () => {
          void client.runtime
            .listSchedules()
            .then((result) => {
              if (!alive) return;
              setEnabledScheduleCount(result.tasks.filter((task) => task.enabled).length);
              setScheduleTasks(result.tasks);
              setScheduleNames(new Map(result.tasks.map((task) => [task.id, task.name])));
            })
            .catch(() => undefined);
        };
        loadSchedules();
        void refreshSuites(client);
        const stopSchedules = client.onNotification("schedule.changed", ({ taskId }) => {
          if (taskId === undefined) setScheduleRevision((value) => value + 1);
          loadSchedules();
          void refresh();
        });
        const stopSessions = client.onNotification("runtime.sessionsChanged", () => {
          void refresh();
        });
        const stopOpenArtifact = client.onNotification("openArtifact.event", (event) => {
          if (!alive) return;
          openArtifactEventRef.current(event);
        });
        const syncComputer = (description: ComputerDescription) => {
          if (!alive) return;
          const activeComputer = description.state?.active;
          setComputerActive(
            activeComputer
              ? { sessionId: activeComputer.sessionId, app: activeComputer.app }
              : null,
          );
          const running =
            description.state?.enabled === true && description.state.state === "running";
          if (host.setComputerHotkey) {
            void host
              .setComputerHotkey(running)
              .then((bound) => {
                if (alive) setComputerHotkeyBound(bound);
              })
              .catch(() => {
                if (alive) setComputerHotkeyBound(false);
              });
          }
        };
        const stopComputer = client.computer.onChanged(syncComputer);
        void client.computer
          .describe()
          .then(syncComputer)
          .catch(() => undefined);
        return () => {
          alive = false;
          stopProviders();
          stopSettings();
          stopSchedules();
          stopSessions();
          stopOpenArtifact();
          stopComputer();
        };
      }),
    [pool, refresh],
  );

  // 设置区里按 Esc = 「← 返回」；下拉、对话框自己处理的 Esc 不算
  useEffect(() => {
    if (page === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || searchOpenRef.current) return;
      if (
        settingsRef.current?.querySelector('.scrim, [role="dialog"], [role="alertdialog"]') != null
      )
        return;
      setPage(null);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [page]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        !isMacOS() &&
        event.ctrlKey &&
        event.altKey &&
        !event.shiftKey &&
        event.key === "Escape"
      ) {
        event.preventDefault();
        stopActiveComputer();
        return;
      }
      if (shouldBlockGlobalRefresh(event)) {
        event.preventDefault();
        return;
      }
      if (
        event.isComposing ||
        event.key === "Process" ||
        event.altKey ||
        event.shiftKey ||
        !hasPrimaryModOrMetaOnOther(event) ||
        event.key.toLowerCase() !== "k"
      )
        return;
      if (
        (event.target instanceof Element && event.target.closest(".xterm") !== null) ||
        (document.activeElement instanceof Element &&
          document.activeElement.closest(".xterm") !== null)
      )
        return;
      event.preventDefault();
      setSearchOpen(!searchOpenRef.current);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [setSearchOpen, stopActiveComputer]);

  // 主目录只读一次（路径 ~ 缩写）
  useEffect(() => {
    void host.homeDir().then(setHome);
  }, [host]);

  // 后台退出：全部会话标 dead（保留视图与 seq 断点），横幅给「重启后台」
  useEffect(
    () =>
      pool.onExit(({ workspace, code, stderr }) => {
        conversations.backendExited();
        setBackendExit({ workspace, code, stderr });
      }),
    [pool, conversations],
  );

  // 后台恢复且无 dead 会话残留时收起横幅（「重启后台」成功或逐个点开死会话都算）
  useEffect(() => {
    setBackendExit((cur) => {
      if (cur === null || cur.restarting === true) return cur;
      const backendUp = pool.get() !== undefined;
      const deadLeft = [...conversations.opened.values()].some(
        (entry) => entry.dead === true || entry.restoringDead === true,
      );
      return backendUp && !deadLeft ? null : cur;
    });
  }, [conversationVersion, pool, conversations]);

  // 重启后台；全部 dead 会话按各自 lastSeq 在同一个新后台续接恢复，单会话失败单独列出
  const restartBackend = async () => {
    if (backendExit === null) return;
    setBackendExit((cur) => {
      if (cur === null) return cur;
      const { restarting: _r, restartError: _e, sessionErrors: _s, ...rest } = cur;
      return { ...rest, restarting: true };
    });
    try {
      const { failed } = await conversations.resumeBackend();
      await refresh();
      setBackendExit((cur) => {
        if (cur === null) return cur;
        if (failed.length === 0) return null;
        return { ...cur, restarting: false, sessionErrors: failed };
      });
    } catch (error) {
      setBackendExit((cur) =>
        cur === null ? cur : { ...cur, restarting: false, restartError: errMessage(error) },
      );
    }
  };

  // 窗口重新获得焦点时刷新列表（节流 ≥ 2 秒）
  useEffect(() => {
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusRefresh.current < FOCUS_THROTTLE_MS) return;
      lastFocusRefresh.current = now;
      void refresh();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  // 「打开项目」只更新 prefs 并刷新列表，不启动后台（项目后台在打开会话时才启动）。
  // 不在列表里或已隐藏的项目移到 projectOrder 最前面；已经可见的不移动。
  const addProject = useCallback(
    (dir: string) => {
      const key = projectKey(dir);
      const current = prefs.get();
      const visible = treeRef.current?.projects.some((project) => project.key === key) === true;
      const order = current.projectOrder;
      prefs.update({
        projects: current.projects.includes(dir) ? current.projects : [...current.projects, dir],
        hidden: current.hidden.filter((k) => projectKey(k) !== key),
        ...(!visible && order !== undefined
          ? { projectOrder: [key, ...order.filter((k) => k !== key)] }
          : {}),
      });
      bumpPrefs();
    },
    [prefs, bumpPrefs],
  );
  const openProject = useCallback(async () => {
    const dir = await host.pickFolder();
    if (dir === null) return;
    if (treeRef.current === null) pendingProjects.current.push(dir);
    else addProject(dir);
    await refresh();
    return dir;
  }, [host, addProject, refresh]);
  useEffect(() => {
    if (!listed || pendingProjects.current.length === 0) return;
    const pending = pendingProjects.current;
    pendingProjects.current = [];
    for (const dir of pending) addProject(dir);
  }, [listed, addProject]);

  const selectSession = useCallback(
    async (id: string, workspace: string, force = false, model?: ModelRef) => {
      if (id !== assistantState.current.overview?.current?.sessionId) {
        setAssistantOpen(false);
        setAssistantHit(null);
      }
      const request = ++navigationRequest.current;
      // 选中立即生效：会话区先显示「正在打开…」，内容到了再渲染（ADR-0051）
      selectedIdRef.current = id;
      setSelectedId(id);
      setPanel(null);
      setLockedSession(null);
      // 用户看到这个会话了：撤掉它的系统通知与侧栏留痕（ADR-0056）
      markSeen(id);
      if (!listed) {
        pendingSelection.current = { id, workspace, force, model };
        return;
      }
      pendingSelection.current = null;
      try {
        const suite = suites.find((item) => item.coordinatorSessionId === id);
        if (suite !== undefined) {
          await conversations.openSuite(suite, force, model);
        } else {
          await conversations.open(id, workspace, force, model);
        }
        if (request !== navigationRequest.current) return;
        selectedIdRef.current = conversations.selectedId;
        setSelectedId(conversations.selectedId);
        await refresh();
      } catch (error) {
        if (
          request === navigationRequest.current &&
          conversations.selectedId === id &&
          conversations.openErrors.get(id)?.code === "session_locked" &&
          error instanceof RpcError &&
          error.code === "session_locked"
        ) {
          setLockedSession({ id, cwd: workspace, ...(model !== undefined ? { model } : {}) });
        }
        // 其他失败：openErrors 已按错误码记录，占位区显示「换模型」卡片或错误与「重试」
      }
    },
    [markSeen, listed, suites, conversations, refresh],
  );

  const selectSuite = useCallback(
    async (id: string, force = false, model?: ModelRef) => {
      const request = ++navigationRequest.current;
      const client = pool.get();
      const existing =
        suites.find((item) => item.id === id) ??
        (client !== undefined
          ? (await refreshSuites(client)).find((item) => item.id === id)
          : undefined);
      if (existing === undefined || request !== navigationRequest.current) return;
      setPage(null);
      setSchedulesOpen(false);
      setSuitesOpen(false);
      setPagesOpen(false);
      setAssistantOpen(false);
      setAssistantHit(null);
      selectedIdRef.current = existing.coordinatorSessionId;
      setSelectedId(existing.coordinatorSessionId);
      setPanel(null);
      setLockedSession(null);
      markSeen(existing.coordinatorSessionId);
      try {
        await conversations.openSuite(existing, force, model);
        if (request !== navigationRequest.current) return;
        selectedIdRef.current = conversations.selectedId;
        setSelectedId(conversations.selectedId);
        await refresh();
      } catch (error) {
        if (
          request === navigationRequest.current &&
          conversations.selectedId === existing.coordinatorSessionId &&
          conversations.openErrors.get(existing.coordinatorSessionId)?.code === "session_locked" &&
          error instanceof RpcError &&
          error.code === "session_locked"
        ) {
          setLockedSession({
            id: existing.coordinatorSessionId,
            cwd: existing.workspaces[0] ?? effectiveWorkspace ?? "",
            ...(model !== undefined ? { model } : {}),
          });
        }
      }
    },
    [pool, suites, refreshSuites, markSeen, conversations, refresh, effectiveWorkspace],
  );

  const forkAt = useCallback(
    async (targetSeq: number): Promise<void> => {
      const active = conversations.selected;
      if (active === undefined) throw new Error("请先打开会话");
      const request = navigationRequest.current;
      await openForkedSession(
        {
          sessionId: active.session.id,
          workspace: active.workspace,
          forkSession: (sessionId, seq) =>
            active.client.runtime.forkSession(sessionId, { targetSeq: seq }),
          rewindTargets: () => active.session.rewindTargets(),
          wholeSession: active.view.meta?.agent !== undefined,
        },
        targetSeq,
        async (id, workspace) => {
          if (request === navigationRequest.current)
            await selectSessionRef.current?.(id, workspace);
          else await refresh();
        },
        (id, text, quotes) => {
          if (request !== navigationRequest.current) return;
          if (text !== "") setForkDraft({ id, text });
          if (quotes !== undefined && quotes.length > 0) {
            setDraftQuotesBySession((prev) => new Map(prev).set(id, quotes));
          }
        },
      );
    },
    [conversations, refresh],
  );
  // 通知被点击时要切到那个会话：经 ref 读最新的列表与选择函数（监听只注册一次）
  const selectSessionRef = useRef<typeof selectSession | null>(null);
  selectSessionRef.current = selectSession;
  useEffect(() => {
    const pending = pendingSelection.current;
    if (!listed || pending === null) return;
    pendingSelection.current = null;
    void selectSessionRef.current?.(pending.id, pending.workspace, pending.force, pending.model);
  }, [listed]);

  // 跳转只生效一次：离开目标会话后作废，切回来时回到平常的位置。
  const searchArrived = useRef(false);
  const selectedSessionId = conversations.selected?.session.id;
  useEffect(() => {
    if (searchTarget === null) return;
    if (selectedSessionId === searchTarget.sessionId) {
      searchArrived.current = true;
    } else if (searchArrived.current) {
      searchArrived.current = false;
      setSearchTarget(null);
    }
  }, [searchTarget, selectedSessionId]);
  useEffect(() => {
    if (!schedulesOpen) setScheduleTarget(undefined);
  }, [schedulesOpen]);

  const openAssistant = useCallback(
    (hit: Hit | null = null) => {
      setPage(null);
      setSchedulesOpen(false);
      setSuitesOpen(false);
      setPagesOpen(false);
      setSearchOpen(false);
      setAssistantFailure(undefined);
      setAssistantOpen(true);
      setAssistantHit(hit);
      setPanel(null);
      const activeId = assistantState.current.overview?.current?.sessionId;
      if (activeId) markSeen(activeId);
    },
    [markSeen],
  );
  useEffect(() => {
    if (assistantOpen && current && listed && assistantEntry && selectedId !== current.sessionId)
      void selectSessionRef.current?.(current.sessionId, assistantEntry.workspace);
  }, [assistantOpen, current?.sessionId, listed, assistantEntry, selectedId]);
  // 第一次打开助理页时自动创建（ADR-0147 修订第 1 节）；启动应用时不创建
  const reloadAssistant = useRef(() => assistant.reload());
  reloadAssistant.current = () => assistant.reload();
  const createAssistant = useCallback(async () => {
    const client = pool.get();
    if (client === undefined || creatingAssistant.current) return;
    creatingAssistant.current = true;
    setAssistantFailure(undefined);
    try {
      await client.runtime.createAssistant({});
    } catch (error) {
      const code = (error as { data?: { code?: string } } | null)?.data?.code;
      // 另一个窗口刚建好：直接打开那一个
      if (code !== "assistant_exists")
        setAssistantFailure({ message: errMessage(error), noModel: code === "no_model" });
    } finally {
      creatingAssistant.current = false;
    }
    await reloadAssistant.current();
  }, [pool]);
  useEffect(() => {
    if (assistantOpen && overview === null) void createAssistant();
  }, [assistantOpen, overview, createAssistant]);
  // 没有模型时去配置了服务商：回来后重新创建
  useEffect(() => {
    if (assistantOpen && overview === null && assistantFailure?.noModel) void createAssistant();
  }, [providersVersion]);
  useEffect(() => {
    if (!assistantVisible) return;
    const timer = setInterval(tickAssistant, 30_000);
    return () => {
      clearInterval(timer);
    };
  }, [assistantVisible]);
  const openSearchItem = (item: SearchItem) => {
    setSearchOpen(false);
    setPage(null);
    if (item.kind === "sessions" && item.sessionId !== undefined) {
      if (assistantIds.current.has(item.sessionId) || item.sessionId === current?.sessionId) {
        openAssistant({ sessionId: item.sessionId, seq: item.seq, nonce: Date.now() });
        return;
      }
      const summary = sessions.find((session) => session.id === item.sessionId);
      setSchedulesOpen(false);
      setSuitesOpen(false);
      setPagesOpen(false);
      searchArrived.current = false;
      setSearchTarget({ sessionId: item.sessionId, seq: item.seq, nonce: Date.now() });
      void selectSession(item.sessionId, summary?.cwd ?? effectiveWorkspace ?? "");
      return;
    }
    if (item.kind === "projects" && item.projectKey !== undefined) {
      const key = item.projectKey;
      setSchedulesOpen(false);
      setSuitesOpen(false);
      setPagesOpen(false);
      setCollapsed((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
      requestAnimationFrame(() => {
        const group = Array.from(document.querySelectorAll<HTMLElement>("[data-project-key]")).find(
          (element) => element.dataset.projectKey === key,
        );
        group?.scrollIntoView({ block: "nearest" });
      });
      return;
    }
    if (item.kind === "schedules" && item.scheduleId !== undefined) {
      setScheduleTarget({ id: item.scheduleId });
      setSuitesOpen(false);
      setPagesOpen(false);
      setSchedulesOpen(true);
    }
  };

  // 外壳在通知被点击（toast 激活）时调用：把窗口带到前台后切到对应会话；
  // 若最近一条通知来自 Ensemble 成员待确认，再一并打开该成员的会话标签。
  useEffect(
    () =>
      host.onNotificationActivated((sessionId) => {
        if (
          assistantTimes.current.has(sessionId) ||
          assistantState.current.overview?.current?.sessionId === sessionId ||
          assistantIds.current.has(sessionId)
        ) {
          openAssistant();
          return;
        }
        const summary = sessionsRef.current.find((s) => s.id === sessionId);
        if (summary === undefined) return;
        const memberName = notifyState.current.ensembleNotifyMember.get(sessionId);
        notifyState.current.ensembleNotifyMember.delete(sessionId);
        setPage(null);
        setSchedulesOpen(false);
        setSuitesOpen(false);
        setPagesOpen(false);
        void Promise.resolve(selectSessionRef.current?.(summary.id, summary.cwd)).then(() => {
          if (memberName === undefined) return;
          const member = conversations.opened
            .get(sessionId)
            ?.view.ensemble?.members.find((item) => item.name === memberName);
          if (member !== undefined) {
            panelRef.current?.openEnsembleMember(
              { name: member.name, childSessionId: member.childSessionId },
              sessionId,
            );
          }
        });
      }),
    [host, conversations],
  );

  // 窗口焦点是「在看」的一半（ADR-0056）：失焦才提醒；重新获得焦点时把当前
  // 会话的通知与留痕一并清掉（重新获得焦点前的事件都已经提醒过了）
  useEffect(() => {
    notifyState.current.focused = document.hasFocus();
    const onFocus = () => {
      notifyState.current.focused = true;
      const context = assistantState.current;
      if (
        notifyState.current.page === null &&
        (notifyState.current.selectedId !== context.overview?.current?.sessionId ||
          (context.assistantVisible && !context.assistantCovered && !context.searchOpen))
      )
        markSeen(notifyState.current.selectedId);
    };
    const onBlur = () => {
      notifyState.current.focused = false;
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, [markSeen]);

  useEffect(() => {
    if (
      page === null &&
      notifyState.current.focused &&
      (selectedId !== current?.sessionId || (assistantVisible && !assistantCovered && !searchOpen))
    )
      markSeen(selectedId);
  }, [
    page,
    selectedId,
    markSeen,
    assistantVisible,
    assistantCovered,
    searchOpen,
    current?.sessionId,
  ]);

  /**
   * 通知设置的生效值：连上后台后取一次，设置页保存后再取（保存经 onConfigSaved）。
   * 读不到就按 Core 缺省（全开、阈值 60 秒）——宁可多提醒也不要静默不提醒。
   */
  const refreshNotifyPrefs = useCallback(async () => {
    const client = pool.get();
    if (client === undefined) return;
    try {
      notifyState.current.prefs = notifyPrefsFrom(await client.runtime.describeSettings());
    } catch {
      notifyState.current.prefs = NOTIFY_DEFAULTS;
    }
  }, [pool]);
  useEffect(() => {
    if (listed) void refreshNotifyPrefs();
  }, [refreshNotifyPrefs, listed]);

  /**
   * ADR-0054 §4：重新启用被停用的服务商或模型，然后回到会话（已打开的会话
   * 直接回到对话；未打开的仍留在卡片里由用户选模型）。
   * 双重停用（disabled === "model" + providerDisabled）时同时恢复两者，
   * 点一次即可用；单重停用只写对应的一项（读 Core 错误字段，不另判停用）。
   */
  const reenableModel = async (
    id: string,
    info: {
      disabled?: "provider" | "model" | undefined;
      disabledModel?: ModelRef | undefined;
      providerDisabled?: boolean | undefined;
    },
  ) => {
    const client = pool.get();
    if (client === undefined || info.disabledModel === undefined) return;
    const ref = info.disabledModel;
    try {
      if (info.disabled === "model") {
        await client.provider.setModelsEnabled(ref.provider, [ref.model], true);
        if (info.providerDisabled === true) {
          await client.provider.setProviderEnabled(ref.provider, true);
        }
      } else {
        await client.provider.setProviderEnabled(ref.provider, true);
      }
      conversations.acknowledgeReenabled(id);
      await refresh();
    } catch (error) {
      setStartupError({ message: errMessage(error) });
    }
  };

  const newSession = async (workspace?: string) => {
    setAssistantOpen(false);
    setAssistantHit(null);
    pendingSelection.current = null;
    const target = workspace ?? effectiveWorkspace;
    if (target === null) return;
    const request = ++navigationRequest.current;
    try {
      await conversations.newConversation(target);
      if (request !== navigationRequest.current) return;
      if (conversations.selectedId === null) {
        selectedIdRef.current = null;
        setSelectedId(null);
        setPanel(null);
      }
      await refresh();
    } catch (error) {
      setStartupError({ message: errMessage(error) });
    }
  };

  const tryPluginSkill = async (skillName: string) => {
    setPage(null);
    await newSession();
    setDraftPrefill((prev) => ({ text: `/${skillName} `, seq: (prev?.seq ?? 0) + 1 }));
  };

  // 「普通对话工作区」切换：prefs 记覆盖与新路径 → 刷新列表。
  // 单后台不随工作区切换重启（ADR-0051）；后台没在跑时 ensure 以新工作区为 cwd 启动。
  // 旧位置的会话 cwd 仍在 plainWorkspaces 里，继续归「对话」区。
  const changePlainWorkspace = useCallback(
    async (dir: string | null): Promise<string | undefined> => {
      const target = dir ?? defaultWorkspace;
      if (target === null || defaultWorkspace === null) return "默认工作区尚未就绪";
      const current = prefs.get();
      const known = current.plainWorkspaces;
      const remembered = [target, defaultWorkspace].filter(
        (path): path is string => !known.some((entry) => projectKey(entry) === projectKey(path)),
      );
      prefs.update({ plainWorkspace: dir === null ? undefined : target });
      prefs.update({ plainWorkspaces: [...known, ...remembered] });
      bumpPrefs();
      workspaceRef.current = target;
      try {
        const client = await pool.ensure();
        await client.runtime.setPlainWorkspace(target);
      } catch (error) {
        return errMessage(error);
      }
      await refresh();
      return undefined;
    },
    [pool, prefs, bumpPrefs, refresh, defaultWorkspace],
  );

  // 未发送的引用回复草稿（ADR-0116）：按会话保留，切换会话时不丢弃，发送后清空
  const [draftQuotesBySession, setDraftQuotesBySession] = useState<
    ReadonlyMap<string, readonly MessageQuote[]>
  >(() => new Map());
  const [quoteFocusNonce, setQuoteFocusNonce] = useState(0);
  const handleAddQuote = useCallback((sessionId: string, quote: MessageQuote) => {
    setDraftQuotesBySession((prev) => {
      const current = prev.get(sessionId) ?? [];
      const next = addDraftQuote(current, quote);
      if (next.length === current.length) return prev;
      return new Map(prev).set(sessionId, next);
    });
    setQuoteFocusNonce((n) => n + 1);
  }, []);
  const handleRemoveQuote = useCallback((sessionId: string, index: number) => {
    setDraftQuotesBySession((prev) => {
      const current = prev.get(sessionId);
      if (current === undefined) return prev;
      const next = removeDraftQuote(current, index);
      const copy = new Map(prev);
      if (next.length === 0) copy.delete(sessionId);
      else copy.set(sessionId, next);
      return copy;
    });
  }, []);

  // 发送消息：输入框在调用前已清空。缩略图由本地预览登记，不在这里等哈希。
  const submitInput = async (
    input: ComposerSubmit,
    mode?: "steer" | "queue",
    create?: CreateSessionChoice,
  ): Promise<ComposerSubmitResult> => {
    const activeSessionId = conversations.selectedId;
    const request = navigationRequest.current;
    const origin = conversations.selected;
    const opening = conversations.openingPreview;
    const order = draftSendOrder.current++;
    const sentQuotes =
      activeSessionId !== null && input.quotes !== undefined && input.quotes.length > 0
        ? input.quotes
        : undefined;
    if (activeSessionId !== null && sentQuotes !== undefined) {
      setDraftQuotesBySession((prev) => {
        if (!prev.has(activeSessionId)) return prev;
        const next = new Map(prev);
        next.delete(activeSessionId);
        return next;
      });
    }
    try {
      // ADR-0070：Turn 运行中 Enter 排队、Alt+Enter 插话；空闲时都是普通发送
      // 新会话 createSession 一返回就选中，侧栏随即出现（treeSessions 合入本地会话）
      await conversations.submitInput(input, mode ?? "steer", create, () => {
        selectedIdRef.current = conversations.selectedId;
        setSelectedId(conversations.selectedId);
      });
      selectedIdRef.current = conversations.selectedId;
      setSelectedId(conversations.selectedId);
      await refresh();
      return true;
    } catch (error) {
      if (
        opening !== undefined &&
        (prefs.get().hidden.some((path) => projectKey(path) === projectKey(opening.workspace)) ||
          sessionsRef.current.some(
            (item) => item.id === opening.id && item.archivedAt !== undefined,
          ))
      )
        return "rejected-draft";
      if (activeSessionId !== null && sentQuotes !== undefined) {
        setDraftQuotesBySession((prev) => {
          const existing = prev.get(activeSessionId);
          if (existing !== undefined && existing.length > 0) return prev;
          return new Map(prev).set(activeSessionId, sentQuotes);
        });
      }
      selectedIdRef.current = conversations.selectedId;
      setSelectedId(conversations.selectedId);
      const rejected = conversations.takeRejectedDraft(input);
      if (rejected !== undefined) {
        const key = projectKey(rejected.workspace);
        setDraftRestores((prev) =>
          new Map(prev).set(key, [
            ...(prev.get(key) ?? []),
            { ...rejected, order, workMode: rejected.workMode ?? null },
          ]),
        );
        return "rejected-draft";
      } else if (
        opening !== undefined &&
        (conversations.openErrors.has(opening.id) || request !== navigationRequest.current)
      ) {
        const message = error instanceof Error ? error.message : String(error);
        const prior = composerDrafts.current.get(opening.id);
        const text = [prior?.draft.text, input.draftText ?? input.text]
          .filter(Boolean)
          .join("\n\n");
        composerDrafts.current.set(opening.id, {
          workspace: opening.workspace,
          draft: {
            text,
            attachments: [...(prior?.draft.attachments ?? []), ...input.attachments],
            workMode:
              prior?.draft.workMode ??
              (input.draftText === undefined ? (input.workMode ?? null) : null),
          },
          error: message,
        });
        return "rejected-draft";
      } else if (
        activeSessionId !== null &&
        conversations.openErrors.has(activeSessionId) &&
        conversations.selectedId === activeSessionId
      ) {
        setSessionRestore({
          id: activeSessionId,
          text: input.draftText ?? input.text,
          attachments: input.attachments,
          ...(input.draftText === undefined && input.workMode !== undefined
            ? { workMode: input.workMode }
            : {}),
          error: error instanceof Error ? error.message : String(error),
        });
      } else if (
        origin !== undefined &&
        activeSessionId !== null &&
        request !== navigationRequest.current
      ) {
        const draft = composerDrafts.current.get(activeSessionId)?.draft;
        if (draft === undefined || (draft.text === "" && draft.attachments.length === 0)) {
          composerDrafts.current.set(activeSessionId, {
            workspace: origin.workspace,
            draft: {
              text: input.draftText ?? input.text,
              attachments: input.attachments,
              workMode: input.draftText === undefined ? (input.workMode ?? null) : null,
            },
          });
        }
      }
      throw error;
    }
  };

  const updatePending = async (
    id: string,
    patch: { mode?: "steer" | "queue"; text?: string },
  ): Promise<void> => {
    try {
      await conversations.updatePendingInput(id, patch);
    } finally {
      await refresh();
    }
  };

  const cancelPending = async (id: string): Promise<void> => {
    try {
      await conversations.cancelPendingInput(id);
    } finally {
      await refresh();
    }
  };

  const resumePending = async (): Promise<void> => {
    try {
      await conversations.resumePendingInputs();
    } finally {
      await refresh();
    }
  };

  // 重发/编辑重发（U-01）：rewind 走会话串行锁，发送后同步会话列表
  const resubmit = useCallback(
    async (
      targetSeq: number,
      text: string,
      mode: RewindMode,
      workMode?: WorkModeName,
      quotes?: MessageQuote[],
      attachments?: ComposerSubmit["attachments"],
    ): Promise<void> => {
      await conversations.resubmit(targetSeq, text, mode, workMode, quotes, attachments);
      selectedIdRef.current = conversations.selectedId;
      setSelectedId(conversations.selectedId);
      await refresh();
    },
    [conversations, refresh],
  );

  const runSlash = async (line: string): Promise<boolean> => {
    const parsed = parseSlash(line);
    if (parsed?.kind !== "command") return false;
    const active = conversations.selected;
    const request = navigationRequest.current;
    const assertCurrent = () => {
      if (request !== navigationRequest.current || active !== conversations.selected) {
        throw new Error("页面会话已切换或断开");
      }
    };
    if (active?.restoringDead === true) {
      throw new Error("会话所在的后台已退出，请先重启后台");
    }
    if (parsed.name === "/compact") {
      const { sessionId, done } = conversations.startCompact();
      const target = conversations.opened.get(sessionId);
      if (target !== undefined) {
        void target.session.recordInputHistory(line).catch(() => undefined);
      }
      void done.then(() => refresh()).catch(() => undefined);
      return true;
    }
    await active?.session.recordInputHistory(line);
    assertCurrent();
    if (parsed.name === "/review") {
      const client = await pool.ensure();
      assertCurrent();
      const target = line.trim().slice("/review".length).trim();
      const baseWorkspace =
        active?.workspace ??
        conversations.draftWorkspace ??
        effectiveWorkspace ??
        defaultWorkspace ??
        undefined;
      const result = await client.runtime.startReview({
        ...(active !== undefined ? { sessionId: active.session.id } : {}),
        ...(baseWorkspace !== undefined ? { cwd: baseWorkspace } : {}),
        ...(target !== "" ? { prompt: target } : {}),
      });
      assertCurrent();
      if (result.createdSession) {
        await refresh();
        assertCurrent();
        if (baseWorkspace !== undefined) {
          await selectSession(result.sessionId, baseWorkspace);
        }
      }
      await conversations.submitInput(
        { text: result.prompt, attachments: [] },
        "steer",
        undefined,
        undefined,
        result.sessionId,
      );
      return true;
    }
    if (active === undefined) throw new Error("请先打开会话");
    if (parsed.name === "/ensemble") {
      const action = parseWorkModeSlash(line);
      if (action?.kind !== "action") return false;
      if (active.view.ensemble === undefined) {
        setCommandOutput("用法：/ensemble 任务");
        return true;
      }
      if (action.action === "ensemble-board") {
        // ADR-0131 §6：/ensemble board 始终直达留言板页签
        panelRef.current?.openEnsemble({ board: true });
        return true;
      }
      await active.session.endEnsemble();
      return true;
    }
    if (parsed.name === "/goal" || parsed.name === "/plan") {
      // ADR-0076 §7：/goal 与 /plan 的无任务子命令
      const action = parseWorkModeSlash(line);
      if (action?.kind !== "action") return false;
      if (action.action === "goal-status") {
        setCommandOutput(goalStatusLines(active.view.goal, Date.now()).join("\n"));
        return true;
      }
      if (action.action === "goal-cancel") {
        await active.session.cancelGoal();
        return true;
      }
      if (action.action === "goal-stop" || action.action === "goal-resume") {
        if (active.view.goal === undefined) throw new Error("没有目标");
        if (action.action === "goal-stop") await active.session.stopGoal();
        else conversations.resumeGoal();
        return true;
      }
      if (active.view.plan === undefined) throw new Error("不在计划模式");
      if (action.action === "plan-cancel") await active.session.cancelPlan();
      else {
        if (conversationStatus(active) !== "idle") throw new Error("会话正忙，不能批准计划");
        conversations.approvePlan();
      }
      return true;
    }
    const servers = await active.session.mcpServers();
    setCommandOutput(
      servers.length === 0
        ? "本会话没有配置 MCP 服务器"
        : servers
            .map(
              (server) =>
                `${server.name}  ${server.state}${server.error === undefined ? "" : `：${server.error}`}`,
            )
            .join("\n"),
    );
    return true;
  };

  const treeSessions = useMemo(() => {
    const known = new Set(sessions.map((summary) => summary.id));
    const merged: SessionSummary[] = sessions.map((summary) => {
      const entry = conversations.opened.get(summary.id);
      return entry === undefined
        ? summary
        : {
            ...summary,
            locked: false,
            firstText: entry.view.title ?? summary.firstText ?? outgoingTitle(entry.outgoing),
          };
    });
    // 刚建好、列表还没刷新到的会话：用本地消息的首行先进侧栏。拒收撤掉本地消息后
    // 没有标题，不显示，侧栏不留空会话。
    const now = Date.now();
    const suiteCoordinatorIds = new Set(suites.map((suite) => suite.coordinatorSessionId));
    for (const [id, entry] of conversations.opened) {
      if (
        known.has(id) ||
        entry.dead === true ||
        entry.view.meta?.assistant ||
        assistantTimes.current.has(id)
      )
        continue;
      if (entry.view.suite !== undefined || suiteCoordinatorIds.has(id)) continue;
      const firstText = entry.view.title ?? outgoingTitle(entry.outgoing);
      if (firstText === undefined) continue;
      const cwd = entry.view.meta?.cwd ?? entry.workspace;
      merged.push({
        id,
        createdAt: new Date(now).toISOString(),
        cwd,
        workspaceRoot: entry.view.meta?.workspaceRoot ?? cwd,
        model: entry.view.config.model ?? { provider: "", model: "" },
        mtimeMs: now,
        lastUserMs: now,
        locked: false,
        firstText,
      });
    }
    return merged;
  }, [sessions, conversationVersion, suites]);
  const displayedSessions = listed ? treeSessions : (cachedSessions ?? treeSessions);
  /** 会话工具行与确认卡片的目标标题，与侧栏同源（ADR-0136 §7） */
  const sessionTitles = useMemo(() => {
    const titles = new Map(suites.map((suite) => [suite.coordinatorSessionId, suite.name]));
    for (const s of displayedSessions) titles.set(s.id, s.firstText ?? "未命名会话");
    return titles;
  }, [displayedSessions, suites]);
  const listedSessionRoutes = useRef({ suites, displayedSessions, selectSuite, selectSession });
  listedSessionRoutes.current = { suites, displayedSessions, selectSuite, selectSession };
  /** 按 id 打开列表里的会话：侧栏点选、来源图标与派发回报行共用（ADR-0136 §6、§7） */
  const openListedSession = useCallback((id: string) => {
    if (assistantIds.current.has(id)) {
      openAssistant({ sessionId: id, nonce: Date.now() });
      return;
    }
    const routes = listedSessionRoutes.current;
    const target = resolveOpenTarget(id, routes.suites, routes.displayedSessions);
    if (target?.kind === "suite") {
      void routes.selectSuite(target.suiteId);
    } else if (target !== undefined) {
      setPage(null);
      setSchedulesOpen(false);
      setSuitesOpen(false);
      setPagesOpen(false);
      void routes.selectSession(target.id, target.cwd);
    }
  }, []);
  const sessionStatuses = useMemo(
    () =>
      listed
        ? resolveSidebarStatuses(
            displayedSessions,
            Object.fromEntries(
              [...conversations.opened].map(([id, entry]) => [id, conversationStatus(entry)]),
            ),
          )
        : {},
    [displayedSessions, listed, conversationVersion, conversations],
  );
  const tree = useMemo(
    () =>
      buildSessionTree(displayedSessions, p, {
        plainWorkspace: effectiveWorkspace,
        plainWorkspaces: p.plainWorkspaces,
        chatsLimit,
        scheduledLimit,
        projectLimits,
        collapsed,
        statuses: sessionStatuses,
        marks: listed ? sessionMarks : {},
        sourceTitles: new Map(suites.map((suite) => [suite.coordinatorSessionId, suite.name])),
      }),
    // prefs 快照经 prefsVersion 驱动重算
    [
      displayedSessions,
      listed,
      prefsVersion,
      effectiveWorkspace,
      chatsLimit,
      scheduledLimit,
      projectLimits,
      collapsed,
      sessionStatuses,
      sessionMarks,
      suites,
    ],
  );
  // ── 助理派过活的会话与形象表情（ADR-0147 修订第 6–8 节）──
  const assistantOutcomes = useMemo(
    () =>
      reportOutcomes([
        ...history.parts.map((part) => part.view.entries),
        assistantEntry?.view.entries ?? [],
      ]),
    [history.parts, assistantEntry, conversationVersion],
  );
  const assistantNow = Date.now();
  const assistantMinute = Math.floor(assistantNow / 60_000);
  const assistantSource = useMemo<AssistantSessionSource>(
    () => ({
      sessions: treeSessions,
      statuses: sessionStatuses,
      marks: sessionMarks,
      outcomes: assistantOutcomes,
      now: Date.now(),
    }),
    [treeSessions, sessionStatuses, sessionMarks, assistantOutcomes, assistantMinute],
  );
  const dispatched = overview?.dispatched;
  const assistantWork = useMemo(
    () => assistantActivity(dispatched ?? [], assistantSource),
    [dispatched, assistantSource],
  );
  const assistantAttention = waiting || assistantWork.pending.length > 0;
  const assistantTimesNow = current ? assistantTimes.current.get(current.sessionId) : undefined;
  const assistantLastTime = [...(assistantTimesNow?.values() ?? [])].at(-1) ?? current?.createdAt;
  const mood = assistantMood({
    waiting: assistantAttention,
    running: assistantStatus === "running",
    activeAt: assistantLastTime === undefined ? undefined : Date.parse(assistantLastTime),
    now: assistantNow,
  });
  const assistantImage = useAssistantImage(
    pool.get()?.runtime,
    overview?.id,
    overview?.avatar?.image,
  );
  treeRef.current = listed ? tree : null;
  notifyState.current.sessions = treeSessions;
  const scheduleWorkspaces: ScheduleWorkspaceOption[] = [
    { path: null, label: "普通对话" },
    ...tree.projects.map((project) => ({ path: project.path, label: project.name })),
  ];
  const suiteWorkspaces: SuiteWorkspaceOption[] = [
    ...tree.projects.map((project) => ({ path: project.path, label: project.name })),
    ...(effectiveWorkspace !== null &&
    !tree.projects.some((project) => projectKey(project.path) === projectKey(effectiveWorkspace))
      ? [{ path: effectiveWorkspace, label: "普通对话" }]
      : []),
  ];
  const needsAttentionBySuite = useMemo(() => {
    const map = new Map<string, number>();
    for (const suite of suites) {
      const entry = conversations.opened.get(suite.coordinatorSessionId);
      const count =
        entry?.dead !== true ? (entry?.view.suite?.needsAttentionThreads.length ?? 0) : 0;
      if (count > 0) map.set(suite.id, count);
    }
    return map;
  }, [suites, conversations, conversationVersion]);
  const sidebarSuites: SidebarSuiteItem[] = useMemo(
    () =>
      suites.map((suite) => ({
        id: suite.id,
        name: suite.name,
        coordinatorSessionId: suite.coordinatorSessionId,
        needsAttentionCount: needsAttentionBySuite.get(suite.id) ?? 0,
      })),
    [suites, needsAttentionBySuite],
  );
  const suiteNeedsAttentionCount = useMemo(() => {
    let total = 0;
    for (const count of needsAttentionBySuite.values()) total += count;
    return total;
  }, [needsAttentionBySuite]);

  // 项目手动顺序：拿到会话列表后，旧数据（无 projectOrder）按升级前「最近活动」的显示顺序
  // 初始化一次（隐藏项目也排进去，恢复时回原位）；之后每次列表变化把新出现的项目键按显示
  // 顺序插到最前面并保存，此后它们固定在原位
  useEffect(() => {
    if (!listed) return;
    const current = prefs.get();
    if (current.projectOrder === undefined) {
      const legacy = buildSessionTree(
        treeSessions,
        { ...current, hidden: [], projectSort: "activity" },
        {
          plainWorkspace: effectiveWorkspace,
          plainWorkspaces: current.plainWorkspaces,
          expanded: new Set(),
          collapsed: new Set(),
        },
      );
      const patch = migrateLegacyProjectOrder(
        current,
        legacy.projects.map((project) => project.key),
      );
      if (patch !== null) {
        prefs.update(patch);
        bumpPrefs();
      }
      return;
    }
    if (tree.newProjectKeys.length > 0) {
      prefs.update({ projectOrder: [...tree.newProjectKeys, ...current.projectOrder] });
      bumpPrefs();
    }
  }, [listed, tree, treeSessions, effectiveWorkspace, prefs, bumpPrefs]);

  const pinnedIds = new Set(p.pinned);

  const active = conversations.selected;
  const cached = active === undefined ? conversations.openingPreview : undefined;
  const draftWorkspace = conversations.draftWorkspace ?? effectiveWorkspace;
  const draftKey = draftWorkspace === null ? null : projectKey(draftWorkspace);
  const draftRecovery: DraftRecovery | undefined =
    draftKey === null
      ? undefined
      : {
          saved: restoredDrafts.get(draftKey),
          waiting: draftRestores.get(draftKey),
          takeSaved: () => {
            setRestoredDrafts((prev) => {
              if (prev.get(draftKey) !== restoredDrafts.get(draftKey)) return prev;
              const next = new Map(prev);
              next.delete(draftKey);
              return next;
            });
          },
          takeWaiting: (drafts) => {
            setDraftRestores((prev) => {
              const pending = prev.get(draftKey);
              if (pending === undefined) return prev;
              const remaining = pending.filter((draft) => !drafts.includes(draft));
              const next = new Map(prev);
              if (remaining.length === 0) next.delete(draftKey);
              else next.set(draftKey, remaining);
              return next;
            });
          },
          save: (draft) => {
            setRestoredDrafts((prev) => new Map(prev).set(draftKey, draft));
          },
        };
  const displayedId = cached?.id ?? active?.session.id;
  const displayedView = cached?.displayView ?? active?.view;
  const displayedWorkspace = cached?.workspace ?? active?.workspace ?? "";
  const onQuote = useCallback(
    (quote: MessageQuote) => {
      if (displayedId !== undefined) handleAddQuote(displayedId, quote);
    },
    [displayedId, handleAddQuote],
  );
  const rewindFiles = useCallback((seq: number) => conversations.rewindFiles(seq), [conversations]);
  const loadChangeDiff = useMemo(
    () =>
      active === undefined
        ? undefined
        : (seq: number, path: string) => conversations.turnChangeDiff(active, seq, path),
    [active, conversations],
  );
  const pickImages = useCallback(() => host.pickImages(), [host]);
  const draftId = displayedView?.meta?.assistant
    ? "assistant:" + displayedView.meta.assistant.assistantId
    : displayedId;
  const composerDraft =
    draftId === undefined ? undefined : composerDrafts.current.get(draftId)?.draft;
  const currentDraftReset = composerDraftReset.current;
  const composerRevision =
    currentDraftReset !== null && currentDraftReset.id === displayedId
      ? currentDraftReset.revision
      : 0;
  const panelActive = active?.dead === true || active?.replaying === true ? undefined : active;
  const activeSession = active?.session;
  const loadLiveMcp = useMemo(
    () => (activeSession ? () => activeSession.mcpServers() : undefined),
    [activeSession],
  );
  const liveMcpRevision = JSON.stringify(active?.view.mcpServers);
  // 含刚建好、列表还没刷新到的会话（标题取本地消息首行）
  const selected = treeSessions.find((s) => s.id === selectedId);
  /** 当前选中会话的打开失败（占位区显示错误与「重试」，不退回上一个会话） */
  const selectedOpenError =
    selectedId === null ? undefined : conversations.openErrors.get(selectedId);
  const panelClient = pool.get();
  const panelResolveAppIcon = useMemo(
    () => (panelClient === undefined ? undefined : appIconResolver(panelClient.computer)),
    [panelClient],
  );
  const resolveSiteIcon = useMemo(
    () =>
      host.userBrowser === undefined ? undefined : siteIconResolver(host.userBrowser.siteIcon),
    [host.userBrowser],
  );
  const [panelShell, setPanelShell] = useState<{
    sessionId: string;
    kind: string | undefined;
  } | null>(null);
  const onShellKindChange = useCallback((sessionId: string, kind: string | undefined) => {
    setPanelShell((prev) =>
      prev !== null && prev.sessionId === sessionId && prev.kind === kind
        ? prev
        : { sessionId, kind },
    );
  }, []);
  const overlayOpen = page !== null || schedulesOpen || suitesOpen || pagesOpen || assistantCovered;
  const assistantPanelOpen = p.assistantPanelOpen === true && !!overview;
  const toggleAssistantPanel = (open: boolean, focus = false) => {
    setAssistantPanelFocus(focus);
    prefs.update({ assistantPanelOpen: open });
    bumpPrefs();
  };
  const sidePanel = useSidePanel({
    onToggleAssistantPanel: assistantVisible
      ? () => {
          if (overview) toggleAssistantPanel(!assistantPanelOpen);
        }
      : undefined,
    prefs,
    host,
    // 面板跟着会话走：首页和新建会话页没有面板（ADR-0060 修订 2026-10-18（二））
    sessionId: selectedId,
    active: panelActive?.session.id === selectedId ? panelActive : undefined,
    sessionCwd: selected?.cwd,
    cachedView: cached?.displayView,
    sessions: listed ? sessions : undefined,
    openIds: new Set(conversations.opened.keys()),
    loadDiff: (entry, seq, path) => conversations.turnChangeDiff(entry, seq, path),
    editors,
    settingsOpen: overlayOpen,
    plainKey: effectiveWorkspace === null ? null : projectKey(effectiveWorkspace),
    client: panelClient,
    ensureClient: () => pool.ensure(),
    onResidentForked: async (id, cwd) => {
      await selectSessionRef.current?.(id, cwd);
    },
    images,
    fileLinks,
    shellKind:
      active !== undefined && panelShell?.sessionId === active.session.id
        ? panelShell.kind
        : undefined,
    resolveAppIcon: panelResolveAppIcon,
    resolveSiteIcon,
    suites,
    suitesVersion,
    onUpdateSuite: async (input: UpdateSuiteInput) => {
      const client = await pool.ensure();
      const updated = await client.runtime.updateSuite(input);
      await refreshSuites(client);
      return updated;
    },
    openDirectory: (path) => host.revealItem(path),
    openLink: openReplyLink,
    providersVersion,
    onAppMessage,
  });
  panelRef.current = sidePanel;
  const assistantPanelShown = assistantVisible && assistantPanelOpen && !sidePanel.shown;
  const openAssistantPanel = overview
    ? () => {
        sidePanel.close();
        toggleAssistantPanel(true, true);
      }
    : undefined;
  const assistantFace = (large: boolean) => (
    <AssistantFace
      avatar={overview?.avatar}
      image={assistantImage}
      name={overview?.name ?? "助理"}
      mood={mood}
      large={large}
      onOpen={openAssistantPanel}
    />
  );
  // 有活着的 agent 标签的会话不随空闲关闭；标签都关了再按原规则关
  const agentSessions = sidePanel.agentSessions;
  useEffect(() => {
    conversations.setAgentSessions(agentSessions);
  }, [conversations, agentSessions]);
  // 会话由忙转闲时刷新一次列表（标题/时间可能更新）；切换本身由
  // selectSession 刷新一次，不在此重复（ADR-0051）
  const runningSessions = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const now = new Set(
      [...conversations.opened.values()]
        .filter(
          (entry) => entry.dead !== true && (entry.busy || conversationStatus(entry) !== "idle"),
        )
        .map((entry) => entry.session.id),
    );
    const finished = [...runningSessions.current].filter((id) => !now.has(id));
    runningSessions.current = now;
    if (finished.length > 0) void refresh();
  }, [conversationVersion, conversations, refresh]);

  // 服务商 / 设置页走常驻后台（全局配置；项目层查询由各页/控件自带 workspaceRoot）
  const pageClient = pool.get();
  // 打开的会话正在用的服务商：删除按钮预先置灰（真正的拦截仍以服务端 provider_in_use 为准）
  const providersInUse = new Set<string>();
  for (const entry of conversations.opened.values()) {
    const provider = entry.view.config.model?.provider;
    if (provider !== undefined) providersInUse.add(provider);
  }

  const toggleIn = (set: ReadonlySet<string>, key: string): Set<string> => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  };

  const dismissUpdateDialog = useCallback(() => {
    setUpdateNotice((cur) => {
      if (cur !== null) dismissedUpdateVersionRef.current = cur.version;
      return null;
    });
    setUpdateFlow(null);
  }, []);

  // 更新弹窗：Esc 等同「稍后」，下载期间不起作用；capture 阶段截断，避免同时关闭底下的设置页
  useEffect(() => {
    if (updateNotice === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (updateFlow?.stage === "working") return;
      dismissUpdateDialog();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [updateNotice, updateFlow?.stage, dismissUpdateDialog]);

  // 更新安装：有运行中的 Turn 先确认；下载/签名失败把原因留在弹窗里
  const doUpdateInstall = async () => {
    setUpdateFlow({ stage: "working", text: "正在下载并安装更新…" });
    try {
      const result = await updateSvc.install((downloaded, total) => {
        const mb = (n: number) => (n / 1048576).toFixed(0);
        setUpdateFlow((cur) =>
          cur?.stage === "working"
            ? {
                stage: "working",
                text: `正在下载并安装更新…已下载 ${mb(downloaded)}${
                  total !== undefined ? ` / ${mb(total)}` : ""
                } MB`,
              }
            : cur,
        );
      });
      if (result === "gone") {
        // 实际已无更新（比如手动装过新版）：清掉提示
        setUpdateFlow(null);
        setUpdateNotice(null);
      }
      // "installed"：随即重启；Windows 上进程在 downloadAndInstall 期间已被安装器退出
    } catch (error) {
      setUpdateFlow({ stage: "error", message: errMessage(error) });
    }
  };

  const beginUpdateInstall = () => {
    const running = activeConversationCount(conversations.opened.values());
    if (running > 0) {
      setUpdateFlow({ stage: "confirm", running });
    } else {
      void doUpdateInstall();
    }
  };

  if (phase.kind === "probing" && !sessionsVisible) {
    return <div className="center" />;
  }
  if (phase.kind === "probe-error") {
    return (
      <div className="center">
        <div className="nodecard">
          <h3>无法检测 Node.js</h3>
          <div className="lead">{phase.message}</div>
          <div className="acts">
            <Button variant="primary" onClick={reprobe}>
              重新检测
            </Button>
          </div>
        </div>
      </div>
    );
  }
  if (phase.kind === "node-help") {
    return (
      <NodeHelp
        probe={phase.probe}
        checking={phase.checking}
        onProbe={reprobe}
        openUrl={(url) => void host.openUrl(url)}
      />
    );
  }

  const plainKey = effectiveWorkspace === null ? null : projectKey(effectiveWorkspace);
  const archivePlainWorkspaces = [effectiveWorkspace, ...p.plainWorkspaces].filter(
    (path): path is string => path !== null,
  );
  const archivePlainKeys = new Set(archivePlainWorkspaces.map(projectKey));
  // 行状态之外的提前量：有排队/插话没发出、或忙着的会话，菜单里先禁用归档
  const archiveBlocked = new Set(
    [...conversations.opened]
      .filter(([, entry]) => entry.busy || entry.pendingInputs.items.length > 0)
      .map(([id]) => id),
  );

  /** 归档（ADR-0080）：不确认；移除置顶；归档当前会话时按树里的顺序切走 */
  function discardComposerDrafts(matches: (id: string, workspace: string) => boolean) {
    for (const [id, { workspace }] of composerDrafts.current) {
      if (!id.startsWith("assistant:") && matches(id, workspace)) composerDrafts.current.delete(id);
    }
    const entry = conversations.selected;
    if (
      entry !== undefined &&
      !entry.view.meta?.assistant &&
      matches(entry.session.id, entry.workspace)
    ) {
      composerDraftReset.current = {
        id: entry.session.id,
        revision: (composerDraftReset.current?.revision ?? 0) + 1,
      };
    }
  }

  const archiveSession = async (id: string): Promise<void> => {
    const client = pool.get();
    if (!listed || client === undefined) return;
    const summary = sessionsRef.current.find((session) => session.id === id);
    const wasSelected = selectedIdRef.current === id;
    const next =
      wasSelected && summary !== undefined
        ? nextSidebarSession(
            treeRef.current ?? tree,
            sessionsRef.current,
            id,
            summary.cwd,
            archivePlainKeys,
          )
        : undefined;
    try {
      await conversations.archive(id, () => client.runtime.archiveSession(id));
      discardComposerDrafts((draftId) => draftId === id);
    } catch {
      return;
    }
    const current = prefs.get();
    if (current.pinned.includes(id)) {
      prefs.update({ pinned: current.pinned.filter((entry) => entry !== id) });
      bumpPrefs();
    }
    await refresh();
    if (!wasSelected || selectedIdRef.current !== id) return;
    const target = next ?? undefined;
    if (target !== undefined) {
      await selectSession(target.id, target.cwd);
      return;
    }
    await newSession(effectiveWorkspace ?? summary?.cwd ?? defaultWorkspace ?? undefined);
  };

  /** 恢复（ADR-0080）：取消项目 hidden，且不置顶；留在归档页 */
  const restoreSession = async (id: string): Promise<void> => {
    const client = pool.get();
    if (!listed || client === undefined) return;
    try {
      await conversations.afterClosing(id, () => client.runtime.unarchiveSession(id));
    } catch {
      return;
    }
    const summary = sessions.find((session) => session.id === id);
    const current = prefs.get();
    const key = summary === undefined ? undefined : projectKey(summary.cwd);
    const unhide =
      key !== undefined && summary?.schedule === undefined && !archivePlainKeys.has(key);
    prefs.update({
      hidden: unhide ? current.hidden.filter((path) => projectKey(path) !== key) : current.hidden,
      pinned: current.pinned.filter((entry) => entry !== id),
    });
    bumpPrefs();
    await refresh();
  };

  /** 点归档页标题：离开设置并打开；打开归档会话本身不取消归档 */
  const openArchivedSession = (id: string): void => {
    const summary = sessions.find((session) => session.id === id);
    if (summary === undefined) return;
    setPage(null);
    setSchedulesOpen(false);
    setSuitesOpen(false);
    setPagesOpen(false);
    void selectSession(summary.id, summary.cwd);
  };

  /** Artifacts 的「对话」入口：切到对应会话并在面板打开同一作品。 */
  const openLibraryPage = (item: PageLibraryItem): void => {
    const summary = sessions.find((session) => session.id === item.sessionId);
    setPage(null);
    setSchedulesOpen(false);
    setSuitesOpen(false);
    setPagesOpen(false);
    if (item.kind === "artifact") {
      panelRef.current?.openArtifact(item.ref, {
        title: item.title,
        type: item.artifact?.type ?? "artifact",
        sessionId: item.sessionId,
      });
    } else {
      panelRef.current?.openPage(item.page, undefined, item.sessionId);
    }
    if (assistantIds.current.has(item.sessionId))
      openAssistant({ sessionId: item.sessionId, nonce: Date.now() });
    else void selectSession(item.sessionId, summary?.cwd ?? effectiveWorkspace ?? "");
  };

  openArtifactEventRef.current = (event) => {
    if (event.kind === "open") {
      if (event.ticket.allowedOrigins.length > 0) {
        panelRef.current?.updateArtifactOrigins(event.ticket.allowedOrigins);
      }
      panelRef.current?.openArtifact(event.ticket.url, {
        title: event.ticket.title,
        type: event.ticket.type,
        sessionId: event.sessionId ?? undefined,
      });
      setPagesVersion((v) => v + 1);
      return;
    }
    if (event.kind === "origins") {
      panelRef.current?.updateArtifactOrigins(event.allowedOrigins);
      return;
    }
    if (event.kind === "artifact_changed") {
      setPagesVersion((v) => v + 1);
      if (event.change === "removed") {
        panelRef.current?.closeArtifactByUrl(event.url);
      } else {
        panelRef.current?.updateArtifactMetaByUrl(event.url, {
          title: event.title,
          artifactType: event.artifactType,
        });
      }
      return;
    }
    if (event.kind === "shell") {
      const shellEv = event.event;
      if (shellEv.type === "ready") {
        panelRef.current?.updateArtifactMetaByUrl(event.artifactUrl, {
          title: shellEv.title,
          artifactType: shellEv.artifactType,
        });
      } else if (shellEv.type === "open_session" && shellEv.sessionId !== null) {
        const sid = shellEv.sessionId;
        const target = sessions.find((s) => s.id === sid);
        setPage(null);
        setSchedulesOpen(false);
        setSuitesOpen(false);
        setPagesOpen(false);
        if (assistantIds.current.has(sid)) openAssistant({ sessionId: sid, nonce: Date.now() });
        else void selectSession(sid, target?.cwd ?? effectiveWorkspace ?? "");
      } else if (shellEv.type === "open_external") {
        void host.openUrl(shellEv.url).catch(() => undefined);
      } else if (shellEv.type === "close") {
        panelRef.current?.closeArtifactByUrl(event.artifactUrl);
      }
      return;
    }
    const sender =
      event.fromKind === "collaborator" && event.fromName !== undefined && event.fromName !== ""
        ? event.fromName
        : event.fromKind;
    setCommandOutput(`Open Artifact 通知（${sender} · ${event.title}）：${event.summary}`);
  };
  const pinnedPageOriginKeys = new Set(p.pinnedPages ?? []);

  const projects = tree.projects.map((project) => ({
    key: project.key,
    path: project.path,
    name: project.name,
  }));
  // 「后台日志」页的选择器（ADR-0051）：单后台与两个独立的外壳内存缓冲
  const currentBackend = pool.current();
  const logTargets: BackendLogTarget[] = [
    ...(backendExit !== null
      ? [
          {
            backendId: EXIT_LOG_ID,
            label: "后台",
            detail: abbreviateHome(backendExit.workspace, home),
          },
        ]
      : []),
    ...(currentBackend !== undefined
      ? [
          {
            backendId: currentBackend.backendId,
            label: "后台",
            detail: abbreviateHome(currentBackend.workspace, home),
          },
        ]
      : []),
    {
      backendId: SHELL_LOG_ID,
      label: "外壳",
      detail: "更新检查等",
    },
    {
      backendId: KEY_DIAG_ID,
      label: "按键诊断",
    },
  ];

  return (
    <ImageViewerProvider>
      <CompactionFeedbackContext.Provider value={conversations.compaction}>
        <div
          className={`body${page !== null ? " settings-mode" : ""}${sidePanel.bodyClass}`}
          ref={sidePanel.bodyRef}
        >
          <Sidebar
            tree={tree}
            pinnedIds={pinnedIds}
            selectedId={assistantVisible ? null : selectedId}
            assistantOpen={assistantVisible}
            assistantPending={assistantAttention}
            onOpenAssistant={() => {
              openAssistant();
            }}
            collapsed={collapsed}
            enabledScheduleCount={enabledScheduleCount}
            schedulesOpen={schedulesOpen}
            suites={sidebarSuites}
            suiteNeedsAttentionCount={suiteNeedsAttentionCount}
            suitesOpen={suitesOpen}
            pagesOpen={pagesOpen}
            onSearch={() => {
              setSearchOpen(true);
            }}
            onOpenSchedules={() => {
              setPage(null);
              setSuitesOpen(false);
              setPagesOpen(false);
              setSchedulesOpen(true);
            }}
            onOpenSuites={() => {
              setPage(null);
              setSchedulesOpen(false);
              setPagesOpen(false);
              setSuitesOpen(true);
            }}
            onOpenPages={() => {
              setPage(null);
              setSchedulesOpen(false);
              setSuitesOpen(false);
              setPagesOpen(true);
            }}
            onSelectSuite={(id) => {
              void selectSuite(id);
            }}
            onExpandScheduled={() => {
              setScheduledLimit((n) => n + EXPAND_STEP);
            }}
            onCollapseScheduled={() => {
              setScheduledLimit(DEFAULT_LIMIT);
            }}
            onSelectSession={openListedSession}
            onToggleCollapse={(key) => {
              const next = toggleIn(collapsed, key);
              setCollapsed(next);
              // 只保存点击的项目，避免把搜索临时展开的其他项目也写回去。
              const saved = new Set(prefs.get().collapsedProjects);
              if (next.has(key)) saved.add(key);
              else saved.delete(key);
              prefs.update({ collapsedProjects: [...saved] });
            }}
            onExpandProject={(key) => {
              setProjectLimits((map) => {
                const next = new Map(map);
                next.set(key, (next.get(key) ?? DEFAULT_LIMIT) + EXPAND_STEP);
                return next;
              });
            }}
            onCollapseProject={(key) => {
              setProjectLimits((map) => {
                const next = new Map(map);
                next.delete(key);
                return next;
              });
            }}
            onExpandChats={() => {
              setChatsLimit((n) => n + EXPAND_STEP);
            }}
            onCollapseChats={() => {
              setChatsLimit(DEFAULT_LIMIT);
            }}
            projectSort={p.projectSort}
            hiddenProjects={p.hidden.map((path) => ({ path, name: projectName(path) }))}
            onSetSort={(sort) => {
              prefs.update({ projectSort: sort });
              bumpPrefs();
            }}
            onMoveProject={(key, toIndex) => {
              const cur = prefs.get();
              const visible = tree.projects.map((project) => project.key);
              prefs.update({
                projectOrder: moveProjectKey(cur.projectOrder ?? [], visible, key, toIndex),
              });
              bumpPrefs();
            }}
            onPin={(id) => {
              const cur = prefs.get();
              prefs.update({ pinned: cur.pinned.includes(id) ? cur.pinned : [id, ...cur.pinned] });
              bumpPrefs();
            }}
            onUnpin={(id) => {
              const cur = prefs.get();
              prefs.update({ pinned: cur.pinned.filter((x) => x !== id) });
              bumpPrefs();
            }}
            onRename={async (id, title) => {
              const client = pool.get();
              if (!client) throw new Error("后台尚未连接");
              await conversations.afterClosing(id, () => client.runtime.renameSession(id, title));
              await refresh();
            }}
            onArchive={(id) => archiveSession(id)}
            archiveBlocked={archiveBlocked}
            onHideProject={(path) => {
              const cur = prefs.get();
              const key = projectKey(path);
              conversations.pruneHistory((_id, workspace) => projectKey(workspace) !== key);
              discardComposerDrafts((_id, workspace) => projectKey(workspace) === key);
              prefs.update({
                hidden: cur.hidden.some((h) => projectKey(h) === key)
                  ? cur.hidden
                  : [...cur.hidden, path],
              });
              bumpPrefs();
            }}
            onRestoreProject={(path) => {
              const cur = prefs.get();
              const key = projectKey(path);
              prefs.update({ hidden: cur.hidden.filter((h) => projectKey(h) !== key) });
              bumpPrefs();
            }}
            onOpenProject={() => void openProject()}
            onNewSession={(workspace) => {
              setPage(null);
              setSchedulesOpen(false);
              setSuitesOpen(false);
              setPagesOpen(false);
              void newSession(workspace);
            }}
            page={page}
            onOpenPage={(target) => {
              setSchedulesOpen(false);
              setSuitesOpen(false);
              setPagesOpen(false);
              setPage(target);
            }}
            onLeaveSettings={() => {
              setPage(null);
            }}
          />
          {page === null && <SidebarSplitter prefs={prefs} />}
          <div className={`main${sidePanel.mainClass}`} hidden={sidePanel.maximized}>
            {sidePanel.mainOverlays}
            {(backendExit !== null || startupError !== null) && (
              <div className="banner">
                {backendExit !== null && (
                  <div className="crash">
                    <div className="t">
                      后台已退出（退出码 {backendExit.code ?? "未知"}）
                      <span className="acts">
                        <Button
                          onClick={() => {
                            setPage("logs");
                          }}
                        >
                          查看日志
                        </Button>
                        <Button
                          variant="primary"
                          disabled={backendExit.restarting === true}
                          onMouseDown={(event) => {
                            if (
                              document.activeElement?.matches(
                                ".mainpane .composer.session textarea",
                              )
                            ) {
                              event.preventDefault();
                            }
                          }}
                          onClick={() => void restartBackend()}
                        >
                          {backendExit.restarting === true ? "重启中…" : "重启后台"}
                        </Button>
                      </span>
                    </div>
                    {backendExit.stderr.length > 0 && (
                      <>
                        <pre>
                          {(backendExit.expanded === true
                            ? backendExit.stderr
                            : backendExit.stderr.slice(-CRASH_STDERR_PREVIEW)
                          ).join("\n")}
                        </pre>
                        {backendExit.stderr.length > CRASH_STDERR_PREVIEW && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="logmore"
                            onClick={() => {
                              setBackendExit((cur) =>
                                cur === null ? cur : { ...cur, expanded: cur.expanded !== true },
                              );
                            }}
                          >
                            {backendExit.expanded === true
                              ? "收起"
                              : `展开全部（${backendExit.stderr.length} 行）`}
                          </Button>
                        )}
                      </>
                    )}
                    {backendExit.restartError !== undefined && (
                      <div className="fail">重启失败：{backendExit.restartError}</div>
                    )}
                    {backendExit.sessionErrors?.map(({ id, message, code }) => (
                      <div className="fail" key={id}>
                        会话「
                        {conversations.opened.get(id)?.view.title ??
                          sessions.find((s) => s.id === id)?.firstText ??
                          id}
                        」
                        {code === "invalid_model"
                          ? "用的模型已不可用，点开它选一个模型继续"
                          : `恢复失败：${message}`}
                      </div>
                    ))}
                  </div>
                )}
                {startupError !== null && (
                  <div className="crash">
                    <div className="t">
                      {startupError.message}
                      <Button onClick={() => void boot()}>重试</Button>
                    </div>
                  </div>
                )}
              </div>
            )}
            {assistantCovered && (
              <div className="settings-over">
                <PaneErrorBoundary key="assistant">
                  {!assistantPanelShown && assistantFace(false)}
                  <div className="center assistant-status">
                    {!overview && assistantFailure?.noModel ? (
                      <div className="nodecard">
                        <div className="lead">当前配置里没有可用的模型，请先配置服务商。</div>
                        <div className="acts">
                          <Button
                            onClick={() => {
                              setPage("providers");
                            }}
                          >
                            去配置服务商
                          </Button>
                        </div>
                      </div>
                    ) : assistantProblem !== undefined ? (
                      <div className="nodecard">
                        <div className="errt">
                          {assistant.scheduler?.reason === "locked"
                            ? "另一个 Nocturne 正在调度，这个窗口不会触发。"
                            : assistantProblem}
                        </div>
                        <Button
                          onClick={() => {
                            if (assistantFailure) void createAssistant();
                            else assistant.retryOpen();
                          }}
                        >
                          重试
                        </Button>
                      </div>
                    ) : (
                      <div className="opening" role="status">
                        <span className="spin" aria-hidden="true" />
                        正在打开…
                      </div>
                    )}
                  </div>
                </PaneErrorBoundary>
              </div>
            )}
            {schedulesOpen && page === null && (
              <div className="settings-over">
                <PaneErrorBoundary key="schedules">
                  <SchedulePage
                    api={pageClient?.runtime}
                    revision={scheduleRevision}
                    workspaces={scheduleWorkspaces}
                    target={scheduleTarget}
                    onOpenSession={async (sessionId) => {
                      const summary =
                        sessions.find((item) => item.id === sessionId) ??
                        (await refresh()).find((item) => item.id === sessionId);
                      if (summary === undefined) return false;
                      setSchedulesOpen(false);
                      await selectSession(summary.id, summary.cwd);
                      return true;
                    }}
                    onChanged={() => {
                      void refresh();
                    }}
                  />
                </PaneErrorBoundary>
              </div>
            )}
            {suitesOpen && page === null && (
              <div className="settings-over">
                <PaneErrorBoundary key="suites">
                  <SuitesPage
                    client={pageClient}
                    workspaces={suiteWorkspaces}
                    version={suitesVersion}
                    needsAttentionBySuite={needsAttentionBySuite}
                    onOpenSuite={(id) => {
                      void selectSuite(id);
                    }}
                    onChanged={() => {
                      void refreshSuites();
                    }}
                  />
                </PaneErrorBoundary>
              </div>
            )}
            {pagesOpen && page === null && (
              <div className="settings-over">
                <PaneErrorBoundary key="pages">
                  <PageLibraryPage
                    api={pageClient?.runtime}
                    projectKey={pageLibraryProjectKey}
                    onSelectProject={setPageLibraryProjectKey}
                    version={pagesVersion}
                    pinnedOriginKeys={pinnedPageOriginKeys}
                    onPin={(originKey) => {
                      const cur = prefs.get().pinnedPages ?? [];
                      prefs.update({
                        pinnedPages: cur.includes(originKey) ? cur : [originKey, ...cur],
                      });
                      bumpPrefs();
                    }}
                    onUnpin={(originKey) => {
                      const next = (prefs.get().pinnedPages ?? []).filter((k) => k !== originKey);
                      prefs.update({
                        pinnedPages: next.length > 0 ? next : undefined,
                      });
                      bumpPrefs();
                    }}
                    onOpenPage={openLibraryPage}
                    artifactHost={host.artifactViews}
                    artifactApi={sidePanel.artifactApi}
                    openExternal={(url) => host.openUrl(url)}
                    latestOrigins={sidePanel.artifactOrigins}
                    originsVersion={sidePanel.artifactOriginsVersion}
                  />
                </PaneErrorBoundary>
              </div>
            )}
            <SettingsDeck page={page} client={pageClient} version={providersVersion}>
              {(settingsPage, settingsVersion) => (
                <div
                  className="settings-over"
                  ref={page === settingsPage ? settingsRef : undefined}
                >
                  {settingsPage === "providers" ? (
                    <PaneErrorBoundary key="providers">
                      <ProvidersPage
                        client={pageClient}
                        currentProvider={active?.view.config.model?.provider}
                        currentModel={active?.view.config.model?.model}
                        inUse={providersInUse}
                        openUrl={(url) => void host.openUrl(url)}
                        providersVersion={settingsVersion}
                      />
                    </PaneErrorBoundary>
                  ) : settingsPage === "mcp" ? (
                    <PaneErrorBoundary key="mcp">
                      <McpPage
                        openUrl={(url) => host.openUrl(url)}
                        client={pageClient}
                        workspaceRoot={effectiveWorkspace ?? undefined}
                        version={settingsVersion}
                        onChanged={() => {
                          void refresh();
                        }}
                        loadLive={loadLiveMcp}
                        liveRevision={liveMcpRevision}
                        onOpenPlugin={(id) => {
                          setPluginJump((prev) => ({ id, seq: (prev?.seq ?? 0) + 1 }));
                          setPage("plugins");
                        }}
                      />
                    </PaneErrorBoundary>
                  ) : settingsPage === "plugins" ? (
                    <PaneErrorBoundary key="plugins">
                      <PluginsPage
                        openUrl={(url) => host.openUrl(url)}
                        client={pageClient}
                        workspaceRoot={effectiveWorkspace ?? undefined}
                        version={settingsVersion}
                        openPlugin={pluginJump}
                        loadLive={loadLiveMcp}
                        liveRevision={liveMcpRevision}
                        pickFolder={
                          typeof host.pickFolder === "function"
                            ? () => host.pickFolder()
                            : undefined
                        }
                        onTrySkill={(skillName) => {
                          void tryPluginSkill(skillName);
                        }}
                        openDirectory={(path) =>
                          host.invoke("open_skill_directory", {
                            path,
                            create: false,
                          }) as Promise<void>
                        }
                      />
                    </PaneErrorBoundary>
                  ) : settingsPage === "hooks" ? (
                    <PaneErrorBoundary key="hooks">
                      <HooksPage
                        client={pageClient}
                        workspaceRoot={
                          active?.view.meta?.workspaceRoot ?? effectiveWorkspace ?? undefined
                        }
                        version={settingsVersion}
                        onOpenPlugin={(id) => {
                          setPluginJump((prev) => ({ id, seq: (prev?.seq ?? 0) + 1 }));
                          setPage("plugins");
                        }}
                      />
                    </PaneErrorBoundary>
                  ) : settingsPage === "grants" ? (
                    <PaneErrorBoundary key="grants">
                      <GrantsPage
                        client={pageClient}
                        plainWorkspace={effectiveWorkspace ?? undefined}
                        version={settingsVersion}
                      />
                    </PaneErrorBoundary>
                  ) : settingsPage === "agents" ? (
                    <PaneErrorBoundary key="agents">
                      <SubagentProfilesPage
                        client={pageClient}
                        workspaceRoot={
                          active?.view.meta?.workspaceRoot ?? effectiveWorkspace ?? undefined
                        }
                        version={settingsVersion}
                      />
                    </PaneErrorBoundary>
                  ) : settingsPage === "externalAgents" ? (
                    <PaneErrorBoundary key="externalAgents">
                      <ExternalAgentsPage
                        client={pageClient}
                        workspaceRoot={
                          active?.view.meta?.workspaceRoot ?? effectiveWorkspace ?? undefined
                        }
                        version={settingsVersion}
                        openUrl={(url) => void host.openUrl(url)}
                      />
                    </PaneErrorBoundary>
                  ) : settingsPage === "browser" ? (
                    <PaneErrorBoundary key="browser">
                      <BrowserSettingsPage
                        prefs={prefs}
                        agentBrowser={host.agentBrowser}
                        userBrowser={host.userBrowser}
                        sites={pageClient?.sites}
                        browsingData={browsingData}
                        relaunch={requestRestart}
                        version={settingsVersion}
                      />
                    </PaneErrorBoundary>
                  ) : settingsPage === "computer" ? (
                    <PaneErrorBoundary key="computer">
                      <ComputerSettingsPage
                        computer={pageClient?.computer}
                        prefs={prefs}
                        version={settingsVersion}
                        pickExecutable={host.pickExecutable}
                        hotkeyBound={computerHotkeyBound}
                      />
                    </PaneErrorBoundary>
                  ) : settingsPage === "remote" ? (
                    <PaneErrorBoundary key="remote">
                      <RemotePage client={pageClient} />
                    </PaneErrorBoundary>
                  ) : settingsPage === "artifactSites" ? (
                    <PaneErrorBoundary key="artifactSites">
                      <ArtifactSitesSettings
                        client={host.artifactViews ? pageClient?.runtime : undefined}
                        active={page === settingsPage}
                        clearSiteCookies={host.artifactViews?.clearSiteCookies}
                      />
                    </PaneErrorBoundary>
                  ) : settingsPage === "memory" ? (
                    <PaneErrorBoundary key="memory">
                      <MemoryPage
                        client={pageClient}
                        workspaceRoot={effectiveWorkspace ?? undefined}
                        version={settingsVersion}
                        openDirectory={(path) =>
                          host.invoke("open_skill_directory", {
                            path,
                            create: false,
                          }) as Promise<void>
                        }
                        openUrl={openReplyLink}
                      />
                    </PaneErrorBoundary>
                  ) : settingsPage === "skills" ? (
                    <PaneErrorBoundary key="skills">
                      <SkillsPage
                        client={pageClient}
                        workspaceRoot={
                          active?.view.meta?.workspaceRoot ??
                          conversations.draftWorkspace ??
                          effectiveWorkspace ??
                          undefined
                        }
                        version={settingsVersion}
                        openDirectory={(path, create) =>
                          host.invoke("open_skill_directory", {
                            path,
                            create: create ?? false,
                          }) as Promise<void>
                        }
                        openUrl={host.openUrl}
                        pickFolder={() => host.pickFolder()}
                      />
                    </PaneErrorBoundary>
                  ) : settingsPage === "archive" ? (
                    <PaneErrorBoundary key="archive">
                      <ArchivePage
                        sessions={treeSessions}
                        plainWorkspaces={archivePlainWorkspaces}
                        onOpen={openArchivedSession}
                        onRestore={(id) => {
                          void restoreSession(id);
                        }}
                      />
                    </PaneErrorBoundary>
                  ) : settingsPage === "import" ? (
                    <PaneErrorBoundary key="import">
                      {pageClient && (
                        <ImportPage
                          runtime={pageClient.runtime}
                          active={page === settingsPage}
                          onOpen={openArchivedSession}
                          onImported={async (cwd) => {
                            addProject(cwd);
                            await refresh();
                          }}
                        />
                      )}
                    </PaneErrorBoundary>
                  ) : settingsPage === "usage" ? (
                    <PaneErrorBoundary key="usage">
                      <UsagePage client={pageClient} version={settingsVersion} />
                    </PaneErrorBoundary>
                  ) : settingsPage === "logs" ? (
                    <PaneErrorBoundary key="logs">
                      <BackendLogsPage
                        backends={logTargets}
                        version={settingsVersion}
                        fetchStderr={(backendId) =>
                          backendId === EXIT_LOG_ID
                            ? Promise.resolve(backendExit?.stderr ?? [])
                            : backendId === KEY_DIAG_ID
                              ? (host.invoke("key_diag_log") as Promise<string[]>)
                              : backendId === SHELL_LOG_ID
                                ? (host.invoke("shell_log") as Promise<string[]>)
                                : (host.invoke("backend_stderr", { backendId }) as Promise<
                                    string[]
                                  >)
                        }
                      />
                    </PaneErrorBoundary>
                  ) : (
                    <PaneErrorBoundary key="settings">
                      <SettingsPage
                        section={settingsPage}
                        client={pageClient}
                        theme={p.theme ?? "system"}
                        fileOpener={p.fileOpener ?? "panel"}
                        editors={editors}
                        onFileOpenerChange={(opener) => {
                          prefs.update({ fileOpener: opener === "panel" ? undefined : opener });
                          bumpPrefs();
                          return prefs.persistent;
                        }}
                        workspace={effectiveWorkspace}
                        defaultWorkspace={defaultWorkspace}
                        workspaceOverridden={p.plainWorkspace !== undefined}
                        downloads={browserDownloads}
                        prefs={prefs}
                        update={{
                          version: appVersion,
                          autoUpdate: p.autoUpdate !== false,
                          onAutoUpdateChange: (enabled) => {
                            // 默认开：开启时清掉显式值，关闭才写 false
                            prefs.update({ autoUpdate: enabled ? undefined : false });
                            bumpPrefs();
                            return prefs.persistent;
                          },
                          onCheck: async () => {
                            const result = await updateSvc.manualCheck();
                            if (result.kind === "update") {
                              dismissedUpdateVersionRef.current = null;
                              setUpdateFlow(null);
                              setUpdateNotice(result.notice);
                            }
                            return result;
                          },
                        }}
                        onThemeChange={(theme) => {
                          prefs.update({ theme: theme === "system" ? undefined : theme });
                          runThemeTransition(() => {
                            flushSync(() => {
                              bumpPrefs();
                            });
                          });
                          return prefs.persistent;
                        }}
                        onWorkspaceChange={changePlainWorkspace}
                        pickFolder={() => host.pickFolder()}
                        providersVersion={settingsVersion}
                        onConfigSaved={() => {
                          setProvidersVersion((version) => version + 1);
                          void refresh();
                          // 通知开关就写在这份设置里：保存后立刻按新值判定（ADR-0056）
                          void refreshNotifyPrefs();
                        }}
                        onOpenSubagents={() => {
                          setPage("agents");
                        }}
                        onOpenModels={() => {
                          setPage("models");
                        }}
                        onOpenDirectory={(dirPath) => host.openPath(dirPath)}
                        onOpenSession={(sessionId, projectPath) => {
                          setPage(null);
                          void selectSession(sessionId, projectPath);
                        }}
                        appearance={{
                          uiFont: p.uiFont,
                          codeFont: p.codeFont,
                          fontSize: p.fontSize ?? FONT_SIZE_DEFAULT,
                          themePreset: p.themePreset ?? "workbench",
                          customThemes,
                          onPresetChange: (id: string) => {
                            const activeCustom = PRESETS.some((preset) => preset.id === id)
                              ? undefined
                              : (customThemes.find((entry) => entry.id === id) ??
                                (p.customTheme?.id === id ? p.customTheme : undefined));
                            prefs.update({ themePreset: id, customTheme: activeCustom });
                            runThemeTransition(() => {
                              flushSync(() => {
                                bumpPrefs();
                              });
                            });
                            void pageClient?.runtime
                              .updateSettings({ "appearance.themePreset": id })
                              .catch((error: unknown) => {
                                console.error("主题保存失败", error);
                              });
                          },
                          onCustomThemesChange: (nextThemes, selectedPreset) => {
                            const nextId = selectedPreset ?? "workbench";
                            const activeCustom = PRESETS.some((preset) => preset.id === nextId)
                              ? undefined
                              : nextThemes.find((entry) => entry.id === nextId);
                            setCustomThemes(nextThemes);
                            prefs.update({
                              themePreset: selectedPreset === null ? undefined : nextId,
                              customTheme: activeCustom,
                            });
                            bumpPrefs();
                          },
                          contentWidth: p.contentWidth,
                          onContentWidthChange: (width) => {
                            prefs.update({
                              contentWidth: width === "standard" ? undefined : width,
                            });
                            bumpPrefs();
                          },
                          reduceMotion: p.reduceMotion,
                          onReduceMotionChange: (reduce) => {
                            prefs.update({ reduceMotion: reduce ? true : undefined });
                            bumpPrefs();
                          },
                          listFonts: host.listFonts,
                          onChange: (patch) => {
                            prefs.update(patch);
                            bumpPrefs();
                            return prefs.persistent;
                          },
                        }}
                        notifications={{
                          sendTest: (sound) =>
                            host.notify({
                              sessionId: "test",
                              title: "Nocturne",
                              body: "这是一条测试通知",
                              sound,
                            }),
                        }}
                      />
                    </PaneErrorBoundary>
                  )}
                </div>
              )}
            </SettingsDeck>
            <div
              className="mainpane"
              inert={overlayOpen}
              aria-hidden={overlayOpen ? true : undefined}
            >
              {displayedId !== undefined &&
              displayedView !== undefined &&
              (!displayedView.meta?.assistant || displayedId === current?.sessionId) &&
              selectedOpenError === undefined ? (
                <PaneErrorBoundary key={displayedId}>
                  <SessionPane
                    assistant={
                      overview && displayedId === current?.sessionId
                        ? {
                            overview,
                            history: {
                              ...history,
                              current,
                              times: assistantTimes.current.get(displayedId),
                            },
                            busy: assistantBusy,
                            face: assistantPanelShown ? undefined : assistantFace,
                            sessionRow: (id: string) => assistantSessionRow(id, assistantSource),
                          }
                        : undefined
                    }
                    view={displayedView}
                    ruleEligibleCalls={cached?.ruleEligibleCalls ?? active?.ruleEligibleCalls}
                    openWarnings={cached === undefined ? (active?.warnings ?? []) : []}
                    replaying={active?.replaying === true}
                    restoringDead={active?.restoringDead === true}
                    workspace={displayedWorkspace}
                    id={displayedId}
                    live={active}
                    presentation={cached?.presentation ?? active?.presentation}
                    previewClient={panelClient}
                    resolveSiteIcon={resolveSiteIcon}
                    shellKind={panelShell?.sessionId === displayedId ? panelShell.kind : undefined}
                    prefs={prefs}
                    fileLinks={fileLinks}
                    images={images}
                    plainKey={plainKey}
                    home={home}
                    selected={selected}
                    running={active !== undefined && conversationStatus(active) !== "idle"}
                    turnNavHidden={overlayOpen}
                    searchTarget={
                      assistantHit?.sessionId === displayedId
                        ? assistantHit
                        : searchTarget?.sessionId === displayedId
                          ? searchTarget
                          : undefined
                    }
                    onResubmit={resubmit}
                    onFork={forkAt}
                    initialDraft={
                      sessionRestore?.id === displayedId
                        ? sessionRestore.text
                        : forkDraft?.id === displayedId
                          ? forkDraft.text
                          : composerDraft?.text
                    }
                    initialAttachments={
                      sessionRestore?.id === displayedId
                        ? sessionRestore.attachments
                        : composerDraft?.attachments
                    }
                    initialWorkMode={
                      sessionRestore?.id === displayedId
                        ? sessionRestore.workMode
                        : (composerDraft?.workMode ?? undefined)
                    }
                    initialError={
                      sessionRestore?.id === displayedId
                        ? `发送失败：${sessionRestore.error}`
                        : composerDrafts.current.get(displayedId)?.error === undefined
                          ? undefined
                          : `发送失败：${composerDrafts.current.get(displayedId)?.error}`
                    }
                    onInitialDraftUsed={() => {
                      setForkDraft(null);
                      if (sessionRestore?.id === displayedId) setSessionRestore(null);
                    }}
                    composerRevision={composerRevision}
                    onUnmountDraft={(draft) => {
                      const reset = composerDraftReset.current;
                      if (reset?.id === displayedId && reset.revision !== composerRevision) return;
                      if (
                        !displayedView.meta?.assistant &&
                        prefs
                          .get()
                          .hidden.some(
                            (path) => projectKey(path) === projectKey(displayedWorkspace),
                          )
                      )
                        return;
                      if (
                        sessionsRef.current.some(
                          (session) =>
                            session.id === displayedId && session.archivedAt !== undefined,
                        )
                      )
                        return;
                      if (
                        draft.text === "" &&
                        draft.attachments.length === 0 &&
                        draft.workMode === null
                      ) {
                        composerDrafts.current.delete(draftId ?? displayedId);
                      } else {
                        composerDrafts.current.set(draftId ?? displayedId, {
                          workspace: displayedWorkspace,
                          draft,
                        });
                      }
                    }}
                    prefillDraft={appDrafts.get(displayedId) ?? null}
                    onPrefillDraftUsed={() => {
                      const id = displayedId;
                      setAppDrafts((prev) => {
                        if (!prev.has(id)) return prev;
                        const next = new Map(prev);
                        next.delete(id);
                        return next;
                      });
                    }}
                    onApprovePlan={() => {
                      conversations.approvePlan();
                    }}
                    turnChanges={cached?.turnChanges ?? active?.turnChanges}
                    onRewindFiles={rewindFiles}
                    loadChangeDiff={loadChangeDiff}
                    onViewChanges={sidePanel.viewChanges}
                    subagentLinks={sidePanel.subagentLinks}
                    onSubmit={(input, mode) => submitInput(input, mode)}
                    quotes={draftQuotesBySession.get(displayedId)}
                    onQuote={onQuote}
                    onRemoveQuote={(index) => {
                      handleRemoveQuote(displayedId, index);
                    }}
                    quoteFocusNonce={quoteFocusNonce}
                    onInterrupt={() => {
                      conversations.interrupt();
                    }}
                    pendingInputs={
                      active === undefined
                        ? { items: [], paused: false }
                        : mergePending(active.pendingInputs, active.outgoing)
                    }
                    outgoing={conversations.displayedOutgoing(displayedId)}
                    onUpdatePending={updatePending}
                    onCancelPending={cancelPending}
                    onResumePending={resumePending}
                    onSlash={runSlash}
                    pickImages={pickImages}
                    openUrl={openReplyLink}
                    panel={panel}
                    onPanelChange={setPanel}
                    providersVersion={providersVersion}
                    scheduleSource={scheduleSourceFor(sessions, scheduleNames, displayedId)}
                    computerActive={computerActive?.app}
                    onStopComputer={stopActiveComputer}
                    onManageProviders={() => {
                      setPage("providers");
                    }}
                    onManageGrants={() => {
                      setPage("grants");
                    }}
                    onManageMcp={() => {
                      setPage("mcp");
                    }}
                    onManageSkills={() => {
                      setPage("skills");
                    }}
                    onManagePlugins={() => {
                      setPage("plugins");
                    }}
                    suiteRecord={suites.find(
                      (item) =>
                        item.id === displayedView.suite?.suiteId ||
                        item.coordinatorSessionId === displayedId,
                    )}
                    onOpenEnsemble={sidePanel.openEnsemble}
                    onOpenEnsembleMember={sidePanel.openEnsembleMember}
                    onOpenSuiteThread={sidePanel.openSuiteThread}
                    onOpenSession={openListedSession}
                    sessionTitles={sessionTitles}
                    onOpenPage={sidePanel.openPage}
                    activePage={sidePanel.activePage}
                    onOpenArtifact={sidePanel.openArtifact}
                    activeArtifactUrl={sidePanel.activeArtifactUrl}
                    onShellKindChange={onShellKindChange}
                  />
                </PaneErrorBoundary>
              ) : selectedId !== null ? (
                // 正在打开 / 打开失败：占位区不退回上一个会话（ADR-0051）
                <div className="center">
                  {selectedOpenError === undefined ? (
                    <div className="opening" role="status">
                      <span className="spin" aria-hidden="true" />
                      正在打开…
                    </div>
                  ) : selectedOpenError.code === "invalid_model" ? (
                    <ModelRecoveryCard
                      key={selectedId}
                      runtime={pool.get()?.runtime}
                      workspace={selectedOpenError.workspace}
                      error={selectedOpenError.message}
                      attempted={selectedOpenError.model}
                      disabled={selectedOpenError.disabled}
                      disabledModel={selectedOpenError.disabledModel}
                      providersVersion={providersVersion}
                      onContinue={(model) =>
                        void selectSession(selectedId, selectedOpenError.workspace, false, model)
                      }
                      onOpenProviders={() => {
                        setPage("providers");
                      }}
                      onReenable={
                        selectedOpenError.disabled === undefined
                          ? undefined
                          : () => {
                              void reenableModel(selectedId, selectedOpenError);
                            }
                      }
                    />
                  ) : (
                    <div className="nodecard">
                      <h3>打开会话失败</h3>
                      <div className="lead">{selectedOpenError.message}</div>
                      <div className="acts">
                        <Button
                          variant="primary"
                          onClick={() =>
                            void selectSession(selectedId, selectedOpenError.workspace)
                          }
                        >
                          重试
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <PaneErrorBoundary key="draft">
                  <DraftPane
                    runtime={pool.get()?.runtime}
                    prefs={prefs}
                    workspace={draftWorkspace}
                    plainKey={plainKey}
                    projects={projects}
                    disabled={effectiveWorkspace === null || pool.get() === undefined}
                    historyKey={draftWorkspace}
                    providersVersion={providersVersion}
                    onSubmit={submitInput}
                    onSlash={runSlash}
                    pickImages={() => host.pickImages()}
                    onSelectPlain={() => void newSession()}
                    onSelectProject={(path) => void newSession(path)}
                    onOpenOther={() =>
                      void openProject().then((dir) => {
                        if (dir !== undefined) void newSession(dir);
                      })
                    }
                    dirMenuOpen={dirMenuOpen}
                    onDirMenuOpenChange={setDirMenuOpen}
                    onManageProviders={() => {
                      setPage("providers");
                    }}
                    onManageMcp={() => {
                      setPage("mcp");
                    }}
                    onManageSkills={() => {
                      setPage("skills");
                    }}
                    onManagePlugins={() => {
                      setPage("plugins");
                    }}
                    draftRecovery={draftRecovery}
                    prefillDraft={draftPrefill}
                    onPrefillDraftUsed={() => {
                      setDraftPrefill(null);
                    }}
                  />
                </PaneErrorBoundary>
              )}
            </div>
            {quitPrompt !== null && (
              <div className="dialog-backdrop">
                <div
                  className="desktop-dialog"
                  role="dialog"
                  aria-modal="true"
                  aria-labelledby="quit-title"
                >
                  <h3 id="quit-title">还有 {quitPrompt.count} 条没发出</h3>
                  <p>关闭后会丢失。留在这里可以继续编辑，或等它们发出去再关。</p>
                  <div className="acts">
                    <Button
                      onClick={() => {
                        setQuitPrompt(null);
                        void host.cancelQuit?.();
                      }}
                    >
                      留在这里
                    </Button>
                    <Button
                      variant="primary"
                      onClick={() => {
                        const action = quitPrompt.action;
                        setQuitPrompt(null);
                        if (action === "restart") {
                          void runRestart();
                        } else {
                          void host.quitApp?.();
                        }
                      }}
                    >
                      {quitPrompt.action === "restart" ? "仍然重启" : "仍然退出"}
                    </Button>
                  </div>
                </div>
              </div>
            )}
            {lockedSession !== null && (
              <div className="dialog-backdrop">
                <div
                  className="desktop-dialog"
                  role="dialog"
                  aria-modal="true"
                  aria-labelledby="locked-title"
                >
                  <h3 id="locked-title">正在别处使用</h3>
                  <p>强制打开会接管会话锁。请先确认其他进程已停止使用此会话，避免并发写入。</p>
                  <div className="acts">
                    <Button
                      onClick={() => {
                        setLockedSession(null);
                      }}
                    >
                      取消
                    </Button>
                    <Button
                      variant="primary"
                      onClick={() =>
                        void selectSession(
                          lockedSession.id,
                          lockedSession.cwd,
                          true,
                          lockedSession.model,
                        )
                      }
                    >
                      强制打开
                    </Button>
                  </div>
                </div>
              </div>
            )}
            {commandOutput !== null && (
              <div className="dialog-backdrop">
                <div
                  className="desktop-dialog"
                  role="dialog"
                  aria-modal="true"
                  aria-label="命令结果"
                >
                  <pre>{commandOutput}</pre>
                  <Button
                    onClick={() => {
                      setCommandOutput(null);
                    }}
                  >
                    关闭
                  </Button>
                </div>
              </div>
            )}
            {(() => {
              const activeClient = pool.get();
              const firstReq = remoteStatus?.pendingAgentPairings?.[0];
              if (page === "remote" || !activeClient || !firstReq) return null;
              return <AgentPairingDialog client={activeClient} request={firstReq} />;
            })()}
          </div>
          {searchOpen && pageClient?.runtime !== undefined && (
            <SearchDialog
              api={pageClient.runtime}
              client={pageClient}
              sessions={[...treeSessions, ...assistantSummaries]}
              projects={tree.projects}
              hiddenProjects={new Set(p.hidden.map(projectKey))}
              plainKey={plainKey}
              schedules={scheduleTasks}
              query={searchQuery}
              settled={searchSettled}
              onQueryChange={setSearchQuery}
              onSettledChange={setSearchSettled}
              onClose={() => {
                setSearchOpen(false);
              }}
              onOpen={openSearchItem}
            />
          )}
          {sidePanel.panel}
          <AssistantRail
            body={sidePanel.body}
            open={assistantPanelOpen}
            suspended={!assistantVisible || sidePanel.shown || !overview}
          >
            {overview && pageClient && (
              <AssistantPanel
                key={overview.id}
                api={pageClient.runtime}
                client={pageClient}
                open={assistantPanelOpen}
                overview={overview}
                image={assistantImage}
                mood={mood}
                activity={assistantWork}
                now={assistantNow}
                busy={assistantBusy}
                workspace={effectiveWorkspace}
                drafts={assistantDrafts.current}
                autoFocus={assistantPanelFocus}
                pick={() => host.pickFolder()}
                openUrl={openReplyLink}
                reload={() => assistant.reload()}
                onOpenSession={openListedSession}
                onOpenTask={(id) => {
                  setScheduleTarget({ id });
                  setSuitesOpen(false);
                  setPagesOpen(false);
                  setSchedulesOpen(true);
                }}
                onClose={() => {
                  toggleAssistantPanel(false);
                  requestAnimationFrame(() => {
                    document.querySelector<HTMLElement>(".assistant-name")?.focus();
                  });
                }}
              />
            )}
          </AssistantRail>
          {updateNotice !== null && (
            <div
              className="dialog-backdrop update-dialog-backdrop"
              onMouseDown={(event) => {
                if (event.target !== event.currentTarget || updateFlow?.stage === "working") return;
                dismissUpdateDialog();
              }}
            >
              <div
                className="desktop-dialog update-dialog"
                role="dialog"
                aria-modal="true"
                aria-labelledby="update-dialog-title"
              >
                <h3 id="update-dialog-title">
                  发现新版本 v{updateNotice.version.replace(/^v/i, "")}
                </h3>
                {updateFlow?.stage === "confirm" ? (
                  <>
                    <p className="update-dialog-msg">
                      将中断 {updateFlow.running}{" "}
                      个正在运行的会话。安装更新会关闭窗口与后台进程，完成后自动重启。
                    </p>
                    <div className="acts">
                      <Button
                        onClick={() => {
                          setUpdateFlow(null);
                        }}
                      >
                        取消
                      </Button>
                      <Button
                        variant="primary"
                        onClick={() => {
                          void doUpdateInstall();
                        }}
                      >
                        继续更新
                      </Button>
                    </div>
                  </>
                ) : updateFlow?.stage === "working" ? (
                  <p className="update-dialog-msg">{updateFlow.text}</p>
                ) : updateFlow?.stage === "error" ? (
                  <>
                    <p className="update-dialog-msg err">
                      {describeUpdateError(updateFlow.message)}
                    </p>
                    <div className="acts">
                      <Button variant="ghost" onClick={dismissUpdateDialog}>
                        稍后
                      </Button>
                      <Button variant="primary" onClick={beginUpdateInstall}>
                        重试
                      </Button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="update-dialog-body">
                      {updateNotice.changelog.map((entry, idx) => (
                        <section className="update-dialog-ver" key={`${entry.version}-${idx}`}>
                          <h4>v{entry.version.replace(/^v/i, "")}</h4>
                          {entry.notes !== null && entry.notes !== "" && (
                            <Markdown
                              text={entry.notes}
                              openUrl={(url) => {
                                void host.openUrl(url);
                              }}
                            />
                          )}
                        </section>
                      ))}
                    </div>
                    <div className="acts divided">
                      <Button variant="ghost" onClick={dismissUpdateDialog}>
                        稍后
                      </Button>
                      <Button variant="primary" onClick={beginUpdateInstall}>
                        立即更新
                      </Button>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      </CompactionFeedbackContext.Provider>
    </ImageViewerProvider>
  );
}

// ── 会话界面：消息流 + 输入框 + 状态栏 ──

const ASSISTANT_STARTERS = ["看看哪些会话还没做完", "每天早上给我发简报", "设一个提醒"] as const;

interface SessionPaneProps {
  assistant?:
    | {
        overview: AssistantOverview;
        history: AssistantHistory;
        busy: boolean;
        /** 形象和名称按钮；助理面板打开时没有 */
        face: ((large: boolean) => ReactNode) | undefined;
        sessionRow: AssistantChat["sessionRow"];
      }
    | undefined;
  view: SessionView;
  ruleEligibleCalls?: ReadonlyMap<string, boolean> | undefined;
  /** 会话打开时的警告，显示在对话页顶部 */
  openWarnings: readonly string[];
  replaying: boolean;
  restoringDead: boolean;
  workspace: string;
  id: string;
  live: { session: RpcSession; client: RpcClient; dead?: boolean | undefined } | undefined;
  previewClient: RpcClient | undefined;
  presentation: ConversationPresentation | undefined;
  shellKind: string | undefined;
  prefs: PrefsStore;
  /** 回答内文件引用的打开能力（U-09）；App 按 host + prefs 组装 */
  fileLinks: FileLinkHooks | undefined;
  images: AttachmentImageSource;
  plainKey: string | null;
  home: string | null;
  selected: SessionSummary | undefined;
  running: boolean;
  onResubmit: (
    targetSeq: number,
    text: string,
    mode: RewindMode,
    workMode?: WorkModeName,
    quotes?: MessageQuote[],
    attachments?: ComposerSubmit["attachments"],
  ) => Promise<void>;
  onFork: (targetSeq: number) => Promise<void>;
  /** 分叉后填进输入框的原消息，或拒收后放回的草稿（Composer 首次挂载时取用） */
  initialDraft: string | undefined;
  initialAttachments?: ComposerSubmit["attachments"] | undefined;
  initialWorkMode?: WorkModeName | undefined;
  initialError?: string | undefined;
  onInitialDraftUsed: () => void;
  composerRevision: number;
  onUnmountDraft: (draft: ComposerDraft) => void;
  prefillDraft?:
    | {
        attachments?: ComposerSubmit["attachments"];
        text: string;
        seq: number;
        append?: boolean | undefined;
      }
    | null
    | undefined;
  onPrefillDraftUsed?: (() => void) | undefined;
  outgoing: OutgoingBook;
  onApprovePlan: () => void;
  turnChanges: ReadonlyMap<number, TurnChanges> | undefined;
  onRewindFiles: (seq: number) => Promise<void>;
  loadChangeDiff: ((seq: number, path: string) => Promise<TurnChangeDiff>) | undefined;
  /** 改动卡片「查看变更」→ 右侧面板（ADR-0060） */
  onViewChanges: (seq: number) => void;
  /** task 行的「在面板中查看」（右侧面板打开子代理标签）；没连着后台时没有 */
  subagentLinks: SubagentLinks | undefined;
  onSubmit: (input: ComposerSubmit, mode?: "steer" | "queue") => Promise<ComposerSubmitResult>;
  onInterrupt: () => void;
  /** 待发输入快照（ADR-0070）与它的编辑/撤回/恢复入口 */
  pendingInputs: PendingInputsSnapshot;
  onUpdatePending: (
    id: string,
    patch: { mode?: "steer" | "queue"; text?: string },
  ) => Promise<void>;
  onCancelPending: (id: string) => Promise<void>;
  onResumePending: () => Promise<void>;
  onSlash: (line: string) => Promise<boolean>;
  pickImages: DesktopHost["pickImages"];
  openUrl: (url: string) => void;
  panel: StatusPanel | null;
  onPanelChange: (panel: StatusPanel | null) => void;
  onManageProviders: () => void;
  /** 「+」->「MCP」子菜单与红点：进入设置 › MCP */
  onManageMcp: () => void;
  /** 「+」->「技能」子菜单：进入设置 › 技能 */
  onManageSkills: () => void;
  onManagePlugins: () => void;
  onManageGrants: () => void;
  computerActive?: ApplicationTarget | undefined;
  onStopComputer?: (() => void) | undefined;
  /** 服务商配置变更计数：状态栏的模型/档位/预设数据随之重取 */
  providersVersion: number;
  scheduleSource?: ConversationProps["scheduleSource"];
  searchTarget?: { sessionId: string; seq?: number | undefined; nonce: number } | undefined;
  suiteRecord?: SuiteRecord | undefined;
  onOpenEnsemble?: ((options?: { board?: boolean | undefined }) => void) | undefined;
  onOpenEnsembleMember?: ((member: { name: string; childSessionId: string }) => void) | undefined;
  onOpenSuiteThread?:
    ((thread: { threadId: string; childSessionId: string; title: string }) => void) | undefined;
  onOpenSession?: ((sessionId: string) => void) | undefined;
  sessionTitles?: ReadonlyMap<string, string> | undefined;
  onOpenPage?: ((page: string, version?: number) => void) | undefined;
  activePage?: { page: string; version: number } | undefined;
  onOpenArtifact?:
    | ((url: string, meta?: { title?: string | undefined; type?: string | undefined }) => void)
    | undefined;
  activeArtifactUrl?: string | undefined;
  quotes?: readonly MessageQuote[] | undefined;
  onQuote?: ((quote: MessageQuote) => void) | undefined;
  onRemoveQuote?: ((index: number) => void) | undefined;
  quoteFocusNonce?: number | undefined;
  onShellKindChange?: ((sessionId: string, kind: string | undefined) => void) | undefined;
  resolveSiteIcon?: ((site: string) => Promise<string | undefined>) | undefined;
  turnNavHidden?: boolean | undefined;
}

function scheduleSourceFor(
  sessions: readonly SessionSummary[],
  names: ReadonlyMap<string, string>,
  sessionId: string,
): ConversationProps["scheduleSource"] {
  const summary = sessions.find((item) => item.id === sessionId);
  const source = summary?.schedule;
  if (source === undefined) return undefined;
  const titled = summary?.firstText?.split(" · ")[0];
  return {
    name: names.get(source.taskId) ?? (titled !== undefined && titled !== "" ? titled : "定时任务"),
    trigger: source.trigger,
    preface: source.trigger === "catchup" ? catchupPreface(source.scheduledAt) : undefined,
  };
}

function SessionPane({
  assistant,
  view,
  openWarnings,
  replaying,
  restoringDead,
  workspace,
  id,
  live,
  previewClient,
  presentation,
  shellKind,
  fileLinks,
  images,
  selected,
  running,
  onResubmit,
  onFork,
  outgoing,
  composerRevision,
  onApprovePlan,
  turnChanges,
  onRewindFiles,
  loadChangeDiff,
  onViewChanges,
  subagentLinks,
  openUrl,
  computerActive,
  onStopComputer,
  searchTarget,
  suiteRecord,
  onOpenEnsemble,
  onOpenEnsembleMember,
  onOpenSuiteThread,
  onOpenSession,
  sessionTitles,
  onOpenPage,
  activePage,
  onOpenArtifact,
  activeArtifactUrl,
  onQuote,
  ruleEligibleCalls,
  resolveSiteIcon,
  turnNavHidden = false,
  ...composer
}: SessionPaneProps) {
  const session = live?.session;
  const client = live?.client;
  const entryKey = useCallback((key: string) => outgoing.keys.get(key) ?? key, [outgoing.keys]);
  const suite = view.suite;
  const openSuiteThreadById = useCallback(
    (threadId: string) => {
      const thread = suite?.threads.find((item) => item.threadId === threadId);
      if (thread !== undefined) {
        onOpenSuiteThread?.({
          threadId,
          childSessionId: thread.childSessionId,
          title: thread.title,
        });
      }
    },
    [suite, onOpenSuiteThread],
  );
  const readOnlySession = useMemo<ReadOnlySessionRef>(
    () => ({
      id,
      readOnly: true,
      readAttachment: (file) => {
        if (previewClient === undefined) return Promise.reject(new Error("会话未连接"));
        return previewClient.runtime.readSessionAttachment({ sessionId: id, file });
      },
    }),
    [id, previewClient],
  );
  const [skills, setSkills] = useState<SkillOverview[]>([]);
  const [externalAgents, setExternalAgents] = useState<ExternalAgentOverview[]>([]);
  useEffect(() => {
    if (session === undefined) return;
    let active = true;
    void session
      .describeExternalAgents()
      .then((result) => {
        if (active) setExternalAgents(result.agents);
      })
      .catch(() => {
        if (active) setExternalAgents([]);
      });
    return () => {
      active = false;
    };
  }, [session, composer.providersVersion, view.turnCount]);
  useEffect(() => {
    if (session === undefined) return;
    let active = true;
    void session
      .describeSkills()
      .then((result) => {
        if (active) setSkills(result.skills);
      })
      .catch(() => {
        if (active) setSkills([]);
      });
    return () => {
      active = false;
    };
  }, [session, composer.providersVersion, view.turnCount]);
  const subscribeEvents = useCallback(
    (listener: (event: RuntimeEvent) => void) =>
      client?.onEvent((sessionId, event) => {
        if (sessionId === id) listener(event);
      }) ?? (() => undefined),
    [client, id],
  );
  const resolveAppIcon = useMemo(
    () => (client === undefined ? undefined : appIconResolver(client.computer)),
    [client],
  );
  const compactionStore = useCompactionFeedbackStore();
  const compaction = useCompactionFeedback(compactionStore, id);
  const currentCwd = view.currentCwd ?? workspace;
  const externalRecipe = view.meta?.agent?.recipe;
  // ADR-0138 2026-12-22 修订 §1：外部会话的分叉入口看 agent 自己声明的 fork
  const externalGroup = useExternalSessionGroup(
    session === undefined ? undefined : client?.runtime,
    externalRecipe,
    composer.providersVersion,
  );
  // 用户还没给助理发过消息（ADR-0147 修订第 1、6 节）：形象放大排在问候前面，后面是三个选项
  const unstarted =
    assistant !== undefined &&
    !assistant.overview.started &&
    !replaying &&
    outgoing.items.length === 0 &&
    composer.pendingInputs.items.every((item) => item.schedule !== undefined) &&
    !view.entries.some((entry) => entry.kind === "user" && isOwnMessage(entry));
  const large = unstarted && !view.entries.some((entry) => entry.kind === "user");
  const { onSubmit } = composer;
  const [withdrawn, setWithdrawn] = useState<SessionPaneProps["prefillDraft"]>();
  const chat: AssistantChat | undefined = assistant && {
    pending: composer.pendingInputs.items,
    withdraw: async (item) => {
      const draft = pendingDraft(outgoing, item);
      await composer.onCancelPending(item.id);
      setWithdrawn({ ...draft, append: true, seq: Date.now() });
    },
    choose: (text) => onSubmit({ text, attachments: [] }, running ? "queue" : undefined),
    sessionRow: assistant.sessionRow,
    onOpenSession: (sessionId) => onOpenSession?.(sessionId),
    hero: large ? assistant.face?.(true) : undefined,
    starters: unstarted ? (
      <div className="assistant-starters">
        {ASSISTANT_STARTERS.map((text) => (
          <button
            key={text}
            type="button"
            disabled={session === undefined}
            onClick={() => {
              void onSubmit({ text, attachments: [] }, running ? "queue" : undefined);
            }}
          >
            {text}
          </button>
        ))}
      </div>
    ) : undefined,
  };
  return (
    <>
      {assistant ? (
        <>
          {!large && assistant.face?.(false)}
          {session !== undefined && computerActive && (
            <div className="assistant-computer">
              <ComputerStatus active={computerActive} onStop={onStopComputer} />
            </div>
          )}
        </>
      ) : (
        <ConversationHeader
          title={suiteRecord?.name ?? view.title ?? selected?.firstText ?? "新会话"}
          workspace={workspace}
          branch={
            <BranchMenu
              client={client?.runtime}
              presentation={presentation}
              session={session}
              workspace={currentCwd}
              view={view}
              replaying={replaying}
            />
          }
          computerActive={session === undefined ? undefined : computerActive}
          onStopComputer={session === undefined ? undefined : onStopComputer}
        />
      )}
      <Conversation
        assistantHistory={assistant?.history}
        assistantChat={chat}
        key={`conversation:${id}`}
        skills={skills}
        {...(session === undefined
          ? { session: readOnlySession, readOnly: { frozen: true, preserveUserMessages: true } }
          : { session })}
        view={assistant ? displayPart(view) : view}
        ruleEligibleCalls={ruleEligibleCalls}
        openWarnings={openWarnings.map(desktopWarningText)}
        openUrl={openUrl}
        cwd={workspace}
        shellKind={shellKind ?? presentation?.controls?.shell?.effective?.kind}
        presentation={presentation}
        subscribeEvents={subscribeEvents}
        images={images}
        busy={running}
        suspendRequests={restoringDead}
        backendUnavailable={live?.dead}
        compaction={session === undefined ? undefined : compaction}
        scheduleSource={composer.scheduleSource}
        searchTarget={searchTarget}
        enableFind
        enableTurnNav
        turnNavHidden={turnNavHidden}
        onResubmit={view.meta?.agent === undefined ? onResubmit : undefined}
        pickImages={composer.pickImages}
        onQuote={onQuote}
        onFork={
          !assistant &&
          view.suite === undefined &&
          (externalRecipe === undefined || externalGroup?.fork === true)
            ? onFork
            : undefined
        }
        forkLatestOnly={externalRecipe !== undefined}
        onApprovePlan={restoringDead || externalRecipe !== undefined ? undefined : onApprovePlan}
        {...(turnChanges !== undefined ? { turnChanges } : {})}
        onRewindFiles={onRewindFiles}
        {...(loadChangeDiff !== undefined ? { loadChangeDiff } : {})}
        onViewChanges={onViewChanges}
        subagentLinks={subagentLinks}
        fileLinks={fileLinks}
        resolveAppIcon={resolveAppIcon}
        resolveSiteIcon={resolveSiteIcon}
        onOpenEnsemble={onOpenEnsemble}
        onOpenEnsembleMember={onOpenEnsembleMember}
        onOpenPage={onOpenPage}
        activePage={activePage}
        onOpenArtifact={onOpenArtifact}
        activeArtifactUrl={activeArtifactUrl}
        onOpenSession={onOpenSession}
        sessionTitles={sessionTitles}
        onOpenSuiteThread={
          session !== undefined && suite !== undefined && onOpenSuiteThread !== undefined
            ? openSuiteThreadById
            : undefined
        }
        localEntries={localTurnEntries(outgoing, (key, data, mimeType) => {
          images.preview(key, data, mimeType);
        })}
        entryKey={entryKey}
      />
      <SessionComposer
        assistant={assistant}
        id={id}
        presentation={presentation}
        key={composerRevision}
        {...composer}
        prefillDraft={withdrawn ?? composer.prefillDraft}
        onPrefillDraftUsed={
          withdrawn
            ? () => {
                setWithdrawn(undefined);
              }
            : composer.onPrefillDraftUsed
        }
        live={live}
        view={view}
        workspace={workspace}
        running={running}
        replaying={replaying}
        restoringDead={restoringDead}
        skills={skills}
        externalAgents={externalAgents}
      />
    </>
  );
}

type SessionComposerProps = Pick<
  SessionPaneProps,
  | "prefs"
  | "assistant"
  | "plainKey"
  | "home"
  | "onSubmit"
  | "onInterrupt"
  | "pendingInputs"
  | "onUpdatePending"
  | "onCancelPending"
  | "onResumePending"
  | "onSlash"
  | "pickImages"
  | "panel"
  | "onPanelChange"
  | "onManageProviders"
  | "onManageMcp"
  | "onManageSkills"
  | "onManagePlugins"
  | "onManageGrants"
  | "providersVersion"
  | "scheduleSource"
  | "quotes"
  | "onRemoveQuote"
  | "quoteFocusNonce"
  | "onShellKindChange"
  | "initialDraft"
  | "initialAttachments"
  | "initialWorkMode"
  | "initialError"
  | "onInitialDraftUsed"
  | "onUnmountDraft"
  | "prefillDraft"
  | "onPrefillDraftUsed"
  | "view"
  | "workspace"
  | "running"
  | "replaying"
  | "restoringDead"
> & {
  live: SessionPaneProps["live"];
  presentation: SessionPaneProps["presentation"];
  id: string;
  skills: SkillOverview[];
  externalAgents: ExternalAgentOverview[];
};

function SessionComposer({
  assistant,
  id,
  presentation,
  live,
  view,
  workspace,
  running,
  replaying,
  restoringDead,
  skills,
  externalAgents,
  prefs,
  plainKey,
  home,
  onSubmit,
  onInterrupt,
  pendingInputs,
  onUpdatePending,
  onCancelPending,
  onResumePending,
  onSlash,
  pickImages,
  panel,
  onPanelChange,
  onManageProviders,
  onManageMcp,
  onManageSkills,
  onManagePlugins,
  onManageGrants,
  providersVersion,
  scheduleSource,
  quotes,
  onRemoveQuote,
  quoteFocusNonce,
  onShellKindChange,
  initialDraft,
  initialAttachments,
  initialWorkMode,
  initialError,
  onInitialDraftUsed,
  onUnmountDraft,
  prefillDraft,
  onPrefillDraftUsed,
}: SessionComposerProps) {
  const session = live?.session;
  const client = live?.client;
  const runtime = client?.runtime;
  const controls = useSessionControls(
    session,
    runtime,
    view,
    prefs,
    providersVersion,
    workspace,
    replaying,
    false,
    !assistant,
    presentation,
    assistant && runtime ? assistantTarget(runtime, assistant.overview, assistant.busy) : undefined,
  );
  const externalRecipe = view.meta?.agent?.recipe;
  // 探测命令只用于斜杠补全，执行方式须由当前会话报告。
  const externalCommands =
    externalRecipe === undefined
      ? undefined
      : (view.externalCommands ?? controls.externalGroup?.commands ?? []);
  const externalWorkModes = sessionWorkModes(view, running || scheduleSource !== undefined);
  const effectiveShellKind = controls.shell?.effective?.kind;
  useEffect(() => {
    onShellKindChange?.(id, effectiveShellKind);
  }, [onShellKindChange, id, effectiveShellKind]);
  const { grants } = useSessionGrants(session, client);
  const isPlain = plainKey !== null && projectKey(workspace) === plainKey;
  const currentCwd = view.currentCwd ?? workspace;
  const question = view.pendingQuestion;
  const questionLayout = useQuestionComposerLayout(question?.requestId, restoringDead);
  return (
    <>
      {question && session !== undefined ? (
        <div className="question-dock" inert={restoringDead}>
          <QuestionCard
            key={question.requestId}
            pending={question}
            session={session}
            autoFocus={questionLayout.questionAutoFocus}
          />
        </div>
      ) : null}
      <Composer
        sessionId={id}
        sessionOpening={session === undefined}
        hidden={questionLayout.composerHidden}
        skills={skills}
        externalAgents={externalAgents}
        externalCommands={externalCommands}
        externalWorkModes={externalWorkModes}
        externalEnsembleActive={view.ensemble?.status === "active"}
        variant="session"
        plain={assistant !== undefined}
        contextUsage={
          <ContextUsage
            presentation={presentation}
            session={session}
            view={view}
            externalModelName={controls.externalModelName}
            replaying={replaying}
            panel={panel}
            onPanelChange={onPanelChange}
            home={home}
          />
        }
        controls={controls.controls}
        onManageProviders={onManageProviders}
        mcpServers={view.mcpServers}
        onManageMcp={onManageMcp}
        onManageSkills={onManageSkills}
        onManagePlugins={onManagePlugins}
        workModeDisabled={
          view.ensemble?.status === "active" || scheduleSource !== undefined
            ? {
                ...(scheduleSource !== undefined ? { fugue: "当前环境不支持后台子代理" } : {}),
                ...(view.ensemble?.status === "active"
                  ? { ensemble: "当前会话已有进行中的合奏，请先结束当前合奏" }
                  : scheduleSource !== undefined
                    ? { ensemble: "当前环境不支持合奏" }
                    : {}),
              }
            : undefined
        }
        presetFooter={
          session === undefined ? undefined : (
            <SessionGrants grants={grants} session={session} onManage={onManageGrants} />
          )
        }
        todos={view.todos}
        goal={view.goal}
        goalActions={{
          waitingForSession: session === undefined,
          onStopGoal: () => session?.stopGoal() ?? Promise.resolve(),
          onResumeGoal: () => session?.resumeGoal() ?? Promise.resolve(),
          onCancelGoal: () => session?.cancelGoal() ?? Promise.resolve(),
        }}
        onGoalError={(error) => {
          console.error("目标操作失败", error);
        }}
        prefs={prefs}
        running={running}
        onSubmit={onSubmit}
        quotes={quotes}
        onRemoveQuote={onRemoveQuote}
        focusNonce={(quoteFocusNonce ?? 0) + questionLayout.returnFocusNonce}
        onInterrupt={onInterrupt}
        pendingInputs={pendingInputs}
        onUpdatePending={onUpdatePending}
        onCancelPending={onCancelPending}
        onResumePending={onResumePending}
        historyKey={id}
        initialDraft={initialDraft}
        initialAttachments={initialAttachments}
        initialWorkMode={initialWorkMode}
        initialError={initialError}
        onInitialDraftUsed={onInitialDraftUsed}
        onUnmountDraft={onUnmountDraft}
        prefillDraft={prefillDraft}
        onPrefillDraftUsed={onPrefillDraftUsed}
        {...(session === undefined ? {} : { readInputHistory: () => session.readInputHistory() })}
        fileRefs={
          isPlain || session === undefined
            ? null
            : { load: () => session.fileIndex(), key: `${view.turnCount}:${currentCwd}` }
        }
        getVisionHint={controls.visionHint}
        pickImages={pickImages}
        onSlash={onSlash}
      />
    </>
  );
}

// ── 空状态（草稿）：hero + 同一个输入框 ──

interface DraftPaneProps {
  runtime: RpcRuntime | undefined;
  prefs: PrefsStore;
  workspace: string | null;
  plainKey: string | null;
  projects: { key: string; path: string; name: string }[];
  disabled: boolean;
  historyKey: string | null;
  onSubmit: (
    input: ComposerSubmit,
    mode: "steer" | "queue" | undefined,
    create: CreateSessionChoice,
  ) => Promise<ComposerSubmitResult>;
  onSlash: (line: string) => Promise<boolean>;
  pickImages: DesktopHost["pickImages"];
  onSelectPlain: () => void;
  onSelectProject: (path: string) => void;
  onOpenOther: () => void;
  dirMenuOpen: boolean;
  onDirMenuOpenChange: (open: boolean) => void;
  /** 服务商配置变更计数：空状态模型菜单随之重取 */
  providersVersion: number;
  /** 模型菜单底部「管理服务商…」 */
  onManageProviders: () => void;
  /** 「+」->「MCP」子菜单底部「管理 MCP」 */
  onManageMcp: () => void;
  /** 「+」->「技能」子菜单底部「管理技能」 */
  onManageSkills: () => void;
  onManagePlugins: () => void;
  draftRecovery: DraftRecovery | undefined;
  prefillDraft?: { text: string; seq: number } | null;
  onPrefillDraftUsed?: () => void;
}

function DraftPane({
  runtime,
  prefs,
  workspace,
  plainKey,
  projects,
  disabled,
  historyKey,
  onSubmit,
  onSlash,
  pickImages,
  onSelectPlain,
  onSelectProject,
  onOpenOther,
  dirMenuOpen,
  onDirMenuOpenChange,
  providersVersion,
  onManageProviders,
  onManageMcp,
  onManageSkills,
  onManagePlugins,
  draftRecovery,
  prefillDraft,
  onPrefillDraftUsed,
}: DraftPaneProps) {
  const draft = useDraftControls(runtime, prefs, providersVersion, workspace);
  const [skills, setSkills] = useState<SkillOverview[]>([]);
  const [externalAgents, setExternalAgents] = useState<ExternalAgentOverview[]>([]);
  useEffect(() => {
    if (!runtime) return;
    let active = true;
    void runtime
      .describeExternalAgents({ workspaceRoot: workspace ?? undefined })
      .then((result) => {
        if (active) setExternalAgents(result.agents);
      })
      .catch(() => {
        if (active) setExternalAgents([]);
      });
    return () => {
      active = false;
    };
  }, [runtime, workspace, providersVersion]);
  useEffect(() => {
    if (!runtime) return;
    let active = true;
    void runtime
      .describeSkills({ workspaceRoot: workspace ?? undefined })
      .then((result) => {
        if (active) setSkills(result.skills);
      })
      .catch(() => {
        if (active) setSkills([]);
      });
    return () => {
      active = false;
    };
  }, [runtime, workspace, providersVersion]);
  const isPlain = workspace === null || (plainKey !== null && projectKey(workspace) === plainKey);
  const [branchInfo, setBranchInfo] = useState<{
    workspace: string;
    value: WorkspaceBranches;
  } | null>(null);
  const [pickedBranch, setPickedBranch] = useState<{
    workspace: string;
    name: string;
    create: boolean;
  } | null>(null);
  const refreshBranches = useCallback(() => {
    if (!runtime || isPlain) {
      setBranchInfo(null);
      return;
    }
    const target = workspace;
    void runtime
      .workspaceBranches({ workspace: target })
      .then((value) => {
        setBranchInfo((prev) =>
          prev?.workspace === target &&
          prev.value.current === value.current &&
          prev.value.defaultBranch === value.defaultBranch &&
          prev.value.branches.length === value.branches.length &&
          prev.value.branches.every((b, i) => {
            const other = value.branches.at(i);
            return other?.name === b.name && other.worktree === b.worktree;
          })
            ? prev
            : { workspace: target, value },
        );
      })
      .catch(() => {
        setBranchInfo(null);
      });
  }, [runtime, isPlain, workspace]);
  useEffect(() => {
    refreshBranches();
  }, [refreshBranches]);
  useEffect(() => {
    if (isPlain) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const focus = () => {
      refreshBranches();
    };
    window.addEventListener("focus", focus);
    try {
      void Promise.resolve(listen("tauri://focus", focus))
        .then((off) => {
          if (disposed) off();
          else unlisten = off;
        })
        .catch(() => undefined);
    } catch {
      // Non-Tauri test environments rely on window focus.
    }
    return () => {
      disposed = true;
      window.removeEventListener("focus", focus);
      unlisten?.();
    };
  }, [isPlain, refreshBranches]);

  const currentBranchData =
    !isPlain && branchInfo?.workspace === workspace ? branchInfo.value : undefined;
  const activePickedBranch =
    !isPlain && pickedBranch?.workspace === workspace ? pickedBranch : undefined;
  const branchChoice: DraftBranchChoice = {
    current: currentBranchData?.current ?? null,
    branches: currentBranchData?.branches ?? [],
    ...(activePickedBranch !== undefined
      ? {
          selected: {
            name: activePickedBranch.name,
            ...(activePickedBranch.create ? { create: true } : {}),
          },
        }
      : {}),
    canCreate: currentBranchData?.defaultBranch !== null && currentBranchData?.current !== null,
    onSelect: (name, create) => {
      if (workspace === null) return;
      if (!create && name === currentBranchData?.current) {
        setPickedBranch(null);
      } else {
        setPickedBranch({ workspace, name, create });
      }
    },
    onOpen: () => {
      refreshBranches();
    },
  };
  const workspaceChoice: WorkspaceChoice = {
    label: isPlain ? "普通对话" : projectName(workspace),
    kind: isPlain ? "plain" : "project",
    ...(workspace === null ? {} : { title: workspace }),
    readOnly: false,
    currentKey: isPlain ? null : projectKey(workspace),
    projects,
    onSelectPlain,
    onSelectProject,
    onOpenOther,
  };
  return (
    <div className="hero">
      <div className="hero-mark" aria-hidden="true">
        <MoonMark size={36} />
      </div>
      <h3>
        {isPlain ? (
          "有什么可以帮你？"
        ) : (
          <>
            要在{" "}
            <button
              type="button"
              className="hero-project"
              onClick={() => {
                onDirMenuOpenChange(true);
              }}
            >
              {projectName(workspace)}
            </button>{" "}
            里做什么？
          </>
        )}
      </h3>
      <div className="hero-composer">
        <Composer
          skills={skills}
          externalAgents={externalAgents}
          externalCommands={draft.externalCommands}
          externalWorkModes={draft.externalWorkModes}

          running={false}
          disabled={disabled}
          onSubmit={(input, mode) => {
            const base = draft.createOptions();
            const branchOpt =
              activePickedBranch !== undefined &&
              (activePickedBranch.create || activePickedBranch.name !== currentBranchData?.current)
                ? {
                    name: activePickedBranch.name,
                    ...(activePickedBranch.create ? { create: true } : {}),
                  }
                : undefined;
            return onSubmit(input, mode, {
              ...base,
              ...(branchOpt !== undefined ? { branch: branchOpt } : {}),
            });
          }}
          onInterrupt={() => undefined}
          historyKey={historyKey}
          draftRecovery={draftRecovery}
          prefillDraft={prefillDraft}
          onPrefillDraftUsed={onPrefillDraftUsed}
          controls={draft.controls}
          workspace={workspaceChoice}
          branch={branchChoice}
          fileRefs={null}
          pickImages={pickImages}
          dirMenuOpen={dirMenuOpen}
          onDirMenuOpenChange={onDirMenuOpenChange}
          onSlash={onSlash}
          onManageProviders={onManageProviders}
          onManageMcp={onManageMcp}
          onManageSkills={onManageSkills}
          onManagePlugins={onManagePlugins}
        />
      </div>
    </div>
  );
}
