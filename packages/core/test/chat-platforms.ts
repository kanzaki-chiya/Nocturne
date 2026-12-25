/**
 * 微信 iLink 和 QQ 机器人的本机假服务，按官方文档的格式应答。
 * 不连接真实平台；带 `mark-` 的值是泄漏扫描用的特征字符串。
 */
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

import { listenFetchSafe } from "../../../scripts/test/ports.mjs";

type Json = Record<string, unknown>;

/** `drop`：收到请求后断开，不给结果；`hang`：一直不回答 */
export type Fault =
  ((response: ServerResponse) => void) | Json | "drop" | "hang" | { status: number; body: Json };

export interface Say {
  from?: string;
  group?: boolean;
  id?: string;
  sentAt?: number;
  image?: Buffer;
  /** 图片能收到消息、下载失败 */
  brokenImage?: boolean;
  fileName?: string;
  voice?: string | null;
  /** 引用：`id` 是平台给出的编号，`text` 是平台带来的原文 */
  quote?: { id?: string; text?: string };
}

abstract class FakePlatform {
  readonly server: Server;
  protected port = 0;
  readonly requests: { path: string; body: Json; headers: IncomingMessage["headers"] }[] = [];
  /** 送达手机的消息 */
  readonly sent: { text: string; body: Json }[] = [];
  /** 发送请求，含被拒的 */
  readonly attempts: Json[] = [];
  readonly sendFaults: Fault[] = [];
  readonly typing: boolean[] = [];
  protected readonly media = new Map<string, Buffer>();
  protected readonly sockets = new Set<Socket>();

  constructor() {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const source = Buffer.concat(chunks).toString("utf8");
        const body = (source ? JSON.parse(source) : {}) as Json;
        const url = new URL(request.url ?? "/", this.url);
        this.requests.push({ path: url.pathname, body, headers: request.headers });
        this.handle(url, body, request, response);
      });
    });
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
  }
  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }
  /** 停掉后再次调用会用回原来的端口 */
  async start(): Promise<void> {
    if (this.port === 0) this.port = await listenFetchSafe(this.server);
    else await new Promise<void>((resolve) => this.server.listen(this.port, "127.0.0.1", resolve));
  }
  async stop(): Promise<void> {
    if (!this.server.listening) return;
    const closed = new Promise((resolve) => this.server.close(resolve));
    for (const socket of this.sockets) socket.destroy();
    await closed;
  }
  protected reply(response: ServerResponse, body: Json | string, status = 200): void {
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  }
  /** 有预设的故障时按它应答，返回 true */
  protected fault(response: ServerResponse): boolean {
    const fault = this.sendFaults.shift();
    if (fault === undefined) return false;
    if (typeof fault === "function") fault(response);
    else if (fault === "drop") response.socket?.destroy();
    else if (fault !== "hang") {
      if (typeof fault.status === "number") this.reply(response, fault.body as Json, fault.status);
      else this.reply(response, fault);
    }
    return true;
  }
  texts(): string[] {
    return this.sent.map((message) => message.text);
  }
  protected abstract handle(
    url: URL,
    body: Json,
    request: IncomingMessage,
    response: ServerResponse,
  ): void;
}

export const WX = {
  user: "mark-wx-user@im.wechat",
  bot: "mark-wx-bot@im.bot",
  token: "mark-wx-token",
  context: "mark-wx-context",
};

let wxMessage = 9_007_199_254_740_993n;

export class FakeWeixin extends FakePlatform {
  readonly platform = "weixin";
  /** 依次返回的扫码状态；用完后保持等待 */
  readonly qr: Json[] = [];
  readonly codes: string[] = [];
  token = WX.token;
  user = WX.user;
  /** 收消息接口返回登录失效 */
  expired = false;
  /** 登录凭据已失效的 token */
  readonly revoked = new Set<string>();
  /** 平台保存的消息；读取位置是下标 */
  readonly log: string[] = [];
  private readonly waiting = new Set<() => void>();
  private qrCount = 0;
  private context = 0;

