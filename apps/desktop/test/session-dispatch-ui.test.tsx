// @vitest-environment jsdom
/**
 * ADR-0136 §6、§7 一期界面：派发回报行、手机端兼容显示、session 主体确认卡片、工具标签。
 * 期望值取自 ADR：回报行 = 状态点 + 目标标题 + 正文首行，点击跳目标，不显示 <session-report> 原文；
 * 手机端一期按普通用户消息显示；session 主体 detail 多行纯文本、可折叠展开；
 * 卡片只列权限层下发的选项（elevated 只有一次性选项）。
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSessionView,
  replaySessionView,
  type DurableEvent,
  type PendingPermission,
  type SessionReportDelivery,
  type SessionView,
  type ToolEntry,
} from "@nocturne/core/protocol";
import type { RpcSession } from "@nocturne/rpc/client";

import { Conversation } from "../src/Conversation";
import { createAttachmentImageSource } from "../src/attachment-images";
import { operationForSubjectKind } from "../src/notify";
import { parseSessionReport, sessionReportDotTone } from "../src/session-report-ui";
import { toolMeta } from "../src/tool-meta";
import { isSearchableUserEntry } from "../src/conversation-find";
import { isTurnStartEntry } from "../src/turn-rail";

afterEach(cleanup);

function reportText(attrs: Record<string, string>, body: string): string {
  const head = Object.entries(attrs)
    .map(([k, v]) => ` ${k}="${v}"`)
    .join("");
  return `<session-report${head}>\n${body}\n</session-report>`;
}

function reportView(text: string, report: SessionReportDelivery): SessionView {
  const events: DurableEvent[] = [
    {
      seq: 1,
      sessionId: "from",
      time: "2026-12-01T00:00:00.000Z",
      type: "session.created",
      payload: {
        cwd: "Z:/repo",
        workspaceRoot: "Z:/repo",
        model: { provider: "anthropic", model: "claude-opus-5.5" },
        permissionPreset: "default",
        formatVersion: 1,
        nocturneVersion: "test",
      },
    },
    {
      seq: 2,
      sessionId: "from",
      time: "2026-12-01T00:00:01.000Z",
      type: "session.dispatched",
      payload: {
        dispatchId: report.dispatchId,
        targetSessionId: report.targetSessionId,
        action: "start",
      },
    },
    {
      seq: 3,
      sessionId: "from",
      time: "2026-12-01T00:01:00.000Z",
      type: "message.user",
      payload: { messageId: "m1", content: [{ type: "text", text }], sessionReport: report },
    },
  ];
  return replaySessionView(events);
}

function fakeSession(extra: Record<string, unknown> = {}): RpcSession {
  return {
    id: "from",
    readAttachment: vi.fn(),
    resolveFiles: vi.fn(async () => []),
    respondPermission: vi.fn(async () => undefined),
    ...extra,
  } as unknown as RpcSession;
}

function mount(
  view: SessionView,
  onOpenSession?: (id: string) => void,
  session = fakeSession(),
  sessionTitles?: ReadonlyMap<string, string>,
) {
  return render(
    <Conversation
      session={session}
      view={view}
      openUrl={vi.fn()}
      cwd="Z:/repo"
      subscribeEvents={() => () => undefined}
      images={createAttachmentImageSource()}
      busy={false}
      {...(onOpenSession !== undefined ? { onOpenSession } : {})}
      {...(sessionTitles !== undefined ? { sessionTitles } : {})}
    />,
  );
}

const titles = new Map([["target-1", "实现表单校验"]]);

function sessionToolEntry(
  name: string,
  input: Record<string, unknown>,
  subjects: ToolEntry["subjects"],
): ToolEntry {
  return {
    kind: "tool",
    key: `tool-${name}`,
    seq: 3,
    turnId: "turn-1",
    callId: `call-${name}`,
    name,
    status: "ok",
    input,
    subjects,
    permission: undefined,
    resolution: undefined,
    liveOutput: "",
    result: {
      status: "ok",
      modelContent: "",
      output: {},
      error: undefined,
      truncated: false,
      spillPath: undefined,
      durationMs: 5,
    },
  };
}

const finalText = reportText(
  { session: "target-1", title: "实现表单校验", status: "idle", outcome: "done" },
  "已提交 3f2a91c，测试 42 项通过\n\n细节第二行",
);
const finalReport: SessionReportDelivery = {
  dispatchId: "d1",
  targetSessionId: "target-1",
  kind: "final",
  status: "idle",
  turnOutcome: "done",
};

describe("派发回报行（桌面端）", () => {
  it("最终回报渲染成单行：成功状态点、加粗目标标题、正文首行；不显示原文，点击跳到目标会话", () => {
    const onOpenSession = vi.fn();
    const { container } = mount(reportView(finalText, finalReport), onOpenSession);
    expect(container.querySelector(".msg.user")).toBeNull();
    const row = container.querySelector<HTMLButtonElement>(".session-report-row");
    if (row === null) throw new Error("未找到回报行");
    expect(row.querySelector(".suite-report-title")?.textContent).toBe("实现表单校验");
    expect(row.querySelector(".suite-report-line")?.textContent).toBe(
      "已提交 3f2a91c，测试 42 项通过",
    );
    expect(row.querySelector(".suite-dot.ok")).not.toBeNull();
    expect(row.textContent).not.toContain("<session-report");
    expect(row.textContent).not.toContain("细节第二行");
    expect(container.textContent).not.toContain("session-report");
    fireEvent.click(row);
    expect(onOpenSession).toHaveBeenCalledWith("target-1");
  });

  it("中途回报（停在权限确认）用等待色，确认卡片不搬进发起方", () => {
    const text = reportText(
      { session: "target-1", title: "实现表单校验", status: "waiting_for_permission" },
      "命令 pnpm test\n工具：shell\nrequestId: perm-7",
    );
    const view = reportView(text, {
      dispatchId: "d1",
      targetSessionId: "target-1",
      kind: "permission",
      status: "waiting_for_permission",
    });
    expect(view.dispatches).toHaveLength(1);
    const { container } = mount(view, vi.fn());
    const row = container.querySelector(".session-report-row");
    expect(row?.querySelector(".suite-dot.ask")).not.toBeNull();
    expect(row?.querySelector(".suite-report-line")?.textContent).toBe("命令 pnpm test");
    expect(row?.textContent).not.toContain("requestId");
    expect(screen.queryByRole("region", { name: "权限确认" })).toBeNull();
  });

  it("没有 title 属性时退回目标会话 id", () => {
    const text = reportText({ session: "target-9" }, "完成");
    const { container } = mount(
      reportView(text, { ...finalReport, targetSessionId: "target-9" }),
      vi.fn(),
    );
    expect(container.querySelector(".suite-report-title")?.textContent).toBe("target-9");
  });

  it("回报不参与会话内搜索，也不算新一轮的用户起点", () => {
    const view = reportView(finalText, finalReport);
    const entry = view.entries.find((e) => e.kind === "user");
    if (entry?.kind !== "user") throw new Error("缺少用户条目");
    expect(isSearchableUserEntry(entry)).toBe(false);
    expect(isTurnStartEntry(entry)).toBe(false);
  });
});

describe("手机端与只读端一期兼容", () => {
  it("没有跳转回调时按普通用户消息显示原文，不报错", () => {
    const { container } = mount(reportView(finalText, finalReport));
    expect(container.querySelector(".session-report-row")).toBeNull();
    expect(container.textContent).toContain("已提交 3f2a91c，测试 42 项通过");
  });
});

describe("回报解析与状态点", () => {
  it("解析属性与首个非空行，反转义属性值", () => {
    expect(
      parseSessionReport(
        '<session-report session="s" title="A &amp; &quot;B&quot;" status="error" outcome="error">\n\n  出错了\n更多\n</session-report>',
      ),
    ).toEqual({
      sessionId: "s",
      title: 'A & "B"',
      status: "error",
      outcome: "error",
      line: "出错了",
    });
    expect(parseSessionReport("普通消息")).toBeUndefined();
  });

  it.each([
    [{ kind: "permission", status: "waiting_for_permission" }, "ask"],
    [{ kind: "question", status: "waiting_for_answer" }, "ask"],
    [{ kind: "final", status: "idle", turnOutcome: "done" }, "ok"],
    [{ kind: "final", status: "error", turnOutcome: "error" }, "err"],
    [{ kind: "final", status: "error" }, "err"],
    [{ kind: "final", status: "idle", turnOutcome: "aborted" }, "pause"],
    [{ kind: "final", status: "paused" }, "pause"],
  ] as const)("%o → %s", (report, tone) => {
    expect(sessionReportDotTone(report)).toBe(tone);
  });
});

describe("session 主体确认卡片", () => {
  const message = Array.from({ length: 14 }, (_, i) => `第 ${i + 1} 行要求`).join("\n");
  const detail = [
    "目标：实现表单校验",
    "工作区：Z:/repo",
    "权限：auto-edit",
    "消息：",
    message,
  ].join("\n");

  function sessionPermission(
    options: PendingPermission["options"],
    elevated = false,
  ): PendingPermission {
    return {
      requestId: "permission-s",
      callId: "call-s",
      toolName: "session_send",
      subjects: [
        { kind: "session", target: "send:target-1", detail, ...(elevated ? { elevated } : {}) },
      ],
      reason: "需要确认",
      options,
    };
  }

  it("沿用现有卡片：顶行显示目标会话标题，detail 多行纯文本，消息全文默认折叠、可展开收起", () => {
    const view = createSessionView();
    view.pendingPermission = sessionPermission([
      "allow_once",
      "allow_session",
      "deny",
      "deny_stop",
    ]);
    mount(view, undefined, fakeSession(), titles);
    const card = screen.getByRole("region", { name: "权限确认" });
    expect(card.querySelector(".ask-op")?.textContent).toBe("会话");
    expect(card.querySelector(".ask-target")?.textContent).toBe("实现表单校验");
    expect(card.textContent).not.toContain("send:");
    const pre = () => card.querySelector(".subject-detail pre")?.textContent ?? "";
    expect(pre()).toContain("目标：实现表单校验\n工作区：Z:/repo");
    expect(pre()).not.toContain("第 14 行要求");
    fireEvent.click(within(card).getByRole("button", { name: /展开其余/ }));
    expect(pre()).toContain("第 14 行要求");
    fireEvent.click(within(card).getByRole("button", { name: "收起" }));
    expect(pre()).not.toContain("第 14 行要求");
    expect(within(card).getByRole("button", { name: "本会话允许" })).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "本项目允许" })).toBeNull();
  });

  it("elevated：只显示权限层下发的一次性选项，不出现本会话允许，回复不带 remember", () => {
    const respondPermission = vi.fn(async () => undefined);
    const view = createSessionView();
    view.pendingPermission = sessionPermission(["allow_once", "deny", "deny_stop"], true);
    mount(view, undefined, fakeSession({ respondPermission }));
    const card = screen.getByRole("region", { name: "权限确认" });
    const labels = within(card)
      .getAllByRole("button")
      .map((b) => b.textContent?.trim())
      .filter((t) => t === "允许一次" || t === "本会话允许" || t === "拒绝" || t === "拒绝并停止");
    expect(labels).toEqual(["允许一次", "拒绝", "拒绝并停止"]);
    fireEvent.click(within(card).getByRole("button", { name: "允许一次" }));
    expect(respondPermission).toHaveBeenCalledWith("permission-s", { decision: "allow" });
  });
});

describe("会话工具行展开：只为新建会话与发送显示消息全文，确认说明不进工具行", () => {
  const cardDetail = "目标会话\n工作区：Z:/repo\n权限预设：auto-edit";

  function sessionTool(
    name: string,
    input: Record<string, unknown>,
    modelContent: string,
    detail = cardDetail,
  ): ToolEntry {
    return {
      kind: "tool",
      key: `tool-${name}`,
      seq: 3,
      turnId: "turn-1",
      callId: `call-${name}`,
      name,
      status: "ok",
      input,
      subjects: [{ kind: "session", target: `x:target-1`, detail }],
      permission: undefined,
      resolution: undefined,
      liveOutput: "",
      result: {
        status: "ok",
        modelContent,
        output: {},
        error: undefined,
        truncated: false,
        spillPath: undefined,
        durationMs: 5,
      },
    };
  }

  function expand(entry: ToolEntry) {
    const view = createSessionView();
    view.entries = [entry];
    const { container } = mount(view);
    fireEvent.click(screen.getByLabelText("工具详细信息"));
    const body = container.querySelector(".tool-body");
    if (body === null) throw new Error("工具行未展开");
    return body;
  }

  it("session_send：同一块先给入参 prompt 全文，再给结果；没有标题、工作区、权限预设", () => {
    const prompt = '继续实现\n\n第二段 "原样"';
    const body = expand(
      sessionTool(
        "session_send",
        { sessionId: "target-1", prompt },
        '{"dispatchId":"d-1","status":"queued"}',
        `${cardDetail}\n\n${prompt}`,
      ),
    );
    const block = body.querySelector(".tool-payload.tool-code-run");
    expect(block?.querySelector(".subject-detail:not(.mono) pre")?.textContent).toBe(prompt);
    expect(block?.querySelector(".conversation-tool-output")?.textContent).toBe(
      '{"dispatchId":"d-1","status":"queued"}',
    );
    expect(body.querySelectorAll(".subject-detail")).toHaveLength(1);
    expect(body.textContent).not.toContain("工作区：");
    expect(body.textContent).not.toContain("权限预设：");
    expect(body.textContent).not.toContain("目标会话");
  });

  it("session_start：消息全文取自入参 prompt，不是确认说明", () => {
    const prompt = "新任务第一行\n第二行";
    const body = expand(
      sessionTool(
        "session_start",
        { cwd: "Z:/repo", prompt, title: "新任务" },
        '{"sessionId":"s-2"}',
        `新任务\n工作区：Z:/repo\n权限预设：default\n\n${prompt}`,
      ),
    );
    expect(body.querySelector(".tool-code-run .subject-detail pre")?.textContent).toBe(prompt);
    expect(body.querySelectorAll(".subject-detail")).toHaveLength(1);
    expect(body.textContent).not.toContain("工作区：");
  });

  it("session_read：结果原文照常显示，下方没有确认说明", () => {
    const text = '{\n  "sessionId": "target-1",\n  "turns": []\n}';
    const body = expand(sessionTool("session_read", { sessionId: "target-1" }, text));
    expect(body.querySelector("pre.conversation-tool-output")?.textContent).toBe(text);
    expect(body.querySelector(".subject-detail")).toBeNull();
    expect(body.querySelector(".tool-code-run")).toBeNull();
    expect(body.textContent).not.toContain("工作区：");
  });

  it.each([
    ["session_interrupt", { sessionId: "target-1" }],
    ["session_answer", { sessionId: "target-1", requestId: "q", answers: [] }],
    [
      "session_respond_permission",
      { sessionId: "target-1", requestId: "p", reply: { decision: "allow" } },
    ],
  ])("%s：不显示消息块与确认说明", (name, input) => {
    const body = expand(sessionTool(name, input, '{"status":"ok"}'));
    expect(body.querySelector(".subject-detail")).toBeNull();
    expect(body.querySelector(".tool-code-run")).toBeNull();
    expect(body.textContent).not.toContain("权限预设：");
  });
});

describe("会话工具行显示目标会话，不露出权限主体 target", () => {
  const prefixes = /\b(start|read|send|interrupt|answer|approve):/;

  function rowArg(entry: ToolEntry, sessionTitles = titles): string {
    const view = createSessionView();
    view.entries = [entry];
    const { container } = mount(view, undefined, fakeSession(), sessionTitles);
    const line = container.querySelector(".tool-line");
    if (line === null) throw new Error("未找到工具行");
    expect(line.textContent ?? "").not.toMatch(prefixes);
    const text = line.querySelector(".tool-arg")?.textContent ?? "";
    cleanup();
    return text;
  }

  it.each([
    ["session_read", "read", {}],
    ["session_send", "send", { prompt: "继续" }],
    ["session_interrupt", "interrupt", {}],
    ["session_answer", "answer", { requestId: "q-1", answer: "是" }],
    ["session_respond_permission", "approve", { requestId: "perm-1", reply: { decision: "deny" } }],
  ] as const)("%s 显示目标会话标题", (name, action, extra) => {
    const entry = sessionToolEntry(name, { sessionId: "target-1", ...extra }, [
      { kind: "session", target: `${action}:target-1` },
    ]);
    expect(rowArg(entry)).toBe("实现表单校验");
  });

  it("侧栏列表里查不到标题时退回会话 id", () => {
    const entry = sessionToolEntry("session_send", { sessionId: "target-9", prompt: "继续" }, [
      { kind: "session", target: "send:target-9" },
    ]);
    expect(rowArg(entry, new Map())).toBe("target-9");
  });

  it("session_start 显示任务正文的首个非空行", () => {
    const entry = sessionToolEntry(
      "session_start",
      { cwd: "Z:/repo/web", prompt: "\n  为登录表单加上校验\n第二行细节" },
      [{ kind: "session", target: "start:Z:/repo/web" }],
    );
    expect(rowArg(entry)).toBe("为登录表单加上校验");
  });

  // 视图层在 tool.started 才写入 input；等待确认（及其后被中断）的行只有权限主体
  function awaitingEntry(name: string, subject: ToolEntry["subjects"][number]): ToolEntry {
    return {
      ...sessionToolEntry(name, {}, [subject]),
      status: "awaiting_permission",
      input: undefined,
      result: undefined,
    };
  }

  it("等待确认、尚无入参的 session_send 行显示目标会话标题", () => {
    const entry = awaitingEntry("session_send", {
      kind: "session",
      target: "send:target-1",
      detail: "实现表单校验\n工作区：Z:/repo/web\n权限预设：bypass\n\n继续收尾",
      elevated: true,
    });
    expect(rowArg(entry)).toBe("实现表单校验");
  });

  it("等待确认、尚无入参的 session_start 行显示任务首行", () => {
    const entry = awaitingEntry("session_start", {
      kind: "session",
      target: "start:Z:/repo/web",
      detail: "新会话\n工作区：Z:/repo/web\n权限预设：default\n\n为登录表单加上校验\n第二行",
    });
    expect(rowArg(entry)).toBe("为登录表单加上校验");
  });

  it.each(["session_list", "model_list"])("%s 不显示 target", (name) => {
    expect(rowArg(sessionToolEntry(name, {}, []))).toBe("");
  });

  it("session_start 的确认卡片顶行显示任务首行", () => {
    const view = createSessionView();
    view.pendingPermission = {
      requestId: "permission-start",
      callId: "call-start",
      toolName: "session_start",
      subjects: [
        {
          kind: "session",
          target: "start:Z:/repo/web",
          detail: "新会话\n工作区：Z:/repo/web\n权限预设：default\n\n为登录表单加上校验\n第二行",
        },
      ],
      reason: "需要确认",
      options: ["allow_once", "deny", "deny_stop"],
    };
    mount(view, undefined, fakeSession(), titles);
    const card = screen.getByRole("region", { name: "权限确认" });
    expect(card.querySelector(".ask-target")?.textContent).toBe("为登录表单加上校验");
    expect(card.textContent).not.toMatch(prefixes);
  });

  function cardFor(subject: ToolEntry["subjects"][number], toolName: string): HTMLElement {
    const view = createSessionView();
    view.pendingPermission = {
      requestId: `permission-${toolName}`,
      callId: `call-${toolName}`,
      toolName,
      subjects: [subject],
      reason: "需要确认",
      options: ["allow_once", "deny", "deny_stop"],
    };
    mount(view, undefined, fakeSession(), titles);
    return screen.getByRole("region", { name: "权限确认" });
  }

  it("send 卡片里目标会话标题只出现一次，detail 从工作区开始", () => {
    const card = cardFor(
      {
        kind: "session",
        target: "send:target-1",
        detail: "实现表单校验\n工作区：Z:/repo/web\n权限预设：bypass\n\n继续收尾\n跑全量测试",
        elevated: true,
      },
      "session_send",
    );
    expect(card.querySelector(".ask-target")?.textContent).toBe("实现表单校验");
    expect(card.textContent?.split("实现表单校验").length).toBe(2);
    expect(card.querySelector(".subject-detail pre")?.textContent).toBe(
      "工作区：Z:/repo/web\n权限预设：bypass\n\n继续收尾\n跑全量测试",
    );
  });

  it("start 卡片保持原样：detail 首行与任务正文都照旧显示", () => {
    const detail =
      "为登录表单加上校验\n工作区：Z:/repo/web\n权限预设：default\n\n为登录表单加上校验\n第二行";
    const card = cardFor({ kind: "session", target: "start:Z:/repo/web", detail }, "session_start");
    expect(card.querySelector(".ask-target")?.textContent).toBe("为登录表单加上校验");
    expect(card.querySelector(".subject-detail pre")?.textContent).toBe(detail);
  });
});

describe("工具标签与主体名称", () => {
  it("八个会话工具都有中文标签", () => {
    expect(
      [
        "session_list",
        "session_read",
        "model_list",
        "session_start",
        "session_send",
        "session_interrupt",
        "session_answer",
        "session_respond_permission",
      ].map((name) => toolMeta(name).label),
    ).toEqual(["列出会话", "读取会话", "列出模型", "新建会话", "发送", "中断", "回答", "回复确认"]);
  });

  it("session 主体的操作名", () => {
    expect(operationForSubjectKind("session")).toBe("会话");
  });
});
