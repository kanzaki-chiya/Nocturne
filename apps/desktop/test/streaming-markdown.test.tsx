import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSessionView,
  reduceSessionView,
  type AssistantEntry,
  type RuntimeEvent,
  type SessionView,
  type UserEntry,
  type ViewEntry,
} from "@nocturne/core/protocol";
import type { RpcSession } from "@nocturne/rpc/client";

import { Conversation, Markdown } from "../src/Conversation";
import { createAttachmentImageSource } from "../src/attachment-images";
import { shouldRefreshConversation } from "../src/reply-updates";
import { lexMarkdown, markdownBlocks } from "../src/streaming-markdown";

const STREAM_CHUNKS = [
  "第一段先说明核心结论：在流式回答持续输出期间，已经定型的正文节点必须保持原位，避免选区丢失与阅读位置跳动。\n\n",
  "第二段补充边界条件：当表格与代码块逐步到达时，",
  "未闭合结构不应波及上方已经定型的段落。\n\n",
  "| 模块 | 状态 | 说明 |\n",
  "| --- |",
  " --- | --- |",
  "\n",
  "| Markdown | 流式解析 | 分隔行闭合后再排版 |\n",
  "| Conversation | 交接路径 | 实时转历史保留选区 |\n\n",
  "```lean\ntheorem add_comm_demo (a b : Nat) : a + b = b + a := by\n",
  "  induction a with\n  | zero => simp\n  | succ n ih => simp [Nat.succ_add, ih]\n",
  "```\n\n以上示例参考 [规范][adr-ref]。\n\n[adr-ref]: https://example.com/adr-0128\n",
];

const FULL_REPLY = STREAM_CHUNKS.join("");

function stubSession(id = "stream-session"): RpcSession {
  return {
    id,
    resolveFiles: vi.fn(() => Promise.resolve([])),
    readAttachment: vi.fn(() =>
      Promise.resolve({ data: new Uint8Array(), mimeType: "text/plain", bytes: 0 }),
    ),
    respondPermission: vi.fn(() => Promise.resolve()),
    respondSubagentPermission: vi.fn(() => Promise.resolve()),
    respondQuestion: vi.fn(() => Promise.resolve()),
  } as unknown as RpcSession;
}

function selectPhraseIn(root: HTMLElement, phrase: string): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node !== null) {
    const textNode = node as Text;
    const offset = textNode.data.indexOf(phrase);
    if (offset >= 0) {
      const range = document.createRange();
      range.setStart(textNode, offset);
      range.setEnd(textNode, offset + phrase.length);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return textNode;
    }
    node = walker.nextNode();
  }
  throw new Error(`未在节点内找到目标短语：${phrase}`);
}

function buildLongHistoryView(count: number): { view: SessionView; nextSeq: number } {
  const view = createSessionView();
  const entries: ViewEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    const seq = i + 1;
    if (i % 2 === 0) {
      const user: UserEntry = {
        kind: "user",
        key: `u:${String(seq)}`,
        turnId: `turn-${String(seq)}`,
        seq,
        content: [{ type: "text", text: `历史提问 ${String(seq)}` }],
        attachments: [],
        fileRefs: [],
      };
      entries.push(user);
    } else {
      const assistant: AssistantEntry = {
        kind: "assistant",
        key: `a:hist-${String(seq)}`,
        turnId: `turn-${String(seq - 1)}`,
        messageId: `hist-${String(seq)}`,
        seq,
        time: "2026-11-26T10:00:00.000Z",
        text: `历史回复 ${String(seq)}`,
        reasoning: "",
        toolCalls: [],
        model: { provider: "fake", model: "fake-1" },
        usage: undefined,
        finishReason: "stop",
      };
      entries.push(assistant);
    }
  }
  view.entries = entries;
  view.lastSeq = count;
  return { view, nextSeq: count + 1 };
}

