/**
 * Ensemble 的 TUI 界面（tui.md §2、§6；ADR-0089）：工具行标签、帖子送达头部、
 * 输入框下方的状态块、/ensemble board 留言板与成员会话切换。
 * 纯函数直接断言；界面用 ink-testing-library 渲染完整 App，Ensemble 由离线 FakeProvider 驱动。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { render } from "ink-testing-library";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createRuntime,
  FakeProvider,
  replaySessionView,
  type FakeScript,
  type Runtime,
  type RuntimeSession,
} from "@nocturne/core";
import {
  createSessionView,
  type EnsembleMemberView,
  type EnsemblePostView,
  type EnsembleView,
  type ToolEntry,
  type ViewEntry,
} from "@nocturne/core/protocol";

import { App } from "../src/app.js";
import { ToolRow } from "../src/components/tool-row.js";
import {
  EnsembleBoard,
  boardSideItems,
  type EnsembleBoardProps,
} from "../src/components/ensemble-board.js";
import { EnsembleStrip, ensembleStripRows } from "../src/components/ensemble-strip.js";
import { summarizeToolInput } from "../src/format.js";
import { layoutEntry, transcriptBlocks } from "../src/lines.js";
import { NOTIFY_DEFAULTS, ensembleMemberRing } from "../src/notify.js";
import {
  ensembleMentionCandidates,
  ensemblePostHead,
  ensemblePostRecipients,
  filterEnsemblePosts,
  splitEnsembleMentions,
  ensembleActivityText,
  ensembleToolSummary,
  toolDisplayName,
} from "../src/text-format-ensemble.js";
import { palettes } from "../src/theme.js";
import { flush, settle as settleRaw } from "./provider-test-utils.js";

// 与 session-search 同法：把 Ink 用的 chalk 调到真彩色，才能断言强调色
const inkChalkPromise = (async (): Promise<{ level: 0 | 1 | 2 | 3 }> => {
  const req = createRequire(import.meta.resolve("ink"));
  const mod = (await import(pathToFileURL(req.resolve("chalk")).href)) as {
    default: { level: 0 | 1 | 2 | 3 };
  };
  return mod.default;
})();
let savedChalkLevel: 0 | 1 | 2 | 3 = 0;
const fg = (hex: string): string => {
  const n = Number.parseInt(hex.slice(1), 16);
  return `\x1b[38;2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}m`;
};

const dirs: string[] = [];
const temp = (prefix = "nct-ensemble-ui-") => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
beforeEach(async () => {
  const chalk = await inkChalkPromise;
  savedChalkLevel = chalk.level;
  chalk.level = 3;
  vi.stubEnv("NOCTURNE_HOME", temp());
});
afterEach(async () => {
  (await inkChalkPromise).level = savedChalkLevel;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const ENV = { ascii: false, animated: false };
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
/** 超时时把当前帧带进报错 */
let currentFrame: (() => string) | undefined;
async function settle(check: () => boolean): Promise<void> {
  try {
    await settleRaw(check);
  } catch (e) {
    throw new Error(
      `${e instanceof Error ? e.message : String(e)}\n当前帧：\n${currentFrame?.() ?? ""}`,
    );
  }
}
/**
 * Ink 的 useInput 在组件挂载后的 effect 里订阅，且一次 stdin.write 只解析成一个按键：
 * 每个键单独写，先等订阅接上，再留一个 tick 让 React 提交状态。
 */
async function press(ui: ReturnType<typeof render>, data: string): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  ui.stdin.write(data);
  await new Promise<void>((resolve) => setImmediate(resolve));
}
async function keys(ui: ReturnType<typeof render>, ...seq: string[]): Promise<void> {
  for (const data of seq) await press(ui, data);
}
/** 输入斜杠命令并提交：命令与 Enter 分两次写，各留一次冲刷。 */
async function enter(ui: ReturnType<typeof render>, value: string): Promise<void> {
  await press(ui, value);
  await press(ui, "\r");
}

const CHARTER = {
  owns: "src/orders.ts",
  handsOff: "src/users.ts",
  doneWhen: "orders tests pass",
};

function member(name: string, over: Partial<EnsembleMemberView> = {}): EnsembleMemberView {
  return {
    name,
    childSessionId: `child-${name}`,
    charter: CHARTER,
    model: { provider: "fake", model: `model-${name}` },
    preset: "general",
    isolated: false,
    status: "waiting",
    pendingPermissions: [],
    ...over,
  };
}

function post(n: number, over: Partial<EnsemblePostView> = {}): EnsemblePostView {
  return {
    seq: n,
    time: "2026-11-12T13:52:00.000Z",
    number: n,
    from: "maestro",
    fromKind: "maestro",
    text: `第 ${n} 帖`,
    mentions: [],
    recipients: [],
    ...over,
  };
}

function ensembleView(over: Partial<EnsembleView> = {}): EnsembleView {
  return {
    createdSeq: 1,
    title: "API 输入校验",
    status: "active",
    maestro: { model: undefined, status: "working", awaitingPermission: false },
    members: [],
    awaitingPermissionMembers: [],
    posts: [],
    ...over,
  };
}

// ── 纯函数 ───────────────────────────────────────────────

