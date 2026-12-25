import { StrictMode, useState } from "react";
import { webcrypto } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ReadAttachmentResult } from "@nocturne/core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi, type Mock } from "vitest";
import {
  createSessionView,
  reduceSessionView,
  replaySessionView,
  type AssistantEntry,
  type DurableEvent,
  type ImageAttachment,
  type PendingPermission,
  type PendingQuestion,
  type PermissionOption,
  type PermissionReply,
  type RuntimeEvent,
  type SessionView,
  type ToolEntry,
  type TurnChanges,
  type TurnEndReason,
  type UserEntry,
} from "@nocturne/core/protocol";
import type { RpcSession } from "@nocturne/rpc/client";

import {
  Conversation,
  QuestionCard,
  type ConversationProps,
  type FileLinkHooks,
  type ReadOnlyConversationProps,
} from "../src/Conversation";
import { Composer } from "../src/Composer";
import { useQuestionComposerLayout } from "../src/card-focus";
import { createAttachmentImageSource } from "../src/attachment-images";
import { collectElementMatchRanges, findConversationMatches } from "../src/conversation-find";

import { displayPart } from "../src/assistant-history";
const imageData = new Uint8Array([1, 2, 3]);
it("助理将定时消息和无轮次提醒放在正确位置，旧段只读且顶部滚动加载", () => {
  const time = new Date(2026, 11, 18, 8).toISOString();
  const view = createSessionView();
  const old = createSessionView();
  const user: UserEntry = {
    kind: "user",
    key: "u",
    turnId: "t",
    seq: 2,
    content: [{ type: "text", text: "private instructions" }],
    schedule: { kind: "briefing", taskId: "daily", trigger: "schedule", scheduledAt: time },
  };
  view.entries.push(user, {
    ...user,
    key: "u2",
    seq: 5,
    schedule: undefined,
    origin: "schedule",
    content: [{ type: "text", text: "任务回报" }],
  });
  view.assistantRecords = [
    {
      type: "assistant.notified",
      sessionId: "a",
      seq: 3,
      time,
      payload: { title: "到期", body: "完整正文" },
    } as Extract<DurableEvent, { type: "assistant.notified" }>,
  ];
  old.entries.push({
    ...user,
    schedule: undefined,
    content: [{ type: "text", text: "第一段内容" }],
  });
  const current = { assistantId: "a", sessionId: "a", part: 2, createdAt: time };
  const load = vi.fn(async () => undefined);
  const { container } = mount(displayPart(view), {
    onResubmit: vi.fn(),
    assistantHistory: {
      current,
      load,
      error: undefined,
      hit: null,
      times: undefined,
      parts: [
        {
          part: { ...current, sessionId: "old", part: 1 },
          times: new Map(),
          session: { readOnly: true, id: "old", readAttachment: vi.fn() },
          view: old,
        },
      ],
    },
  });
  const text = container.textContent;
  expect(text).toMatch(/第一段内容.*12-18.*每日简报 · 08:00.*到期\s*完整正文.*任务回报/s);
  expect(text).not.toContain("private instructions");
  const part = container.querySelector(".assistant-part");
  expect(
    part?.querySelector('[aria-label*="编辑"],[aria-label*="回退"],[aria-label*="重发"]'),
  ).toBeNull();
  fireEvent.wheel(screen.getByRole("region", { name: "会话消息" }), { deltaY: -10 });
  expect(load).toHaveBeenCalledOnce();
});

it("助理旧段与当前段同一规则：每个用户输入之后只有最后一条有文字的回复带复制和时间", () => {
  const time = new Date(2026, 11, 18, 8).toISOString();
  const reply = (key: string, seq: number, text: string): AssistantEntry => ({
    kind: "assistant",
    key,
    turnId: "t",
    messageId: key,
    seq,
    time,
    text,
    reasoning: "",
    toolCalls: [],
    model: { provider: "test", model: "cheap" },
    usage: undefined,
    finishReason: text === "" ? "tool_calls" : "stop",
  });
  const user: UserEntry = {
    kind: "user",
    key: "u",
    turnId: "t",
    seq: 1,
    content: [{ type: "text", text: "查一下" }],
  };
  const entries = [
    user,
    reply("a1", 2, ""),
    reply("a2", 4, "中间说明"),
    reply("a3", 6, "最终回复"),
  ];
  const old = createSessionView();
  old.entries.push(...entries);
  const view = createSessionView();
  view.entries.push(...entries.map((entry) => ({ ...entry, key: "c-" + entry.key })));
  const current = { assistantId: "a", sessionId: "a", part: 2, createdAt: time };
  const { container } = mount(view, {
    onResubmit: vi.fn(),
    assistantHistory: {
      current,
      load: vi.fn(async () => undefined),
      error: undefined,
      hit: null,
      times: undefined,
      parts: [
        {
          part: { ...current, sessionId: "old", part: 1 },
          times: new Map(),
          session: { readOnly: true, id: "old", readAttachment: vi.fn() },
          view: old,
        },
      ],
    },
  });
  const part = container.querySelector(".assistant-part");
  if (!(part instanceof HTMLElement)) throw new Error("缺少旧段");
  const groups = within(part).getAllByRole("group", { name: "回复操作" });
  expect(groups).toHaveLength(1);
  expect(groups[0]?.closest("article")?.textContent).toContain("最终回复");
  const all = screen.getAllByRole("group", { name: "回复操作" });
  expect(all).toHaveLength(2);
  expect(
    all.filter((group) => !part.contains(group))[0]?.closest("article")?.textContent,
  ).toContain("最终回复");
});

it("桌面与手机共用工具行：子代理准入拒绝收起为未启动，展开保留原因", () => {
  const view = createSessionView();
  view.entries = [
    {
      kind: "tool",
      key: "rejected",
      turnId: "t",
      seq: 1,
      callId: "c",
      name: "task",
      status: "error",
      input: { task: "检查文件", profile: "default", preset: "explore" },
      subjects: [],
      permission: undefined,
      resolution: undefined,
      liveOutput: "",
      result: {
        status: "error",
        durationMs: 1,
        output: undefined,
        truncated: false,
        spillPath: undefined,
        modelContent: "technical admission reason",
        error: { code: "subagent_concurrency", message: "technical admission reason" },
      },
    },
  ];
  const { container } = mount(view);
  expect(screen.getByText("未启动")).toBeTruthy();
  expect(container.querySelector(".tool-res.err")).toBeNull();
  expect(container.querySelector(".subagent-badge")?.textContent).toBe("explore");
  expect(container.textContent).not.toContain("default");
  expect(container.textContent).not.toContain("technical admission reason");
  const summary = container.querySelector("summary");
  if (!summary) throw new Error("missing tool summary");
  fireEvent.click(summary);
  expect(container.textContent).toContain("technical admission reason");
});
const historyImage: ImageAttachment = {
  type: "image",
  file: "history.png",
  label: "历史截图",
  mimeType: "image/png",
  bytes: 3,
  sha256: "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
  source: "paste",
};

const visibilityObservers: {
  callback: IntersectionObserverCallback;
  root: Element | Document | null;
  observe: Mock;
  disconnect: Mock;
}[] = [];

beforeEach(() => {
  visibilityObservers.length = 0;
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = vi.fn(() => "blob:history");
      static override revokeObjectURL = vi.fn();
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
      constructor(callback: IntersectionObserverCallback, options: IntersectionObserverInit) {
        visibilityObservers.push({
          callback,
          root: options.root ?? null,
          observe: this.observe,
          disconnect: this.disconnect,
        });
      }
    },
  );
});

