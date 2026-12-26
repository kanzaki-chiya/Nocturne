import {
  createContext,
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type ReactNode,
} from "react";
import { type Token, type Tokens } from "marked";
import { BrandIcon } from "./BrandIcon";
import { chatPlatformIcon } from "./brand-icons";
import { Badge, Button, Checkbox, ICON_MD, ICON_SM, Icon, IconButton } from "./ui";
import { DraftAttachments } from "./DraftAttachments";
import {
  createDraftAttachments,
  loadStoredImageAttachments,
  readClipboardAttachments,
  readDroppedAttachments,
  readFileListAttachments,
  revokeDraftAttachments,
  toSubmitAttachments,
  type DraftAttachment,
  type NewAttachmentFile,
  type SubmitAttachment,
} from "./draft-attachments";
import type { PickedImage } from "./picked-images";
import {
  ImageViewerBoundary,
  triggerBytesDownload,
  useImageViewer,
  useSaveFile,
  type SaveFileFn,
  type ViewerImageItem,
} from "./ImageViewer";
import { ArtifactEntryRow, InlinePage, PageEntryRow } from "./InlinePage";
import "./grants.css";
import "./code-colors.css";
import { isEditableTarget, isUserTyping } from "./card-focus";
import { diffRows } from "./code-lines";
import { useCodeHighlight } from "./use-code-highlight";
import {
  QUOTE_FLASH_DURATION_MS,
  QUOTE_FLASH_FADE_AT_MS,
  applyQuoteFlashHighlight,
  clearQuoteFlashHighlight,
  findQuoteRangesInElement,
  readQuoteSelection,
  type QuoteSelectionAnchor,
} from "./quote-reply";
import { shellResultSummary, shellResultText, shellToolStatus } from "./background-shell";
import { useMotionAllowed } from "./motion";
import { hasPrimaryModOrMetaOnOther, isMacOS, isWindows } from "./platform";

export function GrantedTag({
  permission,
  target,
  kind,
}: {
  permission: ToolEntry["permission"];
  target?: string | undefined;
  kind?: Grant["kind"] | undefined;
}) {
  if (permission?.source !== "grant") return null;
  const grant = permission.grant;
  const time =
    grant === undefined
      ? ""
      : new Intl.DateTimeFormat("zh-CN", {
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        })
          .format(new Date(grant.createdAt))
          .replace("/", "-");
  const tooltip =
    grant === undefined
      ? permission.rule === "始终允许"
        ? permission.rule
        : "已授权"
      : grant.match === "pattern"
        ? [`命令规则 · ${time}`, grant.pattern ?? target].filter(Boolean).join("\n")
        : [
            `${grant.scope === "session" ? "本会话允许" : "本项目允许"} · ${time}`,
            [kind && grantKind(kind), target].filter(Boolean).join(" · "),
          ]
            .filter(Boolean)
            .join("\n");
  return (
    <span
      className="granted-tag granted-tooltip"
      tabIndex={0}
      data-tooltip={tooltip}
      title={tooltip}
    >
      {permission.rule === "始终允许" ? permission.rule : "已授权"}
    </span>
  );
}
import {
  allPendingPermissions,
  entryVersion,
  inlineFilesOfTool,
  isHiddenToolResult,
  pageCommentsLabel,
  resolveInlinePageDisplay,
  resolveInlinePageId,
  parseFileRefs,
  untrackedCallsText,
  todoItemsFromCompletion,
  subagentRowInfo,
  subagentResultText,
  subagentResultLine,
  backgroundToolStatus,
  subagentStartRejected,
  splitCodeRef,
  isRuntimeWorkMode,
  userWorkMode,
  unwrapEnsemblePostText,
  permissionReviewLabel,
  validateShellRulePattern,
  matchesShellPatternGrant,
  shellDialect,
  type SkillOverview,
  thinkingPhrase,
  replyPhrase,
  type FileAttachment,
  type MessageQuote,
  type WorkModeName,
  assistantAnswers,
  askedQuestion,
  type PendingInputItem,
  type PendingPermission,
  type ImageAttachment,
  type AssistantEntry,
  type LiveAssistant,
  type LiveTool,
  type PendingQuestion,
  type PermissionOption,
  type PermissionReply,
  type PermissionSubject,
  type QuestionReply,
  type AttachmentInput,
  type RewindMode,
  type RewindTarget,
  type RuntimeEvent,
  type SessionView,
  type EnsembleView,
  type BackgroundShellTask,
  type SessionPage,
  type ToolEntry,
  type TurnEndReason,
  type UserEntry,
  type ViewEntry,
  type TurnChanges,
  type TurnChangeDiff,
  type Grant,
  type ApplicationTarget,
  CHAT_PLATFORMS,
  isImportedTurn,
} from "@nocturne/core/protocol";
import type { RpcSession } from "@nocturne/rpc/client";

import type { AttachmentImageSource } from "./attachment-images";
import { fileIconText, formatBytes } from "./web/phone-images";
import { isAllowedExternalUrl } from "./external-url";
import { fileRefTitle, userText } from "./file-refs";
import {
  closeOtherFileRefMenus,
  FileRefMenu,
  hasWindowsFileRefMenuCapabilities,
  registerFileRefMenuCloser,
} from "./FileRefMenu";
import {
  collectMarkdownFileRefPaths,
  markdownLinkPlainText,
  parseMarkdownFileLinkTarget,
} from "./markdown-file-links";
import type { FileAppList } from "./host";
import { InputLabel } from "./InputLabel";
import { skillCommandLength, skillLabel, workModeLabel } from "./input-labels";
import { grantKind } from "./GrantsPage";
import { Menu, MenuItem, MenuSeparator } from "./Menu";
import { operationForSubjectKind } from "./notify";
import { displayPath } from "./paths";
import { elapsedText, type SubagentLink } from "./subagent-panel";
import { EnsembleAvatar } from "./EnsembleAvatar";
import {
  currentEnsembleInitKey,
  ensembleAuthorColor,
  ensembleAuthorLabel,
  ensembleMemberMetaLabel,
  ensemblePostHead,
  ensembleReadFilterParts,
  ensembleReadPostsFromOutput,
  ensembleToolSummary,
  partitionEnsemblePermissions,
  splitEnsembleMentions,
  splitHighlight,
} from "./ensemble-ui";
import { parseSuiteThreadReport, suiteReportDotTone } from "./suite-ui";
import { parseSessionReport, sessionReportDotTone } from "./session-report-ui";
import {
  mcpToolLabel,
  noteItemsFromEntry,
  noteWriteSummary,
  sessionSubjectDetail,
  sessionSubjectLabel,
  sessionToolSummary,
  externalToolName,
  externalToolTarget,
  toolMeta,
} from "./tool-meta";
import type { ConversationPresentation, ResolvedCodeRef } from "./conversation-presentation";
import { TurnChangesCard } from "./TurnChangesCard";
import { TodoList, TodoProgress, todoSummary } from "./TodoList";
import { useReasoning, type ReasoningPart } from "./reasoning";
import {
  compactionFailedText,
  compactionRunningText,
  compactionStoppedText,
  compactionSucceededText,
  elapsedCompactionSeconds,
  firstCompactedSeqAfter,
  type SessionCompactionFeedback,
} from "./compaction-feedback";
import { MCP_STATE_NOTICE_CODES } from "./mcp-status";
import { openWarningsToShow } from "./open-warnings";
import { badgeColorOf } from "./permission-list";
import { cachedSiteIcon } from "./site-icon";
import { useStickyOutput } from "./useStickyOutput";
import { ShellToolOutput } from "./ShellPane";
import type { ShellSession } from "./use-shell-output";
import { useCopyText } from "./useCopyText";
import { KeyHint } from "./KeyHint";
import {
  buildVirtualOffsets,
  buildVirtualSegments,
  computeVirtualRange,
  DEFAULT_VIEWPORT_HEIGHT,
  findIndexAtOffset,
  isPinnedInlineHtmlEntry,
  type VirtualRange,
} from "./virtual-stream";
import {
  applyConversationHighlights,
  canHandleConversationShortcut,
  clearConversationHighlights,
  extractSelectionPrefill,
  FIND_DEBOUNCE_MS,
  findConversationMatches,
  pickInitialMatchIndex,
  stepMatchIndex,
  watchAssistantFind,
} from "./conversation-find";
import { ConversationFindBar } from "./ConversationFindBar";
import {
  extractConversationTurns,
  findCurrentTurnIndex,
  MIN_TURNS_FOR_RAIL,
  MIN_WIDTH_FOR_RAIL,
  stepTurnIndex,
} from "./turn-rail";
import { turnEndAnchors } from "./turn-change-anchors";
import { TurnRail } from "./TurnRail";
import { goalCheckFailedItems, goalCheckUnavailableReason, isGoalUnverified } from "./goal-check";
import {
  isClosedCodeFence,
  lexMarkdown,
  markdownBlocks,
  type MarkdownBlock,
} from "./streaming-markdown";
import { type MathToken } from "./marked-math";
import { MathTex } from "./MathTex";
import { partTimeline, type AssistantHistory } from "./assistant-history";
import {
  isDeliveredNotifyTool,
  triggerText,
  notificationBubbleText,
  type TimelineMark,
  assistantKindLabel,
} from "./assistant-ui";
import type { AssistantSessionRow as AssistantSessionRowData } from "./assistant-activity";
import { AssistantSessionRow, StateDot } from "./AssistantSessionRow";
import {
  chatDateLabel,
  planChat,
  sessionLinkId,
  type ChatGroup,
  type ChatPlan,
} from "./assistant-turns";
import { isOwnMessage } from "./assistant-ui";
import "./conversation.css";

export { isClosedCodeFence, toolMeta };

/**
 * 只读观察（ADR-0060 第 4 轮）：子代理视图只有身份和读图能力，没有任何命令入口。
 * 它不是 RpcSession——不伪造命令句柄，写入口所在的分支靠 isLiveSession 排除。
 */
export interface ReadOnlySessionRef {
  readonly id: string;
  readonly readOnly: true;
  readAttachment: RpcSession["readAttachment"];
}

/** 只读渲染开关：缺省（undefined）时主对话与手机的行为和渲染完全不变 */
export interface ReadOnlyMode {
  /**
   * 日志未收束或观察已结束而没有终止事实：停止转圈与计时，仍在 running 的工具行标「未收束」，
   * 但不伪造任何 reducer 事件
   */
  frozen: boolean;
  /** A cached main conversation keeps the normal user message layout. */
  preserveUserMessages?: boolean;
  /** 接在时间线末尾、随对话一起滚动的内容（子代理的最终结果）；只读视图只有这一个滚动区 */
  footer?: ReactNode;
  /** 父会话转发的实时待决权限卡片（由 SubagentPane 从父视图传入） */
  requests?: ReactNode;
}

/** 父对话 task 行的「在面板中查看」（ADR-0060 第 6 节）；手机不传，只读视图里嵌套的 task 也不传 */
export interface SubagentLinks {
  link: (entry: ToolEntry) => SubagentLink;
  open: (childSessionId: string) => void;
  diff?: (childSessionId: string, file: string) => void;
}

export function isLiveSession(session: RpcSession | ReadOnlySessionRef): session is RpcSession {
  return !("readOnly" in session && session.readOnly);
}

/** 桌面助理对话页（ADR-0147 修订第 6 节）；手机不传，仍按普通消息流显示 */
export interface AssistantChat {
  pending?: readonly PendingInputItem[];
  withdraw?: (item: PendingInputItem) => Promise<void>;
  choose?: (text: string) => Promise<boolean | "rejected-draft">;
  availableQuestions?: ReadonlySet<ToolEntry>;
  phone?: boolean;
  /** 会话的实时状态；已删除时没有 */
  sessionRow: (sessionId: string) => AssistantSessionRowData | undefined;
  onOpenSession: (sessionId: string) => void;
  /** 用户还没发过消息：排在最前面的形象和名称 */
  hero?: ReactNode;
  /** 用户还没发过消息：排在问候后面的选项 */
  starters?: ReactNode;
}

const AssistantChatContext = createContext<AssistantChat | undefined>(undefined);

export interface ConversationProps {
  assistantHistory?: AssistantHistory | undefined;
  assistantChat?: AssistantChat | undefined;
  skills?: readonly SkillOverview[] | undefined;
  session: RpcSession;
  /** task 行的「在面板中查看」；缺省不显示（手机不传） */
  subagentLinks?: SubagentLinks | undefined;
  view: SessionView;
  openUrl: (url: string) => void;
  /** 会话工作区（工具行与权限主体里的路径相对化） */
  cwd: string;
  /** 会话生效 Shell 种类（权限主体行前缀） */
  shellKind?: string | undefined;
  /** 本会话历史 permission.requested 的 callId → 是否带 ruleSuggestion（Core 证据） */
  ruleEligibleCalls?: ReadonlyMap<string, boolean> | undefined;
  /** 本会话的事件订阅（思考时长簿记；tracker 之外的第二个订阅点） */
  subscribeEvents: (listener: (event: RuntimeEvent) => void) => () => void;
  images: AttachmentImageSource;
  /** 非空闲（Turn 进行中 / 等待确认）时禁用重发与编辑重发（U-01） */
  busy: boolean;
  /**
   * 重发一条用户消息：先 rewind(targetSeq, mode) 再 submit（Conversations.resubmit）。
   * 用户提交的执行方式消息带 workMode 重发（ADR-0076 §1）；附件随重发带上。
   */
  onResubmit?:
    | ((
        targetSeq: number,
        text: string,
        mode: RewindMode,
        workMode?: WorkModeName,
        quotes?: MessageQuote[],
        attachments?: SubmitAttachment[],
      ) => Promise<void>)
    | undefined;
  /** 编辑重发时的附件选择入口（桌面由外壳提供；缺省时使用浏览器文件选择） */
  pickImages?: (() => Promise<PickedImage[]>) | undefined;
  /** 选中消息文字点「回复」时回调（ADR-0116；仅桌面端主会话传入） */
  onQuote?: ((quote: MessageQuote) => void) | undefined;
  /** 批准当前计划（ADR-0076 §5、§7）：在计划模式且空闲时显示在最后一条助手消息下方 */
  onApprovePlan?: (() => void) | undefined;
  /**
   * 从一条用户消息之前分叉出新会话（runtime.forkSession 的 targetSeq）。
   * 缺省时不显示「分叉」。
   */
  onFork?: ((targetSeq: number) => Promise<void>) | undefined;
  /** 只在最后一条用户消息上显示「分叉」（外部 agent 会话只能整段分叉，ADR-0138 2026-12-22 修订 §1） */
  forkLatestOnly?: boolean | undefined;
  /** 远程会话的页面使用手机全屏确认。 */
  remote?: boolean;
  /** 手机端隐藏持久授权选项；缺省保留桌面行为。 */
  hidePersistentPermissions?: boolean;
  /** 底部面板由手机外壳统一渲染。 */
  hideRequests?: boolean;
  /** 桌面后台续接中，保留已经显示的确认卡但暂停操作。 */
  suspendRequests?: boolean;
  backendUnavailable?: boolean | undefined;
  turnChanges?: ReadonlyMap<number, TurnChanges>;
  onRewindFiles?: (seq: number) => Promise<void>;
  loadChangeDiff?: (seq: number, path: string) => Promise<TurnChangeDiff>;
  /** 改动卡片「查看变更」：打开右侧面板的变更标签（ADR-0060）；手机不传 */
  onViewChanges?: ((seq: number) => void) | undefined;
  /**
   * 回答内文件引用的打开能力（U-09，方案 A）：缺省时 codespan 保持普通
   * 行内代码。历史助手消息传入，实时流式消息不传（流式中引用不完整）。
   */
  fileLinks?: FileLinkHooks | undefined;
  presentation?: ConversationPresentation | undefined;
  /** 会话打开时的警告（`SessionOpened.warnings`），显示在消息流顶部；缺省不显示 */
  openWarnings?: readonly string[] | undefined;
  /** Core 接受前显示在对话末尾的本地用户消息，外观与正式条目相同 */
  localEntries?: readonly UserEntry[] | undefined;
  /** 正式条目 key → 被它替换的本地 id，替换时 React key 保持不变 */
  entryKey?: ((key: string) => string) | undefined;
  /**
   * 定时任务发起的会话：标在第一条用户消息上（ADR-0064）。
   * preface 只在补跑时有，写在气泡正文前面。
   */
  searchTarget?: { sessionId: string; seq?: number | undefined; nonce: number } | undefined;
  scheduleSource?:
    | {
        name: string;
        trigger: "schedule" | "catchup" | "manual";
        preface?: string | undefined;
      }
    | undefined;
  resolveAppIcon?: ((app: ApplicationTarget) => Promise<string | undefined>) | undefined;
  resolveSiteIcon?: ((site: string) => Promise<string | undefined>) | undefined;
  /** 平台接管文件保存（安卓 App）；未传时沿用外层 ImageViewerProvider 或 `<a download>` */
  saveFile?: SaveFileFn | undefined;
  /** 帖子送达头部「作者 → 本会话 · #n」中的本会话显示名：指挥会话默认「指挥」，成员会话传 `@name` */
  ensembleRecipientLabel?: string | undefined;
  /**
   * 点击合奏工具行打开右侧面板的合奏留言板（仅桌面端指挥会话传入）。
   * `board: true` 表示直达留言板页签（/ensemble board，ADR-0131 §6）；无参为通用入口。
   */
  onOpenEnsemble?: ((options?: { board?: boolean | undefined }) => void) | undefined;
  /** 点击合奏成员待确认提示行打开该成员的会话标签（仅桌面端指挥会话传入） */
  onOpenEnsembleMember?: ((member: { name: string; childSessionId: string }) => void) | undefined;
  /** 点击组曲汇报行在右侧面板打开对应线程 */
  onOpenSuiteThread?: ((threadId: string) => void) | undefined;
  /** 点击派发回报行跳到目标会话（ADR-0136 §7，仅桌面端传入） */
  onOpenSession?: ((sessionId: string) => void) | undefined;
  /** 侧栏会话列表的 id → 标题：会话工具行与确认卡片按此显示目标会话，缺省时退回 id（ADR-0136 §7） */
  sessionTitles?: ReadonlyMap<string, string> | undefined;
  /** 点击面板页面入口行或内嵌页面「在面板打开」在右侧面板打开对应页面与版本（仅桌面端传入） */
  onOpenPage?: ((page: string, version?: number) => void) | undefined;
  /** 当前右侧面板正在显示的页面与版本号（仅桌面端传入，供入口行高亮选中态） */
  activePage?: { page: string; version: number } | undefined;
  /** 点击 Open Artifact 作品卡在右侧受限编辑器打开（仅桌面端传入；移动端不传入，显示桌面打开提示） */
  onOpenArtifact?:
    | ((url: string, meta?: { title?: string | undefined; type?: string | undefined }) => void)
    | undefined;
  /** 当前右侧面板正在显示的 Open Artifact 稳定 URL（仅桌面端传入，供作品卡高亮选中态） */
  activeArtifactUrl?: string | undefined;
  /** 启用消息列表虚拟化（仅手机网页开启，桌面端保持整段渲染） */
  virtualize?: boolean | undefined;
  /** 启用会话内搜索（Ctrl+F，仅桌面端主窗口开启） */
  enableFind?: boolean | undefined;
  /** 启用轮次导航轨与 Alt+↑/↓ 按轮跳转（仅桌面端主窗口开启） */
  enableTurnNav?: boolean | undefined;
  /** 设置或同类覆盖页遮挡主区时为 true：关闭轮次列表并隐藏刻度，同时保留阅读位置 */
  turnNavHidden?: boolean | undefined;
  /** 桌面手动 `/compact` 的即时进度、耗时与终态反馈（ADR-0123） */
  compaction?: SessionCompactionFeedback | undefined;
}

/** 回答内文件引用（U-09）：存在性经后台只读接口，打开经宿主能力。 */
export interface FileLinkHooks {
  /**
   * 左键：按"默认打开方式"设置打开（面板与编辑器带行号，系统默认不带）。
   * ref 给面板用：endLine 高亮行范围。
   */
  open: (
    absolutePath: string,
    line?: number,
    ref?: { endLine?: number | undefined },
  ) => Promise<void>;
  /**
   * 工作区外的文件能否左键打开（ADR-0060 修订 2026-10-18）：面板只读查看、编辑器
   * 只是打开，都可以；「系统默认」可能直接运行文件，工作区外仍然只开菜单（ADR-0046）。
   */
  outsideOpenable: () => boolean;
  /** 已检测到的编辑器：右键菜单逐个列出 */
  editors: () => { vscode: boolean; cursor: boolean };
  /** 用指定编辑器打开并跳到行号 */
  openInEditor: (editor: "vscode" | "cursor", absolutePath: string, line?: number) => Promise<void>;
  /** 目录的左键动作：交给系统（资源管理器打开） */
  openFolder: (absolutePath: string) => Promise<void>;
  /** 复制文本（绝对或相对路径） */
  copy: (text: string) => Promise<void>;
  /** 在资源管理器中显示 */
  reveal: (absolutePath: string) => Promise<void>;
  /**
   * 左键会在面板浏览器里打开（工作区内的 HTML、默认打开方式 = 面板）：菜单「打开」写成
   * 浏览器，并多一项「查看源码」。没有时按普通文件处理。
   */
  previewsHtml?: (absolutePath: string) => boolean;
  /** 「查看源码」：在面板的文件标签里打开 */
  viewSource?: (absolutePath: string, line?: number) => Promise<void>;
  /** Windows 会话文件引用右键菜单「打开方式 ›」（ADR-0124）：枚举系统推荐应用 */
  listFileApps?: (absolutePath: string) => Promise<FileAppList>;
  /** Windows 会话文件引用右键菜单「打开方式 ›」：按应用 ID 打开（编辑器带行号） */
  openFileWithApp?: (absolutePath: string, id: string, line?: number) => Promise<void>;
  /** Windows 原生“打开方式”对话框（SHOpenWithDialog + OAIF_EXEC）；取消正常返回 */
  openFileWithDialog?: (absolutePath: string) => Promise<void>;
}

/**
 * 只读观察的 props（子代理标签）：session 换成只读引用，必带 readOnly；没有 onResubmit、onFork、
 * 改动卡片、权限/提问应答等写入口的位置（Omit 掉，类型上就传不进去）。
 */
export type ReadOnlyConversationProps = Omit<
  ConversationProps,
  | "session"
  | "onResubmit"
  | "pickImages"
  | "onQuote"
  | "onApprovePlan"
  | "onFork"
  | "turnChanges"
  | "onRewindFiles"
  | "loadChangeDiff"
  | "onViewChanges"
  | "subagentLinks"
  | "hideRequests"
  | "suspendRequests"
  | "hidePersistentPermissions"
  | "openWarnings"
> & {
  session: ReadOnlySessionRef;
  /** 只读观察：不挂权限/提问应答卡片，用户消息只读展示，没有编辑、重发、分叉、撤销 */
  readOnly: ReadOnlyMode;
};

/** 内部统一形状：实时对话与只读观察共用同一份渲染 */
type CachedConversationProps = Omit<ConversationProps, "session"> & {
  session: ReadOnlySessionRef;
  readOnly: ReadOnlyMode & { preserveUserMessages: true };
};

type ContentProps = Omit<ConversationProps, "session"> & {
  pageRow: PageRowContextValue;
  ensembleRow: EnsembleRowContextValue | null;
  session: RpcSession | ReadOnlySessionRef;
  readOnly?: ReadOnlyMode | undefined;
};

type OpenUrl = ConversationProps["openUrl"];

