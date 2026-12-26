import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import type { CredentialStore } from "../../config/types.js";
import {
  askedQuestion,
  askedQuestionText,
  userEntryText,
  type AssistantChannel,
  type AssistantChatDelivery,
  type AssistantChatPairFailure,
  type AssistantChatPairing,
  type AssistantChatPlatform,
  type AssistantChatStatus,
  type AttachmentInput,
  type DurableEvent,
  type MessageQuote,
  type PermissionSubject,
  type PreparedInput,
  type RuntimeEvent,
} from "../../protocol/index.js";
import { CHAT_PLATFORMS } from "../../protocol/chat-channel.js";
import { ATTACHMENT_MAX_COUNT, FILE_MAX_BYTES } from "../../tools/file-attachments.js";
import { IMAGE_MAX_BYTES } from "../../tools/image.js";
import { approvalText, parseApproval } from "./cards.js";
import { mediaLabel, splitText } from "./format.js";
import {
  credentialKey,
  parseCredential,
  type createChatStore,
  type StoredBatch,
  type StoredChat,
  type StoredChats,
  type StoredReply,
  type StoredRef,
} from "./store.js";
import { assistantFailure } from "../../protocol/assistant.js";
import { CHAT_TEXTS } from "./texts.js";
import {
  ChatError,
  ChatPairError,
  type ChatAdapter,
  type ChatAttachment,
  type ChatConnection,
  type ChatCredential,
  type ChatIncoming,
  type ChatOutgoing,
  type ChatSent,
} from "./types.js";

/** 聊天软件入口的共用部分：连接、配对、收件、发件、确认卡片（ADR-0147 第二期）。 */

export interface ChatTiming {
  /** 重连和补发的间隔，逐次加倍到上限 */
  retryMs: number;
  retryMaxMs: number;
  /** 有文字时，最后一条之后等这么久 */
  textMs: number;
  /** 只有附件时，从第一条起最多等这么久 */
  mediaMs: number;
  /** 停止时给正在发送的消息留的时间 */
  drainMs: number;
}

const TIMING: ChatTiming = {
  retryMs: 1000,
  retryMaxMs: 60_000,
  textMs: 1500,
  mediaMs: 15_000,
  drainMs: 3000,
};

/** 连上这么久才算稳定，重连间隔从头算 */
const STABLE_MS = 60_000;
/** 平台补发的旧消息按原发送时间分开，不和后来的合成一轮 */
const MERGE_GAP_MS = 15_000;
/** 配对前的来信不处理；留出两边时钟的误差 */
const CLOCK_SKEW_MS = 60_000;
const MAX_CODES = 3;
const COMMIT_ATTEMPTS = 5;
const DOWNLOAD_ATTEMPTS = 3;
const SEEN_KEPT = 1000;
const REFS_KEPT = 1000;

export interface ChatSubmit {
  text: string;
  attachments: AttachmentInput[];
  quotes: MessageQuote[];
}

/** 助理当前段。共用层只通过这些方法接触会话。 */
export interface ChatSession {
  readonly id: string;
  events(): readonly DurableEvent[];
  /** 订阅时补发待确认的临时事件 */
  subscribe(listener: (event: RuntimeEvent) => void): () => void;
  prepare(input: ChatSubmit, signal: AbortSignal): Promise<PreparedInput>;
  /** 排队执行，轮次结束或被撤回时返回。暂时开始不了时调用 `held`，消息仍在排队。 */
  deliver(
    input: PreparedInput,
    signal: AbortSignal,
    held: () => void,
  ): Promise<{ result: "done" | "error" | "aborted" }>;
  record(delivery: AssistantChatDelivery): Promise<void>;
  interrupt(): void;
  approve(requestId: string, allow: boolean, childSessionId?: string): Promise<void>;
}

export interface ChatHubOptions {
  store: ReturnType<typeof createChatStore>;
  credentials(): CredentialStore | undefined;
  adapters: readonly ChatAdapter[];
  /** 会话标题，确认卡片用来写明是哪个会话 */
  titles(): Promise<ReadonlyMap<string, string>>;
  /** 只传分类和错误码，不含平台返回的内容 */
  warn(code: string, message: string): void;
  timing?: Partial<ChatTiming> | undefined;
}

interface Card {
  /** 请求 id */
  id: string;
  turnId: string | undefined;
  childSessionId?: string | undefined;
  subjects: PermissionSubject[];
  /** 聊天里的答复没有被接受，改为提示到别处处理 */
  elsewhere?: true | undefined;
  /** 已经开始发送 */
  shown?: boolean | undefined;
  /** 断网等待重试时已记录过一次 waiting */
  waiting?: boolean | undefined;
  /** 按编号回答时的发出时间（平台时钟）。没有值时不收编号。 */
  openedAt?: number | undefined;
  /** 按钮只认当前这张卡片 */
  nonce?: string | undefined;
  ref?: string | undefined;
}

interface Link {
  chat: StoredChat;
  adapter: ChatAdapter;
  connection: ChatConnection;
  /** 断开、换账号或后台退出 */
  life: AbortController;
  /** 收发。登录失效时先停这一半。 */
  wire: AbortController;
  running: Promise<void>;
  online: boolean;
  onlineAt: number;
  expired: boolean;
  /** 不再开始新的发送 */
  closing: boolean;
  /** 发件依次进行，长回复不会和卡片交错 */
  sending: Promise<void>;
  retry: NodeJS.Timeout | undefined;
  retries: number;
  /** 收件依次准备，保持先后 */
  preparing: Promise<void>;
  timers: Map<StoredBatch, NodeJS.Timeout>;
  sealed: Set<StoredBatch>;
  /** 已经交给会话排队的来信，可以撤回 */
  delivered: Map<StoredBatch, AbortController>;
  /** 会话暂时开始不了，来信留在队列里 */
  held: boolean;
  stopping: boolean;
  cards: Card[];
  /**
   * 已经在聊天里处理过的请求：只提示到别处的已经提示过，能答的已经答过。
   * 同一个请求再次出现（子代理每次带全部待确认项、重新订阅补发）时不再发。
   * 请求结束时清掉，所以不会一直增长。
   */
  handled: Map<string, Card>;
  typing: NodeJS.Timeout | undefined;
}

interface Turn {
  id: string | undefined;
  connections: Set<string>;
}

export interface ChatPairingHandle {
  submitCode(code: string): boolean;
  cancel(): void;
}

const errorLabel = (error: unknown) =>
  error instanceof ChatError ? error.message : error instanceof Error ? error.name : "unknown";

const attachmentCount = (batch: StoredBatch) =>
  batch.messages.reduce((sum, message) => sum + message.attachments.length, 0);