describe("工具行与文案", () => {
  it("七个 Ensemble 工具用与桌面端相同的标签，其余工具沿用名字", () => {
    expect(
      [
        "ensemble_init",
        "ensemble_add_member",
        "ensemble_post",
        "ensemble_change_model",
        "ensemble_remove_member",
        "ensemble_end",
        "ensemble_checkout",
      ].map((name) => toolDisplayName(name)),
    ).toEqual(["合奏", "添加", "发帖", "换模型", "移除", "结束", "检出"]);
    expect(toolDisplayName("shell")).toBe("shell");
    expect(toolDisplayName("history_read")).toBe("history_read");
    expect(toolDisplayName("history_search")).toBe("history_search");
    expect(toolDisplayName("note_write")).toBe("笔记");
    expect(toolDisplayName("ensemble_read")).toBe("留言板");
    expect(ensembleToolSummary("ensemble_add_member", { name: "orders" })).toBe("@orders");
    expect(ensembleToolSummary("ensemble_change_model", { name: "orders", model: "p/m-2" })).toBe(
      "@orders m-2",
    );
    expect(ensembleToolSummary("ensemble_post", { text: "\n首行\n次行" })).toBe("首行");
    expect(ensembleToolSummary("ensemble_read", { from: "maestro", query: "build" })).toBe(
      "@maestro build",
    );
    expect(ensembleToolSummary("ensemble_read", { from: "@maestro", mention: "@orders" })).toBe(
      "@maestro @orders",
    );
    expect(ensembleToolSummary("ensemble_read", {})).toBe("");
    expect(summarizeToolInput("ensemble_read", { from: "maestro", query: "build" })).toBe(
      "@maestro build",
    );
    expect(
      summarizeToolInput(
        "note_write",
        { add: ["apply_patch 改没读过的文件会被拒，先 read"] },
        {
          notes: [
            { n: 1, text: "旧约束" },
            { n: 2, text: "apply_patch 改没读过的文件会被拒，先 read" },
          ],
        },
      ),
    ).toBe("2 条 apply_patch 改没读过的文件会被拒，先 read");
    expect(
      summarizeToolInput("note_write", { remove: [1] }, { notes: [{ n: 1, text: "保留" }] }),
    ).toBe("1 条");
    expect(ensembleToolSummary("shell", { command: "ls" })).toBeUndefined();
    expect(summarizeToolInput("shell", { command: "ls" })).toBe("ls");
  });

  it("note_write 与 ensemble_read 工具行：ToolRow 与 ToolBlock(layoutEntry/transcriptBlocks) 一致显示总数与命中数并支持展开", () => {
    const noteResult: NonNullable<ToolEntry["result"]> = {
      status: "ok",
      modelContent: "原始提示不应直接刷屏",
      output: {
        notes: [
          { n: 1, text: "旧约束" },
          { n: 2, text: "新约束" },
          { n: 3, text: "新增事实" },
        ],
      },
      error: undefined,
      truncated: false,
      spillPath: undefined,
      durationMs: undefined,
    };
    const noteEntry: ToolEntry = {
      kind: "tool",
      key: "t-note",
      turnId: "turn",
      callId: "c-note",
      name: "note_write",
      seq: 1,
      status: "ok",
      input: { add: ["新增事实"] },
      subjects: [],
      permission: undefined,
      resolution: undefined,
      liveOutput: "",
      result: noteResult,
    };
    const noteRmEntry: ToolEntry = {
      ...noteEntry,
      key: "t-note-rm",
      callId: "c-note-rm",
      input: { remove: [1] },
      result: {
        ...noteResult,
        output: {
          notes: [
            { n: 1, text: "新约束" },
            { n: 2, text: "新增事实" },
          ],
        },
      },
    };
    const boardEntry: ToolEntry = {
      kind: "tool",
      key: "t-board",
      turnId: "turn",
      callId: "c-board",
      name: "ensemble_read",
      seq: 2,
      status: "ok",
      input: { from: "@maestro", query: "build" },
      subjects: [],
      permission: undefined,
      resolution: undefined,
      liveOutput: "",
      result: {
        status: "ok",
        modelContent: "<ensemble-post>raw</ensemble-post>",
        output: {
          posts: [
            {
              number: 5,
              from: "maestro",
              fromKind: "maestro",
              text: "检查 build",
              mentions: ["orders"],
            },
          ],
          hasMore: false,
          members: [],
        },
        error: undefined,
        truncated: false,
        spillPath: undefined,
        durationMs: undefined,
      },
    };

    // 1. ToolRow（inline / 组件渲染）与 ANSI dim 层次
    const noteInline = render(createElement(ToolRow, { entry: noteEntry, width: 100 }));
    const noteRaw = noteInline.lastFrame() ?? "";
    expect(strip(noteRaw)).toContain("✓ 笔记 3 条 新增事实");
    expect(strip(noteRaw)).not.toContain("原始提示不应直接刷屏");
    expect(noteRaw).toContain("\x1b[2m 新增事实\x1b[22m");
    expect(noteRaw).not.toContain("\x1b[2m 笔记");
    expect(noteRaw).not.toContain("\x1b[2m 3 条");
    noteInline.unmount();

    const noteRmInline = render(createElement(ToolRow, { entry: noteRmEntry, width: 100 }));
    const noteRmRaw = noteRmInline.lastFrame() ?? "";
    expect(strip(noteRmRaw)).toContain("✓ 笔记 2 条");
    expect(strip(noteRmRaw)).not.toContain("新增事实");
    expect(noteRmRaw).not.toContain("\x1b[2m");
    noteRmInline.unmount();

    const boardInline = render(createElement(ToolRow, { entry: boardEntry, width: 100 }));
    const boardRaw = boardInline.lastFrame() ?? "";
    expect(strip(boardRaw)).toContain("✓ 留言板 @maestro build 1 条");
    expect(strip(boardRaw)).not.toContain("<ensemble-post>");
    expect(boardRaw).toContain("留言板 @maestro\x1b[2m build");
    expect(boardRaw).toContain("\x1b[2m build");
    expect(boardRaw).not.toContain("\x1b[2m 留言板");
    expect(boardRaw).not.toContain("\x1b[2m @maestro");
    boardInline.unmount();

    // 2. transcriptBlocks / layoutEntry（全屏 ToolBlock）与 segments.dim 层次
    const blocks = transcriptBlocks({
      welcome: [],
      notices: [],
      frozen: [],
      entries: [noteEntry, noteRmEntry, boardEntry],
      hide: () => false,
      live: createSessionView(),
      clientLines: [],
      ascii: false,
    });
    const noteLines = blocks[1]?.layout(100) ?? [];
    expect(noteLines).toHaveLength(1);
    expect(noteLines[0]?.text).toContain("✓ 笔记 3 条 新增事实");
    expect(noteLines[0]?.segments?.find((s) => s.text.includes("笔记"))?.dim).not.toBe(true);
    expect(noteLines[0]?.segments?.find((s) => s.text.includes("3 条"))?.dim).not.toBe(true);
    expect(noteLines[0]?.segments?.find((s) => s.text.includes("新增事实"))?.dim).toBe(true);

    const noteRmLines = blocks[2]?.layout(100) ?? [];
    expect(noteRmLines).toHaveLength(1);
    expect(noteRmLines[0]?.text).toBe("✓ 笔记 2 条 ok");
    expect(noteRmLines[0]?.segments?.some((s) => s.dim === true)).toBe(false);

    const boardLines = blocks[3]?.layout(100) ?? [];
    expect(boardLines).toHaveLength(1);
    expect(boardLines[0]?.text).toBe("✓ 留言板 @maestro build 1 条");
    expect(boardLines[0]?.segments?.find((s) => s.text.includes("留言板"))?.dim).not.toBe(true);
    expect(boardLines[0]?.segments?.find((s) => s.text.includes("@maestro"))?.dim).not.toBe(true);
    expect(boardLines[0]?.segments?.find((s) => s.text.includes("build"))?.dim).toBe(true);

    // 3. 展开（diffExpanded=true）
    const noteExpanded = layoutEntry(noteEntry, 100, false, undefined, undefined, false, true)
      .map((l) => l.text)
      .join("\n");
    expect(noteExpanded).toContain("1. 旧约束");
    expect(noteExpanded).toContain("2. 新约束");
    expect(noteExpanded).toContain("3. 新增事实");

    const boardExpanded = layoutEntry(boardEntry, 100, false, undefined, undefined, false, true)
      .map((l) => l.text)
      .join("\n");
    expect(boardExpanded).toContain("#5 指挥 > @orders");
    expect(boardExpanded).toContain("检查 build");
  });

  it("500 字符笔记与长 query 在窄窗口保持单行省略、保留计数与状态，完整原文留展开", () => {
    const longNote = "约束说明".repeat(125); // 500 字符
    const longQuery = "search_keyword_token_".repeat(15);
    const longNoteEntry: ToolEntry = {
      kind: "tool",
      key: "t-long-note",
      turnId: "turn",
      callId: "c-long-note",
      name: "note_write",
      seq: 1,
      status: "ok",
      input: { add: [longNote] },
      subjects: [],
      permission: undefined,
      resolution: undefined,
      liveOutput: "",
      result: {
        status: "ok",
        modelContent: "ok",
        output: { notes: [{ n: 1, text: longNote }] },
        error: undefined,
        truncated: false,
        spillPath: undefined,
        durationMs: undefined,
      },
    };
    const longBoardEntry: ToolEntry = {
      kind: "tool",
      key: "t-long-board",
      turnId: "turn",
      callId: "c-long-board",
      name: "ensemble_read",
      seq: 2,
      status: "ok",
      input: { from: "@maestro", mention: "@orders", query: longQuery },
      subjects: [],
      permission: undefined,
      resolution: undefined,
      liveOutput: "",
      result: {
        status: "ok",
        modelContent: "ok",
        output: {
          posts: [
            {
              number: 8,
              from: "maestro",
              fromKind: "maestro",
              text: `命中 ${longQuery}`,
              mentions: ["orders"],
            },
          ],
          hasMore: false,
          members: [],
        },
        error: undefined,
        truncated: false,
        spillPath: undefined,
        durationMs: undefined,
      },
    };

    const blocks = transcriptBlocks({
      welcome: [],
      notices: [],
      frozen: [],
      entries: [longNoteEntry, longBoardEntry],
      hide: () => false,
      live: createSessionView(),
      clientLines: [],
      ascii: false,
    });

    for (const width of [40, 28]) {
      const noteLaid = layoutEntry(longNoteEntry, width, false);
      expect(noteLaid).toHaveLength(1);
      expect(noteLaid[0]?.text).toContain("1 条");
      expect(noteLaid[0]?.text).toContain("ok");
      expect(noteLaid[0]?.segments?.some((s) => s.dim === true)).toBe(true);
      expect(blocks[1]?.layout(width)).toHaveLength(1);
      expect(blocks[1]?.layout(width)[0]?.text).toContain("1 条");

      const boardLaid = layoutEntry(longBoardEntry, width, false);
      expect(boardLaid).toHaveLength(1);
      expect(boardLaid[0]?.text).toContain("1 条");
      expect(blocks[2]?.layout(width)).toHaveLength(1);
      expect(blocks[2]?.layout(width)[0]?.text).toContain("1 条");

      const noteInline = render(createElement(ToolRow, { entry: longNoteEntry, width }));
      const noteRaw = noteInline.lastFrame() ?? "";
      expect(strip(noteRaw).split("\n")).toHaveLength(1);
      expect(strip(noteRaw)).toContain("1 条");
      expect(noteRaw).toContain("\x1b[2m");
      noteInline.unmount();

      const boardInline = render(createElement(ToolRow, { entry: longBoardEntry, width }));
      const boardRaw = boardInline.lastFrame() ?? "";
      expect(strip(boardRaw).split("\n")).toHaveLength(1);
      expect(strip(boardRaw)).toContain("1 条");
      expect(boardRaw).not.toContain("\x1b[2m 留言板");
      boardInline.unmount();
    }

    // 40 列时 @filter 正常、query 淡色被省略但存在
    const board40 = layoutEntry(longBoardEntry, 40, false)[0];
    expect(board40?.segments?.find((s) => s.text.includes("@maestro"))?.dim).not.toBe(true);
    expect(board40?.segments?.find((s) => s.dim === true)?.text).toContain("...");

    // 展开态保留完整原文
    const noteExpanded = layoutEntry(longNoteEntry, 40, false, undefined, undefined, false, true)
      .slice(1)
      .map((l) => l.text.slice(2))
      .join("");
    expect(noteExpanded).toContain(longNote);
    const boardExpanded = layoutEntry(longBoardEntry, 40, false, undefined, undefined, false, true)
      .slice(1)
      .map((l) => l.text.slice(2))
      .join("");
    expect(boardExpanded).toContain(longQuery);
  });

  it("工具行头部：全屏布局显示标签与参数，而不是工具名", () => {
    const entry: ViewEntry = {
      kind: "tool",
      key: "t1",
      turnId: "turn",
      callId: "c1",
      name: "ensemble_add_member",
      seq: 3,
      status: "ok",
      input: { name: "orders", charter: CHARTER },
      subjects: [],
      permission: undefined,
      resolution: undefined,
      liveOutput: "",
      result: {
        status: "ok",
        modelContent: "",
        output: undefined,
        error: undefined,
        truncated: false,
        spillPath: undefined,
        durationMs: 1,
      },
    };
    const head = layoutEntry(entry, 80, false)[0]?.text ?? "";
    expect(head).toContain("✓ 添加 @orders");
    expect(head).not.toContain("ensemble_add_member");
  });

  it("活动摘要：tool 用工具行动词加 detail，permission 是「等待确认：target」，paused 用 Runtime 原文首行", () => {
    expect(ensembleActivityText({ kind: "tool", tool: "shell", detail: "pnpm test" })).toBe(
      "shell pnpm test",
    );
    expect(ensembleActivityText({ kind: "tool", tool: "ensemble_post" })).toBe("发帖");
    expect(ensembleActivityText({ kind: "permission", target: "pnpm add zod" })).toBe(
      "等待确认：pnpm add zod",
    );
    expect(ensembleActivityText({ kind: "permission" })).toBe("等待确认");
    expect(
      ensembleActivityText({ kind: "paused", code: "provider_error", message: "限流\n详情" }),
    ).toBe("限流");
    expect(ensembleActivityText({ kind: "paused", code: "provider_error", message: "" })).toBe(
      "provider_error",
    );
  });

  it("正文只强调 mentions 里的词：其他 @ 词与邮箱不强调，maestro 对应 @指挥", () => {
    const parts = splitEnsembleMentions("@orders 看 @users 和 a@orders 再找 @指挥", [
      "orders",
      "maestro",
    ]);
    expect(parts.filter((p) => p.mention).map((p) => p.text)).toEqual(["@orders", "@指挥"]);
    expect(parts.map((p) => p.text).join("")).toBe("@orders 看 @users 和 a@orders 再找 @指挥");
  });

  it("@ 候选第一项是指挥，选中填入 maestro；@指 与 @ma 都能筛出", () => {
    const ensemble = {
      maestro: {
        model: { provider: "fake", model: "fake-1" },
        status: "waiting" as const,
        awaitingPermission: false,
      },
      members: [],
    };
    expect(ensembleMentionCandidates(ensemble, "")[0]).toMatchObject({
      label: "指挥",
      insert: "maestro",
    });
    expect(ensembleMentionCandidates(ensemble, "指").map((item) => item.insert)).toEqual([
      "maestro",
    ]);
    expect(ensembleMentionCandidates(ensemble, "ma").map((item) => item.insert)).toEqual([
      "maestro",
    ]);
  });

  it("按成员筛选：from 等于他或 recipients 含他；「全部」列出全部", () => {
    const posts = [
      post(1, { recipients: ["orders"] }),
      post(2, { from: "orders", fromKind: "member", recipients: ["maestro"] }),
      post(3, { recipients: ["users"] }),
    ];
    expect(filterEnsemblePosts(posts, "orders").map((p) => p.number)).toEqual([1, 2]);
    expect(filterEnsemblePosts(posts, "all").map((p) => p.number)).toEqual([1, 2, 3]);
  });

  it("任务书帖收件人与标题合并 charterOf 去重；按成员筛选包含该成员任务书帖", () => {
    const charterImpl = post(1, { charterOf: "impl-1", mentions: [], recipients: [] });
    const charterReview = post(2, {
      charterOf: "review-1",
      mentions: ["review-1"],
      recipients: ["review-1"],
    });
    const charterBoth = post(3, {
      charterOf: "qa-1",
      mentions: ["review-1"],
      recipients: ["review-1"],
    });
    const plain = post(4, { mentions: [], recipients: [] });
    const dispatch = post(5, { mentions: ["impl-1"], recipients: ["impl-1"] });

    expect(ensemblePostRecipients(charterImpl)).toEqual(["impl-1"]);
    expect(ensemblePostHead(charterImpl)).toBe("#1 指挥 → @impl-1");
    expect(ensemblePostRecipients(charterReview)).toEqual(["review-1"]);
    expect(ensemblePostHead(charterReview)).toBe("#2 指挥 → @review-1");
    expect(ensemblePostRecipients(charterBoth)).toEqual(["qa-1", "review-1"]);
    expect(ensemblePostHead(charterBoth)).toBe("#3 指挥 → @qa-1 @review-1");
    expect(ensemblePostRecipients(plain)).toEqual([]);
    expect(ensemblePostHead(plain)).toBe("#4 指挥");
    expect(ensemblePostHead(dispatch)).toBe("#5 指挥 → @impl-1");

    const posts = [charterImpl, charterReview, dispatch, plain];
    expect(filterEnsemblePosts(posts, "impl-1").map((p) => p.number)).toEqual([1, 5]);
    expect(filterEnsemblePosts(posts, "review-1").map((p) => p.number)).toEqual([2]);
    expect(filterEnsemblePosts(posts, "all").map((p) => p.number)).toEqual([1, 2, 5, 4]);
    expect(filterEnsemblePosts(posts, "maestro").map((p) => p.number)).toEqual([1, 2, 5, 4]);
  });

  it("成员待确认响铃：订阅快照只登记；之后新出现的 requestId 响一次；正在看的成员不重复响", () => {
    const seen = new Set<string>();
    const updated = (eseq: number, name: string, ids: string[]) =>
      ({
        type: "ensemble.member_updated",
        sessionId: "s",
        runId: "r",
        eseq,
        afterSeq: 0,
        time: "t",
        payload: {
          name,
          status: "working",
          pendingPermissions: ids.map((requestId) => ({
            requestId,
            callId: requestId,
            reason: "",
            subjects: [],
            options: [],
          })),
        },
      }) as const;
    const ctx = { focused: false };
    expect(ensembleMemberRing(updated(0, "orders", ["old"]), seen, ctx, NOTIFY_DEFAULTS)).toBe(
      false,
    );
    expect(ensembleMemberRing(updated(5, "orders", ["old"]), seen, ctx, NOTIFY_DEFAULTS)).toBe(
      false,
    );
    expect(
      ensembleMemberRing(updated(6, "orders", ["old", "new"]), seen, ctx, NOTIFY_DEFAULTS),
    ).toBe(true);
    expect(ensembleMemberRing(updated(7, "orders", ["new"]), seen, ctx, NOTIFY_DEFAULTS)).toBe(
      false,
    );
    expect(
      ensembleMemberRing(
        updated(8, "users", ["u1"]),
        seen,
        { focused: false, viewing: "users" },
        NOTIFY_DEFAULTS,
      ),
    ).toBe(false);
    expect(
      ensembleMemberRing(updated(9, "users", ["u2"]), seen, { focused: true }, NOTIFY_DEFAULTS),
    ).toBe(false);
  });
});

