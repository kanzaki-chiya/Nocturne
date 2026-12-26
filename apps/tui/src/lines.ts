/**
 * 把会话内容铺成固定行。普通屏幕模式下 <Static> 已写出的历史交给终端
 * 回滚区，这里只铺活动区；全屏模式下 transcriptBlocks 把整段对话
 * （欢迎区 + 冻结前缀 + 条目 + live）铺成 LineBlock 交给视口按需布局。
 */
import stringWidth from "string-width";
import { shellToolStatus, shellResultLine, shellResultText } from "./background-shell.js";

import type { SessionView, SuiteView, ViewEntry } from "@nocturne/core/protocol";
import {
  inlineFilesOfTool,
  isHiddenToolResult,
  todoItemsFromCompletion,
  subagentRowInfo,
  subagentResultLine,
  subagentApplyLine,
  subagentResultText,
  backgroundToolStatus,
  subagentStartRejected,
  unwrapEnsemblePostText,
  workModeDisplayText,
} from "@nocturne/core/protocol";

import { askedText, questionToolLines } from "./question-format.js";
import {
  goalCheckFailedItems,
  goalCheckFromEntry,
  goalCheckUnavailableReason,
  isGoalUnverified,
} from "./goal-check.js";
import { webFetchSummary } from "./web-fetch.js";
import {
  attachmentLine,
  descriptionLine,
  fileAttachmentLine,
  inlinePageTitle,
  inlinePageVersionSuffix,
} from "./attachment-line.js";
import { diffSummary, layoutDiffRow, parseDiff, toolFileDiffs } from "./diff-format.js";
import { interleaveClient, type ClientLine } from "./client-lines.js";
import { splitInputTokens, userText, fileRefLine } from "./file-refs.js";
import {
  boxSafe,
  formatQuoteLines,
  lastWrapBreak,
  noteItemsFromEntry,
  permissionReviewLine,
  stripControls,
  summarizeToolInput,
  subagentModel,
  tailLines,
  toolHeadlineSegments,
  toolTwoToneSummaryParts,
  truncateLine,
} from "./format.js";
import { renderAssistant } from "./markdown.js";
import { reasoningLabel, type ReasoningMap, type ReasoningPart } from "./reasoning.js";
import {
  ensembleAuthorLabel,
  ensemblePostHead,
  ensembleReadCountText,
  ensembleReadPostsFromOutput,
  toolDisplayName,
} from "./text-format-ensemble.js";
import {
  parseSuiteThreadReport,
  suiteDotColor,
  suiteDotGlyph,
  suiteReportDotTone,
} from "./text-format-suite.js";
import { palettes, type ThemePalette } from "./theme.js";
import { todoHeadline, todoItemRows, todoSnapshotWindow } from "./todo-format.js";
import type { TranscriptItem } from "./components/transcript.js";
import type { LaidLine, LineBlock } from "./viewport.js";

const SAFE = 4;
/** Code Mode 嵌套工具行的缩进（ADR-0137 §7） */
const NESTED_INDENT = "  ";

function budget(width: number): number {
  return Math.max(1, width - SAFE);
}

function paint(text: string, width: number): string {
  return truncateLine(boxSafe(stripControls(text.replace(/\r\n?/g, "\n"))), budget(width), "...");
}

interface WrappedLine {
  text: string;
  /** 自动折行断开的续行（真换行产生的行不标，复制时拼回） */
  continued: boolean;
}

function charWidth(ch: string): number {
  return Math.max(1, stringWidth(ch));
}

function textWidth(text: string): number {
  let used = 0;
  for (const ch of text) used += charWidth(ch);
  return used;
}

export function wrap(text: string, width: number, wordWrap = true): WrappedLine[] {
  const limit = budget(width);
  const flat = stripControls(text.replace(/\r\n?/g, "\n"));
  const out: WrappedLine[] = [];
  for (const part of flat.split("\n")) {
    if (part === "") {
      out.push({ text: "", continued: false });
      continue;
    }
    let line = "";
    let used = 0;
    let continued = false;
    for (const ch of part) {
      const w = charWidth(ch);
      if (w > limit) continue;
      if (used + w > limit && line !== "") {
        const at = wordWrap ? lastWrapBreak(line, { nextWide: stringWidth(ch) >= 2 }) : -1;
        if (at > 0 && at < line.length) {
          out.push({ text: line.slice(0, at), continued });
          continued = true;
          line = line.slice(at);
          used = textWidth(line);
        }
        if (used + w > limit && line !== "") {
          out.push({ text: line, continued });
          continued = true;
          line = "";
          used = 0;
        }
      }
      line += ch;
      used += w;
    }
    out.push({ text: line, continued });
  }
  return out.length > 0 ? out : [{ text: "", continued: false }];
}

function rows(key: string, text: string, width: number, extra?: Partial<LaidLine>): LaidLine[] {
  return wrap(text, width).map((line, i) => ({
    key: `${key}:${i}`,
    text: paint(line.text, width),
    continued: line.continued,
    ...extra,
  }));
}

const DIFF_HEAD = 20;
const DIFF_TAIL = 20;

