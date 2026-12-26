import type { FontFamily } from "./appearance";
import type { NotifyResult } from "./notify";
import type { PickedImage } from "./picked-images";
import type { BackendMessage } from "./types";
import type { RawChangelogEntry } from "./versions";

/**
 * updater 插件发现的新版本（前端只拿展示数据与安装入口；
 * Windows 下 downloadAndInstall 期间进程被安装器接管退出，Promise 可能不返回）。
 */
export interface AvailableUpdate {
  version: string;
  /** 发布说明（latest.json 的 notes）；没有为 null */
  notes: string | null;
  /** latest.json 携带的全部版本更新日志；旧服务端可能没有 */
  changelog?: readonly RawChangelogEntry[] | undefined;
  downloadAndInstall: (
    onProgress?: (downloaded: number, total: number | undefined) => void,
  ) => Promise<void>;
}

/** 外壳终端推来的消息（src-tauri/src/terminal.rs TerminalMessage） */
export type TerminalMessage =
  { kind: "output"; data: string } | { kind: "exit"; code: number | null };

/**
 * 面板终端（ADR-0060 第 4 节）：pty 在 Tauri 外壳。shell 只能是外壳认可的可执行文件，
 * 参数由外壳按 shell 种类决定，前端只给路径、工作目录和尺寸。
 */
export interface TerminalHost {
  open: (
    input: { shell: string; cwd: string; cols: number; rows: number },
    onMessage: (message: TerminalMessage) => void,
  ) => Promise<number>;
  write: (id: number, data: string) => Promise<void>;
  resize: (id: number, cols: number, rows: number) => Promise<void>;
  /** 结束进程；已经结束的也返回成功 */
  close: (id: number) => Promise<void>;
  /** 读系统剪贴板文本（右键粘贴）；剪贴板里没有文本时是空串 */
  readClipboard: () => Promise<string>;
  /**
   * 写系统剪贴板文本（Ctrl+Shift+C、右键复制）。WebView2 里 navigator.clipboard.writeText
   * 会静默失败，所以由外壳写；失败时抛错，界面要给出提示。
   */
  writeClipboard: (text: string) => Promise<void>;
  /** macOS 默认登录 shell 绝对路径（Windows 返回 null） */
  loginShell?: () => Promise<string | null>;
}

/** 外壳浏览器推来的页面事件（src-tauri/src/browser.rs BrowserMessage） */
export type BrowserMessage =
  | { kind: "url"; url: string }
  | { kind: "title"; title: string }
  | { kind: "loading"; loading: boolean }
  | { kind: "history"; back: boolean; forward: boolean }
  /** 网站图标 PNG 字节；没有图标时 null */
  | { kind: "favicon"; png: number[] | null }
  /** target=_blank / window.open：在本会话开一个新浏览器标签 */
  | { kind: "newWindow"; url: string }
  /** 被导航规则拦下（外部程序、应用自身地址、网页跳本地文件等） */
  | { kind: "blocked"; url: string; reason: string; message: string }
  | { kind: "download"; state: "started" | "finished" | "failed"; name: string }
  /** 焦点在网页里时按下的应用快捷键（Ctrl+B / T / P / `） */
  | { kind: "shortcut"; key: "b" | "t" | "p" | "backquote" }
  /** 网页进出全屏：全屏期间外壳让 webview 铺满窗口，布局只记下不生效 */
  | { kind: "fullscreen"; on: boolean };

/** 浏览器在窗口里的位置（CSS 像素，相对窗口客户区左上角） */
export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type BrowserAction = "reload" | "back" | "forward" | "stop" | "devtools" | "focus";

/**
 * 面板内置浏览器（ADR-0060 第 5 节、desktop.md 5.10）：每个浏览器标签一个外壳子 webview，
 * 叠在主界面上方。导航规则、隔离和下载都在外壳；前端只给地址和位置。
 */
