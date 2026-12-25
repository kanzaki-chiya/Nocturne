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
  type SessionWatch,
  type SubagentPendingPermission,
  type TurnEndReason,
  type PreparedInput,
  type ModelRef,
  type ReasoningEffort,
  type PermissionPresetName,
} from "./protocol/index.js";
import type { SessionModelChange, SessionToolsAccess } from "./tools/types.js";

/** 会话现在有没有停下来（ADR-0147 修订 2026-12-25「盯会话」） */
export interface SessionActivity {
  /** 有轮次在进行，或有会自动接着发出的内容；用户暂停着的消息不算 */
  active: boolean;
  /** 还在跑的后台命令与子代理，一项一行 */
  background: string[];
}

/** 换模型停下当前一轮时，由派发管理器接手本来源的派发 */
export interface ModelSwitchHooks {
  /** 即将停下当前一轮 */
  stopping(): void;
  /** 已经换好，返回接着做的那条消息所属的派发 */
  resume(): Promise<SessionDispatchSource>;
}

export interface ModelSwitchResult {
  changed: boolean;
  from: SessionModelChange;
  to: SessionModelChange;
  /** 停下了进行中的一轮，并在原会话接着做 */
  resumed: boolean;
}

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
  watch(type: "session.watched" | "session.unwatched", watch: SessionWatch): Promise<void>;
  activity(): SessionActivity;
  /** 只在内存里的等待：转发来的子代理确认与提问 */
  waiting(): {
    permissions: readonly SubagentPendingPermission[];
    questions: readonly { requestId: string; questions: readonly { question: string }[] }[];
  };
  switchModel(input: SessionModelChange, hooks: ModelSwitchHooks): Promise<ModelSwitchResult>;
}

