import type { TurnEndReason } from "./events.js";

/** 顶层会话派发的持久关联（ADR-0136）。 */
export interface SessionDispatch {
  dispatchId: string;
  targetSessionId: string;
  action: "start" | "send";
}

/** 盯着一个顶层会话直到它停下来（ADR-0147 修订 2026-12-25）；编号与派发共用，回报也相同。 */
export interface SessionWatch {
  dispatchId: string;
  targetSessionId: string;
}

/** 还没有最终回报的派发，以及正盯着的会话 */
export type OpenDispatch = SessionDispatch | (SessionWatch & { action: "watch" });

/** 标记目标实际消费的那条消息，派发只绑定消费它的轮次。 */
export interface SessionDispatchSource {
  fromSessionId: string;
  dispatchId: string;
}

/** 与对外桥的会话状态口径一致。 */
export type SessionReportStatus =
  "idle" | "running" | "waiting_for_permission" | "waiting_for_answer" | "paused" | "error";

/** 自动回报作为普通 message.user 落盘；最终回报才结清派发。 */
export interface SessionReportDelivery {
  dispatchId: string;
  targetSessionId: string;
  kind: "final" | "permission" | "question";
  status: SessionReportStatus;
  turnOutcome?: TurnEndReason | undefined;
}