  confirmed(extra: Json = {}): Json {
    return {
      status: "confirmed",
      bot_token: this.token,
      ilink_bot_id: WX.bot,
      ilink_user_id: this.user,
      baseurl: this.url,
      ...extra,
    };
  }
  /** 平台的消息编号超过安全整数，在 JSON 里是数字 */
  say(text: string, options: Say = {}): string {
    const id = options.id ?? String(wxMessage++);
    const items: Json[] = [];
    if (options.quote)
      items.push({
        ref_msg: {
          title: "",
          ...(options.quote.id ? { svr_id: options.quote.id } : {}),
          ...(options.quote.text
            ? { message_item: { type: 1, text_item: { text: options.quote.text } } }
            : {}),
        },
      });
    if (text) items.push({ type: 1, text_item: { text } });
    if (options.voice !== undefined)
      items.push({ type: 3, voice_item: options.voice === null ? {} : { text: options.voice } });
    if (options.image || options.brokenImage) {
      const key = randomBytes(16);
      const name = randomUUID();
      if (options.image) {
        const cipher = createCipheriv("aes-128-ecb", key, null);
        this.media.set(name, Buffer.concat([cipher.update(options.image), cipher.final()]));
      }
      const media = { encrypt_query_param: name, aes_key: key.toString("base64") };
      items.push(
        options.fileName
          ? { type: 4, file_item: { media, file_name: options.fileName } }
          : { type: 2, image_item: { aeskey: key.toString("hex"), media } },
      );
    }
    const message = JSON.stringify({
      message_id: `#${id}#`,
      from_user_id: options.from ?? this.user,
      to_user_id: WX.bot,
      ...(options.group ? { group_id: "group" } : {}),
      create_time_ms: options.sentAt ?? Date.now(),
      message_type: 1,
      message_state: 2,
      context_token: `${WX.context}-${++this.context}`,
      item_list: items,
    }).replace(/"#(\d+)#"/, "$1");
    this.log.push(message);
    this.wake();
    return id;
  }
  wake(): void {
    for (const resume of [...this.waiting]) resume();
  }

  protected handle(url: URL, body: Json, request: IncomingMessage, response: ServerResponse) {
    const route = url.pathname.replace("/ilink/bot/", "");
    if (route === "get_bot_qrcode") {
      this.qrCount += 1;
      this.reply(response, {
        ret: 0,
        qrcode: `qr-${this.qrCount}`,
        qrcode_img_content: `https://liteapp.weixin.qq.com/q/mark-wx-qr-${this.qrCount}`,
      });
      return;
    }
    if (route === "get_qrcode_status") {
      const code = url.searchParams.get("verify_code");
      if (code) this.codes.push(code);
      const poll = () => {
        if (response.destroyed) return;
        const next = this.qr.shift();
        if (next) this.reply(response, next);
        else setTimeout(poll, 10).unref();
      };
      poll();
      return;
    }
    if (url.pathname === "/c2c/download") {
      const data = this.media.get(url.searchParams.get("encrypted_query_param") ?? "");
      response.writeHead(data ? 200 : 404);
      response.end(data);
      return;
    }
    const authorization = request.headers.authorization ?? "";
    if (authorization !== `Bearer ${this.token}` || this.revoked.has(this.token)) {
      this.reply(response, { ret: -14, errcode: -14, errmsg: "session timeout" });
      return;
    }
    if (route === "getupdates") {
      const from = Number(body.get_updates_buf || 0);
      const answer = () => {
        this.waiting.delete(answer);
        if (response.destroyed) return;
        if (this.expired) this.reply(response, { ret: -14, errcode: -14 });
        else
          this.reply(
            response,
            `{"ret":0,"msgs":[${this.log.slice(from).join(",")}],"get_updates_buf":"${this.log.length}"}`,
          );
      };
      if (this.expired || this.log.length > from) answer();
      else this.waiting.add(answer);
      return;
    }
    if (route === "getconfig") {
      this.reply(response, { ret: 0, typing_ticket: "ticket" });
      return;
    }
    if (route === "sendtyping") {
      this.typing.push(body.status === 1);
      this.reply(response, { ret: 0 });
      return;
    }
    if (route === "sendmessage") {
      const message = body.msg as Json & { item_list: { text_item: { text: string } }[] };
      this.attempts.push(message);
      if (this.fault(response)) return;
      const id = String(wxMessage++);
      this.sent.push({
        text: message.item_list[0]?.text_item.text ?? "",
        body: { ...message, id },
      });
      this.reply(response, `{"ret":0,"message_id":${id}}`);
      return;
    }
    this.reply(response, { ret: 0 });
  }
}

export const QQ = {
  user: "mark-qq-openid",
  app: "mark-qq-app",
  secret: "mark-qq-secret",
  token: "mark-qq-token",
};

interface Buttons {
  rows: {
    buttons: { render_data: { label: string }; action: { data: string; permission: Json } }[];
  }[];
}

