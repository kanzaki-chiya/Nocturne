/**
 * 事件渲染（cli.md 第 5 节）：把 RuntimeEvent 映射为
 * "写哪个流、写什么文本"的纯函数集合，便于离线测试。
 * 颜色经 util.styleText（终端不支持或 NO_COLOR 时自动降级）。
 */
import { styleText } from "node:util";
import { formatQuoteLines, truncateMiddle } from "@nocturne/tui/text-format";

import {
  SUBAGENT_TASK_FALLBACK,
  compactedNoticeText,
  isHiddenToolResult,
  permissionReviewLabel,
  todoItemsFromCompletion,
  todoSnapshotLines,
  workModeCommandName,
} from "@nocturne/core/protocol";
import type {
  QuestionAnswer,
  QuestionItem,
  RuntimeEvent,
  ToolCompletedPayload,
} from "@nocturne/core/protocol";

export type Channel = "stdout" | "stderr";

/**
 * 一段渲染输出。缺省是"整行"（写出器负责补齐前后换行）；
 * `stream` 为真时是流式片段（模型文本、shell 输出），原样拼接。
 */
export interface Rendered {
  channel: Channel;
  text: string;
  stream?: true;
  /** 仅流式片段：每个新行的行首缩进 */
  indent?: string;
}

export type RenderMode = "interactive" | "print";

const ARGS_SUMMARY_LIMIT = 100;

function style(fmt: string | string[], text: string): string {
  return styleText(fmt as never, text);
}

function summarizeInput(input: unknown): string {
  if (input === undefined) return "";
  let s: string;
  try {
    const j: unknown = JSON.stringify(input);
    s = typeof j === "string" ? j : "";
  } catch {
    s = "[unserializable]";
  }
  if (s.length > ARGS_SUMMARY_LIMIT) s = `${s.slice(0, ARGS_SUMMARY_LIMIT)}…`;
  return s;
}

/** 输出已保留的完整 diff；旧路径头部和无头部结果不臆造行号。 */
export function renderDiff(diff: string): string {
  let oldNo: number | undefined;
  let newNo: number | undefined;
  return diff
    .split("\n")
    .map((line) => {
      if (line.startsWith("@@")) {
        const header = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/.exec(line);
        oldNo = header === null ? undefined : Number(header[1]);
        newNo = header === null ? undefined : Number(header[3]);
        return style("cyan", line);
      }
      const mark = line[0] ?? " ";
      if (mark === "\\") return line;
      const oldColumn =
        (mark === " " || mark === "-") && oldNo !== undefined
          ? String(oldNo++).padStart(4)
          : "    ";
      const newColumn =
        (mark === " " || mark === "+") && newNo !== undefined
          ? String(newNo++).padStart(4)
          : "    ";
      const rendered = `${oldColumn} ${newColumn} ${line}`;
      if (mark === "+") return style("green", rendered);
      if (mark === "-") return style("red", rendered);
      return rendered;
    })
    .join("\n");
}

