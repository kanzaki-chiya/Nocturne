/**
 * 工具行的展示名（DESIGN.md §8「工具行用中文名称」）：内置工具、Ensemble 工具与 MCP 工具
 * 显示给用户的名称。桌面端、手机网页与子代理面板共用；只含纯数据与纯函数，不依赖 React。
 */
import { noteItemsFromCompletion, type NoteItem, type ToolEntry } from "@nocturne/core/protocol";

export const TOOL_META: Record<string, string> = {
  todo_write: "任务清单",
  note_write: "笔记",
  update_goal: "目标",
  render_html: "页面",
  Artifact: "作品",
  ArtifactData: "作品数据",
  ArtifactComments: "作品评论",
  present_options: "作品",
  present_result: "作品",
  skill: "技能",
  read: "读取",
  history_read: "回读",
  history_search: "搜索历史",
  grep: "搜索",
  glob: "查找文件",
  edit: "编辑",
  write: "写入",
  apply_patch: "应用补丁",
  apply_subagent_changes: "并回子代理改动",
  switch_worktree: "切换工作树",
  shell: "命令",
  shell_output: "命令输出",
  shell_kill: "停止命令",
  web_fetch: "读取网页",
  web_search: "网页搜索",
  subagent: "子代理",
  task: "子代理",
  finish: "提交结果",
  ask_user: "提问",
  notify_user: "发送通知",
  schedule: "定时任务",
  mcp_search: "搜索 MCP 工具",
  mcp_call: "调用 MCP 工具",
  execute: "运行代码",
  ensemble_init: "合奏",
  ensemble_add_member: "添加",
  ensemble_post: "发帖",
  ensemble_read: "留言板",
  ensemble_overview: "概览",
  ensemble_change_model: "换模型",
  ensemble_remove_member: "移除",
  ensemble_end: "结束",
  ensemble_checkout: "检出",
  session_list: "列出会话",
  session_read: "读取会话",
  model_list: "列出模型",
  session_start: "新建会话",
  session_send: "发送",
  session_interrupt: "中断",
  session_answer: "回答",
  session_respond_permission: "回复确认",
};

const MCP_NAME_PREFIX = "mcp__";
const USER_BROWSER_PREFIX = "mcp__user_browser__";

/** 用户浏览器工具行名称：按 site 主体给出的浏览器名显示，未知或旧日志显示「浏览器」。 */
export function userBrowserLabel(subjects?: ToolEntry["subjects"]): string {
  const browser = subjects?.find((entry) => entry.kind === "site")?.browser;
  if (browser === "chrome") return "Chrome";
  if (browser === "edge") return "Edge";
  return "浏览器";
}

/**
 * MCP 工具的展示名：与权限主体、设置页一致的 `server/tool`。
 * 结构化来源优先——subjects 里 kind 为 "mcp" 的主体 target 就是 `server/tool`；
 * 没有 subjects（如实时工具行）时从注册名 `mcp__<server>__<tool>` 解析，去掉前缀。
 */
export function mcpToolLabel(name: string, subjects?: ToolEntry["subjects"]): string | undefined {
  if (name.startsWith("mcp__computer__")) return "电脑操控";
  if (name.startsWith(USER_BROWSER_PREFIX)) return userBrowserLabel(subjects);
  const subject = subjects?.find((entry) => entry.kind === "mcp");
  if (subject !== undefined) return subject.target;
  if (!name.startsWith(MCP_NAME_PREFIX)) return undefined;
  const rest = name.slice(MCP_NAME_PREFIX.length);
  const sep = rest.indexOf("__");
  if (sep > 0) return `${rest.slice(0, sep)}/${rest.slice(sep + 2)}`;
  return rest === "" ? undefined : rest;
}

