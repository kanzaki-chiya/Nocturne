import { randomUUID } from "node:crypto";
import { z } from "zod";

import { writeJsonAtomic } from "../../config/files.js";
import type { Platform } from "../../platform/index.js";
import type { PreparedInput } from "../../protocol/index.js";
import type { ChatAccount, ChatCredential, ChatIncoming } from "./types.js";

/** 聊天连接的本机状态。含平台账号和回复令牌，权限层按凭据文件保护。 */
export const CHAT_STATE_FILE = "assistant-chat.json";

/** 合成一轮的几条来信 */
export interface StoredBatch {
  /** 写进 `channel.input`，用来判断日志里有没有执行过 */
  id: string;
  messages: ChatIncoming[];
  /** 首条附件或最后一条文字的合并截止时间，重启时只等剩余时间。 */
  dueAt?: number | undefined;
  /** 附件已保存、可以直接入队 */
  prepared?: PreparedInput | undefined;
}

export interface StoredReply {
  /** 对应的助理轮次，提示和通知没有 */
  turnId?: string | undefined;
  text: string;
  /** `text` 是助理写的 Markdown，不是固定文字 */
  markdown?: true | undefined;
  /** 这条回复在助理对话里的位置 */
  source?: { session: string; seq: number } | undefined;
  /** 这一批最后一条来信的回复编号，补发时仍使用它。 */
  replyTo?: string | undefined;
  /** 下一段要发的序号，前面的都已送达 */
  next: number;
  /** 请求已经开始，结果还没落盘 */
  sending?: true | undefined;
  /** 已经记过一次「等待发送」 */
  waiting?: true | undefined;
}

/** 平台消息编号对应的对话记录。只存位置，不存正文。 */
export interface StoredRef {
  id: string;
  session: string;
  seq: number;
  /** 合并来信在用户正文中的起止位置。 */
  range?: [number, number] | undefined;
  /** 这个编号可用于回复该批的最后一条来信。 */
  replyTarget?: true | undefined;
  /** 长回复拆开后的第几段 */
  part?: number | undefined;
}

export interface StoredChat {
  /** 本机分配的连接标识 */
  id: string;
  assistant: string;
  account: ChatAccount;
  /** 连接建立的时间（毫秒）。更早的来信不属于这个连接。 */
  since: number;
  briefing?: true | undefined;
  /** 最近一次发送没有送达 */
  failed?: true | undefined;
  adapter: Record<string, unknown>;
  seen: string[];
  inbox: StoredBatch[];
  outbox: StoredReply[];
  refs: StoredRef[];
  /** 已经处理到的日志位置 */
  done: { session: string; seq: number };
}

export type StoredChats = Record<string, StoredChat>;

function object<T>() {
  return z.custom<T>((value) => typeof value === "object" && value !== null);
}
const schema = z.object({
  version: z.literal(1),
  chats: z.record(
    z.string(),
    z.object({
      id: z.string(),
      assistant: z.string(),
      account: z.object({ user: z.string() }).catchall(z.string()),
      since: z.number(),
      briefing: z.literal(true).optional(),
      failed: z.literal(true).optional(),
      adapter: z.record(z.string(), z.unknown()),
      seen: z.array(z.string()),
      inbox: z.array(object<StoredBatch>()),
      outbox: z.array(object<StoredReply>()),
      refs: z.array(object<StoredRef>()),
      done: z.object({ session: z.string(), seq: z.number() }),
    }),
  ),
});

export function createChatStore({ fs, paths }: Platform, home: string) {
  const file = paths.join(home, CHAT_STATE_FILE);
  return {
    async read(): Promise<StoredChats> {
      if (!(await fs.exists(file))) return {};
      const source = await fs.readTextFile(file);
      try {
        return schema.parse(JSON.parse(source)).chats;
      } catch {
        // 解析错误可能带着内容，不往外传
        await fs.rename(file, `${file}.tmp-corrupt-${randomUUID()}`);
        return {};
      }
    },
    write: (chats: StoredChats) =>
      writeJsonAtomic(fs, paths, file, { version: 1, chats }, { fileMode: 0o600, dirMode: 0o700 }),
  };
}

const credentialSchema = z.object({
  secret: z.string().min(1),
  account: z.object({ user: z.string().min(1) }).catchall(z.string()),
});

export const credentialKey = (platform: string) => `assistant-chat:${platform}`;

export function parseCredential(source: string | undefined): ChatCredential | undefined {
  if (source === undefined) return undefined;
  try {
    return credentialSchema.parse(JSON.parse(source));
  } catch {
    return undefined;
  }
}
