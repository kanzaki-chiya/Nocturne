import { createDecipheriv, randomInt, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { mediaLabel, plainText } from "./format.js";
import { createChatHttp, list, record, text, type ChatResponse } from "./http.js";
import {
  ChatError,
  ChatPairError,
  type ChatAdapter,
  type ChatAttachment,
  type ChatConnection,
  type ChatCredential,
  type ChatIncoming,
} from "./types.js";

/** 微信 iLink（ClawBot）。协议见 Tencent/openclaw-weixin 的 docs/protocol_zh_CN.md。 */

const API = "https://ilinkai.weixin.qq.com";
const CDN = "https://novac2c.cdn.weixin.qq.com/c2c";
/** 对照的 openclaw-weixin 版本。协议要求放在 channel_version 的前三段。 */
const PROTOCOL_VERSION = "3.0.0";
const CLIENT_VERSION = String(3 << 16);
const EXPIRED = -14;
/** 发送时返回这两个码说明 `context_token` 可能已过期 */
const STALE_CONTEXT = new Set<unknown>([-2, EXPIRED]);
const REQUEST_MS = 15_000;
const POLL_MS = 35_000;
const DOWNLOAD_MS = 120_000;
/** 连续这么多次连不上才算扫码失败，偶发的一次继续等 */
const MAX_OFFLINE_POLLS = 5;

const APP_HEADERS = { "iLink-App-Id": "bot", "iLink-App-ClientVersion": CLIENT_VERSION };

function postHeaders(token?: string): Record<string, string> {
  return {
    ...APP_HEADERS,
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": Buffer.from(String(randomInt(2 ** 32))).toString("base64"),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

/** `ret` 和 `errcode` 任一非零都是失败，响应可以没有这两个字段 */
function failure({ status, body }: ChatResponse): ChatError | undefined {
  const codes = [body.ret, body.errcode].map(Number).filter((code) => code && !Number.isNaN(code));
  if (codes.includes(EXPIRED)) return new ChatError("expired", EXPIRED);
  if (codes[0] !== undefined) return new ChatError("rejected", codes[0]);
  if (status === 401 || status === 403) return new ChatError("expired", status);
  if (status >= 500) return new ChatError("unknown", status);
  return status >= 300 ? new ChatError("rejected", status) : undefined;
}

/** 密钥有三种写法：十六进制，以及 16 字节原文或十六进制文本的 base64 */
function aesKey(value: string): Buffer | undefined {
  if (/^[0-9a-f]{32}$/i.test(value)) return Buffer.from(value, "hex");
  const raw = Buffer.from(value, "base64");
  if (raw.length === 16) return raw;
  const hex = raw.toString("latin1");
  return /^[0-9a-f]{32}$/i.test(hex) ? Buffer.from(hex, "hex") : undefined;
}

export function createWeixinAdapter(options: {
  version: string;
  endpoints?: { api: string; cdn: string } | undefined;
}): ChatAdapter {
  const api = options.endpoints?.api ?? API;
  const cdn = options.endpoints?.cdn ?? CDN;
  const http = createChatHttp(
    ["weixin.qq.com"],
    options.endpoints ? [new URL(api).host, new URL(cdn).host] : [],
  );
  const base_info = {
    channel_version: `${PROTOCOL_VERSION}/nocturne-${options.version}`,
    bot_agent: `Nocturne/${options.version}`,
  };

  const call = (
    credential: ChatCredential,
    endpoint: string,
    body: Record<string, unknown>,
    signal: AbortSignal | undefined,
    timeoutMs = REQUEST_MS,
  ) =>
    http.json(`${credential.account.api}/ilink/bot/${endpoint}`, {
      method: "POST",
      headers: postHeaders(credential.secret),
      body: { ...body, base_info },
      signal,
      timeoutMs,
    });

  /** 新版客户端引用消息时可能只带编号，不带原文 */
  function quoted(items: Record<string, unknown>[]): ChatIncoming["quote"] {
    const found = items.find((item) => item.ref_msg)?.ref_msg;
    if (!found) return undefined;
    const reference = record(found);
    const item = record(reference.message_item);
    const body =
      text(record(item.text_item).text) ??
      (item.voice_item
        ? (text(record(item.voice_item).text) ?? mediaLabel("voice"))
        : item.image_item
          ? mediaLabel("image")
          : item.video_item
            ? mediaLabel("video")
            : item.file_item
              ? mediaLabel("file", text(record(item.file_item).file_name))
              : text(reference.title));
    const id = reference.svr_id ?? item.msg_id;
    return {
      ...(typeof id === "string" || typeof id === "number" ? { id: String(id).trim() } : {}),
      ...(body?.trim() ? { text: body } : {}),
    };
  }

  /** 群聊、机器人自己和其他账号的消息都不进来 */
  function incoming(message: Record<string, unknown>, user: string): ChatIncoming | undefined {
    if (message.from_user_id !== user || message.group_id || message.message_type === 2)
      return undefined;
    const id = message.message_id ?? message.client_id;
    if (typeof id !== "string" && typeof id !== "number") return undefined;
    const lines: string[] = [];
    const attachments: ChatAttachment[] = [];
    let untranscribed: true | undefined;
    for (const item of list(message.item_list)) {
      const line = text(record(item.text_item).text);
      if (line) lines.push(line);
      const voice = record(item.voice_item);
      if (item.voice_item) {
        const spoken = text(voice.text);
        if (spoken) lines.push(spoken);
        else untranscribed = true;
      }
      const media = record(item.image_item ?? item.file_item ?? item.video_item);
      if (!item.image_item && !item.file_item && !item.video_item) continue;
      const source = record(media.media);
      const query = text(source.encrypt_query_param);
      const url =
        text(source.full_url) ??
        (query && `${cdn}/download?encrypted_query_param=${encodeURIComponent(query)}`);
      const key = text(media.aeskey) ?? text(source.aes_key);
      attachments.push({
        ...(item.image_item ? { image: true } : {}),
        name: text(media.file_name),
        bytes: Number(media.len) || undefined,
        // 只有图片可以不加密
        ref: {
          ...(url && (key || item.image_item) ? { url } : {}),
          ...(key ? { key } : {}),
        },
      });
    }
    return {
      id: String(id),
      refs: [String(id)],
      text: lines.join("\n"),
      quote: quoted(list(message.item_list)),
      sentAt: typeof message.create_time_ms === "number" ? message.create_time_ms : undefined,
      attachments,
      untranscribed,
    };
  }

  return {
    platform: "weixin",
    // 12-26 实测安静一天后平台拒收，不能稳定主动发送（ADR-0147 第二期第 8 节）
    proactive: false,
    buttons: false,
    retainsCredential: true,
    maxText: 4000,
    typingMs: 5000,
    format: (markdown) => ({ text: plainText(markdown) }),

    async pair({ signal, retained, show, state, code }) {
      const created = await http.json(`${api}/ilink/bot/get_bot_qrcode?bot_type=3`, {
        method: "POST",
        headers: postHeaders(),
        body: { local_token_list: retained ? [retained.secret] : [] },
        signal,
        timeoutMs: REQUEST_MS,
      });
      const qrcode = text(created.body.qrcode);
      const content = text(created.body.qrcode_img_content);
      if (failure(created) || !qrcode || !content) throw new ChatPairError("rejected");
      show(content);

      let base = api;
      let digits: string | undefined;
      let offline = 0;
      for (;;) {
        const query = new URLSearchParams({ qrcode, ...(digits ? { verify_code: digits } : {}) });
        let body: Record<string, unknown>;
        try {
          const response = await http.json(`${base}/ilink/bot/get_qrcode_status?${query}`, {
            headers: APP_HEADERS,
            signal,
            timeoutMs: POLL_MS,
          });
          body = response.body;
          offline = 0;
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof ChatError) || error.kind === "rejected") throw error;
          // 长轮询超时是正常的等待
          if (error.code === "timeout") continue;
          if (++offline >= MAX_OFFLINE_POLLS) throw new ChatPairError("offline");
          await delay(1000, undefined, { signal });
          continue;
        }
        const status = text(body.status) ?? "wait";
        if (status.includes("need_verifycode")) {
          state(digits ? "code_wrong" : "code");
          digits = await code();
        } else if (status === "scaned") {
          digits = undefined;
          state("scanned");
        } else if (status === "scaned_but_redirect") {
          const host = text(body.redirect_host);
          if (host) base = http.trusted(`${new URL(api).protocol}//${host}`).origin;
        } else if (status === "expired") {
          throw new ChatPairError("expired");
        } else if (status === "verify_code_blocked") {
          throw new ChatPairError("code_blocked");
        } else if (status === "binded_redirect") {
          if (!retained) throw new ChatPairError("already_bound");
          const alive = failure(await call(retained, "msg/notifystart", {}, signal));
          if (alive)
            throw new ChatPairError(alive.kind === "unknown" ? "offline" : "already_bound");
          return retained;
        } else if (status === "confirmed") {
          const secret = text(body.bot_token);
          const user = text(body.ilink_user_id);
          if (!secret) throw new ChatPairError("rejected");
          if (!user) throw new ChatPairError("no_user");
          return {
            secret,
            account: {
              user,
              bot: text(body.ilink_bot_id) ?? "",
              api: http.trusted(text(body.baseurl) ?? base).origin,
            },
          };
        } else {
          await delay(300, undefined, { signal });
        }
      }
    },

    connect({ credential, signal, state, save, online, receive }): ChatConnection {
      const { user } = credential.account;
      let ticket: string | undefined;
      return {
        async run() {
          const started = failure(await call(credential, "msg/notifystart", {}, signal));
          if (started?.kind === "expired") throw started;
          online();
          let waitMs = POLL_MS;
          while (!signal.aborted) {
            const asked = Date.now();
            let response: ChatResponse;
            try {
              response = await call(
                credential,
                "getupdates",
                { get_updates_buf: text(state.cursor) ?? "" },
                signal,
                waitMs + 5000,
              );
            } catch (error) {
              if (error instanceof ChatError && error.code === "timeout") continue;
              throw error;
            }
            const failed = failure(response);
            if (failed) throw failed;
            online();
            const { body } = response;
            if (typeof body.longpolling_timeout_ms === "number" && body.longpolling_timeout_ms > 0)
              waitMs = Math.min(body.longpolling_timeout_ms, 120_000);
            const received = list(body.msgs).flatMap((message) => {
              const accepted = incoming(message, user);
              return accepted ? [{ accepted, token: text(message.context_token) }] : [];
            });
            const cursor = text(body.get_updates_buf);
            const contextToken = received.findLast((item) => item.token)?.token;
            if (received.length > 0 || (cursor && cursor !== state.cursor))
              await receive(
                received.map((item) => item.accepted),
                { ...(cursor ? { cursor } : {}), ...(contextToken ? { contextToken } : {}) },
              );
            // 平台没有挂起请求时，避免空转
            else if (Date.now() - asked < 500) await delay(1000, undefined, { signal });
          }
        },
        async send({ text: body }) {
          const token = state.contextToken;
          const post = (contextToken?: unknown) =>
            call(
              credential,
              "sendmessage",
              {
                msg: {
                  from_user_id: "",
                  to_user_id: user,
                  client_id: `nocturne:${randomUUID()}`,
                  message_type: 2,
                  message_state: 2,
                  context_token: contextToken,
                  item_list: [{ type: 1, text_item: { text: body } }],
                },
              },
              signal,
            );
          const stale = ({ body: result }: ChatResponse) =>
            STALE_CONTEXT.has(result.ret) || STALE_CONTEXT.has(result.errcode);
          let response: ChatResponse;
          try {
            response = await post(token);
            if (token && stale(response)) {
              // 等待响应期间可能已经收到下一条来信，只清除这次被拒的令牌。
              if (state.contextToken === token) {
                delete state.contextToken;
                await save();
              }
              response = await post();
            }
          } catch (error) {
            if (!(error instanceof ChatError)) throw error;
            return { status: error.kind === "offline" ? "offline" : "unknown" };
          }
          if (stale(response)) return { status: "failed" };
          const failed = failure(response);
          if (failed?.kind === "unknown") return { status: "unknown" };
          if (failed)
            return { status: "failed", ...(failed.kind === "expired" ? { expired: true } : {}) };
          // 用户反馈里，返回成功却没有 message_id 的消息手机收不到
          const id = response.body.message_id;
          return typeof id === "string" || typeof id === "number"
            ? { status: "sent", at: response.at, ref: String(id) }
            : { status: "failed" };
        },
        async typing(on) {
          if (on || !ticket) {
            const config = await call(
              credential,
              "getconfig",
              { ilink_user_id: user, context_token: state.contextToken },
              signal,
            );
            ticket = text(config.body.typing_ticket);
          }
          if (ticket)
            await call(
              credential,
              "sendtyping",
              { ilink_user_id: user, typing_ticket: ticket, status: on ? 1 : 2 },
              signal,
            );
        },
        async download(ref, maxBytes) {
          if (!ref.url) throw new ChatError("rejected", "no_media");
          // 密文最多比原文多 16 字节填充
          const data = await http.download(ref.url, maxBytes + 16, {
            signal,
            timeoutMs: DOWNLOAD_MS,
          });
          if (!ref.key) return data;
          const key = aesKey(ref.key);
          if (!key) throw new ChatError("rejected", "bad_key");
          try {
            const decipher = createDecipheriv("aes-128-ecb", key, null);
            return Buffer.concat([decipher.update(data), decipher.final()]);
          } catch {
            throw new ChatError("rejected", "bad_media");
          }
        },
        async close() {
          await call(credential, "msg/notifystop", {}, undefined, 2000);
        },
      };
    },
  };
}