const hasText = (batch: StoredBatch) => batch.messages.some((message) => message.text.trim());

/** 名称来自平台，只用来显示 */
function displayName(name: string | undefined): string | undefined {
  const safe = name?.replace(/[\\/\p{C}]/gu, "_").trim();
  return safe ? safe.slice(-100) : undefined;
}

export type ChatHub = ReturnType<typeof createChatHub>;

export function createChatHub(options: ChatHubOptions) {
  const timing = { ...TIMING, ...options.timing };
  const adapters = new Map(options.adapters.map((adapter) => [adapter.platform, adapter]));
  const links = new Map<string, Link>();
  const pairings = new Map<string, AbortController>();
  const listeners = new Set<(platforms: AssistantChatPlatform[]) => void>();
  let chats: StoredChats = {};
  let held: { session: ChatSession; assistant: string } | undefined;
  let unsubscribe: (() => void) | undefined;
  let turn: Turn | undefined;
  /** 定时轮次只提示一次 */
  let notedTurn: string | undefined;

  let tail: Promise<unknown> = Promise.resolve();
  function serial<R>(action: () => Promise<R>): Promise<R> {
    const result = tail.then(action);
    tail = result.catch(() => undefined);
    return result;
  }

  // ── 状态文件 ──

  let written: Promise<void> = Promise.resolve();
  let queued: Promise<void> | undefined;
  /** 还没开始的写入合并成一次 */
  function save(): Promise<void> {
    if (!queued) {
      const next = written.then(() => {
        queued = undefined;
        return options.store.write(chats);
      });
      queued = next;
      written = next.catch(() => undefined);
    }
    return queued;
  }
  /** 写不进去就一直等，后面的步骤都以「已经落盘」为前提 */
  async function persist(signal: AbortSignal): Promise<void> {
    for (let wait = timing.retryMs; ; wait = Math.min(wait * 2, timing.retryMaxMs)) {
      signal.throwIfAborted();
      try {
        await save();
        return;
      } catch (error) {
        options.warn("chat_state_write_failed", errorLabel(error));
        await delay(wait, undefined, { signal });
      }
    }
  }
  /** 用户在等结果的操作：文件一时被占用时再试几次，仍写不进去就报错 */
  async function commit(): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await save();
        return;
      } catch (error) {
        options.warn("chat_state_write_failed", errorLabel(error));
        if (attempt === COMMIT_ATTEMPTS) throw error;
        await delay(attempt * 50);
      }
    }
  }
  /** 后台步骤：连接结束时安静退出 */
  function background(link: Link, work: Promise<unknown>) {
    work.catch((error: unknown) => {
      if (!link.life.signal.aborted) options.warn("chat_failed", errorLabel(error));
    });
  }

  // ── 状态 ──

  function statusOf(platform: string, stored: StoredChats): AssistantChatStatus {
    const chat = stored[platform];
    if (!chat) return "disconnected";
    const link = links.get(platform);
    if (link?.expired) return "expired";
    if (!link?.online) return "connecting";
    return chat.failed ? "failed" : "connected";
  }
  function overview(stored: StoredChats): AssistantChatPlatform[] {
    return [...adapters.values()].map(({ platform, proactive }) => ({
      platform,
      name: CHAT_PLATFORMS[platform]?.name ?? platform,
      status: statusOf(platform, stored),
      proactive,
      briefing: stored[platform]?.briefing === true,
    }));
  }
  let published = "";
  function publish(stored = chats) {
    const platforms = overview(stored);
    const next = JSON.stringify(platforms);
    if (next === published) return;
    published = next;
    for (const listener of listeners) {
      try {
        listener(platforms);
      } catch {
        // 一个订阅方失败不影响其他人
      }
    }
  }

  // ── 发件 ──

  function outgoing({ adapter }: Link, reply: StoredReply): ChatOutgoing[] {
    const { text, markdown } = reply.markdown
      ? adapter.format(reply.text)
      : { text: adapter.literal?.(reply.text) ?? reply.text, markdown: undefined };
    return splitText(text, adapter.maxText, markdown).map((part) => ({
      text: part,
      replyTo: reply.replyTo,
      ...(markdown ? { markdown } : {}),
    }));
  }

  async function transmit(link: Link, message: ChatOutgoing): Promise<ChatSent> {
    let sent: ChatSent;
    try {
      sent = await link.connection.send(message);
    } catch (error) {
      options.warn("chat_send_failed", errorLabel(error));
      sent = { status: "unknown" };
    }
    if (sent.status === "sent") {
      link.retries = 0;
      delete link.chat.failed;
    } else if (sent.status === "failed") {
      // 换成文字还能再发一次，先不算失败
      if (!sent.buttons) link.chat.failed = true;
      if (sent.expired) expire(link);
    }
    publish();
    return sent;
  }

  /** 断网没发出的，隔一段时间再试；重新连上时立即再试 */
  function retryLater(link: Link) {
    clearTimeout(link.retry);
    if (link.closing || link.expired) return;
    link.retry = setTimeout(
      () => {
        resume(link);
      },
      Math.min(timing.retryMs * 2 ** link.retries++, timing.retryMaxMs),
    );
    link.retry.unref();
  }
  function resume(link: Link) {
    clearTimeout(link.retry);
    link.retry = undefined;
    flush(link);
    showCard(link);
  }

  async function record(link: Link, reply: StoredReply, status: AssistantChatDelivery["status"]) {
    if (!reply.turnId) return;
    const { platform } = link.adapter;
    await held?.session
      .record({ turnId: reply.turnId, platform, connection: link.chat.id, status })
      .catch(() => undefined);
  }

  function flush(link: Link) {
    link.sending = link.sending.then(() => drain(link));
    background(link, link.sending);
    link.sending = link.sending.catch(() => undefined);
  }
  async function drain(link: Link): Promise<void> {
    const { chat } = link;
    const { signal } = link.life;
    for (;;) {
      const reply = chat.outbox[0];
      if (!reply || link.closing) return;
      const status = link.expired ? "failed" : await deliverReply(link, reply);
      if (status === "waiting") {
        const first = !reply.waiting;
        reply.waiting = true;
        await persist(signal);
        if (first) await record(link, reply, status);
        retryLater(link);
        return;
      }
      chat.outbox = chat.outbox.filter((item) => item !== reply);
      await save().catch(() => undefined);
      await record(link, reply, status);
    }
  }
  /** 依次发完各段。中间一段没送达就停下，后面的不发。 */
  async function deliverReply(
    link: Link,
    reply: StoredReply,
  ): Promise<AssistantChatDelivery["status"]> {
    const parts = outgoing(link, reply);
    for (; reply.next < parts.length; reply.next += 1) {
      const part = parts[reply.next];
      if (!part) break;
      reply.sending = true;
      await persist(link.life.signal);
      const sent = await transmit(link, part);
      delete reply.sending;
      if (sent.status === "offline") return "waiting";
      if (sent.status !== "sent") return sent.status;
      if (sent.ref && reply.source)
        remember(link.chat, sent.ref, {
          ...reply.source,
          ...(parts.length > 1 ? { part: reply.next } : {}),
        });
    }
    return "sent";
  }

  function push(link: Link, reply: Omit<StoredReply, "next">) {
    link.chat.outbox.push({ ...reply, next: 0 });
  }
  /** 发一句固定文字 */
  function say(link: Link, text: string, turnId?: string) {
    push(link, { text, turnId });
    background(
      link,
      persist(link.life.signal).then(() => {
        flush(link);
      }),
    );
  }

  // ── 引用 ──

  function remember(chat: StoredChat, id: string, position: Omit<StoredRef, "id">) {
    chat.refs = [...chat.refs.filter((ref) => ref.id !== id), { id, ...position }].slice(
      -REFS_KEPT,
    );
  }

  /** 平台没带原文时，按编号从助理对话里取 */
  function quoteOf(link: Link, session: ChatSession, message: ChatIncoming, batch: StoredBatch) {
    const { quote } = message;
    if (!quote) return undefined;
    const ref = quote.id ? link.chat.refs.find((item) => item.id === quote.id) : undefined;
    const known = ref?.session === session.id ? ref : undefined;
    const event = known && session.events().find((item) => item.seq === known.seq);
    let text = quote.text?.trim();
    if (!text && quote.id && !known) {
      // 同一批或前一批尚在排队，还没有 message.user 可以查。
      for (const pending of link.chat.inbox) {
        for (const item of pending.messages) {
          if (item === message) break;
          if (item.refs.includes(quote.id))
            return item.text.trim() ? { text: item.text.trim() } : null;
        }
        if (pending === batch) break;
      }
    }
    if (!text && event?.type === "message.user") {
      const { attachments = [], files = [] } = event.payload;
      const original = userEntryText(event.payload);
      if (known?.range) {
        const fragment = original.slice(...known.range);
        return fragment ? { text: fragment, seq: event.seq } : null;
      }
      text = [
        original,
        ...attachments.map(({ label }) => mediaLabel("image", label)),
        ...files.map(({ label }) => mediaLabel("file", label)),
      ]
        .filter(Boolean)
        .join("\n");
    } else if (!text && event?.type === "message.assistant") {
      text = replyText(session.events(), event);
      if (known?.part !== undefined) {
        const parts = outgoing(link, { text, markdown: true, next: 0 });
        text = parts[known.part]?.text ?? text;
      }
    } else if (!text && event?.type === "assistant.notified") {
      text = notificationText(event.payload);
    }
    return text ? { text, ...(event ? { seq: event.seq } : {}) } : null;
  }

  // ── 收件 ──

  function linkOf(channel: AssistantChannel | undefined): Link | undefined {
    return channel && [...links.values()].find((link) => link.chat.id === channel.connection);
  }

  async function receive(link: Link, messages: ChatIncoming[], state?: Record<string, unknown>) {
    const { chat } = link;
    Object.assign(chat.adapter, state);
    const actions: (() => void)[] = [];
    const changed = new Set<StoredBatch>();
    for (const message of messages) {
      if (chat.seen.includes(message.id)) continue;
      chat.seen = [...chat.seen, message.id].slice(-SEEN_KEPT);
      if (message.sentAt !== undefined && message.sentAt < chat.since - CLOCK_SKEW_MS) continue;
      if (message.attachments.length === 0 && message.text.trim().toLowerCase() === "/stop") {
        actions.push(() => {
          stopTurn(link);
        });
        continue;
      }
      const answer = answerTo(link, message);
      if (answer) {
        actions.push(answer);
        continue;
      }
      if (message.untranscribed) push(link, { text: CHAT_TEXTS.untranscribed });
      if (!message.text.trim() && message.attachments.length === 0) continue;
      place(link, message, changed);
    }
    await persist(link.life.signal);
    for (const action of actions) action();
    if (chat.outbox.length > 0) flush(link);
    for (const batch of changed)
      if (chat.inbox.includes(batch) && !link.sealed.has(batch)) wait(link, batch);
    refreshTyping(link);
  }

  /** 先更新截止时间，等消息和游标写盘后再启动计时或投递。 */
  function place(link: Link, message: ChatIncoming, changed: Set<StoredBatch>) {
    const { inbox } = link.chat;
    const last = inbox.at(-1);
    const now = Date.now();
    if (last && !link.sealed.has(last)) {
      clearTimeout(link.timers.get(last));
      changed.add(last);
      const previous = last.messages.at(-1);
      if (
        (last.dueAt === undefined || last.dueAt > now) &&
        attachmentCount(last) + message.attachments.length <= ATTACHMENT_MAX_COUNT &&
        (message.sentAt === undefined ||
          previous?.sentAt === undefined ||
          message.sentAt - previous.sentAt <= MERGE_GAP_MS)
      ) {
        if (hasText(last)) last.dueAt = now + timing.textMs;
        else if (message.text.trim()) last.dueAt = now;
        last.messages.push(message);
        return;
      }
      last.dueAt = now;
    }
    const batch = {
      id: randomUUID(),
      messages: [message],
      dueAt: now + (message.text.trim() ? timing.textMs : timing.mediaMs),
    };
    inbox.push(batch);
    changed.add(batch);
  }

  function wait(link: Link, batch: StoredBatch) {
    const limit = hasText(batch) ? timing.textMs : timing.mediaMs;
    const remaining = batch.dueAt === undefined ? limit : Math.min(limit, batch.dueAt - Date.now());
    if (remaining <= 0) {
      begin(link, batch);
      return;
    }
    link.timers.set(
      batch,
      setTimeout(() => {
        begin(link, batch);
      }, remaining),
    );
  }

  /** 封口后不再并入新消息 */
  function begin(link: Link, batch: StoredBatch) {
    clearTimeout(link.timers.get(batch));
    link.timers.delete(batch);
    if (link.sealed.has(batch)) return;
    link.sealed.add(batch);
    const work = link.preparing.then(() => submit(link, batch));
    background(link, work);
    link.preparing = work.catch(() => undefined);
  }

  function discard(link: Link, batch: StoredBatch) {
    clearTimeout(link.timers.get(batch));
    link.timers.delete(batch);
    link.sealed.delete(batch);
    link.delivered.delete(batch);
    link.chat.inbox = link.chat.inbox.filter((item) => item !== batch);
    refreshTyping(link);
  }

  async function submit(link: Link, batch: StoredBatch) {
    const { chat } = link;
    const { signal } = link.life;
    const session = held?.session;
    if (!session || !chat.inbox.includes(batch)) return;
    if (!batch.prepared) {
      const { files, problems } = await fetchAttachments(link, batch);
      signal.throwIfAborted();
      const text = batch.messages
        .map((message) => message.text.trim())
        .filter(Boolean)
        .join("\n");
      for (const problem of problems) push(link, { text: problem });
      // 下载期间用 /stop 丢弃了
      if (!chat.inbox.includes(batch)) return;
      if (!text && files.length === 0) {
        discard(link, batch);
      } else {
        const quotes = batch.messages.map((message) => quoteOf(link, session, message, batch));
        const sentAt = batch.messages.find((message) => message.sentAt !== undefined)?.sentAt;
        try {
          const prepared = await session.prepare(
            { text, attachments: files, quotes: quotes.filter((quote) => !!quote) },
            signal,
          );
          prepared.channel = {
            platform: link.adapter.platform,
            connection: chat.id,
            input: batch.id,
            ...(sentAt === undefined ? {} : { sentAt: new Date(sentAt).toISOString() }),
            ...(quotes.includes(null) ? { quoteMissing: true } : {}),
          };
          batch.prepared = prepared;
        } catch (error) {
          signal.throwIfAborted();
          discard(link, batch);
          const known =
            error instanceof Error && "code" in error && error.code === "invalid_command";
          push(link, {
            text: known ? CHAT_TEXTS.failed(error.message) : CHAT_TEXTS.notStarted,
          });
        }
      }
      await persist(signal);
      if (chat.outbox.length > 0) flush(link);
    }
    const { prepared } = batch;
    if (!prepared || !chat.inbox.includes(batch)) return;
    const withdraw = new AbortController();
    link.delivered.set(batch, withdraw);
    link.held = false;
    const waiting = () => {
      link.held = true;
      say(link, CHAT_TEXTS.notStarted);
      refreshTyping(link);
    };
    void session.deliver(prepared, withdraw.signal, waiting).then(
      ({ result }) => {
        settle(link, batch, result);
      },
      (error: unknown) => {
        // 会话已不可用。留在收件里，助理重新打开后再执行。
        options.warn("chat_deliver_failed", errorLabel(error));
      },
    );
    refreshTyping(link);
  }

  /** 还在收件里说明没有写进对话：被撤回，或没能开始 */
  function settle(link: Link, batch: StoredBatch, result: "done" | "error" | "aborted") {
    const { stopping } = link;
    if (link.life.signal.aborted || link.closing || !link.chat.inbox.includes(batch)) return;
    link.stopping = false;
    discard(link, batch);
    if (stopping) say(link, CHAT_TEXTS.stopped);
    else if (result === "aborted") background(link, persist(link.life.signal));
    else say(link, CHAT_TEXTS.notStarted);
  }

  /** 写进对话了，不再需要重放 */
  function executed(link: Link, input: string, seq: number, session: string) {
    const batch = link.chat.inbox.find((item) => item.id === input);
    if (!batch) return;
    link.held = false;
    let offset = 0;
    for (const message of batch.messages) {
      const length = message.text.trim().length;
      const end = offset + length;
      for (const id of message.refs)
        remember(link.chat, id, {
          session,
          seq,
          ...(batch.messages.length > 1 ? { range: [offset, end] as [number, number] } : {}),
          ...(message === batch.messages.at(-1) && id === message.replyTo
            ? { replyTarget: true as const }
            : {}),
        });
      if (length) offset = end + 1;
    }
    discard(link, batch);
    background(link, persist(link.life.signal));
  }

  async function fetchAttachments(link: Link, batch: StoredBatch) {
    const files: AttachmentInput[] = [];
    const problems = new Set<string>();
    const all = batch.messages.flatMap((message) => message.attachments);
    if (all.length > ATTACHMENT_MAX_COUNT) problems.add(CHAT_TEXTS.tooManyAttachments);
    for (const attachment of all.slice(0, ATTACHMENT_MAX_COUNT)) {
      const limit = attachment.image ? IMAGE_MAX_BYTES : FILE_MAX_BYTES;
      const data =
        (attachment.bytes ?? 0) > limit ? "too_large" : await download(link, attachment, limit);
      if (data === "too_large") problems.add(CHAT_TEXTS.attachmentTooLarge);
      else if (!data) problems.add(CHAT_TEXTS.attachmentFailed);
      else {
        const label = displayName(attachment.name);
        files.push({
          data,
          // 图片的真实格式由 Core 按内容识别
          mimeType: attachment.image
            ? "application/octet-stream"
            : (attachment.mimeType ?? "application/octet-stream"),
          source: "upload",
          ...(label ? { label } : {}),
        });
      }
    }
    return { files, problems };
  }
  async function download(link: Link, { ref }: ChatAttachment, limit: number) {
    const { signal } = link.life;
    for (let attempt = 1; ; attempt++) {
      try {
        return await link.connection.download(ref, limit);
      } catch (error) {
        signal.throwIfAborted();
        const failure = error instanceof ChatError ? error : undefined;
        if (failure?.code === "too_large") return "too_large";
        if (failure?.kind === "rejected" || attempt >= DOWNLOAD_ATTEMPTS || link.expired) {
          options.warn("chat_download_failed", errorLabel(error));
          return undefined;
        }
        await delay(timing.retryMs * attempt, undefined, { signal });
      }
    }
  }

  /** 停这个聊天的轮次，或排在它前面的那一轮 */
  function stopTurn(link: Link) {
    const session = held?.session;
    if (!session) return;
    const { chat } = link;
    const waiting = chat.inbox.some((batch) => link.delivered.has(batch));
    if (turn?.connections.has(chat.id)) {
      // 轮次结束时会回复
      session.interrupt();
    } else if (turn && waiting) {
      session.interrupt();
      say(link, CHAT_TEXTS.stopped);
    } else if (waiting && link.held) {
      link.stopping = true;
      link.held = false;
      for (const withdraw of [...link.delivered.values()]) withdraw.abort();
    } else if (waiting) {
      link.stopping = true;
      session.interrupt();
    } else if (chat.inbox.length > 0) {
      for (const batch of chat.inbox) discard(link, batch);
      say(link, CHAT_TEXTS.stopped);
    }
  }

  // ── 确认 ──

  function addCard(link: Link, card: Card) {
    if (link.handled.has(card.id) || link.cards.some((item) => item.id === card.id)) return;
    link.cards.push(card);
    showCard(link);
    refreshTyping(link);
  }
  /** 请求结束：不再显示，处理过的记录也一起清掉 */
  function endCards(link: Link, match: (card: Card) => boolean) {
    for (const [id, card] of link.handled) if (match(card)) link.handled.delete(id);
    dropCards(link, match);
  }
  function dropCards(link: Link, match: (card: Card) => boolean) {
    if (!link.cards.some(match)) return;
    link.cards = link.cards.filter((card) => !match(card));
    showCard(link);
    refreshTyping(link);
  }
  async function recordCard(link: Link, card: Card, status: AssistantChatDelivery["status"]) {
    if (!card.turnId) return;
    await held?.session
      .record({
        turnId: card.turnId,
        requestId: card.id,
        platform: link.adapter.platform,
        connection: link.chat.id,
        status,
      })
      .catch(() => undefined);
  }
  /** 一次只发一张，答完再发下一张 */
  function showCard(link: Link) {
    const card = link.cards[0];
    if (!card || card.shown || link.closing) return;
    if (link.expired) {
      card.shown = true;
      link.handled.set(card.id, card);
      background(link, recordCard(link, card, "failed"));
      dropCards(link, (item) => item === card);
      return;
    }
    card.shown = true;
    link.sending = link.sending.then(() => present(link, card));
    background(link, link.sending);
    link.sending = link.sending.catch(() => undefined);
  }
  async function present(link: Link, card: Card) {
    const { adapter } = link;
    const current = () => link.cards[0] === card && !link.closing;
    if (!current()) return;
    let sent: ChatSent | undefined;
    let text: string = CHAT_TEXTS.approvalElsewhere;
    if (!card.elsewhere) {
      const approval = approvalText(card.subjects, await options.titles(), adapter.literal);
      text = approval.numbered;
      if (adapter.buttons && approval.markdown && approval.markdown.length <= adapter.maxText) {
        card.nonce = randomUUID();
        sent = await transmit(link, {
          text: approval.markdown,
          markdown: true,
          buttons: [
            { label: CHAT_TEXTS.allow, data: `${card.nonce}:1` },
            { label: CHAT_TEXTS.deny, data: `${card.nonce}:2` },
          ],
        });
        if (sent.status === "failed" && sent.buttons) {
          card.nonce = undefined;
          sent = undefined;
        }
      }
    }
    const buttons = sent !== undefined;
    const tooLong = text.length > adapter.maxText;
    const notice = card.elsewhere === true || tooLong;
    if (!sent) {
      if (!current()) return;
      sent = await transmit(link, { text: tooLong ? CHAT_TEXTS.approvalTooLong : text });
    }
    if (sent.status === "offline") {
      card.shown = false;
      const first = !card.waiting;
      card.waiting = true;
      if (first) await recordCard(link, card, "waiting");
      retryLater(link);
    } else if (sent.status === "sent" && !buttons && !notice) {
      card.openedAt = sent.at;
      card.ref = sent.ref;
      await recordCard(link, card, "sent");
    } else if (notice && !buttons) {
      // 仅提示到电脑或手机处理，聊天里无法确认，系统通知照常发
      await recordCard(link, card, "failed");
    } else {
      await recordCard(link, card, sent.status);
    }
    background(link, save());
    // 只能在电脑上处理的，不挡住后面的卡片
    if (notice && !buttons && sent.status !== "offline") {
      link.handled.set(card.id, card);
      dropCards(link, (item) => item === card);
    }
  }

  /** 这条消息是对当前卡片的答复时，返回要执行的动作 */
  function answerTo(link: Link, message: ChatIncoming): (() => void) | undefined {
    const card = link.cards[0];
    if (card?.openedAt === undefined || message.attachments.length > 0) return undefined;
    if (!message.text.trim()) return undefined;
    if ((message.sentAt ?? Date.now()) < card.openedAt)
      return parseApproval(message.text) === undefined ? undefined : () => undefined;
    // 引用着别的消息说话，不是在回答这张卡片
    if (message.quote?.id && card.ref && message.quote.id !== card.ref) return undefined;
    const allow = parseApproval(message.text);
    return allow === undefined ? undefined : decide(link, card, allow);
  }
  /** 已在电脑上答过时，会话会拒绝第二个答复 */
  function decide(link: Link, card: Card, allow: boolean): () => void {
    link.handled.set(card.id, card);
    link.cards = link.cards.filter((item) => item !== card);
    return () => {
      void held?.session.approve(card.id, allow, card.childSessionId).catch((error: unknown) => {
        rejected(link, card, error);
      });
      showCard(link);
      refreshTyping(link);
    };
  }
  /**
   * Core 不接受这个答复时请求仍在等待：卡片放回队首，改为提示到别处处理。
   * 已在别处答过（unknown_request）时请求已经结束，不做任何事。
   */
  function rejected(link: Link, card: Card, error: unknown) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code !== "invalid_reply") return;
    options.warn("chat_reply_rejected", "invalid_reply");
    if (link.closing || link.cards.some((item) => item.id === card.id)) return;
    // 答复已记为处理过，放回去改发一次提示
    link.handled.delete(card.id);
    link.cards.unshift({
      ...card,
      elsewhere: true,
      shown: false,
      openedAt: undefined,
      nonce: undefined,
      ref: undefined,
    });
    showCard(link);
    refreshTyping(link);
  }
  function clicked(link: Link, data: string) {
    const card = link.cards[0];
    if (!card?.nonce) return;
    if (data === `${card.nonce}:1`) decide(link, card, true)();
    else if (data === `${card.nonce}:2`) decide(link, card, false)();
  }

  // ── 正在输入 ──

  function refreshTyping(link: Link) {
    const { chat } = link;
    const own = turn?.connections.has(chat.id);
    // 排在别人后面时还没有开始处理
    const starting = chat.inbox.some(
      (batch) => (!turn && !link.held) || !link.delivered.has(batch),
    );
    const on =
      link.online && !link.closing && link.cards.length === 0 && (own === true || starting);
    if (on === (link.typing !== undefined)) return;
    const send = () => {
      link.connection.typing(on).catch(() => undefined);
    };
    clearInterval(link.typing);
    link.typing = on ? setInterval(send, link.adapter.typingMs) : undefined;
    link.typing?.unref();
    if (link.online && !link.closing) send();
  }

  // ── 会话事件 ──

  function assistantText(event: DurableEvent & { type: "message.assistant" }): string {
    return event.payload.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("")
      .trim();
  }
  /** 回复的文字；问了用户时后面接着题目和带编号的选项 */
  function replyText(
    events: readonly DurableEvent[],
    event: DurableEvent & { type: "message.assistant" },
  ): string {
    const question = questionIn(events, event);
    return [assistantText(event), question && askedQuestionText(question)]
      .filter(Boolean)
      .join("\n\n");
  }
  function questionIn(
    events: readonly DurableEvent[],
    { payload }: DurableEvent & { type: "message.assistant" },
  ) {
    for (const { callId } of payload.toolCalls) {
      const started = events.findLast(
        (item) => item.type === "tool.started" && item.payload.callId === callId,
      );
      const completed = events.findLast(
        (item) => item.type === "tool.completed" && item.payload.callId === callId,
      );
      if (started?.type !== "tool.started" || completed?.type !== "tool.completed") continue;
      const question = askedQuestion(started.payload.input, completed.payload.output);
      if (question) return question;
    }
    return undefined;
  }
  const notificationText = ({ title, body }: { title: string; body: string }) =>
    [title.trim(), body.trim()].filter(Boolean).join("\n");

  function participants(turnId: string | undefined, before = Infinity) {
    const messages =
      held?.session
        .events()
        .filter((e) => e.type === "message.user" && e.turnId === turnId && e.seq <= before) ?? [];
    const targets = new Set<Link>();
    for (const event of messages) {
      if (event.type !== "message.user") continue;
      const link = linkOf(event.payload.channel);
      if (link) targets.add(link);
    }
    return targets;
  }
  function firstMessage(turnId: string | undefined) {
    if (!turnId) return undefined;
    const first = held?.session
      .events()
      .findLast(
        (event) => event.turnId === turnId && event.type === "message.user" && !event.payload.steer,
      );
    return first?.type === "message.user" ? first.payload : undefined;
  }

  function isBriefingTurn(events: readonly DurableEvent[], turnId: string | undefined): boolean {
    if (!turnId) return false;
    return events.some(
      (item) =>
        item.turnId === turnId &&
        item.type === "message.user" &&
        !item.payload.steer &&
        item.payload.schedule?.kind === "briefing",
    );
  }

  /** 这条日志要发给这个聊天的内容 */
  function repliesFor(
    events: readonly DurableEvent[],
    event: DurableEvent,
    chat: StoredChat,
    session: string,
  ): Omit<StoredReply, "next">[] {
    if (event.type === "assistant.notified") {
      if (!chat.briefing) return [];
      // 简报轮次留到本轮结束再决定：有正文时只发正文，没有正文时才发通知
      if (isBriefingTurn(events, event.turnId)) return [];
      return [{ text: notificationText(event.payload), source: { session, seq: event.seq } }];
    }
    if (event.type !== "turn.completed" && !(event.type === "message.user" && event.payload.steer))
      return [];
    const { turnId } = event;
    const inside = events.filter((item) => item.turnId === turnId && item.seq < event.seq);
    const last = inside.findLast(
      (item) => item.type === "message.assistant" || item.type === "message.user",
    );
    if (
      event.type === "message.user" &&
      (last?.type !== "message.assistant" || last.payload.toolCalls.length > 0)
    )
      return [];
    // 只按这之前已经插话的聊天发送；插话前写的段落不补发。
    const before = inside.filter((item) => last === undefined || item.seq < last.seq);
    const own = before.findLast(
      (item) => item.type === "message.user" && item.payload.channel?.connection === chat.id,
    );
    const anyOwn = inside.some(
      (item) => item.type === "message.user" && item.payload.channel?.connection === chat.id,
    );
    const briefing =
      chat.briefing &&
      inside.some(
        (item) => item.type === "message.user" && item.payload.schedule?.kind === "briefing",
      );
    const replyTo =
      own &&
      chat.refs.findLast((ref) => ref.replyTarget && ref.session === session && ref.seq === own.seq)
        ?.id;
    const { reason, error } =
      event.type === "turn.completed"
        ? event.payload
        : { reason: "done" as const, error: undefined };
    if (reason === "aborted") {
      const latest = inside.findLast(
        (item) => item.type === "message.user" && item.payload.channel?.connection === chat.id,
      );
      if (!latest) return [];
      const stoppedTo = chat.refs.findLast(
        (ref) => ref.replyTarget && ref.session === session && ref.seq === latest.seq,
      )?.id;
      return [{ turnId, replyTo: stoppedTo, text: CHAT_TEXTS.stopped }];
    }
    const text =
      last?.type === "message.assistant" &&
      (last.payload.toolCalls.length === 0 || questionIn(inside, last))
        ? replyText(inside, last)
        : "";
    const failure = reason === "done" ? "" : assistantFailure(reason, error?.message);
    if (!text) {
      if (event.type === "turn.completed" && briefing) {
        const notices = inside.filter(
          (item): item is DurableEvent & { type: "assistant.notified" } =>
            item.type === "assistant.notified",
        );
        if (notices.length > 0)
          return notices.map((item) => ({
            text: notificationText(item.payload),
            source: { session, seq: item.seq },
          }));
      }
      return failure && anyOwn ? [{ turnId, text: failure }] : [];
    }
    if (!own && !briefing) return [];
    return [
      {
        turnId,
        replyTo,
        text: [text, failure].filter(Boolean).join("\n\n"),
        markdown: true,
        ...(last ? { source: { session, seq: last.seq } } : {}),
      },
    ];
  }

  /** 从上次处理到的位置往后看日志。直播和重启走同一条路。 */
  function collect(only: Iterable<Link> = links.values()) {
    const session = held?.session;
    if (!session) return;
    const events = session.events();
    const seq = events.at(-1)?.seq ?? 0;
    for (const link of only) {
      const { chat } = link;
      const from = chat.done.session === session.id ? chat.done.seq : 0;
      const start = events.findLastIndex((event) => event.seq <= from) + 1;
      let found = false;
      for (const event of events.slice(start)) {
        for (const reply of repliesFor(events, event, chat, session.id)) {
          push(link, reply);
          found = true;
        }
      }
      chat.done = { session: session.id, seq };
      if (found)
        background(
          link,
          persist(link.life.signal).then(() => {
            flush(link);
          }),
        );
    }
  }

  function noteScheduled(turnId: string | undefined) {
    if (!turnId || turnId === notedTurn) return;
    notedTurn = turnId;
    for (const link of links.values())
      if (link.chat.briefing) say(link, CHAT_TEXTS.scheduledApproval);
  }

  function onEvent(event: RuntimeEvent) {
    const session = held?.session;
    if (!session) return;
    switch (event.type) {
      case "message.user": {
        const { channel, steer } = event.payload;
        if (!steer) turn = { id: event.turnId, connections: new Set() };
        if (channel) turn?.connections.add(channel.connection);
        const link = linkOf(channel);
        if (link && channel?.input) executed(link, channel.input, event.seq, session.id);
        if (steer) collect();
        break;
      }
      case "permission.requested": {
        const { requestId: id, subjects } = event.payload;
        const source = firstMessage(event.turnId);
        const targets = participants(event.turnId);
        for (const link of targets) addCard(link, { id, subjects, turnId: event.turnId });
        if (!targets.size && source?.schedule) noteScheduled(event.turnId);
        return;
      }
      case "permission.resolved": {
        const { requestId } = event.payload;
        for (const link of links.values()) endCards(link, (card) => card.id === requestId);
        return;
      }
      case "subagent.permissions": {
        const { pending } = event.payload;
        for (const link of links.values())
          endCards(
            link,
            (card) =>
              card.childSessionId !== undefined &&
              !pending.some((item) => item.requestId === card.id),
          );
        for (const { requestId: id, childSessionId, parentCallId, subjects } of pending) {
          const launch = session
            .events()
            .findLast(
              (item) => item.type === "tool.started" && item.payload.callId === parentCallId,
            );
          const source = firstMessage(launch?.turnId);
          const targets = participants(launch?.turnId, launch?.seq);
          for (const link of targets)
            addCard(link, { id, childSessionId, subjects, turnId: launch?.turnId });
          if (!targets.size && source?.schedule) noteScheduled(launch?.turnId);
        }
        return;
      }
      case "turn.completed":
        turn = undefined;
        for (const link of links.values())
          endCards(link, (card) => !card.childSessionId && card.turnId === event.turnId);
        collect();
        break;
      case "assistant.notified":
        collect();
        return;
      case "input.pending":
        // 待发内容可能在界面上改过
        for (const link of links.values())
          if (link.delivered.size > 0) background(link, persist(link.life.signal));
        return;
      default:
        return;
    }
    for (const link of links.values()) refreshTyping(link);
  }

  /** 重新订阅，并补上还没结束的那一轮 */
  function listen() {
    const session = held?.session;
    if (!session) return;
    unsubscribe?.();
    const events = session.events();
    const start = events.findLastIndex((event) => event.type === "turn.completed") + 1;
    turn = undefined;
    for (const event of events.slice(start)) onEvent(event);
    unsubscribe = session.subscribe(onEvent);
  }

  // ── 连接 ──

  function expire(link: Link) {
    if (link.expired) return;
    link.expired = true;
    link.online = false;
    link.wire.abort();
    clearTimeout(link.retry);
    refreshTyping(link);
    publish();
    // 登录失效后发不出去，也不会在重新扫码后补发
    flush(link);
  }

  async function keepAlive(link: Link) {
    const { signal } = link.wire;
    const stopped = () => signal.aborted;
    let attempt = 0;
    let reported = "";
    while (!stopped()) {
      let least = 0;
      try {
        await link.connection.run();
      } catch (error) {
        if (stopped()) return;
        const label = errorLabel(error);
        if (label !== reported)
          options.warn("chat_connection_failed", `${link.adapter.platform} ${label}`);
        reported = label;
        if (error instanceof ChatError) {
          if (error.kind === "expired") {
            expire(link);
            return;
          }
          least = error.retryMs;
        }
      }
      attempt = link.online && Date.now() - link.onlineAt >= STABLE_MS ? 0 : attempt + 1;
      link.online = false;
      refreshTyping(link);
      publish();
      const pause = Math.min(timing.retryMs * 2 ** Math.max(attempt - 1, 0), timing.retryMaxMs);
      await delay(Math.max(least, pause * (0.75 + Math.random() / 2)), undefined, { signal }).catch(
        () => undefined,
      );
    }
  }

  function open(chat: StoredChat, adapter: ChatAdapter, credential: ChatCredential | undefined) {
    const life = new AbortController();
    const wire = new AbortController();
    life.signal.addEventListener("abort", () => {
      wire.abort();
    });
    const connection = adapter.connect({
      credential: credential ?? { secret: "", account: chat.account },
      signal: wire.signal,
      state: chat.adapter,
      save: () => persist(life.signal),
      online() {
        if (link.online || link.expired || link.closing) return;
        link.online = true;
        link.onlineAt = Date.now();
        publish();
        resume(link);
        refreshTyping(link);
      },
      receive: (messages, state) => receive(link, messages, state),
      button(data) {
        clicked(link, data);
      },
    });
    const link: Link = {
      chat,
      adapter,
      connection,
      life,
      wire,
      running: Promise.resolve(),
      online: false,
      onlineAt: 0,
      expired: credential === undefined,
      closing: false,
      sending: Promise.resolve(),
      retry: undefined,
      retries: 0,
      preparing: Promise.resolve(),
      timers: new Map(),
      sealed: new Set(),
      delivered: new Map(),
      held: false,
      stopping: false,
      cards: [],
      handled: new Map(),
      typing: undefined,
    };
    links.set(adapter.platform, link);
    return link;
  }

  /** 接上次停下的地方：结果不明的不重发，执行过的不再执行，其余照常继续 */
  async function start(link: Link) {
    const session = held?.session;
    if (!session) return;
    const { chat } = link;
    for (const event of session.events())
      if (event.type === "message.user" && event.payload.channel?.input)
        executed(link, event.payload.channel.input, event.seq, session.id);
    for (const reply of chat.outbox.filter((item) => item.sending)) {
      chat.outbox = chat.outbox.filter((item) => item !== reply);
      await record(link, reply, "unknown");
    }
    collect([link]);
    for (const batch of [...chat.inbox])
      if (batch.prepared) begin(link, batch);
      else wait(link, batch);
    if (link.expired) flush(link);
    else link.running = keepAlive(link);
  }

  /** `drain`：给正在发送的消息留时间，然后保存状态 */
  async function close(link: Link, drain: boolean) {
    const { online } = link;
    link.closing = true;
    clearTimeout(link.retry);
    for (const timer of link.timers.values()) clearTimeout(timer);
    link.timers.clear();
    refreshTyping(link);
    if (drain) {
      const limit = new AbortController();
      await Promise.race([
        link.sending,
        delay(timing.drainMs, undefined, { signal: limit.signal }).catch(() => undefined),
      ]);
      limit.abort();
    }
    link.life.abort();
    links.delete(link.adapter.platform);
    await Promise.all([link.running, link.sending, link.preparing]);
    if (online) await link.connection.close().catch(() => undefined);
  }

  /** 删掉这个聊天的状态，可以重复执行。微信留着凭据，供重新扫码时恢复。 */
  async function forget(platform: string) {
    const link = links.get(platform);
    if (link) await close(link, false);
    chats = Object.fromEntries(Object.entries(chats).filter(([key]) => key !== platform));
    try {
      await commit();
    } finally {
      if (adapters.get(platform)?.retainsCredential !== true)
        await options.credentials()?.delete(credentialKey(platform));
    }
  }

  async function detach() {
    unsubscribe?.();
    unsubscribe = undefined;
    for (const pairing of pairings.values()) pairing.abort(new ChatPairError("unavailable"));
    await Promise.all([...links.values()].map((link) => close(link, true)));
    if (held) await save().catch(() => undefined);
    held = undefined;
    turn = undefined;
    notedTurn = undefined;
    // 连接还在，只是不归这个后台管了
    const kept = chats;
    chats = {};
    publish(kept);
  }

  async function adopt(adapter: ChatAdapter, credential: ChatCredential) {
    const { platform } = adapter;
    const credentials = options.credentials();
    if (!held || !credentials) throw new ChatPairError("unavailable");
    try {
      const value = JSON.stringify(credential);
      if ((await credentials.get(credentialKey(platform))) !== value)
        await credentials.set(credentialKey(platform), value);
    } catch {
      throw new ChatPairError("no_credential_backend");
    }
    const link = links.get(platform);
    if (link) await close(link, false);
    const previous = chats[platform];
    const { session, assistant } = held;
    // 同一个人重新扫码时接着用原来的连接。读取位置属于旧的登录，靠去重记录避免重复。
    const chat: StoredChat =
      previous?.account.user === credential.account.user
        ? { ...previous, account: credential.account, adapter: {}, failed: undefined }
        : {
            id: randomUUID(),
            assistant,
            account: credential.account,
            since: Date.now(),
            adapter: {},
            seen: [],
            inbox: [],
            outbox: [],
            refs: [],
            done: { session: session.id, seq: session.events().at(-1)?.seq ?? 0 },
          };
    const before = chats;
    chats = { ...chats, [platform]: chat };
    try {
      await commit();
    } catch (error) {
      chats = before;
      throw error;
    }
    await start(open(chat, adapter, credential));
    listen();
  }

  function failureOf(error: unknown): AssistantChatPairFailure {
    if (error instanceof ChatPairError) return error.reason;
    if (error instanceof ChatError)
      return error.kind === "offline" || error.kind === "unknown" ? "offline" : "rejected";
    return "rejected";
  }

  return {
    /** 接管助理当前段。连接在后台建立，失败不影响助理。 */
    attach(session: ChatSession, assistant: string): void {
      void serial(async () => {
        if (held) await detach();
        chats = await options.store.read();
        held = { session, assistant };
        // 别的助理留下的连接已经没有主人
        for (const [platform, chat] of Object.entries(chats))
          if (chat.assistant !== assistant) await forget(platform);
        const opened: Link[] = [];
        for (const [platform, chat] of Object.entries(chats)) {
          const adapter = adapters.get(platform);
          if (!adapter) continue;
          const credential = parseCredential(
            await options
              .credentials()
              ?.get(credentialKey(platform))
              .catch(() => undefined),
          );
          opened.push(open(chat, adapter, credential));
        }
        for (const link of opened) await start(link);
        listen();
        publish();
      }).catch((error: unknown) => {
        options.warn("chat_start_failed", errorLabel(error));
      });
    },
    detach: () => serial(detach),
    /** 助理已删除 */
    removed: (assistant: string) =>
      serial(async () => {
        if (!held) chats = await options.store.read();
        for (const [platform, chat] of Object.entries(chats))
          if (chat.assistant === assistant) await forget(platform);
        publish();
      }),
    async list(): Promise<AssistantChatPlatform[]> {
      return overview(held ? chats : await options.store.read());
    },
    subscribe(listener: (platforms: AssistantChatPlatform[]) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    disconnect: (platform: string) => {
      pairings.get(platform)?.abort(new ChatPairError("superseded"));
      return serial(async () => {
        if (!held) return false;
        try {
          await forget(platform);
        } finally {
          publish();
        }
        return true;
      });
    },
    setBriefing: (platform: string, on: boolean) =>
      serial(async () => {
        const chat = chats[platform];
        if (!held || !chat || !adapters.get(platform)?.proactive) return false;
        const before = chat.briefing;
        chat.briefing = on || undefined;
        try {
          await commit();
        } catch (error) {
          chat.briefing = before;
          throw error;
        }
        publish();
        return true;
      }),
    has: (platform: string) => adapters.has(platform),
    /** 同一平台再次开始时，上一次作废。二维码只交给发起的一方。 */
    pair(platform: string, update: (state: AssistantChatPairing) => void): ChatPairingHandle {
      const adapter = adapters.get(platform);
      if (!adapter) throw new Error(`unknown chat platform ${platform}`);
      pairings.get(platform)?.abort(new ChatPairError("superseded"));
      const control = new AbortController();
      const { signal } = control;
      pairings.set(platform, control);
      const report = (state: AssistantChatPairing) => {
        if (!signal.aborted) update(state);
      };
      let answer: ((code: string) => void) | undefined;
      const run = async () => {
        const credentials = options.credentials();
        // 等助理接管完成，后台刚启动时也能扫码
        await tail;
        if (!held) throw new ChatPairError("unavailable");
        if (!credentials || credentials.backend() === "none")
          throw new ChatPairError("no_credential_backend");
        const retained = adapter.retainsCredential
          ? parseCredential(await credentials.get(credentialKey(platform)).catch(() => undefined))
          : undefined;
        for (let codes = 1; ; codes++) {
          try {
            const credential = await adapter.pair({
              signal,
              retained,
              show(qr) {
                report({ state: "waiting", qr });
              },
              state(state) {
                report({ state });
              },
              code: () =>
                new Promise<string>((resolve, reject) => {
                  answer = resolve;
                  signal.addEventListener("abort", () => {
                    reject(signal.reason as Error);
                  });
                }),
            });
            await serial(async () => {
              signal.throwIfAborted();
              await adopt(adapter, credential);
            });
            return;
          } catch (error) {
            const renew =
              error instanceof ChatPairError &&
              (error.reason === "expired" || error.reason === "code_blocked");
            if (!renew || codes >= MAX_CODES) throw error;
          }
        }
      };
      run()
        .then(
          () => {
            report({ state: "connected" });
          },
          (error: unknown) => {
            // 发起的一方自己取消时没有原因，不用再通知
            if (signal.aborted && !(signal.reason instanceof ChatPairError)) return;
            const reason = failureOf(signal.aborted ? signal.reason : error);
            options.warn("chat_pair_failed", `${platform} ${reason}`);
            update({ state: "failed", reason });
          },
        )
        .finally(() => {
          if (pairings.get(platform) === control) pairings.delete(platform);
          publish();
        });
      return {
        submitCode(code) {
          if (!answer || !/^\d{1,12}$/.test(code)) return false;
          answer(code);
          answer = undefined;
          return true;
        },
        cancel() {
          control.abort();
        },
      };
    },
  };
}
