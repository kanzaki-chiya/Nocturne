import { expect, it, vi } from "vitest";
import { googlePreview } from "../src/google-preview.js";
const original = {
  id: "e",
  summary: "设计评审",
  start: { dateTime: "2026-12-24T10:00:00", timeZone: "Asia/Shanghai" },
  end: { dateTime: "2026-12-24T11:00:00", timeZone: "Asia/Shanghai" },
  location: "二楼会议室",
  attendees: [{ email: "room@example.com", resource: true }, { email: "a@example.com" }],
};
const read = async () => ({ structuredContent: original });
it("修改日程只展示变更和实际通知，隐藏内部字段", async () => {
  const result = await googlePreview(
    "update_event",
    {
      eventId: "e",
      calendarId: "primary",
      summary: original.summary,
      location: "三楼会议室",
      removedAttendeeEmails: ["a@example.com"],
      unknownFlag: "future",
    },
    read,
  );
  expect(result).toContain("地点：二楼会议室 → 三楼会议室");
  expect(result).toContain("时间：2026-12-24 10:00 – 11:00（Asia/Shanghai）");
  expect(result).toContain("通知：所有参与人");
  expect(result).toContain("移除的参与人：a@example.com");
  expect(result).toContain("unknownFlag：future");
  expect(result).not.toMatch(/eventId|primary|T10:|ALL|room@|设计评审 →/u);
});
it("会议室更新只通知外部参与人，显式选择优先", async () => {
  const args = {
    eventId: "e",
    calendarId: "team",
    addedAttendees: [{ email: "b@example.com", resource: true }],
    removedAttendeeEmails: ["room@example.com"],
  };
  const result = await googlePreview("update_event", args, read);
  expect(result).toContain("日历：team");
  expect(result).toContain("通知：仅外部参与人");
  expect(
    await googlePreview("update_event", { ...args, notificationLevel: "NONE" }, read),
  ).toContain("通知：不通知");
  expect(await googlePreview("update_event", { ...args, summary: "团队评审" }, read)).toContain(
    "通知：所有参与人",
  );
});
it("全天排除结束日，跨午夜展示两个日期，提醒、重复与回复使用中文", async () => {
  const data = {
    startTime: "2026-12-24T22:00:00",
    endTime: "2026-12-25T02:00:00",
    timeZone: "Asia/Shanghai",
    overrideReminders: [{ method: "email", minutes: 10 }],
    visibility: "private",
    recurrenceData: ["RRULE:FREQ=WEEKLY;BYDAY=TH"],
  };
  const a = await googlePreview("create_event", data, read);
  expect(a).toContain("2026-12-24 22:00 – 2026-12-25 02:00");
  expect(a).toContain("提前 10 分钟");
  expect(a).toContain("每周");
  expect(a).toContain("私密");
  const b = await googlePreview("create_event", { ...data, allDay: true }, read);
  expect(b).toContain("时间：2026-12-24\n");
  expect(b).not.toContain("12-25");
  expect(
    await googlePreview("respond_to_event", { eventId: "e", responseStatus: "tentative" }, read),
  ).toContain("回复状态：暂定");
});
it.each(["send_message", "update_draft"])("已有草稿 %s 校验附件回读和空附件", async (name) => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce({ structuredContent: { id: "d", subject: "计划", messageId: "m" } })
    .mockResolvedValueOnce({ structuredContent: { id: "m", attachments: [] } });
  const args = { draftId: "d", body: "新内容" };
  const a = await googlePreview(name, args, fetch);
  expect(a).toContain("附件：—");
  expect(fetch).toHaveBeenLastCalledWith("get_message", {
    messageId: "m",
    messageFormat: "PLAIN_TEXT",
  });
  for (const result of [
    { isError: true },
    { structuredContent: { id: "other" } },
    { structuredContent: { id: "m", attachments: [{}] } },
  ]) {
    fetch
      .mockResolvedValueOnce({ structuredContent: { id: "d", subject: "计划", messageId: "m" } })
      .mockResolvedValueOnce(result);
    await expect(googlePreview(name, args, fetch)).rejects.toThrow("无法读取确认内容");
  }
});
it("回读时间按日程时区转换，不吞掉偏移中的分钟", async () => {
  const detail = await googlePreview("delete_event", { eventId: "e" }, async () => ({
    structuredContent: {
      ...original,
      start: { dateTime: "2026-12-24T02:00:00Z", timeZone: "Asia/Shanghai" },
      end: { dateTime: "2026-12-24T03:00:00Z", timeZone: "Asia/Shanghai" },
    },
  }));
  expect(detail).toContain("2026-12-24 10:00 – 11:00（Asia/Shanghai）");
  expect(
    await googlePreview(
      "create_event",
      { startTime: "2026-12-24T10:20:15+08:00", endTime: "2026-12-24T11:00:00+08:00" },
      read,
    ),
  ).toContain("10:20:15 UTC+08:00 – 11:00 UTC+08:00");
});
it("回复全部显示原收件人和抄送，显式收件人优先", async () => {
  const originalMail = async () => ({
    structuredContent: {
      id: "m",
      subject: "评审",
      sender: "a@example.com",
      toRecipients: ["b@example.com"],
      ccRecipients: ["c@example.com"],
    },
  });
  const args = { messageId: "m", replyAll: true, body: "好的" };
  expect(await googlePreview("reply", args, originalMail)).toContain(
    "收件人：a@example.com、b@example.com\n抄送：c@example.com",
  );
  expect(await googlePreview("reply", { ...args, to: ["d@example.com"] }, originalMail)).toContain(
    "收件人：d@example.com\n抄送：c@example.com",
  );
});
it("全天日程改成具体时刻时显示时刻，仍为全天时只写日期", async () => {
  const allDay = async () => ({
    structuredContent: {
      id: "e",
      summary: "出差",
      start: { date: "2026-12-24" },
      end: { date: "2026-12-25" },
    },
  });
  const timed = await googlePreview(
    "update_event",
    {
      eventId: "e",
      startTime: "2026-12-24T10:00:00",
      endTime: "2026-12-24T11:00:00",
      timeZone: "Asia/Shanghai",
    },
    allDay,
  );
  expect(timed).toContain("时间：2026-12-24 → 2026-12-24 10:00 – 11:00（Asia/Shanghai）");
  expect(await googlePreview("delete_event", { eventId: "e" }, allDay)).toContain(
    "时间：2026-12-24\n",
  );
});
it("修改草稿重新提供同名附件时仍显示附件一行", async () => {
  const read = async (tool: string) => ({
    structuredContent:
      tool === "get_draft"
        ? { id: "d", messageId: "m", subject: "计划", plaintextBody: "旧" }
        : { id: "m", attachments: [{ filename: "计划.pdf" }] },
  });
  const detail = await googlePreview(
    "update_draft",
    { draftId: "d", body: "新", attachments: [{ filename: "计划.pdf" }] },
    read,
  );
  expect(detail).toContain("附件：计划.pdf");
  expect(detail).not.toContain("附件：计划.pdf →");
});
it("全天日程起止同日时只写这一天", async () => {
  const detail = await googlePreview(
    "create_event",
    { summary: "休假", allDay: true, startTime: "2026-12-24", endTime: "2026-12-24" },
    read,
  );
  expect(detail).toContain("时间：2026-12-24\n");
});
it("新邮件不显示编号，不能遗漏新增参数", async () => {
  const body = await googlePreview(
    "send_message",
    { replyThreadId: "xyz", replyToMessageId: "abc", includeSignature: true, custom: "新值" },
    read,
  );
  expect(body).toContain("附上签名：是");
  expect(body).toContain("custom：新值");
  expect(body).not.toMatch(/xyz|abc|includeSignature/u);
});
