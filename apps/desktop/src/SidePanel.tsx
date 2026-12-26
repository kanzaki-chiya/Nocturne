/**
 * 右侧面板（ADR-0060）：标签栏、新标签页、「变更」「文件」「终端」「浏览器」四种标签。
 * 面板只读：撤销仍在对话里的改动卡片上，文件第一版不能编辑。
 * 状态（按会话的标签、开关、文件树宽度、换行；全局宽度）由 PanelHost 持有并存进本机
 * 偏好；这里只管渲染与交互。
 */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { LocalFileContent, TurnChangeDiff, TurnChanges } from "@nocturne/core/protocol";
import type {
  ApplicationTarget,
  PermissionReply,
  SessionArtifact,
  SessionPage,
  SubagentPendingPermission,
  SubagentSummary,
  ToolEntry,
} from "@nocturne/core/protocol";
import type { RpcClient, RpcSession } from "@nocturne/rpc/client";
import { RpcError } from "@nocturne/rpc/client";

import type { AttachmentImageSource } from "./attachment-images";
import type { DesktopHost } from "./host";
import type { PrefsStore } from "./prefs";
import { AgentBrowserPane } from "./AgentBrowserPane";
import { AppPane } from "./AppPane";
import { ArtifactPane, formatArtifactTypeLabel, type ArtifactPaneApi } from "./ArtifactPane";
import { PagePane, type PagePaneCommentsController } from "./InlinePage";
import type { PageSession } from "./page-bridge";
import type { McpAppToolDelivery } from "./mcp-app-host";
import type { BrowserPool } from "./browser-pool";
import { BrowserPane, BrowserTabIcon } from "./BrowserPane";
import { DiffBody, diffCounts, type FileLinkHooks } from "./Conversation";
import { useDataUriBlobUrl } from "./data-uri";
import { FileOpenButton, type FileOpenActions } from "./FileOpenMenu";
import {
  ImageViewerBoundary,
  triggerBytesDownload,
  useImageViewer,
  useSaveFile,
} from "./ImageViewer";
import type { CodeViewer } from "./code-viewer";
import type { AgentTabInfo, ArtifactViewHost, BrowserBounds, TerminalHost } from "./host";
import { displayPath } from "./paths";
import { formatShortcut, isMacOS } from "./platform";
import {
  baseName,
  browserTabName,
  buildChangeTree,
  CHANGE_TREE_DEFAULT_WIDTH,
  CHANGE_TREE_MAX_WIDTH,
  CHANGE_TREE_MIN_WIDTH,
  clampTreeWidth,
  collectChanges,
  fileTabLabel,
  groupChanges,
  isHtmlPath,
  isWindowsPath,
  nativeSeparators,
  projectFits,
  relativeTo,
  subagentTabName,
  type AppTab,
  type ChangeFile,
  type ChangeItem,
  type ChangeTreeDir,
  type ChangesTab,
  type FileTab,
  type PanelTab,
} from "./side-panel";
import { SubagentPane, type SubagentRuntime } from "./SubagentPane";
import { ShellPane } from "./ShellPane";
import type { ShellSession } from "./use-shell-output";
import type {
  BackgroundShellTask,
  EnsembleMemberView,
  EnsembleView,
  SuiteRecord,
  SuiteThreadView,
  SuiteView,
  UpdateSuiteInput,
} from "@nocturne/core/protocol";
import type { SubagentWatcher } from "./subagent-watch";
import { EnsemblePane, type EnsembleSession } from "./EnsemblePane";
import { EnsembleMemberPane } from "./EnsembleMemberPane";
import { ensembleStatusDot } from "./ensemble-ui";
import { SuitePane } from "./SuitePane";
import { SuiteThreadPane } from "./SuiteThreadPane";
import { suiteStatusDot } from "./suite-ui";
import { TerminalPane, type TerminalShellChoice } from "./TerminalPane";
import { Badge, Button, ICON_MD, ICON_SM, Icon, IconButton, type IconName } from "./ui";
import "./side-panel.css";

export type { TerminalShellChoice };

export interface PanelChangesSource {
  workspace: string;
  turns: ReadonlyMap<number, TurnChanges>;
  /** 会话里用户消息的 seq（旧→新），用来给轮编号 */
  userSeqs: readonly number[];
  loadDiff: (seq: number, path: string) => Promise<TurnChangeDiff>;
}

/** 「文件」标签的外部操作：顶栏「打开」菜单（FileOpenMenu）加正文区「在外部编辑器打开」 */
export interface PanelFileActions extends FileOpenActions {
  /** 过大或二进制时正文区的「在外部编辑器打开」：检测到的编辑器，没有就用系统默认程序 */
  openExternal: (absolutePath: string, line?: number) => Promise<void>;
}

/** 子代理标签的数据与能力（ADR-0060 第 6 节）；缺省（手机、没有子代理的测试）时子代理标签只显示说明 */
export interface PanelSubagents {
  watcher: SubagentWatcher;
  /** 后台还没连上时 undefined */
  runtime: SubagentRuntime | undefined;
  /** 标签所属的父会话（即当前会话） */
  parentSessionId: string;
  /** 目录里这个 child 的最新摘要 */
  summaryFor: (childSessionId: string) => SubagentSummary | undefined;
  /** 父视图里的 task 调用（持久结算与耗时） */
  parentEntryFor: (callId: string) => ToolEntry | undefined;
  images: AttachmentImageSource;
  openUrl: (url: string) => void;
  pendingPermissions?: readonly SubagentPendingPermission[] | undefined;
  respondPermission?:
    | ((childSessionId: string, requestId: string, reply: PermissionReply) => Promise<void>)
    | undefined;
  shellKind?: string | undefined;
  resolveAppIcon?: ((app: ApplicationTarget) => Promise<string | undefined>) | undefined;
  resolveSiteIcon?: ((site: string) => Promise<string | undefined>) | undefined;
}

export interface SidePanelProps {
  onResidentForked?: ((id: string, cwd: string) => Promise<void>) | undefined;
  onMotionEnd?: () => void;
  browserSnapshot?: { tabId: string; url: string } | undefined;
  /** 面板收起时仍然挂着（终端进程不随面板收起结束），只是隐藏 */
  hidden?: boolean;
  /** Only interactive open/close; the fixed-width panel is clipped by its outer rail. */
  motion?: "opening" | "closing" | undefined;
  /** 当前会话的标签（标签栏） */
  tabs: readonly PanelTab[];
  /**
   * 要挂着的标签页：当前会话的全部标签，加上别的会话的终端（隐藏，进程继续跑）。
   * 不传时等于 tabs。
   */
  panes?: readonly PanelTab[];
  activeId: string;
  overlay: boolean;
  width: number;
  maximized?: boolean;
  onToggleMaximized?: () => void;
  onActivate: (id: string) => void;
  onCloseTab: (id: string) => void;
  onMoveTab: (fromId: string, toId: string) => void;
  onNewTab: () => void;
  /** 拖动分隔条：commit 为 true 时是松手，写入偏好 */
  onResize: (width: number, commit: boolean) => void;
  onOpenChanges: () => void;
  onQuickOpen: () => void;
  onOpenTerminal: () => void;
  /** 新标签页地址栏；返回错误文案或 undefined */
  onAddress: (text: string) => Promise<string | undefined>;
  /** 当前会话的改动；没有打开会话时 undefined */
  changes: PanelChangesSource | undefined;
  /** 「变更」右侧文件树宽度（按会话记住）；缺省 CHANGE_TREE_DEFAULT_WIDTH */
  treeWidth?: number | undefined;
  onTreeWidth?: (width: number) => void;
  /** 「变更」差异是否自动换行（按会话记住）；缺省换行 */
  wrap?: boolean;
  onWrap?: (wrap: boolean) => void;
  /** 「文件」查看器是否自动换行（按会话记住，与「变更」分开）；缺省换行 */
  fileWrap?: boolean;
  onFileWrap?: (wrap: boolean) => void;
  /** 没有打开会话时文件入口置灰 */
  canOpenFiles: boolean;
  /** rpc.md runtime.readFile：按绝对路径读取，不依赖会话 */
  readFile: (absolutePath: string) => Promise<LocalFileContent>;
  /** 后台连接的标识：后台（重新）连上时读取失败或还在等待的文件标签重读 */
  readerKey: string;
  fileActions: PanelFileActions;
  /** 面板终端；没有时「终端」入口置灰 */
  terminals: TerminalHost | undefined;
  loadShells: (cwd: string) => Promise<TerminalShellChoice>;
  onShellChange: (tabId: string, executable: string) => void;
  /** 面板内置浏览器；没有时浏览器标签显示说明 */
  browsers?: BrowserPool | undefined;
  /** 当前会话的工作区：浏览器地址栏里的相对 HTML 路径按它拼 */
  workspace?: string | undefined;
  /** 浏览器工具栏「在系统浏览器打开」 */
  openExternalUrl?: (url: string) => Promise<void>;
  /** 子代理标签；没有时子代理标签显示说明 */
  subagents?: PanelSubagents | undefined;
  shells?:
    { session?: ShellSession | undefined; tasks: readonly BackgroundShellTask[] } | undefined;
  /** Ensemble 面板标签的数据与动作 */
  ensemble?: PanelEnsemble | undefined;
  /** 组曲面板标签的数据与动作 */
  suite?: PanelSuite | undefined;
  /** agent 自己的浏览器标签（外壳建立）；没有时 agent 标签显示说明 */
  agents?: PanelAgents | undefined;
  /** 插件 MCP App 面板标签（ADR-0101） */
  apps?: PanelApps | undefined;
  /** 会话页面面板标签的数据与版本切换回调（ADR-0109） */
  page?: PanelPages | undefined;
  /** Open Artifact 受限隔离编辑器标签（ADR-0125） */
  artifacts?: PanelArtifacts | undefined;
}