describe("帖子送达", () => {
  const delivered = (fromKind: "member" | "maestro" | "user" | "runtime", from: string) =>
    ({
      kind: "user",
      key: "u1",
      seq: 9,
      content: [
        {
          type: "text",
          text: `<ensemble-post n="4" from="${from}">\n第一行\n第二行\n</ensemble-post>`,
        },
      ],
      ensemble: { postNumber: 4, from, fromKind },
    }) as unknown as ViewEntry;

  it("不按用户消息显示：强调色竖线 + `作者 → 本会话 · #n`，正文解包", () => {
    const lines = layoutEntry(
      delivered("member", "orders"),
      80,
      false,
      undefined,
      0,
      false,
      false,
      palettes.dark,
      {
        ensembleRecipient: "@users",
      },
    );
    const text = lines.map((l) => l.text);
    expect(text[0]).toBe("│ @orders → @users · #4");
    expect(text.slice(1)).toEqual(["│ 第一行", "│ 第二行"]);
    expect(text.join("\n")).not.toContain("ensemble-post");
    expect(text.join("\n")).not.toContain("›");
    expect(lines[0]?.segments?.[0]).toMatchObject({ text: "│ ", color: palettes.dark.accent });
  });

  it("作者：指挥、你、Runtime；指挥会话的接收者是「指挥」", () => {
    const head = (kind: "maestro" | "user" | "runtime", from: string) =>
      layoutEntry(delivered(kind, from), 80, false)[0]?.text;
    expect(head("maestro", "maestro")).toBe("│ 指挥 → 指挥 · #4");
    expect(head("user", "user")).toBe("│ 你 → 指挥 · #4");
    expect(head("runtime", "runtime")).toBe("│ Runtime → 指挥 · #4");
  });
});

