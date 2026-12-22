/**
 * 全屏交互：帧高、滚动提示、浮层不丢输入、快捷键不插条目、补全键位、状态栏。
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { render as inkRender } from "ink";
import { render } from "ink-testing-library";
import { createElement } from "react";
import stringWidth from "string-width";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createRuntime, FakeProvider, type Runtime, type RuntimeSession } from "@nocturne/core";

import { replaySessionView } from "@nocturne/core/protocol";
import { App } from "../src/app.js";
import { mergeInputHistory, splitTextBlocks } from "../src/app.js";
import { internalSession } from "./internal-session.js";
import { flush } from "./provider-test-utils.js";

const tmpRoots: string[] = [];
beforeEach(() => vi.stubEnv("NOCTURNE_HOME", tmp("nct-tui-home-")));
afterEach(() => {
  vi.unstubAllEnvs();
  for (const r of tmpRoots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = mkdtempSync(path.join(tmpdir(), p));
  tmpRoots.push(d);
  return d;
};
const ENV = { ascii: false, animated: false };

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  await vi.waitFor(() => expect(check()).toBe(true), { timeout: ms, interval: 20 });
}

async function waitForLabel(
  check: () => boolean,
  label: string,
  frameFn: () => string | undefined,
  ms = 1500,
): Promise<void> {
  try {
    await vi.waitFor(() => expect(check()).toBe(true), { timeout: ms, interval: 20 });
  } catch (e) {
    throw new Error(`${label} timed out; frame:\n${frameFn() ?? "<none>"}`, { cause: e });
  }
}

/**
 * 裸 Esc 由 Ink 挂起约 20ms 才派发（pendingInputFlushDelayMilliseconds=20）。
 * 用假计时器精确推进这一步，并可越过 App 在 Esc 之后 80ms 的吞字母窗口
 * （src/keys.ts SWALLOW_MS）；setImmediate/MessageChannel 上的 React 调度不被伪造。
 */
async function escape(stdin: { write(data: string): void }, advance = 25): Promise<void> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    stdin.write("\x1b");
    await vi.advanceTimersByTimeAsync(advance);
  } finally {
    vi.useRealTimers();
  }
  await flush();
}

async function sessionWithEffort(): Promise<{ runtime: Runtime; session: RuntimeSession }> {
  const runtime = await createRuntime({
    cwd: tmp("nct-fs-ws-"),
    sessionsDir: tmp("nct-fs-sd-"),
    providers: [
      new FakeProvider({
        id: "commandcode",
        scripts: [
          [
            { type: "text_delta", text: `${"甲\n".repeat(30)}完毕` },
            { type: "finish", reason: "stop" },
          ],
          // 第二次提交也要有正文：空回复会触发退避重试，拖到接近测试超时
          [
            { type: "text_delta", text: "新的回答" },
            { type: "finish", reason: "stop" },
          ],
        ],
        models: [
          {
            ref: { provider: "commandcode", model: "deepseek/deepseek-v4.1-flash" },
            displayName: "Flash",
            contextWindow: 1_000_000,
            maxOutputTokens: 8192,
            capabilities: {
              toolCalls: true,
              parallelToolCalls: true,
              reasoning: "visible",
              imageInput: false,
              promptCache: false,
              editTool: "edit",
              reasoningEffort: ["low", "high"],
            },
          },
        ],
      }),
    ],
  });
  const session = await runtime.createSession({
    model: "commandcode/deepseek/deepseek-v4.1-flash",
  });
  return { runtime, session };
}

function frameLines(frame: string | undefined): string[] {
  const lines = (frame ?? "").replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  return lines;
}

const occurrences = (frame: string, part: string): number => frame.split(part).length - 1;