function ApprovePlanButton({ onApprove }: { onApprove: () => void }) {
  const waiting = useContext(SessionOpeningContext);
  return (
    <button
      type="button"
      className="u-act"
      aria-disabled={waiting || undefined}
      onClick={waiting ? undefined : onApprove}
    >
      批准
    </button>
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const { copy, copied, error } = useCopyText();
  return (
    <>
      <button
        type="button"
        className="u-act u-act-icon"
        aria-label={copied ? "已复制" : label}
        title={copied ? "已复制" : label}
        onClick={() => {
          void copy(text);
        }}
      >
        <Icon name={copied ? "check" : "copy_2"} size={ICON_SM} />
      </button>
      {error !== undefined && (
        <span className="conversation-error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}

function replyTime(time: string): string {
  const date = new Date(time);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  return date.toDateString() === now.toDateString()
    ? `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
    : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/**
 * 回答内文件引用的解析结果（U-09）：codespan 文本经 splitCodeRef 拆出行号，
 * 路径批量 resolveFiles 后按原文查表。value 为 undefined = 普通行内代码。
 */
export type { ResolvedCodeRef } from "./conversation-presentation";

const PresentationContext = createContext<ConversationPresentation | undefined>(undefined);
const SessionOpeningContext = createContext(false);

const FileLinksContext = createContext<{
  lookupCode: (codeText: string) => ResolvedCodeRef | undefined;
  lookupLink: (href: string) => ResolvedCodeRef | undefined;
  hooks: FileLinkHooks;
} | null>(null);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const importedNames = new Map([
  ["commandExecution", "shell"],
  ["Bash", "shell"],
  ["fileChange", "edit"],
  ["Edit", "edit"],
  ["Write", "write"],
  ["Read", "read"],
  ["webSearch", "web_search"],
  ["WebSearch", "web_search"],
  ["WebFetch", "web_fetch"],
  ["imageView", "read"],
]);
const effectiveToolName = (entry: ToolEntry): string => {
  const name = entry.target?.name ?? entry.name ?? "";
  return isImportedTurn(entry.turnId) ? (importedNames.get(name) ?? name) : name;
};
const rawInputOf = (entry: ToolEntry): unknown =>
  entry.target !== undefined ? entry.target.input : entry.input;
const inputOf = (entry: ToolEntry): Record<string, unknown> | undefined => {
  const raw = rawInputOf(entry);
  return raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
};

/**
 * 表格短格（源文本不超过 10 个半角宽，全角算 2）：整格不换行，窄屏不再逐字折开。
 * 只抬高这一列的最小宽度，不改它的自然宽度，宽窗口下列宽分配与原来一样。
 */
function isShortTableCell(source: string): boolean {
  let width = 0;
  for (const char of source.trim()) {
    width += (char.codePointAt(0) ?? 0) >= 0x2e80 ? 2 : 1;
    if (width > 10) return false;
  }
  return true;
}

/** 在单个文本片段内渲染大小写不敏感的关键词命中（`<mark>`），保留原文大小写 */
function renderHighlightFragment(
  text: string,
  highlight: string | undefined,
  key: number,
): ReactNode {
  if (highlight === undefined || highlight.trim() === "") return text;
  const parts = splitHighlight(text, highlight);
  if (parts.every((part) => !part.hit)) return text;
  return parts.map((part, index) =>
    part.hit ? (
      <mark key={`${key}-${index}`} className="ensemble-hit">
        {part.value}
      </mark>
    ) : (
      <Fragment key={`${key}-${index}`}>{part.value}</Fragment>
    ),
  );
}

function renderEnsembleTextNode(
  text: string,
  mentions: readonly string[] | undefined,
  highlight?: string,
): ReactNode {
  const hasMentions = mentions !== undefined && mentions.length > 0;
  const parts = hasMentions ? splitEnsembleMentions(text, mentions) : [];
  if (!hasMentions || (parts.length === 1 && parts[0]?.kind === "text")) {
    return renderHighlightFragment(text, highlight, 0);
  }
  return parts.map((part, index) =>
    part.kind === "mention" ? (
      <span key={index} className="ensemble-at">
        {part.value}
      </span>
    ) : (
      <Fragment key={index}>{renderHighlightFragment(part.value, highlight, index)}</Fragment>
    ),
  );
}

const WRAP_CODE_LANGUAGES = new Set(["", "markdown", "md", "text", "txt", "plaintext"]);

/** 文字类或未写语言的代码块自动换行，其余代码语言保持横向滚动。 */
export function shouldWrapCodeBlock(lang: string): boolean {
  const token = lang.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return WRAP_CODE_LANGUAGES.has(token);
}

const MarkdownCodeBlock = memo(function MarkdownCodeBlock({
  lang,
  text: codeText,
  closed,
  highlight,
}: {
  lang: string;
  text: string;
  closed: boolean;
  highlight?: string | undefined;
}) {
  const ref = useCodeHighlight<HTMLElement>(undefined, codeText, "text", {
    language: lang,
    enabled: closed,
  });
  const wrap = shouldWrapCodeBlock(lang);
  const parts =
    highlight !== undefined && highlight.trim() !== "" ? splitHighlight(codeText, highlight) : [];
  return (
    <div className={wrap ? "conversation-code wrap" : "conversation-code"}>
      <div className="conversation-code-language">
        <span>{lang}</span>
        <CopyButton text={codeText} label="复制代码" />
      </div>
      <pre>
        <code ref={ref}>
          {parts.some((part) => part.hit)
            ? parts.map((part, index) =>
                part.hit ? (
                  <mark key={index} className="ensemble-hit">
                    {part.value}
                  </mark>
                ) : (
                  <Fragment key={index}>{part.value}</Fragment>
                ),
              )
            : codeText}
        </code>
      </pre>
    </div>
  );
});

/**
 * 与行内公式紧邻（无空格）的中文/英文标点。行内公式与相邻标点不断行
 * （ADR-0126 §4 修订）：闭标点绑到公式末段、开标点绑到公式首段。
 */
const MATH_TRAIL_PUNCT = /^[。，、；：！？）」』】》〉”’.,;:!?)'\]"]+/;
const MATH_LEAD_PUNCT = /[（「『【《〈“‘([]+$/;

interface MathPunctBinding {
  /** 前一个 text token 末尾被拆出的开头标点 */
  lead?: string;
  /** 后一个 text token 开头被拆出的收尾标点 */
  trail?: string;
}

/** 无子 token 的普通文本 token 才参与标点拆分（verbatim 回退文本等跳过） */
function plainTextOf(token: Token | undefined): string | undefined {
  if (token?.type !== "text") return undefined;
  const node = token as Tokens.Text;
  if (node.tokens !== undefined) return undefined;
  return node.text;
}

/**
 * 预扫描同一层 token 序列，找出 math_inline 与相邻 text token 之间紧邻的标点。
 * 标点仍属于原 text token 的文字内容（复制、原始 Markdown 都不变），只在渲染时
 * 从文本流里拆出、作为参数传给公式组件做不断行绑定。
 */
function scanMathPunctBindings(tokens: readonly Token[]): Map<number, MathPunctBinding> {
  const bindings = new Map<number, MathPunctBinding>();
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i]?.type !== "math_inline") continue;
    const binding: MathPunctBinding = {};
    const before = plainTextOf(tokens[i - 1]);
    if (before !== undefined) {
      const m = MATH_LEAD_PUNCT.exec(before);
      if (m !== null) binding.lead = m[0];
    }
    const after = plainTextOf(tokens[i + 1]);
    if (after !== undefined) {
      const m = MATH_TRAIL_PUNCT.exec(after);
      if (m !== null) binding.trail = m[0];
    }
    if (binding.lead !== undefined || binding.trail !== undefined) {
      bindings.set(i, binding);
    }
  }
  return bindings;
}

/** 从文本两端剥掉已被公式绑定的标点，返回剩余文本（空串表示整段都是标点） */
function stripBoundPunctuation(
  text: string,
  stripStart: string | undefined,
  stripEnd: string | undefined,
): string {
  let out = text;
  if (stripStart !== undefined && out.startsWith(stripStart)) out = out.slice(stripStart.length);
  if (stripEnd !== undefined && out.endsWith(stripEnd))
    out = out.slice(0, out.length - stripEnd.length);
  return out;
}

/** Only lexer tokens become React elements. Raw HTML and remote images stay inert text. */
function markdownNodes(
  tokens: readonly Token[],
  openUrl: OpenUrl,
  mentions?: readonly string[],
  highlight?: string,
  inLink = false,
): ReactNode[] {
  const punctBindings = scanMathPunctBindings(tokens);
  // 各 text token 需要剥掉的标点：开头（trail 绑给前一个公式）、结尾（lead 绑给后一个公式）
  const stripStartByIndex = new Map<number, string>();
  const stripEndByIndex = new Map<number, string>();
  for (const [mathIndex, binding] of punctBindings) {
    if (binding.lead !== undefined) stripEndByIndex.set(mathIndex - 1, binding.lead);
    if (binding.trail !== undefined) stripStartByIndex.set(mathIndex + 1, binding.trail);
  }
  return tokens.map((token, index) => {
    const key = index;
    switch (token.type) {
      case "space":
      case "def":
        return null;
      case "html":
        return <Fragment key={key}>{token.raw}</Fragment>;
      case "heading": {
        const heading = token as Tokens.Heading;
        const content = markdownNodes(heading.tokens, openUrl, mentions, highlight, inLink);
        switch (heading.depth) {
          case 1:
            return <h1 key={key}>{content}</h1>;
          case 2:
            return <h2 key={key}>{content}</h2>;
          case 3:
            return <h3 key={key}>{content}</h3>;
          case 4:
            return <h4 key={key}>{content}</h4>;
          case 5:
            return <h5 key={key}>{content}</h5>;
          default:
            return <h6 key={key}>{content}</h6>;
        }
      }
      case "paragraph":
        return (
          <p key={key}>
            {markdownNodes(
              (token as Tokens.Paragraph).tokens,
              openUrl,
              mentions,
              highlight,
              inLink,
            )}
          </p>
        );
      case "text": {
        const node = token as Tokens.Text;
        if (!node.tokens) {
          // 紧邻行内公式的开头/收尾标点已拆出绑定给公式组件，剩余文本正常渲染；
          // 整段只剩标点时渲染空串（标点本身由公式侧的单元负责显示）
          const stripped = stripBoundPunctuation(
            node.text,
            stripStartByIndex.get(index),
            stripEndByIndex.get(index),
          );
          if (stripped !== node.text) {
            return (
              <Fragment key={key}>{renderEnsembleTextNode(stripped, mentions, highlight)}</Fragment>
            );
          }
        }
        return (
          <Fragment key={key}>
            {node.tokens
              ? markdownNodes(node.tokens, openUrl, mentions, highlight, inLink)
              : renderEnsembleTextNode(node.text, mentions, highlight)}
          </Fragment>
        );
      }
      case "escape":
        return <Fragment key={key}>{(token as Tokens.Escape).text}</Fragment>;
      case "strong":
        return (
          <strong key={key}>
            {markdownNodes((token as Tokens.Strong).tokens, openUrl, mentions, highlight, inLink)}
          </strong>
        );
      case "em":
        return (
          <em key={key}>
            {markdownNodes((token as Tokens.Em).tokens, openUrl, mentions, highlight, inLink)}
          </em>
        );
      case "del":
        return (
          <del key={key}>
            {markdownNodes((token as Tokens.Del).tokens, openUrl, mentions, highlight, inLink)}
          </del>
        );
      case "codespan": {
        const codeText = (token as Tokens.Codespan).text;
        return inLink ? <code key={key}>{codeText}</code> : <CodeRef key={key} text={codeText} />;
      }
      case "code": {
        const code = token as Tokens.Code;
        return (
          <MarkdownCodeBlock
            key={key}
            lang={code.lang ?? ""}
            text={code.text}
            closed={isClosedCodeFence(code)}
            highlight={highlight}
          />
        );
      }
      case "blockquote":
        return (
          <blockquote key={key}>
            {markdownNodes(
              (token as Tokens.Blockquote).tokens,
              openUrl,
              mentions,
              highlight,
              inLink,
            )}
          </blockquote>
        );
      case "hr":
        return <hr key={key} />;
      case "br":
        return <br key={key} />;
      case "link": {
        const link = token as Tokens.Link;
        const content = markdownNodes(link.tokens, openUrl, mentions, highlight, true);
        if (isAllowedExternalUrl(link.href)) {
          return (
            <a
              key={key}
              href={link.href}
              title={link.title ?? undefined}
              onClick={(event) => {
                event.preventDefault();
                openUrl(link.href);
              }}
            >
              {content}
            </a>
          );
        }
        const sessionId = sessionLinkId(link.href);
        if (sessionId === undefined && /^nocturne:\/\/session(?:\/|$)/i.test(link.href))
          return <span key={key}>{content}</span>;
        if (sessionId !== undefined)
          return (
            <SessionLink key={key} id={sessionId}>
              {content}
            </SessionLink>
          );
        return (
          <MarkdownFileLink
            key={key}
            href={link.href}
            menuLabel={markdownLinkPlainText(link.tokens, link.text || link.href)}
          >
            {content}
          </MarkdownFileLink>
        );
      }
      case "image": {
        const image = token as Tokens.Image;
        return (
          <span key={key} className="conversation-image-ref">
            图片：{image.text || image.href}
          </span>
        );
      }
      case "list": {
        const list = token as Tokens.List;
        const items = list.items.map((item, itemIndex) => (
          <li key={itemIndex}>
            {item.task ? (
              <Checkbox
                checked={item.checked === true}
                disabled
                aria-label="任务完成状态"
                onChange={() => undefined}
              />
            ) : null}
            {markdownNodes(item.tokens, openUrl, mentions, highlight, inLink)}
          </li>
        ));
        return list.ordered ? (
          <ol key={key} start={typeof list.start === "number" ? list.start : 1}>
            {items}
          </ol>
        ) : (
          <ul key={key}>{items}</ul>
        );
      }
      case "table": {
        const table = token as Tokens.Table;
        return (
          <div key={key} className="tbl-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  {table.header.map((cell, cellIndex) => (
                    <th
                      key={cellIndex}
                      scope="col"
                      className={cell.align === "right" ? "r" : undefined}
                      style={{ textAlign: cell.align ?? "left" }}
                    >
                      {markdownNodes(cell.tokens, openUrl, mentions, highlight, inLink)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {row.map((cell, cellIndex) => (
                      <td
                        key={cellIndex}
                        className={
                          [
                            cell.align === "right" ? "r" : undefined,
                            isShortTableCell(cell.text) ? "short" : undefined,
                          ]
                            .filter(Boolean)
                            .join(" ") || undefined
                        }
                        style={cell.align ? { textAlign: cell.align } : undefined}
                      >
                        {markdownNodes(cell.tokens, openUrl, mentions, highlight, inLink)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }
      case "math_inline": {
        const math = token as MathToken;
        const binding = punctBindings.get(index);
        return (
          <MathTex
            key={key}
            tex={math.tex}
            display={false}
            source={math.raw}
            lead={binding?.lead}
            trail={binding?.trail}
          />
        );
      }
      case "math_block": {
        const math = token as MathToken;
        return <MathTex key={key} tex={math.tex} display source={math.raw} />;
      }
      default:
        return <Fragment key={key}>{token.raw}</Fragment>;
    }
  });
}

function sameMentions(
  prev: readonly string[] | undefined,
  next: readonly string[] | undefined,
): boolean {
  if (prev === next) return true;
  if (prev === undefined || next === undefined) return false;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i] !== next[i]) return false;
  }
  return true;
}

const MemoMarkdownBlock = memo(
  function MarkdownBlockView({
    block,
    openUrl,
    mentions,
    highlight,
  }: {
    block: MarkdownBlock;
    openUrl: OpenUrl;
    mentions: readonly string[] | undefined;
    highlight: string | undefined;
  }) {
    return <>{markdownNodes([block.token], openUrl, mentions, highlight)}</>;
  },
  (prev, next) =>
    prev.block.type === next.block.type &&
    prev.block.sig === next.block.sig &&
    prev.block.linksKey === next.block.linksKey &&
    prev.openUrl === next.openUrl &&
    prev.highlight === next.highlight &&
    sameMentions(prev.mentions, next.mentions),
);

export function Markdown({
  text: markdown,
  openUrl,
  session,
  fileLinks,
  mentions,
  highlight,
  quoteSourceSeq,
  messageKey,
}: {
  text: string;
  openUrl: OpenUrl;
  session?: RpcSession | undefined;
  fileLinks?: FileLinkHooks | undefined;
  mentions?: readonly string[] | undefined;
  /** 大小写不敏感的命中高亮（合奏留言板搜索，ADR-0131 §7） */
  highlight?: string | undefined;
  quoteSourceSeq?: string | undefined;
  messageKey?: string | undefined;
}) {
  const openUrlRef = useRef(openUrl);
  openUrlRef.current = openUrl;
  const stableOpenUrl = useCallback<OpenUrl>((url) => {
    openUrlRef.current(url);
  }, []);
  const tokens = useMemo(() => lexMarkdown(markdown), [markdown]);
  const blocks = useMemo(() => markdownBlocks(tokens), [tokens]);
  const cache = useContext(PresentationContext)?.fileRefs;
  const cached = messageKey === undefined ? undefined : cache?.get(messageKey);
  const [resolution, setResolution] = useState<{
    text: string;
    refs: ReadonlyMap<string, ResolvedCodeRef>;
  }>();
  const refs =
    cached?.text === markdown
      ? cached.refs
      : session !== undefined && resolution?.text === markdown
        ? resolution.refs
        : undefined;
  useEffect(() => {
    if (session === undefined || fileLinks === undefined) return;
    const save = (refs: ReadonlyMap<string, ResolvedCodeRef>) => {
      const next = { text: markdown, refs };
      if (messageKey !== undefined && cache !== undefined) cache.set(messageKey, next);
      setResolution(next);
    };
    let alive = true;
    // 收集本消息行内代码与本地文件链接里的去重候选路径，一次批量 resolveFiles（U-09 / ADR-0129）
    const paths = collectMarkdownFileRefPaths(tokens);
    if (paths.length === 0) {
      save(new Map());
      return;
    }
    session
      .resolveFiles(paths)
      .then((resolutions) => {
        if (!alive) return;
        const table = new Map<string, ResolvedCodeRef>();
        for (const resolution of resolutions) {
          const split = splitCodeRef(resolution.input);
          // 原文查表：CodeRef 与 MarkdownFileLink 按规范化后的路径回填
          table.set(resolution.input, {
            path: resolution.input,
            ...(split?.line !== undefined ? { line: split.line } : {}),
            ...(split?.endLine !== undefined ? { endLine: split.endLine } : {}),
            absolutePath: resolution.absolutePath,
            ...(resolution.relativePath !== undefined
              ? { relativePath: resolution.relativePath }
              : {}),
            withinWorkspace: resolution.withinWorkspace,
            exists: resolution.exists,
            isDirectory: resolution.isDirectory,
          });
        }
        save(table);
      })
      .catch(() => {
        if (alive) save(new Map());
      });
    return () => {
      alive = false;
    };
  }, [session, fileLinks, tokens, markdown, messageKey, cache]);
  const lookup = useMemo(() => {
    if (refs === undefined || fileLinks === undefined) return null;
    const resolveTarget = (
      target: { path: string; line?: number; endLine?: number } | undefined,
    ): ResolvedCodeRef | undefined => {
      if (target === undefined) return undefined;
      const hit = refs.get(target.path);
      if (hit?.exists !== true) return undefined;
      return {
        ...hit,
        ...(target.line !== undefined ? { line: target.line } : {}),
        ...(target.endLine !== undefined ? { endLine: target.endLine } : {}),
      };
    };
    return {
      hooks: fileLinks,
      lookupCode: (codeText: string): ResolvedCodeRef | undefined =>
        resolveTarget(splitCodeRef(codeText)),
      lookupLink: (href: string): ResolvedCodeRef | undefined =>
        resolveTarget(parseMarkdownFileLinkTarget(href)),
    };
  }, [refs, fileLinks]);
  return (
    <div className="conversation-markdown" data-quote-source-seq={quoteSourceSeq}>
      <FileLinksContext.Provider value={lookup}>
        {blocks.map((block) => (
          <MemoMarkdownBlock
            key={block.key}
            block={block}
            openUrl={stableOpenUrl}
            mentions={mentions}
            highlight={highlight}
          />
        ))}
      </FileLinksContext.Provider>
    </div>
  );
}

/**
 * 文件引用的交互与右键菜单（U-09 / ADR-0124 / ADR-0129）：行内代码与带标题的本地
 * Markdown 链接共用同一打开策略、键盘激活与菜单边界，仅显示内容与字体样式不同。
 */
function FileRefAction({
  hit,
  hooks,
  menuLabel,
  textClassName,
  children,
}: {
  hit: ResolvedCodeRef;
  hooks: FileLinkHooks;
  menuLabel: string;
  textClassName: string;
  children: ReactNode;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const closeMenu = useCallback(() => {
    setAnchor(null);
  }, []);
  useEffect(() => registerFileRefMenuCloser(closeMenu), [closeMenu]);
  const canOpen = hit.withinWorkspace || (!hit.isDirectory && hooks.outsideOpenable());
  const editors = hooks.editors();
  const run = (action: () => Promise<void>) => {
    setAnchor(null);
    setError(null);
    void action().catch((e: unknown) => {
      setError(e instanceof Error ? e.message : String(e));
    });
  };
  const openMenu = (target: HTMLElement) => {
    closeOtherFileRefMenus(closeMenu);
    setError(null);
    setAnchor(target);
  };
  const openDefault = () =>
    hit.isDirectory
      ? hooks.openFolder(hit.absolutePath)
      : hooks.open(hit.absolutePath, hit.line, { endLine: hit.endLine });
  const relative = hit.relativePath;
  const viewSource = hooks.viewSource;
  const preview =
    !hit.isDirectory && viewSource !== undefined && hooks.previewsHtml?.(hit.absolutePath) === true;
  const activate = (target: HTMLElement) => {
    if (canOpen) run(openDefault);
    else openMenu(target);
  };
  return (
    <>
      {/* span 而不是 button：button 再设 display:inline 也是原子行内块，长路径整块掉到下一行 */}
      <span
        role="button"
        tabIndex={0}
        className="file-ref-link"
        title={hit.absolutePath}
        onClick={(event) => {
          activate(event.currentTarget);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          activate(event.currentTarget);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          openMenu(event.currentTarget);
        }}
      >
        <FileGlyph directory={hit.isDirectory} />
        <span className={textClassName}>{children}</span>
      </span>
      {anchor !== null &&
        (isWindows() && hasWindowsFileRefMenuCapabilities(hooks) ? (
          <FileRefMenu
            anchor={anchor}
            label={menuLabel}
            hit={hit}
            canOpen={canOpen}
            hooks={hooks}
            onRun={run}
            onClose={closeMenu}
          />
        ) : (
          <Menu anchor={anchor} label={menuLabel} onClose={closeMenu}>
            {canOpen && (
              <>
                <MenuItem
                  label="打开"
                  onSelect={() => {
                    run(openDefault);
                  }}
                />
                {preview && (
                  <MenuItem
                    label="查看源码"
                    onSelect={() => {
                      run(() => viewSource(hit.absolutePath, hit.line));
                    }}
                  />
                )}
                <MenuSeparator />
              </>
            )}
            <MenuItem
              icon={<MenuGlyph kind="folder" />}
              label={isMacOS() ? "访达" : "资源管理器"}
              onSelect={() => {
                run(() => hooks.reveal(hit.absolutePath));
              }}
            />
            {hit.withinWorkspace && !hit.isDirectory && editors.vscode && (
              <MenuItem
                icon={<MenuGlyph kind="editor" />}
                label="VS Code"
                onSelect={() => {
                  run(() => hooks.openInEditor("vscode", hit.absolutePath, hit.line));
                }}
              />
            )}
            {hit.withinWorkspace && !hit.isDirectory && editors.cursor && (
              <MenuItem
                icon={<MenuGlyph kind="editor" />}
                label="Cursor"
                onSelect={() => {
                  run(() => hooks.openInEditor("cursor", hit.absolutePath, hit.line));
                }}
              />
            )}
            <MenuSeparator />
            <MenuItem
              icon={<MenuGlyph kind="copy" />}
              label="复制绝对路径"
              onSelect={() => {
                run(() => hooks.copy(hit.absolutePath));
              }}
            />
            {relative !== undefined && (
              <MenuItem
                icon={<MenuGlyph kind="copy" />}
                label="复制相对路径"
                onSelect={() => {
                  run(() => hooks.copy(relative));
                }}
              />
            )}
          </Menu>
        ))}
      {error !== null && (
        <span className="file-ref-error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}

/**
 * 行内代码的文件引用（U-09）：存在的文件渲染成「类型图标 + 路径」链接；
 * 不存在、网络路径或无文件打开能力时保持普通行内代码。
 */
function CodeRef({ text }: { text: string }) {
  const context = useContext(FileLinksContext);
  if (context === null) return <code>{text}</code>;
  const hit = context.lookupCode(text);
  if (hit === undefined) return <code>{text}</code>;
  return (
    <FileRefAction hit={hit} hooks={context.hooks} menuLabel={text} textClassName="file-ref-text">
      {text}
    </FileRefAction>
  );
}

/**
 * 带标题的 Markdown 本地文件链接（ADR-0129）：存在的文件渲染成可点击的文件引用并保留原标题格式；
 * 缺失、未放行目标或不支持本地打开的客户端保留普通可读标题。
 */
function MarkdownFileLink({
  href,
  menuLabel,
  children,
}: {
  href: string;
  menuLabel: string;
  children: ReactNode;
}) {
  const context = useContext(FileLinksContext);
  if (context === null) return <span>{children}</span>;
  const hit = context.lookupLink(href);
  if (hit === undefined) return <span>{children}</span>;
  return (
    <FileRefAction
      hit={hit}
      hooks={context.hooks}
      menuLabel={menuLabel}
      textClassName="file-ref-text file-ref-text-prose"
    >
      {children}
    </FileRefAction>
  );
}

/** 指向会话的链接：只有助理页能点，其他地方和目标已删除时显示为普通文字 */
function SessionLink({ id, children }: { id: string; children: ReactNode }) {
  const chat = useContext(AssistantChatContext);
  const row = chat?.sessionRow(id);
  if (chat === undefined || row === undefined) return <span>{children}</span>;
  return (
    <button
      type="button"
      className="assistant-link"
      title={row.cwd}
      onClick={() => {
        chat.onOpenSession(id);
      }}
    >
      <StateDot tone={row.tone} />
      <span>{row.title}</span>
    </button>
  );
}

/** 一组的尾部：会话行和回复操作 */
function ChatTail({
  group,
  onApprovePlan,
}: {
  group: ChatGroup;
  onApprovePlan?: (() => void) | undefined;
}) {
  const chat = useContext(AssistantChatContext);
  const reply = group.running ? undefined : group.reply;
  const rows = group.sessions.flatMap((id) => chat?.sessionRow(id) ?? []);
  if (chat === undefined || (rows.length === 0 && !reply)) return null;
  return (
    <div className="chat-tail">
      {rows.map((row) => (
        <AssistantSessionRow key={row.id} row={row} onOpen={chat.onOpenSession} />
      ))}
      {reply && <ReplyActions reply={reply} onApprovePlan={onApprovePlan} />}
    </div>
  );
}

/** 文件引用前的类型图标：文件 / 目录 */
function FileGlyph({ directory }: { directory: boolean }) {
  return <Icon name={directory ? "folder" : "file"} size={ICON_SM} className="file-ref-glyph" />;
}

/** 文件引用菜单的通用图标（不用编辑器商标） */
function MenuGlyph({ kind }: { kind: "folder" | "editor" | "copy" }) {
  return (
    <Icon
      name={kind === "folder" ? "folder" : kind === "editor" ? "code" : "copy_2"}
      size={ICON_SM}
    />
  );
}

/**
 * 消息流与思考块之间的滚动协作：思考块要知道一屏多高（决定是否显示底部「收起思考」），
 * 收起后由消息流决定怎么滚（跟随最新时保持在底部，否则把标题行滚回视野）。
 */
interface ThinkScroll {
  viewportHeight: () => number;
  collapsed: (header: HTMLElement) => void;
}

const ThinkScrollContext = createContext<ThinkScroll>({
  viewportHeight: () => Number.POSITIVE_INFINITY,
  collapsed: () => undefined,
});

/** 只读且日志未收束：工具行停止转圈与计时（ReadOnlyMode.frozen） */
const FrozenContext = createContext(false);
const MessageSkillsContext = createContext<readonly SkillOverview[] | undefined>(undefined);
/** 侧栏会话列表的 id → 标题，供会话工具行与确认卡片显示目标会话（ADR-0136 §7） */
const SessionTitlesContext = createContext<ReadonlyMap<string, string> | undefined>(undefined);
const ShellSessionContext = createContext<ShellSession | undefined>(undefined);
interface PageRowContextValue {
  remote?: boolean | undefined;
  onOpenPage?: ((page: string, version?: number) => void) | undefined;
  activePage?: { page: string; version: number } | undefined;
  onOpenArtifact?:
    | ((url: string, meta?: { title?: string | undefined; type?: string | undefined }) => void)
    | undefined;
  activeArtifactUrl?: string | undefined;
}

interface EnsembleRowContextValue {
  members: EnsembleView["members"] | undefined;
  currentInitKey: string | undefined;
  onOpen: () => void;
  awaitingMembers: EnsembleView["awaitingPermissionMembers"] | undefined;
  status: EnsembleView["status"] | undefined;
  pendingPermissions: SessionView["pendingSubagentPermissions"];
}

interface EntryUiStateStore {
  getToggle: (key: string) => boolean | undefined;
  setToggle: (key: string, value: boolean) => void;
  getRecord: (key: string) => Record<string, boolean> | undefined;
  setRecord: (key: string, value: Record<string, boolean>) => void;
}

const EntryUiStateContext = createContext<EntryUiStateStore | null>(null);

function usePersistedToggle(
  persistKey: string,
  initial: boolean,
): [boolean, (next: boolean | ((current: boolean) => boolean)) => void] {
  const store = useContext(EntryUiStateContext);
  const [value, setValue] = useState<boolean>(() => store?.getToggle(persistKey) ?? initial);
  const setPersisted = useCallback(
    (next: boolean | ((current: boolean) => boolean)) => {
      setValue((current) => {
        const resolved = typeof next === "function" ? next(current) : next;
        store?.setToggle(persistKey, resolved);
        return resolved;
      });
    },
    [store, persistKey],
  );
  return [value, setPersisted];
}

function usePersistedRecord(
  persistKey: string,
): [
  Record<string, boolean>,
  (
    next: Record<string, boolean> | ((current: Record<string, boolean>) => Record<string, boolean>),
  ) => void,
] {
  const store = useContext(EntryUiStateContext);
  const [value, setValue] = useState<Record<string, boolean>>(
    () => store?.getRecord(persistKey) ?? {},
  );
  const setPersisted = useCallback(
    (
      next:
        Record<string, boolean> | ((current: Record<string, boolean>) => Record<string, boolean>),
    ) => {
      setValue((current) => {
        const resolved = typeof next === "function" ? next(current) : next;
        store?.setRecord(persistKey, resolved);
        return resolved;
      });
    },
    [store, persistKey],
  );
  return [value, setPersisted];
}

function durationText(seconds: number): string {
  if (seconds < 60) return `${String(seconds)} 秒`;
  const rest = seconds % 60;
  return `${String(Math.floor(seconds / 60))} 分${rest > 0 ? ` ${String(rest)} 秒` : ""}`;
}

const THINK_PHRASE_FADE_MS = 200;
const SHIMMER_ANIMATION_NAMES = new Set(["nct-shimmer-band", "nct-shimmer-text"]);

/** 将思考流光动画对齐到同一时间原点（document.timeline 0ms），避免切换文案时跳回第 0 帧。 */
function syncShimmerPhase(root: Element | null): void {
  if (root === null || typeof root.getAnimations !== "function") return;
  for (const anim of root.getAnimations({ subtree: true })) {
    if (
      "animationName" in anim &&
      typeof anim.animationName === "string" &&
      SHIMMER_ANIMATION_NAMES.has(anim.animationName) &&
      anim.startTime !== 0
    ) {
      anim.startTime = 0;
    }
  }
}

/** 仅用位移与遮罩叠画流光亮带；伪元素内容不产生 DOM 文本节点，不参与选中、复制、查找或读屏。 */
function ShimmerOverlay({ text, children }: { text?: string | undefined; children?: ReactNode }) {
  return (
    <span className="shim-clip" aria-hidden="true">
      <span className="shim-band">
        {children !== undefined ? (
          <span className="shim-hi">{children}</span>
        ) : (
          <span className="shim-hi" data-shim-text={text ?? ""} />
        )}
      </span>
    </span>
  );
}

/** 思考进行中文案切换槽：允许动效时 200ms 淡入淡出，禁用动效时直接替换。 */
function ThinkPhrase({
  phrase,
  animate,
  shimmer,
}: {
  phrase: string;
  animate: boolean;
  shimmer: boolean;
}) {
  const slotRef = useRef<HTMLSpanElement>(null);
  const [transition, setTransition] = useState<{
    current: string;
    exiting?: string;
    animated: boolean;
  }>({ current: phrase, animated: false });

  if (transition.current !== phrase) {
    setTransition({
      current: phrase,
      ...(animate ? { exiting: transition.current, animated: true } : { animated: false }),
    });
  }

  useEffect(() => {
    if (transition.exiting === undefined) return;
    if (!animate) {
      setTransition((prev) =>
        prev.exiting === undefined ? prev : { current: prev.current, animated: false },
      );
      return;
    }
    const timer = setTimeout(() => {
      setTransition((prev) =>
        prev.exiting === undefined ? prev : { current: prev.current, animated: false },
      );
    }, THINK_PHRASE_FADE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [transition.exiting, transition.current, animate]);

  useLayoutEffect(() => {
    if (!shimmer || !animate || transition.exiting === undefined) return;
    syncShimmerPhase(slotRef.current);
  }, [shimmer, animate, transition.exiting, transition.current]);

  const inClass = `think-phrase-layer${transition.animated && animate ? " think-phrase-in" : ""}`;
  if (transition.exiting === undefined || !animate) {
    return <>{transition.current}</>;
  }
  return (
    <span ref={slotRef} className="think-phrase-slot" aria-hidden="true">
      <span key={`out:${transition.exiting}`} className="think-phrase-layer think-phrase-out">
        <span className={shimmer ? "shim" : undefined}>
          {transition.exiting}
          {shimmer && <ShimmerOverlay text={transition.exiting} />}
        </span>
      </span>
      <span key={transition.current} className={inClass}>
        <span className={shimmer ? "shim" : undefined}>
          {transition.current}
          {shimmer && <ShimmerOverlay text={transition.current} />}
        </span>
      </span>
    </span>
  );
}

function ReplyWaiting({ startedAt }: { startedAt: number | undefined }) {
  const frozen = useContext(FrozenContext);
  const motion = useMotionAllowed();
  const shimmer = !frozen && motion;
  const label = useRef<HTMLSpanElement>(null);
  const [now, setNow] = useState(Date.now);
  useLayoutEffect(() => {
    if (shimmer) syncShimmerPhase(label.current);
  }, [shimmer]);
  useEffect(() => {
    if (frozen || startedAt === undefined) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const time = Date.now();
      setNow(time);
      timer = setTimeout(tick, 1000 - (Math.max(0, time - startedAt) % 1000));
    };
    tick();
    return () => {
      clearTimeout(timer);
    };
  }, [startedAt, frozen]);
  const seconds = startedAt === undefined ? 0 : Math.max(0, Math.floor((now - startedAt) / 1000));
  const phrase = replyPhrase(startedAt, now);
  const suffix = seconds >= 1 ? ` ${seconds}s` : "";
  return (
    <div className="think" role="status" aria-label="回复中">
      <span ref={label} className={`think-label${shimmer ? " shim" : ""}`} aria-hidden="true">
        <ThinkPhrase phrase={phrase} animate={shimmer} shimmer={shimmer} />
        {suffix}
        {shimmer && <ShimmerOverlay text={`${phrase}${suffix}`} />}
      </span>
    </div>
  );
}

function Think({
  messageId,
  text: reasoning,
  part,
  now,
}: {
  messageId: string;
  text: string;
  part: ReasoningPart | undefined;
  now: number;
}) {
  const scroll = useContext(ThinkScrollContext);
  const frozen = useContext(FrozenContext);
  const motion = useMotionAllowed();
  const [open, setOpen] = usePersistedToggle(`think:${messageId}`, false);
  const [tall, setTall] = useState(false);
  const header = useRef<HTMLButtonElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  const bodyRef = useRef<HTMLPreElement>(null);
  const reveal = useRef(false);
  const body = reasoning !== "" ? reasoning : (part?.text ?? "");
  const active = part?.active === true;
  const shimmer = !frozen && active && motion;
  const hasBody = body !== "";

  useLayoutEffect(() => {
    if (!shimmer) return;
    syncShimmerPhase(labelRef.current);
  }, [shimmer, hasBody, open]);

  // 展开时量一次：思考不到一屏就不显示底部「收起思考」，只用标题行
  useLayoutEffect(() => {
    if (!open) {
      setTall(false);
      return;
    }
    const el = bodyRef.current;
    if (el !== null) setTall(el.scrollHeight > scroll.viewportHeight());
  }, [open, body, scroll]);

  // 收起后再滚：此时块已经变矮，标题行回到正常流里
  useLayoutEffect(() => {
    if (open || !reveal.current) return;
    reveal.current = false;
    if (header.current !== null) scroll.collapsed(header.current);
  }, [open, scroll]);

  if (reasoning === "" && part === undefined) return null;
  const seconds =
    part?.started === undefined
      ? 0
      : Math.max(0, Math.floor(((part.active ? now : (part.ended ?? now)) - part.started) / 1000));
  const animatePhrase = !frozen && motion;
  const rotating = active && seconds >= 1;
  const phrase = rotating ? thinkingPhrase(part.started, now) : undefined;
  const srStatus = rotating ? (
    <span className="sr-only" aria-live="polite">
      思考中
    </span>
  ) : null;
  const label =
    seconds < 1 ? (
      "思考"
    ) : phrase !== undefined ? (
      <>
        <ThinkPhrase phrase={phrase} animate={animatePhrase} shimmer={shimmer} />
        {` ${seconds}s`}
      </>
    ) : (
      `思考了 ${seconds}s`
    );
  const collapsedShimmerText =
    seconds < 1 ? "思考" : phrase !== undefined ? `${phrase} ${seconds}s` : `思考了 ${seconds}s`;
  if (body === "") {
    return (
      <div className="think">
        {srStatus}
        <span
          ref={labelRef}
          className={`think-label${shimmer ? " shim" : ""}`}
          aria-hidden={rotating ? true : undefined}
        >
          {label}
          {shimmer && <ShimmerOverlay text={collapsedShimmerText} />}
        </span>
      </div>
    );
  }
  const openLabel =
    seconds < 1 ? (
      "思考"
    ) : (
      <>
        {phrase !== undefined ? (
          <ThinkPhrase phrase={phrase} animate={animatePhrase} shimmer={shimmer} />
        ) : (
          "思考"
        )}
        <span className="muted-value">{durationText(seconds)}</span>
      </>
    );
  const openShimmer =
    seconds < 1 ? (
      <ShimmerOverlay text="思考" />
    ) : (
      <ShimmerOverlay>
        <span data-shim-text={phrase ?? "思考"} />
        <span className="muted-value" data-shim-text={durationText(seconds)} />
      </ShimmerOverlay>
    );
  const collapse = () => {
    reveal.current = true;
    setOpen(false);
  };
  return (
    <div className={`think${open ? " open" : ""}`}>
      <button
        ref={header}
        type="button"
        className="think-h"
        aria-expanded={open}
        title={open ? "收起思考" : "展开思考"}
        onClick={() => {
          if (open) collapse();
          else setOpen(true);
        }}
      >
        {srStatus}
        <span
          ref={labelRef}
          className={`think-label${shimmer ? " shim" : ""}`}
          aria-hidden={rotating ? true : undefined}
        >
          {open ? openLabel : label}
          {shimmer && (open ? openShimmer : <ShimmerOverlay text={collapsedShimmerText} />)}
        </span>
        <span className="think-tw" aria-hidden="true">
          <Icon name="right_small" size={ICON_SM} className={`fold-arrow${open ? " up" : ""}`} />
        </span>
      </button>
      {open && (
        <>
          <pre ref={bodyRef}>{body}</pre>
          {tall && (
            <div className="think-end">
              <button type="button" onClick={collapse}>
                <Icon name="right_small" size={ICON_SM} className="fold-arrow up" /> 收起思考
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function CompactionRunningRow({ startedAt, now }: { startedAt: number; now: number }) {
  const frozen = useContext(FrozenContext);
  const motion = useMotionAllowed();
  const labelRef = useRef<HTMLSpanElement>(null);
  const shimmer = !frozen && motion;
  useLayoutEffect(() => {
    if (!shimmer) return;
    syncShimmerPhase(labelRef.current);
  }, [shimmer]);
  const seconds = elapsedCompactionSeconds(startedAt, now);
  const text = compactionRunningText(seconds);
  return (
    <div className="think" aria-live="polite" data-compaction-status="running">
      <span ref={labelRef} className={`think-label${shimmer ? " shim" : ""}`}>
        {text}
        {shimmer && <ShimmerOverlay text={text} />}
      </span>
    </div>
  );
}

function ImageIcon() {
  return <Icon name="pic" size={ICON_SM} />;
}

/**
 * 工具结果里的截图（第 5 轮）：桌面内置浏览器返回的 PNG 走工具附件，
 * 和用户消息里的图片共用窗口级缓存；只在这里显示缩略图，不重复进上下文。
 */
function ToolImage({
  index,
  attachment,
  images,
  session,
  slots,
  onOpen,
}: {
  index: number;
  attachment: ImageAttachment;
  images: AttachmentImageSource;
  session: Pick<RpcSession, "readAttachment">;
  slots: Map<number, string>;
  onOpen: (index: number, opener: HTMLElement) => void;
}) {
  const [url, setUrl] = useState<string | undefined>(() => images.url(attachment));
  const [error, setError] = useState<string>();
  useEffect(() => {
    // 手机远程没有本地图片缓存：和用户图一样只留占位，不把截图字节拉过远程通道
    if (url !== undefined || images.placeholder) return;
    let active = true;
    void images.load(attachment, session).then(
      (loaded) => {
        if (active) setUrl(loaded);
      },
      (reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : String(reason));
      },
    );
    return () => {
      active = false;
    };
  }, [attachment, images, session, url]);
  useEffect(
    () => () => {
      slots.delete(index);
    },
    [index, slots],
  );
  if (!images.placeholder && error === undefined && url !== undefined) {
    slots.set(index, url);
  } else {
    slots.delete(index);
  }
  if (images.placeholder) {
    return (
      <span className="u-img-chip" title={attachment.file}>
        <ImageIcon />
        {images.placeholder}
      </span>
    );
  }
  if (error !== undefined) {
    return (
      <span className="u-img-chip" title={`截图加载失败：${error}`}>
        <ImageIcon />
        {attachment.file}
      </span>
    );
  }
  if (url !== undefined) {
    const alt = attachment.label ?? attachment.file;
    return (
      <button
        type="button"
        className="u-img-frame tool-shot"
        aria-label={alt}
        onClick={(event) => {
          onOpen(index, event.currentTarget);
        }}
      >
        <img
          className="u-img"
          src={url}
          alt={alt}
          onError={() => {
            setError("图片无法解码或显示");
          }}
        />
      </button>
    );
  }
  return (
    <span className="u-img-placeholder" role="status" aria-label={`加载截图：${attachment.file}`}>
      <ImageIcon />
    </span>
  );
}

function ToolShots({
  attachments,
  images,
  session,
}: {
  attachments: readonly ImageAttachment[];
  images?: AttachmentImageSource | undefined;
  session?: Pick<RpcSession, "readAttachment"> | undefined;
}) {
  const openViewer = useImageViewer();
  const slotsRef = useRef<Map<number, string>>(new Map());
  if (attachments.length === 0) return null;
  if (images === undefined || session === undefined) {
    return (
      <div className="tool-shots">
        {attachments.map((attachment, index) => (
          <span key={index} className="u-img-chip">
            <ImageIcon />
            {attachment.label ?? attachment.file}
          </span>
        ))}
      </div>
    );
  }
  const openAt = (clickedIndex: number, opener: HTMLElement) => {
    const items: ViewerImageItem[] = [];
    let initialIndex = 0;
    attachments.forEach((att, idx) => {
      const src = slotsRef.current.get(idx);
      if (src === undefined) return;
      if (idx === clickedIndex) initialIndex = items.length;
      const name = att.label ?? att.file;
      items.push({ src, filename: name, alt: name, blob: images.blob?.(att) });
    });
    openViewer(items, initialIndex, opener);
  };
  return (
    <div className="tool-shots">
      {attachments.map((attachment, index) => (
        <ToolImage
          key={index}
          index={index}
          attachment={attachment}
          images={images}
          session={session}
          slots={slotsRef.current}
          onOpen={openAt}
        />
      ))}
    </div>
  );
}

function UserImage({
  index,
  attachment,
  images,
  session,
  visible,
  slots,
  onOpen,
}: {
  index: number;
  attachment: ImageAttachment;
  images: AttachmentImageSource;
  session: Pick<RpcSession, "readAttachment">;
  visible: boolean;
  slots: Map<number, string>;
  onOpen: (index: number, opener: HTMLElement) => void;
}) {
  // 本地消息的预览图立即显示；历史图片照旧进入可视区才取（命中缓存也一样）
  const eager = visible || attachment.sha256.startsWith("local:");
  const known = eager ? images.url(attachment) : undefined;
  const [url, setUrl] = useState<string | undefined>(known);
  const [error, setError] = useState<string>();
  useEffect(() => {
    const immediate = eager ? images.url(attachment) : undefined;
    if (immediate !== undefined) {
      setUrl(immediate);
      setError(undefined);
      return;
    }
    if (!visible || images.placeholder) return;
    let active = true;
    void images.load(attachment, session).then(
      (loaded) => {
        if (active) setUrl(loaded);
      },
      (reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : String(reason));
      },
    );
    return () => {
      active = false;
    };
  }, [attachment, eager, images, session, visible]);
  useEffect(
    () => () => {
      slots.delete(index);
    },
    [index, slots],
  );
  if (!images.placeholder && error === undefined && url !== undefined) {
    slots.set(index, url);
  } else {
    slots.delete(index);
  }
  if (images.placeholder) return <span className="u-img-chip">{images.placeholder}</span>;
  if (error !== undefined) {
    return (
      <span className="u-img-chip" title={`图片加载失败：${error}`}>
        <ImageIcon />
        {images.showErrors
          ? error
          : attachment.sha256.startsWith("local:")
            ? (attachment.label ?? attachment.file)
            : attachment.file}
      </span>
    );
  }
  if (url !== undefined) {
    const alt = attachment.label ?? attachment.file;
    return (
      <button
        type="button"
        className="u-img-frame"
        aria-label={alt}
        onClick={(event) => {
          onOpen(index, event.currentTarget);
        }}
      >
        <img
          className="u-img"
          src={url}
          alt={alt}
          onError={() => {
            setError("图片无法解码或显示");
          }}
        />
      </button>
    );
  }
  return (
    <span
      className="u-img-placeholder"
      role="status"
      aria-label={`加载图片：${attachment.file}`}
      aria-busy={visible}
      title={visible ? "图片加载中…" : undefined}
    >
      <ImageIcon />
    </span>
  );
}

function UserImages({
  attachments,
  images,
  session,
  visible,
}: {
  attachments: readonly ImageAttachment[];
  images: AttachmentImageSource;
  session: Pick<RpcSession, "readAttachment">;
  visible: boolean;
}) {
  const openViewer = useImageViewer();
  const slotsRef = useRef<Map<number, string>>(new Map());
  if (attachments.length === 0) return null;
  const openAt = (clickedIndex: number, opener: HTMLElement) => {
    const items: ViewerImageItem[] = [];
    let initialIndex = 0;
    attachments.forEach((att, idx) => {
      const src = slotsRef.current.get(idx);
      if (src === undefined) return;
      if (idx === clickedIndex) initialIndex = items.length;
      const name = att.label ?? att.file;
      items.push({ src, filename: name, alt: name, blob: images.blob?.(att) });
    });
    openViewer(items, initialIndex, opener);
  };
  return (
    <>
      {attachments.map((attachment, index) => (
        <UserImage
          key={`${attachment.file}:${attachment.sha256}:${index}`}
          index={index}
          attachment={attachment}
          images={images}
          session={session}
          visible={visible}
          slots={slotsRef.current}
          onOpen={openAt}
        />
      ))}
    </>
  );
}

/**
 * 用户消息（U-01）：悬停显示「复制」「编辑并重发」「重发」「分叉」四个图标按钮。重发与编辑重发
 * 先 rewind 再 submit——成功前旧回复保持显示（编辑中变暗，见 .u.editing ~ *）。
 */
function UserMessage({
  entry,
  searchHit = false,
  images,
  session,
  cwd,
  busy,
  repliesAfter,
  onResubmit,
  pickImages,
  onFork,
  forkLatestOnly,
  scheduleSource,
  fileLinks,
  quoteFlash = false,
  quoteFlashMode,
  availableSeqs,
  onJumpQuote,
  quotable = false,
}: {
  fileLinks?: FileLinkHooks | undefined;
  entry: UserEntry;
  searchHit?: boolean;
  images: AttachmentImageSource;
  session: RpcSession | ReadOnlySessionRef;
  cwd: string;
  busy: boolean;
  /** 这条消息之后将被撤回的回复轮数（助手 turn 数） */
  repliesAfter: number;
  onResubmit: ConversationProps["onResubmit"];
  pickImages?: ConversationProps["pickImages"];
  onFork?: ConversationProps["onFork"];
  forkLatestOnly?: boolean | undefined;
  scheduleSource?: ConversationProps["scheduleSource"];
  quoteFlash?: boolean;
  quoteFlashMode?: "message" | "text" | undefined;
  availableSeqs?: ReadonlySet<number> | undefined;
  onJumpQuote?: ((quote: MessageQuote) => void) | undefined;
  quotable?: boolean;
}) {
  const chat = useContext(AssistantChatContext);
  const phoneChat = chat?.phone;
  const waiting = entry.seq < 0 && chat?.pending?.find((item) => entry.key === "u:" + item.id);
  const cancel = useReply(async (item: PendingInputItem) => chat?.withdraw?.(item));
  const bubble = useRef<HTMLDivElement>(null);
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);
  const editFileInputRef = useRef<HTMLInputElement>(null);
  const editPasteNumber = useRef(1);
  const [visible, setVisible] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [editAttachments, setEditAttachments] = useState<DraftAttachment[]>([]);
  const editAttachmentsRef = useRef<DraftAttachment[]>([]);
  editAttachmentsRef.current = editAttachments;
  const [dragOver, setDragOver] = useState(false);
  const [mode, setMode] = useState<"both" | "conversation">("both");
  const [target, setTarget] = useState<RewindTarget | undefined>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [fileSaveErrors, setFileSaveErrors] = useState<Record<string, string | undefined>>({});
  const [confirmFork, setConfirmFork] = useState(false);
  const [modeOpen, setModeOpen] = useState(false);
  const skills = useContext(MessageSkillsContext);
  const saveFile = useSaveFile();
  const { copy, copied } = useCopyText(setError);
  useEffect(
    () => () => {
      revokeDraftAttachments(editAttachmentsRef.current);
    },
    [],
  );
  const replaceEditAttachments = useCallback((files: readonly NewAttachmentFile[]) => {
    setEditAttachments((current) => {
      revokeDraftAttachments(current);
      return createDraftAttachments(files);
    });
  }, []);
  const addEditAttachments = useCallback((files: readonly NewAttachmentFile[]) => {
    const added = createDraftAttachments(files);
    if (added.length > 0) setEditAttachments((current) => [...current, ...added]);
  }, []);
  const removeEditAttachment = useCallback((index: number) => {
    setEditAttachments((current) => {
      const removed = current[index];
      if (removed !== undefined) URL.revokeObjectURL(removed.url);
      return current.filter((_, i) => i !== index);
    });
  }, []);
  const closeEdit = useCallback(() => {
    replaceEditAttachments([]);
    setDragOver(false);
    setEditing(false);
    setError(undefined);
  }, [replaceEditAttachments]);
  const growEditTextarea = useCallback(() => {
    const field = editTextareaRef.current;
    if (field === null) return;
    const computed = getComputedStyle(field);
    const lineHeight = parseFloat(computed.lineHeight) || 21;
    const paddingY =
      (parseFloat(computed.paddingTop) || 0) + (parseFloat(computed.paddingBottom) || 0);
    const borderY =
      (parseFloat(computed.borderTopWidth) || 0) + (parseFloat(computed.borderBottomWidth) || 0);
    const minHeight = Math.ceil(lineHeight * 4 + paddingY + borderY);
    const maxHeight = Math.ceil(lineHeight * 12 + paddingY + borderY);
    field.style.height = "auto";
    const contentHeight = field.scrollHeight + borderY;
    const nextHeight = Math.min(maxHeight, Math.max(minHeight, contentHeight));
    field.style.height = `${nextHeight}px`;
    field.style.overflowY = contentHeight > maxHeight ? "auto" : "hidden";
  }, []);
  useLayoutEffect(() => {
    if (!editing) return;
    growEditTextarea();
  }, [editing, draft, growEditTextarea]);
  useEffect(() => {
    if (!editing) return;
    const field = editTextareaRef.current;
    if (field === null) return;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      growEditTextarea();
    });
    observer.observe(field);
    return () => {
      observer.disconnect();
    };
  }, [editing, growEditTextarea]);
  const hasImages = (entry.attachments?.length ?? 0) > 0;
  useEffect(() => {
    const element = bubble.current;
    if (!hasImages || !element) return;
    let active = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!active || !entries.some((item) => item.isIntersecting)) return;
        setVisible(true);
        observer.disconnect();
      },
      { root: element.closest(".conversation-scroll") },
    );
    observer.observe(element);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [hasImages]);
  const body = userText(entry);
  const refs = parseFileRefs(body);
  const byPath = new Map((entry.fileRefs ?? []).map((ref) => [ref.path, ref]));
  const segments: ReactNode[] = [];
  let at = 0;
  if (entry.delegate) {
    // 斜杠委派：正文开头的 `/agent` 渲染成行内标记；正文不以它开头（旧数据或别的客户端）时补一个
    const tag = `/${entry.delegate.agent}`;
    const leading =
      body.slice(0, tag.length).toLowerCase() === tag.toLowerCase() &&
      (body.length === tag.length || /\s/.test(body.charAt(tag.length)));
    const label = `委派给外部 agent ${entry.delegate.agent}`;
    segments.push(
      <span key="delegate" className="delegate-ref" title={label} aria-label={label}>
        {leading ? body.slice(0, tag.length) : tag}
      </span>,
    );
    if (leading) at = tag.length;
    else if (body !== "") segments.push(" ");
  }
  const snapshot = entry.workMode ?? entry.skill;
  if (snapshot) {
    const name = snapshot.name;
    const metadata = skills?.find(
      (skill) => !skill.shadowedBy && skill.name.toLowerCase() === name.toLowerCase(),
    );
    const data = entry.workMode ? workModeLabel(name) : skillLabel(name, metadata);
    if (entry.skill) at = skillCommandLength(body, name);
    segments.push(
      <InputLabel
        key="input-label"
        data={data}
        button={
          snapshot.body === ""
            ? undefined
            : {
                expanded: modeOpen,
                onClick: () => {
                  setModeOpen((open) => !open);
                },
              }
        }
      />,
    );
    if (body.length > at && !/^\s/.test(body.slice(at))) segments.push(" ");
  }
  refs.forEach((ref, index) => {
    if (ref.start < at) return;
    if (ref.start > at) segments.push(body.slice(at, ref.start));
    const file = byPath.get(ref.path);
    segments.push(
      <span
        key={`ref-${index}`}
        className="ref"
        {...(file !== undefined ? { title: fileRefTitle(file) } : {})}
      >
        {body.slice(ref.start, ref.end)}
      </span>,
    );
    at = ref.end;
  });
  if (at < body.length) segments.push(body.slice(at));

  const reasonText = (reason: unknown): string =>
    reason instanceof Error ? reason.message : String(reason);
  const startEdit = () => {
    if (!isLiveSession(session)) return;
    setError(undefined);
    setPending(true);
    void Promise.all([
      session.rewindTargets(),
      loadStoredImageAttachments(entry.attachments ?? [], images, session),
    ])
      .then(([targets, stored]) => {
        setTarget(targets.find((item) => item.seq === entry.seq));
        setDraft(body);
        setMode("both");
        replaceEditAttachments(stored.loaded);
        if (stored.errors.length > 0) {
          setError(`读取原图失败：${stored.errors.join("；")}`);
        }
        setEditing(true);
      })
      .catch((reason: unknown) => {
        setError(`读取回退信息失败：${reasonText(reason)}`);
      })
      .finally(() => {
        setPending(false);
      });
  };
  const sendResubmit = (
    content: string,
    rewindMode: "both" | "conversation",
    attachmentsOverride?: SubmitAttachment[],
  ) => {
    if (!onResubmit) return;
    setError(undefined);
    setPending(true);
    const submitAttachments =
      attachmentsOverride ?? (editing ? toSubmitAttachments(editAttachmentsRef.current) : []);
    const hasQuotes = Boolean(entry.quotes && entry.quotes.length > 0);
    const call =
      submitAttachments.length > 0
        ? onResubmit(
            entry.seq,
            content,
            rewindMode,
            userWorkMode(entry.workMode),
            hasQuotes ? entry.quotes : undefined,
            submitAttachments,
          )
        : hasQuotes
          ? onResubmit(entry.seq, content, rewindMode, userWorkMode(entry.workMode), entry.quotes)
          : onResubmit(entry.seq, content, rewindMode, userWorkMode(entry.workMode));
    void call.catch((reason: unknown) => {
      // 回退/发送失败：编辑内容保留（编辑框仍打开时错误显示在框内）
      setError(`重发失败：${reasonText(reason)}`);
      setPending(false);
    });
  };
  const resendDirectly = () => {
    const existing = entry.attachments ?? [];
    if (existing.length === 0) {
      sendResubmit(body, "both");
      return;
    }
    setError(undefined);
    setPending(true);
    void loadStoredImageAttachments(existing, images, session).then(
      (stored) => {
        if (stored.errors.length > 0) {
          setError(`读取原图失败：${stored.errors.join("；")}`);
          setPending(false);
          return;
        }
        sendResubmit(
          body,
          "both",
          stored.loaded.map((file) => ({
            data: file.data,
            mimeType: file.mimeType ?? "application/octet-stream",
            label: file.name,
            ...(file.source ? { source: file.source } : {}),
          })),
        );
      },
      (reason: unknown) => {
        setError(`读取原图失败：${reasonText(reason)}`);
        setPending(false);
      },
    );
  };
  const onEditPaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const parsed = readClipboardAttachments(event.clipboardData, {
      nextPasteNumber: () => editPasteNumber.current++,
    });
    if (!parsed.handled) return;
    event.preventDefault();
    if (Array.isArray(parsed.files)) {
      addEditAttachments(parsed.files);
    } else {
      void parsed.files.then(addEditAttachments, (reason: unknown) => {
        setError(reasonText(reason));
      });
    }
  };
  const onEditDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragOver(false);
    const dropped = readDroppedAttachments(event.dataTransfer);
    if (dropped === null) return;
    void dropped.then(addEditAttachments, (reason: unknown) => {
      setError(reasonText(reason));
    });
  };
  const openEditPicker = () => {
    if (pickImages !== undefined) {
      void pickImages().then(
        (picked) => {
          if (picked.length > 0) addEditAttachments(picked.map((image) => ({ ...image })));
        },
        (reason: unknown) => {
          setError(reasonText(reason));
        },
      );
      return;
    }
    editFileInputRef.current?.click();
  };
  // ADR-0076：Runtime 写入的模式消息（目标核对、继续目标、批准计划）不能重发
  const sessionOpening = useContext(SessionOpeningContext);
  const resubmittable =
    !chat &&
    onResubmit !== undefined &&
    !isRuntimeWorkMode(entry.workMode) &&
    !isImportedTurn(entry.turnId);
  const busyTitle = busy ? "请先等待或按 Esc 中断" : undefined;
  const restorable = target?.files.filter((file) => file.action !== "untracked") ?? [];
  const editInfoParts: string[] = [];
  if (repliesAfter > 0) editInfoParts.push(`将撤回 ${repliesAfter} 轮回复`);
  if (restorable.length > 0) {
    editInfoParts.push(
      `将还原 ${restorable.length} 个文件：${restorable
        .map((file) => displayPath(file.path, cwd))
        .join("、")}`,
    );
  }
  const editInfoLead = editInfoParts.join("，");
  const editInfoTail =
    (target?.untrackedCalls ?? 0) > 0
      ? `${untrackedCallsText(target?.untrackedCalls ?? 0, target?.untrackedByKind)}的改动不还原`
      : "";
  const editInfo = [editInfoLead, editInfoTail].filter(Boolean).join("；");
  const channelPlatform = entry.channel?.platform;
  const channelIcon =
    channelPlatform !== undefined ? chatPlatformIcon(channelPlatform, true) : undefined;
  const channelLabel =
    channelPlatform !== undefined ? CHAT_PLATFORMS[channelPlatform]?.name : undefined;
  return (
    <article
      className={`u${editing ? " editing" : ""}${searchHit ? " search-hit" : ""}${quoteFlash && quoteFlashMode === "message" ? " quote-flash" : ""}`}
      data-session-seq={entry.seq}
      data-quote-flash={quoteFlash ? (quoteFlashMode ?? "message") : undefined}
      aria-label="用户消息"
    >
      {scheduleSource !== undefined && (
        <span className="sched-src">
          由定时任务 <span className="k">{scheduleSource.name}</span> 发送
          {scheduleSource.trigger === "catchup"
            ? " · 补跑"
            : scheduleSource.trigger === "manual"
              ? " · 手动"
              : ""}
        </span>
      )}
      <div className="u-body" tabIndex={phoneChat ? 0 : undefined}>
        {editing ? (
          <div
            className={`u-edit${dragOver ? " drop" : ""}`}
            onDragOver={(event) => {
              if (event.dataTransfer.types.includes("Files")) {
                event.preventDefault();
                setDragOver(true);
              }
            }}
            onDragLeave={(event) => {
              if (
                !(event.relatedTarget instanceof Node) ||
                !event.currentTarget.contains(event.relatedTarget)
              ) {
                setDragOver(false);
              }
            }}
            onDrop={onEditDrop}
          >
            {editAttachments.length > 0 && (
              <ImageViewerBoundary>
                <DraftAttachments attachments={editAttachments} onRemove={removeEditAttachment} />
              </ImageViewerBoundary>
            )}
            <textarea
              ref={editTextareaRef}
              aria-label="编辑消息"
              value={draft}
              rows={4}
              onChange={(event) => {
                setDraft(event.target.value);
              }}
              onPaste={onEditPaste}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !pending) {
                  event.preventDefault();
                  closeEdit();
                }
              }}
            />
            {editInfo !== "" ? <p className="u-edit-info">{editInfo}</p> : null}
            {restorable.length > 0 ? (
              <div className="u-edit-mode" role="radiogroup" aria-label="回退方式">
                <label>
                  <input
                    type="radio"
                    name={`rewind-${entry.seq}`}
                    checked={mode === "both"}
                    onChange={() => {
                      setMode("both");
                    }}
                  />
                  对话和文件
                </label>
                <label>
                  <input
                    type="radio"
                    name={`rewind-${entry.seq}`}
                    checked={mode === "conversation"}
                    onChange={() => {
                      setMode("conversation");
                    }}
                  />
                  仅对话
                </label>
              </div>
            ) : null}
            {error !== undefined ? (
              <p className="conversation-error" role="alert">
                {error}
              </p>
            ) : null}
            <div className="u-edit-actions">
              <IconButton
                className="u-edit-attach"
                disabled={pending}
                aria-label="添加文件"
                onClick={openEditPicker}
              >
                <Icon name="attachment" size={ICON_MD} />
              </IconButton>
              {pickImages === undefined && (
                <input
                  ref={editFileInputRef}
                  type="file"
                  multiple
                  hidden
                  aria-label="选择文件"
                  onChange={(event) => {
                    const files = Array.from(event.target.files ?? []);
                    event.target.value = "";
                    if (files.length === 0) return;
                    void readFileListAttachments(files, {
                      inferImageMime: true,
                      source: "upload",
                    }).then(addEditAttachments, (reason: unknown) => {
                      setError(reasonText(reason));
                    });
                  }}
                />
              )}
              <Button
                variant="primary"
                disabled={
                  pending ||
                  (draft.trim() === "" &&
                    editAttachments.length === 0 &&
                    (entry.quotes?.length ?? 0) === 0)
                }
                onClick={() => {
                  sendResubmit(draft, mode);
                }}
              >
                {pending ? "发送中…" : "发送"}
              </Button>
              <Button disabled={pending} onClick={closeEdit}>
                取消
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div className="u-row">
              {channelIcon !== undefined && channelLabel !== undefined && (
                <BrandIcon
                  icon={channelIcon}
                  size="sm"
                  className="u-channel"
                  label={channelLabel}
                />
              )}
              <div className="u-bubble" ref={bubble}>
                {scheduleSource?.preface !== undefined && (
                  <span className="sched-pre">{scheduleSource.preface}</span>
                )}
                <UserImages
                  attachments={entry.attachments ?? []}
                  images={images}
                  session={session}
                  visible={visible}
                />
                {(entry.files ?? []).map((file) => (
                  <button
                    type="button"
                    className="fcard"
                    key={file.file}
                    title={fileSaveErrors[file.file]}
                    onClick={() => {
                      // 本地消息的文件还没写进会话，点了没有可打开的副本
                      if (file.sha256.startsWith("local:")) return;
                      if (fileLinks) {
                        const escaped = file.file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                        const reference = entry.content
                          .filter((block) => block.type === "text")
                          .map((block) => block.text)
                          .join("\n");
                        const raw = new RegExp(`path="([^"]*[\\\\/]${escaped})"`).exec(
                          reference,
                        )?.[1];
                        if (raw) {
                          const path = raw
                            .replace(/&quot;/g, '"')
                            .replace(/&lt;/g, "<")
                            .replace(/&gt;/g, ">")
                            .replace(/&amp;/g, "&");
                          const action =
                            file.text && fileLinks.viewSource
                              ? fileLinks.viewSource(path)
                              : fileLinks.reveal(path);
                          void action.catch((reason: unknown) => {
                            setError(String(reason));
                          });
                          return;
                        }
                      }
                      if (saveFile !== undefined) {
                        setFileSaveErrors((prev) =>
                          prev[file.file] === undefined
                            ? prev
                            : { ...prev, [file.file]: undefined },
                        );
                        void (async () => {
                          try {
                            const result = await session.readAttachment(file.file);
                            await saveFile({
                              filename: file.label,
                              mimeType: result.mimeType,
                              bytes: result.data,
                            });
                          } catch (reason: unknown) {
                            const msg = reason instanceof Error ? reason.message : String(reason);
                            setFileSaveErrors((prev) => ({ ...prev, [file.file]: msg }));
                          }
                        })();
                        return;
                      }
                      void session.readAttachment(file.file).then(
                        (result) => {
                          const url = URL.createObjectURL(
                            new Blob([result.data as BlobPart], { type: result.mimeType }),
                          );
                          const link = document.createElement("a");
                          link.href = url;
                          link.download = file.label;
                          link.click();
                          setTimeout(() => {
                            URL.revokeObjectURL(url);
                          }, 1000);
                        },
                        (reason: unknown) => {
                          setError(String(reason));
                        },
                      );
                    }}
                  >
                    <span className="ficon" aria-hidden="true">
                      {fileIconText(file.label)}
                    </span>
                    <span className="fname">{file.label}</span>
                    <span className="fsize">{formatBytes(file.bytes)}</span>
                  </button>
                ))}
                {entry.pageComments !== undefined && (
                  <div className="u-page-comments">
                    <span className="page-comment-chip">
                      <Icon name="chat_1" size={ICON_SM} />
                      <span className="page-comment-chip-text">
                        {pageCommentsLabel(entry.pageComments)}
                      </span>
                    </span>
                  </div>
                )}
                {entry.openArtifactWake !== undefined && (
                  <div className="u-page-comments">
                    <span className="page-comment-chip">
                      <Icon name="chat_1" size={ICON_SM} />
                      <span className="page-comment-chip-text">
                        {(() => {
                          const wake = entry.openArtifactWake;
                          const where = wake.threads?.find((t) => t.where)?.where;
                          const base = wake.title || wake.artifactId;
                          return where ? `${base} › ${where}` : base;
                        })()}
                      </span>
                    </span>
                  </div>
                )}
                {entry.quotes !== undefined && entry.quotes.length > 0 && (
                  <div className="u-quotes">
                    {entry.quotes.map((quote, index) => {
                      const jumpable =
                        quote.seq !== undefined &&
                        availableSeqs !== undefined &&
                        availableSeqs.has(quote.seq) &&
                        onJumpQuote !== undefined;
                      return (
                        <button
                          key={`${quote.seq ?? ""}:${index}:${quote.text}`}
                          type="button"
                          className="u-quote"
                          data-jumpable={jumpable ? "true" : undefined}
                          title={quote.text}
                          onClick={() => {
                            if (jumpable) onJumpQuote(quote);
                          }}
                        >
                          <span className="u-quote-text">{quote.text}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
                {(body !== "" || entry.delegate !== undefined || snapshot !== undefined) && (
                  <div
                    className="u-text"
                    data-quote-source-seq={
                      quotable ? (entry.seq > 0 ? String(entry.seq) : "") : undefined
                    }
                  >
                    {segments}
                  </div>
                )}
                {snapshot && modeOpen && <pre className="mode-body">{snapshot.body}</pre>}
              </div>
            </div>
            <div className="u-actions">
              <button
                type="button"
                className="u-act u-act-icon"
                aria-label={copied ? "已复制" : "复制"}
                title={copied ? "已复制" : "复制"}
                onClick={() => {
                  void copy(body);
                }}
              >
                <Icon name={copied ? "check" : "copy_2"} size={ICON_SM} />
              </button>
              {waiting && !waiting.channel && chat?.withdraw && (
                <button
                  type="button"
                  className="u-act u-act-icon"
                  aria-label="撤回"
                  title="撤回"
                  disabled={cancel.busy}
                  onClick={() => void cancel.reply(waiting)}
                >
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M9 4 3 10l6 6M3 10h11a6 6 0 0 1 6 6v3" />
                  </svg>
                </button>
              )}
              {cancel.error && <span role="alert">{cancel.error}</span>}
              {resubmittable && (
                <button
                  type="button"
                  className="u-act u-act-icon"
                  disabled={busy || pending}
                  aria-disabled={sessionOpening || undefined}
                  aria-label="编辑并重发"
                  title={busyTitle ?? "编辑并重发"}
                  onClick={sessionOpening ? undefined : startEdit}
                >
                  <Icon name="edit_2" size={ICON_SM} />
                </button>
              )}
              {resubmittable && (
                <button
                  type="button"
                  className="u-act u-act-icon"
                  disabled={busy || pending}
                  aria-disabled={sessionOpening || undefined}
                  aria-label="重发"
                  title={busyTitle ?? "重发"}
                  onClick={sessionOpening ? undefined : resendDirectly}
                >
                  <Icon name="refresh_2" size={ICON_SM} />
                </button>
              )}
              {onFork && (
                <button
                  type="button"
                  className="u-act u-act-icon"
                  disabled={pending}
                  aria-disabled={sessionOpening || undefined}
                  aria-label="分叉"
                  title="分叉"
                  onClick={() => {
                    setError(undefined);
                    if (!sessionOpening) setConfirmFork(true);
                  }}
                >
                  <Icon name="git_branch" size={ICON_SM} />
                </button>
              )}
            </div>
            {confirmFork && onFork ? (
              <div className="u-fork" role="group" aria-label="确认分叉">
                {!forkLatestOnly && (
                  <p>
                    将以这条消息之前的对话新建会话，可在新会话里重新提问。原会话不变；工作区文件保持当前状态，不会回退。
                  </p>
                )}
                <div className="u-edit-actions">
                  <Button
                    variant="primary"
                    disabled={pending}
                    onClick={() => {
                      setPending(true);
                      void onFork(entry.seq)
                        .then(() => {
                          setConfirmFork(false);
                        })
                        .catch((reason: unknown) => {
                          setError(`分叉失败：${reasonText(reason)}`);
                        })
                        .finally(() => {
                          setPending(false);
                        });
                    }}
                  >
                    {pending ? "分叉中…" : "分叉"}
                  </Button>
                  <Button
                    disabled={pending}
                    onClick={() => {
                      setConfirmFork(false);
                    }}
                  >
                    取消
                  </Button>
                </div>
              </div>
            ) : null}
            {error !== undefined ? (
              <p className="conversation-error" role="alert">
                {error}
              </p>
            ) : null}
          </>
        )}
      </div>
      {entry.descriptions?.map((description, index) =>
        description.text ? (
          <details key={index}>
            <summary>
              <Icon name="right_small" size={ICON_SM} className="fold-arrow" />
              图片说明<span className="muted-value">{description.model}</span>
            </summary>
            <pre>{description.text}</pre>
          </details>
        ) : null,
      )}
    </article>
  );
}

// ── 工具行 ──

export function toolArgument(
  entry: ToolEntry,
  cwd: string,
  sessionTitles?: ReadonlyMap<string, string>,
): string {
  return toolArgumentValue(entry, cwd, sessionToolArgument(entry, sessionTitles)).text;
}

function sessionToolArgument(
  entry: ToolEntry,
  titles?: ReadonlyMap<string, string>,
): string | undefined {
  const name = effectiveToolName(entry);
  if (!name.startsWith("session_") && name !== "model_list") return undefined;
  const input = inputOf(entry);
  const argument = sessionToolSummary(name, input, titles);
  if (argument === undefined) return undefined;
  // 权限提示出现时工具入参可能还没有到达，显示权限主体的标题。
  const subject =
    input === undefined ? entry.subjects.find((item) => item.kind === "session") : undefined;
  return subject === undefined
    ? argument
    : sessionSubjectLabel(subject.target, subject.detail, titles);
}

/** 参数位原文；path 为真时行头按「文件名 + 淡色目录」拆开显示，mono 仅用于代码/路径/命令等机器值。 */
function toolArgumentValue(
  entry: ToolEntry,
  cwd: string,
  sessionArgument?: string,
): { text: string; path: boolean; mono: boolean } {
  const plain = (value: string, mono = false) => ({ text: value, path: false, mono });
  const externalPath = entry.externalPaths?.[0];
  if (externalPath !== undefined)
    return { text: displayPath(externalPath, cwd), path: true, mono: true };
  if (entry.externalKind !== undefined) {
    return plain(externalToolTarget(entry.externalKind, entry.input), true);
  }
  const input = inputOf(entry);
  const name = effectiveToolName(entry);
  const ensembleArg = ensembleToolSummary(name, input);
  if (ensembleArg !== undefined) return plain(ensembleArg, false);
  if (sessionArgument !== undefined) return plain(sessionArgument);
  switch (name) {
    case "note_write":
      return plain(noteWriteSummary(entry)?.text ?? "", false);
    case "skill":
      return plain(input === undefined ? "" : text(input.name), true);
    case "render_html":
      return plain(input === undefined ? "" : text(input.title) || text(input.page), false);
    case "task":
      return plain(input === undefined ? "" : text(input.task), false);
    case "read":
    case "edit":
    case "write":
      return {
        text: input === undefined ? "" : displayPath(text(input.path), cwd),
        path: true,
        mono: true,
      };
    case "switch_worktree": {
      const output = entry.result?.output as { current?: unknown } | undefined;
      const target = text(output?.current) || text(input?.path);
      return plain(
        `· ${
          target
            .replace(/[\\/]+$/, "")
            .split(/[\\/]/)
            .at(-1) ?? ""
        }`,
        true,
      );
    }
    case "grep": {
      const path = input === undefined ? "" : text(input.path);
      return plain(
        `"${input === undefined ? "" : text(input.pattern)}"${path === "" ? "" : ` · ${displayPath(path, cwd)}`}`,
        true,
      );
    }
    case "glob": {
      const path = input === undefined ? "" : text(input.path);
      return plain(
        `${input === undefined ? "" : text(input.pattern)}${path === "" ? "" : ` · ${displayPath(path, cwd)}`}`,
        true,
      );
    }
    case "shell":
      return plain(input === undefined ? "" : text(input.command).replace(/\s+/g, " "), true);
    case "execute":
      // ADR-0137 §7：行头取代码首个非空行，展开看全文
      return plain(
        input === undefined
          ? ""
          : (text(input.code)
              .split(/\r?\n/)
              .map((line) => line.trim())
              .find((line) => line !== "") ?? ""),
        true,
      );
    case "web_fetch":
      return plain(input === undefined ? "" : text(input.url), true);
    case "web_search":
      return plain(input === undefined ? "" : text(input.query), false);
    case "apply_subagent_changes": {
      // ADR-0075 §7：行头「并回子代理改动 · N 个文件」，冲突时「有冲突 · N 个文件」
      const output = entry.result?.output as { files?: unknown; conflicts?: unknown } | undefined;
      if (output === undefined) return plain("", false);
      const conflicts = Array.isArray(output.conflicts) ? output.conflicts.length : 0;
      const files = Array.isArray(output.files) ? output.files.length : 0;
      return plain(conflicts > 0 ? `有冲突 · ${conflicts} 个文件` : `${files} 个文件`, false);
    }
    case "mcp_search": {
      const q = input === undefined ? "" : text(input.query);
      const srv = input === undefined ? "" : text(input.server);
      return plain(srv !== "" ? `${q} · ${srv}` : q, false);
    }
    default:
      // MCP 工具的名称列已是 server/tool；参数位展示主要输入（第一个非空
      // 字符串入参，如搜索 query、抓取 url），拿不到就留空，不再显示一遍名字。
      if (name.startsWith("mcp__computer__")) {
        const action = name.slice("mcp__computer__".length);
        const subject = entry.subjects.find((subject) => subject.kind === "app");
        const target = subject?.app?.name ?? subject?.target;
        return plain(target === undefined ? action : `${action} · ${target}`, false);
      }
      if (name.startsWith("mcp__user_browser__")) {
        const action = name.slice("mcp__user_browser__".length);
        const subject = entry.subjects.find((item) => item.kind === "site");
        const target = subject?.target;
        return plain(
          target !== undefined && target !== "" ? `${action} · ${target}` : action,
          false,
        );
      }
      if (mcpToolLabel(name, entry.subjects) !== undefined) {
        if (input === undefined) return plain("", false);
        return plain(
          Object.values(input).find(
            (value): value is string => typeof value === "string" && value !== "",
          ) ?? "",
          false,
        );
      }
      return plain(
        entry.subjects[0]?.target ?? "",
        entry.subjects[0]?.kind === "read" ||
          entry.subjects[0]?.kind === "edit" ||
          entry.subjects[0]?.kind === "shell" ||
          entry.subjects[0]?.kind === "network",
      );
  }
}

/** 读取工具的展示范围：ok 时用结果里的实际区间，否则用请求 offset/limit。 */
export function toolRange(entry: ToolEntry): string | undefined {
  if (entry.name !== "read") return undefined;
  const output = entry.result?.output;
  if (output !== null && typeof output === "object") {
    const value = output as { offset?: unknown; returnedLines?: unknown };
    const offset = Number(value.offset);
    const lines = Number(value.returnedLines);
    if (Number.isFinite(offset) && Number.isFinite(lines) && lines > 0) {
      return `${offset}–${offset + lines - 1}`;
    }
    return undefined;
  }
  const input = inputOf(entry);
  if (input === undefined) return undefined;
  const offset = typeof input.offset === "number" ? input.offset : 1;
  const limit = typeof input.limit === "number" ? input.limit : undefined;
  return limit !== undefined && limit > 0 ? `${offset}–${offset + limit - 1}` : undefined;
}

/** 超过 10 秒才展示的人读时长："12 秒" / "1 分 45 秒"；更短的不显示。 */
export function formatDuration(ms: number): string | undefined {
  if (!Number.isFinite(ms) || ms < 10_000) return undefined;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes} 分` : `${minutes} 分 ${rest} 秒`;
}

export function toolResultText(entry: ToolEntry): { text: string; error?: boolean } {
  switch (entry.status) {
    case "running":
      return { text: "运行中…" };
    case "awaiting_permission":
      return { text: "等待确认" };
    case "cancelled":
      return { text: "已取消" };
    case "interrupted":
      return { text: "已中断" };
    case "denied":
      return { text: "已拒绝" };
    case "error":
      return { text: "失败", error: true };
    case "ok":
      break;
  }
  const output = entry.result?.output;
  const value =
    output !== null && typeof output === "object" ? (output as Record<string, unknown>) : undefined;
  let base = "完成";
  switch (effectiveToolName(entry)) {
    case "skill":
      base = "已加载";
      break;
    case "read":
      base = typeof value?.returnedLines === "number" ? `${value.returnedLines} 行` : "";
      break;
    case "grep":
      base = `${Array.isArray(value?.matches) ? value.matches.length : 0} 处${entry.result?.truncated === true ? "+" : ""}`;
      break;
    case "glob":
      base = `${Array.isArray(value?.entries) ? value.entries.length : 0} 个文件`;
      break;
    case "edit":
      base = `${typeof value?.replaced === "number" ? value.replaced : 0} 处`;
      break;
    case "write":
      base = `${typeof value?.lines === "number" ? value.lines : 0} 行`;
      break;
    case "apply_patch":
      base = `${Array.isArray(value?.files) ? value.files.length : 0} 个文件`;
      break;
    case "shell":
      if (value?.timedOut === true) base = "超时";
      else if (typeof value?.exitCode === "number" && value.exitCode !== 0)
        base = `退出码 ${value.exitCode}`;
      break;
    case "mcp_search":
      if (Array.isArray(value?.matches)) base = `${value.matches.length} 个工具`;
      break;
    case "ensemble_read":
      if (Array.isArray(value?.posts)) base = `${value.posts.length} 条`;
      break;
    default:
      break;
  }
  const duration =
    entry.result?.durationMs === undefined ? undefined : formatDuration(entry.result.durationMs);
  return { text: duration === undefined ? base : `${base} · ${duration}` };
}

/** 超时行尾摘要：优先用 output.timeoutMs 换算秒数，不解析中文文案；缺失时回退通用文案。 */
function timeoutSummary(entry: ToolEntry): string {
  const output = entry.result?.output;
  const ms =
    output !== null &&
    typeof output === "object" &&
    "timeoutMs" in output &&
    typeof (output as { timeoutMs?: unknown }).timeoutMs === "number"
      ? (output as { timeoutMs: number }).timeoutMs
      : undefined;
  if (ms !== undefined && Number.isFinite(ms) && ms > 0) {
    return `超时（${Math.round(ms / 1000)} 秒）`;
  }
  return "超时";
}

/** 超时展开区：取 modelContent 中实际输出的最后 40 行，不重复摘要那一句。 */
function timeoutBody(modelContent: string): string {
  const index = modelContent.indexOf("\n");
  const body = index === -1 ? "" : modelContent.slice(index + 1);
  return body.split("\n").slice(-40).join("\n");
}

/** 简述只取 Core 的第一句；扩展名与小数中的 "." 不算句末。 */
function toolErrorSummary(entry: ToolEntry, cwd: string): string {
  const error = entry.result?.error;
  if (error?.code === "goal_unverified") {
    return "核对未通过";
  }
  if (error?.code === "timeout") return timeoutSummary(entry);
  const message = error?.message.trim() ?? "";
  const end = /[。！？!?]|\.(?=\s|$)|\r?\n/u.exec(message);
  const first = end === null ? message : message.slice(0, end.index + end[0].trim().length);
  if (cwd === "") return first;
  // 只匹配工作区前缀，保留路径中的空格及后续原文；是否确实属于 cwd 由 displayPath 判定。
  const prefix = cwd
    .replaceAll("\\", "/")
    .replace(/\/+$/, "")
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replaceAll("/", "[\\\\/]");
  return first.replace(
    new RegExp(`${prefix}[\\\\/][^\\s"'\\x60<>，。！？；：（）]*`, "gi"),
    (path) => displayPath(path, cwd),
  );
}

/** 被拒绝的工具：一行红字，feedback 放 title。 */
export function deniedLine(
  entry: ToolEntry,
  cwd: string,
  sessionTitles?: ReadonlyMap<string, string>,
): string {
  return deniedToolLine(entry, cwd, sessionToolArgument(entry, sessionTitles));
}

function deniedToolLine(entry: ToolEntry, cwd: string, sessionArgument?: string): string {
  const input = inputOf(entry);
  const name = effectiveToolName(entry);
  const target = (value: unknown): string =>
    displayPath(
      typeof value === "string" && value !== "" ? value : (entry.subjects[0]?.target ?? ""),
      cwd,
    );
  switch (name) {
    case "shell":
      return `✕ 已拒绝执行 ${text(input?.command)}`;
    case "edit":
    case "write":
    case "apply_patch":
      return `✕ 已拒绝修改 ${target(input?.path)}`;
    case "read":
      return `✕ 已拒绝读取 ${target(input?.path)}`;
    case "web_fetch":
      return `✕ 已拒绝访问 ${text(input?.url)}`;
    default:
      return `✕ 已拒绝${toolMeta(name, entry.subjects).label} ${toolArgumentValue(entry, cwd, sessionArgument).text}`.trim();
  }
}

interface FileDiff {
  /** 稳定 key：展示路径（含改名目标） */
  label: string;
  path: string;
  movedTo?: string;
  diff?: string;
}

/** Mirrors the TUI's output.files/output.diff and historical write result shapes. */
function fileDiffs(entry: ToolEntry, cwd: string): FileDiff[] {
  if (
    entry.result?.status !== "ok" ||
    !entry.result.output ||
    typeof entry.result.output !== "object"
  )
    return [];
  const output = entry.result.output;
  if ("files" in output && Array.isArray(output.files)) {
    return output.files.flatMap((value: unknown) => {
      if (
        !value ||
        typeof value !== "object" ||
        !("path" in value) ||
        typeof value.path !== "string"
      )
        return [];
      const path = displayPath(value.path, cwd);
      const movedTo =
        "movedTo" in value && typeof value.movedTo === "string"
          ? displayPath(value.movedTo, cwd)
          : undefined;
      return [
        {
          label: movedTo === undefined ? path : `${path} → ${movedTo}`,
          path,
          ...(movedTo === undefined ? {} : { movedTo }),
          ...("diff" in value && typeof value.diff === "string" && value.diff
            ? { diff: value.diff }
            : {}),
        },
      ];
    });
  }
  const label =
    "path" in output && typeof output.path === "string"
      ? displayPath(output.path, cwd)
      : (entry.name ?? "文件");
  if ("diff" in output && typeof output.diff === "string" && output.diff)
    return [{ label, path: label, diff: output.diff }];
  const content =
    entry.input && typeof entry.input === "object" && "content" in entry.input
      ? entry.input.content
      : undefined;
  if ("created" in output && output.created === true && typeof content === "string" && content) {
    return [
      {
        label,
        path: label,
        diff: content
          .replace(/\r\n?/g, "\n")
          .replace(/\n$/, "")
          .split("\n")
          .map((line) => `+${line}`)
          .join("\n"),
      },
    ];
  }
  return [];
}

export function diffCounts(diff: string): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const row of diffRows(diff)) {
    if (row.kind === "add") add += 1;
    else if (row.kind === "delete") del += 1;
  }
  return { add, del };
}

