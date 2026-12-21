/**
 * 外部 agent 会话的只还原文件与每轮改动（ADR-0138 2026-12-22 修订 §5）。
 *
 * 依据只有日志里已有的 `external.update`：原生工具 `tool_call` / `tool_call_update` 携带的
 * `diff`（`path`、`oldText?`、`newText`）。还原从最新的一次改动往前逐条撤销：当前内容里
 * `newText` 必须恰好出现一次，替换回 `oldText`；没有 `oldText` 的新建文件只在当前内容等于
 * `newText` 时删除。不满足就记 `skipped`，不猜测。整份 diff 与片段 diff 走同一条规则。
 */
import { fsErrorCode, type Platform } from "../platform/index.js";
import { externalRecord, normalizeExternalPath } from "../protocol/external-update.js";
import {
  lineDiff,
  type DurableEvent,
  type RewindFile,
  type RewindTarget,
  type SessionRewoundPayload,
  type TurnChangeDiff,
  type TurnChangeFile,
  type TurnChanges,
  type UntrackedCallCount,
  type UntrackedCallKind,
} from "../protocol/index.js";

/** 内容对不上记录的改动时的原因；与界面现有的「已在外部修改」同词 */
const EXTERNAL_EDIT_MISMATCH = "已在外部修改";

export interface ExternalEdit {
  /** 这次改动完成时所在事件的 seq（排序依据） */
  seq: number;
  /** 所属轮次：之前最近一条 message.user 的 seq */
  round: number;
  path: string;
  /** 仅替换工作区根的别名，保留根内路径供 lstat 逐级检查。 */
  workspaceAlias?: { from: string; to: string };
  key: string;
  /** 缺省表示新建文件 */
  oldText?: string | undefined;
  newText: string;
}

interface ExternalUntrackedCall {
  seq: number;
  round: number;
  kind: UntrackedCallKind;
}

interface RawDiff {
  path: string;
  oldText?: string | undefined;
  newText: string;
}

interface ToolCallState {
  firstSeq: number;
  round: number;
  kind?: string | undefined;
  diffs?: RawDiff[] | undefined;
  completed: boolean;
  /** 同一调用的多份越界 diff 只计一次，范围内的仍逐份收集。 */
  outside: boolean;
}

function updateDiffs(update: Record<string, unknown>): RawDiff[] | undefined {
  if (!Array.isArray(update.content)) return undefined;
  const diffs = update.content.flatMap((item: unknown): RawDiff[] => {
    const entry = externalRecord(item);
    if (entry?.type !== "diff" || typeof entry.path !== "string") return [];
    if (
      !entry.path.trim() ||
      typeof entry.newText !== "string" ||
      (entry.oldText != null && typeof entry.oldText !== "string")
    )
      return [];
    return [
      {
        path: entry.path,
        ...(typeof entry.oldText === "string" ? { oldText: entry.oldText } : {}),
        newText: entry.newText,
      },
    ];
  });
  return diffs.length > 0 ? diffs : undefined;
}

/** `file://` 与 `/C:/...` 形式（agy 实测）归一成本机绝对路径；相对路径按会话目录解析。 */
export function normalizeExternalDiffPath(raw: string, cwd: string, platform: Platform): string {
  let path = raw;
  if (/^file:\/\//i.test(path)) {
    const stripped = path.replace(/^file:\/\/(localhost)?/i, "");
    try {
      path = decodeURIComponent(stripped);
    } catch {
      path = stripped;
    }
  }
  return platform.paths.resolve(cwd, normalizeExternalPath(path));
}

/** ACP kind → 未追踪调用类别；只读类不计（与普通会话只计改动类调用同一口径）。 */
function untrackedKind(kind: string | undefined): UntrackedCallKind | undefined {
  switch (kind) {
    case "execute":
      return "shell";
    case "fetch":
      return "network";
    case "edit":
    case "delete":
    case "move":
      return "other";
    default:
      return undefined;
  }
}

/**
 * 从日志里收集原生改动。同一工具调用的多次更新取完成前最后一份 diff；改动与未追踪调用都只计已完成的调用。
 * `excludeUndone` 时去掉已被之后的只还原文件撤销（restored / deleted）的改动。
 */
