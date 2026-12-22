import {
  deriveMcpSessionStatus,
  effectiveEvents,
  formatReadSessionOutput,
  isReasoningEffort,
  lowerPermissionPreset,
  normalizePermissionPreset,
  presetRank,
  PERMISSION_PRESET_NAMES,
  replaySessionView,
  subjectKindLabel,
  type DurableEvent,
  type PermissionSubject,
  type PermissionReply,
  type QuestionReply,
  type RuntimeEvent,
  type SessionClient,
  type SessionDispatch,
  type SessionDispatchSource,
  type SessionReportDelivery,
  type PreparedInput,
  type ModelRef,
  type ReasoningEffort,
  type PermissionPresetName,
} from "./protocol/index.js";
import type { SessionToolsAccess } from "./tools/types.js";

/** Handles are supplied by index; this module never loads a Session or decides permissions. */
export interface DispatchSessionHandle {
  id: string;
  events(): readonly DurableEvent[];
  preset(): string;
  cwd(): string;
  client(): SessionClient | undefined;
  record(dispatch: SessionDispatch): Promise<void>;
  deliver(prompt: string, source: SessionDispatchSource): Promise<void>;
  report(input: PreparedInput, paused: boolean): void;
  reportsReady?(): void;
  dropReports(keepDispatchIds: ReadonlySet<string>): void;
  pendingDispatches(): { source: SessionDispatchSource; paused: boolean }[];
  interrupt(): void;
  answer(requestId: string, reply: QuestionReply): Promise<void>;
  respond(requestId: string, reply: PermissionReply, childSessionId?: string): Promise<void>;
  close(): Promise<void>;
  isIdle(): boolean;
  onIdle(listener: () => void): () => void;
}

interface DispatchEnvironment {
  read(id: string): Promise<readonly DurableEvent[]>;
  list(cwd?: string, archived?: boolean): Promise<{ id: string; mtimeMs: number }[]>;
  open(id: string): Promise<void>;
  create(input: {
    cwd: string;
    prompt: string;
    title?: string | undefined;
    model: string | ModelRef;
    reasoningEffort?: ReasoningEffort | undefined;
    permissionPreset: string;
    client: SessionClient;
  }): Promise<string>;
  trust(cwd: string): Promise<string>;
  defaults(cwd: string): { model?: ModelRef | undefined; permissionPreset: string };
  models(cwd: string): unknown;
  warning(error: unknown): void;
}

class DispatchError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
const escapeAttribute = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
const presetName = (value: string | undefined): PermissionPresetName => {
  const name = normalizePermissionPreset(value ?? "default");
  return PERMISSION_PRESET_NAMES.find((preset) => preset === name) ?? "default";
};
const sessionClient = (events: readonly DurableEvent[]) =>
  events[0]?.type === "session.created" ? events[0].payload.client : undefined;
const utf8Bytes = (value: string) => Buffer.byteLength(value, "utf8");
function truncateUtf8(value: string, maxBytes: number): string {
  let result = "";
  let used = 0;
  for (const point of value) {
    const bytes = utf8Bytes(point);
    if (used + bytes > maxBytes) break;
    result += point;
    used += bytes;
  }
  return result;
}

export function formatSessionReport(
  targetId: string,
  events: readonly DurableEvent[],
  source: SessionDispatchSource,
  kind: SessionReportDelivery["kind"],
  status: SessionReportDelivery["status"],
  body: string,
  outcome?: SessionReportDelivery["turnOutcome"],
): PreparedInput {
  const title = replaySessionView(events).title ?? targetId;
  const delivery: SessionReportDelivery = {
    dispatchId: source.dispatchId,
    targetSessionId: targetId,
    kind,
    status,
    ...(outcome ? { turnOutcome: outcome } : {}),
  };
  const open = `<session-report session="${escapeAttribute(targetId)}" title="${escapeAttribute(truncateUtf8(title, 2048))}" status="${status}"${outcome ? ` outcome="${outcome}"` : ""}>\n`;
  const close = "\n</session-report>";
  const full = `${open}${body}${close}`;
  if (utf8Bytes(full) <= 64 * 1024)
    return { content: [{ type: "text", text: full }], appended: [], sessionReport: delivery };
  const hint = "\n可用 session_read 读取全文。";
  const room = 64 * 1024 - utf8Bytes(open) - utf8Bytes(close) - utf8Bytes(hint) - utf8Bytes("…");
  const truncated = `${open}${truncateUtf8(body, room)}…${close}${hint}`;
  return { content: [{ type: "text", text: truncated }], appended: [], sessionReport: delivery };
}

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