export interface BrowserHost {
  /** bounds 为 null 时先建好但不显示 */
  create: (
    url: string,
    bounds: BrowserBounds | null,
    onMessage: (message: BrowserMessage) => void,
  ) => Promise<number>;
  /** 地址栏导航；白名单外的协议被拒绝（抛错，message 是给用户看的文案） */
  navigate: (id: number, url: string) => Promise<void>;
  /** null = 隐藏 */
  layout: (id: number, bounds: BrowserBounds | null) => Promise<void>;
  action: (id: number, action: BrowserAction) => Promise<void>;
  /** 当前页面截图（PNG）；主界面浮层伸进面板时做占位 */
  capture: (id: number) => Promise<Uint8Array>;
  destroy: (id: number) => Promise<void>;
  /**
   * 设置 › 常规 › 下载同步给外壳（ADR-0078）；dir 为 null = 系统「下载」文件夹。
   * 返回系统「下载」文件夹（取不到为 null）。测试宿主可以没有。
   */
  /** 两份浏览数据的占用字节数（ADR-0078）；测试宿主可以没有 */
  dataSizes?: (() => Promise<{ user: number; agent: number }>) | undefined;
  /** 清除一份浏览数据，返回清除后的实际字节数 */
  clearData?: ((which: "user" | "agent") => Promise<number>) | undefined;
  setDownloads?:
    ((ask: boolean, dir: string | null) => Promise<{ defaultDir: string | null }>) | undefined;
}

/** agent 标签的展示状态（desktop-browser.md 第 7 节） */
export interface AgentTabInfo {
  tabId: string;
  rootSessionId: string;
  actorSessionId: string;
  title: string;
  url: string;
  live: boolean;
  pinned: boolean;
  state: "agent" | "busy" | "taken_over" | "ended";
  operation?: string | undefined;
  child: boolean;
  notice?: string | undefined;
  /** 网页挂起的脚本对话框，等用户在横幅里答复（`defaultText` 只对 prompt 有意义） */
  dialog?: { kind: string; uri: string; message: string; defaultText?: string } | undefined;
}

export interface AgentWatchSnapshot {
  shellGeneration: number;
  revision: number;
  enabled: boolean;
  tabs: AgentTabInfo[];
}

export type AgentWatchMessage =
  | ({
      kind: "tabs";
      tabs: AgentTabInfo[];
    } & Omit<AgentWatchSnapshot, "tabs" | "enabled">)
  | {
      kind: "present";
      shellGeneration: number;
      revision: number;
      operationId: string;
      tabId: string;
    }
  | {
      kind: "operation";
      shellGeneration: number;
      revision: number;
      tabId: string;
      operationId: string;
      state: "started" | "completed" | "cancelled";
      operation: string;
      errorCode?: string | undefined;
    };

/** 主界面向外壳报告的 UI 状态：外壳据此把 agent webview 放到面板或移出可见区 */
export interface AgentUiState {
  shellGeneration: number;
  revision: number;
  route: "session" | "settings" | "home";
  sessionId?: string | undefined;
  panelOpen: boolean;
  activeTabId?: string | undefined;
  covered: boolean;
  layout?: { tabId: string; version: number; bounds: BrowserBounds } | undefined;
}

/**
 * Agent 浏览器（desktop-browser.md，开关是「设置 › 浏览器 › 模型操作网页」）：默认关闭；启用后 agent 经回环 MCP
 * 操作自己的标签。前端只做展示、接管/交回与布局，不接触 bearer 或网页正文。
 */
export interface AgentBrowserHost {
  watch: (onMessage: (message: AgentWatchMessage) => void) => Promise<AgentWatchSnapshot>;
  uiState: (ui: AgentUiState) => Promise<void>;
  presented: (input: {
    shellGeneration: number;
    operationId: string;
    tabId: string;
    layoutVersion: number;
  }) => Promise<void>;
  control: (
    tabId: string,
    action: "takeover" | "return" | "close",
  ) => Promise<{ revision: number; state?: string | undefined }>;
  /** 用户答复挂起的脚本对话框：确定（prompt 带输入）或取消 */
  dialog: (tabId: string, accept: boolean, text?: string) => Promise<void>;
  /** restartRequired：正在运行的后台和开关不一致，要重启应用才生效 */
  setEnabled: (enabled: boolean) => Promise<AgentBrowserStatus>;
  /** 设置页进入时读开关与是否待重启；测试宿主可以没有 */
  status?: (() => Promise<AgentBrowserStatus>) | undefined;
}

/** 系统给文件的一个「建议的应用」（外壳命令 list_file_apps）；id 是应用键的哈希 */
export interface FileApp {
  id: string;
  name: string;
  iconDataUrl?: string;
  isDefault: boolean;
}

