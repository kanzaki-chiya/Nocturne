import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionView, reduceSessionView, type RuntimeEvent } from "@nocturne/core/protocol";
import type { RpcSession } from "@nocturne/rpc/client";

import { Conversation, Markdown } from "../src/Conversation";
import { createAttachmentImageSource } from "../src/attachment-images";

afterEach(() => {
  cleanup();
});

const openUrl = vi.fn();

describe("会话公式渲染（ADR-0126 §2/§3/§4，真实 katex）", () => {
  it("行内公式用 katex.render 在容器内直接构建 DOM（含 MathML）", async () => {
    const { container } = render(<Markdown text={"行内 $x^2$ 结束"} openUrl={openUrl} />);
    await waitFor(() => {
      expect(container.querySelector(".math-inline .katex")).not.toBeNull();
    });
    const inline = container.querySelector(".math-inline");
    expect(inline?.querySelector(".katex-mathml math")).not.toBeNull();
    // 排版产物在容器元素内（render 直建 DOM），不是注入的 HTML 字符串
    expect(inline?.textContent).not.toContain("$x^2$");
    expect(container.querySelector(".math-src")).toBeNull();
  });

  it("块级公式以 display 模式排版并居中滚动容器包裹", async () => {
    const { container } = render(
      <Markdown text={"$$\\sum_{i=1}^{n} k = \\frac{n(n+1)}{2}$$"} openUrl={openUrl} />,
    );
    await waitFor(() => {
      expect(container.querySelector(".math-display .katex-display")).not.toBeNull();
    });
    expect(container.querySelector(".math-display .katex-mathml math")).not.toBeNull();
  });

  it("\\(…\\) 行内公式排版且反斜杠命令生效", async () => {
    const { container } = render(<Markdown text={"前提 \\(\\delta_L\\) 成立"} openUrl={openUrl} />);
    await waitFor(() => {
      expect(container.querySelector(".math-inline .katex")).not.toBeNull();
    });
    // \delta 渲染为小写希腊字母（MathML 文本）
    expect(container.querySelector(".math-inline")?.textContent).toContain("δ");
  });

  it("无效公式只回退本段为源码（错误色等宽、含定界符），前后公式正常排版", async () => {
    const { container } = render(
      <Markdown
        text={"前文 $x^2$ 正常，$\\frac{a}{$ 失效，后文 $y_1$ 不受影响"}
        openUrl={openUrl}
      />,
    );
    await waitFor(() => {
      expect(container.querySelectorAll(".math-inline .katex").length).toBe(2);
    });
    const bad = container.querySelector(".math-bad");
    expect(bad).not.toBeNull();
    expect(bad?.textContent).toBe("$\\frac{a}{$");
    // 回退段没有排版产物
    const badWrap = bad?.closest(".math-inline");
    expect(badWrap?.querySelector(".katex")).toBeNull();
    // 前后两段的 katex 结构完好
    const rendered = container.querySelectorAll(".math-inline");
    expect(rendered.length).toBe(3);
  });

  it("未闭合公式按源码原样显示，反斜杠不丢", () => {
    const { container } = render(
      <Markdown text={"前提 \\(\\delta_L,\\delta_R 还是"} openUrl={openUrl} streaming />,
    );
    const paragraph = container.querySelector(".conversation-markdown p");
    expect(paragraph?.textContent).toContain("\\(\\delta_L,\\delta_R 还是");
    expect(container.querySelector(".katex")).toBeNull();
    expect(container.querySelector(".math-bad")).toBeNull();
  });

  it("流式闭合后同位置排版为公式", async () => {
    const openUrlFn = vi.fn();
    const { container, rerender } = render(
      <Markdown text={"上界：$$\\sum_{i=1}^n"} openUrl={openUrlFn} streaming />,
    );
    expect(container.querySelector(".conversation-markdown")?.textContent).toContain(
      "$$\\sum_{i=1}^n",
    );
    expect(container.querySelector(".katex")).toBeNull();

    rerender(<Markdown text={"上界：$$\\sum_{i=1}^n$$"} openUrl={openUrlFn} streaming />);
    await waitFor(() => {
      expect(container.querySelector(".math-display .katex")).not.toBeNull();
    });
  });

  it("金额与普通美元文本不触发排版", async () => {
    const { container } = render(
      <Markdown text={"预算从 $5 到 $20 元，按 $3/小时 计费"} openUrl={openUrl} />,
    );
    // 给潜在加载留一个宏任务周期
    await waitFor(() => {
      expect(container.querySelector(".conversation-markdown p")?.textContent).toContain("$5");
    });
    expect(container.querySelector(".katex")).toBeNull();
    expect(container.querySelector(".math-inline")).toBeNull();
    expect(container.querySelector(".math-src")).toBeNull();
  });

  it("行内代码里的定界符保持代码原样", () => {
    const { container } = render(
      <Markdown text={"配置项写成 `$\\alpha$` 时原样保留"} openUrl={openUrl} />,
    );
    expect(container.querySelector("code")?.textContent).toBe("$\\alpha$");
    expect(container.querySelector(".math-inline")).toBeNull();
  });

  it("整条消息复制得到原始 Markdown（含定界符原文）", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const session = {
      id: "math-copy",
      resolveFiles: vi.fn(() => Promise.resolve([])),
      readAttachment: vi.fn(() =>
        Promise.resolve({ data: new Uint8Array(), mimeType: "text/plain", bytes: 0 }),
      ),
      respondPermission: vi.fn(() => Promise.resolve()),
      respondSubagentPermission: vi.fn(() => Promise.resolve()),
      respondQuestion: vi.fn(() => Promise.resolve()),
    } as unknown as RpcSession;
    const body = "推导 $x^2$ 如下：\n\n$$\\sum_{i=1}^n k$$\n\n以上。";

    const view = createSessionView();
    let seq = 1;
    const emit = (ev: Record<string, unknown>) => {
      reduceSessionView(view, {
        time: "2026-11-29T10:00:00.000Z",
        ...(ev.durable === true ? { seq: seq++ } : {}),
        ...ev,
      } as unknown as RuntimeEvent);
    };
    emit({ type: "turn.started", durable: true, turnId: "t1", payload: { turnIndex: 1 } });
    emit({
      type: "message.user",
      durable: true,
      turnId: "t1",
      payload: { messageId: "u1", content: [{ type: "text", text: "复制测试" }] },
    });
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

    render(
      <Conversation
        session={session}
        view={view}
        openUrl={openUrl}
        cwd="Z:/project"
        subscribeEvents={() => () => undefined}
        images={createAttachmentImageSource()}
        busy={false}
      />,
    );

    const { fireEvent, screen } = await import("@testing-library/react");
    fireEvent.click(screen.getByRole("button", { name: "复制回复" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(body));
  });
});
