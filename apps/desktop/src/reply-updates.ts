import {
  currentExternalAssistant,
  type RuntimeEvent,
  type SessionView,
} from "@nocturne/core/protocol";

/** Called after reduction. Publish the waiting state once, then wait for the completed message. */
export function shouldRefreshConversation(view: SessionView, event: RuntimeEvent): boolean {
  if (event.type === "message.assistant.delta" && event.payload.kind === "text") {
    const { messageId, delta } = event.payload;
    const live = view.live.assistants.find((entry) => entry.messageId === messageId);
    return delta.length > 0 && live?.text.length === (live?.replyTextOffset ?? 0) + delta.length;
  }
  if (
    event.type === "external.update" &&
    event.payload.update.sessionUpdate === "agent_message_chunk"
  ) {
    const { content } = event.payload.update;
    if (
      !content ||
      typeof content !== "object" ||
      !("type" in content) ||
      content.type !== "text" ||
      !("text" in content) ||
      typeof content.text !== "string" ||
      !content.text.length
    )
      return false;
    const entry = currentExternalAssistant(view);
    return entry?.text.length === (entry?.replyTextOffset ?? 0) + content.text.length;
  }
  return true;
}
