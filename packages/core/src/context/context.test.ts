import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import type { DurableEvent, HistoryEntry, ImageAttachment } from "../protocol/index.js";
import { formatNoteBlock, formatTodoBlock } from "../protocol/index.js";
import type { ModelInfo, ModelMessage, ModelRequest } from "../provider/index.js";
import {
  attachmentsToLoad,
  buildContext,
  buildSummaryRequest,
  chooseSummaryBoundary,
  closedBoundaries,
  estimateTokens,
  compactionCutoffs,
  inputBudgetTokens,
  projectedTokens,
  renderTranscript,
  retentionBoundary,
  retentionTokens,
} from "./index.js";
import type { BuildContextInput } from "./index.js";
import { scaleLargestRemainder } from "./build.js";

const model: ModelInfo = {
  ref: { provider: "test", model: "m1" },
  contextWindow: 100_000,
  maxOutputTokens: 8_000,
  capabilities: {
    toolCalls: true,
    parallelToolCalls: true,
    reasoning: "none",
    imageInput: false,
    promptCache: false,
    editTool: "edit",
  },
};

const baseInput = (over: Partial<BuildContextInput> = {}): BuildContextInput => ({
  history: [],
  model,
  tools: [
    {
      name: "read",
      description: "read a file",
      inputSchema: { type: "object" },
    },
  ],
  instructions: { project: [] },
  environment: {
    os: "Windows 11",
    shell: "pwsh",
    cwd: "C:\\ws",
    workspaceRoot: "C:\\ws",
    sessionDate: "2025-01-01",
  },
  ...over,
});

describe("buildContext", () => {
  it("保留边界的局部 token 缓存与逐候选重算等价（取整、工具配对、note、图片、压缩）", () => {
    // 覆盖同一内容块在多个候选尾部中的复用：中文/emoji 与 ASCII 的取整、
    // 工具参数 JSON、note 文本、图片占位/固定 token，以及 prune/summary 边界。
    const history: HistoryEntry[] = [];
    const events: DurableEvent[] = [];
    const event = (seq: number, type: string, payload: unknown) => {
      events.push({
        seq,
        type,
        payload,
        sessionId: "s",
        turnId: "t",
        time: "2026-01-01",
      } as DurableEvent);
    };
    for (let i = 0; i < 30; i++) {
      const seq = i * 5 + 1;
      history.push({
        kind: "assistant",
        seq,
        turnId: "t",
        messageId: `m${i}`,
        model: model.ref,
        content: [{ type: "text", text: "中a😀".repeat(i + 1) }],
        toolCalls: [{ callId: `c${i}`, name: "read", input: { n: i } }],
        usage: undefined,
        finishReason: "tool_calls",
      });
      event(seq, "message.assistant", { toolCalls: [{ callId: `c${i}` }] });
      history.push({ kind: "note", seq: seq + 1, turnId: "t", text: "延迟 note!" });
      history.push({
        kind: "tool",
        seq: seq + 2,
        turnId: "t",
        callId: `c${i}`,
        name: "read",
        status: "ok",
        modelContent: "短x".repeat(100 + i),
        attachments: Array.from({ length: 2 }, (_, n) => ({
          type: "image" as const,
          bytes: 10,
          source: "read" as const,
          file: `img-${n}.png`,
          mimeType: "image/png" as const,
          sha256: `${i}-${n}`,
        })),
      });
      event(seq + 2, "tool.completed", { callId: `c${i}` });
      if (i === 10)
        history.push({
          kind: "compaction",
          seq: seq + 3,
          turnId: undefined,
          compactKind: "prune",
          throughSeq: seq - 5,
          summary: undefined,
        });
      if (i === 20)
        history.push({
          kind: "compaction",
          seq: seq + 3,
          turnId: undefined,
          compactKind: "summary",
          throughSeq: seq - 5,
          summary: "摘要",
        });
    }
    for (const source of [
      history,
      history.filter((e) => e.kind !== "compaction"),
      history.filter((e) => e.kind !== "compaction" || e.compactKind !== "summary"),
    ])
      for (const imageInput of [false, true])
        for (const contextWindow of [1500, 10000, 100000]) {
          const m = {
            ...model,
            contextWindow,
            capabilities: { ...model.capabilities, imageInput },
          };
          const { summaryThrough } = compactionCutoffs(source);
          const candidates = closedBoundaries(events).filter(
            (b) =>
              b > summaryThrough &&
              source.some((e) => e.kind !== "compaction" && e.seq > summaryThrough && e.seq <= b),
          );
          const cache = new Map<string, number>();
          for (const boundary of candidates) {
            const tail = source.filter(
              (e) => e.seq > boundary && (e.kind !== "compaction" || e.compactKind === "prune"),
            );
            expect(projectedTokens(tail, m, undefined, undefined, cache)).toBe(
              projectedTokens(tail, m),
            );
          }
          const expected =
            candidates.find(
              (b) =>
                projectedTokens(
                  source.filter(
                    (e) => e.seq > b && (e.kind !== "compaction" || e.compactKind === "prune"),
                  ),
                  m,
                ) <= retentionTokens(inputBudgetTokens(m)),
            ) ?? candidates.at(-1);
          expect(retentionBoundary(events, source, m)).toBe(expected);
        }
  });
  it("压缩后的清单独立进入模型请求并计入预算，清空后撤去", () => {
    const todos = [{ text: "当前任务", status: "in_progress" as const }];
    const plain = buildContext(baseInput({ history: [] }));
    const built = buildContext(baseInput({ history: [], todos }));
    // ADR-0028 2026-10-11 修订：只追加，缺失时在最前独立注入，全部可缓存
    expect(built.request.system).toEqual(plain.request.system);
    expect(built.request.messages).toHaveLength(1);
    const first = built.request.messages[0];
    expect(first?.role).toBe("user");
    expect(first?.role === "user" ? first.content.at(0) : undefined).toMatchObject({
      text: expect.stringContaining('"当前任务"'),
    });
    expect(built.request.cachePrefix?.messages).toBe(built.request.messages.length);
    expect(plain.request.cachePrefix?.messages).toBe(plain.request.messages.length);
    expect(built.report.sections.find((s) => s.name === "todos")?.estimatedTokens).toBeGreaterThan(
      0,
    );
    expect(built.report.estimatedTokens).toBeGreaterThan(plain.report.estimatedTokens);
    expect(
      buildContext(baseInput({ todos: [] })).report.sections.some((s) => s.name === "todos"),
    ).toBe(false);
  });
  it("任务清单：只追加不回改，缺失时在最前独立注入，pending 原样保留", () => {
    const todos = [{ text: "当前任务", status: "in_progress" as const }];
    const userOnly = buildContext(
      baseInput({
        history: [
          {
            kind: "user",
            seq: 1,
            turnId: "t1",
            messageId: "m1",
            content: [{ type: "text", text: "问题" }],
          },
        ],
        todos,
      }),
    ).request;
    // 历史里没有清单文本 → 在最前独立注入，不并入末尾 user
    expect(userOnly.messages).toHaveLength(2);
    expect(userOnly.messages[0]?.role).toBe("user");
    expect(
      userOnly.messages[0]?.role === "user" ? userOnly.messages[0].content[0]?.text : "",
    ).toContain('"当前任务"');
    expect(userOnly.messages[1]?.role).toBe("user");
    expect(userOnly.cachePrefix?.messages).toBe(2);

    const pending: ModelMessage = {
      role: "tool",
      callId: "c1",
      name: "read",
      content: "结果",
      isError: false,
    };
    const withPending = buildContext(
      baseInput({
        history: [
          {
            kind: "user",
            seq: 1,
            turnId: "t1",
            messageId: "m1",
            content: [{ type: "text", text: "问题" }],
          },
        ],
        pendingMessages: [pending],
        todos,
      }),
    ).request;
    // 注入在最前，pending 工具结果原样保留在末尾
    expect(withPending.messages.map((m) => m.role)).toEqual(["user", "user", "tool"]);
    expect(
      withPending.messages[0]?.role === "user" ? withPending.messages[0].content[0]?.text : "",
    ).toContain('"当前任务"');
    const tail = withPending.messages[2];
    expect(tail?.role === "tool" ? tail.content : "").toBe("结果");
    expect(withPending.cachePrefix?.messages).toBe(3);
    expect(pending.content).toBe("结果");
  });
  it("组装顺序：system → tools → instructions → environment → history", () => {
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 2,
        turnId: "t1",
        messageId: "m1",
        content: [{ type: "text", text: "你好" }],
      },
    ];
    const built = buildContext(
      baseInput({
        history,
        instructions: {
          user: { source: "HOME/AGENTS.md", content: "user rule" },
          project: [{ source: "ws/AGENTS.md", content: "project rule" }],
        },
      }),
    );
    expect(built.request.system).toHaveLength(3); // base + instructions + env
    expect(built.request.system[1]?.text).toContain("user rule");
    expect(built.request.system[1]?.text).toContain("conflict with default practices");
    expect(built.request.system[1]?.text).toContain("project rule");
    expect(built.request.system[0]?.text).toContain("# Safety");
    expect(built.request.system[0]?.text).toContain("Don't pipe it to pagers like more or less");
    expect(built.request.system[0]?.text).toContain("redirect to a file first");
    expect(built.request.system[2]?.text).toContain("C:\\ws");
    expect(built.request.messages).toHaveLength(1);
    expect(built.request.messages[0]?.role).toBe("user");
    expect(built.request.tools).toHaveLength(1);
    expect(built.request.model).toBe("m1");
    const names = built.report.sections.map((s) => s.name);
    expect(names).toEqual(["system", "tools", "instructions", "environment", "history"]);
  });

  it("修改共用片段或助理提示时，编码会话的基础提示不会被意外改变", () => {
    const text = buildContext(baseInput()).request.system[0]?.text ?? "";
    expect(createHash("sha256").update(text).digest("hex")).toBe(
      "0a3f82bd95d84da1dd70ef991779a9d47ab014f2afa87fce0902f70065cabbea",
    );
  });
  it("系统提示词包含回合结束前检查最后一段规则与同一步 task 顺序执行说明，子会话覆盖 basePrompt 时不包含", () => {
    const main = buildContext(baseInput());
    expect(main.request.system[0]?.text).toContain("check your last paragraph");
    expect(main.request.system[0]?.text).toContain(
      "multiple foreground task calls in one step run one\n  after another, not in parallel.",
    );
    expect(main.request.system[0]?.text).not.toContain("can run in parallel");
    expect(main.request.system[0]?.text).not.toContain("background");
    expect(main.request.system[0]?.text).not.toContain("worktree");

    // 子会话通过 basePrompt 注入子代理提示（subagent.md 第 8 节），不包含主会话的结束检查规则
    const child = buildContext(
      baseInput({
        basePrompt:
          "你是一个子代理，由父代理派生来完成一项独立任务。\n完成后必须调用 finish 工具提交结果。",
      }),
    );
    expect(child.request.system[0]?.text).not.toContain("check your last paragraph");
  });

  it("基础系统提示说明何时回读历史与何时读取当前文件", () => {
    const system = buildContext(baseInput()).request.system[0]?.text;
    const paragraph = system?.split("\n\n").find((block) => block.includes("history_search"));
    expect(paragraph).toMatchInlineSnapshot(
      `"If you need the user's exact wording, an error message, a specific value, or an earlier tool result and have only a placeholder or summary, use history_search to find the seq and history_read to recover the original. If you already have the seq, call history_read directly. Avoid guessing or rerunning commands that are not idempotent. To get the current contents of a file, read the file again."`,
    );
  });

  it("assistant + tool 条目转为成对消息", () => {
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 1,
        turnId: "t",
        messageId: "u1",
        content: [{ type: "text", text: "read a" }],
      },
      {
        kind: "assistant",
        seq: 2,
        turnId: "t",
        messageId: "a1",
        model: { provider: "test", model: "m1" },
        content: [{ type: "text", text: "ok" }],
        toolCalls: [{ callId: "c1", name: "read", input: { path: "a" } }],
        usage: undefined,
        finishReason: "tool_calls",
      },
      {
        kind: "tool",
        seq: 3,
        turnId: "t",
        callId: "c1",
        name: "read",
        status: "ok",
        modelContent: "1|content",
      },
    ];
    const built = buildContext(baseInput({ history }));
    expect(built.request.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    const toolMsg = built.request.messages[2];
    expect(toolMsg?.role === "tool" && toolMsg.callId).toBe("c1");
    expect(toolMsg?.role === "tool" && toolMsg.isError).toBe(false);
  });

  it("旧会话中无输出的失败 assistant 不进入下一轮请求", () => {
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 1,
        turnId: "t1",
        messageId: "u1",
        content: [{ type: "text", text: "first" }],
      },
      {
        kind: "assistant",
        seq: 2,
        turnId: "t1",
        messageId: "a1",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [],
        usage: undefined,
        finishReason: "aborted",
      },
      {
        kind: "user",
        seq: 3,
        turnId: "t2",
        messageId: "u2",
        content: [{ type: "text", text: "second" }],
      },
    ];
    expect(buildContext(baseInput({ history })).request.messages.map((m) => m.role)).toEqual([
      "user",
      "user",
    ]);
  });

  it("note 条目（ADR-0022 shell 切换说明）在该位置渲染为 user 消息", () => {
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 1,
        turnId: "t1",
        messageId: "u1",
        content: [{ type: "text", text: "第一条" }],
      },
      {
        kind: "note",
        seq: 2,
        turnId: "t1",
        text: "[Environment change] shell is now PowerShell 7 (pwsh) (C:\\ps\\pwsh.exe); use PowerShell syntax",
      },
      {
        kind: "user",
        seq: 3,
        turnId: "t2",
        messageId: "u2",
        content: [{ type: "text", text: "第二条" }],
      },
    ];
    const built = buildContext(baseInput({ history }));
    const texts = built.request.messages.map((m) =>
      typeof m.content === "string" ? m.content : m.content.map((b) => b.text).join("\n"),
    );
    expect(built.request.messages.map((m) => m.role)).toEqual(["user", "user", "user"]);
    expect(texts[1]).toContain("[Environment change]");
    expect(texts[1]).toContain("pwsh");
    // 位置保持：切换说明在两条用户消息之间
    expect(texts[0]).toBe("第一条");
    expect(texts[2]).toBe("第二条");
  });

  it("工具失败结果标记 isError", () => {
    const history: HistoryEntry[] = [
      {
        kind: "tool",
        seq: 1,
        turnId: "t",
        callId: "c1",
        name: "read",
        status: "denied",
        modelContent: "denied",
      },
    ];
    const built = buildContext(baseInput({ history }));
    const toolMsg = built.request.messages[0];
    expect(toolMsg?.role === "tool" && toolMsg.isError).toBe(true);
  });

  it("跨 Provider 切换时丢弃含 providerData 的推理块", () => {
    const history: HistoryEntry[] = [
      {
        kind: "assistant",
        seq: 1,
        turnId: "t",
        messageId: "a1",
        model: { provider: "other", model: "x" },
        content: [
          { type: "reasoning", text: "r", providerData: { sig: 1 } },
          { type: "text", text: "answer" },
        ],
        toolCalls: [],
        usage: undefined,
        finishReason: "stop",
      },
    ];
    const built = buildContext(baseInput({ history }));
    const msg = built.request.messages[0];
    if (msg?.role === "assistant") {
      expect(msg.content).toHaveLength(1);
      expect(msg.content[0]?.type).toBe("text");
    }
  });

  // ADR-0026 §6：providerData 回传条件是「同一服务商且同一协议」；
  // 旧日志条目无 protocol 字段时按旧规则只比较服务商
  const assistantWith = (protocol?: "openai-compatible" | "anthropic"): HistoryEntry => ({
    kind: "assistant",
    seq: 1,
    turnId: "t",
    messageId: "a1",
    model: { provider: "test", model: "prev" },
    ...(protocol !== undefined ? { protocol } : {}),
    content: [
      { type: "reasoning", text: "r", providerData: { sig: 1 } },
      { type: "text", text: "answer" },
    ],
    toolCalls: [],
    usage: undefined,
    finishReason: "stop",
  });
  const chatModel: ModelInfo = { ...model, protocol: "openai-compatible" };

  it.each(["same", "provider", "protocol"])("文本与工具签名只在同源回传：%s", (change) => {
    const entry = assistantWith("openai-compatible");
    if (entry.kind !== "assistant") throw new Error("assistant required");
    entry.content = [
      { type: "text", text: "answer", provider: "test", providerData: { sig: "text" } },
    ];
    entry.toolCalls = [{ callId: "call", name: "read", input: {}, providerData: { sig: "call" } }];
    if (change === "provider") entry.model = { provider: "other", model: "m" };
    if (change === "protocol") entry.protocol = "openai-responses";
    const msg = buildContext(baseInput({ history: [entry], model: chatModel })).request.messages[0];
    expect(msg?.role).toBe("assistant");
    if (msg?.role !== "assistant") throw new Error("assistant required");
    expect(msg.content[0]).toEqual(
      change === "same" ? entry.content[0] : { type: "text", text: "answer" },
    );
    expect(msg.toolCalls[0]?.providerData).toEqual(change === "same" ? { sig: "call" } : undefined);
  });

  it("同一服务商但跨协议切换：剥离 providerData 推理块，保留文本", () => {
    const built = buildContext(
      baseInput({ history: [assistantWith("anthropic")], model: chatModel }),
    );
    const msg = built.request.messages[0];
    if (msg?.role === "assistant") {
      expect(msg.content).toEqual([{ type: "text", text: "answer" }]);
    }
  });

  it("同一服务商且同一协议：providerData 推理块原样回传", () => {
    const built = buildContext(
      baseInput({ history: [assistantWith("openai-compatible")], model: chatModel }),
    );
    const msg = built.request.messages[0];
    if (msg?.role === "assistant") {
      expect(msg.content).toContainEqual(
        expect.objectContaining({ type: "reasoning", providerData: { sig: 1 } }),
      );
    }
  });

  it("旧日志条目无 protocol：只比较服务商，providerData 保留", () => {
    const built = buildContext(baseInput({ history: [assistantWith()], model: chatModel }));
    const msg = built.request.messages[0];
    if (msg?.role === "assistant") {
      expect(msg.content).toContainEqual(
        expect.objectContaining({ type: "reasoning", providerData: { sig: 1 } }),
      );
    }
  });

  it("预算：contextWindow − min(maxOutput,16k) − 余量；超预算 → overBudget+mustCompact", () => {
    const huge = "x".repeat(400_000);
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 1,
        turnId: "t",
        messageId: "u",
        content: [{ type: "text", text: huge }],
      },
    ];
    const built = buildContext(baseInput({ history }));
    expect(built.report.budgetTokens).toBe(100_000 - 8_000 - 1_024);
    expect(built.overBudget).toBe(true);
    expect(built.mustCompact).toBe(true);

    const ok = buildContext(baseInput({ history: [] }));
    expect(ok.overBudget).toBe(false);
    expect(ok.mustCompact).toBe(false);
  });

  it("ContextReport 记录各部分来源与估算", () => {
    const built = buildContext(baseInput());
    expect(built.report.estimatedTokens).toBeGreaterThan(0);
    expect(built.report.budgetTokens).toBeGreaterThan(0);
    const tools = built.report.sections.find((s) => s.name === "tools");
    expect(tools?.source).toContain("1 tools");
  });

  it("pendingMessages 追加在历史之后", () => {
    const built = buildContext(
      baseInput({
        pendingMessages: [{ role: "user", content: [{ type: "text", text: "pending" }] }],
      }),
    );
    expect(built.request.messages.at(-1)?.role).toBe("user");
  });
});

describe("note 投影遵守 toolCalls/结果邻接（协议约束）", () => {
  const assistantCall = (seq: number, callIds: string[]): HistoryEntry => ({
    kind: "assistant",
    seq,
    turnId: "t",
    messageId: `a${seq}`,
    model: { provider: "test", model: "m1" },
    content: [{ type: "text", text: "ok" }],
    toolCalls: callIds.map((callId) => ({ callId, name: "read" })),
    usage: undefined,
    finishReason: "tool_calls",
  });
  const toolResult = (seq: number, callId: string): HistoryEntry => ({
    kind: "tool",
    seq,
    turnId: "t",
    callId,
    name: "read",
    status: "ok",
    modelContent: `r-${callId}`,
  });
  const note = (seq: number, text = "[Environment change] shell is now bash"): HistoryEntry => ({
    kind: "note",
    seq,
    turnId: "t",
    text,
  });
  /** 把 ModelRequest.messages 压成形状序列，note 记为 note:<文本>，tool 记为 tool:<callId> */
  const shape = (built: ReturnType<typeof buildContext>): string[] =>
    built.request.messages.map((m) => {
      if (m.role === "tool") return `tool:${m.callId}`;
      if (m.role === "assistant") return "assistant";
      const text = m.content.map((b) => b.text).join("");
      return text.startsWith("[Environment change]") ? `note:${text.slice(-8)}` : "user";
    });

  it("assistant 未决调用之间的 shell note 延迟到工具结果之后", () => {
    // /shell 在工具调用进行中执行：持久序 assistant → note → tool 结果，
    // 投影必须不把 user 角色的 note 插到 assistant 与其结果之间
    const history = [assistantCall(2, ["c1"]), note(3), toolResult(4, "c1")];
    const built = buildContext(baseInput({ history }));
    expect(shape(built)).toEqual(["assistant", "tool:c1", "note:now bash"]);
    // 断言 assistant 与其 tool 结果之间没有任何 user 消息
    const assistantIdx = built.request.messages.findIndex((m) => m.role === "assistant");
    expect(built.request.messages[assistantIdx + 1]?.role).toBe("tool");
  });

  it("并行调用：note 插在两段结果之间时等全部结算再放行，多条 note 保序", () => {
    const history = [
      assistantCall(2, ["c1", "c2", "c3"]),
      note(3, "[Environment change] shell is now bash"),
      toolResult(4, "c1"),
      note(5, "[Environment change] shell is now cmd"),
      toolResult(6, "c2"),
      toolResult(7, "c3"),
    ];
    const built = buildContext(baseInput({ history }));
    expect(shape(built)).toEqual([
      "assistant",
      "tool:c1",
      "tool:c2",
      "tool:c3",
      "note:now bash",
      "note: now cmd",
    ]);
  });

  it("结算在 pendingMessages 中到达时，note 排在结果之后、后续 pending 之前", () => {
    const history = [assistantCall(2, ["c1"]), note(3)];
    const built = buildContext(
      baseInput({
        history,
        pendingMessages: [
          { role: "tool", callId: "c1", name: "read", content: "r-c1", isError: false },
          { role: "user", content: [{ type: "text", text: "继续" }] },
        ],
      }),
    );
    expect(shape(built)).toEqual(["assistant", "tool:c1", "note:now bash", "user"]);
  });

  it("调用悬空到历史末尾（中断/截断）时 note 追加到末尾而非插队", () => {
    const history = [assistantCall(2, ["c1"]), note(3)];
    const built = buildContext(baseInput({ history }));
    expect(shape(built)).toEqual(["assistant", "note:now bash"]);
  });
});

describe("estimateTokens", () => {
  it("统一计数 CJK、假名、谚文与全角标点，其他字符每四个一 token", () => {
    expect(estimateTokens("中文ひカ한，。！？")).toBe(9);
    expect(estimateTokens("ー゛゜ｶﾞ")).toBe(5);
    expect(estimateTokens("𠀀abcd")).toBe(2);
    expect(estimateTokens("ＡＢＣＤ")).toBe(1);
    expect(estimateTokens("中abc")).toBe(2);
  });
  it("字符数 / 4 向上取整", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("a")).toBe(1);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
  });
});

