import type { ReasoningEffort } from "./types.js";
import type { ScheduleTaskOverview } from "./schedule.js";

export interface AssistantConfig {
  id: string;
  name: string;
  model: string;
  reasoningEffort?: ReasoningEffort | undefined;
  permissionPreset: string;
  workspaces: string[];
  instructions: string;
}

/** assistant.update 的入参：省略的字段保持原值，reasoningEffort 为 null 时清除 */
export type AssistantUpdate = Partial<Omit<AssistantConfig, "id" | "reasoningEffort">> & {
  id: string;
  reasoningEffort?: ReasoningEffort | null | undefined;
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
  memoryCount: number;
  tasks: ScheduleTaskOverview[];
}

export interface AssistantNotification {
  title: string;
  body: string;
}

export interface AssistantApprovalExpired {
  requestId: string;
  callId: string;
  targets: string[];
}
