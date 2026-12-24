import type { PermissionSubject, QuestionAnswer, QuestionItem } from "../../protocol/index.js";
import { visibleText } from "./format.js";
import { CHAT_TEXTS, OPERATIONS, OTHER_OPERATION, SESSION_ACTIONS } from "./texts.js";

/** 确认和提问的文字。确认用的是电脑卡片的同一份 `subjects`，一个字都不省略。 */

interface Section {
  /** 程序写的操作名 */
  heading: string;
  /** 标题里的会话名 */
  name?: string | undefined;
  body: string;
}

/** 正文的换行照常换行。命令的换行会改变含义，要标出来。 */
const prose = (value: string) =>
  value.replace(/\r\n?/g, "\n").split("\n").map(visibleText).join("\n");

function section(subject: PermissionSubject, title: string | undefined): Section {
  const { kind, target, detail = "" } = subject;
  if (subject.builtinAccess === "write")
    return { heading: subject.builtinAction ?? OTHER_OPERATION, body: prose(detail || target) };
  if (kind === "session") {
    const at = target.indexOf(":");
    const action = target.slice(0, at);
    const heading = SESSION_ACTIONS[action] ?? `会话 ${visibleText(action)}`;
    if (action === "start") return { heading, body: prose(detail || target.slice(at + 1)) };
    const name = title ?? target.slice(at + 1);
    const lines = prose(detail).split("\n");
    // 首行就是标题里的会话名时不重复
    if (lines[0]?.trim() === visibleText(name).trim()) lines.shift();
    return { heading, name: visibleText(name), body: lines.join("\n") };
  }
  const heading = OPERATIONS[kind] ?? OTHER_OPERATION;
  if (kind === "schedule" || kind === "assistant")
    return { heading, body: [prose(target), prose(detail)].filter(Boolean).join("\n") };
  const resolved =
    subject.resolved !== undefined && subject.resolved !== target
      ? ` → ${visibleText(subject.resolved)}`
      : "";
  const shell = kind === "shell" ? `${visibleText(subject.shell ?? "shell")} › ` : "";
  const app = kind === "app" && subject.app ? `${visibleText(subject.app.name ?? "")} ` : "";
  return {
    heading,
    body: [
      `${shell}${app}${visibleText(target)}${resolved}`,
      detail === target ? "" : prose(detail),
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

export interface ApprovalText {
  /** 末尾带编号 */
  numbered: string;
  /** 配按钮用的 Markdown。内容放在代码块里按原样显示；放不进代码块时没有这一项。 */
  markdown?: string | undefined;
}

export function approvalText(
  subjects: readonly PermissionSubject[],
  titles: ReadonlyMap<string, string>,
  literal: (text: string) => string = (text) => text,
): ApprovalText {
  const sections = subjects.map((subject) => {
    const { heading, name, body } = section(
      subject,
      titles.get(subject.target.slice(subject.target.indexOf(":") + 1)),
    );
    return { heading: literal(heading), name: name && literal(name), body: literal(body) };
  });
  if (sections.length === 0) sections.push({ heading: OTHER_OPERATION, name: undefined, body: "" });
  const numbered = sections
    .map(({ heading, name, body }) => {
      const title = name ? `${heading}「${name}」` : heading;
      return body ? `${title}：\n${body}` : title;
    })
    .join("\n\n");
  const blocks = sections.map(({ heading, name, body }) => {
    const content = [name, body].filter(Boolean).join("\n");
    return content ? `${heading}\n\n\`\`\`\n${content}\n\`\`\`` : heading;
  });
  const fits = sections.every(({ name = "", body }) => !`${name}${body}`.includes("```"));
  return {
    numbered: `${numbered}\n\n1 ${CHAT_TEXTS.allow}\n2 ${CHAT_TEXTS.deny}`,
    ...(fits ? { markdown: blocks.join("\n\n") } : {}),
  };
}

export function questionText(item: QuestionItem): string {
  const options = item.options ?? [];
  return [
    item.question.trim(),
    ...(options.length > 0
      ? [
          "",
          ...options.map(
            ({ label, description }, index) =>
              `${index + 1} ${label}${description ? `：${description}` : ""}`,
          ),
          ...(item.multiSelect ? [CHAT_TEXTS.multiple] : []),
        ]
      : []),
  ].join("\n");
}

const MAX_ANSWER = 2000;

/** 有选项时纯数字按编号算，其他文字按自由回答算 */
export function parseAnswer(item: QuestionItem, reply: string): QuestionAnswer | { error: string } {
  const text = reply.trim();
  const options = item.options ?? [];
  if (options.length > 0) {
    const tokens = text
      .normalize("NFKC")
      .split(/[\s,、;]+/)
      .filter(Boolean);
    if (tokens.every((token) => /^\d+$/.test(token))) {
      const picked = [...new Set(tokens.map(Number))].map((number) => options[number - 1]?.label);
      if (picked.includes(undefined) || (!item.multiSelect && picked.length !== 1))
        return { error: CHAT_TEXTS.invalidOption };
      return { selected: picked.filter((label) => label !== undefined) };
    }
    if (item.allowText === false) return { error: CHAT_TEXTS.invalidOption };
  }
  if (text.length > MAX_ANSWER) return { error: CHAT_TEXTS.answerTooLong };
  return { selected: [], text };
}

/** `1` 允许一次，`2` 拒绝，其他文字不是答复 */
export function parseApproval(reply: string): boolean | undefined {
  const text = reply.normalize("NFKC").trim();
  return text === "1" ? true : text === "2" ? false : undefined;
}
