import type { AssistantInput, DurableEvent, PreparedInput } from "../protocol/index.js";

type Origin = NonNullable<AssistantInput["origin"]>;

/** 启动这项工作的那一轮的首条消息。回报可能晚于其他轮次到达。 */
function launchMessage(events: readonly DurableEvent[], input: PreparedInput) {
  const result = input.backgroundShell ?? input.subagent;
  const report = input.sessionReport;
  let turnId: string | undefined;
  if (result) {
    const launched = events.findLast((event) => {
      if (event.type !== "tool.completed" || event.payload.callId !== result.callId) return false;
      const output = event.payload.output;
      if (!output || typeof output !== "object") return false;
      return "taskId" in result
        ? "taskId" in output && output.taskId === result.taskId
        : "childSessionId" in output && output.childSessionId === result.childSessionId;
    });
    turnId = launched?.turnId;
    if (!launched) {
      // 极快的后台调用可能先回报再写 tool.completed。重复 callId 不猜测。
      const started = events.filter(
        (e) => e.type === "tool.started" && e.payload.callId === result.callId,
      );
      if (started.length === 1) turnId = started[0]?.turnId;
    }
  } else if (report) {
    turnId = events.findLast(
      (e) =>
        (e.type === "session.dispatched" || e.type === "session.watched") &&
        e.payload.dispatchId === report.dispatchId,
    )?.turnId;
  } else if (input.workMode?.name === "goal") {
    turnId = events.findLast(
      (e) =>
        e.type === "message.user" &&
        !e.payload.steer &&
        e.payload.workMode?.name === "goal" &&
        !e.payload.workMode.source,
    )?.turnId;
  }
  if (!turnId) return undefined;
  const first = events.find(
    (e) => e.turnId === turnId && e.type === "message.user" && !e.payload.steer,
  );
  return first?.type === "message.user" ? first.payload : undefined;
}

/** 只信任能追溯到启动轮首条消息的结果。 */
export function inheritedOrigin(events: readonly DurableEvent[], input: PreparedInput): Origin {
  return launchMessage(events, input)?.origin === "user" ? "user" : "schedule";
}

/** 结果要发回的聊天。来信标识只属于原来那条消息，不继承。 */
export function inheritedChannel(
  events: readonly DurableEvent[],
  input: PreparedInput,
): AssistantInput["channel"] {
  const message = launchMessage(events, input);
  if (message?.origin !== "user" || !message.channel) return undefined;
  const { platform, connection } = message.channel;
  return { platform, connection };
}
