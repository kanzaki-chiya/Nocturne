import type { AssistantChatPairFailure } from "../../protocol/index.js";

/** 聊天软件入口的适配器接口（ADR-0147 第二期）。适配器只做协议和格式转换。 */

/** `offline` 表示请求确定没有发到平台；`expired` 要重新扫码；`unknown` 不确定平台是否收到。 */
export type ChatErrorKind = "offline" | "expired" | "rejected" | "unknown";

/** 只带分类和平台错误码。平台返回的正文、地址和账号不进错误，也就不会进日志。 */
export class ChatError extends Error {
  constructor(
    readonly kind: ChatErrorKind,
    readonly code?: string | number,
    /** 平台要求的最短重连间隔 */
    readonly retryMs = 0,
  ) {
    super(code === undefined ? kind : `${kind} ${code}`);
    this.name = "ChatError";
  }
}

export class ChatPairError extends Error {
  constructor(readonly reason: AssistantChatPairFailure) {
    super(reason);
    this.name = "ChatPairError";
  }
}

export interface ChatAccount {
  /** 扫码人在平台上的标识，只认这一个人 */
  user: string;
  [key: string]: string;
}

/** 整条存进系统凭据后端；`account` 另存一份在本机状态文件 */
export interface ChatCredential {
  secret: string;
  account: ChatAccount;
}

export interface ChatAttachment {
  name?: string | undefined;
  mimeType?: string | undefined;
  bytes?: number | undefined;
  image?: true | undefined;
  /** 适配器自己的下载引用，随收件一起落盘 */
  ref: Record<string, string>;
}

/** 已确认来自扫码人私聊的一条消息 */
export interface ChatIncoming {
  /** 只用于去重 */
  id: string;
  /** 用户引用这条消息时平台给出的编号 */
  refs: string[];
  /** 平台用于回复这条消息的编号，只在本机收发状态中使用。 */
  replyTo?: string | undefined;
  text: string;
  /** 用户引用了一条消息。`text` 是平台带来的原文，没有时按编号在助理对话里找。 */
  quote?: { id?: string | undefined; text?: string | undefined } | undefined;
  /** 平台给出的发送时间（毫秒） */
  sentAt?: number | undefined;
  attachments: ChatAttachment[];
  /** 语音没有转写 */
  untranscribed?: true | undefined;
}

export interface ChatButton {
  label: string;
  data: string;
}

export interface ChatOutgoing {
  replyTo?: string | undefined;
  text: string;
  /** `text` 是 Markdown；否则按原样显示 */
  markdown?: boolean | undefined;
  buttons?: ChatButton[] | undefined;
}

export type ChatSent =
  /** `at` 是平台时钟（毫秒）；`ref` 是引用这条消息时平台给出的编号 */
  | { status: "sent"; at: number; ref?: string | undefined }
  /** `buttons`：平台不接受按钮，可以改发文字 */
  | { status: "failed"; expired?: true; buttons?: true }
  | { status: "offline" }
  | { status: "unknown" };

export interface ChatPairing {
  signal: AbortSignal;
  /** 本机留着的上一个账号 */
  retained: ChatCredential | undefined;
  show: (qr: string) => void;
  state: (state: "scanned" | "code" | "code_wrong") => void;
  /** 等用户输入手机上的数字 */
  code: () => Promise<string>;
}

export interface ChatConnectionContext {
  credential: ChatCredential;
  signal: AbortSignal;
  /** 适配器的持久状态：读取位置、回复令牌、回复额度。改完调用 `save` 或随 `receive` 落盘。 */
  state: Record<string, unknown>;
  save: () => Promise<void>;
  /** 已连上平台 */
  online: () => void;
  /** 可靠保存后才返回。`state` 与消息在同一次写入里更新。 */
  receive: (messages: ChatIncoming[], state?: Record<string, unknown>) => Promise<void>;
  /** 点击人已核对 */
  button: (data: string) => void;
}

export interface ChatConnection {
  /** 收消息直到出错或取消。重连由共用层负责。 */
  run(): Promise<void>;
  send(message: ChatOutgoing): Promise<ChatSent>;
  typing(on: boolean): Promise<void>;
  download(ref: Record<string, string>, maxBytes: number): Promise<Uint8Array>;
  /** 正常停止时通知平台 */
  close(): Promise<void>;
}

export interface ChatAdapter {
  platform: string;
  /** 能否不带回复主动发送。为否时没有「简报和提醒」开关。 */
  proactive: boolean;
  buttons: boolean;
  /** 断开后保留最近一个账号的凭据，供重新扫码时恢复 */
  retainsCredential: boolean;
  /** 单条消息的最大字符数 */
  maxText: number;
  /** 「正在输入」的续期间隔 */
  typingMs: number;
  /** 回复正文转成平台能显示的格式 */
  format(markdown: string): Pick<ChatOutgoing, "text" | "markdown">;
  /** 平台会当作标签解析的写法改成可见的转义 */
  literal?: ((text: string) => string) | undefined;
  /** 一张二维码的生命周期；过期和数字锁定以 `ChatPairError` 抛出，由共用层换码 */
  pair(pairing: ChatPairing): Promise<ChatCredential>;
  connect(context: ChatConnectionContext): ChatConnection;
}
