import type { AssistantInput, DurableEvent, PreparedInput } from "../protocol/index.js";

type Origin = NonNullable<AssistantInput["origin"]>;

/** 按启动时的位置回看来源，后续插话不能追溯改变已派出的工作。回报可能晚于其他轮次到达。 */
function launchMessage(events: readonly DurableEvent[], input: PreparedInput) {
  const result = input.backgroundShell ?? input.subagent;
  const report = input.sessionReport;
  let turnId: string | undefined;
  let before = Infinity;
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
    before = launched?.seq ?? Infinity;
    if (!launched) {
      // 极快的后台调用可能先回报再写 tool.completed。重复 callId 不猜测。
      const started = events.filter(
        (e) => e.type === "tool.started" && e.payload.callId === result.callId,
      );
      if (started.length === 1) {
        turnId = started[0]?.turnId;
        before = started[0]?.seq ?? Infinity;
      }
    }
  } else if (report) {
    const launch = events.findLast(
      (e) =>
        (e.type === "session.dispatched" || e.type === "session.watched") &&
        e.payload.dispatchId === report.dispatchId,
    );
    turnId = launch?.turnId;
    before = launch?.seq ?? Infinity;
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
  if (first?.type !== "message.user") return undefined;
  const source = { ...first.payload };
  if (!input.workMode)
    for (const event of events) {
      if (event.seq >= before) break;
      if (event.turnId !== turnId || event.type !== "message.user") continue;
      const p = event.payload;
      if (!p.steer || p.origin !== "user" || p.sessionReport || p.subagent || p.backgroundShell)
        continue;
      source.origin = "user";
      if (p.channel) source.channel = p.channel;
    }
  return source;
}

/** 必须能追溯到启动轮。 */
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