/** 构造持久化事件的简便助手（字段只填断言所需的） */
function ev(
  seq: number,
  type: DurableEvent["type"],
  payload: Record<string, unknown>,
): DurableEvent {
  return {
    type,
    sessionId: "s",
    seq,
    time: "t",
    payload,
  } as unknown as DurableEvent;
}

describe("ADR-0037 保留、触发、缓存与用量", () => {
  const small: ModelInfo = { ...model, contextWindow: 20_000, maxOutputTokens: 1000 };
  const tool = (seq: number, tokens: number): HistoryEntry => ({
    kind: "tool",
    seq,
    turnId: "t",
    callId: `c${seq}`,
    name: "arbitrary",
    status: "ok",
    modelContent: "中".repeat(tokens),
  });
  const assistant = (
    seq: number,
    tokens: number,
    inputTokens?: number,
  ): Extract<HistoryEntry, { kind: "assistant" }> => ({
    kind: "assistant",
    seq,
    turnId: "t",
    messageId: `a${seq}`,
    model: small.ref,
    content: [{ type: "text", text: "文".repeat(tokens) }],
    toolCalls: [],
    usage:
      inputTokens === undefined
        ? undefined
        : { inputTokens, outputTokens: 100, cacheReadTokens: 1000 },
    finishReason: "stop",
  });
  const input = (history: HistoryEntry[], over: Partial<BuildContextInput> = {}) =>
    baseInput({
      basePrompt: "base",
      model: small,
      history,
      events: [
        ev(2, "turn.completed", {}),
        ev(4, "turn.completed", {}),
        ev(6, "turn.completed", {}),
      ],
      ...over,
    });

  it("K 使用预算且受 20k/40k 与四分之一约束", () => {
    expect(retentionTokens(10_000)).toBe(2500);
    expect(retentionTokens(80_000)).toBe(20_000);
    expect(retentionTokens(150_000)).toBe(30_000);
    expect(retentionTokens(1_000_000)).toBe(40_000);
  });
  it("P/S 分离：严格超过 P 才修剪，修剪不可行且超过 S 才摘要", () => {
    const B = inputBudgetTokens(small);
    const anchored = (tokens: number, history: HistoryEntry[] = [tool(1, 4000)]) =>
      input([...history, assistant(7, 1, tokens - 100)], { compactionThreshold: "90%" });
    expect(buildContext(anchored(0.8 * B)).compaction).toBeUndefined();
    expect(buildContext(anchored(0.8 * B + 1)).compaction?.kind).toBe("prune");
    expect(buildContext(anchored(0.9 * B, [])).compaction).toBeUndefined();
    expect(buildContext(anchored(0.9 * B + 1, [assistant(1, 10)])).compaction?.kind).toBe(
      "summary",
    );
    expect(buildContext(anchored(0.85 * B, [tool(1, 100)])).compaction).toBeUndefined();
    expect(buildContext(anchored(0.91 * B, [tool(1, 100)])).compaction?.kind).toBe("summary");
    expect(
      buildContext({ ...anchored(0.85 * B), compactionThreshold: "70%" }).compaction?.kind,
    ).toBe("prune");
    expect(
      buildContext({
        ...anchored(0.85 * B),
        compactionThreshold: "70%",
        compactionState: { pruneAttempted: true },
      }).compaction?.kind,
    ).toBe("summary");
    expect(
      buildContext({
        ...anchored(0.95 * B),
        compactionState: { pruneAttempted: true, summaryAttempted: true },
      }).compaction,
    ).toBeUndefined();
  });
  it("ADR-0063：修剪后仍在 P 以上 → 同一 Turn 内接着摘要；低于 P 不摘要", () => {
    const B = inputBudgetTokens(small);
    // 用 usage 锚定估算值（与上方 P/S 用例同法）：历史里带一个 4000 token 的工具结果
    const anchored = (tokens: number) =>
      input([tool(1, 4000), assistant(7, 1, tokens - 100)], { compactionThreshold: "90%" });
    const at = (tokens: number, state: { pruneAttempted: boolean; summaryAttempted?: boolean }) =>
      buildContext({ ...anchored(tokens), compactionState: state }).compaction;
    // 默认 90%：P = 0.8·B，S = 0.9·B
    expect(at(0.85 * B, { pruneAttempted: true })?.kind).toBe("summary");
    expect(at(0.8 * B, { pruneAttempted: true })).toBeUndefined();
    expect(at(0.85 * B, { pruneAttempted: false })?.kind).toBe("prune");
    // 本 Turn 已摘要过：不再重复（每种压缩每 Turn 至多一次）
    expect(at(0.85 * B, { pruneAttempted: true, summaryAttempted: true })).toBeUndefined();
    // S = B 时预防性压缩整体停用，修剪不足也不升级
    const off = buildContext({
      ...anchored(0.85 * B),
      compactionThreshold: "100%",
      compactionState: { pruneAttempted: true },
    });
    expect(off.compaction).toBeUndefined();
  });
  it("ADR-0066：修剪绝对上限 L 默认 200k；升级摘要继续用比例阈值 P_rel", () => {
    // B = 1,000,000（大窗口）
    const large: ModelInfo = {
      ...small,
      contextWindow: 1_000_000 + 1000 + 1024,
      maxOutputTokens: 1000,
    };
    expect(inputBudgetTokens(large)).toBe(1_000_000);
    // 仅由 L 触发时需要回收 100k；比例/强制路径仍只需 R = 20k。
    const atLarge = (
      tokens: number,
      over: Partial<BuildContextInput> = {},
      history: HistoryEntry[] = [tool(1, 120_000)],
    ) =>
      buildContext(
        input([...history, assistant(7, 1, tokens - 100)], {
          model: large,
          compactionThreshold: "90%",
          ...over,
        }),
      );

    // 大窗口（B = 1M）、历史 210k、可回收 120k：给出 prune；历史 190k：不给
    expect(atLarge(210_000).compaction?.kind).toBe("prune");
    expect(atLarge(190_000).compaction).toBeUndefined();
    expect(atLarge(200_000).compaction).toBeUndefined();
    expect(atLarge(200_001).compaction?.kind).toBe("prune");

    // 仅超过 L：80k 不足 L/2；到达 P_rel（等号）仍使用该门槛。
    expect(atLarge(210_000, {}, [tool(1, 80_000)]).compaction).toBeUndefined();
    expect(atLarge(800_000, {}, [tool(1, 80_000)]).compaction).toBeUndefined();
    expect(atLarge(210_000, {}, [tool(1, 10_000)]).compaction).toBeUndefined();
    // 超过 P_rel、强制压缩、关闭 L 时仍使用 R，25k 可以回收。
    expect(atLarge(800_001, {}, [tool(1, 25_000)]).compaction?.kind).toBe("prune");
    expect(
      atLarge(210_000, { compactionState: { force: true } }, [tool(1, 25_000)]).compaction?.kind,
    ).toBe("prune");
    expect(atLarge(1_000_001, {}, [tool(1, 25_000)]).compaction?.kind).toBe("prune");
    expect(atLarge(800_001, { compactionPruneLimit: 0 }, [tool(1, 25_000)]).compaction?.kind).toBe(
      "prune",
    );
    // 自定义 L 和 R 的较大值生效，不新增配置；不足 R 仍不能剪。
    expect(
      atLarge(210_000, { compactionPruneLimit: 100_000 }, [tool(1, 80_000)]).compaction?.kind,
    ).toBe("prune");
    expect(
      atLarge(210_000, { compactionPruneLimit: 10_000 }, [tool(1, 15_000)]).compaction,
    ).toBeUndefined();

    // pruneLimit = 0：大窗口不设绝对上限，回到只按比例 P_rel = 800k
    expect(atLarge(210_000, { compactionPruneLimit: 0 }).compaction).toBeUndefined();
    expect(atLarge(800_000, { compactionPruneLimit: 0 }).compaction).toBeUndefined();
    expect(atLarge(800_001, { compactionPruneLimit: 0 }).compaction?.kind).toBe("prune");

    // 修剪后仍高于 L（250k > 200k）但低于 P_rel（800k）：不升级摘要
    expect(
      atLarge(250_000, { compactionState: { pruneAttempted: true } }).compaction,
    ).toBeUndefined();
    // 高于 P_rel（800k）：照 ADR-0063 §2 升级摘要
    expect(atLarge(800_001, { compactionState: { pruneAttempted: true } }).compaction?.kind).toBe(
      "summary",
    );

    // 小窗口（B = 200k，0.8·B = 160k < L）：行为与现在完全相同
    const mid: ModelInfo = {
      ...small,
      contextWindow: 200_000 + 1000 + 1024,
      maxOutputTokens: 1000,
    };
    expect(inputBudgetTokens(mid)).toBe(200_000);
    const atMid = (tokens: number, state?: BuildContextInput["compactionState"]) =>
      buildContext(
        input([tool(1, 25_000), assistant(7, 1, tokens - 100)], {
          model: mid,
          compactionThreshold: "90%",
          ...(state !== undefined ? { compactionState: state } : {}),
        }),
      );
    expect(atMid(160_000).compaction).toBeUndefined();
    expect(atMid(160_001).compaction?.kind).toBe("prune");
    expect(atMid(165_000, { pruneAttempted: true }).compaction?.kind).toBe("summary");
  });

  it("historyPrune: false 模型跳过 L1 修剪，仅在超 S 或 mustCompact 时直接摘要", () => {
    const large: ModelInfo = {
      ...small,
      contextWindow: 1_000_000 + 1000 + 1024,
      maxOutputTokens: 1000,
    };
    const noPrune: ModelInfo = {
      ...large,
      capabilities: { ...large.capabilities, historyPrune: false },
    };
    const at = (
      target: ModelInfo,
      tokens: number,
      over: Partial<BuildContextInput> = {},
      history: HistoryEntry[] = [tool(1, 120_000)],
    ) =>
      buildContext(
        input([...history, assistant(7, 1, tokens - 100)], {
          model: target,
          compactionThreshold: 400_000,
          ...over,
        }),
      );

    // 超过 L（200k）但低于 S（400k）：不修剪模型无计划；普通模型给出 prune
    expect(at(noPrune, 250_000).compaction).toBeUndefined();
    expect(at(large, 250_000).compaction?.kind).toBe("prune");
    expect(at(noPrune, 400_000).compaction).toBeUndefined();

    // 超过 S（400k）：直接给出 summary，不给 prune；普通模型仍先给 prune
    expect(at(noPrune, 400_001).compaction?.kind).toBe("summary");
    expect(at(large, 400_001).compaction?.kind).toBe("prune");

    // mustCompact（overBudget 与 force）：直接给出 summary；普通模型仍先给 prune
    expect(at(noPrune, 1_000_001).compaction?.kind).toBe("summary");
    expect(at(noPrune, 250_000, { compactionState: { force: true } }).compaction?.kind).toBe(
      "summary",
    );
    expect(at(large, 250_000, { compactionState: { force: true } }).compaction?.kind).toBe("prune");

    // 旧会话已写入的 prune 事件照常投影，不被回溯取消
    const withExistingPrune = at(noPrune, 250_000, {}, [
      tool(1, 120_000),
      {
        kind: "compaction",
        seq: 2,
        turnId: "t",
        compactKind: "prune",
        throughSeq: 1,
        summary: undefined,
      },
    ]);
    expect(JSON.stringify(withExistingPrune.request.messages)).toContain("的结果（seq 1）已被修剪");
  });
  it("200k 在大预算模型中严格超过 200000 token 才触发", () => {
    const large = { ...small, contextWindow: 1_000_000 };
    const at = (tokens: number) =>
      buildContext(
        input([assistant(1, 10), assistant(7, 1, tokens - 100)], {
          model: large,
          compactionThreshold: "200k",
        }),
      );
    expect(at(200_000).compaction).toBeUndefined();
    expect(at(200_001).compaction?.kind).toBe("summary");
  });
  it.each(["100%", "200k", 200000])("S 按预算封顶：%s 不预防，超预算或溢出才强制", (threshold) => {
    const B = inputBudgetTokens(small);
    const history = [tool(1, 4000), assistant(7, 1, B - 101)];
    expect(
      buildContext(input(history, { compactionThreshold: threshold })).compaction,
    ).toBeUndefined();
    expect(
      buildContext(
        input(history, { compactionThreshold: threshold, compactionState: { force: true } }),
      ).compaction?.kind,
    ).toBe("prune");
    const exceeded = buildContext(
      input([tool(1, 4000), assistant(7, 1, B)], { compactionThreshold: threshold }),
    );
    expect(exceeded.mustCompact).toBe(true);
    expect(exceeded.compaction?.kind).toBe("prune");
  });
  it("摘要和修剪使用最早满足 K 的闭合边界，保留最近原文；巨大最后一步退到最新边界", () => {
    const history = [tool(1, 4000), tool(3, 3000), tool(5, 1000)];
    expect(
      buildContext(input(history, { compactionState: { force: true } })).compaction,
    ).toMatchObject({ kind: "prune", throughSeq: 2 });
    expect(chooseSummaryBoundary(input(history).events ?? [], history, small)).toBe(2);
    const giant = [tool(1, 100), tool(3, 6000), tool(5, 6000)];
    expect(chooseSummaryBoundary(input(giant).events ?? [], giant, small)).toBe(6);
    const compacted: HistoryEntry = {
      kind: "compaction",
      seq: 8,
      turnId: undefined,
      compactKind: "summary",
      throughSeq: 2,
      summary: "old",
    };
    expect(chooseSummaryBoundary(input(history).events ?? [], [...history, compacted], small)).toBe(
      4,
    );
    const retained = buildContext(input([...history, { ...compacted, throughSeq: 2 }])).request
      .messages;
    expect(JSON.stringify(retained)).toContain("会话历史摘要");
    expect(JSON.stringify(retained)).toContain("中".repeat(3000));
    expect(JSON.stringify(retained)).not.toContain("中".repeat(4000));
  });
  it("最小回收量按实际占位差额计算，小额修剪跳过", () => {
    const R = 0.1 * inputBudgetTokens(small);
    expect(
      buildContext(input([tool(1, Math.floor(R))], { compactionState: { force: true } })).compaction
        ?.kind,
    ).toBe("summary");
    expect(
      buildContext(input([tool(1, Math.ceil(R) + 100)], { compactionState: { force: true } }))
        .compaction?.kind,
    ).toBe("prune");
  });
  it("最近文件最多 20 个、去重最近优先、只用 read/edit 主体，序列化后投影相同", () => {
    const events: DurableEvent[] = [
      ev(1, "session.created", {
        cwd: "C:/ws",
        workspaceRoot: "C:/ws",
        formatVersion: 1,
        nocturneVersion: "test",
        model: small.ref,
        permissionPreset: "default",
      }),
    ];
    for (let i = 0; i < 25; i++)
      events.push(
        ev(i + 2, "tool.started", {
          name: "unrelated",
          callId: `c${i}`,
          subjects: [
            { kind: i % 2 ? "edit" : "read", target: `file${i}` },
            { kind: "network", target: "private-host" },
          ],
        }),
      );
    events.push(
      ev(27, "tool.started", {
        name: "other",
        callId: "latest",
        subjects: [{ kind: "read", target: "file5" }],
      }),
    );
    events.push(
      ev(28, "context.compacted", { kind: "summary", throughSeq: 27, summary: "summary" }),
    );
    const history: HistoryEntry[] = [
      {
        kind: "compaction",
        seq: 28,
        turnId: undefined,
        compactKind: "summary",
        throughSeq: 27,
        summary: "summary",
      },
    ];
    const request = buildContext(input(history, { events })).request;
    const text = JSON.stringify(request.messages);
    expect(text).toContain("本会话最近读过或改过的文件");
    expect(text.indexOf("file5")).toBeLessThan(text.indexOf("file24"));
    expect(text.match(/file\d+/g)).toHaveLength(20);
    expect(text).not.toContain("private-host");
    expect(text).not.toContain("file0");
    const restored = JSON.parse(JSON.stringify(events)) as DurableEvent[];
    expect(
      buildContext(
        input(JSON.parse(JSON.stringify(history)) as HistoryEntry[], { events: restored }),
      ).request,
    ).toEqual(request);
  });
  it("摘要前缀逐字节沿用 system、tools、历史投影（摘要、修剪、图片），缓存止于摘要指令", () => {
    const att: ImageAttachment = {
      type: "image",
      source: "paste",
      file: "x.png",
      sha256: "x",
      mimeType: "image/png",
      bytes: 1,
    };
    const history: HistoryEntry[] = [
      tool(1, 100),
      {
        kind: "compaction",
        seq: 2,
        turnId: undefined,
        compactKind: "summary",
        throughSeq: 1,
        summary: "first summary",
      },
      tool(3, 100),
      {
        kind: "compaction",
        seq: 4,
        turnId: undefined,
        compactKind: "prune",
        throughSeq: 3,
        summary: undefined,
      },
      {
        kind: "user",
        seq: 5,
        turnId: "t",
        messageId: "u",
        content: [{ type: "text", text: "image" }],
        attachments: [att],
      },
      assistant(7, 10),
    ];
    const info = { ...small, capabilities: { ...small.capabilities, imageInput: true } };
    const main = buildContext(
      input(history, {
        model: info,
        attachmentData: new Map([["x", "base64"]]),
        todos: [{ text: "todo", status: "pending" }],
      }),
    ).request;
    // 2026-10-11 修订：清单在摘要处独立注入，不进摘要输入
    expect(main.messages[1]?.role).toBe("user");
    expect(JSON.stringify(main.messages[1])).toContain("todo");
    const summary = buildSummaryRequest({
      history,
      model: info,
      throughSeq: 6,
      mainRequest: { ...main, reasoningEffort: "high" },
    });
    expect(JSON.stringify(summary.system)).toBe(JSON.stringify(main.system));
    expect(JSON.stringify(summary.tools)).toBe(JSON.stringify(main.tools));
    const mainBase = main.messages.filter(
      (m) =>
        !(
          m.role === "user" &&
          m.content.length === 1 &&
          m.content[0]?.text.startsWith("当前会话任务清单（由 Runtime 附加") === true
        ),
    );
    expect(JSON.stringify(summary.messages.slice(0, -1))).toBe(
      JSON.stringify(mainBase.slice(0, 3)),
    );
    expect(summary.cachePrefix).toEqual({ systemBlocks: main.system.length, messages: 3 });
    expect(summary.reasoningEffort).toBeUndefined();
    expect(summary.maxOutputTokens).toBeLessThanOrEqual(4000);
    expect(JSON.stringify(summary.messages.at(-1))).toContain("不要调用工具");
    expect(JSON.stringify(summary.messages)).toContain("base64");
    expect(JSON.stringify(summary.messages)).toContain("输出已省略");
    expect(JSON.stringify(summary.messages)).not.toContain("todo");
  });
  it("助理转录保留基础提示且边界预算包含该提示", () => {
    const history = [tool(1, 100), tool(3, 19000)];
    const main = buildContext(input(history, { basePrompt: "助理", tools: [] })).request;
    const oversized = { ...main, system: [...main.system, { text: "文".repeat(20000) }] };
    const summary = buildSummaryRequest({
      history,
      model: small,
      throughSeq: 2,
      mainRequest: oversized,
      transcriptBasePrompt: "助理",
    });
    expect(summary.cachePrefix).toBeUndefined();
    expect(summary.system[0]?.text).toBe("助理");
    expect(summary.system[1]?.text).toContain("压缩器");
    const events = input(history).events ?? [];
    expect(chooseSummaryBoundary(events, history, small, oversized, "助理")).toBe(2);
    expect(
      chooseSummaryBoundary(events, history, small, oversized, "助理".repeat(20000)),
    ).toBeUndefined();
  });
  it("主前缀装不下退回转录，仍应用修剪；转录也装不下则提前边界", () => {
    const history = [tool(1, 100), tool(3, 19000)];
    const main = buildContext(input(history, { basePrompt: "文".repeat(20000) })).request;
    const summary = buildSummaryRequest({
      history,
      model: small,
      throughSeq: 2,
      mainRequest: main,
    });
    expect(summary.tools).toEqual([]);
    expect(summary.cachePrefix).toBeUndefined();
    expect(JSON.stringify(summary.messages)).toContain("转录");
    expect(chooseSummaryBoundary(input(history).events ?? [], history, small, main)).toBe(2);
    const pruned: HistoryEntry = {
      kind: "compaction",
      seq: 8,
      turnId: undefined,
      compactKind: "prune",
      throughSeq: 4,
      summary: undefined,
    };
    expect(
      JSON.stringify(
        buildSummaryRequest({
          history: [...history, pruned],
          model: small,
          throughSeq: 4,
          mainRequest: main,
        }).messages,
      ),
    ).toContain("输出已省略");
  });
  it("锚定最近同模型主请求 input+output（不重复加缓存），新增内容使用 CJK 估算", () => {
    const history = [
      assistant(1, 20, 12000),
      tool(3, 100),
      {
        kind: "user" as const,
        seq: 5,
        turnId: "t",
        messageId: "u",
        content: [{ type: "text" as const, text: "abcd中文" }],
      },
    ];
    expect(buildContext(input(history)).report.estimatedTokens).toBe(12203);
    expect(buildContext(input([...history, assistant(7, 1, 15000)])).report.estimatedTokens).toBe(
      15100,
    );
    const pure = (history: HistoryEntry[], over: Partial<BuildContextInput> = {}) =>
      buildContext(
        input(
          history.map((entry) =>
            entry.kind === "assistant" ? { ...entry, usage: undefined } : entry,
          ),
          over,
        ),
      ).report.estimatedTokens;
    for (const kind of ["prune", "summary"] as const) {
      const changed = [
        ...history,
        {
          kind: "compaction" as const,
          seq: 8,
          turnId: undefined,
          compactKind: kind,
          throughSeq: 2,
          summary: kind === "summary" ? "brief" : undefined,
        },
      ];
      expect(buildContext(input(changed)).report.estimatedTokens).toBe(pure(changed));
    }
    const other = { ...small, ref: { provider: "other", model: "m1" } };
    expect(buildContext(input(history, { model: other })).report.estimatedTokens).toBe(
      pure(history, { model: other }),
    );
    const events = [
      ev(6, "session.config_changed", { model: other.ref }),
      ev(7, "session.config_changed", { model: small.ref }),
    ];
    expect(buildContext(input(history, { events })).report.estimatedTokens).toBe(
      pure(history, { events }),
    );
  });
  it("跳过 inputTokens 为 0 的用量：回退到前一条有效锚点或纯估算", () => {
    const zeroUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    const zeroTail = (
      seq: number,
      tokens: number,
    ): Extract<HistoryEntry, { kind: "assistant" }> => ({
      ...assistant(seq, tokens),
      usage: zeroUsage,
    });
    const history: HistoryEntry[] = [
      assistant(1, 20, 12_000),
      tool(3, 100),
      {
        kind: "user",
        seq: 5,
        turnId: "t",
        messageId: "u",
        content: [{ type: "text", text: "abcd中文" }],
      },
      zeroTail(7, 5),
    ];
    // 锚点取 seq 1（12000 + 100），其后 tool(100) + user(3) + 全零 assistant(文本 5 + 空 toolCalls "[]" 1) 按字符估算
    expect(buildContext(input(history)).report.estimatedTokens).toBe(12_209);

    // 有效锚点与全零 assistant 之间发生压缩或切换模型，锚点仍失效
    const compacted: HistoryEntry[] = [
      ...history,
      {
        kind: "compaction",
        seq: 8,
        turnId: undefined,
        compactKind: "prune",
        throughSeq: 3,
        summary: undefined,
      },
      zeroTail(9, 4),
    ];
    const pure = (entries: HistoryEntry[], over: Partial<BuildContextInput> = {}) =>
      buildContext(
        input(
          entries.map((entry) =>
            entry.kind === "assistant" ? { ...entry, usage: undefined } : entry,
          ),
          over,
        ),
      ).report.estimatedTokens;
    expect(buildContext(input(compacted)).report.estimatedTokens).toBe(pure(compacted));

    const other = { ...small, ref: { provider: "other", model: "m1" } };
    const switchedEvents = [
      ev(4, "session.config_changed", { model: other.ref }),
      ev(6, "session.config_changed", { model: small.ref }),
    ];
    expect(buildContext(input(history, { events: switchedEvents })).report.estimatedTokens).toBe(
      pure(history, { events: switchedEvents }),
    );

    // 所有用量都是全零：退回纯估算
    const allZero: HistoryEntry[] = [zeroTail(1, 20), tool(3, 100), zeroTail(7, 5)];
    expect(buildContext(input(allZero)).report.estimatedTokens).toBe(pure(allZero));
  });
  it("锚点高于明细时报告差额，低于时按比例缩小各项并保持 chars 不变", () => {
    const high = buildContext(input([assistant(1, 1, 50_000)]));
    const accounted = (built: ReturnType<typeof buildContext>) =>
      built.report.sections.reduce((total, section) => total + section.estimatedTokens, 0) +
      (built.report.images?.estimatedTokens ?? 0);
    expect(high.report.estimatedTokens).toBe(50_100);
    expect(high.report.unattributedTokens).toBe(high.report.estimatedTokens - accounted(high));
    expect(high.report.unattributedTokens).toBeGreaterThan(0);

    const imgModel: ModelInfo = {
      ...small,
      capabilities: { ...small.capabilities, imageInput: true },
    };
    const imgAttachment: ImageAttachment = {
      type: "image",
      source: "paste",
      file: "a.png",
      mimeType: "image/png",
      sha256: "abc",
      bytes: 100,
    };
    const history: HistoryEntry[] = [
      {
        kind: "compaction",
        seq: 1,
        turnId: undefined,
        compactKind: "summary",
        throughSeq: 1,
        summary: "摘要内容".repeat(40),
      },
      {
        kind: "user",
        seq: 2,
        turnId: "t1",
        messageId: "u1",
        content: [{ type: "text", text: "用户提问".repeat(50) }],
        attachments: [imgAttachment],
      },
      tool(3, 800),
      {
        ...assistant(5, 20_000, 1000),
        usage: { inputTokens: 1000, outputTokens: 0 },
      },
    ];
    const unanchored = buildContext(
      input(
        history.map((e) => (e.kind === "assistant" ? { ...e, usage: undefined } : e)),
        { model: imgModel },
      ),
    );
    const low = buildContext(input(history, { model: imgModel }));
    expect(low.report.estimatedTokens).toBe(1000);
    expect(accounted(unanchored)).toBeGreaterThan(1000);
    expect(accounted(low)).toBe(1000);
    expect(low.report.unattributedTokens).toBeUndefined();
    const lowHistory = low.report.sections.find((section) => section.name === "history");
    const rawHistory = unanchored.report.sections.find((section) => section.name === "history");
    expect(lowHistory?.breakdown).toBeDefined();
    expect(
      (lowHistory?.breakdown?.user.estimatedTokens ?? 0) +
        (lowHistory?.breakdown?.assistant.estimatedTokens ?? 0) +
        (lowHistory?.breakdown?.tool.estimatedTokens ?? 0) +
        (lowHistory?.breakdown?.summary.estimatedTokens ?? 0),
    ).toBe(lowHistory?.estimatedTokens);
    expect(low.report.images?.count).toBe(1);
    expect(low.report.images?.estimatedTokens).toBeLessThan(1600);
    expect(low.report.totalChars).toBe(unanchored.report.totalChars);
    expect(low.report.sections.map((s) => s.chars)).toEqual(
      unanchored.report.sections.map((s) => s.chars),
    );
    expect({
      user: lowHistory?.breakdown?.user.chars,
      assistant: lowHistory?.breakdown?.assistant.chars,
      tool: lowHistory?.breakdown?.tool.chars,
      summary: lowHistory?.breakdown?.summary.chars,
    }).toEqual({
      user: rawHistory?.breakdown?.user.chars,
      assistant: rawHistory?.breakdown?.assistant.chars,
      tool: rawHistory?.breakdown?.tool.chars,
      summary: rawHistory?.breakdown?.summary.chars,
    });
  });

  it("无锚点时明细大于总量（含 providerData）按比例缩小各项且 chars 不变", () => {
    const providerData = { sig: "x".repeat(4000) };
    const opaque = JSON.stringify(providerData);
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 1,
        turnId: "t1",
        messageId: "u1",
        content: [{ type: "text", text: "用户消息".repeat(30) }],
      },
      {
        ...assistant(2, 1),
        model: model.ref,
        content: [{ type: "reasoning", text: "推理".repeat(20), providerData }],
      },
      tool(3, 400),
    ];
    const scaled = buildContext(baseInput({ history }));
    const plain = buildContext(
      baseInput({
        history: history.map((e) =>
          e.kind === "assistant"
            ? { ...e, content: [{ type: "reasoning", text: "推理".repeat(20) }] }
            : e,
        ),
      }),
    );
    const accounted = (built: ReturnType<typeof buildContext>) =>
      built.report.sections.reduce((total, section) => total + section.estimatedTokens, 0) +
      (built.report.images?.estimatedTokens ?? 0);
    expect(scaled.report.estimatedTokens).toBe(plain.report.estimatedTokens);
    expect(scaled.report.unattributedTokens).toBeUndefined();
    expect(accounted(scaled)).toBe(scaled.report.estimatedTokens);
    const scaledHistory = scaled.report.sections.find((s) => s.name === "history");
    const plainHistory = plain.report.sections.find((s) => s.name === "history");
    expect(scaledHistory?.breakdown).toBeDefined();
    expect(
      (scaledHistory?.breakdown?.user.estimatedTokens ?? 0) +
        (scaledHistory?.breakdown?.assistant.estimatedTokens ?? 0) +
        (scaledHistory?.breakdown?.tool.estimatedTokens ?? 0) +
        (scaledHistory?.breakdown?.summary.estimatedTokens ?? 0),
    ).toBe(scaledHistory?.estimatedTokens);
    expect(scaledHistory?.breakdown?.assistant.chars).toBe(
      (plainHistory?.breakdown?.assistant.chars ?? 0) + opaque.length,
    );
    expect(scaledHistory?.breakdown?.user.chars).toBe(plainHistory?.breakdown?.user.chars);
    expect(scaledHistory?.breakdown?.tool.chars).toBe(plainHistory?.breakdown?.tool.chars);
  });

  it("明细缩放不影响 overBudget、mustCompact、compaction 与 projectedTokens", () => {
    const providerData = { sig: "p".repeat(8000) };
    const makeHistory = (withOpaque: boolean): HistoryEntry[] => [
      {
        kind: "user",
        seq: 1,
        turnId: "t1",
        messageId: "u1",
        content: [{ type: "text", text: "a".repeat(400) }],
      },
      tool(2, 15_000),
      {
        ...assistant(4, 200),
        model: small.ref,
        content: [
          {
            type: "reasoning",
            text: "r".repeat(200),
            ...(withOpaque ? { providerData } : {}),
          },
        ],
      },
      tool(5, 25_000),
    ];
    const withOpaqueHistory = makeHistory(true);
    const plainHistory = makeHistory(false);
    const scaled = buildContext(input(withOpaqueHistory));
    const baseline = buildContext(input(plainHistory));
    expect(scaled.report.estimatedTokens).toBe(baseline.report.estimatedTokens);
    expect(scaled.overBudget).toBe(true);
    expect(scaled.mustCompact).toBe(true);
    expect(scaled.compaction?.kind).toBe("prune");
    expect(scaled.overBudget).toBe(baseline.overBudget);
    expect(scaled.mustCompact).toBe(baseline.mustCompact);
    expect(scaled.compaction?.kind).toBe(baseline.compaction?.kind);
    expect(scaled.compaction?.throughSeq).toBe(baseline.compaction?.throughSeq);
    expect(projectedTokens(withOpaqueHistory, small)).toBe(projectedTokens(plainHistory, small));

    // 有锚点且锚点低于明细：预防性修剪（overBudget=false, mustCompact=false）与强制超预算（overBudget=true, mustCompact=true）
    const B = inputBudgetTokens(small);
    const preventiveAnchor = Math.floor(B * 0.85);
    const anchoredPreventive = buildContext(
      input([
        tool(1, 20_000),
        tool(3, 15_000),
        {
          ...assistant(5, 20_000, preventiveAnchor),
          usage: { inputTokens: preventiveAnchor, outputTokens: 0 },
        },
      ]),
    );
    expect(anchoredPreventive.report.estimatedTokens).toBe(preventiveAnchor);
    expect(anchoredPreventive.overBudget).toBe(false);
    expect(anchoredPreventive.mustCompact).toBe(false);
    expect(anchoredPreventive.compaction?.kind).toBe("prune");
    expect(anchoredPreventive.report.sections.reduce((a, s) => a + s.estimatedTokens, 0)).toBe(
      preventiveAnchor,
    );

    const anchoredOverBudget = buildContext(
      input([
        {
          kind: "user",
          seq: 1,
          turnId: "t1",
          messageId: "u1",
          content: [{ type: "text", text: "a".repeat(200) }],
        },
        tool(2, 40_000),
        {
          ...assistant(4, 80_000, 30_000),
          usage: { inputTokens: 30_000, outputTokens: 0 },
        },
      ]),
    );
    expect(anchoredOverBudget.report.estimatedTokens).toBe(30_000);
    expect(anchoredOverBudget.overBudget).toBe(true);
    expect(anchoredOverBudget.mustCompact).toBe(true);
    expect(anchoredOverBudget.compaction?.kind).toBe("prune");
    expect(anchoredOverBudget.report.sections.reduce((a, s) => a + s.estimatedTokens, 0)).toBe(
      30_000,
    );
  });

  it("最大余数法与报告缩放边界：极小总量、零项、单 section", () => {
    expect(scaleLargestRemainder([100, 100, 100, 100], 3)).toEqual([1, 1, 1, 0]);
    expect(scaleLargestRemainder([5, 3, 2], 3)).toEqual([1, 1, 1]);
    expect(scaleLargestRemainder([0, 10, 0, 10], 3)).toEqual([0, 2, 0, 1]);
    expect(scaleLargestRemainder([500], 3)).toEqual([3]);
    expect(scaleLargestRemainder([10, 20, 30], 60)).toEqual([10, 20, 30]);
    expect(scaleLargestRemainder([10, 20], 0)).toEqual([0, 0]);

    // 端到端极小总量（target = 3）且 history 内存在为 0 的细分项
    const tiny = buildContext(
      input([
        {
          ...assistant(1, 20_000, 3),
          usage: { inputTokens: 3, outputTokens: 0 },
        },
      ]),
    );
    expect(tiny.report.estimatedTokens).toBe(3);
    expect(tiny.report.unattributedTokens).toBeUndefined();
    expect(
      tiny.report.sections.reduce((a, s) => a + s.estimatedTokens, 0) +
        (tiny.report.images?.estimatedTokens ?? 0),
    ).toBe(3);
    const tinyHistory = tiny.report.sections.find((s) => s.name === "history");
    expect(tinyHistory?.breakdown).toBeDefined();
    expect(tinyHistory?.breakdown?.user.estimatedTokens).toBe(0);
    expect(tinyHistory?.breakdown?.tool.estimatedTokens).toBe(0);
    expect(tinyHistory?.breakdown?.summary.estimatedTokens).toBe(0);
    expect(
      (tinyHistory?.breakdown?.user.estimatedTokens ?? 0) +
        (tinyHistory?.breakdown?.assistant.estimatedTokens ?? 0) +
        (tinyHistory?.breakdown?.tool.estimatedTokens ?? 0) +
        (tinyHistory?.breakdown?.summary.estimatedTokens ?? 0),
    ).toBe(tinyHistory?.estimatedTokens);
  });
  it("content providerData 计入 assistant，但不改变 estimated", () => {
    const providerData = { sig: "x".repeat(80) };
    const opaque = JSON.stringify(providerData);
    const entry = (data: unknown): Extract<HistoryEntry, { kind: "assistant" }> => ({
      ...assistant(1, 1, 50_000),
      content: [{ type: "reasoning", text: "想", providerData: data }],
    });
    const withData = buildContext(input([entry(providerData)]));
    const without = buildContext(input([entry(undefined)]));
    expect(withData.report.estimatedTokens).toBe(without.report.estimatedTokens);
    expect(withData.report.estimatedTokens).toBe(50_100);
    const assistantTokens = (built: ReturnType<typeof buildContext>) =>
      built.report.sections.find((section) => section.name === "history")?.breakdown?.assistant
        .estimatedTokens;
    expect(assistantTokens(withData)).toBe(
      (assistantTokens(without) ?? 0) + estimateTokens(opaque),
    );
    expect(withData.report.unattributedTokens).toBe(
      (without.report.unattributedTokens ?? 0) - estimateTokens(opaque),
    );
    const plain = buildContext(
      baseInput({
        history: [
          {
            ...assistant(1, 1),
            model: model.ref,
            content: [{ type: "reasoning", text: "想", providerData }],
          },
        ],
      }),
    );
    const stripped = buildContext(
      baseInput({
        history: [
          {
            ...assistant(1, 1),
            model: model.ref,
            content: [{ type: "reasoning", text: "想" }],
          },
        ],
      }),
    );
    expect(plain.report.estimatedTokens).toBe(stripped.report.estimatedTokens);
    expect(plain.report.unattributedTokens).toBeUndefined();
  });
});

