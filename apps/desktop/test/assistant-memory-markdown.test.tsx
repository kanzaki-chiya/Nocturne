import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatMemoryQuoteLine, type DurableEvent } from "@nocturne/core/protocol";

import { Markdown } from "../src/Conversation";
import { buildTimeline } from "../src/assistant-ui";
import { decideNotification, NOTIFY_DEFAULTS, sessionMarkFor } from "../src/notify";

afterEach(cleanup);

describe("助理整理记忆的原话 Markdown 渲染（第 13 条）与事件静默（第 20 条）", () => {
  it("带 *、<、反引号、链接、公式、转义符的原话经共用 Markdown 组件渲染后与原文逐字一致", () => {
    const quotes = [
      "以后不要用 *斜体* 或 **粗体**，也别写 _下划线_ 和 ~~删除线~~",
      "报错里有 <script>alert(1)</script> 和 a < b > c",
      "运行 `pnpm test` 或者 ```echo hi``` 都可以",
      "文档看 [官网](https://example.com/docs) 或 https://example.com/a?x=1&y=2 和 www.example.com",
      "邮箱是 alice@example.com，本地路径 C:\\Users\\test\\file.txt",
      "公式原文是 $x^2 + y^2$ 以及 \\(a+b\\) 和 \\[c+d\\]",
      "表格符号 a | b | c 和 ![图片](https://example.com/a.png)",
      "1. 第一项 - 不是列表 # 不是标题",
    ];
    const body = [
      "偏好与原话测试结论",
      "",
      "## 原话",
      "",
      ...quotes.map((q) => formatMemoryQuoteLine("2026-12-26", q)),
    ].join("\n");

    const openUrl = vi.fn();
    const { container } = render(<Markdown text={body} openUrl={openUrl} />);

    const items = [...container.querySelectorAll("li")].map((li) => li.textContent ?? "");
    expect(items.length).toBe(quotes.length);
    for (let i = 0; i < quotes.length; i += 1) {
      expect(items[i]).toBe(`2026-12-26：${quotes[i]}`);
    }
    // 不应渲染成链接、强调、行内代码或数学公式
    expect(container.querySelectorAll("a").length).toBe(0);
    expect(container.querySelectorAll("em, strong, del, code").length).toBe(0);
  });

  it("assistant.memory_consolidated 不触发桌面通知、未读留痕或时间线条目", () => {
    const ev: DurableEvent = {
      type: "assistant.memory_consolidated",
      sessionId: "asst-s1",
      seq: 5,
      time: "2026-12-26T08:00:00.000Z",
      payload: {
        through: { sessionId: "asst-s1", seq: 4 },
        saved: ["briefing-time"],
        deleted: [],
        rejected: 0,
        usage: { inputTokens: 100, outputTokens: 20 },
        model: "fake/fake-1",
      },
    };
    expect(sessionMarkFor(ev)).toBeNull();
    expect(
      decideNotification({
        event: ev,
        prefs: NOTIFY_DEFAULTS,
        live: true,
        watching: false,
        session: { title: "助理" },
        assistant: { name: "助理" },
      }),
    ).toBeNull();
    const timeline = buildTimeline({
      entries: [],
      records: [],
      now: new Date("2026-12-26T09:00:00.000Z"),
    });
    expect(timeline.before.size).toBe(0);
    expect(timeline.tail).toEqual([]);
  });
});