interface DispatchEnvironment {
  read(id: string): Promise<readonly DurableEvent[]>;
  list(cwd?: string, archived?: boolean): Promise<{ id: string; mtimeMs: number }[]>;
  open(id: string): Promise<void>;
  /** 会话正由另一个进程打开 */
  locked(id: string): Promise<boolean>;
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

type EndedTurn = DurableEvent<"turn.completed" | "external.turn_completed">;

function endOutcome(end: EndedTurn): TurnEndReason {
  if (end.type === "turn.completed") return end.payload.reason;
  if (end.payload.stopReason === "cancelled") return "aborted";
  return end.payload.error ? "error" : "done";
}
const endStatus = (outcome: TurnEndReason): SessionReportDelivery["status"] =>
  outcome === "error" ? "error" : outcome === "done" ? "idle" : "paused";

/** 最近一个已经结束的轮次 */
const lastEnded = (events: readonly DurableEvent[]): EndedTurn | undefined =>
  events.findLast(
    (e): e is EndedTurn => e.type === "turn.completed" || e.type === "external.turn_completed",
  );
/** 这一轮是不是由这个来源派发的 */
const dispatchedFrom = (
  events: readonly DurableEvent[],
  turnId: string | undefined,
  from: string,
) =>
  events.some(
    (e) =>
      e.type === "message.user" &&
      e.turnId === turnId &&
      e.payload.dispatch?.fromSessionId === from,
  );
/**
 * 和这个派发一起做的全部派发，含它自己。换模型后接着做的一轮只写其中一个派发，
 * 同一个派发出现在两轮里，就说明前一轮带着的派发都转到了后一轮。
 */
function dispatchedTogether(
  events: readonly DurableEvent[],
  source: SessionDispatchSource,
): SessionDispatchSource[] {
  const inputs = effectiveEvents(events).flatMap((e) =>
    e.type === "message.user" && e.payload.dispatch?.fromSessionId === source.fromSessionId
      ? [{ turnId: e.turnId, dispatch: e.payload.dispatch }]
      : [],
  );
  const found = new Map([[source.dispatchId, source]]);
  for (let size = 0; size !== found.size;) {
    size = found.size;
    const turns = new Set(
      inputs.filter((i) => found.has(i.dispatch.dispatchId)).map((i) => i.turnId),
    );
    for (const { turnId, dispatch } of inputs)
      if (turns.has(turnId)) found.set(dispatch.dispatchId, dispatch);
  }
  return [...found.values()];
}
const withBackground = (body: string, background: readonly string[]) =>
  background.length > 0
    ? `${body}\n\n仍在运行的后台任务：\n${background.map((item) => `- ${oneLine(item)}`).join("\n")}`
    : body;

interface Watch {
  source: SessionDispatchSource;
  /** 登记时有轮次或待发消息，停下来就回报；否则等下一轮结束或后台任务全部结束 */
  active: boolean;
  /** 登记时最近一个已经结束的轮次 */
  before: string | undefined;
}

export function createSessionDispatchManager(env: DispatchEnvironment) {
  const handles = new Map<string, DispatchSessionHandle>();
  const owned = new Set<string>();
  const deferredClose = new Set<string>();
  const refs = new Map<string, Set<string>>();
  const active = new Map<string, Map<string, SessionDispatchSource[]>>();
  /** 目标会话 → 正盯着它的登记 */
  const watches = new Map<string, Map<string, Watch>>();
  /** 正在换模型的目标：发起方对被停下那一轮的派发先留着，转给接着做的一轮 */
  const switching = new Map<
    string,
    { fromSessionId: string; held: { source: SessionDispatchSource; report: () => void }[] }
  >();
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
  function permissionBody(
    h: DispatchSessionHandle,
    permission: { requestId: string; subjects: readonly PermissionSubject[] },
  ): string {
    const toolName =
      "toolName" in permission ? permission.toolName : view(h).pendingPermission?.toolName;
    return formatPermissionReportBody({
      requestId: permission.requestId,
      childSessionId:
        "childSessionId" in permission && typeof permission.childSessionId === "string"
          ? permission.childSessionId
          : undefined,
      toolName: typeof toolName === "string" ? toolName : undefined,
      subjects: permission.subjects,
    });
  }
  function watching(id: string, from: string): Watch | undefined {
    return [...(watches.get(id)?.values() ?? [])].find(
      (item) => item.source.fromSessionId === from,
    );
  }
  function startWatch(id: string, item: Watch): void {
    const items = watches.get(id) ?? new Map<string, Watch>();
    items.set(refKey(item.source), item);
    watches.set(id, items);
  }
  /** 结果已经由派发回报过：只结清登记，不再报一次 */
  async function settleWatch(id: string, source: SessionDispatchSource): Promise<void> {
    try {
      await handles
        .get(source.fromSessionId)
        ?.watch("session.unwatched", { dispatchId: source.dispatchId, targetSessionId: id });
    } finally {
      release(id, source);
    }
  }
  /** 目标可能刚刚停下来。同步取状态，回报排在同一轮的派发回报之后。 */
  function check(id: string): void {
    const h = handles.get(id);
    const items = watches.get(id);
    if (!h || !items?.size) return;
    const { active: busy, background } = h.activity();
    if (busy) return;
    const events = effectiveEvents(h.events());
    const end = lastEnded(events);
    for (const [key, item] of items) {
      const fresh = end?.turnId !== item.before;
      if (background.length > 0 && !item.active && !fresh) continue;
      items.delete(key);
      const { source } = item;
      if (fresh && dispatchedFrom(events, end?.turnId, source.fromSessionId)) {
        enqueue(id, () => settleWatch(id, source));
        continue;
      }
      const outcome = end && endOutcome(end);
      enqueue(id, () => {
        deliver(
          id,
          events,
          source,
          "final",
          outcome ? endStatus(outcome) : "idle",
          withBackground(formatSessionFinal(events, end?.turnId ?? ""), background),
          outcome,
        );
      });
    }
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
      for (const source of dispatchedTogether(h.events(), ev.payload.dispatch))
        if (!sources.some((item) => refKey(item) === refKey(source))) sources.push(source);
      turns.set(ev.turnId, sources);
      active.set(id, turns);
    }
    if (ev.type === "input.pending") {
      const pending = h
        .pendingDispatches()
        .filter((item) => item.paused)
        .flatMap((item) => dispatchedTogether(h.events(), item.source));
      enqueue(id, () => {
        for (const source of pending)
          deliver(
            id,
            h.events(),
            source,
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
      const reason = endOutcome(ev);
      const sources = active.get(id)?.get(turnId) ?? [];
      active.get(id)?.delete(turnId);
      const events = [...h.events()];
      const { background } = h.activity();
      const report = (source: SessionDispatchSource) => {
        // 同时盯着它的来源只收这一份结果，后台任务一并写上
        const watched = watching(id, source.fromSessionId) !== undefined;
        const body = formatSessionFinal(events, turnId);
        enqueue(id, () => {
          deliver(
            id,
            events,
            source,
            "final",
            endStatus(reason),
            watched ? withBackground(body, background) : body,
            reason,
          );
        });
      };
      const transfer = reason === "aborted" ? switching.get(id) : undefined;
      for (const source of sources)
        if (transfer?.fromSessionId === source.fromSessionId)
          transfer.held.push({
            source,
            report: () => {
              report(source);
            },
          });
        else report(source);
    }
    if (
      ev.type === "permission.requested" ||
      ev.type === "question.requested" ||
      ev.type === "subagent.permissions"
    ) {
      const sources = [...(active.get(id)?.values() ?? [])].flat();
      for (const { source } of watches.get(id)?.values() ?? [])
        if (!sources.some((item) => item.fromSessionId === source.fromSessionId))
          sources.push(source);
      const events = [...h.events()];
      const requests =
        ev.type === "subagent.permissions"
          ? ev.payload.pending
          : ev.type === "permission.requested"
            ? [ev.payload]
            : [];
      for (const permission of requests)
        enqueue(id, () => {
          const body = permissionBody(h, permission);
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
      if (dispatch.action === "watch") {
        recoverWatch(h, source, dispatch.targetSessionId, events, live);
        continue;
      }
      // 换模型后接着做的消息沿用原来的派发，以最后一条为准
      const together = new Set(dispatchedTogether(events, source).map(refKey));
      const input = events.findLast(
        (e) =>
          e.type === "message.user" &&
          e.payload.dispatch !== undefined &&
          together.has(refKey(e.payload.dispatch)),
      );
      const waiting = live?.pendingDispatches().filter((i) => together.has(refKey(i.source))) ?? [];
      const end = input
        ? events.find(
            (e) =>
              (e.type === "turn.completed" || e.type === "external.turn_completed") &&
              e.turnId === input.turnId &&
              e.seq > input.seq,
          )
        : undefined;
      if (
        waiting.length === 0 &&
        (end?.type === "turn.completed" || end?.type === "external.turn_completed")
      ) {
        const outcome =
          end.payload.recovered && end.payload.error?.code === "process_exited"
            ? "aborted"
            : endOutcome(end);
        deliver(
          dispatch.targetSessionId,
          events,
          source,
          "final",
          endStatus(outcome),
          formatSessionFinal(events, end.turnId ?? ""),
          outcome,
          true,
        );
      } else if (
        !live ||
        waiting.some((item) => item.paused) ||
        (waiting.length === 0 && (!input || live.isIdle()))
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
        if (input?.turnId && !end) {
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
  function recoverWatch(
    h: DispatchSessionHandle,
    source: SessionDispatchSource,
    id: string,
    events: readonly DurableEvent[],
    live: DispatchSessionHandle | undefined,
  ): void {
    if (watches.get(id)?.has(refKey(source))) return;
    const since = h
      .events()
      .find((e) => e.type === "session.watched" && e.payload.dispatchId === source.dispatchId);
    const end = lastEnded(events);
    const fresh = end !== undefined && since !== undefined && end.time >= since.time;
    if (live) {
      retain(id, source);
      startWatch(id, {
        source,
        active: live.activity().active,
        before: fresh ? undefined : end?.turnId,
      });
      check(id);
      return;
    }
    // 没有打开：程序退出时它也停了。最后一轮在登记之后正常结束的照实回报，其余按中断
    const open = events.findLast((e) => e.type === "message.user" && e.seq > (end?.seq ?? 0));
    const outcome =
      open || !fresh || (end.payload.recovered && end.payload.error?.code === "process_exited")
        ? "aborted"
        : endOutcome(end);
    if (dispatchedFrom(events, open ? open.turnId : fresh ? end.turnId : undefined, h.id)) {
      enqueue(id, () => settleWatch(id, source));
      return;
    }
    deliver(
      id,
      events,
      source,
      "final",
      endStatus(outcome),
      formatSessionFinal(events, (open ?? end)?.turnId ?? ""),
      outcome,
      true,
    );
  }
  async function checkManageTarget(id: string, from: string) {
    const events = await read(id, from);
    const first = events[0];
    if (first?.type === "session.created" && first.payload.assistant)
      throw new DispatchError("invalid_input", "不能整理助理会话");
    return events;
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
        const events = await (["watch", "unwatch", "model"].includes(input.action)
          ? checkManageTarget(input.target, h.id)
          : read(input.target, h.id));
        const v = replaySessionView(events);
        const { model, reasoningEffort } = v.config;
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
          model: model && `${model.provider}/${model.model}`,
          reasoningEffort,
          running: handles.get(input.target) !== undefined && v.currentTurn !== undefined,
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
      async watch({ sessionId: id, dispatchId }) {
        const log = await checkManageTarget(id, h.id);
        await opening.get(id)?.catch(() => undefined);
        const source = { fromSessionId: h.id, dispatchId };
        if (
          view(h).dispatches.some(
            (d) =>
              d.targetSessionId === id &&
              !delivered.has(`${refKey({ fromSessionId: h.id, dispatchId: d.dispatchId })}:final:`),
          )
        )
          return { sessionId: id, watching: true, note: "已经在盯这个会话，停下来时会回报。" };
        const t = handles.get(id);
        if (!t && (await env.locked(id)))
          throw new DispatchError(
            "session_locked",
            "目标会话被另一个进程持有，请先在那个进程关闭它",
          );
        const state = t?.activity();
        const end = lastEnded(effectiveEvents(t?.events() ?? log));
        if (!t || !state || (!state.active && state.background.length === 0)) {
          const v = replaySessionView(t?.events() ?? log);
          // 日志里没有结束、又没有打开的一轮，是上次退出时中断的
          const interrupted = !t && v.currentTurn !== undefined;
          return {
            sessionId: id,
            watching: false,
            status: interrupted ? "paused" : deriveMcpSessionStatus(v),
            ...(interrupted || end
              ? { lastTurn: interrupted ? "aborted" : end && endOutcome(end) }
              : {}),
            note: "这个会话已经停下来了，没有登记，不会有回报。",
          };
        }
        // 先留住目标，写日志期间它不会被关闭
        retain(id, source);
        try {
          await h.watch("session.watched", { dispatchId, targetSessionId: id });
        } catch (error) {
          release(id, source);
          throw error;
        }
        startWatch(id, { source, active: state.active, before: end?.turnId });
        // 已经在等的请求写进工具结果，不再另发回报
        const permission = view(t).pendingPermission;
        const { permissions, questions } = t.waiting();
        const requests = [
          ...[...(permission ? [permission] : []), ...permissions].map((item) => ({
            kind: "permission",
            requestId: item.requestId,
            body: permissionBody(t, item),
          })),
          ...questions.map((item) => ({
            kind: "question",
            requestId: item.requestId,
            body: formatQuestionReportBody(item),
          })),
        ];
        for (const item of requests)
          delivered.add(`${refKey(source)}:${item.kind}:${item.requestId}`);
        check(id);
        return {
          sessionId: id,
          watching: true,
          status: requests[0]
            ? requests[0].kind === "permission"
              ? "waiting_for_permission"
              : "waiting_for_answer"
            : state.active
              ? "running"
              : "idle",
          ...(state.background.length > 0 ? { background: state.background } : {}),
          ...(requests.length > 0 ? { waiting: requests.map((item) => item.body) } : {}),
        };
      },
      async unwatch({ sessionId: id }) {
        await checkManageTarget(id, h.id);
        const found = view(h).dispatches.filter(
          (d) => d.action === "watch" && d.targetSessionId === id,
        );
        for (const { dispatchId } of found) {
          const source = { fromSessionId: h.id, dispatchId };
          watches.get(id)?.delete(refKey(source));
          await settleWatch(id, source);
        }
        if (found.length > 0) h.dropReports(new Set(view(h).dispatches.map((d) => d.dispatchId)));
        return { sessionId: id, watching: false };
      },
      async setModel({ sessionId: id, dispatchId, ...change }) {
        await checkManageTarget(id, h.id);
        const t = await target(id, h.id);
        if (switching.has(id)) throw new DispatchError("session_busy", "会话正在换模型");
        const transfer = {
          fromSessionId: h.id,
          held: [] as { source: SessionDispatchSource; report: () => void }[],
        };
        try {
          const result = await t.switchModel(change, {
            stopping: () => switching.set(id, transfer),
            async resume() {
              const kept = transfer.held.at(-1)?.source;
              if (!kept) await h.record({ dispatchId, targetSessionId: id, action: "send" });
              const source = kept ?? { fromSessionId: h.id, dispatchId };
              retain(id, source);
              transfer.held = [];
              return source;
            },
          });
          return { sessionId: id, ...result };
        } finally {
          switching.delete(id);
          // 没能接着做：被停下的那一轮照常按中断回报
          for (const { report } of transfer.held) report();
          maybeClose(id);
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
      await checkManageTarget(id, from);
    },
    check,
    recoverAssistant(id: string) {
      const h = handles.get(id);
      if (h) enqueue(id, () => recoverBatch(h));
    },
    event,
    cancelPending(id: string, source: SessionDispatchSource) {
      const events = handles.get(id)?.events() ?? [];
      enqueue(id, () => {
        for (const item of dispatchedTogether(events, source))
          deliver(id, events, item, "final", "paused", "派发输入在消费前被用户撤回。", "aborted");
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