/** 工具结果里可展示的逐文件 diff（ADR-0035：apply_patch 的 output.files 逐文件渲染） */
function toolDiffs(entry: Extract<ViewEntry, { kind: "tool" }>) {
  return toolFileDiffs(entry.status, entry.result?.output, entry.input);
}

/** 全屏 diff 超过 40 个内容行时折叠为前后各 20 行。 */
function diffLines(
  key: string,
  diff: string,
  width: number,
  ascii: boolean,
  expanded: boolean,
  theme: ThemePalette,
): LaidLine[] {
  const all = parseDiff(diff);
  const folded = !expanded && all.length > DIFF_HEAD + DIFF_TAIL;
  const head =
    folded || (expanded && all.length > DIFF_HEAD + DIFF_TAIL) ? all.slice(0, DIFF_HEAD) : all;
  const tail = folded ? all.slice(all.length - DIFF_TAIL) : expanded ? all.slice(DIFF_HEAD) : [];
  const line = (row: (typeof all)[number], i: number): LaidLine[] =>
    layoutDiffRow(
      `${key}:diff:${i}`,
      row,
      width,
      !ascii && process.env.NO_COLOR === undefined,
      theme,
    );
  const out = head.flatMap(line);
  if (folded || (expanded && all.length > DIFF_HEAD + DIFF_TAIL)) {
    out.push({
      key: `${key}:diff:more`,
      text: folded
        ? `  ${ascii ? "..." : "…"} 还有 ${all.length - head.length - tail.length} 行`
        : `  ${ascii ? "..." : "…"} 单击收起`,
      dim: true,
    });
  }
  out.push(...tail.flatMap((t, i) => line(t, all.length - tail.length + i)));
  return out;
}

interface LayoutOptions {
  backgroundShells?: SessionView["backgroundShells"];
  shellOutputs?: ReadonlyMap<string, string>;
  entries?: readonly ViewEntry[];
  fullscreen?: boolean;
  reasoningExpanded?: ReadonlyMap<string, boolean> | undefined;
  continued?: boolean;
  written?: ReadonlyMap<string, number>;
  /** 帖子送达头部的接收者：指挥会话为「指挥」，成员会话为 `@name` */
  ensembleRecipient?: string | undefined;
  /** 组曲视图：用于汇报行匹配线程标题与当前状态点色调 */
  suite?: SuiteView | undefined;
}

export function layoutEntry(
  entry: TranscriptItem,
  width: number,
  ascii: boolean,
  parts: ReasoningMap = new Map(),
  now = Date.now(),
  expanded = false,
  diffExpanded = false,
  theme: ThemePalette = palettes.dark,
  options: LayoutOptions = {},
): LaidLine[] {
  if (entry.kind === "tool" && isHiddenToolResult(entry.status, entry.result?.error?.code)) {
    return [];
  }
  // ADR-0137：Code Mode 嵌套调用按普通工具行排版，整体缩进到所属 execute 之下
  if (entry.kind === "tool" && entry.parentCallId !== undefined) {
    const nested = { ...entry, parentCallId: undefined };
    return layoutEntry(
      nested,
      Math.max(1, width - NESTED_INDENT.length),
      ascii,
      parts,
      now,
      expanded,
      diffExpanded,
      theme,
      options,
    ).map((line) => ({
      ...line,
      text: `${NESTED_INDENT}${line.text}`,
      ...(line.segments !== undefined
        ? { segments: [{ text: NESTED_INDENT }, ...line.segments] }
        : {}),
      copyIndent: (line.copyIndent ?? 0) + NESTED_INDENT.length,
    }));
  }
  const out = layoutEntryBody(
    entry,
    width,
    ascii,
    parts,
    now,
    expanded,
    diffExpanded,
    theme,
    options,
  );
  if (entry.kind === "user" || entry.kind === "tool") {
    for (const description of entry.descriptions ?? []) {
      const index = description.attachmentRef.index;
      const id = `description:${entry.key}:${index}`;
      const anchor = `${entry.key}:description:${index}`;
      const open = options.reasoningExpanded?.get(id) ?? expanded;
      const att = (entry.kind === "user" ? entry.attachments : entry.result?.attachments)?.[index];
      out.push(
        ...rows(
          anchor,
          `  ${descriptionLine(description, att)}${options.fullscreen ? (open ? " • 单击收起" : " • 单击展开") : ""}`,
          width,
          { dim: true, ...(options.fullscreen ? { toggle: { id, anchor: `${anchor}:0` } } : {}) },
        ),
      );
      if (open) out.push(...reasoningBody(anchor, description.text, width));
    }
  }
  return out;
}