/** 展开的 diff 正文；折叠行的「展开」与这里的正文共用同一份按行渲染。 */
/**
 * 差异行。wrap：长行自动换行，续行缩进到代码起点（行号和 +/− 不重复）；
 * 不传时整行不折、横向滚动（对话里的改动卡片）。
 */
export function DiffBody({
  diff,
  wrap = false,
  path,
}: {
  diff: string;
  wrap?: boolean;
  path?: string | undefined;
}) {
  const ref = useCodeHighlight<HTMLDivElement>(path, diff, "diff");
  return (
    <div ref={ref} className={`diff-body${wrap ? " diff-wrap" : ""}`} aria-label="文件差异">
      {diffRows(diff).map((row, index) =>
        row.kind === "sep" ? (
          <div key={index} className="diff-row diff-sep" aria-hidden="true">
            ⋯
          </div>
        ) : (
          <div key={index} className={`diff-row diff-row-${row.kind}`}>
            <span className="diff-num" aria-hidden="true">
              {row.num ?? ""}
            </span>
            <span className="diff-mark" aria-hidden="true">
              {row.mark}
            </span>
            <code data-code-line={index}>{row.code === "" ? " " : row.code}</code>
          </div>
        ),
      )}
    </div>
  );
}

/** 参数位：路径类参数拆成「文件名 + 淡色目录」，其余整段放在 name。 */
export interface ArgParts {
  name: string;
  dir: string;
  title: string;
}

