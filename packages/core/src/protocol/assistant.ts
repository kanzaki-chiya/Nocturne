import type { ReasoningEffort, Usage } from "./types.js";
import type { ScheduleTaskOverview } from "./schedule.js";

/** 助理形象的标识（ADR-0147 修订 2026-12-22 第 8 节）。只存标识，图形和颜色值在客户端。 */
export const ASSISTANT_FIGURES = ["moon", "owl", "cat", "cloud", "bat"] as const;
export type AssistantFigure = (typeof ASSISTANT_FIGURES)[number];
export const ASSISTANT_DEFAULT_FIGURE: AssistantFigure = "cloud";

/** 没有错误说明时的结束原因 */
const END_REASONS: Record<string, string> = {
  truncated: "回复被截断",
  refused: "模型拒绝回答",
  max_steps: "步数用完",
  error: "这一轮没有完成",
};
export function assistantFailure(reason: string, message?: string): string {
  return `出错了：${(message ?? END_REASONS[reason] ?? END_REASONS.error ?? "").slice(0, 500)}`;
}

export const ASSISTANT_LOOK_OPTIONS = {
  color: ["sky", "yellow", "orange", "pink", "purple", "blue", "teal", "green", "brown", "ink"],
  eyes: ["round", "bean", "slit", "watery", "curved", "star"],
  glasses: ["none", "round", "square", "shades", "monocle", "heart"],
  acc: ["none", "nightcap", "wizard", "crown", "bow", "sprout", "flower", "stars", "halo"],
  pattern: ["none", "spots", "stripes", "stars", "hearts", "grid"],
} as const;
export type AssistantLookKey = keyof typeof ASSISTANT_LOOK_OPTIONS;
export type AssistantLook = {
  [K in AssistantLookKey]?: (typeof ASSISTANT_LOOK_OPTIONS)[K][number] | undefined;
};

export interface AssistantAvatar {
  /** 缺省为默认形象；`image` 为上传的图片 */
  figure?: AssistantFigure | "image" | undefined;
  /** 每个形象各自的搭配，缺的项用该形象的默认值 */
  looks?: Partial<Record<AssistantFigure, AssistantLook>> | undefined;
  /** 上传图片的文件名（内容哈希加扩展名），只由 `assistant.setAvatarImage` 写入 */
  image?: string | undefined;
}

/** 简报与检查的固定名称，界面和 `schedule` 工具共用 */
export const ASSISTANT_TASK_NAMES = { briefing: "每日简报", check: "定期检查" } as const;

/** 上传图片的字节上限 */
export const ASSISTANT_IMAGE_MAX_BYTES = 1024 * 1024;

