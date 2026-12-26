/**
 * 长期记忆（ADR-0098）共享类型与纯校验函数。
 * 属于 @nocturne/core/protocol，无 Node 或运行时依赖。
 */

export const MEMORY_SCOPES = ["global", "project", "suite", "assistant"] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

export const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

/** 记忆条目名称正则：小写字母、数字和连字符，同范围内唯一 */
export const MEMORY_NAME_RE = /^[a-z0-9][a-z0-9-]*$(?![\s\S])/;

/** 单个范围的索引注入字符上限（ADR-0098 §3） */
export const MEMORY_INDEX_MAX_CHARS = 25_000;

/** 写入指导文案（ADR-0098 §3、§4）：供可写会话的 context 前言与 memory_write 描述共用 */
export const MEMORY_WRITE_GUIDANCE =
  "When to save or update memories: save when the user states a preference or role, corrects an approach, confirms a non-obvious workflow, or shares project constraints not visible in code. Do not save facts derivable from code or git history, session-specific details, or secrets, tokens, and passwords. Check the index for an existing entry on the same topic before writing and overwrite it; delete memories with memory_delete if you find they are wrong or outdated.";

export interface MemoryEntryMeta {
  name: string;
  description: string;
  type: MemoryType;
  /** ISO 8601 最后修改时间 */
  updatedAt: string;
}

export interface MemorySourceRef {
  sessionId: string;
  seq: number;
  quote?: string | undefined;
}

export interface MemoryEntry extends MemoryEntryMeta {
  scope: MemoryScope;
  /** Markdown 正文（不含 YAML 前言） */
  content: string;
  /** 文件全文（含 YAML 前言） */
  raw: string;
  /** 自动整理写入的原话出处（保存在 YAML 前言里，界面不展示） */
  sources?: MemorySourceRef[] | undefined;
  /** 由 memory_write 手动创建的记忆正文不可覆盖，仅更新描述并追加原话 */
  preserveBody?: boolean | undefined;
}

export interface MemoryScopeOverview {
  enabled: boolean;
  dir: string;
  entries: MemoryEntryMeta[];
  warnings: string[];
}

export interface OtherProjectMemory {
  key: string;
  path: string;
  count: number;
  /** 条目摘要（ADR-0122 §2）：总览已扫描各项目目录，只有打开条目时才另行读取正文 */
  entries: MemoryEntryMeta[];
}

export interface MemoryDescription {
  global: MemoryScopeOverview;
  project?: MemoryScopeOverview | undefined;
  suite?: MemoryScopeOverview | undefined;
  assistant?: MemoryScopeOverview | undefined;
  otherProjects: OtherProjectMemory[];
}

export interface MemoryScopeIndex {
  scope: MemoryScope;
  /** 范围内索引文本（`- <name> (<type>): <description>`，空范围为 `(empty)`） */
  text: string;
  count: number;
  truncated?: boolean | undefined;
}

export interface MemoryContextSnapshot {
  writable: boolean;
  scopes: readonly MemoryScopeIndex[];
  /** 可选覆盖记忆段前言（由会话装配层按需传入，Context 层不判断会话类型） */
  preamble?: string | undefined;
  /** 可选覆盖写入说明（由会话装配层按需传入，Context 层不判断会话类型） */
  writeGuidance?: string | undefined;
}

export interface MemorySettings {
  global: boolean;
  project: boolean;
}

export interface MemoryScopeTarget {
  scope: MemoryScope;
  key?: string | undefined;
  workspaceRoot?: string | undefined;
}

export interface ReadMemoryInput extends MemoryScopeTarget {
  name: string;
}

export interface DeleteMemoryInput extends MemoryScopeTarget {
  name: string;
}

export type ClearMemoryInput = MemoryScopeTarget;

export function isMemoryScope(value: unknown): value is MemoryScope {
  return typeof value === "string" && (MEMORY_SCOPES as readonly string[]).includes(value);
}

export function isMemoryType(value: unknown): value is MemoryType {
  return typeof value === "string" && (MEMORY_TYPES as readonly string[]).includes(value);
}

export function isValidMemoryName(value: unknown): value is string {
  return typeof value === "string" && MEMORY_NAME_RE.test(value);
}

/**
 * 把用户原话或自动整理结论转义成在 Markdown 渲染器（GFM + breaks + KaTeX 数学扩展）里原样显示的文本：
 * - 不产生 `\(` 或 `\[`（避免命中 marked-math 的行内/块级公式定界符）；
 * - 去掉会导致缩进代码块（4+ 空格或 Tab）的开头空白；
 * - 转义 `\`、`` ` ``、`*`、`_`、`~`、`\<`、`>`、`$`、`]`、`!`、`|`、`@`，以及协议冒号 `://`、`mailto:`、`www.` 与行首列表（含 `1.` / `1)`）/标题/分隔符；
 * - 多行文本用列表项内续行缩进保留行结构。
 */
export function escapeMarkdownQuote(quote: string): string {
  const normalized = quote.replace(/\r\n?/g, "\n");
  return normalized
    .split("\n")
    .map((line, index) => {
      const dedented =
        index > 0 ? line.replace(/^[ \t]+/, "") : line.replace(/^(?:[ \t]*\t[ \t]*| {4,})/, "");
      let escaped = dedented
        .replace(/([\\`*_~<>$!|@\]])/g, "\\$1")
        .replace(/:\/\//g, "\\://")
        .replace(/\bmailto:/gi, (m) => `${m.slice(0, -1)}\\:`)
        .replace(/\bwww\./gi, (m) => `${m.slice(0, -1)}\\.`)
        .replace(/^(\s*)([-+#=])/g, "$1\\$2")
        .replace(/^(\s*\d+)([.)])/g, "$1\\$2");
      if (index > 0 && escaped.length > 0) {
        escaped = `  ${escaped}`;
      }
      return escaped;
    })
    .join("\n");
}

/** 构造记忆正文「原话」一节中的单条列表项 */
export function formatMemoryQuoteLine(date: string, quote: string): string {
  return `- ${date}：${escapeMarkdownQuote(quote)}`;
}