describe("ADR-0066 修剪调用参数投影", () => {
  const long = "x".repeat(500);
  const shortened = `${"x".repeat(200)}…[已省略 300 字符]`;
  const args = {
    path: "a.txt",
    text: long,
    nested: { count: 42, enabled: true, empty: null, items: [long, "短", false, { [long]: long }] },
    atLimit: "x".repeat(200),
    overLimit: "x".repeat(201),
  };
  const assistant = (
    seq: number,
    callId: string,
  ): Extract<HistoryEntry, { kind: "assistant" }> => ({
    kind: "assistant",
    seq,
    turnId: "t",
    messageId: `a${seq}`,
    model: model.ref,
    protocol: "gemini",
    content: [],
    toolCalls: [{ callId, name: "arbitrary", input: args }],
    usage: undefined,
    finishReason: "tool_calls",
  });
  const tool = (seq: number, callId: string): Extract<HistoryEntry, { kind: "tool" }> => ({
    kind: "tool",
    seq,
    turnId: "t",
    callId,
    name: "arbitrary",
    status: "ok",
    modelContent: "ok",
  });
  const compact: HistoryEntry = {
    kind: "compaction",
    seq: 5,
    turnId: "t",
    compactKind: "prune",
    throughSeq: 2,
    summary: undefined,
  };
  const input = (history: HistoryEntry[]) =>
    baseInput({ history, model: { ...model, protocol: "gemini" } });
  const calls = (built: ReturnType<typeof buildContext>) =>
    built.request.messages.flatMap((m) => (m.role === "assistant" ? m.toolCalls : []));

  it("按结果截止点截短，保留结构/所有键/标量，且历史不变、重建确定、增量前缀稳定", () => {
    const history = [assistant(1, "a"), tool(2, "a"), assistant(3, "b"), tool(4, "b"), compact];
    const original = JSON.stringify(history);
    const built = buildContext(input(history));
    expect(calls(built)[0]?.input).toEqual({
      ...args,
      text: shortened,
      overLimit: `${"x".repeat(200)}…[已省略 1 字符]`,
      nested: { ...args.nested, items: [shortened, "短", false, { [long]: shortened }] },
    });
    expect(calls(built)[1]?.input).toEqual(args);
    expect(JSON.parse(JSON.stringify(calls(built)[0]?.input))).toEqual(calls(built)[0]?.input);
    expect(JSON.stringify(history)).toBe(original);
    expect(JSON.stringify(buildContext(input(history)).request)).toBe(
      JSON.stringify(built.request),
    );
    const next = buildContext(input([...history, assistant(6, "c"), tool(7, "c")]));
    expect(JSON.stringify(next.request.messages.slice(0, built.request.messages.length))).toBe(
      JSON.stringify(built.request.messages),
    );
    const toolMessages = built.request.messages.filter((m) => m.role === "tool");
    const serialized = calls(built).map((c) => JSON.stringify([c]));
    const expectedTokens =
      serialized.reduce((n, s) => n + estimateTokens(s), 0) +
      toolMessages.reduce((n, m) => n + estimateTokens(m.content), 0);
    const expectedChars =
      serialized.reduce((n, s) => n + s.length, 0) +
      toolMessages.reduce((n, m) => n + m.content.length, 0);
    expect(built.report.sections.find((s) => s.name === "history")?.breakdown?.tool).toEqual({
      chars: expectedChars,
      estimatedTokens: expectedTokens,
    });
    expect(projectedTokens(history, { ...model, protocol: "gemini" })).toBe(expectedTokens);
  });

  it.each(["call", "parallel", "reasoning", "text"] as const)(
    "%s 上带 providerData 时整组参数原样保留，跨协议去除数据后可以截短",
    (where) => {
      const entry = assistant(1, "a");
      if (where === "call" || where === "parallel") {
        entry.toolCalls[0] = {
          callId: "a",
          name: "arbitrary",
          input: args,
          providerData: { opaque: "signature" },
        };
        if (where === "parallel")
          entry.toolCalls.push({ callId: "b", name: "arbitrary", input: args });
      } else {
        entry.content = [{ type: where, text: "signed", providerData: { opaque: "signature" } }];
      }
      const history = [entry, tool(2, "a"), tool(3, "b"), { ...compact, throughSeq: 3 }];
      expect(calls(buildContext(input(history))).every((c) => c.input === args)).toBe(true);
      const switched = buildContext({
        ...input(history),
        model: { ...model, protocol: "anthropic" },
      });
      expect(calls(switched).every((c) => (c.input as typeof args).text === shortened)).toBe(true);
      expect(calls(switched).every((c) => c.providerData === undefined)).toBe(true);
    },
  );

  it("pinResult 与未结算调用不截短；可解析 rawInput 保持合法 JSON，解析失败原样保留", () => {
    const entry = assistant(1, "a");
    entry.toolCalls.push({ callId: "pending", name: "other", input: args });
    const pinned = [entry, { ...tool(2, "a"), pinResult: true }, compact];
    expect(calls(buildContext(input(pinned))).every((c) => c.input === args)).toBe(true);
    entry.toolCalls[0] = { callId: "a", name: "other", rawInput: JSON.stringify(args) };
    const built = buildContext(input([entry, tool(2, "a"), compact]));
    expect(JSON.parse(calls(built)[0]?.rawInput ?? "{}")).toMatchObject({ text: shortened });
    expect(calls(built)[1]?.input).toBe(args);
    entry.toolCalls[0] = { callId: "a", name: "other", rawInput: '{"invalid":' };
    expect(calls(buildContext(input([entry, tool(2, "a"), compact])))[0]?.rawInput).toBe(
      '{"invalid":',
    );
  });

  it("回收门槛计入参数截短，即使工具输出很短也能达到 L/2", () => {
    const entry = assistant(1, "a");
    const call = { callId: "a", name: "arbitrary", input: { text: "中".repeat(120_500) } };
    entry.toolCalls[0] = call;
    const large: ModelInfo = { ...model, protocol: "gemini", contextWindow: 1_009_024 };
    const anchor: HistoryEntry = {
      ...assistant(4, "anchor"),
      toolCalls: [],
      usage: { inputTokens: 210_000, outputTokens: 0 },
    };
    const history = [entry, tool(2, "a"), anchor];
    const built = buildContext(
      baseInput({ model: large, history, events: [ev(3, "turn.completed", {})] }),
    );
    expect(built.compaction).toEqual({ kind: "prune", throughSeq: 3 });
    const before = projectedTokens(history, large);
    const after = projectedTokens([...history, { ...compact, throughSeq: 3 }], large);
    expect(before - after).toBeGreaterThan(100_000);
    entry.toolCalls[0] = { ...call, providerData: { opaque: "signature" } };
    expect(
      buildContext(baseInput({ model: large, history, events: [ev(3, "turn.completed", {})] }))
        .compaction,
    ).toBeUndefined();
  });
});

describe("压缩边界与有效历史（context.md 6.3/6.4）", () => {
  const toolEntry = (seq: number, content: string): HistoryEntry => ({
    kind: "tool",
    seq,
    turnId: "t",
    callId: `c${seq}`,
    name: "read",
    status: "ok",
    modelContent: content,
    inputSummary: "path=a.txt",
  });
  const assistantEntry = (seq: number, callIds: string[] = []): HistoryEntry => ({
    kind: "assistant",
    seq,
    turnId: "t",
    messageId: `a${seq}`,
    model: { provider: "test", model: "m1" },
    content: [{ type: "text", text: "ok" }],
    toolCalls: callIds.map((callId) => ({ callId, name: "read" })),
    usage: undefined,
    finishReason: callIds.length > 0 ? "tool_calls" : "stop",
  });

  it("closedBoundaries：turn.completed 与全部结算的 tool.completed", () => {
    const events = [
      ev(1, "session.created", {}),
      ev(2, "turn.started", { turnIndex: 1 }),
      ev(3, "message.assistant", { toolCalls: [{ callId: "c1" }, { callId: "c2" }] }),
      ev(4, "tool.completed", { callId: "c1" }), // 仍有未结算调用，不是边界
      ev(5, "tool.completed", { callId: "c2" }), // 全部结算 → 边界
      ev(6, "turn.completed", {}),
      ev(7, "turn.started", { turnIndex: 2 }),
    ];
    expect(closedBoundaries(events)).toEqual([5, 6]);
  });

  it("prune：throughSeq 及之前的工具结果替换为占位说明", () => {
    const history: HistoryEntry[] = [
      toolEntry(3, "x".repeat(5000)),
      {
        kind: "compaction",
        seq: 4,
        turnId: "t",
        compactKind: "prune",
        throughSeq: 3,
        summary: undefined,
      },
      toolEntry(5, "新结果"),
    ];
    const built = buildContext(baseInput({ history }));
    const msgs = built.request.messages.filter((m) => m.role === "tool");
    expect(msgs).toHaveLength(2);
    expect(msgs[0]?.role === "tool" && msgs[0].content).toContain("输出已省略");
    expect(msgs[0]?.role === "tool" && msgs[0].content).toContain("path=a.txt");
    expect(msgs[1]?.role === "tool" && msgs[1].content).toBe("新结果");
  });

  it("summary：throughSeq 及之前的条目被丢弃，摘要文本成为历史首条", () => {
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 1,
        turnId: "t",
        messageId: "u",
        content: [{ type: "text", text: "旧输入" }],
      },
      toolEntry(2, "旧结果"),
      {
        kind: "compaction",
        seq: 3,
        turnId: undefined,
        compactKind: "summary",
        throughSeq: 2,
        summary: "此前进展摘要",
      },
      toolEntry(4, "新结果"),
    ];
    const built = buildContext(baseInput({ history }));
    const msgs = built.request.messages;
    expect(msgs).toHaveLength(2);
    expect(msgs[0]?.role === "user" && JSON.stringify(msgs[0].content)).toContain("此前进展摘要");
    expect(JSON.stringify(msgs)).not.toContain("旧输入");
    expect(JSON.stringify(msgs)).not.toContain("旧结果");
  });

  it("最新摘要之后的新修剪才生效；摘要前的修剪被忽略", () => {
    const history: HistoryEntry[] = [
      toolEntry(1, "A"),
      {
        kind: "compaction",
        seq: 2,
        turnId: "t",
        compactKind: "prune",
        throughSeq: 1,
        summary: undefined,
      },
      {
        kind: "compaction",
        seq: 3,
        turnId: undefined,
        compactKind: "summary",
        throughSeq: 2,
        summary: "S",
      },
      toolEntry(4, "B"),
      {
        kind: "compaction",
        seq: 5,
        turnId: "t",
        compactKind: "prune",
        throughSeq: 4,
        summary: undefined,
      },
      toolEntry(6, "C"),
    ];
    const built = buildContext(baseInput({ history }));
    const text = JSON.stringify(built.request.messages);
    expect(text).not.toContain('"A"'); // 被摘要覆盖
    expect(text).toContain("输出已省略"); // seq4 被新修剪占位
    expect(text).toContain('"C"'); // 修剪截止之后的结果正常呈现
  });

  it("超过 80% 阈值且存在新边界 → 给出 prune 计划", () => {
    // 预算 8000-256-1024=6720，阈值 5376；构造 ~6000 token 的历史
    const big = "x".repeat(20_000);
    const history: HistoryEntry[] = [assistantEntry(2, ["c3"]), toolEntry(3, big)];
    const events = [
      ev(1, "session.created", {}),
      ev(2, "message.assistant", { toolCalls: [{ callId: "c3" }] }),
      ev(3, "tool.completed", { callId: "c3" }),
    ];
    const built = buildContext(
      baseInput({
        history,
        events,
        model: { ...model, contextWindow: 8_000, maxOutputTokens: 256 },
      }),
    );
    expect(built.compaction).toEqual({ kind: "prune", throughSeq: 3 });
    expect(built.overBudget).toBe(false);
    expect(built.mustCompact).toBe(false);
  });

  it("无 events 输入时不产生压缩计划", () => {
    const big = "x".repeat(400_000);
    const built = buildContext(baseInput({ history: [toolEntry(1, big)] }));
    expect(built.compaction).toBeUndefined();
    expect(built.mustCompact).toBe(true);
  });
});