function mockScrollMetrics(
  el: HTMLElement,
  metrics: { clientHeight: number; scrollHeight: number; scrollTop?: number },
): void {
  let top = metrics.scrollTop ?? 0;
  Object.defineProperty(el, "clientHeight", {
    configurable: true,
    get: () => metrics.clientHeight,
  });
  Object.defineProperty(el, "scrollHeight", {
    configurable: true,
    get: () => metrics.scrollHeight,
  });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (val: number) => {
      top = Math.max(0, Math.min(val, metrics.scrollHeight - metrics.clientHeight));
    },
  });
}

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  cleanup();
});

describe("Markdown 块签名（ADR-0128）", () => {
  it("忽略 space 与 def 保持可见块键稳定，且段落签名不受尾随换行变化影响", () => {
    const b1 = markdownBlocks(lexMarkdown("第一段正文"));
    const b2 = markdownBlocks(lexMarkdown("第一段正文\n"));
    const b3 = markdownBlocks(lexMarkdown("第一段正文\n\n"));
    const b4 = markdownBlocks(
      lexMarkdown("第一段正文\n\n第二段 [链接][ref]\n\n[ref]: https://example.com"),
    );

    expect(b1[0]?.key).toBe("b:0");
    expect(b2[0]?.key).toBe("b:0");
    expect(b3[0]?.key).toBe("b:0");
    expect(b4[0]?.key).toBe("b:0");
    expect(b1[0]?.sig).toBe("第一段正文");
    expect(b2[0]?.sig).toBe("第一段正文");
    expect(b3[0]?.sig).toBe("第一段正文");
    expect(b4[0]?.sig).toBe("第一段正文");
    // 不含引用的首段 linksKey 始终为空，不会因后置链接定义重渲染
    expect(b4[0]?.linksKey).toBe("");
    // 含引用的第二段 linksKey 捕获后置定义
    expect(b4[1]?.linksKey).toContain("https://example.com");
  });
});