export function pathParts(path: string, suffix = ""): ArgParts {
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const name = slash < 0 ? path : path.slice(slash + 1);
  if (slash < 0 || name === "") {
    return { name: `${path}${suffix}`, dir: "", title: `${path}${suffix}` };
  }
  return { name: `${name}${suffix}`, dir: path.slice(0, slash), title: `${path}${suffix}` };
}

/**
 * 工具行头：接收参数、执行中、完成三个阶段共用同一结构
 * （箭头 · 图标 · 名称 · 参数位 · 可选附加 · 行尾状态），只有行尾在变。
 * 接收参数阶段箭头占位但不可点。
 */
export function ToolLine({
  open,
  disabled,
  label,
  arg,
  argClassName,
  extras,
  profile,
  status,
  shimmer = false,
  onToggle,
}: {
  open: boolean;
  disabled: boolean;
  label: string;
  arg: ArgParts;
  argClassName?: string | undefined;
  extras?: ReactNode;
  profile?: string | undefined;
  status: ReactNode;
  shimmer?: boolean | undefined;
  onToggle: () => void;
}) {
  return (
    <summary
      className="tool-line"
      aria-label="工具详细信息"
      aria-expanded={open}
      aria-disabled={disabled || undefined}
      onClick={(event) => {
        event.preventDefault();
        if (!disabled) onToggle();
      }}
    >
      <Icon name="right_small" size={ICON_SM} className={`fold-arrow${open ? " down" : ""}`} />
      <span className="tool-name">
        {label}
        {shimmer && <ShimmerOverlay text={label} />}
      </span>
      {profile !== undefined && <span className="subagent-badge">{profile}</span>}
      <span
        className={`tool-arg${argClassName ? ` ${argClassName}` : ""}`}
        title={arg.title || undefined}
      >
        {arg.name}
        {arg.dir !== "" && (
          <>
            {arg.name !== "" ? " " : null}
            <span className="tool-dir">{arg.dir}</span>
          </>
        )}
        {shimmer && (arg.name !== "" || arg.dir !== "") && (
          <ShimmerOverlay>
            {arg.name !== "" && <span data-shim-text={arg.name} />}
            {arg.dir !== "" && (
              <>
                {arg.name !== "" ? <span data-shim-text=" " /> : null}
                <span className="tool-dir" data-shim-text={arg.dir} />
              </>
            )}
          </ShimmerOverlay>
        )}
      </span>
      {extras}
      {status}
    </summary>
  );
}

export function DiffCounts({ diff }: { diff: string | undefined }) {
  const counts = diff === undefined ? undefined : diffCounts(diff);
  return (
    <span className="tool-res tool-counts">
      {counts !== undefined && <span className="diff-add">+{counts.add}</span>}
      {counts !== undefined && counts.del > 0 && <span className="diff-del">−{counts.del}</span>}
    </span>
  );
}

/** 行中淡色预览：liveOutput 的最后一行非空内容（超长由 CSS 截断）。 */
function lastOutputLine(liveOutput: string): string {
  const lines = liveOutput.replace(/\r\n?/g, "\n").split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = (lines[index] ?? "").trimEnd();
    if (line.trim() !== "") return line;
  }
  return "";
}

/**
 * 运行中秒数：前端首次看到这条工具 running 时开始计时，只改前端展示，不动协议。
 * 组件实例随 `entry.key` 稳定，用户的展开选择不会被 status 变化重置。
 */
function useRunningSeconds(running: boolean): number | undefined {
  const startedAt = useRef<number | null>(null);
  if (running && startedAt.current === null) startedAt.current = Date.now();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [running]);
  if (!running || startedAt.current === null) return undefined;
  return Math.max(0, Math.floor((now - startedAt.current) / 1000));
}

/** schedule 主体的多行 detail 超过这么多行就折叠，按钮展开看全（ADR-0064） */
const SUBJECT_DETAIL_FOLD_LINES = 10;

/**
 * 多行纯文本：保留换行。超过折叠行数时默认只给前几行，展开后是全文。
 * 桌面确认卡片、手机端同一张卡片、工具行展开后的 schedule detail、运行代码与会话消息全文共用。
 */
function FoldedPlainText({ text, mono = false }: { text: string; mono?: boolean }) {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const foldable = lines.length > SUBJECT_DETAIL_FOLD_LINES;
  const [open, setOpen] = useState(false);
  const shown =
    foldable && !open ? lines.slice(0, SUBJECT_DETAIL_FOLD_LINES).join("\n") : normalized;
  return (
    <div className={`subject-detail${mono ? " mono" : ""}`}>
      <pre>{shown}</pre>
      {foldable ? (
        <button
          type="button"
          className="subject-detail-toggle"
          aria-expanded={open}
          onClick={() => {
            setOpen((current) => !current);
          }}
        >
          {open ? "收起" : `展开其余 ${lines.length - SUBJECT_DETAIL_FOLD_LINES} 行`}
        </button>
      ) : null}
    </div>
  );
}

/** 运行中的实时输出：粘底跟随，上翻时保留阅读位置。 */
function LiveOutput({ text }: { text: string }) {
  const output = useStickyOutput(text);
  return (
    <pre ref={output} className="conversation-tool-output" aria-label="工具实时输出">
      {text}
    </pre>
  );
}

function ToolCode({ text, path, numbered }: { text: string; path: string; numbered: boolean }) {
  const ref = useCodeHighlight<HTMLPreElement>(path, text, numbered ? "numbered" : "text");
  return (
    <pre ref={ref} className="tool-payload conversation-tool-output">
      {text}
    </pre>
  );
}

function ToolDetails({
  entry,
  cwd,
  images,
  session,
}: {
  entry: ToolEntry;
  cwd: string;
  images?: AttachmentImageSource | undefined;
  session?: Pick<RpcSession, "readAttachment"> | undefined;
}) {
  const [detailsOpen, setDetailsOpen] = usePersistedToggle(`tool-details:${entry.key}`, false);
  const result = entry.result;
  const isTimeout = result?.error?.code === "timeout";
  const input = inputOf(entry);
  const output = result?.output;
  const subagent = subagentRowInfo(entry);
  const value =
    output !== null && typeof output === "object" ? (output as Record<string, unknown>) : undefined;
  const command = typeof input?.command === "string" ? input.command : undefined;
  // ADR-0137 §7：运行代码行展开先给代码（等宽，超过 10 行折叠），再给输出
  const code =
    effectiveToolName(entry) === "execute" && typeof input?.code === "string"
      ? input.code
      : undefined;
  // 新建会话与发送：同一块先给消息全文（取自入参 prompt），再给输出；确认卡片的说明不进工具行
  const message =
    (effectiveToolName(entry) === "session_start" || effectiveToolName(entry) === "session_send") &&
    typeof input?.prompt === "string" &&
    input.prompt !== ""
      ? input.prompt
      : undefined;
  const rawInput = rawInputOf(entry);
  const hasDetails =
    (code === undefined && detailRows(rawInput).length > 0) || detailRows(output).length > 0;
  const goalUnverified = isGoalUnverified(entry);
  const goalFailed = goalUnverified ? goalCheckFailedItems(entry) : [];
  const goalUnavailableReason = goalCheckUnavailableReason(entry);
  const body =
    result?.error !== undefined
      ? isTimeout
        ? timeoutBody(result.modelContent)
        : goalUnverified
          ? result.modelContent || result.error.message
          : result.error.message
      : entry.status === "running"
        ? entry.liveOutput
        : (result?.modelContent ?? "");
  const hasDiff = fileDiffs(entry, cwd).length > 0;
  return (
    <>
      {subagent.reason !== undefined && (
        <div className="tool-info">
          <span>选择理由</span>
          <span>{subagent.reason}</span>
        </div>
      )}
      {goalUnavailableReason !== undefined && (
        <div className="tool-info">
          <span>核对不可用</span>
          <span>{goalUnavailableReason}</span>
        </div>
      )}
      {!hasDiff &&
        (goalUnverified && goalFailed.length > 0 ? (
          <ul className="tool-payload todo-list note-list">
            {goalFailed.map((item, index) => (
              <li key={index}>
                <span className="todo-mark">×</span>
                <span className="todo-text">
                  {item.label}
                  {item.note !== undefined ? `：${item.note}` : ""}
                </span>
              </li>
            ))}
          </ul>
        ) : code !== undefined || message !== undefined ? (
          <div className="tool-payload tool-code-run">
            {code !== undefined ? (
              <FoldedPlainText text={code} mono />
            ) : (
              <FoldedPlainText text={message ?? ""} />
            )}
            {body === "" ? null : entry.status === "running" ? (
              <LiveOutput text={body} />
            ) : (
              <pre className="conversation-tool-output">{body}</pre>
            )}
          </div>
        ) : command !== undefined ? (
          <div className="tool-payload tool-shell">
            <pre className="tool-command">
              <span>$ </span>
              {command}
            </pre>
            {entry.status === "running" ? (
              <LiveOutput text={body} />
            ) : (
              <pre className="conversation-tool-output">{body}</pre>
            )}
          </div>
        ) : body !== "" ? (
          entry.status === "running" ? (
            <LiveOutput text={body} />
          ) : !result?.error &&
            (entry.name === "read" || entry.name === "write") &&
            typeof input?.path === "string" ? (
            <ToolCode
              text={displayResultPaths(body, cwd)}
              path={input.path}
              numbered={entry.name === "read"}
            />
          ) : (
            <pre className="tool-payload conversation-tool-output">
              {result?.error ? body : displayResultPaths(body, cwd)}
            </pre>
          )
        ) : null)}
      <div className="tool-info">
        {command !== undefined && typeof value?.exitCode === "number" && (
          <span>退出码 {value.exitCode}</span>
        )}
        {command !== undefined && typeof input?.cwd === "string" && (
          <span>目录 {displayPath(input.cwd, cwd)}</span>
        )}
        {typeof value?.replaced === "number" && <span>{value.replaced} 处替换</span>}
        {entry.review && (
          <span title={entry.review.reason}>
            安全审查
            <span className="muted-value">{permissionReviewLabel(entry.review.verdict)}</span>
          </span>
        )}
        {entry.subjects.map((subject, index) => {
          // schedule 的 detail 是多行说明，下面单独成块；session 的 detail 是确认卡片的说明，不进工具行
          if (
            subject.kind === "schedule" ||
            subject.kind === "assistant" ||
            subject.kind === "session"
          )
            return null;
          return (subject.resolved && subject.resolved !== subject.target) || subject.detail ? (
            <span key={index}>
              {subject.resolved && subject.resolved !== subject.target
                ? `实际路径 → ${displayPath(subject.resolved, cwd)}`
                : ""}
              {subject.detail ? ` ${subject.detail}` : ""}
            </span>
          ) : null;
        })}
        {hasDetails && (
          <button
            type="button"
            className="tool-detail-toggle"
            aria-expanded={detailsOpen}
            onClick={() => {
              setDetailsOpen((current) => !current);
            }}
          >
            <Icon
              name="right_small"
              size={ICON_SM}
              className={`fold-arrow${detailsOpen ? " down" : ""}`}
            />{" "}
            详情
          </button>
        )}
      </div>
      {entry.subjects.map((subject, index) =>
        (subject.kind === "schedule" || subject.kind === "assistant") &&
        subject.detail !== undefined &&
        subject.detail !== "" ? (
          <FoldedPlainText key={`schedule-detail:${index}`} text={subject.detail} />
        ) : null,
      )}
      {detailsOpen && hasDetails && (
        <div className="tool-payload tool-fields">
          {code === undefined && <DetailGroup label="参数" value={rawInput} cwd={cwd} />}
          <DetailGroup label="结果" value={output} cwd={cwd} />
        </div>
      )}
      {result?.truncated ? (
        <p className="conversation-review">
          输出已截断{result.spillPath ? `，完整输出：${displayPath(result.spillPath, cwd)}` : ""}
        </p>
      ) : null}
      {(result?.attachments ?? []).length > 0 && (
        <ToolShots attachments={result?.attachments ?? []} images={images} session={session} />
      )}
      {(result?.files ?? []).filter((f) => f.inline === undefined).length > 0 && (
        <div className="tool-files">
          {(result?.files ?? [])
            .filter((f) => f.inline === undefined)
            .map((file) => (
              <FileAttachmentCard key={file.file} file={file} session={session} />
            ))}
        </div>
      )}
      {entry.descriptions?.map((description, index) =>
        description.text ? (
          <p key={index} className="conversation-review">
            图片说明<span className="muted-value">{description.model}</span>：{description.text}
          </p>
        ) : null,
      )}
    </>
  );
}

function detailRows(value: unknown): [string, unknown][] {
  if (value === undefined || value === null || value === "") return [];
  if (typeof value === "object" && !Array.isArray(value)) return Object.entries(value);
  return [["", value]];
}

function displayResultPaths(value: string, cwd: string): string {
  if (cwd === "") return value;
  const prefix = cwd
    .replaceAll("\\", "/")
    .replace(/\/+$/, "")
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replaceAll("/", "[\\\\/]");
  return value.replace(
    new RegExp(`${prefix}[\\\\/][^\\r\\n\"'\\x60<>，。！？；：（）]*`, "gi"),
    (path) => displayPath(path, cwd),
  );
}

function FileAttachmentCard({
  file,
  session,
  initialError,
}: {
  file: FileAttachment;
  session: Pick<RpcSession, "readAttachment"> | undefined;
  initialError?: string | undefined;
}) {
  const saveFile = useSaveFile();
  const [error, setError] = useState<string | undefined>(
    initialError !== undefined && initialError !== "" ? initialError : undefined,
  );

  return (
    <button
      type="button"
      className="fcard"
      title={error}
      onClick={() => {
        if (!session) return;
        setError(undefined);
        void session.readAttachment(file.file).then(
          (result) => {
            triggerBytesDownload({
              filename: file.label,
              mimeType: result.mimeType,
              bytes: result.data,
              saveFile,
              onError: setError,
            });
          },
          (reason: unknown) => {
            setError(reason instanceof Error ? reason.message : String(reason));
          },
        );
      }}
    >
      <span className="ficon" aria-hidden="true">
        {fileIconText(file.label)}
      </span>
      <span className="fname">{file.label}</span>
      <span className="fsize">{formatBytes(file.bytes)}</span>
    </button>
  );
}

const DETAIL_STRING_FOLD_CHARS = 400;