export function collectExternalChanges(
  events: readonly DurableEvent[],
  projectCwd: string,
  platform: Platform,
  excludeUndone = true,
): { edits: ExternalEdit[]; untracked: ExternalUntrackedCall[]; rounds: number[] } {
  const linked = new Set(
    events.flatMap((event) =>
      event.type === "tool.started" && event.payload.externalToolCallId !== undefined
        ? [event.payload.externalToolCallId]
        : [],
    ),
  );
  const calls = new Map<string, ToolCallState>();
  const rounds: number[] = [];
  let edits: ExternalEdit[] = [];
  let round = 0;
  const { paths } = platform;
  const created = events[0]?.type === "session.created" ? events[0].payload : undefined;
  const workspace = created?.workspaceRoot ?? projectCwd;
  let directory = created?.cwd ?? projectCwd;
  // ACP 可收到带链接或 Windows 短路径的执行目录，日志和界面保留原拼写。
  const inWorkspace = paths.isWithin(workspace, projectCwd);
  const alias = inWorkspace && !paths.isWithin(workspace, directory) ? directory : undefined;
  const workspaceAlias =
    alias === undefined
      ? undefined
      : {
          from: paths.resolve(alias, paths.relative(projectCwd, workspace)),
          to: workspace,
        };
  let worktree: string | undefined;
  for (const event of events) {
    if (event.type === "session.config_changed" && event.payload.worktree !== undefined) {
      // current 是工作树中对应的执行目录，项目从子目录打开时需映射回工作区根。
      directory = event.payload.worktree.current;
      worktree = inWorkspace
        ? paths.resolve(directory, paths.relative(projectCwd, workspace))
        : directory;
      continue;
    }
    if (event.type === "message.user") {
      if (event.payload.steer === true) continue;
      round = event.seq;
      rounds.push(round);
      continue;
    }
    if (event.type === "session.rewound" && event.payload.mode === "files") {
      if (!excludeUndone) continue;
      const undone = new Set(
        event.payload.files
          .filter((file) => file.result === "restored" || file.result === "deleted")
          .map((file) => platform.paths.canonicalize(file.path)),
      );
      const target = event.payload.targetSeq;
      edits = edits.filter((edit) => edit.seq <= target || !undone.has(edit.key));
      continue;
    }
    if (event.type !== "external.update") continue;
    const update = event.payload.update;
    const kind = update.sessionUpdate;
    if (kind !== "tool_call" && kind !== "tool_call_update") continue;
    const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (id === undefined || linked.has(id)) continue;
    let state = calls.get(id);
    if (state === undefined) {
      state = { firstSeq: event.seq, round, completed: false, outside: false };
      calls.set(id, state);
    }
    if (state.completed) continue;
    if (typeof update.kind === "string") state.kind = update.kind;
    const diffs = updateDiffs(update);
    if (diffs !== undefined) state.diffs = diffs;
    if (update.status !== "completed") continue;
    state.completed = true;
    if (state.diffs === undefined) continue;
    for (const diff of state.diffs) {
      const path = normalizeExternalDiffPath(diff.path, directory, platform);
      const viaAlias = alias !== undefined && paths.isWithin(alias, path);
      if (
        !viaAlias &&
        !paths.isWithin(workspace, path) &&
        (worktree === undefined || !paths.isWithin(worktree, path))
      ) {
        state.outside = true;
        continue;
      }
      edits.push({
        seq: event.seq,
        round: state.round,
        path,
        ...(viaAlias && workspaceAlias !== undefined ? { workspaceAlias } : {}),
        key: paths.canonicalize(path),
        ...(diff.oldText !== undefined ? { oldText: diff.oldText } : {}),
        newText: diff.newText,
      });
    }
  }
  const untracked: ExternalUntrackedCall[] = [];
  for (const state of calls.values()) {
    if (!state.completed || (state.diffs !== undefined && !state.outside)) continue;
    const category = state.outside ? "other" : untrackedKind(state.kind);
    if (category === undefined) continue;
    untracked.push({ seq: state.firstSeq, round: state.round, kind: category });
  }
  return { edits, untracked, rounds };
}

const KIND_ORDER: readonly UntrackedCallKind[] = ["shell", "network", "other"];

function countExternalUntracked(calls: readonly ExternalUntrackedCall[]): {
  total: number;
  byKind: UntrackedCallCount[];
} {
  const counts = new Map<UntrackedCallKind, number>();
  for (const call of calls) counts.set(call.kind, (counts.get(call.kind) ?? 0) + 1);
  return {
    total: calls.length,
    byKind: KIND_ORDER.flatMap((kind) => {
      const count = counts.get(kind);
      return count === undefined ? [] : [{ kind, count }];
    }),
  };
}

/** 按路径分组，组内按时间顺序 */
function groupByPath(edits: readonly ExternalEdit[]): Map<string, ExternalEdit[]> {
  const groups = new Map<string, ExternalEdit[]>();
  for (const edit of edits) {
    const list = groups.get(edit.key) ?? [];
    list.push(edit);
    groups.set(edit.key, list);
  }
  return groups;
}

