// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSessionView,
  formatEnsemblePostForModel,
  reduceSessionView,
  replaySessionView,
  type DurableEvent,
  type DurablePayload,
  type DurableType,
  type EphemeralEvent,
  type EphemeralPayload,
  type EphemeralType,
  type EnsembleMemberView,
  type EnsemblePostView,
  type EnsembleView,
  type ToolEntry,
} from "@nocturne/core/protocol";
import type { RpcSession } from "@nocturne/rpc/client";

import { Conversation, Markdown } from "../src/Conversation";
import { createAttachmentImageSource } from "../src/attachment-images";

afterEach(cleanup);

function fakeSession(id = "s-main"): RpcSession {
  return {
    id,
    readAttachment: vi.fn(),
    resolveFiles: vi.fn(async () => []),
    respondPermission: vi.fn(async () => undefined),
    respondSubagentPermission: vi.fn(async () => undefined),
  } as unknown as RpcSession;
}

function makeToolEntry(seq: number, name: string, input: unknown): ToolEntry {
  return {
    kind: "tool",
    key: `t:${seq}`,
    turnId: "turn-1",
    seq,
    callId: `c-${seq}`,
    name,
    status: "ok",
    input,
    subjects: [],
    permission: undefined,
    resolution: undefined,
    liveOutput: "",
    result: {
      status: "ok",
      durationMs: 5,
      output: {},
      error: undefined,
      truncated: false,
      spillPath: undefined,
      modelContent: "ok",
    },
  };
}

function makeMember(name: string, overrides: Partial<EnsembleMemberView> = {}): EnsembleMemberView {
  return {
    name,
    childSessionId: `child-${name}`,
    charter: { owns: `${name}.ts`, handsOff: "none", doneWhen: "ok" },
    model: { provider: "anthropic", model: "claude-opus-5.5" },
    preset: "general",
    isolated: false,
    status: "waiting",
    pendingPermissions: [],
    ...overrides,
  };
}

function makePost(number: number, overrides: Partial<EnsemblePostView> = {}): EnsemblePostView {
  return {
    seq: number,
    time: "2026-11-12T13:31:00.000Z",
    number,
    from: "maestro",
    fromKind: "maestro",
    text: "测试",
    mentions: [],
    recipients: [],
    ...overrides,
  };
}

