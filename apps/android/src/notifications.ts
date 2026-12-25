import type { RuntimeEvent } from "@nocturne/core/protocol";
import {
  decideNotification,
  recordNotification,
  type NotificationHistory,
  decideSubagentPermissionNotification,
  type NotifyAssistant,
  NOTIFY_DEFAULTS,
  DONE_THRESHOLD_CHOICES,
  type NotifyPrefs,
  type NotifySession,
} from "../../desktop/src/notify";
import type { AppHost } from "./host";

const KEY = "nocturne.android.notifications.v1";
export { DONE_THRESHOLD_CHOICES };

export function readNotifyPrefs(): NotifyPrefs {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<NotifyPrefs> | null;
    if (!value || typeof value !== "object") return { ...NOTIFY_DEFAULTS };
    return {
      ...NOTIFY_DEFAULTS,
      ...Object.fromEntries(
        (["enabled", "attention", "error", "done"] as const)
          .filter((key) => typeof value[key] === "boolean")
          .map((key) => [key, value[key]]),
      ),
      doneAfterSeconds:
        typeof value.doneAfterSeconds === "number" &&
        Number.isInteger(value.doneAfterSeconds) &&
        value.doneAfterSeconds >= 0
          ? value.doneAfterSeconds
          : NOTIFY_DEFAULTS.doneAfterSeconds,
    };
  } catch {
    return { ...NOTIFY_DEFAULTS };
  }
}

export function saveNotifyPrefs(prefs: NotifyPrefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    /* 本次运行仍有效 */
  }
}

export class LocalNotifications {
  private readonly histories = new Map<string, NotificationHistory>();
  private readonly seenRequests = new Set<string>();
  prefs = readNotifyPrefs();
  constructor(private readonly host: AppHost) {}

  event(
    hostId: string,
    sessionId: string,
    event: RuntimeEvent,
    live: boolean,
    session: NotifySession & { assistant?: NotifyAssistant },
    watching: boolean,
    turnStartedAt?: number,
  ): void {
    const seen = this.histories.get(hostId) ?? new Map<string, Set<string>>();
    this.histories.set(hostId, seen);
    if (live && event.type === "turn.started") seen.delete(sessionId);
    const input = {
      seen,
      assistant: session.assistant,
      event,
      live,
      session,
      watching,
      prefs: this.prefs,
      turnStartedAt,
    };
    const decision =
      decideNotification(input) ??
      (session.assistant &&
        decideSubagentPermissionNotification({ ...input, seenRequestIds: this.seenRequests }));
    if (!decision || decision.remoteOnly) return;
    recordNotification(seen, sessionId, decision.kind);
    // 失败（未授权、渠道被关）静默，不把权限弹窗放在事件路径上。
    const { kind, title, body } = decision;
    void this.host
      .showNotification({ hostId, sessionId, kind, title, body })
      .catch(() => undefined);
  }

  dismiss(hostId: string, sessionId: string): void {
    void this.host.dismissNotification(hostId, sessionId).catch(() => undefined);
  }
}