/** 只处理测试用得到的帧：短消息、客户端掩码、关闭 */
class FakeSocket {
  private buffer = Buffer.alloc(0);
  constructor(
    readonly socket: Socket,
    onText: (text: string) => void,
  ) {
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      for (;;) {
        const [first, second] = this.buffer;
        if (first === undefined || second === undefined) return;
        let length = second & 127;
        let offset = 2;
        if (length === 126) {
          if (this.buffer.length < 4) return;
          length = this.buffer.readUInt16BE(2);
          offset = 4;
        }
        if (this.buffer.length < offset + 4 + length) return;
        const mask = this.buffer.subarray(offset, offset + 4);
        const data = Buffer.from(
          this.buffer
            .subarray(offset + 4, offset + 4 + length)
            .map((b, i) => b ^ (mask[i % 4] ?? 0)),
        );
        this.buffer = this.buffer.subarray(offset + 4 + length);
        if ((first & 15) === 8) socket.end();
        else if ((first & 15) === 1) onText(data.toString("utf8"));
      }
    });
  }
  private frame(opcode: number, data: Buffer) {
    const head =
      data.length < 126
        ? Buffer.from([128 | opcode, data.length])
        : Buffer.from([128 | opcode, 126, data.length >> 8, data.length & 255]);
    if (!this.socket.destroyed) this.socket.write(Buffer.concat([head, data]));
  }
  send(value: Json) {
    this.frame(1, Buffer.from(JSON.stringify(value)));
  }
  close(code: number) {
    this.frame(8, Buffer.from([code >> 8, code & 255]));
    this.socket.end();
  }
}

export class FakeQq extends FakePlatform {
  readonly platform = "qq";
  user: string | undefined = QQ.user;
  /** poll_bind_result 依次返回的状态；用完后是「完成」 */
  readonly bind: number[] = [];
  /** 收到的登录包：2 重新登录，6 续连 */
  readonly logins: number[] = [];
  readonly interactions: { id: string; body: Json }[] = [];
  /** 用户关闭了主动消息 */
  blocked = false;
  /** 不检查一条消息最多回复 4 次 */
  private readonly replies = new Map<string, number[]>();
  /** 「正在输入」不算回复次数，但占用 msg_seq */
  private readonly typed = new Set<string>();
  private bindKey = Buffer.alloc(32);
  private socket: FakeSocket | undefined;
  private seq = 0;
  private readonly events: Json[] = [];
  private count = 0;

  constructor() {
    super();
    this.server.on("upgrade", (request: IncomingMessage, socket: Socket) => {
      this.requests.push({ path: request.url ?? "", body: {}, headers: request.headers });
      const accept = createHash("sha1")
        .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      const link = new FakeSocket(socket, (text) => {
        const packet = JSON.parse(text) as { op: number; d: Json };
        if (packet.op === 1) link.send({ op: 11 });
        if (packet.op !== 2 && packet.op !== 6) return;
        this.logins.push(packet.op);
        this.socket = link;
        if (packet.op === 6) {
          for (const event of this.events)
            if (Number(event.s) > Number(packet.d.seq)) link.send(event);
          link.send({ op: 0, t: "RESUMED", s: ++this.seq, d: {} });
        } else {
          link.send({ op: 0, t: "READY", s: ++this.seq, d: { session_id: "session" } });
        }
      });
      socket.on("close", () => {
        if (this.socket === link) this.socket = undefined;
      });
      link.send({ op: 10, d: { heartbeat_interval: 40_000 } });
    });
  }
  /** 断开长连接 */
  drop(code: number): void {
    this.socket?.close(code);
    this.socket = undefined;
  }
  event(type: string, data: Json, id = randomUUID()): Json {
    const packet = { op: 0, id, s: ++this.seq, t: type, d: data };
    this.events.push(packet);
    this.socket?.send(packet);
    return packet;
  }
  /** 平台重复推送同一个事件，序号是新的 */
  repeat(): void {
    const last = this.events.at(-1);
    if (last) this.socket?.send({ ...last, s: ++this.seq });
  }
  say(text: string, options: Say = {}): string {
    const id = options.id ?? `qq-message-${++this.count}`;
    const attachments: Json[] = [];
    if (options.voice !== undefined)
      attachments.push({
        content_type: "voice",
        url: "https://multimedia.nt.qq.com.cn/voice",
        ...(options.voice === null ? {} : { asr_refer_text: options.voice }),
      });
    if (options.image || options.brokenImage) {
      const name = randomUUID();
      if (options.image) this.media.set(name, options.image);
      attachments.push({
        content_type: options.fileName ? "file" : "image/png",
        filename: options.fileName ?? "image.png",
        url: `${this.url}/media/${name}`,
        ...(options.image ? { size: options.image.length } : {}),
      });
    }
    const index = `idx-${id}`;
    this.event("C2C_MESSAGE_CREATE", {
      id,
      author: { user_openid: options.from ?? this.user, id: options.from ?? this.user },
      content: text,
      timestamp: new Date(options.sentAt ?? Date.now()).toISOString(),
      message_type: options.quote ? 103 : 0,
      message_scene: {
        ext: [
          `msg_idx=${index}`,
          ...(options.quote?.id ? [`ref_msg_idx=${options.quote.id}`] : []),
        ],
      },
      ...(options.quote?.text ? { msg_elements: [{ content: options.quote.text }] } : {}),
      attachments,
    });
    return index;
  }
  /** 点击某张卡片上的按钮。`card` 缺省是最后一张。 */
  click(label: string, options: { from?: string; card?: Json | undefined } = {}): void {
    const card = options.card ?? this.sent.findLast(({ body }) => body.keyboard)?.body;
    const { content } = (card?.keyboard ?? {}) as { content?: Buttons };
    const button = content?.rows
      .flatMap((row) => row.buttons)
      .find((item) => item.render_data.label === label);
    if (!button) throw new Error(`没有按钮 ${label}`);
    this.event("INTERACTION_CREATE", {
      id: randomUUID(),
      type: 11,
      chat_type: 2,
      user_openid: options.from ?? this.user,
      timestamp: new Date().toISOString(),
      data: { type: 11, resolved: { button_data: button.action.data, button_id: "1" } },
    });
  }

