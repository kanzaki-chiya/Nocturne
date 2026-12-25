import { createDecipheriv, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { escapeChar, mediaLabel, plainText, stripInternalLinks } from "./format.js";
import { createChatHttp, list, record, text, type ChatResponse } from "./http.js";
import { CHAT_TEXTS } from "./texts.js";
import {
  ChatError,
  ChatPairError,
  type ChatAdapter,
  type ChatAttachment,
  type ChatConnection,
  type ChatIncoming,
  type ChatOutgoing,
  type ChatSent,
} from "./types.js";

/** QQ 官方机器人。协议见 bot.q.qq.com/wiki/develop/api-v2。 */

const PORTAL = "https://q.qq.com";
const API = "https://api.bot.qq.com";
const REQUEST_MS = 15_000;
const DOWNLOAD_MS = 120_000;
const BIND_POLL_MS = 2000;
const MAX_OFFLINE_POLLS = 5;
/** 单聊消息与消息按钮 */
const INTENTS = (1 << 25) | (1 << 26);
/** 旧令牌到期前 60 秒内才能换到新的 */
const TOKEN_MARGIN_MS = 45_000;
const HANDSHAKE_MS = 15_000;
const RATE_LIMIT_MS = 60_000;

/** 用户的每条消息可以回复 4 次，60 分钟内有效 */
const REPLY_LIMIT = 4;
const REPLY_WINDOW_MS = 60 * 60_000;
const REPLIES_KEPT = 20;

const REPLY_EXPIRED = new Set([304103, 40034005, 40034024, 40034025, 40034026, 40034027, 40034128]);
const BAD_TOKEN = new Set([11241, 11242, 11243]);
const MARKDOWN_REJECTED = new Set([50037, 40034011, 40034124, 40034127]);
const PROACTIVE_BLOCKED = 40054013;
/** 机器人受 IP 白名单限制，要改用扫码时新建的机器人 */
const IP_BLOCKED = 11298;
/** 官方错误码表里不可重连的关闭码 */
const FATAL_CLOSE = new Set([4001, 4002, 4010, 4011, 4012, 4013, 4014, 4914, 4915]);

/** 平台会解析的内嵌标签：`<@…>`、`<#…>`、`<qqbot-…>`、表情 */
const TAG = /<(?=[@#$]|\/?qqbot|faceType|emoji:)/gi;

/** 用户的一条消息还剩多少回复额度 */
interface Reply {
  id: string;
  at: number;
  used: number;
  seq: number;
}

function code(response: ChatResponse): number {
  return Number(response.body.err_code ?? response.body.code ?? 0) || 0;
}

export function createQqAdapter(
  options: { endpoints?: { portal: string; api: string } | undefined } = {},
): ChatAdapter {
  const portal = options.endpoints?.portal ?? PORTAL;
  const api = options.endpoints?.api ?? API;
  const http = createChatHttp(
    ["qq.com", "multimedia.nt.qq.com.cn"],
    options.endpoints ? [new URL(portal).host, new URL(api).host] : [],
  );
  const portalCall = (path: string, body: unknown, signal: AbortSignal) =>
    http.json(`${portal}/lite/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal,
      timeoutMs: REQUEST_MS,
    });
  const literal = (value: string) => value.replace(TAG, escapeChar);

  /** 引用消息的原文在第一个元素里，编号在 `message_scene.ext` 里 */
  function quoted(message: Record<string, unknown>, ref?: string): ChatIncoming["quote"] {
    if (message.message_type !== 103 && !ref) return undefined;
    const element = list(message.msg_elements)[0] ?? {};
    const body = [
      text(element.content)?.trim(),
      ...list(element.attachments).map((item) => {
        const type = text(item.content_type) ?? "";
        const kind = /^(image|video)\//.exec(type)?.[1] as "image" | "video" | undefined;
        if (type !== "voice" && !type.startsWith("audio/"))
          return mediaLabel(kind ?? "file", text(item.filename));
        return text(item.asr_refer_text) ?? mediaLabel("voice");
      }),
    ];
    const joined = body.filter(Boolean).join("\n");
    const id = ref ?? text(element.msg_idx);
    return { ...(id ? { id } : {}), ...(joined ? { text: joined } : {}) };
  }

  function incoming(message: Record<string, unknown>): ChatIncoming | undefined {
    const id = text(message.id);
    if (!id) return undefined;
    const { ext } = record(message.message_scene);
    const scene = (key: string) =>
      (Array.isArray(ext) ? ext : [])
        .find((item): item is string => typeof item === "string" && item.startsWith(`${key}=`))
        ?.slice(key.length + 1);
    const index = scene("msg_idx");
    const lines = [text(message.content)?.trim()];
    const attachments: ChatAttachment[] = [];
    let untranscribed: true | undefined;
    for (const item of list(message.attachments)) {
      const type = text(item.content_type);
      if (type === "voice" || type?.startsWith("audio/")) {
        const spoken = text(item.asr_refer_text);
        if (spoken) lines.push(spoken);
        else untranscribed = true;
        continue;
      }
      const url = text(item.url);
      attachments.push({
        ...(type?.startsWith("image/") ? { image: true } : {}),
        name: text(item.filename),
        mimeType: type?.includes("/") ? type : undefined,
        bytes: typeof item.size === "number" ? item.size : undefined,
        ref: url ? { url: url.startsWith("//") ? `https:${url}` : url } : {},
      });
    }
    const sentAt = Date.parse(text(message.timestamp) ?? "");
    return {
      // 官方文档要求结合 msg_idx 去重
      id: index ? `${id} ${index}` : id,
      refs: index ? [index, id] : [id],
      replyTo: id,
      text: lines.filter(Boolean).join("\n"),
      quote: quoted(message, scene("ref_msg_idx")),
      sentAt: Number.isNaN(sentAt) ? undefined : sentAt,
      attachments,
      untranscribed,
    };
  }

  return {
    platform: "qq",
    proactive: true,
    buttons: true,
    retainsCredential: false,
    maxText: 5000,
    typingMs: 50_000,
    literal,
    format(markdown) {
      const plain = plainText(markdown);
      // 没有用到 Markdown 的回复按普通文字发，不受模板权限影响
      return plain === markdown.trim()
        ? { text: literal(plain) }
        : { text: literal(stripInternalLinks(markdown)), markdown: true };
    },

    async pair({ signal, show }) {
      const key = randomBytes(32);
      const created = await portalCall("create_bind_task", { key: key.toString("base64") }, signal);
      const task = text(record(created.body.data).task_id);
      if (created.body.retcode !== 0 || !task) throw new ChatPairError("rejected");
      show(
        `${PORTAL}/qqbot/openclaw/connect.html?task_id=${encodeURIComponent(task)}&source=&_wv=2`,
      );
      let offline = 0;
      for (;;) {
        await delay(BIND_POLL_MS, undefined, { signal });
        let data: Record<string, unknown>;
        try {
          data = record(
            (await portalCall("poll_bind_result", { task_id: task }, signal)).body.data,
          );
          offline = 0;
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof ChatError) || error.kind === "rejected") throw error;
          if (++offline >= MAX_OFFLINE_POLLS) throw new ChatPairError("offline");
          continue;
        }
        if (data.status === 3) throw new ChatPairError("expired");
        if (data.status !== 2) continue;
        const sealed = Buffer.from(text(data.bot_encrypt_secret) ?? "", "base64");
        const app =
          typeof data.bot_appid === "number" ? String(data.bot_appid) : text(data.bot_appid);
        if (!app || sealed.length <= 28) throw new ChatPairError("rejected");
        const user = text(data.user_openid);
        if (!user) throw new ChatPairError("no_user");
        const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
        decipher.setAuthTag(sealed.subarray(-16));
        try {
          const secret = Buffer.concat([
            decipher.update(sealed.subarray(12, -16)),
            decipher.final(),
          ]).toString("utf8");
          return { secret, account: { user, app } };
        } catch {
          throw new ChatPairError("rejected");
        }
      }
    },

    connect({ credential, signal, state, save, online, receive, button }): ChatConnection {
      const { user, app } = credential.account;
      let token: { value: string; expires: number } | undefined;
      let refreshing: Promise<string> | undefined;

      async function refresh(): Promise<string> {
        const response = await http.json(`${api}/app/getAppAccessToken`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: { appId: app, clientSecret: credential.secret },
          signal,
          timeoutMs: REQUEST_MS,
        });
        const value = text(response.body.access_token);
        if (value) {
          token = { value, expires: Date.now() + (Number(response.body.expires_in) || 0) * 1000 };
          return value;
        }
        if (response.status === 429 || response.status >= 500)
          throw new ChatError("unknown", response.status);
        throw new ChatError("expired", code(response) || response.status);
      }
      function accessToken(): Promise<string> {
        if (token && Date.now() < token.expires - TOKEN_MARGIN_MS)
          return Promise.resolve(token.value);
        refreshing ??= refresh().finally(() => {
          refreshing = undefined;
        });
        return refreshing;
      }
      /** 令牌被拒时换一次再试。被拒的请求没有生效，重试不会重复。 */
      async function call(method: "GET" | "POST" | "PUT", path: string, body?: unknown) {
        for (let retried = false; ; retried = true) {
          let authorization: string;
          try {
            authorization = `QQBot ${await accessToken()}`;
          } catch (error) {
            // 还没拿到令牌，后面的请求也就没有发出
            if (error instanceof ChatError && error.kind === "unknown" && !signal.aborted)
              throw new ChatError("offline", error.code);
            throw error;
          }
          const response = await http.json(`${api}${path}`, {
            method,
            headers: { "Content-Type": "application/json", Authorization: authorization },
            body,
            signal,
            timeoutMs: REQUEST_MS,
          });
          if (retried || (response.status !== 401 && !BAD_TOKEN.has(code(response))))
            return response;
          token = undefined;
        }
      }

      const replies = (): Reply[] =>
        Array.isArray(state.replies) ? (state.replies as Reply[]) : [];
      const available = (target?: string) =>
        replies().findLast(
          (r) =>
            (!target || r.id === target) &&
            r.used < REPLY_LIMIT &&
            Date.now() - r.at < REPLY_WINDOW_MS,
        );
      const messages = `/v2/users/${encodeURIComponent(user)}/messages`;

      async function post(message: ChatOutgoing, reply: Reply | undefined) {
        const passive = reply && { msg_id: reply.id, msg_seq: ++reply.seq };
        if (reply) {
          reply.used += 1;
          await save();
        }
        return call("POST", messages, {
          ...(message.markdown || message.buttons
            ? { msg_type: 2, markdown: { content: message.text } }
            : { msg_type: 0, content: message.text }),
          ...(message.buttons
            ? {
                keyboard: {
                  content: {
                    rows: [
                      {
                        buttons: message.buttons.map(({ label, data }, index) => ({
                          id: String(index + 1),
                          group_id: "1",
                          render_data: {
                            label,
                            visited_label: index === 0 ? CHAT_TEXTS.allowed : CHAT_TEXTS.denied,
                            style: index === 0 ? 1 : 0,
                          },
                          action: {
                            type: 1,
                            // 指定用户时本人点击也显示无权限，由程序核对点击人
                            permission: { type: 2 },
                            data,
                            unsupport_tips: CHAT_TEXTS.buttonUnsupported,
                          },
                        })),
                      },
                    ],
                  },
                },
              }
            : {}),
          ...passive,
        });
      }

      async function send(message: ChatOutgoing): Promise<ChatSent> {
        const reply = available(message.replyTo);
        if (!reply && state.blocked) return { status: "failed" };
        let response: ChatResponse;
        try {
          response = await post(message, reply);
          if (reply && REPLY_EXPIRED.has(code(response))) {
            reply.used = REPLY_LIMIT;
            await save();
            if (state.blocked) return { status: "failed" };
            response = await post(message, undefined);
          }
        } catch (error) {
          if (!(error instanceof ChatError)) throw error;
          if (error.kind === "offline") {
            // 没有发出，不占额度
            if (reply && reply.used < REPLY_LIMIT) reply.used -= 1;
            return { status: "offline" };
          }
          if (error.kind === "expired") return { status: "failed", expired: true };
          return { status: "unknown" };
        }
        const failed = code(response);
        if (failed === 0 && response.status < 300) {
          if (!text(response.body.id)) return { status: "unknown" };
          const at = Date.parse(text(response.body.timestamp) ?? "");
          return {
            status: "sent",
            at: Number.isNaN(at) ? response.at : at,
            ref: text(record(response.body.ext_info).ref_idx),
          };
        }
        if (failed === 0 && response.status >= 500) return { status: "unknown" };
        if (failed === PROACTIVE_BLOCKED) {
          state.blocked = true;
          await save();
          return { status: "failed" };
        }
        if (message.buttons) return { status: "failed", buttons: true };
        if (message.markdown && MARKDOWN_REJECTED.has(failed))
          return send({ text: plainText(message.text), replyTo: message.replyTo });
        return { status: "failed" };
      }

      async function onEvent(packet: Record<string, unknown>) {
        const data = record(packet.d);
        const seq = typeof packet.s === "number" ? { seq: packet.s } : {};
        if (packet.t === "READY") {
          Object.assign(state, seq, { session: text(data.session_id) });
          await save();
          online();
        } else if (packet.t === "RESUMED") {
          online();
        } else if (packet.t === "C2C_MESSAGE_CREATE") {
          const message = record(data.author).user_openid === user ? incoming(data) : undefined;
          if (!message) {
            Object.assign(state, seq);
            return;
          }
          const known = replies();
          const id = String(data.id);
          await receive([message], {
            ...seq,
            // 用户又说话了，之前关闭的主动消息可以再试
            blocked: undefined,
            ...(known.some((reply) => reply.id === id)
              ? {}
              : {
                  replies: [
                    ...known.slice(1 - REPLIES_KEPT),
                    { id, at: message.sentAt ?? Date.now(), used: 0, seq: 0 },
                  ],
                }),
          });
        } else {
          Object.assign(state, seq);
          if (packet.t === "INTERACTION_CREATE" && data.type === 11) {
            const id = text(data.id);
            if (id)
              void call("PUT", `/interactions/${encodeURIComponent(id)}`, { code: 0 }).catch(
                () => undefined,
              );
            const clicked = text(record(record(data.data).resolved).button_data);
            if (clicked && data.user_openid === user && (data.chat_type ?? 2) === 2)
              button(clicked);
          } else if (packet.t === "C2C_MSG_RECEIVE" && data.openid === user) {
            state.blocked = undefined;
          } else if (packet.t === "C2C_MSG_REJECT" && data.openid === user) {
            state.blocked = true;
          }
        }
      }

      function closed(closeCode: number): ChatError {
        if (FATAL_CLOSE.has(closeCode)) return new ChatError("expired", closeCode);
        if (closeCode === 4004) token = undefined;
        if (closeCode === 4006 || closeCode === 4007 || (closeCode >= 4900 && closeCode <= 4913)) {
          state.session = undefined;
          state.seq = undefined;
        }
        return new ChatError("offline", closeCode, closeCode === 4008 ? RATE_LIMIT_MS : 0);
      }

      return {
        async run() {
          const gateway = await call("GET", "/gateway");
          const address = text(gateway.body.url);
          if (!address)
            throw new ChatError(
              code(gateway) === IP_BLOCKED ? "expired" : "rejected",
              code(gateway) || gateway.status,
            );
          const url = http.trusted(address);
          const authorization = `QQBot ${await accessToken()}`;
          signal.throwIfAborted();
          await new Promise<void>((resolve, reject) => {
            const socket = new WebSocket(url);
            let heartbeat: NodeJS.Timeout | undefined;
            let acknowledged = true;
            let tail = Promise.resolve();
            const handshake = setTimeout(() => {
              finish(new ChatError("offline", "handshake"));
            }, HANDSHAKE_MS);
            const abort = () => {
              finish();
            };
            function finish(error?: Error) {
              clearInterval(heartbeat);
              clearTimeout(handshake);
              signal.removeEventListener("abort", abort);
              socket.onmessage = null;
              socket.onclose = null;
              socket.close();
              // 已收到的事件先存完，再重连或退出
              void tail.then(() => {
                if (error) reject(error);
                else resolve();
              }, reject);
            }
            signal.addEventListener("abort", abort, { once: true });
            socket.onerror = () => undefined;
            socket.onclose = (event) => {
              finish(closed(event.code));
            };
            socket.onmessage = (event) => {
              let packet: Record<string, unknown>;
              try {
                packet = record(JSON.parse(String(event.data)));
              } catch {
                return;
              }
              if (packet.op === 10) {
                clearTimeout(handshake);
                const resumable = text(state.session) !== undefined && state.seq !== undefined;
                socket.send(
                  JSON.stringify(
                    resumable
                      ? {
                          op: 6,
                          d: { token: authorization, session_id: state.session, seq: state.seq },
                        }
                      : {
                          op: 2,
                          d: {
                            token: authorization,
                            intents: INTENTS,
                            shard: [0, 1],
                            properties: {},
                          },
                        },
                  ),
                );
                const interval = Number(record(packet.d).heartbeat_interval) || 45_000;
                heartbeat = setInterval(() => {
                  if (!acknowledged) {
                    finish(new ChatError("offline", "heartbeat"));
                    return;
                  }
                  acknowledged = false;
                  socket.send(JSON.stringify({ op: 1, d: state.seq ?? null }));
                }, interval);
              } else if (packet.op === 11) {
                acknowledged = true;
              } else if (packet.op === 7) {
                finish(new ChatError("offline", "reconnect"));
              } else if (packet.op === 9) {
                state.session = undefined;
                state.seq = undefined;
                finish(new ChatError("offline", "invalid_session"));
              } else if (packet.op === 0) {
                tail = tail.then(() => onEvent(packet));
                tail.catch((error: unknown) => {
                  finish(error instanceof Error ? error : new ChatError("offline", "event"));
                });
              }
            };
          });
        },
        send,
        async typing(on) {
          const reply = replies().findLast((r) => Date.now() - r.at < REPLY_WINDOW_MS);
          if (!on || !reply) return;
          const seq = ++reply.seq;
          // 序号不能重复，先存下再用，崩溃后也不会用到同一个
          await save();
          await call("POST", messages, {
            msg_type: 6,
            input_notify: { input_type: 1, input_second: 60 },
            msg_id: reply.id,
            msg_seq: seq,
          });
        },
        async download(ref, maxBytes) {
          if (!ref.url) throw new ChatError("rejected", "no_media");
          return http.download(ref.url, maxBytes, { signal, timeoutMs: DOWNLOAD_MS });
        },
        close: () => Promise.resolve(),
      };
    },
  };
}