describe("Ensemble 对话内渲染", () => {
  it("七种 Ensemble 工具行使用规定标签与单行参数", () => {
    const view = createSessionView();
    view.entries = [
      makeToolEntry(1, "ensemble_init", { title: "API 输入校验" }),
      makeToolEntry(2, "ensemble_add_member", { name: "users", preset: "general" }),
      makeToolEntry(3, "ensemble_post", { text: "请 @users 先建校验模块\n补充说明" }),
      makeToolEntry(4, "ensemble_change_model", { name: "verifier", model: "openai/gpt-6.1-sol" }),
      makeToolEntry(5, "ensemble_remove_member", { name: "schema" }),
      makeToolEntry(6, "ensemble_checkout", { member: "users" }),
      makeToolEntry(7, "ensemble_end", { summary: "全部并回\n次行" }),
    ];

    const { container } = render(
      <Conversation
        session={fakeSession()}
        view={view}
        openUrl={vi.fn()}
        cwd="/repo"
        subscribeEvents={() => () => undefined}
        images={createAttachmentImageSource()}
        busy={false}
      />,
    );

    const names = Array.from(container.querySelectorAll(".tool-name")).map((el) => el.textContent);
    expect(names).toEqual(["合奏", "添加", "发帖", "换模型", "移除", "检出", "结束"]);

    const args = Array.from(container.querySelectorAll(".tool-arg")).map((el) =>
      el.textContent?.trim(),
    );
    expect(args).toEqual([
      "API 输入校验",
      "@users",
      "请 @users 先建校验模块",
      "@verifier gpt-6.1-sol",
      "@schema",
      "@users",
      "全部并回",
    ]);
  });

  it("帖子送达渲染为 .post-in，解包 <ensemble-post>，不显示编辑/重发/分叉或插话标记", () => {
    const view = createSessionView();
    view.entries = [
      {
        kind: "user",
        key: "u:10",
        seq: 10,
        turnId: "turn-2",
        content: [
          {
            type: "text",
            text: formatEnsemblePostForModel({
              number: 14,
              from: "verifier",
              text: "三处测试全部通过，`pnpm test` 112 项通过。",
              checkedOut: { member: "orders", commit: "abcdef1234567890" },
            }),
          },
        ],
        steer: true,
        ensemble: { postNumber: 14, from: "verifier", fromKind: "member" },
      },
    ];

    const { container, rerender } = render(
      <Conversation
        session={fakeSession()}
        view={view}
        openUrl={vi.fn()}
        cwd="/repo"
        subscribeEvents={() => () => undefined}
        images={createAttachmentImageSource()}
        busy={false}
        onResubmit={vi.fn()}
        onFork={vi.fn()}
      />,
    );

    expect(container.querySelector(".u")).toBeNull();
    const postIn = container.querySelector(".post-in");
    expect(postIn).not.toBeNull();
    expect(postIn?.querySelector(".post-in-head")?.textContent).toBe("@verifier → 指挥 · #14");
    expect(postIn?.textContent).toContain("三处测试全部通过");
    expect(postIn?.textContent).not.toContain("<ensemble-post");
    expect(postIn?.textContent).not.toContain("[Worktree]");
    expect(container.querySelector("[aria-label='编辑重发']")).toBeNull();
    expect(container.querySelector("[aria-label='分叉会话']")).toBeNull();

    rerender(
      <Conversation
        session={fakeSession("child-orders")}
        view={view}
        openUrl={vi.fn()}
        cwd="/repo"
        subscribeEvents={() => () => undefined}
        images={createAttachmentImageSource()}
        busy={false}
        ensembleRecipientLabel="@orders"
      />,
    );
    expect(container.querySelector(".post-in-head")?.textContent).toBe("@verifier → @orders · #14");
  });

  it("对话区不再渲染入口行，workMode.name=ensemble 显示合奏图标标签，结束行仍按 endedSeq 定位并可展开未合并分支", () => {
    const view = createSessionView();
    view.entries = [
      {
        kind: "user",
        key: "u:1",
        seq: 1,
        turnId: "turn-1",
        content: [{ type: "text", text: "加校验" }],
        workMode: { name: "ensemble", body: "Ensemble mode" },
      },
      {
        kind: "assistant",
        key: "a:5",
        turnId: "turn-1",
        messageId: "m-5",
        seq: 5,
        time: "2026-11-12T13:31:00.000Z",
        text: "已分配给各成员。",
        reasoning: "",
        toolCalls: [],
        model: { provider: "anthropic", model: "claude-opus-5.5" },
        usage: undefined,
        finishReason: "stop",
      },
      {
        kind: "user",
        key: "u:10",
        seq: 10,
        turnId: "turn-2",
        content: [
          { type: "text", text: '<ensemble-post n="2" from="users">\n好了\n</ensemble-post>' },
        ],
        ensemble: { postNumber: 2, from: "users", fromKind: "member" },
      },
    ];
    const ensemble: EnsembleView = {
      createdSeq: 3,
      title: "API 输入校验",
      status: "active",
      maestro: {
        model: { provider: "anthropic", model: "claude-opus-5.5" },
        status: "waiting",
        awaitingPermission: false,
      },
      members: [
        makeMember("users"),
        makeMember("orders"),
        makeMember("schema", { status: "removed" }),
      ],
      awaitingPermissionMembers: [],
      posts: [makePost(1), makePost(2)],
    };
    view.ensemble = ensemble;

    const { container, rerender } = render(
      <Conversation
        session={fakeSession()}
        view={view}
        openUrl={vi.fn()}
        cwd="/repo"
        subscribeEvents={() => () => undefined}
        images={createAttachmentImageSource()}
        busy={false}
      />,
    );

    expect(container.querySelector(".ensemblerow")).toBeNull();
    expect(container.querySelector(".ensemblerow-count")).toBeNull();
    const modeLabel = screen.getByRole("button", { name: "合奏" });
    expect(modeLabel.querySelector("svg")).toBeTruthy();
    expect(modeLabel.getAttribute("aria-expanded")).toBe("false");

    // 结束后仍不出现入口行，结束行出现在 endedSeq 位置并展开 unmerged
    view.ensemble = {
      ...ensemble,
      status: "ended",
      endedSeq: 12,
      endedReason: "user",
      unmerged: [
        {
          name: "orders",
          childSessionId: "child-orders",
          branch: "nocturne/ensemble-orders",
          base: "abc",
          head: "def",
          worktree: "/tmp/wt",
          files: [],
        },
      ],
    };
    rerender(
      <Conversation
        session={fakeSession()}
        view={{ ...view }}
        openUrl={vi.fn()}
        cwd="/repo"
        subscribeEvents={() => () => undefined}
        images={createAttachmentImageSource()}
        busy={false}
      />,
    );
    expect(container.querySelector(".ensemblerow")).toBeNull();
    const endedRow = container.querySelector(".ensemble-ended-row");
    expect(endedRow).not.toBeNull();
    expect(endedRow?.querySelector(".tool-name")?.textContent).toBe("结束");
    expect(endedRow?.querySelector(".tool-arg")?.textContent).toBe("API 输入校验");

    const toolLine = endedRow?.querySelector(".tool-line");
    if (!toolLine) throw new Error("missing tool-line");
    fireEvent.click(toolLine);
    expect(screen.getByText("@orders")).not.toBeNull();
    expect(screen.getByText("nocturne/ensemble-orders")).not.toBeNull();
  });

  it("Markdown 传入 mentions 时只强调出现在 mentions 里的文本节点，不碰代码块", () => {
    const { container } = render(
      <Markdown
        text="请 @users 配合 `@users` 检查，@other 不高亮，回帖找 @maestro。"
        openUrl={vi.fn()}
        mentions={["users", "maestro"]}
      />,
    );
    const highlighted = Array.from(container.querySelectorAll(".ensemble-at")).map(
      (el) => el.textContent,
    );
    expect(highlighted).toEqual(["@users", "@maestro"]);
    expect(container.querySelector("code .ensemble-at")).toBeNull();
  });

  it("指挥对话不渲染新 Runtime 安静提醒，旧日志 Runtime 提醒帖照旧渲染", () => {
    const view = replaySessionView([
      {
        type: "session.created",
        sessionId: "s-coord",
        seq: 1,
        time: "2026-11-18T00:00:00.000Z",
        payload: {
          formatVersion: 1,
          nocturneVersion: "0.0.0",
          cwd: "/repo",
          workspaceRoot: "/repo",
          model: { provider: "anthropic", model: "claude-opus-5.5" },
          permissionPreset: "default",
        },
      },
      {
        type: "message.user",
        sessionId: "s-coord",
        seq: 2,
        time: "2026-11-18T00:00:01.000Z",
        turnId: "turn-1",
        payload: {
          messageId: "u-1",
          content: [{ type: "text", text: "发起合奏" }],
          workMode: { name: "ensemble", body: "Ensemble mode" },
        },
      },
      {
        type: "message.user",
        sessionId: "s-coord",
        seq: 3,
        time: "2026-11-18T00:00:02.000Z",
        turnId: "turn-2",
        payload: {
          messageId: "u-legacy",
          ensemble: { postNumber: 1, from: "Runtime", fromKind: "runtime" },
          content: [
            {
              type: "text",
              text: '<ensemble-post n="1" from="Runtime">\n@maestro 旧日志提醒\n</ensemble-post>',
            },
          ],
        },
      },
      {
        type: "message.user",
        sessionId: "s-coord",
        seq: 4,
        time: "2026-11-18T00:00:03.000Z",
        turnId: "turn-3",
        payload: {
          messageId: "u-quiet",
          ensembleQuietReminder: true,
          content: [
            {
              type: "text",
              text: "All ensemble members are waiting or paused and there are no pending deliveries.",
            },
          ],
        },
      },
      {
        type: "message.assistant",
        sessionId: "s-coord",
        seq: 5,
        time: "2026-11-18T00:00:04.000Z",
        turnId: "turn-3",
        payload: {
          messageId: "a-3",
          model: { provider: "anthropic", model: "claude-opus-5.5" },
          content: [{ type: "text", text: "继续调度成员" }],
          toolCalls: [],
          finishReason: "stop",
        },
      },
    ]);

    const { container } = render(
      <Conversation
        session={fakeSession()}
        view={view}
        openUrl={vi.fn()}
        cwd="/repo"
        subscribeEvents={() => () => undefined}
        images={createAttachmentImageSource()}
        busy={false}
      />,
    );

    expect(container.textContent).not.toContain("All ensemble members are waiting or paused");
    expect(container.textContent).toContain("继续调度成员");
    expect(container.querySelector(".post-in-head")?.textContent).toBe("Runtime → 指挥 · #1");
    expect(container.textContent).toContain("@maestro 旧日志提醒");
  });

  function mountEnsembleEntry() {
    const view = createSessionView();
    const session = fakeSession();
    const time = "2026-11-12T13:31:00.000Z";
    const envelope = { sessionId: session.id, time, turnId: "turn-init" };
    let seq = 0;
    let eseq = 0;
    const durable = <T extends DurableType>(type: T, payload: DurablePayload<T>) => {
      reduceSessionView(view, { ...envelope, type, payload, seq: ++seq } as DurableEvent);
    };
    const transient = <T extends EphemeralType>(type: T, payload: EphemeralPayload<T>) => {
      reduceSessionView(view, {
        ...envelope,
        type,
        payload,
        runId: "run",
        eseq: ++eseq,
        afterSeq: seq,
      } as EphemeralEvent);
    };
    const onOpenEnsemble = vi.fn();
    durable("message.user", { messageId: "u", content: [{ type: "text", text: "建合奏" }] });
    durable("tool.started", {
      callId: "init",
      name: "ensemble_init",
      input: { title: "合奏入口" },
      subjects: [],
      permission: { action: "allow", source: "rule" },
    });
    durable("ensemble.created", { title: "合奏入口" });
    durable("tool.completed", {
      callId: "init",
      name: "ensemble_init",
      status: "ok",
      output: {},
      modelContent: "已创建",
      durationMs: 5,
    });
    durable("message.user", { messageId: "next", content: [{ type: "text", text: "加成员" }] });
    const props = {
      session,
      view,
      openUrl: vi.fn(),
      cwd: "/repo",
      subscribeEvents: () => () => undefined,
      images: createAttachmentImageSource(),
      busy: false,
      onOpenEnsemble,
      enableFind: true,
    };
    const { container, rerender } = render(<Conversation {...props} />);
    const row = () => {
      const button = container.querySelector("button.ensemble-row");
      if (button === null) throw new Error("缺少合奏入口");
      return button;
    };
    const add = (name: string, childSessionId = `child-${name}`) => {
      const { charter, model, preset, isolated } = makeMember(name);
      durable("ensemble.member_added", { name, childSessionId, charter, model, preset, isolated });
    };
    const ask = {
      requestId: "req-1",
      callId: "c-1",
      reason: "执行命令",
      subjects: [{ kind: "shell", target: "pnpm test" }],
      options: ["allow_once", "deny"],
    } satisfies NonNullable<
      EphemeralPayload<"ensemble.member_updated">["pendingPermissions"]
    >[number];
    const redraw = () => rerender(<Conversation {...props} />);
    const avatars = () => row().querySelectorAll(".ensemble-row-avatars .ensemble-av");
    const warningCount = () =>
      row().querySelectorAll(".ensemble-row-avatars .ensemble-av.warn").length;
    return {
      view,
      durable,
      transient,
      onOpenEnsemble,
      add,
      ask,
      redraw,
      row,
      avatars,
      warningCount,
    };
  }

  it("合奏入口收到 member_added 时立即追加头像，并保持可点击", () => {
    const h = mountEnsembleEntry();
    const before = h.row();
    expect(before.textContent).toContain("合奏入口");
    expect(before.textContent).not.toContain("完成");
    expect(h.avatars()).toHaveLength(1);
    h.add("impl");
    h.redraw();
    expect(h.avatars()).toHaveLength(2);
    expect(h.row()).toBe(before);
    expect(h.row().querySelector(".sp-ensemble-dot.ok")).not.toBeNull();
    expect(h.row().querySelector(".ensemble-row-chevron")).not.toBeNull();
    fireEvent.click(before);
    fireEvent.keyDown(before, { key: "Enter" });
    expect(h.onOpenEnsemble).toHaveBeenCalledTimes(2);
  });

  it("合奏入口同名替换后立即按新子会话匹配待确认头像", () => {
    const h = mountEnsembleEntry();
    h.add("impl");
    h.transient("subagent.permissions", {
      pending: [
        {
          ...h.ask,
          childSessionId: "child-impl",
          parentCallId: "parent",
          profile: "general",
          taskSummary: "实现",
          afterSeq: h.view.lastSeq,
          order: 1,
          toolName: "shell",
        },
      ],
    });
    h.redraw();
    expect(h.warningCount()).toBe(1);
    h.add("impl", "new-child");
    h.redraw();
    expect(h.avatars()).toHaveLength(2);
    expect(h.warningCount()).toBe(0);
    expect(h.row().querySelector(".sp-ensemble-dot.ok")).not.toBeNull();
  });

  it("合奏入口跟随 member_updated 的待确认请求出现与消失", () => {
    const h = mountEnsembleEntry();
    h.add("impl");
    h.add("verify");
    h.redraw();
    h.transient("ensemble.member_updated", {
      name: "verify",
      status: "working",
      pendingPermissions: [h.ask],
    });
    h.redraw();
    expect(h.avatars()).toHaveLength(3);
    expect(h.warningCount()).toBe(1);
    expect(h.row().querySelector(".sp-ensemble-dot.warn")).not.toBeNull();
    h.transient("ensemble.member_updated", { name: "verify", status: "waiting" });
    h.redraw();
    expect(h.warningCount()).toBe(0);
    expect(h.row().querySelector(".sp-ensemble-dot.ok")).not.toBeNull();
  });

  it("合奏入口收到 member_removed 时立即移除待确认成员头像", () => {
    const h = mountEnsembleEntry();
    h.add("impl");
    h.add("verify");
    h.transient("ensemble.member_updated", {
      name: "verify",
      status: "working",
      pendingPermissions: [h.ask],
    });
    h.redraw();
    expect(h.avatars()).toHaveLength(3);
    expect(h.warningCount()).toBe(1);
    h.durable("ensemble.member_removed", { name: "verify" });
    h.redraw();
    expect(h.avatars()).toHaveLength(2);
    expect(h.warningCount()).toBe(0);
    expect(h.row().querySelector(".sp-ensemble-dot.ok")).not.toBeNull();
  });

  it("合奏入口在 member_model_changed 后仍沿用成员颜色与状态", () => {
    const h = mountEnsembleEntry();
    h.add("impl");
    h.redraw();
    const avatars = Array.from(h.avatars(), (avatar) => avatar.outerHTML);
    const model = { provider: "test", model: "replacement" };
    h.durable("ensemble.member_model_changed", { name: "impl", model });
    h.redraw();
    expect(h.view.ensemble?.members[0]?.model).toEqual(model);
    expect(Array.from(h.avatars(), (avatar) => avatar.outerHTML)).toEqual(avatars);
    expect(h.row().textContent).not.toContain("replacement");
  });

  it("合奏入口收到 ended 后只显示已结束，仍可点击和键盘进入", () => {
    const h = mountEnsembleEntry();
    h.add("impl");
    h.redraw();
    h.durable("ensemble.ended", { reason: "maestro" });
    h.redraw();
    expect(h.row().querySelector(".tool-res")?.textContent).toBe("已结束");
    expect(h.avatars()).toHaveLength(0);
    expect(h.row().querySelector(".sp-ensemble-dot")).toBeNull();
    expect(h.row().textContent).not.toContain("完成");
    expect(h.row().querySelector(".ensemble-row-chevron")).not.toBeNull();
    fireEvent.click(h.row());
    fireEvent.keyDown(h.row(), { key: "Enter" });
    expect(h.onOpenEnsemble).toHaveBeenCalledTimes(2);
  });

  it("回退重建合奏后入口立即显示回放所得的成员列表", () => {
    const h = mountEnsembleEntry();
    h.add("impl");
    h.redraw();
    const targetSeq = h.view.lastSeq + 1;
    h.durable("message.user", {
      messageId: "restart",
      content: [{ type: "text", text: "这一轮加验证成员" }],
    });
    h.add("verify");
    h.redraw();
    expect(h.avatars()).toHaveLength(3);
    const previous = h.view.ensemble;
    h.durable("session.rewound", { targetSeq, mode: "conversation", files: [] });
    h.redraw();
    expect(h.view.ensemble).not.toBe(previous);
    expect(h.avatars()).toHaveLength(2);
    expect(h.row().querySelector(".sp-ensemble-dot.ok")).not.toBeNull();
  });

  it("多次合奏时较早的 ensemble_init 行显示「已结束」且无箭头、不可点", () => {
    const onOpenEnsemble = vi.fn();
    const firstInit: ToolEntry = {
      ...makeToolEntry(3, "ensemble_init", { title: "第一次合奏" }),
      completedSeq: 5,
    };
    const secondInit: ToolEntry = {
      ...makeToolEntry(20, "ensemble_init", { title: "第二次合奏" }),
      completedSeq: 22,
    };
    const view = createSessionView();
    view.entries = [firstInit, secondInit];
    view.ensemble = {
      createdSeq: 21,
      title: "第二次合奏",
      status: "active",
      maestro: {
        model: { provider: "anthropic", model: "claude-opus-5.5" },
        status: "working",
        awaitingPermission: false,
      },
      members: [makeMember("impl", { status: "working" })],
      awaitingPermissionMembers: [],
      posts: [],
    };

    const { container } = render(
      <Conversation
        session={fakeSession()}
        view={view}
        openUrl={vi.fn()}
        cwd="/repo"
        subscribeEvents={() => () => undefined}
        images={createAttachmentImageSource()}
        busy={false}
        onOpenEnsemble={onOpenEnsemble}
      />,
    );

    const rows = Array.from(container.querySelectorAll(".ensemble-row"));
    expect(rows).toHaveLength(2);
    const [earlier, current] = rows;
    expect(earlier?.tagName).toBe("DIV");
    expect(earlier?.textContent).toContain("第一次合奏");
    expect(earlier?.querySelector(".tool-res")?.textContent).toBe("已结束");
    expect(earlier?.querySelector(".ensemble-row-chevron")).toBeNull();
    expect(earlier?.querySelector(".ensemble-row-avatars")).toBeNull();
    if (earlier) fireEvent.click(earlier);
    expect(onOpenEnsemble).not.toHaveBeenCalled();

    expect(current?.tagName).toBe("BUTTON");
    expect(current?.textContent).toContain("第二次合奏");
    expect(current?.querySelector(".ensemble-row-chevron")).not.toBeNull();
    expect(current?.querySelector(".sp-ensemble-dot")?.classList.contains("ok")).toBe(true);
    if (current) fireEvent.click(current);
    expect(onOpenEnsemble).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["invalid_input", 1],
    ["tool_failed", 2],
  ] as const)("ensemble_init 运行中使用通用工具行，按错误码 %s 处理结算", (code, rowCount) => {
    const runningInit: ToolEntry = {
      ...makeToolEntry(3, "ensemble_init", { title: "初始化中" }),
      status: "running",
      result: undefined,
    };
    const failedInit: ToolEntry = {
      ...makeToolEntry(6, "ensemble_init", { title: "已有合奏" }),
      status: "error",
      result: {
        status: "error",
        durationMs: 2,
        output: undefined,
        error: { code, message: "ensemble init failed" },
        truncated: false,
        spillPath: undefined,
        modelContent: "error",
      },
    };
    const view = createSessionView();
    view.entries = [runningInit, failedInit];

    const { container } = render(
      <Conversation
        session={fakeSession()}
        view={view}
        openUrl={vi.fn()}
        cwd="/repo"
        subscribeEvents={() => () => undefined}
        images={createAttachmentImageSource()}
        busy={true}
        onOpenEnsemble={vi.fn()}
      />,
    );

    expect(container.querySelector(".ensemble-row")).toBeNull();
    expect(container.querySelectorAll("details.tool-details")).toHaveLength(rowCount);
  });

  it("合奏成员待确认只出提示行不出确认卡片；task 卡片与 1–N/Esc 不受影响；结束后不再出提示行", async () => {
    const session = fakeSession();
    const onOpenEnsembleMember = vi.fn();
    const view = createSessionView();
    const ensemble: EnsembleView = {
      createdSeq: 4,
      title: "验证合奏",
      status: "active",
      maestro: {
        model: { provider: "anthropic", model: "claude-opus-5.5" },
        status: "waiting",
        awaitingPermission: false,
      },
      members: [
        makeMember("impl", {
          childSessionId: "child-impl",
          model: { provider: "google", model: "gemini-4-neon" },
          status: "working",
        }),
        makeMember("verify", {
          childSessionId: "child-verify",
          model: { provider: "openai", model: "gpt-6.2-astra" },
          status: "working",
          pendingPermissions: [
            {
              requestId: "req-verify",
              callId: "c-verify",
              reason: "执行命令",
              subjects: [{ kind: "shell", target: "pnpm test" }],
              options: ["allow_once", "deny"],
            },
          ],
        }),
      ],
      awaitingPermissionMembers: ["verify"],
      posts: [],
    };
    view.ensemble = ensemble;
    view.pendingSubagentPermissions = [
      {
        requestId: "req-verify",
        callId: "c-verify",
        toolName: "shell",
        reason: "执行命令",
        subjects: [{ kind: "shell", target: "pnpm test" }],
        options: ["allow_once", "deny"],
        childSessionId: "child-verify",
        parentCallId: "ensemble:verify",
        profile: "",
        taskSummary: "verify",
        afterSeq: 10,
        order: 1,
      },
    ];

    const { container, rerender } = render(
      <Conversation
        session={session}
        view={view}
        openUrl={vi.fn()}
        cwd="/repo"
        subscribeEvents={() => () => undefined}
        images={createAttachmentImageSource()}
        busy={false}
        onOpenEnsemble={vi.fn()}
        onOpenEnsembleMember={onOpenEnsembleMember}
      />,
    );

    // 合奏成员只出提示行，不出 PermissionCard
    expect(container.querySelector(".ask")).toBeNull();
    const hints = container.querySelectorAll("button.ensemble-ask-hint");
    expect(hints).toHaveLength(1);
    const hint = hints[0];
    expect(hint?.querySelector(".ensemble-av.warn")).not.toBeNull();
    expect(hint?.querySelector(".ensemble-ask-name")?.textContent).toBe("verify");
    expect(hint?.querySelector(".ensemble-ask-meta")?.textContent).toBe("gpt-6.2-astra");
    expect(hint?.querySelector(".ensemble-ask-status")?.textContent).toBe("等待确认");
    expect(hint?.querySelector(".ensemble-ask-chevron")).not.toBeNull();
    if (!hint) throw new Error("missing ensemble-ask-hint");
    fireEvent.click(hint);
    expect(onOpenEnsembleMember).toHaveBeenCalledWith({
      name: "verify",
      childSessionId: "child-verify",
    });

    // 同时存在 task 子代理请求（且排序在合奏成员之后）：task 卡片照常显示，且 1/Esc 作用在 task 卡片上
    const withTask = {
      ...view,
      pendingSubagentPermissions: [
        ...view.pendingSubagentPermissions,
        {
          requestId: "req-task",
          callId: "c-task",
          toolName: "shell",
          reason: "执行命令",
          subjects: [{ kind: "shell" as const, target: "pnpm lint" }],
          options: ["allow_once" as const, "deny" as const],
          childSessionId: "child-task",
          parentCallId: "call-task",
          profile: "deep",
          taskSummary: "修补配置",
          afterSeq: 11,
          order: 2,
        },
      ],
    };
    rerender(
      <Conversation
        session={session}
        view={withTask}
        openUrl={vi.fn()}
        cwd="/repo"
        subscribeEvents={() => () => undefined}
        images={createAttachmentImageSource()}
        busy={false}
        onOpenEnsemble={vi.fn()}
        onOpenEnsembleMember={onOpenEnsembleMember}
      />,
    );

    const cards = container.querySelectorAll(".ask");
    expect(cards).toHaveLength(1);
    expect(cards[0]?.textContent).toContain("修补配置");
    expect(container.querySelectorAll("button.ensemble-ask-hint")).toHaveLength(1);

    fireEvent.keyDown(document.body, { key: "1" });
    await waitFor(() => {
      expect(session.respondSubagentPermission).toHaveBeenCalledWith("child-task", "req-task", {
        decision: "allow",
      });
    });

    // 第二张 task 卡片接替后，Esc 也作用在它身上
    rerender(
      <Conversation
        session={session}
        view={{
          ...view,
          pendingSubagentPermissions: [
            ...view.pendingSubagentPermissions,
            {
              requestId: "req-task-2",
              callId: "c-task-2",
              toolName: "shell",
              reason: "执行命令",
              subjects: [{ kind: "shell" as const, target: "pnpm build" }],
              options: ["allow_once" as const, "deny" as const],
              childSessionId: "child-task-2",
              parentCallId: "call-task-2",
              profile: "deep",
              taskSummary: "验证构建",
              afterSeq: 12,
              order: 3,
            },
          ],
        }}
        openUrl={vi.fn()}
        cwd="/repo"
        subscribeEvents={() => () => undefined}
        images={createAttachmentImageSource()}
        busy={false}
        onOpenEnsemble={vi.fn()}
        onOpenEnsembleMember={onOpenEnsembleMember}
      />,
    );
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => {
      expect(session.respondSubagentPermission).toHaveBeenCalledWith("child-task-2", "req-task-2", {
        decision: "deny",
      });
    });

    // 合奏结束后不再出提示行
    rerender(
      <Conversation
        session={session}
        view={{
          ...view,
          ensemble: { ...ensemble, status: "ended", endedSeq: 20, endedReason: "user" },
          pendingSubagentPermissions: [],
        }}
        openUrl={vi.fn()}
        cwd="/repo"
        subscribeEvents={() => () => undefined}
        images={createAttachmentImageSource()}
        busy={false}
        onOpenEnsemble={vi.fn()}
        onOpenEnsembleMember={onOpenEnsembleMember}
      />,
    );
    expect(container.querySelector(".ensemble-ask-hint")).toBeNull();
    expect(container.querySelector(".conversation-requests")).toBeNull();
  });
});