function enterViewport(index = 0, isIntersecting = true) {
  const observer = visibilityObservers[index];
  if (!observer) throw new Error("缺少图片可视区观察器");
  act(() => {
    observer.callback(
      [{ isIntersecting } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
  });
}

function imageView(attachments = [historyImage]) {
  const view = createSessionView();
  view.entries = [
    {
      kind: "user",
      key: "history-user",
      seq: 1,
      turnId: "history-turn",
      content: [{ type: "text", text: "看图" }],
      attachments,
    },
  ];
  return view;
}

it("插话消息按普通用户消息显示，不带「插话」标签（ADR-0070）", () => {
  const view = createSessionView();
  view.entries = [
    {
      kind: "user",
      key: "u1",
      seq: 1,
      turnId: "t",
      content: [{ type: "text", text: "做个页面" }],
      attachments: [],
    },
    {
      kind: "user",
      key: "u2",
      seq: 3,
      turnId: "t",
      content: [{ type: "text", text: "改成蓝色" }],
      steer: true,
      attachments: [],
    },
  ];
  const rendered = mount(view);
  expect(screen.getByText("改成蓝色")).toBeTruthy();
  expect(rendered.container.querySelectorAll(".u-steer")).toHaveLength(0);
  expect(rendered.container.textContent).not.toContain("插话");
  expect(screen.getAllByText("做个页面")).toHaveLength(1);
});

it("复制用户消息后按钮 aria-label 变成「已复制」", async () => {
  const writeText = vi.fn(async (_text: string) => undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const view = createSessionView();
  view.entries = [
    {
      kind: "user",
      key: "u1",
      seq: 1,
      turnId: "t",
      content: [{ type: "text", text: "你好" }],
      attachments: [],
    },
  ];
  mount(view);
  const copy = screen.getByRole("button", { name: "复制" });
  expect(copy.getAttribute("title")).toBe("复制");
  fireEvent.click(copy);
  await waitFor(() => expect(copy.getAttribute("aria-label")).toBe("已复制"));
  expect(copy.getAttribute("title")).toBe("已复制");
});

it("用户技能小标签使用日志快照，展开正文，工具行显示已加载", () => {
  const view = createSessionView();
  const loaded = tool({ name: "skill", input: { name: "alpha" } });
  if (!loaded.result) throw new Error("fixture 缺少结果");
  loaded.result.output = { name: "alpha" };
  loaded.result.modelContent = "技能 alpha 已加载";
  view.entries = [
    {
      kind: "user",
      key: "skill-user",
      seq: 1,
      turnId: "t",
      content: [
        { type: "text", text: "/alpha file" },
        { type: "text", text: '<skill name="alpha">快照正文</skill>' },
      ],
      skill: { name: "alpha", body: "快照正文" },
      attachments: [],
    },
    loaded,
  ];
  const rendered = mount(view);
  expect(rendered.container.querySelector(".u-text")?.textContent).toBe("alpha file");
  const label = screen.getByRole("button", { name: "alpha" });
  expect(label.querySelector("svg")).not.toBeNull();
  expect(label.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(label);
  expect(rendered.container.querySelector(".mode-body")?.textContent).toBe("快照正文");
  expect(screen.getByText("已加载")).toBeTruthy();
});

it("任务清单成功工具行显示快照、进度与全部完成或清空，不显示 JSON", () => {
  const view = createSessionView();
  const entry = tool({ name: "todo_write", input: { items: [] } });
  if (!entry.result) throw new Error("fixture 缺少结果");
  entry.result.output = {
    items: [
      { text: "第一项", status: "completed" },
      { text: "正在做", status: "in_progress" },
      { text: "待办", status: "pending" },
    ],
  };
  view.entries = [entry];
  const rendered = mount(view);
  expect(screen.getByText("任务清单")).toBeTruthy();
  expect(screen.getByText("正在：正在做").className).toContain("tool-dir");
  expect(screen.getByTitle("1/3，正在：正在做")).toBeTruthy();
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("1");
  fireEvent.click(screen.getByLabelText("工具详细信息"));
  expect(screen.getAllByRole("listitem")).toHaveLength(3);
  expect(rendered.container.querySelector(".todo-in_progress .todo-text")?.textContent).toBe(
    "正在做",
  );
  expect(screen.queryByRole("button", { name: "详情" })).toBeNull();
  entry.result.output = { items: [{ text: "第一项", status: "completed" }] };
  view.revision++;
  rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
  expect(screen.getByTitle("1/1，全部完成").className).toContain("todo-complete");
  entry.result.output = { items: [] };
  view.revision++;
  rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
  expect(screen.getByText("清空任务清单")).toBeTruthy();
});

it("失败的任务清单工具沿用普通错误与详情", () => {
  const view = createSessionView();
  view.entries = [{ ...failedTool("tool_error", "清单写入失败"), name: "todo_write" }];
  mount(view);
  fireEvent.click(screen.getByLabelText("工具详细信息"));
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(screen.getByRole("button", { name: "详情" })).toBeTruthy();
});

describe("斜杠委派行内标记", () => {
  function delegateView(
    text: string,
    extra: Partial<Extract<SessionView["entries"][number], { kind: "user" }>> = {},
  ) {
    const view = createSessionView();
    view.entries = [
      {
        kind: "user",
        key: "delegate-user",
        seq: 1,
        turnId: "t",
        content: [
          { type: "text", text },
          { type: "text", text: "给模型的委派指令" },
        ],
        delegate: { agent: "claude2", task: "看一下 README 写了什么，用三句话总结" },
        ...extra,
      },
    ];
    return view;
  }

  it("正文开头的 /agent 渲染成行内标记，不再有折叠块，其余正文完整", () => {
    const rendered = mount(delegateView("/claude2 看一下 README 写了什么，用三句话总结"));
    const bubble = rendered.container.querySelector(".u-bubble");
    expect(bubble?.querySelector("details")).toBeNull();
    const tag = rendered.container.querySelector(".delegate-ref");
    expect(tag?.textContent).toBe("/claude2");
    expect(tag?.getAttribute("title")).toBe("委派给外部 agent claude2");
    expect(tag?.getAttribute("aria-label")).toBe("委派给外部 agent claude2");
    expect(rendered.container.querySelector(".u-text")?.textContent).toBe(
      "/claude2 看一下 README 写了什么，用三句话总结",
    );
    expect(screen.queryByText("给模型的委派指令")).toBeNull();
  });

  it("正文不以 /agent 开头时在前面补一个标记", () => {
    const rendered = mount(delegateView("看一下 README"));
    const text = rendered.container.querySelector(".u-text");
    expect(text?.firstElementChild?.className).toBe("delegate-ref");
    expect(text?.firstElementChild?.textContent).toBe("/claude2");
    expect(text?.textContent).toBe("/claude2 看一下 README");
    expect(rendered.container.querySelector(".u-bubble details")).toBeNull();
  });

  it("大小写不同的 /Claude2 也识别为标记并保留用户原样", () => {
    const rendered = mount(delegateView("/Claude2 总结"));
    const tags = rendered.container.querySelectorAll(".delegate-ref");
    expect(tags).toHaveLength(1);
    expect(tags[0]?.textContent).toBe("/Claude2");
    expect(rendered.container.querySelector(".u-text")?.textContent).toBe("/Claude2 总结");
  });

  it("同时带 @文件 引用时两种标记各自渲染", () => {
    const rendered = mount(
      delegateView("/claude2 看 @src/a.ts 这里", {
        content: [
          { type: "text", text: "/claude2 看 @src/a.ts 这里" },
          { type: "text", text: "（a.ts 快照内容）" },
          { type: "text", text: "给模型的委派指令" },
        ],
        fileRefs: [
          {
            path: "src/a.ts",
            kind: "file",
            chars: 10,
            lines: 36,
            totalLines: 120,
            truncated: false,
          },
        ],
      }),
    );
    expect(rendered.container.querySelector(".delegate-ref")?.textContent).toBe("/claude2");
    expect(rendered.container.querySelector(".ref")?.textContent).toBe("@src/a.ts");
    expect(rendered.container.querySelector(".u-text")?.textContent).toBe(
      "/claude2 看 @src/a.ts 这里",
    );
  });

  it("技能消息仍保留可展开的折叠块且没有委派标记", () => {
    const view = createSessionView();
    view.entries = [
      {
        kind: "user",
        key: "skill-user",
        seq: 1,
        turnId: "t",
        content: [
          { type: "text", text: "/alpha file" },
          { type: "text", text: '<skill name="alpha">快照正文</skill>' },
        ],
        skill: { name: "alpha", body: "快照正文" },
      },
    ];
    const rendered = mount(view);
    expect(rendered.container.querySelector(".u-bubble button.input-label")).not.toBeNull();
    expect(rendered.container.querySelector(".delegate-ref")).toBeNull();
  });

  it("复制按钮复制包含 /claude2 的原始正文", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    mount(delegateView("/claude2 总结 README"));
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("/claude2 总结 README"));
  });
});

function sessionFixture(id = "session-1") {
  const methods = {
    id,
    respondPermission: vi
      .fn<(requestId: string, reply: PermissionReply) => Promise<void>>()
      .mockResolvedValue(undefined),
    respondQuestion: vi.fn<RpcSession["respondQuestion"]>().mockResolvedValue(undefined),
    readAttachment: vi
      .fn<RpcSession["readAttachment"]>()
      .mockRejectedValue(new Error("附件文件缺失")),
    resolveFiles: vi.fn<RpcSession["resolveFiles"]>().mockResolvedValue([]),
    interrupt: vi.fn(),
  };
  // Conversation only consumes these RPC methods; fail visibly if its boundary grows.
  const session = methods as unknown as RpcSession;
  return { session, methods };
}

function permission(overrides: Partial<PendingPermission> = {}): PendingPermission {
  return {
    requestId: "permission-1",
    callId: "call-1",
    toolName: "write",
    subjects: [{ kind: "edit", target: "Z:/project/file.ts", detail: "修改配置" }],
    reason: "需要写入文件",
    options: ["allow_once", "allow_session", "allow_project", "deny", "deny_stop"],
    ...overrides,
  };
}

function question(overrides: Partial<PendingQuestion> = {}): PendingQuestion {
  return {
    requestId: "question-1",
    callId: "ask-1",
    questions: [
      {
        header: "存储",
        question: "选择数据库",
        options: [{ label: "SQLite", description: "本地文件" }, { label: "PostgreSQL" }],
      },
      { question: "选择功能", multiSelect: true, options: [{ label: "缓存" }, { label: "搜索" }] },
      { question: "补充说明" },
    ],
    ...overrides,
  };
}

function assistant(overrides: Partial<AssistantEntry> = {}): AssistantEntry {
  return {
    kind: "assistant",
    key: "assistant-1",
    seq: 2,
    turnId: "turn-1",
    messageId: "message-1",
    time: "2026-10-08T02:00:00.000Z",
    text: "**完成**",
    reasoning: "先检查文件",
    toolCalls: [],
    model: { provider: "test", model: "model" },
    usage: undefined,
    finishReason: "stop",
    ...overrides,
  };
}

function tool(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: "tool",
    key: "tool-1",
    seq: 3,
    turnId: "turn-1",
    callId: "call-1",
    name: "edit",
    status: "ok",
    input: { path: "file.ts", old_string: "old", new_string: "new" },
    subjects: [],
    permission: undefined,
    resolution: undefined,
    liveOutput: "",
    result: {
      status: "ok",
      modelContent: "已修改 file.ts",
      output: { path: "file.ts", diff: "@@ -1,2 +1,2 @@\n-old\n+new\n keep" },
      error: undefined,
      truncated: false,
      spillPath: undefined,
      durationMs: 12,
    },
    ...overrides,
  };
}

describe("桌面助理正在回复", () => {
  const chat = { sessionRow: () => undefined, onOpenSession: vi.fn() };
  const active = () => {
    const view = createSessionView();
    view.currentTurn = { turnId: "turn-1", turnIndex: 1 };
    view.status = "thinking";
    return view;
  };
  it.each([true, false])(
    "助理气泡排在回复指示后，跨设备能撤回，送达后仅留复制，手机=%s",
    (phone) => {
      const view = active();
      const props = conversationProps({ ...sessionFixture(), openUrl: vi.fn() });
      const item = {
        id: "other",
        mode: "steer" as const,
        text: "再加一份",
        attachments: 0,
        createdAt: "2026-12-25T00:00:00Z",
        paused: false,
      };
      const withdraw = vi.fn(async () => undefined);
      const page = () => (
        <Conversation
          {...props}
          view={view}
          virtualize={phone}
          assistantChat={{
            ...chat,
            phone,
            withdraw,
            pending: [item, { ...item, id: "h", mode: "shell", text: "隐藏结果" }],
          }}
        />
      );
      const { container, rerender } = render(page());
      expect(container.textContent).toMatch(/正在回复…再加一份/);
      expect(container.textContent).not.toContain("隐藏结果");
      const before = container.querySelector(".u-bubble");
      fireEvent.click(screen.getByRole("button", { name: "撤回" }));
      expect(withdraw).toHaveBeenCalledWith(item);
      view.entries = [
        {
          kind: "user",
          key: "u:other",
          seq: 3,
          turnId: "turn-1",
          steer: true,
          content: [{ type: "text", text: item.text }],
        },
      ];
      rerender(page());
      expect(container.querySelectorAll(".u-bubble")).toHaveLength(1);
      if (!phone) expect(container.querySelector(".u-bubble")).toBe(before);
      expect(container.textContent).toMatch(/再加一份正在回复/);
      expect(screen.queryByRole("button", { name: "撤回" })).toBeNull();
      expect(container.querySelectorAll(".u-actions button")).toHaveLength(1);
    },
  );
  it.each([true, false])(
    "助理题目六个选项只发一次，自动轮次保留，用户下一句取消，手机=%s",
    (phone) => {
      const view = createSessionView();
      const labels = ["今天", "下周", "一条很长的选项".repeat(7), "四", "五", "六"];
      const q = tool({
        name: "ask_user",
        input: {
          questions: [{ question: "哪天出发？", options: labels.map((label) => ({ label })) }],
        },
      });
      if (!q.result) throw Error("fixture");
      q.result.output = { asked: true };
      view.entries = [
        q,
        { kind: "user", key: "brief", seq: 5, turnId: "t2", origin: "schedule", content: [] },
      ];
      const choose = vi.fn(async () => true);
      const props = conversationProps({ ...sessionFixture(), openUrl: vi.fn() });
      const page = () => (
        <Conversation
          {...props}
          view={view}
          virtualize={phone}
          assistantChat={{ ...chat, phone, choose }}
        />
      );
      const { container, rerender } = render(page());
      const buttons = container.querySelectorAll(".assistant-option");
      expect(Array.from(buttons, (node) => node.textContent)).toEqual(labels);
      const third = buttons[2] as HTMLElement;
      fireEvent.click(third);
      fireEvent.click(third);
      expect(choose).toHaveBeenCalledExactlyOnceWith(labels[2]);
      view.entries.push({
        kind: "user",
        key: "other",
        turnId: "t3",
        seq: 7,
        content: [{ type: "text", text: "换个话题" }],
      });
      rerender(page());
      expect(container.querySelector(".assistant-option")).toBeNull();
      expect(container.textContent).toContain("哪天出发？");
    },
  );
  describe("助理对话的样式", () => {
    const styled = (phone: boolean, node: React.ReactNode) => {
      const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
      const style = document.createElement("style");
      style.textContent = ["ui.css", "conversation.css", "assistant-page.css"]
        .concat(phone ? ["web/phone.css"] : [])
        .map((name) => readFileSync(join(src, name), "utf8"))
        .join("\n");
      document.head.append(style);
      onTestFinished(() => {
        style.remove();
      });
      return render(<div className={phone ? "phone phone-assistant" : ""}>{node}</div>).container;
    };
    const page = (view: SessionView, phone: boolean, assistant = true) => (
      <Conversation
        {...conversationProps({ ...sessionFixture(), openUrl: vi.fn() })}
        view={view}
        virtualize={phone}
        {...(assistant ? { assistantChat: { ...chat, phone } } : {})}
      />
    );
    const css = (node: Element | null) => {
      if (!node) throw Error("没有元素");
      return getComputedStyle(node);
    };

    it.each([true, false])("提问的复制按钮在气泡右侧、不占下方高度且悬停显示，手机=%s", (phone) => {
      const view = createSessionView();
      const q = tool({
        name: "ask_user",
        input: { questions: [{ question: "哪天出发？", options: [{ label: "今天" }] }] },
      });
      if (!q.result) throw Error("fixture");
      q.result.output = { asked: true };
      view.entries = [q];
      const container = styled(phone, page(view, phone));
      const bubble = container.querySelector<HTMLElement>('[aria-label="助理提问"]');
      const actions = container.querySelector(".assistant-answer .assistant-actions");
      if (phone) expect(css(actions).display).toBe("none");
      else {
        // 电脑：按钮排在气泡右侧一列、不占气泡下方高度；藏着时不挡点击
        expect(css(bubble).display).toBe("flex");
        expect(css(bubble).flexDirection).not.toBe("column");
        expect(css(bubble).alignItems).toBe("flex-end");
        expect(bubble?.contains(actions)).toBe(true);
        expect(actions?.previousElementSibling?.classList.contains("conversation-markdown")).toBe(
          true,
        );
        expect(css(actions).position).toBe("static");
        expect(css(actions).top).not.toBe("100%");
        expect(css(actions).opacity).toBe("0");
        expect(css(actions).pointerEvents).toBe("none");
        // 指到包含气泡和按钮的 .a 时才显示并可点击（jsdom 不计算 :hover，直接查注入的样式规则）
        const hoverRule = [...document.styleSheets]
          .flatMap((sheet) => [...sheet.cssRules])
          .find(
            (rule): rule is CSSStyleRule =>
              "selectorText" in rule &&
              typeof rule.selectorText === "string" &&
              rule.selectorText.includes(".assistant-answer .a") &&
              rule.selectorText.includes(":hover") &&
              rule.selectorText.includes(".assistant-actions"),
          );
        expect(hoverRule).toBeDefined();
        expect(hoverRule?.style.opacity).toBe("1");
        expect(hoverRule?.style.pointerEvents).toBe("auto");
      }
      expect(css(container.querySelector(".assistant-answer")).gap).toBe("var(--space-2)");
      // 手机点一下气泡靠焦点显示按钮（jsdom 不算 :focus-within，这里只看能不能聚焦）
      bubble?.focus();
      expect(document.activeElement === bubble).toBe(phone);
    });

    it.each([true, false])("确认卡片是两个胶囊形按钮，普通会话不变，手机=%s", (phone) => {
      const view = active();
      view.pendingPermission = permission({ options: ["allow_once", "deny"] });
      const buttons = (assistant: boolean) =>
        Array.from(
          styled(phone, page(view, phone, assistant)).querySelectorAll(".ask-actions button"),
          (node) => {
            const { borderRadius, color } = css(node);
            return { borderRadius, color };
          },
        );
      expect(buttons(true)).toMatchObject([
        { borderRadius: "var(--radius-pill)" },
        { borderRadius: "var(--radius-pill)", color: "var(--a-text)" },
      ]);
      expect(document.head.textContent).toMatch(
        /\.assistant-chat \.ask \.ask-actions \.btn-ghost \{\s*border-color: var\(--a-border-strong\);/,
      );
      cleanup();
      expect(buttons(false)).toMatchObject([
        { borderRadius: "var(--radius-2)" },
        { borderRadius: "var(--radius-2)", color: "var(--a-muted)" },
      ]);
    });
  });
  it.each(["Escape", "2", "click", "1"])("助理长命令在对话里直接答复 %s", (key) => {
    const view = active();
    const { session, methods } = sessionFixture();
    const command = "echo " + "很长的命令".repeat(200);
    view.pendingPermission = permission({
      options: ["allow_once", "deny"],
      subjects: [{ kind: "shell", target: command }],
    });
    const { container } = render(
      <Conversation
        {...conversationProps({ session, openUrl: vi.fn() })}
        view={view}
        assistantChat={chat}
      />,
    );
    const card = container.querySelector(".conversation-scroll .ask");
    expect(card?.textContent).toContain(command);
    expect(card?.textContent).not.toContain("按权限规则");
    expect(Array.from(card?.querySelectorAll("button") ?? [], (b) => b.textContent)).toEqual([
      "允许",
      "拒绝",
    ]);
    if (key === "click") fireEvent.click(screen.getByText("拒绝"));
    else fireEvent.keyDown(window, { key });
    expect(methods.respondPermission).toHaveBeenCalledWith("permission-1", {
      decision: key === "1" ? "allow" : "deny",
    });
    expect(card?.querySelector("textarea")).toBeNull();
  });
  it.each([true, false])("助理的网站确认只有允许和拒绝，手机=%s", (phone) => {
    const view = active();
    const { session, methods } = sessionFixture();
    view.pendingPermission = permission({
      options: ["allow_once", "deny"],
      subjects: [{ kind: "site", target: "example.org:8080" }],
    });
    const { container } = render(
      <Conversation
        {...conversationProps({ session, openUrl: vi.fn() })}
        view={view}
        virtualize={phone}
        assistantChat={{ ...chat, phone }}
      />,
    );
    const card = container.querySelector(".ask");
    expect(card?.textContent).toContain("操作网页");
    expect(card?.textContent).toContain("example.org:8080");
    expect(Array.from(card?.querySelectorAll("button") ?? [], (b) => b.textContent)).toEqual([
      "允许",
      "拒绝",
    ]);
    fireEvent.click(screen.getByText("允许"));
    expect(methods.respondPermission).toHaveBeenCalledWith("permission-1", { decision: "allow" });
  });
  function display(view: SessionView) {
    const props = conversationProps({ ...sessionFixture(), openUrl: vi.fn() });
    const page = () => <Conversation {...props} assistantChat={chat} view={view} />;
    const result = render(page());
    return { container: result.container, update: () => result.rerender(page()) };
  }
  const thinking = {
    kind: "assistant" as const,
    messageId: "message-1",
    turnId: "turn-1",
    text: "",
    reasoning: "隐藏的思路",
  };
  it("开场和只有思考时只有一个气泡，不带名称，正文复用同一气泡", () => {
    const view = active();
    const { container, update } = display(view);
    const initial = container.querySelector(".a");
    expect(initial?.textContent).toBe("正在回复…");
    view.live.assistants = [{ ...thinking }];
    update();
    expect(initial?.textContent).toBe("正在回复…");
    expect(container.querySelector(".think")).toBeNull();
    view.live.assistants = [{ ...thinking, text: "已经找到了" }];
    update();
    expect(container.querySelectorAll(".a")).toHaveLength(1);
    expect(container.querySelector(".a")).toBe(initial);
    expect(initial?.textContent).toBe("已经找到了");
    expect(container.textContent).not.toContain("隐藏的思路");
    view.live.tools = [
      { kind: "tool", turnId: "turn-1", name: "shell", callId: "live", inputText: "" },
    ];
    update();
    expect(container.querySelectorAll(".a")).toHaveLength(2);
    expect(container.querySelector(".a:last-of-type")?.textContent).toBe("正在回复…");
    expect(container.querySelector(".tool")).toBeNull();
  });
  it("正文后调用工具不显示工具行，继续输出不重复播报，完成后也没有工具入口", () => {
    const view = active();
    const { container, update } = display(view);
    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toBe("正在回复…");
    view.entries = [
      assistant({ text: "查到了", finishReason: "tool_calls" }),
      tool({ status: "running", result: undefined }),
    ];
    view.status = "running_tool";
    update();
    expect(container.textContent).toContain("查到了");
    expect(container.querySelectorAll(".a")).toHaveLength(2);
    expect(container.querySelector(".tool,.think,.chat-process")).toBeNull();
    view.entries[1] = tool();
    view.live.assistants = [{ ...thinking, messageId: "second", text: "下一条" }];
    view.status = "thinking";
    update();
    expect(container.querySelector(".a:last-of-type")?.textContent).toBe("下一条");
    expect(container.querySelector('[role="status"]')).toBe(status);
    view.live.tools = [
      { kind: "tool", turnId: "turn-1", name: "read", callId: "more", inputText: "" },
    ];
    update();
    expect(container.querySelector(".assistant-replying")?.textContent).toBe("正在回复…");
    expect(status?.textContent).toBe("");
    view.live.tools = [];
    view.currentTurn = undefined;
    view.status = "idle";
    view.live.assistants = [];
    update();
    expect(container.textContent).not.toContain("正在回复");
    expect(container.querySelector(".tool")).toBeNull();
    expect(screen.queryByRole("button", { name: "过程" })).toBeNull();
    expect(container.querySelector(".think")).toBeNull();
  });
  it("只有工具时只显示等待，工具失败不显示错误，提示照常保留", () => {
    const view = active();
    view.status = "running_tool";
    view.entries = [tool({ status: "running", result: undefined })];
    const { container, update } = display(view);
    expect(container.querySelectorAll(".assistant-replying")).toHaveLength(1);
    expect(container.querySelector(".tool,.chat-process")).toBeNull();
    const failed = tool({ status: "error" });
    if (!failed.result) throw Error("fixture");
    failed.result.status = "error";
    failed.result.error = { code: "not_found", message: "没有找到文件" };
    view.entries = [failed];
    view.notices.push({ level: "warning", code: "warning", message: "稍后重试", afterEntry: 1 });
    update();
    expect(container.querySelector(".tool,.chat-process,.conversation-notice-error")).toBeNull();
    expect(container.querySelectorAll(".assistant-replying")).toHaveLength(1);
    expect(container.textContent).not.toContain("没有找到文件");
    expect(container.textContent).toContain("稍后重试");
  });
  it("工具失败后继续回复，进行中不出现错误，结束后仍隐藏失败行", () => {
    const view = active();
    const failed = tool({ status: "error" });
    if (!failed.result) throw Error("fixture");
    failed.result.status = "error";
    failed.result.error = { code: "not_found", message: "没有找到文件" };
    view.entries = [failed];
    const { container, update } = display(view);
    const quiet = () => {
      expect(container.querySelector(".tool,.chat-process,.conversation-notice-error")).toBeNull();
      expect(container.textContent).not.toContain("没有找到文件");
    };
    quiet();
    expect(container.querySelectorAll(".assistant-replying")).toHaveLength(1);
    view.live.assistants = [{ ...thinking, messageId: "second", text: "换个文件看过了" }];
    update();
    quiet();
    expect(container.textContent).toContain("换个文件看过了");
    view.live.assistants = [];
    view.entries = [failed, assistant({ text: "换个文件看过了" })];
    view.currentTurn = undefined;
    view.status = "idle";
    update();
    expect(container.querySelector(".tool,.conversation-notice-error")).toBeNull();
    expect(container.textContent).not.toContain("没有找到文件");
    quiet();
    expect(screen.getByRole("button", { name: "复制回复" })).toBeTruthy();
    expect(container.querySelector(".assistant-actions time")).toBeTruthy();
  });
  it.each([false, true])("仅思考或工具不留空操作行，手机=%s", (phone) => {
    const view = createSessionView();
    view.entries = [
      assistant({ text: "" }),
      tool({ name: "execute" }),
      tool({ name: "shell", key: "nested", seq: 4, callId: "sub", parentCallId: "call-1" }),
    ];
    const { container } = mount(view, { assistantChat: { ...chat, phone }, virtualize: phone });
    expect(container.querySelector(".think,.chat-tail,.a,.tool,.chat-process")).toBeNull();
    expect(container.textContent).not.toContain("file.ts");
  });
  it.each([false, true])("页面、作品与提问回答直接显示，手机=%s", (phone) => {
    const view = createSessionView();
    const answer = tool({ name: "ask_user" });
    const art = tool({ key: "art", seq: 4, callId: "a" });
    if (!answer.result || !art.result) throw Error("fixture");
    answer.result.output = { answers: [{ question: "何时出发？", selected: ["周五"] }] };
    answer.result.modelContent = "问：何时出发？\n答：周五";
    art.result.artifact = {
      id: "demo",
      url: "open-artifacts://artifact/demo",
      title: "行程作品",
      type: "page",
    };
    const page = tool({
      key: "page",
      seq: 5,
      callId: "p",
      inlineFiles: [
        {
          type: "file",
          file: "demo.html",
          bytes: 64,
          sha256: "a".repeat(64),
          label: "行程页面.html",
          mimeType: "text/html",
          source: "upload",
          inline: { title: "行程页面", page: "page-1", version: 1, display: "panel" },
        },
      ],
    });
    view.entries = [answer, art, page];
    const { container } = mount(view, { assistantChat: { ...chat, phone }, virtualize: phone });
    expect(container.querySelector('[aria-label="用户回答"]')?.textContent).toBe("周五");
    expect(container.textContent).toContain("行程作品");
    expect(container.textContent).toContain("行程页面");
    expect(container.querySelector(".tool,.chat-tail")).toBeNull();
  });
  it.each([false, true])(
    "问答回放与旧段只显示结构化选择、补充、拒答和附件名称，手机=%s",
    (phone) => {
      const output = {
        answers: [
          { question: "地点？", selected: ["山顶", "湖边"], text: "带上支架" },
          { question: "几点？", declined: true },
          {
            question: "参考资料？",
            selected: [],
            files: [{ label: "资料.pdf", file: "file-1.pdf" }],
            images: [{ label: "C:\\private\\照片.png" }, { file: "img-2.png" }],
            references: '<attachment name="资料.pdf" path="Z:/private/资料.pdf" size="10" />',
          },
        ],
      };
      const record = {
        type: "tool.completed",
        seq: 3,
        sessionId: "old",
        turnId: "turn-1",
        time: "2026-12-24T08:00:00Z",
        payload: {
          callId: "ask",
          name: "ask_user",
          status: "ok",
          durationMs: 2,
          output,
          modelContent: "给模型的答复 <attachment path='Z:/private'> 请按你的判断继续",
        },
      } as const;
      const replay = () => replaySessionView([JSON.parse(JSON.stringify(record)) as DurableEvent]);
      const current = { assistantId: "a", sessionId: "now", part: 2, createdAt: record.time };
      const { container } = mount(replay(), {
        assistantChat: { ...chat, phone },
        remote: phone,
        assistantHistory: {
          current,
          load: vi.fn(),
          times: undefined,
          error: undefined,
          hit: null,
          parts: [
            {
              part: { ...current, part: 1, sessionId: "old" },
              view: replay(),
              session: { readOnly: true, id: "old", readAttachment: vi.fn() },
              times: new Map(),
            },
          ],
        },
      });
      const answers = container.querySelectorAll(".assistant-answer");
      expect(answers).toHaveLength(2);
      for (const node of answers) {
        expect(
          Array.from(node.querySelectorAll("article"), (n) => [
            n.getAttribute("aria-label"),
            n.textContent,
          ]),
        ).toEqual([
          ["助理提问", "地点？"],
          ["用户回答", "山顶、湖边\n带上支架"],
          ["助理提问", "几点？"],
          ["助理提问", "参考资料？"],
          ["用户回答", "资料.pdf、照片.png、img-2.png"],
        ]);
        expect(node.textContent).not.toMatch(/拒绝|Z:|private|attachment/);
      }
    },
  );
  it("缺少结构化回答的旧日志只保留已知问题，不回显模型文本或空行", () => {
    const view = createSessionView();
    const old = tool({ name: "ask_user", input: { questions: [{ question: "原问题？" }] } });
    if (!old.result) throw Error("fixture");
    old.result.output = undefined;
    old.result.modelContent = "请按你的判断继续 <attachment path='Z:/private' />";
    view.entries = [old, { ...old, key: "missing", input: undefined, seq: 5, callId: "old2" }];
    const { container } = mount(view, { assistantChat: chat });
    expect(container.querySelectorAll(".assistant-answer")).toHaveLength(1);
    expect(container.querySelector('[aria-label="助理提问"]')?.textContent).toBe("原问题？");
    expect(container.querySelector('[aria-label="用户回答"]')).toBeNull();
  });
  it.each(["permission", "question"])("等待 %s 保留卡片且不出现过程、工具或占位", (kind) => {
    const view = active();
    const ask = kind === "question";
    view.live.assistants = [{ ...thinking }];
    if (ask) view.pendingQuestion = question();
    else view.pendingPermission = permission();
    view.entries = [
      tool({
        name: ask ? "ask_user" : "edit",
        callId: ask ? "ask-1" : "call-1",
        status: ask ? "running" : "awaiting_permission",
        result: undefined,
      }),
    ];
    const { container } = mount(view, { assistantChat: chat });
    expect(container.querySelector(".a,.tool,.think,.chat-process")).toBeNull();
    expect(container.textContent).not.toContain("正在回复");
    if (ask) expect(container.textContent).toContain("选择数据库");
    else expect(container.querySelector(".conversation-requests")).toBeTruthy();
  });
  it.each(["error", "aborted", "done"])("%s 后清理气泡并保留提示", (reason) => {
    const view = active();
    const { container, update } = display(view);
    expect(container.querySelector(".a")).toBeTruthy();
    view.status = reason === "error" ? "failed" : "idle";
    view.currentTurn = undefined;
    if (reason === "error")
      view.notices.push({
        level: "error",
        code: "session_failed",
        message: "连接出错",
        afterEntry: 0,
      });
    if (reason === "aborted") view.entries = [assistant({ text: "", finishReason: "aborted" })];
    update();
    expect(container.textContent).not.toContain("正在回复");
    expect(container.querySelector(".a .conversation-markdown,.think,.chat-process")).toBeNull();
    if (reason === "error") expect(container.textContent).toContain("连接出错");
    if (reason === "aborted") expect(container.textContent).not.toContain("已中断");
  });
  it("手机长串隐藏工具不会挤走上一条回复或产生占位", () => {
    const view = createSessionView();
    view.entries = [
      assistant({ text: "之前的回复" }),
      ...Array.from({ length: 80 }, (_, i) =>
        tool({ key: `step-${String(i)}`, seq: 3 + i, callId: `call-${String(i)}` }),
      ),
    ];
    const { container } = mount(view, {
      assistantChat: { ...chat, phone: true },
      virtualize: true,
    });
    expect(container.querySelector(".conversation-virtual-spacer")).toBeNull();
    expect(screen.getByText("之前的回复")).toBeTruthy();
    expect(container.querySelector(".a + .chat-tail")).toBeTruthy();
  });
  it("查找跳过工具输入输出，简报、回答、提示和通知均可循环定位", async ({ onTestFinished }) => {
    if (!Object.hasOwn(Element.prototype, "scrollIntoView")) {
      Element.prototype.scrollIntoView = vi.fn();
      onTestFinished(() => {
        Reflect.deleteProperty(Element.prototype, "scrollIntoView");
      });
    }
    const view = createSessionView();
    const answer = tool({ key: "answer", seq: 4, callId: "ask", name: "ask_user" });
    if (!answer.result) throw Error("fixture");
    answer.result.output = {
      answers: [
        { question: "时间？", selected: [], text: "星图周五发", files: [{ label: "清单.pdf" }] },
      ],
    };
    answer.result.modelContent =
      '问：时间？\n答：星图周五发\n<attachment name="清单.pdf" path="Z:/private/清单.pdf" />';
    view.entries = [
      {
        kind: "user",
        key: "u",
        seq: 1,
        turnId: "turn-1",
        content: [{ type: "text", text: "内部提示词" }],
        schedule: {
          kind: "briefing",
          taskId: "b",
          trigger: "schedule",
          scheduledAt: "2026-12-24T08:00:00Z",
        },
      },
      tool({ input: { path: "星图文件" } }),
      answer,
      assistant({ seq: 5, text: "星图摘要" }),
      {
        kind: "user",
        key: "u-hidden-notify",
        seq: 9,
        turnId: "hidden-turn",
        content: [{ type: "text", text: "隐藏轮次输入" }],
      },
      assistant({
        key: "a-hidden-notify",
        seq: 11,
        messageId: "message-hidden-notify",
        turnId: "hidden-turn",
        text: "隐藏轮次的回复",
      }),
    ];
    view.notices.push({ level: "warning", code: "info", message: "星图提示", afterEntry: 4 });
    view.assistantRecords = [
      {
        type: "assistant.notified",
        sessionId: "now",
        seq: 6,
        time: "2026-12-24T08:00:00Z",
        payload: { title: "星图提醒", body: "确认地点" },
      },
      {
        type: "assistant.notified",
        sessionId: "now",
        seq: 10,
        turnId: "hidden-turn",
        time: "2026-12-24T08:04:00Z",
        payload: { title: "隐藏通知暗号", body: "后续有回复时不可见" },
      },
    ];
    render(
      <Conversation
        {...conversationProps({ ...sessionFixture(), openUrl: vi.fn() })}
        view={view}
        assistantChat={chat}
        enableFind
        assistantHistory={{
          current: {
            assistantId: "a",
            sessionId: "now",
            part: 1,
            createdAt: "2026-12-24T08:00:00Z",
          },
          parts: [],
          hit: null,
          load: vi.fn(),
          times: undefined,
          error: undefined,
        }}
      />,
    );
    expect(screen.getByText("每日简报")).toBeTruthy();
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const input = screen.getByRole("textbox", { name: "搜索会话" });
    fireEvent.change(input, { target: { value: "星图" } });
    await screen.findByText("1/4");
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(screen.getByText("4/4")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("1/4")).toBeTruthy();
    fireEvent.change(input, { target: { value: "file.ts" } });
    await screen.findByText("0/0");
    fireEvent.change(input, { target: { value: "清单.pdf" } });
    await screen.findByText("1/1");
    fireEvent.change(input, { target: { value: "private" } });
    await screen.findByText("0/0");
    fireEvent.change(input, { target: { value: "隐藏通知暗号" } });
    await screen.findByText("0/0");
    expect(screen.queryByText("隐藏通知暗号")).toBeNull();
  });
  it("旧段即使收到旧的工具命中也不显示工具或思考", ({ onTestFinished }) => {
    if (!Object.hasOwn(Element.prototype, "scrollIntoView")) {
      Element.prototype.scrollIntoView = vi.fn();
      onTestFinished(() => {
        Reflect.deleteProperty(Element.prototype, "scrollIntoView");
      });
    }
    const old = createSessionView();
    old.entries = [assistant(), tool()];
    const current = {
      assistantId: "a",
      sessionId: "now",
      part: 2,
      createdAt: "2026-12-22T00:00:00Z",
    };
    const { container } = mount(createSessionView(), {
      assistantChat: chat,
      assistantHistory: {
        current,
        load: vi.fn(),
        times: undefined,
        error: undefined,
        hit: { sessionId: "old", seq: 3, nonce: 1 },
        parts: [
          {
            part: { ...current, sessionId: "old", part: 1 },
            view: old,
            session: { readOnly: true, id: "old", readAttachment: vi.fn() },
            times: new Map(),
          },
        ],
      },
    });
    expect(
      container.querySelector(".assistant-part .chat-process,.assistant-part .tool"),
    ).toBeNull();
    expect(container.querySelector(".assistant-part .a")?.textContent).toContain("完成");
    expect(container.querySelector(".think")).toBeNull();
  });
  it.each(["普通", "手机", "定时任务"])("%s 会话仍能展开思考", (kind) => {
    const view = createSessionView();
    view.entries = [assistant()];
    const current = {
      assistantId: "a",
      sessionId: "now",
      part: 1,
      createdAt: "2026-12-22T00:00:00Z",
    };
    const { container } = mount(
      view,
      kind === "手机"
        ? {
            assistantHistory: {
              current,
              load: vi.fn(),
              times: undefined,
              error: undefined,
              hit: null,
              parts: [],
            },
          }
        : kind === "定时任务"
          ? { scheduleSource: { name: "每日简报", trigger: "catchup", preface: "这是一次补跑。" } }
          : {},
    );
    fireEvent.click(screen.getByRole("button", { name: "思考" }));
    expect(container.textContent).toContain("先检查文件");
  });
});

describe("桌面主对话条目更新", () => {
  const ephemeral = {
    sessionId: "session-1",
    runId: "run-1",
    afterSeq: 10,
    time: "2026-10-08T02:00:00.000Z",
  };

  it("仅工具进度改变时更新原行，其他条目跳过渲染", () => {
    const view = createSessionView();
    view.entries = [assistant()];
    reduceSessionView(view, {
      type: "tool.started",
      sessionId: "session-1",
      turnId: "turn-1",
      seq: 10,
      time: ephemeral.time,
      payload: {
        callId: "shell",
        name: "shell",
        input: { command: "git status" },
        subjects: [],
        permission: { action: "allow", source: "rule" },
      },
    });
    const [reply, running] = view.entries;
    if (reply?.kind !== "assistant" || running?.kind !== "tool")
      throw new Error("fixture missing entries");
    const reasoning = reply.reasoning;
    const historyRenders = vi.fn(() => reasoning);
    Object.defineProperty(reply, "reasoning", { get: historyRenders });
    const props = {
      ...conversationProps({ ...sessionFixture(), openUrl: vi.fn() }),
      enableFind: true,
    };
    const { rerender } = render(<Conversation {...props} view={view} />);
    expect(historyRenders).toHaveBeenCalled();
    historyRenders.mockClear();
    const shellRow = screen.getByRole("article", { name: "工具 shell" });
    reduceSessionView(view, {
      ...ephemeral,
      type: "tool.progress",
      eseq: 1,
      payload: { callId: "shell", stream: "stdout", chunk: "new stdout" },
    });
    rerender(<Conversation {...props} view={view} />);
    expect(view.entries[1]).toBe(running);
    expect(screen.getByRole("article", { name: "工具 shell" })).toBe(shellRow);
    expect(within(shellRow).getByText("new stdout")).toBeTruthy();
    expect(historyRenders).not.toHaveBeenCalled();
  });

  it("思考跳秒只重渲染仍在思考的助手条目", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(ephemeral.time));
    try {
      const view = createSessionView();
      const finished = vi.fn(() => "旧思考");
      const thinking = vi.fn(() => "");
      view.entries = [
        assistant(),
        assistant({ key: "a:live", messageId: "live", seq: 3, text: "" }),
      ];
      Object.defineProperty(view.entries[0], "reasoning", { get: finished });
      Object.defineProperty(view.entries[1], "reasoning", { get: thinking });
      const listeners = new Set<(event: RuntimeEvent) => void>();
      render(
        <Conversation
          {...conversationProps({ ...sessionFixture(), openUrl: vi.fn() })}
          view={view}
          enableFind
          subscribeEvents={(listener) => {
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
            };
          }}
        />,
      );
      const fire = (kind: "reasoning" | "text", eseq: number) => {
        for (const listener of listeners)
          listener({
            ...ephemeral,
            type: "message.assistant.delta",
            eseq,
            payload: { messageId: "live", kind, delta: "思考内容" },
          });
      };
      act(() => {
        fire("reasoning", 1);
      });
      finished.mockClear();
      thinking.mockClear();
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.getByText("思考中 1s", { selector: ".think-label" })).toBeTruthy();
      expect(thinking).toHaveBeenCalled();
      expect(finished).not.toHaveBeenCalled();
      act(() => {
        fire("text", 2);
      });
      expect(screen.getByText("思考了 1s", { selector: ".think-label" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("后台命令和子代理在原工具条目上更新状态", () => {
    const view = createSessionView();
    const durable = { sessionId: "session-1", time: ephemeral.time, turnId: "turn-1" };
    reduceSessionView(view, {
      ...durable,
      seq: 1,
      type: "tool.started",
      payload: {
        callId: "shell",
        name: "shell",
        input: { command: "git status", background: true },
        subjects: [],
        permission: { action: "allow", source: "rule" },
      },
    });
    reduceSessionView(view, {
      ...durable,
      seq: 2,
      type: "tool.completed",
      payload: {
        callId: "shell",
        name: "shell",
        status: "ok",
        modelContent: "已启动后台命令",
        output: { background: true, taskId: "shell-id", logPath: "log" },
      },
    });
    reduceSessionView(view, {
      ...durable,
      seq: 3,
      type: "tool.started",
      payload: {
        callId: "task",
        name: "task",
        input: { task: "检查" },
        subjects: [],
        permission: { action: "allow", source: "rule" },
      },
    });
    reduceSessionView(view, {
      ...durable,
      seq: 4,
      type: "tool.completed",
      payload: {
        callId: "task",
        name: "task",
        status: "ok",
        modelContent: "已启动子代理",
        output: { background: true, taskId: "task-id" },
      },
    });
    const shell = view.backgroundShells[0];
    if (shell === undefined) throw new Error("缺少后台命令");
    const props = {
      ...conversationProps({ ...sessionFixture(), openUrl: vi.fn() }),
      enableFind: true,
    };
    const { rerender } = render(<Conversation {...props} view={view} />);
    expect(screen.getByText("后台")).toBeTruthy();
    expect(screen.getByText("后台运行中")).toBeTruthy();
    const shellRow = screen.getByRole("article", { name: "工具 shell" });
    reduceSessionView(view, {
      ...ephemeral,
      afterSeq: 4,
      eseq: 1,
      type: "shell.task_updated",
      payload: { task: { ...shell, outputChars: 12, status: "exited", exitCode: 7 } },
    });
    rerender(<Conversation {...props} view={view} />);
    expect(within(shellRow).getByText("退出码 7")).toBeTruthy();
    const updated = view.backgroundShells[0];
    expect(updated).not.toBe(shell);
    reduceSessionView(view, {
      ...durable,
      seq: 5,
      type: "shell.task_stopped",
      payload: {
        callId: "shell",
        taskId: "shell-id",
        source: "user",
        status: "killed",
        exitCode: 9,
      },
    });
    expect(view.backgroundShells[0]).toBe(updated);
    rerender(<Conversation {...props} view={view} />);
    expect(within(shellRow).getByText("退出码 9")).toBeTruthy();
    reduceSessionView(view, {
      type: "message.user",
      sessionId: "session-1",
      seq: 11,
      time: ephemeral.time,
      payload: {
        messageId: "child-result",
        content: [{ type: "text", text: "子代理已完成" }],
        subagent: { callId: "task", childSessionId: "child", status: "ok", profile: "default" },
      },
    });
    rerender(<Conversation {...props} view={view} />);
    expect(screen.queryByText("后台运行中")).toBeNull();
    expect(
      within(screen.getByRole("article", { name: "工具 task" })).getByText("完成"),
    ).toBeTruthy();
  });
});

function failedTool(code: string, message: string): ToolEntry {
  const entry = tool({ status: "error" });
  if (!entry.result) throw new Error("fixture 缺少结果");
  entry.result.status = "error";
  entry.result.output = undefined;
  entry.result.modelContent = message;
  entry.result.error = { code, message };
  return entry;
}

function conversationProps(rendered: { session: RpcSession; openUrl: (url: string) => void }) {
  return {
    session: rendered.session,
    openUrl: rendered.openUrl,
    cwd: "Z:/project",
    subscribeEvents: () => () => undefined,
    images: createAttachmentImageSource(),
    busy: false,
    onResubmit: vi.fn(async () => undefined),
  };
}

function mount(
  view: SessionView = createSessionView(),
  overrides: Partial<
    Pick<
      ConversationProps,
      | "cwd"
      | "subscribeEvents"
      | "images"
      | "fileLinks"
      | "onResubmit"
      | "pickImages"
      | "onApprovePlan"
      | "turnChanges"
      | "onRewindFiles"
      | "virtualize"
      | "remote"
      | "onFork"
      | "busy"
      | "hidePersistentPermissions"
      | "openWarnings"
      | "scheduleSource"
      | "assistantHistory"
      | "assistantChat"
    >
  > & { resolveFilesImpl?: RpcSession["resolveFiles"] } = {},
) {
  const { session, methods } = sessionFixture();
  if (overrides.resolveFilesImpl !== undefined) {
    methods.resolveFiles.mockImplementation(overrides.resolveFilesImpl);
  }
  const openUrl = vi.fn();
  const rendered = { session, openUrl };
  const { resolveFilesImpl: _ignored, ...props } = overrides;
  void _ignored;
  return {
    ...render(
      <>
        <Conversation view={view} {...conversationProps(rendered)} {...props} />
        {view.pendingQuestion ? (
          <QuestionCard
            key={view.pendingQuestion.requestId}
            pending={view.pendingQuestion}
            session={session}
          />
        ) : null}
      </>,
    ),
    session,
    methods,
    openUrl,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("远程模式隐藏重发和持久授权；桌面缺省仍保留", () => {
  const view = imageView([]);
  view.pendingPermission = permission();
  const remote = mount(view, { onResubmit: undefined, hidePersistentPermissions: true });
  expect(screen.queryByRole("button", { name: "重发" })).toBeNull();
  expect(screen.queryByRole("button", { name: "编辑并重发" })).toBeNull();
  expect(screen.queryByRole("button", { name: "本项目允许" })).toBeNull();
  expect(screen.getByRole("button", { name: "本会话允许" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "拒绝并停止" })).toBeTruthy();
  remote.unmount();
  mount(view);
  expect(screen.getByRole("button", { name: "重发" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "编辑并重发" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "本项目允许" })).toBeTruthy();
});

it("分叉只在传入 onFork 时出现，确认后以该条用户消息的 seq 分叉", async () => {
  const view = imageView([]);
  const desktop = mount(view);
  expect(screen.queryByRole("button", { name: "分叉" })).toBeNull();
  desktop.unmount();
  const onFork = vi.fn(() => Promise.resolve());
  mount(view, { onFork });
  fireEvent.click(screen.getByRole("button", { name: "分叉" }));
  const confirm = screen.getByRole("group", { name: "确认分叉" });
  expect(confirm.textContent).toContain("工作区文件保持当前状态");
  expect(onFork).not.toHaveBeenCalled();
  fireEvent.click(within(confirm).getByRole("button", { name: "取消" }));
  expect(screen.queryByRole("group", { name: "确认分叉" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "分叉" }));
  fireEvent.click(
    within(screen.getByRole("group", { name: "确认分叉" })).getByRole("button", { name: "分叉" }),
  );
  expect(onFork).toHaveBeenCalledWith(1);
  await waitFor(() => {
    expect(screen.queryByRole("group", { name: "确认分叉" })).toBeNull();
  });
});

it("手机图片源读取失败时占位条显示后台给出的原因", async () => {
  const images = {
    ...createAttachmentImageSource(),
    showErrors: true,
    load: vi.fn(() => Promise.reject(new Error("图片过大，请在电脑上查看"))),
  };
  mount(imageView(), { images });
  enterViewport();
  expect(await screen.findByText("图片过大，请在电脑上查看")).toBeTruthy();
});

it("远程图片占位不读取附件", () => {
  const load = vi.fn();
  mount(imageView(), {
    images: { ...createAttachmentImageSource(), placeholder: "图片（请在电脑上查看）", load },
  });
  expect(screen.getByText("图片（请在电脑上查看）")).toBeTruthy();
  expect(load).not.toHaveBeenCalled();
});

describe("回复与代码复制", () => {
  function clipboard() {
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    return writeText;
  }

  describe("轮末位置", () => {
    const user = (seq: number, steer = false): UserEntry => ({
      kind: "user",
      key: `u${seq}`,
      seq,
      turnId: steer ? "turn-1" : `turn-${seq}`,
      content: [{ type: "text", text: `请求 ${seq}` }],
      ...(steer ? { steer: true } : {}),
    });
    const text = () =>
      assistant({ text: "检查 `入口`", reasoning: "", finishReason: "tool_calls" });
    const command = (seq: number, parentCallId?: string) =>
      tool({
        seq,
        key: `cmd${seq}`,
        callId: `cmd${seq}`,
        parentCallId,
        name: "shell",
        input: { command: `echo ${seq}` },
        result: undefined,
      });
    const end = (seq: number, reason: TurnEndReason = "aborted") => ({
      kind: "notice" as const,
      key: `n${seq}`,
      seq,
      subtype: "turn_end" as const,
      message: `Turn 结束（${reason}）`,
      payload: { reason },
    });
    function changes(...seqs: number[]) {
      const turnChanges = new Map<number, TurnChanges>();
      for (const seq of seqs)
        turnChanges.set(seq, {
          seq,
          files: [
            {
              path: `file${seq}.ts`,
              status: "added",
              added: 1,
              removed: 0,
              restorable: true,
              external: false,
            },
          ],
          untrackedCalls: 0,
        });
      return { turnChanges, onRewindFiles: vi.fn() };
    }
    function order(container: HTMLElement) {
      return Array.from(
        container.querySelectorAll("[data-session-seq], .turn-changes, .assistant-actions, .note"),
        (node) =>
          node.getAttribute("data-session-seq") ??
          node.getAttribute("aria-label") ??
          node.textContent,
      );
    }

    it.each([
      ["aborted", "已中断"],
      ["error", "发生错误"],
      ["max_steps", "已达到最大步骤数"],
    ] as const)("文字后运行命令，卡片与操作栏在 %s 通知之前", (reason, label) => {
      const view = createSessionView();
      view.entries = [user(1), text(), command(3), end(4, reason)];
      expect(order(mount(view, changes(1)).container)).toEqual([
        "1",
        "2",
        "3",
        "本轮文件更改 1",
        "回复操作",
        label,
      ]);
    });

    it("文字后只有折叠思考，中断后仍复制上一段原文并保留时间与批准", async () => {
      const writeText = clipboard();
      const view = createSessionView();
      view.plan = { restorePreset: "default" };
      view.entries = [
        user(1),
        text(),
        assistant({
          seq: 3,
          key: "think",
          messageId: "think",
          text: "  ",
          reasoning: "核对入口",
          time: "2026-10-09T09:00:00Z",
        }),
        end(4),
      ];
      const onApprovePlan = vi.fn();
      const { container } = mount(view, { ...changes(1), onApprovePlan });
      expect(order(container)).toEqual(["1", "2", "3", "本轮文件更改 1", "回复操作", "已中断"]);
      expect(container.querySelector(".think-h")?.getAttribute("aria-expanded")).toBe("false");
      const actions = screen.getByRole("group", { name: "回复操作" });
      expect(actions.querySelector("time")?.dateTime).toBe(text().time);
      fireEvent.click(within(actions).getByRole("button", { name: "批准" }));
      expect(onApprovePlan).toHaveBeenCalledOnce();
      fireEvent.click(within(actions).getByRole("button", { name: "复制回复" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("检查 `入口`"));
    });

    it("多次调用后跟内嵌子命令和隐藏工具，虚拟列表仍显示轮末操作", () => {
      const view = createSessionView();
      view.entries = [
        user(1),
        text(),
        tool(),
        tool({
          seq: 4,
          key: "code",
          name: "execute",
          callId: "code",
          input: { code: "return 1" },
          result: undefined,
        }),
        command(5, "code"),
        {
          ...command(6, "code"),
          status: "error",
          result: {
            status: "error",
            modelContent: "",
            output: undefined,
            error: { code: "invalid_input", message: "无效" },
            truncated: false,
            spillPath: undefined,
            durationMs: 1,
          },
        },
        end(7),
      ];
      const { container } = mount(view, { ...changes(1), virtualize: true });
      expect(order(container)).toEqual([
        "1",
        "2",
        "3",
        "4",
        "5",
        "本轮文件更改 1",
        "回复操作",
        "已中断",
      ]);
      expect(container.querySelector(".tool.nested")?.getAttribute("data-session-seq")).toBe("5");
    });

    it("无文字只在工具和结束通知之间放卡片", () => {
      const view = createSessionView();
      view.entries = [user(1), command(2), end(3)];
      expect(order(mount(view, changes(1)).container)).toEqual([
        "1",
        "2",
        "本轮文件更改 1",
        "已中断",
      ]);
    });

    it("无文件改动，正常结束也在最后一个工具之后放操作栏", () => {
      const view = createSessionView();
      view.entries = [user(1), text(), command(3)];
      expect(order(mount(view).container)).toEqual(["1", "2", "3", "回复操作"]);
    });

    it("正常结束以文字收尾，卡片和操作栏仍紧贴末段", () => {
      const view = createSessionView();
      view.entries = [user(1), command(2), assistant({ seq: 3, reasoning: "" })];
      const { container } = mount(view, changes(1));
      expect(order(container)).toEqual(["1", "2", "3", "本轮文件更改 1", "回复操作"]);
      expect(
        screen.getByRole("button", { name: "复制回复" }).closest("article")?.dataset.sessionSeq,
      ).toBe("3");
    });

    it("运行中插话，后发子命令插在旧行下，不能把插话的卡片带到前一轮", () => {
      const view = createSessionView();
      view.currentTurn = { turnId: "turn-1", turnIndex: 1 };
      view.entries = [
        user(1),
        text(),
        tool({ name: "execute", input: { code: "return 1" }, result: undefined }),
        user(4, true),
      ];
      const rendered = mount(view, changes(4));
      expect(order(rendered.container)).toEqual(["1", "2", "3", "4"]);
      view.entries.splice(3, 0, command(5, "call-1"));
      view.entries.push(command(6), end(7));
      view.currentTurn = undefined;
      rendered.rerender(
        <Conversation view={view} {...conversationProps(rendered)} {...changes(1, 4)} />,
      );
      expect(order(rendered.container)).toEqual([
        "1",
        "2",
        "3",
        "本轮文件更改 1",
        "回复操作",
        "5",
        "4",
        "6",
        "本轮文件更改 4",
        "已中断",
      ]);
    });

    it.each([false, true])(
      "下一条用户消息之前结束，回退后不复用已移除的卡片（插话 %s）",
      (steer) => {
        const view = createSessionView();
        const next = user(4, steer);
        view.entries = [
          user(1),
          text(),
          command(3),
          next,
          { ...command(5), turnId: next.turnId },
          end(6),
        ];
        const props = changes(1, 4);
        const rendered = mount(view, props);
        const first = ["1", "2", "3", "本轮文件更改 1", "回复操作"];
        expect(order(rendered.container)).toEqual([...first, "4", "5", "本轮文件更改 4", "已中断"]);
        view.entries.splice(3);
        rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} {...props} />);
        expect(order(rendered.container)).toEqual(first);
      },
    );
  });

  it("两段文字夹工具调用，只在最后一段显示操作栏并只复制该段 Markdown 原文", async () => {
    const writeText = clipboard();
    const view = createSessionView();
    view.entries = [
      assistant({ text: "**第一段**", finishReason: "tool_calls" }),
      tool(),
      assistant({ key: "a2", messageId: "m2", text: "第二段 `原文`" }),
    ];
    mount(view);
    expect(screen.getAllByRole("group", { name: "回复操作" })).toHaveLength(1);
    const copy = screen.getByRole("button", { name: "复制回复" });
    fireEvent.click(copy);
    await waitFor(() => expect(copy.getAttribute("aria-label")).toBe("已复制"));
    expect(writeText).toHaveBeenCalledWith("第二段 `原文`");
    expect(copy.closest("article")?.textContent).toContain("第二段");
  });

  it("当前轮生成中不显示操作栏，中断后复制已有部分", async () => {
    const writeText = clipboard();
    const view = createSessionView();
    view.entries = [
      assistant({ text: "先检查", finishReason: "tool_calls" }),
      tool(),
      assistant({ key: "a2", messageId: "m2", text: "部分回答", finishReason: "aborted" }),
    ];
    view.currentTurn = { turnId: "turn-1", turnIndex: 1 };
    const rendered = mount(view);
    expect(screen.queryByRole("group", { name: "回复操作" })).toBeNull();
    view.currentTurn = undefined;
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    fireEvent.click(screen.getByRole("button", { name: "复制回复" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("部分回答"));
  });

  it.each(["ts", ""])("代码块复制原文（语言 %s）", async (language) => {
    const writeText = clipboard();
    const code = "  const value = '<tag>';\n\n// 原文";
    const view = createSessionView();
    view.entries = [assistant({ text: `\`\`\`${language}\n${code}\n\`\`\`` })];
    mount(view);
    fireEvent.click(screen.getByRole("button", { name: "复制代码" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(code));
  });

  it("复制失败提示沿用用户消息文案", async () => {
    const writeText = clipboard();
    writeText.mockRejectedValueOnce(new Error("denied"));
    const view = createSessionView();
    view.entries = [assistant()];
    mount(view);
    fireEvent.click(screen.getByRole("button", { name: "复制回复" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "复制失败");
  });
  it("计划模式（ADR-0076 §5、§7）：用户消息点命令名展开说明块；批准按钮只在计划模式且空闲时出现在最后一条助手消息下", () => {
    const onApprovePlan = vi.fn();
    const view = createSessionView();
    view.plan = { restorePreset: "default" };
    view.entries = [
      {
        kind: "user",
        key: "u1",
        seq: 1,
        turnId: "t1",
        content: [
          { type: "text", text: "重构登录" },
          { type: "text", text: '<work-mode name="plan">\n说明正文\n</work-mode>' },
        ],
        workMode: { name: "plan", body: "说明正文" },
        attachments: [],
      },
      assistant({ key: "a1", turnId: "t1", messageId: "m1", text: "# 计划初稿" }),
      {
        kind: "user",
        key: "u2",
        seq: 3,
        turnId: "t2",
        content: [{ type: "text", text: "补充一步" }],
        attachments: [],
      },
      assistant({ key: "a2", turnId: "t2", messageId: "m2", text: "# 计划二稿" }),
    ];
    const rendered = mount(view, { onApprovePlan });
    const modeButton = screen.getByRole("button", { name: "计划" });
    expect(rendered.container.querySelector(".mode-body")).toBeNull();
    fireEvent.click(modeButton);
    expect(rendered.container.querySelector(".mode-body")?.textContent).toBe("说明正文");

    const approveButton = screen.getByRole("button", { name: "批准" });
    expect(approveButton.closest("article")?.textContent).toContain("计划二稿");
    fireEvent.click(approveButton);
    expect(onApprovePlan).toHaveBeenCalledTimes(1);

    rendered.rerender(
      <Conversation
        view={view}
        {...conversationProps(rendered)}
        onApprovePlan={onApprovePlan}
        busy
      />,
    );
    expect(screen.queryByRole("button", { name: "批准" })).toBeNull();

    view.plan = undefined;
    rendered.rerender(
      <Conversation view={view} {...conversationProps(rendered)} onApprovePlan={onApprovePlan} />,
    );
    expect(screen.queryByRole("button", { name: "批准" })).toBeNull();
  });

  const modeEntry = (name: string, text: string, source?: string, steer?: true): UserEntry => ({
    kind: "user",
    key: `u-${name}-${source ?? "user"}`,
    seq: 7,
    turnId: "t1",
    content: [
      ...(text !== "" ? [{ type: "text" as const, text }] : []),
      { type: "text", text: `<work-mode name="${name}">\n说明\n</work-mode>` },
    ],
    workMode: { name, body: "说明", ...(source !== undefined ? { source } : {}) },
    ...(steer ? { steer } : {}),
    attachments: [],
  });

  it.each(["grill-me", "goal", "plan", "fugue"])(
    "用户提交的 /%s 消息：重发与编辑并重发都带原 workMode（ADR-0076 §1）",
    async (name) => {
      const onResubmit = vi.fn(async () => undefined);
      const view = createSessionView();
      view.entries = [modeEntry(name, "做个登录页")];
      const first = mount(view, { onResubmit });
      fireEvent.click(screen.getByRole("button", { name: "重发" }));
      expect(onResubmit).toHaveBeenLastCalledWith(7, "做个登录页", "both", name);
      // 发出后按钮保持发送中，换一次挂载测编辑并重发
      first.unmount();
      const rendered = mount(view, { onResubmit });
      Object.assign(rendered.methods, {
        rewindTargets: vi.fn<RpcSession["rewindTargets"]>().mockResolvedValue([]),
      });
      fireEvent.click(screen.getByRole("button", { name: "编辑并重发" }));
      const box = await screen.findByLabelText<HTMLTextAreaElement>("编辑消息");
      expect(box.value).toBe("做个登录页");
      fireEvent.change(box, { target: { value: "做个注册页" } });
      fireEvent.click(
        within(box.closest(".u-edit") as HTMLElement).getByRole("button", { name: "发送" }),
      );
      expect(onResubmit).toHaveBeenLastCalledWith(7, "做个注册页", "both", name);
    },
  );

  it("旧日志 workMode.name 为 boost 时显示多代理攻坚标签，编辑并重发保留 fugue", async () => {
    const onResubmit = vi.fn(async () => undefined);
    const view = createSessionView();
    view.entries = [modeEntry("boost", "并行改造")];
    const rendered = mount(view, { onResubmit });
    expect(screen.getByRole("button", { name: "多代理攻坚" })).toBeTruthy();
    Object.assign(rendered.methods, {
      rewindTargets: vi.fn<RpcSession["rewindTargets"]>().mockResolvedValue([]),
    });
    fireEvent.click(screen.getByRole("button", { name: "编辑并重发" }));
    const box = await screen.findByLabelText<HTMLTextAreaElement>("编辑消息");
    expect(box.value).toBe("并行改造");
    fireEvent.click(
      within(box.closest(".u-edit") as HTMLElement).getByRole("button", { name: "发送" }),
    );
    expect(onResubmit).toHaveBeenLastCalledWith(7, "并行改造", "both", "fugue");
  });

  it("Runtime 写入的模式消息（核对、继续目标、批准计划）不显示编辑并重发与重发", () => {
    for (const entry of [
      modeEntry("goal", "", "runtime", true),
      modeEntry("goal", "", "runtime"),
      modeEntry("plan", "批准", "runtime"),
    ]) {
      const view = createSessionView();
      view.entries = [entry];
      const rendered = mount(view);
      expect(
        screen.getByRole("button", { name: entry.workMode?.name === "goal" ? "目标" : "计划" }),
      ).toBeTruthy();
      expect(screen.getByRole("button", { name: "复制" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "重发" })).toBeNull();
      expect(screen.queryByRole("button", { name: "编辑并重发" })).toBeNull();
      rendered.unmount();
    }
  });
});

describe("Conversation 历史图片", () => {
  it("用户气泡进入消息滚动区才读取；加载中占位，成功显示缩略图", async () => {
    const images = createAttachmentImageSource();
    const rendered = mount(imageView(), { images });
    let finish!: (result: ReadAttachmentResult) => void;
    rendered.methods.readAttachment.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    expect(visibilityObservers[0]?.root).toBe(screen.getByRole("region", { name: "会话消息" }));
    expect(visibilityObservers[0]?.observe).toHaveBeenCalledWith(
      rendered.container.querySelector(".u-bubble"),
    );
    expect(rendered.methods.readAttachment).not.toHaveBeenCalled();
    enterViewport(0, false);
    expect(rendered.methods.readAttachment).not.toHaveBeenCalled();
    enterViewport();
    expect(rendered.methods.readAttachment).toHaveBeenCalledExactlyOnceWith("history.png");
    expect(rendered.container.querySelector(".u-img-placeholder")?.getAttribute("aria-busy")).toBe(
      "true",
    );
    expect(screen.queryByRole("img")).toBeNull();
    await act(async () => {
      finish({ data: imageData, mimeType: "image/png", bytes: 3 });
    });
    const image = await screen.findByRole("img", { name: "历史截图" });
    expect(image.getAttribute("src")).toBe("blob:history");
    expect(rendered.container.querySelector(".u-img-placeholder")).toBeNull();
    expect(visibilityObservers[0]?.disconnect).toHaveBeenCalled();
    images.dispose();
  });

  it("可视区内命中发送字节的 sha256 缓存，不调用 RPC", async () => {
    const images = createAttachmentImageSource();
    const url = await images.register(imageData, "image/png");
    const rendered = mount(imageView(), { images });
    expect(screen.queryByRole("img")).toBeNull();
    enterViewport();
    expect((await screen.findByRole("img")).getAttribute("src")).toBe(url);
    expect(rendered.methods.readAttachment).not.toHaveBeenCalled();
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    images.dispose();
  });

  it("重复图片的并发请求按 sha256 合并", async () => {
    const images = createAttachmentImageSource();
    const rendered = mount(imageView([historyImage, { ...historyImage, file: "copy.png" }]), {
      images,
    });
    rendered.methods.readAttachment.mockResolvedValue({
      data: imageData,
      mimeType: "image/png",
      bytes: 3,
    });
    enterViewport();
    await waitFor(() => expect(screen.getAllByRole("img")).toHaveLength(2));
    expect(rendered.methods.readAttachment).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    images.dispose();
  });

  it.each(["附件文件缺失：history.png", "附件完整性校验失败：history.png", "连接已断开"])(
    "读取失败退回 filename chip，title 保留具体原因：%s",
    async (reason) => {
      const rendered = mount(imageView());
      rendered.methods.readAttachment.mockRejectedValue(new Error(reason));
      enterViewport();
      await waitFor(() => {
        const chip = rendered.container.querySelector(".u-img-chip");
        expect(chip?.textContent).toBe("history.png");
        expect(chip?.getAttribute("title")).toBe(`图片加载失败：${reason}`);
      });
      expect(screen.queryByRole("img")).toBeNull();
      expect(rendered.container.querySelector(".u-img-placeholder")).toBeNull();
    },
  );

  it("图片解码或显示失败也回退 chip，不留下破损图片", async () => {
    const images = createAttachmentImageSource();
    await images.register(imageData, "image/png");
    const rendered = mount(imageView(), { images });
    enterViewport();
    fireEvent.error(await screen.findByRole("img"));
    const chip = rendered.container.querySelector(".u-img-chip");
    expect(chip?.textContent).toBe("history.png");
    expect(chip?.getAttribute("title")).toBe("图片加载失败：图片无法解码或显示");
    expect(screen.queryByRole("img")).toBeNull();
    images.dispose();
  });

  function toolShot(): ToolEntry {
    const entry = tool({ name: "desktop_browser__screenshot", input: { tabId: "tab-1" } });
    if (!entry.result) throw new Error("工具 fixture 缺少结果");
    entry.result.attachments = [historyImage];
    entry.result.output = { tabId: "tab-1" };
    entry.result.modelContent = "已截图";
    return entry;
  }

  it("工具图片在缓存命中时直接显示缩略图，不重复读取", async () => {
    const images = createAttachmentImageSource();
    await images.register(imageData, "image/png");
    const view = createSessionView();
    view.entries = [toolShot()];
    const rendered = mount(view, { images });
    expect(rendered.container.querySelector(".u-img-chip")).toBeNull();
    fireEvent.click(screen.getByLabelText("工具详细信息"));
    const image = rendered.container.querySelector<HTMLImageElement>(".tool-shots img");
    expect(image?.getAttribute("src")).toBe(images.url(historyImage));
    expect(image?.className).toContain("u-img");
    expect(rendered.methods.readAttachment).not.toHaveBeenCalled();
    images.dispose();
  });

  it("工具截图未命中缓存时读取附件并显示缩略图", async () => {
    const images = createAttachmentImageSource();
    const view = createSessionView();
    view.entries = [toolShot()];
    const rendered = mount(view, { images });
    rendered.methods.readAttachment.mockResolvedValue({
      data: imageData,
      mimeType: "image/png",
      bytes: 3,
    });
    fireEvent.click(screen.getByLabelText("工具详细信息"));
    expect(screen.getByLabelText("加载截图：history.png")).toBeTruthy();
    const image = await screen.findByRole("img", { name: "历史截图" });
    expect(image.closest(".tool-shots")).toBeTruthy();
    expect(rendered.methods.readAttachment).toHaveBeenCalledWith("history.png");
    images.dispose();
  });

  it("子代理只读视图里的工具截图同样显示缩略图", async () => {
    const images = createAttachmentImageSource();
    await images.register(imageData, "image/png");
    const view = createSessionView();
    view.entries = [toolShot()];
    const props: ReadOnlyConversationProps = {
      session: { id: "child-1", readOnly: true, readAttachment: vi.fn() },
      readOnly: { frozen: false },
      view,
      openUrl: vi.fn(),
      cwd: "Z:/project",
      subscribeEvents: () => () => undefined,
      images,
      busy: false,
    };
    const rendered = render(<Conversation {...props} />);
    fireEvent.click(screen.getByLabelText("工具详细信息"));
    const image = rendered.container.querySelector<HTMLImageElement>(".tool-shots img");
    expect(image?.getAttribute("src")).toBe(images.url(historyImage));
    expect(screen.queryByRole("button", { name: "重发" })).toBeNull();
    images.dispose();
  });

  it("手机图片源对工具截图也只留占位，不读取附件", async () => {
    const images = {
      ...createAttachmentImageSource(),
      placeholder: "图片（请在电脑上查看）",
      showErrors: true,
    };
    const view = createSessionView();
    view.entries = [...imageView().entries, toolShot()];
    const rendered = mount(view, { images });
    expect(screen.getAllByText("图片（请在电脑上查看）")).toHaveLength(1);
    fireEvent.click(screen.getByLabelText("工具详细信息"));
    expect(screen.getAllByText("图片（请在电脑上查看）")).toHaveLength(2);
    expect(rendered.container.querySelector(".tool-shots img")).toBeNull();
    expect(rendered.methods.readAttachment).not.toHaveBeenCalled();
  });

  it("卸载断开观察器；旧请求完成后不更新新会话", async () => {
    const images = createAttachmentImageSource();
    const rendered = mount(imageView(), { images });
    let finish!: (result: ReadAttachmentResult) => void;
    rendered.methods.readAttachment.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    enterViewport();
    const next = sessionFixture("next-session");
    rendered.rerender(
      <Conversation
        view={createSessionView()}
        {...conversationProps({ session: next.session, openUrl: rendered.openUrl })}
        images={images}
      />,
    );
    expect(visibilityObservers[0]?.disconnect).toHaveBeenCalled();
    await act(async () => {
      finish({ data: imageData, mimeType: "image/png", bytes: 3 });
    });
    await waitFor(() => expect(images.url(historyImage)).toBe("blob:history"));
    expect(screen.queryByRole("img")).toBeNull();
    expect(rendered.container.querySelector(".u-img-chip")).toBeNull();
    images.dispose();
  });

  it("未进入可视区便卸载，不因旧观察器回调读取附件", () => {
    const rendered = mount(imageView());
    rendered.unmount();
    enterViewport();
    expect(rendered.methods.readAttachment).not.toHaveBeenCalled();
    expect(visibilityObservers[0]?.disconnect).toHaveBeenCalled();
  });
});

describe("Conversation 权限卡片", () => {
  it("远程模式仍可拒绝并停止，回传 stop 而不写持久授权", async () => {
    const view = createSessionView();
    view.pendingPermission = permission();
    const { methods } = mount(view, { hidePersistentPermissions: true });
    expect(screen.queryByRole("button", { name: "本项目允许" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "拒绝并停止" }));
    await waitFor(() =>
      expect(methods.respondPermission).toHaveBeenCalledWith("permission-1", {
        decision: "deny",
        stop: true,
      }),
    );
    expect(methods.respondPermission).toHaveBeenCalledTimes(1);
    expect(methods.interrupt).not.toHaveBeenCalled();
  });

  const choices: [PermissionOption, string, PermissionReply][] = [
    ["allow_once", "允许一次", { decision: "allow" }],
    ["allow_session", "本会话允许", { decision: "allow", remember: "session" }],
    ["allow_project", "本项目允许", { decision: "allow", remember: "project" }],
    ["deny_stop", "拒绝并停止", { decision: "deny", stop: true }],
  ];
  it.each(choices)(
    "%s 原样回传 requestId 与 reply，不在客户端结算",
    async (_option, label, expected) => {
      const view = createSessionView();
      view.pendingPermission = permission();
      const { methods } = mount(view);
      fireEvent.click(screen.getByRole("button", { name: label }));
      await waitFor(() =>
        expect(methods.respondPermission).toHaveBeenCalledWith("permission-1", expected),
      );
      expect(methods.respondPermission).toHaveBeenCalledTimes(1);
      expect(methods.interrupt).not.toHaveBeenCalled();
      expect(view.pendingPermission?.requestId).toBe("permission-1");
      expect(screen.getByRole("region", { name: "权限确认" })).toBeTruthy();
      expect(screen.getByRole("button", { name: label }).hasAttribute("disabled")).toBe(true);
    },
  );

  it.each(["", "  不要修改配置  "])("拒绝反馈 %j 回传 deny 且裁掉首尾空白", async (feedback) => {
    const view = createSessionView();
    view.pendingPermission = permission();
    const { methods } = mount(view);
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(methods.respondPermission).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox", { name: "拒绝反馈（可选）" }), {
      target: { value: feedback },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送拒绝" }));
    const text = feedback.trim();
    await waitFor(() =>
      expect(methods.respondPermission).toHaveBeenCalledWith("permission-1", {
        decision: "deny",
        ...(text ? { feedback: text } : {}),
      }),
    );
    expect(methods.interrupt).not.toHaveBeenCalled();
    expect(view.pendingPermission).toBeDefined();
  });

  it("只展示后台提供的选项；空列表遵循 TUI 的一次允许/拒绝", () => {
    const view = createSessionView();
    view.pendingPermission = permission({ options: ["allow_once", "deny"] });
    const rendered = mount(view);
    expect(screen.queryByRole("button", { name: "本会话允许" })).toBeNull();
    expect(screen.queryByRole("button", { name: "本项目允许" })).toBeNull();
    expect(screen.queryByRole("button", { name: "拒绝并停止" })).toBeNull();
    view.pendingPermission = permission({ requestId: "permission-2", options: [] });
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    expect(screen.getByRole("button", { name: "允许一次" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "拒绝" })).toBeTruthy();
  });

  it("网络授权标题沿用 TUI，反馈 Esc 返回而不发送", () => {
    const view = createSessionView();
    view.pendingPermission = permission({ subjects: [{ kind: "network", target: "example.com" }] });
    const { methods } = mount(view);
    expect(screen.getByRole("button", { name: "本会话允许访问 example.com" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(screen.getByRole("button", { name: "允许一次" })).toBeTruthy();
    expect(methods.respondPermission).not.toHaveBeenCalled();
  });

  it("失败保留请求并允许重试，后台换请求后重置卡片锁", async () => {
    const view = createSessionView();
    view.pendingPermission = permission();
    const rendered = mount(view);
    rendered.methods.respondPermission.mockRejectedValueOnce(new Error("请求仍在等待"));
    fireEvent.click(screen.getByRole("button", { name: "允许一次" }));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "发送失败：请求仍在等待",
    );
    expect(view.pendingPermission).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "允许一次" }));
    await waitFor(() => expect(rendered.methods.respondPermission).toHaveBeenCalledTimes(2));
    view.pendingPermission = permission({ requestId: "permission-next" });
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    fireEvent.click(screen.getByRole("button", { name: "允许一次" }));
    await waitFor(() =>
      expect(rendered.methods.respondPermission).toHaveBeenLastCalledWith("permission-next", {
        decision: "allow",
      }),
    );
  });

  it("提交中的重复点击只产生一次 RPC", async () => {
    const view = createSessionView();
    view.pendingPermission = permission();
    const rendered = mount(view);
    let resolve!: () => void;
    rendered.methods.respondPermission.mockImplementation(
      () =>
        new Promise<void>((done) => {
          resolve = done;
        }),
    );
    const button = screen.getByRole("button", { name: "允许一次" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(rendered.methods.respondPermission).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolve();
    });
  });
});

describe("Conversation 提问卡片", () => {
  it("一次一题，数字键单选自动前进，页签标记与推荐原 label，Enter 提交", async () => {
    const view = createSessionView();
    view.pendingQuestion = question({
      questions: [
        { header: "方案", question: "选方案", options: [{ label: "A（推荐）" }, { label: "B" }] },
        { header: "文字", question: "写说明" },
      ],
    });
    const { methods } = mount(view);
    expect(screen.queryByText("写说明")).toBeNull();
    expect(screen.getByText("推荐").className).toBe("badge accent rec");
    fireEvent.keyDown(window, { key: "1" });
    await screen.findByRole("textbox", { name: "写说明 · 回答" });
    expect(screen.getByRole("tab", { name: /方案/ }).textContent).toContain("✓");
    expect(screen.getByRole("button", { name: "提交" })).toHaveProperty("disabled", true);
    const field = screen.getByRole("textbox");
    fireEvent.keyDown(field, { key: "2" });
    fireEvent.change(field, { target: { value: "说明2" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() =>
      expect(methods.respondQuestion).toHaveBeenCalledWith("question-1", {
        answers: [{ selected: ["A（推荐）"] }, { selected: [], text: "说明2" }],
      }),
    );
    expect(screen.getByText("正在发送回答…")).toBeTruthy();
    expect(screen.getByRole("button", { name: "提交" })).toHaveProperty("disabled", true);
  });

  it("其他就地展开且单选互斥，页签可回看，拒答可撤销", () => {
    const view = createSessionView();
    view.pendingQuestion = question();
    mount(view);
    fireEvent.click(screen.getByRole("radio", { name: /其他/ }));
    const other = screen.getByRole("textbox");
    expect(document.activeElement).toBe(other);
    fireEvent.change(other, { target: { value: "别的" } });
    fireEvent.keyDown(other, { key: "1" });
    expect(screen.getByRole("radio", { name: /SQLite/ }).getAttribute("aria-checked")).toBe(
      "false",
    );
    fireEvent.click(screen.getByRole("radio", { name: /SQLite/ }));
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "拒绝回答" }));
    expect(screen.getByRole("tab", { name: /存储/ }).textContent).toContain("—");
    fireEvent.click(screen.getByRole("button", { name: "撤销拒绝回答" }));
    expect(screen.getByRole("tab", { name: /存储/ }).textContent).not.toContain("—");
    fireEvent.click(screen.getByRole("tab", { name: "第2题" }));
    expect(screen.getByText("选择功能")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "存储" }));
    expect(screen.getByText("选择数据库")).toBeTruthy();
  });

  it("等待工具按 callId 显示等待你回答而没有转圈秒数，完成后恢复", () => {
    const view = createSessionView();
    view.pendingQuestion = question();
    view.entries = [
      tool({ callId: "ask-1", name: "custom_question", status: "running", result: undefined }),
    ];
    const rendered = mount(view);
    expect(screen.getByText("等待你回答")).toBeTruthy();
    expect(rendered.container.querySelector(".tool-spin, .tool-secs")).toBeNull();
    view.pendingQuestion = undefined;
    view.entries = [tool({ callId: "ask-1", name: "custom_question" })];
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    expect(screen.queryByText("等待你回答")).toBeNull();
  });
  it("按题目顺序回传单选、多选+其他、自由文本，没有权限操作", async () => {
    const view = createSessionView();
    view.pendingQuestion = question();
    const { methods } = mount(view);
    fireEvent.click(screen.getByRole("radio", { name: /SQLite/ }));
    fireEvent.click(screen.getByRole("button", { name: "下一题" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "缓存" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "搜索" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /其他/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "选择功能 · 其他" }), {
      target: { value: "  导出  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "下一题" }));
    fireEvent.change(screen.getByRole("textbox", { name: "补充说明 · 回答" }), {
      target: { value: "  必须离线  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    await waitFor(() =>
      expect(methods.respondQuestion).toHaveBeenCalledWith("question-1", {
        answers: [
          { selected: ["SQLite"] },
          { selected: ["缓存", "搜索"], text: "导出" },
          { selected: [], text: "必须离线" },
        ],
      }),
    );
    expect(methods.respondPermission).not.toHaveBeenCalled();
    expect(methods.interrupt).not.toHaveBeenCalled();
    expect(view.pendingQuestion).toBeDefined();
  });

  it("不允许自由文本的选择题不显示「其他」，数字键也不能打开它", async () => {
    const view = createSessionView();
    view.pendingQuestion = question({
      questions: [{ question: "选择存储", allowText: false, options: [{ label: "SQLite" }] }],
    });
    const { methods } = mount(view);
    const card = screen.getByRole("region", { name: "提问" });
    expect(within(card).queryByText("其他…")).toBeNull();
    fireEvent.keyDown(card, { key: "2" });
    expect(within(card).queryByRole("textbox", { name: "选择存储 · 其他" })).toBeNull();
    fireEvent.click(within(card).getByRole("radio", { name: /SQLite/ }));
    fireEvent.click(within(card).getByRole("button", { name: "提交" }));
    await waitFor(() =>
      expect(methods.respondQuestion).toHaveBeenCalledWith("question-1", {
        answers: [{ selected: ["SQLite"] }],
      }),
    );
  });

  it("单选的其他文字清掉选项，逐题拒绝只回传 declined", async () => {
    const view = createSessionView();
    view.pendingQuestion = question();
    const { methods } = mount(view);
    fireEvent.click(screen.getByRole("radio", { name: /SQLite/ }));
    fireEvent.click(screen.getByRole("radio", { name: /其他/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "选择数据库 · 其他" }), {
      target: { value: "自建" },
    });
    fireEvent.click(screen.getByRole("button", { name: "下一题" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "缓存" }));
    fireEvent.click(screen.getByRole("button", { name: "拒绝回答" }));
    expect(screen.getByRole("button", { name: "撤销拒绝回答" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "下一题" }));
    expect(screen.getByRole("button", { name: "提交" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "拒绝回答" }));
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    await waitFor(() =>
      expect(methods.respondQuestion).toHaveBeenCalledWith("question-1", {
        answers: [{ selected: [], text: "自建" }, { declined: true }, { declined: true }],
      }),
    );
  });

  it("自由文本按 Unicode 字符限制为 2000；空答案禁用提交", async () => {
    const view = createSessionView();
    view.pendingQuestion = question({ questions: [{ question: "说明" }] });
    const { methods } = mount(view);
    fireEvent.change(screen.getByRole("textbox", { name: "说明 · 回答" }), {
      target: { value: "😀".repeat(2001) },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    await waitFor(() =>
      expect(methods.respondQuestion).toHaveBeenCalledWith("question-1", {
        answers: [{ selected: [], text: "😀".repeat(2000) }],
      }),
    );
  });

  it("自由回答仅附文件可提交，支持添加与移除", async () => {
    const view = createSessionView();
    view.pendingQuestion = question({ questions: [{ question: "提供日志" }] });
    const { methods } = mount(view);
    const file = new File(["error\n"], "build.log", { type: "text/plain" });
    fireEvent.change(screen.getByLabelText("回答附件"), { target: { files: [file] } });
    expect(await screen.findByRole("button", { name: "移除 build.log" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "提交" })).toHaveProperty("disabled", false);
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    await waitFor(() =>
      expect(methods.respondQuestion).toHaveBeenCalledWith("question-1", {
        answers: [
          {
            selected: [],
            attachments: [expect.objectContaining({ label: "build.log", mimeType: "text/plain" })],
          },
        ],
      }),
    );
  });

  it("其他可附文件，切回预设选项清空附件", async () => {
    const view = createSessionView();
    view.pendingQuestion = question({
      questions: [{ question: "选方案", options: [{ label: "A" }, { label: "B" }] }],
    });
    const { methods } = mount(view);
    expect(screen.queryByRole("button", { name: "添加文件" })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /其他/ }));
    expect(screen.getByRole("button", { name: "添加文件" }).closest(".qfoot")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("回答附件"), {
      target: { files: [new File(["x"], "other.log")] },
    });
    expect(await screen.findByRole("button", { name: "移除 other.log" })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /A/ }));
    expect(screen.queryByRole("button", { name: "添加文件" })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /其他/ }));
    expect(screen.queryByRole("button", { name: "移除 other.log" })).toBeNull();
    fireEvent.change(screen.getByLabelText("回答附件"), {
      target: { files: [new File(["x"], "other.log")] },
    });
    await screen.findByRole("button", { name: "移除 other.log" });
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    await waitFor(() =>
      expect(methods.respondQuestion).toHaveBeenCalledWith("question-1", {
        answers: [{ selected: [], attachments: [expect.objectContaining({ label: "other.log" })] }],
      }),
    );
  });

  it("请求失败显示服务端错误，新 requestId 清空旧答案", async () => {
    const view = createSessionView();
    view.pendingQuestion = question({ questions: [{ question: "说明" }] });
    const rendered = mount(view);
    rendered.methods.respondQuestion.mockRejectedValueOnce(new Error("invalid_reply"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "旧答案" } });
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "发送失败：invalid_reply",
    );
    view.pendingQuestion = question({
      requestId: "question-new",
      questions: [{ question: "说明" }],
    });
    rendered.rerender(
      <QuestionCard
        key={view.pendingQuestion.requestId}
        pending={view.pendingQuestion}
        session={rendered.session}
      />,
    );
    expect(screen.getByRole("textbox")).toHaveProperty("value", "");
    expect(screen.getByRole("button", { name: "提交" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "拒绝回答" }));
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    await waitFor(() =>
      expect(rendered.methods.respondQuestion).toHaveBeenLastCalledWith("question-new", {
        answers: [{ declined: true }],
      }),
    );
  });

  it("「其他」为多行 textarea：粘贴多行保留换行，Shift+Enter 换行，组字中 Enter 不提交，Enter 提交", async () => {
    const view = createSessionView();
    view.pendingQuestion = question({
      questions: [
        {
          header: "方案",
          question: "测试失败的用例怎么处理？",
          options: [{ label: "修实现" }, { label: "更新断言" }],
        },
      ],
    });
    const { methods } = mount(view);
    fireEvent.click(screen.getByRole("radio", { name: /其他/ }));
    const other = screen.getByRole("textbox", { name: "测试失败的用例怎么处理？ · 其他" });
    expect(other.tagName).toBe("TEXTAREA");

    // 粘贴多行文字后，换行保留在值里
    const multiLine = "1. 先修实现\n2. 补回归测试\n3. 更新文档";
    fireEvent.change(other, { target: { value: multiLine } });
    expect(other).toHaveProperty("value", multiLine);

    // Shift+Enter 用于换行，不触发提交
    const shiftEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    other.dispatchEvent(shiftEnter);
    expect(shiftEnter.defaultPrevented).toBe(false);
    expect(methods.respondQuestion).not.toHaveBeenCalled();

    // 输入法组字中的 Enter（isComposing / compositionStart / keyCode=229）不提交
    other.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    fireEvent.compositionStart(other);
    fireEvent.keyDown(other, { key: "Enter" });
    fireEvent.compositionEnd(other);
    expect(methods.respondQuestion).not.toHaveBeenCalled();

    // 普通 Enter 提交，结果里换行保留
    fireEvent.keyDown(other, { key: "Enter" });
    await waitFor(() =>
      expect(methods.respondQuestion).toHaveBeenCalledWith("question-1", {
        answers: [{ selected: [], text: multiLine }],
      }),
    );

    // 卡片收起后，ask_user 工具行展开的「问 / 答」里保留换行
    view.pendingQuestion = undefined;
    const askEntry = tool({
      callId: "ask-1",
      name: "ask_user",
      status: "ok",
    });
    if (askEntry.result) {
      askEntry.result.modelContent = `问：测试失败的用例怎么处理？\n答：补充：${multiLine}`;
      askEntry.result.output = {
        answers: [{ question: "测试失败的用例怎么处理？", selected: [], text: multiLine }],
      };
    }
    view.entries = [askEntry];
    const completed = mount(view);
    fireEvent.click(completed.getByLabelText("工具详细信息"));
    const pre = completed.container.querySelector(".conversation-tool-output");
    expect(pre?.textContent).toBe(`问：测试失败的用例怎么处理？\n答：补充：${multiLine}`);
  });
});

describe("Conversation 渲染与滚动", () => {
  it("用户原文、助手 Markdown、折叠思考、通知和工具 diff 均可读", () => {
    const view = createSessionView();
    view.entries = [
      {
        kind: "user",
        key: "user-1",
        seq: 1,
        turnId: "turn-1",
        content: [{ type: "text", text: "**不解析用户 Markdown**" }],
      },
      assistant({
        text: "# 结果\n\n**完成**\n\n| 文件 | 状态 |\n| --- | --- |\n| file.ts | 已修改 |\n\n```ts\nconst n = 1;\n```",
      }),
      tool(),
      {
        kind: "notice",
        key: "notice-1",
        seq: 4,
        subtype: "config",
        message: "模型已切换",
        payload: {},
      },
    ];
    view.notices = [{ level: "warning", code: "provider_warning", message: "响应较慢" }];
    const { container } = mount(view);
    expect(screen.getByText("**不解析用户 Markdown**")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "结果" })).toBeTruthy();
    expect(container.querySelector("strong")?.textContent).toBe("完成");
    expect(screen.getByRole("table")).toBeTruthy();
    expect(screen.getByText("const n = 1;")).toBeTruthy();
    const reasoning = screen.getByRole("button", { name: "思考" });
    expect(reasoning.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("先检查文件")).toBeNull();
    fireEvent.click(reasoning);
    expect(reasoning.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("先检查文件")).toBeTruthy();
    // config 子类不进消息流
    expect(screen.queryByText("模型已切换")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("响应较慢");
    const card = container.querySelector("article.tool");
    expect(card?.textContent).toContain("file.ts");
    expect(card?.textContent).toContain("+1");
    expect(card?.textContent).toContain("−1");
    expect({
      action: card?.querySelector(".tool-name")?.textContent,
      path: card?.querySelector(".tool-arg")?.textContent,
      added: card?.querySelector(".tool-counts .diff-add")?.textContent,
      deleted: card?.querySelector(".tool-counts .diff-del")?.textContent,
      expanded: card?.querySelector(".tool-line")?.getAttribute("aria-expanded"),
      diffRows: card?.querySelectorAll(".diff-row").length,
    }).toMatchInlineSnapshot(`
      {
        "action": "编辑",
        "added": "+1",
        "deleted": "−1",
        "diffRows": 0,
        "expanded": "false",
        "path": "file.ts",
      }
    `);
    expect(container.querySelector(".diff-body")).toBeNull();
    fireEvent.click(screen.getByLabelText("工具详细信息"));
    expect(container.querySelector(".diff-row.diff-row-add code")?.textContent).toBe("new");
    expect(container.querySelector(".diff-row.diff-row-delete code")?.textContent).toBe("old");
    expect(container.querySelector(".diff-row.diff-row-delete .diff-num")?.textContent).toBe("1");
  });

  it("原始 HTML、事件属性、脚本、远程图片和不允许的 URL 不产生执行元素", () => {
    const view = createSessionView();
    view.entries = [
      assistant({
        text: '<script>window.pwned = true</script>\n\n<img src="https://track.example/pixel" onerror="alert(1)">\n\n[危险](javascript:alert%281%29) [文件](file:///secret) ![跟踪](https://track.example/pixel)\n\n[站点](https://example.com/)',
      }),
    ];
    const { container, openUrl } = mount(view);
    expect(container.querySelector("script, img, iframe, object, embed")).toBeNull();
    expect(container.querySelector("[onerror], [onclick]")).toBeNull();
    expect(container.textContent).toContain("<script>window.pwned = true</script>");
    expect(container.querySelectorAll("a")).toHaveLength(1);
    expect(openUrl).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("link", { name: "站点" }));
    expect(openUrl).toHaveBeenCalledWith("https://example.com/");
  });

  it("支持逐文件 apply_patch diff 和纯改名标题", () => {
    const view = createSessionView();
    const entry = tool();
    if (!entry.result) throw new Error("fixture 缺少结果");
    entry.result.output = {
      files: [
        { path: "a.ts", op: "update", diff: "@@ -1 +1 @@\n-a\n+b" },
        { path: "old.ts", op: "move", movedTo: "new.ts" },
      ],
    };
    view.entries = [entry];
    const { container } = mount(view);
    const cards = container.querySelectorAll(".tool-details");
    expect(cards).toHaveLength(2);
    expect(cards[0]?.textContent).toContain("a.ts");
    expect(cards[0]?.textContent).toContain("+1");
    expect(cards[1]?.textContent).toContain("old.ts → new.ts");
    expect(cards[1]?.querySelector(".diff-add, .diff-del")).toBeNull();
    expect(container.querySelector(".diff-body")).toBeNull();
  });

  it("diff 只剥一个标记，保留第二字符和缩进，不把 hunk 与换行元信息当正文", () => {
    const view = createSessionView();
    const entry = tool();
    if (!entry.result) throw new Error("fixture 缺少结果");
    entry.result.output = {
      path: "file.ts",
      diff: [
        "diff --git a/file.ts b/file.ts",
        "index abc..def 100644",
        "--- a/file.ts",
        "+++ b/file.ts",
        "@@ -2,3 +2,3 @@",
        "-  old",
        "+  new",
        "   keep",
        "--negative",
        "++positive",
        "\\ No newline at end of file",
        "@@ malformed metadata",
        "@@ -8 +8 @@",
        "-\told",
        "+\tnew",
      ].join("\n"),
    };
    view.entries = [entry];
    const { container } = mount(view);
    fireEvent.click(screen.getByLabelText("工具详细信息"));
    expect(
      Array.from(container.querySelectorAll(".diff-row code"), (node) => node.textContent),
    ).toEqual(["  old", "  new", "  keep", "-negative", "+positive", "\told", "\tnew"]);
    expect(Array.from(container.querySelectorAll(".diff-num"), (node) => node.textContent)).toEqual(
      ["2", "2", "3", "4", "4", "8", "8"],
    );
    expect(container.querySelectorAll(".diff-sep")).toHaveLength(1);
    expect(container.querySelector(".diff-body")?.textContent).not.toMatch(
      /@@|No newline|diff --git|index abc|a\/file.ts|b\/file.ts/,
    );
    expect(container.querySelector(".tool-counts .diff-add")?.textContent).toBe("+3");
    expect(container.querySelector(".tool-counts .diff-del")?.textContent).toBe("−3");
    const rows = container.querySelectorAll(".diff-row:not(.diff-sep)");
    expect(container.querySelectorAll(".diff-row-add")).toHaveLength(3);
    expect(container.querySelectorAll(".diff-row-delete")).toHaveLength(3);
    const countClasses = Array.from(
      container.querySelectorAll(".tool-counts .diff-add, .tool-counts .diff-del"),
      (node) => Array.from(node.classList),
    ).flat();
    expect(countClasses).toEqual(["diff-add", "diff-del"]);
    for (const row of rows) {
      for (const countClass of countClasses) {
        expect(row.classList.contains(countClass)).toBe(false);
      }
      expect(Array.from(row.children, (node) => node.className || node.tagName)).toEqual([
        "diff-num",
        "diff-mark",
        "CODE",
      ]);
    }
    expect(container.querySelector(".diff-row-add .diff-mark")?.textContent).toBe("+");
    expect(container.querySelector(".diff-row-delete .diff-mark")?.textContent).toBe("−");
    expect(container.querySelector(".diff-add-row, .diff-delete")).toBeNull();
  });

  it("edit 展开只显示 diff、元信息与默认收起的详情", () => {
    const view = createSessionView();
    const entry = tool({ subjects: [{ kind: "edit", target: "file.ts" }] });
    if (!entry.result) throw new Error("fixture 缺少结果");
    entry.result.modelContent = "Success. Updated the following files: M Z:/project/file.ts";
    entry.result.output = { ...(entry.result.output as object), replaced: 2 };
    view.entries = [entry];
    const { container } = mount(view);
    fireEvent.click(screen.getByLabelText("工具详细信息"));
    expect(container.querySelector(".diff-body")).not.toBeNull();
    expect(container.querySelector(".conversation-subjects")).toBeNull();
    expect(container.textContent).not.toContain("Success.");
    expect(screen.getByText("2 处替换")).toBeTruthy();
    const toggle = screen.getByRole("button", { name: "详情" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("region", { name: "参数" })).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByRole("region", { name: "参数" }).textContent).toContain("old_string");
    expect(screen.getByRole("region", { name: "结果" }).textContent).toContain("replaced");
  });

  it.each([undefined, "Z:/project/src"])(
    "shell 主体显示完整命令、输出与退出码，目录仅来自 cwd（%s）",
    (cwd) => {
      const view = createSessionView();
      const entry = tool({
        name: "shell",
        input: { command: "echo first\necho second", ...(cwd ? { cwd } : {}) },
      });
      if (!entry.result) throw new Error("fixture 缺少结果");
      entry.result.output = { exitCode: 0 };
      entry.result.modelContent = "first\nsecond";
      view.entries = [entry];
      const { container } = mount(view);
      fireEvent.click(screen.getByLabelText("工具详细信息"));
      expect(container.querySelector(".tool-command")?.textContent).toBe(
        "$ echo first\necho second",
      );
      expect(container.querySelector(".conversation-tool-output")?.textContent).toBe(
        "first\nsecond",
      );
      expect(screen.getByText("退出码 0")).toBeTruthy();
      expect(container.querySelector(".tool-info")?.textContent.includes("目录")).toBe(
        cwd !== undefined,
      );
    },
  );

  it("参数与结果为空不显示详情，普通结果路径相对化", () => {
    const view = createSessionView();
    const entry = tool({ name: "custom", input: {} });
    if (!entry.result) throw new Error("fixture 缺少结果");
    entry.result.output = {};
    entry.result.modelContent = "结果：Z:/project/src/file.ts";
    view.entries = [entry];
    const { container } = mount(view);
    fireEvent.click(screen.getByLabelText("工具详细信息"));
    expect(screen.queryByRole("button", { name: "详情" })).toBeNull();
    expect(container.querySelector(".conversation-tool-output")?.textContent).toBe(
      "结果：src/file.ts",
    );
  });

  it.each([
    [{ path: "fixture.png", mimeType: "image/png", width: 1, height: 1, bytes: 68 }, null],
    [{ path: "fixture.txt", offset: 1, totalLines: 2, returnedLines: 2 }, "2 行"],
    [{ path: "empty.txt", offset: 2, totalLines: 1, returnedLines: 0 }, "0 行"],
  ] as const)("读取结果按实际行数显示行尾（%j）", (output, summary) => {
    const view = createSessionView();
    const entry = tool({ name: "read", input: { path: output.path } });
    if (!entry.result) throw new Error("fixture 缺少结果");
    entry.result.output = output;
    view.entries = [entry];
    mount(view);
    const row = screen.getByLabelText("工具详细信息");
    if (summary === null) expect(row.textContent).not.toMatch(/\d+ 行/);
    else expect(row.textContent).toContain(summary);
  });

  it("读取工具默认只有单行摘要，完整输出和主体说明在折叠详情中", () => {
    const view = createSessionView();
    const entry = tool({
      name: "read",
      input: { path: "large.ts" },
      subjects: [{ kind: "read", target: "large.ts", detail: "读取源文件" }],
    });
    if (!entry.result) throw new Error("fixture 缺少结果");
    entry.result.modelContent = "源文件行\n".repeat(300);
    entry.result.output = { path: "large.ts", returnedLines: 300 };
    view.entries = [entry];
    mount(view);
    const article = screen.getByRole("article", { name: "工具 read" });
    const summary = within(article).getByLabelText("工具详细信息");
    expect(summary.textContent).toContain("读取");
    expect(summary.textContent).toContain("large.ts");
    expect(summary.textContent).not.toContain("源文件行");
    expect(summary.closest("details")?.open).toBe(false);
    expect(within(article).queryByText("读取源文件")).toBeNull();
    fireEvent.click(summary);
    expect(summary.closest("details")?.open).toBe(true);
    expect(article.textContent).toContain("源文件行");
  });

  it("待完成的助手正文保持隐藏，思考和工具参数仍随视图更新", () => {
    const view = createSessionView();
    view.live.assistants = [
      {
        kind: "assistant",
        messageId: "live-1",
        turnId: "turn-1",
        text: "正在",
        reasoning: "思考增量",
      },
    ];
    view.live.tools = [
      {
        kind: "tool",
        callId: "live-tool",
        name: "shell",
        turnId: "turn-1",
        inputText: '{"command":',
      },
    ];
    view.entries = [tool({ status: "running", result: undefined, liveOutput: "第一行" })];
    const rendered = mount(view);
    expect(screen.queryByLabelText("工具实时输出")).toBeNull();
    expect(rendered.container.querySelector(".tool-live")?.textContent).toBe("第一行");
    const liveRow = screen.getByRole("article", { name: "工具 shell" });
    expect(liveRow.querySelector(".tool-arg")?.textContent).toBe("");
    expect(liveRow.textContent).not.toContain('{"command":');
    const assistant = view.live.assistants[0];
    const liveTool = view.live.tools[0];
    if (assistant === undefined || liveTool === undefined) throw new Error("缺少流式条目");
    assistant.text = "正在 **回复**";
    liveTool.inputText += '"pwd"}';
    view.revision += 1;
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    expect(screen.queryByRole("status", { name: "回复中" })).toBeNull();
    expect(screen.queryByText("回复", { selector: "strong" })).toBeNull();
    expect(liveRow.querySelector(".tool-arg")?.textContent).toBe("pwd");
    expect(liveRow.textContent).not.toContain('{"command"');
  });

  it("实时工具默认收起显示最后非空行和秒数，点击展开滚底，完成保持用户选择", () => {
    vi.useFakeTimers();
    try {
      const view = createSessionView();
      const entry = tool({
        name: "shell",
        status: "running",
        result: undefined,
        liveOutput: "第一行\n最后一行\n  \n",
      });
      view.entries = [entry];
      const rendered = mount(view);
      const summary = screen.getByLabelText("工具详细信息");
      expect(summary.getAttribute("aria-expanded")).toBe("false");
      expect(rendered.container.querySelector(".tool-live")?.textContent).toBe("最后一行");
      expect(rendered.container.querySelector(".tool-spin")).not.toBeNull();
      expect(screen.queryByLabelText("工具实时输出")).toBeNull();
      expect(rendered.container.querySelector(".conversation-tool-progress")).toBeNull();
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(rendered.container.querySelector(".tool-secs")?.textContent).toBe("2 秒");
      fireEvent.click(summary);
      const output = screen.getByLabelText("工具实时输出");
      Object.defineProperty(output, "scrollHeight", { value: 250, configurable: true });
      entry.liveOutput += "新输出";
      view.revision += 1;
      rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
      expect(output.scrollTop).toBe(250);
      entry.status = "ok";
      const result = tool().result;
      if (!result) throw new Error("fixture 缺少结果");
      entry.result = { ...result, output: { exitCode: 0 }, modelContent: "完整执行结果" };
      view.revision += 1;
      rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
      expect(summary.closest("details")?.open).toBe(true);
      expect(screen.getByText("完整执行结果")).toBeTruthy();
      expect(screen.queryByLabelText("工具实时输出")).toBeNull();
      expect(rendered.container.querySelector(".tool-spin, .tool-secs")).toBeNull();
      fireEvent.click(summary);
      expect(summary.closest("details")?.open).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("未点击的实时工具完成后仍收起，编辑完成继承运行时展开选择", () => {
    const view = createSessionView();
    const entry = tool({ status: "running", result: undefined, liveOutput: "处理中" });
    view.entries = [entry];
    const rendered = mount(view);
    entry.status = "ok";
    entry.result = tool().result;
    view.revision += 1;
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    expect(rendered.container.querySelector(".diff-body")).toBeNull();
    fireEvent.click(screen.getByLabelText("工具详细信息"));
    expect(rendered.container.querySelector(".diff-body")).not.toBeNull();
    cleanup();
    const running = tool({ status: "running", result: undefined, liveOutput: "编辑中" });
    view.entries = [running];
    const opened = mount(view);
    fireEvent.click(screen.getByLabelText("工具详细信息"));
    running.status = "ok";
    running.result = tool().result;
    view.revision += 1;
    opened.rerender(<Conversation view={view} {...conversationProps(opened)} />);
    expect(opened.container.querySelector(".diff-body")).not.toBeNull();
  });

  it("写入只显示新增计数，展开选择在重新渲染后保留", () => {
    const view = createSessionView();
    const entry = tool({ name: "write", input: { path: "new.ts", content: "a\nb\n" } });
    if (!entry.result) throw new Error("fixture 缺少结果");
    entry.result.output = { created: true, path: "new.ts" };
    view.entries = [entry];
    const rendered = mount(view);
    expect(rendered.container.querySelector(".diff-add")?.textContent).toBe("+2");
    expect(rendered.container.querySelector(".diff-del, .diff-body")).toBeNull();
    fireEvent.click(screen.getByLabelText("工具详细信息"));
    view.revision += 1;
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    expect(rendered.container.querySelectorAll(".diff-row-add")).toHaveLength(2);
  });

  it("多文件各自收起，路径 key 在结果重排后保持展开选择", () => {
    const view = createSessionView();
    const entry = tool();
    if (!entry.result) throw new Error("fixture 缺少结果");
    const files = [
      { path: "a.ts", diff: "@@ -1 +1 @@\n-a\n+b" },
      { path: "b.ts", diff: "@@ -1 +1 @@\n-c\n+d" },
    ];
    entry.result.output = { files };
    view.entries = [entry];
    const rendered = mount(view);
    expect(rendered.container.querySelectorAll(".diff-body")).toHaveLength(0);
    const first = rendered.container.querySelector(".tool-line");
    if (!first) throw new Error("缺少文件行");
    fireEvent.click(first);
    entry.result.output = { files: [...files].reverse() };
    view.revision += 1;
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    const cards = rendered.container.querySelectorAll(".tool-details");
    expect(cards[0]?.querySelector(".tool-arg")?.textContent).toBe("b.ts");
    expect(cards[0]?.querySelector(".diff-body")).toBeNull();
    expect(cards[1]?.querySelector(".tool-arg")?.textContent).toBe("a.ts");
    expect(cards[1]?.querySelector(".diff-body")).not.toBeNull();
  });

  it("运行工具出错后不自动展开，也不收起用户已展开的详情", () => {
    const view = createSessionView();
    const entry = tool({ status: "running", result: undefined, liveOutput: "处理中" });
    view.entries = [entry];
    const rendered = mount(view);
    entry.status = "error";
    entry.result = failedTool("write_failed", "请读取文件").result;
    view.revision += 1;
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    const summary = screen.getByLabelText("工具详细信息");
    expect(summary.closest("details")?.open).toBe(false);
    fireEvent.click(summary);
    view.revision += 1;
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    expect(summary.closest("details")?.open).toBe(true);
    // 普通错误无句末标点：行尾摘要与展开原文同文，展开后两处都显示
    expect(screen.getAllByText("请读取文件")).toHaveLength(2);
  });

  it("用户上翻后增量不会拉回；回到底部继续跟随，切会话重置", () => {
    const view = createSessionView();
    view.live.assistants = [
      { kind: "assistant", messageId: "live-1", turnId: "turn-1", text: "第一段", reasoning: "" },
    ];
    const rendered = mount(view);
    const scroll = screen.getByRole("region", { name: "会话消息" });
    let height = 1000;
    let top = 0;
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, get: () => height },
      clientHeight: { configurable: true, get: () => 200 },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (value: number) => {
          top = Math.max(0, Math.min(value, height - 200));
        },
      },
    });
    view.revision += 1;
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    expect(top).toBe(800);
    fireEvent.wheel(scroll, { deltaY: -100 });
    scroll.scrollTop = 300;
    fireEvent.scroll(scroll);
    height = 1300;
    const assistant = view.live.assistants[0];
    if (assistant === undefined) throw new Error("缺少流式回复");
    assistant.text += " 第二段";
    view.revision += 1;
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    expect(top).toBe(300);
    const jump = screen.getByRole("button", { name: "回到最新消息" });
    const jumpRow = jump.parentElement;
    expect(jumpRow?.className).toBe("conversation-jump-row");
    expect(jumpRow?.previousElementSibling).toBe(scroll);
    expect(jumpRow?.parentElement?.className).toBe("conversation");
    expect(scroll.contains(jumpRow)).toBe(false);
    expect(scroll.contains(jump)).toBe(false);
    fireEvent.click(jump);
    expect(top).toBe(1100);
    expect(rendered.container.querySelector(".conversation-jump-row")).toBeNull();
    height = 1500;
    view.revision += 1;
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    expect(top).toBe(1300);
    scroll.scrollTop = 400;
    fireEvent.scroll(scroll);
    expect(screen.getByRole("button", { name: "回到最新消息" })).toBeTruthy();
    scroll.scrollTop = 1300;
    fireEvent.scroll(scroll);
    expect(rendered.container.querySelector(".conversation-jump-row")).toBeNull();
    scroll.scrollTop = 400;
    fireEvent.scroll(scroll);
    const next = sessionFixture("session-2");
    rendered.rerender(
      <Conversation
        view={createSessionView()}
        {...conversationProps({ session: next.session, openUrl: rendered.openUrl })}
      />,
    );
    expect(screen.queryByRole("button", { name: "回到最新消息" })).toBeNull();
    expect(rendered.container.querySelector(".conversation-jump-row")).toBeNull();
  });

  it.each<[boolean, number, string]>([
    [true, 0, "思考"],
    [true, 999, "思考"],
    [true, 1000, "思考中 1s"],
    [true, 2500, "思考中 2s"],
    [false, 0, "思考"],
    [false, 999, "思考"],
    [false, 1000, "思考了 1s"],
    [false, 2500, "思考了 2s"],
  ])("思考 active=%s、%dms 展示 %s", (active, elapsed, label) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      const listeners = new Set<(event: RuntimeEvent) => void>();
      const view = createSessionView();
      view.entries = [assistant({ reasoning: "先检查文件" })];
      mount(view, {
        subscribeEvents: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      });
      const emit = (kind: "reasoning" | "text", delta: string) => {
        const event: RuntimeEvent = {
          type: "message.assistant.delta",
          sessionId: "session-1",
          runId: "run-1",
          eseq: kind === "reasoning" ? 1 : 2,
          afterSeq: 1,
          time: new Date().toISOString(),
          turnId: "turn-1",
          payload: { messageId: "message-1", kind, delta },
        };
        for (const listener of listeners) listener(event);
      };
      act(() => {
        emit("reasoning", "先检查文件");
      });
      act(() => {
        vi.advanceTimersByTime(elapsed);
        if (!active) emit("text", "完成");
      });
      const summary = screen.getByText(label, { selector: ".think-label" });
      expect(summary.textContent).toBe(label);
      expect(summary.closest("button")?.getAttribute("aria-expanded")).toBe("false");
      if (!active) {
        act(() => {
          vi.advanceTimersByTime(3000);
        });
        expect(summary.textContent).toBe(label);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("思考进行中过了 4 秒后轮换文案，秒数保留，结束后显示「思考了」", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      const listeners = new Set<(event: RuntimeEvent) => void>();
      const view = createSessionView();
      view.entries = [assistant({ reasoning: "先检查文件" })];
      const rendered = mount(view, {
        subscribeEvents: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      });
      const emit = (kind: "reasoning" | "text", delta: string) => {
        const event: RuntimeEvent = {
          type: "message.assistant.delta",
          sessionId: "session-1",
          runId: "run-1",
          eseq: kind === "reasoning" ? 1 : 2,
          afterSeq: 1,
          time: new Date().toISOString(),
          turnId: "turn-1",
          payload: { messageId: "message-1", kind, delta },
        };
        for (const listener of listeners) listener(event);
      };
      act(() => {
        emit("reasoning", "先检查文件");
      });
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.getByText("思考中 1s", { selector: ".think-label" }).textContent).toBe(
        "思考中 1s",
      );
      expect(rendered.container.querySelector(".think-h .sr-only")?.textContent).toBe("思考中");
      expect(rendered.container.querySelector(".think-label")?.getAttribute("aria-hidden")).toBe(
        "true",
      );

      act(() => {
        vi.advanceTimersByTime(3000);
      });
      const rotated = screen.getByText("推理中 4s", { selector: ".think-label" });
      expect(rotated.textContent).toBe("推理中 4s");
      expect(rendered.container.querySelector(".think-h .sr-only")?.textContent).toBe("思考中");

      const button = rotated.closest("button");
      expect(button).not.toBeNull();
      if (button) fireEvent.click(button);
      expect(rendered.container.querySelector(".think-label")?.textContent).toBe("推理中4 秒");

      act(() => {
        emit("text", "完成");
      });
      expect(rendered.container.querySelector(".think-h .sr-only")).toBeNull();
      expect(
        rendered.container.querySelector(".think-label")?.getAttribute("aria-hidden"),
      ).toBeNull();
      expect(rendered.container.querySelector(".think-label")?.textContent).toBe("思考4 秒");
      if (button) fireEvent.click(button);
      expect(screen.getByText("思考了 4s", { selector: ".think-label" }).textContent).toBe(
        "思考了 4s",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("思考文案切换在允许动效时做 200ms 淡入淡出，禁用动效时直接换字", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: no-preference)",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    try {
      const listeners = new Set<(event: RuntimeEvent) => void>();
      const view = createSessionView();
      view.entries = [assistant({ reasoning: "先检查文件" })];
      const rendered = mount(view, {
        subscribeEvents: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      });
      act(() => {
        for (const listener of listeners) {
          listener({
            type: "message.assistant.delta",
            sessionId: "session-1",
            runId: "run-1",
            eseq: 1,
            afterSeq: 1,
            time: new Date().toISOString(),
            turnId: "turn-1",
            payload: { messageId: "message-1", kind: "reasoning", delta: "先检查文件" },
          });
        }
      });
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(rendered.container.querySelector(".think-label")?.textContent).toBe("思考中 1s");
      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(rendered.container.querySelector(".think-phrase-out")?.textContent).toBe("思考中");
      expect(rendered.container.querySelector(".think-phrase-in")?.textContent).toBe("推理中");

      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(rendered.container.querySelector(".think-phrase-out")).toBeNull();
      expect(rendered.container.querySelector(".think-label")?.textContent).toBe("推理中 4s");

      act(() => {
        document.documentElement.dataset.reduceMotion = "";
        vi.advanceTimersByTime(3800);
      });
      expect(rendered.container.querySelector(".think-phrase-out")).toBeNull();
      expect(rendered.container.querySelector(".think-phrase-in")).toBeNull();
      expect(rendered.container.querySelector(".think-label")?.textContent).toBe("梳理思路 8s");
    } finally {
      delete document.documentElement.dataset.reduceMotion;
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("思考文案切换动画同时上下滚动：200ms 同步淡出上移与淡入上移，纵向裁切不改基线", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(join(here, "..", "src", "conversation.css"), "utf8");
    const rule = (selector: string) => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
      const body = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";
      return body.replace(/\/\*[\s\S]*?\*\//g, "");
    };
    const keyframes = (name: string) => {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return (
        new RegExp(`@keyframes\\s+${escaped}\\s*\\{([\\s\\S]*?\\n\\s*\\})\\s*\\n\\s*\\}`).exec(
          css,
        )?.[1] ?? ""
      );
    };
    const slotRule = rule(".conversation .think-phrase-slot");
    expect(slotRule).toMatch(/display:\s*inline-grid/);
    expect(slotRule).toMatch(/clip-path:\s*inset\(0\s+-1em\)/);
    expect(slotRule).not.toMatch(/overflow(?:-y)?:\s*hidden/);
    expect(rule(".conversation .think-phrase-layer")).toMatch(/grid-area:\s*1\s*\/\s*1/);
    expect(rule(":root:not([data-reduce-motion]) .conversation .think-phrase-out")).toMatch(
      /animation:\s*nct-think-phrase-out\s+200ms\s+var\(--ease-both\)\s+forwards/,
    );
    expect(rule(":root:not([data-reduce-motion]) .conversation .think-phrase-in")).toMatch(
      /animation:\s*nct-think-phrase-in\s+200ms\s+var\(--ease-both\)\s+both/,
    );
    const outFrames = keyframes("nct-think-phrase-out");
    expect(outFrames).toMatch(/from\s*\{[^}]*opacity:\s*1;[^}]*transform:\s*translateY\(0\)/);
    expect(outFrames).toMatch(/to\s*\{[^}]*opacity:\s*0;[^}]*transform:\s*translateY\(-100%\)/);
    const inFrames = keyframes("nct-think-phrase-in");
    expect(inFrames).toMatch(/from\s*\{[^}]*opacity:\s*0;[^}]*transform:\s*translateY\(100%\)/);
    expect(inFrames).toMatch(/to\s*\{[^}]*opacity:\s*1;[^}]*transform:\s*translateY\(0\)/);
    const parentReset = rule(
      ":root:not([data-reduce-motion]) .conversation .think .think-label.shim:has(.think-phrase-slot) > .shim-clip",
    );
    expect(parentReset).toMatch(/visibility:\s*hidden/);
    expect(parentReset).not.toMatch(/animation:\s*none/);
    expect(
      rule(
        ":root:not([data-reduce-motion]) .conversation .tool.shim .tool-arg .shim-band, :root:not([data-reduce-motion]) .conversation .tool.shim .tool-arg .shim-hi",
      ),
    ).toMatch(/animation-delay:\s*calc\(var\(--shimmer-cycle\)\s*\*\s*0\.15\)/);
    expect(rule(":root:not([data-reduce-motion]) .conversation .shim-clip")).toMatch(
      /user-select:\s*none/,
    );
    expect(keyframes("nct-shimmer-band")).toMatch(/translateX\(-80%\)[\s\S]*translateX\(80%\)/);
    expect(keyframes("nct-shimmer-text")).toMatch(/translateX\(80%\)[\s\S]*translateX\(-80%\)/);
  });

  it("思考流光相位在挂载与切换文案时对齐同一时间原点，不影响淡入淡出动画", () => {
    vi.useFakeTimers();
    const listeners = new Set<(event: RuntimeEvent) => void>();
    const labelAnims = [
      { animationName: "nct-shimmer-band", startTime: 1234 },
      { animationName: "nct-shimmer-text", startTime: 1234 },
    ];
    const slotAnims = [
      { animationName: "nct-shimmer-band", startTime: 4000 },
      { animationName: "nct-shimmer-text", startTime: 4000 },
      { animationName: "nct-shimmer-band", startTime: 4000 },
      { animationName: "nct-shimmer-text", startTime: 4000 },
      { animationName: "nct-think-phrase-out", startTime: 4000 },
      { animationName: "nct-think-phrase-in", startTime: 4000 },
    ];
    const origGetAnimations = Element.prototype.getAnimations;
    Element.prototype.getAnimations = function (this: Element) {
      if (this.classList.contains("think-phrase-slot")) {
        return slotAnims as unknown as Animation[];
      }
      if (this.classList.contains("think-label")) {
        return labelAnims as unknown as Animation[];
      }
      return [];
    };
    try {
      vi.setSystemTime(0);
      vi.stubGlobal("matchMedia", (query: string) => ({
        matches: query === "(prefers-reduced-motion: no-preference)",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
      const view = createSessionView();
      view.entries = [assistant({ reasoning: "先检查文件" })];
      mount(view, {
        subscribeEvents: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      });
      act(() => {
        for (const listener of listeners) {
          listener({
            type: "message.assistant.delta",
            sessionId: "session-1",
            runId: "run-1",
            eseq: 1,
            afterSeq: 1,
            time: new Date().toISOString(),
            turnId: "turn-1",
            payload: { messageId: "message-1", kind: "reasoning", delta: "先检查文件" },
          });
        }
      });
      expect(labelAnims[0]?.startTime).toBe(0);
      expect(labelAnims[1]?.startTime).toBe(0);

      act(() => {
        vi.advanceTimersByTime(1000);
      });
      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(slotAnims[0]?.startTime).toBe(0);
      expect(slotAnims[1]?.startTime).toBe(0);
      expect(slotAnims[2]?.startTime).toBe(0);
      expect(slotAnims[3]?.startTime).toBe(0);
      expect(slotAnims[4]?.startTime).toBe(4000);
      expect(slotAnims[5]?.startTime).toBe(4000);
    } finally {
      Element.prototype.getAnimations = origGetAnimations;
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("流光叠层不产生重复 DOM 文本，不参与复制、对话内查找或读屏，关闭动效时不渲染流光", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: no-preference)",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const listeners = new Set<(event: RuntimeEvent) => void>();
    try {
      const view = createSessionView();
      view.status = "running_tool";
      view.entries = [
        assistant({ reasoning: "检查文件路径" }),
        tool({
          status: "running",
          name: "read",
          input: { path: "Z:\\project\\apps\\desktop\\src\\Conversation.tsx" },
          result: undefined,
        }),
      ];
      const rendered = mount(view, {
        subscribeEvents: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      });
      act(() => {
        for (const listener of listeners) {
          listener({
            type: "message.assistant.delta",
            sessionId: "session-1",
            runId: "run-1",
            eseq: 1,
            afterSeq: 1,
            time: new Date().toISOString(),
            turnId: "turn-1",
            payload: { messageId: "message-1", kind: "reasoning", delta: "检查文件路径" },
          });
        }
      });

      const toolRow = rendered.container.querySelector("article.tool.running.shim");
      expect(toolRow).not.toBeNull();
      if (toolRow === null) throw new Error("missing running tool row");
      const toolClips = toolRow.querySelectorAll(".shim-clip");
      expect(toolClips.length).toBe(2);
      for (const clip of toolClips) {
        expect(clip.getAttribute("aria-hidden")).toBe("true");
        expect(clip.textContent).toBe("");
      }
      expect(toolRow.querySelector(".tool-name")?.textContent).toBe("读取");
      expect(toolRow.querySelector(".tool-arg")?.textContent).toBe(
        "Conversation.tsx apps/desktop/src",
      );
      expect(collectElementMatchRanges(toolRow, "conversation.tsx")).toHaveLength(1);
      expect(collectElementMatchRanges(toolRow, "读取")).toHaveLength(1);

      const thinkLabel = rendered.container.querySelector(".think-label.shim");
      expect(thinkLabel).not.toBeNull();
      if (thinkLabel === null) throw new Error("missing think label");
      expect(thinkLabel.querySelector(".shim-clip")?.getAttribute("aria-hidden")).toBe("true");
      expect(thinkLabel.querySelector(".shim-clip")?.textContent).toBe("");
      expect(collectElementMatchRanges(thinkLabel, "思考")).toHaveLength(1);

      // 助理等待气泡同样不产生重复文本，且关闭动效时撤掉流光叠层
      const assistantView = createSessionView();
      assistantView.status = "thinking";
      assistantView.currentTurn = { turnId: "turn-1", turnIndex: 1 };
      const assistantRendered = mount(assistantView, {
        assistantChat: { sessionRow: () => undefined, onOpenSession: vi.fn() },
      });
      const replying = assistantRendered.container.querySelector(".assistant-replying");
      expect(replying).not.toBeNull();
      if (replying === null) throw new Error("missing assistant replying bubble");
      expect(replying.textContent).toBe("正在回复…");
      expect(replying.querySelector(".shim-clip")?.getAttribute("aria-hidden")).toBe("true");
      expect(replying.querySelector(".shim-clip")?.textContent).toBe("");
      expect(collectElementMatchRanges(replying, "正在回复")).toHaveLength(1);

      act(() => {
        document.documentElement.dataset.reduceMotion = "";
      });
      await waitFor(() => {
        expect(rendered.container.querySelectorAll(".shim-clip")).toHaveLength(0);
        expect(rendered.container.querySelector("article.tool.running .tool-spin")).not.toBeNull();
        expect(assistantRendered.container.querySelectorAll(".shim-clip")).toHaveLength(0);
      });
    } finally {
      delete document.documentElement.dataset.reduceMotion;
      vi.unstubAllGlobals();
    }
  });

  it("对话条目布局隔离不随 :hover 或 :focus-within 切换，助理页底边距容纳悬停操作栏", () => {
    const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
    const walkCss = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) files.push(...walkCss(full));
        else if (entry.name.endsWith(".css")) files.push(full);
      }
      return files;
    };
    const hoverContainOffenders: string[] = [];
    for (const file of walkCss(srcDir)) {
      const stripped = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      const ruleRe = /([^{}@]+)\{([^{}]*)\}/g;
      let match: RegExpExecArray | null;
      while ((match = ruleRe.exec(stripped)) !== null) {
        const selector = match[1]?.replace(/\s+/g, " ").trim() ?? "";
        const body = match[2] ?? "";
        if (/(?:^|;)\s*contain\s*:/i.test(body) && /:(?:hover|focus-within)\b/i.test(selector)) {
          hoverContainOffenders.push(`${file.slice(srcDir.length + 1)}: ${selector}`);
        }
      }
    }
    expect(hoverContainOffenders).toEqual([]);

    const convCss = readFileSync(join(srcDir, "conversation.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    expect(convCss).toMatch(
      /\.conversation-transcript\s*>\s*:where\(\.tool,\s*\.u,\s*\.a\):not\([\s\S]*?\)\s*\{\s*contain:\s*layout\s+style;\s*z-index:\s*0;/,
    );
    expect(convCss).toMatch(
      /\.conversation-transcript\s*>\s*:where\(\.tool,\s*\.u,\s*\.a\):is\(:hover,\s*:focus-within\):not\([\s\S]*?\)\s*\{\s*z-index:\s*2;/,
    );

    const assistantCss = readFileSync(join(srcDir, "assistant-page.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const assistantScrollMatch = /\.assistant-chat\s+\.conversation-scroll\s*\{([^}]*)\}/.exec(
      assistantCss,
    );
    expect(assistantScrollMatch?.[1] ?? "").toMatch(/padding-bottom:\s*var\(--space-6\)/);
  });
});

describe("Markdown 换行", () => {
  it("段落内单个换行显示为换行：逐行数字不合并成一段", () => {
    const view = createSessionView();
    view.entries = [assistant({ text: "1\n2\n3\n4\n5" })];
    const { container } = mount(view);
    expect(container.querySelector(".conversation-markdown p")?.innerHTML).toBe(
      "1<br>2<br>3<br>4<br>5",
    );
  });

  it("句中软换行变 br，空行仍分段", () => {
    const view = createSessionView();
    view.entries = [assistant({ text: "第一行\n第二行\n\n新段落" })];
    const { container } = mount(view);
    const paragraphs = container.querySelectorAll(".conversation-markdown p");
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]?.innerHTML).toBe("第一行<br>第二行");
    expect(paragraphs[1]?.textContent).toBe("新段落");
  });

  it("代码块与表格不受换行选项影响", () => {
    const view = createSessionView();
    view.entries = [
      assistant({
        text: "```\nline1\nline2\n```\n\n| A | B |\n| --- | ---: |\n| 1 | 2 |",
      }),
    ];
    const { container } = mount(view);
    expect(container.querySelector(".conversation-code pre code")?.textContent).toBe(
      "line1\nline2",
    );
    expect(container.querySelector(".conversation-code br")).toBeNull();
    expect(container.querySelector(".conversation-table")).toBeNull();
    expect(container.querySelector(".tbl-wrap > table.tbl")).not.toBeNull();
    const headers = [...container.querySelectorAll<HTMLTableCellElement>(".tbl thead th")];
    expect(headers).toHaveLength(2);
    expect(headers[0]?.style.textAlign).toBe("left");
    expect(headers[1]?.style.textAlign).toBe("right");
    expect(headers[1]?.classList.contains("r")).toBe(true);
    const cells = [...container.querySelectorAll<HTMLTableCellElement>(".tbl tbody td")];
    expect(cells.map((cell) => cell.textContent)).toEqual(["1", "2"]);
    expect(cells[1]?.style.textAlign).toBe("right");
    expect(cells[1]?.classList.contains("r")).toBe(true);
  });

  it("窄屏表格：短格整格不换行，长说明、路径与链接仍可换行，表格在自己的容器里横向滚动", () => {
    const view = createSessionView();
    view.entries = [
      assistant({
        text: [
          "| 核对项 | 结果 | 版本 | 说明 |",
          "| --- | --- | ---: | --- |",
          "| 依赖方向 | 通过 | 0.30.0 | 重连后只恢复当前查看或仍在运行、等待请求的会话，不清空已经显示的内容。 |",
          "| 路径 | 失败 | 1204 | `Z:/nocturne-mockups/impl/r1103d/harness/very-long-directory-name/output.json` |",
          "| 链接 | 跳过 | 0 | [https://example.com/docs/architecture/remote-channel](https://example.com/docs/architecture/remote-channel) |",
        ].join("\n"),
      }),
    ];
    const { container } = mount(view);
    const table = container.querySelector(".conversation-markdown .tbl-wrap > table.tbl");
    expect(table).not.toBeNull();
    const rows = [...(table?.querySelectorAll("tbody tr") ?? [])].map((row) =>
      [...row.querySelectorAll("td")].map((cell) => cell.classList.contains("short")),
    );
    expect(rows).toEqual([
      [true, true, true, false],
      [true, true, true, false],
      [true, true, true, false],
    ]);
    // 右对齐的短格两个类都在
    expect(table?.querySelector("tbody td:nth-child(3)")?.className).toBe("r short");

    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(join(here, "..", "src", "conversation.css"), "utf8");
    const uiCss = readFileSync(join(here, "..", "src", "ui.css"), "utf8");
    const rule = (source: string, selector: string) => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
      return new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(source)?.[1] ?? "";
    };
    // 横向滚动只发生在表格自己的容器里，滚到头不带动页面
    expect(rule(uiCss, ".tbl-wrap")).toMatch(/overflow-x:\s*auto/);
    expect(rule(css, ".conversation-markdown .tbl-wrap")).toMatch(
      /overscroll-behavior-x:\s*contain/,
    );
    // 单元格不继承消息的 overflow-wrap: anywhere
    expect(rule(css, ".conversation .a")).toMatch(/overflow-wrap:\s*anywhere/);
    expect(rule(css, ".conversation-markdown .tbl td")).toMatch(/overflow-wrap:\s*break-word/);
    expect(rule(css, ".conversation-markdown .tbl td.short")).toMatch(/white-space:\s*nowrap/);
    expect(rule(css, ".conversation-markdown .tbl td:not(.short)::before")).toMatch(/width:\s*5em/);
    // 长路径、URL、行内代码仍可任意断开
    expect(rule(css, ".conversation-markdown .tbl td :is(code, a, .file-ref-text)")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );
  });

  it("文字类与无语言代码块自动换行，大小写不敏感，CSS 规则在桌面与手机生效", () => {
    const wrappedLangs = [
      "markdown",
      "md",
      "text",
      "txt",
      "plaintext",
      "MARKDOWN",
      "MD",
      "Text",
      "TXT",
      "PlainText",
      "markdown title=pr",
      "",
    ];
    for (const lang of wrappedLangs) {
      const view = createSessionView();
      view.entries = [
        assistant({
          text: `\`\`\`${lang}\n  缩进行\n\nhttps://example.com/${"long-segment-".repeat(8)}\n\`\`\``,
        }),
      ];
      const { container, unmount } = mount(view);
      const block = container.querySelector(".conversation-code");
      expect(block?.classList.contains("wrap"), `lang=${JSON.stringify(lang)}`).toBe(true);
      unmount();
    }

    // 缩进代码块（marked 产出的 code.lang 为 undefined）同样换行
    const indentedView = createSessionView();
    indentedView.entries = [assistant({ text: "    第一行\n    第二行" })];
    const indented = mount(indentedView);
    expect(indented.container.querySelector(".conversation-code")?.classList.contains("wrap")).toBe(
      true,
    );
    indented.unmount();

    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(join(here, "..", "src", "conversation.css"), "utf8");
    const phoneCss = readFileSync(join(here, "..", "src", "web", "phone.css"), "utf8");
    const rule = (source: string, selector: string) => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
      return new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(source)?.[1] ?? "";
    };
    expect(rule(css, ".conversation-code pre")).toMatch(/white-space:\s*pre\b/);
    expect(rule(css, ".conversation-code pre")).toMatch(/overflow:\s*auto/);
    expect(rule(css, ".conversation-code.wrap pre")).toMatch(/white-space:\s*pre-wrap/);
    expect(rule(css, ".conversation-code.wrap pre")).toMatch(/overflow-wrap:\s*anywhere/);
    expect(rule(phoneCss, ".phone .conversation-code pre")).not.toMatch(/white-space:/);
  });

  it("非文字类语言代码块不带 wrap 类，保持横向滚动", () => {
    for (const lang of ["ts", "bash", "json", "python", "rust", "TS", "JSON"]) {
      const view = createSessionView();
      view.entries = [assistant({ text: `\`\`\`${lang}\nconst value = 1;\n\`\`\`` })];
      const { container, unmount } = mount(view);
      const block = container.querySelector(".conversation-code");
      expect(block, `lang=${lang}`).not.toBeNull();
      expect(block?.classList.contains("wrap"), `lang=${lang}`).toBe(false);
      unmount();
    }
  });

  it("换行代码块的复制按钮复制原文，保留缩进与空行", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const raw =
      "## Summary\n\n  - indented item with https://example.com/" +
      "segment/".repeat(12) +
      "\n\nFinal line.";
    const view = createSessionView();
    view.entries = [assistant({ text: `\`\`\`markdown\n${raw}\n\`\`\`` })];
    const { container } = mount(view);
    expect(container.querySelector(".conversation-code")?.classList.contains("wrap")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "复制代码" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(raw));
  });
});

describe("Conversation 工具行三个阶段同一结构", () => {
  const HEAD = ["fold-arrow", "tool-name", "tool-arg"];
  const headClasses = (line: Element | null) =>
    Array.from(
      line?.children ?? [],
      (node) => (node.getAttribute("class") ?? "").split(" ")[0],
    ).slice(0, 3);
  const editPath = "Z:/project/apps/desktop/src/Conversation.tsx";
  const editInput = { path: editPath, old_string: "old", new_string: "new" };

  it("同一个 edit 从接收参数到完成：箭头始终在、行头类名不变、半截 JSON 不上屏、行节点不重挂", () => {
    vi.useFakeTimers();
    try {
      const view = createSessionView();
      const live = {
        kind: "tool" as const,
        callId: "call-1",
        name: "edit",
        turnId: "turn-1",
        inputText: '{"path":"Z:/project/apps/desk',
      };
      view.live.tools = [live];
      const rendered = mount(view);
      const rerender = () => {
        view.revision += 1;
        rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
      };
      const node = rendered.container.querySelector(".tool-line");
      if (node === null) throw new Error("缺少工具行");

      // 1. 接收参数，半截 JSON：箭头占位且禁用，参数位为空元素，原始片段不出现在文本或 title 里
      expect(headClasses(node)).toEqual(HEAD);
      expect(node.querySelector(".ic")).toBeNull();
      expect(node.querySelector(".tool-name")?.textContent).toBe("编辑");
      expect(node.getAttribute("aria-disabled")).toBe("true");
      expect(node.querySelector(".tool-arg")?.textContent).toBe("");
      expect(node.querySelector(".tool-res")?.textContent).toBe("接收参数中");
      expect(rendered.container.textContent).not.toContain('{"path"');
      expect(rendered.container.querySelector("[title*='{']")).toBeNull();
      fireEvent.click(node);
      expect(node.getAttribute("aria-expanded")).toBe("false");

      // 2. 接收参数，完整 JSON：参数位是文件名 + 淡色目录
      live.inputText = JSON.stringify(editInput);
      rerender();
      expect(rendered.container.querySelector(".tool-line")).toBe(node);
      expect(headClasses(node)).toEqual(HEAD);
      expect(node.querySelector(".tool-arg")?.firstChild?.textContent).toBe("Conversation.tsx");
      expect(node.querySelector(".tool-arg .tool-dir")?.textContent).toBe("apps/desktop/src");
      expect(node.querySelector(".tool-arg")?.getAttribute("title")).toBe(
        "apps/desktop/src/Conversation.tsx",
      );
      expect(node.querySelector(".tool-res")?.textContent).toBe("接收参数中");

      // 2b. 参数完整但尚未开始执行（message.assistant 已到达，queued = true）：沿用 .preparing 样式，文案切换为「排队中」
      (live as { queued?: boolean }).queued = true;
      rerender();
      expect(rendered.container.querySelector(".tool-line")).toBe(node);
      expect(node.closest("article")?.classList.contains("preparing")).toBe(true);
      expect(node.getAttribute("aria-disabled")).toBe("true");
      expect(node.querySelector(".tool-res")?.textContent).toBe("排队中");

      // 3. 执行中：reducer 把实时行提升为正式条目（同 key t:<callId>），同一节点
      const entry = tool({
        key: "t:call-1",
        status: "running",
        input: editInput,
        result: undefined,
      });
      view.live.tools = [];
      view.entries = [entry];
      rerender();
      expect(rendered.container.querySelector(".tool-line")).toBe(node);
      expect(headClasses(node)).toEqual(HEAD);
      expect(node.getAttribute("aria-disabled")).toBeNull();
      expect(node.querySelector(".tool-spin")).not.toBeNull();
      expect(node.querySelector(".tool-arg")?.firstChild?.textContent).toBe("Conversation.tsx");

      // 4. 完成：仍是同一行，行尾换成 +N −M，没有 diff 外框
      entry.status = "ok";
      const result = tool().result;
      if (!result) throw new Error("fixture 缺少结果");
      entry.result = {
        ...result,
        output: { path: editPath, diff: "@@ -1,2 +1,2 @@\n-old\n+new\n keep" },
      };
      rerender();
      expect(rendered.container.querySelector(".tool-line")).toBe(node);
      expect(headClasses(node)).toEqual(HEAD);
      expect(node.querySelector(".tool-arg")?.firstChild?.textContent).toBe("Conversation.tsx");
      expect(node.querySelector(".tool-arg .tool-dir")?.textContent).toBe("apps/desktop/src");
      expect(node.querySelector(".tool-spin, .tool-secs")).toBeNull();
      expect(node.querySelector(".tool-counts")?.textContent).toBe("+1−1");
      expect(rendered.container.querySelectorAll(".tool-line")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["allow", "放行"],
    ["block", "拦截"],
    ["unsure", "交给你确认"],
  ] as const)("工具行收起和展开时均显示中文审查结论（%s）", (verdict, label) => {
    const view = createSessionView();
    view.entries = [
      tool({
        name: "shell",
        input: { command: "Get-Date" },
        result: {
          status: "ok",
          modelContent: "完成",
          output: { exitCode: 0 },
          error: undefined,
          truncated: false,
          spillPath: undefined,
          durationMs: 12,
        },
        review: {
          callId: "call-1",
          backend: "test",
          verdict,
          reason: "测试理由",
          durationMs: 1,
          cached: false,
        },
      }),
    ];
    const { container } = mount(view);
    const line = container.querySelector(".tool-line");
    if (!line) throw new Error("缺少工具行");
    expect(line.querySelector(".granted-tag")?.textContent).toBe(`审查：${label}`);
    fireEvent.click(line);
    expect(container.querySelector(".tool-info .muted-value")?.textContent).toBe(label);
  });

  it("完成的 edit 收起时是无框普通行，点开出现 diff 区域和详情", () => {
    const view = createSessionView();
    view.entries = [tool({ input: editInput })];
    const { container } = mount(view);
    const line = container.querySelector(".tool-line");
    if (line === null) throw new Error("缺少工具行");
    expect(container.querySelector(".diff, .diff-h")).toBeNull();
    expect(headClasses(line)).toEqual(HEAD);
    expect(line.querySelector(".tool-counts .diff-add")?.textContent).toBe("+1");
    expect(line.querySelector(".tool-counts .diff-del")?.textContent).toBe("−1");
    expect(container.querySelector(".tool-diff")).toBeNull();
    expect(screen.queryByRole("button", { name: "详情" })).toBeNull();
    fireEvent.click(line);
    expect(container.querySelector(".tool-body .tool-diff .diff-body")).not.toBeNull();
    expect(screen.getByRole("button", { name: "详情" })).toBeTruthy();
  });

  it("apply_patch 两个文件各占一行，各自展开互不影响", () => {
    const view = createSessionView();
    const entry = tool({ name: "apply_patch", input: { patch: "*** Begin Patch" } });
    if (!entry.result) throw new Error("fixture 缺少结果");
    entry.result.output = {
      files: [
        { path: "Z:/project/src/a.ts", diff: "@@ -1 +1 @@\n-a\n+b" },
        { path: "Z:/project/lib/b.ts", diff: "@@ -1 +1,2 @@\n x\n+y\n+z" },
      ],
    };
    view.entries = [entry];
    const { container } = mount(view);
    const rows = container.querySelectorAll(".tool-details");
    expect(rows).toHaveLength(2);
    const [first, second] = Array.from(rows) as HTMLDetailsElement[];
    if (!first || !second) throw new Error("缺少文件行");
    for (const row of [first, second]) {
      expect(headClasses(row.querySelector(".tool-line"))).toEqual(HEAD);
    }
    expect(first.querySelector(".tool-arg")?.firstChild?.textContent).toBe("a.ts");
    expect(first.querySelector(".tool-dir")?.textContent).toBe("src");
    expect(first.querySelector(".tool-counts")?.textContent).toBe("+1−1");
    expect(second.querySelector(".tool-arg")?.firstChild?.textContent).toBe("b.ts");
    expect(second.querySelector(".tool-counts")?.textContent).toBe("+2");
    fireEvent.click(second.querySelector(".tool-line") as Element);
    expect(second.open).toBe(true);
    expect(first.open).toBe(false);
    expect(second.querySelector(".tool-diff .diff-body")).not.toBeNull();
    expect(first.querySelector(".diff-body")).toBeNull();
    fireEvent.click(first.querySelector(".tool-line") as Element);
    fireEvent.click(second.querySelector(".tool-line") as Element);
    expect(first.open).toBe(true);
    expect(second.open).toBe(false);
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>, string]>([
    ["shell", { command: "pnpm test" }, { exitCode: 0 }, "测试通过"],
    ["read", { path: "src/a.ts" }, { path: "src/a.ts", offset: 1, returnedLines: 2 }, "a\nb"],
  ])("%s 完成后也有箭头且能展开", (name, input, output, modelContent) => {
    const view = createSessionView();
    const entry = tool({ name, input });
    if (!entry.result) throw new Error("fixture 缺少结果");
    entry.result.output = output;
    entry.result.modelContent = modelContent;
    view.entries = [entry];
    const { container } = mount(view);
    const line = container.querySelector(".tool-line");
    if (line === null) throw new Error("缺少工具行");
    expect(headClasses(line)).toEqual(HEAD);
    expect(line.closest("details")?.open).toBe(false);
    fireEvent.click(line);
    expect(line.closest("details")?.open).toBe(true);
    expect(container.querySelector(".tool-body .conversation-tool-output")?.textContent).toBe(
      modelContent,
    );
  });
});

describe("Conversation 工具行与拒绝", () => {
  it("切换工作树工具行显示目录名，切回项目时也不显示点或完整路径", () => {
    const view = createSessionView();
    const entry = tool({ name: "switch_worktree", input: { path: "../project/" } });
    if (entry.result) entry.result.output = { current: "Z:\\project", branch: "main" };
    view.entries = [entry];
    const { container } = mount(view);
    expect(container.querySelector(".tool-name")?.textContent).toBe("切换工作树");
    expect(container.querySelector(".tool-arg")?.textContent).toBe("· project");
    expect(container.querySelector(".tool-dir")).toBeNull();
  });

  it("update_goal 工具行显示「目标」；通过时不加东西", () => {
    const view = createSessionView();
    view.entries = [
      tool({
        name: "update_goal",
        input: { status: "met" },
        result: {
          status: "ok",
          modelContent: "Goal marked as met.",
          output: {
            status: "met",
            check: { backend: "decision", model: "gemini-decision-1", result: "passed" },
          },
          error: undefined,
          truncated: false,
          spillPath: undefined,
          durationMs: 4,
        },
      }),
    ];
    const { container } = mount(view);
    expect(container.querySelector(".tool-name")?.textContent).toBe("目标");
    expect(container.querySelector(".tool-res")?.textContent).toBe("完成");
    expect(container.textContent).not.toContain("核对");
    fireEvent.click(container.querySelector("summary") ?? document.body);
    expect(container.textContent).not.toContain("核对不可用");
  });

  it("update_goal 核对未通过（goal_unverified）：收起淡色中性行，展开列出未通过项与覆盖缺口", () => {
    const view = createSessionView();
    view.entries = [
      tool({
        name: "update_goal",
        status: "error",
        input: {
          status: "met",
          checklist: [
            { item: "修改代码", evidence: "已修改 foo.ts" },
            { item: "运行测试", evidence: "测试全部通过" },
          ],
        },
        result: {
          status: "error",
          modelContent: "Goal check rejected item 2 and coverage.",
          output: {
            status: "met",
            checklist: [
              { item: "修改代码", evidence: "已修改 foo.ts" },
              { item: "运行测试", evidence: "测试全部通过" },
            ],
            check: {
              backend: "smol",
              result: "rejected",
              items: [
                { index: 1, passed: true },
                { index: 2, passed: false, note: "修改后未重跑测试" },
              ],
              coverage: false,
            },
          },
          error: { code: "goal_unverified", message: "Goal verification failed" },
          truncated: false,
          spillPath: undefined,
          durationMs: 120,
        },
      }),
    ];
    const { container } = mount(view);
    const article = screen.getByRole("article", { name: "工具 update_goal" });
    expect(article.querySelector(".tool-res.err")).toBeNull();
    expect(article.querySelector(".tool-res.recoverable")?.textContent).toBe("核对未通过");
    expect(article.textContent).not.toContain("失败");
    expect(article.textContent).not.toContain("goal_unverified");
    const details = container.querySelector<HTMLDetailsElement>(".tool-details");
    expect(details?.open).toBe(false);

    fireEvent.click(article.querySelector("summary") ?? document.body);
    expect(details?.open).toBe(true);
    const items = Array.from(article.querySelectorAll(".todo-text"), (el) => el.textContent);
    expect(items).toEqual(["运行测试：修改后未重跑测试", "清单未覆盖目标的全部要求"]);
  });

  it("update_goal 核对不可用：收起不加东西，展开区显示原因", () => {
    const view = createSessionView();
    view.entries = [
      tool({
        name: "update_goal",
        input: { status: "met" },
        result: {
          status: "ok",
          modelContent: "Goal marked as met.",
          output: {
            status: "met",
            check: {
              backend: "decision",
              result: "unavailable",
              reason: "决策模型未设置",
            },
          },
          error: undefined,
          truncated: false,
          spillPath: undefined,
          durationMs: 10,
        },
      }),
    ];
    mount(view);
    const article = screen.getByRole("article", { name: "工具 update_goal" });
    expect(article.querySelector(".tool-res")?.textContent).toBe("完成");
    expect(article.textContent).not.toContain("决策模型未设置");
    fireEvent.click(article.querySelector("summary") ?? document.body);
    expect(article.textContent).toContain("核对不可用");
    expect(article.textContent).toContain("决策模型未设置");
  });
  it("工作区内路径相对化、区外绝对化；10 秒以上才显示时长", () => {
    const view = createSessionView();
    const inside = tool({ name: "edit", input: { path: "Z:/project/src/a.ts" } });
    inside.result = {
      status: "ok",
      modelContent: "",
      output: { path: "Z:/project/src/a.ts", replaced: 2 },
      error: undefined,
      truncated: false,
      spillPath: undefined,
      durationMs: 12_000,
    };
    const outside = tool({ name: "edit", input: { path: "Z:/other/x.ts" } });
    if (outside.result) outside.result.output = { path: "Z:/other/x.ts", replaced: 1 };
    view.entries = [inside, outside];
    const { container } = mount(view);
    const args = Array.from(container.querySelectorAll(".tool-arg")).map((node) => [
      node.firstChild?.textContent,
      node.querySelector(".tool-dir")?.textContent,
      node.getAttribute("title"),
    ]);
    expect(args).toEqual([
      ["a.ts", "src", "src/a.ts"],
      ["x.ts", "Z:/other", "Z:/other/x.ts"],
    ]);
    const rows = screen.getAllByRole("article", { name: /工具 edit/ });
    expect(rows[0]?.textContent).toContain("2 处");
    expect(rows[0]?.textContent).toContain("12 秒");
    expect(rows[1]?.textContent).not.toContain("ms");
  });

  it("回放隐藏模型可纠正的失败与工作树拒绝，保留用户拒绝、超时和成功，查找跳过隐藏行", () => {
    const view = createSessionView();
    let seq = 0;
    type ReplayEvent = Extract<
      DurableEvent,
      { type: "tool.started" | "tool.completed" | "permission.resolved" }
    >;
    const append = (event: Pick<ReplayEvent, "type" | "payload">) => {
      reduceSessionView(view, { ...event, sessionId: "s", seq: ++seq, time: "" } as ReplayEvent);
    };
    const permission = { action: "allow", source: "rule" } as const;
    const started = (callId: string, name: string, input: unknown, parentCallId?: string) =>
      append({
        type: "tool.started",
        payload: { callId, name, input, subjects: [], permission, parentCallId },
      });
    const done = (
      callId: string,
      name: string,
      status: "ok" | "error" | "denied",
      code?: string,
      parentCallId?: string,
    ) => {
      const message = `回放结果 ${callId}`;
      append({
        type: "tool.completed",
        payload: {
          callId,
          name,
          status,
          modelContent: message,
          error: code ? { code, message } : undefined,
          parentCallId,
        },
      });
    };

    started("bad-input", "note_write", { add: ["hidden input"] });
    done("bad-input", "note_write", "error", "invalid_input");
    started("missing-match", "edit", { path: "missing-match.txt" });
    done("missing-match", "edit", "error", "no_match");
    append({
      type: "permission.resolved",
      payload: {
        callId: "sibling",
        action: "deny",
        source: "rule",
        code: "other_worktree",
        rule: "sibling worktree reason",
      },
    });
    done("sibling", "write", "denied", "other_worktree");
    append({
      type: "permission.resolved",
      payload: { callId: "user-denied", action: "deny", source: "user", rule: "用户拒绝" },
    });
    done("user-denied", "write", "denied", "permission_denied");
    started("slow", "shell", { command: "slow task" });
    done("slow", "shell", "error", "timeout");
    started("read", "read", { path: "summary.txt" });
    done("read", "read", "ok");
    started("script", "execute", { code: "return 1" });
    started("script-n1", "edit", { path: "nested-hidden.txt" }, "script");
    done("script-n1", "edit", "error", "not_read", "script");
    done("script", "execute", "ok");
    view.entries.push(assistant({ text: "处理完毕" }));

    const { container } = mount(view);
    expect(screen.queryByRole("article", { name: "工具 note_write" })).toBeNull();
    expect(screen.queryByRole("article", { name: "工具 edit" })).toBeNull();
    expect(container.textContent).not.toContain("sibling worktree reason");
    expect(screen.getAllByLabelText("工具 write 被拒绝")).toHaveLength(1);
    expect(screen.getByRole("article", { name: "工具 shell" }).textContent).toContain("超时");
    expect(screen.getByRole("article", { name: "工具 read" })).toBeTruthy();
    expect(screen.getByRole("article", { name: "工具 execute" })).toBeTruthy();
    for (const hidden of [
      "bad-input",
      "missing-match",
      "sibling worktree reason",
      "nested-hidden",
    ]) {
      expect(findConversationMatches(view.entries, hidden)).toEqual([]);
    }
    expect(findConversationMatches(view.entries, "处理完毕")).toHaveLength(1);
  });

  it("not_read 的工具行执行中显示、出结果后从 DOM 消失，成功的 read 与 edit 照常显示", () => {
    const message = "拒绝覆盖未读取的文件：Z:/project/src/a.ts。请先用 read 读取该文件";
    const view = createSessionView();
    const failed = tool({
      callId: "call-a",
      key: "t:call-a",
      status: "running",
      result: undefined,
      liveOutput: "edit src/a.ts",
    });
    const read = tool({
      callId: "call-b",
      key: "t:call-b",
      name: "read",
      input: { path: "src/a.ts" },
      result: {
        status: "ok",
        modelContent: "已读取 src/a.ts",
        output: { path: "src/a.ts" },
        error: undefined,
        truncated: false,
        spillPath: undefined,
        durationMs: 3,
      },
    });
    const edit = tool({
      callId: "call-c",
      key: "t:call-c",
      input: { path: "src/b.ts", old_string: "old", new_string: "new" },
      result: {
        status: "ok",
        modelContent: "已修改 src/b.ts",
        output: { path: "src/b.ts", diff: "@@ -1,2 +1,2 @@\n-old\n+new\n keep" },
        error: undefined,
        truncated: false,
        spillPath: undefined,
        durationMs: 12,
      },
    });
    view.entries = [failed, read, edit];
    const rendered = mount(view);
    // 执行中：edit 行（失败的与成功的）都在
    expect(screen.getAllByRole("article", { name: "工具 edit" })).toHaveLength(2);
    failed.status = "error";
    failed.result = failedTool("not_read", message).result;
    view.revision += 1;
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    // 出结果后失败行消失，只剩成功的 edit；read 照常显示，不留占位或错误文案
    const edits = screen.getAllByRole("article", { name: "工具 edit" });
    expect(edits).toHaveLength(1);
    expect(edits[0]?.textContent).toContain("b.ts");
    expect(edits[0]?.textContent).not.toContain("请先用 read 读取该文件");
    expect(screen.getByRole("article", { name: "工具 read" })).toBeTruthy();
    expect(screen.queryByText("需先读取文件")).toBeNull();
    expect(screen.queryByText(message)).toBeNull();
    expect(rendered.container.querySelector(".conversation-tool-error")).toBeNull();
  });

  it("stale_file 附带 diff 时也隐藏整行", () => {
    const message = "文件自上次读取后已被外部修改";
    const modelContent = `${message}\n@@ -1,2 +1,2 @@\n-old\n+new`;
    const entry = failedTool("stale_file", message);
    if (!entry.result) throw new Error("fixture 缺少结果");
    entry.result.modelContent = modelContent;
    const view = createSessionView();
    view.entries = [entry];
    const { container } = mount(view);
    expect(screen.queryByRole("article", { name: "工具 edit" })).toBeNull();
    expect(container.textContent).not.toContain(message);
  });

  it.each<[string, string, string]>([
    ["Z:/project", "old 在 Z:/project/src/a.ts 中未出现。请重试", "old 在 src/a.ts 中未出现。"],
    ["Z:/project", "读取 Z:\\PROJECT\\src\\a.ts 失败。请重试", "读取 src/a.ts 失败。"],
    [
      "Z:\\my project\\repo.v2",
      "读取 z:/MY PROJECT/repo.v2/src/a b.ts 失败，耗时 1.25 秒。请重试",
      "读取 src/a b.ts 失败，耗时 1.25 秒。",
    ],
    [
      "/workspace/project",
      "Failed to read /workspace/project/src/a.ts after 1.25 seconds. Try again.",
      "Failed to read src/a.ts after 1.25 seconds.",
    ],
    ["Z:/project", "读取 Z:/project-other/a.ts 失败。请重试", "读取 Z:/project-other/a.ts 失败。"],
    ["Z:/project", "读取 Z:/outside/a.ts 失败。请重试", "读取 Z:/outside/a.ts 失败。"],
    [
      "/workspace/project",
      "读取 /Workspace/project/a.ts 失败。请重试",
      "读取 /Workspace/project/a.ts 失败。",
    ],
    ["Z:/project", "插件无法完成请求\n详细诊断", "插件无法完成请求"],
    ["Z:/project", "插件无法完成请求", "插件无法完成请求"],
  ])("未知失败仅显示第一句并正确处理路径（cwd=%s）", (cwd, message, brief) => {
    const view = createSessionView();
    view.entries = [failedTool("unknown_plugin_error", message)];
    const { container } = mount(view, { cwd });
    const details = container.querySelector<HTMLDetailsElement>(".tool-details");
    expect(container.querySelector(".conversation-tool-error")).toBeNull();
    expect(details?.querySelector(".tool-res.err")?.textContent).toBe(brief);
    expect(details?.open).toBe(false);
    expect(container.textContent).not.toContain("unknown_plugin_error");
    expect(
      Array.from(container.querySelectorAll("[title]"), (node) => node.getAttribute("title")).join(
        " ",
      ),
    ).not.toContain("unknown_plugin_error");
    fireEvent.click(screen.getByText(brief, { selector: ".tool-res" }));
    expect(details?.open).toBe(true);
    expect(details?.querySelector(".conversation-tool-output")?.textContent).toBe(message);
  });

  it("超时行尾显示秒数（用结构化字段），展开显示最后40行且不重复摘要", () => {
    const lines = Array.from({ length: 50 }, (_, index) => `line${index + 1}`);
    const entry = failedTool("timeout", "命令超过 999ms 超时");
    entry.name = "shell";
    if (!entry.result) throw new Error("fixture 缺少结果");
    entry.result.output = {
      exitCode: null,
      signal: null,
      timedOut: true,
      killed: true,
      durationMs: 180_000,
      timeoutMs: 180_000,
    };
    entry.result.modelContent = `命令超过 180000ms 超时，进程树已终止\n${lines.join("\n")}`;
    const view = createSessionView();
    view.entries = [entry];
    const { container } = mount(view);
    const article = screen.getByRole("article", { name: "工具 shell" });
    // 用 output.timeoutMs 换算，不解析 message 里的 999ms
    expect(article.querySelector(".tool-res.err")?.textContent).toBe("超时（180 秒）");
    const details = container.querySelector<HTMLDetailsElement>(".tool-details");
    fireEvent.click(within(article).getByText("超时（180 秒）"));
    expect(details?.open).toBe(true);
    const text = details?.querySelector(".conversation-tool-output")?.textContent ?? "";
    expect(text).not.toContain("命令超过");
    const outLines = text.split("\n");
    expect(outLines).toHaveLength(40);
    expect(outLines[0]).toBe("line11");
    expect(outLines[39]).toBe("line50");
  });

  it("被拒绝的工具只显示一行红色说明，feedback 进 title", () => {
    const view = createSessionView();
    const entry = tool({ status: "denied", result: undefined });
    entry.resolution = { callId: "call-1", action: "deny", source: "user", feedback: "不要动" };
    view.entries = [entry];
    const { container } = mount(view);
    const deny = container.querySelector(".note.deny");
    expect(deny?.textContent).toBe("✕ 已拒绝修改 file.ts");
    expect(deny?.getAttribute("title")).toBe("不要动");
    expect(container.querySelector(".tool")).toBeNull();
  });

  it("MCP 工具行显示 server/tool 与主要入参，注册名不重复出现", () => {
    const view = createSessionView();
    const entry = tool({
      name: "mcp__exa__web_search_exa",
      input: { query: "nocturne 0.7.2" },
      subjects: [{ kind: "mcp", target: "exa/web_search_exa" }],
    });
    if (entry.result) entry.result.output = { count: 3 };
    view.entries = [entry];
    const { container } = mount(view);
    const line = container.querySelector(".tool-line");
    expect(line?.textContent).not.toContain("mcp__");
    expect(line?.querySelector(".tool-name")?.textContent).toBe("exa/web_search_exa");
    expect(line?.querySelector(".tool-arg")?.textContent).toBe("nocturne 0.7.2");
    expect(line?.textContent?.match(/exa\/web_search_exa/g)).toHaveLength(1);
  });

  it("子代理行显示档位徽标、实际模型与强度，展开显示选择理由；旧调用无档位不显示徽标", () => {
    const view = createSessionView();
    const entry = tool({
      name: "task",
      input: { task: "找出调用点", profile: "quick", reason: "只需读文件" },
      subjects: [{ kind: "subagent", target: "explore" }],
    });
    if (entry.result) entry.result.output = { model: "p/cheap", reasoningEffort: "low" };
    const legacy = tool({
      key: "tool-2",
      seq: 4,
      callId: "call-2",
      name: "task",
      input: { task: "旧任务" },
      subjects: [{ kind: "subagent", target: "general" }],
    });
    if (legacy.result) legacy.result.output = { model: "p/strong" };
    view.entries = [entry, legacy];
    const { container } = mount(view);
    const [line, old] = Array.from(container.querySelectorAll(".tool-line"));
    expect(line?.querySelector(".subagent-badge")?.textContent).toBe("quick");
    expect(line?.querySelector(".tool-arg")?.textContent).toBe("找出调用点");
    expect(line?.querySelector(".tool-range .muted-value")?.textContent).toBe("low");
    expect(line?.querySelector(".tool-range")?.textContent).toBe("p/cheaplow");
    expect(line?.querySelector(".tool-range")?.getAttribute("title")).toBe("p/cheap low");
    expect(old?.querySelector(".subagent-badge")).toBeNull();
    expect(old?.textContent).toContain("p/strong");
    expect(screen.queryByText("选择理由")).toBeNull();
    if (line === undefined) throw new Error("子代理行不存在");
    fireEvent.click(line);
    expect(screen.getByText("选择理由")).toBeTruthy();
    expect(screen.getByText("只需读文件")).toBeTruthy();
  });

  it("MCP 工具缺 subjects 时从注册名解析名字；无字符串入参则参数留空", () => {
    const view = createSessionView();
    const noSubjects = tool({
      name: "mcp__exa__fetch_url",
      input: { count: 3 },
      subjects: [],
    });
    if (noSubjects.result) noSubjects.result.output = { ok: true };
    view.entries = [
      noSubjects,
      tool({
        name: "mcp__exa__web_search_exa",
        status: "denied",
        input: { query: "热点新闻" },
        subjects: [{ kind: "mcp", target: "exa/web_search_exa" }],
        result: undefined,
      }),
    ];
    const { container } = mount(view);
    const line = container.querySelector(".tool-line");
    expect(line?.querySelector(".tool-name")?.textContent).toBe("exa/fetch_url");
    expect(line?.querySelector(".tool-arg")?.textContent).toBe("");
    const deny = container.querySelector(".note.deny");
    expect(deny?.textContent).not.toContain("mcp__");
    expect(deny?.textContent).toBe("✕ 已拒绝exa/web_search_exa 热点新闻");
  });

  it("ADR-0067：mcp_search 显示为「搜索 MCP 工具」，带 target 的 mcp_call 显示为目标工具与参数，无 target 退回「调用 MCP 工具」", () => {
    const view = createSessionView();
    const searchEntry = tool({
      key: "t:c-search",
      callId: "c-search",
      name: "mcp_search",
      input: { query: "搜索议题" },
      subjects: [],
    });
    if (searchEntry.result) {
      searchEntry.result.output = {
        query: "搜索议题",
        matches: [{ name: "mcp__github__search_issues", description: "d", inputSchema: {} }],
      };
    }
    const dispatchedEntry = tool({
      key: "t:c-call",
      callId: "c-call",
      name: "mcp_call",
      input: { tool: "mcp__github__search_issues", arguments: { query: "pruneLimit" } },
      target: { name: "mcp__github__search_issues", input: { query: "pruneLimit" } },
      subjects: [{ kind: "mcp", target: "github/search_issues" }],
    });
    if (dispatchedEntry.result) {
      dispatchedEntry.result.output = { items: [] };
    }
    const legacyEntry = tool({
      key: "t:c-legacy",
      callId: "c-legacy",
      name: "mcp_call",
      input: { raw: "legacy" },
      subjects: [],
    });
    if (legacyEntry.result) {
      legacyEntry.result.output = { ok: true };
    }
    view.entries = [searchEntry, dispatchedEntry, legacyEntry];
    view.pendingPermission = permission({
      callId: "c-perm",
      toolName: "mcp__github__create_issue",
      subjects: [{ kind: "mcp", target: "github/create_issue" }],
      reason: "调用 MCP 工具需要确认",
    });

    const { container } = mount(view);
    const lines = container.querySelectorAll(".tool-line");
    expect(lines).toHaveLength(3);
    // 1. mcp_search
    expect(lines[0]?.querySelector(".tool-name")?.textContent).toBe("搜索 MCP 工具");
    expect(lines[0]?.querySelector(".tool-arg")?.textContent).toBe("搜索议题");
    expect(lines[0]?.querySelector(".tool-res")?.textContent).toBe("1 个工具");
    // 2. 带 target 的 mcp_call 显示为目标工具 github/search_issues 与参数 pruneLimit
    expect(lines[1]?.querySelector(".tool-name")?.textContent).toBe("github/search_issues");
    expect(lines[1]?.querySelector(".tool-arg")?.textContent).toBe("pruneLimit");
    // 3. 无 target 且无 mcp subject（流式未解析或旧日志）退回显示「调用 MCP 工具」
    expect(lines[2]?.querySelector(".tool-name")?.textContent).toBe("调用 MCP 工具");
    // 4. 权限确认卡片按目标工具显示，不出现 mcp_call
    const permCard = screen.getByRole("region", { name: "权限确认" });
    expect(permCard.textContent).toContain("调用 MCP 工具");
    expect(permCard.textContent).toContain("github/create_issue");
    expect(permCard.textContent).not.toContain("mcp_call");
  });

  it("permission 与 config 子类通知不进入消息流，其他通知原样显示", () => {
    const view = createSessionView();
    view.entries = [
      {
        kind: "notice",
        key: "n1",
        seq: 1,
        subtype: "permission",
        message: "允许了 read",
        payload: {},
      },
      { kind: "notice", key: "n2", seq: 2, subtype: "config", message: "模型切换", payload: {} },
      { kind: "notice", key: "n3", seq: 3, subtype: "turn_end", message: "Turn 结束", payload: {} },
    ];
    mount(view);
    expect(screen.queryByText("允许了 read")).toBeNull();
    expect(screen.queryByText("模型切换")).toBeNull();
    expect(screen.getByText("Turn 结束")).toBeTruthy();
  });

  it.each<[TurnEndReason, string]>([
    ["done", "已完成"],
    ["truncated", "回复已截断"],
    ["refused", "已拒绝"],
    ["aborted", "已中断"],
    ["max_steps", "已达到最大步骤数"],
    ["error", "发生错误"],
  ])("Turn 结束原因 %s 使用中文回执 %s，保留错误详情", (reason, label) => {
    const view = createSessionView();
    const error = reason === "error" ? { code: "provider_error", message: "连接失败" } : undefined;
    const detail = error ? `：${error.code} ${error.message}` : "";
    view.entries = [
      {
        kind: "notice",
        key: "turn-end-1",
        seq: 1,
        subtype: "turn_end",
        message: `Turn 结束（${reason}）${detail}`,
        payload: { reason, steps: 1, usage: { inputTokens: 1, outputTokens: 1 }, error },
      },
    ];
    const { container } = mount(view);
    expect(container.querySelector(".note")?.textContent).toBe(`${label}${detail}`);
    expect(container.textContent).not.toContain(`Turn 结束（${reason}）`);
  });

  it("恢复收束回执保留进程退出说明与错误详情", () => {
    const view = createSessionView();
    const message = "上次进程退出，已按 backend_closed 收束：连接断开";
    view.entries = [
      {
        kind: "notice",
        key: "recovered-turn-1",
        seq: 1,
        subtype: "turn_end",
        message,
        payload: {
          reason: "error",
          recovered: true,
          error: { code: "backend_closed", message: "连接断开" },
        },
      },
    ];
    mount(view);
    expect(screen.getByText(message)).toBeTruthy();
  });

  it.each(["prune", "summary"] as const)("修剪无回执，摘要显示回执（%s）", (kind) => {
    const view = createSessionView();
    reduceSessionView(view, {
      type: "context.compacted",
      seq: 42,
      time: "2026-01-01T00:00:00.000Z",
      sessionId: "s",
      payload: { kind, throughSeq: 41, summary: "不应显示的摘要正文" },
    } as RuntimeEvent);
    const { container } = mount(view);
    if (kind === "prune") {
      expect(container.querySelector(".note")).toBeNull();
      expect(container.textContent).toBe("");
    } else {
      expect(container.querySelector(".note")?.textContent).toBe("上下文已压缩为摘要");
    }
    expect(container.textContent).not.toMatch(/summary|prune|seq|41|42|不应显示的摘要正文/);
  });

  it("用户消息里的 @ 引用渲染成带说明的 chip，历史图片等待进入可视区", () => {
    const view = createSessionView();
    view.entries = [
      {
        kind: "user",
        key: "u1",
        seq: 1,
        turnId: "t",
        content: [
          { type: "text", text: "看 @src/a.ts 这里" },
          { type: "text", text: "（a.ts 快照内容）" },
        ],
        fileRefs: [
          {
            path: "src/a.ts",
            kind: "file",
            chars: 10,
            lines: 36,
            totalLines: 120,
            truncated: false,
          },
        ],
        attachments: [
          {
            type: "image",
            file: "img-1.png",
            mimeType: "image/png",
            bytes: 10,
            sha256: "x",
            source: "paste",
          },
        ],
      },
    ];
    const { container } = mount(view);
    const ref = container.querySelector(".ref");
    expect(ref?.textContent).toBe("@src/a.ts");
    expect(ref?.getAttribute("title")).toBe("已附带 36/120 行");
    const placeholder = container.querySelector(".u-img-placeholder");
    expect(placeholder?.getAttribute("aria-label")).toBe("加载图片：img-1.png");
    expect(placeholder?.getAttribute("title")).toBeNull();
  });
});

describe("Conversation 权限卡片 v2", () => {
  it("标题给出盾牌图标、操作与审查者结论，不含「需要确认」与快捷键行，shell 带弱化 kind 前缀", () => {
    const view = createSessionView();
    view.pendingPermission = permission({
      toolName: "shell",
      subjects: [{ kind: "shell", target: "rm -rf x", shell: "pwsh" }],
      review: {
        callId: "call-1",
        backend: "b",
        verdict: "unsure",
        reason: "交给你确认",
        durationMs: 1,
        cached: false,
      },
    });
    mount(view);
    const card = screen.getByRole("region", { name: "权限确认" });
    expect(card.querySelector(".ask-t")?.textContent).not.toContain("需要确认");
    expect(card.querySelector(".ask-t .ask-ico")).not.toBeNull();
    expect(card.querySelector(".ask-t .ask-op")?.textContent).toBe("执行命令");
    expect(card.querySelector(".ask-why")?.classList.contains("ask-why-unsure")).toBe(true);
    expect(card.querySelector(".ask-why .ask-why-dot")).not.toBeNull();
    expect(card.querySelector(".kbd-hint")).toBeNull();
    expect(card.querySelector(".ask-kbd")).toBeNull();
    expect(card.textContent).toContain("审查器交给你确认");
    expect(card.querySelector(".ask-subjects .ask-sh")?.textContent).toBe("pwsh › ");
    expect(card.querySelector(".ask-subjects")?.textContent).toContain("pwsh › rm -rf x");
    expect(within(card).getByRole("button", { name: "允许一次" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "拒绝" })).toBeTruthy();
  });

  it("审查结论圆点对应四种结论类名：unsure / block / allow / rule", () => {
    const cases = [
      { verdict: "unsure" as const, cls: "ask-why-unsure", text: "审查器交给你确认" },
      { verdict: "block" as const, cls: "ask-why-block", text: "审查器建议拒绝" },
      { verdict: "allow" as const, cls: "ask-why-allow", text: "审查器认为可以执行" },
      { verdict: undefined, cls: "ask-why-rule", text: "按权限规则需要确认" },
    ];
    for (const c of cases) {
      cleanup();
      const view = createSessionView();
      view.pendingPermission = permission({
        requestId: `perm-${c.cls}`,
        review: c.verdict
          ? {
              callId: "call-1",
              backend: "b",
              verdict: c.verdict,
              reason: c.text,
              durationMs: 1,
              cached: false,
            }
          : undefined,
      });
      mount(view);
      const card = screen.getByRole("region", { name: "权限确认" });
      const why = card.querySelector(".ask-why");
      expect(why?.classList.contains(c.cls)).toBe(true);
      expect(why?.querySelector(".ask-why-dot")).not.toBeNull();
      expect(why?.textContent).toBe(c.text);
    }
  });

  it("按钮按允许组靠左、拒绝组靠右分组并保持渲染顺序，数字键 1–N 按顺序映射且无快捷键说明行时数字键与 Esc 仍生效", async () => {
    const view = createSessionView();
    view.pendingPermission = permission({
      toolName: "shell",
      subjects: [{ kind: "shell", target: "git status --short", shell: "pwsh" }],
      options: ["allow_once", "allow_session", "allow_project", "deny", "deny_stop"],
      ruleSuggestion: { pattern: "git status *" },
    });
    const rendered = mount(view);
    const card = screen.getByRole("region", { name: "权限确认" });
    expect(card.querySelector(".kbd-hint")).toBeNull();

    // 允许组直接位于 .ask-actions，拒绝组收在右侧 .ask-actions-deny
    const allowBtns = Array.from(card.querySelectorAll(":scope .ask-actions > button")).map(
      (b) => b.textContent,
    );
    const denyBtns = Array.from(card.querySelectorAll(".ask-actions-deny > button")).map(
      (b) => b.textContent,
    );
    expect(allowBtns).toEqual(["允许一次", "本会话允许", "本项目允许", "改成规则…"]);
    expect(denyBtns).toEqual(["拒绝", "拒绝并停止"]);

    // 样式变体：首允许 primary、其余允许默认、拒绝 ghost、拒绝并停止 danger-text
    const allBtns = within(card).getAllByRole("button");
    expect(allBtns.map((b) => b.textContent)).toEqual([
      "允许一次",
      "本会话允许",
      "本项目允许",
      "改成规则…",
      "拒绝",
      "拒绝并停止",
    ]);
    expect(allBtns[0]?.className).toBe("btn btn-primary");
    expect(allBtns[1]?.className).toBe("btn");
    expect(allBtns[2]?.className).toBe("btn");
    expect(allBtns[3]?.className).toBe("btn");
    expect(allBtns[4]?.className).toBe("btn btn-ghost");
    expect(allBtns[5]?.className).toBe("btn btn-danger-text");

    // 数字键 6 对应渲染顺序第 6 项「拒绝并停止」
    fireEvent.keyDown(window, { key: "6" });
    await waitFor(() =>
      expect(rendered.methods.respondPermission).toHaveBeenCalledWith("permission-1", {
        decision: "deny",
        stop: true,
      }),
    );

    // 换新请求后按 Esc 仍直接拒绝
    rendered.methods.respondPermission.mockClear();
    view.pendingPermission = permission({ requestId: "permission-esc" });
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(rendered.methods.respondPermission).toHaveBeenCalledWith("permission-esc", {
        decision: "deny",
      }),
    );
  });

  it("数字键直选选项、Esc 直接拒绝；均不经过输入框", async () => {
    const view = createSessionView();
    view.pendingPermission = permission();
    const rendered = mount(view);
    fireEvent.keyDown(window, { key: "3" });
    await waitFor(() =>
      expect(rendered.methods.respondPermission).toHaveBeenCalledWith("permission-1", {
        decision: "allow",
        remember: "project",
      }),
    );
    rendered.methods.respondPermission.mockClear();
    view.pendingPermission = permission({ requestId: "permission-2" });
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(rendered.methods.respondPermission).toHaveBeenCalledWith("permission-2", {
        decision: "deny",
      }),
    );
    rendered.methods.respondPermission.mockClear();
    view.pendingPermission = permission({ requestId: "permission-3" });
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    // 焦点在可编辑字段时数字与 Esc 不触发
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    const textarea = screen.getByRole("textbox", { name: "拒绝反馈（可选）" });
    fireEvent.keyDown(textarea, { key: "1" });
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(rendered.methods.respondPermission).not.toHaveBeenCalled();
  });

  it("卡片挂载即获得焦点；数字键 1 触发第一个选项", async () => {
    const view = createSessionView();
    view.pendingPermission = permission();
    const { methods } = mount(view);
    const card = screen.getByRole("region", { name: "权限确认" });
    await waitFor(() => expect(document.activeElement).toBe(card));
    fireEvent.keyDown(card, { key: "1" });
    await waitFor(() =>
      expect(methods.respondPermission).toHaveBeenCalledWith("permission-1", {
        decision: "allow",
      }),
    );
  });

  it("焦点在卡片外可编辑字段时 Esc 也直接拒绝", async () => {
    const view = createSessionView();
    view.pendingPermission = permission();
    const { methods } = mount(view);
    // 卡片外的可编辑焦点（如输入框）：Esc 照样拒绝，外层调用方负责防误中断
    const outside = document.createElement("textarea");
    document.body.appendChild(outside);
    outside.focus();
    fireEvent.keyDown(outside, { key: "Escape" });
    await waitFor(() =>
      expect(methods.respondPermission).toHaveBeenCalledWith("permission-1", {
        decision: "deny",
      }),
    );
    document.body.removeChild(outside);
  });

  const composerStubProps = {
    variant: "session" as const,
    running: true,
    onSubmit: () => true,
    onInterrupt: () => undefined,
    onSlash: () => true,
    fileRefs: null,
    pickImages: async () => [],
  };

  it("普通会话：输入框有字时弹出确认卡片不抢焦点，按数字不触发回复", () => {
    const view = createSessionView();
    const fixture = sessionFixture();
    const props = conversationProps({ ...fixture, openUrl: vi.fn() });
    const rendered = render(
      <>
        <Conversation view={view} {...props} />
        <Composer {...composerStubProps} />
      </>,
    );
    const input = screen.getByLabelText<HTMLTextAreaElement>("消息输入");
    input.focus();
    fireEvent.change(input, { target: { value: "abc" } });
    input.setSelectionRange(3, 3);
    expect(document.activeElement).toBe(input);

    view.pendingPermission = permission();
    rendered.rerender(
      <>
        <Conversation view={view} {...props} />
        <Composer {...composerStubProps} />
      </>,
    );
    expect(screen.getByRole("region", { name: "权限确认" })).toBeTruthy();
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(3);
    fireEvent.keyDown(input, { key: "x" });
    fireEvent.keyDown(input, { key: "1" });
    fireEvent.keyDown(input, { key: "y" });
    fireEvent.change(input, { target: { value: "abcx1y" } });
    expect(input.value).toBe("abcx1y");
    expect(fixture.methods.respondPermission).not.toHaveBeenCalled();
  });

  it("助理会话：输入框有字时弹出确认卡片不抢焦点，按数字不触发回复", () => {
    const view = createSessionView();
    const fixture = sessionFixture();
    const props = conversationProps({ ...fixture, openUrl: vi.fn() });
    const assistantChat = {
      phone: false,
      sessionRow: () => undefined,
      onOpenSession: () => undefined,
    };
    const rendered = render(
      <>
        <Conversation view={view} {...props} assistantChat={assistantChat} />
        <Composer {...composerStubProps} plain />
      </>,
    );
    const input = screen.getByLabelText<HTMLTextAreaElement>("消息输入");
    input.focus();
    fireEvent.change(input, { target: { value: "abc" } });

    view.pendingPermission = permission({ options: ["allow_once", "deny"] });
    rendered.rerender(
      <>
        <Conversation view={view} {...props} assistantChat={assistantChat} />
        <Composer {...composerStubProps} plain />
      </>,
    );
    expect(screen.getByRole("region", { name: "权限确认" })).toBeTruthy();
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "1" });
    expect(fixture.methods.respondPermission).not.toHaveBeenCalled();
  });

  it("输入框为空时弹出确认卡片：卡片拿到焦点，按 1 触发第一个选项", async () => {
    const view = createSessionView();
    const fixture = sessionFixture();
    const props = conversationProps({ ...fixture, openUrl: vi.fn() });
    const rendered = render(
      <>
        <Conversation view={view} {...props} />
        <Composer {...composerStubProps} />
      </>,
    );
    const input = screen.getByLabelText<HTMLTextAreaElement>("消息输入");
    input.focus();
    expect(input.value).toBe("");

    view.pendingPermission = permission();
    rendered.rerender(
      <>
        <Conversation view={view} {...props} />
        <Composer {...composerStubProps} />
      </>,
    );
    const card = screen.getByRole("region", { name: "权限确认" });
    await waitFor(() => expect(document.activeElement).toBe(card));
    fireEvent.keyDown(card, { key: "1" });
    await waitFor(() =>
      expect(fixture.methods.respondPermission).toHaveBeenCalledWith("permission-1", {
        decision: "allow",
      }),
    );
  });

  it("输入框为空但正在组字时弹出确认卡片不抢焦点", () => {
    const view = createSessionView();
    const fixture = sessionFixture();
    const props = conversationProps({ ...fixture, openUrl: vi.fn() });
    const rendered = render(
      <>
        <Conversation view={view} {...props} />
        <Composer {...composerStubProps} />
      </>,
    );
    const input = screen.getByLabelText<HTMLTextAreaElement>("消息输入");
    input.focus();
    fireEvent.compositionStart(input);
    expect(input.value).toBe("");

    view.pendingPermission = permission();
    rendered.rerender(
      <>
        <Conversation view={view} {...props} />
        <Composer {...composerStubProps} />
      </>,
    );
    expect(screen.getByRole("region", { name: "权限确认" })).toBeTruthy();
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "1" });
    expect(fixture.methods.respondPermission).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input);
  });

  it("焦点在消息输入框以外的可输入位置（即使为空）时弹出确认卡片不抢焦点", () => {
    const cases: { name: string; build: () => HTMLElement }[] = [
      {
        name: "搜索框",
        build: () => {
          const el = document.createElement("input");
          el.type = "search";
          return el;
        },
      },
      {
        name: "终端",
        build: () => {
          const wrap = document.createElement("div");
          wrap.className = "xterm";
          const ta = document.createElement("textarea");
          ta.className = "xterm-helper-textarea";
          wrap.appendChild(ta);
          document.body.appendChild(wrap);
          return ta;
        },
      },
      {
        name: "内嵌页面评论框",
        build: () => {
          const ta = document.createElement("textarea");
          ta.className = "page-comment-popover-input";
          return ta;
        },
      },
    ];
    for (const item of cases) {
      const target = item.build();
      if (!target.isConnected) document.body.appendChild(target);
      target.focus();
      expect(document.activeElement).toBe(target);

      const view = createSessionView();
      view.pendingPermission = permission();
      const { methods } = mount(view);
      expect(screen.getByRole("region", { name: "权限确认" })).toBeTruthy();
      expect(document.activeElement).toBe(target);
      fireEvent.keyDown(target, { key: "1" });
      expect(methods.respondPermission).not.toHaveBeenCalled();

      cleanup();
      (target.closest(".xterm") ?? target).remove();
    }
  });

  it("没拿到焦点的确认卡片：清空输入框或发消息后焦点不动，点一下卡片后数字键可用", async () => {
    const view = createSessionView();
    const fixture = sessionFixture();
    const props = conversationProps({ ...fixture, openUrl: vi.fn() });
    const rendered = render(
      <>
        <Conversation view={view} {...props} />
        <Composer {...composerStubProps} />
      </>,
    );
    const input = screen.getByLabelText<HTMLTextAreaElement>("消息输入");
    input.focus();
    fireEvent.change(input, { target: { value: "abc" } });

    view.pendingPermission = permission();
    rendered.rerender(
      <>
        <Conversation view={view} {...props} />
        <Composer {...composerStubProps} />
      </>,
    );
    const card = screen.getByRole("region", { name: "权限确认" });
    expect(document.activeElement).toBe(input);

    // 清空输入框后焦点仍停在输入框，卡片不自己来抢
    fireEvent.change(input, { target: { value: "" } });
    expect(document.activeElement).toBe(input);
    // 发送消息后焦点也不跳到卡片
    fireEvent.change(input, { target: { value: "继续" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(document.activeElement).toBe(input);

    // 点一下（聚焦）卡片后数字键照常可用
    card.focus();
    fireEvent.click(card);
    fireEvent.keyDown(card, { key: "1" });
    await waitFor(() =>
      expect(fixture.methods.respondPermission).toHaveBeenCalledWith("permission-1", {
        decision: "allow",
      }),
    );
  });

  it("提问卡片出现时不抢打字中的焦点；答题中切到下一题时焦点照旧移动", async () => {
    const fixture = sessionFixture();
    const pending: PendingQuestion = {
      requestId: "q-focus-1",
      callId: "call-q-1",
      questions: [
        {
          header: "第一题",
          question: "选一个方案",
          options: [{ label: "方案 A" }, { label: "方案 B" }],
        },
        {
          header: "第二题",
          question: "补充说明",
        },
      ],
    };
    // 自由文本题在首个位置时也不因 autoFocus 抢焦点
    const freePending: PendingQuestion = {
      requestId: "q-focus-free",
      callId: "call-q-free",
      questions: [{ header: "自由", question: "随便说点什么" }],
    };

    const rendered = render(
      <>
        {null}
        <Composer {...composerStubProps} />
      </>,
    );
    const input = screen.getByLabelText<HTMLTextAreaElement>("消息输入");
    input.focus();
    fireEvent.change(input, { target: { value: "正在写" } });

    rendered.rerender(
      <>
        <QuestionCard key={freePending.requestId} pending={freePending} session={fixture.session} />
        <Composer {...composerStubProps} />
      </>,
    );
    expect(screen.getByRole("region", { name: "提问" })).toBeTruthy();
    expect(document.activeElement).toBe(input);

    // 换两题提问卡片：出现时不抢焦点
    rendered.rerender(
      <>
        <QuestionCard key={pending.requestId} pending={pending} session={fixture.session} />
        <Composer {...composerStubProps} />
      </>,
    );
    expect(document.activeElement).toBe(input);

    // 清空输入框焦点也不跳走
    fireEvent.change(input, { target: { value: "" } });
    expect(document.activeElement).toBe(input);

    // 用户开始答题并切到第二题（自由文本题）：焦点照旧移到第二题输入框
    fireEvent.click(screen.getByRole("tab", { name: "第二题" }));
    const freeBox = screen.getByLabelText("补充说明 · 回答");
    await waitFor(() => expect(document.activeElement).toBe(freeBox));

    // 再切回第一题（选项题）：焦点照旧移回卡片
    fireEvent.click(screen.getByRole("tab", { name: "第一题" }));
    const qcard = screen.getByRole("region", { name: "提问" });
    await waitFor(() => expect(document.activeElement).toBe(qcard));
  });

  it("StrictMode 下同一个提问只判断一次，不会因双渲染翻转隐藏状态", () => {
    const fixture = sessionFixture();
    const pending: PendingQuestion = {
      requestId: "q-strict-1",
      callId: "call-q-strict",
      questions: [
        {
          header: "第一题",
          question: "先处理哪一个？",
          options: [{ label: "登录页" }, { label: "订单列表" }],
        },
      ],
    };
    let showQuestion: (() => void) | undefined;
    function Harness() {
      const [on, setOn] = useState(false);
      showQuestion = () => {
        setOn(true);
      };
      const layout = useQuestionComposerLayout(on ? pending.requestId : undefined);
      return (
        <>
          {on ? (
            <div className="question-dock">
              <QuestionCard
                key={pending.requestId}
                pending={pending}
                session={fixture.session}
                autoFocus={layout.questionAutoFocus}
              />
            </div>
          ) : null}
          <Composer
            {...composerStubProps}
            hidden={layout.composerHidden}
            focusNonce={layout.returnFocusNonce}
          />
        </>
      );
    }
    render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    );
    const input = screen.getByLabelText<HTMLTextAreaElement>("消息输入");
    input.focus();
    fireEvent.change(input, { target: { value: "abc" } });
    act(() => {
      showQuestion?.();
    });
    expect(screen.getByRole("region", { name: "提问" })).toBeTruthy();
    expect(input.closest(".composer")).toHaveProperty("hidden", false);
    expect(document.activeElement).toBe(input);
  });
});

