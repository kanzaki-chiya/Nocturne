import type { AssistantNotification } from "../../protocol/index.js";
import type { ToolDefinition } from "../types.js";

export function createNotifyUserTool(
  emit: (notification: AssistantNotification, turnId: string) => Promise<void>,
): ToolDefinition<AssistantNotification> {
  return {
    name: "notify_user",
    description:
      "Send a short notification to the user. Only available in scheduled turns: checks call this first and then reply in the conversation; reminders call only this and do not write a reply.",
    inputSchema: {
      type: "object",
      required: ["title", "body"],
      additionalProperties: false,
      properties: {
        title: { type: "string", pattern: "\\S" },
        body: { type: "string", pattern: "\\S" },
      },
    },
    traits: {
      topLevelOnly: true,
      scheduledTurnOnly: true,
      mutates: true,
      fileEffects: "none",
      concurrencySafe: false,
      timeoutMs: 10000,
    },
    permissionSubjects: () => [],
    async execute({ title, body }, ctx) {
      await emit({ title, body }, ctx.turnId);
      return { status: "ok", modelContent: "Notification recorded." };
    },
  };
}