describe("L2 摘要请求（context.md 6.2/6.6）", () => {
  const hist: HistoryEntry[] = [
    {
      kind: "user",
      seq: 1,
      turnId: "t",
      messageId: "u",
      content: [{ type: "text", text: "目标：修 bug" }],
    },
    {
      kind: "tool",
      seq: 2,
      turnId: "t",
      callId: "c",
      name: "read",
      status: "ok",
      modelContent: "file body",
    },
  ];
  const events = [
    ev(1, "session.created", {}),
    ev(2, "turn.started", {}),
    ev(3, "turn.completed", {}),
  ];

  it("buildSummaryRequest：转录 + 指令，maxOutput 有上限，不带工具", () => {
    const req = buildSummaryRequest({ history: hist, model, throughSeq: 3 });
    expect(req.system[0]?.text).toMatchInlineSnapshot(`
      "你是 Nocturne 会话的压缩器。把给定的会话转录压缩为一段结构化中文摘要，供后续模型继续任务时阅读。
      摘要必须包含这几项：
      1. 用户的总体目标。
      2. 已经完成的工作及结论：逐条写出已提交的提交（哈希和标题）、已写出或修改的文件与报告。
      3. 当前任务清单的真实状态：逐项写明已完成、进行中、待办，不要重置或改写。
      4. 关键文件与工具调用结果。
      5. 未决事项，以及下一步要做什么：从已完成的部分接着往下做，不要从头开始。
      6. 已经加载的技能名（需要正文时可重新加载）。
      "已完成"以转录里的工具结果为准（例如 git commit 的输出）；没有证据的不要写成已完成。
      原样保留带行号的文件路径、关键函数签名和关键代码行、精确报错、具体数值和配置值。保留决定及理由、用户原始要求和约束及其后续修改，并为关键条目标注出处 [seq N]。
      可省略已提取结论的冗长日志、同一文件的重复读取、走不通的探索过程和得出结论前的中间步骤。保留从失败中得到的教训。
      篇幅不足时，按目标、决定及理由、产出物、结论、教训的顺序取舍。
      在摘要中注明：细节以 seq 为准，可用 history_read 回读核对。
      只输出摘要正文，不要寒暄、不要复述指令。"
    `);
    expect(req.tools).toHaveLength(0);
    expect(req.maxOutputTokens).toBeLessThanOrEqual(4_000);
    const user = req.messages.find((m) => m.role === "user");
    expect(user && JSON.stringify(user.content)).toContain("目标：修 bug");
    expect(user && JSON.stringify(user.content)).toContain("file body");
  });

  it("chooseSummaryBoundary：装得进窗口时取最近边界，装不下向前回退", () => {
    expect(chooseSummaryBoundary(events, hist, model)).toBe(3);
    // 极小窗口：任何边界都装不下
    const tiny = { ...model, contextWindow: 100, maxOutputTokens: 50 };
    expect(chooseSummaryBoundary(events, hist, tiny)).toBeUndefined();
    // 空历史无边界
    expect(chooseSummaryBoundary([], [], model)).toBeUndefined();
  });

  it("renderTranscript：摘要事件渲染为 [会话历史摘要] 段", () => {
    const withSummary: HistoryEntry[] = [
      ...hist,
      {
        kind: "compaction",
        seq: 3,
        turnId: undefined,
        compactKind: "summary",
        throughSeq: 2,
        summary: "旧摘要",
      },
      {
        kind: "user",
        seq: 4,
        turnId: "t",
        messageId: "u2",
        content: [{ type: "text", text: "新输入" }],
      },
    ];
    const text = renderTranscript(withSummary, "test");
    expect(text).toContain("会话历史摘要");
    expect(text).toContain("旧摘要");
    expect(text).not.toContain("目标：修 bug"); // 被摘要覆盖
    expect(text).toContain("新输入");
  });
});

describe("自动 L2 与进行中输入保留（context.md 6.5）", () => {
  const evT = (
    seq: number,
    type: DurableEvent["type"],
    payload: Record<string, unknown>,
    turnId: string,
  ): DurableEvent => ({ ...ev(seq, type, payload), turnId }) as DurableEvent;

  it("无新闭合边界（本轮已修剪）且仍超阈值 → 给出携带请求的 summary 计划", () => {
    // 预算 8000-256-1024=6720 token，阈值 5376；工具结果已被修剪为占位，
    // 超阈值部分来自未持久化的 pending 输入（不进摘要转录）
    const history: HistoryEntry[] = [
      {
        kind: "assistant",
        seq: 2,
        turnId: "t1",
        messageId: "a2",
        model: { provider: "test", model: "m1" },
        content: [{ type: "text", text: "ok" }],
        toolCalls: [{ callId: "c3", name: "read" }],
        usage: undefined,
        finishReason: "tool_calls",
      },
      {
        kind: "tool",
        seq: 3,
        turnId: "t1",
        callId: "c3",
        name: "read",
        status: "ok",
        modelContent: "x".repeat(2_000),
        inputSummary: "path=a",
      },
      {
        kind: "compaction",
        seq: 4,
        turnId: "t1",
        compactKind: "prune",
        throughSeq: 3,
        summary: undefined,
      },
    ];
    const events = [
      evT(1, "turn.started", { turnIndex: 1 }, "t1"),
      evT(3, "tool.completed", { callId: "c3" }, "t1"),
      evT(4, "context.compacted", { kind: "prune", throughSeq: 3 }, "t1"),
    ];
    const built = buildContext(
      baseInput({
        history,
        events,
        model: { ...model, contextWindow: 8_000, maxOutputTokens: 256 },
        pendingMessages: [{ role: "user", content: [{ type: "text", text: "y".repeat(23_000) }] }],
      }),
    );
    expect(built.compaction?.kind).toBe("summary");
    expect(built.compaction?.throughSeq).toBe(3);
    expect(built.compaction?.summaryRequest).toBeDefined();
    expect(built.compaction?.summaryRequest?.tools).toEqual(built.request.tools);
    expect(built.compaction?.summaryRequest?.maxOutputTokens).toBeLessThanOrEqual(4_000);
  });

  it("进行中 Turn 的 message.user 被摘要覆盖时重新注入，保证当前任务不丢", () => {
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 2,
        turnId: "t1",
        messageId: "u2",
        content: [{ type: "text", text: "当前任务：修复登录" }],
      },
      {
        kind: "assistant",
        seq: 3,
        turnId: "t1",
        messageId: "a3",
        model: { provider: "test", model: "m1" },
        content: [{ type: "text", text: "读取中" }],
        toolCalls: [{ callId: "c4", name: "read" }],
        usage: undefined,
        finishReason: "tool_calls",
      },
      {
        kind: "tool",
        seq: 4,
        turnId: "t1",
        callId: "c4",
        name: "read",
        status: "ok",
        modelContent: "body",
      },
      {
        kind: "compaction",
        seq: 5,
        turnId: "t1",
        compactKind: "summary",
        throughSeq: 4,
        summary: "前半段摘要",
      },
    ];
    const events = [
      evT(1, "turn.started", { turnIndex: 1 }, "t1"),
      evT(4, "tool.completed", { callId: "c4" }, "t1"),
      evT(5, "context.compacted", { kind: "summary", throughSeq: 4, summary: "前半段摘要" }, "t1"),
    ];
    const built = buildContext(baseInput({ history, events }));
    // 摘要覆盖 seq≤4：只剩摘要消息 + 重新注入的当前任务
    expect(built.request.messages).toHaveLength(2);
    const last = built.request.messages[1];
    expect(last?.role === "user" && JSON.stringify(last.content)).toContain("当前任务：修复登录");
  });

  it("ADR-0070：被摘要覆盖的插话与原始请求合并成同一条重新注入的消息", () => {
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 2,
        turnId: "t1",
        messageId: "u2",
        content: [{ type: "text", text: "当前任务：修复登录" }],
      },
      {
        kind: "user",
        seq: 3,
        turnId: "t1",
        messageId: "u3",
        steer: true,
        content: [{ type: "text", text: "补充：改用蓝色主题" }],
      },
      {
        kind: "assistant",
        seq: 4,
        turnId: "t1",
        messageId: "a4",
        model: { provider: "test", model: "m1" },
        content: [{ type: "text", text: "已调整" }],
        toolCalls: [],
        usage: undefined,
        finishReason: "stop",
      },
      {
        kind: "compaction",
        seq: 5,
        turnId: "t1",
        compactKind: "summary",
        throughSeq: 3,
        summary: "前半段摘要",
      },
    ];
    const events = [
      evT(1, "turn.started", { turnIndex: 1 }, "t1"),
      evT(2, "message.user", { messageId: "u2" }, "t1"),
      evT(3, "message.user", { messageId: "u3", steer: true }, "t1"),
      evT(5, "context.compacted", { kind: "summary", throughSeq: 3, summary: "前半段摘要" }, "t1"),
    ];
    const built = buildContext(baseInput({ history, events }));
    // 摘要消息之外只有一条重新注入的 user 消息（原始请求 + 插话）
    const reinjected = built.request.messages.filter(
      (message) =>
        message.role === "user" && JSON.stringify(message.content).includes("当前 Turn 开始时"),
    );
    expect(reinjected).toHaveLength(1);
    const text = JSON.stringify(reinjected[0]?.content);
    expect(text).toContain("当前任务：修复登录");
    expect(text).toContain("补充：改用蓝色主题");
    // 插话在后
    expect(text.indexOf("修复登录")).toBeLessThan(text.indexOf("蓝色主题"));
  });

  it("r1126n-fix2：压缩重注入保留原任务内部图片与文字对应关系（不错位成两段文字后跟两图）", () => {
    // 原任务 [红图(开头),「请看左图」,蓝图(请看左图后),「请看右图」]。
    // 压缩重注入在原 content 前插入 MARK 前缀——原任务内部顺序可保留：
    // MARK 占索引0，原 afterBlock=N 重映射为 N+1，afterBlock=-1（开头）重映射为 0（MARK 后）。
    // 而非把 afterBlock 全剥掉变成两段文字后跟两图。
    const vision: ModelInfo = {
      ...model,
      capabilities: { ...model.capabilities, imageInput: true },
    };
    const mkAtt = (sha: string, afterBlock: number): ImageAttachment => ({
      type: "image",
      file: `img-${sha}.png`,
      mimeType: "image/png",
      bytes: 29,
      sha256: sha,
      width: 2,
      height: 3,
      source: "paste",
      afterBlock,
    });
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 2,
        turnId: "t1",
        messageId: "u2",
        content: [
          { type: "text", text: "请看左图" },
          { type: "text", text: "请看右图" },
        ],
        attachments: [mkAtt("red", -1), mkAtt("blue", 0)],
      },
      {
        kind: "assistant",
        seq: 3,
        turnId: "t1",
        messageId: "a3",
        model: { provider: "test", model: "m1" },
        content: [{ type: "text", text: "看到了" }],
        toolCalls: [],
        usage: undefined,
        finishReason: "stop",
      },
      {
        kind: "compaction",
        seq: 4,
        turnId: "t1",
        compactKind: "summary",
        throughSeq: 3,
        summary: "前半段摘要",
      },
    ];
    const events = [
      evT(1, "turn.started", { turnIndex: 1 }, "t1"),
      evT(2, "message.user", { messageId: "u2" }, "t1"),
      evT(4, "context.compacted", { kind: "summary", throughSeq: 3, summary: "前半段摘要" }, "t1"),
    ];
    const dataOfTwo = new Map([
      ["red", Buffer.from("bytes-red").toString("base64")],
      ["blue", Buffer.from("bytes-blue").toString("base64")],
    ]);
    const built = buildContext(
      baseInput({ history, events, model: vision, attachmentData: dataOfTwo }),
    );
    const reinjected = built.request.messages.find(
      (message) =>
        message.role === "user" && JSON.stringify(message.content).includes("当前 Turn 开始时"),
    );
    expect(reinjected).toBeDefined();
    if (reinjected?.role !== "user") return;
    // content 文本序：MARK / 请看左图 / 请看右图（占位无——两图都有效）
    const texts = reinjected.content.map((b) => b.text);
    expect(texts[0]).toContain("当前 Turn 开始时");
    expect(texts[1]).toBe("请看左图");
    expect(texts[2]).toBe("请看右图");
    // 图片 afterBlock 重映射保留对应关系：红图原-1（开头，c0前）→ 0（MARK后、请看左图前）；
    // 蓝图原0（c0=请看左图后）→ 1（请看左图在新索引1后）。不错位成全部末尾。
    const afters = reinjected.images?.map((i) => ({ sha: i.data, after: i.afterBlock })) ?? [];
    // 红图（bytes-red base64）在前、蓝图（bytes-blue base64）在后
    const redIdx = afters.findIndex((a) => a.sha === Buffer.from("bytes-red").toString("base64"));
    const blueIdx = afters.findIndex((a) => a.sha === Buffer.from("bytes-blue").toString("base64"));
    expect(redIdx).toBeGreaterThanOrEqual(0);
    expect(blueIdx).toBeGreaterThanOrEqual(0);
    expect(afters[redIdx]?.after).toBe(0);
    expect(afters[blueIdx]?.after).toBe(1);
  });

  it("r1126n-fix2：压缩重注入连续前置图保持提交顺序、旧无位置附件与插话附件追加末尾", () => {
    // 连续前置图（均 afterBlock=-1）平移后同槽（0）按提交顺序；无位置旧附件保持末尾追加；
    // 插话附件位置失真剥掉 afterBlock 追加末尾，不影响 original 内部顺序。
    const vision: ModelInfo = {
      ...model,
      capabilities: { ...model.capabilities, imageInput: true },
    };
    const mkAtt = (sha: string, afterBlock: number | undefined): ImageAttachment => ({
      type: "image",
      file: `img-${sha}.png`,
      mimeType: "image/png",
      bytes: 29,
      sha256: sha,
      width: 2,
      height: 3,
      source: "paste",
      ...(afterBlock !== undefined ? { afterBlock } : {}),
    });
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 2,
        turnId: "t1",
        messageId: "u2",
        content: [{ type: "text", text: "正文" }],
        // 两张连续前置图（leadA 先 leadB 后）+ 一张无位置旧附件
        attachments: [mkAtt("leadA", -1), mkAtt("leadB", -1), mkAtt("legacy", undefined)],
      },
      {
        kind: "user",
        seq: 3,
        turnId: "t1",
        messageId: "u3",
        steer: true,
        content: [{ type: "text", text: "插话补充" }],
        attachments: [mkAtt("steer-img", 0)],
      },
      {
        kind: "assistant",
        seq: 4,
        turnId: "t1",
        messageId: "a4",
        model: { provider: "test", model: "m1" },
        content: [{ type: "text", text: "好" }],
        toolCalls: [],
        usage: undefined,
        finishReason: "stop",
      },
      {
        kind: "compaction",
        seq: 5,
        turnId: "t1",
        compactKind: "summary",
        throughSeq: 4,
        summary: "前半段摘要",
      },
    ];
    const events = [
      evT(1, "turn.started", { turnIndex: 1 }, "t1"),
      evT(2, "message.user", { messageId: "u2" }, "t1"),
      evT(3, "message.user", { messageId: "u3", steer: true }, "t1"),
      evT(5, "context.compacted", { kind: "summary", throughSeq: 4, summary: "前半段摘要" }, "t1"),
    ];
    const allData = new Map(
      ["leadA", "leadB", "legacy", "steer-img"].map((s) => [
        s,
        Buffer.from(`b-${s}`).toString("base64"),
      ]),
    );
    const built = buildContext(
      baseInput({ history, events, model: vision, attachmentData: allData }),
    );
    const reinjected = built.request.messages.find(
      (message) =>
        message.role === "user" && JSON.stringify(message.content).includes("当前 Turn 开始时"),
    );
    expect(reinjected).toBeDefined();
    if (reinjected?.role !== "user") return;
    // content：MARK / 正文 / 插话补充（无占位——全部有效）
    const texts = reinjected.content.map((b) => b.text);
    expect(texts[1]).toBe("正文");
    expect(texts[2]).toBe("插话补充");
    const afterOf = (sha: string) =>
      reinjected.images?.find((i) => i.data === Buffer.from(`b-${sha}`).toString("base64"))
        ?.afterBlock;
    // 连续前置图：leadA/leadB 原 -1 → 平移 0，同槽（0）且 leadA 先于 leadB（提交顺序）
    expect(afterOf("leadA")).toBe(0);
    expect(afterOf("leadB")).toBe(0);
    const leadAIdx = reinjected.images?.findIndex(
      (i) => i.data === Buffer.from("b-leadA").toString("base64"),
    );
    const leadBIdx = reinjected.images?.findIndex(
      (i) => i.data === Buffer.from("b-leadB").toString("base64"),
    );
    expect(leadAIdx).toBeLessThan(leadBIdx ?? 0);
    // 旧无位置附件：保持 undefined（末尾追加）
    expect(afterOf("legacy")).toBeUndefined();
    // 插话附件：位置失真剥掉 → undefined（末尾追加），不混入 original 内部位置
    expect(afterOf("steer-img")).toBeUndefined();
  });

  // 日志分析（f0136a6d）：摘要压缩后模型把待办改回全部未开始并从头开工。
  // 待办全部完成 + 已提交 → 摘要压缩后，完成状态与提交信息必须仍在上下文里，
  // 且原始请求排在保留区之前，最后一条消息是模型自己的最新进展而不是"新请求"。
  const statefulHistory = (): { history: HistoryEntry[]; events: DurableEvent[] } => {
    const done = [
      { text: "实现", status: "completed" as const },
      { text: "提交与报告", status: "completed" as const },
    ];
    const commitOutput = "[main 9411b7a0] feat(mcp): map image blocks to attachments";
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 2,
        turnId: "t1",
        messageId: "u2",
        content: [{ type: "text", text: "按第3节进入第二阶段实现，先做开工检查" }],
      },
      {
        kind: "assistant",
        seq: 3,
        turnId: "t1",
        messageId: "a3",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [{ callId: "c4", name: "shell", input: { command: "git commit" } }],
        usage: undefined,
        finishReason: "tool_calls",
      },
      {
        kind: "tool",
        seq: 4,
        turnId: "t1",
        callId: "c4",
        name: "shell",
        status: "ok",
        modelContent: commitOutput,
      },
      {
        kind: "assistant",
        seq: 5,
        turnId: "t1",
        messageId: "a5",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [{ callId: "c6", name: "todo_write", input: { items: done } }],
        usage: undefined,
        finishReason: "tool_calls",
      },
      {
        kind: "tool",
        seq: 6,
        turnId: "t1",
        callId: "c6",
        name: "todo_write",
        status: "ok",
        modelContent: `任务清单已更新：2 项。\n\n${formatTodoBlock(done)}`,
        pinResult: true,
      },
      {
        kind: "compaction",
        seq: 7,
        turnId: "t1",
        compactKind: "summary",
        throughSeq: 4,
        summary: "已提交 9411b7a0 feat(mcp): map image blocks to attachments；报告已写出。",
      },
    ];
    const events = [
      evT(1, "turn.started", { turnIndex: 1 }, "t1"),
      evT(4, "tool.completed", { callId: "c4" }, "t1"),
      evT(6, "tool.completed", { callId: "c6" }, "t1"),
      evT(
        7,
        "context.compacted",
        { kind: "summary", throughSeq: 4, summary: "已提交 9411b7a0" },
        "t1",
      ),
    ];
    return { history, events };
  };

  it("摘要压缩后：待办完成状态与提交信息仍可见，原始请求排在保留区之前", () => {
    const { history, events } = statefulHistory();
    const todos = [
      { text: "实现", status: "completed" as const },
      { text: "提交与报告", status: "completed" as const },
    ];
    const built = buildContext(baseInput({ history, events, todos }));
    const texts = built.request.messages.map((m) =>
      m.role === "tool" ? m.content : JSON.stringify(m.content),
    );
    const joined = texts.join("\n");
    // 摘要保留提交的哈希和标题；清单（已完成）在保留区的 todo_write 结果里原样可见
    expect(joined).toContain("9411b7a0 feat(mcp): map image blocks to attachments");
    expect(joined).toContain('"status":"completed"');
    expect(joined).not.toContain('"status":"pending"');
    // 顺序：摘要 → 原始请求（带"不是新请求"说明）→ 保留区；最后一条是模型自己的工具结果
    const summaryAt = texts.findIndex((t) => t.includes("[会话历史摘要]"));
    const taskAt = texts.findIndex((t) => t.includes("按第3节进入第二阶段实现"));
    const retainedAt = texts.findIndex((t) => t.includes("任务清单已更新"));
    expect(summaryAt).toBe(0);
    expect(taskAt).toBeGreaterThan(summaryAt);
    expect(taskAt).toBeLessThan(retainedAt);
    expect(texts[taskAt]).toContain("不是新的请求");
    expect(built.request.messages.at(-1)?.role).toBe("tool");
  });

  it("清单已不在投影里时，压缩后固定注入在摘要之后、原始请求之前", () => {
    const { history, events } = statefulHistory();
    // 去掉保留区里的 todo_write 结果，模拟清单被摘要覆盖
    const covered = history.filter((e) => e.seq !== 5 && e.seq !== 6);
    const todos = [{ text: "提交与报告", status: "completed" as const }];
    const built = buildContext(baseInput({ history: covered, events, todos }));
    const texts = built.request.messages.map((m) =>
      m.role === "tool" ? m.content : JSON.stringify(m.content),
    );
    const todoAt = texts.findIndex((t) => t.includes("提交与报告"));
    const taskAt = texts.findIndex((t) => t.includes("按第3节进入第二阶段实现"));
    expect(todoAt).toBe(1);
    expect(taskAt).toBe(2);
    expect(texts[todoAt]).toContain("completed");
  });

  it("摘要请求要求写出提交、任务清单真实状态与下一步；重新注入的请求不进摘要输入", () => {
    const { history, events } = statefulHistory();
    const built = buildContext(baseInput({ history, events }));
    const req = buildSummaryRequest({
      history,
      model,
      throughSeq: 6,
      mainRequest: built.request,
      events,
    });
    const instruction = JSON.stringify(req.messages.at(-1)?.content);
    for (const keyword of ["提交", "哈希", "任务清单", "真实状态", "下一步", "不要从头开始"])
      expect(instruction).toContain(keyword);
    expect(JSON.stringify(req.messages)).not.toContain("不是新的请求");
  });
});

