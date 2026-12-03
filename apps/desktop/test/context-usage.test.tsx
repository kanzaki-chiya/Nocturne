import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRuntime, FakeProvider } from "@nocturne/core";
import { createSessionView, type SessionView } from "@nocturne/core/protocol";
import type { ContextSummary, RpcSession } from "@nocturne/rpc/client";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextPanel, contextRows, contextSourceLabel, segmentWidths } from "../src/context-panel";
import { ContextUsage } from "../src/ContextUsage";

afterEach(cleanup);

const context: ContextSummary = {
  report: {
    sections: [
      { name: "system", source: "v1", chars: 1600, estimatedTokens: 400 },
      {
        name: "history",
        source: "8 条消息",
        chars: 4000,
        estimatedTokens: 1000,
        breakdown: {
          user: { chars: 400, estimatedTokens: 100 },
          assistant: { chars: 800, estimatedTokens: 200 },
          tool: { chars: 2400, estimatedTokens: 600 },
          summary: { chars: 400, estimatedTokens: 100 },
        },
      },
    ],
    totalChars: 5600,
    estimatedTokens: 1400,
    budgetTokens: 10000,
  },
  overBudget: false,
  mustCompact: false,
};

function fixture() {
  const api = {
    id: "session-one",
    describeContext: vi.fn(async () => context),
    readExternalQuota: vi.fn<RpcSession["readExternalQuota"]>().mockResolvedValue(null),
    readAttachment: vi
      .fn<RpcSession["readAttachment"]>()
      .mockRejectedValue(new Error("附件文件缺失")),
  };
  return {
    api,
    session: api as unknown as RpcSession,
    view: createSessionView(),
  };
}

function externalView(view: SessionView): SessionView {
  return {
    ...view,
    meta: {
      cwd: "",
      workspaceRoot: "",
      formatVersion: 1,
      nocturneVersion: "test",
      agent: { recipe: "antigravity" },
    },
    externalContextUsage: { used: 100, size: 200 },
  };
}

const quotaGroups = [
  {
    name: "Gemini",
    models: ["Gemini 4 Hydrogen"],
    windows: [
      { label: "每周", remainingPercent: 92 },
      { label: "每月", remainingPercent: 42 },
      { label: "5 小时", remainingPercent: 100 },
      { label: "每日", remainingPercent: 70 },
    ],
  },
  {
    name: "Claude 和 GPT",
    models: ["Claude Sonnet 5.5"],
    windows: [{ label: "5 小时", remainingPercent: 100 }],
  },
];

