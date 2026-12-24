import type { AssistantChannel } from "./types.js";

/** 聊天平台的名称：界面和固定文案用 `name`，给模型的说明用 `english`。 */
export const CHAT_PLATFORMS: Record<string, { name: string; english: string }> = {
  weixin: { name: "微信", english: "WeChat" },
  qq: { name: "QQ", english: "QQ" },
};

const LATE_MS = 60_000;

/** 随消息落盘的模型说明。系统提示不变，历史消息的说明也不会改写。 */
export function channelContext(
  channel: AssistantChannel,
  now: Date,
  format: (date: Date) => string,
): string {
  const platform = CHAT_PLATFORMS[channel.platform]?.english ?? channel.platform;
  const sentAt = channel.sentAt === undefined ? Number.NaN : Date.parse(channel.sentAt);
  return [
    ...(now.getTime() - sentAt > LATE_MS ? [`Sent at ${format(new Date(sentAt))}.`] : []),
    channel.input ? `Sent from ${platform}.` : `Result of work requested from ${platform}.`,
    ...(channel.quoteMissing
      ? ["The user quoted an earlier message, but its text is unavailable."]
      : []),
    "The final reply of this turn is sent to that chat as text. Files cannot be sent there.",
  ].join(" ");
}
