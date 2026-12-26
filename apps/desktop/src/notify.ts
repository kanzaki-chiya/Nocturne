/**
 * 通知判定（[ADR-0056](../../../docs/decisions/ADR-0056-session-notifications.md)）：纯函数，
 * 输入事件、会话信息与生效设置，输出「不提醒」或一条通知的标题与正文；不碰
 * DOM、不调外壳，全部规则集中在这里便于测试（apps/desktop/test/notify.test.ts）。
 *
 * 三类提醒：
 * - 需要确认：`permission.requested`（含父会话启动 task 的审批）、`question.requested`，
 *   以及助理问完问题就结束的一轮（正文是题目）；
 * - 出错停止：`turn.completed` 且 `reason === "error"`（不看用时）；
 * - 完成：`turn.completed` 的其他非中断结束，用时达到阈值才提醒。
 *
 * 用户自己按的中断（`aborted`，效果图里写「interrupted」）永不提醒；重放、
 * 恢复与打开历史会话读到的事件（`live: false`）永不提醒；「在看」（窗口有
 * 焦点且正显示该会话）时不提醒。
 *
 * 活动 Ensemble 的成员权限请求不写在指挥日志里，由 `decideEnsembleMemberNotification`
 * 按 `ensemble.member_updated` 的实时差量单独判定（ADR-0089 §8）。
 */
import type {
  AssistantChatDelivery,
  SessionView,
  PermissionSubject,
  QuestionItem,
  RuntimeEvent,
  SubjectKind,
} from "@nocturne/core/protocol";

import { Lexer, type Token, type Tokens } from "marked";
import { assistantFailure, askedQuestion, userEntryText } from "@nocturne/core/protocol";
import { parseSessionReport } from "./session-report-ui";
import { isTurnStartEntry } from "./turn-rail";
import type { SettingItem } from "./rpc-types";
import type { RemoteStatus, RpcClient } from "@nocturne/rpc/client";
import type { SessionMark } from "./session-tree";

export type NotifyKind = "attention" | "error" | "done" | "assistant";

/** 仅在已有桌面通知判定通过的分支调用，不另起提醒规则。 */
export async function pushRemoteNotification(
  client: RpcClient | undefined,
  status: RemoteStatus | undefined,
  log: (message: string) => void,
): Promise<void> {
  if (
    !client ||
    !status?.registered ||
    !status.enabled ||
    status.connection !== "online" ||
    status.connections.length > 0
  )
    return;
  try {
    await client.call("remote.push", {});
  } catch {
    log("[remote] 手机推送失败");
  }
}

/** `settings.json` notifications 段的生效值（缺省见 Core 侧 schema） */
export interface NotifyPrefs {
  enabled: boolean;
  attention: boolean;
  error: boolean;
  done: boolean;
  doneAfterSeconds: number;
  sound: boolean;
}

/** Core 的缺省值：总开关与三类事件全开、阈值 60 秒、提示音开 */
export const NOTIFY_DEFAULTS: NotifyPrefs = {
  enabled: true,
  attention: true,
  error: true,
  done: true,
  doneAfterSeconds: 60,
  sound: true,
};

/** 外壳命令的返回（`notify_show` / 测试通知共用） */
export interface NotifyResult {
  /** 是否真的发出去（Windows 通知权限被关或非 Windows 时为 false） */
  shown: boolean;
  /** `disabled` = 系统关掉了本应用的通知；`unsupported` = 平台不支持；`error` = 调用失败 */
  reason?: "disabled" | "unsupported" | "error" | undefined;
  /** 失败细节（诊断用，不上界面） */
  detail?: string | undefined;
}

/** 会话标题的两个来源：会话视图里的生成标题、列表里的首条用户消息首行 */
export interface NotifySession {
  title?: string | undefined;
  firstText?: string | undefined;
}

/**
 * 助理段（ADR-0147、ADR-0056 修订）：标题用助理名称；`turnOrigin` 取视图的
 * `turnOrigins[turnId]`，为 schedule 的轮次完成不提醒（出错照常提醒）。
 */