function toolCompletedLines(p: ToolCompletedPayload): string[] {
  if (p.name === "ask_user") {
    if (p.status === "cancelled" || p.status === "interrupted") return ["  已取消"];
    if (p.error?.code === "timeout") return ["  已超时"];
    if (p.error?.code === "not_interactive") return ["  无法提问（非交互）"];
    if (p.status !== "ok") return [p.error?.message ?? "无法提问"];
    const output = p.output as { answers?: (QuestionAnswer & { question: string })[] } | undefined;
    if (!Array.isArray(output?.answers)) return ["无法读取回答"];
    return [renderQuestionSummary(output.answers, output.answers)];
  }
  const dur = p.durationMs !== undefined ? `（${p.durationMs}ms）` : "";
  const lines: string[] = [];
  if (p.status === "ok") {
    lines.push(`└ ${style("green", "ok")}${dur}`);
  } else {
    const reason = p.error !== undefined ? `${p.error.code}: ${p.error.message}` : "";
    lines.push(`└ ${style("red", p.status)}${dur}${reason !== "" ? ` ${reason}` : ""}`);
  }
  const todos = todoItemsFromCompletion(p);
  if (todos !== undefined) lines.push(...todoSnapshotLines(todos).map((line) => `  ${line}`));
  if (p.artifact !== undefined) {
    lines.push(
      `  ${style("cyan", "▣")} ${p.artifact.title} [${p.artifact.type}]  ${p.artifact.url}`,
    );
    lines.push(`    本机浏览器打开：/artifact open ${p.artifact.url}`);
  }
  if (p.truncated === true) {
    lines.push(
      p.spillPath !== undefined
        ? `  输出已截断，完整内容在 ${p.spillPath}`
        : "  输出已截断（落盘不可用，完整内容未保留）",
    );
  }
  const out = p.output;
  if (
    p.name === "task" &&
    out !== null &&
    typeof out === "object" &&
    "model" in out &&
    typeof out.model === "string"
  ) {
    const effort =
      "reasoningEffort" in out && typeof out.reasoningEffort === "string"
        ? ` · ${out.reasoningEffort}`
        : "";
    lines.push(`  子代理模型：${out.model}${effort}`);
  }
  if (
    out !== null &&
    typeof out === "object" &&
    "diff" in out &&
    typeof (out as { diff?: unknown }).diff === "string"
  ) {
    const diff = (out as { diff: string }).diff;
    const changes = diff.split("\n");
    const added = changes.filter((line) => line.startsWith("+")).length;
    const removed = changes.filter((line) => line.startsWith("-")).length;
    lines.push(`  ${p.modelContent.split("\n")[0] ?? ""}；新增 ${added} 行，删除 ${removed} 行`);
    lines.push(renderDiff(diff));
  } else if (p.modelContent.includes("[结构化 output 超过大小上限，已省略]")) {
    lines.push("  结构化 output 超过大小上限，已省略");
  }
  return lines;
}

/**
 * 把事件渲染成行输出。非交互模式只有模型文本进 stdout，
 * 其余一切走 stderr（cli.md「输出分流」）。
 */