describe("图片附件投影（ADR-0023）", () => {
  const visionModel: ModelInfo = {
    ...model,
    capabilities: { ...model.capabilities, imageInput: true },
  };
  const att = (sha: string, label?: string): ImageAttachment => ({
    type: "image",
    file: `img-${sha}.png`,
    mimeType: "image/png",
    bytes: 29,
    sha256: sha,
    width: 2,
    height: 3,
    source: "read",
    ...(label !== undefined ? { label } : {}),
  });
  const toolWithAtt = (seq: number, sha: string): HistoryEntry => ({
    kind: "tool",
    seq,
    turnId: "t",
    callId: `c${seq}`,
    name: "read",
    status: "ok",
    modelContent: `out${seq}`,
    attachments: [att(sha)],
  });
  const userWithAtt = (seq: number, sha: string, label?: string): HistoryEntry => ({
    kind: "user",
    seq,
    turnId: "t",
    messageId: `u${seq}`,
    content: [{ type: "text", text: "看看这个" }],
    attachments: [att(sha, label)],
  });
  const dataOf = (...shas: string[]): ReadonlyMap<string, string> =>
    new Map(shas.map((s) => [s, Buffer.from(`bytes-of-${s}`).toString("base64")]));

  it("支持看图：tool/user 附件投影为 images（base64）", () => {
    const built = buildContext(
      baseInput({
        history: [toolWithAtt(1, "a"), userWithAtt(2, "b")],
        model: visionModel,
        attachmentData: dataOf("a", "b"),
      }),
    );
    const toolMsg = built.request.messages[0];
    expect(toolMsg?.role === "tool" && toolMsg.images?.[0]?.data).toBe(
      Buffer.from("bytes-of-a").toString("base64"),
    );
    expect(toolMsg?.role === "tool" && toolMsg.images?.[0]?.mimeType).toBe("image/png");
    const userMsg = built.request.messages[1];
    expect(userMsg?.role === "user" && userMsg.images).toHaveLength(1);
    // 占位不外溢：文本保持原样
    expect(toolMsg?.role === "tool" && toolMsg.content).toBe("out1");
  });

  it("不支持看图：附件换成占位文字（tool 追加 content；user 追加 text 块）", () => {
    const built = buildContext(
      baseInput({
        history: [toolWithAtt(1, "a"), userWithAtt(2, "b")],
        attachmentData: dataOf("a", "b"),
      }),
    );
    const toolMsg = built.request.messages[0];
    expect(toolMsg?.role === "tool" && toolMsg.images).toBeUndefined();
    expect(toolMsg?.role === "tool" && toolMsg.content).toBe(
      "out1\n[image omitted: current model does not support image input]",
    );
    const userMsg = built.request.messages[1];
    expect(userMsg?.role === "user" && userMsg.images).toBeUndefined();
    const blocks = userMsg?.role === "user" ? userMsg.content : [];
    expect(blocks.at(-1)?.text).toBe("[image omitted: current model does not support image input]");
    expect(built.missingAttachments).toBeUndefined();
  });

  it("同一段历史切换模型（imageInput true→false）两次构建结果不同", () => {
    const history = [toolWithAtt(1, "a")];
    const withVision = buildContext(
      baseInput({ history, model: visionModel, attachmentData: dataOf("a") }),
    );
    const without = buildContext(baseInput({ history, attachmentData: dataOf("a") }));
    const tm0 = withVision.request.messages[0];
    const tm1 = without.request.messages[0];
    expect(tm0?.role === "tool" && tm0.images).toHaveLength(1);
    expect(tm1?.role === "tool" && tm1.images).toBeUndefined();
    expect(JSON.stringify(tm1)).toContain("image omitted");
  });

  it("attachmentData 缺该 sha256 → 缺失占位 + missingAttachments", () => {
    const built = buildContext(
      baseInput({
        history: [toolWithAtt(1, "a")],
        model: visionModel,
        attachmentData: new Map(),
      }),
    );
    const toolMsg = built.request.messages[0];
    expect(toolMsg?.role === "tool" && toolMsg.images).toBeUndefined();
    expect(toolMsg?.role === "tool" && toolMsg.content).toContain(
      "[image unavailable: attachment file missing]",
    );
    expect(built.missingAttachments?.map((a) => a.sha256)).toEqual(["a"]);
  });

  it("25 张图：最旧 5 张换上限占位，最新 20 张保留", () => {
    const history = Array.from({ length: 25 }, (_, i) => toolWithAtt(i + 1, `s${i}`));
    const built = buildContext(
      baseInput({
        history,
        model: visionModel,
        attachmentData: dataOf(...Array.from({ length: 25 }, (_, i) => `s${i}`)),
      }),
    );
    const toolMsgs = built.request.messages.filter((m) => m.role === "tool");
    expect(toolMsgs).toHaveLength(25);
    const kept = toolMsgs.filter((m) => m.role === "tool" && (m.images?.length ?? 0) > 0);
    expect(kept).toHaveLength(20);
    // 最旧 5 条：无 images，content 末追加上限占位
    for (const m of toolMsgs.slice(0, 5)) {
      expect(m.role === "tool" && m.images).toBeUndefined();
      expect(m.role === "tool" && m.content).toContain(
        "[image omitted: exceeds the per-request limit of 20 images]",
      );
    }
    // 最新 20 条保留图片且无占位
    for (const m of toolMsgs.slice(5)) {
      expect(m.role === "tool" && m.images).toHaveLength(1);
      expect(m.role === "tool" && m.content).toBe(`out${toolMsgs.indexOf(m) + 1}`);
    }
  });

  it("25 张图、只加载 attachmentsToLoad 给出的 20 张：更早 5 张是上限占位而非缺失", () => {
    const history = Array.from({ length: 25 }, (_, i) => toolWithAtt(i + 1, `s${i}`));
    const loaded = attachmentsToLoad(history, visionModel).map((a) => a.sha256);
    expect(loaded).toHaveLength(20);
    const built = buildContext(
      baseInput({ history, model: visionModel, attachmentData: dataOf(...loaded) }),
    );
    const toolMsgs = built.request.messages.filter((m) => m.role === "tool");
    for (const m of toolMsgs.slice(0, 5)) {
      expect(m.role === "tool" && m.content).toContain(
        "[image omitted: exceeds the per-request limit of 20 images]",
      );
      expect(m.role === "tool" && m.content).not.toContain("attachment file missing");
    }
    expect(toolMsgs.filter((m) => m.role === "tool" && m.images?.length === 1)).toHaveLength(20);
    expect(built.missingAttachments ?? []).toEqual([]);
  });

  it("L1 修剪覆盖的 tool 条目：无图片也无图片占位", () => {
    const history: HistoryEntry[] = [
      toolWithAtt(1, "a"),
      {
        kind: "compaction",
        seq: 2,
        turnId: "t",
        compactKind: "prune",
        throughSeq: 1,
        summary: undefined,
      },
    ];
    const built = buildContext(
      baseInput({ history, model: visionModel, attachmentData: dataOf("a") }),
    );
    const toolMsg = built.request.messages[0];
    expect(toolMsg?.role === "tool" && toolMsg.images).toBeUndefined();
    expect(toolMsg?.role === "tool" && toolMsg.content).toContain("输出已省略");
    expect(toolMsg?.role === "tool" && toolMsg.content).not.toContain("image");
    expect(built.missingAttachments).toBeUndefined();
  });

  it("摘要请求不含 images；转录对每个附件写 [image: …] 标记", () => {
    const history: HistoryEntry[] = [userWithAtt(1, "a", "截图.png"), toolWithAtt(2, "b")];
    const req = buildSummaryRequest({ history, model: visionModel, throughSeq: 2 });
    expect(JSON.stringify(req.messages)).not.toContain("images");
    expect(JSON.stringify(req.messages)).toContain("[image: 截图.png]");
    expect(JSON.stringify(req.messages)).toContain("[image: img-b.png]");
    const transcript = renderTranscript(history, "test");
    expect(transcript).toContain("[image: 截图.png]");
    expect(transcript).toContain("[image: img-b.png]");
  });

  it("token 估算：图片按 1600/张计入，base64 长度不进估算", () => {
    const history = [toolWithAtt(1, "a")];
    const small = buildContext(
      baseInput({
        history,
        model: visionModel,
        attachmentData: new Map([["a", "aVZCT1I="]]),
      }),
    );
    const big = buildContext(
      baseInput({
        history,
        model: visionModel,
        attachmentData: new Map([["a", "x".repeat(1024 * 1024)]]),
      }),
    );
    expect(small.report.estimatedTokens).toBe(big.report.estimatedTokens);
    expect(small.report.images).toEqual({ count: 1, estimatedTokens: 1600 });
    const noImages = buildContext(baseInput({ history: [] }));
    expect(noImages.report.images).toBeUndefined();
  });

  it("估算模式（无 attachmentData）：不产生 images/missing，report.images 按引用计数", () => {
    const built = buildContext(
      baseInput({ history: [toolWithAtt(1, "a"), userWithAtt(2, "b")], model: visionModel }),
    );
    const toolMsg = built.request.messages[0];
    expect(toolMsg?.role === "tool" && toolMsg.images).toBeUndefined();
    const userMsg = built.request.messages[1];
    expect(userMsg?.role === "user" && userMsg.images).toBeUndefined();
    expect(built.missingAttachments).toBeUndefined();
    expect(built.report.images).toEqual({ count: 2, estimatedTokens: 3200 });
    // 估算模式 + 不支持看图：写不支持占位、不计数
    const blind = buildContext(baseInput({ history: [toolWithAtt(1, "a")] }));
    expect(blind.report.images).toBeUndefined();
  });

  it("attachmentsToLoad：不支持→[]；跳过摘要/修剪覆盖；最多20并按 sha256 去重", () => {
    const history: HistoryEntry[] = [
      toolWithAtt(1, "covered"),
      {
        kind: "compaction",
        seq: 2,
        turnId: undefined,
        compactKind: "summary",
        throughSeq: 1,
        summary: "S",
      },
      toolWithAtt(3, "pruned"),
      {
        kind: "compaction",
        seq: 4,
        turnId: "t",
        compactKind: "prune",
        throughSeq: 3,
        summary: undefined,
      },
      toolWithAtt(5, "x"),
      toolWithAtt(6, "x"), // 同 sha256 去重
      userWithAtt(7, "y"),
    ];
    expect(attachmentsToLoad(history, model)).toEqual([]);
    expect(attachmentsToLoad(history, visionModel).map((a) => a.sha256)).toEqual(["x", "y"]);
    // 超过 20 个引用只取最新 20
    const many = Array.from({ length: 22 }, (_, i) => toolWithAtt(10 + i, `m${i}`));
    expect(attachmentsToLoad(many, visionModel)).toHaveLength(20);
    expect(attachmentsToLoad(many, visionModel)[0]?.sha256).toBe("m2");
  });

  it("user 附件带 afterBlock：占位文本穿插到对应文本块之后，图片引用带位置", () => {
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 1,
        turnId: "t",
        messageId: "u1",
        content: [
          { type: "text", text: "text A" },
          { type: "text", text: "text B" },
          { type: "text", text: "text C" },
        ],
        attachments: [
          { ...att("p1"), afterBlock: 0 },
          { ...att("p2"), afterBlock: 1 },
        ],
      },
    ];
    // 不支持看图的模型：占位文本按 afterBlock 穿插，而不是一律堆到末尾
    const plain = buildContext(baseInput({ history, attachmentData: dataOf("p1", "p2") }));
    const msg = plain.request.messages[0];
    const texts = (msg?.role === "user" ? msg.content : []).map((b) => b.text);
    expect(texts).toEqual([
      "text A",
      "[image omitted: current model does not support image input]",
      "text B",
      "[image omitted: current model does not support image input]",
      "text C",
    ]);
    // 支持看图的模型：images 引用保留 afterBlock，供适配器穿插进文本流
    const vision = buildContext(
      baseInput({ history, model: visionModel, attachmentData: dataOf("p1", "p2") }),
    );
    const vmsg = vision.request.messages[0];
    expect(vmsg?.role === "user" && vmsg.images?.map((i) => i.afterBlock)).toEqual([0, 1]);
    expect((vmsg?.role === "user" ? vmsg.content : []).map((b) => b.text)).toEqual([
      "text A",
      "text B",
      "text C",
    ]);
  });

  it("user 附件无 afterBlock：占位文本追加末尾（旧行为不变）", () => {
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 1,
        turnId: "t",
        messageId: "u1",
        content: [
          { type: "text", text: "text A" },
          { type: "text", text: "text B" },
        ],
        attachments: [att("q1")],
      },
    ];
    const built = buildContext(baseInput({ history, attachmentData: dataOf("q1") }));
    const msg = built.request.messages[0];
    const texts = (msg?.role === "user" ? msg.content : []).map((b) => b.text);
    expect(texts).toEqual([
      "text A",
      "text B",
      "[image omitted: current model does not support image input]",
    ]);
  });

  it("user 附件混合位置：带位置的穿插、无位置的追加末尾", () => {
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 1,
        turnId: "t",
        messageId: "u1",
        content: [
          { type: "text", text: "text A" },
          { type: "text", text: "text B" },
        ],
        attachments: [{ ...att("r1"), afterBlock: 0 }, att("r2")],
      },
    ];
    const built = buildContext(baseInput({ history, attachmentData: dataOf("r1", "r2") }));
    const msg = built.request.messages[0];
    const texts = (msg?.role === "user" ? msg.content : []).map((b) => b.text);
    expect(texts).toEqual([
      "text A",
      "[image omitted: current model does not support image input]",
      "text B",
      "[image omitted: current model does not support image input]",
    ]);
  });

  it("缺图占位膨胀文本索引后，有效图 afterBlock 同步重映射：不错位到相邻文本块之前", () => {
    // r1126n-fix2 问题2：mergeUserBlocks 把缺图占位插进文本流后 textParts 索引膨胀，
    // 有效图的 afterBlock 若仍按原始 content 索引，会被 provider 当成膨胀后索引而错位。
    // 场景（任务书例）：原 content [A,B,C]，缺失图 afterBlock=0（想在 A 后）→ 占位，
    // 有效蓝图 afterBlock=1（想在 B 后）→ images。期望最终顺序 [A,缺图占位,B,蓝图,C]，
    // 蓝图在 B 之后而非提前到 B 之前。
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 1,
        turnId: "t",
        messageId: "u1",
        content: [
          { type: "text", text: "A" },
          { type: "text", text: "B" },
          { type: "text", text: "C" },
        ],
        attachments: [
          { ...att("missing-red"), afterBlock: 0 }, // 数据缺失 → 占位
          { ...att("valid-blue"), afterBlock: 1 }, // 数据齐全 → 图片
        ],
      },
    ];
    // vision 模型，只给 valid-blue 的数据——missing-red 走缺失占位
    const built = buildContext(
      baseInput({ history, model: visionModel, attachmentData: dataOf("valid-blue") }),
    );
    const msg = built.request.messages[0];
    const texts = (msg?.role === "user" ? msg.content : []).map((b) => b.text);
    // 占位文本穿插在 A 之后（afterBlock=0）
    expect(texts).toEqual(["A", "[image unavailable: attachment file missing]", "B", "C"]);
    // 膨胀后 textParts 索引：A=0,占位=1,B=2,C=3。蓝图想在原 B（原 idx1）之后，
    // 重映射后应指向膨胀索引 2（B）——provider 据此把蓝图插到 B 之后而非占位之后。
    const blueAfter = msg?.role === "user" ? msg.images?.[0]?.afterBlock : undefined;
    expect(blueAfter).toBe(2);
  });

  it("分片说明与图片同位置：note 文本膨胀后图片跟随同一逻辑位置，同位置保持提交顺序", () => {
    // 分片图（processed 多片）既产生 note 说明文本（进 content）又产生图片（进 images），
    // 两者共享同一 afterBlock。图片应跟随 note 之后而非错位。构造两片 processed 触发 note。
    const tiled: ImageAttachment = {
      ...att("tiled-img"),
      afterBlock: 0,
      width: 4000,
      height: 100,
      processed: [
        {
          file: "img-tiled-img-1.jpg",
          mimeType: "image/png",
          bytes: 29,
          sha256: "tiled-img",
          width: 2000,
          height: 100,
          region: { x: 0, y: 0, width: 2000, height: 100 },
        },
        {
          file: "img-tiled-img-2.jpg",
          mimeType: "image/png",
          bytes: 29,
          sha256: "tiled-img",
          width: 2000,
          height: 100,
          region: { x: 2000, y: 0, width: 2000, height: 100 },
        },
      ],
    };
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 1,
        turnId: "t",
        messageId: "u1",
        content: [
          { type: "text", text: "A" },
          { type: "text", text: "B" },
        ],
        attachments: [tiled],
      },
    ];
    const built = buildContext(
      baseInput({ history, model: visionModel, attachmentData: dataOf("tiled-img") }),
    );
    const msg = built.request.messages[0];
    const texts = (msg?.role === "user" ? msg.content : []).map((b) => b.text);
    // note 说明（分片）穿插在 A 之后
    expect(texts[0]).toBe("A");
    expect(texts[1]).toMatch(/split into 2 JPEG tiles/);
    expect(texts[2]).toBe("B");
    // 图片（两片）应与 note 同位置——afterBlock 重映射指向 note 文本块（膨胀 idx1），
    // provider 据此把图片插在 note 之后、B 之前，而不是按原索引 0 插到 A 之后、note 之前。
    const imgAfters = msg?.role === "user" ? msg.images?.map((i) => i.afterBlock) : undefined;
    expect(imgAfters).toEqual([1, 1]);
  });

  it("r1126n-fix2 同锚点混合附件：蓝图先于缺图提交则蓝图在缺图占位前（不错位到占位后）", () => {
    // 原 [A,有效蓝图,缺图,B]，两图同 afterBlock=0（都想在 A 后），蓝图先提交、缺图后提交。
    // 缺图变占位（锚点0）使 textParts 膨胀为 [A,占位,B]。蓝图在缺图前——重映射后蓝图
    // afterBlock 应为 0（插到 A 之后、占位之前），而非被统一抬到占位之后。
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 1,
        turnId: "t",
        messageId: "u1",
        content: [
          { type: "text", text: "A" },
          { type: "text", text: "B" },
        ],
        attachments: [
          { ...att("valid-blue"), afterBlock: 0 }, // 先提交，数据齐全 → 图片
          { ...att("missing-red"), afterBlock: 0 }, // 后提交，数据缺失 → 占位
        ],
      },
    ];
    const built = buildContext(
      baseInput({ history, model: visionModel, attachmentData: dataOf("valid-blue") }),
    );
    const msg = built.request.messages[0];
    const texts = (msg?.role === "user" ? msg.content : []).map((b) => b.text);
    expect(texts).toEqual(["A", "[image unavailable: attachment file missing]", "B"]);
    // 蓝图在缺图占位之前：afterBlock=0（插到 A 之后、占位 idx1 之前）
    const blueAfter = msg?.role === "user" ? msg.images?.[0]?.afterBlock : undefined;
    expect(blueAfter).toBe(0);
  });

  it("r1126n-fix2 同锚点混合附件：缺图先于蓝图提交则蓝图在缺图占位后", () => {
    // 相反排列：原 [A,缺图,有效蓝图,B]，两图同 afterBlock=0，缺图先提交、蓝图后提交。
    // 蓝图在缺图占位之后——afterBlock 应为 1（插到占位 idx1 之后）。
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 1,
        turnId: "t",
        messageId: "u1",
        content: [
          { type: "text", text: "A" },
          { type: "text", text: "B" },
        ],
        attachments: [
          { ...att("missing-red"), afterBlock: 0 }, // 先提交，数据缺失 → 占位
          { ...att("valid-blue"), afterBlock: 0 }, // 后提交，数据齐全 → 图片
        ],
      },
    ];
    const built = buildContext(
      baseInput({ history, model: visionModel, attachmentData: dataOf("valid-blue") }),
    );
    const msg = built.request.messages[0];
    const texts = (msg?.role === "user" ? msg.content : []).map((b) => b.text);
    expect(texts).toEqual(["A", "[image unavailable: attachment file missing]", "B"]);
    // 蓝图在缺图占位之后：afterBlock=1（插到占位 idx1 之后）
    const blueAfter = msg?.role === "user" ? msg.images?.[0]?.afterBlock : undefined;
    expect(blueAfter).toBe(1);
  });

  it("r1126n-fix2 开头同槽混合附件：afterBlock=-1 的有效图与占位按输入顺序保序", () => {
    // 开头同槽：原 [有效蓝图,缺图,A]，两图同 afterBlock=-1（开头）。缺图占位插入开头桶
    // 占据 textParts 最前索引；蓝图有效但不重映射（-1 开头桶由适配器在最前输出）。
    // 开头同槽的保序由适配器桶内提交顺序保证——这里核对占位进开头桶、蓝图保持 -1。
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 1,
        turnId: "t",
        messageId: "u1",
        content: [{ type: "text", text: "A" }],
        attachments: [
          { ...att("valid-blue"), afterBlock: -1 }, // 先提交，数据齐全 → 图片
          { ...att("missing-red"), afterBlock: -1 }, // 后提交，数据缺失 → 占位
        ],
      },
    ];
    const built = buildContext(
      baseInput({ history, model: visionModel, attachmentData: dataOf("valid-blue") }),
    );
    const msg = built.request.messages[0];
    const texts = (msg?.role === "user" ? msg.content : []).map((b) => b.text);
    // 占位插入开头（第 0 块之前）
    expect(texts).toEqual(["[image unavailable: attachment file missing]", "A"]);
    // 有效蓝图保持 -1（开头桶）——适配器在最前按提交顺序输出，不错位
    const blueAfter = msg?.role === "user" ? msg.images?.[0]?.afterBlock : undefined;
    expect(blueAfter).toBe(-1);
  });

  it("r1126n-fix2 开头反向排列：缺图先于蓝图提交则蓝图在占位后（不错位到占位前）", () => {
    // 原 [缺图,有效蓝图,A]，两图同 afterBlock=-1，缺图先提交、蓝图后提交。缺图占位插入
    // 开头桶占据 textParts[0]；蓝图在占位后——afterBlock 重映射为 0（-1+b，b=1），
    // 插到占位（idx0）之后。修复前 -1 直接返回不重映射，蓝图留在 leading 桶错位到占位前。
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 1,
        turnId: "t",
        messageId: "u1",
        content: [{ type: "text", text: "A" }],
        attachments: [
          { ...att("missing-red"), afterBlock: -1 }, // 先提交，数据缺失 → 占位
          { ...att("valid-blue"), afterBlock: -1 }, // 后提交，数据齐全 → 图片
        ],
      },
    ];
    const built = buildContext(
      baseInput({ history, model: visionModel, attachmentData: dataOf("valid-blue") }),
    );
    const msg = built.request.messages[0];
    const texts = (msg?.role === "user" ? msg.content : []).map((b) => b.text);
    expect(texts).toEqual(["[image unavailable: attachment file missing]", "A"]);
    // 蓝图在占位之后：afterBlock=0（插到占位 idx0 之后），不再停留在 -1 leading 桶
    const blueAfter = msg?.role === "user" ? msg.images?.[0]?.afterBlock : undefined;
    expect(blueAfter).toBe(0);
  });

  it("r1126n-fix2 开头纯附件一缺一在：有效图在占位后按输入顺序保序", () => {
    // 纯图片附件无文本块：原 [缺图,有效蓝图]，两图同 afterBlock=-1，缺图先提交。
    // 占位（无文本块时仍在最前输出）后应是有效图——afterBlock 重映射为 0。
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 1,
        turnId: "t",
        messageId: "u1",
        content: [],
        attachments: [
          { ...att("missing-red"), afterBlock: -1 }, // 先提交，数据缺失 → 占位
          { ...att("valid-blue"), afterBlock: -1 }, // 后提交，数据齐全 → 图片
        ],
      },
    ];
    const built = buildContext(
      baseInput({ history, model: visionModel, attachmentData: dataOf("valid-blue") }),
    );
    const msg = built.request.messages[0];
    const texts = (msg?.role === "user" ? msg.content : []).map((b) => b.text);
    expect(texts).toEqual(["[image unavailable: attachment file missing]"]);
    const blueAfter = msg?.role === "user" ? msg.images?.[0]?.afterBlock : undefined;
    expect(blueAfter).toBe(0);
  });

  it("r1126n-fix2 未指定位置附件兼容：afterBlock undefined 不重映射沿用末尾追加", () => {
    // 旧附件/read/mcp 工具结果图无 afterBlock：不参与重映射，保持 undefined 由适配器
    // 末尾追加。即使同消息有带位置占位膨胀，无位置图也不受影响。
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 1,
        turnId: "t",
        messageId: "u1",
        content: [
          { type: "text", text: "A" },
          { type: "text", text: "B" },
        ],
        attachments: [
          { ...att("missing-red"), afterBlock: 0 }, // 带位置缺图 → 占位
          att("valid-blue"), // 无位置（undefined）→ 末尾追加
        ],
      },
    ];
    const built = buildContext(
      baseInput({ history, model: visionModel, attachmentData: dataOf("valid-blue") }),
    );
    const msg = built.request.messages[0];
    const blueAfter = msg?.role === "user" ? msg.images?.[0]?.afterBlock : undefined;
    expect(blueAfter).toBeUndefined();
  });
});