function layoutEntryBody(
  entry: TranscriptItem,
  width: number,
  ascii: boolean,
  parts: ReasoningMap = new Map(),
  now = Date.now(),
  expanded = false,
  diffExpanded = false,
  theme: ThemePalette = palettes.dark,
  options: LayoutOptions = {},
): LaidLine[] {
  const dot = ascii ? "*" : "•";
  const prompt = ascii ? ">" : "›";
  switch (entry.kind) {
    case "user": {
      if (entry.backgroundShell) {
        const id = `shell:${entry.key}`;
        const open = options.reasoningExpanded?.get(id) ?? false;
        return [
          ...rows(
            entry.key,
            shellResultLine(entry, options.entries ?? [], options.backgroundShells),
            width,
            { color: theme.secondary, toggle: { id, anchor: `${entry.key}:0` } },
          ),
          ...(open ? rows(`${entry.key}:body`, shellResultText(userText(entry)), width) : []),
        ];
      }
      if (entry.subagent) {
        const id = `subagent:${entry.key}`;
        const open = options.reasoningExpanded?.get(id) ?? false;
        return [
          ...rows(entry.key, `子代理结果 · ${subagentResultLine(entry.subagent)}`, width, {
            color: theme.secondary,
            toggle: { id, anchor: `${entry.key}:0` },
          }),
          ...(open
            ? rows(
                `${entry.key}:body`,
                `${entry.subagent.changes?.files.map((file) => `${file.path}${file.additions === undefined ? "" : ` +${file.additions} −${file.deletions ?? 0}`}`).join("\n") ?? ""}\n${subagentResultText(userText(entry), entry.subagent.changes !== undefined)}`,
                width,
              )
            : []),
        ];
      }
      if (entry.suiteReport !== undefined) {
        const report = entry.suiteReport;
        const parsed = parseSuiteThreadReport(userText(entry));
        const thread = options.suite?.threads.find((t) => t.threadId === report.threadId);
        const title = stripControls(thread?.title ?? parsed?.title ?? report.threadId);
        const summaryLine = stripControls(parsed?.line ?? thread?.lastReportLine ?? "");
        const body = stripControls(parsed?.body ?? userText(entry));
        const tone = suiteReportDotTone(report.status, thread);
        const dot = suiteDotGlyph(tone, ascii);
        const dotColor = suiteDotColor(tone, theme);
        const ellipsis = ascii ? "..." : "…";
        const inner = budget(width);
        const dotPart = `${dot} `;
        const titleBudget = Math.max(4, inner - stringWidth(dotPart));
        const shownTitle = truncateLine(boxSafe(title), titleBudget, ellipsis);
        const lineRoom = inner - stringWidth(dotPart) - stringWidth(shownTitle) - 2;
        const shownLine =
          summaryLine !== "" && lineRoom > 0
            ? truncateLine(boxSafe(summaryLine), lineRoom, ellipsis)
            : "";
        const id = `suite-report:${entry.key}`;
        const open = options.fullscreen === true && (options.reasoningExpanded?.get(id) ?? false);
        const headerLine: LaidLine = {
          key: `${entry.key}:0`,
          text: `${dotPart}${shownTitle}${shownLine !== "" ? `  ${shownLine}` : ""}`,
          segments: [
            { text: dotPart, color: dotColor },
            { text: shownTitle, bold: true },
            ...(shownLine !== "" ? [{ text: `  ${shownLine}`, dim: true }] : []),
          ],
          ...(options.fullscreen === true ? { toggle: { id, anchor: `${entry.key}:0` } } : {}),
        };
        return [headerLine, ...(open && body !== "" ? rows(`${entry.key}:body`, body, width) : [])];
      }
      if (entry.ensemble !== undefined) {
        const bar = ascii ? "| " : "│ ";
        const head = `${ensembleAuthorLabel(entry.ensemble.from, entry.ensemble.fromKind)} → ${options.ensembleRecipient ?? "指挥"} · #${entry.ensemble.postNumber}`;
        const body = stripControls(unwrapEnsemblePostText(userText(entry)));
        const barred = (key: string, text: string, extra: Partial<LaidLine>): LaidLine[] =>
          wrap(text, Math.max(1, budget(width) - 2)).map((line, i) => ({
            key: `${key}:${i}`,
            text: `${bar}${line.text}`,
            continued: line.continued,
            copyIndent: bar.length,
            segments: [
              { text: bar, color: theme.accent },
              { text: line.text, ...(extra.dim === true ? { dim: true } : {}) },
            ],
          }));
        return [...barred(`${entry.key}:h`, head, { dim: true }), ...barred(entry.key, body, {})];
      }
      const quoteLines =
        entry.quotes && entry.quotes.length > 0
          ? formatQuoteLines(entry.quotes, {
              maxWidth: budget(width),
              ascii,
              safeBox: true,
            }).map((line, i) => ({
              key: `${entry.key}:quote:${i}`,
              text: line,
              dim: true,
            }))
          : [];
      const text = workModeDisplayText(userText(entry), entry.workMode);
      const fullText = stripControls(`${prompt} ${text}`.replace(/\r\n?/g, "\n"));
      let offset = 0;
      return [
        ...quoteLines,
        ...rows(entry.key, `${prompt} ${text}`, width, { color: theme.accent, bold: true }).map(
          (line) => {
            // [Image #n] 占位换色，与正文区分（其余分段继承本行的 cyan/bold）
            if (offset > 0 && !line.continued) offset++;
            const parts = splitInputTokens(line.text, fullText, offset);
            offset += line.text.length;
            return parts.some((p) => p.image)
              ? {
                  ...line,
                  segments: parts.map((p) =>
                    p.image ? { text: p.text, color: theme.accentAlt } : { text: p.text },
                  ),
                }
              : line;
          },
        ),
        ...(entry.fileRefs ?? []).flatMap((ref, i) =>
          rows(`${entry.key}:ref:${i}`, `  ${fileRefLine(ref)}`, width, { color: theme.accentAlt }),
        ),
        ...(entry.skill
          ? rows(
              `${entry.key}:skill`,
              `  技能 ${entry.skill.name} · 已附加正文 ${entry.skill.body.length} 字`,
              width,
              { color: theme.accentAlt },
            )
          : []),
        ...(entry.attachments ?? []).flatMap((att, i) =>
          rows(`${entry.key}:image:${i}`, `  ${attachmentLine(att, i, ascii)}`, width, {
            color: theme.accent,
          }),
        ),
        ...(entry.files ?? []).flatMap((file, i) =>
          rows(`${entry.key}:file:${i}`, `  ${fileAttachmentLine(file, ascii)}`, width, {
            color: theme.accent,
          }),
        ),
      ];
    }
    case "assistant": {
      const lines: LaidLine[] = [];
      if (entry.reasoning !== "") {
        const sections = parts.get(entry.messageId) ?? [{ text: entry.reasoning, active: false }];
        sections.forEach((part, i) => {
          const id = `reasoning:${entry.messageId}:${i}`;
          const open = options.reasoningExpanded?.get(id) ?? expanded;
          const anchor = `${entry.key}:r:${i}`;
          lines.push(
            ...(options.fullscreen
              ? rows(anchor, reasoningLabel(part, now, ascii, open, true), width, {
                  toggle: { id, anchor: `${anchor}:0` },
                  dim: true,
                })
              : [
                  {
                    key: anchor,
                    text: paint(reasoningLabel(part, now, ascii, open), width),
                    dim: true,
                  },
                ]),
          );
          if (open) lines.push(...reasoningBody(`${entry.key}:r:${i}`, part.text, width));
        });
      }
      if (entry.text !== "")
        lines.push(
          ...renderAssistant(
            entry.text,
            width,
            `${entry.key}:t`,
            ascii,
            theme,
            options.continued ?? entry.bodyContinued,
          ),
        );
      if (entry.finishReason === "aborted") {
        lines.push({ key: `${entry.key}:x`, text: "（中断）", dim: true });
      }
      return lines.length > 0 ? lines : [{ key: entry.key, text: "" }];
    }
    case "tool": {
      const available =
        entry.result !== undefined &&
        !entry.result.modelContent.includes("[结构化 output 超过大小上限，已省略]");
      const toggle = available ? { id: `tool:${entry.key}`, anchor: `${entry.key}:0` } : undefined;
      const review = entry.review
        ? rows(`${entry.key}:review`, permissionReviewLine(entry.review), width, { dim: true })
        : [];
      const asked = askedText(entry);
      if (asked !== undefined) return [...review, ...rows(entry.key, asked, width, {})];
      if (entry.name === "ask_user" && !diffExpanded)
        return [
          ...review,
          ...questionToolLines(entry).map((text, i) => ({
            key: `${entry.key}:${i}`,
            text: paint(text, width),
            ...(i === 0 ? { toggle } : {}),
          })),
        ];
      const goalUnverified = isGoalUnverified(entry);
      const mark = goalUnverified
        ? dot
        : entry.status === "ok"
          ? ascii
            ? "+"
            : "✓"
          : entry.status === "error" || entry.status === "denied"
            ? ascii
              ? "x"
              : "✗"
            : dot;
      const todoItems =
        entry.result === undefined
          ? undefined
          : todoItemsFromCompletion({
              name: entry.name ?? "",
              status: entry.status,
              output: entry.result.output,
            });
      if (todoItems !== undefined && !diffExpanded) {
        // 非 ASCII 时 📋 图标已标明这一行，不再重复成功符号
        const segments = [
          ...(ascii ? [{ text: `${mark} `, color: theme.success }] : []),
          ...todoHeadline(todoItems, ascii, theme),
        ];
        const lines: LaidLine[] = [
          ...review,
          {
            key: `${entry.key}:0`,
            toggle,
            text: segments.map((seg) => seg.text).join(""),
            segments,
          },
        ];
        const snapshot = todoSnapshotWindow(todoItems);
        snapshot.shown.forEach((item, i) => {
          todoItemRows(item, ascii, budget(width), "  ", theme).forEach((segments, j) => {
            lines.push({
              key: `${entry.key}:todo:${i}:${j}`,
              text: segments.map((seg) => seg.text).join(""),
              segments,
              ...(j > 0 ? { continued: true, copyIndent: segments[0]?.text.length ?? 0 } : {}),
            });
          });
        });
        if (snapshot.after > 0) {
          lines.push({
            key: `${entry.key}:todo:more`,
            text: `  ${ascii ? "..." : "…"} 另有 ${snapshot.after} 项`,
            dim: true,
          });
        }
        return lines;
      }
      const inlineFiles = inlineFilesOfTool(entry);
      if (inlineFiles.length > 0 && !diffExpanded) {
        const prefix = ascii ? "[] " : "▣ ";
        const inlineLines: LaidLine[] = inlineFiles.map((file, i) => {
          const verSuffix = inlinePageVersionSuffix(file);
          const maxTitleCols = Math.max(4, budget(width) - 4 - verSuffix.length);
          const title = truncateLine(inlinePageTitle(file), maxTitleCols, ascii ? "..." : "...");
          const segments = [
            { text: prefix, color: theme.secondary },
            { text: title },
            ...(verSuffix !== "" ? [{ text: verSuffix, dim: true }] : []),
          ];
          const key = `${entry.key}:inline:${i}`;
          return {
            key,
            ...(options.fullscreen ? { toggle: { id: `page:${file.file}`, anchor: key } } : {}),
            text: `${prefix}${title}${verSuffix}`,
            segments,
          };
        });
        return [...review, ...inlineLines];
      }
      const completedArtifact = entry.result?.artifact;
      if (completedArtifact !== undefined && !diffExpanded) {
        const prefix = ascii ? "[] " : "▣ ";
        const typeSuffix = ` [${completedArtifact.type}]`;
        const hintSuffix = options.fullscreen ? " · 点击打开" : ` · ${completedArtifact.url}`;
        const tail = `${typeSuffix}${hintSuffix}`;
        const maxTitleCols = Math.max(4, budget(width) - 4 - tail.length);
        const title = truncateLine(
          completedArtifact.title || completedArtifact.id,
          maxTitleCols,
          ascii ? "..." : "...",
        );
        const key = `${entry.key}:artifact`;
        const segments = [
          { text: prefix, color: theme.secondary },
          { text: title },
          { text: typeSuffix, dim: true },
          { text: hintSuffix, dim: true },
        ];
        return [
          ...review,
          {
            key,
            ...(options.fullscreen
              ? { toggle: { id: `artifact:${completedArtifact.url}`, anchor: key } }
              : {}),
            text: `${prefix}${title}${tail}`,
            segments,
          },
        ];
      }
      const shownName = entry.target?.name ?? entry.name;
      const shownInput = entry.target !== undefined ? entry.target.input : entry.input;
      const notStarted = subagentStartRejected(entry);
      const status = notStarted
        ? "未启动"
        : goalUnverified
          ? "核对未通过"
          : (shellToolStatus(entry, options.entries ?? [], options.backgroundShells) ??
            backgroundToolStatus(entry, options.entries ?? []) ??
            ensembleReadCountText(entry) ??
            entry.status);
      const grantSuffix = entry.permission?.source === "grant" ? "（已授权）" : "";
      const twoTone = toolTwoToneSummaryParts(
        shownName,
        shownInput,
        entry.status === "ok" ? entry.result?.output : undefined,
      );
      let lines: LaidLine[];
      if (twoTone !== undefined && shownName !== undefined) {
        const segments = toolHeadlineSegments({
          mark,
          toolLabel: toolDisplayName(shownName),
          primary: boxSafe(twoTone.primary),
          query: boxSafe(twoTone.query),
          tail: ` ${status}${grantSuffix}`,
          width: budget(width),
          ellipsis: "...",
        });
        lines = [
          ...review,
          {
            key: `${entry.key}:0`,
            toggle,
            text: segments.map((seg) => seg.text).join(""),
            segments,
          },
        ];
      } else {
        const summary = summarizeToolInput(
          shownName,
          shownInput,
          entry.status === "ok" ? entry.result?.output : undefined,
          entry.subjects,
        );
        const summaryPart = summary !== "" ? ` ${summary}` : "";
        const head =
          shownName === "apply_subagent_changes" && entry.result
            ? `${mark} ${subagentApplyLine(entry.result.output)}`
            : shownName === "switch_worktree"
              ? `${mark} 切换工作树 · ${summary} ${status}`
              : shownName === "mcp_search"
                ? `${mark} 搜索 MCP 工具：${summary} ${status}`
                : `${mark} ${shownName === undefined ? "?" : toolDisplayName(shownName, entry.subjects)}${subagentModel(entry)}${summaryPart} ${status}`;
        lines = [
          ...review,
          ...rows(entry.key, `${head}${grantSuffix}`, width, {
            toggle,
            ...(goalUnverified ? { dim: true } : {}),
          }),
        ];
      }
      if (
        entry.name === "shell" &&
        (entry.result?.output as { background?: unknown } | undefined)?.background === true
      ) {
        if (diffExpanded) {
          const command = (entry.input as { command?: string } | undefined)?.command ?? "";
          const output = options.shellOutputs?.get(entry.callId) ?? "";
          lines.push(...rows(`${entry.key}:shell`, `${command}\n${output}`, width));
        }
        return lines;
      }
      const reason = subagentRowInfo(entry).reason;
      if (reason !== undefined)
        lines.push(...rows(`${entry.key}:reason`, `  选择理由：${reason}`, width, { dim: true }));
      const attachmentRows = [
        ...(entry.result?.attachments ?? []).flatMap((att, i) =>
          rows(`${entry.key}:image:${i}`, `  ${attachmentLine(att, i, ascii)}`, width, {
            color: theme.accent,
          }),
        ),
        ...(entry.result?.files ?? [])
          .filter((file) => file.inline === undefined)
          .flatMap((file, i) =>
            rows(`${entry.key}:file:${i}`, `  ${fileAttachmentLine(file, ascii)}`, width, {
              color: theme.accent,
            }),
          ),
      ];
      if (entry.liveOutput !== "") {
        for (const [i, line] of tailLines(entry.liveOutput, 3).entries()) {
          lines.push({
            key: `${entry.key}:live:${i}`,
            text: paint(`  ${line}`, width),
            dim: true,
          });
        }
      }
      const fileDiffs = toolDiffs(entry);
      const single =
        fileDiffs?.length === 1 && fileDiffs[0]?.label === "" ? fileDiffs[0].diff : undefined;
      if (fileDiffs !== undefined && single === undefined) {
        // apply_patch：摘要行 + 逐文件标题与 diff
        const first = entry.result?.modelContent.split("\n")[0] ?? "";
        if (first !== "") {
          lines.push({ key: `${entry.key}:sum`, text: paint(`  ${first}`, width), dim: true });
        }
        fileDiffs.forEach((f, fi) => {
          lines.push({
            key: `${entry.key}:f${fi}`,
            text: paint(
              `  ${f.label}${f.diff !== undefined ? `（${diffSummary(parseDiff(f.diff))}）` : ""}`,
              width,
            ),
            dim: true,
          });
          if (f.diff !== undefined)
            lines.push(
              ...diffLines(`${entry.key}:f${fi}`, f.diff, width, ascii, diffExpanded, theme),
            );
        });
        return [...lines, ...attachmentRows].map((line) =>
          line.key.endsWith(":diff:more") ? { ...line, toggle } : line,
        );
      }
      if (single !== undefined) {
        // 摘要行（已修改/已创建 …）保留，其后接 diff
        const first = entry.result?.modelContent.split("\n")[0] ?? "";
        if (first !== "") {
          lines.push({
            key: `${entry.key}:sum`,
            text: paint(`  ${first}；${diffSummary(parseDiff(single))}`, width),
            dim: true,
          });
        }
        lines.push(...diffLines(entry.key, single, width, ascii, diffExpanded, theme));
        return [...lines, ...attachmentRows].map((line) =>
          line.key.endsWith(":diff:more") ? { ...line, toggle } : line,
        );
      }
      const notes = noteItemsFromEntry(entry);
      const boardPosts =
        shownName === "ensemble_read" && entry.status === "ok"
          ? ensembleReadPostsFromOutput(entry.result?.output)
          : undefined;
      const goalFailed = goalUnverified ? goalCheckFailedItems(entry) : [];
      const goalUnavailable = goalCheckUnavailableReason(entry);
      const formattedResult =
        notes !== undefined
          ? notes.map((item) => `${item.n}. ${item.text}`).join("\n")
          : boardPosts !== undefined
            ? boardPosts.map((post) => `${ensemblePostHead(post)}\n${post.text}`).join("\n\n")
            : goalUnverified && goalFailed.length > 0
              ? goalFailed
                  .map(
                    (item) => `× ${item.label}${item.note !== undefined ? `：${item.note}` : ""}`,
                  )
                  .join("\n")
              : undefined;
      const content = diffExpanded
        ? (formattedResult ?? entry.result?.modelContent)
        : notStarted || goalUnverified || formattedResult !== undefined
          ? undefined
          : (webFetchSummary(entry) ?? entry.result?.modelContent);
      if (diffExpanded && goalUnavailable !== undefined) {
        lines.push(
          ...rows(`${entry.key}:goal-check`, `  核对不可用：${goalUnavailable}`, width, {
            dim: true,
          }),
        );
      }
      if (content !== undefined && content !== "") {
        if (diffExpanded)
          lines.push(...reasoningBody(`${entry.key}:out`, content, width, { wordWrap: false }));
        else
          for (const [i, line] of tailLines(content, 4).entries()) {
            lines.push({
              key: `${entry.key}:out:${i}`,
              text: paint(`  ${line}`, width),
              dim: true,
            });
          }
      }
      return [...lines, ...attachmentRows].map((line) =>
        line.key.endsWith(":diff:more") ? { ...line, toggle } : line,
      );
    }
    case "notice":
      return rows(entry.key, `${dot} ${entry.message}`, width, { dim: true });
    case "separator":
      return rows(entry.key, `-- ${entry.text} --`, width, { dim: true });
    case "header":
      return entry.lines;
  }
}