function FoldedDetailString({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const lines = text.split("\n");
  if (lines.length > SUBJECT_DETAIL_FOLD_LINES) {
    return <FoldedPlainText text={text} />;
  }
  if (text.length <= DETAIL_STRING_FOLD_CHARS) {
    return <>{text}</>;
  }
  return (
    <div className="subject-detail">
      <pre>{open ? text : `${text.slice(0, DETAIL_STRING_FOLD_CHARS)}…`}</pre>
      <button
        type="button"
        className="subject-detail-toggle"
        aria-expanded={open}
        onClick={() => {
          setOpen((current) => !current);
        }}
      >
        {open ? "收起" : "展开"}
      </button>
    </div>
  );
}

function DetailGroup({ label, value, cwd }: { label: string; value: unknown; cwd: string }) {
  const rows = detailRows(value);
  if (rows.length === 0) return null;
  return (
    <section aria-label={label}>
      <h4>{label}</h4>
      <dl>
        {rows.map(([key, item]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>
              {typeof item === "string" ? (
                /^(?:[A-Za-z]:[\\/]|\/|\\\\|\.\/)/.test(item) ? (
                  displayPath(item, cwd)
                ) : (
                  <FoldedDetailString text={item} />
                )
              ) : (
                JSON.stringify(item, null, 2)
              )}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/**
 * 工具行：默认收起，点击展开。接收参数（preparing）、执行中、完成都渲染这一个组件，
 * 行头结构不变；运行中展开是实时输出（粘底跟随），完成后展开是完整结果与详情。
 * 结果带文件 diff（fileDiffs 非空）时每个文件一行，收起时行尾是 +N −M，展开才出现 diff 框。
 * 第一行固定 key "row"，从接收参数到完成始终是同一个 DOM 节点。
 */
function ToolRow({
  entry,
  searchHit = false,
  searchExpand = false,
  cwd,
  preparing = false,
  queued = false,
  waiting = false,
  images,
  session,
  sessionArgument,
  subagentLinks,
  shellTask,
  backgroundStatus,
  childPermission,
}: {
  entry: ToolEntry;
  searchHit?: boolean;
  searchExpand?: boolean;
  cwd: string;
  preparing?: boolean;
  queued?: boolean;
  waiting?: boolean;
  images?: AttachmentImageSource | undefined;
  session?: Pick<RpcSession, "readAttachment"> | undefined;
  sessionArgument?: string | undefined;
  subagentLinks?: SubagentLinks | undefined;
  shellTask?: BackgroundShellTask | undefined;
  backgroundStatus?: string | undefined;
  childPermission?: boolean | undefined;
}) {
  const [open, setOpen] = usePersistedToggle(`tool:${entry.key}`, searchExpand);
  const [fileOpen, setFileOpen] = usePersistedRecord(`tool-files:${entry.key}`);
  const renderedDetails = useRef(new Set<string>());
  const rowElement = useRef<HTMLElement>(null);
  useEffect(() => {
    if (searchExpand) {
      for (const details of rowElement.current?.querySelectorAll("details") ?? []) {
        delete details.dataset.motionFold;
      }
      setOpen(true);
    }
  }, [searchExpand]);
  const shownName = effectiveToolName(entry);
  const label =
    entry.externalTodos !== undefined
      ? toolMeta("todo_write").label
      : entry.externalKind === undefined
        ? toolMeta(shownName, entry.subjects).label
        : entry.externalKind === "other"
          ? (entry.externalTitle ?? toolMeta(shownName).label)
          : toolMeta(externalToolName(entry.externalKind)).label;
  const subagent = subagentRowInfo(entry);
  const todos =
    entry.externalTodos ??
    todoItemsFromCompletion({
      name: entry.name ?? "",
      status: entry.status,
      output: entry.result?.output,
    });
  const summary = todos === undefined ? undefined : todoSummary(todos);
  const notes = noteItemsFromEntry(entry);
  const noteSummary = noteWriteSummary(entry);
  const boardFilter =
    shownName === "ensemble_read" ? ensembleReadFilterParts(rawInputOf(entry)) : undefined;
  const boardPosts =
    shownName === "ensemble_read" && entry.status === "ok"
      ? ensembleReadPostsFromOutput(entry.result?.output)
      : undefined;
  const argument = toolArgumentValue(entry, cwd, sessionArgument);
  const arg: ArgParts =
    summary !== undefined
      ? { name: summary.count, dir: summary.note, title: summary.text }
      : noteSummary !== undefined
        ? { name: noteSummary.count, dir: noteSummary.note, title: noteSummary.text }
        : boardFilter !== undefined
          ? { name: boardFilter.primary, dir: boardFilter.query, title: boardFilter.text }
          : preparing && inputOf(entry) === undefined
            ? { name: "", dir: "", title: "" }
            : argument.path
              ? pathParts(argument.text)
              : { name: argument.text, dir: "", title: argument.text };
  const range = toolRange(entry);
  const running = !preparing && entry.status === "running";
  // 只读且日志未收束：保留 running 的事实，但不转圈、不计时
  const frozen = useContext(FrozenContext) && running;
  const animating = running && !frozen;
  const motion = useMotionAllowed();
  const subagentLink = !preparing ? subagentLinks?.link(entry) : undefined;
  const result = toolResultText(entry);
  const shellSession = useContext(ShellSessionContext);
  const childAwaitingPermission = !frozen && childPermission === true;
  const selfAwaitingPermission =
    !frozen && entry.name === "task" && entry.status === "awaiting_permission";
  const seconds = useRunningSeconds(animating && !waiting && !childAwaitingPermission);
  const error = entry.result?.error;
  const preview = running ? lastOutputLine(entry.liveOutput) : "";
  const notStarted = subagentStartRejected(entry);
  // 并回的 output.files 只是清单（无 diff）：改动由下方变更卡片展示，行头保持「N 个文件」
  const diffs =
    entry.status === "ok" && shownName !== "apply_subagent_changes" ? fileDiffs(entry, cwd) : [];
  const asked = running && waiting;
  const shimmer = !preparing && animating && !asked && !childAwaitingPermission && motion;
  const status = preparing ? (
    <span className="tool-res">{queued ? "排队中" : "接收参数中"}</span>
  ) : (
    <>
      {animating && !asked && !childAwaitingPermission && !motion && (
        <span className="tool-spin" aria-hidden="true" />
      )}
      {(subagent.model !== undefined || subagent.effort !== undefined) && (
        <span
          className="tool-range"
          title={[subagent.model, subagent.effort].filter(Boolean).join(" ") || undefined}
        >
          {subagent.model}
          {subagent.effort !== undefined && <span className="muted-value">{subagent.effort}</span>}
        </span>
      )}
      {asked && (
        <span className="tool-res tool-wait">
          <span aria-hidden="true" />
          等待你回答
        </span>
      )}
      {childAwaitingPermission && (
        <span className="tool-res tool-wait warn">
          <span aria-hidden="true" />
          等待确认
        </span>
      )}
      {seconds !== undefined && !asked && !childAwaitingPermission && (
        <span className="tool-secs">{seconds} 秒</span>
      )}
      {(!running || frozen) && todos === undefined && !childAwaitingPermission && (
        <span
          className={`tool-res${
            error !== undefined && !notStarted
              ? error.code === "goal_unverified"
                ? " recoverable"
                : " err"
              : selfAwaitingPermission
                ? " warn"
                : ""
          }`}
        >
          {notStarted
            ? "未启动"
            : (backgroundStatus ??
              (frozen
                ? "未收束"
                : error === undefined
                  ? result.text
                  : toolErrorSummary(entry, cwd)))}
        </span>
      )}
    </>
  );
  const extras = (
    <>
      {todos !== undefined && todos.length > 0 && <TodoProgress items={todos} />}
      {range !== undefined && <span className="tool-range">{range}</span>}
      <GrantedTag
        permission={entry.permission}
        kind={entry.subjects[0]?.kind}
        target={entry.subjects.map((subject) => subject.target).join("\n")}
      />
      {entry.review && (
        <span className="granted-tag" title={entry.review.reason}>
          审查：{permissionReviewLabel(entry.review.verdict)}
        </span>
      )}
      {subagentLink !== undefined &&
        subagentLink.kind !== "none" &&
        subagentLinks !== undefined && (
          // 独立按钮：不触发行的展开/收起（ADR-0060 第 6 节）
          <button
            type="button"
            className="subagent-view"
            disabled={subagentLink.kind === "locating"}
            title={subagentLink.kind === "locating" ? "正在定位子代理…" : "查看"}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              if (subagentLink.kind === "ready") subagentLinks.open(subagentLink.childSessionId);
            }}
          >
            {subagentLink.kind === "locating" ? "正在定位…" : "在面板中查看"}
          </button>
        )}
      {preview !== "" && (
        <span className="tool-live" title={entry.liveOutput}>
          {preview}
        </span>
      )}
    </>
  );
  const rows: (FileDiff | undefined)[] = diffs.length > 0 ? diffs : [undefined];
  return (
    <article
      ref={rowElement}
      className={`tool${entry.parentCallId !== undefined ? " nested" : ""}${animating ? " running" : ""}${shimmer ? " shim" : ""}${preparing ? " preparing" : ""}${searchHit ? " search-hit" : ""}${childAwaitingPermission || selfAwaitingPermission ? " warn" : ""}`}
      data-session-seq={entry.seq}
      data-completed-seq={entry.completedSeq}
      aria-label={`工具 ${shownName || entry.callId}`}
    >
      {rows.map((file, index) => {
        const isOpen = file === undefined ? open : (fileOpen[file.label] ?? open);
        const detailKey = file?.label ?? "row";
        if (isOpen) renderedDetails.current.add(detailKey);
        return (
          <details
            key={index === 0 ? "row" : `file:${file?.label ?? index}`}
            className="tool-details"
            open={isOpen}
          >
            <ToolLine
              open={isOpen}
              disabled={preparing}
              label={subagent.profile !== undefined ? "子代理" : label}
              profile={subagent.profile}
              arg={
                file === undefined
                  ? arg
                  : pathParts(file.path, file.movedTo === undefined ? "" : ` → ${file.movedTo}`)
              }
              argClassName={
                [
                  file !== undefined || (summary === undefined && argument.mono) ? "mono" : "",
                  file === undefined && summary?.complete ? "todo-complete" : "",
                ]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
              extras={file === undefined ? extras : null}
              status={file === undefined ? status : <DiffCounts diff={file.diff} />}
              shimmer={shimmer}
              onToggle={() => {
                if (file === undefined) {
                  setOpen((current) => !current);
                  return;
                }
                setFileOpen((current) => ({
                  ...current,
                  [file.label]: !(current[file.label] ?? open),
                }));
              }}
            />
            {renderedDetails.current.has(detailKey) ? (
              todos !== undefined ? (
                <TodoList items={todos} />
              ) : notes !== undefined ? (
                notes.length > 0 ? (
                  <ol className="todo-list note-list">
                    {notes.map((item) => (
                      <li key={item.n}>
                        <span className="todo-mark">{item.n}.</span>
                        <span className="todo-text">{item.text}</span>
                      </li>
                    ))}
                  </ol>
                ) : null
              ) : boardPosts !== undefined ? (
                boardPosts.length > 0 ? (
                  <div className="tool-body">
                    <div className="tool-payload conversation-tool-output board-posts">
                      {boardPosts.map((post) => (
                        <div key={post.number} className="board-post">
                          <strong className="board-post-head">{ensemblePostHead(post)}</strong>
                          <div className="board-post-text">{post.text}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null
              ) : (
                <div className="tool-body">
                  {file?.diff !== undefined ? (
                    <div className="tool-diff">
                      <div className="diff-h">
                        <Icon name="edit_2" size={ICON_SM} className="diff-icon" />
                        <span className="diff-path" title={file.path}>
                          {file.label}
                        </span>
                        <span className="diff-h-counts">
                          {(() => {
                            const counts = diffCounts(file.diff);
                            return (
                              <>
                                <span className="diff-add">+{counts.add}</span>
                                {counts.del > 0 && <span className="diff-del">−{counts.del}</span>}
                              </>
                            );
                          })()}
                        </span>
                      </div>
                      <DiffBody diff={file.diff} path={file.path} />
                    </div>
                  ) : null}
                  {shellTask && shellSession ? (
                    <ShellToolOutput session={shellSession} task={shellTask} enabled={isOpen} />
                  ) : (
                    <ToolDetails entry={entry} cwd={cwd} images={images} session={session} />
                  )}
                </div>
              )
            ) : null}
          </details>
        );
      })}
    </article>
  );
}

function AssistantStream({
  text,
  waiting,
  openUrl,
  fileLinks,
}: {
  text: string;
  waiting: boolean;
  openUrl: OpenUrl;
  fileLinks?: FileLinkHooks | undefined;
}) {
  // 同一轮里工具和正文可反复交替。仅首次进入等待状态时更新读屏区域。
  const motion = useMotionAllowed();
  const announced = useRef(false);
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    if (waiting && !announced.current) {
      announced.current = true;
      setAnnouncement("正在回复…");
    } else if (!waiting) setAnnouncement("");
  }, [waiting]);
  const placeholder = (
    <div className="conversation-markdown" aria-hidden="true">
      <div className="assistant-replying">
        正在回复…
        {motion && <ShimmerOverlay text="正在回复…" />}
      </div>
    </div>
  );
  const body = text.trim() !== "";
  return (
    <>
      <span className="sr-only" role="status">
        {announcement}
      </span>
      {(body || waiting) && (
        <article className="a" aria-label="助手实时回复">
          {body ? <Markdown text={text} openUrl={openUrl} fileLinks={fileLinks} /> : placeholder}
        </article>
      )}
      {body && waiting && <article className="a">{placeholder}</article>}
    </>
  );
}

/**
 * 实时流式助手回复：合成与正式 AssistantEntry 同形且共用 key（`a:<messageId>`）的条目，
 * 交由 EntryView 渲染，使 message.assistant 到达交接时 React 原地复用 DOM 节点与选区（ADR-0128）。
 */
function liveAssistantEntry(assistant: LiveAssistant): AssistantEntry {
  return {
    kind: "assistant",
    key: `a:${assistant.messageId}`,
    turnId: assistant.turnId ?? "",
    messageId: assistant.messageId,
    seq: 0,
    time: "",
    text: assistant.text,
    replyStartedAt: assistant.replyStartedAt,
    replyTextOffset: assistant.replyTextOffset,
    reasoning: assistant.reasoning,
    toolCalls: [],
    model: { provider: "", model: "" },
    usage: undefined,
    finishReason: "stop",
  };
}

/**
 * 参数仍在流式接收的工具调用：合成只含 name/input 的 ToolEntry，交给 ToolRow 渲染。
 * inputText 能整体解析为 JSON 才作为 input；半截 JSON 不进参数位，也不进 title。
 */
function preparingEntry(tool: LiveTool): ToolEntry {
  let input: unknown;
  try {
    input = JSON.parse(tool.inputText);
  } catch {
    input = undefined;
  }
  const target =
    tool.name === "mcp_call" &&
    input !== null &&
    typeof input === "object" &&
    typeof (input as { tool?: unknown }).tool === "string" &&
    (input as { tool: string }).tool !== ""
      ? {
          name: (input as { tool: string }).tool,
          input: (input as { arguments?: unknown }).arguments ?? {},
        }
      : undefined;
  return {
    kind: "tool",
    key: `t:${tool.callId}`,
    turnId: tool.turnId ?? "",
    callId: tool.callId,
    name: tool.name,
    seq: 0,
    status: "running",
    input,
    ...(target !== undefined ? { target } : {}),
    subjects: [],
    permission: undefined,
    resolution: undefined,
    liveOutput: "",
    result: undefined,
  };
}

function EnsembleInitRow({
  entry,
  searchHit,
  ensembleRow,
}: {
  entry: ToolEntry;
  searchHit: boolean;
  ensembleRow: EnsembleRowContextValue;
}) {
  const shownName = effectiveToolName(entry);
  const meta = toolMeta(shownName, entry.subjects);
  const title = ensembleToolSummary(shownName, inputOf(entry)) ?? "";
  const isCurrent = ensembleRow.currentInitKey === entry.key;
  const active = isCurrent && ensembleRow.status === "active";
  const members = ensembleRow.members ?? [];
  const activeMembers = active ? members.filter((member) => member.status !== "removed") : [];
  const awaitingChildIds = active
    ? new Set(ensembleRow.pendingPermissions.map((item) => item.childSessionId))
    : undefined;
  const dot = active
    ? (ensembleRow.awaitingMembers?.length ?? 0) > 0 ||
      activeMembers.some((member) => awaitingChildIds?.has(member.childSessionId) === true)
      ? "warn"
      : "ok"
    : undefined;
  const content = (
    <>
      <EnsembleAvatar kind="maestro" size="sm" />
      <span className="tool-name">{meta.label}</span>
      <span className="tool-arg" title={title !== "" ? title : undefined}>
        {title}
      </span>
      {active ? (
        <>
          <span className="ensemble-row-avatars">
            <EnsembleAvatar kind="maestro" size="sm" />
            {activeMembers.map((member) => (
              <EnsembleAvatar
                key={member.name}
                kind="member"
                color={ensembleAuthorColor(members, member.name, "member")}
                size="sm"
                warn={
                  member.pendingPermissions.length > 0 ||
                  awaitingChildIds?.has(member.childSessionId) === true
                }
              />
            ))}
          </span>
          {dot !== undefined ? (
            <span className={`sp-ensemble-dot ${dot} ensemble-row-dot`} aria-hidden="true" />
          ) : null}
        </>
      ) : (
        <span className="tool-res">已结束</span>
      )}
      {isCurrent ? (
        <Icon name="right_small" size={ICON_SM} className="ensemble-row-chevron" />
      ) : null}
    </>
  );
  return (
    <article
      className={`tool${searchHit ? " search-hit" : ""}`}
      data-session-seq={entry.seq}
      data-completed-seq={entry.completedSeq}
      aria-label={`工具 ${shownName || entry.callId}`}
    >
      {isCurrent ? (
        <button
          type="button"
          className="tool-line ensemble-row"
          onClick={ensembleRow.onOpen}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              ensembleRow.onOpen();
            }
          }}
        >
          {content}
        </button>
      ) : (
        <div className="tool-line ensemble-row ensemble-row-past">{content}</div>
      )}
    </article>
  );
}

function ToolEntryView({
  entry,
  searchHit = false,
  searchExpand = false,
  cwd,
  preparing = false,
  queued = false,
  waiting = false,
  images,
  session,
  sessionArgument,
  subagentLinks,
  shellTask,
  backgroundStatus,
  childPermission,
  pages,
  pageRow,
  ensembleRow,
}: {
  entry: ToolEntry;
  searchHit?: boolean;
  searchExpand?: boolean;
  cwd: string;
  preparing?: boolean;
  queued?: boolean;
  /** 提问等待回答中：行尾用等待圆点，不计秒 */
  waiting?: boolean;
  images?: AttachmentImageSource | undefined;
  session?: Pick<RpcSession, "readAttachment"> | undefined;
  sessionArgument?: string | undefined;
  subagentLinks?: SubagentLinks | undefined;
  shellTask?: BackgroundShellTask | undefined;
  backgroundStatus?: string | undefined;
  childPermission?: boolean | undefined;
  pages?: ReadonlyMap<string, SessionPage> | undefined;
  pageRow?: PageRowContextValue | undefined;
  ensembleRow?: EnsembleRowContextValue | undefined;
}) {
  const thinkScroll = useContext(ThinkScrollContext);
  if (isHiddenToolResult(entry.status, entry.result?.error?.code)) return null;
  if (entry.status === "denied") {
    const shownName = effectiveToolName(entry);
    return (
      <div
        className={`note deny${entry.parentCallId !== undefined ? " nested" : ""}`}
        title={entry.resolution?.feedback ?? undefined}
        aria-label={`工具 ${shownName || entry.callId} 被拒绝`}
      >
        {deniedToolLine(entry, cwd, sessionArgument)}
      </div>
    );
  }
  const completedArtifact = !preparing ? entry.result?.artifact : undefined;
  if (completedArtifact !== undefined) {
    const onOpenArtifact = pageRow?.onOpenArtifact;
    const openInPanel =
      onOpenArtifact !== undefined && pageRow?.remote !== true
        ? () => {
            onOpenArtifact(completedArtifact.url, {
              title: completedArtifact.title,
              type: completedArtifact.type,
            });
          }
        : undefined;
    return (
      <ArtifactEntryRow
        artifact={completedArtifact}
        active={pageRow?.activeArtifactUrl === completedArtifact.url}
        remote={pageRow?.remote}
        onOpenInPanel={openInPanel}
        searchHit={searchHit}
        sessionSeq={entry.seq}
        completedSeq={entry.completedSeq}
      />
    );
  }
  const inlineFiles = !preparing ? inlineFilesOfTool(entry) : [];
  if (inlineFiles.length > 0) {
    return (
      <>
        {inlineFiles.map((file, idx) => {
          const pageId = resolveInlinePageId(file);
          const sessionPage = pages?.get(pageId);
          const display = sessionPage?.display ?? resolveInlinePageDisplay(file);
          const version =
            sessionPage?.versions.find((v) => v.file.file === file.file)?.version ??
            file.inline?.version ??
            1;
          if (display === "panel") {
            const onOpenPage = pageRow?.onOpenPage;
            const openInPanel =
              onOpenPage !== undefined
                ? () => {
                    onOpenPage(pageId, version);
                  }
                : undefined;
            const activePage = pageRow?.activePage;
            const isActive = activePage?.page === pageId && activePage.version === version;
            return (
              <PageEntryRow
                key={file.file}
                file={file}
                version={version}
                versions={sessionPage?.versions}
                active={isActive}
                session={session}
                remote={pageRow?.remote}
                onOpenInPanel={openInPanel}
                searchHit={searchHit && idx === 0}
                sessionSeq={idx === 0 ? entry.seq : undefined}
                completedSeq={idx === 0 ? entry.completedSeq : undefined}
              />
            );
          }
          return (
            <InlinePage
              key={file.file}
              file={file}
              session={session}
              remote={pageRow?.remote}
              versions={sessionPage?.versions}
              version={version}
              searchHit={searchHit && idx === 0}
              sessionSeq={idx === 0 ? entry.seq : undefined}
              completedSeq={idx === 0 ? entry.completedSeq : undefined}
              onCollapseAboveViewport={(el) => {
                thinkScroll.collapsed(el);
              }}
              renderFallback={(err) => (
                <FileAttachmentCard file={file} session={session} initialError={err} />
              )}
            />
          );
        })}
      </>
    );
  }
  if (
    !preparing &&
    effectiveToolName(entry) === "ensemble_init" &&
    entry.status === "ok" &&
    ensembleRow !== undefined
  ) {
    return <EnsembleInitRow entry={entry} searchHit={searchHit} ensembleRow={ensembleRow} />;
  }
  return (
    <ToolRow
      entry={entry}
      searchHit={searchHit}
      searchExpand={searchExpand}
      cwd={cwd}
      preparing={preparing}
      queued={queued}
      waiting={waiting}
      images={images}
      session={session}
      sessionArgument={sessionArgument}
      subagentLinks={subagentLinks}
      shellTask={shellTask}
      backgroundStatus={backgroundStatus}
      childPermission={childPermission}
    />
  );
}

const TURN_END_LABELS: Record<TurnEndReason, string> = {
  done: "已完成",
  truncated: "回复已截断",
  refused: "已拒绝",
  aborted: "已中断",
  max_steps: "已达到最大步骤数",
  error: "发生错误",
};

function matchesSearchSeq(entry: ViewEntry, seq: number | undefined): boolean {
  if (seq === undefined) return false;
  if (entry.seq === seq) return true;
  return entry.kind === "tool" && entry.completedSeq === seq;
}

function ReplyActions({
  reply,
  onApprovePlan,
}: {
  reply: AssistantEntry;
  onApprovePlan?: (() => void) | undefined;
}) {
  return (
    <div className="assistant-actions" role="group" aria-label="回复操作">
      {onApprovePlan && <ApprovePlanButton onApprove={onApprovePlan} />}
      <CopyButton text={reply.text} label="复制回复" />
      <time dateTime={reply.time} title={reply.time}>
        {replyTime(reply.time)}
      </time>
    </div>
  );
}

function EntryView({
  entry,
  searchHit = false,
  searchExpand = false,
  openUrl,
  cwd,
  reasoningPart,
  now = 0,
  images,
  session,
  busy,
  repliesAfter,
  onResubmit,
  pickImages,
  onFork,
  forkLatestOnly,
  fileLinks,
  reply,
  onApprovePlan,
  changes,
  renderChanges,
  streaming = false,
  showPartial = false,
  generatingToolInput = false,
  preparing = false,
  queued = false,
  waitingCallId,
  userRole,
  scheduleSource,
  ensembleRecipientLabel,
  suiteTitle,
  suiteLine,
  suiteTone,
  onOpenSuiteThread,
  onOpenSession,
  quoteFlash = false,
  quoteFlashMode,
  availableSeqs,
  onJumpQuote,
  quotable = false,
  compaction,
  compactionRunningSeq,
  compactionPendingSucceededSeq,
  subagentLinks,
  sessionArgument,
  shellTask,
  backgroundStatus,
  childPermission,
  pages,
  pageRow,
  ensembleRow,
  assistantMode = false,
  phoneChat = false,
  card,
}: {
  entry: ViewEntry;
  /** 助理对话页：思考已收起 */
  assistantMode?: boolean | undefined;
  phoneChat?: boolean;
  /** 助理对话页：每日简报的卡片 */
  card?: { clock: string } | undefined;
  /** Snapshots are captured as props before the mutable reducer runs again. */
  version?: number;
  shellOutputChars?: number | undefined;
  shellEndedAt?: string | undefined;
  shellExitCode?: number | undefined;
  changesReverted?: TurnChanges["reverted"];
  changeFiles?: TurnChanges["files"] | undefined;
  untrackedChangeCalls?: number | undefined;
  untrackedChangesByKind?: TurnChanges["untrackedByKind"];
  searchHit?: boolean;
  searchExpand?: boolean;
  openUrl: OpenUrl;
  cwd: string;
  reasoningPart?: ReasoningPart | undefined;
  now?: number | undefined;
  images: AttachmentImageSource;
  session: RpcSession | ReadOnlySessionRef;
  busy: boolean;
  repliesAfter: number;
  onResubmit: ConversationProps["onResubmit"];
  pickImages?: ConversationProps["pickImages"];
  onFork?: ConversationProps["onFork"];
  forkLatestOnly?: boolean | undefined;
  fileLinks: ConversationProps["fileLinks"];
  reply?: AssistantEntry | undefined;
  onApprovePlan?: (() => void) | undefined;
  changes?: TurnChanges | undefined;
  renderChanges?: ((turn: TurnChanges) => ReactNode) | undefined;
  /** 实时流式助手回复：与正式 AssistantEntry 共用组件树与 key，交接时不卸载重挂（ADR-0128） */
  streaming?: boolean;
  showPartial?: boolean;
  generatingToolInput?: boolean;
  /** 实时工具行（参数尚在流式接收或排队等待执行）以合成 ToolEntry 走同一条渲染路径 */
  preparing?: boolean;
  queued?: boolean;
  /** 与待回答提问同 callId 的工具行：行尾等待圆点，不计秒 */
  waitingCallId?: string | undefined;
  /** 只读视图里用户消息的角色：第一条是任务，之后是催促；缺省 = 普通用户气泡 */
  userRole?: "task" | "nudge" | undefined;
  scheduleSource?: ConversationProps["scheduleSource"];
  ensembleRecipientLabel?: string | undefined;
  suiteTitle?: string | undefined;
  suiteLine?: string | undefined;
  suiteTone?: ReturnType<typeof suiteReportDotTone> | undefined;
  onOpenSuiteThread?: ((threadId: string) => void) | undefined;
  onOpenSession?: ((sessionId: string) => void) | undefined;
  quoteFlash?: boolean;
  quoteFlashMode?: "message" | "text" | undefined;
  availableSeqs?: ReadonlySet<number> | undefined;
  onJumpQuote?: ((quote: MessageQuote) => void) | undefined;
  quotable?: boolean;
  compaction?: SessionCompactionFeedback | undefined;
  compactionRunningSeq?: number | undefined;
  compactionPendingSucceededSeq?: number | undefined;
  subagentLinks?: SubagentLinks | undefined;
  sessionArgument?: string | undefined;
  shellTask?: BackgroundShellTask | undefined;
  backgroundStatus?: string | undefined;
  childPermission?: boolean | undefined;
  pages?: ReadonlyMap<string, SessionPage> | undefined;
  pageRow?: PageRowContextValue | undefined;
  ensembleRow?: EnsembleRowContextValue | undefined;
}) {
  switch (entry.kind) {
    case "user":
      // 手机端一期按普通用户消息显示（ADR-0136 §7），只有传入跳转的桌面端渲染单行回报
      if (entry.sessionReport !== undefined && onOpenSession !== undefined) {
        const report = entry.sessionReport;
        const parsed = parseSessionReport(userText(entry));
        return (
          <button
            type="button"
            className={`suite-report-row session-report-row${searchHit ? " search-hit" : ""}`}
            data-session-seq={entry.seq}
            onClick={() => {
              onOpenSession(report.targetSessionId);
            }}
          >
            <span
              className={`ensemble-dot suite-dot ${sessionReportDotTone(report)}`}
              aria-hidden="true"
            />
            <span className="suite-report-title">{parsed?.title ?? report.targetSessionId}</span>
            <span className="suite-report-line">{parsed?.line ?? ""}</span>
            <Icon name="right_small" size={ICON_SM} className="suite-report-arrow" />
          </button>
        );
      }
      if (entry.suiteReport !== undefined) {
        const report = entry.suiteReport;
        const parsed = parseSuiteThreadReport(userText(entry));
        const title = suiteTitle ?? parsed?.title ?? report.threadId;
        const line = parsed?.line ?? suiteLine ?? "";
        const dotTone = suiteTone ?? suiteReportDotTone(report.status);
        return (
          <button
            type="button"
            className={`suite-report-row${searchHit ? " search-hit" : ""}`}
            data-session-seq={entry.seq}
            onClick={() => {
              onOpenSuiteThread?.(report.threadId);
            }}
          >
            <span className={`ensemble-dot suite-dot ${dotTone}`} aria-hidden="true" />
            <span className="suite-report-title">{title}</span>
            <span className="suite-report-line">{line}</span>
            <Icon name="right_small" size={ICON_SM} className="suite-report-arrow" />
          </button>
        );
      }
      if (entry.ensemble !== undefined) {
        const author = ensembleAuthorLabel(entry.ensemble.from, entry.ensemble.fromKind);
        const recipient = ensembleRecipientLabel ?? "指挥";
        return (
          <div className={`post-in${searchHit ? " search-hit" : ""}`} data-session-seq={entry.seq}>
            <div className="post-in-head">
              <span className={entry.ensemble.fromKind === "member" ? "ensemble-who" : undefined}>
                {author}
              </span>
              {` → ${recipient} · #${entry.ensemble.postNumber}`}
            </div>
            <Markdown
              messageKey={entry.key}
              text={unwrapEnsemblePostText(userText(entry))}
              openUrl={openUrl}
              session={isLiveSession(session) ? session : undefined}
              fileLinks={fileLinks}
            />
          </div>
        );
      }
      if (entry.backgroundShell !== undefined) {
        return (
          <details className="ro-user shell-result" aria-label="后台任务">
            <summary>
              <Icon name="right_small" size={ICON_SM} className="fold-arrow" />
              <Icon name="terminal" size={ICON_SM} />
              <span className="ro-user-preview">{backgroundStatus}</span>
            </summary>
            <pre className="conversation-tool-output">{shellResultText(userText(entry))}</pre>
          </details>
        );
      }
      if (entry.subagent !== undefined) {
        const subagent = entry.subagent;
        return (
          <details className="ro-user subagent-result" aria-label="子代理结果">
            <summary>
              <Icon name="right_small" size={ICON_SM} className="fold-arrow" />
              <span className="ro-user-tag">子代理结果</span>
              <span className="ro-user-preview">
                {subagentResultLine(subagent)}
                {subagent.durationMs !== undefined && ` · ${elapsedText(subagent.durationMs)}`}
              </span>
              {subagentLinks && (
                <button
                  type="button"
                  className="subagent-view"
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    subagentLinks.open(subagent.childSessionId);
                  }}
                >
                  在面板中查看
                </button>
              )}
            </summary>
            {subagent.changes && (
              <ul className="subagent-files">
                {subagent.changes.files.map((file) => (
                  <li key={file.path}>
                    {subagentLinks?.diff ? (
                      <button
                        type="button"
                        className="subagent-file"
                        onClick={() => {
                          subagentLinks.diff?.(subagent.childSessionId, file.path);
                        }}
                      >
                        {file.path}
                      </button>
                    ) : (
                      file.path
                    )}
                    {file.additions !== undefined && (
                      <>
                        {" "}
                        <span className="diff-add">+{file.additions}</span>
                        {(file.deletions ?? 0) > 0 && (
                          <>
                            {" "}
                            <span className="diff-del">−{file.deletions}</span>
                          </>
                        )}
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <Markdown
              text={subagentResultText(userText(entry), subagent.changes !== undefined)}
              openUrl={openUrl}
              fileLinks={fileLinks}
            />
          </details>
        );
      }
      if (userRole !== undefined) {
        // 只读：任务原文与催促折叠展示，不当作可编辑的用户气泡（没有编辑、重发、分叉）
        return (
          <details className="ro-user" open={searchExpand ? true : undefined}>
            <summary>
              <Icon name="right_small" size={ICON_SM} className="fold-arrow" />
              <span className="ro-user-tag">{userRole === "task" ? "任务" : "催促"}</span>
              <span className="ro-user-preview">
                {Array.from(userText(entry).replace(/\s+/g, " ").trim()).slice(0, 120).join("")}
              </span>
            </summary>
            <UserMessage
              fileLinks={fileLinks}
              entry={entry}
              images={images}
              session={session}
              cwd={cwd}
              busy={false}
              repliesAfter={0}
              onResubmit={undefined}
            />
          </details>
        );
      }
      return (
        <UserMessage
          fileLinks={fileLinks}
          entry={entry}
          searchHit={searchHit}
          images={images}
          session={session}
          cwd={cwd}
          busy={busy}
          repliesAfter={repliesAfter}
          onResubmit={onResubmit}
          pickImages={pickImages}
          onFork={onFork}
          forkLatestOnly={forkLatestOnly}
          scheduleSource={scheduleSource}
          quoteFlash={quoteFlash}
          quoteFlashMode={quoteFlashMode}
          availableSeqs={availableSeqs}
          onJumpQuote={onJumpQuote}
          quotable={quotable}
        />
      );
    case "assistant": {
      const changesCard = changes && renderChanges?.(changes);
      if (
        !streaming &&
        (assistantMode || (entry.reasoning === "" && reasoningPart === undefined)) &&
        entry.text.trim() === "" &&
        entry.finishReason !== "aborted" &&
        (changesCard === null || changesCard === undefined || changesCard === false) &&
        !reply
      ) {
        return null;
      }
      return (
        <article
          className={`a${card ? " assistant-card" : ""}${searchHit ? " search-hit" : ""}${quoteFlash && quoteFlashMode === "message" ? " quote-flash" : ""}`}
          data-session-seq={streaming ? undefined : entry.seq}
          data-quote-flash={quoteFlash ? (quoteFlashMode ?? "message") : undefined}
          tabIndex={phoneChat ? 0 : undefined}
          aria-label={streaming ? "助手实时回复" : "助手消息"}
        >
          {!assistantMode && (
            <Think
              messageId={entry.messageId}
              text={entry.reasoning}
              part={reasoningPart}
              now={now}
            />
          )}
          {card && (
            <div className="assistant-card-head">
              <Icon name="time" size={ICON_SM} />
              <span>{assistantKindLabel("briefing")}</span>
              <time>{card.clock}</time>
            </div>
          )}
          {assistantMode && !entry.text.trim() ? null : (streaming || entry.receivingExternal) &&
            !showPartial ? (
            !generatingToolInput &&
            reasoningPart?.active !== true &&
            entry.text.length > (entry.replyTextOffset ?? 0) && (
              <ReplyWaiting startedAt={entry.replyStartedAt} />
            )
          ) : (
            <Markdown
              messageKey={streaming || entry.receivingExternal ? undefined : entry.key}
              text={entry.text}
              openUrl={openUrl}
              session={
                !streaming && !entry.receivingExternal && isLiveSession(session)
                  ? session
                  : undefined
              }
              fileLinks={fileLinks}
              quoteSourceSeq={!streaming && quotable ? String(entry.seq) : undefined}
            />
          )}
          {!assistantMode && !streaming && entry.finishReason === "aborted" ? (
            <p className="conversation-review">回复已中断</p>
          ) : null}
          {changesCard}
          {reply && <ReplyActions reply={reply} onApprovePlan={onApprovePlan} />}
        </article>
      );
    }
    case "tool":
      if (assistantMode && effectiveToolName(entry) === "ask_user" && entry.status === "ok") {
        return <ChatQuestions entry={entry} hit={searchHit} />;
      }
      return (
        <ToolEntryView
          entry={entry}
          searchHit={searchHit}
          searchExpand={searchExpand}
          cwd={cwd}
          preparing={preparing}
          queued={queued}
          waiting={entry.callId === waitingCallId}
          sessionArgument={sessionArgument}
          subagentLinks={subagentLinks}
          shellTask={shellTask}
          backgroundStatus={backgroundStatus}
          childPermission={childPermission}
          pages={pages}
          pageRow={pageRow}
          ensembleRow={ensembleRow}
          images={images}
          session={session}
        />
      );
    case "notice": {
      if (entry.subtype === "permission" || entry.subtype === "config") return null;
      if (entry.subtype === "compacted") {
        if (compaction?.active?.status === "running" && compactionRunningSeq === entry.seq) {
          return <CompactionRunningRow startedAt={compaction.active.startedAt} now={now} />;
        }
        const durationSeconds =
          compaction?.durationsBySeq.get(entry.seq) ??
          (compaction?.active?.status === "succeeded" &&
          (compaction.active.matchedSeq === entry.seq ||
            compactionPendingSucceededSeq === entry.seq)
            ? compaction.active.durationSeconds
            : undefined);
        if (durationSeconds !== undefined) {
          return (
            <div className="note" data-compaction-status="succeeded">
              {compactionSucceededText(durationSeconds)}
            </div>
          );
        }
      }
      let message = entry.message;
      if (entry.subtype === "turn_end") {
        const reason = (entry.payload as { reason?: TurnEndReason } | null)?.reason;
        if (reason) message = message.replace(`Turn 结束（${reason}）`, TURN_END_LABELS[reason]);
      }
      return <div className="note">{message}</div>;
    }
  }
}

const MemoEntryView = memo(EntryView);

// ── 权限与提问卡片 ──

const permissionLabels: Record<PermissionOption, string> = {
  allow_once: "允许一次",
  allow_session: "本会话允许",
  allow_project: "本项目允许",
  allow_always: "始终允许",
  deny: "拒绝",
  deny_stop: "拒绝并停止",
};
const permissionReplies: Record<PermissionOption, PermissionReply> = {
  allow_once: { decision: "allow" },
  allow_session: { decision: "allow", remember: "session" },
  allow_project: { decision: "allow", remember: "project" },
  allow_always: { decision: "allow", remember: "always" },
  deny: { decision: "deny" },
  deny_stop: { decision: "deny", stop: true },
};

const externalPermissionLabels: Readonly<Partial<Record<string, string>>> = {
  allow_once: permissionLabels.allow_once,
  allow_always: permissionLabels.allow_always,
  reject_once: permissionLabels.deny,
};

function externalPermissionSubjects(tool: PendingPermission["externalTool"]): PermissionSubject[] {
  switch (tool?.kind) {
    case "read":
    case "edit":
    case "delete":
    case "move": {
      const kind = tool.kind === "read" ? "read" : "edit";
      return (tool.paths ?? []).map((target) => ({ kind, target }));
    }
    case "execute":
    case "fetch": {
      const target = externalToolTarget(tool.kind, tool.rawInput);
      const kind = tool.kind === "execute" ? "shell" : "network";
      return target === "" ? [] : [{ kind, target }];
    }
    default:
      return [];
  }
}

function permissionOperation(pending: PendingPermission): string {
  if (pending.externalOptions !== undefined) {
    const tool = pending.externalTool;
    switch (tool?.kind) {
      case "read":
        return operationForSubjectKind("read");
      case "edit":
      case "delete":
      case "move":
        return operationForSubjectKind("edit");
      case "execute":
        return operationForSubjectKind("shell");
      case "fetch":
        return operationForSubjectKind("network");
      case "other":
        return tool.title ?? (tool.name === undefined ? "操作" : toolMeta(tool.name).label);
      default:
        return tool?.kind === undefined ? "操作" : toolMeta(externalToolName(tool.kind)).label;
    }
  }
  return operationForSubjectKind(pending.subjects[0]?.kind, pending.toolName ?? "操作");
}

function permissionWhy(pending: PendingPermission): string {
  switch (pending.review?.verdict) {
    case "unsure":
      return "审查器交给你确认";
    case "block":
      return "审查器建议拒绝";
    case "allow":
      return "审查器认为可以执行";
    default:
      return "按权限规则需要确认";
  }
}

function permissionWhyKind(pending: PendingPermission): "unsure" | "block" | "allow" | "rule" {
  switch (pending.review?.verdict) {
    case "unsure":
      return "unsure";
    case "block":
      return "block";
    case "allow":
      return "allow";
    default:
      return "rule";
  }
}

function isDenyActionItem(item: PermissionActionItem): boolean {
  return item.kind === "option" && (item.option === "deny" || item.option === "deny_stop");
}

/** Lock only transport submission; the pending request remains owned by SessionView. */
function useReply<Reply>(send: (reply: Reply) => Promise<void>) {
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reply = async (value: Reply) => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError(null);
    try {
      await send(value);
    } catch (cause) {
      locked.current = false;
      setBusy(false);
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  return { reply, busy, error };
}

function ChatQuestions({ entry, hit }: { entry: ToolEntry; hit?: boolean | undefined }) {
  const chat = useContext(AssistantChatContext);
  const { reply, busy, error } = useReply(async (text: string) => {
    if ((await chat?.choose?.(text)) !== true) throw new Error("消息未发出");
  });
  const shown = askedQuestion(entry.target?.input ?? entry.input, entry.result?.output);
  const lines = assistantAnswers(entry.target?.input ?? entry.input, entry.result?.output);
  if (!lines.length) return null;
  return (
    <div className={"assistant-answer" + (hit ? " search-hit" : "")} data-session-seq={entry.seq}>
      {lines.map(({ role, text }, i) =>
        role === "user" ? (
          <article className="u" aria-label="用户回答" key={i}>
            <div className="u-body" tabIndex={chat?.phone ? 0 : undefined}>
              <div className="u-bubble">
                <div className="u-text">{text}</div>
              </div>
              <div className="u-actions">
                <CopyButton text={text} label="复制" />
              </div>
            </div>
          </article>
        ) : (
          <article
            className="a"
            aria-label="助理提问"
            key={i}
            tabIndex={chat?.phone ? 0 : undefined}
          >
            <div className="conversation-markdown">{text}</div>
            <div className="assistant-actions">
              <CopyButton text={text} label="复制" />
            </div>
          </article>
        ),
      )}
      {shown &&
        chat?.availableQuestions?.has(entry) &&
        shown.options.map((label, i) => (
          <button
            key={i}
            type="button"
            className="assistant-session assistant-option"
            disabled={busy || !chat.choose}
            onClick={() => void reply(label)}
          >
            {label}
          </button>
        ))}
      {error && <span role="alert">{error}</span>}
    </div>
  );
}

const appIconCache = new Map<string, string>();

export function shellHistoryFromView(
  entries: readonly ViewEntry[],
  ruleEligibleCalls?: ReadonlyMap<string, boolean>,
): PermissionSubject[] {
  const out: PermissionSubject[] = [];
  for (const entry of entries) {
    if (entry.kind !== "tool") continue;
    // 规则/Hook/用户等拒绝可能仅结算在 entry.resolution（deny 不发 tool.started）
    if (entry.resolution?.action === "deny" || entry.permission?.action === "deny") continue;

    const requested = ruleEligibleCalls?.get(entry.callId);
    if (requested === false) continue;

    const confirmed =
      requested === true ||
      // 曾由模式 Grant 放行：Core 已证实非 userOnly、非 forceAsk、非组合/高风险
      (entry.permission?.action === "allow" &&
        entry.permission.source === "grant" &&
        entry.permission.grant?.match === "pattern") ||
      (entry.resolution?.action === "allow" &&
        entry.resolution.source === "grant" &&
        entry.resolution.grant?.match === "pattern") ||
      // 规则直接放行（未经过人工 ask/userOnly 确认）
      (entry.permission?.action === "allow" &&
        entry.permission.source === "rule" &&
        entry.resolution?.requestId === undefined &&
        entry.resolution?.source !== "user");
    if (!confirmed) continue;

    for (const subject of entry.subjects) {
      if (subject.kind === "shell") out.push(subject);
    }
  }
  return out;
}

type PermissionActionItem =
  { kind: "option"; option: PermissionOption } | { kind: "rule"; label: string };

export function PermissionCard({
  pending,
  session,
  onRespond,
  source,
  primaryShortcut = true,
  cwd,
  shellKind,
  shellHistory,
  hidePersistentPermissions = false,
  resolveAppIcon,
  resolveSiteIcon,
}: {
  pending: PendingPermission;
  session?: Pick<RpcSession, "respondPermission"> | undefined;
  onRespond?: ((value: PermissionReply) => Promise<void>) | undefined;
  source?: { profile?: string | undefined; taskSummary?: string | undefined } | undefined;
  primaryShortcut?: boolean | undefined;
  cwd: string;
  shellKind?: string | undefined;
  shellHistory?: readonly PermissionSubject[] | undefined;
  hidePersistentPermissions?: boolean;
  resolveAppIcon?: ((app: ApplicationTarget) => Promise<string | undefined>) | undefined;
  resolveSiteIcon?: ((site: string) => Promise<string | undefined>) | undefined;
}) {
  const assistantCard = !!useContext(AssistantChatContext);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [rulePattern, setRulePattern] = useState<string | null>(null);
  const [inPhone, setInPhone] = useState(false);
  const sessionTitles = useContext(SessionTitlesContext);
  const [icons, setIcons] = useState<ReadonlyMap<string, string>>(() => new Map(appIconCache));
  const [siteIcons, setSiteIcons] = useState<ReadonlyMap<string, string>>(() => {
    const initial = new Map<string, string>();
    for (const s of pending.subjects) {
      if (s.kind !== "site") continue;
      const hit = cachedSiteIcon(s.target);
      if (typeof hit === "string") initial.set(s.target, hit);
    }
    return initial;
  });
  useEffect(() => {
    setFeedback(null);
    setRulePattern(null);
  }, [pending.requestId]);
  useEffect(() => {
    let alive = true;
    for (const s of pending.subjects) {
      if (s.kind !== "app") continue;
      if (s.app?.icon) {
        appIconCache.set(s.target, s.app.icon);
        continue;
      }
      if (appIconCache.has(s.target) || !resolveAppIcon || !s.app) continue;
      void resolveAppIcon(s.app).then((icon) => {
        if (!alive || !icon) return;
        appIconCache.set(s.target, icon);
        setIcons(new Map(appIconCache));
      });
    }
    return () => {
      alive = false;
    };
  }, [pending.subjects, resolveAppIcon]);
  useEffect(() => {
    let alive = true;
    for (const s of pending.subjects) {
      if (s.kind !== "site" || !s.target) continue;
      const hit = cachedSiteIcon(s.target);
      if (typeof hit === "string") {
        setSiteIcons((prev) =>
          prev.get(s.target) === hit ? prev : new Map(prev).set(s.target, hit),
        );
        continue;
      }
      if (hit === null || !resolveSiteIcon) continue;
      void resolveSiteIcon(s.target).then((icon) => {
        if (!alive || !icon) return;
        setSiteIcons((prev) =>
          prev.get(s.target) === icon ? prev : new Map(prev).set(s.target, icon),
        );
      });
    }
    return () => {
      alive = false;
    };
  }, [pending.subjects, resolveSiteIcon]);
  const { reply, busy, error } = useReply((value: PermissionReply) => {
    if (onRespond !== undefined) return onRespond(value);
    if (session === undefined) return Promise.reject(new Error("会话未连接"));
    return session.respondPermission(pending.requestId, value);
  });
  // 客户端可能比后台旧：不认识的选项跳过，不能让整张卡片抛错
  const known = pending.options.filter((option) => Object.hasOwn(permissionReplies, option));
  const options: PermissionOption[] = (
    known.length ? known : (["allow_once", "deny"] as PermissionOption[])
  ).filter(
    (option) =>
      !hidePersistentPermissions ||
      !["project", "always"].includes(permissionReplies[option].remember ?? ""),
  );
  const shellSubject =
    pending.subjects.length === 1 && pending.subjects[0]?.kind === "shell"
      ? pending.subjects[0]
      : undefined;
  const canTurnIntoRule =
    !hidePersistentPermissions &&
    !inPhone &&
    pending.ruleSuggestion !== undefined &&
    options.includes("allow_project") &&
    shellSubject !== undefined;
  const actionItems: PermissionActionItem[] = [];
  for (const option of options) {
    actionItems.push({ kind: "option", option });
    if (option === "allow_project" && canTurnIntoRule) {
      actionItems.push({ kind: "rule", label: "改成规则…" });
    }
  }
  const allowItems = actionItems.filter((item) => !isDenyActionItem(item));
  const denyItems = actionItems.filter((item) => isDenyActionItem(item));
  const orderedItems = [...allowItems, ...denyItems];
  const ruleValidation =
    rulePattern !== null && shellSubject !== undefined
      ? validateShellRulePattern(
          rulePattern,
          shellSubject.target,
          shellDialect(shellSubject.shell ?? shellKind),
        )
      : undefined;
  const matchedCommands = useMemo(() => {
    if (!ruleValidation?.ok || shellSubject === undefined) return [];
    const fallbackShell =
      shellSubject.shell !== undefined || shellKind === undefined
        ? shellSubject
        : { ...shellSubject, shell: shellKind };
    const list: string[] = [shellSubject.target];
    const seen = new Set<string>(list);
    for (const s of shellHistory ?? []) {
      if (list.length >= 5) break;
      if (seen.has(s.target)) continue;
      if (matchesShellPatternGrant(ruleValidation.pattern, s, fallbackShell)) {
        seen.add(s.target);
        list.push(s.target);
      }
    }
    return list;
  }, [ruleValidation, shellSubject, shellKind, shellHistory]);
  const actionItemsRef = useRef(orderedItems);
  actionItemsRef.current = orderedItems;
  const replyRef = useRef(reply);
  replyRef.current = reply;
  const setFeedbackRef = useRef(setFeedback);
  setFeedbackRef.current = setFeedback;
  const feedbackRef = useRef(feedback);
  feedbackRef.current = feedback;
  const rulePatternRef = useRef(rulePattern);
  rulePatternRef.current = rulePattern;
  const ruleSuggestionRef = useRef(pending.ruleSuggestion);
  ruleSuggestionRef.current = pending.ruleSuggestion;
  const pendingSubjectsRef = useRef(pending.subjects);
  pendingSubjectsRef.current = pending.subjects;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const primaryShortcutRef = useRef(primaryShortcut);
  primaryShortcutRef.current = primaryShortcut;
  const externalOptionsRef = useRef(pending.externalOptions);
  externalOptionsRef.current = pending.externalOptions;
  const cardRef = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    setInPhone(cardRef.current?.closest(".phone") != null);
  }, []);

  // 卡片挂载时若用户未在打字则拿走焦点：数字键/Esc 立刻可用（多卡并发时不抢已聚焦卡）
  useEffect(() => {
    if (!primaryShortcutRef.current) return;
    if (cardRef.current?.closest("[inert]") != null) return;
    if (document.activeElement?.closest(".ask") != null) return;
    if (isUserTyping()) return;
    cardRef.current?.focus({ preventScroll: assistantCard });
  }, [assistantCard]);

  // 数字键直选、Esc 直接拒绝（捕获阶段 + preventDefault，不与输入框中断冲突）。
  // Esc 只在以下情况让位：规则表单展开中先退回选项、目标在卡片内部（反馈 textarea 自己处理 Esc 返回选项）、
  // 或输入框的补全/菜单弹层开着（Esc 先关弹层）；焦点在输入框时 Esc 也直接拒绝。
  useEffect(() => {
    const editable = (target: EventTarget | null): boolean => isEditableTarget(target);
    const insideCard = (target: EventTarget | null): boolean =>
      target instanceof Node &&
      cardRef.current !== null &&
      target !== cardRef.current &&
      cardRef.current.contains(target);
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      // 设置区盖住会话时（会话区 inert）快捷键属于设置区
      if (cardRef.current?.closest("[inert]") != null) return;
      const activeAsk = document.activeElement?.closest(".ask") ?? null;
      if (activeAsk !== null && activeAsk !== cardRef.current) return;
      if (activeAsk === null && !primaryShortcutRef.current) return;
      if (externalOptionsRef.current !== undefined) {
        if (editable(event.target) || !/^[1-9]$/.test(event.key) || busyRef.current) return;
        const option = externalOptionsRef.current[Number(event.key) - 1];
        if (option === undefined) return;
        event.preventDefault();
        void replyRef.current({
          decision: option.kind?.startsWith("allow") ? "allow" : "deny",
          externalOptionId: option.optionId,
        });
        return;
      }
      if (event.key === "Escape") {
        if (rulePatternRef.current !== null) {
          if (!busyRef.current) {
            event.preventDefault();
            setRulePattern(null);
            cardRef.current?.focus();
          }
          return;
        }
        if (!assistantCard && insideCard(event.target)) return;
        if (document.querySelector('[role="menu"], .composer-popup') !== null) return;
        event.preventDefault();
        void replyRef.current({ decision: "deny" });
        return;
      }
      if (feedbackRef.current !== null || rulePatternRef.current !== null) return;
      if (editable(event.target)) return;
      const digit = /^[1-9]$/.exec(event.key);
      if (digit === null) return;
      const item = actionItemsRef.current[Number(digit[0]) - 1];
      if (item === undefined) return;
      event.preventDefault();
      if (item.kind === "rule") {
        const suggestion = ruleSuggestionRef.current;
        if (suggestion !== undefined) setRulePattern(suggestion.pattern);
        return;
      }
      const option = item.option;
      const allApp =
        pendingSubjectsRef.current.length > 0 &&
        pendingSubjectsRef.current.every(
          (subject) => subject.kind === "app" || subject.kind === "site",
        );
      if (!assistantCard && option === "deny" && !allApp) {
        setFeedbackRef.current("");
      } else {
        void replyRef.current(permissionReplies[option]);
      }
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => {
      window.removeEventListener("keydown", onKey, { capture: true });
    };
  }, []);

  const operation = pending.subjects[0]?.builtinAction ?? permissionOperation(pending);
  const why = permissionWhy(pending);
  const whyKind = permissionWhyKind(pending);
  const sourceText = [source?.profile, source?.taskSummary]
    .filter((part): part is string => part !== undefined && part !== "")
    .join(" · ");
  const hover =
    pending.externalOptions === undefined
      ? [pending.reason, pending.review?.reason].filter(Boolean).join("；")
      : undefined;
  const subjects =
    pending.externalOptions === undefined
      ? pending.subjects
      : externalPermissionSubjects(pending.externalTool);
  const networks = pending.subjects.filter((subject) => subject.kind === "network");
  const renderActionButton = (item: PermissionActionItem, allowIndex?: number) => {
    if (item.kind === "rule") {
      return (
        <Button
          key="turn_into_rule"
          variant="default"
          disabled={busy}
          onClick={() => {
            if (pending.ruleSuggestion !== undefined) {
              setRulePattern(pending.ruleSuggestion.pattern);
            }
          }}
        >
          {item.label}
        </Button>
      );
    }
    const option = item.option;
    const label =
      assistantCard && option === "allow_once"
        ? "允许"
        : option === "allow_always" &&
            (pending.subjects[0]?.kind === "app" || pending.subjects[0]?.kind === "site")
          ? `始终允许 ${pending.subjects[0].app?.name ?? pending.subjects[0].target}`
          : option === "allow_session" && networks.length
            ? `本会话允许访问 ${networks.map((subject) => subject.target).join("、")}`
            : permissionLabels[option];
    const variant =
      allowIndex === 0
        ? "primary"
        : option === "deny_stop"
          ? "danger-text"
          : option === "deny"
            ? "ghost"
            : "default";
    return (
      <Button
        key={option}
        variant={variant}
        disabled={busy}
        onClick={() => {
          if (
            !assistantCard &&
            option === "deny" &&
            !(
              pending.subjects.length > 0 &&
              pending.subjects.every((subject) => subject.kind === "app" || subject.kind === "site")
            )
          )
            setFeedback("");
          else void reply(permissionReplies[option]);
        }}
      >
        {label}
      </Button>
    );
  };
  return (
    <section className="ask v2" aria-label="权限确认" aria-busy={busy} tabIndex={-1} ref={cardRef}>
      <div className="ask-t" title={hover}>
        <Icon name="safe_shield" size={ICON_MD} className="ask-ico" />
        <span className="ask-op">{operation}</span>
        {sourceText !== "" && (
          <span className="ask-source" title={sourceText}>
            {sourceText}
          </span>
        )}
        {pending.externalOptions === undefined && (!assistantCard || pending.review) && (
          <span className={`ask-why ask-why-${whyKind}`}>
            <span className="ask-why-dot" aria-hidden="true" />
            {why}
          </span>
        )}
      </div>
      {assistantCard && pending.review?.reason && <div>{pending.review.reason}</div>}
      {subjects.length > 0 ? (
        <ul className="ask-subjects">
          {subjects.map((subject, index) => {
            if (subject.kind === "site") {
              const rawPath = (subject.detail ?? "").split(/[?#]/u)[0]?.trim() ?? "";
              const sitePath = rawPath === "" || rawPath === "/" ? "" : rawPath;
              const icon = siteIcons.get(subject.target);
              return (
                <li key={index} className="ask-app ask-site">
                  <span
                    className="app-ic"
                    style={{
                      background: icon ? "transparent" : badgeColorOf(subject.target),
                    }}
                  >
                    {icon ? <img src={icon} alt="" /> : (subject.target[0] ?? "W").toUpperCase()}
                  </span>
                  <span className="app-name" title={subject.target}>
                    {subject.target}
                  </span>
                  {sitePath !== "" && (
                    <span className="title" title={sitePath}>
                      {sitePath}
                    </span>
                  )}
                </li>
              );
            }
            if (subject.kind === "app") {
              const name = subject.appUnresolved
                ? subject.app?.pid !== undefined
                  ? `PID ${subject.app.pid}`
                  : /^PID \d+$/u.test(subject.target)
                    ? subject.target
                    : "操作软件"
                : (subject.app?.name ?? subject.target);
              const title = subject.app?.title ?? subject.detail;
              const icon = subject.app?.icon ?? icons.get(subject.target);
              return (
                <li key={index} className="ask-app">
                  <span className="app-ic" style={{ background: icon ? "transparent" : "#1f7a46" }}>
                    {icon ? <img src={`data:image/png;base64,${icon}`} alt="" /> : (name[0] ?? "A")}
                  </span>
                  <span className="app-name">{name}</span>
                  {!subject.appUnresolved &&
                    !subject.app?.packageFamilyName &&
                    subject.target !== name && <span className="exe">{subject.target}</span>}
                  {title !== undefined && title !== "" && <span className="title">{title}</span>}
                </li>
              );
            }
            if (subject.builtinAccess === "write")
              return (
                <li key={index} className="ask-preview">
                  {subject.detail}
                </li>
              );
            if (
              subject.kind === "schedule" ||
              subject.kind === "assistant" ||
              subject.kind === "session"
            ) {
              const label =
                subject.kind === "session"
                  ? sessionSubjectLabel(subject.target, subject.detail, sessionTitles)
                  : subject.target;
              const detail =
                subject.kind === "session" && subject.detail !== undefined
                  ? sessionSubjectDetail(subject.target, subject.detail, label)
                  : subject.detail;
              return (
                <li key={index} className="ask-schedule">
                  <span className="ask-target">{label}</span>
                  {detail !== undefined && detail !== "" ? <FoldedPlainText text={detail} /> : null}
                </li>
              );
            }
            if (subject.kind === "shell") {
              const prefix = `${subject.shell ?? shellKind ?? "shell"} › `;
              const tail =
                subject.resolved !== undefined && subject.resolved !== subject.target
                  ? `${subject.target} → ${subject.resolved}`
                  : subject.target;
              const full = `${prefix}${tail}`;
              return (
                <li key={index} title={subject.detail ?? full}>
                  <span className="ask-sh">{prefix}</span>
                  {tail}
                </li>
              );
            }
            const shown =
              subject.kind === "network" ? subject.target : displayPath(subject.target, cwd);
            const full =
              subject.resolved !== undefined && subject.resolved !== subject.target
                ? `${shown} → ${subject.resolved}`
                : shown;
            return (
              <li key={index} title={subject.detail ?? full}>
                {full}
              </li>
            );
          })}
        </ul>
      ) : null}
      {pending.externalOptions !== undefined ? (
        <div className="ask-actions">
          {pending.externalOptions.map((option) => (
            <Button
              key={option.optionId}
              variant={
                option.kind === "allow_once"
                  ? "primary"
                  : option.kind === "reject_once"
                    ? "ghost"
                    : "default"
              }
              disabled={busy}
              onClick={() => {
                void reply({
                  decision: option.kind?.startsWith("allow") ? "allow" : "deny",
                  externalOptionId: option.optionId,
                });
              }}
            >
              {externalPermissionLabels[option.kind ?? ""] ?? option.name}
            </Button>
          ))}
        </div>
      ) : rulePattern !== null ? (
        <form
          className="ask-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!ruleValidation?.ok || busy) return;
            void reply({
              decision: "allow",
              remember: "pattern",
              pattern: ruleValidation.pattern,
            });
          }}
        >
          <label>
            命令规则
            <input
              autoFocus
              className={`input mono ask-rule-input${ruleValidation?.ok ? "" : " invalid"}`}
              value={rulePattern}
              disabled={busy}
              onChange={(event) => {
                setRulePattern(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !busy) {
                  event.preventDefault();
                  setRulePattern(null);
                  cardRef.current?.focus();
                }
              }}
            />
          </label>
          {ruleValidation?.ok ? (
            <ul className="ask-rule-matches">
              {matchedCommands.map((cmd) => (
                <li key={cmd}>
                  <Icon name="check" size={12} />
                  <span>{cmd}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="ask-rule-err" role="alert">
              {ruleValidation?.message}
            </p>
          )}
          <div className="ask-actions">
            <Button type="submit" variant="primary" disabled={busy || !ruleValidation?.ok}>
              允许并保存
            </Button>
            <Button
              disabled={busy}
              onClick={() => {
                setRulePattern(null);
                cardRef.current?.focus();
              }}
            >
              返回
            </Button>
          </div>
        </form>
      ) : feedback === null ? (
        <div className="ask-actions">
          {allowItems.map((item, index) => renderActionButton(item, index))}
          {denyItems.length > 0 ? (
            <div className="ask-actions-deny">
              {denyItems.map((item) => renderActionButton(item))}
            </div>
          ) : null}
        </div>
      ) : (
        <form
          className="ask-form"
          onSubmit={(event) => {
            event.preventDefault();
            const value = feedback.trim();
            void reply({ decision: "deny", ...(value ? { feedback: value } : {}) });
          }}
        >
          <label>
            拒绝反馈（可选）
            <textarea
              autoFocus
              value={feedback}
              disabled={busy}
              onChange={(event) => {
                setFeedback(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !busy) {
                  event.preventDefault();
                  setFeedback(null);
                }
              }}
            />
          </label>
          <div className="ask-actions">
            <Button type="submit" disabled={busy}>
              发送拒绝
            </Button>
            <Button
              disabled={busy}
              onClick={() => {
                setFeedback(null);
              }}
            >
              返回
            </Button>
          </div>
        </form>
      )}
      {busy && pending.externalOptions === undefined ? (
        <p className="conversation-review" role="status">
          等待后台确认选择…
        </p>
      ) : null}
      {error ? (
        <p className="conversation-error" role="alert">
          发送失败：{error}
        </p>
      ) : null}
    </section>
  );
}

interface AnswerDraft {
  selected: string[];
  /** 选项题的「其他」输入：null = 未启用（该行是按钮），字符串 = 已就地变成输入框 */
  other: string | null;
  /** 自由文本题的输入（options 为空时） */
  text: string;
  declined: boolean;
  attachments?: AttachmentInput[];
}

const OTHER_TEXT_LIMIT = 2000;
const SINGLE_AUTO_NEXT_MS = 200;
/** 「其他」/自由文本多行框高度上限：约 8 行（8 * 20px + 上下内边距），再多在框内滚动 */
const OTHER_MAX_HEIGHT = 164;
const FREE_MAX_HEIGHT = 176;

function resizeQuestionTextarea(
  el: HTMLTextAreaElement | null,
  maxHeight = OTHER_MAX_HEIGHT,
): void {
  if (el === null) return;
  el.style.height = "auto";
  if (el.scrollHeight > 0) {
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
    el.style.overflowY = el.scrollHeight > maxHeight ? "auto" : "hidden";
  }
}

export function QuestionCard({
  pending,
  session,
  attachmentLimit,
  autoFocus = true,
}: {
  pending: PendingQuestion;
  session: RpcSession;
  attachmentLimit?: number;
  autoFocus?: boolean;
}) {
  const questions = pending.questions;
  const [drafts, setDrafts] = useState<AnswerDraft[]>(() =>
    questions.map(() => ({ selected: [], other: null, text: "", declined: false })),
  );
  const [cur, setCur] = useState(0);
  const { reply, busy, error } = useReply(async (value: QuestionReply) => {
    const bytes = value.answers.reduce(
      (sum, answer) =>
        sum +
        ("declined" in answer
          ? 0
          : (answer.attachments ?? []).reduce((n, file) => n + file.data.byteLength, 0)),
      0,
    );
    if (attachmentLimit !== undefined && bytes > attachmentLimit) throw new Error("附件过大");
    await session.respondQuestion(pending.requestId, value);
  });
  const cardRef = useRef<HTMLElement>(null);
  const otherRef = useRef<HTMLTextAreaElement | null>(null);
  const freeRef = useRef<HTMLTextAreaElement | null>(null);
  const attachmentInput = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
    },
    [],
  );

  const addAnswerFiles = async (files: File[]) => {
    const at = stateRef.current.index;
    const attachments = await Promise.all(
      files.map(async (file) => ({
        data: new Uint8Array(await file.arrayBuffer()),
        mimeType: file.type || "application/octet-stream",
        label: file.name,
        source: "answer" as const,
      })),
    );
    setDrafts((prev) =>
      prev.map((item, i) =>
        i === at
          ? { ...item, declined: false, attachments: [...(item.attachments ?? []), ...attachments] }
          : item,
      ),
    );
  };
  const index = Math.min(cur, Math.max(questions.length - 1, 0));
  const question = questions[index];
  const draft = drafts[index];
  const last = index === questions.length - 1;
  const isAnswered = (item: AnswerDraft): boolean =>
    item.declined ||
    item.selected.length > 0 ||
    (item.other ?? "").trim() !== "" ||
    item.text.trim() !== "" ||
    (item.attachments?.length ?? 0) > 0;
  const allAnswered =
    questions.length > 0 &&
    questions.every((item, itemIndex) => {
      const itemDraft = drafts[itemIndex];
      return itemDraft !== undefined && isAnswered(itemDraft);
    });

  // 窗口级快捷键经 ref 读最新状态（PermissionCard 同一手法，避免闭包过期）
  const stateRef = useRef({ index, last, busy });
  stateRef.current = { index, last, busy };
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const questionsRef = useRef(questions);
  questionsRef.current = questions;
  const allRef = useRef(allAnswered);
  allRef.current = allAnswered;
  const replyRef = useRef(reply);
  replyRef.current = reply;
  const chooseRef = useRef<(option: number) => void>(() => undefined);
  const nextRef = useRef<() => void>(() => undefined);

  const go = (next: number): void => {
    clearTimeout(timer.current);
    timer.current = undefined;
    setCur(next);
  };

  const choose = (option: number): void => {
    const at = stateRef.current.index;
    if (stateRef.current.busy) return;
    const current = draftsRef.current[at];
    const currentQuestion = questionsRef.current[at];
    if (current === undefined || currentQuestion === undefined) return;
    if ((currentQuestion.options?.length ?? 0) === 0) return;
    const count = currentQuestion.options?.length ?? 0;
    if (option < 0 || option > count) return;
    clearTimeout(timer.current);
    timer.current = undefined;
    if (option === count) {
      if (currentQuestion.allowText === false) return;
      // 「其他」行：点一次就地变成输入框；单选同时清掉已选
      if (current.other !== null) return;
      setDrafts((prev) =>
        prev.map((item, itemIndex) =>
          itemIndex === at
            ? {
                ...item,
                declined: false,
                other: "",
                ...(currentQuestion.multiSelect ? {} : { selected: [] }),
              }
            : item,
        ),
      );
      return;
    }
    const label = currentQuestion.options?.[option]?.label;
    if (label === undefined) return;
    if (currentQuestion.multiSelect === true) {
      setDrafts((prev) =>
        prev.map((item, itemIndex) => {
          if (itemIndex !== at) return item;
          const on = item.selected.includes(label);
          return {
            ...item,
            declined: false,
            attachments: [],
            selected: on
              ? item.selected.filter((entry) => entry !== label)
              : [...item.selected, label],
          };
        }),
      );
      return;
    }
    setDrafts((prev) =>
      prev.map((item, itemIndex) =>
        itemIndex === at
          ? { ...item, declined: false, selected: [label], other: null, attachments: [] }
          : item,
      ),
    );
    // 单选选中即 200ms 后自动下一题；末题停留等提交
    if (at < questionsRef.current.length - 1) {
      const target = at + 1;
      timer.current = window.setTimeout(() => {
        timer.current = undefined;
        setCur(target);
      }, SINGLE_AUTO_NEXT_MS);
    }
  };
  chooseRef.current = choose;

  const handleNext = (): void => {
    if (stateRef.current.busy) return;
    const list = questionsRef.current;
    const current = draftsRef.current;
    if (stateRef.current.index < list.length - 1) {
      go(stateRef.current.index + 1);
      return;
    }
    if (!allRef.current) return;
    const answers: QuestionReply["answers"] = current.map((item, itemIndex) => {
      if (item.declined) return { declined: true as const };
      const itemQuestion = list[itemIndex];
      const extra =
        itemQuestion !== undefined && (itemQuestion.options?.length ?? 0) > 0
          ? (item.other ?? "").trim()
          : item.text.trim();
      return {
        selected: item.selected,
        ...(extra !== "" ? { text: extra } : {}),
        ...(item.attachments?.length ? { attachments: item.attachments } : {}),
      };
    });
    void replyRef.current({ answers });
  };
  nextRef.current = handleNext;

  const toggleDecline = (): void => {
    const at = stateRef.current.index;
    if (stateRef.current.busy) return;
    if (draftsRef.current[at] === undefined) return;
    clearTimeout(timer.current);
    timer.current = undefined;
    const declining = !draftsRef.current[at].declined;
    if (!declining) {
      setDrafts((prev) =>
        prev.map((item, itemIndex) => (itemIndex === at ? { ...item, declined: false } : item)),
      );
      return;
    }
    setDrafts((prev) =>
      prev.map((item, itemIndex) =>
        itemIndex === at ? { ...item, declined: true, selected: [], other: null, text: "" } : item,
      ),
    );
  };

  const [allowMountFocus] = useState(() => autoFocus && !isUserTyping());
  const focusedIndexRef = useRef<number | null>(null);
  // 挂载时若用户未在打字则拿走焦点（PermissionCard 同样）：数字键立刻可用；
  // 用户已经在答题、切到下一题时照旧把焦点移到新题输入或卡片。
  useEffect(() => {
    const isInitial = focusedIndexRef.current === null || focusedIndexRef.current === index;
    focusedIndexRef.current = index;
    if (isInitial && !allowMountFocus) return;
    if (cardRef.current?.closest("[inert]") != null) return;
    const current = draftsRef.current[stateRef.current.index];
    const currentQuestion = questionsRef.current[stateRef.current.index];
    if (current === undefined || currentQuestion === undefined) return;
    const input = cardRef.current?.querySelector<HTMLElement>("input, textarea");
    if (input) input.focus();
    else cardRef.current?.focus();
  }, [index, allowMountFocus]);

  useEffect(() => {
    resizeQuestionTextarea(otherRef.current, OTHER_MAX_HEIGHT);
    resizeQuestionTextarea(freeRef.current, FREE_MAX_HEIGHT);
  }, [index, draft?.other, draft?.text]);

  // 数字键直选、Enter 下一题/提交：可编辑目标里数字键留给输入；IME 组合中不触发；
  // Shift+Enter 在多行输入里换行；Esc 不处理，留给全局（输入框中断）。设置区盖住时（inert）不响应。
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.isComposing || composingRef.current) return;
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- 旧 IME 用 keyCode 229 标记组合中
      if ((event as KeyboardEvent & { keyCode?: number }).keyCode === 229) return;
      if (cardRef.current?.closest("[inert]") != null) return;
      if (document.querySelector('[role="menu"], .composer-popup') !== null) return;
      if (stateRef.current.busy) return;
      const at = stateRef.current.index;
      const currentQuestion = questionsRef.current[at];
      if (currentQuestion === undefined) return;
      const target = event.target;
      const editable = isEditableTarget(target);
      const inside = target instanceof Node && (cardRef.current?.contains(target) ?? false);
      if (/^[1-9]$/.test(event.key)) {
        if (editable) return;
        const count =
          (currentQuestion.options?.length ?? 0) + (currentQuestion.allowText === false ? 0 : 1);
        if ((currentQuestion.options?.length ?? 0) === 0) return;
        const option = Number(event.key) - 1;
        if (option >= count) return;
        event.preventDefault();
        chooseRef.current(option);
        return;
      }
      if (event.key === "Enter") {
        // 卡片外的可编辑区（状态栏搜索等）的 Enter 不抢
        if (editable && !inside) return;
        if (event.shiftKey) return;
        event.preventDefault();
        nextRef.current();
      }
      if (event.key === "Escape" && currentQuestion.externalMarkdown) {
        event.preventDefault();
        void replyRef.current({ answers: questionsRef.current.map(() => ({ declined: true })) });
        return;
      }
      if (event.key === "Escape" && editable && inside) {
        event.preventDefault();
        cardRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => {
      window.removeEventListener("keydown", onKey, { capture: true });
    };
  }, []);

  if (question === undefined || draft === undefined) return null;
  const multi = question.multiSelect === true;
  const options = question.options ?? [];
  const otherOn = draft.other !== null;
  const allowOther = question.allowText !== false;
  const total = options.length + (allowOther ? 1 : 0);
  const canAttach =
    question.allowAttachments !== false &&
    (options.length === 0 || (otherOn && draft.selected.length === 0));
  const attachmentRow =
    canAttach && (draft.attachments?.length ?? 0) > 0 ? (
      <div className="qattachments">
        {(draft.attachments ?? []).map((file, i) => (
          <span className="fcard" key={i}>
            <span className="ficon" aria-hidden="true">
              {fileIconText(file.label ?? "")}
            </span>
            <span className="fname">{file.label}</span>
            <span className="fsize">{formatBytes(file.data.byteLength)}</span>
            <button
              type="button"
              aria-label={`移除 ${file.label}`}
              disabled={busy}
              onClick={() => {
                setDrafts((prev) =>
                  prev.map((item, at) =>
                    at === index
                      ? { ...item, attachments: item.attachments?.filter((_, n) => n !== i) ?? [] }
                      : item,
                  ),
                );
              }}
            >
              <Icon name="close" size={ICON_SM} />
            </button>
          </span>
        ))}
      </div>
    ) : null;
  return (
    <section className="qcard" aria-label="提问" aria-busy={busy} tabIndex={-1} ref={cardRef}>
      <div className="qhead">
        <span className="qmark" aria-hidden="true">
          ?
        </span>
        <span className="qlabel">
          {question.externalMarkdown ? question.header : "需要你回答"}
          {questions.length > 1 && (
            <span className="muted-value">
              {index + 1}/{questions.length}
            </span>
          )}
        </span>
        {questions.length > 1 ? (
          <div className="tabs" role="tablist" aria-label="问题列表">
            {questions.map((item, itemIndex) => {
              const itemDraft = drafts[itemIndex];
              const mark =
                itemDraft === undefined ? null : itemDraft.declined ? (
                  <span className="skip" aria-label="已拒绝回答">
                    —
                  </span>
                ) : itemDraft.selected.length > 0 ||
                  (itemDraft.other ?? "").trim() !== "" ||
                  itemDraft.text.trim() !== "" ? (
                  <span className="ok" aria-label="已回答">
                    ✓
                  </span>
                ) : null;
              return (
                <button
                  key={itemIndex}
                  type="button"
                  className="tab"
                  role="tab"
                  aria-selected={itemIndex === index}
                  disabled={busy}
                  onClick={() => {
                    go(itemIndex);
                  }}
                >
                  {item.header ?? `第${itemIndex + 1}题`}
                  {mark}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
      <div
        className="qbody"
        onDragOver={(event) => {
          if (canAttach) event.preventDefault();
        }}
        onDrop={(event) => {
          if (canAttach && !busy) {
            event.preventDefault();
            void addAnswerFiles(Array.from(event.dataTransfer.files));
          }
        }}
        onPaste={(event) => {
          const files = Array.from(event.clipboardData.files);
          if (canAttach && !busy && files.length) {
            event.preventDefault();
            void addAnswerFiles(files);
          }
        }}
      >
        {question.externalMarkdown ? (
          <div className="q-external">
            <Markdown text={question.question} openUrl={() => undefined} />
          </div>
        ) : (
          <p className="qtext">{question.question}</p>
        )}
        {multi && options.length > 0 ? <p className="qsub">可多选</p> : null}
        {options.length === 0 ? (
          <div>
            {attachmentRow}
            <textarea
              ref={freeRef}
              className="free"
              rows={1}
              aria-label={`${question.question} · 回答`}
              placeholder="输入回答"
              value={draft.text}
              disabled={busy}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
              }}
              onChange={(event) => {
                const value = Array.from(event.target.value).slice(0, OTHER_TEXT_LIMIT).join("");
                setDrafts((prev) =>
                  prev.map((item, itemIndex) =>
                    itemIndex === index ? { ...item, text: value, declined: false } : item,
                  ),
                );
              }}
            />
          </div>
        ) : (
          <div className={`opts${multi ? " multi" : ""}`} role={multi ? "group" : "radiogroup"}>
            {options.map((option, optionIndex) => {
              const on = draft.selected.includes(option.label);
              const recommended = option.label.endsWith("（推荐）");
              const display = recommended ? option.label.slice(0, -4) : option.label;
              return (
                <button
                  key={option.label}
                  type="button"
                  className="opt"
                  role={multi ? "checkbox" : "radio"}
                  aria-checked={on}
                  disabled={busy}
                  onClick={() => {
                    choose(optionIndex);
                  }}
                >
                  <span className="key" aria-hidden="true">
                    {optionIndex + 1}
                  </span>
                  <span className="lab">
                    <span>
                      {display}
                      {recommended ? (
                        <Badge variant="accent" className="rec">
                          推荐
                        </Badge>
                      ) : null}
                    </span>
                    {option.description ? <small>{option.description}</small> : null}
                  </span>
                  <span className="tick" aria-hidden="true">
                    ✓
                  </span>
                </button>
              );
            })}
            {allowOther &&
              (otherOn ? (
                <div className="opt" role={multi ? "checkbox" : "radio"} aria-checked="true">
                  <span className="key" aria-hidden="true">
                    {total}
                  </span>
                  <span className="lab">
                    {attachmentRow}
                    <textarea
                      ref={otherRef}
                      className="other-in"
                      rows={1}
                      autoFocus
                      aria-label={`${question.question} · 其他`}
                      placeholder="自己输入…"
                      value={draft.other ?? ""}
                      disabled={busy}
                      onCompositionStart={() => {
                        composingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        composingRef.current = false;
                      }}
                      onChange={(event) => {
                        const value = Array.from(event.target.value)
                          .slice(0, OTHER_TEXT_LIMIT)
                          .join("");
                        setDrafts((prev) =>
                          prev.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, other: value, declined: false } : item,
                          ),
                        );
                      }}
                    />
                  </span>
                  <span className="tick" aria-hidden="true">
                    ✓
                  </span>
                </div>
              ) : (
                <button
                  type="button"
                  className="opt"
                  role={multi ? "checkbox" : "radio"}
                  aria-checked="false"
                  disabled={busy}
                  onClick={() => {
                    choose(options.length);
                  }}
                >
                  <span className="key" aria-hidden="true">
                    {total}
                  </span>
                  <span className="lab">
                    <span className="other-placeholder">其他…</span>
                  </span>
                  <span className="tick" aria-hidden="true">
                    ✓
                  </span>
                </button>
              ))}
          </div>
        )}
      </div>
      <div className="qfoot">
        {canAttach && (
          <>
            <input
              ref={attachmentInput}
              type="file"
              multiple
              hidden
              aria-label="回答附件"
              disabled={busy}
              onChange={(event) => {
                void addAnswerFiles(Array.from(event.target.files ?? []));
                event.target.value = "";
              }}
            />
            <IconButton
              aria-label="添加文件"
              title="添加文件"
              disabled={busy}
              onClick={() => attachmentInput.current?.click()}
            >
              <Icon name="attachment" size={ICON_MD} />
            </IconButton>
          </>
        )}
        {question.externalMarkdown ? (
          <Button
            size="sm"
            disabled={busy}
            onClick={() =>
              void replyRef.current({ answers: questions.map(() => ({ declined: true })) })
            }
          >
            取消
          </Button>
        ) : (
          <button type="button" className="link" disabled={busy} onClick={toggleDecline}>
            {draft.declined ? "撤销拒绝回答" : "拒绝回答"}
          </button>
        )}
        <KeyHint
          className="hint"
          groups={[
            ...(options.length > 0
              ? [{ keys: ["1", String(Math.min(total, 9))], range: true, label: "选择" }]
              : []),
            { keys: ["Enter"], label: last ? "提交" : "下一题" },
          ]}
        />
        <span className="sp" />
        {index > 0 ? (
          <Button
            size="sm"
            disabled={busy}
            onClick={() => {
              go(index - 1);
            }}
          >
            上一题
          </Button>
        ) : null}
        <Button
          variant="primary"
          size="sm"
          disabled={busy || (last && !allAnswered)}
          onClick={handleNext}
        >
          {last ? "提交" : "下一题"}
        </Button>
      </div>
      {busy ? (
        <p className="conversation-review" role="status">
          正在发送回答…
        </p>
      ) : null}
      {error ? (
        <p className="conversation-error" role="alert">
          发送失败：{error}
        </p>
      ) : null}
    </section>
  );
}

function EnsembleEndedRow({ ensemble }: { ensemble: EnsembleView }) {
  const [open, setOpen] = usePersistedToggle(`ensemble-ended:${ensemble.createdSeq}`, false);
  const unmerged = ensemble.unmerged ?? [];
  const hasUnmerged = unmerged.length > 0;
  return (
    <article className="tool ensemble-ended-row" data-session-seq={ensemble.endedSeq}>
      <details className="tool-details" open={open}>
        <ToolLine
          open={open}
          disabled={!hasUnmerged}
          label="结束"
          arg={{ name: ensemble.title, dir: "", title: ensemble.title }}
          status={null}
          onToggle={() => {
            setOpen((current) => !current);
          }}
        />
        {hasUnmerged && open ? (
          <div className="tool-body">
            <ul className="ensemble-unmerged-list">
              {unmerged.map((item) => (
                <li key={item.name}>
                  <span className="ensemble-who">{`@${item.name}`}</span> <code>{item.branch}</code>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </details>
    </article>
  );
}

export interface ScrollToSessionSeqParams {
  seq: number;
  entries: readonly ViewEntry[];
  entryKeys: readonly string[];
  measuredHeights: ReadonlyMap<string, number>;
  hidden?: ReadonlySet<string> | undefined;
  scrollEl: HTMLDivElement | null;
  virtualize: boolean;
  followRef: { current: boolean };
  previousTopRef: { current: number };
  anchorRef: { current: { key: string; topInViewport: number } | null };
  setFollowing: (following: boolean) => void;
  setVirtualRange: (updater: (prev: VirtualRange) => VirtualRange) => void;
}

/**
 * 跨会话搜索、会话内搜索与轮次导航共用的跳转定位函数：
 * 关闭粘底跟随，虚拟化时按估算偏移定位 scrollTop 并把目标条目纳入渲染窗口。
 */
export function scrollToSessionSeq(params: ScrollToSessionSeqParams): boolean {
  const {
    seq,
    entries,
    entryKeys,
    measuredHeights,
    scrollEl,
    virtualize,
    followRef,
    previousTopRef,
    anchorRef,
    setFollowing,
    setVirtualRange,
  } = params;
  followRef.current = false;
  setFollowing(false);
  anchorRef.current = null;
  if (!virtualize) return true;
  const targetIndex = entries.findIndex((entry) => matchesSearchSeq(entry, seq));
  if (targetIndex < 0) return false;
  const currentOffsets = buildVirtualOffsets(entries, entryKeys, measuredHeights, params.hidden);
  const measuredViewport = scrollEl?.clientHeight ?? 0;
  const viewportHeight = measuredViewport > 0 ? measuredViewport : DEFAULT_VIEWPORT_HEIGHT;
  const estScrollTop = Math.max(0, (currentOffsets[targetIndex] ?? 0) - viewportHeight / 2);
  if (scrollEl) {
    scrollEl.scrollTop = estScrollTop;
    previousTopRef.current = scrollEl.scrollTop;
  }
  const nextRange = computeVirtualRange({
    offsets: currentOffsets,
    count: entries.length,
    scrollTop: estScrollTop,
    viewportHeight,
    followBottom: false,
  });
  const clamped: VirtualRange = {
    start: Math.min(nextRange.start, targetIndex),
    end: Math.max(nextRange.end, targetIndex),
  };
  setVirtualRange((prev) =>
    prev.start === clamped.start && prev.end === clamped.end ? prev : clamped,
  );
  return true;
}

function renderMark(mark: TimelineMark) {
  if (mark.kind === "date")
    return (
      <div key={mark.key} className="assistant-date">
        {mark.label}
      </div>
    );
  return (
    <article key={mark.key} className="a assistant-notification-bubble" aria-label="助理消息">
      {notificationBubbleText(mark.event.payload)}
    </article>
  );
}
/** 同一轮已有简报卡片时，通知记录不再单列 */
function inBriefing(mark: TimelineMark, plan: ChatPlan | undefined): boolean {
  if (mark.kind !== "notified") return false;
  const { turnId } = mark.event;
  return (
    turnId !== undefined &&
    plan?.groups.some((group) => group.briefing && group.turnIds.has(turnId)) === true
  );
}
function isChatInput(item: PendingInputItem) {
  return (
    (item.mode === "steer" || item.mode === "queue") &&
    !item.schedule &&
    item.origin !== "schedule" &&
    !item.openArtifactWake
  );
}
function triggerRow(entry: UserEntry, hit: boolean) {
  return (
    <div data-session-seq={entry.seq} className={"assistant-event" + (hit ? " search-hit" : "")}>
      <Icon name="time" size={ICON_SM} />
      {entry.schedule && triggerText(entry.schedule)}
    </div>
  );
}
function ConversationContent({
  assistantHistory: history,
  assistantChat: chat,
  remote,
  session,
  view,
  openUrl,
  cwd,
  shellKind,
  subagentLinks,
  sessionTitles,
  pageRow,
  ensembleRow,
  ruleEligibleCalls,
  subscribeEvents,
  images,
  busy,
  onResubmit,
  pickImages,
  onQuote,
  onApprovePlan,
  onFork,
  forkLatestOnly,
  fileLinks,
  turnChanges,
  onRewindFiles,
  loadChangeDiff,
  onViewChanges,
  ensembleRecipientLabel,
  hidePersistentPermissions,
  hideRequests = false,
  suspendRequests = false,
  backendUnavailable = false,
  openWarnings,
  readOnly,
  scheduleSource,
  searchTarget,
  resolveAppIcon,
  resolveSiteIcon,
  localEntries = [],
  entryKey,
  onOpenEnsembleMember,
  onOpenSuiteThread,
  onOpenSession,
  virtualize = false,
  enableFind = false,
  enableTurnNav = false,
  turnNavHidden = false,
  compaction,
}: ContentProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const previousTop = useRef(0);
  const [following, setFollowing] = useState(true);
  const [highlightedSeq, setHighlightedSeq] = useState<number | undefined>();
  const [quoteSelection, setQuoteSelection] = useState<QuoteSelectionAnchor | null>(null);
  const quoteBtnRef = useRef<HTMLButtonElement>(null);
  const quoteDismissedRef = useRef(false);
  const [quoteFlash, setQuoteFlash] = useState<{
    seq: number;
    text: string;
    nonce: number;
    mode: "message" | "text";
  } | null>(null);
  const quoteFlashNonceRef = useRef(0);
  const quotable = onQuote !== undefined && readOnly === undefined;
  const paused = backendUnavailable || suspendRequests || readOnly?.frozen === true;
  const externalWaiting =
    view.pendingPermission !== undefined ||
    view.pendingQuestion !== undefined ||
    view.status === "waiting_permission" ||
    view.status === "waiting_user";
  const chatting = chat !== undefined;
  const availableQuestions = new Set<ToolEntry>();
  if (chatting) {
    const collect = (entry: ViewEntry) => {
      if (entry.kind === "user" && isOwnMessage(entry)) availableQuestions.clear();
      if (entry.kind === "tool" && effectiveToolName(entry) === "ask_user" && entry.status === "ok")
        availableQuestions.add(entry);
    };
    for (const part of history?.parts ?? []) part.view.entries.forEach(collect);
    view.entries.forEach(collect);
    if (localEntries.length || chat.pending?.some(isChatInput)) availableQuestions.clear();
  }
  const dayLabel = chatting ? chatDateLabel : undefined;
  const older = useMemo(() => {
    let previous: Date | undefined;
    const rows = history?.parts.map((snapshot) => {
      const { view: old, session: source, times } = snapshot;
      const line = partTimeline(old, times, previous, dayLabel);
      const { repliesByKey } = turnEndAnchors(
        old.entries,
        old.entries.filter((entry) => entry.kind === "user"),
        undefined,
        old.currentTurn,
        { keepReplyAtText: true },
      );
      previous = line.lastSeparator;
      const hit = history.hit?.sessionId === source.id ? history.hit.seq : undefined;
      const plan = chatting
        ? planChat({ entries: old.entries, running: false, hideScheduleTrigger: Boolean(remote) })
        : undefined;
      const mark = (item: TimelineMark) => (inBriefing(item, plan) ? null : renderMark(item));
      return (
        <div
          className="conversation-transcript assistant-part"
          data-part={source.id}
          key={source.id}
        >
          <ShellSessionContext.Provider value={undefined}>
            <FrozenContext.Provider value={true}>
              {old.entries.map((entry, index) => {
                const found = matchesSearchSeq(entry, hit);
                const tail = plan?.tails.get(entry.key);
                return (
                  <Fragment key={entry.key}>
                    {line.before.get(index)?.map(mark)}
                    {isDeliveredNotifyTool(entry) ||
                    plan?.hidden.has(entry.key) ? null : entry.kind === "user" && entry.schedule ? (
                      triggerRow(entry, found)
                    ) : (
                      <MemoEntryView
                        entry={entry}
                        session={source}
                        openUrl={openUrl}
                        cwd={old.meta?.cwd ?? ""}
                        images={images}
                        busy={false}
                        onResubmit={undefined}
                        repliesAfter={0}
                        fileLinks={fileLinks}
                        reply={plan ? undefined : repliesByKey.get(entry.key)}
                        searchHit={found}
                        searchExpand={found}
                        assistantMode={chatting}
                        phoneChat={!!remote && chatting}
                        onOpenSession={remote ? onOpenSession : undefined}
                        card={plan?.cards.get(entry.key)}
                      />
                    )}
                    {tail && <ChatTail group={tail} />}
                  </Fragment>
                );
              })}
              {line.tail.map(mark)}
              {old.notices.map((notice, i) => (
                <div key={i} className={"conversation-notice conversation-notice-" + notice.level}>
                  {notice.message}
                </div>
              ))}
            </FrozenContext.Provider>
          </ShellSessionContext.Provider>
        </div>
      );
    });
    return { rows, previous };
  }, [history?.parts, history?.hit, images, openUrl, fileLinks, chatting, remote, onOpenSession]);
  const timeline = history
    ? partTimeline(view, history.times, older.previous, dayLabel)
    : undefined;
  const anchorBefore = useRef<{ element: Element; top: number } | null>(null);
  const touchStart = useRef<number | undefined>(undefined);
  const loadPrevious = () => {
    const el = scroll.current;
    if (!history || !el || el.scrollTop > 1) return;
    // 对话页的日期可能随旧段一起变化，按正在看的第一条内容对齐
    const first =
      (chat && !remote ? el.querySelector("[data-session-seq]") : null) ??
      el.querySelector("[data-part]");
    if (first) anchorBefore.current = { element: first, top: first.getBoundingClientRect().top };
    void history.load();
  };
  const jumped = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el || !history) return;
    const hit = history.hit;
    const before = anchorBefore.current;
    anchorBefore.current = null;
    if (hit && hit.nonce !== jumped.current && hit.sessionId !== session.id) {
      const part = Array.from(el.querySelectorAll<HTMLElement>("[data-part]")).find(
        (node) => node.dataset.part === hit.sessionId,
      );
      if (part) {
        anchorRef.current = null;
        follow.current = false;
        setFollowing(false);
        jumped.current = hit.nonce;
        (part.querySelector(".search-hit") ?? part).scrollIntoView({ block: "center" });
        return;
      }
    }
    if (before?.element.isConnected) {
      anchorRef.current = null;
      const fits = el.scrollHeight <= el.clientHeight;
      follow.current = fits;
      setFollowing(fits);
      el.scrollTop += before.element.getBoundingClientRect().top - before.top;
      previousTop.current = el.scrollTop;
    }
  }, [history?.parts, history?.hit]);
  const compactionRunning = compaction?.active?.status === "running";
  const { parts, now } = useReasoning(subscribeEvents, compactionRunning);
  // The main conversation keeps the same row type when its cached preview becomes live.
  const Row = enableFind && !virtualize ? MemoEntryView : EntryView;
  const shellTasks = new Map(view.backgroundShells.map((task) => [task.callId, task]));
  const taskPermissions = new Set(view.pendingSubagentPermissions.map((item) => item.parentCallId));
  const pages = useMemo(
    () => new Map(view.pages.map((page) => [page.page, page])),
    [view.pages, view.lastSeq],
  );
  const liveRuleEligibleRef = useRef<Map<string, boolean>>(new Map());
  useEffect(() => {
    liveRuleEligibleRef.current = new Map();
    return subscribeEvents((event) => {
      if (event.type === "permission.requested") {
        liveRuleEligibleRef.current.set(
          event.payload.callId,
          event.payload.ruleSuggestion !== undefined,
        );
      }
    });
  }, [subscribeEvents]);
  const lastEntry = view.entries.at(-1);
  // view.entries 可能在 reduceSessionView 或测试中被原地 push/更新，不能仅以数组引用做 memo 依赖
  const entriesVersion = `${String(view.lastSeq)}:${String(view.entries.length)}:${lastEntry?.key ?? ""}:${
    lastEntry?.kind === "assistant" ? String(lastEntry.text.length) : ""
  }`;
  const users = useMemo(
    () => view.entries.filter((e) => e.kind === "user"),
    [view.entries, entriesVersion],
  );
  const lastSeq = users.at(-1)?.seq;
  const firstUserSeq = users[0]?.seq;
  const latestForkSeq = users.findLast((entry) => entry.steer !== true)?.seq;
  /** 只读视图里的用户消息是任务/催促，不是可编辑的气泡；Ensemble 成员会话里的私信保留用户消息气泡 */
  const roleOf = (entry: ViewEntry): "task" | "nudge" | undefined =>
    readOnly === undefined ||
    readOnly.preserveUserMessages === true ||
    ensembleRecipientLabel !== undefined ||
    entry.kind !== "user"
      ? undefined
      : entry.seq === firstUserSeq
        ? "task"
        : "nudge";
  const { changesByKey, repliesByKey, latestReplyKey } = useMemo(
    () =>
      turnEndAnchors(view.entries, users, turnChanges, view.currentTurn, {
        keepReplyAtText: history !== undefined || chatting,
        hasReasoning: (messageId) => parts.has(messageId),
      }),
    [view.entries, users, turnChanges, view.currentTurn, history, chatting, parts],
  );
  const renderChanges = useCallback(
    (turn: TurnChanges) =>
      onRewindFiles ? (
        <TurnChangesCard
          key={turn.seq}
          turn={turn}
          filesOnly={view.meta?.agent !== undefined}
          latest={view.meta?.agent !== undefined || turn.seq === lastSeq}
          busy={busy}
          cwd={cwd}
          session={isLiveSession(session) ? session : undefined}
          onRewind={onRewindFiles}
          loadDiff={loadChangeDiff}
          renderDiff={(diff, path) => <DiffBody diff={diff} path={path} />}
          onViewChanges={onViewChanges}
        />
      ) : null,
    [onRewindFiles, view.meta?.agent, lastSeq, busy, cwd, session, loadChangeDiff, onViewChanges],
  );
  const canApprovePlan = view.plan !== undefined && !busy && onApprovePlan !== undefined;
  const entryKeys = useMemo(
    () => new Set(view.entries.map((entry) => entry.key)),
    [view.entries, entriesVersion],
  );
  // U-01：每条用户消息之后将被撤回的回复轮数（按助手 turnId 去重）
  const repliesAfter = useMemo(() => {
    const counts = new Map<number, number>();
    let replies = 0;
    const turns = new Set<string>();
    for (let index = view.entries.length - 1; index >= 0; index -= 1) {
      const entry = view.entries[index];
      if (entry === undefined) continue;
      if (entry.kind === "assistant") {
        if (!turns.has(entry.turnId)) {
          turns.add(entry.turnId);
          replies += 1;
        }
      } else if (entry.kind === "user") {
        counts.set(entry.seq, replies);
      }
    }
    return counts;
  }, [view.entries, entriesVersion]);

  const [entryUiState] = useState<EntryUiStateStore>(() => {
    const toggles = new Map<string, boolean>();
    const records = new Map<string, Record<string, boolean>>();
    return {
      getToggle: (key) => toggles.get(key),
      setToggle: (key, value) => {
        toggles.set(key, value);
      },
      getRecord: (key) => records.get(key),
      setRecord: (key, value) => {
        records.set(key, value);
      },
    };
  });

  const entryKeysList = useMemo(
    () => view.entries.map((entry) => entryKey?.(entry.key) ?? entry.key),
    [view.entries, entryKey, entriesVersion],
  );
  const entryKeysListRef = useRef(entryKeysList);
  entryKeysListRef.current = entryKeysList;
  const liveAssistants = view.live.assistants.filter(
    (assistant) => !entryKeys.has(`a:${assistant.messageId}`),
  );
  const liveReply = chatting ? liveAssistants.at(-1) : undefined;
  const waitingForReply =
    chatting &&
    !externalWaiting &&
    view.pendingSubagentPermissions.length === 0 &&
    (view.live.tools.length > 0 ||
      (liveReply
        ? !liveReply.text.trim() || liveReply.replyTextOffset === liveReply.text.length
        : lastEntry?.kind !== "assistant" ||
          lastEntry.turnId !== view.currentTurn?.turnId ||
          lastEntry.finishReason === "tool_calls" ||
          (lastEntry.finishReason !== "aborted" && !lastEntry.text.trim())));
  const liveAssistantKeys = liveAssistants.map((assistant) => `a:${assistant.messageId}`);
  const liveAssistantKeysRef = useRef(liveAssistantKeys);
  liveAssistantKeysRef.current = liveAssistantKeys;
  const measuredHeightsRef = useRef<Map<string, number>>(new Map());
  const pinnedKeysRef = useRef<Set<string>>(new Set());
  // 虚拟列表下记录曾处于实时流式的助手条目键：交接进 view.entries 时保持挂载不退回 spacer，
  // 避免用户停在上方阅读或选中文字时正文消失或选区丢失（ADR-0128）。
  const handoffPinnedKeysRef = useRef<Set<string>>(new Set());
  for (const key of liveAssistantKeys) {
    handoffPinnedKeysRef.current.add(key);
  }
  const itemNodesByKeyRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const anchorRef = useRef<{ key: string; topInViewport: number } | null>(null);
  const chatPlan = chatting
    ? planChat({
        entries: view.entries,
        running: view.currentTurn !== undefined,
        hideScheduleTrigger: Boolean(remote),
      })
    : undefined;
  const hidden = chatPlan?.hidden;
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const offsets = useMemo(
    () =>
      virtualize
        ? buildVirtualOffsets(view.entries, entryKeysList, measuredHeightsRef.current, hidden)
        : new Float64Array(0),
    [virtualize, view.entries, entryKeysList, entriesVersion, hidden],
  );
  const offsetsRef = useRef(offsets);
  offsetsRef.current = offsets;
  const [virtualRange, setVirtualRange] = useState<VirtualRange>(() =>
    virtualize
      ? computeVirtualRange({
          offsets,
          count: view.entries.length,
          scrollTop: 0,
          viewportHeight: DEFAULT_VIEWPORT_HEIGHT,
          followBottom: true,
        })
      : { start: 0, end: -1 },
  );
  const virtualRangeRef = useRef(virtualRange);
  const effectiveRange: VirtualRange = virtualize
    ? following
      ? computeVirtualRange({
          offsets,
          count: view.entries.length,
          scrollTop: 0,
          viewportHeight: scroll.current?.clientHeight ?? DEFAULT_VIEWPORT_HEIGHT,
          followBottom: true,
        })
      : virtualRange
    : { start: 0, end: view.entries.length - 1 };
  virtualRangeRef.current = effectiveRange;

  const captureAnchor = useCallback(() => {
    const scrollEl = scroll.current;
    if (!scrollEl) {
      anchorRef.current = null;
      return;
    }
    const scrollTopRect = scrollEl.getBoundingClientRect().top;
    const findFirstVisible = (keys: readonly string[]) => {
      for (const key of keys) {
        const node = itemNodesByKeyRef.current.get(key);
        if (node === undefined) continue;
        const rect = node.getBoundingClientRect();
        if (rect.height <= 0) continue;
        if (rect.bottom > scrollTopRect + 1) {
          if (history && rect.top >= scrollTopRect + scrollEl.clientHeight) return null;
          return { key, topInViewport: rect.top - scrollTopRect };
        }
      }
      return null;
    };
    anchorRef.current =
      findFirstVisible(entryKeysListRef.current) ?? findFirstVisible(liveAssistantKeysRef.current);
  }, [!!history]);

  const restoreAnchor = useCallback(() => {
    const scrollEl = scroll.current;
    const anchor = anchorRef.current;
    if (!scrollEl || anchor === null || follow.current) return;
    const node = itemNodesByKeyRef.current.get(anchor.key);
    if (!node) return;
    const rect = node.getBoundingClientRect();
    if (rect.height <= 0) return;
    const actualTop = rect.top - scrollEl.getBoundingClientRect().top;
    const drift = actualTop - anchor.topInViewport;
    if (Math.abs(drift) > 0.5) {
      scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + drift);
      previousTop.current = scrollEl.scrollTop;
    }
  }, []);

  const measureMountedItems = useCallback(() => {
    for (const [key, node] of itemNodesByKeyRef.current) {
      const height = node.getBoundingClientRect().height;
      if (height > 0 || (hiddenRef.current && !node.hasChildNodes())) {
        measuredHeightsRef.current.set(key, height);
      }
    }
  }, []);

  const scrollToBottom = useCallback(() => {
    const element = scroll.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    previousTop.current = element.scrollTop;
  }, []);
  const entriesRef = useRef(view.entries);
  entriesRef.current = view.entries;
  const jumpNonceRef = useRef(0);
  const [jumpTarget, setJumpTarget] = useState<{ seq: number; nonce: number } | undefined>();
  const scrolledNonce = useRef<number | undefined>(undefined);
  const jumpToSeq = useCallback(
    (seq: number): void => {
      scrollToSessionSeq({
        seq,
        entries: entriesRef.current,
        entryKeys: entryKeysListRef.current,
        measuredHeights: measuredHeightsRef.current,
        hidden: hiddenRef.current,
        scrollEl: scroll.current,
        virtualize,
        followRef: follow,
        previousTopRef: previousTop,
        anchorRef,
        setFollowing,
        setVirtualRange,
      });
      jumpNonceRef.current += 1;
      setJumpTarget({ seq, nonce: jumpNonceRef.current });
    },
    [virtualize],
  );
  const handledSearchNonce = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (searchTarget?.seq === undefined) return;
    const seq = searchTarget.seq;
    if (handledSearchNonce.current !== searchTarget.nonce) {
      handledSearchNonce.current = searchTarget.nonce;
      jumpToSeq(seq);
    }
    setHighlightedSeq(seq);
    const timer = window.setTimeout(() => {
      setHighlightedSeq(undefined);
    }, 1800);
    return () => {
      window.clearTimeout(timer);
    };
  }, [searchTarget, jumpToSeq]);
  useEffect(() => {
    if (jumpTarget === undefined || scrolledNonce.current === jumpTarget.nonce) return;
    const seq = jumpTarget.seq;
    const anchor = content.current?.querySelector<HTMLElement>(
      `[data-session-seq="${seq}"], [data-completed-seq="${seq}"]`,
    );
    if (anchor === null || anchor === undefined) {
      if (virtualize) {
        scrollToSessionSeq({
          seq,
          entries: entriesRef.current,
          entryKeys: entryKeysListRef.current,
          measuredHeights: measuredHeightsRef.current,
          hidden: hiddenRef.current,
          scrollEl: scroll.current,
          virtualize: true,
          followRef: follow,
          previousTopRef: previousTop,
          anchorRef,
          setFollowing,
          setVirtualRange,
        });
      }
      return;
    }
    const frame = requestAnimationFrame(() => {
      scrolledNonce.current = jumpTarget.nonce;
      anchor.scrollIntoView({ block: "center" });
      if (virtualize) {
        previousTop.current = scroll.current?.scrollTop ?? 0;
        captureAnchor();
      }
      scheduleTurnSyncRef.current();
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [
    jumpTarget,
    entriesVersion,
    effectiveRange.start,
    effectiveRange.end,
    virtualize,
    captureAnchor,
  ]);

  const availableSeqs = useMemo(() => {
    const set = new Set<number>();
    for (const entry of view.entries) set.add(entry.seq);
    return set;
  }, [view.entries, entriesVersion]);

  const availableSeqsRef = useRef(availableSeqs);
  availableSeqsRef.current = availableSeqs;
  const handleJumpQuote = useCallback(
    (quote: MessageQuote) => {
      if (quote.seq === undefined || !availableSeqsRef.current.has(quote.seq)) return;
      jumpToSeq(quote.seq);
      quoteFlashNonceRef.current += 1;
      setQuoteFlash({
        seq: quote.seq,
        text: quote.text,
        nonce: quoteFlashNonceRef.current,
        mode: "message",
      });
    },
    [jumpToSeq],
  );

  const appliedQuoteFlashNonce = useRef<number | undefined>(undefined);
  const quoteFlashTimers = useRef<{ fade?: number; clear?: number }>({});
  useEffect(() => {
    return () => {
      if (quoteFlashTimers.current.fade !== undefined) {
        window.clearTimeout(quoteFlashTimers.current.fade);
      }
      if (quoteFlashTimers.current.clear !== undefined) {
        window.clearTimeout(quoteFlashTimers.current.clear);
      }
      clearQuoteFlashHighlight();
    };
  }, []);
  useEffect(() => {
    if (quoteFlash === null || appliedQuoteFlashNonce.current === quoteFlash.nonce) return;
    const anchor = content.current?.querySelector<HTMLElement>(
      `[data-session-seq="${quoteFlash.seq}"]`,
    );
    if (anchor === null || anchor === undefined) return;
    appliedQuoteFlashNonce.current = quoteFlash.nonce;
    if (quoteFlashTimers.current.fade !== undefined) {
      window.clearTimeout(quoteFlashTimers.current.fade);
    }
    if (quoteFlashTimers.current.clear !== undefined) {
      window.clearTimeout(quoteFlashTimers.current.clear);
    }
    clearQuoteFlashHighlight();

    const bodyContainer =
      anchor.querySelector<HTMLElement>(":scope > .conversation-markdown, .u-text") ?? anchor;
    const ranges = findQuoteRangesInElement(bodyContainer, quoteFlash.text);
    const highlightedText = ranges.length > 0 && applyQuoteFlashHighlight(ranges, false);
    if (highlightedText) {
      setQuoteFlash((prev) =>
        prev?.nonce === quoteFlash.nonce ? { ...prev, mode: "text" } : prev,
      );
      quoteFlashTimers.current.fade = window.setTimeout(() => {
        applyQuoteFlashHighlight(ranges, true);
      }, QUOTE_FLASH_FADE_AT_MS);
    }
    const activeNonce = quoteFlash.nonce;
    quoteFlashTimers.current.clear = window.setTimeout(() => {
      clearQuoteFlashHighlight();
      setQuoteFlash((prev) => (prev?.nonce === activeNonce ? null : prev));
    }, QUOTE_FLASH_DURATION_MS);
  }, [quoteFlash, entriesVersion, effectiveRange.start, effectiveRange.end]);

  useEffect(() => {
    if (!quotable) {
      setQuoteSelection(null);
      return;
    }
    const syncSelection = () => {
      if (quoteDismissedRef.current) return;
      const next = readQuoteSelection(window.getSelection(), rootRef.current, scroll.current);
      setQuoteSelection(next);
    };
    const onSelectionChange = () => {
      quoteDismissedRef.current = false;
      syncSelection();
    };
    const onMouseUp = () => {
      syncSelection();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Escape") return;
      syncSelection();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && quoteBtnRef.current?.contains(target) === true) return;
      setQuoteSelection(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        quoteDismissedRef.current = true;
        setQuoteSelection(null);
      }
    };
    const onScrollOrResize = () => {
      syncSelection();
    };
    const scrollEl = scroll.current;
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("keyup", onKeyUp);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    scrollEl?.addEventListener("scroll", onScrollOrResize, { passive: true });
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("keyup", onKeyUp);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      scrollEl?.removeEventListener("scroll", onScrollOrResize);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [quotable]);

  // ── 会话内搜索（Ctrl+F，ADR-0107） ──
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [debouncedFindQuery, setDebouncedFindQuery] = useState("");
  const [findFocusNonce, setFindFocusNonce] = useState(0);
  const [findCurrentSeq, setFindCurrentSeq] = useState<number | undefined>();
  const [findFallbackSeq, setFindFallbackSeq] = useState<number | undefined>();
  const assistantFind = useRef<ReturnType<typeof watchAssistantFind> | undefined>(undefined);
  const [chatCount, setChatCount] = useState({ currentIndex: -1, total: 0 });
  useLayoutEffect(() => {
    if (!chatting || !findOpen || !debouncedFindQuery.trim() || !rootRef.current) return;
    const watcher = watchAssistantFind(
      rootRef.current,
      debouncedFindQuery,
      (currentIndex, total) => {
        setChatCount((prev) =>
          prev.currentIndex === currentIndex && prev.total === total
            ? prev
            : { currentIndex, total },
        );
      },
      () => {
        follow.current = false;
        setFollowing(false);
      },
    );
    assistantFind.current = watcher;
    return () => {
      watcher.disconnect();
      assistantFind.current = undefined;
      clearConversationHighlights();
    };
  }, [chatting, findOpen, debouncedFindQuery]);
  const findDebounceTimerRef = useRef<number | undefined>(undefined);
  const findOpenRef = useRef(findOpen);
  findOpenRef.current = findOpen;
  const findQueryRef = useRef(findQuery);
  findQueryRef.current = findQuery;
  const debouncedFindQueryRef = useRef(debouncedFindQuery);
  debouncedFindQueryRef.current = debouncedFindQuery;
  const findCurrentSeqRef = useRef(findCurrentSeq);
  findCurrentSeqRef.current = findCurrentSeq;

  const getViewportFirstEntryIndex = useCallback((): number => {
    const scrollEl = scroll.current;
    const contentEl = content.current;
    const entries = entriesRef.current;
    if (scrollEl !== null && contentEl !== null) {
      const scrollTopRect = scrollEl.getBoundingClientRect().top;
      const nodes = contentEl.querySelectorAll<HTMLElement>("[data-session-seq]");
      let firstVisibleSeq: number | undefined;
      for (const node of nodes) {
        const rect = node.getBoundingClientRect();
        if (rect.height <= 0) continue;
        if (rect.bottom > scrollTopRect + 1) {
          const raw = node.getAttribute("data-session-seq");
          if (raw !== null) {
            firstVisibleSeq = Number(raw);
            break;
          }
        }
      }
      if (firstVisibleSeq !== undefined) {
        const idx = entries.findIndex((entry) => entry.seq === firstVisibleSeq);
        if (idx >= 0) return idx;
      }
      if (virtualize && scrollEl.scrollTop > 0) {
        return findIndexAtOffset(offsetsRef.current, entries.length, scrollEl.scrollTop);
      }
    }
    return 0;
  }, [virtualize]);

  const openFind = useCallback(() => {
    if (findDebounceTimerRef.current !== undefined) {
      window.clearTimeout(findDebounceTimerRef.current);
      findDebounceTimerRef.current = undefined;
    }
    const prefill = extractSelectionPrefill(scroll.current);
    const nextQuery = prefill ?? findQueryRef.current;
    setFindOpen(true);
    setFindQuery(nextQuery);
    setDebouncedFindQuery(nextQuery);
    setFindFocusNonce((n) => n + 1);
    if (chatting || nextQuery.trim() === "") {
      setFindCurrentSeq(undefined);
      setFindFallbackSeq(undefined);
      return;
    }
    const matches = findConversationMatches(entriesRef.current, nextQuery);
    if (matches.length === 0) {
      setFindCurrentSeq(undefined);
      setFindFallbackSeq(undefined);
      return;
    }
    const existing =
      findOpenRef.current &&
      findCurrentSeqRef.current !== undefined &&
      nextQuery === debouncedFindQueryRef.current
        ? matches.find((item) => item.seq === findCurrentSeqRef.current)
        : undefined;
    if (existing !== undefined) return;
    const initialIdx = pickInitialMatchIndex(matches, getViewportFirstEntryIndex());
    const target = matches[initialIdx];
    if (target !== undefined) {
      setFindCurrentSeq(target.seq);
      jumpToSeq(target.seq);
    }
  }, [chatting, getViewportFirstEntryIndex, jumpToSeq]);

  const closeFind = useCallback(() => {
    if (findDebounceTimerRef.current !== undefined) {
      window.clearTimeout(findDebounceTimerRef.current);
      findDebounceTimerRef.current = undefined;
    }
    setFindOpen(false);
    setFindCurrentSeq(undefined);
    setFindFallbackSeq(undefined);
    clearConversationHighlights();
    const mainPane = rootRef.current?.closest(".mainpane") ?? document;
    mainPane.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus();
  }, []);

  const handleFindQueryChange = useCallback(
    (value: string) => {
      setFindQuery(value);
      if (findDebounceTimerRef.current !== undefined) {
        window.clearTimeout(findDebounceTimerRef.current);
        findDebounceTimerRef.current = undefined;
      }
      if (value.trim() === "") {
        setDebouncedFindQuery("");
        setFindCurrentSeq(undefined);
        setFindFallbackSeq(undefined);
        return;
      }
      findDebounceTimerRef.current = window.setTimeout(() => {
        findDebounceTimerRef.current = undefined;
        setDebouncedFindQuery(value);
        if (chatting) return;
        const matches = findConversationMatches(entriesRef.current, value);
        if (matches.length === 0) {
          setFindCurrentSeq(undefined);
          return;
        }
        const initialIdx = pickInitialMatchIndex(matches, getViewportFirstEntryIndex());
        const target = matches[initialIdx];
        if (target !== undefined) {
          setFindCurrentSeq(target.seq);
          jumpToSeq(target.seq);
        }
      }, FIND_DEBOUNCE_MS);
    },
    [chatting, getViewportFirstEntryIndex, jumpToSeq],
  );

  const stepFind = useCallback(
    (direction: 1 | -1) => {
      const query = findQueryRef.current;
      if (findDebounceTimerRef.current !== undefined) {
        window.clearTimeout(findDebounceTimerRef.current);
        findDebounceTimerRef.current = undefined;
      }
      const queryChanged = query !== debouncedFindQueryRef.current;
      if (queryChanged) {
        setDebouncedFindQuery(query);
      }
      if (chatting) {
        if (!queryChanged) assistantFind.current?.step(direction);
        return;
      }
      const matches = findConversationMatches(entriesRef.current, query);
      if (matches.length === 0) {
        setFindCurrentSeq(undefined);
        return;
      }
      const nextIdx = queryChanged
        ? pickInitialMatchIndex(matches, getViewportFirstEntryIndex())
        : stepMatchIndex(
            matches.findIndex((item) => item.seq === findCurrentSeqRef.current),
            matches.length,
            direction,
          );
      const target = matches[nextIdx];
      if (target !== undefined) {
        setFindCurrentSeq(target.seq);
        jumpToSeq(target.seq);
      }
    },
    [chatting, getViewportFirstEntryIndex, jumpToSeq],
  );

  useEffect(() => {
    if (!enableFind) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.key === "Process") return;
      if (
        hasPrimaryModOrMetaOnOther(event) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "f"
      ) {
        if (!canHandleConversationShortcut(rootRef.current, event)) return;
        event.preventDefault();
        openFind();
        return;
      }
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        findOpenRef.current &&
        rootRef.current !== null &&
        rootRef.current.closest("[inert]") === null
      ) {
        const active = document.activeElement instanceof Element ? document.activeElement : null;
        if (active === null || active === document.body || rootRef.current.contains(active)) {
          event.preventDefault();
          closeFind();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [enableFind, openFind, closeFind]);

  useEffect(() => {
    return () => {
      if (findDebounceTimerRef.current !== undefined) {
        window.clearTimeout(findDebounceTimerRef.current);
      }
      clearConversationHighlights();
    };
  }, []);

  const findMatches = useMemo(
    () => (findOpen && !chatting ? findConversationMatches(view.entries, debouncedFindQuery) : []),
    [chatting, findOpen, view.entries, entriesVersion, debouncedFindQuery],
  );
  const findCurrentIndex = useMemo(() => {
    if (!findOpen || findMatches.length === 0 || findCurrentSeq === undefined) return -1;
    return findMatches.findIndex((item) => item.seq === findCurrentSeq);
  }, [findOpen, findMatches, findCurrentSeq]);
  const activeFindSeq =
    findOpen && findCurrentIndex >= 0 ? findMatches[findCurrentIndex]?.seq : undefined;

  useLayoutEffect(() => {
    if (chatting) return;
    if (!findOpen || debouncedFindQuery.trim() === "") {
      clearConversationHighlights();
      setFindFallbackSeq(undefined);
      return;
    }
    const result = applyConversationHighlights(content.current, debouncedFindQuery, activeFindSeq);
    const nextFallback =
      activeFindSeq !== undefined && result.currentMounted && !result.currentHasDomMatch
        ? activeFindSeq
        : undefined;
    setFindFallbackSeq((prev) => (prev === nextFallback ? prev : nextFallback));
  }, [
    chatting,
    findOpen,
    debouncedFindQuery,
    activeFindSeq,
    entriesVersion,
    effectiveRange.start,
    effectiveRange.end,
  ]);

  // ── 轮次导航与 Alt+↑/↓（ADR-0107） ──
  const turns = useMemo(
    () => (enableTurnNav ? extractConversationTurns(view.entries) : []),
    [enableTurnNav, view.entries, entriesVersion],
  );
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
  const [railNarrow, setRailNarrow] = useState(false);
  const [railHeight, setRailHeight] = useState(0);
  const [currentTurnIndex, setCurrentTurnIndex] = useState<number>(() =>
    turns.length > 0 ? turns.length - 1 : -1,
  );
  const currentTurnIndexRef = useRef(currentTurnIndex);
  currentTurnIndexRef.current = currentTurnIndex;
  const turnSyncRafRef = useRef<number | undefined>(undefined);

  const syncCurrentTurn = useCallback(() => {
    const list = turnsRef.current;
    if (list.length === 0) {
      setCurrentTurnIndex((prev) => (prev === -1 ? prev : -1));
      return;
    }
    const scrollEl = scroll.current;
    const contentEl = content.current;
    const entries = entriesRef.current;
    let midEntryIndex: number | undefined;
    if (scrollEl !== null && contentEl !== null) {
      const scrollRect = scrollEl.getBoundingClientRect();
      const midClientY = scrollRect.top + scrollRect.height / 2;
      const nodes = contentEl.querySelectorAll<HTMLElement>("[data-session-seq]");
      let lastBeforeMidSeq: number | undefined;
      let anyMeasured = false;
      for (const node of nodes) {
        const rect = node.getBoundingClientRect();
        if (rect.height <= 0) continue;
        anyMeasured = true;
        if (rect.top <= midClientY) {
          const raw = node.getAttribute("data-session-seq");
          if (raw !== null) lastBeforeMidSeq = Number(raw);
        }
      }
      if (anyMeasured) {
        if (lastBeforeMidSeq !== undefined) {
          const idx = entries.findIndex((entry) => entry.seq === lastBeforeMidSeq);
          if (idx >= 0) midEntryIndex = idx;
        } else {
          midEntryIndex = 0;
        }
      } else if (virtualize && scrollEl.scrollTop > 0) {
        midEntryIndex = findIndexAtOffset(
          offsetsRef.current,
          entries.length,
          scrollEl.scrollTop + scrollEl.clientHeight / 2,
        );
      }
    }
    let nextIdx: number;
    if (midEntryIndex !== undefined) {
      nextIdx = findCurrentTurnIndex(list, midEntryIndex);
    } else if (follow.current) {
      nextIdx = list.length - 1;
    } else if (currentTurnIndexRef.current >= 0) {
      nextIdx = Math.min(currentTurnIndexRef.current, list.length - 1);
    } else {
      nextIdx = list.length - 1;
    }
    setCurrentTurnIndex((prev) => (prev === nextIdx ? prev : nextIdx));
  }, [virtualize]);

  const scheduleTurnSync = useCallback(() => {
    if (!enableTurnNav) return;
    if (turnSyncRafRef.current !== undefined) return;
    turnSyncRafRef.current = requestAnimationFrame(() => {
      turnSyncRafRef.current = undefined;
      syncCurrentTurn();
    });
  }, [enableTurnNav, syncCurrentTurn]);
  const scheduleTurnSyncRef = useRef(scheduleTurnSync);
  scheduleTurnSyncRef.current = scheduleTurnSync;

  useEffect(() => {
    return () => {
      if (turnSyncRafRef.current !== undefined) {
        cancelAnimationFrame(turnSyncRafRef.current);
      }
    };
  }, []);

  useLayoutEffect(() => {
    if (!enableTurnNav) return;
    syncCurrentTurn();
  }, [enableTurnNav, turns.length, entriesVersion, syncCurrentTurn]);

  useLayoutEffect(() => {
    if (!enableTurnNav) return;
    const root = rootRef.current;
    if (root === null) return;
    const updateSize = (width: number, height: number) => {
      const nextNarrow = width > 0 && width < MIN_WIDTH_FOR_RAIL;
      setRailNarrow((prev) => (prev === nextNarrow ? prev : nextNarrow));
      if (height > 0) {
        setRailHeight((prev) => (Math.abs(prev - height) < 1 ? prev : height));
      }
    };
    updateSize(root.clientWidth, root.clientHeight);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((items) => {
      const box = items[0]?.contentRect;
      if (box !== undefined) {
        updateSize(box.width, box.height);
      } else {
        updateSize(root.clientWidth, root.clientHeight);
      }
      scheduleTurnSyncRef.current();
    });
    observer.observe(root);
    return () => {
      observer.disconnect();
    };
  }, [enableTurnNav]);

  const jumpToTurn = useCallback(
    (seq: number, index: number) => {
      setCurrentTurnIndex(index);
      jumpToSeq(seq);
    },
    [jumpToSeq],
  );

  useEffect(() => {
    if (!enableTurnNav || turnNavHidden) return;
    const onKey = (event: KeyboardEvent) => {
      if (
        !event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.isComposing ||
        event.key === "Process"
      )
        return;
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      const list = turnsRef.current;
      if (list.length === 0) return;
      if (!canHandleConversationShortcut(rootRef.current, event)) return;
      const mainPane = rootRef.current?.closest(".mainpane") ?? document;
      if (mainPane.querySelector('.composer [role="listbox"]') !== null) return;
      event.preventDefault();
      const nextIdx = stepTurnIndex(
        currentTurnIndexRef.current,
        list.length,
        event.key === "ArrowUp" ? -1 : 1,
      );
      const target = list[nextIdx];
      if (target !== undefined) {
        jumpToTurn(target.seq, nextIdx);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [enableTurnNav, turnNavHidden, jumpToTurn]);

  const showTurnRail =
    enableTurnNav && !chatting && turns.length >= MIN_TURNS_FOR_RAIL && !railNarrow;
  const chatMark = (item: TimelineMark) =>
    chat?.hero || inBriefing(item, chatPlan) ? null : renderMark(item);

  useLayoutEffect(() => {
    if (virtualize) {
      measureMountedItems();
      if (follow.current) scrollToBottom();
      else restoreAnchor();
    } else if (follow.current) {
      scrollToBottom();
    }
  });
  // 思考块收起：跟随最新时留在底部（先于滚动事件把位置定下来，跟随不会被误关）；
  // 否则标题行若已在视野上方，把它滚回顶部，读者停在刚收起的位置
  const [thinkScroll] = useState<ThinkScroll>(() => ({
    viewportHeight: () => scroll.current?.clientHeight ?? Number.POSITIVE_INFINITY,
    collapsed: (header) => {
      const element = scroll.current;
      if (!element) return;
      if (follow.current) {
        element.scrollTop = element.scrollHeight;
        previousTop.current = element.scrollTop;
        return;
      }
      const delta = header.getBoundingClientRect().top - element.getBoundingClientRect().top;
      if (delta < 0) {
        element.scrollTop += delta;
        previousTop.current = element.scrollTop;
      }
      captureAnchor();
    },
  }));
  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (virtualize) {
        measureMountedItems();
        if (follow.current) scrollToBottom();
        else restoreAnchor();
      } else if (follow.current) {
        scrollToBottom();
      }
    });
    if (content.current) observer.observe(content.current);
    if (scroll.current) observer.observe(scroll.current);
    return () => {
      observer.disconnect();
    };
  }, [virtualize, measureMountedItems, scrollToBottom, restoreAnchor]);
  const updateVirtualWindowFromScroll = useCallback(
    (element: HTMLDivElement, nextFollowing: boolean) => {
      if (!virtualize) return;
      if (nextFollowing) {
        anchorRef.current = null;
        for (const key of handoffPinnedKeysRef.current) {
          if (!liveAssistantKeysRef.current.includes(key)) {
            handoffPinnedKeysRef.current.delete(key);
          }
        }
        return;
      }
      captureAnchor();
      const currentOffsets = buildVirtualOffsets(
        view.entries,
        entryKeysListRef.current,
        measuredHeightsRef.current,
        hiddenRef.current,
      );
      offsetsRef.current = currentOffsets;
      // 旧段在虚拟列表外，窗口偏移从当前段的列表顶部计算。
      const list = history ? content.current?.querySelector(".conversation-virtual-list") : null;
      const next = computeVirtualRange({
        offsets: currentOffsets,
        count: view.entries.length,
        scrollTop: list
          ? Math.max(0, element.getBoundingClientRect().top - list.getBoundingClientRect().top)
          : element.scrollTop,
        viewportHeight: element.clientHeight,
        followBottom: false,
      });
      // 已完成交接的实时回复在用户主动滚离窗口且无选区时释放固定，避免长会话积累常驻节点
      if (handoffPinnedKeysRef.current.size > 0) {
        const selection = typeof window !== "undefined" ? window.getSelection() : null;
        const range =
          selection !== null && !selection.isCollapsed && selection.rangeCount > 0
            ? selection.getRangeAt(0)
            : null;
        for (const key of handoffPinnedKeysRef.current) {
          if (liveAssistantKeysRef.current.includes(key)) continue;
          const idx = entryKeysListRef.current.indexOf(key);
          if (idx >= next.start && idx <= next.end) continue;
          const node = itemNodesByKeyRef.current.get(key);
          const hasSelection =
            node !== undefined &&
            range !== null &&
            (node.contains(range.startContainer) || node.contains(range.endContainer));
          if (!hasSelection) {
            handoffPinnedKeysRef.current.delete(key);
          }
        }
      }
      const prev = virtualRangeRef.current;
      if (next.start !== prev.start || next.end !== prev.end) {
        setVirtualRange(next);
      }
    },
    [virtualize, view.entries, captureAnchor, !!history],
  );
  const renderRequests = () => {
    if (readOnly !== undefined) {
      return readOnly.requests !== undefined ? (
        <div className="conversation-requests">{readOnly.requests}</div>
      ) : null;
    }
    if (hideRequests || !isLiveSession(session)) return null;
    const allPending = allPendingPermissions(view);
    const { cards: pendingPermissions, awaitingMembers } =
      onOpenEnsembleMember !== undefined
        ? partitionEnsemblePermissions(allPending, view.ensemble)
        : { cards: allPending, awaitingMembers: [] };
    if (pendingPermissions.length === 0 && awaitingMembers.length === 0) return null;
    const activeEnsemble = view.ensemble?.status === "active" ? view.ensemble : undefined;
    const mergedRuleEligible =
      liveRuleEligibleRef.current.size === 0
        ? ruleEligibleCalls
        : ruleEligibleCalls === undefined || ruleEligibleCalls.size === 0
          ? liveRuleEligibleRef.current
          : new Map([...ruleEligibleCalls, ...liveRuleEligibleRef.current]);
    const shellHistory = shellHistoryFromView(view.entries, mergedRuleEligible);
    return (
      <div className="conversation-requests" inert={suspendRequests}>
        {pendingPermissions.map((item, index) =>
          item.kind === "session" ? (
            <PermissionCard
              key={`permission:${item.permission.requestId}`}
              pending={item.permission}
              session={session}
              cwd={cwd}
              primaryShortcut={index === 0}
              shellHistory={shellHistory}
              {...(hidePersistentPermissions !== undefined ? { hidePersistentPermissions } : {})}
              {...(shellKind !== undefined ? { shellKind } : {})}
              {...(resolveAppIcon !== undefined ? { resolveAppIcon } : {})}
              {...(resolveSiteIcon !== undefined ? { resolveSiteIcon } : {})}
            />
          ) : (
            // 子代理转发请求属于 childSessionId，父对话未加载该子会话视图时不混入父会话历史
            <PermissionCard
              key={`subagent-permission:${item.permission.childSessionId}:${item.permission.requestId}`}
              pending={item.permission}
              onRespond={(value) =>
                session.respondSubagentPermission(
                  item.permission.childSessionId,
                  item.permission.requestId,
                  value,
                )
              }
              source={{
                profile: item.permission.profile,
                taskSummary: item.permission.taskSummary,
              }}
              cwd={cwd}
              primaryShortcut={index === 0}
              {...(hidePersistentPermissions !== undefined ? { hidePersistentPermissions } : {})}
              {...(shellKind !== undefined ? { shellKind } : {})}
              {...(resolveAppIcon !== undefined ? { resolveAppIcon } : {})}
              {...(resolveSiteIcon !== undefined ? { resolveSiteIcon } : {})}
            />
          ),
        )}
        {activeEnsemble !== undefined && onOpenEnsembleMember !== undefined
          ? awaitingMembers.map((member) => {
              const modelLabel = ensembleMemberMetaLabel(member);
              return (
                <button
                  key={`ensemble-ask:${member.childSessionId}`}
                  type="button"
                  className="ensemble-ask-hint"
                  onClick={() => {
                    onOpenEnsembleMember({
                      name: member.name,
                      childSessionId: member.childSessionId,
                    });
                  }}
                >
                  <EnsembleAvatar
                    kind="member"
                    color={ensembleAuthorColor(activeEnsemble.members, member.name, "member")}
                    size="sm"
                    warn
                  />
                  <span className="ensemble-ask-name">{member.name}</span>
                  {modelLabel !== "" ? (
                    <span className="ensemble-ask-meta">{modelLabel}</span>
                  ) : null}
                  <span className="ensemble-ask-status">等待确认</span>
                  <Icon name="right_small" size={ICON_SM} className="ensemble-ask-chevron" />
                </button>
              );
            })
          : null}
      </div>
    );
  };
  const inner = (
    <div
      className={`conversation${showTurnRail ? " has-turn-rail" : ""}${chatting ? " assistant-chat" : ""}`}
      ref={rootRef}
    >
      {enableFind && findOpen ? (
        <ConversationFindBar
          query={findQuery}
          currentIndex={chatting ? chatCount.currentIndex : findCurrentIndex}
          total={chatting && debouncedFindQuery.trim() ? chatCount.total : findMatches.length}
          focusNonce={findFocusNonce}
          onQueryChange={handleFindQueryChange}
          onPrev={() => {
            stepFind(-1);
          }}
          onNext={() => {
            stepFind(1);
          }}
          onClose={closeFind}
        />
      ) : null}
      {showTurnRail ? (
        <TurnRail
          turns={turns}
          currentIndex={currentTurnIndex}
          containerHeight={railHeight}
          hidden={turnNavHidden}
          onJump={jumpToTurn}
        />
      ) : null}
      {quotable && quoteSelection !== null ? (
        <button
          ref={quoteBtnRef}
          type="button"
          className="quote-reply-btn"
          aria-label="回复"
          title="回复"
          style={{ left: `${quoteSelection.left}px`, top: `${quoteSelection.top}px` }}
          onMouseDown={(event) => {
            event.preventDefault();
          }}
          onClick={() => {
            const picked = quoteSelection.quote;
            setQuoteSelection(null);
            window.getSelection()?.removeAllRanges();
            onQuote(picked);
          }}
        >
          <Icon name="corner_down_left" size={ICON_SM} className="quote-reply-icon" />
          回复
        </button>
      ) : null}
      <div
        className="stream conversation-stream conversation-scroll"
        ref={scroll}
        role="region"
        aria-label="会话消息"
        tabIndex={0}
        onTouchStart={
          history && virtualize
            ? (event) => {
                touchStart.current = event.touches[0]?.clientY;
              }
            : undefined
        }
        onTouchMove={
          history && virtualize
            ? (event) => {
                const start = touchStart.current;
                const y = event.touches[0]?.clientY;
                if (
                  start !== undefined &&
                  y !== undefined &&
                  y - start > 8 &&
                  event.currentTarget.scrollTop <= 1
                ) {
                  touchStart.current = undefined;
                  loadPrevious();
                }
              }
            : undefined
        }
        onWheel={(event) => {
          if (event.deltaY < 0) {
            loadPrevious();
            follow.current = false;
            setFollowing(false);
            if (scroll.current) updateVirtualWindowFromScroll(scroll.current, false);
          }
        }}
        onScroll={(event) => {
          const element = event.currentTarget;
          if (element.scrollTop < previousTop.current) loadPrevious();
          let nextFollowing = follow.current;
          if (element.scrollHeight - element.clientHeight - element.scrollTop <= 2) {
            follow.current = true;
            setFollowing(true);
            nextFollowing = true;
          } else if (element.scrollTop < previousTop.current) {
            follow.current = false;
            setFollowing(false);
            nextFollowing = false;
          }
          previousTop.current = element.scrollTop;
          updateVirtualWindowFromScroll(element, nextFollowing);
          scheduleTurnSync();
        }}
      >
        <ThinkScrollContext.Provider value={thinkScroll}>
          {history?.error && (
            <div role="alert" className="errt">
              {history.error}
            </div>
          )}
          {older.rows}
          <div
            className="conversation-transcript"
            data-part={history?.current.sessionId}
            ref={content}
          >
            {chat?.hero}
            {openWarningsToShow(openWarnings, view.notices).map((warning, index) => (
              <div
                key={`open-warning:${index}`}
                className="conversation-notice conversation-notice-warning"
                role="alert"
              >
                {warning}
              </div>
            ))}
            {(() => {
              const byAfterEntry = new Map<
                number,
                { notice: (typeof view.notices)[number]; index: number }[]
              >();
              const trailing: { notice: (typeof view.notices)[number]; index: number }[] = [];
              view.notices.forEach((notice, index) => {
                if (MCP_STATE_NOTICE_CODES.has(notice.code)) return;
                if (notice.afterEntry === undefined) {
                  trailing.push({ notice, index });
                  return;
                }
                const pos = Math.min(Math.max(0, notice.afterEntry), view.entries.length);
                const list = byAfterEntry.get(pos) ?? [];
                list.push({ notice, index });
                byAfterEntry.set(pos, list);
              });
              const renderNotice = ({
                notice,
                index,
              }: {
                notice: (typeof view.notices)[number];
                index: number;
              }) => (
                <div
                  key={`notice:${index}`}
                  className={`conversation-notice conversation-notice-${notice.level}`}
                  role={notice.level === "info" ? "status" : "alert"}
                  title={notice.code}
                >
                  {notice.message}
                </div>
              );
              const ensemble = view.ensemble;
              // 结束行按 endedSeq 定位在对应条目之后（无条目早于 endedSeq 时放在最前，缺省 endedSeq 时放在末尾）
              const ensembleEnded = ensemble?.status === "ended" ? ensemble : undefined;
              let ensembleEndedAfterIdx: number | undefined;
              let ensembleEndedTrailing = false;
              if (ensembleEnded !== undefined) {
                if (ensembleEnded.endedSeq === undefined) {
                  ensembleEndedTrailing = true;
                } else {
                  let idx = -1;
                  for (const [i, item] of view.entries.entries()) {
                    if (item.seq <= ensembleEnded.endedSeq) idx = i;
                  }
                  if (idx === view.entries.length - 1) {
                    ensembleEndedTrailing = true;
                  } else {
                    ensembleEndedAfterIdx = idx;
                  }
                }
              }

              const activeCompaction = chatting ? undefined : compaction?.active;
              const inPlaceRunningSeq =
                activeCompaction?.status === "running"
                  ? firstCompactedSeqAfter(view.entries, activeCompaction.baselineCompactedSeq)
                  : undefined;
              const pendingMatchedSucceededSeq =
                activeCompaction?.status === "succeeded" &&
                activeCompaction.matchedSeq === undefined
                  ? firstCompactedSeqAfter(view.entries, activeCompaction.baselineCompactedSeq)
                  : undefined;
              const hasMatchedSucceededEntry =
                activeCompaction?.status === "succeeded" &&
                (pendingMatchedSucceededSeq !== undefined ||
                  (activeCompaction.matchedSeq !== undefined &&
                    view.entries.some(
                      (item) =>
                        item.kind === "notice" &&
                        item.subtype === "compacted" &&
                        item.seq === activeCompaction.matchedSeq,
                    )));
              const terminalCompactionPos = chatting
                ? undefined
                : activeCompaction?.status === "stopped" || activeCompaction?.status === "failed"
                  ? Math.min(Math.max(0, activeCompaction.afterEntryCount), view.entries.length)
                  : undefined;
              const renderTerminalCompaction = (): ReactNode => {
                if (activeCompaction?.status === "stopped") {
                  return (
                    <div
                      key={`compaction:${String(activeCompaction.id)}`}
                      className="note"
                      data-compaction-status="stopped"
                    >
                      {compactionStoppedText()}
                    </div>
                  );
                }
                if (activeCompaction?.status === "failed") {
                  return (
                    <div
                      key={`compaction:${String(activeCompaction.id)}`}
                      className="conversation-notice conversation-notice-error"
                      role="alert"
                      data-compaction-status="failed"
                    >
                      {compactionFailedText(activeCompaction.message)}
                    </div>
                  );
                }
                return null;
              };
              const trailingCompaction: ReactNode =
                activeCompaction?.status === "running" && inPlaceRunningSeq === undefined ? (
                  <CompactionRunningRow
                    key={`compaction:${String(activeCompaction.id)}`}
                    startedAt={activeCompaction.startedAt}
                    now={now}
                  />
                ) : activeCompaction?.status === "succeeded" && !hasMatchedSucceededEntry ? (
                  <div
                    key={`compaction:${String(activeCompaction.id)}`}
                    className="note"
                    data-compaction-status="succeeded"
                  >
                    {compactionSucceededText(activeCompaction.durationSeconds)}
                  </div>
                ) : terminalCompactionPos === view.entries.length ? (
                  renderTerminalCompaction()
                ) : null;

              const renderTail = (group: ChatGroup | undefined) =>
                group && (
                  <ChatTail
                    key="chat-tail"
                    group={group}
                    onApprovePlan={
                      canApprovePlan && group.reply?.key === latestReplyKey
                        ? onApprovePlan
                        : undefined
                    }
                  />
                );

              const renderEntryBlock = (entry: ViewEntry, entryIndex: number) => {
                const user = entry.kind === "user" ? entry : undefined;
                const tool = entry.kind === "tool" ? entry : undefined;
                const part =
                  entry.kind === "assistant" ? parts.get(entry.messageId)?.at(-1) : undefined;
                const compacted = entry.kind === "notice" && entry.subtype === "compacted";
                const changes = changesByKey.get(entry.key);
                const reply = chatting ? undefined : repliesByKey.get(entry.key);
                const approve =
                  canApprovePlan && reply && reply.key === latestReplyKey
                    ? onApprovePlan
                    : undefined;
                const shell = tool === undefined ? undefined : shellTasks.get(tool.callId);
                const report = user?.suiteReport;
                const thread =
                  report === undefined
                    ? undefined
                    : view.suite?.threads.find((item) => item.threadId === report.threadId);
                const hasInlineFiles = tool?.status === "ok" && inlineFilesOfTool(tool).length > 0;
                const shellStatus =
                  user?.backgroundShell !== undefined
                    ? shellResultSummary(user, view)
                    : tool === undefined
                      ? undefined
                      : (shellToolStatus(tool, view) ?? backgroundToolStatus(tool, view.entries));
                return (
                  <>
                    {(history && isDeliveredNotifyTool(entry)) ||
                    chatPlan?.hidden.has(entry.key) ? null : history && user?.schedule ? (
                      triggerRow(user, matchesSearchSeq(entry, highlightedSeq))
                    ) : (
                      <Row
                        entry={entry}
                        version={entryVersion(entry)}
                        shellOutputChars={shell?.outputChars}
                        shellEndedAt={shell?.endedAt}
                        shellExitCode={shell?.exitCode}
                        changesReverted={changes?.reverted}
                        changeFiles={changes?.files}
                        untrackedChangeCalls={changes?.untrackedCalls}
                        untrackedChangesByKind={changes?.untrackedByKind}
                        subagentLinks={
                          user?.subagent !== undefined || tool?.name === "task"
                            ? subagentLinks
                            : undefined
                        }
                        shellTask={shell}
                        backgroundStatus={shellStatus}
                        childPermission={tool?.name === "task" && taskPermissions.has(tool.callId)}
                        pages={hasInlineFiles ? pages : undefined}
                        pageRow={
                          hasInlineFiles || tool?.result?.artifact !== undefined
                            ? pageRow
                            : undefined
                        }
                        ensembleRow={
                          tool?.status === "ok" && effectiveToolName(tool) === "ensemble_init"
                            ? (ensembleRow ?? undefined)
                            : undefined
                        }
                        sessionArgument={
                          tool === undefined ? undefined : sessionToolArgument(tool, sessionTitles)
                        }
                        searchHit={
                          matchesSearchSeq(entry, highlightedSeq) ||
                          matchesSearchSeq(entry, findFallbackSeq)
                        }
                        showPartial={
                          entry.kind === "assistant" &&
                          entry.receivingExternal === true &&
                          (paused || externalWaiting)
                        }
                        searchExpand={
                          matchesSearchSeq(entry, searchTarget?.seq) ||
                          matchesSearchSeq(entry, activeFindSeq)
                        }
                        openUrl={openUrl}
                        cwd={cwd}
                        reasoningPart={part}
                        now={
                          part?.active === true || (compacted && inPlaceRunningSeq === entry.seq)
                            ? now
                            : undefined
                        }
                        images={images}
                        session={session}
                        busy={user !== undefined && busy}
                        waitingCallId={
                          view.pendingQuestion?.callId === tool?.callId ? tool?.callId : undefined
                        }
                        userRole={roleOf(entry)}
                        repliesAfter={
                          entry.kind === "user" ? (repliesAfter.get(entry.seq) ?? 0) : 0
                        }
                        scheduleSource={
                          entry.kind === "user" && entry.seq === firstUserSeq
                            ? scheduleSource
                            : undefined
                        }
                        ensembleRecipientLabel={
                          user?.ensemble !== undefined ? ensembleRecipientLabel : undefined
                        }
                        suiteTitle={thread?.title}
                        suiteLine={thread?.lastReportLine}
                        suiteTone={
                          report === undefined
                            ? undefined
                            : suiteReportDotTone(report.status, thread)
                        }
                        onOpenSuiteThread={report === undefined ? undefined : onOpenSuiteThread}
                        onOpenSession={
                          user?.sessionReport === undefined ? undefined : onOpenSession
                        }
                        onResubmit={user === undefined ? undefined : onResubmit}
                        pickImages={user === undefined ? undefined : pickImages}
                        forkLatestOnly={forkLatestOnly}
                        onFork={
                          user === undefined ||
                          (forkLatestOnly === true && (busy || entry.seq !== latestForkSeq))
                            ? undefined
                            : onFork
                        }
                        fileLinks={fileLinks}
                        quoteFlash={quoteFlash?.seq === entry.seq}
                        quoteFlashMode={quoteFlash?.seq === entry.seq ? quoteFlash.mode : undefined}
                        availableSeqs={user?.quotes?.length ? availableSeqs : undefined}
                        onJumpQuote={user?.quotes?.length ? handleJumpQuote : undefined}
                        quotable={quotable}
                        compaction={compacted ? compaction : undefined}
                        compactionRunningSeq={compacted ? inPlaceRunningSeq : undefined}
                        compactionPendingSucceededSeq={
                          compacted ? pendingMatchedSucceededSeq : undefined
                        }
                        assistantMode={chatting}
                        phoneChat={!!remote && chatting}
                        card={chatPlan?.cards.get(entry.key)}
                        reply={entry.kind === "assistant" ? reply : undefined}
                        onApprovePlan={entry.kind === "assistant" ? approve : undefined}
                        changes={entry.kind === "assistant" ? changes : undefined}
                        renderChanges={
                          entry.kind === "assistant" && changes !== undefined && !chatting
                            ? renderChanges
                            : undefined
                        }
                      />
                    )}
                    {entry.kind !== "assistant" &&
                      !chatting &&
                      (reply ? (
                        <div>
                          {changes && renderChanges(changes)}
                          <ReplyActions reply={reply} onApprovePlan={approve} />
                        </div>
                      ) : (
                        changes && renderChanges(changes)
                      ))}
                    {(byAfterEntry.get(entryIndex + 1) ?? []).map(renderNotice)}
                    {terminalCompactionPos !== undefined &&
                    terminalCompactionPos < view.entries.length &&
                    terminalCompactionPos === entryIndex + 1
                      ? renderTerminalCompaction()
                      : null}
                    {ensembleEnded !== undefined && ensembleEndedAfterIdx === entryIndex ? (
                      <EnsembleEndedRow
                        key={`ensemble-ended:${ensembleEnded.createdSeq}`}
                        ensemble={ensembleEnded}
                      />
                    ) : null}
                    {renderTail(chatPlan?.tails.get(entry.key))}
                  </>
                );
              };

              const renderLiveAssistantBlock = (entry: AssistantEntry) => (
                <>
                  <Row
                    entry={entry}
                    openUrl={openUrl}
                    cwd={cwd}
                    reasoningPart={parts.get(entry.messageId)?.at(-1)}
                    now={parts.get(entry.messageId)?.at(-1)?.active === true ? now : undefined}
                    images={images}
                    session={session}
                    busy={busy}
                    repliesAfter={0}
                    onResubmit={onResubmit}
                    fileLinks={fileLinks}
                    streaming
                    showPartial={paused}
                    generatingToolInput={view.live.tools.some(
                      (tool) => !tool.queued && tool.turnId === entry.turnId,
                    )}
                  />
                  {false}
                  {[]}
                  {null}
                </>
              );

              const renderEntries = () => {
                if (!virtualize) {
                  const rows: ReactNode[] = [];
                  for (const [entryIndex, entry] of view.entries.entries()) {
                    const before = timeline?.before.get(entryIndex);
                    if (before) rows.push(...before.map(chatMark));
                    rows.push(
                      <Fragment key={entryKeysList[entryIndex] ?? entry.key}>
                        {renderEntryBlock(entry, entryIndex)}
                      </Fragment>,
                    );
                  }
                  return rows;
                }
                if (effectiveRange.end >= effectiveRange.start) {
                  const lo = Math.max(0, effectiveRange.start);
                  const hi = Math.min(view.entries.length - 1, effectiveRange.end);
                  for (let i = lo; i <= hi; i += 1) {
                    const item = view.entries[i];
                    const itemKey = entryKeysList[i];
                    if (
                      item !== undefined &&
                      itemKey !== undefined &&
                      isPinnedInlineHtmlEntry(item)
                    ) {
                      pinnedKeysRef.current.add(itemKey);
                    }
                  }
                }
                const pinnedIndices: number[] = [];
                if (pinnedKeysRef.current.size > 0 || handoffPinnedKeysRef.current.size > 0) {
                  for (let i = 0; i < entryKeysList.length; i += 1) {
                    const itemKey = entryKeysList[i];
                    if (
                      itemKey !== undefined &&
                      (pinnedKeysRef.current.has(itemKey) ||
                        handoffPinnedKeysRef.current.has(itemKey))
                    ) {
                      pinnedIndices.push(i);
                    }
                  }
                }
                if (jumpTarget !== undefined) {
                  const targetIdx = view.entries.findIndex((entry) =>
                    matchesSearchSeq(entry, jumpTarget.seq),
                  );
                  if (targetIdx >= 0) pinnedIndices.push(targetIdx);
                }
                const segments = buildVirtualSegments({
                  count: view.entries.length,
                  range: effectiveRange,
                  pinnedIndices,
                  offsets,
                });
                return (
                  <div className="conversation-virtual-list">
                    {[
                      ...segments.map((segment) => {
                        if (segment.kind === "spacer") {
                          return (
                            <div
                              key={segment.key}
                              className="conversation-virtual-spacer"
                              aria-hidden="true"
                              style={{ height: `${String(segment.height)}px` }}
                            />
                          );
                        }
                        const entry = view.entries[segment.index];
                        if (entry === undefined) return null;
                        const key = entryKeysList[segment.index] ?? entry.key;
                        const marks = timeline?.before.get(segment.index);
                        const block = renderEntryBlock(entry, segment.index);
                        return (
                          <div
                            key={key}
                            className="conversation-virtual-item"
                            data-virtual-index={segment.index}
                            data-hidden-tool={
                              entry.kind === "tool" &&
                              (isHiddenToolResult(entry.status, entry.result?.error?.code) ||
                                (history && isDeliveredNotifyTool(entry)))
                                ? true
                                : undefined
                            }
                            ref={(node) => {
                              if (node !== null) itemNodesByKeyRef.current.set(key, node);
                              else itemNodesByKeyRef.current.delete(key);
                            }}
                          >
                            {marks ? (
                              <>
                                {marks.map(chatMark)}
                                {block}
                              </>
                            ) : (
                              block
                            )}
                          </div>
                        );
                      }),
                      // 虚拟列表下将实时助手放在同一个子数组中、共用 key a:<messageId> 与包裹节点：
                      // 交接为正式条目时 React 原地复用 DOM，不卸载重挂、不丢选区（ADR-0128）。
                      ...(chatting ? [] : liveAssistants).map((assistant) => {
                        const entry = liveAssistantEntry(assistant);
                        return (
                          <div
                            key={entry.key}
                            className="conversation-virtual-item"
                            ref={(node) => {
                              if (node !== null) itemNodesByKeyRef.current.set(entry.key, node);
                              else itemNodesByKeyRef.current.delete(entry.key);
                            }}
                          >
                            {renderLiveAssistantBlock(entry)}
                          </div>
                        );
                      }),
                    ]}
                  </div>
                );
              };

              return (
                <>
                  {(byAfterEntry.get(0) ?? []).map(renderNotice)}
                  {terminalCompactionPos === 0 && view.entries.length > 0
                    ? renderTerminalCompaction()
                    : null}
                  {ensembleEnded !== undefined && ensembleEndedAfterIdx === -1 ? (
                    <EnsembleEndedRow
                      key={`ensemble-ended:${ensembleEnded.createdSeq}`}
                      ensemble={ensembleEnded}
                    />
                  ) : null}
                  {virtualize ? renderEntries() : null}
                  {[
                    ...(virtualize ? [] : (renderEntries() as ReactNode[])),
                    ...(timeline?.tail.map(chatMark) ?? []),
                    ...localEntries.map((entry) => (
                      <Fragment key={entry.key}>
                        <Row
                          entry={entry}
                          openUrl={openUrl}
                          cwd={cwd}
                          images={images}
                          session={session}
                          busy={busy}
                          userRole={roleOf(entry)}
                          repliesAfter={0}
                          onResubmit={undefined}
                          onFork={undefined}
                          fileLinks={fileLinks}
                          availableSeqs={availableSeqs}
                          onJumpQuote={handleJumpQuote}
                        />
                      </Fragment>
                    )),
                    // 非虚拟列表下与正式条目同在这一个数组、共用 key a:<messageId> 与同一组件树：
                    // message.assistant 到达时 React 原地复用节点，不卸载重挂（ADR-0128）。
                    ...(virtualize || chatting
                      ? []
                      : liveAssistants.map((assistant) => {
                          const entry = liveAssistantEntry(assistant);
                          return (
                            <Fragment key={entry.key}>{renderLiveAssistantBlock(entry)}</Fragment>
                          );
                        })),
                    // 实时工具行与正式条目同在这一个数组、同用 key t:<callId>、同一组件树：
                    // reducer 提升条目时 React 只移动节点，不卸载重挂。
                    ...(chatting ? [] : view.live.tools)
                      .filter((tool) => !entryKeys.has(`t:${tool.callId}`))
                      .map((tool) => {
                        const entry = preparingEntry(tool);
                        return (
                          <Fragment key={entry.key}>
                            <Row
                              entry={entry}
                              openUrl={openUrl}
                              cwd={cwd}
                              images={images}
                              session={session}
                              busy={busy}
                              repliesAfter={0}
                              onResubmit={onResubmit}
                              fileLinks={fileLinks}
                              preparing
                              sessionArgument={sessionToolArgument(entry, sessionTitles)}
                              queued={tool.queued === true}
                            />
                            {null}
                          </Fragment>
                        );
                      }),
                    chat && view.currentTurn && !paused && view.status !== "failed" && (
                      <AssistantStream
                        key={view.currentTurn.turnId}
                        text={liveReply?.text ?? ""}
                        waiting={waitingForReply}
                        openUrl={openUrl}
                        fileLinks={fileLinks}
                      />
                    ),
                    ...(chatPlan?.active ? [renderTail(chatPlan.active)] : []),
                    ...(chat?.pending ?? [])
                      .filter((item) => isChatInput(item) && !entryKeys.has("u:" + item.id))
                      .map((item, i) => {
                        const key = "u:" + item.id;
                        const entry: UserEntry = {
                          kind: "user",
                          key,
                          seq: -i - 1,
                          turnId: key,
                          content: [{ type: "text", text: item.text }],
                          channel: item.channel,
                          ...(item.quotes ? { quotes: item.quotes } : {}),
                        };
                        return (
                          <Fragment
                            key={entryKey?.(key) ?? (item.id.startsWith("local-") ? item.id : key)}
                          >
                            {renderEntryBlock(entry, -2)}
                          </Fragment>
                        );
                      }),
                  ]}
                  {ensembleEndedTrailing && ensembleEnded !== undefined ? (
                    <EnsembleEndedRow
                      key={`ensemble-ended:${ensembleEnded.createdSeq}`}
                      ensemble={ensembleEnded}
                    />
                  ) : null}
                  {trailing.map(renderNotice)}
                  {!chatting && trailingCompaction}
                </>
              );
            })()}
            {chatting && renderRequests()}
            {chat?.starters}
            {readOnly?.footer}
          </div>
        </ThinkScrollContext.Provider>
      </div>
      {!following ? (
        <div className="conversation-jump-row">
          <Button
            className="conversation-jump"
            onClick={() => {
              follow.current = true;
              anchorRef.current = null;
              setFollowing(true);
              scrollToBottom();
            }}
          >
            回到最新消息
          </Button>
        </div>
      ) : null}
      {!chatting && renderRequests()}
    </div>
  );
  if (chatting)
    return (
      <AssistantChatContext.Provider value={{ ...chat, availableQuestions }}>
        {inner}
      </AssistantChatContext.Provider>
    );
  return virtualize ? (
    <EntryUiStateContext.Provider value={entryUiState}>{inner}</EntryUiStateContext.Provider>
  ) : (
    inner
  );
}

export function Conversation(
  props: ConversationProps | ReadOnlyConversationProps | CachedConversationProps,
) {
  const readOnly = "readOnly" in props ? props.readOnly : undefined;
  const links = "subagentLinks" in props ? props.subagentLinks : undefined;
  const onOpenEnsemble = "onOpenEnsemble" in props ? props.onOpenEnsemble : undefined;
  const onOpenPage = "onOpenPage" in props ? props.onOpenPage : undefined;
  const activePage = "activePage" in props ? props.activePage : undefined;
  const onOpenArtifact = "onOpenArtifact" in props ? props.onOpenArtifact : undefined;
  const activeArtifactUrl = "activeArtifactUrl" in props ? props.activeArtifactUrl : undefined;
  const sessionTitles = "sessionTitles" in props ? props.sessionTitles : undefined;
  const pageActions = readOnly === undefined || readOnly.preserveUserMessages === true;
  const pageId = activePage?.page;
  const pageVersion = activePage?.version;
  const pageRow = useMemo<PageRowContextValue>(
    () =>
      pageActions
        ? {
            onOpenPage,
            activePage:
              pageId !== undefined && pageVersion !== undefined
                ? { page: pageId, version: pageVersion }
                : undefined,
            onOpenArtifact,
            activeArtifactUrl,
            remote: props.remote,
          }
        : { remote: props.remote },
    [pageActions, onOpenPage, pageId, pageVersion, onOpenArtifact, activeArtifactUrl, props.remote],
  );
  const ensembleEnabled = readOnly === undefined && onOpenEnsemble !== undefined;
  const ensemble = props.view.ensemble;
  const currentInitKey = ensembleEnabled
    ? currentEnsembleInitKey(props.view.entries, ensemble)
    : undefined;
  const pendingPermissions = props.view.pendingSubagentPermissions;
  const members = ensemble?.members;
  const awaitingMembers = ensemble?.awaitingPermissionMembers;
  const ensembleStatus = ensemble?.status;
  const ensembleRow = useMemo<EnsembleRowContextValue | null>(
    () =>
      ensembleEnabled
        ? {
            members,
            currentInitKey,
            onOpen: onOpenEnsemble,
            awaitingMembers,
            status: ensembleStatus,
            pendingPermissions,
          }
        : null,
    [
      ensembleEnabled,
      onOpenEnsemble,
      members,
      currentInitKey,
      awaitingMembers,
      ensembleStatus,
      pendingPermissions,
    ],
  );
  return (
    <ImageViewerBoundary saveFile={props.saveFile}>
      <PresentationContext.Provider value={props.presentation}>
        <SessionOpeningContext.Provider value={readOnly?.preserveUserMessages === true}>
          <FrozenContext.Provider value={readOnly?.frozen === true}>
            <ShellSessionContext.Provider
              value={
                readOnly === undefined && isLiveSession(props.session) ? props.session : undefined
              }
            >
              <MessageSkillsContext.Provider value={props.skills}>
                <SessionTitlesContext.Provider value={sessionTitles}>
                  <ConversationContent
                    key={props.session.id}
                    {...props}
                    subagentLinks={readOnly === undefined ? links : undefined}
                    sessionTitles={sessionTitles}
                    pageRow={pageRow}
                    ensembleRow={ensembleRow}
                  />
                </SessionTitlesContext.Provider>
              </MessageSkillsContext.Provider>
            </ShellSessionContext.Provider>
          </FrozenContext.Provider>
        </SessionOpeningContext.Provider>
      </PresentationContext.Provider>
    </ImageViewerBoundary>
  );
}