export function renderEvent(ev: RuntimeEvent, mode: RenderMode): Rendered[] {
  const side: Channel = mode === "print" ? "stderr" : "stdout";
  const out = (text: string): Rendered => ({ channel: "stdout", text, stream: true });
  const aux = (text: string): Rendered => ({ channel: side, text });

  // ADR-0137：Code Mode 嵌套调用按普通工具行渲染，缩进到所属 execute 之下
  if (
    (ev.type === "tool.started" || ev.type === "tool.completed") &&
    ev.payload.parentCallId !== undefined
  ) {
    const plain = { ...ev, payload: { ...ev.payload, parentCallId: undefined } } as RuntimeEvent;
    return renderEvent(plain, mode).map((r) =>
      r.stream === true
        ? r
        : {
            ...r,
            text: r.text
              .split("\n")
              .map((line) => `  ${line}`)
              .join("\n"),
          },
    );
  }

  switch (ev.type) {
    case "message.user":
      return [
        ...(ev.payload.quotes && ev.payload.quotes.length > 0
          ? formatQuoteLines(ev.payload.quotes).map((line) => aux(style("dim", line)))
          : []),
        ...(ev.payload.fileRefs ?? []).map((ref) =>
          aux(
            `  附带 @${ref.path}${ref.kind === "file" ? `（${ref.lines ?? 0}/${ref.totalLines ?? 0} 行）` : ref.kind === "directory" ? "（目录）" : "（图片）"}`,
          ),
        ),
        ...(ev.payload.skill
          ? [aux(`  技能 ${ev.payload.skill.name} · 已附加正文 ${ev.payload.skill.body.length} 字`)]
          : []),
        // ADR-0076：Runtime 写入的执行方式消息（如目标核对）不是用户敲的，打一行命令名
        ...(ev.payload.workMode && ev.payload.steer
          ? [aux(`/${workModeCommandName(ev.payload.workMode.name)}`)]
          : []),
      ];
    case "message.assistant.delta": {
      const p = ev.payload;
      if (p.kind === "text") return [out(p.delta)];
      return [out(style("dim", p.delta))];
    }
    case "tool.started": {
      const p = ev.payload;
      const shownName = p.target?.name ?? p.name;
      const shownInput = p.target !== undefined ? p.target.input : p.input;
      if (shownName === "task") {
        const input = shownInput as
          { profile?: unknown; task?: unknown; reason?: unknown } | undefined;
        if (typeof input?.profile === "string")
          return [
            aux(
              `● 子代理 [${input.profile}] ${typeof input.task === "string" ? input.task.replace(/\s+/g, " ").slice(0, 100) : ""}`,
            ),
            ...(typeof input.reason === "string"
              ? [aux(`  选择理由：${Array.from(input.reason).slice(0, 200).join("")}`)]
              : []),
          ];
      }
      if (shownName === "ask_user") {
        const input = shownInput as { questions?: unknown[] } | undefined;
        const n = input?.questions?.length ?? 0;
        return [aux("? 提问" + (n > 1 ? `（${n} 题）` : ""))];
      }
      if (shownName === "mcp_search") {
        const query =
          shownInput !== null &&
          typeof shownInput === "object" &&
          typeof (shownInput as { query?: unknown }).query === "string"
            ? (shownInput as { query: string }).query
            : summarizeInput(shownInput);
        return [aux(`● 搜索 MCP 工具：${query}`)];
      }
      const rule = p.permission.rule !== undefined ? `（命中：${p.permission.rule}）` : "";
      return [aux(`● ${shownName}(${summarizeInput(shownInput)})${rule}`)];
    }
    case "tool.input.delta":
      return [];
    case "tool.progress":
      if (ev.payload.stream === "info") return [aux(`  ${ev.payload.chunk}`)];
      // stdout/stderr 的流式片段可能断在行中间，缩进由写出器按行首补
      return [{ channel: side, text: ev.payload.chunk, stream: true, indent: "  " }];
    case "tool.completed":
      return isHiddenToolResult(ev.payload.status, ev.payload.error?.code)
        ? []
        : toolCompletedLines(ev.payload).map(aux);
    case "permission.requested":
      // 交互模式的确认提示由 permission.ts 接管，这里只兜底说明
      return [aux(`! 权限请求 ${ev.payload.requestId}：${ev.payload.reason}`)];
    case "permission.reviewed": {
      const p = ev.payload;
      const label = permissionReviewLabel(p.verdict);
      const usage = p.usage;
      return [
        aux(
          `审查：${label} — ${p.reason.replace(/\s+/g, " ")}${p.cached ? "（缓存）" : ""}${usage ? `（审查用量：${usage.inputTokens} 输入 / ${usage.outputTokens} 输出）` : ""}`,
        ),
      ];
    }
    case "permission.resolved": {
      const p = ev.payload;
      // 审查器结算已由上一行「审查：」说明，不重复输出
      if (p.source === "reviewer" || p.code === "other_worktree") return [];
      const detail = p.rule !== undefined ? `${p.source}：${p.rule}` : p.source;
      const remembered =
        p.remember === "project" || p.remember === "pattern"
          ? "，已写入项目授权"
          : p.remember === "session"
            ? "，本会话内有效"
            : "";
      return [aux(`└ 权限：${p.action}（${detail}）${remembered}`)];
    }
    case "context.compacted": {
      if (ev.payload.kind === "prune") return [];
      return [aux(`◇ ${compactedNoticeText()}`)];
    }
    case "session.config_changed": {
      const p = ev.payload;
      const lines: string[] = [];
      if (p.model !== undefined) lines.push(`◇ 模型已切换为 ${p.model.provider}/${p.model.model}`);
      if (p.permissionPreset !== undefined) lines.push(`◇ 权限预设已切换为 ${p.permissionPreset}`);
      if (p.reasoningEffort !== undefined) lines.push(`◇ 思考档位已切换为 ${p.reasoningEffort}`);
      if (p.shell !== undefined) {
        lines.push(`◇ shell 已切换为 ${p.shell.kind}（${p.shell.path}）`);
      }
      return lines.map(aux);
    }
    case "provider.retry": {
      const p = ev.payload;
      // discarded 只在"本次尝试已有输出、被丢弃"时出现（ADR-0055）：
      // 已打印到终端的增量收不回来，另起一行说明上面的部分输出已作废。
      if (p.discarded !== undefined) {
        return [
          aux(
            `! 响应流中断，已丢弃上面的部分输出，${p.delayMs}ms 后第 ${p.attempt}/${p.maxAttempts - 1} 次重试`,
          ),
        ];
      }
      return [
        aux(
          `! Provider 错误（${p.error.kind}），${p.delayMs}ms 后第 ${p.attempt}/${p.maxAttempts - 1} 次重试`,
        ),
      ];
    }
    case "runtime.warning":
    case "runtime.error":
      return [aux(`! ${ev.payload.code}: ${ev.payload.message}`)];
    case "runtime.status":
      return ev.payload.status === "compacting" ? [aux("◇ 压缩中…")] : [];
    case "mcp.server": {
      const p = ev.payload;
      const tools = p.toolCount !== undefined ? `（${p.toolCount} 个工具）` : "";
      const err = p.error !== undefined ? `：${p.error}` : "";
      return [aux(`◇ MCP 服务器 ${p.name} → ${p.state}${tools}${err}`)];
    }
    case "turn.completed": {
      const p = ev.payload;
      const lines: Rendered[] = [];
      if (p.reason !== "done") {
        const detail = p.error !== undefined ? `：${p.error.code} ${p.error.message}` : "";
        lines.push(aux(`! 本轮结束（${p.reason}）${detail}`));
      }
      if (mode === "interactive") {
        lines.push(aux(`── tokens: in ${p.usage.inputTokens} / out ${p.usage.outputTokens}`));
      }
      return lines;
    }
    default:
      return [];
  }
}