export function layoutLive(
  view: SessionView,
  width: number,
  ascii: boolean,
  parts: ReasoningMap = new Map(),
  now = Date.now(),
  expanded = false,
  theme: ThemePalette = palettes.dark,
  options: LayoutOptions = {},
): LaidLine[] {
  const lines: LaidLine[] = [];
  const cursor = ascii ? "_" : "|";
  for (const tool of view.live.tools) {
    const label = tool.queued ? "排队中" : "接收参数中";
    lines.push({
      key: `live:${tool.callId}`,
      text: paint(
        tool.name === "ask_user"
          ? "? 提问"
          : `${ascii ? "*" : "•"} ${toolDisplayName(tool.name)} ${label}`,
        width,
      ),
      color: theme.accent,
    });
  }
  for (const a of view.live.assistants) {
    // 思考与正文都显示：有的模型先吐几个正文字再回去思考，
    // 只显示正文会让画面停在那几个字上（思考灰色在上，正文在下）
    const sections: ReasoningPart[] =
      parts.get(a.messageId) ??
      (a.reasoning !== "" ? [{ text: a.reasoning, active: a.text === "" }] : []);
    const text =
      a.text !== "" || sections.length === 0
        ? renderAssistant(
            a.text,
            width,
            `live-a:${a.messageId}`,
            ascii,
            theme,
            (options.written?.get(a.messageId) ?? 0) > 0,
          )
        : [];
    const thoughtActive = sections.at(-1)?.active === true;
    sections.forEach((part, section) => {
      const id = `reasoning:${a.messageId}:${section}`;
      const open = options.reasoningExpanded?.get(id) ?? expanded;
      const anchor = `live-r:${a.messageId}:${section}:head`;
      lines.push(
        ...(options.fullscreen
          ? rows(anchor, reasoningLabel(part, now, ascii, open, true), width, {
              toggle: { id, anchor: `${anchor}:0` },
              dim: true,
            })
          : [
              {
                key: anchor,
                text: paint(reasoningLabel(part, now, ascii, open), width),
                dim: true,
              },
            ]),
      );
      if (!part.active && !open) return;
      const visible = open ? wrap(part.text, width - 2) : wrap(part.text, width).slice(-4);
      visible.forEach((line, i) => {
        const last = part.active && section === sections.length - 1 && i === visible.length - 1;
        const body = `${open ? "  " : ""}${line.text}`;
        lines.push({
          key: `live-r:${a.messageId}:${section}:${i}`,
          text: last
            ? `${truncateLine(boxSafe(body), Math.max(0, budget(width) - 1), "")}${cursor}`
            : paint(body, width),
          continued: line.continued,
          dim: true,
          ...(open ? { copyIndent: 2 } : {}),
        });
      });
    });
    text.forEach((line, i) => {
      const last = !thoughtActive && i === text.length - 1;
      lines.push({
        ...line,
        text: last ? truncateLine(`${line.text}${cursor}`, budget(width), "") : line.text,
        segments: last ? [...(line.segments ?? []), { text: cursor, dim: true }] : line.segments,
      });
    });
  }
  if (view.retry !== undefined) {
    lines.push({
      key: "retry",
      text: paint(
        view.retry.discarded !== undefined
          ? `响应流中断，已丢弃部分输出，第 ${view.retry.attempt}/${view.retry.maxAttempts - 1} 次重试`
          : `重试 ${view.retry.attempt}/${view.retry.maxAttempts - 1}：${view.retry.error.message}`,
        width,
      ),
      color: theme.warning,
    });
  }
  if (view.status === "compacting") {
    lines.push({ key: "compact", text: "正在压缩上下文...", dim: true });
  }
  return lines;
}

