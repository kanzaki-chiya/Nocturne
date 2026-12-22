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
function display(value: unknown): string {
  if (Array.isArray(value)) return value.map(display).join(", ");
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
    return String(value);
  return JSON.stringify(value);
}
function lines(data: Data) {
  return Object.entries(data)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => k + "：" + (display(v) || "—"))
    .join("\n");
}
function mail(a: Data) {
  const files = Array.isArray(a.attachments)
    ? a.attachments.map((v) => object(v).filename ?? object(v).id ?? "—")
    : undefined;
  return lines({
    发件人: a.sender,
    收件人: a.to ?? a.toRecipients ?? [],
    抄送: a.cc ?? a.ccRecipients ?? [],
    密送: a.bcc ?? a.bccRecipients ?? [],
    主题: a.subject ?? "",
    附件: files,
    正文: a.body ?? a.plaintextBody ?? (a.htmlBody ? undefined : ""),
    HTML: typeof a.htmlBody === "string" ? plain(a.htmlBody) : undefined,
    replyAll: a.replyAll,
    includeSignature: a.includeSignature,
    replyToMessageId: a.replyToMessageId,
    replyThreadId: a.replyThreadId,
  });
}
function date(value: unknown) {
  const v = object(value);
  return v.dateTime ?? v.date ?? value;
}
function participants(value: unknown) {
  if (!Array.isArray(value)) return value;
  return value.map((v: unknown) => {
    const person = object(v);
    if (!person.email) return v;
    return [person.displayName, person.email, person.resource ? "resource" : undefined]
      .filter(Boolean)
      .join(" ");
  });
}
function event(a: Data) {
  const {
    summary,
    start,
    end,
    startTime,
    endTime,
    timeZone,
    location,
    attendeeEmails,
    attendees,
    description,
    addedAttendees,
    ...rest
  } = a;
  return lines({
    标题: summary,
    开始: date(startTime ?? start),
    结束: date(endTime ?? end),
    时区:
      timeZone ??
      (object(end).timeZone && object(end).timeZone !== object(start).timeZone
        ? [object(start).timeZone, object(end).timeZone]
        : object(start).timeZone),
    地点: location,
    参与人: participants(attendees ?? attendeeEmails),
    addedAttendees: participants(addedAttendees),
    ...(attendees && attendeeEmails ? { attendeeEmails } : {}),
    说明: description,
    ...Object.fromEntries(
      Object.entries(rest).filter(
        ([key]) => !["id", "created", "updated", "htmlLink", "creator"].includes(key),
      ),
    ),
  });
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
  if (isEvent) {
    const level =
      a.notificationLevel && a.notificationLevel !== "NOTIFICATION_LEVEL_UNSPECIFIED"
        ? a.notificationLevel
        : name === "respond_to_event"
          ? "EXTERNAL_ONLY"
          : name === "update_event"
            ? "仅修改会议室时为 EXTERNAL_ONLY，其他为 ALL"
            : "ALL";
    return [
      lookup ? event(old) : "",
      event({
        ...a,
        ...(name === "create_event" && !a.timeZone ? { timeZone: "自动" } : {}),
        notificationLevel: undefined,
      }),
      lines({ 通知: level }),
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  if (draft && name === "send_message") return mail(old);
  if (name === "update_draft") {
    const merged: Data = { ...old, attachments: [] };
    if (a.body || a.htmlBody) {
      delete merged.plaintextBody;
      delete merged.htmlBody;
    }
    for (const [k, v] of Object.entries(a)) if (display(v)) merged[k] = v;
    return [mail(old), mail(merged)].join("\n\n→\n\n");
  }
  if (name === "reply")
    return [mail(old), mail({ ...a, to: a.to ?? old.sender, subject: old.subject })].join(
      "\n\n→\n\n",
    );
  return mail(a);
}