it("定时任务来源只标在第一条用户消息上，补跑前言写在气泡前面", () => {
  const view = createSessionView();
  view.entries = [
    {
      kind: "user",
      key: "sched-user",
      seq: 1,
      turnId: "t1",
      content: [{ type: "text", text: "汇总提交" }],
    },
    {
      kind: "user",
      key: "sched-user-2",
      seq: 2,
      turnId: "t2",
      content: [{ type: "text", text: "继续" }],
    },
  ];
  const rendered = mount(view, {
    scheduleSource: {
      name: "每日提交汇总",
      trigger: "catchup",
      preface: "这是一次补跑。",
    },
  });
  const sources = rendered.container.querySelectorAll(".sched-src");
  expect(sources).toHaveLength(1);
  expect(sources[0]?.textContent).toContain("每日提交汇总");
  expect(sources[0]?.textContent).toContain("补跑");
  const bubble = rendered.container.querySelector(".u-bubble");
  expect(bubble?.querySelector(".sched-pre")?.textContent).toBe("这是一次补跑。");
  expect(bubble?.textContent).toContain("汇总提交");
});

describe("schedule 确认卡片", () => {
  const header = [
    "新建定时任务",
    "名称：错误日志巡检",
    "计划：每天 09:00",
    "工作区：普通对话",
    "模型 · 档位 · 权限：默认 · 默认 · read-only",
    "时长上限：60 分钟",
    "指令：",
  ];

  function schedulePermission(prompt: string): PendingPermission {
    return permission({
      toolName: "schedule",
      subjects: [
        {
          kind: "schedule",
          target: "create:错误日志巡检",
          detail: [...header, prompt].join("\n"),
        },
      ],
      options: ["allow_once", "allow_session", "deny", "deny_stop"],
    });
  }

  it("短指令完整显示，保留换行，不提供本项目允许", () => {
    const view = createSessionView();
    view.pendingPermission = schedulePermission("检查 logs/。\n按服务汇总。");
    mount(view);
    const card = screen.getByRole("region", { name: "权限确认" });
    expect(card.querySelector(".ask-t .ask-op")?.textContent).toBe("定时任务");
    expect(card.textContent).toContain("create:错误日志巡检");
    const pre = card.querySelector(".subject-detail pre");
    const text = pre?.textContent ?? "";
    for (const line of [...header, "检查 logs/。", "按服务汇总。"]) expect(text).toContain(line);
    expect(text).toContain("\n");
    expect(screen.queryByRole("button", { name: /展开其余/ })).toBeNull();
    expect(within(card).queryByRole("button", { name: "本项目允许" })).toBeNull();
    expect(within(card).getByRole("button", { name: "本会话允许" })).toBeTruthy();
  });

  it("超过 10 行默认折叠，展开后能看到全文", () => {
    const view = createSessionView();
    const prompt = Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 步`).join("\n");
    view.pendingPermission = schedulePermission(prompt);
    mount(view);
    const card = screen.getByRole("region", { name: "权限确认" });
    expect(card.querySelector(".subject-detail pre")?.textContent).not.toContain("第 12 步");
    fireEvent.click(within(card).getByRole("button", { name: /展开其余/ }));
    expect(card.querySelector(".subject-detail pre")?.textContent).toContain("第 12 步");
    fireEvent.click(within(card).getByRole("button", { name: "收起" }));
    expect(card.querySelector(".subject-detail pre")?.textContent).not.toContain("第 12 步");
  });

  it("工具行展开后同样保留换行，不把 detail 拼进元信息一行", () => {
    const view = createSessionView();
    const detail = [...header, "检查 logs/。", "按服务汇总。"].join("\n");
    view.entries = [
      tool({
        name: "schedule",
        input: { action: "create", name: "错误日志巡检" },
        subjects: [{ kind: "schedule", target: "create:错误日志巡检", detail }],
        result: {
          status: "ok",
          modelContent: "已创建",
          output: { action: "create" },
          error: undefined,
          truncated: false,
          spillPath: undefined,
          durationMs: 12,
        },
      }),
    ];
    const { container } = mount(view);
    fireEvent.click(screen.getByLabelText("工具详细信息"));
    const pre = container.querySelector(".subject-detail pre");
    expect(pre?.textContent).toContain("名称：错误日志巡检");
    expect(pre?.textContent).toContain("\n");
    expect(pre?.textContent).toContain("按服务汇总。");
    expect(container.querySelector(".tool-info")?.textContent).not.toContain("计划：每天");
  });
});

describe("长思考收起", () => {
  const LONG = Array.from({ length: 80 }, (_, i) => `第 ${String(i + 1)} 步推理`).join("\n");

  /** jsdom 不排版：按元素给出高度，模拟一屏 600px、思考正文 bodyHeight */
  function layout(bodyHeight: number) {
    const proto = HTMLElement.prototype;
    const scrollHeight = Object.getOwnPropertyDescriptor(proto, "scrollHeight");
    const clientHeight = Object.getOwnPropertyDescriptor(proto, "clientHeight");
    Object.defineProperty(proto, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.tagName === "PRE" && this.closest(".think") !== null) return bodyHeight;
        if (this.classList.contains("conversation-scroll")) return bodyHeight + 2000;
        return 0;
      },
    });
    Object.defineProperty(proto, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains("conversation-scroll") ? 600 : 0;
      },
    });
    return () => {
      if (scrollHeight) Object.defineProperty(proto, "scrollHeight", scrollHeight);
      if (clientHeight) Object.defineProperty(proto, "clientHeight", clientHeight);
    };
  }

  function withTiming(reasoning: string) {
    const view = createSessionView();
    view.entries = [assistant({ reasoning })];
    return view;
  }

  it("不到一屏：只有标题行，没有底部「收起思考」；点标题收起", () => {
    const restore = layout(200);
    try {
      mount(withTiming("短思考"));
      const header = screen.getByRole("button", { name: "思考" });
      fireEvent.click(header);
      expect(header.getAttribute("aria-expanded")).toBe("true");
      expect(header.closest(".think")?.className).toContain("open");
      expect(screen.queryByRole("button", { name: /收起思考/ })).toBeNull();
      fireEvent.click(header);
      expect(header.getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryByText("短思考")).toBeNull();
    } finally {
      restore();
    }
  });

  it("超过一屏：底部「收起思考」；未跟随时收起把标题行滚回视野顶部", () => {
    const restore = layout(3000);
    try {
      mount(withTiming(LONG));
      const stream = screen.getByRole("region", { name: "会话消息" });
      const header = screen.getByRole("button", { name: "思考" });
      fireEvent.click(header);
      const bottom = screen.getByRole("button", { name: /收起思考/ });

      // 读者往上翻到思考中段：不再跟随最新
      fireEvent.wheel(stream, { deltaY: -100 });
      stream.scrollTop = 1500;
      fireEvent.scroll(stream);
      expect(screen.getByRole("button", { name: "回到最新消息" })).toBeTruthy();

      // 收起后标题行在视野上方 400px
      vi.spyOn(stream, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 800, 600));
      vi.spyOn(header, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -300, 800, 30));
      fireEvent.click(bottom);
      expect(header.getAttribute("aria-expanded")).toBe("false");
      expect(stream.scrollTop).toBe(1100);
      expect(screen.getByRole("button", { name: "回到最新消息" })).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("跟随最新时收起：留在底部，跟随不被关闭", () => {
    const restore = layout(3000);
    try {
      mount(withTiming(LONG));
      const stream = screen.getByRole("region", { name: "会话消息" });
      const header = screen.getByRole("button", { name: "思考" });
      fireEvent.click(header);
      fireEvent.click(screen.getByRole("button", { name: /收起思考/ }));
      fireEvent.scroll(stream);
      expect(header.getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryByRole("button", { name: "回到最新消息" })).toBeNull();
    } finally {
      restore();
    }
  });

  it("展开后标题显示时长，并标明可收起", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      const listeners = new Set<(event: RuntimeEvent) => void>();
      mount(withTiming("先检查文件"), {
        subscribeEvents: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      });
      const emit = (kind: "reasoning" | "text", delta: string) => {
        const event: RuntimeEvent = {
          type: "message.assistant.delta",
          sessionId: "session-1",
          runId: "run-1",
          eseq: kind === "reasoning" ? 1 : 2,
          afterSeq: 1,
          time: new Date().toISOString(),
          turnId: "turn-1",
          payload: { messageId: "message-1", kind, delta },
        };
        for (const listener of listeners) listener(event);
      };
      act(() => {
        emit("reasoning", "先检查文件");
      });
      act(() => {
        vi.advanceTimersByTime(72_000);
        emit("text", "完成");
      });
      const header = screen.getByRole("button", { name: "思考了 72s" });
      fireEvent.click(header);
      expect(header.textContent).toBe("思考1 分 12 秒");
      expect(header.querySelector(".muted-value")?.textContent).toBe("1 分 12 秒");
      expect(header.querySelector(".fold-arrow.up")).not.toBeNull();
      expect(header.getAttribute("title")).toBe("收起思考");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("回答内文件引用（U-09）", () => {
  const hooks = (overrides: Partial<FileLinkHooks> = {}) => ({
    open: vi.fn(async (_path: string, _line?: number) => undefined),
    outsideOpenable: () => false,
    editors: () => ({ vscode: true, cursor: false }),
    openInEditor: vi.fn(
      async (_editor: "vscode" | "cursor", _path: string, _line?: number) => undefined,
    ),
    openFolder: vi.fn(async (_path: string) => undefined),
    copy: vi.fn(async (_text: string) => undefined),
    reveal: vi.fn(async (_path: string) => undefined),
    ...overrides,
  });
  const inside = (paths: string[], isDirectory = false) =>
    paths.map((input) => ({
      input,
      absolutePath: `Z:/project/${input}`,
      withinWorkspace: true,
      relativePath: input,
      exists: true,
      isDirectory,
    }));

  it("存在的引用渲染成链接，不存在的保持普通代码", async () => {
    const view = createSessionView();
    view.entries = [assistant({ text: "改了 `src/a.ts`，`src/missing.ts` 不存在" })];
    mount(view, {
      fileLinks: hooks(),
      resolveFilesImpl: async (paths: string[]) =>
        inside(paths).map((r) => (r.input === "src/missing.ts" ? { ...r, exists: false } : r)),
    });
    await screen.findByRole("button", { name: "src/a.ts" });
    expect(screen.queryByRole("button", { name: "src/missing.ts" })).toBeNull();
    expect(screen.getByText("src/missing.ts").tagName).toBe("CODE");
  });

  it("左键直接按设置打开并带行号，不弹菜单", async () => {
    const view = createSessionView();
    view.entries = [assistant({ text: "看 `src/a.ts:12-20` 的实现" })];
    const fileLinks = hooks();
    mount(view, { fileLinks, resolveFilesImpl: async (paths: string[]) => inside(paths) });
    fireEvent.click(await screen.findByRole("button", { name: "src/a.ts:12-20" }));
    await waitFor(() => {
      expect(fileLinks.open).toHaveBeenCalledWith("Z:/project/src/a.ts", 12, { endLine: 20 });
    });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("链接是可聚焦的行内元素（长路径随正文换行），回车同样打开", async () => {
    const view = createSessionView();
    view.entries = [assistant({ text: "看 `src/a.ts`" })];
    const fileLinks = hooks();
    mount(view, { fileLinks, resolveFilesImpl: async (paths: string[]) => inside(paths) });
    const link = await screen.findByRole("button", { name: "src/a.ts" });
    expect(link.tagName).toBe("SPAN");
    expect(link.tabIndex).toBe(0);
    fireEvent.keyDown(link, { key: "Enter" });
    await waitFor(() => {
      expect(fileLinks.open).toHaveBeenCalledWith("Z:/project/src/a.ts", undefined, {
        endLine: undefined,
      });
    });
  });

  it("菜单「打开」项不带说明，面板不另列重复项", async () => {
    const view = createSessionView();
    view.entries = [assistant({ text: "看 `src/a.ts:12`" })];
    const fileLinks = hooks();
    mount(view, { fileLinks, resolveFilesImpl: async (paths: string[]) => inside(paths) });
    fireEvent.contextMenu(await screen.findByRole("button", { name: "src/a.ts:12" }));
    const menu = await screen.findByRole("menu");
    const items = within(menu).getAllByRole("menuitem");
    expect(items[0]?.textContent).toBe("打开");
    expect(items.some((item) => item.textContent?.includes("Nocturne 面板"))).toBe(false);
  });

  it("右键菜单：打开、资源管理器、检测到的编辑器、复制绝对与相对路径", async () => {
    const view = createSessionView();
    view.entries = [assistant({ text: "看 `src/a.ts:12`" })];
    const fileLinks = hooks();
    mount(view, { fileLinks, resolveFilesImpl: async (paths: string[]) => inside(paths) });
    const link = await screen.findByRole("button", { name: "src/a.ts:12" });
    fireEvent.contextMenu(link);
    let menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: "Cursor" })).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "VS Code" }));
    expect(fileLinks.openInEditor).toHaveBeenCalledWith("vscode", "Z:/project/src/a.ts", 12);
    fireEvent.contextMenu(link);
    menu = await screen.findByRole("menu");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "复制相对路径" }));
    expect(fileLinks.copy).toHaveBeenCalledWith("src/a.ts");
    fireEvent.contextMenu(link);
    menu = await screen.findByRole("menu");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "复制绝对路径" }));
    expect(fileLinks.copy).toHaveBeenCalledWith("Z:/project/src/a.ts");
    fireEvent.contextMenu(link);
    menu = await screen.findByRole("menu");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "资源管理器" }));
    expect(fileLinks.reveal).toHaveBeenCalledWith("Z:/project/src/a.ts");
    expect(fileLinks.open).not.toHaveBeenCalled();
  });

  it("目录：左键交给系统打开，菜单不列编辑器", async () => {
    const view = createSessionView();
    view.entries = [assistant({ text: "在 `src` 目录下" })];
    const fileLinks = hooks();
    mount(view, { fileLinks, resolveFilesImpl: async (paths: string[]) => inside(paths, true) });
    const link = await screen.findByRole("button", { name: "src" });
    fireEvent.click(link);
    await waitFor(() => {
      expect(fileLinks.openFolder).toHaveBeenCalledWith("Z:/project/src");
    });
    fireEvent.contextMenu(link);
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: "VS Code" })).toBeNull();
    expect(fileLinks.open).not.toHaveBeenCalled();
  });

  const outside =
    (absolutePath: string, isDirectory = false) =>
    async (paths: string[]) =>
      paths.map((input) => ({
        input,
        absolutePath,
        withinWorkspace: false,
        exists: true,
        isDirectory,
      }));

  it("工作区外的文件 + 面板：左键在面板打开，菜单多一项「打开」（ADR-0060 修订）", async () => {
    const view = createSessionView();
    view.entries = [assistant({ text: "报告在 `Z:/sibling/report.md:3`" })];
    const fileLinks = hooks({ outsideOpenable: () => true });
    mount(view, { fileLinks, resolveFilesImpl: outside("Z:/sibling/report.md") });
    const link = await screen.findByRole("button", { name: "Z:/sibling/report.md:3" });
    fireEvent.click(link);
    await waitFor(() => {
      expect(fileLinks.open).toHaveBeenCalledWith("Z:/sibling/report.md", 3, {
        endLine: undefined,
      });
    });
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.contextMenu(link);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "打开" })).toBeTruthy();
    // 其余保持工作区外的菜单：不列编辑器、不给相对路径
    expect(within(menu).queryByRole("menuitem", { name: "VS Code" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "复制相对路径" })).toBeNull();
  });

  it("工作区外的目录即使可打开文件也只开菜单", async () => {
    const view = createSessionView();
    view.entries = [assistant({ text: "目录 `Z:/sibling`" })];
    const fileLinks = hooks({ outsideOpenable: () => true });
    mount(view, { fileLinks, resolveFilesImpl: outside("Z:/sibling", true) });
    fireEvent.click(await screen.findByRole("button", { name: "Z:/sibling" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: /打开/ })).toBeNull();
    expect(fileLinks.openFolder).not.toHaveBeenCalled();
  });

  it("网络路径的引用不链接化，也不送去 resolveFiles", async () => {
    const view = createSessionView();
    view.entries = [
      assistant({
        text: "看 `\\\\127.0.0.1\\c$\\Windows\\win.ini` 和 `//host/share/a.txt` 以及 `src/a.ts`",
      }),
    ];
    const resolveFilesImpl = vi.fn(async (paths: string[]) => inside(paths));
    mount(view, { fileLinks: hooks({ outsideOpenable: () => true }), resolveFilesImpl });
    await screen.findByRole("button", { name: "src/a.ts" });
    expect(resolveFilesImpl).toHaveBeenCalledWith(["src/a.ts"]);
    expect(screen.getByText("\\\\127.0.0.1\\c$\\Windows\\win.ini").tagName).toBe("CODE");
    expect(screen.getByText("//host/share/a.txt").tagName).toBe("CODE");
  });

  it("工作区外的路径（系统默认）不能直接打开：单击开菜单，只有资源管理器与复制绝对路径", async () => {
    const view = createSessionView();
    view.entries = [assistant({ text: "系统文件 `C:/Windows/exec.exe` 别乱点" })];
    const fileLinks = hooks();
    mount(view, {
      fileLinks,
      resolveFilesImpl: async (paths: string[]) =>
        paths.map((input) => ({
          input,
          absolutePath: "C:/Windows/exec.exe",
          withinWorkspace: false,
          exists: true,
          isDirectory: false,
        })),
    });
    const link = await screen.findByRole("button", { name: "C:/Windows/exec.exe" });
    fireEvent.click(link);
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: /打开/ })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "VS Code" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "复制相对路径" })).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "复制绝对路径" }));
    expect(fileLinks.copy).toHaveBeenCalledWith("C:/Windows/exec.exe");
    fireEvent.click(link);
    fireEvent.click(
      within(await screen.findByRole("menu")).getByRole("menuitem", { name: "资源管理器" }),
    );
    expect(fileLinks.reveal).toHaveBeenCalledWith("C:/Windows/exec.exe");
    expect(fileLinks.open).not.toHaveBeenCalled();
    expect(fileLinks.openInEditor).not.toHaveBeenCalled();
  });

  it("不传 fileLinks 时保持普通代码（旧行为）", () => {
    const view = createSessionView();
    view.entries = [assistant({ text: "改了 `src/a.ts`" })];
    const rendered = mount(view);
    expect(screen.getByText("src/a.ts").tagName).toBe("CODE");
    expect(screen.queryByRole("button", { name: "src/a.ts" })).toBeNull();
    expect(rendered.methods.resolveFiles).not.toHaveBeenCalled();
  });
});