// ── 状态块与留言板组件 ────────────────────────────────────

describe("状态块", () => {
  it("只列 working、paused 与待确认成员，名字按最长对齐；首行是标题、最近一帖与帖子数", () => {
    const ensemble = ensembleView({
      members: [
        member("verifier", {
          status: "working",
          activity: { kind: "tool", tool: "shell", detail: "pnpm test" },
        }),
        member("products", {
          status: "working",
          pendingPermissions: [
            { requestId: "r", callId: "c", reason: "", subjects: [], options: [] },
          ],
          activity: { kind: "permission", target: "pnpm add zod" },
        }),
        member("users", { status: "waiting" }),
        member("ui", {
          status: "paused",
          activity: { kind: "paused", code: "x", message: "限流" },
        }),
        member("gone", { status: "removed" }),
      ],
      posts: [
        post(1),
        post(12, { from: "verifier", fromKind: "member", text: "运行 pnpm test\n下一行" }),
      ],
    });
    expect(ensembleStripRows(ensemble)).toBe(4);
    const ui = render(createElement(EnsembleStrip, { ensemble, width: 90, height: 10 }));
    const lines = strip(ui.lastFrame() ?? "").split("\n");
    expect(lines[0]).toMatch(/^◆ API 输入校验 {2}#12 @verifier: 运行 pnpm test +2 条$/);
    expect(lines).toHaveLength(4);
    expect(lines[1]).toBe("  ● verifier  model-verifier  shell pnpm test");
    expect(lines[2]).toBe("  ● products  model-products  等待确认：pnpm add zod");
    expect(lines[3]).toBe("  ● ui        model-ui        限流");
    expect((ui.lastFrame() ?? "").includes("users")).toBe(false);
    ui.unmount();
  });

  it("放不下时最后一行写 +N；Ensemble 结束后整块不显示", () => {
    const members = ["a", "b", "c", "d"].map((n) => member(n, { status: "working" }));
    const ui = render(
      createElement(EnsembleStrip, { ensemble: ensembleView({ members }), width: 80, height: 3 }),
    );
    const lines = strip(ui.lastFrame() ?? "").split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[2]?.trim()).toBe("+3");
    ui.unmount();
    expect(ensembleStripRows(ensembleView({ members, status: "ended" }))).toBe(0);
    const ended = render(
      createElement(EnsembleStrip, {
        ensemble: ensembleView({ members, status: "ended" }),
        width: 80,
        height: 3,
      }),
    );
    expect(strip(ended.lastFrame() ?? "")).toBe("");
    ended.unmount();
  });
});