describe("全屏界面", () => {
  it("清单固定在输入框上方，翻阅历史后仍可见，清空后消失", async () => {
    const PANEL_HEAD = /📋 任务 {2}10\/20/;
    const { runtime, session } = await sessionWithEffort();
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV }),
    );
    await waitFor(() => (lastFrame() ?? "").includes("idle"));
    // 对话里的快照只列三项；多次更新把对话撑过一屏，才有历史可翻
    for (let round = 1; round <= 3; round++) {
      await internalSession(session).emit("tool.completed", {
        callId: `todo-warm-${round}`,
        name: "todo_write",
        status: "ok",
        modelContent: "updated",
        output: { items: [{ text: `预热${round}`, status: "in_progress" }] },
      });
    }
    await internalSession(session).emit("tool.completed", {
      callId: "todo-1",
      name: "todo_write",
      status: "ok",
      modelContent: "updated",
      output: {
        items: Array.from({ length: 20 }, (_, i) => ({
          text: `第${i + 1}步`,
          status: i === 10 ? "in_progress" : i < 10 ? "completed" : "pending",
        })),
      },
    });
    await waitFor(() => PANEL_HEAD.test(lastFrame() ?? ""));
    expect(lastFrame()).toContain("🟦 第11步");
    expect(lastFrame()).toContain("另有 5 项");
    const panel = (lastFrame() ?? "").split(PANEL_HEAD).at(-1) ?? "";
    expect(panel).toContain("✅ 第10步");
    expect(panel).toContain("🟦 第11步");
    expect(panel).not.toContain("第20步");
    stdin.write("\x1b[5~"); // PageUp
    await waitFor(() => (lastFrame() ?? "").includes("已向上翻阅"));
    expect(lastFrame()).toMatch(PANEL_HEAD);
    await internalSession(session).emit("tool.completed", {
      callId: "todo-2",
      name: "todo_write",
      status: "ok",
      modelContent: "cleared",
      output: { items: [] },
    });
    await waitFor(() => !PANEL_HEAD.test(lastFrame() ?? ""));
    expect(lastFrame()).not.toContain("另有 5 项");
    unmount();
    await session.close();
  }, 15_000);

  it("三项清单固定显示完整文本；窄屏 ASCII 仍可辨状态", async () => {
    const { runtime, session } = await sessionWithEffort();
    const { lastFrame, unmount } = render(
      createElement(App, { session, runtime, env: { ascii: true, animated: false } }),
    );
    await internalSession(session).emit("tool.completed", {
      callId: "todo-small",
      name: "todo_write",
      status: "ok",
      modelContent: "updated",
      output: {
        items: [
          { text: "计算总和", status: "completed" },
          { text: "结果乘二", status: "in_progress" },
          { text: "说明结果", status: "pending" },
        ],
      },
    });
    await waitFor(() => (lastFrame() ?? "").includes("| 任务  1/3"));
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/\+-+\+/);
    expect(frame).toContain("[x] 计算总和");
    expect(frame).toContain("[>] 结果乘二");
    expect(frame).toContain("[ ] 说明结果");
    expect(frame).not.toContain('"items"');
    unmount();
    await session.close();
  });

  it("/preset 与 /effort 无参选择高亮当前值，Enter 生效、Esc 取消", async () => {
    const { runtime, session } = await sessionWithEffort();
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV }),
    );
    await flush();
    stdin.write("/preset");
    await flush();
    stdin.write("\r");
    await waitFor(() => (lastFrame() ?? "").includes("选择权限预设"));
    expect(lastFrame()).toContain("› default");
    await flush();
    stdin.write("\x1b[B");
    await flush();
    expect(lastFrame()).toContain("› auto-edit");
    stdin.write("\r");
    await waitFor(() => session.state().config.permissionPreset === "auto-edit");
    stdin.write("/effort");
    await flush();
    stdin.write("\r");
    await waitFor(() => (lastFrame() ?? "").includes("选择思考档位"));
    expect(lastFrame()).toContain("› off");
    await flush();
    stdin.write("\x1b[B");
    await waitFor(() => (lastFrame() ?? "").includes("› low"));
    stdin.write("\r");
    await waitFor(() => (lastFrame() ?? "").includes("思考:low"));
    stdin.write("/effort");
    await flush();
    stdin.write("\r");
    await waitFor(() => (lastFrame() ?? "").includes("选择思考档位"));
    expect(lastFrame()).toContain("› low");
    stdin.write("\x1b");
    await waitFor(() => !(lastFrame() ?? "").includes("选择思考档位"));
    expect(lastFrame()).toContain("思考:low");
    unmount();
    await session.close();
  }, 20_000);

  it("忙时 Esc 中断，空闲 Esc 保留输入；紧跟字母的 Esc 不误中断", async () => {
    const root = tmp("nct-esc-ws-");
    const runtime = await createRuntime({
      cwd: root,
      sessionsDir: tmp("nct-esc-sd-"),
      providers: [
        new FakeProvider({
          scripts: [
            [
              { type: "wait", ms: 5000 },
              { type: "text_delta", text: "太晚" },
            ],
          ],
        }),
      ],
    });
    const session = await runtime.createSession({ model: "fake/fake-1" });
    const interrupt = vi.spyOn(session, "interrupt");
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV }),
    );
    await flush();
    stdin.write("草稿");
    await escape(stdin, 120);
    expect(lastFrame()).toContain("草稿");
    expect(interrupt).not.toHaveBeenCalled();
    const turn = session.submit({ text: "开始" });
    await waitFor(() => (lastFrame() ?? "").includes("思考中"));
    // conhost 把 Alt 拆成 Esc+字母：字母在 80ms 窗口内到达应被吞掉并取消中断
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      stdin.write("\x1b");
      await vi.advanceTimersByTimeAsync(25); // Ink 派发裸 Esc，armEscapeInterrupt
      stdin.write("m");
      await vi.advanceTimersByTimeAsync(120); // 越过 80ms 中断窗口，期间不得中断
    } finally {
      vi.useRealTimers();
    }
    await flush();
    expect(interrupt).not.toHaveBeenCalled();
    await escape(stdin, 120);
    await waitFor(() => interrupt.mock.calls.length === 1);
    await turn;
    await waitFor(() => (lastFrame() ?? "").includes("idle"));
    unmount();
    await session.close();
  }, 10000);

  it("inline：活动区按内容收缩，不占满屏幕", async () => {
    const { runtime, session } = await sessionWithEffort();
    const { lastFrame, unmount } = render(
      createElement(App, { session, runtime, env: ENV, inline: true }),
    );
    await flush();
    expect(frameLines(lastFrame()).length).toBeLessThan(23);
    unmount();
    await session.close();
  });

  it("矮终端先减候选再压对话，帧高仍是 rows-1", async () => {
    const { runtime, session } = await sessionWithEffort();
    const stdout = new EventEmitter() as NodeJS.WriteStream & { frames: string[] };
    stdout.frames = [];
    stdout.columns = 40;
    stdout.rows = 8;
    stdout.isTTY = false;
    stdout.write = ((chunk: string | Uint8Array) => {
      stdout.frames.push(String(chunk));
      return true;
    }) as NodeJS.WriteStream["write"];
    const stdin = new EventEmitter() as NodeJS.ReadStream;
    stdin.isTTY = true;
    stdin.setRawMode = () => {
      return stdin;
    };
    stdin.setEncoding = () => stdin;
    stdin.resume = () => stdin;
    stdin.pause = () => stdin;
    stdin.ref = () => stdin;
    stdin.unref = () => stdin;
    stdin.read = () => null;
    const stderr = new EventEmitter() as NodeJS.WriteStream;
    stderr.write = (() => true) as NodeJS.WriteStream["write"];
    const app = inkRender(createElement(App, { session, runtime, env: ENV }), {
      stdout,
      stdin,
      stderr,
      exitOnCtrlC: false,
      patchConsole: false,
      debug: true,
    });
    await flush();
    const frame = stdout.frames.at(-1) ?? "";
    const lines = frameLines(frame);
    expect(lines.length).toBeLessThanOrEqual(7);
    expect(lines.length).toBe(7);
    app.unmount();
    await session.close();
  });

  it("inline：空行完成块进入回滚区，长未完结块只留活动区末尾", async () => {
    const { runtime, session } = await sessionWithEffort();
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV, inline: true }),
    );
    expect(splitTextBlocks("甲\n\n乙", false)).toEqual({ blocks: ["甲\n\n"], tail: "乙" });
    await flush();
    const raw = internalSession(session);
    await raw.emit("turn.started", { turnIndex: 1 }, { turnId: "turn" });
    raw.emitEphemeral(
      "message.assistant.delta",
      {
        messageId: "m",
        kind: "text",
        delta: "完成块\n\n",
      },
      { turnId: "turn" },
    );
    await waitFor(() => (lastFrame() ?? "").includes("完成块"));
    const tail = `长尾首行\n${"未完结行\n".repeat(40)}长尾末行`;
    raw.emitEphemeral(
      "message.assistant.delta",
      {
        messageId: "m",
        kind: "text",
        delta: tail,
      },
      { turnId: "turn" },
    );
    await waitFor(() => (lastFrame() ?? "").includes("长尾末行"));
    expect(lastFrame()).toContain("完成块");
    expect(lastFrame()).not.toContain("长尾首行");
    expect(session.durableEvents().some((e) => e.type === "message.assistant")).toBe(false);
    await raw.emit(
      "message.assistant",
      {
        messageId: "m",
        model: { provider: "fake", model: "fake-model" },
        content: [{ type: "text", text: `完成块\n\n${tail}\n\n完毕` }],
        toolCalls: [],
        finishReason: "stop",
      },
      { turnId: "turn" },
    );
    await raw.emit(
      "turn.completed",
      {
        reason: "done",
        steps: 1,
        usage: { inputTokens: 0, outputTokens: 0 },
      },
      { turnId: "turn" },
    );
    await waitFor(() => (lastFrame() ?? "").includes("完毕"));
    expect(occurrences(lastFrame() ?? "", "完成块")).toBe(1);
    stdin.write("\x1b[5~");
    await flush();
    expect(lastFrame()).not.toContain("已向上翻阅");
    unmount();
    await session.close();
  });

  it.each([false])(
    "inline=%s：断流撤回完整 Markdown 块和工具增量，落盘后只保留新回复",
    async (inline) => {
      const { runtime, session } = await sessionWithEffort();
      const { lastFrame, unmount } = render(
        createElement(App, { session, runtime, env: ENV, inline }),
      );
      await flush();
      const raw = internalSession(session);
      await raw.emit("turn.started", { turnIndex: 1 }, { turnId: "turn" });
      raw.emitEphemeral(
        "message.assistant.delta",
        {
          messageId: "m",
          kind: "text",
          delta: "作废完整段落\n\n作废尾段",
        },
        { turnId: "turn" },
      );
      raw.emitEphemeral(
        "tool.input.delta",
        {
          callId: "c",
          name: "old_tool",
          delta: '{"path":"old',
        },
        { turnId: "turn" },
      );
      await waitFor(() => (lastFrame() ?? "").includes("作废完整段落"));
      raw.emitEphemeral(
        "provider.retry",
        {
          attempt: 1,
          maxAttempts: 3,
          delayMs: 1,
          error: { kind: "network", message: "broken" },
          discarded: { messageId: "m", callIds: ["c"] },
        },
        { turnId: "turn" },
      );
      await waitFor(() => (lastFrame() ?? "").includes("响应流中断，已丢弃部分输出"));
      expect(lastFrame()).not.toContain("作废完整段落");
      expect(lastFrame()).not.toContain("作废尾段");
      expect(lastFrame()).not.toContain("old_tool");
      raw.emitEphemeral(
        "message.assistant.delta",
        {
          messageId: "m",
          kind: "text",
          delta: "正确完整段落\n\n正确尾段",
        },
        { turnId: "turn" },
      );
      await raw.emit(
        "message.assistant",
        {
          messageId: "m",
          model: { provider: "fake", model: "fake-model" },
          content: [{ type: "text", text: "正确完整段落\n\n正确尾段" }],
          toolCalls: [],
          finishReason: "stop",
        },
        { turnId: "turn" },
      );
      await raw.emit(
        "turn.completed",
        {
          reason: "done",
          steps: 1,
          usage: { inputTokens: 0, outputTokens: 0 },
        },
        { turnId: "turn" },
      );
      await waitFor(() => (lastFrame() ?? "").includes("正确尾段"));
      const frame = lastFrame() ?? "";
      expect(frame).not.toContain("作废");
      expect(occurrences(frame, "正确完整段落")).toBe(1);
      expect(occurrences(frame, "正确尾段")).toBe(1);
      unmount();
      await session.close();
    },
  );

  it.each([true, false])("inline：断流前已写入块=%s，重试块不冲突且不重复", async (written) => {
    const { runtime, session } = await sessionWithEffort();
    const { lastFrame, unmount } = render(
      createElement(App, { session, runtime, env: ENV, inline: true }),
    );
    await flush();
    const raw = internalSession(session);
    await raw.emit("turn.started", { turnIndex: 1 }, { turnId: "turn" });
    raw.emitEphemeral(
      "message.assistant.delta",
      {
        messageId: "m",
        kind: "text",
        delta: `${written ? "作废块\n\n" : ""}旧尾部`,
      },
      { turnId: "turn" },
    );
    await waitFor(() => (lastFrame() ?? "").includes("旧尾部"));
    raw.emitEphemeral(
      "provider.retry",
      {
        attempt: 1,
        maxAttempts: 3,
        delayMs: 1,
        error: { kind: "network", message: "broken" },
        discarded: { messageId: "m", callIds: [] },
      },
      { turnId: "turn" },
    );
    await waitFor(() => (lastFrame() ?? "").includes("响应流中断，已丢弃部分输出"));
    const hint = "! 响应流中断，以上部分输出已作废，正在重试（1/2）";
    expect(lastFrame()).not.toContain("旧尾部");
    if (written) {
      expect(lastFrame()).toContain("作废块");
      expect(lastFrame()).toContain(hint);
    } else {
      expect(lastFrame()).not.toContain("以上部分输出已作废");
    }
    // 同一 messageId、同样从偏移 0 写完整块；旧键不能吞掉新尝试。
    const reply = "新回复完整块\n\n新回复尾部";
    raw.emitEphemeral(
      "message.assistant.delta",
      {
        messageId: "m",
        kind: "text",
        delta: reply,
      },
      { turnId: "turn" },
    );
    await waitFor(() => (lastFrame() ?? "").includes("新回复完整块"));
    await raw.emit(
      "message.assistant",
      {
        messageId: "m",
        model: { provider: "fake", model: "fake-model" },
        content: [{ type: "text", text: reply }],
        toolCalls: [],
        finishReason: "stop",
      },
      { turnId: "turn" },
    );
    await raw.emit(
      "turn.completed",
      {
        reason: "done",
        steps: 1,
        usage: { inputTokens: 0, outputTokens: 0 },
      },
      { turnId: "turn" },
    );
    await waitFor(() => !(lastFrame() ?? "").includes("已丢弃部分输出"));
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("旧尾部");
    expect(occurrences(frame, "新回复完整块")).toBe(1);
    expect(occurrences(frame, "新回复尾部")).toBe(1);
    if (written) {
      expect(occurrences(frame, "作废块")).toBe(1);
      expect(occurrences(frame, hint)).toBe(1);
      expect(frame.indexOf("作废块")).toBeLessThan(frame.indexOf(hint));
      expect(frame.indexOf(hint)).toBeLessThan(frame.indexOf("新回复完整块"));
    } else {
      expect(frame).not.toContain("作废");
    }
    unmount();
    await session.close();
  });

  it("全屏：PgUp 翻阅出提示，Ctrl+End 回到底部提示消失", async () => {
    const { runtime, session } = await sessionWithEffort();
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV }),
    );
    await flush();
    await session.submit({ text: "长回答" });
    await waitFor(() => (lastFrame() ?? "").includes("完毕"));
    stdin.write("\x1b[5~");
    await waitFor(() => (lastFrame() ?? "").includes("已向上翻阅"));
    // 翻上去了：底部不再是最后内容
    expect(lastFrame()).not.toContain("完毕");
    stdin.write("\x1b[1;5F"); // Ctrl+End
    await waitFor(() => (lastFrame() ?? "").includes("完毕"));
    expect(lastFrame()).not.toContain("已向上翻阅");
    unmount();
    await session.close();
  });

  it("流式松散列表完整进回滚区：每段恰好一次", async () => {
    // 第一片在松散列表 item 的空行处停下——旧实现会把 item 头提前写进回滚区，
    // 之后整个列表被识别为一个 token，按序号去重时续写部分永久丢失
    const loose = "说明：\n\n1. **第一步**\n\n   细节一\n\n2. **第二步**\n\n   细节二\n\n结束。";
    const cut = loose.indexOf("细节一");
    const runtime = await createRuntime({
      cwd: tmp("nct-tui-ws-"),
      sessionsDir: tmp("nct-tui-sd-"),
      providers: [
        new FakeProvider({
          scripts: [
            [
              { type: "text_delta", text: loose.slice(0, cut) },
              { type: "wait", ms: 250 },
              { type: "text_delta", text: loose.slice(cut) },
              { type: "finish", reason: "stop" },
            ],
          ],
        }),
      ],
    });
    const session = await runtime.createSession({ model: "fake/fake-1" });
    const { lastFrame, unmount } = render(createElement(App, { session, runtime, env: ENV }));
    await flush();
    await session.submit({ text: "问" });
    await waitFor(() => (lastFrame() ?? "").includes("结束。"));
    const frame = lastFrame() ?? "";
    for (const part of ["说明：", "第一步", "细节一", "第二步", "细节二", "结束。"]) {
      expect(occurrences(frame, part)).toBe(1);
    }
    unmount();
    await session.close();
  }, 15000);

  it("inline：流式松散列表完整进回滚区；中断后 /new，新会话回复照常渲染", async () => {
    const loose = "说明：\n\n1. **第一步**\n\n   细节一\n\n2. **第二步**\n\n   细节二\n\n结束。";
    const first = loose.slice(0, loose.indexOf("细节一")); // 到列表第一块的空行处
    const runtime = await createRuntime({
      cwd: tmp("nct-tui-ws-"),
      sessionsDir: tmp("nct-tui-sd-"),
      providers: [
        new FakeProvider({
          scripts: [
            // 第一片到达后挂起，模拟流式中途被中断
            [
              { type: "text_delta", text: first },
              { type: "wait", ms: 30000 },
              { type: "text_delta", text: loose.slice(first.length) },
              { type: "finish", reason: "stop" },
            ],
            [
              { type: "text_delta", text: "二轮回答\n\n- 甲\n- 乙\n\n完毕二" },
              { type: "finish", reason: "stop" },
            ],
          ],
        }),
      ],
    });
    const s1 = await runtime.createSession({ model: "fake/fake-1" });
    const created: RuntimeSession[] = [];
    const newSession = vi.fn(async () => {
      const next = await runtime.createSession({ model: "fake/fake-1" });
      created.push(next);
      return { kind: "ok" as const, session: next };
    });
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session: s1, runtime, env: ENV, newSession, inline: true }),
    );
    await flush();
    const turn = s1.submit({ text: "问" });
    await waitFor(() => (lastFrame() ?? "").includes("第一步"));
    // 流式中途 Ctrl+C 中断：部分内容落盘后只写一次，未发出的部分不补写
    stdin.write("\x03");
    await turn;
    await waitFor(() => (lastFrame() ?? "").includes("（中断）"));
    const mid = lastFrame() ?? "";
    expect(occurrences(mid, "说明：")).toBe(1);
    expect(occurrences(mid, "第一步")).toBe(1);
    expect(mid).not.toContain("细节一");
    // 切换会话：新会话的消息按自身位置记账，不受旧会话影响
    stdin.write("/new");
    stdin.write("\r");
    await waitFor(() => created.length === 1);
    await created[0]?.submit({ text: "再问" });
    await waitFor(() => (lastFrame() ?? "").includes("完毕二"));
    const frame = lastFrame() ?? "";
    for (const part of ["说明：", "第一步", "二轮回答", "完毕二"]) {
      expect(occurrences(frame, part)).toBe(1);
    }
    expect(frame).toContain("新会话");
    unmount();
    await s1.close();
    for (const s of created) await s.close();
  }, 15000);

  it("打开模型页再关闭，输入框文字还在", async () => {
    const { runtime, session } = await sessionWithEffort();
    const provider = {
      config: {
        describeProviders: () => Promise.resolve([]),
        setDefaultModel: () => Promise.resolve(),
        removeSetupProvider: () => Promise.resolve(),
        refreshUpstreamLimits: () => Promise.resolve(),
        credentials: { backend: () => "none" as const },
        base: { providers: [] },
      } as never,
      reloadConfig: () => Promise.resolve({} as never),
      updateProviders: () => undefined,
    };
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV, provider }),
    );
    await flush();
    stdin.write("草稿");
    await flush();
    expect(lastFrame()).toContain("草稿");
    for (const _ of "草稿") stdin.write("\x7f");
    await flush();
    stdin.write("/model");
    stdin.write("\r");
    await waitFor(() => (lastFrame() ?? "").includes("全部模型"));
    await escape(stdin, 25); // 第一下：关闭模型页
    await escape(stdin, 120); // 第二下：空闲且输入非空，只保留输入，不打开轮次列表
    await waitFor(() => !(lastFrame() ?? "").includes("全部模型"));
    expect(lastFrame()).toContain("/model");
    expect(lastFrame()).not.toContain("轮次列表");
    unmount();
    await session.close();
  });

  it("Shift+Tab 与 Alt+M 不插入对话条目，状态栏更新", async () => {
    const { runtime, session } = await sessionWithEffort();
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV }),
    );
    await waitFor(() => (lastFrame() ?? "").includes("idle"));
    stdin.write("\x1b[Z");
    await waitFor(() => {
      const frame = lastFrame() ?? "";
      return frame.includes("思考:low") && !frame.includes("思考档位已切换");
    });
    expect(lastFrame()).toContain("思考:low");
    expect(lastFrame()).not.toContain("思考档位已切换");
    let previousPreset = "default";
    for (const preset of ["auto-edit", "guarded", "smart", "bypass", "read-only", "default"]) {
      stdin.write("\x1bm");
      await waitFor(() => {
        const frame = lastFrame() ?? "";
        return (
          frame.includes(preset) &&
          !frame.includes(previousPreset) &&
          !frame.includes("权限预设已切换")
        );
      });
      expect(lastFrame()).toContain(preset);
      expect(lastFrame()).not.toContain("权限预设已切换");
      expect(lastFrame()).not.toContain("full-access");
      previousPreset = preset;
    }
    unmount();
    await session.close();
  });

  it("忙时 Alt+M 与 /preset 可切换权限预设，普通输入给忙时提示（ADR-0036 修订）", async () => {
    const runtime = await createRuntime({
      cwd: tmp("nct-preset-ws-"),
      sessionsDir: tmp("nct-preset-sd-"),
      providers: [
        new FakeProvider({
          scripts: [
            [
              { type: "wait", ms: 30_000 },
              { type: "text_delta", text: "迟到" },
            ],
          ],
        }),
      ],
    });
    const session = await runtime.createSession({ model: "fake/fake-1" });
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV }),
    );
    await flush();
    const turn = session.submit({ text: "开始" });
    await waitFor(() => (lastFrame() ?? "").includes("思考中"));
    // 快捷键循环
    stdin.write("\x1bm");
    await waitFor(() => session.state().config.permissionPreset === "auto-edit");
    expect(lastFrame()).toContain("auto-edit");
    // 忙时 /preset 带参直接切换（文字与回车分开发，避免补全列表抢走 Enter）
    stdin.write("/preset smart");
    await flush();
    stdin.write("\r");
    await waitFor(() => session.state().config.permissionPreset === "smart");
    // ADR-0070：忙时普通输入回车 = 插话入列（不再只是忙时提示）
    stdin.write("第二条");
    await flush();
    stdin.write("\r");
    await waitFor(() => (lastFrame() ?? "").includes("插话"));
    await waitFor(() => session.pendingInputs().items.length === 1);
    expect(session.pendingInputs().items[0]).toMatchObject({ mode: "steer", text: "第二条" });
    // 中断后剩余的待发输入全部转排队并暂停
    stdin.write("\x1b");
    await turn;
    await waitFor(() => (lastFrame() ?? "").includes("已暂停"));
    expect(session.pendingInputs().paused).toBe(true);
    unmount();
    await session.close();
  }, 10000);

  it("状态栏是百分比 / 大写长度，模型段只显示模型 ID", async () => {
    const { runtime, session } = await sessionWithEffort();
    const { lastFrame, unmount } = render(createElement(App, { session, runtime, env: ENV }));
    await flush();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("deepseek/deepseek-v4.1-flash");
    expect(frame).not.toContain("commandcode/");
    expect(frame).toMatch(/\d+\.\d% \/ 1M|\d+% \/ 1M/);
    unmount();
    await session.close();
  });

  it("输入 /p 显示候选，Tab 补全，Esc 保留文字", async () => {
    const { runtime, session } = await sessionWithEffort();
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV }),
    );
    await flush();
    stdin.write("/p");
    await flush();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("/provider");
    expect(frame).toContain("/preset");
    expect(frame.indexOf("/preset")).toBeLessThan(frame.indexOf("/provider"));
    stdin.write("\t");
    await flush();
    expect(lastFrame()).toContain("/preset");
    await escape(stdin, 120);
    await waitFor(() => !(lastFrame() ?? "").includes("/provider"));
    expect(lastFrame()).toContain("/preset");
    unmount();
    await session.close();
  });

  it("Tab 补全后退格再插入发生在末尾", async () => {
    const { runtime, session } = await sessionWithEffort();
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV }),
    );
    await flush();
    stdin.write("/pre");
    await flush();
    stdin.write("\t");
    await flush();
    await escape(stdin, 120);
    stdin.write("\x7f");
    stdin.write("X");
    await waitFor(() => (lastFrame() ?? "").includes("› /preseX"));
    expect(lastFrame()).not.toContain("/prXset");
    unmount();
    await session.close();
  });

  it("多行粘贴收成占位、不提交；退格整块删除；提交时发原文", async () => {
    const { runtime, session } = await sessionWithEffort();
    const submit = vi.spyOn(session, "submit");
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV }),
    );
    await waitFor(() => (lastFrame() ?? "").includes("idle"));
    stdin.write("看：");
    stdin.write("\x1b[200~第一行\r\r* 第二行\x1b[201~");
    // 慢机器上帧刷新晚于固定等待：等到占位真正出现再断言
    await waitFor(() => (lastFrame() ?? "").includes("› 看：[Paste #1, +2 lines]"));
    expect(lastFrame()).toContain("› 看：[Paste #1, +2 lines]");
    expect(lastFrame()).toContain("idle");
    stdin.write("\x7f");
    await waitFor(() => {
      const frame = lastFrame() ?? "";
      return frame.includes("› 看：") && !frame.includes("[Paste");
    });
    expect(lastFrame()).toContain("› 看：");
    expect(lastFrame()).not.toContain("[Paste");
    stdin.write("\x1b[200~甲\r乙\x1b[201~");
    await waitFor(() => (lastFrame() ?? "").includes("› 看：[Paste #2, +1 lines]"));
    expect(lastFrame()).toContain("› 看：[Paste #2, +1 lines]");
    stdin.write("\r");
    await waitFor(() => (lastFrame() ?? "").includes("完毕"));
    // 发给模型的是原文，不是占位
    expect(submit.mock.calls[0]?.[0]).toEqual({ text: "看：甲\n乙" });
    unmount();
    await session.close();
  });

  it("历史回填后退格再插入发生在末尾", async () => {
    const { runtime, session } = await sessionWithEffort();
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV }),
    );
    await flush();
    stdin.write("你好abc");
    stdin.write("\r");
    // 事件视图回到 idle 后，提交 Promise 仍可能尚未结算；等待输入框解除禁用。
    await waitFor(() => {
      const frame = lastFrame() ?? "";
      return frame.includes("完毕") && frame.includes("idle") && !frame.includes("会话忙");
    });
    stdin.write("\x1b[A");
    // 等回填真正显示出来再编辑：慢机器上固定等待不够，退格会落在回填之前
    await waitFor(() => (lastFrame() ?? "").includes("› 你好abc"));
    stdin.write("\x7f");
    stdin.write("X");
    await waitFor(() => (lastFrame() ?? "").includes("› 你好abX"));
    expect(lastFrame()).not.toContain("› 你好Xbc");
    unmount();
    await session.close();
  });

  it("历史读取晚于首次提交时，刚提交的条目仍可回填", async () => {
    const { runtime, session } = await sessionWithEffort();
    await session.recordInputHistory("旧的一条");
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = session.readInputHistory.bind(session);
    // 读到磁盘内容后先挂起，等首次提交完成再返回（模拟慢磁盘）
    vi.spyOn(session, "readInputHistory").mockImplementation(async () => {
      const rows = await read();
      await gate;
      return rows;
    });
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV }),
    );
    await flush();
    stdin.write("你好abc");
    stdin.write("\r");
    await waitFor(() => {
      const frame = lastFrame() ?? "";
      return frame.includes("完毕") && frame.includes("idle") && !frame.includes("会话忙");
    });
    release();
    await flush();
    stdin.write("\x1b[A");
    await waitFor(() => (lastFrame() ?? "").includes("› 你好abc"));
    stdin.write("\x1b[A");
    await waitFor(() => (lastFrame() ?? "").includes("› 旧的一条"));
    unmount();
    await session.close();
  });

  it("合并输入历史：去掉已落盘的重叠部分", () => {
    expect(mergeInputHistory(["a", "b"], [])).toEqual(["a", "b"]);
    expect(mergeInputHistory(["a"], ["b", "c"])).toEqual(["a", "b", "c"]);
    expect(mergeInputHistory(["a", "b"], ["b", "c"])).toEqual(["a", "b", "c"]);
    expect(mergeInputHistory(["b", "c"], ["b", "c"])).toEqual(["b", "c"]);
  });

  it("跨次保存的多行原文回填为粘贴占位", async () => {
    const { runtime, session } = await sessionWithEffort();
    await session.recordInputHistory("甲\n乙");
    const historyLoad = vi.spyOn(session, "readInputHistory");
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV }),
    );
    await waitFor(() => historyLoad.mock.results.length > 0);
    await historyLoad.mock.results[0]?.value;
    await flush();
    stdin.write("\x1b[A");
    await waitFor(() => (lastFrame() ?? "").includes("[Paste #1, +1 lines]"));
    unmount();
    await session.close();
  });

  it("历史不预占粘贴编号，新会话重新从 1 编号", async () => {
    const { runtime, session } = await sessionWithEffort();
    await session.recordInputHistory("旧一\n旧二");
    await session.recordInputHistory("旧三\n旧四");
    const historyLoad = vi.spyOn(session, "readInputHistory");
    const created: RuntimeSession[] = [];
    const newSession = async () => {
      const next = await runtime.createSession({
        model: "commandcode/deepseek/deepseek-v4.1-flash",
      });
      created.push(next);
      return { kind: "ok" as const, session: next };
    };
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV, newSession }),
    );
    await waitFor(() => historyLoad.mock.results.length > 0);
    await historyLoad.mock.results[0]?.value;
    stdin.write("\x1b[200~当前\r粘贴\x1b[201~");
    await waitFor(() => (lastFrame() ?? "").includes("› [Paste #1, +1 lines]"));
    stdin.write("\x15");
    await waitFor(() => !(lastFrame() ?? "").includes("› [Paste"));
    stdin.write("\x1b[200~另一\r段\x1b[201~");
    await waitFor(() => (lastFrame() ?? "").includes("› [Paste #2, +1 lines]"));
    stdin.write("\x15");
    await waitFor(() => !(lastFrame() ?? "").includes("› [Paste"));
    stdin.write("/new");
    stdin.write("\r");
    await waitFor(() => created.length === 1 && (lastFrame() ?? "").includes("›\nidle"));
    stdin.write("\x1b[200~新会话\r粘贴\x1b[201~");
    await waitFor(() => (lastFrame() ?? "").includes("› [Paste #1, +1 lines]"));
    unmount();
    await session.close();
    for (const next of created) await next.close();
  }, 15000);

  it("/effort 空格后列出档位和 off", async () => {
    const { runtime, session } = await sessionWithEffort();
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV }),
    );
    await flush();
    stdin.write("/effort ");
    await flush();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("off");
    expect(frame).toContain("low");
    expect(frame).toContain("high");
    unmount();
    await session.close();
  });
});