function reasoningBody(
  key: string,
  text: string,
  width: number,
  options: { wordWrap?: boolean } = {},
): LaidLine[] {
  return wrap(text, width - 2, options.wordWrap !== false).map((line, i) => ({
    key: `${key}:body:${i}`,
    text: paint(`  ${line.text}`, width),
    continued: line.continued,
    dim: true,
    copyIndent: 2,
  }));
}

interface TranscriptSource {
  shellOutputs?: ReadonlyMap<string, string>;
  welcome: LaidLine[];
  notices: readonly string[];
  frozen: readonly TranscriptItem[];
  entries: readonly ViewEntry[];
  hide: (entry: ViewEntry) => boolean;
  live: SessionView;
  clientLines: readonly ClientLine[];
  ascii: boolean;
  fullscreen?: boolean;
  reasoning?: ReasoningMap;
  now?: number;
  expanded?: boolean;
  diffExpanded?: ReadonlySet<string>;
  reasoningExpanded?: ReadonlyMap<string, boolean> | undefined;
  theme?: ThemePalette;
  ensembleRecipient?: string | undefined;
  suite?: SuiteView | undefined;
}

function block(key: string, revision: string, lines: (width: number) => LaidLine[]): LineBlock {
  return { key, revision, layout: lines };
}

/**
 * 全屏模式的对话块表（ADR-0021 第 1 条）：欢迎区在最前，随对话滚走；
 * 冻结前缀是 /resume、/new 切换时旧会话已完结的条目；其后是当前会话的
 * 全部条目（进行中的工具也在这里按 revision 重排）与 live 区（流式输出、
 * 准备中的工具、重试/压缩提示）。快捷键插入的 config 通知由 hide 滤掉。
 */