describe("外部订阅额度", () => {
  it("每组占一个分段，5 小时和每周在前，其他窗口保持返回顺序", async () => {
    const f = fixture();
    f.api.readExternalQuota.mockResolvedValue({ groups: quotaGroups });
    render(<ContextUsage session={f.session} view={externalView(f.view)} panel="context" />);
    const gemini = await screen.findByRole("region", { name: "Gemini" });
    const claude = screen.getByRole("region", { name: "Claude 和 GPT" });
    expect(gemini).toBe(screen.getByText("上下文用量").parentElement?.nextElementSibling);
    expect(claude).toBe(gemini.nextElementSibling);
    expect(screen.getByText("累计 0 tokens").parentElement).toBe(claude.nextElementSibling);
    expect(within(gemini).getAllByRole("progressbar")).toEqual(
      ["5 小时", "每周", "每月", "每日"].map((label) =>
        within(gemini).getByRole("progressbar", { name: `Gemini ${label}` }),
      ),
    );
    expect(within(claude).getByRole("progressbar", { name: "Claude 和 GPT 5 小时" })).toBeTruthy();
  });

  it.each([
    ["cLaUdE sOnNeT 5.5", ["Claude 和 GPT", "Gemini"]],
    ["Claude Sonnet", ["Gemini", "Claude 和 GPT"]],
  ])("按当前模型显示名完整匹配分组（%s）", async (externalModelName, names) => {
    const f = fixture();
    f.api.readExternalQuota.mockResolvedValue({ groups: quotaGroups });
    render(
      <ContextUsage
        session={f.session}
        view={externalView(f.view)}
        externalModelName={externalModelName}
        panel="context"
      />,
    );
    await screen.findByRole("region", { name: "Gemini" });
    expect(screen.getAllByRole("region")).toEqual(
      names.map((name) => screen.getByRole("region", { name })),
    );
  });

  it("用固定本地时区显示当天、今年和跨年的未来重置时间", async () => {
    vi.stubEnv("TZ", "Asia/Shanghai");
    vi.setSystemTime(new Date("2026-12-04T01:00:00Z"));
    try {
      const f = fixture();
      f.api.readExternalQuota.mockResolvedValue({
        groups: [
          {
            name: "Gemini",
            windows: [
              { label: "5 小时", remainingPercent: 100, resetsAt: "2026-12-04T10:04:00Z" },
              { label: "每周", remainingPercent: 92, resetsAt: "2026-12-08T10:04:50Z" },
              { label: "跨年", remainingPercent: 100, resetsAt: "2026-12-31T16:00:00Z" },
              { label: "已过期", remainingPercent: 100, resetsAt: "2026-12-04T00:00:00Z" },
              { label: "无重置时间", remainingPercent: 100 },
            ],
          },
        ],
      });
      render(<ContextUsage session={f.session} view={externalView(f.view)} panel="context" />);
      await screen.findByText("18:04 重置");
      expect(screen.getByText("12月8日 18:04 重置")).toBeTruthy();
      expect(screen.getByText("2027年1月1日 00:00 重置")).toBeTruthy();
      expect(screen.getAllByText(/重置$/, { selector: "time" })).toHaveLength(3);
      expect(screen.getByRole("progressbar", { name: "Gemini 已过期" })).toBeTruthy();
      expect(screen.getByRole("progressbar", { name: "Gemini 无重置时间" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it("不足 10% 时百分比和进度条使用警告样式，恰好 10% 时沿用默认样式", async () => {
    const f = fixture();
    f.api.readExternalQuota.mockResolvedValue({
      groups: [
        {
          name: "Gemini",
          windows: [
            { label: "5 小时", remainingPercent: 9.9 },
            { label: "每周", remainingPercent: 10 },
          ],
        },
      ],
    });
    render(<ContextUsage session={f.session} view={externalView(f.view)} panel="context" />);
    const low = await screen.findByRole("progressbar", {
      name: "Gemini 5 小时",
      value: { now: 9.9 },
    });
    const boundary = screen.getByRole("progressbar", { name: "Gemini 每周", value: { now: 10 } });
    expect(low.parentElement?.classList.contains("context-quota-low")).toBe(true);
    expect(boundary.parentElement?.classList.contains("context-quota-low")).toBe(false);
    expect(low.parentElement?.querySelector(".context-quota-remaining")?.textContent).toBe(
      "剩余 10%",
    );
    expect(low.firstElementChild?.getAttribute("style")).toBe("width: 9.9%;");
  });
});

describe("上下文 breakdown", () => {
  it("打开外部会话弹层时显示额度，空结果省略，普通会话不查询", async () => {
    const f = fixture();
    const local = render(<ContextUsage session={f.session} view={f.view} panel="context" />);
    expect(f.api.readExternalQuota).not.toHaveBeenCalled();
    local.unmount();

    const view = externalView(f.view);
    f.api.readExternalQuota.mockResolvedValueOnce({
      groups: [{ name: "Gemini", windows: [{ label: "每周", remainingPercent: 72 }] }],
    });
    const mounted = render(<ContextUsage session={f.session} view={view} panel="context" />);
    await screen.findByText("剩余 72%");
    expect(screen.getByRole("region", { name: "Gemini" })).toBeTruthy();
    view.lastTurn = {
      turnIndex: 1,
      reason: "done",
      steps: 0,
      usage: { inputTokens: 0, outputTokens: 0 },
      recovered: false,
    };
    mounted.rerender(<ContextUsage session={f.session} view={view} panel="context" />);
    await waitFor(() => expect(screen.queryByText("剩余 72%")).toBeNull());
    expect(f.api.readExternalQuota).toHaveBeenCalledTimes(2);
  });

  it("回放增长不查上下文，结束只查一次；实时变化 single-flight 后补拉", async () => {
    // 飞行中的多次条目变化只合成一次 describeContext，不并发发出旧请求。
    const f = fixture();
    const pending: ((value: ContextSummary) => void)[] = [];
    f.api.describeContext.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    const ui = (replaying: boolean) => (
      <ContextUsage session={f.session} view={f.view} replaying={replaying} />
    );
    const mounted = render(ui(true));
    for (let i = 0; i < 4; i++) {
      f.view.entries.push({} as SessionView["entries"][number]);
      mounted.rerender(ui(true));
    }
    expect(f.api.describeContext).not.toHaveBeenCalled();
    mounted.rerender(ui(false));
    expect(f.api.describeContext).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 4; i++) {
      f.view.entries.push({} as SessionView["entries"][number]);
      mounted.rerender(ui(false));
    }
    expect(f.api.describeContext).toHaveBeenCalledTimes(1);
    await act(async () => pending.shift()?.(context));
    expect(f.api.describeContext).toHaveBeenCalledTimes(2);
    await act(async () => pending.shift()?.(context));
    expect(f.api.describeContext).toHaveBeenCalledTimes(2);
  });

  it("切换会话后旧上下文响应不能覆盖新会话", async () => {
    // 旧会话晚到的响应必须被会话身份丢弃，不能写入当前状态栏。
    const a = fixture(),
      b = fixture();
    let finish: ((value: ContextSummary) => void) | undefined;
    a.api.describeContext.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const mounted = render(<ContextUsage session={a.session} view={a.view} />);
    mounted.rerender(<ContextUsage session={b.session} view={b.view} />);
    await waitFor(() => expect(b.api.describeContext).toHaveBeenCalledTimes(1));
    await act(async () =>
      finish?.({ ...context, report: { ...context.report, estimatedTokens: 999999 } }),
    );
    expect(screen.queryByText(/999,999/)).toBeNull();
  });
  it("四类来自 history.breakdown，历史总量不重复进入堆叠条", () => {
    const { container } = render(<ContextPanel context={context} />);
    for (const [label, tokens] of [
      ["用户消息", "100"],
      ["助手回答", "200"],
      ["工具调用与结果", "600"],
      ["压缩摘要", "100"],
    ] as const) {
      const row = screen.getByText(label).closest("div");
      if (row === null) throw new Error("缺少历史明细行");
      expect(row.textContent).toContain(tokens);
    }
    expect(screen.getByText("1,400 / 10,000 tokens（14%）")).toBeTruthy();
    expect(screen.getByText("8 条消息")).toBeTruthy();
    expect(screen.queryByText("/compact")).toBeNull();
    const segments = Array.from(container.querySelectorAll<HTMLElement>("[data-segment]"));
    expect(segments.map((segment) => segment.dataset.segment)).toEqual([
      "system",
      "history-user",
      "history-assistant",
      "history-tool",
      "history-summary",
    ]);
    const totalWidth = segments.reduce(
      (sum, segment) => sum + Number.parseFloat(segment.style.width),
      0,
    );
    expect(totalWidth).toBeCloseTo(14);
    expect(
      contextRows(context.report)
        .filter((row) => !row.group)
        .reduce((sum, row) => sum + row.tokens, 0),
    ).toBe(1400);
  });

  it("总量大于明细时补一行其他，明细更大时不改各项数字", () => {
    const bigger = {
      ...context,
      report: { ...context.report, estimatedTokens: 5000, unattributedTokens: 3600 },
    };
    render(<ContextPanel context={bigger} />);
    const row = screen.getByText("其他").closest("div");
    expect(row?.textContent).toContain("3,600");
    expect(
      contextRows(bigger.report)
        .filter((item) => !item.group)
        .reduce((sum, item) => sum + item.tokens, 0),
    ).toBe(5000);

    const smaller = {
      ...context,
      report: { ...context.report, estimatedTokens: 100 },
    };
    cleanup();
    render(<ContextPanel context={smaller} />);
    expect(screen.queryByText("其他")).toBeNull();
    expect(screen.getByText("用户消息").closest("div")?.textContent).toContain("100");
    expect(screen.getByText("工具调用与结果").closest("div")?.textContent).toContain("600");
  });

  it("堆叠条总长跟总量占预算的比例走，明细之和不同也不影响", () => {
    const fill = (estimatedTokens: number, budgetTokens: number) => {
      const report = { ...context.report, estimatedTokens, budgetTokens };
      return [...segmentWidths(report, contextRows(report)).values()].reduce((a, b) => a + b, 0);
    };
    expect(fill(5000, 10000)).toBeCloseTo(50);
    expect(fill(20000, 10000)).toBeCloseTo(100);
    expect(fill(1400, 0)).toBeCloseTo(100);
  });

  it("摘要处的子目录说明显示为独立统计行，来源位于悬停提示", () => {
    const { container } = render(
      <ContextPanel
        context={{
          ...context,
          report: {
            ...context.report,
            sections: [
              {
                name: "subdirInstructions",
                source: "pkg/a/AGENTS.md",
                chars: 160,
                estimatedTokens: 40,
              },
              ...context.report.sections,
            ],
          },
        }}
      />,
    );
    const label = screen.getByText("子目录说明");
    expect(label.getAttribute("title")).toBe("pkg/a/AGENTS.md");
    expect(label.closest("div")?.textContent).toContain("40");
    expect(container.querySelectorAll('[data-segment="subdirInstructions"]')).toHaveLength(1);
  });

  it("项目说明和环境的路径只在悬停提示里", () => {
    render(
      <ContextPanel
        context={{
          ...context,
          report: {
            ...context.report,
            sections: [
              { name: "instructions", source: "Z:/a/AGENTS.md", chars: 8, estimatedTokens: 2 },
              { name: "environment", source: "Z:/a", chars: 8, estimatedTokens: 2 },
            ],
          },
        }}
      />,
    );
    expect(screen.queryByText("Z:/a/AGENTS.md")).toBeNull();
    expect(screen.queryByText("Z:/a")).toBeNull();
    expect(screen.getByText("项目说明").getAttribute("title")).toBe("Z:/a/AGENTS.md");
    expect(screen.getByText("环境").getAttribute("title")).toBe("Z:/a");
  });

  it("没有 breakdown 时只展示真实历史总数，不伪造四类数据", () => {
    const legacy: ContextSummary = {
      ...context,
      report: {
        ...context.report,
        sections: [{ name: "history", source: "旧报告", chars: 4000, estimatedTokens: 1000 }],
      },
    };
    const { container } = render(<ContextPanel context={legacy} />);
    expect(screen.getByText("对话历史")).toBeTruthy();
    expect(screen.getByText("1,000")).toBeTruthy();
    expect(screen.queryByText("用户消息")).toBeNull();
    expect(container.querySelector('[data-segment="history"]')).not.toBeNull();
    expect(container.querySelector('[data-segment="history-user"]')).toBeNull();
  });

  it("四类为零仍保留明细；零预算和零总数不会生成 NaN/Infinity", () => {
    const zero: ContextSummary = {
      ...context,
      report: {
        totalChars: 0,
        estimatedTokens: 0,
        budgetTokens: 0,
        sections: [
          {
            name: "history",
            source: "0 条",
            chars: 0,
            estimatedTokens: 0,
            breakdown: {
              user: { chars: 0, estimatedTokens: 0 },
              assistant: { chars: 0, estimatedTokens: 0 },
              tool: { chars: 0, estimatedTokens: 0 },
              summary: { chars: 0, estimatedTokens: 0 },
            },
          },
        ],
      },
    };
    const { container } = render(<ContextPanel context={zero} />);
    expect(screen.getByText("0 / 0 tokens（无可用预算）")).toBeTruthy();
    expect(screen.getByText("压缩摘要")).toBeTruthy();
    expect(container.innerHTML).not.toMatch(/NaN|Infinity/);
    for (const segment of container.querySelectorAll<HTMLElement>("[data-segment]"))
      expect(segment.style.width).toBe("0%");
  });

  it("图片用报告计数与 token，默认模型预算有明确说明", () => {
    const images: ContextSummary = {
      ...context,
      overBudget: true,
      report: {
        ...context.report,
        estimatedTokens: 3000,
        images: { count: 1, estimatedTokens: 1600 },
        modelDefaults: { contextWindow: true, maxOutputTokens: true },
      },
    };
    render(<ContextPanel context={images} />);
    expect(screen.getByText("1 张")).toBeTruthy();
    expect(screen.getByText("1,600")).toBeTruthy();
    expect(screen.getByText("已超出输入预算")).toBeTruthy();
    expect(screen.getByText(/模型未声明上下文长度/)).toBeTruthy();
    expect(screen.getByText(/模型未声明输出上限/)).toBeTruthy();
  });

  it("明细大于总量时面板显示的行之和等于总量", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nct-desktop-ctx-scale-"));
    vi.stubEnv("NOCTURNE_HOME", dir);
    let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
    try {
      runtime = await createRuntime({
        cwd: dir,
        sessionsDir: path.join(dir, "sessions"),
        providers: [
          new FakeProvider({
            scripts: [
              [
                { type: "text_delta", text: "答".repeat(800) },
                { type: "usage", usage: { inputTokens: 120, outputTokens: 30 } },
              ],
            ],
          }),
        ],
      });
      const session = await runtime.createSession({ model: "fake/fake-1" });
      await session.submit({ text: "问".repeat(400) });
      const summary = session.describeContext();
      expect(summary.report.estimatedTokens).toBe(150);
      const { container } = render(<ContextPanel context={summary} />);
      expect(screen.queryByText("其他")).toBeNull();
      const parseNum = (el: Element | null) => Number((el?.textContent ?? "").replaceAll(",", ""));
      const leafRows = Array.from(
        container.querySelectorAll(".context-details > div:not(.context-group) > dd"),
      );
      const leafSum = leafRows.reduce((sum, dd) => sum + parseNum(dd), 0);
      expect(leafSum).toBe(150);
      const groupTokens = parseNum(
        container.querySelector(".context-details > div.context-group > dd"),
      );
      const nestedSum = Array.from(
        container.querySelectorAll(".context-details > div.context-nested > dd"),
      ).reduce((sum, dd) => sum + parseNum(dd), 0);
      expect(nestedSum).toBe(groupTokens);
    } finally {
      await runtime?.close();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("contextSourceLabel", () => {
  it("已知来源翻译成中文，其余原样返回（路径按主目录缩写）", () => {
    expect(contextSourceLabel("nocturne base prompt")).toBe("");
    expect(contextSourceLabel("会话技能目录")).toBe("");
    expect(contextSourceLabel("custom base prompt")).toBe("自定义提示词");
    expect(contextSourceLabel("3 tools")).toBe("3 个工具");
    expect(contextSourceLabel("15 tools（MCP 按需，65 个工具未列出）")).toBe(
      "15 个工具（MCP 按需，65 个工具未列出）",
    );
    expect(contextSourceLabel("8 items")).toBe("8 项");
    expect(contextSourceLabel("2 entries")).toBe("2 条");
    expect(contextSourceLabel("3 notes")).toBe("3 条");
    expect(contextSourceLabel("C:\\Users\\me\\proj\\file.ts", "C:/Users/me")).toBe(
      "~\\proj\\file.ts",
    );
    expect(contextSourceLabel("任意其他来源")).toBe("任意其他来源");
  });
});

describe("上下文圆环", () => {
  it("打开、Esc 和外部点击关闭后焦点回到圆环", async () => {
    const f = fixture();
    render(<ContextUsage session={f.session} view={f.view} />);
    const ring = await screen.findByRole("button", { name: "上下文用量 14%" });
    fireEvent.click(ring);
    const dialog = screen.getByRole("dialog", { name: "上下文用量" });
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(ring);
    fireEvent.click(ring);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(ring);
  });
  it("累计用量包含进行中步骤，缓存缺失显示横线", async () => {
    const f = fixture();
    f.view.usage = { inputTokens: 1200, outputTokens: 200, cacheReadTokens: 1080 };
    render(<ContextUsage session={f.session} view={f.view} />);
    fireEvent.click(await screen.findByRole("button", { name: "上下文用量 14%" }));
    expect(screen.getByText("累计 1,400 tokens")).toBeTruthy();
    expect(screen.getByText("缓存 90%")).toBeTruthy();
  });

  it("上下文面板固定在圆环上方 8px、右边与圆环对齐，并在窄窗口下限制最大宽度防止超出左侧", async () => {
    const f = fixture();
    const origW = window.innerWidth;
    const origH = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { value: 900, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 700, configurable: true });
    try {
      const { container } = render(
        <div className="cbox">
          <div className="tb">
            <ContextUsage session={f.session} view={f.view} />
          </div>
        </div>,
      );
      const cbox = container.querySelector(".cbox") as HTMLElement;
      const ring = await screen.findByRole("button", { name: "上下文用量 14%" });
      cbox.getBoundingClientRect = () =>
        ({ top: 580, left: 100, right: 860, bottom: 688, width: 760, height: 108 }) as DOMRect;
      ring.getBoundingClientRect = () =>
        ({ top: 650, left: 720, right: 748, bottom: 678, width: 28, height: 28 }) as DOMRect;

      fireEvent.click(ring);
      const dialog = screen.getByRole("dialog", { name: "上下文用量" });
      expect(dialog.style.position).toBe("fixed");
      expect(dialog.style.bottom).toBe("58px"); // 700 - 650 + 8
      expect(dialog.style.right).toBe("152px"); // 900 - 748
      expect(dialog.style.maxWidth).toBe("740px"); // 748 - 8，右侧对齐且不超出窗口左边

      Object.defineProperty(window, "innerWidth", { value: 320, configurable: true });
      ring.getBoundingClientRect = () =>
        ({ top: 650, left: 172, right: 200, bottom: 678, width: 28, height: 28 }) as DOMRect;
      fireEvent(window, new Event("resize"));
      expect(dialog.style.right).toBe("120px");
      expect(dialog.style.maxWidth).toBe("192px");
    } finally {
      Object.defineProperty(window, "innerWidth", { value: origW, configurable: true });
      Object.defineProperty(window, "innerHeight", { value: origH, configurable: true });
    }
  });
});