describe("Conversation 流式输出与实时转历史交接（ADR-0128）", () => {
  function fixture() {
    const view = createSessionView();
    view.config.model = { provider: "test", model: "test" };
    let seq = 0;
    function emit(type: string, payload: unknown) {
      const position =
        type === "message.assistant.delta" || type === "tool.input.delta"
          ? { eseq: 1, afterSeq: seq, runId: "r" }
          : { seq: ++seq };
      const event = {
        type,
        payload,
        sessionId: "s",
        turnId: "t",
        ...position,
        time: new Date().toISOString(),
      } as RuntimeEvent;
      reduceSessionView(view, event);
      return shouldRefreshConversation(view, event);
    }
    emit("turn.started", { turnIndex: 1 });
    return {
      view,
      emit,
      props: {
        view,
        session: stubSession("s"),
        cwd: "project",
        openUrl: vi.fn(),
        subscribeEvents: () => () => undefined,
        images: createAttachmentImageSource(),
        busy: true,
      },
      chunk: (sessionUpdate: string, text: string) =>
        emit("external.update", { update: { sessionUpdate, content: { type: "text", text } } }),
      pending: () =>
        emit("message.assistant.delta", { messageId: "m", kind: "text", delta: "已收到的正文" }),
      complete: () =>
        emit("message.assistant", {
          messageId: "m",
          content: [{ type: "text", text: "已收到的正文" }],
          model: view.config.model,
          toolCalls: [],
          finishReason: "stop",
        }),
    };
  }

  it("外部会话只有思考时隐藏等待行", () => {
    const f = fixture();
    f.chunk("agent_thought_chunk", "正在推理");
    render(<Conversation {...f.props} />);
    expect(screen.queryByRole("status", { name: "回复中" })).toBeNull();
    expect(screen.getByTitle("展开思考")).toBeTruthy();
  });

  it.each(["native", "external"])(
    "%s 等待行按首个正文事件计时，组件重挂后延续且不刷新会话",
    (source) => {
      vi.useFakeTimers();
      try {
        const f = fixture();
        const chunk = (text: string) =>
          source === "native"
            ? f.emit("message.assistant.delta", { messageId: "m", kind: "text", delta: text })
            : f.chunk("agent_message_chunk", text);
        if (source === "native")
          f.emit("message.assistant.delta", { messageId: "m", kind: "reasoning", delta: "推理" });
        else f.chunk("agent_thought_chunk", "推理");
        chunk("");
        vi.advanceTimersByTime(9000);
        chunk("正文");
        const mount = () => render(<Conversation {...f.props} />);
        let rendered = mount();
        const label = () =>
          screen.getByRole("status", { name: "回复中" }).querySelector(".think-label")?.textContent;
        expect(label()).toBe("回复中");
        const { currentTurn } = f.view;
        const readTurn = vi.fn(() => currentTurn);
        Object.defineProperty(f.view, "currentTurn", { configurable: true, get: readTurn });
        act(() => vi.advanceTimersByTime(1000));
        expect(label()).toBe("回复中 1s");
        expect(readTurn).not.toHaveBeenCalled();
        chunk("继续");
        readTurn.mockClear(); // 归约本身也会读取当前回合，只统计计秒期间的读取。
        act(() => vi.advanceTimersByTime(3000));
        expect(label()).toBe("撰写回复 4s");
        expect(readTurn).not.toHaveBeenCalled();
        rendered.unmount();
        expect(vi.getTimerCount()).toBe(0);
        vi.advanceTimersByTime(4000);
        rendered = mount();
        expect(label()).toBe("组织语言 8s");
        Object.defineProperty(f.view, "currentTurn", {
          configurable: true,
          writable: true,
          value: currentTurn,
        });
        if (source === "external")
          f.emit("external.update", {
            update: { sessionUpdate: "tool_call", toolCallId: "tool", title: "读取" },
          });
        else f.emit("tool.input.delta", { callId: "tool", name: "read", delta: "{" });
        rendered.rerender(<Conversation {...f.props} />);
        expect(screen.queryByRole("status", { name: "回复中" })).toBeNull();
        rendered.unmount();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        cleanup();
        vi.useRealTimers();
      }
    },
  );

  it.each(["native", "external"])(
    "%s 缺少起点保持首句，思考与正文交替后重新计时，结算清除时钟",
    (source) => {
      vi.useFakeTimers();
      try {
        const f = fixture();
        function delta(kind: "text" | "reasoning", text: string) {
          return source === "external"
            ? f.chunk(kind === "text" ? "agent_message_chunk" : "agent_thought_chunk", text)
            : f.emit("message.assistant.delta", { messageId: "m", kind, delta: text });
        }
        delta("text", "已有");
        const entry = source === "external" ? f.view.entries.at(-1) : f.view.live.assistants[0];
        if (entry?.kind !== "assistant") throw new Error("missing assistant");
        delete entry.replyStartedAt; // 模拟缺少起始时间的旧视图
        const rendered = render(<Conversation {...f.props} />);
        const redraw = () => rendered.rerender(<Conversation {...f.props} />);
        const wait = () => screen.queryByRole("status", { name: "回复中" });
        delta("text", "更多");
        redraw();
        act(() => vi.advanceTimersByTime(12000));
        expect(wait()?.textContent).toBe("回复中");
        expect(vi.getTimerCount()).toBe(0);
        delta("reasoning", "推敲");
        redraw();
        expect(wait()).toBeNull();
        expect(delta("text", "新段")).toBe(true);
        redraw();
        expect(wait()?.textContent).toBe("回复中");
        expect(vi.getTimerCount()).toBe(1);
        act(() => vi.advanceTimersByTime(1000));
        expect(wait()?.textContent).toBe("回复中 1s");
        if (source === "external") f.emit("external.turn_completed", { stopReason: "cancelled" });
        else f.complete();
        redraw();
        expect(wait()).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
        expect(f.view.entries.at(-1)).not.toHaveProperty("replyStartedAt");
      } finally {
        cleanup();
        vi.useRealTimers();
      }
    },
  );

  it("减少动态效果时直接换句，冻结观察后时钟清除", () => {
    vi.useFakeTimers();
    document.documentElement.setAttribute("data-reduce-motion", "");
    try {
      const f = fixture();
      f.pending();
      const rendered = render(<Conversation {...f.props} />);
      act(() => vi.advanceTimersByTime(4000));
      const status = screen.getByRole("status", { name: "回复中" });
      expect(status.textContent).toBe("撰写回复 4s");
      expect(status.querySelector(".shim,.think-phrase-slot,button")).toBeNull();
      expect(status.querySelector(".think-label")?.getAttribute("aria-hidden")).toBe("true");
      rendered.rerender(
        <Conversation
          {...f.props}
          session={{ id: "s", readOnly: true, readAttachment: f.props.session.readAttachment }}
          readOnly={{ frozen: true }}
        />,
      );
      expect(screen.queryByRole("status", { name: "回复中" })).toBeNull();
      expect(rendered.container.querySelector(".shim,.think-phrase-slot")).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      cleanup();
      document.documentElement.removeAttribute("data-reduce-motion");
      vi.useRealTimers();
    }
  });

  it("外部思考之后的首个非空正文分片恰好刷新一次", () => {
    const f = fixture();
    f.chunk("agent_thought_chunk", "正在推理");
    expect(["", "一", "二", ""].map((text) => f.chunk("agent_message_chunk", text))).toEqual([
      false,
      true,
      false,
      false,
    ]);
  });

  it.each(["dead", "restoringDead", "frozen", "permission", "question"])(
    "%s 时保留部分正文",
    (mode) => {
      const f = fixture();
      if (mode === "permission" || mode === "question") {
        f.chunk("agent_message_chunk", "已收到的正文");
        if (mode === "permission")
          f.emit("permission.requested", {
            requestId: "p",
            callId: "c",
            subjects: [],
            options: [],
            reason: "test",
          });
        else
          f.view.pendingQuestion = { requestId: "q", callId: "c", questions: [], external: true };
      } else {
        f.pending();
        expect(f.view.live.assistants[0]?.text).toBe("已收到的正文");
      }
      if (mode === "frozen")
        render(
          <Conversation
            {...f.props}
            session={{ id: "s", readOnly: true, readAttachment: f.props.session.readAttachment }}
            readOnly={{ frozen: true }}
          />,
        );
      else
        render(
          <Conversation
            {...f.props}
            backendUnavailable={mode === "dead"}
            suspendRequests={mode === "restoringDead"}
            hideRequests
          />,
        );
      expect(screen.queryByText("已收到的正文")).toBeTruthy();
      expect(screen.queryByRole("status", { name: "回复中" })).toBeNull();
    },
  );

  describe.each([false, true])("新回复滚动 virtualize=%s", (virtualize) => {
    it.each(["long", "short", "scrolled"])("%s", (mode) => {
      const f = fixture();
      f.pending();
      const element = () => <Conversation {...f.props} virtualize={virtualize} />;
      const rendered = render(element());
      const region = screen.getByRole("region", { name: "会话消息" });
      mockScrollMetrics(region, { clientHeight: 400, scrollHeight: 1200, scrollTop: 300 });
      const rect = vi
        .spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: HTMLElement) {
          const row = this.matches("article.a, .conversation-virtual-item");
          return new DOMRect(
            0,
            row ? 700 - region.scrollTop : 0,
            500,
            row ? (mode === "short" ? 120 : 700) : 400,
          );
        });
      try {
        if (mode === "scrolled") fireEvent.wheel(region, { deltaY: -10 });
        f.complete();
        rendered.rerender(element());
        expect(region.scrollTop).toBe(
          mode === "scrolled" ? 300 : region.scrollHeight - region.clientHeight,
        );
        expect(!!screen.queryByRole("button", { name: "回到最新消息" })).toBe(mode === "scrolled");
      } finally {
        rect.mockRestore();
      }
    });
  });

  it.each(["tool_call", "steer", "cancel"])("外部 Agent 在 %s 边界一次展示已有正文", (boundary) => {
    const view = createSessionView();
    view.config.model = { provider: "external", model: "test" };
    let seq = 0;
    const emit = (type: string, payload: unknown) =>
      reduceSessionView(view, {
        type,
        payload,
        sessionId: "external",
        turnId: "turn",
        seq: ++seq,
        time: "2026-12-03T00:00:00Z",
      } as RuntimeEvent);
    const chunk = (text: string) =>
      emit("external.update", {
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });
    chunk("外部");
    const props = {
      session: stubSession(),
      view,
      openUrl: vi.fn(),
      cwd: "Z:/project",
      subscribeEvents: () => () => undefined,
      images: createAttachmentImageSource(),
      busy: true,
    };
    const rendered = render(<Conversation {...props} />);
    chunk("回答");
    rendered.rerender(<Conversation {...props} />);
    expect(screen.getByRole("status", { name: "回复中" })).toBeTruthy();
    expect(screen.queryByText("外部回答")).toBeNull();
    if (boundary === "tool_call")
      emit("external.update", {
        update: { sessionUpdate: "tool_call", toolCallId: "tool", title: "读取" },
      });
    if (boundary === "steer")
      emit("message.user", { steer: true, content: [{ type: "text", text: "追加" }] });
    if (boundary === "cancel") emit("external.turn_completed", { stopReason: "cancelled" });
    rendered.rerender(<Conversation {...props} />);
    expect(screen.getByText("外部回答")).toBeTruthy();
    expect(screen.queryByRole("status", { name: "回复中" })).toBeNull();
    if (boundary === "cancel") expect(screen.getByText("回复已中断")).toBeTruthy();
  });

  it("短会话在无关重绘期间仍隐藏分片，消息完成后一次显示和回放一致的 Markdown", () => {
    const view = createSessionView();
    const session = stubSession("short-handoff");
    const images = createAttachmentImageSource();
    const openUrl = vi.fn();
    let seq = 1;
    const emit = (ev: Record<string, unknown>) => {
      const full = {
        time: "2026-11-26T10:00:00.000Z",
        ...(ev.durable === true ? { seq: seq++ } : {}),
        ...ev,
      } as unknown as RuntimeEvent;
      reduceSessionView(view, full);
    };

    emit({ type: "turn.started", durable: true, turnId: "t1", payload: { turnIndex: 1 } });
    emit({
      type: "message.user",
      durable: true,
      turnId: "t1",
      payload: { messageId: "u1", content: [{ type: "text", text: "请输出测试回复" }] },
    });
    for (let i = 0; i < 3; i += 1) {
      emit({
        type: "message.assistant.delta",
        turnId: "t1",
        payload: { messageId: "m1", kind: "text", delta: STREAM_CHUNKS[i] },
      });
    }

    const { container, rerender } = render(
      <Conversation
        session={session}
        view={view}
        openUrl={openUrl}
        cwd="Z:/project"
        subscribeEvents={() => () => undefined}
        images={images}
        busy
      />,
    );

    const articleBefore = container.querySelector<HTMLElement>("article.a");
    if (!articleBefore) throw new Error("expected pending assistant");
    expect(articleBefore.querySelector('[role="status"]')?.getAttribute("aria-label")).toBe(
      "回复中",
    );

    // 依次流入表格（含未闭合分隔行）、Lean 代码块与后置链接定义
    for (let i = 3; i < STREAM_CHUNKS.length; i += 1) {
      emit({
        type: "message.assistant.delta",
        turnId: "t1",
        payload: { messageId: "m1", kind: "text", delta: STREAM_CHUNKS[i] },
      });
      rerender(
        <Conversation
          session={session}
          view={view}
          openUrl={openUrl}
          cwd="Z:/project"
          subscribeEvents={() => () => undefined}
          images={images}
          busy
        />,
      );
      expect(articleBefore.querySelector('[role="status"]')?.getAttribute("aria-label")).toBe(
        "回复中",
      );
      expect(articleBefore.querySelector(".conversation-markdown")).toBeNull();
    }

    // 实时回复转为正式条目并完成本轮
    emit({
      type: "message.assistant",
      durable: true,
      turnId: "t1",
      payload: {
        messageId: "m1",
        content: [{ type: "text", text: FULL_REPLY }],
        toolCalls: [],
        model: { provider: "fake", model: "fake-1" },
        finishReason: "stop",
      },
    });
    emit({
      type: "turn.completed",
      durable: true,
      turnId: "t1",
      payload: {
        turnIndex: 1,
        reason: "done",
        steps: 1,
        usage: { inputTokens: 1, outputTokens: 2 },
      },
    });

    rerender(
      <Conversation
        session={session}
        view={view}
        openUrl={openUrl}
        cwd="Z:/project"
        subscribeEvents={() => () => undefined}
        images={images}
        busy={false}
      />,
    );

    // 等待行原地变成已完成的消息
    expect(container.querySelector("article.a")).toBe(articleBefore);
    expect(articleBefore.getAttribute("aria-label")).toBe("助手消息");
    expect(articleBefore.querySelector("table")).not.toBeNull();

    // 后置链接定义解析结果与直接历史回放一致
    const link = articleBefore.querySelector<HTMLAnchorElement>(
      'a[href="https://example.com/adr-0128"]',
    );
    expect(link?.textContent).toBe("规范");

    const liveFinalHtml = articleBefore.querySelector(".conversation-markdown")?.innerHTML;
    const replay = render(<Markdown text={FULL_REPLY} openUrl={openUrl} />);
    expect(liveFinalHtml).toBe(replay.container.querySelector(".conversation-markdown")?.innerHTML);
  });

  it("启用虚拟列表的长会话：用户上滚时保留历史选区，待完成的正文只在交接后出现", () => {
    const { view, nextSeq } = buildLongHistoryView(120);
    let seq = nextSeq;
    const session = stubSession("virtual-handoff");
    const images = createAttachmentImageSource();
    const openUrl = vi.fn();
    const emit = (ev: Record<string, unknown>) => {
      const full = {
        time: "2026-11-26T10:00:00.000Z",
        ...(ev.durable === true ? { seq: seq++ } : {}),
        ...ev,
      } as unknown as RuntimeEvent;
      reduceSessionView(view, full);
    };

    emit({ type: "turn.started", durable: true, turnId: "t-live", payload: { turnIndex: 61 } });
    emit({
      type: "message.user",
      durable: true,
      turnId: "t-live",
      payload: { messageId: "u-live", content: [{ type: "text", text: "长会话流式测试" }] },
    });
    for (let i = 0; i < 3; i += 1) {
      emit({
        type: "message.assistant.delta",
        turnId: "t-live",
        payload: { messageId: "m-live", kind: "text", delta: STREAM_CHUNKS[i] },
      });
    }

    const { container, rerender } = render(
      <Conversation
        session={session}
        view={view}
        openUrl={openUrl}
        cwd="Z:/project"
        subscribeEvents={() => () => undefined}
        images={images}
        busy
        virtualize
      />,
    );

    const region = screen.getByRole("region", { name: "会话消息" });
    mockScrollMetrics(region, { clientHeight: 844, scrollHeight: 10000, scrollTop: 9156 });
    fireEvent.scroll(region);
    // 用户上滚取消贴底跟随
    region.scrollTop = 9000;
    fireEvent.scroll(region);
    expect(screen.getByRole("button", { name: "回到最新消息" })).toBeTruthy();

    const liveArticle = container.querySelector<HTMLElement>(
      'article.a[aria-label="助手实时回复"]',
    );
    if (!liveArticle) throw new Error("expected virtualized live assistant");
    expect(liveArticle.querySelector('[role="status"]')?.getAttribute("aria-label")).toBe("回复中");
    const textNodeBefore = selectPhraseIn(region, "历史回复");

    // 流入后续内容并完成交接
    for (let i = 3; i < STREAM_CHUNKS.length; i += 1) {
      emit({
        type: "message.assistant.delta",
        turnId: "t-live",
        payload: { messageId: "m-live", kind: "text", delta: STREAM_CHUNKS[i] },
      });
    }
    rerender(
      <Conversation
        session={session}
        view={view}
        openUrl={openUrl}
        cwd="Z:/project"
        subscribeEvents={() => () => undefined}
        images={images}
        busy
        virtualize
      />,
    );

    emit({
      type: "message.assistant",
      durable: true,
      turnId: "t-live",
      payload: {
        messageId: "m-live",
        content: [{ type: "text", text: FULL_REPLY }],
        toolCalls: [],
        model: { provider: "fake", model: "fake-1" },
        finishReason: "stop",
      },
    });
    emit({
      type: "turn.completed",
      durable: true,
      turnId: "t-live",
      payload: {
        turnIndex: 61,
        reason: "done",
        steps: 1,
        usage: { inputTokens: 1, outputTokens: 2 },
      },
    });

    rerender(
      <Conversation
        session={session}
        view={view}
        openUrl={openUrl}
        cwd="Z:/project"
        subscribeEvents={() => () => undefined}
        images={images}
        busy={false}
        virtualize
      />,
    );

    // 正式条目不得落进 spacer 消失，且复用同一个 DOM 节点与选区
    expect(liveArticle.isConnected).toBe(true);
    expect(liveArticle.getAttribute("aria-label")).toBe("助手消息");
    expect(liveArticle.querySelector("table")).not.toBeNull();
    expect(liveArticle.closest(".conversation-virtual-list")).not.toBeNull();
    expect(textNodeBefore.isConnected).toBe(true);
    expect(window.getSelection()?.toString()).toBe("历史回复");
    expect(window.getSelection()?.getRangeAt(0).startContainer).toBe(textNodeBefore);

    // 清空选区并滚到顶部后，该条目可被正常虚拟化回收
    window.getSelection()?.removeAllRanges();
    region.scrollTop = 0;
    fireEvent.scroll(region);
    expect(liveArticle.isConnected).toBe(false);
  });

  it("停止前隐藏部分正文，停止后展示已收到的未闭合内容和中断标记", () => {
    const view = createSessionView();
    const session = stubSession("abort-handoff");
    const images = createAttachmentImageSource();
    const openUrl = vi.fn();
    let seq = 1;
    const emit = (ev: Record<string, unknown>) => {
      const full = {
        time: "2026-11-26T10:00:00.000Z",
        ...(ev.durable === true ? { seq: seq++ } : {}),
        ...ev,
      } as unknown as RuntimeEvent;
      reduceSessionView(view, full);
    };

    const partialChunks = STREAM_CHUNKS.slice(0, 10);
    const partialText = partialChunks.join("");

    emit({ type: "turn.started", durable: true, turnId: "t1", payload: { turnIndex: 1 } });
    emit({
      type: "message.user",
      durable: true,
      turnId: "t1",
      payload: { messageId: "u1", content: [{ type: "text", text: "测试中断" }] },
    });
    for (let i = 0; i < 3; i += 1) {
      emit({
        type: "message.assistant.delta",
        turnId: "t1",
        payload: { messageId: "m1", kind: "text", delta: partialChunks[i] },
      });
    }

    const { container, rerender } = render(
      <Conversation
        session={session}
        view={view}
        openUrl={openUrl}
        cwd="Z:/project"
        subscribeEvents={() => () => undefined}
        images={images}
        busy
      />,
    );

    const articleBefore = container.querySelector<HTMLElement>("article.a");
    if (!articleBefore) throw new Error("expected pending assistant");
    expect(articleBefore.querySelector('[role="status"]')?.getAttribute("aria-label")).toBe(
      "回复中",
    );

    for (let i = 3; i < partialChunks.length; i += 1) {
      emit({
        type: "message.assistant.delta",
        turnId: "t1",
        payload: { messageId: "m1", kind: "text", delta: partialChunks[i] },
      });
    }
    rerender(
      <Conversation
        session={session}
        view={view}
        openUrl={openUrl}
        cwd="Z:/project"
        subscribeEvents={() => () => undefined}
        images={images}
        busy
      />,
    );

    emit({
      type: "message.assistant",
      durable: true,
      turnId: "t1",
      payload: {
        messageId: "m1",
        content: [{ type: "text", text: partialText }],
        toolCalls: [],
        model: { provider: "fake", model: "fake-1" },
        finishReason: "aborted",
      },
    });
    emit({
      type: "turn.completed",
      durable: true,
      turnId: "t1",
      payload: {
        turnIndex: 1,
        reason: "aborted",
        steps: 1,
        usage: { inputTokens: 1, outputTokens: 2 },
      },
    });

    rerender(
      <Conversation
        session={session}
        view={view}
        openUrl={openUrl}
        cwd="Z:/project"
        subscribeEvents={() => () => undefined}
        images={images}
        busy={false}
      />,
    );

    expect(container.querySelector("article.a")).toBe(articleBefore);
    expect(articleBefore.textContent).toContain("theorem add_comm_demo");
    expect(articleBefore.textContent).toContain("回复已中断");
  });

  it("交接完成后文件链接解析与复制回复原文正常工作", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const session = stubSession("links-copy");
    (session.resolveFiles as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        input: "src/app.ts",
        absolutePath: "Z:/project/src/app.ts",
        relativePath: "src/app.ts",
        withinWorkspace: true,
        exists: true,
        isDirectory: false,
      },
    ]);
    const fileLinks = {
      open: vi.fn(() => Promise.resolve()),
      outsideOpenable: () => true,
      editors: () => ({ vscode: false, cursor: false }),
      openInEditor: vi.fn(() => Promise.resolve()),
      openFolder: vi.fn(() => Promise.resolve()),
      copy: vi.fn(() => Promise.resolve()),
      reveal: vi.fn(() => Promise.resolve()),
    };

    const view = createSessionView();
    const images = createAttachmentImageSource();
    const openUrl = vi.fn();
    const body = "第一段结论。\n\n详见 `src/app.ts`。\n";
    let seq = 1;
    const emit = (ev: Record<string, unknown>) => {
      reduceSessionView(view, {
        time: "2026-11-26T10:00:00.000Z",
        ...(ev.durable === true ? { seq: seq++ } : {}),
        ...ev,
      } as unknown as RuntimeEvent);
    };

    emit({ type: "turn.started", durable: true, turnId: "t1", payload: { turnIndex: 1 } });
    emit({
      type: "message.user",
      durable: true,
      turnId: "t1",
      payload: { messageId: "u1", content: [{ type: "text", text: "文件链接测试" }] },
    });
    emit({
      type: "message.assistant.delta",
      turnId: "t1",
      payload: { messageId: "m1", kind: "text", delta: body },
    });

    const { container, rerender } = render(
      <Conversation
        session={session}
        view={view}
        openUrl={openUrl}
        cwd="Z:/project"
        subscribeEvents={() => () => undefined}
        images={images}
        fileLinks={fileLinks}
        busy
      />,
    );
    // 流式期间不链接化
    expect(container.querySelector(".file-ref-link")).toBeNull();

    emit({
      type: "message.assistant",
      durable: true,
      turnId: "t1",
      payload: {
        messageId: "m1",
        content: [{ type: "text", text: body }],
        toolCalls: [],
        model: { provider: "fake", model: "fake-1" },
        finishReason: "stop",
      },
    });
    emit({
      type: "turn.completed",
      durable: true,
      turnId: "t1",
      payload: {
        turnIndex: 1,
        reason: "done",
        steps: 1,
        usage: { inputTokens: 1, outputTokens: 2 },
      },
    });

    rerender(
      <Conversation
        session={session}
        view={view}
        openUrl={openUrl}
        cwd="Z:/project"
        subscribeEvents={() => () => undefined}
        images={images}
        fileLinks={fileLinks}
        busy={false}
      />,
    );

    const fileLink = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(".file-ref-link");
      if (!el) throw new Error("waiting for file ref link");
      return el;
    });
    fireEvent.click(fileLink);
    expect(fileLinks.open).toHaveBeenCalledWith("Z:/project/src/app.ts", undefined, {
      endLine: undefined,
    });

    fireEvent.click(screen.getByRole("button", { name: "复制回复" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(body));
  });
});
