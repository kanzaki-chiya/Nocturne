import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { removeTempDirs } from "../../../scripts/test/process-cleanup.mjs";
import { createPlatform } from "../src/index.js";
import type { DurableEvent } from "../src/protocol/index.js";
import {
  collectExternalChanges,
  externalRewindFiles,
  normalizeExternalDiffPath,
  restoreExternalFiles,
  restoreExternalSessionFiles,
  undoExternalEdits,
  withExternalTurnChanges,
  type ExternalEdit,
} from "../src/session/external-changes.js";

const platform = createPlatform();
const roots: string[] = [];
afterEach(async () => {
  await removeTempDirs(roots.splice(0));
});

async function workspace(): Promise<string> {
  const root = await platform.resolveReal(
    await mkdtemp(path.join(tmpdir(), "nct-external-changes-")),
  );
  roots.push(root);
  await mkdir(path.join(root, "ws"));
  return path.join(root, "ws");
}

function acpPath(file: string): string {
  return process.platform === "win32" && path.isAbsolute(file)
    ? "/" + file.replaceAll("\\", "/")
    : file;
}

let seq = 0;
function user(): DurableEvent {
  seq += 1;
  return {
    seq,
    type: "message.user",
    time: "",
    sessionId: "s",
    payload: { messageId: "m" + String(seq), content: [{ type: "text", text: "go" }] },
  } as unknown as DurableEvent;
}
function update(fields: Record<string, unknown>): DurableEvent {
  seq += 1;
  return {
    seq,
    type: "external.update",
    time: "",
    sessionId: "s",
    payload: { recipe: "antigravity", update: fields },
  } as unknown as DurableEvent;
}
/** 一次原生编辑：tool_call 后 tool_call_update(completed) 带 diff */
function edit(id: string, file: string, newText: string, oldText?: string): DurableEvent[] {
  return [
    update({ sessionUpdate: "tool_call", toolCallId: id, kind: "edit", status: "in_progress" }),
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      status: "completed",
      content: [
        {
          type: "diff",
          path: acpPath(file),
          ...(oldText === undefined ? {} : { oldText }),
          newText,
        },
      ],
    }),
  ];
}
const editOf = (fields: Partial<ExternalEdit> & { newText: string }): ExternalEdit => ({
  seq: 1,
  round: 0,
  path: "x",
  key: "x",
  ...fields,
});

describe("外部会话的逆向替换（ADR-0138 2026-12-22 修订 §5）", () => {
  it("整份 diff 与片段 diff 走同一条规则", () => {
    expect(
      undoExternalEdits("a\nB\nc\n", [editOf({ oldText: "a\nb\nc\n", newText: "a\nB\nc\n" })]),
    ).toEqual({ content: "a\nb\nc\n" });
    expect(undoExternalEdits("a\nB\nc\n", [editOf({ oldText: "b", newText: "B" })])).toEqual({
      content: "a\nb\nc\n",
    });
  });

  it("同一文件多次编辑按逆序撤销", () => {
    const edits = [
      editOf({ seq: 1, oldText: "one", newText: "two" }),
      editOf({ seq: 2, oldText: "two", newText: "three" }),
    ];
    expect(undoExternalEdits("x three y", edits)).toEqual({ content: "x one y" });
    // 顺序反过来就对不上：第一步找不到 two
    expect(undoExternalEdits("x three y", [...edits].reverse())).toBeUndefined();
  });

  it("newText 不唯一、找不到或新建文件被改过时对不上", () => {
    expect(undoExternalEdits("B B", [editOf({ oldText: "b", newText: "B" })])).toBeUndefined();
    expect(undoExternalEdits("BB", [editOf({ oldText: "b", newText: "B" })])).toBeUndefined();
    expect(undoExternalEdits("other", [editOf({ oldText: "b", newText: "B" })])).toBeUndefined();
    expect(undoExternalEdits("new\nmore\n", [editOf({ newText: "new\n" })])).toBeUndefined();
    expect(undoExternalEdits("new\n", [editOf({ newText: "new\n" })])).toEqual({ content: null });
    expect(undoExternalEdits(null, [editOf({ oldText: "a", newText: "b" })])).toBeUndefined();
  });

  it("agy 的 /C:/ 形式与 file:// 归一成本机路径", () => {
    const cwd = process.platform === "win32" ? "C:\\work" : "/work";
    const absolute = path.join(cwd, "dir", "a.txt");
    expect(normalizeExternalDiffPath(acpPath(absolute), cwd, platform)).toBe(absolute);
    expect(normalizeExternalDiffPath(pathToFileURL(absolute).href, cwd, platform)).toBe(absolute);
    expect(normalizeExternalDiffPath("dir/a.txt", cwd, platform)).toBe(absolute);
  });
});