export interface EventWriter {
  /** 写出 renderEvent 的结果 */
  write(items: readonly Rendered[]): void;
  /** 写一个整行块（可含内部换行）：该通道不在行首时先补换行 */
  line(channel: Channel, text: string): void;
  /** 该通道不在行首时补一个换行 */
  endLine(channel: Channel): void;
}

/**
 * 按通道记录"是否停在行首"的写出器：整行输出前补齐被流式片段留下的半行，
 * 使交互模式（全部走 stdout）与非交互模式（分流）共用同一套换行规则。
 */
export function createEventWriter(sink: (channel: Channel, text: string) => void): EventWriter {
  const atLineStart: Record<Channel, boolean> = { stdout: true, stderr: true };

  const endLine = (channel: Channel): void => {
    if (!atLineStart[channel]) {
      sink(channel, "\n");
      atLineStart[channel] = true;
    }
  };

  const stream = (channel: Channel, text: string, indent: string): void => {
    if (text === "") return;
    let buf = "";
    text.split("\n").forEach((part, i) => {
      if (i > 0) {
        buf += "\n";
        atLineStart[channel] = true;
      }
      if (part !== "") {
        buf += atLineStart[channel] ? indent + part : part;
        atLineStart[channel] = false;
      }
    });
    sink(channel, buf);
  };

  const line = (channel: Channel, text: string): void => {
    endLine(channel);
    sink(channel, `${text}\n`);
  };

  return {
    write(items) {
      for (const r of items) {
        if (r.stream === true) stream(r.channel, r.text, r.indent ?? "");
        else line(r.channel, r.text);
      }
    },
    line,
    endLine,
  };
}

const OPTION_LABELS: Record<string, string> = {
  allow_once: "允许一次",
  allow_session: "本会话内允许",
  allow_project: "在此项目中始终允许",
  allow_always: "始终允许",
  deny: "拒绝（可附反馈）",
  deny_stop: "拒绝并停止本轮",
};
const OPTION_KEYS: Record<string, string> = {
  allow_once: "a",
  allow_session: "s",
  allow_project: "p",
  allow_always: "w",
  deny: "d",
  deny_stop: "x",
};

/**
 * 一条权限主体的提示行。普通 detail 仍是一行、过宽省略中间；
 * schedule 的 detail 是多行纯文本，按原换行完整打印（ADR-0064）。
 */
