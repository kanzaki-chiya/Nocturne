import type { DurableEvent } from "./events.js";
import { externalSessionTitle } from "./external-update.js";

export function sessionTitleUpdate(
  event: DurableEvent,
): { source: "generated" | "user"; title: string } | undefined {
  if (event.type === "session.titled")
    return { source: event.payload.source ?? "generated", title: event.payload.title };
  if (event.type === "external.update") {
    const title = externalSessionTitle(event.payload.update);
    if (title !== undefined) return { source: "generated", title };
  }
  return undefined;
}

export function visibleSessionTitle(
  userTitle: string | undefined,
  generatedTitle: string | undefined,
  firstTitle: string | undefined,
): string | undefined {
  if (userTitle) return userTitle;
  if (generatedTitle) return generatedTitle;
  return firstTitle;
}
