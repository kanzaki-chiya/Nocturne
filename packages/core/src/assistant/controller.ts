import type {
  AssistantApprovalExpired,
  AssistantAvatarImage,
  AssistantConfig,
  AssistantCreate,
  AssistantOverview,
  AssistantPartSummary,
  AssistantUpdate,
  DurableEvent,
  PermissionRequestedPayload,
  RuntimeEvent,
  ScheduleTaskOverview,
} from "../protocol/index.js";
import { AssistantError, type createAssistantStore, type StoredAssistant } from "./store.js";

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
  /** `promptOnly`：会话正忙，仅更新即时权限与下一轮的系统提示 */
  apply(session: T, config: AssistantConfig, promptOnly?: boolean): Promise<void>;
  /** 省略模型时的默认；没有可用模型时抛错 */
  defaultModel(): string;
  /** 新建后请助理先开口，不等它说完 */
  greet(session: T): void;
  recoverReports?(session: T): void;
  /** 全部段派发过的会话，以及用户是否发过消息 */
  activity(
    parts: readonly AssistantPartSummary[],
    held: T | undefined,
  ): Promise<Pick<AssistantOverview, "dispatched" | "started">>;
  expired(session: T, payload: AssistantApprovalExpired): Promise<void>;
  memoryCount(id: string): Promise<number>;
  tasks(id: string): Promise<ScheduleTaskOverview[]>;
  pause(task: ScheduleTaskOverview): Promise<void>;
  /** 聊天软件连接跟着当前段走 */
  chat?:
    | {
        attach(session: T, assistantId: string): void;
        /** 停止收发。正在进行的发送有几秒时间完成。 */
        detach(): Promise<unknown>;
        removed(assistantId: string): Promise<unknown>;
      }
    | undefined;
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

/** 去掉存储层的记账字段 */
function publicConfig(stored: StoredAssistant): AssistantConfig {
  const config = { ...stored };
  delete config.openingPending;
  return config;
}

export function createAssistantController<T extends Handle>(deps: Dependencies<T>) {
  let held: T | undefined;
  let current: AssistantPartSummary | undefined;
  let unsubscribe: (() => void) | undefined;
  const waiting = new Set<string>();
  let asking: string | undefined;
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
  function hold(session?: T, summary?: AssistantPartSummary) {
    const old = held;
    unsubscribe?.();
    unsubscribe = undefined;
    waiting.clear();
    asking = undefined;
    forwarded = false;
    held = session;
    current = summary;
    if (session) {
      unsubscribe = session.subscribe((event) => {
        if (event.type === "permission.requested") waiting.add(event.payload.requestId);
        else if (event.type === "permission.resolved" && event.payload.requestId)
          waiting.delete(event.payload.requestId);
        else if (event.type === "question.requested") asking = event.payload.callId;
        else if (event.type === "tool.completed" && event.payload.callId === asking)
          asking = undefined;
        else if (event.type === "turn.completed") {
          waiting.clear();
          asking = undefined;
        } else if (event.type === "subagent.permissions")
          forwarded = event.payload.pending.length > 0;
        else if (event.type !== "session.dispatched") return;
        changed();
      });
    }
    return old;
  }
  async function release() {
    const old = hold();
    await deps.chat?.detach();
    await old?.close();
  }
  function awaitingApproval(id: string) {
    return current?.assistantId === id && (waiting.size > 0 || forwarded);
  }
  async function openPart(config: AssistantConfig) {
    const previous = (await deps.parts(config.id)).at(-1);
    const part = previous?.part ?? 1;
    // 等待调度锁时客户端可能已打开当前段。接管原句柄，激活失败也不能关闭客户端的订阅。
    const opened = previous && deps.enabled() ? deps.opened(previous) : undefined;
    const session = opened ?? (await deps.open(config, part, previous?.sessionId));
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
    return { session, opened, summary };
  }
  async function activate(config: StoredAssistant) {
    const { session, opened, summary } = await openPart(config);
    try {
      await deps.apply(session, config);
      if (deps.enabled()) {
        for (const expired of expiredApprovals(session.durableEvents()))
          await deps.expired(session, expired);
        if (opened && !deps.usable(opened)) {
          await release();
          throw new AssistantError("assistant_unavailable", "助理段不可用");
        }
        const greet = config.openingPending && (await deps.store.claimOpening(config.id));
        const old = hold(session, summary);
        await old?.close();
        if (greet) deps.greet(session);
        else deps.recoverReports?.(session);
        deps.chat?.attach(session, config.id);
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
    const [memoryCount, tasks, parts] = await Promise.all([
      deps.memoryCount(config.id),
      deps.tasks(config.id),
      deps.parts(config.id),
    ]);
    return {
      ...publicConfig(config),
      current: current ?? parts.at(-1),
      awaitingApproval: awaitingApproval(config.id),
      awaitingAnswer: current?.assistantId === config.id && asking !== undefined,
      ...(await deps.activity(parts, held)),
      memoryCount,
      tasks,
    };
  }
  // 调度检查和客户端打开共用串行队列。取锁失败时保留原段，不另开一段。
  async function ensure(sessionId?: string) {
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
      await activate(config);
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
    create: (input: AssistantCreate) =>
      serial(async () => {
        // 已有助理时先报已存在，不因缺少默认模型报错
        if (await deps.store.get()) throw new AssistantError("assistant_exists", "助理已存在");
        const config = await deps.store.create({
          name: input.name ?? "助理",
          model: input.model ?? deps.defaultModel(),
          reasoningEffort: input.reasoningEffort,
          permissionPreset: input.permissionPreset ?? "default",
          workspaces: input.workspaces ?? [],
          instructions: input.instructions ?? "",
        });
        try {
          await activate(config);
        } catch (error) {
          await deps.store.restore(config.id, undefined);
          throw error;
        }
        return publicConfig(config);
      }),
    save: (input: AssistantUpdate) =>
      serial(async () => {
        const before = await deps.store.get(input.id);
        if (!before) throw new AssistantError("assistant_not_found", "助理不存在");
        const busy = held !== undefined && !held.isIdle();
        // 只有这三项要改会话本身，其余更新不需要等待当前轮结束
        if (
          busy &&
          ((input.model !== undefined && input.model !== before.model) ||
            (input.permissionPreset !== undefined &&
              input.permissionPreset !== before.permissionPreset) ||
            (input.reasoningEffort !== undefined &&
              (input.reasoningEffort ?? undefined) !== before.reasoningEffort))
        )
          throw new AssistantError("assistant_busy", "助理正忙");
        const next = await deps.store.update(input);
        try {
          if (held) await deps.apply(held, next, busy);
          else if (deps.enabled()) await activate(next);
        } catch (error) {
          await deps.store.restore(next.id, before);
          if (held) await deps.apply(held, before, busy);
          throw error;
        }
        changed();
        return publicConfig(next);
      }),
    setImage: (id: string, data: string) =>
      serial(async () => {
        const config = await deps.store.setImage(id, data);
        if (held) await deps.apply(held, config, true);
        changed();
        return publicConfig(config);
      }),
    readImage: (id: string): Promise<AssistantAvatarImage | null> => deps.store.readImage(id),
    remove: (id: string) =>
      serial(async () => {
        if (!(await deps.store.get(id)))
          throw new AssistantError("assistant_not_found", "助理不存在");
        for (const task of await deps.tasks(id)) if (task.enabled) await deps.pause(task);
        await deps.store.remove(id);
        await release();
        await deps.chat?.removed(id);
        changed();
      }),
    parts: (id: string) => deps.parts(id),
  };
}