function permissionSubjectLines(
  s: {
    kind: string;
    target: string;
    resolved?: string | undefined;
    detail?: string | undefined;
  },
  width: number,
): string[] {
  const resolved = s.resolved !== undefined && s.resolved !== s.target ? ` → ${s.resolved}` : "";
  const head = `  ${s.kind}: ${s.target}${resolved}`;
  if (s.detail === undefined) return [head];
  if (s.kind === "schedule" || s.kind === "assistant") {
    return [
      head,
      ...s.detail
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line) => `  ${line}`),
    ];
  }
  const limit = Math.max(1, width - 2);
  return [head, `  ${truncateMiddle(s.detail, limit)}`];
}

/** 权限确认提示块（cli.md 第 6 节）：主体、命中原因与完整选项；可选注明来源子代理 */
export function renderPermissionPrompt(
  subjects: {
    kind: string;
    target: string;
    resolved?: string | undefined;
    detail?: string | undefined;
  }[],
  reason: string,
  options?: readonly string[],
  width = 80,
  source?: { profile: string; taskSummary: string },
): string {
  const sourceLines =
    source === undefined
      ? []
      : [
          `  子代理${source.profile !== "" ? ` [${source.profile}]` : ""} · ${
            source.taskSummary !== "" ? source.taskSummary : SUBAGENT_TASK_FALLBACK
          }`,
        ];
  const lines = subjects.flatMap((s) => permissionSubjectLines(s, width));
  const opts = options !== undefined && options.length > 0 ? options : ["allow_once", "deny"];
  const rendered = opts
    .map(
      (o) =>
        `${style("bold", `[${OPTION_KEYS[o] ?? o[0] ?? "?"}]`)} ${
          o === "allow_session" && subjects.some((s) => s.kind === "network")
            ? `本会话允许访问 ${subjects
                .filter((s) => s.kind === "network")
                .map((s) => s.target)
                .join("、")}`
            : (OPTION_LABELS[o] ?? o)
        }`,
    )
    .join("  ");
  return [
    style("yellow", "? 操作需要确认"),
    ...sourceLines,
    ...lines,
    `  ${reason}`,
    `  ${rendered}`,
  ].join("\n");
}

/** 逐行 CLI 的单题提示（ADR-0032 §6）：编号选项 + 输入规则说明 */
export function renderQuestionPrompt(q: QuestionItem, index: number, total: number): string {
  const tag = q.header !== undefined ? `[${q.header}] ` : "";
  const counter = total > 1 ? `（第 ${index + 1}/${total} 题）` : "";
  const lines = [`${style("yellow", "?")} ${tag}${q.question}${counter}`];
  const options = q.options ?? [];
  for (const [i, o] of options.entries()) {
    const desc = o.description !== undefined ? ` — ${o.description}` : "";
    lines.push(`  ${i + 1}. ${o.label}${desc}`);
  }
  const hints: string[] = [];
  if (options.length > 0) {
    hints.push("输入编号选择");
    if (q.multiSelect === true) hints.push("可输入多个编号，用逗号分隔");
  }
  lines.push(`  ${options.length + 1}. 拒绝回答`);
  hints.push("直接输入文字作为「其他」；空行重新提示");
  lines.push(`  ${hints.join("；")}`);
  return lines.join("\n");
}

/** ask_user 完成条目的摘要：每题一行「问题 → 回答」。 */
export function renderQuestionSummary(
  questions: readonly QuestionItem[],
  answers: readonly QuestionAnswer[],
): string {
  const lines = questions.map((q, i) => {
    const a = answers[i];
    const parts: string[] = [];
    if (a !== undefined && "declined" in a)
      return `  ${q.question.replace(/\r\n?|\n/g, " ")} → 拒绝回答`;
    if (a !== undefined && a.selected.length > 0) parts.push(a.selected.join("、"));
    if (a?.text !== undefined) parts.push(a.text.replace(/\r\n?|\n/g, " "));
    return `  ${q.question.replace(/\r\n?|\n/g, " ")} → ${parts.length > 0 ? parts.join("、") : "（未回答）"}`;
  });
  return lines.join("\n");
}