describe("history 细分（ADR-0046 第 5 节）", () => {
  const historySection = (built: ReturnType<typeof buildContext>) => {
    const s = built.report.sections.find((sec) => sec.name === "history");
    if (s === undefined) throw new Error("missing history section");
    return s;
  };
  const expectSumsToTotal = (s: ReturnType<typeof historySection>): void => {
    const b = s.breakdown;
    expect(b).toBeDefined();
    if (b === undefined) return;
    expect(b.user.chars + b.assistant.chars + b.tool.chars + b.summary.chars).toBe(s.chars);
    expect(
      b.user.estimatedTokens +
        b.assistant.estimatedTokens +
        b.tool.estimatedTokens +
        b.summary.estimatedTokens,
    ).toBe(s.estimatedTokens);
  };
  const userEntry = (seq: number, text: string): HistoryEntry => ({
    kind: "user",
    seq,
    turnId: "t",
    messageId: `u${seq}`,
    content: [{ type: "text", text }],
  });
  const toolEntry = (seq: number, content: string, inputSummary?: string): HistoryEntry => ({
    kind: "tool",
    seq,
    turnId: "t",
    callId: `c${seq}`,
    name: "read",
    status: "ok",
    modelContent: content,
    ...(inputSummary !== undefined ? { inputSummary } : {}),
  });

  it("四类各自计入：user 含 note，assistant 含推理，tool 含调用参数与结果", () => {
    const toolCalls = [{ callId: "c1", name: "read", input: { path: "a" } }];
    const noteText = "[Environment change] shell is now bash";
    const history: HistoryEntry[] = [
      userEntry(1, "读一下 a"),
      {
        kind: "assistant",
        seq: 2,
        turnId: "t",
        messageId: "a1",
        model: { provider: "test", model: "m1" },
        content: [
          { type: "reasoning", text: "推理内容", providerData: { sig: 1 } },
          { type: "text", text: "回答" },
        ],
        toolCalls,
        usage: undefined,
        finishReason: "tool_calls",
      },
      toolEntry(3, "工具结果"),
      { kind: "note", seq: 4, turnId: "t", text: noteText },
      userEntry(5, "继续"),
    ];
    const s = historySection(buildContext(baseInput({ history })));
    const b = s.breakdown;
    const opaque = JSON.stringify({ sig: 1 });
    expect(b?.user.chars).toBe("读一下 a".length + noteText.length + "继续".length);
    expect(b?.assistant.chars).toBe("推理内容".length + "回答".length + opaque.length);
    expect(b?.tool.chars).toBe(JSON.stringify(toolCalls).length + "工具结果".length);
    expect(b?.summary.chars).toBe(0);
    // note 以 user 角色投影，token 同样归 user；推理文本与 providerData 回传模型，归 assistant
    expect(b?.user.estimatedTokens).toBe(
      estimateTokens("读一下 a") + estimateTokens(noteText) + estimateTokens("继续"),
    );
    expect(b?.assistant.estimatedTokens).toBe(
      estimateTokens("推理内容") + estimateTokens("回答") + estimateTokens(opaque),
    );
    expect(b?.tool.estimatedTokens).toBe(
      estimateTokens(JSON.stringify(toolCalls)) + estimateTokens("工具结果"),
    );
    expectSumsToTotal(s);
  });

  it("摘要注入归 summary，修剪占位归 tool；被覆盖与 pending 的归类", () => {
    const history: HistoryEntry[] = [
      userEntry(1, "旧问题"),
      toolEntry(2, "旧结果"),
      {
        kind: "compaction",
        seq: 3,
        turnId: undefined,
        compactKind: "summary",
        throughSeq: 2,
        summary: "进展摘要",
      },
      toolEntry(4, "被修剪的结果", "path=b"),
      {
        kind: "compaction",
        seq: 5,
        turnId: "t",
        compactKind: "prune",
        throughSeq: 4,
        summary: undefined,
      },
      toolEntry(6, "新结果"),
    ];
    const pending: ModelMessage[] = [
      { role: "tool", callId: "c7", name: "read", content: "pending结果", isError: false },
      { role: "user", content: [{ type: "text", text: "pending输入" }] },
    ];
    const built = buildContext(baseInput({ history, pendingMessages: pending }));
    const summary = built.request.messages[0];
    const summaryText = summary?.role === "user" ? summary.content[0]?.text : undefined;
    expect(summaryText).toMatchInlineSnapshot(`
      "[会话历史摘要]（覆盖 seq ≤ 2；原文可用 history_read / history_search 查）
      进展摘要"
    `);
    const pruned = built.request.messages.find((message) => message.role === "tool");
    const placeholder = pruned?.role === "tool" ? pruned.content : undefined;
    expect(placeholder).toMatchInlineSnapshot(
      `"[输出已省略] 工具 read（path=b）的结果（seq 4）已被修剪。需要当时的原文用 history_read 读取；需要文件当前内容请重新读取文件。不要凭记忆复述或补写。"`,
    );
    if (summaryText === undefined || placeholder === undefined) throw new Error("missing history");
    const s = historySection(built);
    const b = s.breakdown;
    expect(b?.summary.chars).toBe(summaryText.length);
    expect(b?.summary.estimatedTokens).toBe(estimateTokens(summaryText));
    // 修剪占位说明与未覆盖的新结果都归 tool；pending 工具结果同归 tool
    expect(b?.tool.chars).toBe(placeholder.length + "新结果".length + "pending结果".length);
    // 旧问题被摘要覆盖不计；pending 用户输入归 user
    expect(b?.user.chars).toBe("pending输入".length);
    expectSumsToTotal(s);
  });

  it("清单缺失时独立注入一节（历史细分不含它），清单在工具结果里时计入 tool", () => {
    const history = [userEntry(1, "问题")];
    const built = buildContext(
      baseInput({ history, todos: [{ text: "当前任务", status: "in_progress" }] }),
    );
    const s = historySection(built);
    expect(s.breakdown?.user.chars).toBe("问题".length);
    expect(s.breakdown?.user.estimatedTokens).toBe(estimateTokens("问题"));
    expectSumsToTotal(s);
    // 清单在最前独立注入且计入 todos section，与历史细分互不重叠
    expect(built.request.messages).toHaveLength(2);
    const first = built.request.messages[0];
    expect(first?.role).toBe("user");
    expect(first?.role === "user" ? first.content[0]?.text : "").toContain("当前任务");
    const second = built.request.messages[1];
    expect(second?.role === "user" ? second.content : []).toHaveLength(1);
    expect(built.report.sections.some((sec) => sec.name === "todos")).toBe(true);

    // 清单已在 todo_write 结果里时不再注入，不另立 section，计入 tool
    const todos = [{ text: "t1", status: "in_progress" as const }];
    const block = formatTodoBlock(todos);
    const withTool = buildContext(
      baseInput({
        history: [
          userEntry(1, "q"),
          {
            kind: "assistant",
            seq: 2,
            turnId: "t",
            messageId: "a2",
            model: { provider: "test", model: "m1" },
            content: [{ type: "text", text: "ok" }],
            toolCalls: [{ callId: "c1", name: "todo_write", input: { items: todos } }],
            usage: undefined,
            finishReason: "tool_calls",
          },
          {
            kind: "tool",
            seq: 3,
            turnId: "t",
            callId: "c1",
            name: "todo_write",
            status: "ok",
            modelContent: `任务清单已更新：1 项。\n\n${block}`,
            pinResult: true,
          },
        ],
        todos,
      }),
    );
    expect(withTool.report.sections.some((sec) => sec.name === "todos")).toBe(false);
    expect(JSON.stringify(withTool.request.messages)).toContain("t1");
    expect(withTool.request.cachePrefix?.messages).toBe(withTool.request.messages.length);
  });

  it("估算模式与正式请求（attachmentData 提供）同样给出 breakdown；图片不计入任何一类", () => {
    const attachment: ImageAttachment = {
      type: "image",
      source: "paste",
      file: "img-a.png",
      sha256: "a",
      mimeType: "image/png",
      bytes: 1,
    };
    const vision: ModelInfo = {
      ...model,
      capabilities: { ...model.capabilities, imageInput: true },
    };
    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 1,
        turnId: "t",
        messageId: "u1",
        content: [{ type: "text", text: "看看这张图" }],
        attachments: [attachment],
      },
    ];
    const estimate = historySection(buildContext(baseInput({ history, model: vision })));
    const project = historySection(
      buildContext(baseInput({ history, model: vision, attachmentData: new Map([["a", "aGk="]]) })),
    );
    expect(estimate.breakdown).toBeDefined();
    expect(project.breakdown).toBeDefined();
    expectSumsToTotal(estimate);
    expectSumsToTotal(project);
    // 图片按每张 1600 token 单列 report.images，细分只含消息文字
    expect(project.breakdown?.user.chars).toBe("看看这张图".length);
    expect(project.breakdown?.user.estimatedTokens).toBe(estimateTokens("看看这张图"));
  });
});

