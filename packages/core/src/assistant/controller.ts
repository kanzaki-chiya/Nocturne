import type {
  AssistantApprovalExpired,
  AssistantConfig,
  AssistantOverview,
  AssistantPartSummary,
  AssistantUpdate,
  DurableEvent,
  PermissionRequestedPayload,
  RuntimeEvent,
  ScheduleTaskOverview,
} from "../protocol/index.js";
import { AssistantError, type createAssistantStore } from "./store.js";

interface Handle {
  id: string;
  subscribe(listener: (event: RuntimeEvent) => void): () => void;
  durableEvents(): readonly DurableEvent[];
  close(): Promise<void>;
  isIdle(): boolean;
}

interface Dependencies<T extends Handle> {
  store: ReturnType<typeof createAssistantStore>;
  enabled(): boolean;
  usable(session: T): boolean;
  parts(id: string): Promise<AssistantPartSummary[]>;
  opened(part: AssistantPartSummary): T | undefined;
  open(config: AssistantConfig, part: number, sessionId?: string): Promise<T>;
  apply(session: T, config: AssistantConfig): Promise<void>;
  expired(session: T, payload: AssistantApprovalExpired): Promise<void>;
  memoryCount(id: string): Promise<number>;
  tasks(id: string): Promise<ScheduleTaskOverview[]>;
  pause(task: ScheduleTaskOverview): Promise<void>;
}

export function approvalRecord({
  requestId,
  callId,
  subjects,
}: Pick<
  PermissionRequestedPayload,
  "requestId" | "callId" | "subjects"
>): AssistantApprovalExpired {
  return { requestId, callId, targets: subjects.map((s) => `${s.kind} ${s.target}`) };
}

/** 崩溃留下未结算请求，正常停机在取消之前留下快照。用户中断已结算，不重放。 */
export function expiredApprovals(
  events: readonly DurableEvent[],
  includeSnapshot = true,
): AssistantApprovalExpired[] {
  const requests = new Map<string, AssistantApprovalExpired>();
  const snapshot = new Map<string, AssistantApprovalExpired>();
  for (const event of events) {
    if (event.type === "permission.requested") {
      requests.set(event.payload.requestId, approvalRecord(event.payload));
    } else if (event.type === "assistant.approval_snapshot") {
      snapshot.clear();
      for (const item of event.payload.pending) snapshot.set(item.requestId, item);
    } else if (event.type === "permission.resolved") {
      if (event.payload.requestId && event.payload.source !== "cancelled")
        snapshot.delete(event.payload.requestId);
      if (event.payload.requestId) requests.delete(event.payload.requestId);
      else
        for (const [id, request] of requests)
          if (request.callId === event.payload.callId) requests.delete(id);
    } else if (event.type === "assistant.approval_expired") {
      requests.delete(event.payload.requestId);
      snapshot.delete(event.payload.requestId);
    }
  }
  if (includeSnapshot) for (const [id, item] of snapshot) requests.set(id, item);
  return [...requests.values()];
}