function boardEnsemble(over: Partial<EnsembleView> = {}): EnsembleView {
  return ensembleView({
    members: [
      member("verifier", { status: "working" }),
      member("products", {
        status: "working",
        pendingPermissions: [
          { requestId: "r", callId: "c", reason: "", subjects: [], options: [] },
        ],
      }),
      member("orders"),
      member("old", { status: "removed" }),
    ],
    posts: [
      post(1, {
        text: "任务书",
        charterOf: "orders",
        mentions: ["orders"],
        recipients: ["orders"],
      }),
      post(2, {
        from: "products",
        fromKind: "member",
        text: "交给 @verifier 和 @nobody",
        mentions: ["verifier"],
        recipients: ["verifier"],
      }),
      post(3, {
        from: "verifier",
        fromKind: "member",
        text: "@orders 返工",
        mentions: ["orders"],
        recipients: ["orders"],
      }),
    ],
    ...over,
  });
}

function renderBoard(ensemble: EnsembleView, over: Partial<EnsembleBoardProps> = {}) {
  const mocks = {
    onClose: vi.fn<() => void>(),
    onPost: vi.fn<(text: string) => Promise<void>>(async () => undefined),
    onOpenMember: vi.fn<(childSessionId: string) => void>(),
    onOpenMaestro: vi.fn<() => void>(),
  };
  const props: EnsembleBoardProps = {
    ensemble,
    width: 80,
    height: 22,
    active: true,
    ...mocks,
    ...over,
  };
  const ui = render(createElement(EnsembleBoard, props));
  const frame = () => strip(ui.lastFrame() ?? "");
  currentFrame = frame;
  return { ui, props, frame, mocks };
}

describe("/ensemble board", () => {
  it("左列顺序与状态点：全部、在场成员、已移除成员、指挥", () => {
    const items = boardSideItems(boardEnsemble(), false);
    expect(items.map((i) => i.label)).toEqual([
      "全部",
      "verifier",
      "products",
      "orders",
      "old",
      "指挥",
    ]);
    expect(items.map((i) => i.dot?.text ?? "")).toEqual(["", "●", "●", "○", "○", "●"]);
    expect(items.map((i) => i.dot?.tone ?? "")).toEqual([
      "",
      "accent",
      "warning",
      "muted",
      "muted",
      "accent",
    ]);
    expect(items[4]?.tone).toBe("muted");
  });

  it("头部带帖子数与跟随；按成员筛选；只有 mentions 里的词被强调；任务书帖三段", async () => {
    const { ui, frame } = renderBoard(boardEnsemble());
    expect(frame().split("\n")[0]).toBe("API 输入校验  3 条 · 跟随");
    // 跟随：选中最新一帖，详情是 #3
    expect(frame()).toContain("#3 @verifier → @orders  ");
    // 只有 mentions 里的 @orders 上强调色
    const raw = ui.lastFrame() ?? "";
    const accent = fg(palettes.dark.accent);
    expect(raw).toContain(`${accent}@orders`);
    // 往上移：退出跟随
    await press(ui, "\x1b[A");
    await settle(() => !frame().split("\n")[0]?.includes("跟随"));
    expect(frame()).toContain("交给 @verifier 和 @nobody");
    const raw2 = ui.lastFrame() ?? "";
    expect(raw2).toContain(`${accent}@verifier`);
    expect(raw2).not.toContain(`${accent}@nobody`);
    // 再往上是任务书帖：三段
    await press(ui, "\x1b[A");
    await settle(() => frame().includes("负责"));
    for (const word of [
      "负责",
      "src/orders.ts",
      "不碰",
      "src/users.ts",
      "完成",
      "orders tests pass",
    ])
      expect(frame()).toContain(word);
    // End 回到最新一帖并恢复跟随
    await press(ui, "\x1b[F");
    await settle(() => frame().split("\n")[0]?.includes("跟随") === true);
    // 成员列：选 products 只列他发的与发给他的
    await keys(ui, "\t", "\t", "\x1b[B", "\x1b[B");
    await settle(() => !frame().includes("#3 @verifier → @orders"));
    expect(frame()).toContain("#2");
    expect(frame()).not.toContain("#1 指挥");
    ui.unmount();
  });

  it("任务书帖列表行与详情头部显示 → @成员且不重复，成员筛选包含本人任务书帖", async () => {
    const ensemble = boardEnsemble({
      members: [member("impl-1"), member("review-1")],
      posts: [
        post(1, { charterOf: "impl-1", mentions: [], recipients: [] }),
        post(2, {
          charterOf: "review-1",
          mentions: ["review-1"],
          recipients: ["review-1"],
        }),
        post(3, { mentions: ["impl-1"], recipients: ["impl-1"], text: "@impl-1 开始吧" }),
        post(4, { mentions: [], recipients: [], text: "普通公告" }),
      ],
    });
    const { ui, frame } = renderBoard(ensemble);
    const initial = frame();
    expect(initial).toContain("#1  指挥 → @impl-1");
    expect(initial).toContain("#2  指挥 → @review-1");
    expect(initial).not.toContain("@review-1 @review-1");
    expect(initial).toContain("#3  指挥 → @impl-1");
    expect(initial).toContain("#4 指挥  ");
    expect(initial).not.toContain("#4 指挥 →");

    // 切到 #2 与 #1 检查详情头部
    await keys(ui, "\x1b[A", "\x1b[A");
    await settle(() => frame().includes("#2 指挥 → @review-1  "));
    expect(frame()).not.toContain("@review-1 @review-1");

    await press(ui, "\x1b[A");
    await settle(() => frame().includes("#1 指挥 → @impl-1  "));

    // 切到成员列选 impl-1：包含 #1 任务书帖与 #3 派工帖，不含 #2 任务书帖与 #4 普通帖
    await keys(ui, "\x1b[Z", "\x1b[B");
    await settle(() => !frame().includes("#2  指挥 → @review-1"));
    expect(frame()).toContain("#1  指挥 → @impl-1");
    expect(frame()).toContain("#3  指挥 → @impl-1");
    expect(frame()).not.toContain("#4");

    // 选 review-1：只含 #2 任务书帖
    await press(ui, "\x1b[B");
    await settle(() => frame().includes("#2  指挥 → @review-1"));
    expect(frame()).not.toContain("#1  指挥 → @impl-1");
    expect(frame()).not.toContain("#3  指挥 → @impl-1");
    ui.unmount();
  });

  it("跟随状态下新帖到达自动选中最新一帖；退出跟随后不跳", async () => {
    const ensemble = boardEnsemble();
    const { ui, props, frame } = renderBoard(ensemble);
    const next = boardEnsemble({ posts: [...ensemble.posts, post(4, { text: "第四帖正文" })] });
    ui.rerender(createElement(EnsembleBoard, { ...props, ensemble: next }));
    await settle(() => frame().includes("第四帖正文"));
    await press(ui, "\x1b[A");
    await settle(() => !frame().split("\n")[0]?.includes("跟随"));
    const five = boardEnsemble({ posts: [...next.posts, post(5, { text: "第五帖正文" })] });
    const beforeRerender = ui.frames.length;
    ui.rerender(createElement(EnsembleBoard, { ...props, ensemble: five }));
    await vi.waitFor(() => expect(ui.frames.length).toBeGreaterThan(beforeRerender), {
      timeout: 2000,
    });
    expect(frame()).not.toContain("第五帖正文");
    expect(frame()).toContain("@orders 返工");
    ui.unmount();
  });

  it("成员列 Enter 进成员会话，「指挥」行回指挥；输入框 Enter 发帖，失败显示原文", async () => {
    const onPost = vi.fn(async (text: string) => {
      if (text === "坏帖") throw new Error('Member "old" has been removed and cannot be woken.');
    });
    const { ui, props, frame, mocks } = renderBoard(boardEnsemble(), { onPost });
    await keys(ui, "\x1b[Z", "\x1b[B", "\r"); // 帖子 → 成员，选 verifier，Enter
    await settle(() => mocks.onOpenMember.mock.calls.length === 1);
    expect(props.onOpenMember).toHaveBeenCalledWith("child-verifier");
    await keys(ui, "\x1b[A", "\x1b[A", "\r"); // 全部 → 指挥（循环），Enter
    await settle(() => mocks.onOpenMaestro.mock.calls.length === 1);
    // 输入框
    await keys(ui, "\t", "\t");
    await press(ui, "@orders 再跑一次");
    await press(ui, "\r");
    await settle(() => onPost.mock.calls.length === 1);
    expect(onPost).toHaveBeenCalledWith("@orders 再跑一次");
    await press(ui, "坏帖");
    await press(ui, "\r");
    await settle(() => frame().includes('! Member "old" has been removed and cannot be woken.'));
    ui.unmount();
  });

  it("已结束的 Ensemble 也能查看，但没有输入框", async () => {
    const { ui, frame, mocks } = renderBoard(boardEnsemble({ status: "ended" }));
    expect(frame()).toContain("#3 @verifier → @orders");
    expect(frame().trimEnd().split("\n").at(-1)).not.toMatch(/^›/);
    ui.stdin.write("\t\t\t");
    await flush();
    ui.stdin.write("abc\r");
    await flush();
    expect(mocks.onPost).not.toHaveBeenCalled();
    ui.unmount();
  });

  it("帖子头剔除作者自身；发帖框支持 @ 补全（顺序、筛选、组提及、键盘填入不发帖、Esc 收起）", async () => {
    const onPost = vi.fn(async () => undefined);
    const ensemble = boardEnsemble({
      members: [
        member("api-1", { profile: "deep" }),
        member("api-2"),
        member("old", { status: "removed" }),
      ],
      posts: [
        post(1, {
          from: "api-1",
          fromKind: "member",
          mentions: ["maestro", "api-1", "api-2"],
          recipients: ["maestro", "api-2"],
          text: "@maestro @api-1 @api-2 完成",
        }),
        post(2, {
          from: "maestro",
          fromKind: "maestro",
          mentions: ["maestro"],
          recipients: [],
          text: "仅记一条 @maestro",
        }),
      ],
    });
    const { ui, frame, mocks } = renderBoard(ensemble, { onPost });
    expect(frame()).toContain("#2 指挥  ");
    expect(frame()).not.toContain("#2 指挥 →");

    // 切到输入框输入 @ 显示候选（不含已移除 old，含 @api 组）
    await press(ui, "\t");
    await press(ui, "@");
    await settle(() => frame().includes("model-api-2"));
    expect(frame()).not.toContain("model-old");

    // Esc 关闭弹层而不关闭留言板（裸 Esc 由 Ink 挂起 20ms 才派发，等弹层消失）
    await press(ui, "\x1b");
    await flush();
    await settle(() => !frame().includes("model-api-2"));
    expect(mocks.onClose).not.toHaveBeenCalled();

    // 删除 @ 后重新输入 @a 筛选，向下选 api-2 后 Enter 填入：不发帖且末尾带空格
    await keys(ui, "\x7f", "@", "a");
    await settle(() => frame().includes("model-api-2"));
    await press(ui, "\x1b[B");
    await press(ui, "\r");
    await settle(() => frame().includes("@api-2 "));
    expect(onPost).not.toHaveBeenCalled();

    // 继续输入文本后 Enter 发帖
    await press(ui, "请看");
    await press(ui, "\r");
    await settle(() => onPost.mock.calls.length === 1);
    expect(onPost).toHaveBeenCalledWith("@api-2 请看");
    ui.unmount();
  });
});