/** 逆序撤销一组改动；对不上时返回 undefined。content 为 null 表示文件应被删除。 */
export function undoExternalEdits(
  current: string | null,
  edits: readonly ExternalEdit[],
): { content: string | null } | undefined {
  let content = current;
  for (const edit of [...edits].reverse()) {
    if (edit.oldText === undefined) {
      if (content !== edit.newText) return undefined;
      content = null;
      continue;
    }
    if (content === null) return undefined;
    if (edit.newText === "") {
      if (content !== "") return undefined;
      content = edit.oldText;
      continue;
    }
    const index = content.indexOf(edit.newText);
    if (index < 0 || content.includes(edit.newText, index + 1)) return undefined;
    content = content.slice(0, index) + edit.oldText + content.slice(index + edit.newText.length);
  }
  return { content };
}

async function readCurrent(
  platform: Platform,
  edit: ExternalEdit,
): Promise<{ path: string; content: string } | null> {
  const { paths } = platform;
  const alias = edit.workspaceAlias;
  let path = edit.path;
  try {
    if (alias) {
      if (!paths.equals(await platform.resolveReal(alias.from), alias.to)) return null;
      path = paths.resolve(alias.to, paths.relative(alias.from, path));
    }
    if ((await platform.fs.lstat(path)).type !== "file") return null;
    for (
      let dir = platform.paths.dirname(path);
      dir !== platform.paths.dirname(dir);
      dir = platform.paths.dirname(dir)
    ) {
      if ((await platform.fs.lstat(dir)).type === "symlink") return null;
    }
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      await platform.fs.readFile(path),
    );
    return { path, content };
  } catch (error) {
    if (fsErrorCode(error) === "ENOENT" || error instanceof TypeError) return null;
    throw error;
  }
}

/** targetSeq 之后的有效改动，按文件给出还原预览。 */
export async function externalRewindFiles(
  edits: readonly ExternalEdit[],
  targetSeq: number,
  platform: Platform,
): Promise<RewindFile[]> {
  const files: RewindFile[] = [];
  for (const list of groupByPath(edits.filter((edit) => edit.seq > targetSeq)).values()) {
    const first = list[0];
    if (!first) continue;
    const { path } = first;
    let undone: { content: string | null } | undefined;
    try {
      const current = await readCurrent(platform, first);
      undone = undoExternalEdits(current?.content ?? null, list);
    } catch {
      undone = undefined;
    }
    files.push({
      path,
      action: undone === undefined ? "untracked" : undone.content === null ? "delete" : "restore",
      ...(undone === undefined ? { reason: EXTERNAL_EDIT_MISMATCH } : {}),
      external: false,
    });
  }
  return files;
}

