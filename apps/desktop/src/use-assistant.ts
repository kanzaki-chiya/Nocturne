/**
 * 助理的全局状态（ADR-0147、docs/apps/desktop.md「助理」）：从后台握手起读取 `assistant.get`，
 * 收到 `assistant.changed`、`schedule.changed` 后重读；当前段作为常开会话一直订阅，
 * 删除后重建、后台重启、重连、换模型后重新订阅到当前段。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { AssistantOverview, ScheduleSchedulerStatus } from "@nocturne/core/protocol";
import type { RpcClient } from "@nocturne/rpc/client";

import type { BackendPool } from "./backends";
import type { Conversations } from "./conversations";

export interface AssistantState {
  /** undefined：还没读到；null：还没有助理 */
  overview: AssistantOverview | null | undefined;
  /** 读取失败的原始信息 */
  error?: string | undefined;
  scheduler?: ScheduleSchedulerStatus | undefined;
}

export interface AssistantHandle extends AssistantState {
  reload(): Promise<AssistantOverview | null | undefined>;
  /** 当前段订阅失败（`assistant_unavailable` 等）时的原始信息 */
  openError?: string | undefined;
  /** 重新打开当前段 */
  retryOpen(): void;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useAssistant(pool: BackendPool, conversations: Conversations): AssistantHandle {
  const [state, setState] = useState<AssistantState>({ overview: undefined });
  const [openError, setOpenError] = useState<string | undefined>(undefined);
  const [openNonce, setOpenNonce] = useState(0);
  const request = useRef(0);
  const [client, setClient] = useState<RpcClient | undefined>(() => pool.get());

  const load = useCallback(async (target: RpcClient | undefined) => {
    if (target === undefined) return undefined;
    const version = ++request.current;
    try {
      const [overview, schedules] = await Promise.all([
        target.runtime.getAssistant(),
        target.runtime.listSchedules().catch(() => undefined),
      ]);
      if (version !== request.current) return overview;
      setState({ overview, scheduler: schedules?.scheduler });
      return overview;
    } catch (error) {
      if (version === request.current) {
        setState((prev) => ({ ...prev, error: message(error) }));
      }
      return undefined;
    }
  }, []);

  useEffect(
    () =>
      pool.onClient((next) => {
        setClient(next);
      }),
    [pool],
  );

  useEffect(() => {
    if (client === undefined) return;
    let alive = true;
    void load(client);
    const reload = () => {
      if (alive) void load(client);
    };
    const stopAssistant = client.onNotification("assistant.changed", reload);
    const stopSchedules = client.onNotification("schedule.changed", reload);
    return () => {
      alive = false;
      stopAssistant();
      stopSchedules();
    };
  }, [client, load]);

  const currentId = state.overview?.current?.sessionId;
  // 换模型后 Core 用新模型重新打开这一段（assistant.update）：打不开的段随之重新订阅
  const model = state.overview?.model;
  // 当前段常开：切走不关，侧栏「待确认」与通知都靠它
  useEffect(() => {
    conversations.setPinned(new Set(currentId === undefined ? [] : [currentId]));
  }, [conversations, currentId]);
  useEffect(() => {
    if (currentId === undefined || client === undefined) {
      setOpenError(undefined);
      return;
    }
    let alive = true;
    setOpenError(undefined);
    conversations.ensureOpen(currentId, "").catch((error: unknown) => {
      if (alive) setOpenError(message(error));
    });
    return () => {
      alive = false;
    };
  }, [conversations, currentId, client, openNonce, model, state.scheduler?.running]);

  return {
    ...state,
    openError,
    reload: () => load(pool.get()),
    retryOpen: () => {
      setOpenNonce((value) => value + 1);
      void load(pool.get());
    },
  };
}