/** 首个非空行（去首尾空白）；没有则为空串。 */
function firstNonEmptyLine(value: unknown): string {
  if (typeof value !== "string") return "";
  for (const line of value.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return "";
}

/** 按 id 取会话标题（侧栏会话列表），查不到退回 id。 */
function sessionTitle(id: string, titles: ReadonlyMap<string, string> | undefined): string {
  return titles?.get(id) ?? id;
}

/**
 * 会话工具（ADR-0136）行头参数位，与 `task`、`ensemble_*` 一样取入参：带目标的工具显示目标会话
 * 标题，`session_start` 显示任务首行，`session_list`、`model_list` 不显示。非会话工具返回 `undefined`。
 */
export function sessionToolSummary(
  name: string,
  input: unknown,
  titles?: ReadonlyMap<string, string>,
): string | undefined {
  const rec =
    input !== null && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  switch (name) {
    case "session_list":
    case "model_list":
      return "";
    case "session_start":
      return firstNonEmptyLine(rec.prompt);
    case "session_read":
    case "session_send":
    case "session_interrupt":
    case "session_answer":
    case "session_respond_permission": {
      const id = typeof rec.sessionId === "string" ? rec.sessionId : "";
      return id === "" ? "" : sessionTitle(id, titles);
    }
    default:
      return undefined;
  }
}

/**
 * session 权限主体在确认卡片上的显示名。target 是权限层的 `<动作>:<值>`：`start` 取 detail 里
 * 任务正文（空行之后）的首行，其余取目标会话标题；都取不到时退回去掉动作前缀的值。
 */
export function sessionSubjectLabel(
  target: string,
  detail: string | undefined,
  titles?: ReadonlyMap<string, string>,
): string {
  const sep = target.indexOf(":");
  const action = sep > 0 ? target.slice(0, sep) : "";
  const value = sep > 0 ? target.slice(sep + 1) : target;
  if (action === "start") {
    const text = detail ?? "";
    const at = text.indexOf("\n\n");
    const first = at >= 0 ? firstNonEmptyLine(text.slice(at + 2)) : "";
    return first === "" ? value : first;
  }
  return sessionTitle(value, titles);
}

/**
 * session 权限主体卡片的 detail：首行就是顶行的目标会话标题时不再重复显示，从下一行开始。
 * `start` 的顶行是任务首行，与 detail 首行不同源，原样保留。
 */
export function sessionSubjectDetail(target: string, detail: string, label: string): string {
  if (target.startsWith("start:")) return detail;
  const normalized = detail.replace(/\r\n?/g, "\n");
  const at = normalized.indexOf("\n");
  const first = at >= 0 ? normalized.slice(0, at) : normalized;
  return first.trim() === label ? (at >= 0 ? normalized.slice(at + 1) : "") : detail;
}

export function toolMeta(name: string, subjects?: ToolEntry["subjects"]): { label: string } {
  const known = TOOL_META[name];
  if (known !== undefined) return { label: known };
  const mcp = mcpToolLabel(name, subjects);
  if (mcp !== undefined) return { label: mcp };
  return { label: name };
}

const externalToolNames: Readonly<Partial<Record<string, string>>> = {
  read: "read",
  edit: "edit",
  delete: "edit",
  move: "edit",
  execute: "shell",
  search: "grep",
  fetch: "web_fetch",
  think: "思考",
  switch_mode: "切换模式",
};

export function externalToolName(kind: string): string {
  return externalToolNames[kind] ?? "操作";
}

export function externalToolTarget(kind: string, input: unknown): string {
  if (input === null || typeof input !== "object") return "";
  const args = input as Record<string, unknown>;
  switch (kind) {
    case "execute":
      return firstNonEmptyLine(args.CommandLine ?? args.Command ?? args.command);
    case "search":
      return firstNonEmptyLine(args.Query ?? args.Pattern ?? args.query ?? args.pattern);
    case "fetch":
      return firstNonEmptyLine(args.Url ?? args.URL ?? args.url);
    default:
      return "";
  }
}

/** 从成功的 `note_write` 工具条目提取更新后的完整笔记列表。 */
export function noteItemsFromEntry(
  entry: Pick<ToolEntry, "name" | "target" | "status" | "result">,
): NoteItem[] | undefined {
  const name = entry.target?.name ?? entry.name ?? "";
  if (name !== "note_write" || entry.status !== "ok") return undefined;
  const output = entry.result?.output;
  const strict = noteItemsFromCompletion({ name, status: entry.status, output });
  if (strict !== undefined) return strict;
  if (output === null || typeof output !== "object" || Array.isArray(output)) return undefined;
  const raw = (output as { notes?: unknown }).notes;
  if (!Array.isArray(raw)) return undefined;
  const out: NoteItem[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const { n, text } = item as { n?: unknown; text?: unknown };
    if (typeof n === "number" && Number.isInteger(n) && n >= 1 && typeof text === "string") {
      out.push({ n, text });
    }
  }
  return out;
}

/** 从 `note_write` 输入提取首条新增笔记的单行摘要；只删除或无有效文本时返回空串。 */
export function noteFirstAddedText(input: unknown): string {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return "";
  const add = (input as { add?: unknown }).add;
  if (!Array.isArray(add)) return "";
  for (const item of add) {
    if (typeof item !== "string") continue;
    const singleLine = item.trim().replace(/\r?\n+/g, " ");
    if (singleLine !== "") return singleLine;
  }
  return "";
}

/** `note_write` 工具行参数摘要：成功取 `output.notes.length` 构成「N 条」，有 `add` 时附首条新增原文。 */
export function noteWriteSummary(
  entry: Pick<ToolEntry, "name" | "target" | "status" | "input" | "result">,
): { count: string; note: string; text: string } | undefined {
  const name = entry.target?.name ?? entry.name ?? "";
  if (name !== "note_write") return undefined;
  const notes = noteItemsFromEntry(entry);
  const count = notes !== undefined ? `${notes.length} 条` : "";
  const rawInput = entry.target !== undefined ? entry.target.input : entry.input;
  const note = noteFirstAddedText(rawInput);
  const text = count !== "" && note !== "" ? `${count} ${note}` : count || note;
  return { count, note, text };
}