export function transcriptBlocks(src: TranscriptSource): LineBlock[] {
  const theme = src.theme ?? palettes.dark;
  const options = {
    fullscreen: src.fullscreen ?? true,
    reasoningExpanded: src.reasoningExpanded,
    entries: src.entries,
    backgroundShells: src.live.backgroundShells,
    ...(src.shellOutputs ? { shellOutputs: src.shellOutputs } : {}),
    ...(src.ensembleRecipient !== undefined ? { ensembleRecipient: src.ensembleRecipient } : {}),
    ...(src.suite !== undefined ? { suite: src.suite } : {}),
  };
  const overrides = JSON.stringify([...(src.reasoningExpanded ?? [])]);
  const blocks: LineBlock[] = [
    block("welcome", src.welcome.map((line) => line.text).join("\n"), () => src.welcome),
  ];
  if (src.notices.length > 0) {
    blocks.push(
      block("notices", src.notices.join("\n"), (width) =>
        src.notices.flatMap((text, i) =>
          rows(`n${i}`, `! ${text}`, width, { color: theme.warning }),
        ),
      ),
    );
  }
  for (const item of src.frozen) {
    blocks.push(
      block(
        item.key,
        `${item.kind === "separator" ? item.text : item.key}:${src.expanded}:${src.diffExpanded?.has(item.key)}:${overrides}`,
        (width) =>
          layoutEntry(
            item,
            width,
            src.ascii,
            src.reasoning,
            src.now,
            src.expanded,
            src.diffExpanded?.has(item.key),
            theme,
            options,
          ),
      ),
    );
  }
  // 本地提示行按推入位置插在条目之间；推入时尚无后续条目的排在 live 之后
  const clientBlock = (line: ClientLine): LineBlock =>
    block(`client:${line.id}`, line.text, (width) =>
      rows(`c${line.id}`, line.text, width, { dim: true }),
    );
  const entryBlocks = interleaveClient<ViewEntry, LineBlock>(
    src.entries,
    0,
    src.clientLines.filter((line) => line.after < src.entries.length),
    (entry) => (src.hide(entry) ? [] : [entryBlock(entry)]),
    clientBlock,
  );
  blocks.push(...entryBlocks);
  function entryBlock(entry: ViewEntry): LineBlock {
    const revision =
      entry.kind === "tool"
        ? `${entry.status}:${entry.liveOutput.length}:${entry.result?.modelContent.length ?? 0}:${goalCheckFromEntry(entry)?.result ?? ""}:${shellToolStatus(entry, src.entries, src.live.backgroundShells) ?? backgroundToolStatus(entry, src.entries) ?? ensembleReadCountText(entry) ?? ""}:${noteItemsFromEntry(entry)?.length ?? ""}:${src.shellOutputs?.get(entry.callId) ?? ""}`
        : entry.kind === "assistant"
          ? `${entry.text.length}:${entry.reasoning.length}:${
              src.reasoning
                ?.get(entry.messageId)
                ?.map((p) => p.ended ?? "")
                .join(",") ?? ""
            }`
          : entry.kind === "user" && entry.suiteReport !== undefined
            ? (() => {
                const thread = src.suite?.threads.find(
                  (t) => t.threadId === entry.suiteReport?.threadId,
                );
                return `${entry.key}:${thread?.title ?? ""}:${suiteReportDotTone(entry.suiteReport.status, thread)}`;
              })()
            : entry.key;
    return block(
      entry.key,
      `${revision}:${entry.kind === "user" || entry.kind === "tool" ? entry.descriptions?.map((d) => `${d.model}:${d.text}`).join("|") : ""}:${src.expanded}:${src.diffExpanded?.has(entry.key)}:${overrides}`,
      (width) =>
        layoutEntry(
          entry,
          width,
          src.ascii,
          src.reasoning,
          src.now,
          src.expanded,
          src.diffExpanded?.has(entry.key),
          theme,
          options,
        ),
    );
  }
  // 缓存标记要覆盖布局的全部输入：思考长度、进行中工具、重试
  const liveRev = [
    src.expanded,
    overrides,
    src.live.live.assistants.map((a) => `${a.text.length}/${a.reasoning.length}`).join(","),
    src.live.live.tools.map((t) => `${t.callId}:${t.queued ? 1 : 0}`).join(","),
    src.live.retry?.attempt ?? "",
    src.live.status,
    src.reasoning === undefined
      ? ""
      : src.live.live.assistants
          .map(
            (a) =>
              src.reasoning
                ?.get(a.messageId)
                ?.map(
                  (p) =>
                    `${p.active ? Math.floor((src.now ?? 0) / 1000) : (p.ended ?? "")}:${p.text.length}`,
                )
                .join(",") ?? "",
          )
          .join("|"),
  ].join("|");
  blocks.push(
    block("live", liveRev, (width) =>
      layoutLive(src.live, width, src.ascii, src.reasoning, src.now, src.expanded, theme, options),
    ),
  );
  blocks.push(
    ...src.clientLines.filter((line) => line.after >= src.entries.length).map(clientBlock),
  );
  return blocks.map((entry) => ({ ...entry, revision: `${theme.id}:${entry.revision}` }));
}

export const NEW_CONTENT_HINT = "有新内容，Ctrl+End 回到最新";
export const SCROLLED_HINT = "已向上翻阅，Ctrl+End 回到最新";