/**
 * 中途 `permission` 回报正文（ADR-0136 §3）：首行只写操作和目标（界面回报行取首行），
 * `requestId`、子代理的 `childSessionId` 与工具名放在后面的行，供模型代答。
 */
export function formatPermissionReportBody(request: {
  requestId: string;
  childSessionId?: string | undefined;
  toolName?: string | undefined;
  subjects: readonly Pick<PermissionSubject, "kind" | "target">[];
}): string {
  const tool = request.toolName ?? "tool";
  const first =
    request.subjects.length > 0
      ? request.subjects.map((s) => `${subjectKindLabel(s.kind)} ${oneLine(s.target)}`).join("、")
      : tool;
  return [
    first,
    `工具：${tool}`,
    `requestId: ${request.requestId}`,
    ...(request.childSessionId !== undefined ? [`childSessionId: ${request.childSessionId}`] : []),
  ].join("\n");
}

/** 中途 `question` 回报正文：首行是题目，其余题目随后，`requestId` 放最后一行。 */
export function formatQuestionReportBody(request: {
  requestId: string;
  questions: readonly { question: string }[];
}): string {
  return [
    ...request.questions.map((q) => oneLine(q.question)),
    `requestId: ${request.requestId}`,
  ].join("\n");
}

export function formatSessionFinal(events: readonly DurableEvent[], turnId: string): string {
  if (events.some((event) => event.type === "external.turn_completed" && event.turnId === turnId)) {
    return (
      replaySessionView(events)
        .entries.flatMap((entry) =>
          entry.kind === "assistant" && entry.turnId === turnId && entry.text !== ""
            ? [entry.text]
            : [],
        )
        .join("\n\n") || "（本轮没有助手回复）"
    );
  }
  const messages = events.filter((e) => e.type === "message.assistant" && e.turnId === turnId);
  const last = messages.at(-1);
  const final =
    last?.type === "message.assistant"
      ? last.payload.content
          .filter((c) => c.type === "text")
          .map((c) => c.text)
          .join("\n")
      : "（本轮没有助手回复）";
  const process = messages
    .slice(0, -1)
    .flatMap((e) =>
      e.type === "message.assistant"
        ? e.payload.content.filter((c) => c.type === "text").map((c) => c.text)
        : [],
    )
    .join("\n\n");
  return process
    ? `${Array.from(process).slice(0, 300).join("")}${Array.from(process).length > 300 ? "…" : ""}\n\n${final}`
    : final;
}