// ── 完整 App：真实 Runtime 里的 Ensemble ─────────────────────

const callTool = (id: string, name: string, input: unknown): FakeScript[number] => ({
  type: "tool_call",
  toolCallId: id,
  name,
  input,
});
const stopText = (text: string): FakeScript => [
  { type: "text_delta", text },
  { type: "finish", reason: "stop" },
];

/** 按系统提示区分指挥与成员；成员 orders 第一轮停在一个需要确认的 shell 调用上 */
async function ensembleRuntime(
  blockSecondTurn?: Promise<FakeScript>,
): Promise<{ runtime: Runtime; session: RuntimeSession }> {
  let coordStarted = false;
  const provider = new FakeProvider({
    roleHandler: () => stopText("标题"),
    handler: (req) => {
      const sys = req.system.map((b) => b.text).join("\n");
      const who = /persistent ensemble member `@([a-z0-9-]+)`/.exec(sys)?.[1];
      if (who === undefined) {
        if (!coordStarted) {
          coordStarted = true;
          return [
            callTool("i", "ensemble_init", { title: "订单校验" }),
            callTool("a1", "ensemble_add_member", { name: "orders", charter: CHARTER }),
            callTool("a2", "ensemble_add_member", { name: "users", charter: CHARTER }),
            callTool("p", "ensemble_post", { text: "@orders 开始" }),
            { type: "finish", reason: "tool_calls" },
          ];
        }
        return stopText("指挥收到");
      }
      if (who === "orders" && !req.messages.some((m) => m.role === "tool"))
        return [
          callTool("w", "shell", { command: "echo ok > approved.txt" }),
          { type: "finish", reason: "tool_calls" },
        ];
      // 成员第二轮用外部 gate 卡住：断言期间成员 Turn 一定还在进行
      if (who === "orders" && blockSecondTurn !== undefined) return blockSecondTurn;
      return stopText(`${who} 完成`);
    },
  });
  const ws = temp();
  const runtime = await createRuntime({
    cwd: ws,
    workspaceRoot: ws,
    sessionsDir: temp(),
    providers: [provider],
    interactive: true,
    subagent: { background: true },
  });
  const session = await runtime.createSession({
    model: "fake/fake-1",
    permissionPreset: "default",
  });
  return { runtime, session };
}