describe("外部会话的只还原文件与每轮改动", () => {
  it("混合调用只保留工作区内的 diff，同前缀兄弟目录与越界路径合计一次 other", async () => {
    const ws = await workspace();
    const inside = path.join(ws, "a b.txt");
    const uri = pathToFileURL(inside).href.replace(
      /\/([A-Za-z]):\//,
      (_, drive: string) =>
        `/${drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase()}:/`,
    );
    const first = user();
    const events = [
      first,
      update({
        sessionUpdate: "tool_call",
        toolCallId: "mixed",
        kind: "execute",
        status: "completed",
        content: [uri, acpPath(path.join(ws + "2", "b.txt")), "../outside.txt"].map((file) => ({
          type: "diff",
          path: file,
          newText: "new",
        })),
      }),
    ];
    const [turn] = withExternalTurnChanges([], events, ws, platform);
    expect(turn?.files.map((file) => platform.paths.canonicalize(file.path))).toEqual([
      platform.paths.canonicalize(inside),
    ]);
    expect(turn?.untrackedCalls).toBe(1);
    expect(turn?.untrackedByKind).toEqual([{ kind: "other", count: 1 }]);
  });

  it("按改动当时的工作树解析相对路径，保留原工作区并排除当时未启用的工作树", async () => {
    const ws = await workspace();
    const cwd = path.join(ws, "src");
    const tree = path.join(path.dirname(ws), "branch");
    const branchCwd = path.join(tree, "src");
    await mkdir(branchCwd, { recursive: true });
    const local = path.join(branchCwd, "local.txt");
    const peer = path.join(tree, "peer.txt");
    const original = path.join(ws, "original.txt");
    const outside = path.join(tree, "outside.txt");
    for (const file of [local, peer, original, outside]) await writeFile(file, "new");
    const events: DurableEvent[] = [
      {
        seq: ++seq,
        type: "session.created",
        time: "",
        sessionId: "s",
        payload: {
          cwd,
          workspaceRoot: ws,
          formatVersion: 1,
          nocturneVersion: "test",
          model: { provider: "fixture", model: "test" },
          permissionPreset: "default",
        },
      },
    ];
    const first = user();
    events.push(first, ...edit("before", outside, "new"), {
      seq: ++seq,
      type: "session.config_changed",
      time: "",
      sessionId: "s",
      payload: { worktree: { previous: cwd, current: branchCwd } },
    });
    const second = user();
    events.push(
      second,
      ...edit("local", "local.txt", "new", "old"),
      ...edit("peer", peer, "new"),
      ...edit("original", original, "new", "old"),
      {
        seq: ++seq,
        type: "session.config_changed",
        time: "",
        sessionId: "s",
        payload: { worktree: { previous: branchCwd, current: cwd } },
      },
    );
    events.push(user(), ...edit("after", outside, "new"));
    const result = await restoreExternalSessionFiles([], events, cwd, first.seq, platform);
    expect(result).toEqual([
      { path: local, result: "restored" },
      { path: peer, result: "deleted" },
      { path: original, result: "restored" },
    ]);
    expect(await readFile(local, "utf8")).toBe("old");
    expect(await readFile(original, "utf8")).toBe("old");
    expect(await readFile(outside, "utf8")).toBe("new");
    const turns = withExternalTurnChanges([], events, cwd, platform);
    expect(turns.map((turn) => [turn.files.length, turn.untrackedCalls])).toEqual([
      [0, 1],
      [3, 0],
      [0, 1],
    ]);
  });

  it("还原整份与片段改动、删除新建文件，对不上的文件 skipped 且不改动", async () => {
    const ws = await workspace();
    const whole = path.join(ws, "whole.txt");
    const fragment = path.join(ws, "fragment.txt");
    const created = path.join(ws, "created.txt");
    const drifted = path.join(ws, "drifted.txt");
    const duplicated = path.join(ws, "duplicated.txt");
    await writeFile(whole, "1\n2\n3\n");
    await writeFile(fragment, "alpha beta gamma\n");
    await writeFile(created, "fresh\n");
    await writeFile(drifted, "changed by someone else\n");
    await writeFile(duplicated, "X X\n");
    seq = 0;
    const first = user();
    const events = [
      first,
      ...edit("w", whole, "1\n2\n3\n", "1\n2\n"),
      ...edit("f1", fragment, "BETA", "beta"),
      ...edit("f2", fragment, "GAMMA", "gamma"),
      ...edit("c", created, "fresh\n"),
      ...edit("d", drifted, "agent text\n", "original\n"),
      ...edit("x", duplicated, "X", "x"),
    ];
    // 片段编辑后的当前内容
    await writeFile(fragment, "alpha BETA GAMMA\n");
    const { edits } = collectExternalChanges(events, ws, platform);
    const preview = await externalRewindFiles(edits, first.seq, platform);
    const byName = (list: { path: string }[]) =>
      Object.fromEntries(list.map((item) => [path.basename(item.path), item]));
    expect(byName(preview)).toMatchObject({
      "whole.txt": { action: "restore" },
      "fragment.txt": { action: "restore" },
      "created.txt": { action: "delete" },
      "drifted.txt": { action: "untracked", reason: "已在外部修改" },
      "duplicated.txt": { action: "untracked", reason: "已在外部修改" },
    });
    const results = await restoreExternalFiles(edits, first.seq, platform);
    expect(byName(results)).toMatchObject({
      "whole.txt": { result: "restored" },
      "fragment.txt": { result: "restored" },
      "created.txt": { result: "deleted" },
      "drifted.txt": { result: "skipped" },
      "duplicated.txt": { result: "skipped" },
    });
    expect(await readFile(whole, "utf8")).toBe("1\n2\n");
    expect(await readFile(fragment, "utf8")).toBe("alpha beta gamma\n");
    await expect(readFile(created, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(drifted, "utf8")).toBe("changed by someone else\n");
    expect(await readFile(duplicated, "utf8")).toBe("X X\n");
  });

  it("没有完成或没有 diff 的调用不算改动，命令执行按 kind 计入未追踪", async () => {
    const ws = await workspace();
    seq = 0;
    const first = user();
    const events = [
      first,
      update({ sessionUpdate: "tool_call", toolCallId: "r", kind: "read", status: "completed" }),
      update({
        sessionUpdate: "tool_call",
        toolCallId: "e",
        kind: "execute",
        status: "in_progress",
      }),
      update({ sessionUpdate: "tool_call_update", toolCallId: "e", status: "completed" }),
      update({ sessionUpdate: "tool_call", toolCallId: "n", kind: "fetch", status: "completed" }),
      update({
        sessionUpdate: "tool_call",
        toolCallId: "p",
        kind: "edit",
        status: "pending",
        content: [{ type: "diff", path: acpPath(path.join(ws, "p.txt")), newText: "p" }],
      }),
    ];
    const turns = withExternalTurnChanges([], events, ws, platform);
    expect(turns).toEqual([
      {
        seq: first.seq,
        files: [],
        untrackedCalls: 2,
        untrackedByKind: [
          { kind: "shell", count: 1 },
          { kind: "network", count: 1 },
        ],
      },
    ]);
  });

  it("已撤销的改动不再参与下一次还原，每轮改动仍列出并标记已撤销", async () => {
    const ws = await workspace();
    const file = path.join(ws, "a.txt");
    seq = 0;
    const first = user();
    const events: DurableEvent[] = [first, ...edit("1", file, "v1")];
    const second = user();
    events.push(second, ...edit("2", file, "v2", "v1"));
    seq += 1;
    events.push({
      seq,
      type: "session.rewound",
      time: "",
      sessionId: "s",
      payload: {
        targetSeq: second.seq,
        mode: "files",
        files: [{ path: file, result: "restored" }],
      },
    } as unknown as DurableEvent);
    await writeFile(file, "v1");
    const { edits } = collectExternalChanges(events, ws, platform);
    expect(edits.map((item) => item.newText)).toEqual(["v1"]);
    expect(await externalRewindFiles(edits, first.seq, platform)).toMatchObject([
      { action: "delete" },
    ]);
    const turns = withExternalTurnChanges([], events, ws, platform);
    expect(turns.map((turn) => [turn.seq, turn.files.length, turn.reverted?.seq])).toEqual([
      [first.seq, 1, undefined],
      [second.seq, 1, seq],
    ]);
    expect(turns[0]?.files[0]).toMatchObject({ status: "added", added: 1, removed: 0 });
  });
});