export interface AssistantAvatarImage {
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  /** base64 */
  data: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 逐项取认识的标识，不认识的那一项丢弃，按默认值显示 */
export function normalizeAssistantAvatar(value: unknown): AssistantAvatar | undefined {
  const raw = record(value);
  if (!raw) return undefined;
  const avatar: AssistantAvatar = {};
  const figure = [...ASSISTANT_FIGURES, "image" as const].find((id) => id === raw.figure);
  if (figure) avatar.figure = figure;
  if (typeof raw.image === "string" && /^[0-9a-f]{16}\.(png|jpg|webp)$/.test(raw.image))
    avatar.image = raw.image;
  const looks = record(raw.looks);
  for (const id of ASSISTANT_FIGURES) {
    const given = record(looks?.[id]);
    if (!given) continue;
    const look = Object.fromEntries(
      Object.entries(ASSISTANT_LOOK_OPTIONS).flatMap(([key, values]) => {
        const known = (values as readonly string[]).find((v) => v === given[key]);
        return known === undefined ? [] : [[key, known]];
      }),
    ) as AssistantLook;
    if (Object.keys(look).length > 0) (avatar.looks ??= {})[id] = look;
  }
  return Object.keys(avatar).length > 0 ? avatar : undefined;
}

export interface AssistantConfig {
  id: string;
  name: string;
  model: string;
  reasoningEffort?: ReasoningEffort | undefined;
  permissionPreset: string;
  workspaces: string[];
  instructions: string;
  avatar?: AssistantAvatar | undefined;
  alwaysAllow?: { start?: boolean | undefined; send?: boolean | undefined } | undefined;
}

/** assistant.create 的入参：省略的字段由 Core 取默认，权限默认固定为 `default` */
export type AssistantCreate = {
  [K in keyof Omit<AssistantConfig, "id" | "avatar" | "alwaysAllow">]?:
    AssistantConfig[K] | undefined;
};

/**
 * assistant.update 的入参：省略的字段保持原值，reasoningEffort 为 null 时清除。
 * 工作目录用 `addWorkspaces` / `removeWorkspaces` 增删，与并发的其他保存不互相覆盖；
 * `avatar` 按形象和选项逐项合并，`image` 不接受写入。
 */
export type AssistantUpdate = {
  [K in keyof Omit<AssistantConfig, "id" | "reasoningEffort">]?: AssistantConfig[K] | undefined;
} & {
  id: string;
  reasoningEffort?: ReasoningEffort | null | undefined;
  addWorkspaces?: string[] | undefined;
  removeWorkspaces?: string[] | undefined;
};

export interface AssistantPart {
  assistantId: string;
  part: number;
}

export interface AssistantPartSummary extends AssistantPart {
  sessionId: string;
  createdAt: string;
}

export interface AssistantOverview extends AssistantConfig {
  current?: AssistantPartSummary | undefined;
  awaitingApproval: boolean;
  /** 助理全部段新开或发过消息的会话 */
  dispatched: string[];
  /** 用户给助理发过消息；开场、定时输入和会话回报不算 */
  started: boolean;
  memoryCount: number;
  tasks: ScheduleTaskOverview[];
}

export interface AssistantNotification {
  title: string;
  body: string;
}

/**
 * 一轮回复发到聊天软件的结果。`waiting` 是断网未发出、恢复后补发；
 * `unknown` 是不确定平台是否已收到，不重发。同一轮以最后一条为准。
 */
export interface AssistantChatDelivery {
  turnId: string;
  /** 确认卡片送达记录的请求 id；回复送达记录省略 */
  requestId?: string | undefined;
  platform: string;
  connection: string;
  status: "sent" | "failed" | "unknown" | "waiting";
}

/** `failed`：已连上，但最近一次发送没有送达 */
export type AssistantChatStatus =
  "disconnected" | "connecting" | "connected" | "expired" | "failed";

/** 聊天平台的连接状态。不含平台账号。 */
export interface AssistantChatPlatform {
  platform: string;
  name: string;
  status: AssistantChatStatus;
  /** 平台能否主动发送。为否时不显示「简报和提醒」开关。 */
  proactive: boolean;
  briefing: boolean;
}

export type AssistantChatPairFailure =
  /** 没有可用的系统凭据后端 */
  | "no_credential_backend"
  | "offline"
  /** 平台拒绝，或返回的内容无效 */
  | "rejected"
  /** 平台没有返回扫码人标识 */
  | "no_user"
  /** 数字输错太多 */
  | "code_blocked"
  /** 二维码连续过期 */
  | "expired"
  /** 平台认为已绑定，本机没有能用的凭据 */
  | "already_bound"
  /** 助理没有在这个后台运行，或中途换了后台 */
  | "unavailable"
  /** 又开始了一次扫码，或连接被断开 */
  | "superseded";

export type AssistantChatPairing =
  /** 二维码内容。过期后换新的，再发一次。 */
  | { state: "waiting"; qr: string }
  | { state: "scanned" }
  /** 等用户输入手机上显示的数字 */
  | { state: "code" }
  | { state: "code_wrong" }
  | { state: "connected" }
  | { state: "failed"; reason: AssistantChatPairFailure };

export interface AssistantApprovalExpired {
  requestId: string;
  callId: string;
  targets: string[];
}

export interface AssistantMemoryConsolidated {
  through: { sessionId: string; seq: number };
  saved: string[];
  deleted: string[];
  rejected: number;
  usage?: Usage | undefined;
  model: string;
}