describe("App 里的 Ensemble", () => {
  it("状态块随 Ensemble 出现；board 进出成员会话不 close 指挥、不 interrupt 成员；回到指挥状态块仍在；/ensemble end 后整块消失", async () => {
    const { runtime, session } = await ensembleRuntime();
    const coordClose = vi.spyOn(session, "close");
    const coordInterrupt = vi.spyOn(session, "interrupt");
    const ui = render(createElement(App, { session, runtime, env: ENV, inline: false }));
    const frame = () => strip(ui.lastFrame() ?? "");
    currentFrame = frame;
    let orders: RuntimeSession | undefined;
    try {
      await settle(() => frame().includes("fake-1"));
      await enter(ui, "/ensemble 校验订单");
      // 状态块：orders 等确认
      await vi.waitFor(() => expect(frame()).toContain("◆ 订单校验"), { timeout: 8000 });
      await vi.waitFor(
        () => expect(frame()).toMatch(/● orders +fake-1 +等待确认：echo ok > approved\.txt/),
        {
          timeout: 8000,
        },
      );
      expect(frame()).not.toMatch(/● users/);
      // 对话里的工具行标签
      expect(frame()).toContain("合奏 订单校验");
      expect(frame()).toContain("添加 @orders");
      expect(frame()).toContain("发帖 @orders 开始");

      const view = replaySessionView(session.durableEvents());
      const child = view.ensemble?.members.find((m) => m.name === "orders")?.childSessionId ?? "";
      orders = await runtime.resumeSession(child);
      const memberInterrupt = vi.spyOn(orders, "interrupt");
      const memberClose = vi.spyOn(orders, "close");

      // board：成员列选 orders，Enter 进入成员会话
      await enter(ui, "/ensemble board");
      await settle(() => frame().includes("订单校验  ") && frame().includes("全部"));
      await keys(ui, "\x1b[Z", "\x1b[B", "\r");
      // 成员会话：确认框就是现有权限框；帖子送达头部写本会话的名字
      await settle(() => frame().includes("指挥 → @orders · #3"));
      await vi.waitFor(() => expect(frame()).toContain("echo ok > approved.txt"));
      // 状态块仍读指挥
      expect(frame()).toContain("◆ 订单校验");
      await settle(() => frame().includes("需要确认"));
      await press(ui, "a");
      await vi.waitFor(() => expect(frame()).not.toMatch(/等待确认：echo ok/), { timeout: 8000 });

      // 回指挥：board 的「指挥」行
      await enter(ui, "/ensemble board");
      await settle(() => frame().includes("全部"));
      await keys(ui, "\x1b[Z", "\x1b[A", "\r");
      await settle(() => !frame().includes("全部") && frame().includes("◆ 订单校验"));
      expect(frame()).not.toContain("指挥 → @orders · #3");

      expect(coordClose).not.toHaveBeenCalled();
      expect(memberClose).not.toHaveBeenCalled();
      expect(memberInterrupt).not.toHaveBeenCalled();
      expect(coordInterrupt).not.toHaveBeenCalled();

      await enter(ui, "/ensemble end");
      await settle(() => replaySessionView(session.durableEvents()).ensemble?.status === "ended");
      await settle(() => !frame().includes("◆ 订单校验"));
    } finally {
      ui.unmount();
      coordClose.mockRestore();
      await session.close();
    }
  }, 30_000);

  it("成员视图下 /resume <id>：先回到指挥视图，再走 switchSession", async () => {
    const { runtime, session } = await ensembleRuntime();
    const other = await runtime.createSession({ model: "fake/fake-1" });
    const otherId = other.id;
    await other.close();
    const calls: string[] = [];
    const switchSession = vi.fn(async (id: string) => {
      calls.push(id);
      return { kind: "error" as const, message: "已拒绝" };
    });
    const ui = render(
      createElement(App, { session, runtime, env: ENV, inline: false, switchSession }),
    );
    const frame = () => strip(ui.lastFrame() ?? "");
    currentFrame = frame;
    try {
      await settle(() => frame().includes("fake-1"));
      await enter(ui, "/ensemble 校验订单");
      await vi.waitFor(() => expect(frame()).toContain("等待确认：echo ok"), { timeout: 8000 });
      await enter(ui, "/ensemble board");
      await settle(() => frame().includes("全部"));
      await keys(ui, "\x1b[Z", "\x1b[B", "\r");
      await settle(() => frame().includes("指挥 → @orders · #3"));
      // 权限框由成员的 pending 事件驱动：先等「需要确认」渲染出来再按 a，
      // 否则确认键会落在还没订阅/还没权限框的层上而丢失（已知偶发超时的根因）。
      await settle(() => frame().includes("需要确认"));
      await press(ui, "a");
      await vi.waitFor(() => expect(frame()).not.toMatch(/等待确认：echo ok/), { timeout: 8000 });
      await enter(ui, `/resume ${otherId}`);
      await settle(() => switchSession.mock.calls.length === 1);
      expect(calls[0]).toBe(otherId);
      // 回调之后整帧已换回指挥视图（不是成员会话）
      await settle(() => !frame().includes("指挥 → @orders · #3"));
      await settle(() => frame().includes("! 已拒绝"));
      expect(frame()).not.toContain("指挥 → @orders · #3");
    } finally {
      ui.unmount();
      await session.endEnsemble().catch(() => undefined);
      await session.close();
    }
  }, 30_000);

  it("成员 Turn 进行中：确认权限后立刻能输入，Enter 插话/排队，Esc 只中断成员", async () => {
    let release: (script: FakeScript) => void = () => undefined;
    const gate = new Promise<FakeScript>((resolve) => {
      release = resolve;
    });
    const { runtime, session } = await ensembleRuntime(gate);
    const coordInterrupt = vi.spyOn(session, "interrupt");
    const ui = render(createElement(App, { session, runtime, env: ENV, inline: false }));
    const frame = () => strip(ui.lastFrame() ?? "");
    currentFrame = frame;
    let member: RuntimeSession | undefined;
    try {
      await settle(() => frame().includes("fake-1"));
      await enter(ui, "/ensemble 校验订单");
      await vi.waitFor(() => expect(frame()).toContain("等待确认：echo ok"), { timeout: 8000 });
      await enter(ui, "/ensemble board");
      await settle(() => frame().includes("全部"));
      await keys(ui, "\x1b[Z", "\x1b[B", "\r");
      await settle(() => frame().includes("指挥 → @orders · #3"));
      await vi.waitFor(() => expect(frame()).toContain("需要确认"), { timeout: 8000 });
      const child =
        replaySessionView(session.durableEvents()).ensemble?.members.find(
          (m) => m.name === "orders",
        )?.childSessionId ?? "";
      member = await runtime.resumeSession(child);
      const memberInterrupt = vi.spyOn(member, "interrupt");

      await press(ui, "a");
      // 成员第二轮被 gate 卡住：这一轮还没结束，输入框必须收得到字
      await press(ui, "私信：成员轮次进行中");
      await vi.waitFor(() => expect(frame()).toContain("私信：成员轮次进行中"), {
        timeout: 3000,
      });
      await press(ui, "\r");
      await vi.waitFor(
        async () => {
          const pending = await member?.pendingInputs();
          const logged = member
            ?.durableEvents()
            .some(
              (e) =>
                e.type === "message.user" &&
                JSON.stringify(e.payload).includes("私信：成员轮次进行中"),
            );
          expect(
            pending?.items.some((i) => i.text.includes("私信：成员轮次进行中")) || logged,
          ).toBe(true);
        },
        { timeout: 5000 },
      );
      // 成员 Turn 仍在跑（gate 未放行），Esc 必须中断成员而不是指挥
      await press(ui, "\x1b");
      await vi.waitFor(() => expect(memberInterrupt).toHaveBeenCalled(), { timeout: 3000 });
      expect(coordInterrupt).not.toHaveBeenCalled();
    } finally {
      release(stopText("orders 完成"));
      ui.unmount();
      coordInterrupt.mockRestore();
      await session.endEnsemble().catch(() => undefined);
      await session.close();
    }
  }, 30_000);

  it("respondPermission 失败时权限框回来，并能再次回答", async () => {
    const { runtime, session } = await ensembleRuntime();
    const ui = render(createElement(App, { session, runtime, env: ENV, inline: false }));
    const frame = () => strip(ui.lastFrame() ?? "");
    currentFrame = frame;
    let member: RuntimeSession | undefined;
    try {
      await settle(() => frame().includes("fake-1"));
      await enter(ui, "/ensemble 校验订单");
      await vi.waitFor(() => expect(frame()).toContain("等待确认：echo ok"), { timeout: 8000 });
      await enter(ui, "/ensemble board");
      await settle(() => frame().includes("全部"));
      await keys(ui, "\x1b[Z", "\x1b[B", "\r");
      await settle(() => frame().includes("指挥 → @orders · #3"));
      await vi.waitFor(() => expect(frame()).toContain("需要确认"), { timeout: 8000 });
      const child =
        replaySessionView(session.durableEvents()).ensemble?.members.find(
          (m) => m.name === "orders",
        )?.childSessionId ?? "";
      member = await runtime.resumeSession(child);
      const respond = vi
        .spyOn(member, "respondPermission")
        .mockRejectedValueOnce(new Error("权限回复失败"));
      await press(ui, "a");
      await vi.waitFor(() => expect(frame()).toContain("! 权限回复失败"), { timeout: 3000 });
      expect(frame()).toContain("需要确认");
      respond.mockRestore();
      await press(ui, "a");
      await vi.waitFor(() => expect(frame()).not.toContain("需要确认"), { timeout: 8000 });
    } finally {
      ui.unmount();
      await session.endEnsemble().catch(() => undefined);
      await session.close();
    }
  }, 30_000);

  it("一次 Enter 只调用一次 enqueueInput，Turn 结束后也只有一条插话", async () => {
    let release: (script: FakeScript) => void = () => undefined;
    const gate = new Promise<FakeScript>((resolve) => {
      release = resolve;
    });
    const { runtime, session } = await ensembleRuntime(gate);
    const ui = render(createElement(App, { session, runtime, env: ENV, inline: false }));
    const frame = () => strip(ui.lastFrame() ?? "");
    currentFrame = frame;
    const text = "只发一次的私信";
    try {
      await settle(() => frame().includes("fake-1"));
      await enter(ui, "/ensemble 校验订单");
      await vi.waitFor(() => expect(frame()).toContain("等待确认：echo ok"), { timeout: 8000 });
      await enter(ui, "/ensemble board");
      await settle(() => frame().includes("全部"));
      await keys(ui, "\x1b[Z", "\x1b[B", "\r");
      await settle(() => frame().includes("指挥 → @orders · #3"));
      await vi.waitFor(() => expect(frame()).toContain("需要确认"), { timeout: 8000 });
      const child =
        replaySessionView(session.durableEvents()).ensemble?.members.find(
          (m) => m.name === "orders",
        )?.childSessionId ?? "";
      const member = await runtime.resumeSession(child);
      const enqueue = vi.spyOn(member, "enqueueInput");
      await press(ui, "a");
      await press(ui, text);
      await vi.waitFor(() => expect(frame()).toContain(text), { timeout: 3000 });
      await press(ui, "\r");
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1), { timeout: 3000 });
      // 等这条私信落定：要么仍在待发列表，要么已在 shell 结束后的安全点 1 消费成 message.user；
      // 同一次 Enter 若重复 enqueue，这里及 Turn 结束后仍会暴露两次调用
      await vi.waitFor(
        async () => {
          const pending = await member.pendingInputs();
          const inPending = pending.items.some((i) => i.text.includes(text));
          const logged = member
            .durableEvents()
            .some((e) => e.type === "message.user" && JSON.stringify(e.payload).includes(text));
          expect(inPending || logged).toBe(true);
        },
        { timeout: 3000 },
      );
      expect(enqueue).toHaveBeenCalledTimes(1);
      release(stopText("orders 完成"));
      await vi.waitFor(
        () => {
          const n = member
            .durableEvents()
            .filter(
              (e) => e.type === "message.user" && JSON.stringify(e.payload).includes(text),
            ).length;
          expect(n).toBe(1);
        },
        { timeout: 8000 },
      );
      await vi.waitFor(
        () => expect(member.durableEvents().some((e) => e.type === "turn.completed")).toBe(true),
        { timeout: 8000 },
      );
      const n = member
        .durableEvents()
        .filter(
          (e) => e.type === "message.user" && JSON.stringify(e.payload).includes(text),
        ).length;
      expect(n).toBe(1);
      expect(enqueue).toHaveBeenCalledTimes(1);
    } finally {
      release(stopText("orders 完成"));
      ui.unmount();
      await session.endEnsemble().catch(() => undefined);
      await session.close();
    }
  }, 30_000);
});