describe("ADR-0028 2026-10-11 只追加（前缀缓存）", () => {
  const todoUser = (seq: number, text: string): HistoryEntry => ({
    kind: "user",
    seq,
    turnId: "t",
    messageId: `u${seq}`,
    content: [{ type: "text", text }],
  });
  const todoAssistantCall = (seq: number, callId: string): HistoryEntry => ({
    kind: "assistant",
    seq,
    turnId: "t",
    messageId: `a${seq}`,
    model: { provider: "test", model: "m1" },
    content: [{ type: "text", text: "ok" }],
    toolCalls: [{ callId, name: "todo_write", input: { items: [] } }],
    usage: undefined,
    finishReason: "tool_calls",
  });
  const todoTool = (
    seq: number,
    callId: string,
    todos: { text: string; status: "in_progress" }[],
  ): HistoryEntry => ({
    kind: "tool",
    seq,
    turnId: "t",
    callId,
    name: "todo_write",
    status: "ok",
    modelContent: `任务清单已更新：${todos.length} 项。\n\n${formatTodoBlock(todos)}`,
    pinResult: true,
  });

  it("带清单连续三步：前一步是后一步的前缀，cachePrefix 覆盖全部", () => {
    const todos = [{ text: "A", status: "in_progress" as const }];
    const h1: HistoryEntry[] = [
      todoUser(1, "q1"),
      todoAssistantCall(2, "c1"),
      todoTool(3, "c1", todos),
    ];
    const b1 = buildContext(baseInput({ history: h1, todos }));
    const h2: HistoryEntry[] = [
      ...h1,
      todoUser(4, "q2"),
      {
        kind: "assistant",
        seq: 5,
        turnId: "t",
        messageId: "a5",
        model: { provider: "test", model: "m1" },
        content: [{ type: "text", text: "r2" }],
        toolCalls: [],
        usage: undefined,
        finishReason: "stop",
      },
    ];
    const b2 = buildContext(baseInput({ history: h2, todos }));
    const h3: HistoryEntry[] = [
      ...h2,
      todoUser(6, "q3"),
      {
        kind: "assistant",
        seq: 7,
        turnId: "t",
        messageId: "a7",
        model: { provider: "test", model: "m1" },
        content: [{ type: "text", text: "r3" }],
        toolCalls: [],
        usage: undefined,
        finishReason: "stop",
      },
    ];
    const b3 = buildContext(baseInput({ history: h3, todos }));
    for (const [prev, next] of [
      [b1, b2],
      [b2, b3],
    ] as const) {
      expect(next.request.messages.length).toBeGreaterThan(prev.request.messages.length);
      expect(next.request.messages.slice(0, prev.request.messages.length)).toEqual(
        prev.request.messages,
      );
      expect(prev.request.cachePrefix?.messages).toBe(prev.request.messages.length);
    }
    expect(b3.request.cachePrefix?.messages).toBe(b3.request.messages.length);
    // 清单在工具结果里，不另立 todos section
    expect(b1.report.sections.some((s) => s.name === "todos")).toBe(false);
  });

  it("todo_write 结果 pinResult，L1 修剪后仍在", () => {
    const todos = [{ text: "A", status: "in_progress" as const }];
    const history: HistoryEntry[] = [
      todoUser(1, "q1"),
      todoAssistantCall(2, "c1"),
      todoTool(3, "c1", todos),
      {
        kind: "compaction",
        seq: 4,
        turnId: undefined,
        compactKind: "prune",
        throughSeq: 3,
        summary: undefined,
      },
    ];
    const built = buildContext(baseInput({ history, todos }));
    expect(JSON.stringify(built.request.messages)).toContain("A");
    expect(JSON.stringify(built.request.messages)).not.toContain("输出已省略] 工具 todo_write");
    expect(built.report.sections.some((s) => s.name === "todos")).toBe(false);
  });

  it("L2 覆盖 todo_write 后清单在摘要处出现一次，随后几步位置不变", () => {
    const todos = [{ text: "A", status: "in_progress" as const }];
    const base: HistoryEntry[] = [
      todoUser(1, "q1"),
      todoAssistantCall(2, "c1"),
      todoTool(3, "c1", todos),
      {
        kind: "compaction",
        seq: 4,
        turnId: undefined,
        compactKind: "summary",
        throughSeq: 3,
        summary: "进展",
      },
      todoUser(5, "q2"),
    ];
    const b1 = buildContext(baseInput({ history: base, todos }));
    // 摘要之后紧跟独立清单消息，且只出现一次
    expect(b1.request.messages[0]?.role).toBe("user");
    expect(b1.request.messages[1]?.role).toBe("user");
    expect(JSON.stringify(b1.request.messages[1])).toContain("A");
    expect(
      b1.request.messages.filter((m) => JSON.stringify(m).includes("当前会话任务清单")).length,
    ).toBe(1);
    expect(b1.report.sections.some((s) => s.name === "todos")).toBe(true);

    const extended: HistoryEntry[] = [
      ...base,
      {
        kind: "assistant",
        seq: 6,
        turnId: "t",
        messageId: "a6",
        model: { provider: "test", model: "m1" },
        content: [{ type: "text", text: "r2" }],
        toolCalls: [],
        usage: undefined,
        finishReason: "stop",
      },
      todoUser(7, "q3"),
    ];
    const b2 = buildContext(baseInput({ history: extended, todos }));
    expect(JSON.stringify(b2.request.messages[1])).toContain("A");
    expect(b2.request.messages[1]).toEqual(b1.request.messages[1]);
    expect(b2.request.messages.slice(0, 2)).toEqual(b1.request.messages.slice(0, 2));
  });

  it("归档后不再注入，历史结果照常保留", () => {
    const oldTodos = [{ text: "A", status: "in_progress" as const }];
    const history: HistoryEntry[] = [
      todoUser(1, "q1"),
      todoAssistantCall(2, "c1"),
      todoTool(3, "c1", oldTodos),
      todoUser(4, "q2"),
    ];
    const built = buildContext(baseInput({ history, todos: [] }));
    expect(built.report.sections.some((s) => s.name === "todos")).toBe(false);
    // 历史里的旧结果保留，但没有为当前（空）清单新增的独立消息
    expect(JSON.stringify(built.request.messages)).toContain("A");
    expect(
      built.request.messages.filter(
        (m) =>
          m.role === "user" &&
          m.content.length === 1 &&
          m.content[0]?.text.startsWith("当前会话任务清单（由 Runtime 附加") === true,
      ).length,
    ).toBe(0);
  });

  it("note_write 结果 pinResult，L1 修剪后仍在", () => {
    const notes = [{ n: 1, text: "方案 Z 试过不行" }];
    const block = formatNoteBlock(notes);
    const history: HistoryEntry[] = [
      todoUser(1, "q1"),
      {
        kind: "assistant",
        seq: 2,
        turnId: "t",
        messageId: "a2",
        model: { provider: "test", model: "m1" },
        content: [{ type: "text", text: "ok" }],
        toolCalls: [{ callId: "c1", name: "note_write", input: { add: ["方案 Z 试过不行"] } }],
        usage: undefined,
        finishReason: "tool_calls",
      },
      {
        kind: "tool",
        seq: 3,
        turnId: "t",
        callId: "c1",
        name: "note_write",
        status: "ok",
        modelContent: `会话笔记已更新：当前共 1 条。\n\n${block}`,
        pinResult: true,
      },
      {
        kind: "compaction",
        seq: 4,
        turnId: undefined,
        compactKind: "prune",
        throughSeq: 3,
        summary: undefined,
      },
    ];
    const built = buildContext(baseInput({ history, notes }));
    expect(JSON.stringify(built.request.messages)).toContain("方案 Z 试过不行");
    expect(JSON.stringify(built.request.messages)).not.toContain("输出已省略] 工具 note_write");
    expect(built.report.sections.some((s) => s.name === "notes")).toBe(false);
  });

  it("L2 覆盖 note_write 后在摘要处补注并排在 todos 之前、计预算与 notes section、保持连续请求严格前缀", () => {
    const notes = [{ n: 1, text: "X 不能动" }];
    const todos = [{ text: "步骤一", status: "in_progress" as const }];
    const base: HistoryEntry[] = [
      todoUser(1, "q1"),
      {
        kind: "assistant",
        seq: 2,
        turnId: "t",
        messageId: "a2",
        model: { provider: "test", model: "m1" },
        content: [{ type: "text", text: "ok" }],
        toolCalls: [{ callId: "c1", name: "note_write", input: { add: ["X 不能动"] } }],
        usage: undefined,
        finishReason: "tool_calls",
      },
      {
        kind: "tool",
        seq: 3,
        turnId: "t",
        callId: "c1",
        name: "note_write",
        status: "ok",
        modelContent: `会话笔记已更新：当前共 1 条。\n\n${formatNoteBlock(notes)}`,
        pinResult: true,
      },
      {
        kind: "compaction",
        seq: 4,
        turnId: undefined,
        compactKind: "summary",
        throughSeq: 3,
        summary: "进展摘要",
      },
      todoUser(5, "q2"),
    ];
    const plain = buildContext(baseInput({ history: base }));
    const b1 = buildContext(baseInput({ history: base, notes, todos }));
    // 消息顺序：summary -> notes -> todos -> q2
    expect(b1.request.messages).toHaveLength(4);
    const m0 = b1.request.messages[0];
    const m1 = b1.request.messages[1];
    const m2 = b1.request.messages[2];
    expect(m0?.role === "user" ? m0.content[0]?.text : "").toContain("进展摘要");
    expect(m1?.role === "user" ? m1.content[0]?.text : "").toContain("X 不能动");
    expect(m2?.role === "user" ? m2.content[0]?.text : "").toContain("步骤一");
    expect(b1.report.sections.map((s) => s.name)).toEqual([
      "system",
      "tools",
      "environment",
      "notes",
      "todos",
      "history",
    ]);
    const notesSec = b1.report.sections.find((s) => s.name === "notes");
    expect(notesSec?.estimatedTokens).toBeGreaterThan(0);
    expect(b1.report.estimatedTokens).toBeGreaterThan(plain.report.estimatedTokens);
    // 注入的 notes 不重复计入 history section
    expect(b1.report.sections.find((s) => s.name === "history")).toEqual(
      plain.report.sections.find((s) => s.name === "history"),
    );

    // 连续请求保持严格前缀
    const extended: HistoryEntry[] = [
      ...base,
      {
        kind: "assistant",
        seq: 6,
        turnId: "t",
        messageId: "a6",
        model: { provider: "test", model: "m1" },
        content: [{ type: "text", text: "r2" }],
        toolCalls: [],
        usage: undefined,
        finishReason: "stop",
      },
      todoUser(7, "q3"),
    ];
    const b2 = buildContext(baseInput({ history: extended, notes, todos }));
    expect(b2.request.messages.slice(0, b1.request.messages.length)).toEqual(b1.request.messages);
    expect(b1.request.cachePrefix?.messages).toBe(b1.request.messages.length);
    expect(b2.request.cachePrefix?.messages).toBe(b2.request.messages.length);

    // 空笔记不注入
    const emptyBuilt = buildContext(baseInput({ history: base, notes: [] }));
    expect(emptyBuilt.report.sections.some((s) => s.name === "notes")).toBe(false);
    expect(JSON.stringify(emptyBuilt.request.messages)).not.toContain("当前会话笔记");

    // 摘要请求排除补注的 notes 消息
    const summaryReq = buildSummaryRequest({
      history: extended,
      model,
      throughSeq: 6,
      mainRequest: b2.request,
    });
    expect(JSON.stringify(summaryReq.messages)).not.toContain("当前会话笔记");
    expect(JSON.stringify(summaryReq.messages)).not.toContain("当前会话任务清单");
  });

  it("L2 覆盖后笔记更新或清空仅追加工具结果、不撤回已发补注，保持严格前缀直到下次压缩边界", () => {
    const notesA = [{ n: 1, text: "边界内约束 A" }];
    const notesB = [
      { n: 1, text: "边界内约束 A" },
      { n: 2, text: "边界后新增 B" },
    ];
    const events1: DurableEvent[] = [
      ev(1, "message.user", {
        messageId: "u1",
        content: [{ type: "text", text: "q1" }],
      }),
      ev(2, "message.assistant", {
        messageId: "a2",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [{ callId: "c1", name: "note_write", input: { add: ["边界内约束 A"] } }],
        finishReason: "tool_calls",
      }),
      ev(3, "tool.started", {
        callId: "c1",
        name: "note_write",
        input: { add: ["边界内约束 A"] },
        subjects: [],
        mutates: false,
        pinResult: true,
      }),
      ev(4, "tool.completed", {
        callId: "c1",
        name: "note_write",
        status: "ok",
        modelContent: `会话笔记已更新：当前共 1 条。\n\n${formatNoteBlock(notesA)}`,
        output: { notes: notesA },
      }),
      ev(5, "context.compacted", { kind: "summary", throughSeq: 4, summary: "进展摘要 1" }),
      ev(6, "message.user", {
        messageId: "u6",
        content: [{ type: "text", text: "q2" }],
      }),
    ];
    const history1: HistoryEntry[] = [
      todoUser(1, "q1"),
      {
        kind: "assistant",
        seq: 2,
        turnId: "t",
        messageId: "a2",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [{ callId: "c1", name: "note_write", input: { add: ["边界内约束 A"] } }],
        usage: undefined,
        finishReason: "tool_calls",
      },
      {
        kind: "tool",
        seq: 4,
        turnId: "t",
        callId: "c1",
        name: "note_write",
        status: "ok",
        modelContent: `会话笔记已更新：当前共 1 条。\n\n${formatNoteBlock(notesA)}`,
        pinResult: true,
      },
      {
        kind: "compaction",
        seq: 5,
        turnId: undefined,
        compactKind: "summary",
        throughSeq: 4,
        summary: "进展摘要 1",
      },
      todoUser(6, "q2"),
    ];

    const r1 = buildContext(baseInput({ history: history1, events: events1, notes: notesA }));
    expect(r1.report.sections.find((s) => s.name === "notes")?.source).toBe("1 notes");

    // 边界后更新为 B：只追加工具结果，已发的 notes(A) 补注绝不撤回，维持逐消息严格前缀
    const events2: DurableEvent[] = [
      ...events1,
      ev(7, "message.assistant", {
        messageId: "a7",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [{ callId: "c2", name: "note_write", input: { add: ["边界后新增 B"] } }],
        finishReason: "tool_calls",
      }),
      ev(8, "tool.started", {
        callId: "c2",
        name: "note_write",
        input: { add: ["边界后新增 B"] },
        subjects: [],
        mutates: false,
        pinResult: true,
      }),
      ev(9, "tool.completed", {
        callId: "c2",
        name: "note_write",
        status: "ok",
        modelContent: `会话笔记已更新：当前共 2 条。\n\n${formatNoteBlock(notesB)}`,
        output: { notes: notesB },
      }),
    ];
    const history2: HistoryEntry[] = [
      ...history1,
      {
        kind: "assistant",
        seq: 7,
        turnId: "t",
        messageId: "a7",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [{ callId: "c2", name: "note_write", input: { add: ["边界后新增 B"] } }],
        usage: undefined,
        finishReason: "tool_calls",
      },
      {
        kind: "tool",
        seq: 9,
        turnId: "t",
        callId: "c2",
        name: "note_write",
        status: "ok",
        modelContent: `会话笔记已更新：当前共 2 条。\n\n${formatNoteBlock(notesB)}`,
        pinResult: true,
      },
    ];
    const r2 = buildContext(baseInput({ history: history2, events: events2, notes: notesB }));
    expect(r2.request.messages.slice(0, r1.request.messages.length)).toEqual(r1.request.messages);
    expect(r2.report.sections.find((s) => s.name === "notes")?.source).toBe("1 notes");

    // 边界后清空全部笔记：依然只追加清空结果，不撤回已发 notes(A) 补注
    const events3: DurableEvent[] = [
      ...events2,
      ev(10, "message.assistant", {
        messageId: "a10",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [{ callId: "c3", name: "note_write", input: { remove: [1, 2] } }],
        finishReason: "tool_calls",
      }),
      ev(11, "tool.started", {
        callId: "c3",
        name: "note_write",
        input: { remove: [1, 2] },
        subjects: [],
        mutates: false,
        pinResult: true,
      }),
      ev(12, "tool.completed", {
        callId: "c3",
        name: "note_write",
        status: "ok",
        modelContent: "会话笔记已更新：当前共 0 条（合计 0/8000 字符）。",
        output: { notes: [] },
      }),
    ];
    const history3: HistoryEntry[] = [
      ...history2,
      {
        kind: "assistant",
        seq: 10,
        turnId: "t",
        messageId: "a10",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [{ callId: "c3", name: "note_write", input: { remove: [1, 2] } }],
        usage: undefined,
        finishReason: "tool_calls",
      },
      {
        kind: "tool",
        seq: 12,
        turnId: "t",
        callId: "c3",
        name: "note_write",
        status: "ok",
        modelContent: "会话笔记已更新：当前共 0 条（合计 0/8000 字符）。",
        pinResult: true,
      },
    ];
    const r3 = buildContext(baseInput({ history: history3, events: events3, notes: [] }));
    expect(r3.request.messages.slice(0, r2.request.messages.length)).toEqual(r2.request.messages);
    expect(r3.report.sections.find((s) => s.name === "notes")?.source).toBe("1 notes");

    // 直到新摘要覆盖清空后的边界，才撤去补注
    const events4: DurableEvent[] = [
      ...events3,
      ev(13, "context.compacted", { kind: "summary", throughSeq: 12, summary: "进展摘要 2" }),
      ev(14, "message.user", {
        messageId: "u14",
        content: [{ type: "text", text: "q3" }],
      }),
    ];
    const history4: HistoryEntry[] = [
      ...history3,
      {
        kind: "compaction",
        seq: 13,
        turnId: undefined,
        compactKind: "summary",
        throughSeq: 12,
        summary: "进展摘要 2",
      },
      todoUser(14, "q3"),
    ];
    const r4 = buildContext(baseInput({ history: history4, events: events4, notes: [] }));
    expect(r4.report.sections.some((s) => s.name === "notes")).toBe(false);
    expect(JSON.stringify(r4.request.messages)).not.toContain("边界内约束 A");
  });

  it("禁止纯文本匹配抑制补注：摘要复述、用户粘贴、其他工具、失败结果同文均不抑制/撤销补注", () => {
    const notes = [{ n: 1, text: "不可改契约" }];
    const block = formatNoteBlock(notes);
    const events: DurableEvent[] = [
      ev(1, "message.user", { messageId: "u1", content: [{ type: "text", text: "q1" }] }),
      ev(2, "message.assistant", {
        messageId: "a2",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [{ callId: "c1", name: "note_write", input: { add: ["不可改契约"] } }],
        finishReason: "tool_calls",
      }),
      ev(3, "tool.started", {
        callId: "c1",
        name: "note_write",
        input: { add: ["不可改契约"] },
        subjects: [],
        mutates: false,
        pinResult: true,
      }),
      ev(4, "tool.completed", {
        callId: "c1",
        name: "note_write",
        status: "ok",
        modelContent: `会话笔记已更新：当前共 1 条。\n\n${block}`,
        output: { notes },
      }),
      // 1) 摘要正文直接复述完整块文本
      ev(5, "context.compacted", {
        kind: "summary",
        throughSeq: 4,
        summary: `摘要复述：\n${block}`,
      }),
      // 2) 用户粘贴完整块文本
      ev(6, "message.user", {
        messageId: "u6",
        content: [{ type: "text", text: `用户粘贴：\n${block}` }],
      }),
      // 3) 其他工具与 4) 失败的 note_write 返回完整块文本
      ev(7, "message.assistant", {
        messageId: "a7",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [
          { callId: "c-other", name: "read", input: { path: "notes.txt" } },
          { callId: "c-fail", name: "note_write", input: { remove: [99] } },
        ],
        finishReason: "tool_calls",
      }),
      ev(8, "tool.completed", {
        callId: "c-other",
        name: "read",
        status: "ok",
        modelContent: block,
        output: { notes },
      }),
      ev(9, "tool.completed", {
        callId: "c-fail",
        name: "note_write",
        status: "error",
        modelContent: `失败仍回显：\n${block}`,
        error: { code: "invalid_input", message: "bad" },
      }),
    ];
    const history: HistoryEntry[] = [
      todoUser(1, "q1"),
      {
        kind: "assistant",
        seq: 2,
        turnId: "t",
        messageId: "a2",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [{ callId: "c1", name: "note_write", input: { add: ["不可改契约"] } }],
        usage: undefined,
        finishReason: "tool_calls",
      },
      {
        kind: "tool",
        seq: 4,
        turnId: "t",
        callId: "c1",
        name: "note_write",
        status: "ok",
        modelContent: `会话笔记已更新：当前共 1 条。\n\n${block}`,
        pinResult: true,
      },
      {
        kind: "compaction",
        seq: 5,
        turnId: undefined,
        compactKind: "summary",
        throughSeq: 4,
        summary: `摘要复述：\n${block}`,
      },
      todoUser(6, `用户粘贴：\n${block}`),
      {
        kind: "assistant",
        seq: 7,
        turnId: "t",
        messageId: "a7",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [
          { callId: "c-other", name: "read", input: { path: "notes.txt" } },
          { callId: "c-fail", name: "note_write", input: { remove: [99] } },
        ],
        usage: undefined,
        finishReason: "tool_calls",
      },
      {
        kind: "tool",
        seq: 8,
        turnId: "t",
        callId: "c-other",
        name: "read",
        status: "ok",
        modelContent: block,
      },
      {
        kind: "tool",
        seq: 9,
        turnId: "t",
        callId: "c-fail",
        name: "note_write",
        status: "error",
        modelContent: `失败仍回显：\n${block}`,
      },
    ];

    const withEvents = buildContext(baseInput({ history, events, notes }));
    expect(withEvents.report.sections.some((s) => s.name === "notes")).toBe(true);
    const injectedMsg = withEvents.request.messages[1];
    expect(injectedMsg?.role).toBe("user");
    expect(injectedMsg?.role === "user" ? injectedMsg.content[0]?.text : "").toBe(block);

    // 事件缺省兼容路径同样不以纯文本匹配抑制补注
    const withoutEvents = buildContext(baseInput({ history, notes }));
    expect(withoutEvents.report.sections.some((s) => s.name === "notes")).toBe(true);
    expect(
      withoutEvents.request.messages[1]?.role === "user"
        ? withoutEvents.request.messages[1].content[0]?.text
        : "",
    ).toBe(block);
  });

  it("旧日志无 pinResult 时 L1 修剪后在头部补注（排在 todos 之前）且边界后更新保持严格前缀", () => {
    const notes = [{ n: 1, text: "旧日志约束" }];
    const todos = [{ text: "旧日志任务", status: "in_progress" as const }];
    const events: DurableEvent[] = [
      ev(1, "message.user", { messageId: "u1", content: [{ type: "text", text: "q1" }] }),
      ev(2, "message.assistant", {
        messageId: "a2",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [
          { callId: "c1", name: "note_write", input: { add: ["旧日志约束"] } },
          { callId: "ct", name: "todo_write", input: { items: todos } },
        ],
        finishReason: "tool_calls",
      }),
      // 旧日志：tool.started 不带 pinResult
      ev(3, "tool.started", {
        callId: "c1",
        name: "note_write",
        input: { add: ["旧日志约束"] },
        subjects: [],
        mutates: false,
      }),
      ev(4, "tool.completed", {
        callId: "c1",
        name: "note_write",
        status: "ok",
        modelContent: `会话笔记已更新：当前共 1 条。\n\n${formatNoteBlock(notes)}`,
        output: { notes },
      }),
      ev(5, "tool.started", {
        callId: "ct",
        name: "todo_write",
        input: { items: todos },
        subjects: [],
        mutates: false,
      }),
      ev(6, "tool.completed", {
        callId: "ct",
        name: "todo_write",
        status: "ok",
        modelContent: `任务清单已更新。\n\n${formatTodoBlock(todos)}`,
        output: { items: todos },
      }),
      ev(7, "context.compacted", { kind: "prune", throughSeq: 6 }),
      ev(8, "message.user", { messageId: "u8", content: [{ type: "text", text: "q2" }] }),
    ];
    const history: HistoryEntry[] = [
      todoUser(1, "q1"),
      {
        kind: "assistant",
        seq: 2,
        turnId: "t",
        messageId: "a2",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [
          { callId: "c1", name: "note_write", input: { add: ["旧日志约束"] } },
          { callId: "ct", name: "todo_write", input: { items: todos } },
        ],
        usage: undefined,
        finishReason: "tool_calls",
      },
      {
        kind: "tool",
        seq: 4,
        turnId: "t",
        callId: "c1",
        name: "note_write",
        status: "ok",
        modelContent: `会话笔记已更新：当前共 1 条。\n\n${formatNoteBlock(notes)}`,
      },
      {
        kind: "tool",
        seq: 6,
        turnId: "t",
        callId: "ct",
        name: "todo_write",
        status: "ok",
        modelContent: `任务清单已更新。\n\n${formatTodoBlock(todos)}`,
      },
      {
        kind: "compaction",
        seq: 7,
        turnId: undefined,
        compactKind: "prune",
        throughSeq: 6,
        summary: undefined,
      },
      todoUser(8, "q2"),
    ];

    const b1 = buildContext(baseInput({ history, events, notes, todos }));
    expect(b1.report.sections.map((s) => s.name)).toEqual([
      "system",
      "tools",
      "environment",
      "notes",
      "todos",
      "history",
    ]);
    // 头部补注顺序：notes -> todos -> q1 -> ...
    const m0 = b1.request.messages[0];
    const m1 = b1.request.messages[1];
    expect(m0?.role === "user" ? m0.content[0]?.text : "").toContain("旧日志约束");
    expect(m1?.role === "user" ? m1.content[0]?.text : "").toContain("旧日志任务");
    expect(JSON.stringify(b1.request.messages)).toContain("输出已省略] 工具 note_write");

    // 边界后新增笔记，头部补注依然固定保留，维持严格前缀
    const nextNotes = [...notes, { n: 2, text: "后续新增" }];
    const events2: DurableEvent[] = [
      ...events,
      ev(9, "message.assistant", {
        messageId: "a9",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [{ callId: "c2", name: "note_write", input: { add: ["后续新增"] } }],
        finishReason: "tool_calls",
      }),
      ev(10, "tool.completed", {
        callId: "c2",
        name: "note_write",
        status: "ok",
        modelContent: `会话笔记已更新：当前共 2 条。\n\n${formatNoteBlock(nextNotes)}`,
        output: { notes: nextNotes },
      }),
    ];
    const history2: HistoryEntry[] = [
      ...history,
      {
        kind: "assistant",
        seq: 9,
        turnId: "t",
        messageId: "a9",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [{ callId: "c2", name: "note_write", input: { add: ["后续新增"] } }],
        usage: undefined,
        finishReason: "tool_calls",
      },
      {
        kind: "tool",
        seq: 10,
        turnId: "t",
        callId: "c2",
        name: "note_write",
        status: "ok",
        modelContent: `会话笔记已更新：当前共 2 条。\n\n${formatNoteBlock(nextNotes)}`,
        pinResult: true,
      },
    ];
    const b2 = buildContext(
      baseInput({ history: history2, events: events2, notes: nextNotes, todos }),
    );
    expect(b2.request.messages.slice(0, b1.request.messages.length)).toEqual(b1.request.messages);
  });

  it("buildSummaryRequest 回归：按对象身份排除 Runtime 补注，保留同文/块后附要求的真实用户消息且严格截止配对闭合", () => {
    const runtimeNotes = [{ n: 1, text: "Runtime补注专属事实" }];
    const runtimeTodos = [{ text: "Runtime补注专属待办", status: "in_progress" as const }];
    const pastedNotes = [{ n: 1, text: "用户原文贴出的笔记块" }];
    const pastedTodos = [{ text: "用户原文贴出的清单块", status: "pending" as const }];
    const exactUserNoteBlock = formatNoteBlock(pastedNotes);
    const userNoteWithInstruction = `${formatNoteBlock(pastedNotes)}\n请逐条核对以上笔记块，不要漏掉这一行要求`;
    const exactUserTodoBlock = formatTodoBlock(pastedTodos);

    const evT = (
      seq: number,
      type: DurableEvent["type"],
      payload: Record<string, unknown>,
      turnId: string,
    ): DurableEvent => ({ ...ev(seq, type, payload), turnId }) as DurableEvent;

    const events: DurableEvent[] = [
      evT(1, "turn.started", { turnIndex: 1 }, "t-open"),
      evT(
        2,
        "message.user",
        {
          messageId: "u-open",
          content: [{ type: "text", text: "进行中原始任务" }],
        },
        "t-open",
      ),
      evT(
        3,
        "message.assistant",
        {
          messageId: "a-init",
          model: { provider: "test", model: "m1" },
          content: [],
          toolCalls: [
            { callId: "cn-init", name: "note_write", input: { add: ["Runtime补注专属事实"] } },
            { callId: "ct-init", name: "todo_write", input: { items: runtimeTodos } },
          ],
          finishReason: "tool_calls",
        },
        "t-open",
      ),
      evT(
        4,
        "tool.started",
        {
          callId: "cn-init",
          name: "note_write",
          input: { add: ["Runtime补注专属事实"] },
          subjects: [],
          mutates: false,
          pinResult: true,
        },
        "t-open",
      ),
      evT(
        5,
        "tool.completed",
        {
          callId: "cn-init",
          name: "note_write",
          status: "ok",
          modelContent: `会话笔记已更新：当前共 1 条。\n\n${formatNoteBlock(runtimeNotes)}`,
          output: { notes: runtimeNotes },
        },
        "t-open",
      ),
      evT(
        6,
        "tool.started",
        {
          callId: "ct-init",
          name: "todo_write",
          input: { items: runtimeTodos },
          subjects: [],
          mutates: false,
        },
        "t-open",
      ),
      evT(
        7,
        "tool.completed",
        {
          callId: "ct-init",
          name: "todo_write",
          status: "ok",
          modelContent: `任务清单已更新。\n\n${formatTodoBlock(runtimeTodos)}`,
          output: { items: runtimeTodos },
        },
        "t-open",
      ),
      ev(8, "context.compacted", { kind: "summary", throughSeq: 7, summary: "更早摘要" }),
      // 边界内：真实用户消息分别恰为完整笔记块、块后附要求、完整清单块
      evT(
        9,
        "message.user",
        {
          messageId: "u9",
          content: [{ type: "text", text: exactUserNoteBlock }],
        },
        "t-open",
      ),
      evT(
        10,
        "message.user",
        {
          messageId: "u10",
          content: [{ type: "text", text: userNoteWithInstruction }],
        },
        "t-open",
      ),
      evT(
        11,
        "message.user",
        {
          messageId: "u11",
          content: [{ type: "text", text: exactUserTodoBlock }],
        },
        "t-open",
      ),
      evT(
        12,
        "message.assistant",
        {
          messageId: "a12",
          model: { provider: "test", model: "m1" },
          content: [{ type: "text", text: `已收到全部用户块\n${"a".repeat(16_000)}` }],
          toolCalls: [{ callId: "c12", name: "read", input: { path: "ok.ts" } }],
          finishReason: "tool_calls",
        },
        "t-open",
      ),
      evT(
        13,
        "tool.completed",
        {
          callId: "c12",
          name: "read",
          status: "ok",
          modelContent: "ok.ts content",
        },
        "t-open",
      ),
      // 边界 seq=13 之后紧接一个带 toolCalls 的步骤（若前面误删用户消息，切片会越界拉进该 assistant 而缺 tool 结果）
      evT(
        14,
        "message.assistant",
        {
          messageId: "a14",
          model: { provider: "test", model: "m1" },
          content: [],
          toolCalls: [{ callId: "after-boundary-call", name: "read", input: { path: "z.ts" } }],
          finishReason: "tool_calls",
        },
        "t-open",
      ),
      evT(
        15,
        "tool.completed",
        {
          callId: "after-boundary-call",
          name: "read",
          status: "ok",
          modelContent: "z.ts content",
        },
        "t-open",
      ),
    ];

    const history: HistoryEntry[] = [
      {
        kind: "user",
        seq: 2,
        turnId: "t-open",
        messageId: "u-open",
        content: [{ type: "text", text: "进行中原始任务" }],
      },
      {
        kind: "assistant",
        seq: 3,
        turnId: "t-open",
        messageId: "a-init",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [
          { callId: "cn-init", name: "note_write", input: { add: ["Runtime补注专属事实"] } },
          { callId: "ct-init", name: "todo_write", input: { items: runtimeTodos } },
        ],
        usage: undefined,
        finishReason: "tool_calls",
      },
      {
        kind: "tool",
        seq: 5,
        turnId: "t-open",
        callId: "cn-init",
        name: "note_write",
        status: "ok",
        modelContent: `会话笔记已更新：当前共 1 条。\n\n${formatNoteBlock(runtimeNotes)}`,
        pinResult: true,
      },
      {
        kind: "tool",
        seq: 7,
        turnId: "t-open",
        callId: "ct-init",
        name: "todo_write",
        status: "ok",
        modelContent: `任务清单已更新。\n\n${formatTodoBlock(runtimeTodos)}`,
      },
      {
        kind: "compaction",
        seq: 8,
        turnId: undefined,
        compactKind: "summary",
        throughSeq: 7,
        summary: "更早摘要",
      },
      todoUser(9, exactUserNoteBlock),
      todoUser(10, userNoteWithInstruction),
      todoUser(11, exactUserTodoBlock),
      {
        kind: "assistant",
        seq: 12,
        turnId: "t-open",
        messageId: "a12",
        model: { provider: "test", model: "m1" },
        content: [{ type: "text", text: `已收到全部用户块\n${"a".repeat(16_000)}` }],
        toolCalls: [{ callId: "c12", name: "read", input: { path: "ok.ts" } }],
        usage: undefined,
        finishReason: "tool_calls",
      },
      {
        kind: "tool",
        seq: 13,
        turnId: "t-open",
        callId: "c12",
        name: "read",
        status: "ok",
        modelContent: "ok.ts content",
      },
      {
        kind: "assistant",
        seq: 14,
        turnId: "t-open",
        messageId: "a14",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [{ callId: "after-boundary-call", name: "read", input: { path: "z.ts" } }],
        usage: undefined,
        finishReason: "tool_calls",
      },
      {
        kind: "tool",
        seq: 15,
        turnId: "t-open",
        callId: "after-boundary-call",
        name: "read",
        status: "ok",
        modelContent: "z.ts content",
      },
    ];

    const boundedModel: ModelInfo = {
      ...model,
      contextWindow: 16_000,
      maxOutputTokens: 1_000,
    };
    const built = buildContext(
      baseInput({
        history,
        events,
        model: boundedModel,
        notes: runtimeNotes,
        todos: runtimeTodos,
        compactionState: { force: true, summaryOnly: true },
      }),
    );

    // 主请求中应同时存在 Runtime 补注（notes + todos + 重注入任务）与三条真实用户块
    const mainTexts = built.request.messages.map((m) =>
      m.role === "user" ? m.content.map((b) => b.text).join("\n") : "",
    );
    expect(mainTexts.some((t) => t.includes("Runtime补注专属事实"))).toBe(true);
    expect(mainTexts.some((t) => t.includes("Runtime补注专属待办"))).toBe(true);
    expect(mainTexts.some((t) => t.includes("不是新的请求"))).toBe(true);

    const assertSummaryReq = (req: ModelRequest) => {
      const slice = req.messages.slice(0, -1);
      const serializedSlice = JSON.stringify(slice);
      // 1) 真实用户原文完整保留
      expect(
        slice.some((m) => m.role === "user" && m.content[0]?.text === exactUserNoteBlock),
      ).toBe(true);
      expect(
        slice.some((m) => m.role === "user" && m.content[0]?.text === userNoteWithInstruction),
      ).toBe(true);
      expect(
        slice.some((m) => m.role === "user" && m.content[0]?.text === exactUserTodoBlock),
      ).toBe(true);
      // 2) 真正的 Runtime 补注与重注入请求均被排除
      expect(serializedSlice).not.toContain("Runtime补注专属事实");
      expect(serializedSlice).not.toContain("Runtime补注专属待办");
      expect(serializedSlice).not.toContain("不是新的请求");
      // 3) 严格截止于 throughSeq=7，绝不越界拉进 seq=8 的 assistant toolCalls
      expect(serializedSlice).not.toContain("after-boundary-call");
      for (const m of slice) {
        if (m.role === "assistant") {
          for (const call of m.toolCalls) {
            expect(slice.some((t) => t.role === "tool" && t.callId === call.callId)).toBe(true);
          }
        }
      }
      expect(req.cachePrefix?.messages).toBe(slice.length);
    };

    // 路径 A：buildContext 内部规划产出的 summaryRequest
    if (built.compaction?.kind !== "summary" || built.compaction.summaryRequest === undefined) {
      throw new Error("Expected summary compaction plan");
    }
    expect(built.compaction.throughSeq).toBe(13);
    assertSummaryReq(built.compaction.summaryRequest);

    // 路径 B：直接传 built.request 调用 buildSummaryRequest
    const directReq = buildSummaryRequest({
      history,
      model: boundedModel,
      throughSeq: 13,
      mainRequest: built.request,
      events,
    });
    assertSummaryReq(directReq);
  });
});