  protected handle(url: URL, body: Json, request: IncomingMessage, response: ServerResponse) {
    const path = url.pathname;
    if (path === "/lite/create_bind_task") {
      this.bindKey = Buffer.from(String(body.key), "base64");
      this.reply(response, { retcode: 0, data: { task_id: "mark-qq-task" } });
      return;
    }
    if (path === "/lite/poll_bind_result") {
      const status = this.bind.shift() ?? 2;
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", this.bindKey, iv);
      const sealed = Buffer.concat([
        iv,
        cipher.update(QQ.secret),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      this.reply(response, {
        retcode: 0,
        data:
          status === 2
            ? {
                status,
                bot_appid: QQ.app,
                bot_encrypt_secret: sealed.toString("base64"),
                user_openid: this.user,
              }
            : { status },
      });
      return;
    }
    if (path === "/app/getAppAccessToken") {
      if (body.appId === QQ.app && body.clientSecret === QQ.secret)
        this.reply(response, { access_token: QQ.token, expires_in: "7200" });
      else this.reply(response, { code: 100016, message: "invalid appid or secret" });
      return;
    }
    if (path.startsWith("/media/")) {
      const data = this.media.get(path.slice(7));
      response.writeHead(data ? 200 : 404);
      response.end(data);
      return;
    }
    if (request.headers.authorization !== `QQBot ${QQ.token}`) {
      this.reply(response, { code: 11243, message: "token invalid" }, 401);
      return;
    }
    if (path === "/gateway") {
      this.reply(response, { url: `${this.url.replace("http", "ws")}/websocket` });
      return;
    }
    if (path.startsWith("/interactions/")) {
      this.interactions.push({ id: path.slice(14), body });
      this.reply(response, {});
      return;
    }
    if (body.msg_type === 6) {
      this.typing.push(true);
      this.typed.add(`${String(body.msg_id)} ${String(body.msg_seq)}`);
      this.reply(response, {});
      return;
    }
    this.attempts.push(body);
    if (this.fault(response)) return;
    if (typeof body.msg_id === "string") {
      const used = this.replies.get(body.msg_id) ?? [];
      if (
        used.includes(Number(body.msg_seq)) ||
        this.typed.has(`${body.msg_id} ${String(body.msg_seq)}`)
      ) {
        this.reply(response, { code: 40054005, message: "duplicate" }, 400);
        return;
      }
      if (used.length >= 4) {
        this.reply(response, { code: 40034128, message: "limit" }, 400);
        return;
      }
      this.replies.set(body.msg_id, [...used, Number(body.msg_seq)]);
    } else if (this.blocked) {
      this.reply(response, { code: 40054013, message: "blocked" }, 400);
      return;
    }
    const markdown = body.markdown as { content?: string } | undefined;
    const ref = `REFIDX_${this.sent.length + 1}`;
    this.sent.push({
      text: markdown?.content ?? (typeof body.content === "string" ? body.content : ""),
      body: { ...body, id: ref },
    });
    this.reply(response, {
      id: `sent-${this.sent.length}`,
      timestamp: new Date().toISOString(),
      ext_info: { ref_idx: ref },
    });
  }
}
