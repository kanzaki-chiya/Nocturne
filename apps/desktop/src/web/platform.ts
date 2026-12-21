import type { ReactNode } from "react";
import type { ImageViewerCapabilities, SaveFileFn } from "../ImageViewer";
import type { SessionStatus } from "../session-tree";
import type { NotifyAssistant, NotifySession } from "../notify";
import type { ConnectionState, PhoneConnectionLike, PhoneConnectionOptions } from "./connection";
import type { PairedHost } from "./storage";
import type { RuntimeEvent } from "@nocturne/core/protocol";

/**
 * 供平台观察者（安卓常驻通知）消费的会话快照，直接派生自 `PhoneSessions.opened` 的同一份视图，
 * 不由平台另行维护并行 `SessionView`。
 */
export interface ObservedPhoneSession {
  id: string;
  status: SessionStatus;
  title?: string | undefined;
  firstText?: string | undefined;
}

/**
 * 手机界面的平台扩展点。网页入口不传（等同 `{ relay: "page" }`）；安卓 App 入口
 * （apps/android）经它接入后台服务状态与探针，网页的依赖图因此不含任何 App 代码。
 */
export interface PhoneObserver {
  /** 已配对的电脑列表变化 */
  hosts?(hosts: readonly PairedHost[]): void;
  /** 当前电脑的连接状态变化；host 为 undefined 表示没有打开任何电脑 */
  state?(host: PairedHost | undefined, state: ConnectionState, message: string): void;
  /** 一次断线与原因 */
  disconnected?(host: PairedHost, reason: string): void;
  /** 收到一条会话事件：只有类型、序号和是否为重连后的回放，不含内容 */
  event?(
    sessionId: string,
    type: string,
    seq: number | undefined,
    live: boolean,
    eventTime?: string,
  ): void;
  /**
   * 当前已打开且已就绪的会话状态快照（直接来自 `PhoneSessions.opened`，与会话页共用同一份视图）。
   * 会话状态变化、关闭、移除或断线时同步推送；网页不实现此钩子。
   */
  sessions?(hostId: string, sessions: readonly ObservedPhoneSession[]): void;
  /** App 本地通知与未看标记消费完整事件；网页不实现此钩子。 */
  sessionEvent?(
    hostId: string,
    sessionId: string,
    event: RuntimeEvent,
    live: boolean,
    session: NotifySession & { assistant?: NotifyAssistant },
    watching: boolean,
    turnStartedAt?: number,
  ): void;
  /**
   * 当前正在看的会话（原生 Activity 在前台且当前会话页未被遮盖时给出 hostId/sessionId，
   * 否则为 undefined）。App 据此在打开会话或回到前台时清除未看标记；网页不实现此钩子。
   */
  viewing?(target: { hostId: string; sessionId: string } | undefined): void;
  /**
   * 页面当前实际生效的主题变化（启动、手动切换、或选「跟随系统」时系统深浅色切换）。
   * App 据此同步状态栏与导航栏图标深浅；网页不实现此钩子。
   */
  theme?(resolved: "light" | "dark", background: string): void;
}
export interface PhoneExtensionApi {
  /** 打开 `pages` 里登记的页面 */
  open(page: string): void;
  /** 已配对并已打开的电脑；设置页没有选中电脑时为 undefined */
  host: PairedHost | undefined;
  connected: boolean;
  /** 平台状态变了（例如设置页的开关），让页面按新值重新判定 */
  refresh(): void;
}
export interface PhonePlatform {
  /**
   * 中继地址从哪里来：网页是当前页面源（页面由中继下发）；App 的页面源是固定的 App 源，
   * 中继地址只能从配对链接取得并随电脑保存。
   */
  relay: "page" | "link";
  createConnection?(options: PhoneConnectionOptions): PhoneConnectionLike;
  scanPairing?(): Promise<{ text: string } | { cancelled: true } | { denied: true }>;
  openAppSettings?(): Promise<void>;
  initialized?(version: string): void;
  versionMessage?(protocolVersion: number): string;
  /** App 更新界面与生命周期；网页入口不注入。 */
  updateLifecycle?(): ReactNode;
  updateAbout?(): ReactNode;
  updateNotice?(): ReactNode;
  incompatibleUpdate?(): ReactNode;
  /** 页面不可见（App 在后台）时是否继续保持连接 */
  keepConnected?: boolean;
  observer?: PhoneObserver;
  /**
   * 平台告知页面回到前台（App 的 Activity 恢复）。App 靠「窗口保持可见」的变通让页面在后台继续运行，
   * visibilitychange 不再可靠；页面据此刷新一次会话列表，补上别的进程（如 CLI）新建的会话。
   * 返回退订函数。
   */
  onForeground?(listener: () => void): () => void;
  /** 原生 Activity 前后台信号（与 WebView visibility 无关）。 */
  isForeground?(): boolean;
  /** 通知点击的明确目标；启动与暖启动均交给宿主，返回后清除一次性目标。 */
  notificationTarget?(): Promise<{ hostId: string; sessionId: string } | null>;
  onNotificationTarget?(
    listener: (target: { hostId: string; sessionId: string }) => void,
  ): () => void;
  onAndroidBack?(listener: () => void): () => void;
  moveTaskToBack?(): void;
  dismissNotification?(hostId: string, sessionId: string): void;
  /** 图片查看器在当前平台可用的操作；缺省按浏览器标准能力启用 */
  imageViewer?: ImageViewerCapabilities;
  /** 平台接管文件保存（安卓 App 调系统 ACTION_CREATE_DOCUMENT）；缺省走 `<a download>` */
  saveFile?: SaveFileFn;
  /** 取代网页版信任边界说明（网页由中继下发，App 的页面随安装包）；不传用网页版文字 */
  trustText?: string;
  /** 配对说明里描述「怎么拿到配对链接」的一句话 */
  pairHint?: string;
  /** 设置页放在「已配对的电脑」之后、取代网页推送区块的位置 */
  background?(api: PhoneExtensionApi): ReactNode;
  /** 设置页「连接诊断」末尾追加 */
  diagnostics?(api: PhoneExtensionApi): ReactNode;
  pages?: Record<string, { title: string; render(api: PhoneExtensionApi): ReactNode }>;
}
export const webPlatform: PhonePlatform = { relay: "page" };