export interface PanelArtifacts {
  host: ArtifactViewHost | undefined;
  api: ArtifactPaneApi | undefined;
  records?: readonly SessionArtifact[] | undefined;
  thumbnailApi?: RpcClient["runtime"] | undefined;
  latestOrigins?: readonly string[] | undefined;
  originsVersion?: number | undefined;
  onMetaChange: (tabId: string, meta: { title?: string; artifactType?: string }) => void;
}

export interface PanelPages {
  pages: readonly SessionPage[];
  session: PageSession | undefined;
  onSelectVersion: (tabId: string, version: number | undefined) => void;
  commentsForPage?: ((page: string) => PagePaneCommentsController | undefined) | undefined;
}

export interface PanelApps {
  sessionId: string;
  session: RpcSession | undefined;
  deliveryFor: (tab: AppTab) => McpAppToolDelivery | undefined;
  openCallSeqFor?: ((tab: AppTab) => number | undefined) | undefined;
  resolveMeta: (tab: AppTab) => {
    title: string;
    icon?: string | undefined;
    disabled?: boolean | undefined;
  };
  onAppMessage: (sessionId: string, text: string) => void;
  openExternalUrl: (url: string) => Promise<void>;
  onDiagnosticLog?: ((message: string) => void) | undefined;
  registerTeardown: (tabId: string, fn: (reason: string) => Promise<void>) => () => void;
}

export interface PanelSuite {
  suiteId: string;
  suiteRecord: SuiteRecord | undefined;
  suiteView: SuiteView | undefined;
  session: Pick<RpcSession, "resolveThread" | "sendToThread"> | undefined;
  client: RpcClient | undefined;
  version?: number | undefined;
  ensureClient?: (() => Promise<RpcClient>) | undefined;
  images?: AttachmentImageSource | undefined;
  prefs?: PrefsStore | undefined;
  pickImages?: DesktopHost["pickImages"] | undefined;
  fileLinks?: FileLinkHooks | undefined;
  openUrl: (url: string) => void;
  openDirectory?: ((path: string) => Promise<void>) | undefined;
  onOpenThread: (thread: SuiteThreadView) => void;
  onUpdateSuite?: ((input: UpdateSuiteInput) => Promise<SuiteRecord>) | undefined;
  resolveAppIcon?: ((app: ApplicationTarget) => Promise<string | undefined>) | undefined;
  resolveSiteIcon?: ((site: string) => Promise<string | undefined>) | undefined;
}

export interface PanelEnsemble {
  ensemble: EnsembleView | undefined;
  session: EnsembleSession | undefined;
  /** /ensemble board 直达留言板的信号；值变化时 EnsemblePane 切到留言板页签（ADR-0131 §6） */
  boardNonce?: number | undefined;
  /** 已被通用入口消费的 nonce（见 EnsemblePane `boardNonceSeen`） */
  boardNonceSeen?: number | undefined;
  ensureClient?: (() => Promise<RpcClient>) | undefined;
  images?: AttachmentImageSource | undefined;
  prefs?: PrefsStore | undefined;
  pickImages?: DesktopHost["pickImages"] | undefined;
  fileLinks?: FileLinkHooks | undefined;
  openUrl: (url: string) => void;
  onOpenMember: (member: EnsembleMemberView) => void;
  onSelectMaestro?: (() => void) | undefined;
  resolveAppIcon?: ((app: ApplicationTarget) => Promise<string | undefined>) | undefined;
  resolveSiteIcon?: ((site: string) => Promise<string | undefined>) | undefined;
}

/** agent 标签的显示与操作；标签信息来自外壳的 watch 快照 */
export interface PanelAgents {
  tabs: ReadonlyMap<string, AgentTabInfo>;
  onSlot: (tabId: string, bounds: BrowserBounds) => void;
  onControl: (tabId: string, action: "takeover" | "return") => void;
  onDialog: (tabId: string, accept: boolean, text?: string) => void;
  onClose: (tabId: string) => void;
}

/** 标签上活动状态点的说明（与 AgentBrowserPane 的状态文案同一口径） */
const AGENT_TAB_STATE: Record<AgentTabInfo["state"], string> = {
  agent: "agent 控制中",
  busy: "agent 正在操作",
  taken_over: "已被你接管",
  ended: "已关闭",
};

function Glyph({
  kind,
}: {
  kind:
    | "changes"
    | "file"
    | "terminal"
    | "globe"
    | "plus"
    | "close"
    | "agent"
    | "ensemble"
    | "suite"
    | "plugin";
}) {
  const names: Record<typeof kind, IconName> = {
    changes: "git_commit",
    file: "file",
    terminal: "terminal",
    globe: "earth",
    agent: "robot",
    ensemble: "group",
    suite: "layout",
    plugin: "box_3",
    plus: "add",
    close: "close",
  };
  return (
    <Icon name={names[kind]} size={kind === "plus" ? ICON_MD : ICON_SM} className="sp-glyph" />
  );
}

function AppTabIcon({ icon }: { icon: string | undefined }) {
  const src = useDataUriBlobUrl(icon);
  return src === undefined ? (
    <Glyph kind="plugin" />
  ) : (
    <img src={src} alt="" className="sp-plugin-icon" />
  );
}

function tabTitle(
  tab: PanelTab,
  ensembleTitle?: string,
  suiteThreads?: readonly SuiteThreadView[],
  resolveAppTitle?: (tab: AppTab) => string,
  pages?: readonly SessionPage[],
): { name: string; project?: string; title: string } {
  if (tab.kind === "changes") return { name: "变更", title: "变更" };
  if (tab.kind === "new") return { name: "新标签页", title: "新标签页" };
  if (tab.kind === "page") {
    const found = pages?.find((p) => p.page === tab.page);
    const name = found?.title ?? tab.page;
    return { name, title: name };
  }
  if (tab.kind === "artifact") {
    return {
      name: tab.title,
      project: formatArtifactTypeLabel(tab.artifactType),
      title: tab.title,
    };
  }
  if (tab.kind === "app") {
    const name = resolveAppTitle?.(tab) ?? tab.title;
    return { name, title: name };
  }
  if (tab.kind === "ensemble") {
    const name = ensembleTitle !== undefined && ensembleTitle !== "" ? ensembleTitle : "合奏";
    return { name, title: name };
  }
  if (tab.kind === "ensemble_member") {
    const name = `@${tab.memberName}`;
    return { name, title: name };
  }
  if (tab.kind === "suite") {
    return { name: "组曲", title: "组曲" };
  }
  if (tab.kind === "suite_thread") {
    const liveTitle = suiteThreads?.find((t) => t.threadId === tab.threadId)?.title;
    const name = liveTitle !== undefined && liveTitle !== "" ? liveTitle : tab.title;
    return { name, title: name };
  }
  if (tab.kind === "terminal") return { name: "终端", project: tab.label, title: tab.cwd };
  if (tab.kind === "browser") {
    if (tab.agent !== undefined) {
      const name = tab.agent.title !== "" ? tab.agent.title : browserTabName(tab);
      return { name, project: tab.agent.child ? "子代理" : "agent", title: tab.agent.url };
    }
    return { name: browserTabName(tab), title: tab.url };
  }
  if (tab.kind === "shell")
    return { name: tab.name || (tab.command.split(/\r?\n/)[0] ?? ""), title: tab.command };
  if (tab.kind === "subagent") {
    const name = subagentTabName(tab);
    return { name, title: name };
  }
  const { name, scope } = fileTabLabel(tab);
  return { name, project: scope, title: tab.absolutePath };
}