export interface FileAppList {
  /** 默认程序在最前，其余按系统顺序 */
  apps: FileApp[];
  /** 会被直接执行的类型（脚本、可执行文件）：不列系统应用，「打开」改为在资源管理器中显示 */
  launchesCode: boolean;
  /** 系统查询失败或不是 Windows */
  failed: boolean;
  /** apps 为空时兜底的 VS Code / Cursor 图标（读自本机 exe） */
  editorIcons: { vscode?: string; cursor?: string };
}

export interface FileAppsHost {
  list: (path: string) => Promise<FileAppList>;
  /** VS Code / Cursor 由外壳改用 `-g file:line` 打开，line 才有用 */
  open: (path: string, id: string, line?: number) => Promise<void>;
  /** Windows 原生“打开方式”对话框（SHOpenWithDialog + OAIF_EXEC）；取消正常返回 */
  openWithDialog?: (path: string) => Promise<void>;
}

export interface AgentBrowserStatus {
  enabled: boolean;
  restartRequired: boolean;
}

export type ArtifactViewMessage =
  | { kind: "loading"; loading: boolean; thumbnailAllowed?: boolean }
  | { kind: "title"; title: string }
  | { kind: "escape" }
  | { kind: "fullscreen"; on: boolean }
  | { kind: "newTab" }
  | { kind: "newWindow"; url: string }
  | { kind: "blocked"; url: string; reason: string; message: string }
  | { kind: "download"; state: "started" | "finished" | "failed"; name: string };

/**
 * Open Artifact 受限隔离编辑器子 WebView（ADR-0125）：
 * 仅加载 daemon 声明的精确来源，不向作品暴露任何 Tauri 权限。
 */
export interface ArtifactViewHost {
  create: (
    embedUrl: string,
    allowedOrigins: string[],
    bounds: BrowserBounds | null,
    onMessage: (message: ArtifactViewMessage) => void,
    closeOnEscape?: boolean,
  ) => Promise<number>;
  navigate: (id: number, embedUrl: string, allowedOrigins: string[]) => Promise<void>;
  setOrigins: (id: number, allowedOrigins: string[]) => Promise<void>;
  layout: (id: number, bounds: BrowserBounds | null) => Promise<void>;
  capture: (id: number, purpose?: "thumbnail") => Promise<Uint8Array>;
  clearSiteCookies?: (origin: string) => Promise<void>;
  destroy: (id: number) => Promise<void>;
}

/** 用户自己的 Chrome / Edge（ADR-0155）：状态、启用、开关与网站图标；只支持 Windows 桌面外壳 */
export type UserBrowserKind = "chrome" | "edge";

export interface UserBrowserStatus {
  browser: UserBrowserKind;
  connected: boolean;
  enabled: boolean;
  online: boolean;
}

export interface UserBrowserHost {
  status: () => Promise<UserBrowserStatus[]>;
  consent: (browser: UserBrowserKind) => Promise<{ storeUrl: string | null }>;
  openStore: (browser: UserBrowserKind, url: string) => Promise<void>;
  setEnabled: (browser: UserBrowserKind, enabled: boolean) => Promise<void>;
  siteIcon: (site: string) => Promise<string | null>;
  onChanged: (handler: () => void) => () => void;
}

/**
 * 宿主抽象：前端对 Tauri 的全部依赖都在这一个接口后面，
 * 测试用假宿主替换（docs/apps/desktop.md）。
 */
