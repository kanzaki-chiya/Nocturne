/**
 * 右侧面板的状态与接线（ADR-0060 及 2026-10-18（二）修订）：每个会话有自己的一套标签、
 * 当前标签、开关、文件树宽度与换行；面板宽度和概览浮层是全局的。没有会话（首页、
 * 新建会话页）就没有面板。切到别的会话时，原会话的终端和浏览器在后台继续（隐藏，不卸载；
 * 浏览器超出上限时由 browser-pool 回收）；会话被删除时结束它的终端、销毁浏览器并清掉
 * 面板记录。App 只拿回打开入口和要渲染的节点。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { ArtifactPaneApi } from "./ArtifactPane";
import {
  deriveSessionArtifacts,
  sessionViewDurableEvents,
  stableOpenArtifactUrl,
} from "@nocturne/core/protocol";
import type {
  ApplicationTarget,
  BackgroundShellTask,
  LocalFileContent,
  PluginOverview,
  SessionAppSurface,
  SubagentSummary,
  SuiteRecord,
  ToolCompletedPayload,
  TurnChangeDiff,
  UpdateSuiteInput,
} from "@nocturne/core/protocol";
import type { RpcClient } from "@nocturne/rpc/client";

import { createAttachmentImageSource, type AttachmentImageSource } from "./attachment-images";
import {
  activeAgent,
  agentPanelTabId,
  AgentBrowserStore,
  agentTabsFor,
  syncAgentTabs,
  withoutAgentTabs,
} from "./agent-browser";
import { BrowserPool } from "./browser-pool";
import type { FileLinkHooks, SubagentLinks } from "./Conversation";
import type { OpenConversation } from "./conversations";
import type { BrowserBounds, DesktopHost } from "./host";
import { keyDiag, panelKeyReason, shouldRecordKey } from "./key-diag";
import {
  deliveryFromToolCompleted,
  matchSurfaceForFile,
  openCallFromToolCompleted,
  type McpAppToolDelivery,
} from "./mcp-app-host";
import { motionAllowed, subscribeMotionChange } from "./motion";
import { hasPrimaryMod } from "./platform";
import { ConfirmDialog } from "./ProvidersPage";
import { QuickOpen, SessionOverview, TitlebarButtons, type OverviewSubagents } from "./PanelChrome";
import type { PrefsStore } from "./prefs";
import { PullRequestWatcher } from "./pull-request-watch";
import { projectKey, projectName } from "./session-tree";
import { FAILED_APP_LIST } from "./FileOpenMenu";
import {
  SidePanel,
  type PanelChangesSource,
  type PanelFileActions,
  type SidePanelProps,
  type TerminalShellChoice,
} from "./SidePanel";
import {
  appTabKey,
  browserTabShowing,
  clampPanelWidth,
  clampTreeWidth,
  fileUrl,
  isHtmlPath,
  joinWorkspace,
  migrateGlobalPanel,
  moveTab,
  nextActiveAfterClose,
  PANEL_DEFAULT_WIDTH,
  panelOverlays,
  parseAddress,
  pushRecent,
  relativeTo,
  restoreSessionPanel,
  samePath,
  sessionChangeTotals,
  storeSessionPanel,
  subagentTabFor,
  vanishedSessions,
  type AppTab,
  type ArtifactTab,
  type BrowserTab,
  type FileTab,
  type PageTab,
  type PanelTab,
  type SessionPanel,
  type SubagentTab,
  type TerminalTab,
} from "./side-panel";
import { SubagentDirectory } from "./subagent-directory";
import {
  externalRuns,
  isTaskEntry,
  linkFor,
  runningBuiltin,
  unsettledBuiltinTasks,
} from "./subagent-panel";
import { SubagentWatcher } from "./subagent-watch";

let tabSeq = 0;
function newTabId(): string {
  tabSeq += 1;
  return `t${Date.now().toString(36)}${tabSeq.toString(36)}`;
}

/** 面板尺寸只更新面板子树，拖动时不重渲染会话列表或对话区。 */
function MeasuredSidePanel({
  body,
  prefs,
  ...props
}: Omit<SidePanelProps, "width" | "overlay" | "onResize"> & {
  body: HTMLDivElement | null;
  prefs: PrefsStore;
}) {
  const [width, setWidth] = useState(() => prefs.get().panelWidth ?? PANEL_DEFAULT_WIDTH);
  const [bodySize, setBodySize] = useState({ width: 0, sidebar: 0 });
  useLayoutEffect(() => {
    if (body === null || props.hidden || props.maximized) return;
    const sidebar = body.firstElementChild;
    const measure = () => {
      const width = body.getBoundingClientRect().width;
      const sidebarWidth = sidebar?.getBoundingClientRect().width ?? 0;
      setBodySize((previous) =>
        previous.width === width && previous.sidebar === sidebarWidth
          ? previous
          : { width, sidebar: sidebarWidth },
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    if (sidebar !== null) observer.observe(sidebar);
    return () => {
      observer.disconnect();
    };
  }, [body, props.hidden, props.maximized]);

  const available = bodySize.width > 0 ? bodySize.width - bodySize.sidebar : undefined;
  const shownWidth = clampPanelWidth(width, available);
  const overlay =
    !props.maximized &&
    bodySize.width > 0 &&
    panelOverlays(bodySize.width, bodySize.sidebar, shownWidth);
  const docked = !props.hidden && !overlay && !props.maximized;
  useLayoutEffect(() => {
    if (body === null || props.hidden || props.maximized) return;
    const root = document.documentElement;
    if (docked) root.style.setProperty("--panel-dock", `${shownWidth}px`);
    if (overlay && props.motion !== "closing") {
      body.style.setProperty("--panel-overlay-width", `${shownWidth}px`);
      body.setAttribute("data-panel-overlay", "");
    }
    return () => {
      root.style.removeProperty("--panel-dock");
      body.style.removeProperty("--panel-overlay-width");
      body.removeAttribute("data-panel-overlay");
    };
  }, [body, docked, overlay, props.hidden, props.maximized, props.motion, shownWidth]);

  return (
    <SidePanel
      {...props}
      overlay={overlay}
      width={shownWidth}
      onResize={(next, commit) => {
        const clamped = clampPanelWidth(next, available);
        setWidth(clamped);
        if (commit) prefs.update({ panelWidth: clamped });
      }}
    />
  );
}

/** 后台连接的序号：连接换了（后台重启）文件标签重读 */
const clientIds = new WeakMap<RpcClient, number>();
let clientSeq = 0;
function clientKey(client: RpcClient | undefined): string {
  if (client === undefined) return "none";
  let id = clientIds.get(client);
  if (id === undefined) {
    clientSeq += 1;
    id = clientSeq;
    clientIds.set(client, id);
  }
  return String(id);
}

/** describeSettings 里 shell 一行的生效值（种类名或可执行文件路径）；读不到当作 auto */
function shellSetting(items: readonly { key: string; effective?: string | undefined }[]) {
  return items.find((item) => item.key === "shell")?.effective;
}

/** 新增标签：选中的是新标签页时替换它，否则插在选中标签右边；顺带打开面板 */
function withTab(panel: SessionPanel, tab: PanelTab): SessionPanel {
  const index = panel.tabs.findIndex((t) => t.id === panel.activeId);
  const at = panel.tabs[index];
  let next: PanelTab[];
  if (at?.kind === "new") {
    next = panel.tabs.map((t) => (t.id === panel.activeId ? tab : t));
  } else {
    next = [...panel.tabs];
    next.splice(index < 0 ? next.length : index + 1, 0, tab);
  }
  return { ...panel, tabs: next, activeId: tab.id, open: true };
}

export interface SidePanelController {
  /**
   * 文件引用左键（默认打开方式 = Nocturne 面板）：在当前会话的文件标签里打开并定位；
   * 工作区内的 HTML 在浏览器标签里打开（有内置浏览器时）
   */
  openFile: (absolutePath: string, line?: number, ref?: { endLine?: number | undefined }) => void;
  /** 工作区内 HTML 左键会进浏览器标签：右键菜单另给「查看源码」 */
  previewsHtml: (absolutePath: string) => boolean;
  /** 「查看源码」：总在文件标签里打开 */
  viewSource: (absolutePath: string, line?: number) => void;
  /**
   * 模型回复里的链接选了「Nocturne 面板」（ADR-0078）：在当前会话面板新开浏览器标签，
   * 和地址栏同一个入口。没有内置浏览器、没有会话面板或地址不是 http(s) 时返回 false，
   * 调用方改用系统浏览器。
   */
  openUrl: (url: string) => boolean;
  /** 改动卡片「查看变更」 */
  viewChanges: (seq: number) => void;
  /**
   * 打开或切换到当前会话的 Ensemble 标签。
   * `board: true` 时直达留言板页签（/ensemble board、「查看留言板」等直接路由，ADR-0131 §6）。
   */
  openEnsemble: (options?: { board?: boolean | undefined }) => void;
  /** 打开或切换到指定会话（缺省当前会话）里某名 Ensemble 成员的会话标签 */
  openEnsembleMember: (
    member: { name: string; childSessionId: string },
    targetSessionId?: string,
  ) => void;
  /** 打开或切换到当前会话的组曲标签 */
  openSuite: () => void;
  /** 打开或切换到指定会话（缺省当前会话）里某条组曲线程的会话标签 */
  openSuiteThread: (
    thread: { threadId: string; childSessionId: string; title: string },
    targetSessionId?: string,
  ) => void;
  /** 打开或切换到指定会话（缺省当前会话）的某个页面标签并定位到指定版本（ADR-0109、ADR-0114） */
  openPage: (page: string, version?: number, targetSessionId?: string) => void;
  /** 实时收到当前会话面板页面新版本时按自动打开规则更新面板（ADR-0109） */
  onLivePanelPage: (targetSessionId: string, page: string) => void;
  /** 面板当前正在显示的页面与版本号；面板关闭或非页面标签时为 undefined */
  activePage: { page: string; version: number } | undefined;
  /** 打开或切换到指定会话（缺省当前会话）的 Open Artifact 隔离编辑器标签（ADR-0125） */
  openArtifact: (
    url: string,
    meta?: {
      title?: string | undefined;
      type?: string | undefined;
      sessionId?: string | undefined;
    },
  ) => void;
  /** 面板当前正在显示的 Open Artifact 稳定 URL；未打开或非作品标签时为 undefined */
  activeArtifactUrl: string | undefined;
  /** 关闭所有会话里对应 URL 的 Open Artifact 标签（如编辑器主动请求关闭） */
  closeArtifactByUrl: (url: string) => void;
  /** 更新已打开 Open Artifact 标签的标题/类型 */
  updateArtifactMetaByUrl: (
    url: string,
    meta: { title?: string | undefined; artifactType?: string | undefined },
  ) => void;
  /** daemon 重连或更新 origins 时同步所有存活的隔离视图来源白名单 */
  updateArtifactOrigins: (origins: string[]) => void;
  /** 供 Artifacts 库主区查看器复用的 Open Artifact 接口与最新来源白名单（ADR-0134） */
  artifactApi: ArtifactPaneApi | undefined;
  artifactOrigins: readonly string[] | undefined;
  artifactOriginsVersion: number;
  /** 仅接收实时轮次结束，回放时不能把当前分支的 PR 记到历史会话。 */
  onLiveTurnCompleted: (sessionId: string) => void;
  /** 实时收到带 ui 的 tool.completed 时打开/切换对应会话的插件标签并投递参数与结果 */
  onToolCompletedUi: (
    targetSessionId: string,
    payload: ToolCompletedPayload,
    toolInput: unknown,
    resolvedToolName?: string,
  ) => void;
  /** 对话里 task 行的「在面板中查看」；没有连着后台时 undefined（不显示按钮） */
  subagentLinks: SubagentLinks | undefined;
  bodyClass: string;
  mainClass: string;
  maximized: boolean;
  /** 面板正在显示 */
  shown: boolean;
  close: () => void;
  body: HTMLElement | null;
  /** .body 上的 ref：量宽度决定并排还是覆盖 */
  bodyRef: (node: HTMLDivElement | null) => void;
  /** 放在 .body 末尾：面板本身 */
  panel: ReactNode;
  /** 放在 .main 里：概览浮层、快速打开、标题栏按钮 */
  mainOverlays: ReactNode;
  /** 还有活着的 agent 标签的会话：这些会话空闲时也不能关（关会话会连带关掉标签） */
  agentSessions: ReadonlySet<string>;
}

export function useSidePanel({
  onToggleAssistantPanel,
  prefs,
  host,
  sessionId,
  active,
  sessionCwd,
  cachedView,
  sessions,
  openIds,
  loadDiff,
  editors,
  settingsOpen,
  plainKey,
  client,
  ensureClient,
  onResidentForked,
  images,
  fileLinks,
  shellKind,
  resolveAppIcon,
  resolveSiteIcon,
  suites,
  suitesVersion,
  onUpdateSuite,
  openDirectory,
  openLink,
  providersVersion,
  onAppMessage,
}: {
  /** 助理对话页（ADR-0147 修订第 6 节）：面板没打开时，面板快捷键开合助理面板 */
  onToggleAssistantPanel?: (() => void) | undefined;
  prefs: PrefsStore;
  host: DesktopHost;
  /** 面板所属的会话；首页和新建会话页为 null（没有面板） */
  sessionId: string | null;
  /** sessionId 对应的已打开会话；还在打开或后台已退出时 undefined */
  active: OpenConversation | undefined;
  /** 会话还没打开完时的工作目录（会话列表里的 cwd），终端用 */
  sessionCwd: string | undefined;
  cachedView?: OpenConversation["view"] | undefined;
  /** 最新的会话列表；还没拿到时 undefined。用来迁移旧标签、识别被删除的会话 */
  sessions: readonly { id: string; mtimeMs: number }[] | undefined;
  /** 打开着的会话：刚建好还没进列表时不当作被删除 */
  openIds: ReadonlySet<string>;
  loadDiff: (entry: OpenConversation, seq: number, path: string) => Promise<TurnChangeDiff>;
  editors: { vscode: boolean; cursor: boolean };
  /** 设置区盖住主区时概览浮层隐藏、Esc 归设置区 */
  settingsOpen: boolean;
  /** 普通对话的项目键：概览里显示「对话」而不是目录名 */
  plainKey: string | null;
  /** 当前后台连接；没连上时 undefined（文件标签等它连上再读） */
  client: RpcClient | undefined;
  /** 需要后台时拉起（终端取 shell 列表与 Shell 设置） */
  ensureClient: () => Promise<RpcClient>;
  onResidentForked?: SidePanelProps["onResidentForked"];
  /** 窗口级图片缓存（子代理视图的图片按 sha256 共用）；缺省时面板自己建一份 */
  images?: AttachmentImageSource | undefined;
  fileLinks?: FileLinkHooks | undefined;
  shellKind?: string | undefined;
  resolveAppIcon?: ((app: ApplicationTarget) => Promise<string | undefined>) | undefined;
  resolveSiteIcon?: ((site: string) => Promise<string | undefined>) | undefined;
  suites?: readonly SuiteRecord[] | undefined;
  suitesVersion?: number | undefined;
  onUpdateSuite?: ((input: UpdateSuiteInput) => Promise<SuiteRecord>) | undefined;
  openDirectory?: ((path: string) => Promise<void>) | undefined;
  /** 按「设置 › 浏览器」的链接打开方式打开；缺省用系统浏览器 */
  openLink?: ((url: string) => void) | undefined;
  providersVersion?: number | undefined;
  onAppMessage?: ((sessionId: string, text: string) => void) | undefined;
}): SidePanelController {
  const [overview, setOverview] = useState(() => prefs.get().overviewOpen === true);
  /** 本次运行里动过的会话面板；没动过的按偏好记录恢复（restored 缓存） */
  const [panels, setPanels] = useState<ReadonlyMap<string, SessionPanel>>(new Map());
  const restored = useRef(new Map<string, SessionPanel>());
  /** 迁移或清理改了偏好里的记录：清缓存后重渲染一次 */
  const [, setRecords] = useState(0);
  const [quickOpen, setQuickOpen] = useState(false);
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  /** 子代理标签的只读观察状态（每个 child 一个独立 SessionView）与目录查询 */
  const watcher = useMemo(() => new SubagentWatcher(), []);
  const directory = useMemo(() => new SubagentDirectory(), []);
  useSyncExternalStore(directory.subscribe, directory.getVersion);
  useEffect(() => {
    directory.revive();
    return () => {
      directory.dispose();
    };
  }, [directory]);
  useEffect(
    () => () => {
      watcher.dispose();
    },
    [watcher],
  );
  // 窗口没传图片缓存时（测试）面板自己建一份，并只回收自己建的
  const imageSource = useMemo(() => images ?? createAttachmentImageSource(), [images]);
  useEffect(
    () => () => {
      if (images === undefined) imageSource.dispose();
    },
    [imageSource, images],
  );

  const panelFor = useCallback(
    (id: string, map: ReadonlyMap<string, SessionPanel>): SessionPanel => {
      const live = map.get(id);
      if (live !== undefined) return live;
      let cached = restored.current.get(id);
      if (cached === undefined) {
        cached = restoreSessionPanel(prefs.get().panelSessions?.[id], newTabId);
        restored.current.set(id, cached);
      }
      return cached;
    },
    [prefs],
  );
  const current = sessionId === null ? undefined : panelFor(sessionId, panels);
  // ── agent 浏览器（第 5 轮）：外壳建的标签只在这里显示、布局与接管 ──
  const agentHost = host.agentBrowser;
  const agents = useMemo(() => new AgentBrowserStore(agentHost), [agentHost]);
  useSyncExternalStore(agents.subscribe, agents.getVersion);
  useEffect(() => {
    agents.start();
    return () => {
      agents.dispose();
    };
  }, [agents]);
  const agentSnapshot = agents.get();
  // 按内容记忆：快照每次推送都是新对象，集合不变时不重新通知会话列表
  const agentSessionKey = JSON.stringify(
    [
      ...new Set(agentSnapshot.tabs.filter((tab) => tab.live).map((tab) => tab.rootSessionId)),
    ].sort(),
  );
  const agentSessions = useMemo<ReadonlySet<string>>(
    () => new Set(JSON.parse(agentSessionKey) as string[]),
    [agentSessionKey],
  );
  const [agentSlot, setAgentSlot] = useState<{ tabId: string; bounds: BrowserBounds }>();
  const [presentTick, setPresentTick] = useState(0);
  const layoutVersion = useRef(0);
  /** agent 标签的位置与尺寸：可见的 agent 标签报给外壳，其余由外壳移到可见区外 */
  const onAgentSlot = useCallback((tabId: string, bounds: BrowserBounds) => {
    setAgentSlot((current) => {
      if (current === undefined) return { tabId, bounds };
      const same =
        current.tabId === tabId &&
        current.bounds.x === bounds.x &&
        current.bounds.y === bounds.y &&
        current.bounds.width === bounds.width &&
        current.bounds.height === bounds.height;
      return same ? current : { tabId, bounds };
    });
  }, []);
  /**
   * 设置页和首页一样没有面板（ADR-0060 修订 2026-10-18（三））：只是不显示、按钮和快捷键
   * 不可用，会话自己的面板状态不动，返回会话时原样恢复；终端照常挂着。
   */
  const hasPanel = sessionId !== null && !settingsOpen;
  /** 会话面板记录里的开关；显示与否还要看 hasPanel */
  const open = current?.open === true;
  const shown = open && hasPanel;
  const [maximizedSessionId, setMaximizedSessionId] = useState<string>();
  const maximized = shown && maximizedSessionId === sessionId;
  useLayoutEffect(() => {
    if (!open || maximizedSessionId !== sessionId) setMaximizedSessionId(undefined);
  }, [open, sessionId, maximizedSessionId]);
  // Only a change within the same conversation is an interactive open/close. Restoring a
  // conversation or entering/leaving settings must not replay the panel animation.
  const previousPanel = useRef({ sessionId, settingsOpen, shown });
  const [panelSnapshot, setPanelSnapshot] = useState<{ tabId: string; url: string }>();
  useEffect(
    () => () => {
      if (panelSnapshot !== undefined) URL.revokeObjectURL(panelSnapshot.url);
    },
    [panelSnapshot],
  );
  const [panelMotion, setPanelMotion] = useState<{
    sessionId: string;
    closing: boolean;
  }>();
  const motionTab = current?.tabs.find((tab) => tab.id === current.activeId);
  const nativeBrowser = motionTab?.kind === "browser";
  const canAnimate =
    sessionId !== null &&
    !settingsOpen &&
    maximizedSessionId !== sessionId &&
    motionAllowed() &&
    (!nativeBrowser || (motionTab.agent === undefined && panelSnapshot?.tabId === motionTab.id));
  const previous = previousPanel.current;
  const changing =
    previous.shown !== shown &&
    previous.sessionId === sessionId &&
    previous.settingsOpen === settingsOpen &&
    canAnimate;
  const motion = changing ? { sessionId, closing: !shown } : panelMotion;
  useLayoutEffect(() => {
    const previous = previousPanel.current;
    previousPanel.current = { sessionId, settingsOpen, shown };
    if (
      previous.shown === shown ||
      previous.sessionId !== sessionId ||
      previous.settingsOpen !== settingsOpen ||
      !canAnimate
    ) {
      setPanelMotion(undefined);
      return;
    }
    setPanelMotion({ sessionId, closing: !shown });
  }, [sessionId, settingsOpen, shown, canAnimate]);
  useEffect(() => {
    return subscribeMotionChange(() => {
      setPanelMotion(undefined);
    });
  }, []);
  const closing = motion?.sessionId === sessionId && motion.closing && !shown;
  const panelVisible = shown || closing;
  const tabs = useMemo(() => current?.tabs ?? [], [current]);
  const activeId = current?.activeId ?? "";
  /** 当前选中的是 agent 标签时，外壳里的对应标签信息 */
  const agentInfo = activeAgent(current);

  /** 改当前会话的面板；没有会话时什么都不做 */
  const update = useCallback(
    (fn: (panel: SessionPanel) => SessionPanel) => {
      if (sessionId === null) return;
      setPanels((map) => new Map(map).set(sessionId, fn(panelFor(sessionId, map))));
    },
    [sessionId, panelFor],
  );

  // 旧版可能记录了内嵌页面的面板标签。会话内容到齐后按第一版的显示方式清理。
  const pageView = active?.view ?? cachedView;
  const pages = pageView?.pages;
  const readCachedPage = useMemo(() => {
    if (sessionId === null || client === undefined) return undefined;
    return {
      readAttachment: (file: string) => client.runtime.readSessionAttachment({ sessionId, file }),
    };
  }, [client, sessionId]);
  useLayoutEffect(() => {
    if (pages === undefined || current === undefined) return;
    const inline = new Set(
      pages.filter((page) => page.display === "inline").map((page) => page.page),
    );
    const keep = (tab: PanelTab) => tab.kind !== "page" || !inline.has(tab.page);
    if (current.tabs.every(keep)) return;
    update((panel) => {
      const tabs = panel.tabs.filter(keep);
      const first = tabs[0];
      if (first === undefined) {
        const id = newTabId();
        return { ...panel, tabs: [{ id, kind: "new" }], activeId: id };
      }
      const activeId = tabs.find((tab) => tab.id === panel.activeId)?.id ?? first.id;
      return { ...panel, tabs, activeId };
    });
  }, [pages, current, update]);

  // ── agent 标签合进面板：当前会话按外壳状态增删改，别的会话里残留的清掉 ──
  useEffect(() => {
    const desired = agentTabsFor(agentSnapshot, sessionId);
    setPanels((map) => {
      let next: Map<string, SessionPanel> | undefined;
      for (const [id, panel] of map) {
        if (id === sessionId) continue;
        const cleaned = withoutAgentTabs(panel);
        if (cleaned !== panel) next = new Map(next ?? map).set(id, cleaned);
      }
      if (sessionId !== null) {
        const base = map.get(sessionId) ?? restored.current.get(sessionId);
        if (base !== undefined || desired.length > 0) {
          const panel = base ?? restoreSessionPanel(undefined, newTabId);
          const merged = syncAgentTabs(panel, desired);
          if (merged !== panel || base === undefined) {
            if (base !== undefined) restored.current.delete(sessionId);
            next = new Map(next ?? map).set(sessionId, merged);
          }
        }
      }
      return next ?? map;
    });
  }, [agentSnapshot, sessionId]);

  // `open` 在前台：切到 agent 的新标签，等布局送到外壳后确认（desktop-browser.md 第 6 节）
  useEffect(
    () =>
      agents.onPresent(({ tabId }) => {
        if (sessionId === null) return;
        const id = agentPanelTabId(tabId);
        setPresentTick((n) => n + 1);
        setPanels((map) => {
          const panel = syncAgentTabs(
            panelFor(sessionId, map),
            agentTabsFor(agents.get(), sessionId),
          );
          if (!panel.tabs.some((tab) => tab.id === id)) return map;
          return new Map(map).set(sessionId, { ...panel, open: true, activeId: id });
        });
      }),
    [agents, sessionId, panelFor],
  );

  // ── 持久化：动过的会话面板写回偏好（终端、新标签页不存） ──
  useEffect(() => {
    if (panels.size === 0) return;
    const stored = { ...(prefs.get().panelSessions ?? {}) };
    for (const [id, panel] of panels) stored[id] = storeSessionPanel(panel);
    prefs.update({ panelSessions: stored });
  }, [prefs, panels]);

  // ── 会话列表到了：一次性迁移旧全局标签；被删除的会话结束终端、清掉记录 ──
  /** 本次运行里出现在会话列表里的会话：再从列表里消失就是被删了（vanishedSessions） */
  const seenIds = useRef(new Set<string>());
  useEffect(() => {
    if (sessions === undefined) return;
    const p = prefs.get();
    let stored = p.panelSessions ?? {};
    if (p.panelSessionsMigrated !== true) {
      stored = migrateGlobalPanel(
        { tabs: p.panelTabs, activeTab: p.panelActiveTab, open: p.panelOpen },
        sessions,
        stored,
      );
      restored.current.clear();
      setRecords((n) => n + 1);
      prefs.update({
        panelSessions: stored,
        panelSessionsMigrated: true,
        panelTabs: undefined,
        panelActiveTab: undefined,
        panelOpen: undefined,
      });
    }
    for (const s of sessions) seenIds.current.add(s.id);
    const gone = vanishedSessions(
      [...Object.keys(stored), ...Object.keys(p.todosCollapsedSessions ?? {}), ...panels.keys()],
      sessions,
      seenIds.current,
      openIds,
      sessionId,
    );
    if (gone.length === 0) return;
    for (const id of gone) {
      restored.current.delete(id);
      seenIds.current.delete(id);
      watcher.releaseParent(id);
    }
    // 卸载它们的终端标签即结束进程（TerminalSession.dispose）
    setPanels((map) => {
      if (!gone.some((id) => map.has(id))) return map;
      const next = new Map(map);
      for (const id of gone) next.delete(id);
      return next;
    });
    const removed = new Set(gone);
    const latest = prefs.get();
    const rest = Object.fromEntries(
      Object.entries(latest.panelSessions ?? {}).filter(([id]) => !removed.has(id)),
    );
    const todoEntries = Object.entries(latest.todosCollapsedSessions ?? {}).filter(
      ([id]) => !removed.has(id),
    );
    prefs.update({
      panelSessions: rest,
      ...(latest.todosCollapsedSessions !== undefined
        ? {
            todosCollapsedSessions:
              todoEntries.length > 0 ? Object.fromEntries(todoEntries) : undefined,
          }
        : {}),
    });
    // panels / openIds / sessionId 变化不重跑：只在拿到新列表时比对
  }, [sessions, prefs, watcher]);

  // 浏览器池在后面才建好，这里经 ref 取
  const poolRef = useRef<BrowserPool | undefined>(undefined);
  const activeTabRef = useRef<string | undefined>(undefined);
  activeTabRef.current = current?.activeId;
  /**
   * 显示中的网页要被收起或换走时：先等它藏好再改界面。主界面重排在同一帧完成，
   * 原生 webview 走异步命令，不先藏就会在对话区或别的标签上多留一帧
   */
  const hideBrowserThen = useCallback((apply: () => void) => {
    const pool = poolRef.current;
    if (pool === undefined) apply();
    else void pool.hideShown().then(apply);
  }, []);
  const setPanelOpen = useCallback(
    (next: boolean) => {
      const apply = () => {
        update((panel) => ({ ...panel, open: next }));
      };
      if (next) apply();
      else {
        const tab = current?.tabs.find((tab) => tab.id === current.activeId);
        const pool = poolRef.current;
        if (
          tab?.kind !== "browser" ||
          tab.agent !== undefined ||
          pool === undefined ||
          !motionAllowed()
        ) {
          hideBrowserThen(apply);
          return;
        }
        // Decode and paint the same screenshot placeholder used for overlay occlusion before hiding.
        void (async () => {
          let url: string | undefined;
          let timer: number | undefined;
          try {
            const png = await Promise.race([
              pool.capture(tab.id),
              new Promise<undefined>((resolve) => {
                timer = window.setTimeout(resolve, 300);
              }),
            ]);
            if (png !== undefined) {
              url = URL.createObjectURL(new Blob([png as BlobPart], { type: "image/png" }));
              const image = new Image();
              image.src = url;
              await image.decode();
              setPanelSnapshot({ tabId: tab.id, url });
              await new Promise<void>((resolve) =>
                requestAnimationFrame(() => {
                  requestAnimationFrame(() => {
                    resolve();
                  });
                }),
              );
            } else setPanelSnapshot(undefined);
          } catch {
            if (url !== undefined) URL.revokeObjectURL(url);
            setPanelSnapshot(undefined);
          } finally {
            clearTimeout(timer);
          }
          await pool.hideShown();
          apply();
        })();
      }
    },
    [update, hideBrowserThen, current],
  );
  const setOverviewOpen = useCallback(
    (next: boolean) => {
      setOverview(next);
      prefs.update({ overviewOpen: next });
    },
    [prefs],
  );

  // ── 标签操作（都作用于当前会话） ──
  /** 新增标签：选中的是新标签页时替换它，否则插在选中标签右边；顺带打开面板 */
  const placeTab = useCallback(
    (tab: PanelTab) => {
      update((panel) => withTab(panel, tab));
    },
    [update],
  );
  const newTab = useCallback(() => {
    update((panel) => {
      const id = newTabId();
      const index = panel.tabs.findIndex((t) => t.id === panel.activeId);
      const next = [...panel.tabs];
      next.splice(index < 0 ? next.length : index + 1, 0, { id, kind: "new" });
      return { ...panel, tabs: next, activeId: id, open: true };
    });
  }, [update]);
  // ── MCP Apps 插件面板状态（ADR-0101 第 5、6 节） ──
  const [appSurfaces, setAppSurfaces] = useState<SessionAppSurface[]>([]);
  const appSurfacesRef = useRef<SessionAppSurface[]>([]);
  appSurfacesRef.current = appSurfaces;
  const [pluginsById, setPluginsById] = useState<ReadonlyMap<string, PluginOverview> | null>(null);
  const pluginsByIdRef = useRef<ReadonlyMap<string, PluginOverview> | null>(null);
  pluginsByIdRef.current = pluginsById;
  const [appDeliveries, setAppDeliveries] = useState<ReadonlyMap<string, McpAppToolDelivery>>(
    () => new Map(),
  );
  const [appOpenSeqs, setAppOpenSeqs] = useState<ReadonlyMap<string, number>>(() => new Map());
  const appDeliverySeqRef = useRef(1);
  const appTeardownsRef = useRef(new Map<string, (reason: string) => Promise<void>>());
  const registerAppTeardown = useCallback(
    (tabId: string, fn: (reason: string) => Promise<void>) => {
      appTeardownsRef.current.set(tabId, fn);
      return () => {
        if (appTeardownsRef.current.get(tabId) === fn) {
          appTeardownsRef.current.delete(tabId);
        }
      };
    },
    [],
  );

  // 会话切换、插件配置变更或离开设置页时刷新当前会话可用 surface 与插件状态
  const activeSession = active?.session;
  useEffect(() => {
    if (activeSession === undefined || settingsOpen) {
      if (activeSession === undefined) {
        setAppSurfaces((prev) => (prev.length === 0 ? prev : []));
      }
      return;
    }
    let alive = true;
    if (typeof activeSession.listAppSurfaces === "function") {
      void activeSession
        .listAppSurfaces()
        .then((list) => {
          if (alive) setAppSurfaces(list);
        })
        .catch(() => {
          if (alive) setAppSurfaces((prev) => (prev.length === 0 ? prev : []));
        });
    } else {
      setAppSurfaces((prev) => (prev.length === 0 ? prev : []));
    }
    if (client !== undefined && typeof client.runtime.describePlugins === "function") {
      void client.runtime
        .describePlugins()
        .then((desc) => {
          if (alive) setPluginsById(new Map(desc.plugins.map((p) => [p.id, p])));
        })
        .catch(() => undefined);
    }
    return () => {
      alive = false;
    };
  }, [activeSession, client, providersVersion, settingsOpen]);

  const resolveAppTabMeta = useCallback(
    (
      tab: Pick<AppTab, "pluginId" | "surface" | "resourceUri" | "title" | "icon">,
    ): { title: string; icon?: string | undefined; disabled?: boolean | undefined } => {
      const matched = appSurfaces.find(
        (s) =>
          s.pluginId === tab.pluginId &&
          (tab.surface !== undefined ? s.id === tab.surface : s.resourceUri === tab.resourceUri),
      );
      const plugin = pluginsById?.get(tab.pluginId);
      const title =
        matched?.title ??
        (tab.surface !== undefined
          ? plugin?.surfaces?.find((s) => s.id === tab.surface)?.title
          : undefined) ??
        plugin?.displayName ??
        plugin?.name ??
        tab.title;
      const icon = matched?.icon ?? plugin?.icon ?? tab.icon;
      const disabled = pluginsById !== null ? plugin?.state !== "on" : undefined;
      return {
        title,
        ...(icon !== undefined ? { icon } : {}),
        ...(disabled !== undefined ? { disabled } : {}),
      };
    },
    [appSurfaces, pluginsById],
  );

  const onToolCompletedUi = useCallback<SidePanelController["onToolCompletedUi"]>(
    (targetSessionId, payload, toolInput, resolvedToolName) => {
      const ui = payload.ui;
      if (ui === undefined) return;
      const surfaces = appSurfacesRef.current;
      const plugins = pluginsByIdRef.current;
      const matched = surfaces.find(
        (s) =>
          s.pluginId === ui.pluginId &&
          (ui.surface !== undefined ? s.id === ui.surface : s.resourceUri === ui.resourceUri),
      );
      const plugin = plugins?.get(ui.pluginId);
      const title =
        matched?.title ??
        (ui.surface !== undefined
          ? plugin?.surfaces?.find((s) => s.id === ui.surface)?.title
          : undefined) ??
        plugin?.displayName ??
        plugin?.name ??
        ui.surface ??
        ui.pluginId;
      const icon = matched?.icon ?? plugin?.icon;
      const targetKey = appTabKey({
        pluginId: ui.pluginId,
        surface: ui.surface,
        resourceUri: ui.resourceUri,
      });
      const deliveryKey = `${targetSessionId}\0${targetKey}`;
      const seq = appDeliverySeqRef.current++;
      const delivery = deliveryFromToolCompleted(payload, toolInput, seq);
      const persistedOpenCall = openCallFromToolCompleted(
        matched,
        ui.serverId,
        resolvedToolName ?? payload.name,
        payload.status,
        toolInput,
      );
      const isCurrent = targetSessionId === sessionId;
      const applyTo = (panel: SessionPanel): SessionPanel => {
        const existing = panel.tabs.find(
          (t): t is AppTab => t.kind === "app" && appTabKey(t) === targetKey,
        );
        if (existing !== undefined) {
          return {
            ...panel,
            open: isCurrent ? true : panel.open,
            activeId: existing.id,
            tabs: panel.tabs.map((t) =>
              t.id === existing.id
                ? {
                    ...existing,
                    serverId: ui.serverId,
                    resourceUri: ui.resourceUri,
                    title,
                    ...(icon !== undefined ? { icon } : {}),
                    ...(persistedOpenCall !== undefined ? { openCall: persistedOpenCall } : {}),
                  }
                : t,
            ),
          };
        }
        const created: AppTab = {
          id: newTabId(),
          kind: "app",
          pluginId: ui.pluginId,
          serverId: ui.serverId,
          ...(ui.surface !== undefined ? { surface: ui.surface } : {}),
          resourceUri: ui.resourceUri,
          title,
          ...(icon !== undefined ? { icon } : {}),
          ...(persistedOpenCall !== undefined ? { openCall: persistedOpenCall } : {}),
        };
        const next = withTab(panel, created);
        return isCurrent ? next : { ...next, open: panel.open };
      };
      const commit = () => {
        setPanels((map) => {
          const nextPanel = applyTo(panelFor(targetSessionId, map));
          return new Map(map).set(targetSessionId, nextPanel);
        });
        setAppDeliveries((prev) => new Map(prev).set(deliveryKey, delivery));
      };
      if (isCurrent) hideBrowserThen(commit);
      else commit();
    },
    [sessionId, hideBrowserThen, panelFor],
  );

  const closeTab = useCallback(
    (id: string) => {
      const closing = tabs.find((t) => t.id === id);
      if (closing?.kind === "subagent" && sessionId !== null) {
        // 关标签就退订并丢弃它的视图（只是切走时才保留）
        watcher.release(sessionId, closing.childSessionId);
      }
      // agent 标签的 webview 在外壳里：先让外壳关，再移除本地标签
      if (closing?.kind === "browser" && closing.agent !== undefined) {
        void agents.control(closing.agent.tabId, "close");
      }
      const apply = () => {
        if (closing?.kind === "app" && sessionId !== null) {
          const key = `${sessionId}\0${appTabKey(closing)}`;
          setAppDeliveries((prev) => {
            if (!prev.has(key)) return prev;
            const next = new Map(prev);
            next.delete(key);
            return next;
          });
          setAppOpenSeqs((prev) => {
            if (!prev.has(key)) return prev;
            const next = new Map(prev);
            next.delete(key);
            return next;
          });
        }
        update((panel) => {
          const rest = panel.tabs.filter((t) => t.id !== id);
          if (rest.length === 0) {
            // 关掉最后一个标签：留一个新标签页，面板不收起
            const fresh = newTabId();
            return { ...panel, tabs: [{ id: fresh, kind: "new" }], activeId: fresh };
          }
          return {
            ...panel,
            tabs: rest,
            activeId: nextActiveAfterClose(panel.tabs, id, panel.activeId) ?? rest[0]?.id ?? "",
          };
        });
      };
      if (closing?.kind === "app") {
        const teardown = appTeardownsRef.current.get(id);
        if (teardown !== undefined) {
          void teardown("tab-closed").finally(() => {
            if (id === activeTabRef.current) hideBrowserThen(apply);
            else apply();
          });
          return;
        }
      }
      if (id === activeTabRef.current) hideBrowserThen(apply);
      else apply();
    },
    [tabs, sessionId, watcher, update, hideBrowserThen, agents],
  );
  const activate = useCallback(
    (id: string) => {
      const apply = () => {
        update((panel) => ({ ...panel, activeId: id }));
      };
      if (id === activeTabRef.current) apply();
      else hideBrowserThen(apply);
    },
    [update, hideBrowserThen],
  );
  /** 接管 / 交给 agent：外壳执行，结果经 watch 快照回来 */
  const agentControl = useCallback(
    (tabId: string, action: "takeover" | "return") => {
      void agents.control(tabId, action);
    },
    [agents],
  );
  /** 网页脚本对话框的确定 / 取消：外壳答复后，横幅随快照消失 */
  const agentDialog = useCallback(
    (tabId: string, accept: boolean, text?: string) => {
      void agents.answerDialog(tabId, accept, text);
    },
    [agents],
  );
  const openChanges = useCallback(
    (seq?: number) => {
      const existing = tabs.find((t) => t.kind === "changes");
      if (existing !== undefined) {
        update((panel) => ({
          ...panel,
          open: true,
          activeId: existing.id,
          tabs: panel.tabs.map((t) =>
            t.id === existing.id && t.kind === "changes"
              ? { ...t, focusSeq: seq, focusNonce: (t.focusNonce ?? 0) + 1 }
              : t,
          ),
        }));
        return;
      }
      placeTab({ id: newTabId(), kind: "changes", focusSeq: seq, focusNonce: 1 });
    },
    [tabs, update, placeTab],
  );
  const openFileTab = useCallback(
    (file: Omit<FileTab, "id" | "kind" | "focusNonce">) => {
      const existing = tabs.find(
        (t): t is FileTab => t.kind === "file" && samePath(t.absolutePath, file.absolutePath),
      );
      if (existing !== undefined) {
        update((panel) => ({
          ...panel,
          open: true,
          activeId: existing.id,
          recent: pushRecent(panel.recent, file.absolutePath),
          tabs: panel.tabs.map((t) =>
            t.id === existing.id && t.kind === "file"
              ? {
                  ...t,
                  line: file.line,
                  endLine: file.endLine,
                  focusNonce: (t.focusNonce ?? 0) + 1,
                }
              : t,
          ),
        }));
        return;
      }
      placeTab({ id: newTabId(), kind: "file", ...file, focusNonce: 1 });
      // Ctrl+P 空查询时排在前面
      update((panel) => ({ ...panel, recent: pushRecent(panel.recent, file.absolutePath) }));
    },
    [tabs, update, placeTab],
  );

  const currentWorkspace =
    active?.view.currentCwd ??
    active?.workspace ??
    cachedView?.currentCwd ??
    (cachedView !== undefined ? sessionCwd : undefined);
  const viewSource = useCallback<SidePanelController["viewSource"]>(
    (absolutePath, line) => {
      // 工作区外的文件不记工作区：标签显示所在目录名
      const workspace =
        currentWorkspace !== undefined && relativeTo(currentWorkspace, absolutePath) !== undefined
          ? currentWorkspace
          : undefined;
      openFileTab({ absolutePath, workspace, line });
    },
    [currentWorkspace, openFileTab],
  );
  const previewsHtml = useCallback(
    (absolutePath: string) =>
      host.browsers !== undefined &&
      isHtmlPath(absolutePath) &&
      currentWorkspace !== undefined &&
      relativeTo(currentWorkspace, absolutePath) !== undefined,
    [host.browsers, currentWorkspace],
  );
  const openBrowser = useCallback(
    (url: string) => {
      placeTab({ id: newTabId(), kind: "browser", url });
    },
    [placeTab],
  );
  /** 本地 HTML：已有标签在显示它就切过去，否则新开 */
  const openHtml = useCallback(
    (absolutePath: string) => {
      const existing = browserTabShowing(tabs, absolutePath);
      if (existing === undefined) {
        openBrowser(fileUrl(absolutePath));
        return;
      }
      const apply = () => {
        update((panel) => ({ ...panel, open: true, activeId: existing.id }));
      };
      if (existing.id === activeTabRef.current) apply();
      else hideBrowserThen(apply);
    },
    [tabs, openBrowser, update, hideBrowserThen],
  );
  const openFile = useCallback<SidePanelController["openFile"]>(
    (absolutePath, line, ref) => {
      const matched = matchSurfaceForFile(appSurfacesRef.current, absolutePath);
      if (matched?.open !== undefined && activeSession !== undefined && sessionId !== null) {
        const openTool = matched.open.tool;
        const openArgs: Record<string, unknown> = { path: absolutePath };
        const targetKey = appTabKey({
          pluginId: matched.pluginId,
          surface: matched.id,
          resourceUri: matched.resourceUri,
        });
        const deliveryKey = `${sessionId}\0${targetKey}`;
        const openSeq = appDeliverySeqRef.current++;
        hideBrowserThen(() => {
          update((panel) => {
            const existing = panel.tabs.find(
              (t): t is AppTab => t.kind === "app" && appTabKey(t) === targetKey,
            );
            if (existing !== undefined) {
              return {
                ...panel,
                open: true,
                activeId: existing.id,
                tabs: panel.tabs.map((t) =>
                  t.id === existing.id
                    ? {
                        ...existing,
                        serverId: matched.serverId,
                        resourceUri: matched.resourceUri,
                        title: matched.title,
                        ...(matched.icon !== undefined ? { icon: matched.icon } : {}),
                        openCall: { tool: openTool, arguments: openArgs },
                      }
                    : t,
                ),
              };
            }
            const created: AppTab = {
              id: newTabId(),
              kind: "app",
              pluginId: matched.pluginId,
              serverId: matched.serverId,
              surface: matched.id,
              resourceUri: matched.resourceUri,
              title: matched.title,
              ...(matched.icon !== undefined ? { icon: matched.icon } : {}),
              openCall: { tool: openTool, arguments: openArgs },
            };
            return withTab(panel, created);
          });
          setAppOpenSeqs((prev) => new Map(prev).set(deliveryKey, openSeq));
        });
        return;
      }
      if (previewsHtml(absolutePath)) {
        openHtml(absolutePath);
        return;
      }
      const workspace =
        currentWorkspace !== undefined && relativeTo(currentWorkspace, absolutePath) !== undefined
          ? currentWorkspace
          : undefined;
      openFileTab({ absolutePath, workspace, line, endLine: ref?.endLine });
    },
    [
      activeSession,
      currentWorkspace,
      hideBrowserThen,
      openFileTab,
      openHtml,
      previewsHtml,
      sessionId,
      update,
    ],
  );

  // ── 子代理（ADR-0060 第 6 节与修订（五））──
  const runtime = client?.runtime;
  const [subagentCancelError, setSubagentCancelError] = useState<string>();
  const [retainedWorktrees, setRetainedWorktrees] = useState<
    Awaited<ReturnType<NonNullable<typeof runtime>["listSubagentWorktrees"]>>
  >([]);
  const [deletingWorktree, setDeletingWorktree] = useState<(typeof retainedWorktrees)[number]>();
  useEffect(() => {
    if (!runtime || !sessionId) {
      setRetainedWorktrees([]);
      return;
    }
    // 进入会话与每次打开概览时查一次（ADR-0075 §7）
    let active = true;
    void runtime
      .listSubagentWorktrees({ parentSessionId: sessionId })
      .then((records) => {
        if (active) setRetainedWorktrees(records);
      })
      .catch((cause: unknown) => {
        if (active) setSubagentCancelError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      active = false;
    };
  }, [runtime, sessionId, overview]);
  const hasSession = active !== undefined;
  const [documentVisible, setDocumentVisible] = useState(
    () =>
      typeof document === "undefined" ||
      (document.visibilityState !== "hidden" && document.hasFocus()),
  );
  useEffect(() => {
    const onChange = () => {
      setDocumentVisible(document.visibilityState !== "hidden" && document.hasFocus());
    };
    const onBlur = () => {
      setDocumentVisible(false);
    };
    document.addEventListener("visibilitychange", onChange);
    window.addEventListener("focus", onChange);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("visibilitychange", onChange);
      window.removeEventListener("focus", onChange);
      window.removeEventListener("blur", onBlur);
    };
  }, []);
  const view = active?.view;
  const pollNeeded =
    view !== undefined &&
    (unsettledBuiltinTasks(view) > 0 || view.pendingSubagentPermissions.length > 0);
  // 目录只在「当前会话、窗口可见、不在设置里、连着后台」时查询，其余一概停止并丢弃在途响应
  useEffect(() => {
    directory.setContext({
      runtime,
      sessionId: hasSession ? sessionId : null,
      visible: documentVisible,
      settingsOpen,
      pollNeeded,
    });
  }, [directory, runtime, hasSession, sessionId, documentVisible, settingsOpen, pollNeeded]);
  // 父 task 的 started / progress / completed 触发合并查询；不解析 progress 文本
  useEffect(() => {
    if (client === undefined || !hasSession || sessionId === null) return;
    const taskCalls = new Set<string>();
    for (const entry of view?.entries ?? []) {
      if (isTaskEntry(entry) && entry.status === "running") taskCalls.add(entry.callId);
    }
    return client.onEvent((id, event) => {
      if (id !== sessionId) return;
      if (event.type === "tool.started" && event.payload.name === "task") {
        taskCalls.add(event.payload.callId);
        directory.trigger();
      } else if (event.type === "tool.completed" && event.payload.name === "task") {
        taskCalls.delete(event.payload.callId);
        directory.trigger();
      } else if (event.type === "tool.progress" && taskCalls.has(event.payload.callId)) {
        directory.trigger();
      } else if (event.type === "subagent.permissions" && event.payload.pending.length > 0) {
        directory.trigger();
      }
    });
    // view 在原地变化；这里只在换会话/连接时按当时的运行中 task 初始化
  }, [client, hasSession, sessionId, directory]);
  const summaries = directory.summaries;
  /** 打开（或切到）一个子代理的标签；同一 child 在父会话内只有一个标签 */
  const openSubagent = useCallback(
    (summary: SubagentSummary) => {
      const existing = subagentTabFor(tabs, summary.childSessionId);
      const apply = () => {
        update((panel) => {
          const found = subagentTabFor(panel.tabs, summary.childSessionId);
          if (found !== undefined) return { ...panel, open: true, activeId: found.id };
          const tab: SubagentTab = {
            id: newTabId(),
            kind: "subagent",
            childSessionId: summary.childSessionId,
            parentCallId: summary.callId,
            profile: summary.profile,
            taskSummary: summary.taskSummary,
          };
          return withTab(panel, tab);
        });
      };
      // 由浏览器切过来：先藏起显示中的网页再改界面（第 3 轮安全规则）
      if (existing !== undefined && existing.id === activeTabRef.current) apply();
      else hideBrowserThen(apply);
    },
    [tabs, update, hideBrowserThen],
  );
  const openShell = (task: BackgroundShellTask) => {
    hideBrowserThen(() => {
      update((panel) => {
        const found = panel.tabs.find((tab) => tab.kind === "shell" && tab.taskId === task.taskId);
        if (found) return { ...panel, open: true, activeId: found.id };
        return withTab(panel, {
          id: newTabId(),
          kind: "shell",
          taskId: task.taskId,
          name: task.name,
          command: task.command,
        });
      });
    });
  };
  // ADR-0131 §6：通用入口打开落在「概览」页签；board:true（/ensemble board 等）直达留言板
  // seen：通用入口打开时标记当前 nonce 已消费，关掉合奏标签后再从通用入口打开（新挂载）仍落在概览
  const [ensembleBoard, setEnsembleBoard] = useState({ nonce: 0, seen: 0 });
  const openEnsemble = useCallback(
    (options?: { board?: boolean | undefined }) => {
      setEnsembleBoard((value) =>
        options?.board === true
          ? { ...value, nonce: value.nonce + 1 }
          : value.seen === value.nonce
            ? value
            : { ...value, seen: value.nonce },
      );
      hideBrowserThen(() => {
        update((panel) => {
          const found = panel.tabs.find((tab) => tab.kind === "ensemble");
          if (found) return { ...panel, open: true, activeId: found.id };
          return withTab(panel, { id: newTabId(), kind: "ensemble" });
        });
      });
    },
    [hideBrowserThen, update],
  );
  const openPage = useCallback(
    (page: string, version?: number, targetSessionId?: string) => {
      const target = targetSessionId ?? sessionId;
      if (target === null) return;
      const latestVersion =
        target === sessionId
          ? pages?.find((item) => item.page === page)?.versions.at(-1)?.version
          : undefined;
      const nextVersion =
        version !== undefined && (latestVersion === undefined || version < latestVersion)
          ? version
          : undefined;
      const applyTo = (panel: SessionPanel): SessionPanel => {
        const found = panel.tabs.find(
          (tab): tab is PageTab => tab.kind === "page" && tab.page === page,
        );
        if (found !== undefined) {
          return {
            ...panel,
            open: true,
            activeId: found.id,
            tabs: panel.tabs.map((tab) =>
              tab.id === found.id ? { ...found, version: nextVersion } : tab,
            ),
          };
        }
        return withTab(panel, {
          id: newTabId(),
          kind: "page",
          page,
          ...(nextVersion !== undefined ? { version: nextVersion } : {}),
        });
      };
      if (target === sessionId) {
        hideBrowserThen(() => {
          update(applyTo);
        });
      } else {
        setPanels((map) => new Map(map).set(target, applyTo(panelFor(target, map))));
      }
    },
    [sessionId, pages, hideBrowserThen, update, panelFor],
  );
  const onLivePanelPage = useCallback(
    (targetSessionId: string, page: string) => {
      if (targetSessionId !== sessionId) return;
      hideBrowserThen(() => {
        update((panel) => {
          const found = panel.tabs.find(
            (tab): tab is PageTab => tab.kind === "page" && tab.page === page,
          );
          // 标签已打开且停在旧版本时，不强行跳到最新版（N 照常随 SessionView 加一）
          if (panel.open && found?.version !== undefined) {
            return panel;
          }
          if (found !== undefined) {
            return {
              ...panel,
              open: true,
              activeId: found.id,
              tabs: panel.tabs.map((tab) =>
                tab.id === found.id ? { ...found, version: undefined } : tab,
              ),
            };
          }
          return withTab(panel, { id: newTabId(), kind: "page", page });
        });
      });
    },
    [sessionId, hideBrowserThen, update],
  );
  const selectPageVersion = useCallback(
    (tabId: string, version: number | undefined) => {
      update((panel) => ({
        ...panel,
        tabs: panel.tabs.map((tab) =>
          tab.id === tabId && tab.kind === "page" ? { ...tab, version } : tab,
        ),
      }));
    },
    [update],
  );
  const activePage = useMemo(() => {
    if (!shown || pages === undefined) return undefined;
    const activeTab = current.tabs.find((tab) => tab.id === current.activeId);
    if (activeTab?.kind !== "page") return undefined;
    const found = pages.find((item) => item.page === activeTab.page);
    const latest = found?.versions.at(-1);
    if (found === undefined || latest === undefined) return undefined;
    const version =
      activeTab.version !== undefined && found.versions.some((v) => v.version === activeTab.version)
        ? activeTab.version
        : latest.version;
    return { page: found.page, version };
  }, [shown, pages, current]);

  // ── Open Artifact 隔离编辑器标签（ADR-0125） ──
  const [artifactOriginsState, setArtifactOriginsState] = useState<{
    origins: string[];
    version: number;
  }>({ origins: [], version: 0 });

  const updateArtifactOrigins = useCallback((origins: string[]) => {
    setArtifactOriginsState((prev) => ({ origins, version: prev.version + 1 }));
  }, []);

  const openArtifact = useCallback(
    (
      url: string,
      meta?: {
        title?: string | undefined;
        type?: string | undefined;
        sessionId?: string | undefined;
      },
    ) => {
      url = stableOpenArtifactUrl(url);
      const target = meta?.sessionId ?? sessionId;
      if (target === null) return;
      const applyTo = (panel: SessionPanel): SessionPanel => {
        const found = panel.tabs.find(
          (tab): tab is ArtifactTab => tab.kind === "artifact" && tab.url === url,
        );
        if (found !== undefined) {
          return {
            ...panel,
            open: true,
            activeId: found.id,
            tabs: panel.tabs.map((tab) =>
              tab.id === found.id
                ? {
                    ...found,
                    ...(meta?.title !== undefined && meta.title !== ""
                      ? { title: meta.title }
                      : {}),
                    ...(meta?.type !== undefined && meta.type !== ""
                      ? { artifactType: meta.type }
                      : {}),
                  }
                : tab,
            ),
          };
        }
        return withTab(panel, {
          id: newTabId(),
          kind: "artifact",
          url,
          title: meta?.title !== undefined && meta.title !== "" ? meta.title : url,
          artifactType: meta?.type !== undefined && meta.type !== "" ? meta.type : "artifact",
        });
      };
      if (target === sessionId) {
        hideBrowserThen(() => {
          update(applyTo);
        });
      } else {
        setPanels((map) => new Map(map).set(target, applyTo(panelFor(target, map))));
      }
    },
    [sessionId, hideBrowserThen, update, panelFor],
  );

  const closeArtifactByUrl = useCallback((url: string) => {
    url = stableOpenArtifactUrl(url);
    setPanels((map) => {
      let changed = false;
      const next = new Map(map);
      for (const [sid, panel] of map) {
        const target = panel.tabs.find(
          (tab): tab is ArtifactTab => tab.kind === "artifact" && tab.url === url,
        );
        if (target === undefined) continue;
        changed = true;
        const remaining = panel.tabs.filter((tab) => tab.id !== target.id);
        if (remaining.length === 0) {
          const freshId = newTabId();
          next.set(sid, {
            ...panel,
            open: false,
            tabs: [{ id: freshId, kind: "new" }],
            activeId: freshId,
          });
        } else {
          const activeId =
            panel.activeId === target.id
              ? (nextActiveAfterClose(panel.tabs, target.id, panel.activeId) ??
                remaining[0]?.id ??
                panel.activeId)
              : panel.activeId;
          next.set(sid, { ...panel, tabs: remaining, activeId });
        }
      }
      return changed ? next : map;
    });
  }, []);

  const updateArtifactMetaByUrl = useCallback(
    (url: string, meta: { title?: string | undefined; artifactType?: string | undefined }) => {
      url = stableOpenArtifactUrl(url);
      setPanels((map) => {
        let changed = false;
        const next = new Map(map);
        for (const [sid, panel] of map) {
          if (!panel.tabs.some((tab) => tab.kind === "artifact" && tab.url === url)) continue;
          changed = true;
          next.set(sid, {
            ...panel,
            tabs: panel.tabs.map((tab) =>
              tab.kind === "artifact" && tab.url === url
                ? {
                    ...tab,
                    ...(meta.title !== undefined && meta.title !== "" ? { title: meta.title } : {}),
                    ...(meta.artifactType !== undefined && meta.artifactType !== ""
                      ? { artifactType: meta.artifactType }
                      : {}),
                  }
                : tab,
            ),
          });
        }
        return changed ? next : map;
      });
    },
    [],
  );

  const updateArtifactTabMeta = useCallback(
    (tabId: string, meta: { title?: string | undefined; artifactType?: string | undefined }) => {
      update((panel) => ({
        ...panel,
        tabs: panel.tabs.map((tab) =>
          tab.id === tabId && tab.kind === "artifact"
            ? {
                ...tab,
                ...(meta.title !== undefined && meta.title !== "" ? { title: meta.title } : {}),
                ...(meta.artifactType !== undefined && meta.artifactType !== ""
                  ? { artifactType: meta.artifactType }
                  : {}),
              }
            : tab,
        ),
      }));
    },
    [update],
  );

  const activeArtifactUrl = useMemo(() => {
    if (!shown) return undefined;
    const activeTab = current.tabs.find((tab) => tab.id === current.activeId);
    return activeTab?.kind === "artifact" ? activeTab.url : undefined;
  }, [shown, current]);

  const artifactApi = useMemo(() => {
    if (client === undefined) return undefined;
    return {
      openView: (url: string, theme: { scheme: "light" | "dark"; accent?: string | undefined }) =>
        client.runtime.openArtifactView({ url, theme }),
      closeView: (view: string) => client.runtime.closeOpenArtifactView({ view }),
      setTheme: (theme: { scheme: "light" | "dark"; accent?: string | undefined }) =>
        client.runtime.setOpenArtifactTheme({ theme }),
      resolveLocalUrl: (url: string) => client.runtime.resolveLocalArtifactUrl({ url }),
    };
  }, [client]);
  const openEnsembleMember = useCallback(
    (member: { name: string; childSessionId: string }, targetSessionId?: string) => {
      const target = targetSessionId ?? sessionId;
      if (target === null) return;
      const applyTo = (panel: SessionPanel): SessionPanel => {
        const found = panel.tabs.find(
          (tab) => tab.kind === "ensemble_member" && tab.childSessionId === member.childSessionId,
        );
        if (found) return { ...panel, open: true, activeId: found.id };
        return withTab(panel, {
          id: newTabId(),
          kind: "ensemble_member",
          childSessionId: member.childSessionId,
          memberName: member.name,
        });
      };
      if (target === sessionId) {
        hideBrowserThen(() => {
          update(applyTo);
        });
      } else {
        setPanels((map) => new Map(map).set(target, applyTo(panelFor(target, map))));
      }
    },
    [sessionId, hideBrowserThen, update, panelFor],
  );
  const openSuite = useCallback(() => {
    hideBrowserThen(() => {
      update((panel) => {
        const found = panel.tabs.find((tab) => tab.kind === "suite");
        if (found) return { ...panel, open: true, activeId: found.id };
        return withTab(panel, { id: newTabId(), kind: "suite" });
      });
    });
  }, [hideBrowserThen, update]);
  const openSuiteThread = useCallback(
    (
      thread: { threadId: string; childSessionId: string; title: string },
      targetSessionId?: string,
    ) => {
      const target = targetSessionId ?? sessionId;
      if (target === null) return;
      const applyTo = (panel: SessionPanel): SessionPanel => {
        const found = panel.tabs.find(
          (tab) => tab.kind === "suite_thread" && tab.childSessionId === thread.childSessionId,
        );
        if (found) return { ...panel, open: true, activeId: found.id };
        return withTab(panel, {
          id: newTabId(),
          kind: "suite_thread",
          threadId: thread.threadId,
          childSessionId: thread.childSessionId,
          title: thread.title,
        });
      };
      if (target === sessionId) {
        hideBrowserThen(() => {
          update(applyTo);
        });
      } else {
        setPanels((map) => new Map(map).set(target, applyTo(panelFor(target, map))));
      }
    },
    [sessionId, hideBrowserThen, update, panelFor],
  );
  const autoOpenedSuites = useRef(new Set<string>());
  const activeSuiteId = active?.view.suite?.suiteId;
  useEffect(() => {
    if (sessionId === null || activeSuiteId === undefined) return;
    if (autoOpenedSuites.current.has(sessionId)) return;
    autoOpenedSuites.current.add(sessionId);
    update((panel) => {
      const found = panel.tabs.find((tab) => tab.kind === "suite");
      if (found) return panel;
      return withTab(panel, { id: newTabId(), kind: "suite" });
    });
  }, [sessionId, activeSuiteId, update]);
  const openSubagentById = useCallback(
    (childSessionId: string) => {
      const summary = directory.summaries.find((s) => s.childSessionId === childSessionId);
      if (summary !== undefined) openSubagent(summary);
    },
    [directory, openSubagent],
  );
  const subagentLinks = useMemo<SubagentLinks | undefined>(
    () =>
      runtime === undefined || !hasSession
        ? undefined
        : {
            link: (entry) => linkFor(entry, summaries),
            open: openSubagentById,
            diff: (childSessionId, file) => {
              if (!sessionId) return;
              const ws = currentWorkspace ?? active.workspace;
              void runtime
                .readSubagentDiff({ parentSessionId: sessionId, childSessionId, file })
                .then((diffText) => {
                  placeTab({
                    id: newTabId(),
                    kind: "file",
                    absolutePath: joinWorkspace(ws, file),
                    workspace: ws,
                    diffText,
                  });
                })
                .catch((cause: unknown) => {
                  setSubagentCancelError(String(cause));
                });
            },
          },
    [
      runtime,
      hasSession,
      summaries,
      openSubagentById,
      sessionId,
      placeTab,
      active,
      currentWorkspace,
    ],
  );
  /** 外部 agent 调用没有 child：概览里首次看到它运行的本地时刻，用来本地计时 */
  const externalSeen = useRef(new Map<string, number>());
  const externalRows = useMemo(() => {
    const runs = view === undefined ? [] : externalRuns(view);
    const seen = externalSeen.current;
    const now = Date.now();
    const live = new Set(runs.map((run) => run.callId));
    for (const callId of [...seen.keys()]) if (!live.has(callId)) seen.delete(callId);
    return runs.map((run) => {
      if (!seen.has(run.callId)) seen.set(run.callId, now);
      return { ...run, since: seen.get(run.callId) ?? now };
    });
    // view 在原地变化：每次渲染都重算（只是遍历 entries）
  }, [view, view?.revision]);

  // ── 浏览器（ADR-0060 第 5 节）：webview 池随宿主建一次，事件按标签 id 找到所在会话 ──
  /** 标签所在的会话面板：本次运行动过的，或只按偏好恢复、还没动过的 */
  const findPanel = useCallback(
    (map: ReadonlyMap<string, SessionPanel>, tabId: string) => {
      for (const id of new Set([...map.keys(), ...restored.current.keys()])) {
        const panel = panelFor(id, map);
        if (panel.tabs.some((t) => t.id === tabId)) return { id, panel };
      }
      return undefined;
    },
    [panelFor],
  );
  /** 改某个标签（可能属于后台会话）；没变化时不触发渲染 */
  const patchTab = useCallback(
    (tabId: string, fn: (tab: PanelTab) => PanelTab) => {
      setPanels((map) => {
        const hit = findPanel(map, tabId);
        const tab = hit?.panel.tabs.find((t) => t.id === tabId);
        if (hit === undefined || tab === undefined) return map;
        const next = fn(tab);
        if (next === tab) return map;
        return new Map(map).set(hit.id, {
          ...hit.panel,
          tabs: hit.panel.tabs.map((t) => (t.id === tabId ? next : t)),
        });
      });
    },
    [findPanel],
  );
  /** target=_blank / window.open：插在来源标签右边并选中 */
  const openFromBrowser = useCallback(
    (sourceId: string, url: string) => {
      setPanels((map) => {
        const hit = findPanel(map, sourceId);
        if (hit === undefined) return map;
        const tab: BrowserTab = { id: newTabId(), kind: "browser", url };
        const tabs = [...hit.panel.tabs];
        tabs.splice(tabs.findIndex((t) => t.id === sourceId) + 1, 0, tab);
        return new Map(map).set(hit.id, { ...hit.panel, tabs, activeId: tab.id, open: true });
      });
    },
    [findPanel],
  );
  const shortcutRef = useRef<(key: "b" | "t" | "p" | "backquote") => void>(() => undefined);
  const browserHost = host.browsers;
  const pool = useMemo(
    () =>
      browserHost === undefined
        ? undefined
        : new BrowserPool(browserHost, {
            onUrl: (tabId, url) => {
              patchTab(tabId, (t) => (t.kind === "browser" && t.url !== url ? { ...t, url } : t));
            },
            onTitle: (tabId, title) => {
              patchTab(tabId, (t) =>
                t.kind === "browser" && t.title !== title ? { ...t, title } : t,
              );
            },
            onNewWindow: openFromBrowser,
            onShortcut: (key) => {
              keyDiag(`shortcut shell key=${key}`);
              shortcutRef.current(key);
            },
          }),
    [browserHost, patchTab, openFromBrowser],
  );
  poolRef.current = pool;
  useEffect(
    () => () => {
      pool?.dispose();
    },
    [pool],
  );

  // ── 读取：rpc.md runtime.readFile，不经会话 ──
  const readFile = useCallback(
    (absolutePath: string): Promise<LocalFileContent> =>
      client === undefined
        ? // 后台还没连上：保持「正在读取…」，连上后 readerKey 变化触发重读
          new Promise<LocalFileContent>(() => undefined)
        : client.runtime.readFile(absolutePath),
    [client],
  );
  const readerKey = clientKey(client);

  // ── 终端 ──
  const ensureRef = useRef(ensureClient);
  ensureRef.current = ensureClient;
  /** shell 列表与设置里的 Shell（按终端工作区合并项目层） */
  const loadShells = useCallback(async (cwd: string): Promise<TerminalShellChoice> => {
    const rpc = await ensureRef.current();
    const [shells, setting] = await Promise.all([
      rpc.runtime.listShells({ workspaceRoot: cwd }),
      rpc.runtime
        .describeSettings({ workspaceRoot: cwd })
        .then(shellSetting)
        .catch(() => undefined),
    ]);
    return { shells, setting };
  }, []);
  const workspace = currentWorkspace ?? sessionCwd;
  const projectWorkspace = active?.workspace ?? sessionCwd;
  const openTerminal = useCallback(
    (reuse: boolean) => {
      if (host.terminals === undefined || workspace === undefined) return;
      if (reuse) {
        const existing = tabs.find((t) => t.kind === "terminal");
        if (existing !== undefined) {
          update((panel) => ({ ...panel, activeId: existing.id, open: true }));
          return;
        }
      }
      const tab: TerminalTab = {
        id: newTabId(),
        kind: "terminal",
        cwd: workspace,
        label:
          plainKey !== null && projectKey(workspace) === plainKey ? "对话" : projectName(workspace),
      };
      placeTab(tab);
    },
    [host.terminals, tabs, workspace, plainKey, placeTab, update],
  );
  /** 终端可能属于后台的会话：按标签 id 找到它所在的会话再改 */
  const onShellChange = useCallback(
    (tabId: string, executable: string) => {
      setPanels((map) => {
        for (const [id, panel] of map) {
          if (!panel.tabs.some((t) => t.id === tabId)) continue;
          return new Map(map).set(id, {
            ...panel,
            tabs: panel.tabs.map((t) =>
              t.id === tabId && t.kind === "terminal" ? { ...t, shell: executable } : t,
            ),
          });
        }
        return map;
      });
    },
    [setPanels],
  );

  const externalEditor = editors.vscode ? "vscode" : editors.cursor ? "cursor" : undefined;
  const fileActions = useMemo<PanelFileActions>(
    () => ({
      openExternal: (absolutePath: string, line?: number) =>
        externalEditor === undefined
          ? host.openPath(absolutePath)
          : host.openInEditor(externalEditor, absolutePath, line),
      // 「打开」菜单（FileOpenMenu）：系统建议的应用；外壳不提供时按查询失败退回编辑器与系统默认程序
      listApps: (absolutePath: string) =>
        host.fileApps === undefined
          ? Promise.resolve(FAILED_APP_LIST)
          : host.fileApps.list(absolutePath),
      openWithApp: async (absolutePath: string, id: string, line?: number) => {
        if (host.fileApps === undefined) throw new Error("无法打开此文件");
        await host.fileApps.open(absolutePath, id, line);
      },
      openDefault: (absolutePath: string) => host.openPath(absolutePath),
      editors,
      openInEditor: (editor, absolutePath, line) => host.openInEditor(editor, absolutePath, line),
      reveal: (absolutePath: string) => host.revealItem(absolutePath),
      // 与对话里文件引用菜单的「复制绝对路径」同一做法（App.tsx fileLinks.copy）
      copy: (text: string) => navigator.clipboard.writeText(text),
      openInBrowser: async (absolutePath: string) => {
        if (pool === undefined) await host.openPath(absolutePath);
        else openHtml(absolutePath);
      },
      browserLabel: pool === undefined ? "在系统浏览器打开" : "在浏览器标签打开",
    }),
    [host, editors, externalEditor, pool, openHtml],
  );
  const openExternalUrl = useCallback(
    async (url: string) => {
      const target = parseAddress(url, workspace);
      if (target.kind === "file") {
        await host.openPath(target.path);
        return;
      }
      const parsed = new URL(url);
      if (
        parsed.protocol === "http:" &&
        parsed.hostname !== "localhost" &&
        parsed.hostname !== "127.0.0.1"
      ) {
        throw new Error("系统浏览器只打开 https 网址或本机 http 地址");
      }
      await host.openUrl(url);
    },
    [host, workspace],
  );
  const openUrl = useCallback<SidePanelController["openUrl"]>(
    (url) => {
      if (pool === undefined || !hasPanel) return false;
      const target = parseAddress(url, workspace);
      if (target.kind !== "url" || !/^https?:/i.test(target.url)) return false;
      openBrowser(target.url);
      return true;
    },
    [pool, hasPanel, workspace, openBrowser],
  );
  const onAddress = useCallback(
    async (text: string): Promise<string | undefined> => {
      const target = parseAddress(text, workspace);
      if (target.kind === "invalid") return target.message;
      // 有内置浏览器：新标签页就地变成浏览器标签
      if (pool !== undefined) {
        openBrowser(target.url);
        return undefined;
      }
      try {
        await openExternalUrl(target.url);
        return undefined;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    },
    [workspace, pool, openBrowser, openExternalUrl],
  );

  const changes: PanelChangesSource | undefined = useMemo(() => {
    if (active === undefined) return undefined;
    return {
      workspace: currentWorkspace ?? active.workspace,
      turns: active.turnChanges,
      userSeqs: active.view.entries.filter((e) => e.kind === "user").map((e) => e.seq),
      loadDiff: (seq, path) => loadDiff(active, seq, path),
    };
    // turnChanges 每次刷新换新 Map；用户消息随 view 变化
  }, [active, active?.turnChanges, active?.view, currentWorkspace, loadDiff]);

  const loadIndex = useMemo(() => {
    const session = active?.session;
    return session === undefined ? undefined : () => session.fileIndex();
  }, [active?.session]);

  // 会话切走或进了设置页时快速打开跟着关掉：它列的是原会话的工作区
  useEffect(() => {
    setQuickOpen(false);
  }, [sessionId, settingsOpen]);

  // ── 快捷键（只有桌面窗口挂这个 hook）；没有面板（首页、新建会话页、设置页）时都不响应 ──
  const keyState = useRef({
    open,
    overview,
    quickOpen,
    settingsOpen,
    hasPanel: false,
    hasSession: false,
  });
  keyState.current = {
    open,
    overview,
    quickOpen,
    settingsOpen,
    hasPanel,
    hasSession: active !== undefined,
  };
  const togglePanel = () => {
    if (!open && onToggleAssistantPanel !== undefined) onToggleAssistantPanel();
    else setPanelOpen(!open);
  };
  const actions = useRef({ newTab, openChanges, togglePanel, setOverviewOpen, openTerminal });
  actions.current = { newTab, openChanges, togglePanel, setOverviewOpen, openTerminal };
  /** 面板快捷键：焦点在主界面（keydown）和在网页里（外壳转发）走同一套 */
  const runPanelKey = useCallback((key: "b" | "t" | "p" | "g" | "backquote") => {
    const state = keyState.current;
    const act = actions.current;
    keyDiag(
      `PanelHost matched=${key} ${state.settingsOpen ? "ignored: settings open" : !state.hasPanel ? "ignored: no panel" : "handled"}`,
    );
    if (!state.hasPanel) return;
    if (key === "backquote") {
      // Ctrl+`：已有终端就切过去，没有就新开一个
      act.openTerminal(true);
    } else if (key === "b") {
      act.togglePanel();
    } else if (key === "t") {
      act.newTab();
    } else if (key === "g") {
      act.openChanges();
    } else {
      keyDiag("quickOpen requested=true");
      setQuickOpen(true);
    }
  }, []);
  shortcutRef.current = runPanelKey;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const state = keyState.current;
      const act = actions.current;
      if (shouldRecordKey(event)) {
        keyDiag(`PanelHost ${panelKeyReason(event, state)}`);
      }
      if (event.key === "Escape") {
        // 浮层由按钮和 Esc 开关；别处已消费的 Esc（输入框的补全与中断、菜单、提示、搜索框、
        // 终端）不算，所以输入框空闲时 Esc 也开关浮层。没有会话时按钮置灰，Esc 同样不开。
        // 模态对话框（.scrim）打开时 Esc 属于对话框：本监听注册早于对话框的冒泡监听，
        // 看不到它稍后的 preventDefault，必须主动让位，否则一次 Esc 连浮层一起关掉
        if (
          event.defaultPrevented ||
          event.isComposing ||
          state.quickOpen ||
          state.settingsOpen ||
          document.querySelector(".scrim") !== null
        )
          return;
        if (state.overview) act.setOverviewOpen(false);
        else if (state.hasSession) act.setOverviewOpen(true);
        return;
      }
      if (!hasPrimaryMod(event) || event.altKey || event.key === "Process") return;
      const key = event.key.toLowerCase();
      const panelKey =
        (event.code === "Backquote" && !event.shiftKey) ||
        (!event.shiftKey && (key === "b" || key === "t" || key === "p")) ||
        (event.shiftKey && key === "g");
      if (!panelKey) return;
      // 仍然拦下浏览器默认行为（Ctrl+P 是打印）；没有面板时什么都不做
      event.preventDefault();
      runPanelKey(event.code === "Backquote" ? "backquote" : (key as "b" | "t" | "p" | "g"));
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [runPanelKey]);

  const overviewVisible = overview && active !== undefined && !settingsOpen;
  const overviewView = overviewVisible ? active.view : undefined;
  const overviewArtifacts = useMemo(
    () =>
      overviewView === undefined
        ? []
        : deriveSessionArtifacts(sessionViewDurableEvents(overviewView)).sort(
            (a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.seq - a.seq,
          ),
    [overviewView, overviewView?.lastSeq],
  );
  // ── 主界面向外壳报告 UI 状态：外壳据此把正在显示的 agent 标签放到占位区 ──
  const agentVisible = shown && agentInfo !== undefined ? agentInfo.tabId : undefined;
  useEffect(() => {
    if (agentHost === undefined) return;
    const snapshot = agents.get();
    const bounds =
      agentVisible !== undefined && agentSlot?.tabId === agentVisible
        ? agentSlot.bounds
        : undefined;
    layoutVersion.current += 1;
    const version = layoutVersion.current;
    const route: "session" | "settings" | "home" =
      sessionId === null ? "home" : settingsOpen ? "settings" : "session";
    void agents
      .uiState({
        shellGeneration: snapshot.shellGeneration,
        revision: snapshot.revision,
        route,
        ...(sessionId !== null ? { sessionId } : {}),
        panelOpen: shown,
        // 外壳按自己的 tabId 匹配；面板标签 id 是 `agent:` 前缀，不能原样送回去
        ...(agentInfo !== undefined
          ? { activeTabId: agentInfo.tabId }
          : activeId !== ""
            ? { activeTabId: activeId }
            : {}),
        covered: overviewVisible,
        ...(agentVisible !== undefined && bounds !== undefined
          ? { layout: { tabId: agentVisible, version, bounds } }
          : {}),
      })
      .then(() => {
        // present：这一代布局已经送到外壳，确认后外壳才把页面留在可见位置
        const pending = agents.pending();
        if (
          pending === undefined ||
          agentVisible === undefined ||
          pending.tabId !== agentVisible ||
          bounds === undefined
        ) {
          return;
        }
        agents.takePendingPresent();
        void agents.presented({
          shellGeneration: snapshot.shellGeneration,
          operationId: pending.operationId,
          tabId: pending.tabId,
          layoutVersion: version,
        });
      });
  }, [
    agentHost,
    agents,
    shown,
    sessionId,
    settingsOpen,
    activeId,
    overviewVisible,
    agentVisible,
    agentSlot,
    agentSnapshot.revision,
    presentTick,
  ]);
  // ── PR（ADR-0154）：概览可见且窗口在前台时才查询 ──
  const pullRequests = useMemo(() => new PullRequestWatcher(), []);
  useSyncExternalStore(pullRequests.subscribe, pullRequests.getVersion);
  useEffect(() => {
    pullRequests.revive();
    return () => {
      pullRequests.dispose();
    };
  }, [pullRequests]);
  useEffect(() => {
    pullRequests.setContext({ runtime, sessionId, visible: overviewVisible && documentVisible });
  }, [pullRequests, runtime, sessionId, overviewVisible, documentVisible]);
  const overviewPullRequests = sessionId === null ? undefined : pullRequests.resultFor(sessionId);
  // 打开浮层时查询一次；进入会话时本来就查过，挂载那一次不重复
  const overviewWasVisible = useRef(overviewVisible);
  useEffect(() => {
    if (overviewVisible && !overviewWasVisible.current) directory.trigger();
    overviewWasVisible.current = overviewVisible;
  }, [overviewVisible, directory]);
  const appliedWorktreeIds = useMemo(
    () =>
      new Set(
        (view?.entries ?? []).flatMap((entry) => {
          if (
            entry.kind !== "tool" ||
            entry.name !== "apply_subagent_changes" ||
            entry.status !== "ok"
          )
            return [];
          const id =
            (entry.result?.output as { id?: unknown } | undefined)?.id ??
            (entry.input as { id?: unknown } | undefined)?.id;
          return typeof id === "string" ? [id] : [];
        }),
      ),
    [view?.entries],
  );
  const overviewSubagents: OverviewSubagents = {
    running: runningBuiltin(summaries),
    external: externalRows,
    onOpen: openSubagent,
    cancelError: subagentCancelError,
    pendingPermissions: view?.pendingSubagentPermissions ?? [],
    retained: retainedWorktrees
      .filter((record) => record.changes)
      .map((record) => ({
        childSessionId: record.childSessionId,
        branch: record.branch,
        files: record.changes?.files.length ?? 0,
        applied: Boolean(record.applied) || appliedWorktreeIds.has(record.childSessionId),
      })),
    onDelete: (childSessionId) => {
      const found = retainedWorktrees.find((record) => record.childSessionId === childSessionId);
      setDeletingWorktree(
        found
          ? {
              ...found,
              applied: Boolean(found.applied) || appliedWorktreeIds.has(found.childSessionId),
            }
          : undefined,
      );
    },
    onCancel: (summary) => {
      setSubagentCancelError(undefined);
      void runtime
        ?.cancelSubagent({
          parentSessionId: summary.parentSessionId,
          childSessionId: summary.childSessionId,
        })
        .then(() => {
          directory.trigger();
        })
        .catch((cause: unknown) => {
          setSubagentCancelError(cause instanceof Error ? cause.message : String(cause));
          directory.trigger();
        });
    },
  };
  const project =
    projectWorkspace === undefined
      ? ""
      : plainKey !== null && projectKey(projectWorkspace) === plainKey
        ? "对话"
        : projectName(projectWorkspace);

  /**
   * 要挂着的标签页：当前会话的全部标签，加上别的会话的终端和浏览器（隐藏，进程和网页
   * 继续）。按会话的固定顺序排，切换会话时它们的 DOM 不挪位置。
   */
  const panes = useMemo(() => {
    // 只按偏好恢复、没动过的会话也算：显示过的浏览器切走后要留在后台
    const ids = new Set([...panels.keys(), ...restored.current.keys()]);
    if (sessionId !== null) ids.add(sessionId);
    const list: PanelTab[] = [];
    for (const id of ids) {
      if (id === sessionId) list.push(...tabs);
      else {
        list.push(
          ...panelFor(id, panels).tabs.filter((t) => t.kind === "terminal" || t.kind === "browser"),
        );
      }
    }
    return list;
  }, [panels, sessionId, tabs, panelFor]);

  // 没有面板时整个隐藏（首页、新建会话页、设置页），但各会话的终端仍然挂着
  const panel = (
    <MeasuredSidePanel
      body={body}
      prefs={prefs}
      hidden={!panelVisible}
      motion={
        motion?.sessionId === sessionId
          ? closing
            ? "closing"
            : shown
              ? "opening"
              : undefined
          : undefined
      }
      onMotionEnd={() => {
        setPanelMotion(undefined);
      }}
      browserSnapshot={panelSnapshot}
      tabs={tabs}
      panes={panes}
      activeId={activeId}
      maximized={maximized}
      onToggleMaximized={() => {
        if (sessionId !== null) setMaximizedSessionId(maximized ? undefined : sessionId);
      }}
      onActivate={activate}
      onCloseTab={closeTab}
      onMoveTab={(from, to) => {
        update((p) => ({ ...p, tabs: moveTab(p.tabs, from, to) }));
      }}
      onNewTab={newTab}
      onOpenChanges={() => {
        openChanges();
      }}
      onQuickOpen={() => {
        setQuickOpen(true);
      }}
      onOpenTerminal={() => {
        openTerminal(false);
      }}
      onAddress={onAddress}
      onResidentForked={onResidentForked}
      changes={changes}
      treeWidth={current?.treeWidth}
      onTreeWidth={(next) => {
        update((p) => ({ ...p, treeWidth: clampTreeWidth(next) }));
      }}
      wrap={current?.wrap !== false}
      onWrap={(next) => {
        update((p) => ({ ...p, wrap: next }));
      }}
      fileWrap={current?.fileWrap !== false}
      onFileWrap={(next) => {
        update((p) => ({ ...p, fileWrap: next }));
      }}
      canOpenFiles={active !== undefined}
      readFile={readFile}
      readerKey={readerKey}
      fileActions={fileActions}
      terminals={host.terminals}
      loadShells={loadShells}
      onShellChange={onShellChange}
      browsers={pool}
      workspace={workspace}
      openExternalUrl={openExternalUrl}
      shells={active ? { session: active.session, tasks: active.view.backgroundShells } : undefined}
      ensemble={
        active
          ? {
              ensemble: active.view.ensemble,
              session: active.session,
              boardNonce: ensembleBoard.nonce,
              boardNonceSeen: ensembleBoard.seen,
              ensureClient,
              images: imageSource,
              prefs,
              pickImages: () => host.pickImages(),
              fileLinks,
              openUrl: (url) => {
                if (!openUrl(url)) void host.openUrl(url);
              },
              onOpenMember: (member) => {
                openEnsembleMember({ name: member.name, childSessionId: member.childSessionId });
              },
              onSelectMaestro: () => {
                document
                  .querySelector<HTMLTextAreaElement>(".mainpane .composer textarea")
                  ?.focus();
              },
              resolveAppIcon,
              resolveSiteIcon,
            }
          : undefined
      }
      suite={
        active?.view.suite !== undefined
          ? {
              suiteId: active.view.suite.suiteId,
              suiteRecord: suites?.find(
                (item) =>
                  item.id === active.view.suite?.suiteId ||
                  item.coordinatorSessionId === active.session.id,
              ),
              suiteView: active.view.suite,
              session: active.session,
              client,
              version: suitesVersion,
              ensureClient,
              images: imageSource,
              prefs,
              pickImages: () => host.pickImages(),
              fileLinks,
              openUrl: (url) => {
                if (!openUrl(url)) void host.openUrl(url);
              },
              openDirectory,
              onOpenThread: (thread) => {
                openSuiteThread({
                  threadId: thread.threadId,
                  childSessionId: thread.childSessionId,
                  title: thread.title,
                });
              },
              onUpdateSuite,
              resolveAppIcon,
              resolveSiteIcon,
            }
          : undefined
      }
      subagents={
        sessionId === null
          ? undefined
          : {
              watcher,
              runtime,
              parentSessionId: sessionId,
              summaryFor: (childSessionId) =>
                summaries.find((summary) => summary.childSessionId === childSessionId),
              parentEntryFor: (callId) =>
                view?.entries.filter(isTaskEntry).find((entry) => entry.callId === callId),
              images: imageSource,
              openUrl: (url) => {
                void host.openUrl(url);
              },
              pendingPermissions: view?.pendingSubagentPermissions ?? [],
              ...(active !== undefined
                ? {
                    respondPermission: (childSessionId, requestId, reply) =>
                      active.session.respondSubagentPermission(childSessionId, requestId, reply),
                  }
                : {}),
              shellKind,
              resolveAppIcon,
              resolveSiteIcon,
            }
      }
      agents={
        agentHost === undefined
          ? undefined
          : {
              tabs: new Map(agentSnapshot.tabs.map((info) => [info.tabId, info])),
              onSlot: onAgentSlot,
              onControl: agentControl,
              onDialog: agentDialog,
              onClose: (tabId) => {
                closeTab(agentPanelTabId(tabId));
              },
            }
      }
      apps={
        sessionId === null
          ? undefined
          : {
              sessionId,
              session: active?.session,
              deliveryFor: (tab) => appDeliveries.get(`${sessionId}\0${appTabKey(tab)}`),
              openCallSeqFor: (tab) => appOpenSeqs.get(`${sessionId}\0${appTabKey(tab)}`),
              resolveMeta: resolveAppTabMeta,
              onAppMessage: (targetSessionId, text) => {
                onAppMessage?.(targetSessionId, text);
              },
              openExternalUrl,
              onDiagnosticLog: (message) => {
                host.note(message);
              },
              registerTeardown: registerAppTeardown,
            }
      }
      page={
        pages === undefined
          ? undefined
          : {
              pages,
              session: active?.session ?? readCachedPage,
              onSelectVersion: selectPageVersion,
              commentsForPage:
                active === undefined
                  ? undefined
                  : (pageId: string) => ({
                      onResolve: (comment) => active.session.resolvePageComment(pageId, comment),
                    }),
            }
      }
      artifacts={{
        host: host.artifactViews,
        api: artifactApi,
        records: pageView?.artifacts,
        thumbnailApi: client?.runtime,
        latestOrigins: artifactOriginsState.origins,
        originsVersion: artifactOriginsState.version,
        onMetaChange: updateArtifactTabMeta,
      }}
    />
  );

  const quickOpenDialog =
    quickOpen && loadIndex !== undefined && active !== undefined && workspace !== undefined ? (
      <QuickOpen
        project={project}
        load={loadIndex}
        recent={(current?.recent ?? []).flatMap((path) => {
          const rel = relativeTo(workspace, path);
          return rel === undefined ? [] : [rel.replaceAll("\\", "/")];
        })}
        onClose={() => {
          setQuickOpen(false);
        }}
        onPick={(relativePath) => {
          setQuickOpen(false);
          openFileTab({ workspace, absolutePath: joinWorkspace(workspace, relativePath) });
        }}
      />
    ) : null;

  const mainOverlays = (
    <>
      {(onToggleAssistantPanel === undefined || shown) && (
        <TitlebarButtons
          panelOnly={onToggleAssistantPanel !== undefined}
          overviewOpen={overviewVisible}
          overviewDisabled={(active === undefined && cachedView === undefined) || settingsOpen}
          overviewWaiting={active === undefined && cachedView !== undefined}
          panelOpen={shown}
          panelDisabled={!hasPanel}
          onToggleOverview={() => {
            setOverviewOpen(!overview);
          }}
          onTogglePanel={() => {
            setPanelOpen(!open);
          }}
        />
      )}
      {overviewVisible && projectWorkspace !== undefined && (
        <SessionOverview
          project={project}
          workspace={projectWorkspace}
          totals={sessionChangeTotals(active.turnChanges.values())}
          onOpenChanges={() => {
            openChanges();
          }}
          pullRequests={
            overviewPullRequests && {
              ...overviewPullRequests,
              sessionId: active.session.id,
              onOpen: (url) => {
                if (openLink !== undefined) openLink(url);
                else void host.openUrl(url);
              },
              onCopy: (url) => {
                void fileActions.copy(url).catch(() => undefined);
              },
              onAutoArchive: (enabled) => {
                pullRequests.setAutoArchive(enabled);
              },
              onRemove: (url) => {
                pullRequests.remove(url);
              },
            }
          }
          artifacts={{
            items: overviewArtifacts,
            onOpen: ({ url, title, type }) => {
              openArtifact(url, { title, type, sessionId: active.session.id });
            },
          }}
          ensemble={
            active.view.ensemble?.status === "active"
              ? {
                  ensemble: active.view.ensemble,
                  onOpenBoard: () => {
                    openEnsemble({ board: true });
                  },
                  onOpenMember: (member) => {
                    openEnsembleMember({
                      name: member.name,
                      childSessionId: member.childSessionId,
                    });
                  },
                }
              : undefined
          }
          subagents={overviewSubagents}
          shells={{
            tasks: active.view.backgroundShells,
            onOpen: openShell,
            onStop: (task) => {
              void active.session.shellKill(task.taskId).catch(() => undefined);
            },
          }}
        />
      )}
      {deletingWorktree && sessionId && (
        <ConfirmDialog
          title="删除副本与分支？"
          body={deletingWorktree.branch}
          confirmLabel="删除"
          danger
          {...(!deletingWorktree.applied ? { note: "其中的改动会丢失" } : {})}
          onClose={() => {
            setDeletingWorktree(undefined);
          }}
          onConfirm={async () => {
            const childSessionId = deletingWorktree.childSessionId;
            try {
              await runtime?.deleteSubagentWorktree({ parentSessionId: sessionId, childSessionId });
              setRetainedWorktrees((records) =>
                records.filter((record) => record.childSessionId !== childSessionId),
              );
            } catch (cause: unknown) {
              setSubagentCancelError(cause instanceof Error ? cause.message : String(cause));
            }
            setDeletingWorktree(undefined);
          }}
        />
      )}
      {maximized && body !== null ? createPortal(quickOpenDialog, body) : quickOpenDialog}
    </>
  );

  return {
    openFile,
    previewsHtml,
    viewSource,
    openUrl,
    viewChanges: openChanges,
    openEnsemble,
    openEnsembleMember,
    openSuite,
    openSuiteThread,
    openPage,
    onLivePanelPage,
    activePage,
    openArtifact,
    activeArtifactUrl,
    closeArtifactByUrl,
    updateArtifactMetaByUrl,
    updateArtifactOrigins,
    artifactApi,
    artifactOrigins: artifactOriginsState.origins,
    artifactOriginsVersion: artifactOriginsState.version,
    onLiveTurnCompleted: (id) => {
      if (id === sessionId) pullRequests.turnCompleted();
    },
    onToolCompletedUi,
    subagentLinks,
    bodyClass: maximized ? " panel-maximized" : "",
    mainClass: overviewVisible && !shown ? " ov-open" : "",
    maximized,
    shown,
    close: () => {
      setPanelOpen(false);
    },
    body,
    bodyRef: setBody,
    panel,
    mainOverlays,
    agentSessions,
  };
}
