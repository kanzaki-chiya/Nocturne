import { parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { object, GoogleCallError, type Data } from "./google-call.js";
function text(node: DefaultTreeAdapterMap["childNode"]): string {
  if (node.nodeName === "#text" && "value" in node) return node.value;
  if (!("childNodes" in node) || ["style", "script", "template", "head"].includes(node.nodeName))
    return "";
  const part = node.childNodes.map(text).join("");
  return (
    part +
    (["p", "div", "br", "li", "tr", "h1", "h2", "blockquote"].includes(node.nodeName) ? "\n" : "")
  );
}
function plain(html: string) {
  return parseFragment(html).childNodes.map(text).join("").trim();
}
function display(v: unknown): string {
  if (Array.isArray(v)) return v.map(display).join("、");
  if (typeof v === "boolean") return v ? "是" : "否";
  if (v == null) return "";
  return typeof v === "string" || typeof v === "number" ? String(v) : JSON.stringify(v);
}
function lines(fields: Data) {
  return Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => k + "：" + (display(v) || "—"))
    .join("\n");
}
function extra(input: Data, known: string[]) {
  return Object.fromEntries(Object.entries(input).filter(([k]) => !known.includes(k)));
}
function changes(before: Data, after: Data) {
  const rows = [];
  for (const [k, v] of Object.entries(after)) {
    if (v === undefined) continue;
    const a = display(before[k]) || "—",
      b = display(v) || "—";
    if (a === b) continue;
    if (
      ["正文", "富文本正文", "说明"].includes(k) &&
      (a.length + b.length > 100 || a.includes("\n") || b.includes("\n"))
    )
      rows.push("原" + k + "：" + a, "新" + k + "：" + b);
    else rows.push(k + "：" + a + " → " + b);
  }
  return rows.join("\n");
}
function mail(a: Data) {
  const files = Array.isArray(a.attachments)
    ? a.attachments.map((v) => display(object(v).filename) || "未命名附件")
    : [];
  const html = typeof a.htmlBody === "string" ? plain(a.htmlBody) : undefined;
  const body = display(a.body) || display(a.plaintextBody);
  return {
    发件人: a.sender,
    收件人: a.to ?? a.toRecipients ?? [],
    抄送: a.cc ?? a.ccRecipients ?? [],
    密送: a.bcc ?? a.bccRecipients ?? [],
    主题: a.subject ?? "",
    附件: files,
    回复全部: a.replyAll,
    附上签名: a.includeSignature,
    正文: body || (html ?? ""),
    富文本正文: body && html && body !== html ? html : undefined,
  };
}
function mailPreview(name: string, a: Data, old: Data) {
  const unknown = extra(a, [
    "to",
    "cc",
    "bcc",
    "body",
    "htmlBody",
    "attachments",
    "subject",
    "draftId",
    "messageId",
    "replyToMessageId",
    "replyThreadId",
    "includeSignature",
    "replyAll",
  ]);
  if (name === "send_message" && a.draftId) return lines({ ...mail(old), ...unknown });
  if (name === "update_draft") {
    const merged: Data = { ...old, attachments: [] };
    if (a.body || a.htmlBody) {
      delete merged.plaintextBody;
      delete merged.htmlBody;
    }
    for (const [k, v] of Object.entries(a)) if (display(v)) merged[k] = v;
    const before = mail(old),
      after = mail(merged);
    if (before.富文本正文 && !after.富文本正文) after.富文本正文 = "";
    return [
      lines({
        主题: after.主题 === before.主题 ? before.主题 : undefined,
        附件: display(before.附件) === display(after.附件) ? before.附件 : undefined,
      }),
      changes(before, after),
      lines(unknown),
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (name === "reply") {
    const to =
      a.to ??
      (a.replyAll
        ? [
            old.sender,
            ...(Array.isArray(old.toRecipients) ? (old.toRecipients as unknown[]) : []),
          ].filter(Boolean)
        : old.sender);
    const cc = a.cc ?? (a.replyAll ? old.ccRecipients : undefined);
    return [
      lines({ ...mail({ ...a, to, cc, subject: old.subject }), ...unknown }),
      "原邮件",
      lines(mail(old)),
    ].join("\n\n");
  }
  return lines({ ...mail(a), ...unknown });
}
const labels: Record<string, string> = {
  summary: "标题",
  location: "地点",
  description: "说明",
  availability: "忙闲状态",
  colorId: "颜色",
  eventType: "日程类型",
  googleMeetUrl: "会议链接",
  addGoogleMeetUrl: "添加 Google Meet 链接",
  guestPermissions: "参与人权限",
  overrideReminders: "提醒",
  useDefaultReminders: "使用默认提醒",
  recurrenceData: "重复规则",
  visibility: "可见性",
  workingLocationProperties: "工作地点",
  attachments: "附件",
  attendees: "参与人",
  attendeeEmails: "参与人邮箱",
  addedAttendeeEmails: "添加的参与人邮箱",
  addedAttendees: "添加的参与人",
  removedAttendeeEmails: "移除的参与人",
  addedAttachments: "添加的附件",
  removedAttachmentFileUrls: "移除的附件",
  responseStatus: "回复状态",
  responseComment: "回复留言",
  guestsCanInviteOthers: "可邀请他人",
  guestsCanModify: "可修改日程",
  guestsCanSeeGuests: "可查看参与人",
  minutes: "分钟",
  method: "提醒方式",
  fileUrl: "文件链接",
  title: "名称",
  displayName: "姓名",
  email: "邮箱",
  resource: "会议室或资源",
  optionalAttendee: "可选参与人",
  additionalGuests: "携带人数",
  comment: "备注",
  organizer: "组织者",
  self: "本人",
  type: "类型",
  customLocationLabel: "自定义地点",
  officeLocation: "办公室",
  buildingId: "楼宇",
  deskId: "工位",
  floorId: "楼层",
  floorSectionId: "区域",
  label: "名称",
  timeZone: "时区",
};
const names: Record<string, string> = {
  ALL: "所有参与人",
  EXTERNAL_ONLY: "仅外部参与人",
  NONE: "不通知",
  AVAILABILITY_BUSY: "忙碌",
  AVAILABILITY_FREE: "空闲",
  AVAILABILITY_UNSPECIFIED: "忙碌",
  DEFAULT: "普通日程",
  EVENT_TYPE_UNSPECIFIED: "普通日程",
  OUT_OF_OFFICE: "外出",
  FOCUS_TIME: "专注时间",
  WORKING_LOCATION: "工作地点",
  BIRTHDAY: "生日",
  FROM_GMAIL: "来自 Gmail",
  HOME_OFFICE: "在家办公",
  WORKING_LOCATION_TYPE_UNSPECIFIED: "在家办公",
  CUSTOM_LOCATION: "自定义地点",
  OFFICE_LOCATION: "办公室",
  default: "默认",
  public: "公开",
  private: "私密",
  confidential: "保密",
  accepted: "接受",
  tentative: "暂定",
  declined: "拒绝",
  needsAction: "尚未回复",
  popup: "弹窗",
  email: "邮件",
  sms: "短信",
};
function recurrence(value: string): string {
  const days: Record<string, string> = {
    MO: "周一",
    TU: "周二",
    WE: "周三",
    TH: "周四",
    FR: "周五",
    SA: "周六",
    SU: "周日",
  };
  const freq: Record<string, string> = {
    YEARLY: "每年",
    MONTHLY: "每月",
    WEEKLY: "每周",
    DAILY: "每天",
    HOURLY: "每小时",
    MINUTELY: "每分钟",
    SECONDLY: "每秒",
  };
  const fields: Record<string, string> = {
    INTERVAL: "间隔",
    COUNT: "次数",
    UNTIL: "截止",
    BYMONTH: "月份",
    BYMONTHDAY: "日期",
    BYSETPOS: "位置",
    WKST: "每周开始于",
    BYHOUR: "小时",
    BYMINUTE: "分钟",
    BYSECOND: "秒",
    BYWEEKNO: "周次",
    BYYEARDAY: "年内日期",
  };
  if (value.startsWith("EXRULE:")) return "排除：" + recurrence(value.slice(2));
  if (!value.startsWith("RRULE:")) {
    return value
      .replace(/^EXDATE(?=[:;])/u, "排除日期")
      .replace(/^RDATE(?=[:;])/u, "包含日期")
      .replace(/;TZID=([^:]+)/u, "（$1）")
      .replace(";VALUE=DATE", "")
      .replace(":", "：")
      .replace(
        /(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?/gu,
        (
          _,
          year: string,
          month: string,
          day: string,
          h?: string,
          m?: string,
          sec?: string,
          z?: string,
        ) =>
          year +
          "-" +
          month +
          "-" +
          day +
          (h && m && sec
            ? " " + h + ":" + m + (sec === "00" ? "" : ":" + sec) + (z ? " UTC" : "")
            : ""),
      );
  }
  return value
    .slice(6)
    .split(";")
    .map((part) => {
      const [k, v] = part.split("=");
      if (!k || !v) return part;
      if (k === "FREQ") return freq[v] ?? v;
      if (k === "BYDAY") return v.replace(/MO|TU|WE|TH|FR|SA|SU/gu, (d) => days[d] ?? d);
      return (
        (fields[k] ?? k) +
        "：" +
        (days[v] ??
          v.replace(
            /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z)?$/u,
            (_, y: string, m: string, d: string, h?: string, min?: string, sec?: string) =>
              y +
              "-" +
              m +
              "-" +
              d +
              (h && min && sec ? " " + h + ":" + min + ":" + sec + " UTC" : ""),
          ))
      );
    })
    .join("，");
}
function valueOf(k: string, v: unknown): string {
  if (Array.isArray(v)) return v.map((item: unknown) => valueOf(k, item)).join("、");
  if (typeof v === "string") {
    if (k === "recurrenceData") return recurrence(v);
    if (
      [
        "notificationLevel",
        "availability",
        "visibility",
        "type",
        "method",
        "responseStatus",
        "eventType",
      ].includes(k)
    )
      return names[v] ?? v;
    if (k === "description" && /<[a-z][^>]*>/iu.test(v)) return plain(v);
    return v;
  }
  if (v && typeof v === "object") {
    const obj = object(v);
    if ((k === "attendees" || k === "addedAttendees") && typeof obj.email === "string") {
      const person = obj.displayName
        ? display(obj.displayName) + " <" + obj.email + ">"
        : obj.email;
      const props = valueOf("person", extra(obj, ["email", "displayName", "id"]));
      return person + (props ? "（" + props + "）" : "");
    }
    if (k === "overrideReminders" && obj.minutes != null)
      return (
        "提前 " +
        display(obj.minutes) +
        " 分钟" +
        valueOf("method", obj.method) +
        lines(extra(obj, ["method", "minutes"]))
      );
    return Object.entries(obj)
      .filter(([key]) => k !== "attendees" || key !== "id")
      .map(([key, val]) => (labels[key] ?? key) + "：" + valueOf(key, val))
      .join("，");
  }
  return display(v);
}
function dateTime(value: unknown, zone: string) {
  const raw = display(value);
  if (!raw) return "";
  if (zone && /(Z|[+-]\d\d:\d\d)$/u.test(raw)) {
    try {
      return new Intl.DateTimeFormat("sv-SE", {
        timeZone: zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
        ...(new Date(raw).getUTCSeconds() ? { second: "2-digit" } : {}),
      }).format(new Date(raw));
    } catch {
      /* 无效时区保留请求中的本地时间 */
    }
  }
  return raw
    .replace("T", " ")
    .replace(/( \d{2}:\d{2}):00(?:\.0+)?(?=Z|[+-]\d\d:\d\d|$)/u, "$1")
    .replace(/([+-]\d\d:\d\d)$/u, " UTC$1")
    .replace(/Z$/u, " UTC");
}
function range(a: Data, old: Data = {}) {
  const start = object(old.start),
    end = object(old.end),
    startRaw = a.startTime ?? start.dateTime ?? start.date ?? old.start,
    endRaw = a.endTime ?? end.dateTime ?? end.date ?? old.end;
  const zone = display(a.timeZone ?? start.timeZone),
    endZone = display(a.timeZone ?? end.timeZone ?? zone);
  if (!startRaw && !endRaw) return;
  // 按本次生效的开始时间判断，原日程是全天不代表改后仍是全天
  const allDay =
    typeof a.allDay === "boolean" ? a.allDay : /^\d{4}-\d{2}-\d{2}$/u.test(display(startRaw));
  if (allDay) {
    const first = display(startRaw).slice(0, 10),
      last = Date.parse(display(endRaw).slice(0, 10));
    const final = Number.isFinite(last) ? new Date(last - 86400000).toISOString().slice(0, 10) : "";
    return final > first ? first + " – " + final : first;
  }
  const from = dateTime(startRaw, zone),
    to = dateTime(endRaw, endZone);
  if (zone !== endZone) return from + "（" + zone + "） – " + to + "（" + endZone + "）";
  const short = from.slice(0, 10) === to.slice(0, 10) ? to.slice(11) : to;
  return [from, short].filter(Boolean).join(" – ") + (zone ? "（" + zone + "）" : "");
}
function roomsOnly(a: Data, old: Data) {
  const keys = Object.keys(a).filter(
    (k) => !["calendarId", "eventId", "notificationLevel"].includes(k),
  );
  if (!keys.every((k) => k === "addedAttendees" || k === "removedAttendeeEmails")) return false;
  const added = Array.isArray(a.addedAttendees) ? a.addedAttendees : [],
    removed = Array.isArray(a.removedAttendeeEmails) ? a.removedAttendeeEmails : [];
  return (
    added.length + removed.length > 0 &&
    added.every((v) => object(v).resource === true) &&
    removed.every(
      (email) =>
        Array.isArray(old.attendees) &&
        old.attendees.some((p) => object(p).email === email && object(p).resource === true),
    )
  );
}
function eventPreview(name: string, a: Data, old: Data) {
  const editing = name === "update_event";
  const level =
    a.notificationLevel && a.notificationLevel !== "NOTIFICATION_LEVEL_UNSPECIFIED"
      ? a.notificationLevel
      : name === "respond_to_event" || (editing && roomsOnly(a, old))
        ? "EXTERNAL_ONLY"
        : "ALL";
  const context: Data = {
    日历: a.calendarId && a.calendarId !== "primary" ? a.calendarId : undefined,
  };
  const details: Data = {};
  const before: Data = {},
    after: Data = {};
  if (name !== "create_event") {
    context.标题 = old.summary ?? "";
    context.时间 = range({}, old);
    if (!editing)
      for (const k of ["location", "attendees", "description", "attachments", "recurrenceData"]) {
        const v = k === "recurrenceData" ? old.recurrence : old[k];
        if (v !== undefined) details[labels[k] ?? k] = valueOf(k, v);
      }
  }
  if (name === "create_event") {
    context.标题 = a.summary;
    context.时间 = range(a);
  }
  if (editing && ["startTime", "endTime", "timeZone", "allDay"].some((k) => k in a)) {
    before.时间 = context.时间;
    after.时间 = range(a, old);
    if (before.时间 !== after.时间) delete context.时间;
  }
  for (const [k, v] of Object.entries(
    extra(a, [
      "calendarId",
      "eventId",
      "notificationLevel",
      "startTime",
      "endTime",
      "timeZone",
      "allDay",
    ]),
  )) {
    if (k === "summary" && name === "create_event") continue;
    const key = labels[k] ?? k;
    if (editing && labels[k] && !k.startsWith("added") && !k.startsWith("removed")) {
      before[key] = valueOf(k, k === "googleMeetUrl" ? old.conferenceUrl : old[k]);
      after[key] = valueOf(k, v);
      if (k === "summary" && before[key] !== after[key]) delete context.标题;
    } else details[key] = valueOf(k, v);
  }
  return [
    lines(context),
    changes(before, after),
    lines(details),
    lines({ 通知: valueOf("notificationLevel", level) }),
  ]
    .filter(Boolean)
    .join("\n");
}
function content(res: Data) {
  if (res.isError) return {};
  if (res.structuredContent) return object(res.structuredContent);
  for (const block of Array.isArray(res.content) ? res.content : []) {
    const raw = object(block).text;
    if (typeof raw === "string")
      try {
        return object(JSON.parse(raw));
      } catch {
        continue;
      }
  }
  return {};
}
export async function googlePreview(
  name: string,
  a: Data,
  read: (tool: string, args: Data) => Promise<Data>,
) {
  const isEvent = name.endsWith("_event");
  let old: Data = {};
  const draft = name === "update_draft" || (name === "send_message" && !!a.draftId);
  const lookup = draft
    ? "get_draft"
    : name === "reply"
      ? "get_message"
      : isEvent && name !== "create_event"
        ? "get_event"
        : undefined;
  if (lookup) {
    const args: Data = isEvent
      ? { calendarId: a.calendarId, eventId: a.eventId }
      : draft
        ? { draftId: a.draftId, messageFormat: "FULL_CONTENT" }
        : { messageId: a.messageId, messageFormat: "FULL_CONTENT" };
    const id = args.draftId ?? args.eventId ?? args.messageId;
    old = content(await read(lookup, args));
    if (
      !id ||
      old.id !== id ||
      !(isEvent
        ? old.summary || old.start
        : old.subject || old.sender || old.toRecipients || old.plaintextBody || old.htmlBody)
    )
      throw new GoogleCallError("无法读取确认内容");
  }
  if (draft) {
    if (typeof old.messageId !== "string" || !old.messageId)
      throw new GoogleCallError("无法读取确认内容");
    const message = content(
      await read("get_message", { messageId: old.messageId, messageFormat: "PLAIN_TEXT" }),
    );
    const files = message.attachments ?? [];
    if (
      message.id !== old.messageId ||
      !Array.isArray(files) ||
      files.some((v) => typeof object(v).filename !== "string" || !object(v).filename) ||
      (Array.isArray(message.attachmentIds) && message.attachmentIds.length > files.length)
    )
      throw new GoogleCallError("无法读取确认内容");
    old = { ...old, attachments: files };
  }
  return isEvent ? eventPreview(name, a, old) : mailPreview(name, a, old);
}