export interface NotifyAssistant {
  view?: () => Pick<SessionView, "entries" | "assistantRecords" | "chatDeliveries"> | undefined;
  target?: (id: string) => { watching: boolean; pending: boolean | undefined };
  name: string;
  turnOrigin?: "user" | "schedule" | undefined;
  /** 这一轮里有这台设备发出的消息（ADR-0056 修订 2026-12-25），不看完成阈值 */
  sentByThisDevice?: boolean | undefined;
  /** 这一轮里有别处发来的用户消息（电脑代为让手机提醒，不满阈值时电脑不弹） */
  sentByOtherDevice?: boolean | undefined;
}

export type NotificationHistory = Map<string, Set<string>>;
export function recordNotification(seen: NotificationHistory, id: string, kind: NotifyKind) {
  const kinds = seen.get(id) ?? new Set<string>();
  kinds.add(kind);
  seen.set(id, kinds);
}
function plainText(tokens: readonly Token[]): string {
  return tokens
    .map((token) => {
      if (token.type === "html") return "";
      if (token.type === "list")
        return (token.items as Token[]).map((item) => plainText([item])).join(" ");
      if (token.type === "table") {
        const t = token as Tokens.Table;
        return [t.header, ...t.rows]
          .flat()
          .map((cell) => plainText(cell.tokens))
          .join(" ");
      }
      if (token.type === "space" || token.type === "br" || token.type === "hr") return " ";
      const text =
        "tokens" in token && token.tokens.length
          ? plainText(token.tokens)
          : "text" in token && typeof token.text === "string"
            ? token.text
            : "";
      return ["heading", "paragraph", "code", "blockquote"].includes(token.type)
        ? text + " "
        : text;
    })
    .join("");
}
export function reportTarget(view: SessionView | undefined, watching: boolean) {
  return {
    watching,
    pending:
      view &&
      !!(view.pendingPermission ?? view.pendingQuestion ?? view.pendingSubagentPermissions.length),
  };
}
export interface NotifyInput {
  seen?: NotificationHistory;
  event: RuntimeEvent;
  /** 该会话是助理段时传入 */
  assistant?: NotifyAssistant | undefined;
  prefs: NotifyPrefs;
  /** 本次运行中实时到达的事件；重放、恢复、读历史都是 false */
  live: boolean;
  /** 在看 = 窗口有焦点且这个会话是当前显示的会话 */
  watching: boolean;
  session: NotifySession;
  /** 当前 Turn 的开始时间（epoch ms）；没有记录时为 undefined（不猜用时） */
  turnStartedAt?: number | undefined;
}

export interface NotifyDecision {
  kind: NotifyKind;
  title: string;
  body: string;
  /** 只让手机提醒，电脑上不弹（发消息的是别的设备，且未到完成阈值） */
  remoteOnly?: true | undefined;
}

/** 单段文字上限：通知正文只有一两行，超出截断（Windows 侧还会再按系统规则截） */
const SEGMENT_LIMIT = 100;

/** 会话标题回退链：会话标题 → 首条用户消息第一行 → Nocturne */
export function sessionTitle(session: NotifySession): string {
  const title = session.title?.trim();
  if (title !== undefined && title !== "") return title;
  return firstLine(session.firstText) ?? "Nocturne";
}

function firstLine(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const line = text.split(/\r?\n/, 1)[0]?.trim();
  return line === undefined || line === "" ? undefined : line;
}

/** 超长截断：保留 limit − 1 个字符加一个省略号 */
export function ellipsize(text: string, limit = SEGMENT_LIMIT): string {
  const flat = text.trim();
  if (flat.length <= limit) return flat;
  return `${flat.slice(0, Math.max(0, limit - 1))}…`;
}

