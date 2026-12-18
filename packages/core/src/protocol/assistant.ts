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