export function createSessionDispatchManager(env: DispatchEnvironment) {
  const handles = new Map<string, DispatchSessionHandle>();
  const owned = new Set<string>();
  const deferredClose = new Set<string>();
  const refs = new Map<string, Set<string>>();
  const active = new Map<string, Map<string, SessionDispatchSource[]>>();
  const chains = new Map<string, Promise<void>>();
  const delivered = new Set<string>();
  const opening = new Map<string, Promise<void>>();
  let shuttingDown = false;

  const view = (h: DispatchSessionHandle) => replaySessionView(h.events());
  function startPreset(
    h: DispatchSessionHandle,
    cwd: string,
    requested?: string,
  ): PermissionPresetName {
    const current = presetName(h.preset());
    if (
      requested !== undefined &&
      (!PERMISSION_PRESET_NAMES.some((p) => p === requested) ||
        presetRank(presetName(requested)) > presetRank(current))
    )
      throw new DispatchError("invalid_input", "新会话权限预设不能高于发起方");
    return requested === undefined
      ? lowerPermissionPreset(current, presetName(env.defaults(cwd).permissionPreset))
      : presetName(requested);
  }
  function enqueue(id: string, work: () => void | Promise<void>): void {
    const next = (chains.get(id) ?? Promise.resolve()).then(work).catch((error: unknown) => {
      env.warning(error);
    });
    chains.set(id, next);
    void next.finally(() => {
      if (chains.get(id) === next) chains.delete(id);
    });
  }
  const refKey = (source: SessionDispatchSource) => `${source.fromSessionId}:${source.dispatchId}`;
  function retain(id: string, source: SessionDispatchSource): void {
    const set = refs.get(id) ?? new Set<string>();
    set.add(refKey(source));
    refs.set(id, set);
  }
  function release(id: string, source: SessionDispatchSource): void {
    refs.get(id)?.delete(refKey(source));
    maybeClose(id);
  }
  function maybeClose(id: string): void {
    const h = handles.get(id);
    if (
      !h ||
      (refs.get(id)?.size ?? 0) > 0 ||
      view(h).dispatches.length > 0 ||
      (!owned.has(id) && !deferredClose.has(id)) ||
      !h.isIdle()
    )
      return;
    owned.delete(id);
    deferredClose.delete(id);
    void h.close().catch((error: unknown) => {
      env.warning(error);
    });
  }
  async function read(id: string, from?: string): Promise<readonly DurableEvent[]> {
    if (id === from) throw new DispatchError("invalid_input", "不能以当前会话为目标");
    const events = handles.get(id)?.events() ?? (await env.read(id));
    const first = events[0];
    if (first?.type !== "session.created")
      throw new DispatchError("invalid_input", "目标会话不存在");
    if (first.payload.parent)
      throw new DispatchError(
        "invalid_input",
        `目标是子会话，请使用父会话 ${first.payload.parent.sessionId}`,
      );
    return events;
  }
  async function target(id: string, from: string): Promise<DispatchSessionHandle> {
    await read(id, from);
    if (!handles.has(id)) {
      let pending = opening.get(id);
      if (!pending) {
        pending = Promise.resolve()
          .then(() => env.open(id))
          .then(() => {
            owned.add(id);
          })
          .catch((error: unknown) => {
            if (
              typeof error === "object" &&
              error !== null &&
              "code" in error &&
              error.code === "session_locked"
            )
              throw new DispatchError(
                "session_locked",
                "目标会话被另一个进程持有，请先在那个进程关闭它",
              );
            throw error;
          })
          .finally(() => opening.delete(id));
        opening.set(id, pending);
      }
      await pending;
    }
    const h = handles.get(id);
    if (!h)
      throw new DispatchError("session_locked", "目标会话被另一个进程持有，请先在那个进程关闭它");
    return h;
  }
  function deliver(
    id: string,
    events: readonly DurableEvent[],
    source: SessionDispatchSource,
    kind: SessionReportDelivery["kind"],
    status: SessionReportDelivery["status"],
    body: string,
    outcome?: SessionReportDelivery["turnOutcome"],
    paused = false,
    requestKey = "",
  ): void {
    const key = `${refKey(source)}:${kind}:${requestKey}`;
    if (delivered.has(key)) return;
    const h = handles.get(source.fromSessionId);
    if (
      h &&
      view(h).dispatches.some((d) => d.dispatchId === source.dispatchId && d.targetSessionId === id)
    ) {
      h.report(formatSessionReport(id, events, source, kind, status, body, outcome), paused);
      delivered.add(key);
    }
    if (kind === "final") release(id, source);
  }
  function event(id: string, ev: RuntimeEvent): void {
    const h = handles.get(id);
    if (!h) return;
    if (
      ev.type === "message.user" &&
      ev.payload.dispatch &&
      ev.turnId &&
      !delivered.has(`${refKey(ev.payload.dispatch)}:final:`)
    ) {
      const turns = active.get(id) ?? new Map<string, SessionDispatchSource[]>();
      const sources = turns.get(ev.turnId) ?? [];
      sources.push(ev.payload.dispatch);
      turns.set(ev.turnId, sources);
      active.set(id, turns);
    }
    if (ev.type === "input.pending") {
      const pending = h.pendingDispatches().filter((item) => item.paused);
      enqueue(id, () => {
        for (const item of pending)
          deliver(
            id,
            h.events(),
            item.source,
            "final",
            "paused",
            "派发尚未消费，目标待发队列已暂停。",
            "aborted",
          );
      });
    }
    if (ev.type === "session.rewound") {
      const keep = new Set(view(h).dispatches.map((d) => d.dispatchId));
      // 回退可能保留派发而移除其已送达的回报。按有效日志重新补报，
      // 不能沿用进程内的去重标记或回退前尚未落盘的输入。
      h.dropReports(new Set());
      for (const key of delivered) if (key.startsWith(`${id}:`)) delivered.delete(key);
      for (const [targetId, keys] of refs)
        for (const key of keys)
          if (key.startsWith(`${id}:`) && !keep.has(key.slice(id.length + 1))) {
            keys.delete(key);
            maybeClose(targetId);
          }
      enqueue(id, () => recover(h));
      const valid = new Set(
        effectiveEvents(h.events()).flatMap((item) =>
          item.type === "message.user" && item.payload.dispatch
            ? [refKey(item.payload.dispatch)]
            : [],
        ),
      );
      for (const [turnId, sources] of active.get(id) ?? []) {
        const removed = sources.filter((source) => !valid.has(refKey(source)));
        active.get(id)?.set(
          turnId,
          sources.filter((source) => valid.has(refKey(source))),
        );
        enqueue(id, () => {
          for (const source of removed)
            deliver(
              id,
              h.events(),
              source,
              "final",
              "paused",
              "目标已回退，派发轮次不再有效。",
              "aborted",
            );
        });
      }
    }
    if ((ev.type === "turn.completed" || ev.type === "external.turn_completed") && ev.turnId) {
      const turnId = ev.turnId;
      const reason =
        ev.type === "turn.completed"
          ? ev.payload.reason
          : ev.payload.stopReason === "cancelled"
            ? "aborted"
            : ev.payload.error
              ? "error"
              : "done";
      const sources = active.get(id)?.get(turnId) ?? [];
      active.get(id)?.delete(turnId);
      const events = [...h.events()];
      enqueue(id, () => {
        for (const source of sources)
          deliver(
            id,
            events,
            source,
            "final",
            reason === "error" ? "error" : reason === "done" ? "idle" : "paused",
            formatSessionFinal(events, turnId),
            reason,
          );
      });
    }
    if (
      ev.type === "permission.requested" ||
      ev.type === "question.requested" ||
      ev.type === "subagent.permissions"
    ) {
      const sources = [...(active.get(id)?.values() ?? [])].flat();
      const events = [...h.events()];
      const requests =
        ev.type === "subagent.permissions"
          ? ev.payload.pending
          : ev.type === "permission.requested"
            ? [ev.payload]
            : [];
      for (const permission of requests)
        enqueue(id, () => {
          const toolName =
            "toolName" in permission ? permission.toolName : view(h).pendingPermission?.toolName;
          const body = formatPermissionReportBody({
            requestId: permission.requestId,
            childSessionId:
              "childSessionId" in permission && typeof permission.childSessionId === "string"
                ? permission.childSessionId
                : undefined,
            toolName: typeof toolName === "string" ? toolName : undefined,
            subjects: permission.subjects,
          });
          for (const source of sources)
            deliver(
              id,
              events,
              source,
              "permission",
              "waiting_for_permission",
              body,
              undefined,
              false,
              permission.requestId,
            );
        });
      if (ev.type === "question.requested")
        enqueue(id, () => {
          for (const source of sources)
            deliver(
              id,
              events,
              source,
              "question",
              "waiting_for_answer",
              formatQuestionReportBody(ev.payload),
              undefined,
              false,
              ev.payload.requestId,
            );
        });
    }
  }
  async function recoverBatch(h: DispatchSessionHandle) {
    try {
      await recover(h);
    } finally {
      h.reportsReady?.();
    }
  }
  async function recover(h: DispatchSessionHandle): Promise<void> {
    for (const dispatch of view(h).dispatches) {
      const source = { fromSessionId: h.id, dispatchId: dispatch.dispatchId };
      let events: readonly DurableEvent[];
      try {
        events = await read(dispatch.targetSessionId);
      } catch {
        deliver(
          dispatch.targetSessionId,
          [],
          source,
          "final",
          "error",
          "目标会话不存在或无法读取",
          undefined,
          true,
        );
        continue;
      }
      // read 期间目标可能完成并已排入回报，或者来源发生回退/关闭。
      // 必须同时检查未落盘回报的去重键和最新有效日志。
      if (
        handles.get(h.id) !== h ||
        delivered.has(`${refKey(source)}:final:`) ||
        !view(h).dispatches.some((item) => item.dispatchId === dispatch.dispatchId)
      )
        continue;
      const live = handles.get(dispatch.targetSessionId);
      if (live) events = live.events();
      events = effectiveEvents(events);
      const input = events.find(
        (e) =>
          e.type === "message.user" &&
          e.payload.dispatch?.dispatchId === dispatch.dispatchId &&
          e.payload.dispatch.fromSessionId === h.id,
      );
      const end = input
        ? events.find(
            (e) =>
              (e.type === "turn.completed" || e.type === "external.turn_completed") &&
              e.turnId === input.turnId &&
              e.seq > input.seq,
          )
        : undefined;
      if (end?.type === "turn.completed" || end?.type === "external.turn_completed") {
        const outcome =
          end.payload.recovered && end.payload.error?.code === "process_exited"
            ? "aborted"
            : end.type === "turn.completed"
              ? end.payload.reason
              : end.payload.stopReason === "cancelled"
                ? "aborted"
                : end.payload.error
                  ? "error"
                  : "done";
        deliver(
          dispatch.targetSessionId,
          events,
          source,
          "final",
          outcome === "error" ? "error" : outcome === "done" ? "idle" : "paused",
          formatSessionFinal(events, end.turnId ?? ""),
          outcome,
          true,
        );
      } else if (
        !live ||
        live
          .pendingDispatches()
          .some((item) => refKey(item.source) === refKey(source) && item.paused) ||
        (!input &&
          !live
            .pendingDispatches()
            .some((item) => refKey(item.source) === refKey(source) && !item.paused)) ||
        (input &&
          live.isIdle() &&
          !live.pendingDispatches().some((item) => refKey(item.source) === refKey(source)))
      )
        deliver(
          dispatch.targetSessionId,
          events,
          source,
          "final",
          "paused",
          input
            ? formatSessionFinal(events, input.turnId ?? "")
            : "派发输入在进程重启前未被消费或已暂停",
          "aborted",
          true,
        );
      else {
        retain(dispatch.targetSessionId, source);
        if (input?.turnId) {
          const turns =
            active.get(dispatch.targetSessionId) ?? new Map<string, SessionDispatchSource[]>();
          const sources = turns.get(input.turnId) ?? [];
          if (!sources.some((item) => refKey(item) === refKey(source))) sources.push(source);
          turns.set(input.turnId, sources);
          active.set(dispatch.targetSessionId, turns);
        }
      }
    }
  }
  function access(h: DispatchSessionHandle): SessionToolsAccess {
    return {
      async list(input) {
        const list = await env.list(input.cwd, input.archived);
        const output = [];
        for (const item of list.slice(0, input.limit ?? 20)) {
          const events = await read(item.id);
          const v = replaySessionView(events);
          output.push({
            sessionId: item.id,
            title: v.title,
            cwd: v.meta?.cwd,
            model: v.config.model,
            permissionPreset: v.config.permissionPreset,
            status: deriveMcpSessionStatus(v),
            lastActivity: item.mtimeMs,
            client: sessionClient(events),
          });
        }
        return output;
      },
      async read(input) {
        return formatReadSessionOutput(replaySessionView(await read(input.sessionId, h.id)), {
          sessionId: input.sessionId,
          turns: input.turns,
        });
      },
      models() {
        return Promise.resolve(env.models(h.cwd()));
      },
      async resolve(input) {
        if (input.action === "start") {
          const cwd = await env.trust(input.target);
          return {
            sessionId: "",
            cwd,
            title: input.title ?? "新会话",
            permissionPreset: startPreset(h, cwd, input.permissionPreset),
            elevated: false,
            ownDispatch: false,
          };
        }
        const events = await read(input.target, h.id);
        const v = replaySessionView(events);
        const preset = presetName(v.config.permissionPreset);
        const client = sessionClient(events);
        return {
          sessionId: input.target,
          cwd: v.meta?.cwd ?? "",
          title: v.title ?? input.target,
          permissionPreset: preset,
          elevated: presetRank(preset) > presetRank(presetName(h.preset())),
          ownDispatch: client?.kind === "session" && client.sessionId === h.id,
          client,
        };
      },
      async start(input) {
        const cwd = await env.trust(input.cwd);
        const defaults = env.defaults(cwd);
        const permissionPreset = startPreset(h, cwd, input.permissionPreset);
        if (input.reasoningEffort !== undefined && !isReasoningEffort(input.reasoningEffort))
          throw new DispatchError("invalid_input", "无效的 reasoningEffort");
        const model = input.model ?? defaults.model;
        if (!model) throw new DispatchError("invalid_input", "工作区没有默认模型，请指定 model");
        const id = await env.create({
          ...input,
          cwd,
          model,
          reasoningEffort: input.reasoningEffort,
          permissionPreset,
          client: { kind: "session", sessionId: h.id },
        });
        owned.add(id);
        return await dispatch(id, input.prompt, input.dispatchId, "start");
      },
      async send(input) {
        return await dispatch(input.sessionId, input.prompt, input.dispatchId, "send");
      },
      async interrupt(input) {
        const t = await target(input.sessionId, h.id);
        t.interrupt();
        maybeClose(t.id);
        return { sessionId: t.id, interrupted: true };
      },
      async answer(input) {
        const t = await target(input.sessionId, h.id);
        try {
          await t.answer(input.requestId, { answers: input.answers });
          return { sessionId: t.id, answered: true };
        } finally {
          maybeClose(t.id);
        }
      },
      async respondPermission(input) {
        const t = await target(input.sessionId, h.id);
        try {
          await t.respond(input.requestId, input.reply, input.childSessionId);
          return { sessionId: t.id, responded: true };
        } finally {
          maybeClose(t.id);
        }
      },
    };
    async function dispatch(
      id: string,
      prompt: string,
      dispatchId: string,
      action: "start" | "send",
    ) {
      const t = await target(id, h.id);
      const source = { fromSessionId: h.id, dispatchId };
      await h.record({ dispatchId, targetSessionId: id, action });
      retain(id, source);
      try {
        await t.deliver(prompt, source);
      } catch (error) {
        deliver(
          id,
          t.events(),
          source,
          "final",
          "error",
          error instanceof Error ? error.message : String(error),
        );
        throw error;
      }
      return { sessionId: id, dispatchId, queued: true };
    }
  }
  return {
    access,
    async checkManageTarget(id: string, from: string) {
      const first = (await read(id, from))[0];
      if (first?.type === "session.created" && first.payload.assistant)
        throw new DispatchError("invalid_input", "不能整理助理会话");
    },
    recoverAssistant(id: string) {
      const h = handles.get(id);
      if (h) enqueue(id, () => recoverBatch(h));
    },
    event,
    cancelPending(id: string, source: SessionDispatchSource) {
      const events = handles.get(id)?.events() ?? [];
      enqueue(id, () => {
        deliver(id, events, source, "final", "paused", "派发输入在消费前被用户撤回。", "aborted");
      });
    },
    attach(h: DispatchSessionHandle, recovering: boolean): () => void {
      handles.set(h.id, h);
      const off = h.onIdle(() => {
        maybeClose(h.id);
      });
      if (recovering) enqueue(h.id, () => recoverBatch(h));
      return () => {
        off();
        if (handles.get(h.id) === h) handles.delete(h.id);
        for (const key of delivered) if (key.startsWith(`${h.id}:`)) delivered.delete(key);
      };
    },
    handle(id: string) {
      return handles.get(id);
    },
    claim(id: string): boolean {
      if (opening.has(id) || (!owned.has(id) && !deferredClose.has(id))) return false;
      owned.delete(id);
      deferredClose.delete(id);
      return true;
    },
    deferClose(id: string): boolean {
      if (!shuttingDown && (refs.get(id)?.size ?? 0) > 0) {
        deferredClose.add(id);
        return true;
      }
      return false;
    },
    async shutdown() {
      shuttingDown = true;
      for (const id of new Set([...owned, ...deferredClose])) await handles.get(id)?.close();
      await Promise.all(chains.values());
    },
  };
}