/**
 * 用时格式：不到 1 分钟写秒，不到 1 小时写分钟（向下取整），
 * 超过 1 小时写「N 小时 M 分钟」（整小时不写分钟）。
 */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} 小时` : `${hours} 小时 ${rest} 分钟`;
}

/**
 * subject kind → 中文操作文字（权限卡片与通知真的共用同一函数：
 * `Conversation.tsx` 的权限卡片调这里，通知正文也调这里）。
 * 没有 subject 时用工具名，再没有写「操作」。
 */
export function operationForSubjectKind(kind: SubjectKind | undefined, fallback = "操作"): string {
  switch (kind) {
    case "shell":
      return "执行命令";
    case "edit":
      return "修改文件";
    case "read":
      return "读取文件";
    case "network":
      return "访问网络";
    case "mcp":
      return "调用 MCP 工具";
    case "subagent":
      return "启动子代理";
    case "schedule":
      return "定时任务";
    case "assistant":
      return "助理设置";
    case "session":
      return "会话";
    case "app":
      return "操作软件";
    case "site":
      return "操作网页";
    default:
      return fallback;
  }
}

/** 旧名别名（notify.test.ts 用）：与 operationForSubjectKind 同一函数 */
export const permissionOperation = operationForSubjectKind;

/** 首个 subject 的目标（权限卡片同款：shell 是命令、路径类是规范化后的路径、site 是主机名） */
function subjectTarget(subject: PermissionSubject | undefined): string | undefined {
  if (subject === undefined) return undefined;
  // schedule 的 detail 是多行任务说明，site 的 detail 是路径（不含主机名），通知只用短 target
  const raw =
    subject.kind === "schedule" ||
    subject.kind === "assistant" ||
    subject.kind === "session" ||
    subject.kind === "site"
      ? subject.target
      : subject.kind === "app"
        ? (subject.app?.name ?? subject.target)
        : (subject.detail ?? subject.target);
  const target = raw.trim();
  return target === "" ? undefined : ellipsize(target);
}

/** 出错摘要：取错误信息第一行（Core 的 message 常带换行细节） */
function errorSummary(error: { code: string; message: string } | undefined): string {
  const message = firstLine(error?.message);
  if (message !== undefined) return ellipsize(message);
  const code = error?.code.trim() ?? "";
  return code === "" ? "未知错误" : code;
}

/** 权限请求正文：与权限卡片同款操作文字 + 首个 subject 的目标 */
function permissionBody(subjects: readonly PermissionSubject[]): string {
  const operation = operationForSubjectKind(subjects[0]?.kind);
  const target = subjectTarget(subjects[0]);
  return target === undefined ? `需要确认：${operation}` : `需要确认：${operation} ${target}`;
}

function attentionBody(event: RuntimeEvent): string | undefined {
  if (event.type === "permission.requested") {
    return permissionBody(event.payload.subjects);
  }
  if (event.type === "question.requested") {
    const questions: QuestionItem[] = event.payload.questions;
    const first = questions[0];
    const head = first === undefined ? undefined : ellipsize(first.question);
    if (questions.length <= 1) return head === undefined ? "需要你回答" : `需要你回答：${head}`;
    return head === undefined
      ? `需要你回答 ${questions.length} 个问题`
      : `需要你回答 ${questions.length} 个问题：${head}`;
  }
  return undefined;
}

/**
 * 判定一条事件要不要提醒。返回 null 表示不提醒（关掉、在看、重放、非本次运行、
 * 用时不到阈值、用户中断等都在这里收敛）。
 */
export function decideNotification(input: NotifyInput): NotifyDecision | null {
  const { event, prefs } = input;
  if (!prefs.enabled || !input.live || input.watching) return null;
  const title = input.assistant?.name ?? sessionTitle(input.session);

  // 助理请求的提醒：标题和正文取事件里的，只受总开关控制
  if (event.type === "assistant.notified") {
    if (input.assistant === undefined) return null;
    return { kind: "assistant", title: event.payload.title, body: event.payload.body };
  }

  if (event.type === "permission.requested" || event.type === "question.requested") {
    if (event.type === "question.requested" && event.eseq === 0) return null;
    if (!prefs.attention) return null;
    const body = attentionBody(event);
    return body === undefined ? null : { kind: "attention", title, body };
  }

  if (event.type === "external.turn_completed") {
    const mark = sessionMarkFor(event);
    if (mark === null) return null;
    const durationMs =
      input.turnStartedAt === undefined
        ? undefined
        : Math.max(0, Date.parse(event.time) - input.turnStartedAt);
    const spent = durationMs === undefined ? "" : `，用时 ${formatDuration(durationMs)}`;
    if (mark === "error" && prefs.error) {
      return {
        kind: "error",
        title: sessionTitle(input.session),
        body: `出错停止${spent}：${errorSummary(event.payload.error)}`,
      };
    }
    if (
      mark === "done" &&
      prefs.done &&
      durationMs !== undefined &&
      durationMs >= prefs.doneAfterSeconds * 1000
    ) {
      return { kind: "done", title: sessionTitle(input.session), body: `已完成${spent}` };
    }
    return null;
  }
  if (event.type !== "turn.completed") return null;
  const payload = event.payload;
  // 恢复修复补写的 turn.completed 不是本次运行的实时结果（recovered 只在补写时出现）
  if (payload.recovered === true) return null;
  // 用户自己按的中断（Core 的 reason 是 aborted，效果图里写 interrupted）永不提醒
  if (payload.reason === "aborted") return null;

  const startedAt = input.turnStartedAt;
  const durationMs =
    startedAt === undefined ? undefined : Math.max(0, Date.parse(event.time) - startedAt);

  if (payload.reason === "error") {
    if (!prefs.error) return null;
    if (input.assistant)
      return {
        kind: "error",
        title,
        body: ellipsize(assistantFailure(payload.reason, payload.error?.message)),
      };
    const spent = durationMs === undefined ? "" : `，用时 ${formatDuration(durationMs)}`;
    return {
      kind: "error",
      title,
      body: `出错停止${spent}：${errorSummary(payload.error)}`,
    };
  }

  const assistant = input.assistant;
  const view = assistant?.view?.();
  const entries =
    view?.entries.filter((entry) => "turnId" in entry && entry.turnId === event.turnId) ?? [];
  const last = entries.filter((e) => e.kind === "assistant").findLast((e) => e.text.trim());
  const reply = last ? plainText(Lexer.lex(last.text)).replace(/\s+/g, " ").trim() : "";
  const notified =
    (view?.assistantRecords?.some(
      (e) => e.type === "assistant.notified" && e.turnId === event.turnId,
    ) ??
      false) ||
    entries.some((e) => e.kind === "tool" && (e.target?.name ?? e.name) === "notify_user");
  if (payload.reason === "done" && assistant && view && event.turnId) {
    const asked = entries
      .map((entry) =>
        entry.kind === "tool" ? askedQuestion(entry.input, entry.result?.output) : undefined,
      )
      .find((question) => question !== undefined);
    if (asked)
      return prefs.attention ? { kind: "attention", title, body: ellipsize(asked.question) } : null;
    const reports = entries.filter((entry) => entry.kind === "user" && entry.sessionReport);
    if (reports.length) {
      if (notified) return null;
      for (const entry of reports) {
        if (entry.kind !== "user" || !entry.sessionReport) continue;
        const { kind: reportKind, targetSessionId: id, status, turnOutcome } = entry.sessionReport;
        const kind =
          reportKind !== "final"
            ? "attention"
            : status === "error" || turnOutcome === "error"
              ? "error"
              : "done";
        const target = assistant.target?.(id);
        if (
          !prefs[kind] ||
          target?.watching ||
          input.seen?.get(id)?.has(kind) ||
          (kind === "attention" && target?.pending === false)
        )
          continue;
        const fallback =
          (parseSessionReport(userEntryText(entry))?.title ?? id) +
          " " +
          { attention: "待确认", done: "已完成", error: "出错" }[kind];
        return { kind, title, body: ellipsize(reply || fallback) };
      }
      // 回报也会继承 user 来源。只有用户发起、途中收到回报的轮次才继续按完成阈值判断。
      const start = entries.find(isTurnStartEntry);
      if (
        (!start || start.dispatch || start.openArtifactWake) &&
        !entries.some(
          (e) =>
            e.kind === "user" && e.steer && !e.sessionReport && !e.backgroundShell && !e.subagent,
        )
      )
        return null;
    }
  }
  // 助理的定时轮次（简报、检查、提醒）完成不提醒，需要告诉用户的由 notify_user 发
  if (input.assistant?.turnOrigin === "schedule") return null;
  if (!prefs.done) return null;
  const localSent = assistant?.sentByThisDevice === true;
  const otherSent = assistant?.sentByOtherDevice === true;
  const reachedThreshold = durationMs !== undefined && durationMs >= prefs.doneAfterSeconds * 1000;
  if (!localSent && !reachedThreshold) {
    // 别的设备（手机）发起的轮次：手机断开时由桌面代发远程提醒，电脑上不满阈值不弹
    if (otherSent && !notified && (reply || payload.reason !== "done")) {
      return {
        kind: "done",
        title,
        body: ellipsize(reply || assistantFailure(payload.reason, payload.error?.message)),
        remoteOnly: true,
      };
    }
    return null;
  }
  if (assistant) {
    if (notified || (!reply && payload.reason === "done")) return null;
    return {
      kind: "done",
      title,
      body: ellipsize(reply || assistantFailure(payload.reason, payload.error?.message)),
    };
  }
  if (durationMs === undefined) return null;
  return {
    kind: "done",
    title,
    body: `已完成，用时 ${formatDuration(durationMs)}，${payload.steps} 步`,
  };
}

/**
 * 成员权限提醒的状态跟踪器（ADR-0089 §8）：成员在等确认时，指挥会话的
 * `ensemble.member_updated` 带上它的 `pendingPermissions`。订阅起始快照
 * （`live: false` 或 `eseq: 0`）里已有的请求只登记、不提醒；之后同一
 * requestId 随状态刷新再次出现也不会补提醒，只对真正新出现的请求提醒一次。
 */
export interface EnsemblePermissionNotifyDecision extends NotifyDecision {
  memberName: string;
  requestId: string;
}

export interface EnsemblePermissionNotifyInput {
  event: RuntimeEvent;
  prefs: NotifyPrefs;
  live: boolean;
  /** 在看 = 窗口有焦点且正显示这个指挥会话 */
  watching: boolean;
  /** 指挥会话（通知标题来源） */
  session: NotifySession;
  /** 助理段：标题用助理名称 */
  assistant?: Pick<NotifyAssistant, "name"> | undefined;
  /** 已见过的成员权限 requestId；由调用方跨事件保存 */
  seenRequestIds: Set<string>;
}

function pickFreshPendingPermission<
  T extends { requestId: string; subjects: readonly PermissionSubject[] },
>(
  pending: readonly T[],
  live: boolean,
  eseq: number | undefined,
  seenRequestIds: Set<string>,
): T | undefined {
  // 订阅起始快照与回放只登记：绝不提醒，后续同一 requestId 的实时刷新也不再补报
  if (!live || eseq === 0) {
    for (const permission of pending) seenRequestIds.add(permission.requestId);
    return undefined;
  }
  const fresh = pending.filter((permission) => !seenRequestIds.has(permission.requestId));
  for (const permission of fresh) seenRequestIds.add(permission.requestId);
  return fresh[0];
}

/**
 * 判定成员的权限请求要不要提醒：只认实时到达且此前没见过的 requestId，
 * 标题用指挥会话，正文与 `permission.requested` 同一格式。
 */
export function decideEnsembleMemberNotification(
  input: EnsemblePermissionNotifyInput,
): EnsemblePermissionNotifyDecision | null {
  const { event, prefs } = input;
  if (event.type === "ensemble.ended") {
    // Ensemble 已结束：成员不会再确认，清空记录，下一轮 Ensemble 从头算
    input.seenRequestIds.clear();
    return null;
  }
  if (event.type !== "ensemble.member_updated") return null;
  const firstNew = pickFreshPendingPermission(
    event.payload.pendingPermissions ?? [],
    input.live,
    event.eseq,
    input.seenRequestIds,
  );
  if (firstNew === undefined) return null;
  if (!prefs.enabled || !prefs.attention || input.watching) return null;
  return {
    kind: "attention",
    title: sessionTitle(input.session),
    body: permissionBody(firstNew.subjects),
    memberName: event.payload.name,
    requestId: firstNew.requestId,
  };
}

export interface SubagentPermissionNotifyDecision extends NotifyDecision {
  childSessionId: string;
  requestId: string;
}

/**
 * 子代理权限转发提醒：复用成员通知的快照去重判定（`!live || eseq === 0` 只登记
 * `seenRequestIds` 不提醒），对实时新出现的子请求发出与父会话同格式的提醒。
 */
export function decideSubagentPermissionNotification(
  input: EnsemblePermissionNotifyInput,
): SubagentPermissionNotifyDecision | null {
  const { event, prefs } = input;
  if (event.type !== "subagent.permissions") return null;
  const firstNew = pickFreshPendingPermission(
    event.payload.pending,
    input.live,
    event.eseq,
    input.seenRequestIds,
  );
  if (firstNew === undefined) return null;
  if (!prefs.enabled || !prefs.attention || input.watching) return null;
  return {
    kind: "attention",
    title: input.assistant?.name ?? sessionTitle(input.session),
    body: permissionBody(firstNew.subjects),
    childSessionId: firstNew.childSessionId,
    requestId: firstNew.requestId,
  };
}

/**
 * 侧栏留痕判定：实时事件里，非中断地出错或结束时给会话打标记（打开会话即清除）。
 * 与通知开关、完成阈值无关——留痕的意义正是「系统通知可能被吞掉」；
 * 恢复补写的 turn.completed 与用户中断不算。
 */
export function sessionMarkFor(event: RuntimeEvent): SessionMark | null {
  if (event.type === "external.turn_completed") {
    if (event.payload.recovered === true || event.payload.stopReason === "cancelled") return null;
    return event.payload.error === undefined ? "done" : "error";
  }
  if (event.type !== "turn.completed") return null;
  if (event.payload.recovered === true || event.payload.reason === "aborted") return null;
  return event.payload.reason === "error" ? "error" : "done";
}

/**
 * 从 `describeSettings()` 的结果读出生效设置（Core 缺条目时按缺省补齐；
 * 字段无效时 Core 已逐个忽略并警告，这里只看 effective 字符串）。
 */
export function notifyPrefsFrom(items: readonly SettingItem[]): NotifyPrefs {
  const effective = (key: SettingItem["key"]): string | undefined =>
    items.find((item) => item.key === key)?.effective;
  const bool = (key: SettingItem["key"], fallback: boolean): boolean => {
    const value = effective(key);
    return value === undefined ? fallback : value === "true";
  };
  const seconds = Number(effective("notifications.doneAfterSeconds"));
  return {
    enabled: bool("notifications.enabled", NOTIFY_DEFAULTS.enabled),
    attention: bool("notifications.events.attention", NOTIFY_DEFAULTS.attention),
    error: bool("notifications.events.error", NOTIFY_DEFAULTS.error),
    done: bool("notifications.events.done", NOTIFY_DEFAULTS.done),
    doneAfterSeconds:
      Number.isFinite(seconds) && seconds >= 0 ? seconds : NOTIFY_DEFAULTS.doneAfterSeconds,
    sound: bool("notifications.sound", NOTIFY_DEFAULTS.sound),
  };
}

export const DONE_THRESHOLD_CHOICES: readonly { seconds: number; label: string }[] = [
  { seconds: 30, label: "30 秒" },
  { seconds: 60, label: "1 分钟" },
  { seconds: 180, label: "3 分钟" },
  { seconds: 300, label: "5 分钟" },
  { seconds: 600, label: "10 分钟" },
];

/** 阈值的显示文字：命中档位用档位名，否则写「N 秒」（保存值不是档位时也照此显示） */
export function thresholdLabel(seconds: number): string {
  const hit = DONE_THRESHOLD_CHOICES.find((choice) => choice.seconds === seconds);
  return hit?.label ?? `${seconds} 秒`;
}

/**
 * 聊天发起的轮次：等待 `assistant.chat_delivery` 到达的最长时间（毫秒）。
 * 送达结果 `sent` 在此窗口内到达即静默；`failed`/`unknown`/`waiting` 到达立即照常提醒；
 * 超时仍等不到结果时照常提醒（ADR-0147 第二期「简报和提醒」）。
 */
export const CHAT_DELIVERY_WAIT_MS = 5000;

interface PendingChatNotice {
  sessionId: string;
  turnId: string;
  requestId: string | undefined;
  channels: readonly string[];
  minSeq: number;
  decision: NotifyDecision;
  isWatching: () => boolean;
  fire: (decision: NotifyDecision) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface DeliveryRecord {
  status: AssistantChatDelivery["status"];
  seq: number;
}

export interface ChatDeliveryGateInput {
  sessionId: string;
  event: RuntimeEvent;
  view: Pick<SessionView, "entries" | "chatDeliveries"> | undefined;
  decision: NotifyDecision;
  /** 权限确认请求 id（permission.requested / subagent.permissions） */
  requestId?: string | undefined;
  /** 子代理权限对应的父会话 task 工具调用 id */
  parentCallId?: string | undefined;
  sentByThisDevice?: boolean | undefined;
  sentByOtherDevice?: boolean | undefined;
  isWatching: () => boolean;
  fire: (decision: NotifyDecision) => void;
}

function deliveryKey(sessionId: string, turnId: string, requestId: string | undefined): string {
  return `${sessionId}\0${turnId}\0${requestId ?? ""}`;
}

function evaluateDeliveries(
  channels: readonly string[],
  statuses: ReadonlyMap<string, AssistantChatDelivery["status"]>,
): "suppress" | "send" | "wait" {
  let allSent = true;
  for (const conn of channels) {
    const status = statuses.get(conn);
    if (status === "failed" || status === "unknown" || status === "waiting") return "send";
    if (status !== "sent") allSent = false;
  }
  return allSent ? "suppress" : "wait";
}

function chatTargetForEvent(
  event: RuntimeEvent,
  view: Pick<SessionView, "entries">,
  requestId: string | undefined,
  parentCallId: string | undefined,
):
  | { turnId: string; requestId: string | undefined; channels: string[]; minSeq: number }
  | undefined {
  if (event.type === "permission.requested") {
    const turnId = event.turnId;
    if (!turnId) return undefined;
    const channels = [
      ...new Set(
        view.entries
          .filter(
            (entry) =>
              entry.kind === "user" &&
              entry.turnId === turnId &&
              entry.seq < event.seq &&
              entry.channel !== undefined,
          )
          .map((entry) => (entry.kind === "user" ? entry.channel?.connection : undefined))
          .filter((c): c is string => c !== undefined),
      ),
    ];
    if (channels.length === 0) return undefined;
    return { turnId, requestId: requestId ?? event.payload.requestId, channels, minSeq: 0 };
  }
  if (event.type === "subagent.permissions") {
    if (!requestId || !parentCallId) return undefined;
    const launch = view.entries.findLast(
      (entry) => entry.kind === "tool" && entry.callId === parentCallId,
    );
    const turnId = launch?.kind === "tool" ? launch.turnId : undefined;
    if (!launch || !turnId) return undefined;
    const channels = [
      ...new Set(
        view.entries
          .filter(
            (entry) =>
              entry.kind === "user" &&
              entry.turnId === turnId &&
              entry.seq < launch.seq &&
              entry.channel !== undefined,
          )
          .map((entry) => (entry.kind === "user" ? entry.channel?.connection : undefined))
          .filter((c): c is string => c !== undefined),
      ),
    ];
    if (channels.length === 0) return undefined;
    return { turnId, requestId, channels, minSeq: 0 };
  }
  if (event.type === "turn.completed") {
    const turnId = event.turnId;
    if (!turnId) return undefined;
    const inside = view.entries.filter((entry) => "turnId" in entry && entry.turnId === turnId);
    const lastAssistant = inside.findLast(
      (entry) => entry.kind === "assistant" && entry.text.trim() !== "",
    );
    const hasSteer = inside.some((entry) => entry.kind === "user" && entry.steer === true);
    const minSeq = hasSteer && lastAssistant !== undefined ? lastAssistant.seq : 0;
    const userLimit =
      lastAssistant !== undefined && event.payload.reason !== "error"
        ? lastAssistant.seq
        : Number.POSITIVE_INFINITY;
    const channels = [
      ...new Set(
        inside
          .filter(
            (entry) =>
              entry.kind === "user" && entry.seq < userLimit && entry.channel !== undefined,
          )
          .map((entry) => (entry.kind === "user" ? entry.channel?.connection : undefined))
          .filter((c): c is string => c !== undefined),
      ),
    ];
    if (channels.length === 0) return undefined;
    return { turnId, requestId: undefined, channels, minSeq };
  }
  return undefined;
}

/**
 * 聊天软件与系统通知去重协调器（桌面、手机推送与安卓共用）。
 * 处理 `turn.completed` / `permission.requested` / `subagent.permissions` 与 `assistant.chat_delivery`
 * 到达的任意先后顺序：已 `sent` 则静默；`failed`/`unknown`/`waiting` 立即发；等不到结果超时照常发。
 */
export class ChatDeliveryGate {
  private readonly recent = new Map<string, Map<string, DeliveryRecord>>();
  private readonly pending = new Map<string, PendingChatNotice>();

  constructor(private readonly waitMs = CHAT_DELIVERY_WAIT_MS) {}

  onEvent(sessionId: string, event: RuntimeEvent): void {
    if (event.type === "assistant.chat_delivery") {
      const { turnId, requestId, connection, status } = event.payload;
      const key = deliveryKey(sessionId, turnId, requestId);
      let map = this.recent.get(key);
      if (map === undefined) {
        map = new Map();
        this.recent.set(key, map);
      }
      map.set(connection, { status, seq: event.seq });
      const waiting = this.pending.get(key);
      if (waiting !== undefined) this.resolvePending(key, waiting);
      return;
    }
    if (event.type === "permission.resolved") {
      const targetId = event.payload.requestId;
      for (const [key, item] of this.pending) {
        if (item.sessionId === sessionId && item.requestId === targetId) {
          clearTimeout(item.timer);
          this.pending.delete(key);
        }
      }
      return;
    }
    if (event.type === "subagent.permissions") {
      const active = new Set(event.payload.pending.map((p) => p.requestId));
      for (const [key, item] of this.pending) {
        if (
          item.sessionId === sessionId &&
          item.requestId !== undefined &&
          !active.has(item.requestId)
        ) {
          clearTimeout(item.timer);
          this.pending.delete(key);
        }
      }
    }
  }

  handle(args: ChatDeliveryGateInput): void {
    if (
      args.sentByThisDevice === true ||
      args.sentByOtherDevice === true ||
      args.decision.remoteOnly === true ||
      args.view === undefined
    ) {
      args.fire(args.decision);
      return;
    }
    const target = chatTargetForEvent(args.event, args.view, args.requestId, args.parentCallId);
    if (target === undefined) {
      args.fire(args.decision);
      return;
    }
    const key = deliveryKey(args.sessionId, target.turnId, target.requestId);
    const statuses = this.knownStatuses(
      key,
      args.view,
      target.turnId,
      target.requestId,
      target.minSeq,
    );
    const verdict = evaluateDeliveries(target.channels, statuses);
    if (verdict === "suppress") return;
    if (verdict === "send") {
      args.fire(args.decision);
      return;
    }
    const prev = this.pending.get(key);
    if (prev !== undefined) clearTimeout(prev.timer);
    const timer = setTimeout(() => {
      const current = this.pending.get(key);
      if (current === undefined) return;
      this.pending.delete(key);
      if (!current.isWatching()) current.fire(current.decision);
    }, this.waitMs);
    this.pending.set(key, {
      sessionId: args.sessionId,
      turnId: target.turnId,
      requestId: target.requestId,
      channels: target.channels,
      minSeq: target.minSeq,
      decision: args.decision,
      isWatching: args.isWatching,
      fire: args.fire,
      timer,
    });
  }

  clearSession(sessionId: string): void {
    for (const [key, item] of this.pending) {
      if (item.sessionId === sessionId) {
        clearTimeout(item.timer);
        this.pending.delete(key);
      }
    }
    for (const key of this.recent.keys()) {
      if (key.startsWith(`${sessionId}\0`)) this.recent.delete(key);
    }
  }

  clear(): void {
    for (const item of this.pending.values()) clearTimeout(item.timer);
    this.pending.clear();
    this.recent.clear();
  }

  private knownStatuses(
    key: string,
    view: Pick<SessionView, "chatDeliveries"> | undefined,
    turnId: string,
    requestId: string | undefined,
    minSeq: number,
  ): Map<string, AssistantChatDelivery["status"]> {
    const out = new Map<string, AssistantChatDelivery["status"]>();
    if (minSeq === 0) {
      for (const item of view?.chatDeliveries?.[turnId] ?? []) {
        if (item.requestId === requestId) out.set(item.connection, item.status);
      }
    }
    const recorded = this.recent.get(key);
    if (recorded !== undefined) {
      for (const [conn, rec] of recorded) {
        if (rec.seq > minSeq) out.set(conn, rec.status);
      }
    }
    return out;
  }

  private resolvePending(key: string, item: PendingChatNotice): void {
    const recorded = this.recent.get(key);
    const statuses = new Map<string, AssistantChatDelivery["status"]>();
    if (recorded !== undefined) {
      for (const [conn, rec] of recorded) {
        if (rec.seq > item.minSeq) statuses.set(conn, rec.status);
      }
    }
    const verdict = evaluateDeliveries(item.channels, statuses);
    if (verdict === "wait") return;
    clearTimeout(item.timer);
    this.pending.delete(key);
    if (verdict === "send" && !item.isWatching()) item.fire(item.decision);
  }
}