describe("帖子送达块在完整对话块表里", () => {
  it("transcriptBlocks 把 ensembleRecipient 传给条目布局", () => {
    const view = createSessionView();
    const entry = {
      kind: "user",
      key: "u1",
      seq: 1,
      content: [
        { type: "text", text: '<ensemble-post n="2" from="orders">\n好\n</ensemble-post>' },
      ],
      ensemble: { postNumber: 2, from: "orders", fromKind: "member" },
    } as unknown as ViewEntry;
    const blocks = transcriptBlocks({
      welcome: [],
      notices: [],
      frozen: [],
      entries: [entry],
      hide: () => false,
      live: view,
      clientLines: [],
      ascii: false,
      ensembleRecipient: "@users",
    });
    const lines = blocks.flatMap((b) => b.layout(80)).map((l) => l.text);
    expect(lines).toContain("│ @orders → @users · #2");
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
          model: { provider: "fake", model: "m1" },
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
          model: { provider: "fake", model: "m1" },
          content: [{ type: "text", text: "继续调度成员" }],
          toolCalls: [],
          finishReason: "stop",
        },
      },
    ]);
    const blocks = transcriptBlocks({
      welcome: [],
      notices: [],
      frozen: [],
      entries: view.entries,
      hide: () => false,
      live: view,
      clientLines: [],
      ascii: false,
    });
    const text = blocks
      .flatMap((b) => b.layout(80))
      .map((l) => l.text)
      .join("\n");
    expect(text).not.toContain("All ensemble members are waiting or paused");
    expect(text).toContain("继续调度成员");
    expect(text).toContain("│ Runtime → 指挥 · #1");
    expect(text).toContain("│ @maestro 旧日志提醒");
  });
});
