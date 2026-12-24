/**
 * Session 实现：单一写入通道保证"先写后发"；seq 只由日志决定。
 */
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  encodeDurableEvent,
  formatPageCommentsBlock,
  stripInlineFromFiles,
  type DurableEvent,
  type DurablePayload,
  type DurableType,
  type EphemeralEvent,
  type EphemeralPayload,
  type EphemeralType,
  type RuntimeEvent,
} from "../protocol/index.js";
import { channelContext } from "../protocol/chat-channel.js";
import { externalSessionTitle } from "../protocol/external-update.js";
import type { FileSystem } from "../platform/index.js";
import { foldEvents } from "./fold.js";
import { SessionError } from "./errors.js";
import type {
  EmitOptions,
  Session,
  SessionHealth,
  SessionListener,
  SessionRecovery,
  SessionState,
} from "./types.js";

export function newRunId(): string {
  return `run-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

/**
 * 是否由用户发出的消息：排除子代理、后台命令、合奏留言投递与 Runtime 自动续跑/计划批准。
 * 插话（steer）、排队发送与 MCP 桥外部 agent 消息均算用户发言。
 */
export function isUserActivityMessage(payload: DurablePayload<"message.user">): boolean {
  return (
    payload.subagent === undefined &&
    payload.backgroundShell === undefined &&
    payload.ensemble === undefined &&
    payload.ensembleQuietReminder !== true &&
    !payload.opening &&
    payload.suiteReport === undefined &&
    payload.workMode?.source !== "runtime"
  );
}

export class SessionImpl implements Session {
  readonly id: string;
  readonly runId: string;
  readonly logPath: string;
  readonly recovery?: SessionRecovery | undefined;

  private readonly fs: FileSystem;
  private readonly events: DurableEvent[];
  private readonly listeners = new Set<SessionListener>();
  private readonly diag: { event: RuntimeEvent; error: unknown }[] = [];
  private readonly failController = new AbortController();
  private readonly onClose?: (() => Promise<void>) | undefined;
  private readonly onTitle?: ((title: string, seq: number) => Promise<void>) | undefined;
  private readonly onExternalTitle?: ((title: string, seq: number) => Promise<void>) | undefined;
  private readonly onActivity?: ((at: number, seq: number) => Promise<void>) | undefined;

  private writeChain: Promise<void> = Promise.resolve();
  private nextSeq: number;
  private nextEseq = 1;
  private lastPublishedSeq: number;
  private healthState: SessionHealth = "ok";
  private lastExternalTitle: string | undefined;
  private lastExternalCommands: unknown[] | undefined;
  private externalUpdatesLoaded = false;

  constructor(args: {
    id: string;
    logPath: string;
    fs: FileSystem;
    events: DurableEvent[];
    runId?: string;
    recovery?: SessionRecovery | undefined;
    /** 关闭时释放的资源（会话锁等） */
    onClose?: (() => Promise<void>) | undefined;
    onTitle?: ((title: string, seq: number) => Promise<void>) | undefined;
    onExternalTitle?: ((title: string, seq: number) => Promise<void>) | undefined;
    onActivity?: ((at: number, seq: number) => Promise<void>) | undefined;
  }) {
    this.id = args.id;
    this.logPath = args.logPath;
    this.fs = args.fs;
    this.events = [...args.events];
    this.runId = args.runId ?? newRunId();
    this.recovery = args.recovery;
    this.onClose = args.onClose;
    this.onTitle = args.onTitle;
    this.onExternalTitle = args.onExternalTitle;
    this.onActivity = args.onActivity;
    this.nextSeq = (this.events.at(-1)?.seq ?? 0) + 1;
    this.lastPublishedSeq = this.nextSeq - 1;
  }

  get health(): SessionHealth {
    return this.healthState;
  }

  get failedSignal(): AbortSignal {
    return this.failController.signal;
  }

  state(): SessionState {
    return foldEvents(this.events);
  }

  durableEvents(): readonly DurableEvent[] {
    return this.events;
  }

  emit<T extends DurableType>(
    type: T,
    payload: DurablePayload<T>,
    options: EmitOptions = {},
  ): Promise<DurableEvent<T>> {
    if (this.healthState === "failed") {
      return Promise.reject(new SessionError("session_failed", "会话已失败，不再写入日志"));
    }
    if (this.healthState === "closed") {
      return Promise.reject(new SessionError("session_closed", "会话已关闭"));
    }
    return this.enqueue(type, payload, options);
  }

  /** 在写入通道内决定是否仍可生成，避免在用户改名已排队时写入过期标题。 */
  emitGeneratedTitle(
    payload: DurablePayload<"session.titled">,
  ): Promise<DurableEvent<"session.titled"> | undefined> {
    if (this.healthState !== "ok") return Promise.resolve(undefined);
    const write = this.writeChain.then(async () => {
      if (this.healthState !== "ok" || this.events.some((e) => e.type === "session.titled"))
        return undefined;
      return this.appendEvent("session.titled", payload, {});
    });
    this.writeChain = write.then(
      () => undefined,
      () => undefined,
    );
    return write;
  }

  async emitExternalUpdate(
    payload: DurablePayload<"external.update">,
    options: EmitOptions = {},
  ): Promise<void> {
    const { update } = payload;
    const title = externalSessionTitle(update);
    const commands = externalCommands(update);
    if (title === undefined && commands === undefined) {
      await this.emit("external.update", payload, options);
      return;
    }
    const write = this.writeChain.then(async () => {
      if (this.healthState === "closed") throw new SessionError("session_closed", "会话已关闭");
      if (this.healthState === "failed")
        throw new SessionError("session_failed", "会话已失败，不再写入日志");
      if (!this.externalUpdatesLoaded) {
        for (let i = this.events.length - 1; i >= 0; i--) {
          const event = this.events[i];
          if (event?.type !== "external.update") continue;
          this.lastExternalTitle ??= externalSessionTitle(event.payload.update);
          this.lastExternalCommands ??= externalCommands(event.payload.update);
          if (this.lastExternalTitle !== undefined && this.lastExternalCommands !== undefined)
            break;
        }
        this.externalUpdatesLoaded = true;
      }
      if (title !== undefined && title === this.lastExternalTitle) return;
      if (commands !== undefined && isDeepStrictEqual(commands, this.lastExternalCommands)) return;
      await this.appendEvent("external.update", payload, options);
      if (title !== undefined) this.lastExternalTitle = title;
      if (commands !== undefined) this.lastExternalCommands = commands;
    });
    this.writeChain = write.catch(() => undefined);
    return write;
  }

  private enqueue<T extends DurableType>(
    type: T,
    payload: DurablePayload<T>,
    options: EmitOptions,
  ): Promise<DurableEvent<T>> {
    const write = this.writeChain.then(() => this.appendEvent(type, payload, options));
    this.writeChain = write.then(
      () => undefined,
      () => undefined,
    );
    return write;
  }

  private async appendEvent<T extends DurableType>(
    type: T,
    rawPayload: DurablePayload<T>,
    options: EmitOptions,
  ): Promise<DurableEvent<T>> {
    if (this.healthState !== "ok")
      throw new SessionError("session_failed", "会话已失败，不再写入日志");
    let payload = rawPayload;
    if (type === "message.user") {
      const user = rawPayload as DurablePayload<"message.user">;
      const comments = user.pageComments;
      const files = user.files?.some((file) => file.inline !== undefined)
        ? stripInlineFromFiles(user.files)
        : user.files;
      if (files !== user.files) payload = { ...user, files } as DurablePayload<T>;
      if (comments !== undefined) {
        let last = 0;
        // IDs are never reused after rewind, including when a page number is reused.
        for (const event of this.events) {
          if (event.type !== "message.user" || event.payload.pageComments?.page !== comments.page)
            continue;
          for (const item of event.payload.pageComments.comments) {
            if (item.id !== undefined) last = Math.max(last, Number(item.id.slice(1)) || 0);
          }
        }
        const snapshot = {
          ...comments,
          comments: comments.comments.map((item) => ({ ...item, id: `c${++last}` })),
        };
        const threads = this.state().pages.find((page) => page.page === comments.page)?.comments;
        const block = formatPageCommentsBlock(
          snapshot,
          options.pageCommentScreenshotIndices,
          threads,
        );
        payload = {
          ...user,
          ...(files !== undefined ? { files } : {}),
          content: [...user.content, { type: "text", text: block }],
          pageComments: snapshot,
        } as DurablePayload<T>;
      }
    }
    if (type === "page.comment_resolved") {
      const { page, comment } = rawPayload as DurablePayload<"page.comment_resolved">;
      const thread = this.state()
        .pages.find((item) => item.page === page)
        ?.comments?.find((item) => item.id === comment);
      if (thread === undefined || thread.resolved)
        throw new SessionError("invalid_command", "评论不存在或已解决");
    }
    const now = new Date();
    if (
      type === "message.user" &&
      this.events[0]?.type === "session.created" &&
      this.events[0].payload.assistant
    ) {
      const user = payload as DurablePayload<"message.user">;
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const format = (date: Date) => {
        const pad = (n: number) => String(n).padStart(2, "0");
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${date.toLocaleDateString("en-US", { weekday: "long" })} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${zone} ${date.toTimeString().split(" ")[1]}`;
      };
      const planned =
        user.schedule?.trigger === "catchup"
          ? ` Originally scheduled for ${format(new Date(user.schedule.scheduledAt))}.`
          : "";
      const channel = user.channel ? ` ${channelContext(user.channel, now, format)}` : "";
      payload = {
        ...user,
        localTimeContext: `[Local time at input: ${format(now)}.${planned}${channel}]`,
      } as DurablePayload<T>;
    }
    const event = {
      type,
      sessionId: this.id,
      seq: this.nextSeq,
      time: now.toISOString(),
      ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
      payload,
    } as DurableEvent<T>;
    this.nextSeq += 1;
    const line = `${encodeDurableEvent(event)}\n`;
    try {
      await this.fs.appendFile(this.logPath, line);
      this.events.push(event);
      this.lastPublishedSeq = event.seq;
      if (event.type === "session.titled" || event.type === "external.update") {
        try {
          if (event.type === "session.titled") {
            const titled = event.payload;
            if (titled.source === "user") await this.onTitle?.(titled.title, event.seq);
          } else {
            const title = externalSessionTitle(event.payload.update);
            if (title !== undefined) await this.onExternalTitle?.(title, event.seq);
          }
        } catch {
          /* 日志是事实来源；旁路将在恢复时修复 */
        }
      }
      if (
        type === "message.user" &&
        isUserActivityMessage(payload as DurablePayload<"message.user">)
      ) {
        const at = Date.parse(event.time);
        if (Number.isFinite(at)) {
          try {
            await this.onActivity?.(at, event.seq);
          } catch {
            /* 日志是事实来源；旁路写失败不回滚日志，将在恢复时修复 */
          }
        }
      }
      this.publish(event);
      return event;
    } catch (cause) {
      this.enterFailed(cause);
      throw new SessionError("session_failed", "日志写入失败", { cause });
    }
  }

  emitEphemeral<T extends EphemeralType>(
    type: T,
    payload: EphemeralPayload<T>,
    options: EmitOptions = {},
  ): EphemeralEvent<T> {
    const event = {
      type,
      sessionId: this.id,
      runId: this.runId,
      eseq: this.nextEseq,
      afterSeq: this.lastPublishedSeq,
      time: new Date().toISOString(),
      ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
      payload,
    } as EphemeralEvent<T>;
    this.nextEseq += 1;
    this.publish(event);
    return event;
  }

  subscribe(listener: SessionListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  diagnostics(): readonly { event: RuntimeEvent; error: unknown }[] {
    return this.diag;
  }

  async flush(): Promise<void> {
    await this.writeChain;
    if (this.healthState !== "closed" && (await this.fs.exists(this.logPath))) {
      await this.fs.fsync(this.logPath);
    }
  }

  async close(): Promise<void> {
    if (this.healthState === "closed") return;
    // 等待已排队的写入落定；failed 状态下不再写（sessions.md 第 5 节）
    await this.writeChain;
    this.healthState = "closed";
    this.listeners.clear();
    // 释放会话锁等资源；释放失败不影响关闭
    if (this.onClose !== undefined) await this.onClose().catch(() => undefined);
  }

  private publish(event: RuntimeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        // 订阅者不影响执行（events.md 第 6 节）：捕获并记录，继续分发
        if (this.diag.length < 100) this.diag.push({ event, error });
      }
    }
  }

  private enterFailed(cause: unknown): void {
    if (this.healthState === "failed") return;
    this.healthState = "failed";
    this.failController.abort(cause);
    // 通过临时事件通知客户端；不再写日志（sessions.md 第 5 节）
    try {
      this.emitEphemeral("runtime.error", {
        code: "session_failed",
        message: "日志写入失败，会话已进入 failed 状态",
      });
    } catch {
      // 订阅者异常不影响失败传播
    }
  }
}

function externalCommands(update: Record<string, unknown>): unknown[] | undefined {
  if (update.sessionUpdate !== "available_commands_update") return undefined;
  const commands: unknown = update.availableCommands;
  return Array.isArray(commands) ? commands : undefined;
}
