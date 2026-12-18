import { useEffect, useRef, useState } from "react";
import {
  createSessionView,
  reduceSessionView,
  type AssistantOverview,
  type AssistantPartSummary,
  type SessionView,
} from "@nocturne/core/protocol";
import type { RpcRuntime } from "@nocturne/rpc/client";
import type { ReadOnlySessionRef } from "./Conversation";
import { buildTimeline, triggerText } from "./assistant-ui";

export interface PartSnapshot {
  part: AssistantPartSummary;
  view: SessionView;
  times: Map<number, string>;
  session: ReadOnlySessionRef;
}
export interface Hit {
  sessionId: string;
  seq?: number | undefined;
  nonce: number;
}
export async function observePart(
  api: RpcRuntime,
  part: AssistantPartSummary,
): Promise<PartSnapshot> {
  const view = createSessionView();
  const times = new Map<number, string>();
  const sessionId = part.sessionId;
  await api.observeSession(
    { sessionId },
    {
      onEvent(event) {
        times.set(event.seq, event.time);
        reduceSessionView(view, event);
      },
    },
  );
  return {
    view,
    times,
    part,
    session: {
      id: sessionId,
      readOnly: true,
      readAttachment: (file) => api.readSessionAttachment({ sessionId, file }),
    },
  };
}
export function displayPart(view: SessionView): SessionView {
  return {
    ...view,
    entries: view.entries.map((entry) =>
      entry.kind === "user" && entry.schedule
        ? { ...entry, content: [{ type: "text" as const, text: triggerText(entry.schedule) }] }
        : entry,
    ),
  };
}
export function useAssistantHistory(
  api: RpcRuntime | undefined,
  overview: AssistantOverview | null | undefined,
  visible: boolean,
  hit: Hit | null,
) {
  const [parts, setParts] = useState<PartSnapshot[]>([]);
  const [error, setError] = useState<string>();
  const current = overview?.current;
  const id = overview?.id;
  const generation = useRef(0);
  const pending = useRef(false);
  const previous = useRef<AssistantPartSummary | undefined>(undefined);
  const load = async (target?: string) => {
    if (!api || !id || !current || pending.current) return;
    const version = generation.current;
    pending.current = true;
    setError(undefined);
    try {
      const first = parts[0]?.part ?? current;
      const older = (await api.listAssistantParts(id))
        .filter((p) => p.part < first.part)
        .sort((a, b) => b.part - a.part);
      const batch: PartSnapshot[] = [];
      for (const part of older) {
        if (version !== generation.current) return;
        batch.unshift(await observePart(api, part));
        if (!target || part.sessionId === target) break;
      }
      if (version === generation.current && batch.length) setParts((prev) => [...batch, ...prev]);
    } catch (e) {
      if (version === generation.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (version === generation.current) pending.current = false;
    }
  };
  useEffect(() => {
    const old = previous.current;
    previous.current = visible ? current : undefined;
    generation.current++;
    pending.current = false;
    if (!visible || !current) {
      setParts([]);
      setError(undefined);
      return;
    }
    if (old && old.sessionId !== current.sessionId && old.assistantId === id && api) {
      const version = generation.current;
      pending.current = true;
      void observePart(api, old)
        .then(
          (snapshot) => {
            if (version === generation.current) setParts((prev) => [...prev, snapshot]);
          },
          (e: unknown) => {
            if (version === generation.current) setError(String(e));
          },
        )
        .finally(() => {
          if (version === generation.current) pending.current = false;
        });
    }
    return () => {
      generation.current++;
    };
  }, [visible, current?.sessionId, api, id]);
  useEffect(() => {
    if (
      visible &&
      hit &&
      hit.sessionId !== current?.sessionId &&
      !parts.some((p) => p.part.sessionId === hit.sessionId)
    )
      void load(hit.sessionId);
  }, [hit?.nonce, visible, current?.sessionId, api]);
  return { parts, load, error, hit };
}
export function partTimeline(
  part: AssistantPartSummary,
  view: SessionView,
  times: ReadonlyMap<number, string> | undefined,
  previousSeparator?: Date,
) {
  return buildTimeline({
    partStart: part.createdAt,
    entries: view.entries,
    userTimes: times,
    records: view.assistantRecords,
    previousSeparator,
    now: new Date(),
  });
}
export type AssistantHistory = ReturnType<typeof useAssistantHistory> & {
  current: AssistantPartSummary;
  times: ReadonlyMap<number, string> | undefined;
};
