import { describe, expect, it } from "vitest";

import type { RuntimeEvent } from "@nocturne/core/protocol";

import {
  createEventWriter,
  renderDiff,
  renderEvent,
  renderPermissionPrompt,
  type Channel,
} from "../src/render.js";

const durable = <T extends RuntimeEvent["type"]>(
  type: T,
  payload: Extract<RuntimeEvent, { type: T }>["payload"],
): RuntimeEvent => ({ type, sessionId: "s", seq: 1, time: "", payload }) as RuntimeEvent;

const ephemeral = <T extends RuntimeEvent["type"]>(
  type: T,
  payload: Extract<RuntimeEvent, { type: T }>["payload"],
): RuntimeEvent =>
  ({ type, sessionId: "s", runId: "r", eseq: 1, afterSeq: 0, time: "", payload }) as RuntimeEvent;

describe("事件渲染（cli.md 第 5 节）", () => {
  it("todo_write 在交互与打印模式逐次输出完整清单，失败不打印快照", () => {
    const payload = {
      callId: "todo",
      name: "todo_write",
      status: "ok" as const,
      modelContent: "updated",
      output: {
        items: [
          { text: "甲", status: "completed" },
          { text: "乙", status: "in_progress" },
        ],
      },
    };
    const interactive = renderEvent(durable("tool.completed", payload), "interactive");
    expect(interactive.map((part) => part.text).join("\n")).toContain("已完成 1/2");
    expect(interactive.map((part) => part.text).join("\n")).toContain("[>] 乙");
    const printed = renderEvent(durable("tool.completed", payload), "print");
    expect(printed.every((part) => part.channel === "stderr")).toBe(true);
    expect(
      renderEvent(durable("tool.completed", { ...payload, output: { items: [] } }), "interactive")
        .map((part) => part.text)
        .join("\n"),
    ).toContain("已完成 0/0");
    expect(
      renderEvent(durable("tool.completed", { ...payload, status: "error" }), "interactive")
        .map((part) => part.text)
        .join("\n"),
    ).not.toContain("已完成");
  });

  it("非交互模式：text delta → stdout，其余 → stderr", () => {
    const text = renderEvent(
      ephemeral("message.assistant.delta", { messageId: "m", kind: "text", delta: "hi" }),
      "print",
    );
    expect(text).toEqual([{ channel: "stdout", text: "hi", stream: true }]);

    const tool = renderEvent(
      durable("tool.started", {
        callId: "c",
        name: "read",
        input: { path: "a.ts" },
        subjects: [],
        permission: { action: "allow", source: "rule" },
      }),
      "print",
    );
    expect(tool[0]?.channel).toBe("stderr");
    expect(tool[0]?.text).toContain("read(");
    expect(tool[0]?.text).toContain("a.ts");
  });

  it("交互模式：状态行走 stdout", () => {
    const tool = renderEvent(
      durable("tool.started", {
        callId: "c",
        name: "shell",
        input: {},
        subjects: [],
        permission: { action: "allow", source: "user" },
      }),
      "interactive",
    );
    expect(tool[0]?.channel).toBe("stdout");

    const searchEv = renderEvent(
      durable("tool.started", {
        callId: "c-s",
        name: "mcp_search",
        input: { query: "议题" },
        subjects: [],
        permission: { action: "allow", source: "rule" },
      }),
      "interactive",
    );
    expect(searchEv[0]?.text).toBe("● 搜索 MCP 工具：议题");

    const dispatchedEv = renderEvent(
      durable("tool.started", {
        callId: "c-d",
        name: "mcp_call",
        input: { tool: "mcp__github__search_issues", arguments: { q: "bug" } },
        target: { name: "mcp__github__search_issues", input: { q: "bug" } },
        subjects: [{ kind: "mcp", target: "github/search_issues" }],
        permission: { action: "allow", source: "rule" },
      }),
      "interactive",
    );
    expect(dispatchedEv[0]?.text).toBe('● mcp__github__search_issues({"q":"bug"})');
  });

  it("Code Mode 嵌套调用（ADR-0137）：按普通工具行渲染，缩进两格，不改所属 execute 的行", () => {
    const started = (callId: string, name: string, parentCallId?: string) =>
      renderEvent(
        durable("tool.started", {
          callId,
          name,
          input: name === "execute" ? { code: "return 1" } : { pattern: "x" },
          subjects: [],
          permission: { action: "allow", source: "rule" },
          ...(parentCallId !== undefined ? { parentCallId } : {}),
        }),
        "interactive",
      );
    const completed = (callId: string, name: string, parentCallId?: string) =>
      renderEvent(
        durable("tool.completed", {
          callId,
          name,
          status: "ok",
          modelContent: "",
          durationMs: 3,
          ...(parentCallId !== undefined ? { parentCallId } : {}),
        }),
        "interactive",
      );
    const lines = [
      ...started("x", "execute"),
      ...started("x-n1", "grep", "x"),
      ...completed("x-n1", "grep", "x"),
      ...completed("x", "execute"),
    ].map((part) => part.text);
    expect(lines).toEqual([
      '● execute({"code":"return 1"})',
      '  ● grep({"pattern":"x"})',
      expect.stringMatching(/^ {2}└ .*ok.*（3ms）$/) as unknown as string,
      expect.stringMatching(/^└ .*ok.*（3ms）$/) as unknown as string,
    ]);
  });

  it("tool.completed：ok 与 denied 形态", () => {
    const ok = renderEvent(
      durable("tool.completed", {
        callId: "c",
        name: "read",
        status: "ok",
        modelContent: "",
        durationMs: 12,
      }),
      "interactive",
    );
    expect(ok[0]?.text).toContain("ok");

    const denied = renderEvent(
      durable("tool.completed", {
        callId: "c",
        name: "write",
        status: "denied",
        modelContent: "",
        error: { code: "permission_denied", message: "被拒绝" },
      }),
      "interactive",
    );
    expect(denied[0]?.text).toContain("denied");
    expect(denied[0]?.text).toContain("permission_denied");
  });

  it.each(["interactive", "print"] as const)("%s 模式隐藏指定结算，保留已写启动行", (mode) => {
    const calls = [
      ["note_write", "error", "invalid_input"],
      ["edit", "error", "no_match"],
      ["write", "denied", "other_worktree"],
      ["write", "denied", "permission_denied"],
      ["shell", "error", "timeout"],
      ["read", "ok", undefined],
    ] as const;
    const output = calls.flatMap(([name, status, code], index) => {
      const callId = `c${String(index)}`;
      const message = code ?? "success";
      const beginning =
        status === "denied"
          ? durable("permission.resolved", {
              callId,
              action: "deny",
              source: code === "other_worktree" ? "rule" : "user",
              code: code === "other_worktree" ? code : undefined,
              rule: message,
            })
          : durable("tool.started", {
              callId,
              name,
              input: {},
              subjects: [],
              permission: { action: "allow", source: "rule" },
            });
      return [
        ...renderEvent(beginning, mode),
        ...renderEvent(
          durable("tool.completed", {
            callId,
            name,
            status,
            modelContent: message,
            error: code ? { code, message } : undefined,
          }),
          mode,
        ),
      ];
    });
    expect(output.map((line) => line.text)).toEqual([
      "● note_write({})",
      "● edit({})",
      expect.stringContaining("权限"),
      expect.stringContaining("permission_denied"),
      "● shell({})",
      expect.stringContaining("timeout"),
      "● read({})",
      expect.stringContaining("ok"),
    ]);
  });

  it("tool.completed 携带 output.diff 时渲染 diff", () => {
    const ev = renderEvent(
      durable("tool.completed", {
        callId: "c",
        name: "edit",
        status: "ok",
        modelContent: "",
        output: { path: "a.ts", diff: "--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-old\n+new" },
      }),
      "interactive",
    );
    expect(ev.some((r) => r.text.includes("-old") && r.text.includes("+new"))).toBe(true);
  });

  it.each(["interactive", "print"] as const)(
    "context.compacted(prune) 在 %s 模式不输出任何行",
    (mode) => {
      expect(
        renderEvent(durable("context.compacted", { kind: "prune", throughSeq: 42 }), mode),
      ).toEqual([]);
    },
  );

  it.each(["interactive", "print"] as const)(
    "context.compacted(summary) 在 %s 模式保留摘要回执与输出分流",
    (mode) => {
      expect(
        renderEvent(durable("context.compacted", { kind: "summary", throughSeq: 42 }), mode),
      ).toEqual([
        {
          channel: mode === "print" ? "stderr" : "stdout",
          text: "◇ 上下文已压缩为摘要",
        },
      ]);
    },
  );

  it("permission.resolved / provider.retry / runtime.error", () => {
    const r = renderEvent(
      durable("permission.resolved", {
        callId: "c",
        action: "allow",
        source: "user",
      }),
      "interactive",
    );
    expect(r[0]?.text).toContain("allow");

    const retry = renderEvent(
      ephemeral("provider.retry", {
        attempt: 1,
        maxAttempts: 3,
        delayMs: 500,
        error: { kind: "rate_limit", message: "x" },
      }),
      "interactive",
    );
    expect(retry[0]?.text).toContain("rate_limit");
    expect(retry[0]?.text).toContain("1/2");

    const err = renderEvent(ephemeral("runtime.error", { code: "boom", message: "坏了" }), "print");
    expect(err[0]?.channel).toBe("stderr");
  });

  it("turn.completed：done 时交互模式附用量行；非 done 附原因", () => {
    const done = renderEvent(
      durable("turn.completed", {
        reason: "done",
        steps: 2,
        usage: { inputTokens: 100, outputTokens: 20 },
      }),
      "interactive",
    );
    expect(done.some((r) => r.text.includes("100"))).toBe(true);

    const failed = renderEvent(
      durable("turn.completed", {
        reason: "error",
        steps: 1,
        usage: { inputTokens: 0, outputTokens: 0 },
        error: { code: "provider_error", message: "挂了" },
      }),
      "print",
    );
    expect(failed[0]?.text).toContain("error");
    expect(failed[0]?.channel).toBe("stderr");
  });

  it("tool.input.delta 与 runtime.status(idle) 不渲染", () => {
    expect(
      renderEvent(
        ephemeral("tool.input.delta", { callId: "c", name: "x", delta: "{}" }),
        "interactive",
      ),
    ).toEqual([]);
    expect(renderEvent(ephemeral("runtime.status", { status: "idle" }), "interactive")).toEqual([]);
  });

  it("renderDiff：增删行着色标记存在（NO_COLOR 降级不报错）", () => {
    const out = renderDiff("--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y");
    expect(out).toContain("-x");
    expect(out).toContain("+y");
  });

  it("带行号 diff 完整输出、准确计数，旧头部不臆造行号", () => {
    const diff = "@@ -2,2 +2,3 @@\n same\n-old\n+new\n+extra";
    const rendered = renderDiff(diff);
    expect(rendered).toContain("   2    2  same");
    expect(rendered).toContain("   3      -old");
    expect(rendered).toContain("        3 +new");
    expect(rendered).toContain("        4 +extra");
    const ev = renderEvent(
      durable("tool.completed", {
        callId: "c",
        name: "edit",
        status: "ok",
        modelContent: "已修改 a.ts",
        output: { path: "a.ts", diff },
      }),
      "print",
    );
    expect(ev.every((r) => r.channel === "stderr")).toBe(true);
    expect(ev.map((r) => r.text).join("\n")).toContain("新增 2 行，删除 1 行");
    expect(renderDiff("@@ a.ts @@\n-old\n+new")).toContain("         -old");
    expect(renderDiff("+created")).toContain("         +created");
    expect(renderDiff("@@ -1,1 +1,1 @@\n--- source\n+++ source")).toContain("   1      --- source");
    expect(renderDiff("@@ -1,1 +1,1 @@\n--- source\n+++ source")).toContain("        1 +++ source");
  });

  it("执行方式消息（ADR-0076）：用户敲的不回显，Runtime 写入的插话只打命令名", () => {
    const base = { messageId: "m", content: [{ type: "text" as const, text: "x" }] };
    const workMode = { name: "grill-me", body: "b" };
    expect(renderEvent(durable("message.user", { ...base, workMode }), "interactive")).toEqual([]);
    expect(
      renderEvent(durable("message.user", { ...base, workMode, steer: true }), "interactive"),
    ).toEqual([{ channel: "stdout", text: "/grill-me" }]);
  });

  it("引用回复消息（ADR-0116）：以弱色 > 行显示引用，每段最多两行", () => {
    const quotes = [
      { text: "第一段只有一行", seq: 2 },
      { text: "第二段第一行\n第二段第二行\n第二段第三行", seq: 4 },
    ];
    const interactive = renderEvent(
      durable("message.user", {
        messageId: "m-quote",
        content: [{ type: "text", text: "好的" }],
        quotes,
      }),
      "interactive",
    );
    expect(interactive).toHaveLength(3);
    expect(interactive.every((r) => r.channel === "stdout")).toBe(true);
    expect(interactive.map((r) => r.text.replace(/\x1b\[[0-9;]*m/g, ""))).toEqual([
      "> 第一段只有一行",
      "> 第二段第一行",
      "> 第二段第二行…",
    ]);

    const printMode = renderEvent(
      durable("message.user", {
        messageId: "m-quote",
        content: [{ type: "text", text: "好的" }],
        quotes,
      }),
      "print",
    );
    expect(printMode).toHaveLength(3);
    expect(printMode.every((r) => r.channel === "stderr")).toBe(true);
  });

  it("结构化输出省略时显示真实省略提示", () => {
    const ev = renderEvent(
      durable("tool.completed", {
        callId: "c",
        name: "write",
        status: "ok",
        modelContent: "已创建 a.ts\n[结构化 output 超过大小上限，已省略]",
      }),
      "interactive",
    );
    expect(ev.map((r) => r.text).join("\n")).toContain("结构化 output 超过大小上限，已省略");
  });

  it("schedule 的 detail 按原换行完整打印，不截断", () => {
    const prompt = "检查 logs/ 下最近一天的错误日志。\n按服务汇总前 5 条。";
    const text = renderPermissionPrompt(
      [
        {
          kind: "schedule",
          target: "create:错误日志巡检",
          detail: ["新建定时任务", "名称：错误日志巡检", "指令：", prompt].join("\n"),
        },
      ],
      "按权限规则需要确认",
      ["allow_once", "allow_session", "deny", "deny_stop"],
      40,
    );
    expect(text).toContain("schedule: create:错误日志巡检");
    expect(text).toContain("  新建定时任务");
    expect(text).toContain("  名称：错误日志巡检");
    expect(text).toContain("  检查 logs/ 下最近一天的错误日志。");
    expect(text).toContain("  按服务汇总前 5 条。");
    expect(text).not.toContain("…");
    expect(text).not.toContain("在此项目中始终允许");
  });

  it("权限提示块：列出主体与 a/d 选项", () => {
    const text = renderPermissionPrompt(
      [{ kind: "write", target: "src/a.ts", resolved: "Z:\\w\\src\\a.ts" }],
      "default 预设：需确认",
    );
    expect(text).toContain("write: src/a.ts");
    expect(text).toContain("→ Z:\\w\\src\\a.ts");
    expect(text).toContain("允许一次");
    expect(text).toContain("拒绝");
  });
});

describe("写出器：整行与流式片段的换行（cli.md 第 5 节）", () => {
  const capture = () => {
    const chunks: { channel: Channel; text: string }[] = [];
    const writer = createEventWriter((channel, text) => {
      chunks.push({ channel, text });
    });
    const joined = (channel: Channel) =>
      chunks
        .filter((c) => c.channel === channel)
        .map((c) => c.text)
        .join("");
    return { writer, joined };
  };

  it("交互模式：模型文本后的状态行另起一行，状态行之间各占一行", () => {
    const { writer, joined } = capture();
    const events: RuntimeEvent[] = [
      ephemeral("message.assistant.delta", { messageId: "m", kind: "text", delta: "先看看" }),
      durable("tool.completed", {
        callId: "c",
        name: "shell",
        status: "ok",
        modelContent: "",
        durationMs: 3,
      }),
      ephemeral("message.assistant.delta", { messageId: "m", kind: "text", delta: "好了" }),
      durable("turn.completed", {
        reason: "done",
        steps: 2,
        usage: { inputTokens: 1, outputTokens: 2 },
      }),
    ];
    for (const ev of events) writer.write(renderEvent(ev, "interactive"));
    const lines = joined("stdout").split("\n");
    expect(lines[0]).toBe("先看看");
    expect(lines[1]).toContain("ok");
    expect(lines[2]).toBe("好了");
    expect(lines[3]).toContain("tokens: in 1 / out 2");
    expect(joined("stdout").endsWith("\n")).toBe(true);
  });

  it.each(["interactive", "print"] as const)("%s：断流丢弃提示独立成行", (mode) => {
    const { writer, joined } = capture();
    writer.write(
      renderEvent(
        ephemeral("message.assistant.delta", {
          messageId: "m",
          kind: "text",
          delta: "作废文字",
        }),
        mode,
      ),
    );
    const event = ephemeral("provider.retry", {
      attempt: 1,
      maxAttempts: 3,
      delayMs: 100,
      error: { kind: "network", message: "broken" },
      discarded: { messageId: "m", callIds: [] },
    });
    writer.write(renderEvent(event, mode));
    const line = "! 响应流中断，已丢弃上面的部分输出，100ms 后第 1/2 次重试\n";
    expect(joined(mode === "interactive" ? "stdout" : "stderr")).toBe(
      mode === "interactive" ? `作废文字\n${line}` : line,
    );
  });

  it("非交互模式：stdout 保持纯模型文本，状态行在 stderr 各占一行", () => {
    const { writer, joined } = capture();
    writer.write(
      renderEvent(
        ephemeral("message.assistant.delta", { messageId: "m", kind: "text", delta: "答案" }),
        "print",
      ),
    );
    writer.write(renderEvent(ephemeral("runtime.error", { code: "a", message: "x" }), "print"));
    writer.write(renderEvent(ephemeral("runtime.error", { code: "b", message: "y" }), "print"));
    expect(joined("stdout")).toBe("答案");
    expect(joined("stderr")).toBe("! a: x\n! b: y\n");
  });

  it("shell 进度：片段断在行中间时不重复缩进、不插入多余换行", () => {
    const { writer, joined } = capture();
    const progress = (chunk: string) =>
      renderEvent(
        ephemeral("tool.progress", { callId: "c", stream: "stdout", chunk }),
        "interactive",
      );
    writer.write(progress("line one\nline t"));
    writer.write(progress("wo\n\nlast"));
    writer.line("stdout", "└ ok");
    expect(joined("stdout")).toBe("  line one\n  line two\n\n  last\n└ ok\n");
  });

  it("子代理进度：info 每次调用独立成行，不粘连", () => {
    const { writer, joined } = capture();
    for (const chunk of ["子会话第 1 轮开始", "read → ok"]) {
      writer.write(
        renderEvent(ephemeral("tool.progress", { callId: "c", stream: "info", chunk }), "print"),
      );
    }
    expect(joined("stdout")).toBe("");
    expect(joined("stderr")).toBe("  子会话第 1 轮开始\n  read → ok\n");
  });

  it("line / endLine：已在行首时不补空行", () => {
    const { writer, joined } = capture();
    writer.line("stdout", "a");
    writer.endLine("stdout");
    writer.line("stdout", "b");
    expect(joined("stdout")).toBe("a\nb\n");
  });
});

describe("智能权限审查行", () => {
  for (const [verdict, label] of [
    ["allow", "放行"],
    ["block", "拦截"],
    ["unsure", "交给你确认"],
  ] as const) {
    it(`${label} 理由及审查用量在交互和打印输出单列显示`, () => {
      const event = durable("permission.reviewed", {
        callId: "c",
        backend: "model",
        verdict,
        reason: "用户授权范围\n检查完毕",
        durationMs: 30,
        cached: false,
        usage: { inputTokens: 12, outputTokens: 3 },
      });
      for (const mode of ["interactive", "print"] as const) {
        expect(renderEvent(event, mode)).toEqual([
          {
            channel: mode === "print" ? "stderr" : "stdout",
            text: `审查：${label} — 用户授权范围 检查完毕（审查用量：12 输入 / 3 输出）`,
          },
        ]);
      }
    });
  }
  it("审查器结算不重复输出权限行，用户结算照常输出", () => {
    for (const mode of ["interactive", "print"] as const) {
      expect(
        renderEvent(
          durable("permission.resolved", { callId: "c", action: "allow", source: "reviewer" }),
          mode,
        ),
      ).toEqual([]);
      expect(
        renderEvent(
          durable("permission.resolved", { callId: "c", action: "allow", source: "user" }),
          mode,
        ).map((line) => line.text),
      ).toEqual(["└ 权限：allow（user）"]);
    }
  });
  it("交给你确认的理由和一次性选项进入确认提示", () => {
    const text = renderPermissionPrompt(
      [{ kind: "edit", target: "/outside/a" }],
      "审查：交给你确认 — 未明确授权",
      ["allow_once", "deny", "deny_stop"],
    );
    expect(text).toContain("审查：交给你确认 — 未明确授权");
    expect(text).not.toContain("本会话内允许");
    expect(text).not.toContain("始终允许");
  });
  it("子代理来源时在确认提示中标明档位与任务摘要", () => {
    const withProfile = renderPermissionPrompt(
      [{ kind: "shell", target: "git status" }],
      "命中规则：shell",
      ["allow_once", "allow_session", "deny"],
      80,
      { profile: "explore", taskSummary: "检查仓库状态" },
    );
    expect(withProfile).toContain("子代理 [explore] · 检查仓库状态");

    const withoutProfile = renderPermissionPrompt(
      [{ kind: "edit", target: "/outside/a" }],
      "工作区外编辑",
      ["allow_once", "deny"],
      80,
      { profile: "", taskSummary: "修复配置" },
    );
    expect(withoutProfile).toContain("子代理 · 修复配置");
  });
  it("permission.resolved 的 remember: pattern 渲染为已写入项目授权", () => {
    const lines = renderEvent(
      durable("permission.resolved", {
        callId: "c1",
        action: "allow",
        source: "user",
        remember: "pattern",
      }),
      "interactive",
    );
    expect(lines.map((line) => line.text)).toEqual(["└ 权限：allow（user），已写入项目授权"]);
  });
});