describe("输入历史搜索（Ctrl+R）", () => {
  const ANSI_CSI = /\x1b\[[0-9;]*[a-zA-Z]/g;
  const inkChalkPromise = (async (): Promise<{ level: 0 | 1 | 2 | 3 }> => {
    const req = createRequire(import.meta.resolve("ink"));
    const mod = (await import(pathToFileURL(req.resolve("chalk")).href)) as {
      default: { level: 0 | 1 | 2 | 3 };
    };
    return mod.default;
  })();

  async function setupWithHistory(items: string[]) {
    const { runtime, session } = await sessionWithEffort();
    for (const item of items) await session.recordInputHistory(item);
    const historyLoad = vi.spyOn(session, "readInputHistory");
    return { runtime, session, historyLoad };
  }

  it("Ctrl+R 打开历史列表、输入过滤、↑/↓ 与再按 Ctrl+R 移动、Enter/Tab 回填不发送、Esc 保留文字", async () => {
    const chalk = await inkChalkPromise;
    const savedLevel = chalk.level;
    chalk.level = 3;
    const { runtime, session, historyLoad } = await setupWithHistory([
      "旧一条命令",
      "检查 worktree 状态",
      "第一行\n第二行 worktree",
      "检查 worktree 状态",
    ]);
    const submit = vi.spyOn(session, "submit");
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: { ascii: false, animated: true } }),
    );
    try {
      await waitFor(() => historyLoad.mock.results.length > 0);
      await historyLoad.mock.results[0]?.value;
      await flush();

      // 1. Ctrl+R 打开历史列表，最新在前且去重，第一行选中
      stdin.write("\x12");
      await waitFor(() => (lastFrame() ?? "").includes("历史"));
      let frame = lastFrame() ?? "";
      expect(frame).toContain("历史");
      expect(frame).toContain("检查 worktree 状态");
      expect(frame).toContain("第一行 第二行 worktree");
      expect(frame).toContain("旧一条命令");
      expect(frame).not.toContain("快捷键");

      // 2. 继续输入过滤并回到第一行，命中的部分反色高亮
      stdin.write("WORKTREE");
      await waitFor(() => !(lastFrame() ?? "").includes("旧一条命令"));
      frame = lastFrame() ?? "";
      expect(frame).toContain("检查 ");
      expect(frame).toContain("\x1b[7mworktree\x1b[27m");
      expect(frame).toContain("第一行 第二行 ");

      // 3. 再按 Ctrl+R 移到下一条（更旧），↑/↓ 在列表移动；Enter 回填（走粘贴占位路径）且不发送
      stdin.write("\x12");
      await flush();
      stdin.write("\x1b[B");
      await flush();
      stdin.write("\x1b[A");
      await flush();
      stdin.write("\r");
      await waitFor(() => !(lastFrame() ?? "").includes("历史"));
      expect(lastFrame()).toContain("[Paste #1, +1 lines]");
      expect(submit).not.toHaveBeenCalled();

      // 4. Esc 关闭并保留当前输入
      stdin.write("\x15");
      await flush();
      stdin.write("worktree");
      await flush();
      stdin.write("\x12");
      await waitFor(() => (lastFrame() ?? "").includes("历史"));
      await escape(stdin);
      await waitFor(() => !(lastFrame() ?? "").includes("历史"));
      expect((lastFrame() ?? "").replace(ANSI_CSI, "")).toContain("› worktree");

      // 5. 空匹配提示与 Tab 回填不发送
      stdin.write("不存在的词");
      await flush();
      stdin.write("\x12");
      await waitForLabel(() => (lastFrame() ?? "").includes("没有匹配的历史"), "empty", lastFrame);
      stdin.write("\r");
      await flush();
      expect(submit).not.toHaveBeenCalled();
      expect(lastFrame()).toContain("没有匹配的历史");

      stdin.write("\x15");
      await flush();
      stdin.write("旧");
      await flush();
      stdin.write("\x12");
      await waitForLabel(
        () => (lastFrame() ?? "").replace(ANSI_CSI, "").includes("旧一条命令"),
        "old-match",
        lastFrame,
      );
      stdin.write("\t");
      await waitForLabel(() => !(lastFrame() ?? "").includes("历史"), "tab-close", lastFrame);
      expect((lastFrame() ?? "").replace(ANSI_CSI, "")).toContain("› 旧一条命令");
      expect(submit).not.toHaveBeenCalled();
    } finally {
      chalk.level = savedLevel;
      unmount();
      await session.close();
    }
  }, 15_000);

  it("斜杠补全打开时按 Ctrl+R 切换为历史列表，Esc 不回跳补全", async () => {
    const { runtime, session, historyLoad } = await setupWithHistory([
      "/compact 历史消息",
      "普通消息",
    ]);
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV }),
    );
    try {
      await waitFor(() => historyLoad.mock.results.length > 0);
      await historyLoad.mock.results[0]?.value;
      await flush();

      stdin.write("/co");
      await waitFor(() => (lastFrame() ?? "").includes("命令"));
      stdin.write("\x12");
      await waitFor(() => (lastFrame() ?? "").includes("历史"));
      expect(lastFrame()).not.toContain("命令");
      expect(lastFrame()).toContain("/compact 历史消息");

      await escape(stdin);
      await waitFor(() => !(lastFrame() ?? "").includes("历史"));
      expect(lastFrame()).not.toContain("命令");
      expect(lastFrame()).toContain("› /co");
    } finally {
      unmount();
      await session.close();
    }
  });

  it("40 列窄终端与 ASCII 降级下不折出宽度", async () => {
    const { runtime, session, historyLoad } = await setupWithHistory([
      "这是一条非常长的输入历史记录，用来验证在四十列窄终端里会被截断成单行并保留省略号",
    ]);
    const screen = render(
      createElement(App, { session, runtime, env: { ascii: true, animated: false } }),
    );
    try {
      Object.defineProperty(screen.stdout, "columns", { configurable: true, value: 40 });
      Object.defineProperty(screen.stdout, "rows", { configurable: true, value: 16 });
      screen.stdout.emit("resize");
      await waitFor(() => historyLoad.mock.results.length > 0);
      await historyLoad.mock.results[0]?.value;
      await flush();

      screen.stdin.write("\x12");
      await waitFor(() => (screen.lastFrame() ?? "").includes("历史"));
      const rawFrame = screen.lastFrame() ?? "";
      expect(rawFrame).toContain("...");
      expect(rawFrame).not.toContain("\x1b[7m");
      for (const line of frameLines(rawFrame)) {
        const plain = line.replace(ANSI_CSI, "");
        expect(stringWidth(plain)).toBeLessThanOrEqual(40);
      }
    } finally {
      screen.unmount();
      await session.close();
    }
  });

  it("--inline 模式下 Ctrl+R 可用并可回填", async () => {
    const { runtime, session, historyLoad } = await setupWithHistory(["inline 模式命令"]);
    const submit = vi.spyOn(session, "submit");
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV, inline: true }),
    );
    try {
      await waitFor(() => historyLoad.mock.results.length > 0);
      await historyLoad.mock.results[0]?.value;
      await flush();

      stdin.write("\x12");
      await waitForLabel(
        () => (lastFrame() ?? "").includes("inline 模式命令"),
        "inline-open",
        lastFrame,
      );
      expect(lastFrame()).toContain("历史");
      stdin.write("\r");
      await waitForLabel(() => !(lastFrame() ?? "").includes("历史"), "inline-close", lastFrame);
      expect(lastFrame()).toContain("› inline 模式命令");
      expect(submit).not.toHaveBeenCalled();
    } finally {
      unmount();
      await session.close();
    }
  });

  it("Google 提问离开 TUI 不自动回复", async () => {
    const { runtime, session, historyLoad } = await setupWithHistory([]);
    const answer = vi.spyOn(session, "respondQuestion").mockResolvedValue(undefined);
    const app = render(createElement(App, { session, runtime, env: ENV }));
    try {
      await waitFor(() => historyLoad.mock.results.length > 0);
      await flush();
      const raw = internalSession(session);
      await raw.emit("turn.started", { turnIndex: 1 }, { turnId: "t1" });
      raw.emitEphemeral(
        "question.requested",
        {
          requestId: "q",
          callId: "c",
          questions: [
            {
              externalMarkdown: true,
              header: "Gmail",
              question: "确定发送邮件吗？",
              options: [{ label: "确定" }, { label: "取消" }],
            },
          ],
        },
        { turnId: "t1" },
      );
      await waitForLabel(
        () => app.lastFrame()?.includes("确定发送邮件吗") === true,
        "google",
        app.lastFrame,
      );
      app.unmount();
      await flush();
      expect(answer).not.toHaveBeenCalled();
    } finally {
      answer.mockRestore();
      await session.close();
    }
  });
  it("Google 写确认显示动作与预览，不显示规则目标", async () => {
    const { runtime, session } = await setupWithHistory([]);
    const { lastFrame, unmount } = render(createElement(App, { session, runtime, env: ENV }));
    try {
      const raw = internalSession(session);
      await flush();
      await raw.emit("turn.started", { turnIndex: 1 }, { turnId: "t1" });
      await raw.emit(
        "permission.requested",
        {
          requestId: "perm",
          callId: "c",
          subjects: [
            {
              kind: "mcp",
              target: "google_gmail/send_message",
              builtinAccess: "write",
              builtinAction: "Gmail · 发送邮件",
              detail: "附件：计划.pdf",
            },
          ],
          reason: "允许一次",
          options: ["allow_once", "deny"],
        },
        { turnId: "t1" },
      );
      await waitForLabel(() => (lastFrame() ?? "").includes("附件：计划.pdf"), "mail", lastFrame);
      const permission = replaySessionView(session.durableEvents()).pendingPermission;
      expect(permission?.subjects[0]).toMatchObject({
        builtinAction: "Gmail · 发送邮件",
        target: "google_gmail/send_message",
      });
      // conhost 框内按 boxSafe 约定使用单列圆点，协议里的标题保持原文。
      expect(lastFrame()).toContain("Gmail • 发送邮件");
      expect(lastFrame()).not.toContain("google_gmail/send_message");
    } finally {
      unmount();
      await runtime.close();
    }
  });
  it("权限确认框或提问面板打开时不响应 Ctrl+R", async () => {
    const { runtime, session, historyLoad } = await setupWithHistory(["不应显示的历史"]);
    const { lastFrame, stdin, unmount } = render(
      createElement(App, { session, runtime, env: ENV }),
    );
    try {
      await waitFor(() => historyLoad.mock.results.length > 0);
      await historyLoad.mock.results[0]?.value;
      await flush();

      const raw = internalSession(session);
      await raw.emit("turn.started", { turnIndex: 1 }, { turnId: "t1" });
      await raw.emit(
        "permission.requested",
        {
          requestId: "perm-1",
          callId: "call-1",
          subjects: [{ kind: "shell", target: "echo hi" }],
          reason: "需要确认",
          options: ["allow_once", "deny"],
        },
        { turnId: "t1" },
      );
      await waitForLabel(() => (lastFrame() ?? "").includes("需要确认"), "perm-open", lastFrame);

      stdin.write("\x12");
      await flush();
      expect(lastFrame()).not.toContain("不应显示的历史");

      // 结算权限后改为提问面板，同样不响应 Ctrl+R
      await raw.emit(
        "permission.resolved",
        {
          requestId: "perm-1",
          callId: "call-1",
          action: "allow",
          source: "user",
        },
        { turnId: "t1" },
      );
      await waitForLabel(() => !(lastFrame() ?? "").includes("需要确认"), "perm-close", lastFrame);
      raw.emitEphemeral(
        "question.requested",
        {
          requestId: "q-1",
          callId: "call-2",
          questions: [{ question: "继续执行？" }],
        },
        { turnId: "t1" },
      );
      await waitForLabel(
        () => (lastFrame() ?? "").includes("继续执行？"),
        "question-open",
        lastFrame,
      );
      stdin.write("\x12");
      await flush();
      expect(lastFrame()).not.toContain("不应显示的历史");
    } finally {
      unmount();
      await session.close();
    }
  });
});