describe("会话区提示", () => {
  it("MCP 连接状态类提示不进消息流，其他提示照常渲染", () => {
    const view = createSessionView();
    view.notices = [
      { level: "warning", code: "mcp_server_crashed", message: "MCP 服务器 neo 连接断开" },
      { level: "warning", code: "mcp_server_failed", message: "MCP 服务器 neo 启动失败" },
      { level: "warning", code: "mcp_secret_missing", message: "MCP 服务器 neo 缺少凭据" },
      { level: "warning", code: "mcp_env_missing", message: "MCP 服务器 neo 环境变量未定义" },
      { level: "warning", code: "mcp_tool_conflict", message: "MCP 工具名冲突" },
      { level: "warning", code: "mcp_tools_changed", message: "MCP 工具列表已更新" },
      { level: "warning", code: "provider_warning", message: "响应较慢" },
    ];
    const { container } = mount(view);
    const shown = [...container.querySelectorAll(".conversation-notice")].map(
      (node) => node.textContent,
    );
    expect(shown).toEqual(["MCP 工具名冲突", "MCP 工具列表已更新", "响应较慢"]);
  });

  it("显示会话打开时的警告，没有警告时不显示", () => {
    const withWarnings = mount(createSessionView(), {
      openWarnings: ["检测到项目配置 a.json，但该工作区未信任", "技能解析失败"],
    });
    const shown = [...withWarnings.container.querySelectorAll(".conversation-notice-warning")].map(
      (node) => node.textContent,
    );
    expect(shown).toEqual(["检测到项目配置 a.json，但该工作区未信任", "技能解析失败"]);
    cleanup();
    expect(mount(createSessionView()).container.querySelector(".conversation-notice")).toBeNull();
    cleanup();
    expect(
      mount(createSessionView(), { openWarnings: [] }).container.querySelector(
        ".conversation-notice",
      ),
    ).toBeNull();
  });

  it("视图提示里已有同样文字的警告只显示一次", () => {
    const view = createSessionView();
    view.notices = [{ level: "warning", code: "config_warning", message: "配置降级" }];
    const { container } = mount(view, { openWarnings: ["配置降级", "技能解析失败"] });
    const shown = [...container.querySelectorAll(".conversation-notice")].map(
      (node) => node.textContent,
    );
    expect(shown).toEqual(["技能解析失败", "配置降级"]);
  });

  it("按 afterEntry 固定在对应条目之后渲染，后续消息排在下面；同一位置多条保序，无字段兜底在末尾", () => {
    const view = createSessionView();
    view.entries = [
      {
        kind: "user",
        key: "u:1",
        turnId: "t1",
        seq: 1,
        content: [{ type: "text", text: "第一问" }],
      },
      {
        kind: "assistant",
        key: "a:m1",
        turnId: "t1",
        messageId: "m1",
        seq: 2,
        time: "2026-01-01T00:00:00.000Z",
        text: "第一答",
        reasoning: "",
        toolCalls: [],
        model: { provider: "openai", model: "gpt-4.1" },
        usage: undefined,
        finishReason: "stop",
      },
      {
        kind: "user",
        key: "u:3",
        turnId: "t2",
        seq: 3,
        content: [{ type: "text", text: "第二问" }],
      },
      {
        kind: "assistant",
        key: "a:m2",
        turnId: "t2",
        messageId: "m2",
        seq: 4,
        time: "2026-01-01T00:01:00.000Z",
        text: "第二答",
        reasoning: "",
        toolCalls: [],
        model: { provider: "openai", model: "gpt-4.1" },
        usage: undefined,
        finishReason: "stop",
      },
    ];
    view.notices = [
      { level: "warning", code: "open_warn", message: "开场警告", afterEntry: 0 },
      { level: "warning", code: "mid_warn_1", message: "切模型警告一", afterEntry: 2 },
      { level: "error", code: "mid_err_2", message: "切模型错误二", afterEntry: 2 },
      { level: "warning", code: "legacy_tail", message: "无字段兜底末尾" },
    ];
    const { container } = mount(view);
    const transcript = container.querySelector(".conversation-transcript");
    const items = [...(transcript?.children ?? [])].map((el) => el.textContent?.trim() ?? "");
    const idxOpen = items.findIndex((t) => t.includes("开场警告"));
    const idxU1 = items.findIndex((t) => t.includes("第一问"));
    const idxA1 = items.findIndex((t) => t.includes("第一答"));
    const idxMid1 = items.findIndex((t) => t.includes("切模型警告一"));
    const idxMid2 = items.findIndex((t) => t.includes("切模型错误二"));
    const idxU2 = items.findIndex((t) => t.includes("第二问"));
    const idxA2 = items.findIndex((t) => t.includes("第二答"));
    const idxTail = items.findIndex((t) => t.includes("无字段兜底末尾"));
    expect(idxOpen).toBeLessThan(idxU1);
    expect(idxU1).toBeLessThan(idxA1);
    expect(idxA1).toBeLessThan(idxMid1);
    expect(idxMid1).toBeLessThan(idxMid2);
    expect(idxMid2).toBeLessThan(idxU2);
    expect(idxU2).toBeLessThan(idxA2);
    expect(idxA2).toBeLessThan(idxTail);
  });

  it("没有可见内容的助手消息不渲染，有文字或思考的助手消息仍然渲染", () => {
    const view = createSessionView();
    view.entries = [
      assistant({
        key: "a1",
        seq: 1,
        messageId: "m1",
        text: "",
        reasoning: "",
        finishReason: "tool_calls",
      }),
      tool({ key: "t1", seq: 2, callId: "c1" }),
      assistant({
        key: "a2",
        seq: 3,
        messageId: "m2",
        text: " \n\t ",
        reasoning: "",
        finishReason: "tool_calls",
      }),
      tool({ key: "t2", seq: 4, callId: "c2" }),
    ];
    const rendered = mount(view);
    const transcript = rendered.container.querySelector(".conversation-transcript");
    const children = [...(transcript?.children ?? [])];
    expect(children).toHaveLength(2);
    expect(children.every((el) => el.classList.contains("tool"))).toBe(true);

    view.entries = [
      assistant({
        key: "a-think",
        seq: 5,
        messageId: "m3",
        text: "",
        reasoning: "先查一下",
        finishReason: "tool_calls",
      }),
      assistant({
        key: "a-text",
        seq: 6,
        messageId: "m4",
        text: "已处理",
        reasoning: "",
        finishReason: "stop",
      }),
    ];
    view.revision += 1;
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    const articles = [...(transcript?.children ?? [])];
    expect(articles).toHaveLength(2);
    expect(articles.every((el) => el.classList.contains("a"))).toBe(true);
    expect(articles[0]?.querySelector(".think")?.textContent).toContain("思考");
    expect(articles[1]?.textContent).toContain("已处理");
  });

  it("note_write 工具行（ADR-0095）：显示「笔记」与「N 条」、淡色接首条新增原文、只删无淡色、展开编号列表", () => {
    const view = createSessionView();
    view.entries = [
      tool({
        key: "note-add",
        seq: 1,
        callId: "c-note-add",
        name: "note_write",
        status: "ok",
        input: { add: ["apply_patch 改没读过的文件会被拒，先 read", "另一条约束\n第二行补充"] },
        result: {
          status: "ok",
          durationMs: 5,
          output: {
            notes: [
              { n: 1, text: "旧约束 1" },
              { n: 2, text: "旧约束 2" },
              { n: 3, text: "apply_patch 改没读过的文件会被拒，先 read" },
              { n: 4, text: "另一条约束\n第二行补充" },
            ],
          },
          error: undefined,
          truncated: false,
          spillPath: undefined,
          modelContent: "会话笔记已更新",
        },
      }),
      tool({
        key: "note-rm",
        seq: 2,
        callId: "c-note-rm",
        name: "note_write",
        status: "ok",
        input: { remove: [1] },
        result: {
          status: "ok",
          durationMs: 3,
          output: {
            notes: [
              { n: 1, text: "旧约束 2" },
              { n: 2, text: "apply_patch 改没读过的文件会被拒，先 read" },
              { n: 3, text: "另一条约束\n第二行补充" },
            ],
          },
          error: undefined,
          truncated: false,
          spillPath: undefined,
          modelContent: "会话笔记已更新",
        },
      }),
    ];
    const { container } = mount(view);
    const rows = [...container.querySelectorAll("article.tool")];
    expect(rows).toHaveLength(2);
    const [addRow, rmRow] = rows;
    if (!addRow || !rmRow) throw new Error("missing note_write rows");

    expect(addRow.querySelector(".tool-name")?.textContent).toBe("笔记");
    expect(addRow.querySelector(".tool-arg")?.textContent).toBe(
      "4 条 apply_patch 改没读过的文件会被拒，先 read",
    );
    expect(addRow.querySelector(".tool-dir")?.textContent).toBe(
      "apply_patch 改没读过的文件会被拒，先 read",
    );
    expect(addRow.querySelector(".tool-res")?.textContent).toBe("完成");
    expect(addRow.querySelector("ol.todo-list")).toBeNull();

    expect(rmRow.querySelector(".tool-name")?.textContent).toBe("笔记");
    expect(rmRow.querySelector(".tool-arg")?.textContent).toBe("3 条");
    expect(rmRow.querySelector(".tool-dir")).toBeNull();
    expect(rmRow.querySelector(".tool-res")?.textContent).toBe("完成");

    const addSummary = addRow.querySelector("summary");
    if (!addSummary) throw new Error("missing note_write summary");
    fireEvent.click(addSummary);
    const list = addRow.querySelector("ol.todo-list.note-list");
    if (!list) throw new Error("missing expanded note list");
    expect(list.querySelectorAll("[style]")).toHaveLength(0);
    expect([...list.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "1.旧约束 1",
      "2.旧约束 2",
      "3.apply_patch 改没读过的文件会被拒，先 read",
      "4.另一条约束\n第二行补充",
    ]);
    expect(list.querySelectorAll(".todo-text")[3]?.textContent).toBe("另一条约束\n第二行补充");
  });

  it("ensemble_read 工具行（ADR-0095）：显示「留言板」与过滤条件、右侧「N 条」、无条件留空、展开显示帖子", () => {
    const view = createSessionView();
    view.entries = [
      tool({
        key: "board-filtered",
        seq: 1,
        callId: "c-board-1",
        name: "ensemble_read",
        status: "ok",
        input: { from: "@maestro", query: "build" },
        result: {
          status: "ok",
          durationMs: 4,
          output: {
            posts: [
              {
                number: 7,
                from: "maestro",
                fromKind: "maestro",
                text: "先跑 build 验证\n再汇报结果",
                mentions: ["orders"],
              },
              {
                number: 9,
                from: "orders",
                fromKind: "member",
                text: "build 已通过",
                mentions: ["maestro"],
              },
            ],
            hasMore: false,
            members: [],
          },
          error: undefined,
          truncated: false,
          spillPath: undefined,
          modelContent: "raw model content",
        },
      }),
      tool({
        key: "board-empty",
        seq: 2,
        callId: "c-board-2",
        name: "ensemble_read",
        status: "ok",
        input: { limit: 20 },
        result: {
          status: "ok",
          durationMs: 2,
          output: { posts: [], hasMore: false, members: [] },
          error: undefined,
          truncated: false,
          spillPath: undefined,
          modelContent: "",
        },
      }),
    ];
    const { container } = mount(view);
    const rows = [...container.querySelectorAll("article.tool")];
    expect(rows).toHaveLength(2);
    const [filteredRow, unfilteredRow] = rows;
    if (!filteredRow || !unfilteredRow) throw new Error("missing ensemble_read rows");

    expect(filteredRow.querySelector(".tool-name")?.textContent).toBe("留言板");
    expect(filteredRow.querySelector(".tool-arg")?.textContent).toBe("@maestro build");
    expect(filteredRow.querySelector(".tool-dir")?.textContent).toBe("build");
    expect(filteredRow.querySelector(".tool-res")?.textContent).toBe("2 条");

    expect(unfilteredRow.querySelector(".tool-name")?.textContent).toBe("留言板");
    expect(unfilteredRow.querySelector(".tool-arg")?.textContent).toBe("");
    expect(unfilteredRow.querySelector(".tool-res")?.textContent).toBe("0 条");

    const summary = filteredRow.querySelector("summary");
    if (!summary) throw new Error("missing ensemble_read summary");
    fireEvent.click(summary);
    const body = filteredRow.querySelector(".tool-body .tool-payload.board-posts");
    if (!body) throw new Error("missing expanded board posts");
    expect([...body.childNodes].every((node) => node.nodeType === Node.ELEMENT_NODE)).toBe(true);
    const posts = [...body.querySelectorAll(".board-post")];
    expect(posts).toHaveLength(2);
    const [firstPost, secondPost] = posts;
    if (!firstPost || !secondPost) throw new Error("missing board posts");
    expect([...firstPost.childNodes].every((node) => node.nodeType === Node.ELEMENT_NODE)).toBe(
      true,
    );
    expect(firstPost.querySelector(".board-post-head")?.textContent).toBe("#7 指挥 → @orders");
    expect(firstPost.querySelector(".board-post-text")?.textContent).toBe(
      "先跑 build 验证\n再汇报结果",
    );
    expect(secondPost.querySelector(".board-post-head")?.textContent).toBe("#9 @orders → 指挥");
    expect(secondPost.querySelector(".board-post-text")?.textContent).toBe("build 已通过");
    expect(body.textContent).not.toContain("raw model content");
  });

  it("运行中工具行与思考块随动效开关切换流光与转圈", async () => {
    const motionListeners = new Set<() => void>();
    const eventListeners = new Set<(event: RuntimeEvent) => void>();
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: no-preference)",
      addEventListener: (_event: string, listener: () => void) => {
        motionListeners.add(listener);
      },
      removeEventListener: (_event: string, listener: () => void) => {
        motionListeners.delete(listener);
      },
    }));
    const view = createSessionView();
    view.entries = [
      assistant({ reasoning: "先检查文件" }),
      tool({ status: "running", result: undefined }),
    ];
    try {
      const rendered = mount(view, {
        subscribeEvents: (listener) => {
          eventListeners.add(listener);
          return () => {
            eventListeners.delete(listener);
          };
        },
      });
      act(() => {
        const event: RuntimeEvent = {
          type: "message.assistant.delta",
          sessionId: "session-1",
          runId: "run-1",
          eseq: 1,
          afterSeq: 1,
          time: new Date().toISOString(),
          turnId: "turn-1",
          payload: { messageId: "message-1", kind: "reasoning", delta: "先检查文件" },
        };
        for (const listener of eventListeners) listener(event);
      });
      const runningRow = rendered.container.querySelector("article.tool.running");
      expect(runningRow).not.toBeNull();
      expect(runningRow?.classList.contains("shim")).toBe(true);
      expect(runningRow?.querySelector(".tool-spin")).toBeNull();
      expect(rendered.container.querySelector(".think .shim")).not.toBeNull();

      act(() => {
        document.documentElement.dataset.reduceMotion = "";
      });
      await waitFor(() => {
        const reducedRow = rendered.container.querySelector("article.tool.running");
        expect(reducedRow?.classList.contains("shim")).toBe(false);
        expect(reducedRow?.querySelector(".tool-spin")).not.toBeNull();
        expect(rendered.container.querySelector(".think .shim")).toBeNull();
      });
    } finally {
      delete document.documentElement.dataset.reduceMotion;
      vi.unstubAllGlobals();
    }
  });
});