describe("ADR-0063 循环说明投影", () => {
  /** 同一调用的 n 次重复：assistant 给出调用 → tool.completed，附对应历史条目 */
  function loopEvents(
    n: number,
    options: { name?: string; result?: string; startSeq?: number } = {},
  ): { events: DurableEvent[]; history: HistoryEntry[] } {
    const { name = "shell", result = "clean", startSeq = 1 } = options;
    const events: DurableEvent[] = [ev(startSeq, "turn.started", {})];
    const history: HistoryEntry[] = [];
    for (let i = 0; i < n; i++) {
      const callId = `c${i + 1}`;
      const assistantSeq = startSeq + 1 + i * 2;
      const toolSeq = assistantSeq + 1;
      events.push(
        ev(assistantSeq, "message.assistant", {
          messageId: `m${i}`,
          model: { provider: "test", model: "m1" },
          content: [],
          toolCalls: [{ callId, name, input: { command: "git status" } }],
          usage: undefined,
          finishReason: "tool_calls",
        }),
        ev(toolSeq, "tool.completed", { callId, name, status: "ok", modelContent: result }),
      );
      history.push(
        {
          kind: "assistant",
          seq: assistantSeq,
          turnId: "turn-1",
          messageId: `m${i}`,
          model: { provider: "test", model: "m1" },
          content: [],
          toolCalls: [{ callId, name, input: { command: "git status" } }],
          usage: undefined,
          finishReason: "tool_calls",
        },
        {
          kind: "tool",
          seq: toolSeq,
          turnId: "turn-1",
          callId,
          name,
          status: "ok",
          modelContent: result,
        },
      );
    }
    return { events, history };
  }

  it("第 3 次结果后附说明，其余结果不带；说明只出现一次", () => {
    const { events, history } = loopEvents(4);
    const built = buildContext(baseInput({ history, events }));
    const tools = built.request.messages.filter((m) => m.role === "tool");
    expect(tools).toHaveLength(4);
    expect(tools[0]?.role === "tool" && tools[0].content).toBe("clean");
    expect(tools[1]?.role === "tool" && tools[1].content).toBe("clean");
    expect(tools[2]?.role === "tool" && tools[2].content.startsWith("clean\n\n[Loop guard]")).toBe(
      true,
    );
    expect(tools[3]?.role === "tool" && tools[3].content).toBe("clean");
    expect(JSON.stringify(built.request.messages).match(/\[Loop guard\]/g)).toHaveLength(1);
  });

  it("同一步并行的相同调用：说明落在第 warnAt 个结果之后", () => {
    const events: DurableEvent[] = [
      ev(1, "turn.started", {}),
      ev(2, "message.assistant", {
        messageId: "m",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: ["c1", "c2", "c3"].map((callId) => ({
          callId,
          name: "shell",
          input: { command: "git status" },
        })),
        usage: undefined,
        finishReason: "tool_calls",
      }),
      ...[3, 4, 5].map((seq, i) =>
        ev(seq, "tool.completed", {
          callId: `c${i + 1}`,
          name: "shell",
          status: "ok",
          modelContent: "clean",
        }),
      ),
    ];
    const history: HistoryEntry[] = [
      {
        kind: "assistant",
        seq: 2,
        turnId: "turn-1",
        messageId: "m",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: ["c1", "c2", "c3"].map((callId) => ({
          callId,
          name: "shell",
          input: { command: "git status" },
        })),
        usage: undefined,
        finishReason: "tool_calls",
      },
      ...[3, 4, 5].map((seq, i): HistoryEntry => ({
        kind: "tool",
        seq,
        turnId: "turn-1",
        callId: `c${i + 1}`,
        name: "shell",
        status: "ok",
        modelContent: "clean",
      })),
    ];
    const built = buildContext(baseInput({ history, events }));
    const tools = built.request.messages.filter((m) => m.role === "tool");
    expect(tools[2]?.role === "tool" && tools[2].content).toContain("[Loop guard]");
    expect(tools[2]?.role === "tool" && tools[2].content).toContain("3 times");
  });

  it("同一份历史重复构建逐字节一致；追加新步骤后已有前缀不变", () => {
    const four = loopEvents(4);
    const first = buildContext(baseInput({ history: four.history, events: four.events })).request;
    const second = buildContext(
      baseInput({
        history: structuredClone(four.history),
        events: structuredClone(four.events),
      }),
    ).request;
    expect(JSON.stringify(second.messages)).toBe(JSON.stringify(first.messages));

    // 再追加两步（第 5、6 次）：前 4 条工具消息原样，说明仍在第 3 条
    const six = loopEvents(6);
    const extended = buildContext(baseInput({ history: six.history, events: six.events })).request;
    expect(extended.messages.slice(0, first.messages.length)).toEqual(first.messages);
  });

  it("修剪覆盖的重复结果同样带说明（位置不随修剪移动）", () => {
    const { events, history } = loopEvents(4);
    const pruned: HistoryEntry[] = [
      ...history,
      {
        kind: "compaction",
        seq: 20,
        turnId: undefined,
        compactKind: "prune",
        throughSeq: 8,
        summary: undefined,
      },
    ];
    const built = buildContext(baseInput({ history: pruned, events }));
    const tools = built.request.messages.filter((m) => m.role === "tool");
    // 前 4 条（到 seq 8）被修剪为占位，说明仍挂在第 3 条之后
    expect(tools[2]?.role === "tool" && tools[2].content).toContain("输出已省略");
    expect(tools[2]?.role === "tool" && tools[2].content).toContain("[Loop guard]");
    expect(tools[3]?.role === "tool" && tools[3].content).not.toContain("[Loop guard]");
  });

  it("turn.loopGuard:false 不附说明；旧日志（无相关事件）不误报", () => {
    const { events, history } = loopEvents(4);
    const off = buildContext(baseInput({ history, events, loopGuard: false }));
    expect(JSON.stringify(off.request.messages)).not.toContain("[Loop guard]");
    const plain = buildContext(baseInput({ history: history.slice(0, 2) }));
    expect(JSON.stringify(plain.request.messages)).not.toContain("[Loop guard]");
  });

  it("结果不同的重复不附说明", () => {
    // 2 次相同 → 2 次不同：中间签名变化重置计数，任何一段都不到 warnAt
    const a = loopEvents(2);
    const b = loopEvents(2, { result: "dirty", startSeq: 20 });
    const built = buildContext(
      baseInput({ history: [...a.history, ...b.history], events: [...a.events, ...b.events] }),
    );
    expect(JSON.stringify(built.request.messages)).not.toContain("[Loop guard]");
  });
});

describe("ADR-0028 2026-10-25 清单久未更新提醒", () => {
  const EXPECTED_NOTE =
    "[Task list] The task list has not been updated in the last 30 tool calls. " +
    "If you have finished a step or moved on to another one, update the task list now. " +
    "If it is still accurate, continue without mentioning this note.";
  const evT = (seq: number, type: string, payload: unknown, turnId = "t1"): DurableEvent =>
    ({
      seq,
      type,
      payload,
      sessionId: "s",
      turnId,
      time: "2026-01-01T00:00:00Z",
    }) as DurableEvent;

  type StepSpec =
    | {
        kind: "todo";
        items: { text: string; status: "pending" | "in_progress" | "completed" }[];
        turnId?: string;
      }
    | {
        kind: "tool";
        name?: string;
        result?: string;
        status?: "ok" | "error" | "cancelled" | "interrupted";
        turnId?: string;
      }
    | { kind: "user"; text: string; turnId?: string }
    | { kind: "turn_start"; turnId: string; turnIndex: number }
    | { kind: "turn_end"; turnId: string };

  function buildTrace(specs: readonly StepSpec[]): {
    events: DurableEvent[];
    history: HistoryEntry[];
  } {
    const events: DurableEvent[] = [];
    const history: HistoryEntry[] = [];
    let seq = 1;
    let callCounter = 1;
    for (const s of specs) {
      if (s.kind === "turn_start") {
        events.push(evT(seq++, "turn.started", { turnIndex: s.turnIndex }, s.turnId));
      } else if (s.kind === "turn_end") {
        events.push(evT(seq++, "turn.completed", { reason: "done", steps: 1 }, s.turnId));
      } else if (s.kind === "user") {
        const sSeq = seq++;
        const turnId = s.turnId ?? "t1";
        events.push(
          evT(
            sSeq,
            "message.user",
            { messageId: `u${sSeq}`, content: [{ type: "text", text: s.text }] },
            turnId,
          ),
        );
        history.push({
          kind: "user",
          seq: sSeq,
          turnId,
          messageId: `u${sSeq}`,
          content: [{ type: "text", text: s.text }],
        });
      } else if (s.kind === "todo") {
        const aSeq = seq++;
        const tSeq = seq++;
        const callId = `todo-${callCounter++}`;
        const turnId = s.turnId ?? "t1";
        const body =
          s.items.length === 0
            ? "任务清单已清空。"
            : `任务清单已更新：${s.items.length} 项。\n\n${formatTodoBlock(s.items)}`;
        events.push(
          evT(
            aSeq,
            "message.assistant",
            {
              messageId: `a${aSeq}`,
              model: { provider: "test", model: "m1" },
              content: [],
              toolCalls: [{ callId, name: "todo_write", input: { items: s.items } }],
              usage: undefined,
              finishReason: "tool_calls",
            },
            turnId,
          ),
          evT(
            tSeq,
            "tool.completed",
            {
              callId,
              name: "todo_write",
              status: "ok",
              output: { items: s.items },
              modelContent: body,
            },
            turnId,
          ),
        );
        history.push(
          {
            kind: "assistant",
            seq: aSeq,
            turnId,
            messageId: `a${aSeq}`,
            model: { provider: "test", model: "m1" },
            content: [],
            toolCalls: [{ callId, name: "todo_write", input: { items: s.items } }],
            usage: undefined,
            finishReason: "tool_calls",
          },
          {
            kind: "tool",
            seq: tSeq,
            turnId,
            callId,
            name: "todo_write",
            status: "ok",
            modelContent: body,
            pinResult: true,
          },
        );
      } else {
        const aSeq = seq++;
        const tSeq = seq++;
        const callId = `c-${callCounter++}`;
        const turnId = s.turnId ?? "t1";
        const name = s.name ?? "read";
        const result = s.result ?? `out-${callId}`;
        const status = s.status ?? "ok";
        events.push(
          evT(
            aSeq,
            "message.assistant",
            {
              messageId: `a${aSeq}`,
              model: { provider: "test", model: "m1" },
              content: [],
              toolCalls: [{ callId, name, input: { path: `${callId}.ts` } }],
              usage: undefined,
              finishReason: "tool_calls",
            },
            turnId,
          ),
          evT(tSeq, "tool.completed", { callId, name, status, modelContent: result }, turnId),
        );
        history.push(
          {
            kind: "assistant",
            seq: aSeq,
            turnId,
            messageId: `a${aSeq}`,
            model: { provider: "test", model: "m1" },
            content: [],
            toolCalls: [{ callId, name, input: { path: `${callId}.ts` } }],
            usage: undefined,
            finishReason: "tool_calls",
          },
          {
            kind: "tool",
            seq: tSeq,
            turnId,
            callId,
            name,
            status,
            modelContent: result,
          },
        );
      }
    }
    return { events, history };
  }

  it("有未完成项时：第 30 次与第 60 次工具结果后附提醒；中途更新后从更新处重新计数", () => {
    const active = [
      { text: "步骤 1", status: "in_progress" as const },
      { text: "步骤 2", status: "pending" as const },
    ];
    const sixty = buildTrace([
      { kind: "todo", items: active },
      ...Array.from({ length: 65 }, (): StepSpec => ({ kind: "tool" })),
    ]);
    const built65 = buildContext(baseInput({ ...sixty, todos: active }));
    const toolMsgs = built65.request.messages.filter((m) => m.role === "tool");
    // toolMsgs[0] 是 todo_write 本身；toolMsgs[30] 是第 30 次调用，toolMsgs[60] 是第 60 次调用
    const remindedIndices = toolMsgs
      .map((m, idx) => (m.role === "tool" && m.content.includes("[Task list]") ? idx : -1))
      .filter((idx) => idx >= 0);
    expect(remindedIndices).toEqual([30, 60]);
    expect(toolMsgs[30]?.role === "tool" && toolMsgs[30].content).toBe(
      `out-c-31\n\n${EXPECTED_NOTE}`,
    );

    // 第 20 次后更新一次清单，再跑 30 次：提醒落在更新后的第 30 次（无旧提醒）
    const updated = [
      { text: "步骤 1", status: "completed" as const },
      { text: "步骤 2", status: "in_progress" as const },
    ];
    const resetTrace = buildTrace([
      { kind: "todo", items: active },
      ...Array.from({ length: 20 }, (): StepSpec => ({ kind: "tool" })),
      { kind: "todo", items: updated },
      ...Array.from({ length: 30 }, (): StepSpec => ({ kind: "tool" })),
    ]);
    const builtReset = buildContext(baseInput({ ...resetTrace, todos: updated }));
    const resetTools = builtReset.request.messages.filter((m) => m.role === "tool");
    const resetIndices = resetTools
      .map((m, idx) => (m.role === "tool" && m.content.includes("[Task list]") ? idx : -1))
      .filter((idx) => idx >= 0);
    // 0: 首次 todo_write；1..20: 20 次工具；21: 第二次 todo_write；51: 其后第 30 次工具
    expect(resetIndices).toEqual([51]);
  });

  it("清单为空、全部完成、已归档时不附提醒；cancelled / interrupted 不计数", () => {
    const emptyTrace = buildTrace([
      { kind: "todo", items: [] },
      ...Array.from({ length: 35 }, (): StepSpec => ({ kind: "tool" })),
    ]);
    expect(
      JSON.stringify(buildContext(baseInput({ ...emptyTrace, todos: [] })).request.messages),
    ).not.toContain("[Task list]");

    const allDone = [{ text: "步骤 1", status: "completed" as const }];
    const doneTrace = buildTrace([
      { kind: "todo", items: allDone },
      ...Array.from({ length: 35 }, (): StepSpec => ({ kind: "tool" })),
    ]);
    expect(
      JSON.stringify(buildContext(baseInput({ ...doneTrace, todos: allDone })).request.messages),
    ).not.toContain("[Task list]");

    const archivedTrace = buildTrace([
      { kind: "todo", items: allDone },
      { kind: "user", text: "下一轮任务" },
      ...Array.from({ length: 35 }, (): StepSpec => ({ kind: "tool" })),
    ]);
    expect(
      JSON.stringify(buildContext(baseInput({ ...archivedTrace, todos: [] })).request.messages),
    ).not.toContain("[Task list]");

    // 29 次正常调用 + 5 次 cancelled/interrupted + 1 次正常调用：提醒落在最后那第 30 次有效调用上
    const active = [{ text: "步骤 1", status: "in_progress" as const }];
    const withCancelled = buildTrace([
      { kind: "todo", items: active },
      ...Array.from({ length: 29 }, (): StepSpec => ({ kind: "tool" })),
      { kind: "tool", status: "cancelled" },
      { kind: "tool", status: "interrupted" },
      { kind: "tool", status: "ok", result: "effective-30th" },
    ]);
    const built = buildContext(baseInput({ ...withCancelled, todos: active }));
    const tools = built.request.messages.filter((m) => m.role === "tool");
    const hit = tools.filter((m) => m.role === "tool" && m.content.includes("[Task list]"));
    expect(hit).toHaveLength(1);
    expect(hit[0]?.role === "tool" && hit[0].content).toBe(`effective-30th\n\n${EXPECTED_NOTE}`);
  });

  it("跨 Turn 累计：Turn 1 跑 18 次、Turn 2 跑 12 次，第 12 次触发提醒", () => {
    const active = [{ text: "步骤 1", status: "in_progress" as const }];
    const trace = buildTrace([
      { kind: "turn_start", turnId: "t1", turnIndex: 1 },
      { kind: "user", text: "第一轮", turnId: "t1" },
      { kind: "todo", items: active, turnId: "t1" },
      ...Array.from({ length: 18 }, (): StepSpec => ({ kind: "tool", turnId: "t1" })),
      { kind: "turn_end", turnId: "t1" },
      { kind: "turn_start", turnId: "t2", turnIndex: 2 },
      { kind: "user", text: "继续", turnId: "t2" },
      ...Array.from({ length: 12 }, (): StepSpec => ({ kind: "tool", turnId: "t2" })),
    ]);
    const built = buildContext(baseInput({ ...trace, todos: active }));
    const tools = built.request.messages.filter((m) => m.role === "tool");
    expect(tools).toHaveLength(31);
    expect(tools[30]?.role === "tool" && tools[30].content).toContain(EXPECTED_NOTE);
  });

  it("确定性、严格前缀、L1 修剪保留、与循环说明同处一条时循环说明在前且旧日志不报错", () => {
    const active = [{ text: "步骤 1", status: "in_progress" as const }];
    // 第 28、29、30 次调用完全相同（触发第 3 次 Loop guard + 第 30 次 Task list 提醒）
    const specs: StepSpec[] = [
      { kind: "turn_start", turnId: "t1", turnIndex: 1 },
      { kind: "todo", items: active, turnId: "t1" },
      ...Array.from({ length: 27 }, (): StepSpec => ({ kind: "tool", turnId: "t1" })),
    ];
    const trace27 = buildTrace(specs);
    // 追加 3 次完全相同的调用作为第 28、29、30 次
    let nextSeq = (trace27.events.at(-1)?.seq ?? 0) + 1;
    const events30 = [...trace27.events];
    const history30 = [...trace27.history];
    for (let i = 0; i < 3; i++) {
      const aSeq = nextSeq++;
      const tSeq = nextSeq++;
      const callId = `dup-${i + 1}`;
      events30.push(
        evT(
          aSeq,
          "message.assistant",
          {
            messageId: `adup${i}`,
            model: { provider: "test", model: "m1" },
            content: [],
            toolCalls: [{ callId, name: "shell", input: { command: "git status" } }],
            usage: undefined,
            finishReason: "tool_calls",
          },
          "t1",
        ),
        evT(
          tSeq,
          "tool.completed",
          { callId, name: "shell", status: "ok", modelContent: "clean" },
          "t1",
        ),
      );
      history30.push(
        {
          kind: "assistant",
          seq: aSeq,
          turnId: "t1",
          messageId: `adup${i}`,
          model: { provider: "test", model: "m1" },
          content: [],
          toolCalls: [{ callId, name: "shell", input: { command: "git status" } }],
          usage: undefined,
          finishReason: "tool_calls",
        },
        {
          kind: "tool",
          seq: tSeq,
          turnId: "t1",
          callId,
          name: "shell",
          status: "ok",
          modelContent: "clean",
        },
      );
    }

    const first = buildContext(baseInput({ history: history30, events: events30, todos: active }));
    const second = buildContext(
      baseInput({
        history: structuredClone(history30),
        events: structuredClone(events30),
        todos: structuredClone(active),
      }),
    );
    expect(JSON.stringify(second.request.messages)).toBe(JSON.stringify(first.request.messages));

    const lastTool = first.request.messages.at(-1);
    expect(lastTool?.role).toBe("tool");
    const lastContent = lastTool?.role === "tool" ? lastTool.content : "";
    const loopIdx = lastContent.indexOf("[Loop guard]");
    const todoIdx = lastContent.indexOf("[Task list]");
    expect(loopIdx).toBeGreaterThan(0);
    expect(todoIdx).toBeGreaterThan(loopIdx);

    // 再追加一步后，前一次请求的全部消息作为严格前缀保持不变
    const aSeq = nextSeq++;
    const tSeq = nextSeq++;
    const events31 = [
      ...events30,
      evT(
        aSeq,
        "message.assistant",
        {
          messageId: "a31",
          model: { provider: "test", model: "m1" },
          content: [],
          toolCalls: [{ callId: "c31", name: "read", input: { path: "x.ts" } }],
          usage: undefined,
          finishReason: "tool_calls",
        },
        "t1",
      ),
      evT(
        tSeq,
        "tool.completed",
        { callId: "c31", name: "read", status: "ok", modelContent: "ok" },
        "t1",
      ),
    ];
    const history31: HistoryEntry[] = [
      ...history30,
      {
        kind: "assistant",
        seq: aSeq,
        turnId: "t1",
        messageId: "a31",
        model: { provider: "test", model: "m1" },
        content: [],
        toolCalls: [{ callId: "c31", name: "read", input: { path: "x.ts" } }],
        usage: undefined,
        finishReason: "tool_calls",
      },
      {
        kind: "tool",
        seq: tSeq,
        turnId: "t1",
        callId: "c31",
        name: "read",
        status: "ok",
        modelContent: "ok",
      },
    ];
    const extended = buildContext(
      baseInput({ history: history31, events: events31, todos: active }),
    );
    expect(extended.request.messages.slice(0, first.request.messages.length)).toEqual(
      first.request.messages,
    );

    // L1 修剪成占位后，循环说明与清单提醒均保留且顺序不变
    const prunedHistory: HistoryEntry[] = [
      ...history30,
      {
        kind: "compaction",
        seq: nextSeq++,
        turnId: "t1",
        compactKind: "prune",
        throughSeq: tSeq,
        summary: undefined,
      },
    ];
    const prunedBuilt = buildContext(
      baseInput({ history: prunedHistory, events: events30, todos: active }),
    );
    const prunedLast = prunedBuilt.request.messages.at(-1);
    expect(prunedLast?.role === "tool" && prunedLast.content).toContain("输出已省略");
    expect(prunedLast?.role === "tool" && prunedLast.content.indexOf("[Loop guard]")).toBeLessThan(
      prunedLast?.role === "tool" ? prunedLast.content.indexOf("[Task list]") : -1,
    );

    // 旧日志（无 todo_write 事件、无 output 字段）重建不报错
    expect(() =>
      buildContext(baseInput({ history: history30.slice(2, 6), events: events30.slice(0, 5) })),
    ).not.toThrow();
  });
});