/** 执行还原；跳过的路径不改动。 */
export async function restoreExternalFiles(
  edits: readonly ExternalEdit[],
  targetSeq: number,
  platform: Platform,
): Promise<SessionRewoundPayload["files"]> {
  const results: SessionRewoundPayload["files"] = [];
  for (const list of groupByPath(edits.filter((edit) => edit.seq > targetSeq)).values()) {
    const first = list[0];
    if (!first) continue;
    const { path } = first;
    try {
      if (!platform.paths.isAbsolute(path)) throw new Error("检查点路径不是绝对路径");

      const current = await readCurrent(platform, first);
      const undone = undoExternalEdits(current?.content ?? null, list);
      if (!current || undone === undefined) {
        results.push({ path, result: "skipped", reason: EXTERNAL_EDIT_MISMATCH });
        continue;
      }
      if (undone.content === null) {
        await platform.fs.unlink(current.path);
        results.push({ path, result: "deleted" });
      } else {
        await platform.fs.writeFile(current.path, undone.content);
        results.push({ path, result: "restored" });
      }
    } catch (error) {
      results.push({
        path,
        result: "failed",
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return results;
}

/** 一轮里某个文件的改动与差异；多次编辑的差异按顺序拼接并标为约数。 */
function externalTurnFile(list: readonly ExternalEdit[]): {
  file: Omit<TurnChangeFile, "external">;
  diff: TurnChangeDiff;
} {
  const first = list[0];
  let added = 0;
  let removed = 0;
  let approximate = list.length > 1;
  const parts: string[] = [];
  for (const edit of list) {
    const result = lineDiff(edit.oldText ?? "", edit.newText);
    added += result.added;
    removed += result.removed;
    if (result.approximate) approximate = true;
    if (result.diff) parts.push(result.diff);
  }
  return {
    file: {
      path: first?.path ?? "",
      status: first?.oldText === undefined ? "added" : "modified",
      added,
      removed,
      ...(approximate ? { approximate: true } : {}),
      restorable: true,
    },
    diff: { diff: parts.join("\n"), ...(approximate ? { approximate: true } : {}) },
  };
}

/** 每轮的原生改动：展示这一轮做过的全部改动，撤销后由 reverted 标记，仍然列出。 */
function externalRounds(
  events: readonly DurableEvent[],
  cwd: string,
  platform: Platform,
): Map<number, { files: Map<string, ExternalEdit[]>; untracked: ExternalUntrackedCall[] }> {
  const { edits, untracked, rounds } = collectExternalChanges(events, cwd, platform, false);
  const out = new Map<
    number,
    { files: Map<string, ExternalEdit[]>; untracked: ExternalUntrackedCall[] }
  >();
  for (const seq of rounds) out.set(seq, { files: new Map(), untracked: [] });
  for (const edit of edits) {
    const round = out.get(edit.round);
    if (round === undefined) continue;
    const list = round.files.get(edit.key) ?? [];
    list.push(edit);
    round.files.set(edit.key, list);
  }
  for (const call of untracked) out.get(call.round)?.untracked.push(call);
  return out;
}

function mergeByKind(
  a: readonly UntrackedCallCount[] | undefined,
  b: readonly UntrackedCallCount[],
): UntrackedCallCount[] {
  const out = (a ?? []).map((item) => ({ ...item }));
  for (const item of b) {
    const found = out.find((entry) => entry.kind === item.kind);
    if (found) found.count += item.count;
    else out.push({ ...item });
  }
  return out;
}

/** 普通会话口径的回退目标（Nocturne 经 MCP 执行的工具）加上原生改动。同一路径以检查点为准。 */
export async function withExternalRewindTargets(
  base: readonly RewindTarget[],
  events: readonly DurableEvent[],
  cwd: string,
  platform: Platform,
): Promise<RewindTarget[]> {
  const { edits, untracked } = collectExternalChanges(events, cwd, platform);
  const out: RewindTarget[] = [];
  for (const target of base) {
    const known = new Set(target.files.map((file) => platform.paths.canonicalize(file.path)));
    const extra = (await externalRewindFiles(edits, target.seq, platform)).filter(
      (file) => !known.has(platform.paths.canonicalize(file.path)),
    );
    const calls = countExternalUntracked(untracked.filter((call) => call.seq > target.seq));
    out.push({
      ...target,
      files: [...target.files, ...extra],
      untrackedCalls: target.untrackedCalls + calls.total,
      untrackedByKind: mergeByKind(target.untrackedByKind, calls.byKind),
    });
  }
  return out;
}

/** 只还原文件：先按检查点还原，再按 diff 逆向撤销其余路径。 */
export async function restoreExternalSessionFiles(
  checkpointResults: SessionRewoundPayload["files"],
  events: readonly DurableEvent[],
  cwd: string,
  targetSeq: number,
  platform: Platform,
): Promise<SessionRewoundPayload["files"]> {
  const known = new Set(checkpointResults.map((file) => platform.paths.canonicalize(file.path)));
  const { edits } = collectExternalChanges(events, cwd, platform);
  const rest = await restoreExternalFiles(
    edits.filter((edit) => !known.has(edit.key)),
    targetSeq,
    platform,
  );
  return [...checkpointResults, ...rest];
}

/** 每轮改动：普通口径结果并入原生改动，按 seq 排序。 */
export function withExternalTurnChanges(
  base: readonly TurnChanges[],
  events: readonly DurableEvent[],
  cwd: string,
  platform: Platform,
): TurnChanges[] {
  const bySeq = new Map(base.map((turn) => [turn.seq, { ...turn, files: [...turn.files] }]));
  for (const [seq, round] of externalRounds(events, cwd, platform)) {
    const calls = countExternalUntracked(round.untracked);
    if (round.files.size === 0 && calls.total === 0) continue;
    const turn = bySeq.get(seq) ?? {
      seq,
      files: [],
      untrackedCalls: 0,
      untrackedByKind: [],
    };
    const known = new Set(turn.files.map((file) => platform.paths.canonicalize(file.path)));
    for (const [key, list] of round.files) {
      if (known.has(key)) continue;
      turn.files.push({ ...externalTurnFile(list).file, external: false });
    }
    turn.untrackedCalls += calls.total;
    turn.untrackedByKind = mergeByKind(turn.untrackedByKind, calls.byKind);
    if (turn.reverted === undefined) {
      const reverted = events.findLast(
        (e) =>
          e.type === "session.rewound" &&
          e.payload.mode === "files" &&
          e.payload.targetSeq <= seq &&
          e.seq > seq,
      );
      if (reverted?.type === "session.rewound")
        turn.reverted = { seq: reverted.seq, files: reverted.payload.files };
    }
    bySeq.set(seq, turn);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** 某一轮某个文件的原生改动差异 */
export function externalTurnDiff(
  events: readonly DurableEvent[],
  cwd: string,
  platform: Platform,
  seq: number,
  path: string,
): TurnChangeDiff | undefined {
  const list = externalRounds(events, cwd, platform)
    .get(seq)
    ?.files.get(platform.paths.canonicalize(path));
  return list === undefined ? undefined : externalTurnFile(list).diff;
}