export interface DesktopHost {
  /** 外壳在页面脚本前注入；缺省时禁用会话列表缓存。 */
  readonly sessionPaths?: { sessionsDir: string; plainWorkspace: string } | undefined;
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  /** 建一个 Tauri Channel 等价物；返回值原样传进 invoke 参数 */
  createChannel: (onMessage: (m: BackendMessage) => void) => unknown;
  /** 用系统浏览器打开链接（实现里先过 isAllowedExternalUrl） */
  openUrl: (url: string) => Promise<void>;
  /**
   * 用系统默认程序打开文件（Rust 命令 open_with_default，不带行号）；
   * 脚本、可执行文件等会被直接执行的类型改为在资源管理器中显示
   */
  openPath: (path: string) => Promise<void>;
  /** 在资源管理器中显示文件/目录（opener reveal） */
  revealItem: (path: string) => Promise<void>;
  /** 检测已安装的编辑器（VS Code、Cursor） */
  detectEditors: () => Promise<{ vscode: boolean; cursor: boolean }>;
  /** 本机已安装字体族（设置 › 外观）；读取失败返回空列表 */
  listFonts?: () => Promise<FontFamily[]>;
  /** 用指定编辑器打开文件并跳到行号（Rust 命令经 code/cursor -g 启动） */
  openInEditor: (editor: "vscode" | "cursor", path: string, line?: number) => Promise<void>;
  /** 「文件」标签「打开」菜单的系统建议应用（Windows）；没有时菜单退回 VS Code / Cursor 与系统默认程序 */
  fileApps?: FileAppsHost | undefined;
  /** 系统文件夹选择对话框；取消返回 null */
  pickFolder: () => Promise<string | null>;
  pickExecutable?: (() => Promise<string | null>) | undefined;
  /** 系统图片选择对话框；取消返回空列表 */
  pickImages: () => Promise<PickedImage[]>;
  /** 用户主目录（路径 ~ 缩写用）；取不到返回 null */
  homeDir: () => Promise<string | null>;
  /** 当前应用版本号 */
  appVersion: () => Promise<string>;
  /** updater 检查更新；null = 已是最新，失败抛错 */
  checkUpdate: () => Promise<AvailableUpdate | null>;
  /** 重启应用（非 Windows 平台装完更新需要手动重启） */
  relaunch: () => Promise<void>;
  /**
   * 窗口关闭请求（ADR-0070 §6）：外壳把关闭拦下来交给界面，界面用
   * `quitApp` / `cancelQuit` 收尾。返回取消订阅函数；不支持的环境（浏览器）没有。
   */
  onCloseRequested?: ((handler: () => void) => () => void) | undefined;
  /** 确认退出（外壳随后关后台、结束进程） */
  quitApp?: (() => Promise<void>) | undefined;
  /** 确认重启（外壳随后关终端与后台、重启进程） */
  restartApp?: (() => Promise<void>) | undefined;
  /** 放弃退出：界面留下，外壳解除关闭请求 */
  cancelQuit?: (() => Promise<void>) | undefined;
  /**
   * 往外壳日志写一行诊断（后台日志页「外壳」条目可见）。
   * 内部 fire-and-forget：写失败不抛错。
   */
  note: (line: string) => void;
  /**
   * 发一条 Windows 系统通知（外壳自实现的 WinRT toast，ADR-0056）。
   * 同一会话的新通知替换旧的（tag/group = sessionId）；非 Windows 或系统
   * 关掉了本应用的通知时返回 `{ shown: false }`，不抛错。
   */
  notify: (input: {
    sessionId: string;
    title: string;
    body: string;
    sound: boolean;
  }) => Promise<NotifyResult>;
  /** 撤掉某个会话的通知（用户切到该会话时）；没有也返回成功 */
  dismissNotification: (sessionId: string) => Promise<void>;
  /**
   * 任务栏闪烁（窗口失焦时提醒）：Windows 上一直闪到窗口获得焦点。
   * 非 Windows / 失败静默。
   */
  requestAttention: () => Promise<void>;
  /** 通知被点击（外壳在 toast 激活时空调用）：回调会话 id；返回取消订阅 */
  onNotificationActivated: (handler: (sessionId: string) => void) => () => void;
  setComputerHotkey?: ((active: boolean) => Promise<boolean>) | undefined;
  onComputerStopHotkey?: ((handler: () => void) => () => void) | undefined;
  /** 面板终端；没有（测试宿主）时新标签页的「终端」入口置灰 */
  terminals?: TerminalHost;
  /** 面板内置浏览器；没有时网址与 HTML 交给系统浏览器 */
  browsers?: BrowserHost;
  /** Open Artifact 隔离编辑器子 webview（ADR-0125）；没有时仅提供在系统浏览器打开 */
  artifactViews?: ArtifactViewHost;
  /** Agent 浏览器；没有时「设置 › 浏览器」不显示「Agent 浏览器」一组 */
  agentBrowser?: AgentBrowserHost;
  /** 我的浏览器（ADR-0155）；没有时「设置 › 浏览器」不显示「我的浏览器」一组 */
  userBrowser?: UserBrowserHost;
}