export function createAssistantController<T extends Handle>(deps: Dependencies<T>) {
  let held: T | undefined;
  let current: AssistantPartSummary | undefined;
  let unsubscribe: (() => void) | undefined;
  const waiting = new Set<string>();
  let forwarded = false;
  const listeners = new Set<() => void>();
  function changed() {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        /* 一个连接失败不影响其余订阅 */
      }
    }
  }
  let tail = Promise.resolve();
  function serial<R>(action: () => Promise<R>) {
    const result = tail.then(action);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  async function release() {
    const old = held;
    held = undefined;
    current = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    waiting.clear();
    forwarded = false;
    if (old) await old.close();
  }
  function awaitingApproval(id: string) {
    return current?.assistantId === id && (waiting.size > 0 || forwarded);
  }
  async function activate(config: AssistantConfig, fresh: boolean) {
    const previous = (await deps.parts(config.id)).at(-1);
    const part = fresh ? (previous?.part ?? 0) + 1 : (previous?.part ?? 1);
    // 等待调度锁时客户端可能已打开当前段。接管原句柄，激活失败也不能关闭客户端的订阅。
    const opened = !fresh && previous && deps.enabled() ? deps.opened(previous) : undefined;
    const session =
      opened ?? (await deps.open(config, part, fresh ? undefined : previous?.sessionId));
    const created = session.durableEvents()[0];
    if (!created) {
      if (!opened) await session.close();
      throw new AssistantError("assistant_unavailable", "助理段缺少创建记录");
    }
    const summary = {
      sessionId: session.id,
      assistantId: config.id,
      part,
      createdAt: created.time,
    };
    try {
      await deps.apply(session, config);
      if (deps.enabled()) {
        for (const expired of expiredApprovals(session.durableEvents()))
          await deps.expired(session, expired);
        await release();
        if (opened && !deps.usable(opened))
          throw new AssistantError("assistant_unavailable", "助理段不可用");
        held = session;
        current = summary;
        unsubscribe = session.subscribe((event) => {
          if (event.type === "permission.requested") waiting.add(event.payload.requestId);
          else if (event.type === "permission.resolved" && event.payload.requestId)
            waiting.delete(event.payload.requestId);
          else if (event.type === "turn.completed") waiting.clear();
          else if (event.type === "subagent.permissions")
            forwarded = event.payload.pending.length > 0;
          else return;
          changed();
        });
      }
    } finally {
      if (!opened && held !== session) await session.close();
    }
    changed();
    return summary;
  }
  async function get(id?: string): Promise<AssistantOverview | null> {
    const config = await deps.store.get(id);
    if (!config) return null;
    const [memoryCount, tasks] = await Promise.all([
      deps.memoryCount(config.id),
      deps.tasks(config.id),
    ]);
    return {
      ...config,
      current: current ?? (await deps.parts(config.id)).at(-1),
      awaitingApproval: awaitingApproval(config.id),
      memoryCount,
      tasks,
    };
  }
  // 调度检查和客户端打开共用串行队列。取锁失败时保留原段，不另开一段。
  function ensure(sessionId?: string) {
    return serial(async () => {
      if (!deps.enabled()) return undefined;
      if (held && !deps.usable(held)) {
        await release();
        changed();
      }
      if (held) return held;
      const config = await deps.store.get();
      if (!config) return undefined;
      if (sessionId && (await deps.parts(config.id)).at(-1)?.sessionId !== sessionId)
        return undefined;
      await activate(config, false);
      return held;
    });
  }
  return {
    get,
    ensure,
    changed,
    awaitingApproval,
    session: () => held,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    stop: () =>
      serial(async () => {
        await release();
        changed();
      }),
    save: (input: Omit<AssistantConfig, "id"> | AssistantUpdate) =>
      serial(async () => {
        const id = "id" in input ? input.id : undefined;
        if (held && !held.isIdle()) throw new AssistantError("assistant_busy", "助理正忙");
        const before = await deps.store.get(id);
        const config = await deps.store.change(id, input);
        if (!config) throw new AssistantError("assistant_not_found", "助理不存在");
        try {
          if (held) await deps.apply(held, config);
          else if (!id || deps.enabled()) await activate(config, false);
        } catch (error) {
          await deps.store.change(
            config.id,
            before && { ...before, reasoningEffort: before.reasoningEffort ?? null },
          );
          if (held && before) await deps.apply(held, before);
          throw error;
        }
        changed();
        return config;
      }),
    remove: (id: string) =>
      serial(async () => {
        if (!(await deps.store.get(id)))
          throw new AssistantError("assistant_not_found", "助理不存在");
        for (const task of await deps.tasks(id)) if (task.enabled) await deps.pause(task);
        await deps.store.change(id);
        await release();
        changed();
      }),
    newPart: (id: string) =>
      serial(async () => {
        const config = await deps.store.get(id);
        if (!config) throw new AssistantError("assistant_not_found", "助理不存在");
        if (held && !held.isIdle()) throw new AssistantError("assistant_busy", "助理正忙");
        return activate(config, true);
      }),
    parts: (id: string) => deps.parts(id),
  };
}