describe("Conversation 原位编辑框：尺寸、附件与 0 轮提示", () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const jpgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7, 8]);
  const webpBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 9, 10, 11, 12]);

  function userWithImages(
    text: string,
    attachments: {
      file: string;
      mimeType: "image/png" | "image/jpeg" | "image/webp";
      sha256: string;
      label?: string;
      bytes?: number;
    }[],
    seq = 1,
  ): UserEntry {
    return {
      kind: "user",
      key: `u-${seq}`,
      seq,
      turnId: `t-${seq}`,
      content: text === "" ? [] : [{ type: "text", text }],
      attachments: attachments.map((att) => ({
        type: "image",
        file: att.file,
        mimeType: att.mimeType,
        bytes: att.bytes ?? 8,
        sha256: att.sha256,
        ...(att.label !== undefined ? { label: att.label } : {}),
        source: "paste",
      })),
    };
  }

  it("编辑时原图预载且可移除，留存原图随重发提交", async () => {
    const onResubmit = vi.fn<NonNullable<ConversationProps["onResubmit"]>>(async () => undefined);
    const images = createAttachmentImageSource();
    await images.register(pngBytes, "image/png");
    const cachedSha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", pngBytes)))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const view = createSessionView();
    view.entries = [
      userWithImages("看这两张图", [
        { file: "img-1.png", mimeType: "image/png", sha256: cachedSha, label: "first.png" },
        { file: "img-2.jpg", mimeType: "image/jpeg", sha256: "uncached-sha", label: "second.jpg" },
      ]),
    ];
    const rendered = mount(view, { onResubmit, images });
    Object.assign(rendered.methods, {
      rewindTargets: vi.fn<RpcSession["rewindTargets"]>().mockResolvedValue([]),
      readAttachment: vi.fn<RpcSession["readAttachment"]>().mockResolvedValue({
        data: jpgBytes,
        mimeType: "image/jpeg",
        bytes: jpgBytes.byteLength,
      }),
    });

    fireEvent.click(screen.getByRole("button", { name: "编辑并重发" }));
    const box = await screen.findByLabelText<HTMLTextAreaElement>("编辑消息");
    const editBox = box.closest(".u-edit") as HTMLElement;
    expect(within(editBox).getByRole("button", { name: "移除 first.png" })).toBeTruthy();
    expect(within(editBox).getByRole("button", { name: "移除 second.jpg" })).toBeTruthy();
    // 第一张命中缓存，只对未命中的第二张调用 readAttachment
    expect(rendered.methods.readAttachment).toHaveBeenCalledTimes(1);
    expect(rendered.methods.readAttachment).toHaveBeenCalledWith("img-2.jpg");

    // 移除第一张原图后重发，只提交留存的第二张
    fireEvent.click(within(editBox).getByRole("button", { name: "移除 first.png" }));
    expect(within(editBox).queryByRole("button", { name: "移除 first.png" })).toBeNull();
    fireEvent.click(within(editBox).getByRole("button", { name: "发送" }));

    await waitFor(() => expect(onResubmit).toHaveBeenCalledTimes(1));
    const call = onResubmit.mock.calls[0];
    expect(call?.slice(0, 5)).toEqual([1, "看这两张图", "both", undefined, undefined]);
    expect(call?.[5]).toEqual([
      {
        data: jpgBytes,
        mimeType: "image/jpeg",
        label: "second.jpg",
        source: "paste",
      },
    ]);
  });

  it("编辑框粘贴、选图与拖入图片后重发带附件，且纯图无文字可发送", async () => {
    const onResubmit = vi.fn<NonNullable<ConversationProps["onResubmit"]>>(async () => undefined);
    const pickImages = vi.fn(async () => [{ name: "picked.jpg", data: jpgBytes }]);
    const view = createSessionView();
    view.entries = [userWithImages("原文字", [])];
    const rendered = mount(view, { onResubmit, pickImages });
    Object.assign(rendered.methods, {
      rewindTargets: vi.fn<RpcSession["rewindTargets"]>().mockResolvedValue([]),
    });

    fireEvent.click(screen.getByRole("button", { name: "编辑并重发" }));
    const box = await screen.findByLabelText<HTMLTextAreaElement>("编辑消息");
    const editBox = box.closest(".u-edit") as HTMLElement;

    // 粘贴一张 PNG
    const pastedFile = new File([pngBytes], "pasted.png", { type: "image/png" });
    fireEvent.paste(box, {
      clipboardData: {
        items: [{ kind: "file", getAsFile: () => pastedFile }],
        getData: () => "",
      },
    });
    await within(editBox).findByRole("button", { name: "移除 pasted.png" });

    // 点击附件按钮选一张 JPEG
    fireEvent.click(within(editBox).getByRole("button", { name: "添加文件" }));
    await within(editBox).findByRole("button", { name: "移除 picked.jpg" });

    // 拖入一张 WebP
    const droppedFile = new File([webpBytes], "dropped.webp", { type: "image/webp" });
    fireEvent.drop(editBox, {
      dataTransfer: { files: [droppedFile], types: ["Files"] },
    });
    await within(editBox).findByRole("button", { name: "移除 dropped.webp" });

    // 清空文本，只有图片也允许发送
    fireEvent.change(box, { target: { value: "" } });
    const sendBtn = within(editBox).getByRole("button", { name: "发送" }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);
    fireEvent.click(sendBtn);

    await waitFor(() => expect(onResubmit).toHaveBeenCalledTimes(1));
    const attachments = onResubmit.mock.calls[0]?.[5];
    expect(attachments).toHaveLength(3);
    expect(attachments?.map((item) => [item.label, item.mimeType])).toEqual([
      ["pasted.png", "image/png"],
      ["picked.jpg", "image/jpeg"],
      ["dropped.webp", "image/webp"],
    ]);
  });

  it("直接点击「重发」也保留原消息的图片附件", async () => {
    const onResubmit = vi.fn<NonNullable<ConversationProps["onResubmit"]>>(async () => undefined);
    const view = createSessionView();
    view.entries = [
      userWithImages("重发这张图", [
        { file: "img-9.png", mimeType: "image/png", sha256: "sha-9", label: "keep.png" },
      ]),
    ];
    const rendered = mount(view, { onResubmit });
    Object.assign(rendered.methods, {
      readAttachment: vi.fn<RpcSession["readAttachment"]>().mockResolvedValue({
        data: pngBytes,
        mimeType: "image/png",
        bytes: pngBytes.byteLength,
      }),
    });

    fireEvent.click(screen.getByRole("button", { name: "重发" }));
    await waitFor(() => expect(onResubmit).toHaveBeenCalledTimes(1));
    expect(onResubmit.mock.calls[0]?.[5]).toEqual([
      {
        data: pngBytes,
        mimeType: "image/png",
        label: "keep.png",
        source: "paste",
      },
    ]);
  });

  it("0 轮回复时不显示「将撤回」，无文件改动时整行不渲染；有后续回复时正常显示", async () => {
    const view = createSessionView();
    view.entries = [userWithImages("/kc 下载", [])];
    const rendered = mount(view);
    Object.assign(rendered.methods, {
      rewindTargets: vi.fn<RpcSession["rewindTargets"]>().mockResolvedValue([]),
    });

    fireEvent.click(screen.getByRole("button", { name: "编辑并重发" }));
    const box = await screen.findByLabelText<HTMLTextAreaElement>("编辑消息");
    const editBox = box.closest(".u-edit") as HTMLElement;
    expect(editBox.querySelector(".u-edit-info")).toBeNull();
    expect(screen.queryByText(/将撤回/)).toBeNull();
    rendered.unmount();

    // 0 轮但有还原文件与未追踪调用：只显示文件与未追踪，不带「将撤回」和前导标点
    const renderedFiles = mount(view);
    Object.assign(renderedFiles.methods, {
      rewindTargets: vi.fn<RpcSession["rewindTargets"]>().mockResolvedValue([
        {
          seq: 1,
          firstLine: "/kc 下载",
          text: "/kc 下载",
          time: "2026-11-24T00:00:00.000Z",
          hasImages: false,
          files: [{ path: "Z:/project/a.txt", action: "restore", external: false }],
          untrackedCalls: 2,
          untrackedByKind: [{ kind: "shell", count: 2 }],
        },
      ]),
    });
    fireEvent.click(screen.getByRole("button", { name: "编辑并重发" }));
    await screen.findByLabelText<HTMLTextAreaElement>("编辑消息");
    const info = renderedFiles.container.querySelector(".u-edit-info");
    expect(info?.textContent).toBe("将还原 1 个文件：a.txt；命令 2 次的改动不还原");
    renderedFiles.unmount();

    // 后续有 2 轮助手回复时照常显示「将撤回 2 轮回复」
    const multiView = createSessionView();
    multiView.entries = [
      userWithImages("第一问", [], 1),
      {
        kind: "assistant",
        key: "a-2",
        seq: 2,
        turnId: "t-1",
        messageId: "m-1",
        text: "答 1",
        reasoning: "",
        time: "2026-11-24T00:00:00.000Z",
        toolCalls: [],
        model: { provider: "fake", model: "fake-1" },
        usage: { inputTokens: 0, outputTokens: 0 },
        finishReason: "stop",
      },
      userWithImages("第二问", [], 3),
      {
        kind: "assistant",
        key: "a-4",
        seq: 4,
        turnId: "t-3",
        messageId: "m-2",
        text: "答 2",
        reasoning: "",
        time: "2026-11-24T00:00:01.000Z",
        toolCalls: [],
        model: { provider: "fake", model: "fake-1" },
        usage: { inputTokens: 0, outputTokens: 0 },
        finishReason: "stop",
      },
    ];
    const renderedMulti = mount(multiView);
    Object.assign(renderedMulti.methods, {
      rewindTargets: vi.fn<RpcSession["rewindTargets"]>().mockResolvedValue([]),
    });
    const firstEditButton = screen.getAllByRole("button", { name: "编辑并重发" })[0];
    if (firstEditButton === undefined) throw new Error("缺少编辑并重发按钮");
    fireEvent.click(firstEditButton);
    await screen.findByLabelText<HTMLTextAreaElement>("编辑消息");
    expect(renderedMulti.container.querySelector(".u-edit-info")?.textContent).toBe(
      "将撤回 2 轮回复",
    );
  });

  it("编辑文本框至少 4 行并随 scrollHeight 自动长高，超过 12 行后内部滚动", async () => {
    const view = createSessionView();
    view.entries = [userWithImages("短消息", [])];
    const rendered = mount(view);
    Object.assign(rendered.methods, {
      rewindTargets: vi.fn<RpcSession["rewindTargets"]>().mockResolvedValue([]),
    });

    fireEvent.click(screen.getByRole("button", { name: "编辑并重发" }));
    const box = await screen.findByLabelText<HTMLTextAreaElement>("编辑消息");
    expect(box.rows).toBe(4);
    // jsdom fallback lineHeight=21：最小 4 行 = 84px，最大 12 行 = 252px
    expect(parseInt(box.style.height, 10)).toBeGreaterThanOrEqual(84);
    expect(box.style.overflowY).toBe("hidden");

    // 模拟自动换行长段落：scrollHeight 160px（4–12 行之间）
    let currentScrollHeight = 160;
    Object.defineProperty(box, "scrollHeight", {
      configurable: true,
      get: () => currentScrollHeight,
    });
    fireEvent.change(box, { target: { value: "很长一段会自动换行但没有换行符的文字".repeat(12) } });
    expect(box.style.height).toBe("160px");
    expect(box.style.overflowY).toBe("hidden");

    // 超过 12 行（scrollHeight 420px）：封顶并开启内部滚动
    currentScrollHeight = 420;
    fireEvent.change(box, { target: { value: "超长内容".repeat(120) } });
    expect(box.style.height).toBe("252px");
    expect(box.style.overflowY).toBe("auto");
  });
});