/**
 * 标签上的文件名 + 项目名：项目名整段放得下才显示（projectFits），放不下时只占位不显示，
 * 不出现「一个字母加省略号」。占位保持标签宽度不变，显示与否不会来回切换。
 */
function TabLabel({ name, project }: { name: string; project: string | undefined }) {
  const label = useRef<HTMLSpanElement>(null);
  const [fits, setFits] = useState(true);
  useLayoutEffect(() => {
    const node = label.current;
    if (node === null || project === undefined) return;
    const measure = () => {
      const nameNode = node.querySelector<HTMLElement>(".sp-tab-name");
      const projectNode = node.querySelector<HTMLElement>(".sp-tab-project");
      if (nameNode === null || projectNode === null || node.clientWidth === 0) return;
      setFits(projectFits(node.clientWidth, nameNode.scrollWidth, projectNode.scrollWidth));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, [name, project]);
  return (
    <span className={`sp-tab-label${fits ? "" : " no-project"}`} ref={label}>
      <span className="sp-tab-name">{name}</span>
      {project !== undefined && (
        <span className="sp-tab-project" aria-hidden={fits ? undefined : true}>
          {project}
        </span>
      )}
    </span>
  );
}

function TabBar(props: SidePanelProps) {
  const { tabs, activeId, onActivate, onCloseTab, onMoveTab, onNewTab } = props;
  const [dragging, setDragging] = useState<string | null>(null);
  const bar = useRef<HTMLDivElement>(null);

  // 选中的标签滚进可见区；拖窄面板时也要重新滚，不然选中的标签会被挤到右边看不见。
  // 用户用滚轮主动滚过之后，标签与激活项不变时不再拉回（ADR-0060 面板标签栏）。
  const userScrolled = useRef(false);
  useEffect(() => {
    userScrolled.current = false;
    const reveal = () => {
      if (userScrolled.current) return;
      const node = bar.current?.querySelector<HTMLElement>(
        `[data-tab-id="${CSS.escape(activeId)}"]`,
      );
      // jsdom 没有 scrollIntoView
      if (node && "scrollIntoView" in node)
        node.scrollIntoView({ block: "nearest", inline: "nearest" });
    };
    reveal();
    const node = bar.current;
    if (node === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, [activeId, tabs.length]);

  // 竖向滚轮在标签栏上左右滚动（触控板横划的 deltaX 保持原生）；两端有遮挡时两端渐隐
  useEffect(() => {
    const node = bar.current;
    if (node === null) return;
    const overflows = () => node.scrollWidth > node.clientWidth;
    const updateFades = () => {
      if (!overflows()) {
        delete node.dataset.fadeLeft;
        delete node.dataset.fadeRight;
        return;
      }
      const max = node.scrollWidth - node.clientWidth;
      if (node.scrollLeft > 1) node.dataset.fadeLeft = "";
      else delete node.dataset.fadeLeft;
      if (node.scrollLeft < max - 1) node.dataset.fadeRight = "";
      else delete node.dataset.fadeRight;
    };
    const onWheel = (event: WheelEvent) => {
      // 触控板横划（deltaX 非零）按原生处理，不改写方向
      if (event.deltaX !== 0) return;
      if (event.deltaY === 0) return;
      // 只有在溢出时才接管滚轮：不溢出的事件冒泡给上层滚动区
      if (!overflows()) return;
      event.preventDefault();
      userScrolled.current = true;
      node.scrollLeft += event.deltaY;
    };
    const onScroll = () => {
      updateFades();
    };
    updateFades();
    node.addEventListener("wheel", onWheel, { passive: false });
    node.addEventListener("scroll", onScroll, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(updateFades);
      observer.observe(node);
    }
    // 新增/关闭/换名标签只改内容不改容器尺寸，ResizeObserver 不会触发；
    // 内容变化后 scrollWidth 变了，渐隐需要重算
    let mutations: MutationObserver | undefined;
    if (typeof MutationObserver !== "undefined") {
      mutations = new MutationObserver(updateFades);
      mutations.observe(node, { childList: true, subtree: true, characterData: true });
    }
    return () => {
      node.removeEventListener("wheel", onWheel);
      node.removeEventListener("scroll", onScroll);
      observer?.disconnect();
      mutations?.disconnect();
    };
    // 标签数量与激活项变化后 React 已提交新子节点，effect 重跑时 updateFades 立即重算
  }, [activeId, tabs.length]);

  return (
    <div className="sp-tabbar">
      <div className="sp-tabs" role="tablist" aria-label="面板标签" ref={bar}>
        {tabs.map((tab) => {
          const appMeta = tab.kind === "app" ? props.apps?.resolveMeta(tab) : undefined;
          const { name, project, title } = tabTitle(
            tab,
            props.ensemble?.ensemble?.title,
            props.suite?.suiteView?.threads,
            (appTab) => props.apps?.resolveMeta(appTab).title ?? appTab.title,
            props.page?.pages,
          );
          const active = tab.id === activeId;
          const ensembleDot =
            tab.kind === "ensemble" ? ensembleStatusDot(props.ensemble?.ensemble) : undefined;
          const suiteDot =
            tab.kind === "suite" ? suiteStatusDot(props.suite?.suiteView) : undefined;
          const suiteThreadWarn =
            tab.kind === "suite_thread" &&
            (props.suite?.suiteView?.needsAttentionThreads.includes(tab.threadId) ?? false);
          const subagentWarn =
            tab.kind === "subagent" &&
            (props.subagents?.pendingPermissions?.some(
              (p) => p.childSessionId === tab.childSessionId || p.parentCallId === tab.parentCallId,
            ) ??
              false);
          return (
            <div
              key={tab.id}
              data-tab-id={tab.id}
              className={`sp-tab${active ? " on" : ""}${subagentWarn || suiteThreadWarn ? " warn" : ""}${tab.kind === "browser" && tab.agent !== undefined ? " agent" : ""}${tab.kind === "browser" && tab.agent?.state === "busy" ? " busy" : ""}${dragging === tab.id ? " dragging" : ""}`}
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              title={title}
              draggable
              onDragStart={(event) => {
                setDragging(tab.id);
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/x-nocturne-tab", tab.id);
              }}
              onDragEnd={() => {
                setDragging(null);
              }}
              onDragOver={(event) => {
                if (dragging === null) return;
                event.preventDefault();
                if (dragging !== tab.id) onMoveTab(dragging, tab.id);
              }}
              onDrop={(event) => {
                event.preventDefault();
                setDragging(null);
              }}
              onClick={() => {
                onActivate(tab.id);
              }}
              onMouseDown={(event) => {
                // 中键关闭
                if (event.button === 1) {
                  event.preventDefault();
                  onCloseTab(tab.id);
                }
              }}
              onKeyDown={(event) => {
                const index = tabs.findIndex((t) => t.id === tab.id);
                if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
                  const next = tabs[index + (event.key === "ArrowRight" ? 1 : -1)];
                  if (next !== undefined) onActivate(next.id);
                } else if (event.key === "Delete") {
                  onCloseTab(tab.id);
                }
              }}
            >
              {tab.kind === "ensemble" ? (
                ensembleDot !== undefined ? (
                  <span className={`sp-ensemble-dot ${ensembleDot}`} aria-hidden="true" />
                ) : (
                  <Glyph kind="ensemble" />
                )
              ) : tab.kind === "suite" ? (
                suiteDot !== undefined ? (
                  <span className={`sp-ensemble-dot ${suiteDot}`} aria-hidden="true" />
                ) : (
                  <Glyph kind="suite" />
                )
              ) : tab.kind === "browser" && tab.agent !== undefined ? (
                <Glyph kind="agent" />
              ) : tab.kind === "browser" && props.browsers !== undefined ? (
                <BrowserTabIcon pool={props.browsers} tab={tab} globe={<Glyph kind="globe" />} />
              ) : tab.kind === "app" ? (
                <AppTabIcon icon={appMeta?.icon ?? tab.icon} />
              ) : tab.kind === "artifact" ? (
                <Icon name="layout_right" size={ICON_SM} className="sp-glyph" />
              ) : (
                <Glyph
                  kind={
                    tab.kind === "new" || tab.kind === "browser"
                      ? "globe"
                      : tab.kind === "subagent" ||
                          tab.kind === "ensemble_member" ||
                          tab.kind === "suite_thread"
                        ? "agent"
                        : tab.kind === "shell"
                          ? "terminal"
                          : tab.kind === "page"
                            ? "file"
                            : tab.kind
                  }
                />
              )}
              <TabLabel name={name} project={project} />
              {tab.kind === "browser" && tab.agent !== undefined && (
                <span
                  className={`sp-agent-dot${tab.agent.state === "busy" ? " busy" : ""}${
                    tab.agent.state === "taken_over" ? " taken" : ""
                  }`}
                  title={AGENT_TAB_STATE[tab.agent.state]}
                  aria-label={AGENT_TAB_STATE[tab.agent.state]}
                />
              )}
              <button
                type="button"
                className="sp-tab-close"
                aria-label={`关闭 ${name}`}
                title="关闭"
                onClick={(event) => {
                  event.stopPropagation();
                  onCloseTab(tab.id);
                }}
              >
                <Glyph kind="close" />
              </button>
            </div>
          );
        })}
      </div>
      <button
        type="button"
        className="sp-newtab"
        aria-label="新标签页"
        title="新标签页"
        onClick={onNewTab}
      >
        <Glyph kind="plus" />
      </button>
      {props.onToggleMaximized !== undefined && (
        <IconButton
          className="sp-maximize"
          aria-label={props.maximized ? "还原面板" : "最大化面板"}
          title={props.maximized ? "还原面板" : "最大化面板"}
          onClick={props.onToggleMaximized}
        >
          <Icon name={props.maximized ? "fullscreen_exit" : "fullscreen"} size={ICON_MD} />
        </IconButton>
      )}
    </div>
  );
}

function Kbd({ children }: { children: string }) {
  return <kbd className="sp-kbd">{children}</kbd>;
}

function NewTabPage({
  onOpenChanges,
  onQuickOpen,
  onOpenTerminal,
  onAddress,
  canOpenFiles,
  hasSession,
  hasTerminal,
}: Pick<
  SidePanelProps,
  "onOpenChanges" | "onQuickOpen" | "onOpenTerminal" | "onAddress" | "canOpenFiles"
> & {
  hasSession: boolean;
  hasTerminal: boolean;
}) {
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
  }, []);
  return (
    <div className="sp-newpage">
      <form
        className="sp-address"
        onSubmit={(event) => {
          event.preventDefault();
          setError(undefined);
          void onAddress(address).then((message) => {
            if (message === undefined) setAddress("");
            setError(message);
          });
        }}
      >
        <input
          ref={input}
          value={address}
          aria-label="地址栏"
          placeholder="输入网址或 HTML 文件路径"
          spellCheck={false}
          onChange={(event) => {
            setAddress(event.target.value);
            setError(undefined);
          }}
        />
      </form>
      {error !== undefined && (
        <p className="sp-address-error" role="alert">
          {error}
        </p>
      )}
      <div className="sp-tools">
        <h4>工具</h4>
        <div className="sp-tool-grid">
          <button
            type="button"
            className="sp-tool"
            disabled={!hasSession}
            title={hasSession ? undefined : "先打开一个会话"}
            onClick={onOpenChanges}
          >
            <Glyph kind="changes" />
            <span className="sp-tool-text">
              <span className="sp-tool-head">
                <span className="sp-tool-name">变更</span>
                <Kbd>{formatShortcut("Mod+Shift+G")}</Kbd>
              </span>
            </span>
          </button>
          <button
            type="button"
            className="sp-tool"
            disabled={!canOpenFiles}
            title={canOpenFiles ? undefined : "先打开一个会话"}
            onClick={onQuickOpen}
          >
            <Glyph kind="file" />
            <span className="sp-tool-text">
              <span className="sp-tool-head">
                <span className="sp-tool-name">文件</span>
                <Kbd>{formatShortcut("Mod+P")}</Kbd>
              </span>
            </span>
          </button>
          <button
            type="button"
            className="sp-tool"
            disabled={!hasTerminal}
            title={hasTerminal ? undefined : "这个环境没有终端"}
            onClick={onOpenTerminal}
          >
            <Glyph kind="terminal" />
            <span className="sp-tool-text">
              <span className="sp-tool-head">
                <span className="sp-tool-name">终端</span>
                <Kbd>{formatShortcut("Mod+`")}</Kbd>
              </span>
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}

// ── 变更 ──

/** 和对话里的改动卡片同一口径：没有删除行时只写 +N，不写 −0 */
function Counts({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="sp-counts">
      <span className="diff-add">+{added}</span>
      {removed > 0 && <span className="diff-del">−{removed}</span>}
    </span>
  );
}

function ChangeSection({
  item,
  label,
  title,
  loadDiff,
  highlighted,
  wrap,
  onWrap,
}: {
  item: ChangeItem;
  label: string;
  /** 悬停显示的完整路径 */
  title: string;
  loadDiff: PanelChangesSource["loadDiff"];
  highlighted: boolean;
  wrap: boolean;
  onWrap: (wrap: boolean) => void;
}) {
  const ref = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(false);
  const [result, setResult] = useState<TurnChangeDiff>();
  const [error, setError] = useState<string>();
  const loader = useRef(loadDiff);
  loader.current = loadDiff;
  // 进入可视区附近再读差异；没有 IntersectionObserver 的环境直接读
  useEffect(() => {
    const node = ref.current;
    if (node === null || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "600px 0px" },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, []);
  const fingerprint = `${item.added}:${item.removed}:${item.unavailable ?? ""}`;
  useEffect(() => {
    if (!visible || item.unavailable !== undefined) return;
    let alive = true;
    setResult(undefined);
    setError(undefined);
    loader
      .current(item.seq, item.path)
      .then((value) => {
        if (alive) setResult(value);
      })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      alive = false;
    };
  }, [visible, item.seq, item.path, item.unavailable, fingerprint]);
  return (
    <section
      ref={ref}
      className={`sp-change${highlighted ? " focus" : ""}${item.reverted ? " reverted" : ""}`}
      data-change-key={item.key}
      data-change-seq={item.seq}
      aria-label={`${label} 第 ${item.round} 轮`}
    >
      <header className="sp-change-head">
        {/* 从左边省略、保留文件名：rtl 容器里放 ltr 的 bdi */}
        <span className="sp-change-path" title={title}>
          <bdi>{label}</bdi>
        </span>
        {item.status === "added" && <Badge className="turn-change-tag">新建</Badge>}
        {item.status === "deleted" && <Badge className="turn-change-tag">已删除</Badge>}
        {item.reverted && <Badge className="turn-change-tag">已撤销</Badge>}
        <span className="sp-change-round">第 {item.round} 轮</span>
        {item.unavailable === undefined && <Counts added={item.added} removed={item.removed} />}
        <Button
          variant="ghost"
          size="sm"
          className="sp-wrap"
          aria-pressed={wrap}
          title="自动换行"
          onClick={() => {
            onWrap(!wrap);
          }}
        >
          换行
        </Button>
      </header>
      {item.unavailable !== undefined ? (
        <p className="turn-change-note">{item.unavailable}</p>
      ) : error !== undefined ? (
        <p className="conversation-error" role="alert">
          {error}
        </p>
      ) : result !== undefined ? (
        <DiffBody diff={result.diff} wrap={wrap} path={item.path} />
      ) : (
        <p className="turn-change-note" role="status">
          正在读取差异…
        </p>
      )}
    </section>
  );
}

function TreeDir({
  dir,
  depth,
  collapsed,
  expanded,
  onToggle,
  onToggleFile,
  onPick,
  selected,
  fullPath,
}: {
  dir: ChangeTreeDir;
  depth: number;
  collapsed: ReadonlySet<string>;
  expanded: ReadonlySet<string>;
  onToggle: (path: string) => void;
  onToggleFile: (file: ChangeFile) => void;
  onPick: (item: ChangeItem) => void;
  selected: string | undefined;
  /** 悬停显示的完整路径（系统写法） */
  fullPath: (path: string) => string;
}) {
  return (
    <>
      {dir.children.map((child) => {
        if (child.kind === "file") {
          const { file } = child;
          const multi = file.rounds.length > 1;
          const open = multi && expanded.has(file.key);
          const only = file.rounds[0];
          const on = file.rounds.some((round) => round.key === selected);
          return (
            <div key={file.key} className="sp-tree-group">
              <button
                type="button"
                className={`list-row sp-tree-file${on && !open ? " on" : ""}${file.reverted ? " reverted" : ""}`}
                style={{ paddingLeft: 8 + depth * 12 }}
                title={`${fullPath(file.path)} · ${String(file.rounds.length)} 轮`}
                aria-expanded={multi ? open : undefined}
                onClick={() => {
                  if (multi) onToggleFile(file);
                  else if (only !== undefined) onPick(only);
                }}
              >
                {multi ? (
                  <Icon
                    name="right_small"
                    size={ICON_SM}
                    className={`fold-arrow${open ? " down" : ""}`}
                  />
                ) : (
                  <span className="sp-tree-spacer" aria-hidden="true" />
                )}
                <span className="sp-tree-name">{child.name}</span>
                {multi && <span className="sp-tree-round">{file.rounds.length} 轮</span>}
                {file.unavailable === undefined && (
                  <Counts added={file.added} removed={file.removed} />
                )}
              </button>
              {open &&
                file.rounds.map((round) => (
                  <button
                    key={round.key}
                    type="button"
                    className={`list-row sp-tree-file sp-tree-roundrow${selected === round.key ? " on" : ""}${round.reverted ? " reverted" : ""}`}
                    style={{ paddingLeft: 8 + (depth + 1) * 12 + 12 }}
                    title={`${fullPath(file.path)} · 第 ${String(round.round)} 轮`}
                    onClick={() => {
                      onPick(round);
                    }}
                  >
                    <span className="sp-tree-name">
                      第 {round.round} 轮{round.reverted ? "（已撤销）" : ""}
                    </span>
                    {round.unavailable === undefined && (
                      <Counts added={round.added} removed={round.removed} />
                    )}
                  </button>
                ))}
            </div>
          );
        }
        const open = !collapsed.has(child.path);
        return (
          <div key={child.path} className="sp-tree-group">
            <button
              type="button"
              className="list-row sp-tree-dir"
              style={{ paddingLeft: 8 + depth * 12 }}
              aria-expanded={open}
              onClick={() => {
                onToggle(child.path);
              }}
            >
              <Icon
                name="right_small"
                size={ICON_SM}
                className={`fold-arrow${open ? " down" : ""}`}
              />
              <span className="sp-tree-name">{child.name}</span>
            </button>
            {open && (
              <TreeDir
                dir={child}
                depth={depth + 1}
                collapsed={collapsed}
                expanded={expanded}
                onToggle={onToggle}
                onToggleFile={onToggleFile}
                onPick={onPick}
                selected={selected}
                fullPath={fullPath}
              />
            )}
          </div>
        );
      })}
    </>
  );
}

function toggled(set: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(set);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/**
 * diff 和文件树之间的分隔条（ADR-0060 修订 2026-10-18（二））：拖动或 ← → 调整树宽，
 * 范围 CHANGE_TREE_MIN_WIDTH–CHANGE_TREE_MAX_WIDTH。树在右边：往左拖、按 ← 变宽。
 * 拖动中只改本地宽度，松手才交给 onCommit（写进会话面板）。
 */
export function TreeSplitter({
  width,
  onLive,
  onCommit,
}: {
  width: number;
  onLive: (width: number) => void;
  onCommit: (width: number) => void;
}) {
  const drag = useRef<{ startX: number; startWidth: number; width: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  return (
    <div
      className={`sp-tree-split${dragging ? " drag" : ""}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="调整文件树宽度"
      aria-valuenow={width}
      aria-valuemin={CHANGE_TREE_MIN_WIDTH}
      aria-valuemax={CHANGE_TREE_MAX_WIDTH}
      tabIndex={0}
      onPointerDown={(event) => {
        // preventDefault 防止拖动时选中文字，但也拦掉了默认聚焦：手动聚焦，点过就能用 ← →
        event.preventDefault();
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { startX: event.clientX, startWidth: width, width };
        setDragging(true);
      }}
      onPointerMove={(event) => {
        const state = drag.current;
        if (state === null) return;
        state.width = clampTreeWidth(state.startWidth + (state.startX - event.clientX));
        onLive(state.width);
      }}
      onPointerUp={(event) => {
        const state = drag.current;
        if (state === null) return;
        drag.current = null;
        setDragging(false);
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
        onCommit(state.width);
      }}
      onPointerCancel={() => {
        const state = drag.current;
        if (state === null) return;
        drag.current = null;
        setDragging(false);
        onCommit(state.width);
      }}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 48 : 16;
        let next: number;
        if (event.key === "ArrowLeft") next = width + step;
        else if (event.key === "ArrowRight") next = width - step;
        else if (event.key === "Home") next = CHANGE_TREE_MIN_WIDTH;
        else if (event.key === "End") next = CHANGE_TREE_MAX_WIDTH;
        else return;
        event.preventDefault();
        onCommit(clampTreeWidth(next));
      }}
    />
  );
}

function ChangesView({
  tab,
  source,
  treeWidth,
  onTreeWidth,
  wrap,
  onWrap,
}: {
  tab: ChangesTab;
  source: PanelChangesSource | undefined;
  treeWidth: number;
  onTreeWidth: (width: number) => void;
  wrap: boolean;
  onWrap: (wrap: boolean) => void;
}) {
  const [filter, setFilter] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<string>();
  const [pendingScroll, setPendingScroll] = useState<{ key: string; token: number }>();
  const scrollToken = useRef(0);
  /** 拖动中的树宽；松手后回到会话记住的宽度 */
  const [live, setLive] = useState<number>();
  const list = useRef<HTMLDivElement>(null);
  const items = useMemo(
    () => (source === undefined ? [] : collectChanges(source.turns.values(), source.userSeqs)),
    [source],
  );
  const files = useMemo(() => groupChanges(items), [items]);
  // Windows 工作区按 Windows 写法显示路径（工作区外的分组是 Z:\nocturne-mockups）
  const windows = source !== undefined && isWindowsPath(source.workspace);
  const label = (path: string) => nativeSeparators(displayPath(path, source?.workspace), windows);
  const fullPath = (path: string) => nativeSeparators(path, windows);
  const query = filter.trim().toLowerCase();
  const matches = (path: string) => query === "" || label(path).toLowerCase().includes(query);
  const shownFiles = files.filter((file) => matches(file.path));
  const shown = items.filter((item) => matches(item.path));
  const tree = buildChangeTree(shownFiles, (file) => label(file.path), windows ? "\\" : "/");
  const rounds = new Set(items.map((item) => item.seq)).size;
  const scrollTo = (key: string | undefined) => {
    if (key === undefined) return;
    const node = list.current?.querySelector<HTMLElement>(`[data-change-key="${CSS.escape(key)}"]`);
    if (node && "scrollIntoView" in node) node.scrollIntoView({ block: "start" });
  };
  // 「查看变更」定位到那一轮：先选中对应项，再在 DOM 提交后的 layout effect 里滚入视野
  useLayoutEffect(() => {
    if (tab.focusSeq === undefined) return;
    const first = items.find((item) => item.seq === tab.focusSeq);
    setSelected(first?.key);
    if (first !== undefined) {
      scrollToken.current += 1;
      setPendingScroll({ key: first.key, token: scrollToken.current });
    }
    // items 变化不重新定位，避免轮次刷新时跳动
  }, [tab.focusSeq, tab.focusNonce, items.length > 0]);
  useLayoutEffect(() => {
    if (pendingScroll === undefined) return;
    scrollTo(pendingScroll.key);
  }, [pendingScroll]);
  if (source === undefined) {
    return <div className="sp-empty">没有打开的会话</div>;
  }
  if (items.length === 0) {
    return <div className="sp-empty">本会话还没有文件改动</div>;
  }
  const pick = (item: ChangeItem) => {
    setSelected(item.key);
    scrollTo(item.key);
  };
  const width = live ?? treeWidth;
  return (
    <div className="sp-changes" style={{ ["--sp-tree-width" as string]: `${String(width)}px` }}>
      <div className="sp-changes-diff" ref={list}>
        {shown.map((item) => (
          <ChangeSection
            key={item.key}
            item={item}
            label={label(item.path)}
            title={fullPath(item.path)}
            loadDiff={source.loadDiff}
            highlighted={selected === item.key}
            wrap={wrap}
            onWrap={onWrap}
          />
        ))}
        {shown.length === 0 && <div className="sp-empty">没有匹配的文件</div>}
      </div>
      <TreeSplitter
        width={width}
        onLive={setLive}
        onCommit={(next) => {
          setLive(undefined);
          onTreeWidth(next);
        }}
      />
      <aside className="sp-changes-tree" aria-label="改动的文件">
        <div className="sp-tree-summary">
          本会话 {rounds} 轮，{files.length} 个文件
        </div>
        <input
          className="sp-filter"
          value={filter}
          placeholder="筛选文件"
          aria-label="筛选文件"
          spellCheck={false}
          onChange={(event) => {
            setFilter(event.target.value);
          }}
        />
        <div className="sp-tree">
          <TreeDir
            dir={tree}
            depth={0}
            collapsed={collapsed}
            expanded={expanded}
            selected={selected}
            fullPath={fullPath}
            onToggle={(path) => {
              setCollapsed((current) => toggled(current, path));
            }}
            onToggleFile={(file) => {
              const opening = !expanded.has(file.key);
              setExpanded((current) => toggled(current, file.key));
              // 展开时顺带跳到最新一轮
              const newest = file.rounds[0];
              if (opening && newest !== undefined) pick(newest);
            }}
            onPick={pick}
          />
        </div>
      </aside>
    </div>
  );
}

// ── 文件 ──

type FileState =
  | { kind: "loading" }
  | { kind: "text"; text: string; bytes: number }
  | { kind: "image"; url: string; blob: Blob; bytes: number; broken?: boolean }
  | { kind: "error"; code: string | undefined; message: string };

function fileErrorText(code: string | undefined, message: string): string {
  switch (code) {
    case "file_not_found":
      return "文件已不存在";
    case "file_too_large":
      return "文件超过 2 MB，面板里不显示";
    case "file_binary":
      return "二进制文件，面板里无法预览";
    case "file_network_path":
      return "不读取网络路径上的文件";
    case "file_not_regular":
      return "这不是普通文件";
    case "file_read_timeout":
      return "读取超时，所在磁盘可能不可用";
    default:
      return message;
  }
}

function CodeArea({ tab, text, wrap }: { tab: FileTab; text: string; wrap: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const viewer = useRef<CodeViewer | null>(null);
  const [error, setError] = useState<string>();
  const target = useRef(tab);
  target.current = tab;
  // 换行开关不进挂载 effect 的依赖：切换时只重配，不重建编辑器
  const wrapRef = useRef(wrap);
  wrapRef.current = wrap;
  useEffect(() => {
    const parent = host.current;
    if (parent === null) return;
    let disposed = false;
    // 编辑器模块按需加载：不打开文件标签就不进首屏包
    void import("./code-viewer")
      .then(({ mountCodeViewer }) =>
        mountCodeViewer(parent, {
          text,
          path: target.current.absolutePath,
          line: target.current.line,
          endLine: target.current.endLine,
          wrap: wrapRef.current,
        }),
      )
      .then((mounted) => {
        if (disposed) {
          mounted.destroy();
          return;
        }
        // 模块加载期间开关可能已经变了
        mounted.setWrap(wrapRef.current);
        viewer.current = mounted;
      })
      .catch((e: unknown) => {
        if (!disposed) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      disposed = true;
      viewer.current?.destroy();
      viewer.current = null;
    };
  }, [text]);
  useEffect(() => {
    viewer.current?.reveal(tab.line, tab.endLine);
  }, [tab.line, tab.endLine, tab.focusNonce]);
  useEffect(() => {
    viewer.current?.setWrap(wrap);
  }, [wrap]);
  if (error !== undefined) {
    return <pre className={wrap ? "sp-code-fallback" : "sp-code-fallback nowrap"}>{text}</pre>;
  }
  return <div className="sp-code" ref={host} data-wrap={wrap ? "true" : "false"} />;
}

function FileView({
  tab,
  readFile,
  readerKey,
  actions,
  wrap,
  onWrap,
}: {
  tab: FileTab;
  readFile: SidePanelProps["readFile"];
  readerKey: string;
  actions: PanelFileActions;
  wrap: boolean;
  onWrap: (wrap: boolean) => void;
}) {
  const openViewer = useImageViewer();
  const saveFile = useSaveFile();
  const [state, setState] = useState<FileState>({ kind: "loading" });
  const [reload, setReload] = useState(0);
  const [actionError, setActionError] = useState<string>();
  const reader = useRef(readFile);
  reader.current = readFile;
  useEffect(() => {
    let alive = true;
    let url: string | undefined;
    setState({ kind: "loading" });
    reader
      .current(tab.absolutePath)
      .then((file) => {
        if (!alive) return;
        if (file.kind === "text") {
          setState({ kind: "text", text: file.text, bytes: file.bytes });
        } else {
          const blob = new Blob([file.data as BlobPart], { type: file.mimeType });
          url = URL.createObjectURL(blob);
          setState({ kind: "image", url, blob, bytes: file.bytes });
        }
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setState({
          kind: "error",
          code: e instanceof RpcError ? e.code : undefined,
          message: e instanceof Error ? e.message : String(e),
        });
      });
    return () => {
      alive = false;
      if (url !== undefined) URL.revokeObjectURL(url);
    };
    // 后台重新连上（readerKey 变化）也重读：启动时恢复的标签要等后台就绪
  }, [tab.absolutePath, reload, readerKey]);
  const run = (action: () => Promise<void>) => {
    setActionError(undefined);
    void action().catch((e: unknown) => {
      setActionError(e instanceof Error ? e.message : String(e));
    });
  };
  const { scope: project, path: rel } = fileTabLabel(tab);
  const missing = state.kind === "error" && state.code === "file_not_found";
  const externalOnly =
    state.kind === "error" && (state.code === "file_too_large" || state.code === "file_binary");
  const timedOut = state.kind === "error" && state.code === "file_read_timeout";
  const inWorkspace =
    tab.workspace !== undefined && relativeTo(tab.workspace, tab.absolutePath) !== undefined;
  const filename = baseName(tab.absolutePath);
  // 另存为：文本用已读到的文本，图片用已读到的 blob；桌面没有 SaveFileFn 时走 WebView2 下载
  // （外壳按「设置 › 常规 › 下载」弹系统另存为对话框）
  const saveAs =
    state.kind === "text"
      ? () => {
          triggerBytesDownload({
            filename,
            mimeType: "text/plain",
            bytes: new TextEncoder().encode(state.text),
            saveFile,
            onError: setActionError,
          });
        }
      : state.kind === "image"
        ? async () => {
            triggerBytesDownload({
              filename,
              mimeType: state.blob.type || "application/octet-stream",
              bytes: new Uint8Array(await state.blob.arrayBuffer()),
              saveFile,
              onError: setActionError,
            });
          }
        : undefined;
  return (
    <div className="sp-file">
      <header className="sp-file-head">
        <span className="sp-crumb" title={tab.absolutePath}>
          <span className="sp-crumb-project">{project}</span>
          <span className="sp-crumb-sep">/</span>
          <span className="sp-crumb-path">{rel}</span>
        </span>
        <FileOpenButton
          path={tab.absolutePath}
          line={tab.line}
          missing={missing}
          html={isHtmlPath(tab.absolutePath)}
          relativePath={inWorkspace ? rel : undefined}
          onSaveAs={saveAs}
          wrap={state.kind === "text" ? wrap : undefined}
          onWrap={onWrap}
          reloadKey={reload}
          actions={actions}
          onError={setActionError}
        />
        <IconButton
          size="sm"
          aria-label="重新读取"
          title="重新读取"
          onClick={() => {
            setReload((n) => n + 1);
          }}
        >
          <Icon name="refresh_2" size={ICON_MD} className="sp-glyph" />
        </IconButton>
      </header>
      {actionError !== undefined && (
        <p className="sp-file-error" role="alert">
          {actionError}
        </p>
      )}
      <div className="sp-file-body">
        {state.kind === "loading" ? (
          <div className="sp-empty" role="status">
            正在读取…
          </div>
        ) : state.kind === "text" ? (
          <CodeArea tab={tab} text={state.text} wrap={wrap} />
        ) : state.kind === "image" ? (
          <div className="sp-image">
            {state.broken === true ? (
              <img src={state.url} alt={rel} />
            ) : (
              <button
                type="button"
                className="sp-image-open"
                aria-label={rel}
                onClick={(event) => {
                  const last = tab.absolutePath.split(/[\\/]/).pop();
                  const filename = last !== undefined && last !== "" ? last : rel;
                  openViewer(
                    [{ src: state.url, filename, alt: rel, blob: state.blob }],
                    0,
                    event.currentTarget,
                  );
                }}
              >
                <img
                  src={state.url}
                  alt={rel}
                  onError={() => {
                    setState((prev) =>
                      prev.kind === "image" && prev.url === state.url
                        ? { ...prev, broken: true }
                        : prev,
                    );
                  }}
                />
              </button>
            )}
          </div>
        ) : (
          <div className="sp-empty sp-file-missing">
            <p>{fileErrorText(state.code, state.message)}</p>
            {timedOut && (
              <div className="sp-file-actions">
                <Button
                  onClick={() => {
                    setReload((n) => n + 1);
                  }}
                >
                  重试
                </Button>
              </div>
            )}
            {externalOnly && (
              <div className="sp-file-actions">
                <Button
                  onClick={() => {
                    run(() => actions.openExternal(tab.absolutePath));
                  }}
                >
                  在外部编辑器打开
                </Button>
                <Button
                  onClick={() => {
                    run(() => actions.reveal(tab.absolutePath));
                  }}
                >
                  {isMacOS() ? "在访达中显示" : "在资源管理器中显示"}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ── 面板 ──

function FileDiffView({
  tab,
  wrap,
  onWrap,
}: {
  tab: FileTab & { diffText: string };
  wrap: boolean;
  onWrap: (next: boolean) => void;
}) {
  const { path } = fileTabLabel(tab);
  const counts = diffCounts(tab.diffText);
  return (
    <div className="sp-changes-diff thin-scroll">
      <section className="sp-change" aria-label={path}>
        <header className="sp-change-head">
          <span className="sp-change-path" title={tab.absolutePath}>
            <bdi>{path}</bdi>
          </span>
          <Counts added={counts.add} removed={counts.del} />
          <Button
            variant="ghost"
            size="sm"
            className="sp-wrap"
            aria-pressed={wrap}
            title="自动换行"
            onClick={() => {
              onWrap(!wrap);
            }}
          >
            换行
          </Button>
        </header>
        {tab.diffText.trim() === "" ? (
          <p className="turn-change-note">无文本差异</p>
        ) : (
          <DiffBody diff={tab.diffText} wrap={wrap} path={tab.absolutePath} />
        )}
      </section>
    </div>
  );
}

export function SidePanel(props: SidePanelProps) {
  const { tabs, activeId, overlay, width, onResize, changes, hidden = false, maximized } = props;
  const layoutWidth = maximized ? "100%" : width;
  const panes = props.panes ?? tabs;
  const current = new Set(tabs.map((tab) => tab.id));
  const drag = useRef<{ startX: number; startWidth: number; width: number } | null>(null);
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    // 同 TreeSplitter：preventDefault 拦掉了默认聚焦，手动聚焦后才能用 ← →
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { startX: event.clientX, startWidth: width, width };
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (state === null) return;
    // 分隔条在面板左边：往左拖变宽
    state.width = state.startWidth + (state.startX - event.clientX);
    onResize(state.width, false);
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (state === null) return;
    drag.current = null;
    event.currentTarget.releasePointerCapture(event.pointerId);
    onResize(state.width, true);
  };
  const onSplitterKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 64 : 16;
    if (event.key === "ArrowLeft") onResize(width + step, true);
    else if (event.key === "ArrowRight") onResize(width - step, true);
    else return;
    event.preventDefault();
  };
  return (
    <ImageViewerBoundary>
      <div
        className={`sp-rail${overlay ? " overlay" : ""}${props.motion ? ` sp-${props.motion}` : ""}`}
        style={{ width: layoutWidth }}
        hidden={hidden}
        onAnimationEnd={(event) => {
          if (event.target === event.currentTarget) props.onMotionEnd?.();
        }}
      >
        <aside
          className="side-panel thin-scroll"
          style={{ width: layoutWidth }}
          aria-label="右侧面板"
          hidden={hidden}
          inert={props.motion === "closing"}
          aria-hidden={props.motion === "closing" || undefined}
        >
          {!maximized && (
            <div
              className="column-splitter sp-splitter"
              role="separator"
              aria-orientation="vertical"
              aria-label="调整面板宽度"
              aria-valuenow={width}
              tabIndex={0}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
              onKeyDown={onSplitterKey}
            />
          )}
          <TabBar {...props} />
          <div className="sp-content">
            {panes.map((tab) => (
              <div
                key={tab.id}
                className="sp-pane"
                role="tabpanel"
                hidden={tab.id !== activeId || !current.has(tab.id)}
              >
                {tab.kind === "new" ? (
                  <NewTabPage
                    onOpenChanges={props.onOpenChanges}
                    onQuickOpen={props.onQuickOpen}
                    onOpenTerminal={props.onOpenTerminal}
                    onAddress={props.onAddress}
                    canOpenFiles={props.canOpenFiles}
                    hasSession={changes !== undefined}
                    hasTerminal={props.terminals !== undefined}
                  />
                ) : tab.kind === "app" ? (
                  props.apps === undefined ? (
                    <div className="sp-app-pane" />
                  ) : (
                    <AppPane
                      tab={{ ...tab, title: props.apps.resolveMeta(tab).title }}
                      sessionId={props.apps.sessionId}
                      session={props.apps.session}
                      visible={!hidden && tab.id === activeId && current.has(tab.id)}
                      delivery={props.apps.deliveryFor(tab)}
                      openCallSeq={props.apps.openCallSeqFor?.(tab)}
                      pluginDisabled={props.apps.resolveMeta(tab).disabled}
                      onAppMessage={props.apps.onAppMessage}
                      openExternalUrl={props.apps.openExternalUrl}
                      onDiagnosticLog={props.apps.onDiagnosticLog}
                      registerTeardown={props.apps.registerTeardown}
                    />
                  )
                ) : tab.kind === "changes" ? (
                  <ChangesView
                    tab={tab}
                    source={changes}
                    treeWidth={props.treeWidth ?? CHANGE_TREE_DEFAULT_WIDTH}
                    onTreeWidth={(next) => props.onTreeWidth?.(next)}
                    wrap={props.wrap !== false}
                    onWrap={(next) => props.onWrap?.(next)}
                  />
                ) : tab.kind === "terminal" ? (
                  props.terminals === undefined ? (
                    <div className="sp-empty">这个环境没有终端</div>
                  ) : (
                    <TerminalPane
                      tab={tab}
                      moving={props.motion !== undefined}
                      host={props.terminals}
                      loadShells={props.loadShells}
                      visible={!hidden && tab.id === activeId && current.has(tab.id)}
                      onShellChange={props.onShellChange}
                    />
                  )
                ) : tab.kind === "browser" ? (
                  tab.agent !== undefined ? (
                    props.agents === undefined ? (
                      <div className="sp-empty">这个环境不能查看 agent 标签</div>
                    ) : (
                      <AgentBrowserPane
                        info={props.agents.tabs.get(tab.agent.tabId) ?? tab.agent}
                        visible={!hidden && tab.id === activeId && current.has(tab.id)}
                        onSlot={props.agents.onSlot}
                        onControl={props.agents.onControl}
                        onDialog={props.agents.onDialog}
                        onClose={props.agents.onClose}
                      />
                    )
                  ) : props.browsers === undefined ? (
                    <div className="sp-empty">这个环境没有内置浏览器</div>
                  ) : (
                    <BrowserPane
                      tab={tab}
                      pool={props.browsers}
                      visible={!hidden && tab.id === activeId && current.has(tab.id)}
                      moving={props.motion !== undefined}
                      snapshot={
                        props.browserSnapshot?.tabId === tab.id
                          ? props.browserSnapshot.url
                          : undefined
                      }
                      workspace={props.workspace}
                      openExternal={props.openExternalUrl ?? (() => Promise.resolve())}
                    />
                  )
                ) : tab.kind === "subagent" ? (
                  props.subagents === undefined ? (
                    <div className="sp-empty">这个环境不能查看子代理</div>
                  ) : (
                    <SubagentPane
                      tab={tab}
                      parentSessionId={props.subagents.parentSessionId}
                      visible={!hidden && tab.id === activeId && current.has(tab.id)}
                      watcher={props.subagents.watcher}
                      runtime={props.subagents.runtime}
                      summary={props.subagents.summaryFor(tab.childSessionId)}
                      parentEntry={props.subagents.parentEntryFor(tab.parentCallId)}
                      workspace={props.workspace ?? ""}
                      images={props.subagents.images}
                      openUrl={props.subagents.openUrl}
                      pendingPermissions={props.subagents.pendingPermissions?.filter(
                        (p) =>
                          p.childSessionId === tab.childSessionId ||
                          p.parentCallId === tab.parentCallId,
                      )}
                      onRespondPermission={props.subagents.respondPermission}
                      shellKind={props.subagents.shellKind}
                      resolveAppIcon={props.subagents.resolveAppIcon}
                      resolveSiteIcon={props.subagents.resolveSiteIcon}
                    />
                  )
                ) : tab.kind === "shell" ? (
                  <ShellPane
                    taskId={tab.taskId}
                    name={tab.name}
                    command={tab.command}
                    task={props.shells?.tasks.find((task) => task.taskId === tab.taskId)}
                    session={props.shells?.session}
                    visible={!hidden && tab.id === activeId && current.has(tab.id)}
                  />
                ) : tab.kind === "suite" ? (
                  props.suite?.session !== undefined && props.suite.onUpdateSuite !== undefined ? (
                    <SuitePane
                      suiteId={props.suite.suiteId}
                      suiteRecord={props.suite.suiteRecord}
                      suiteView={props.suite.suiteView}
                      session={props.suite.session}
                      client={props.suite.client}
                      openUrl={props.suite.openUrl}
                      openDirectory={props.suite.openDirectory}
                      onOpenThread={props.suite.onOpenThread}
                      onUpdateSuite={props.suite.onUpdateSuite}
                      version={props.suite.version}
                    />
                  ) : (
                    <div className="suite-pane" />
                  )
                ) : tab.kind === "suite_thread" ? (
                  props.suite?.ensureClient !== undefined &&
                  props.suite.session !== undefined &&
                  props.suite.images !== undefined &&
                  props.suite.pickImages !== undefined ? (
                    <SuiteThreadPane
                      onForked={props.onResidentForked}
                      threadId={tab.threadId}
                      childSessionId={tab.childSessionId}
                      coordinatorSession={props.suite.session}
                      workspace={props.workspace ?? ""}
                      ensureClient={props.suite.ensureClient}
                      images={props.suite.images}
                      openUrl={props.suite.openUrl}
                      fileLinks={props.suite.fileLinks}
                      prefs={props.suite.prefs}
                      pickImages={props.suite.pickImages}
                      resolveAppIcon={props.suite.resolveAppIcon}
                      resolveSiteIcon={props.suite.resolveSiteIcon}
                    />
                  ) : (
                    <div className="sp-ensemble-member" />
                  )
                ) : tab.kind === "ensemble" ? (
                  props.ensemble?.ensemble !== undefined && props.ensemble.session !== undefined ? (
                    <EnsemblePane
                      ensemble={props.ensemble.ensemble}
                      session={props.ensemble.session}
                      fileLinks={props.ensemble.fileLinks}
                      openUrl={props.ensemble.openUrl}
                      onOpenMember={props.ensemble.onOpenMember}
                      onSelectMaestro={props.ensemble.onSelectMaestro}
                      boardNonce={props.ensemble.boardNonce}
                      boardNonceSeen={props.ensemble.boardNonceSeen}
                      visible={!hidden && tab.id === activeId && current.has(tab.id)}
                    />
                  ) : (
                    <div className="ensemble-pane" />
                  )
                ) : tab.kind === "ensemble_member" ? (
                  props.ensemble?.ensureClient !== undefined &&
                  props.ensemble.images !== undefined &&
                  props.ensemble.pickImages !== undefined ? (
                    <EnsembleMemberPane
                      onForked={props.onResidentForked}
                      childSessionId={tab.childSessionId}
                      memberName={tab.memberName}
                      memberStatus={
                        props.ensemble.ensemble?.members.find(
                          (item) => item.childSessionId === tab.childSessionId,
                        )?.status
                      }
                      ensembleStatus={props.ensemble.ensemble?.status}
                      workspace={props.workspace ?? ""}
                      ensureClient={props.ensemble.ensureClient}
                      images={props.ensemble.images}
                      openUrl={props.ensemble.openUrl}
                      fileLinks={props.ensemble.fileLinks}
                      prefs={props.ensemble.prefs}
                      pickImages={props.ensemble.pickImages}
                      resolveAppIcon={props.ensemble.resolveAppIcon}
                      resolveSiteIcon={props.ensemble.resolveSiteIcon}
                    />
                  ) : (
                    <div className="sp-ensemble-member" />
                  )
                ) : tab.kind === "page" ? (
                  <PagePane
                    page={props.page?.pages.find((p) => p.page === tab.page)}
                    selectedVersion={tab.version}
                    session={props.page?.session}
                    comments={props.page?.commentsForPage?.(tab.page)}
                    onSelectVersion={(version) => {
                      props.page?.onSelectVersion(tab.id, version);
                    }}
                  />
                ) : tab.kind === "artifact" ? (
                  <ArtifactPane
                    tab={tab}
                    visible={!hidden && tab.id === activeId && current.has(tab.id)}
                    moving={props.motion !== undefined}
                    host={props.artifacts?.host}
                    api={props.artifacts?.api}
                    openExternal={props.openExternalUrl ?? (() => Promise.resolve())}
                    latestOrigins={props.artifacts?.latestOrigins}
                    originsVersion={props.artifacts?.originsVersion}
                    thumbnailApi={props.artifacts?.thumbnailApi}
                    onNewTab={props.onNewTab}
                    thumbnail={props.artifacts?.records?.find((record) => record.url === tab.url)}
                    onMetaChange={(meta) => {
                      props.artifacts?.onMetaChange(tab.id, meta);
                    }}
                  />
                ) : tab.diffText !== undefined ? (
                  <FileDiffView
                    tab={{ ...tab, diffText: tab.diffText }}
                    wrap={props.wrap !== false}
                    onWrap={(next) => props.onWrap?.(next)}
                  />
                ) : (
                  <FileView
                    tab={tab}
                    readFile={props.readFile}
                    readerKey={props.readerKey}
                    actions={props.fileActions}
                    wrap={props.fileWrap !== false}
                    onWrap={(next) => props.onFileWrap?.(next)}
                  />
                )}
              </div>
            ))}
          </div>
        </aside>
      </div>
    </ImageViewerBoundary>
  );
}