describe("Code Mode：运行代码行与嵌套工具行（ADR-0137 §7）", () => {
  const CODE = [
    'const g = await tools.grep({ pattern: "hello" });',
    'const files = g.content.split("\\n");',
    "for (const f of files) {",
    "  console.log(f);",
    "}",
    'const e = await tools.edit({ path: "a.txt", old: "hello", new: "bye" });',
    "const summary = {",
    "  grep: g.status,",
    "  edit: e.status,",
    "};",
    "console.log(JSON.stringify(summary));",
    "return summary;",
  ].join("\n");
  const ev = (seq: number, type: string, payload: Record<string, unknown>): RuntimeEvent =>
    ({
      type,
      seq,
      time: "2026-12-01T00:00:00.000Z",
      sessionId: "s",
      turnId: "turn-1",
      payload,
    }) as unknown as RuntimeEvent;
  const allow = { action: "allow", source: "rule" };

  function codeModeView(): SessionView {
    const view = createSessionView();
    for (const event of [
      ev(1, "turn.started", { turnIndex: 1 }),
      ev(2, "message.user", { messageId: "u1", content: [{ type: "text", text: "改 hello" }] }),
      ev(3, "message.assistant", {
        messageId: "a1",
        model: { provider: "test", model: "m" },
        content: [],
        toolCalls: [{ callId: "x1", name: "execute", input: { code: CODE } }],
        finishReason: "tool_calls",
      }),
      ev(4, "tool.started", {
        callId: "x1",
        name: "execute",
        input: { code: CODE },
        subjects: [],
        permission: allow,
      }),
      ev(5, "tool.started", {
        callId: "x1-n1",
        parentCallId: "x1",
        name: "grep",
        input: { pattern: "hello" },
        subjects: [{ kind: "read", target: "Z:/project" }],
        permission: allow,
      }),
      ev(6, "tool.completed", {
        callId: "x1-n1",
        parentCallId: "x1",
        name: "grep",
        status: "ok",
        modelContent: "a.txt",
      }),
      ev(7, "permission.requested", {
        requestId: "p1",
        callId: "x1-n2",
        parentCallId: "x1",
        name: "edit",
        subjects: [{ kind: "edit", target: "Z:/project/a.txt" }],
        reason: "需要写入文件",
        options: ["allow_once", "deny"],
      }),
    ])
      reduceSessionView(view, event);
    return view;
  }

  it("execute 显示为「运行代码」行，嵌套调用作为普通工具行缩进在其下，嵌套 edit 的确认卡片照常出现", () => {
    const view = codeModeView();
    const { container } = mount(view);
    const rows = Array.from(container.querySelectorAll<HTMLElement>("article.tool"));
    expect(
      rows.map((row) => [row.getAttribute("aria-label"), row.classList.contains("nested")]),
    ).toEqual([
      ["工具 execute", false],
      ["工具 grep", true],
      ["工具 edit", true],
    ]);
    const run = screen.getByRole("article", { name: "工具 execute" });
    expect(run.querySelector(".tool-name")?.textContent).toBe("运行代码");
    expect(run.querySelector(".tool-arg.mono")?.textContent).toBe(
      'const g = await tools.grep({ pattern: "hello" });',
    );
    // 确认卡片照常出现，按 edit 自身的权限主体
    expect(screen.getByRole("button", { name: "允许一次" })).toBeTruthy();
    expect(container.textContent).toContain("a.txt");
  });

  it("展开运行代码行：代码等宽显示，超过 10 行折叠；结算后各行不重复", () => {
    const view = codeModeView();
    const rendered = mount(view);
    const run = screen.getByRole("article", { name: "工具 execute" });
    const summary = run.querySelector("summary");
    if (summary === null) throw new Error("缺少行头");
    fireEvent.click(summary);
    const code = run.querySelector<HTMLElement>(".tool-code-run .subject-detail.mono pre");
    expect(code?.textContent).toBe(CODE.split("\n").slice(0, 10).join("\n"));
    const more = within(run).getByRole("button", { name: "展开其余 2 行" });
    fireEvent.click(more);
    expect(code?.textContent).toBe(CODE);

    for (const event of [
      ev(8, "permission.resolved", {
        requestId: "p1",
        callId: "x1-n2",
        action: "allow",
        source: "user",
      }),
      ev(9, "tool.started", {
        callId: "x1-n2",
        parentCallId: "x1",
        name: "edit",
        input: { path: "a.txt", old: "hello", new: "bye" },
        subjects: [{ kind: "edit", target: "Z:/project/a.txt" }],
        permission: { action: "allow", source: "user" },
      }),
      ev(10, "tool.completed", {
        callId: "x1-n2",
        parentCallId: "x1",
        name: "edit",
        status: "ok",
        modelContent: "已修改 a.txt",
      }),
      ev(11, "tool.completed", {
        callId: "x1",
        name: "execute",
        status: "ok",
        modelContent: '{"grep":"ok","edit":"ok"}',
      }),
    ])
      reduceSessionView(view, event);
    view.revision += 1;
    rendered.rerender(<Conversation view={view} {...conversationProps(rendered)} />);
    expect(
      Array.from(rendered.container.querySelectorAll("article.tool"), (row) =>
        row.getAttribute("aria-label"),
      ),
    ).toEqual(["工具 execute", "工具 grep", "工具 edit"]);
    expect(screen.queryByRole("button", { name: "允许一次" })).toBeNull();
  });
});
