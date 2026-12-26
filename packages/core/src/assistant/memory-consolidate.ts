/**
 * 助理空闲时自动整理记忆（ADR-0156 第 2、3 节）。
 * 负责筛选用户原话、分批、校验模型输出、合并记忆正文与出处、管理空闲定时器与失败重试。
 * 不直接碰文件系统或 memory/agent 模块；持久化、读日志与模型调用均由 core/index 注入。
 */
import { CREDENTIAL_NAME } from "../config/schema.js";
import {
  effectiveEvents,
  escapeMarkdownQuote,
  estimateTokens,
  formatMemoryQuoteLine,
  isMemoryType,
  isValidMemoryName,
  userEntryText,
  type AssistantMemoryConsolidated,
  type AssistantPartSummary,
  type Diagnostics,
  type DurableEvent,
  type FinishReason,
  type MemoryEntry,
  type MemoryEntryMeta,
  type MemorySourceRef,
  type MemoryType,
  type MessageUserPayload,
  type RuntimeEvent,
  type Usage,
} from "../protocol/index.js";
import { isProviderError, type ModelRequest } from "../provider/index.js";
import { ASSISTANT_MEMORY_CONSOLIDATE_SYSTEM_PROMPT } from "./prompts.js";

export const DEFAULT_CONSOLIDATE_IDLE_MS = 5 * 60 * 1000;
export const DEFAULT_CONSOLIDATE_RETRY_MS = 30 * 60 * 1000;
export const DEFAULT_CONSOLIDATE_BATCH_TOKENS = 20_000;
export const CONSOLIDATE_MAX_OUTPUT_TOKENS = 16_000;
const ASSISTANT_CONTEXT_MAX_CHARS = 500;
const MAX_COUNTED_FAILURES = 3;
const MAX_TIMER_MS = 2_147_483_647;

export interface AssistantMemoryTimingOptions {
  /** 空闲多久后开始整理（毫秒），默认 5 分钟 */
  idleMs?: number | undefined;
  /** 失败后的最长重试间隔（毫秒），默认 30 分钟 */
  retryMs?: number | undefined;
  /** 单批用户消息的估算 token 上限，默认 20_000 */
  batchTokens?: number | undefined;
  /** 当前时间（毫秒），默认 Date.now */
  now?: (() => number) | undefined;
  /** 关闭自动整理（供评测脚本对照） */
  enabled?: boolean | undefined;
}

/**
 * 判断一条持久化的 message.user 是否是用户亲自说的话（ADR-0156 第 2 节）。
 * 排除定时输入、开场输入、会话回报、后台命令结果、子代理结果、自动续轮、
 * 派发/合奏/组曲/作品唤醒等程序写入的条目；保留电脑、手机、微信、QQ 来信与中途插话。
 * 最早的日志可能没有 origin，按用户处理，与显示一致。
 */
export function isHumanUserMessage(payload: MessageUserPayload): boolean {
  if (payload.origin === "schedule") return false;
  if (payload.schedule !== undefined) return false;
  if (payload.opening === true) return false;
  if (payload.sessionReport !== undefined) return false;
  if (payload.backgroundShell !== undefined) return false;
  if (payload.subagent !== undefined) return false;
  if (payload.dispatch !== undefined) return false;
  if (payload.ensemble !== undefined || payload.ensembleQuietReminder === true) return false;
  if (payload.suiteReport !== undefined) return false;
  if (payload.openArtifactWake !== undefined) return false;
  if (payload.workMode?.source === "runtime") return false;
  return true;
}

const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const SECRET_PREFIX_RE =
  /(?<![\w-])(?:sk-(?:proj-|ant-|or-)?|pk_(?:live|test)_|rk_(?:live|test)_|ghp_|gho_|ghu_|ghs_|github_pat_|glpat-|ntn_|xox[abps]-|AIza|AKIA|ASIA|hf_|npm_|pypi-|sbp_|sq0[a-z]{3}-)[A-Za-z0-9._-]{4,}(?![\w-])/i;
const JWT_RE = /(?<![\w-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}(?![\w-])/;
const AUTH_SCHEME_RE = /\b(?:Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]{8,}/i;
const JSON_CRED_RE = /("(?:[^"\\]|\\[\s\S])*")\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g;
const ASSIGN_CRED_RE =
  /\b([\w.-]+)[ \t]*[:=][ \t]*("(?:[^"\\]|\\[\s\S])+"|'(?:[^']|'')+'|[^\s"'`;,&|<>\])}]{4,})/g;
const ZH_CRED_RE =
  /(?:密码|口令|密钥|秘钥|令牌|通行码|pin码|PIN码)\s*(?:是|为|改成|改为|设为|[:：=])\s*[A-Za-z0-9!@#$%^&*()_+\-=[\]{};:'",.<>/?`~|\\]{4,}/i;
const EN_CRED_RE =
  /\b(?:password|passwd|passphrase|secret|api[ _-]?key|access[ _-]?token|auth[ _-]?token|private[ _-]?key)\s+(?:is|was|changed to|set to)\s+[A-Za-z0-9!@#$%^&*()_+\-=[\]{};:'",.<>/?`~|\\]{4,}/i;

/** 检测描述或原话中是否包含密钥、令牌、密码等敏感内容 */
export function looksLikeSecret(text: string): boolean {
  if (
    PRIVATE_KEY_RE.test(text) ||
    SECRET_PREFIX_RE.test(text) ||
    JWT_RE.test(text) ||
    AUTH_SCHEME_RE.test(text) ||
    ZH_CRED_RE.test(text) ||
    EN_CRED_RE.test(text)
  ) {
    return true;
  }
  JSON_CRED_RE.lastIndex = 0;
  for (let m = JSON_CRED_RE.exec(text); m !== null; m = JSON_CRED_RE.exec(text)) {
    const rawKey = m[1] ?? "";
    const val = m[2] ?? "";
    if (!val || val === "<redacted>") continue;
    let key = rawKey;
    try {
      key = JSON.parse(rawKey) as string;
    } catch {
      /* 使用原文 */
    }
    if (CREDENTIAL_NAME.test(key)) return true;
  }
  ASSIGN_CRED_RE.lastIndex = 0;
  for (let m = ASSIGN_CRED_RE.exec(text); m !== null; m = ASSIGN_CRED_RE.exec(text)) {
    const key = m[1] ?? "";
    const val = (m[2] ?? "").replace(/^["']|["']$/g, "");
    if (!val || val === "<redacted>") continue;
    if (CREDENTIAL_NAME.test(key)) return true;
  }
  return false;
}

export function formatLocalDate(dateOrIso: Date | string): string {
  const d = typeof dateOrIso === "string" ? new Date(dateOrIso) : dateOrIso;
  if (Number.isNaN(d.getTime())) return "1970-01-01";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function sliceCodePoints(text: string, max: number): string {
  if (text.length <= max) return text;
  const out: string[] = [];
  for (const ch of text) {
    if (out.length >= max) break;
    out.push(ch);
  }
  return out.join("");
}

function truncateToTokens(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(text.slice(0, mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  // 避免截断代理对高半部
  if (lo > 0 && lo < text.length) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return text.slice(0, Math.max(1, lo));
}

function normalizeQuoteKey(text: string): string {
  return text.replace(/\s+/g, "");
}

/**
 * 校验 quote 是否是用户消息非引用行中的连续文字（忽略空白差异）。
 * 以 `>` 开头的引用行（允许行首空白）不能作为出处，也不能跨引用行拼接。
 * 匹配成功时返回原消息中对应的连续子串。
 */
export function extractQuoteFromMessage(messageText: string, quote: string): string | undefined {
  const strippedQuote = normalizeQuoteKey(quote);
  if (strippedQuote.length === 0) return undefined;
  const lines = messageText.replace(/\r\n?/g, "\n").split("\n");
  const segments: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (/^[ \t]*>/.test(line)) {
      if (current.length > 0) {
        segments.push(current.join("\n"));
        current = [];
      }
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) segments.push(current.join("\n"));

  for (const seg of segments) {
    let stripped = "";
    const origIndices: number[] = [];
    for (let i = 0; i < seg.length; i += 1) {
      const ch = seg.charAt(i);
      if (!/\s/.test(ch)) {
        stripped += ch;
        origIndices.push(i);
      }
    }
    const pos = stripped.indexOf(strippedQuote);
    if (pos >= 0) {
      const start = origIndices[pos];
      const end = origIndices[pos + strippedQuote.length - 1];
      if (start !== undefined && end !== undefined) {
        return seg.slice(start, end + 1);
      }
    }
  }
  return undefined;
}

export interface ParsedConsolidationPayload {
  save: unknown[];
  delete: unknown[];
}

function isValidPayloadObject(value: unknown): value is ParsedConsolidationPayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return Array.isArray(rec.save) && Array.isArray(rec.delete);
}

/** 从模型输出中提取 JSON（容忍前后夹带文字与代码围栏） */
export function parseConsolidationResponse(text: string): ParsedConsolidationPayload | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isValidPayloadObject(parsed)) return parsed;
  } catch {
    /* 尝试围栏与平衡括号扫描 */
  }
  const fenceRe = /```(?:json)?[ \t]*\r?\n?([\s\S]*?)```/gi;
  for (let m = fenceRe.exec(trimmed); m !== null; m = fenceRe.exec(trimmed)) {
    const inner = (m[1] ?? "").trim();
    try {
      const parsed: unknown = JSON.parse(inner);
      if (isValidPayloadObject(parsed)) return parsed;
    } catch {
      /* 继续尝试 */
    }
  }
  for (let start = 0; start < trimmed.length; start += 1) {
    if (trimmed[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < trimmed.length; i += 1) {
      const ch = trimmed.charAt(i);
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          const candidate = trimmed.slice(start, i + 1);
          try {
            const parsed: unknown = JSON.parse(candidate);
            if (isValidPayloadObject(parsed)) return parsed;
          } catch {
            /* 继续找下一个平衡对象 */
          }
          break;
        }
      }
    }
  }
  return undefined;
}

export interface ConsolidationUserItem {
  id: string;
  sessionId: string;
  seq: number;
  date: string;
  /** 原文（用于校验 quote） */
  rawText: string;
  /** 放入请求的正文（超限时截断） */
  promptText: string;
  assistantReplies: string[];
}

export interface ConsolidationBatch {
  items: ConsolidationUserItem[];
  through: { sessionId: string; seq: number };
}

export interface ValidatedSaveOp {
  name: string;
  type: MemoryType;
  description: string;
  sessionId: string;
  seq: number;
  date: string;
  quote: string;
}

export interface ValidatedDeleteOp {
  name: string;
  sessionId: string;
  seq: number;
  date: string;
  quote: string;
}

export function validateConsolidationItems(
  parsed: ParsedConsolidationPayload,
  batch: ConsolidationBatch,
  existingAssistantNames: ReadonlySet<string>,
): { saves: ValidatedSaveOp[]; deletes: ValidatedDeleteOp[]; rejected: number } {
  const byId = new Map(batch.items.map((item) => [item.id, item]));
  const saves: ValidatedSaveOp[] = [];
  const deletes: ValidatedDeleteOp[] = [];
  let rejected = 0;

  for (const raw of parsed.save) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      rejected += 1;
      continue;
    }
    const item = raw as Record<string, unknown>;
    const name = item.name;
    const type = item.type;
    const description = typeof item.description === "string" ? item.description.trim() : "";
    const sourceId = typeof item.source === "string" ? item.source : "";
    const quote = typeof item.quote === "string" ? item.quote : "";
    const src = byId.get(sourceId);
    if (
      !isValidMemoryName(name) ||
      !isMemoryType(type) ||
      description === "" ||
      /[\r\n]/.test(description) ||
      src === undefined
    ) {
      rejected += 1;
      continue;
    }
    const matchedQuote = extractQuoteFromMessage(src.rawText, quote);
    if (
      matchedQuote === undefined ||
      looksLikeSecret(description) ||
      looksLikeSecret(matchedQuote)
    ) {
      rejected += 1;
      continue;
    }
    saves.push({
      name,
      type,
      description,
      sessionId: src.sessionId,
      seq: src.seq,
      date: src.date,
      quote: matchedQuote,
    });
  }

  for (const raw of parsed.delete) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      rejected += 1;
      continue;
    }
    const item = raw as Record<string, unknown>;
    const name = item.name;
    const sourceId = typeof item.source === "string" ? item.source : "";
    const quote = typeof item.quote === "string" ? item.quote : "";
    const src = byId.get(sourceId);
    if (!isValidMemoryName(name) || !existingAssistantNames.has(name) || src === undefined) {
      rejected += 1;
      continue;
    }
    const matchedQuote = extractQuoteFromMessage(src.rawText, quote);
    if (matchedQuote === undefined || looksLikeSecret(matchedQuote)) {
      rejected += 1;
      continue;
    }
    deletes.push({
      name,
      sessionId: src.sessionId,
      seq: src.seq,
      date: src.date,
      quote: matchedQuote,
    });
  }

  return { saves, deletes, rejected };
}

/** 合并整理结论与原话到记忆文件输入结构（保留已有原话、保留 memory_write 正文、按出处与原话去重） */
export function mergeConsolidatedMemory(
  existing: MemoryEntry | undefined,
  op: ValidatedSaveOp,
): {
  name: string;
  description: string;
  type: MemoryType;
  content: string;
  sources: MemorySourceRef[];
  preserveBody?: boolean | undefined;
} {
  const quoteLine = formatMemoryQuoteLine(op.date, op.quote);
  const bodyLead = escapeMarkdownQuote(op.description);
  const incomingKey = normalizeQuoteKey(op.quote);

  if (existing === undefined) {
    return {
      name: op.name,
      description: op.description,
      type: op.type,
      content: `${bodyLead}\n\n## 原话\n\n${quoteLine}`,
      sources: [{ sessionId: op.sessionId, seq: op.seq, quote: op.quote }],
    };
  }

  const prevSources = existing.sources ?? [];
  const duplicate = prevSources.some(
    (s) =>
      s.sessionId === op.sessionId &&
      s.seq === op.seq &&
      normalizeQuoteKey(s.quote ?? "") === incomingKey,
  );
  const sources: MemorySourceRef[] = duplicate
    ? [...prevSources]
    : [...prevSources, { sessionId: op.sessionId, seq: op.seq, quote: op.quote }];

  const isManualBody = existing.preserveBody === true || existing.sources === undefined;
  const normalizedBody = existing.content.replace(/\r\n/g, "\n").trimEnd();
  const headingMatch = /(?:^|\n)## 原话\n/.exec(normalizedBody);

  if (isManualBody) {
    let content = normalizedBody;
    if (!duplicate) {
      content =
        headingMatch !== null
          ? `${normalizedBody}\n${quoteLine}`
          : `${normalizedBody}\n\n## 原话\n\n${quoteLine}`;
    }
    return {
      name: op.name,
      description: op.description,
      type: op.type,
      content,
      sources,
      preserveBody: true,
    };
  }

  let quotesSection: string;
  if (headingMatch !== null) {
    const startOfHeading = headingMatch.index + (headingMatch[0].startsWith("\n") ? 1 : 0);
    const existingQuotesSection = normalizedBody.slice(startOfHeading).trimEnd();
    quotesSection = duplicate ? existingQuotesSection : `${existingQuotesSection}\n${quoteLine}`;
  } else {
    quotesSection = `## 原话\n\n${quoteLine}`;
  }

  return {
    name: op.name,
    description: op.description,
    type: op.type,
    content: `${bodyLead}\n\n${quotesSection}`,
    sources,
  };
}

export function formatConsolidationUserMessage(input: {
  today: string;
  assistantMemory: readonly Pick<MemoryEntryMeta, "name" | "type" | "description">[];
  globalMemory?: readonly Pick<MemoryEntryMeta, "name" | "type" | "description">[] | undefined;
  batch: ConsolidationBatch;
}): string {
  const formatList = (items: readonly Pick<MemoryEntryMeta, "name" | "type" | "description">[]) =>
    items.length === 0
      ? "(empty)"
      : items
          .map((e) => `- ${e.name} (${e.type}): ${e.description.replace(/\r?\n/g, " ").trim()}`)
          .join("\n");

  const sections: string[] = [
    `Today: ${input.today}`,
    `<existing_memory>\n${formatList(input.assistantMemory)}\n</existing_memory>`,
  ];
  if (input.globalMemory !== undefined && input.globalMemory.length > 0) {
    sections.push(`<global_memory>\n${formatList(input.globalMemory)}\n</global_memory>`);
  }

  const groups: { date: string; lines: string[] }[] = [];
  for (const item of input.batch.items) {
    let group = groups.at(-1);
    if (group?.date !== item.date) {
      group = { date: item.date, lines: [] };
      groups.push(group);
    }
    group.lines.push(`[${item.id} user] ${item.promptText}`);
    for (const reply of item.assistantReplies) {
      group.lines.push(`[assistant] ${reply}`);
    }
  }
  for (const group of groups) {
    sections.push(
      `<new_messages date="${group.date}">\n${group.lines.join("\n")}\n</new_messages>`,
    );
  }
  return sections.join("\n\n");
}

interface RawUserUnit {
  sessionId: string;
  seq: number;
  date: string;
  rawText: string;
  assistantReplies: string[];
}

function makeBatchFromUnits(
  units: readonly RawUserUnit[],
  batchTokens: number,
): ConsolidationBatch {
  const items: ConsolidationUserItem[] = units.map((u, idx) => ({
    id: `m${String(idx + 1)}`,
    sessionId: u.sessionId,
    seq: u.seq,
    date: u.date,
    rawText: u.rawText,
    promptText:
      units.length === 1 && estimateTokens(u.rawText) > batchTokens
        ? truncateToTokens(u.rawText, Math.max(100, batchTokens))
        : u.rawText,
    assistantReplies: u.assistantReplies,
  }));
  const last = units.at(-1);
  if (last === undefined) {
    throw new Error("buildBatch requires non-empty units");
  }
  return { items, through: { sessionId: last.sessionId, seq: last.seq } };
}

export function halveBatch(batch: ConsolidationBatch): ConsolidationBatch {
  const count = Math.max(1, Math.floor(batch.items.length / 2));
  const sliced = batch.items.slice(0, count).map((item, idx) => ({
    ...item,
    id: `m${String(idx + 1)}`,
  }));
  const last = sliced.at(-1);
  if (last === undefined) {
    throw new Error("halveBatch requires non-empty batch");
  }
  return { items: sliced, through: { sessionId: last.sessionId, seq: last.seq } };
}

export interface PartLog {
  sessionId: string;
  part: number;
  /** 缺省表示该段存在但不可读或无需读取 */
  events?: readonly DurableEvent[] | undefined;
}

/** 从完整段列表（含不可读段占位）中提取下一批尚未整理的用户消息 */
export function selectNextConsolidationBatch(
  parts: readonly PartLog[],
  batchTokens: number,
  explicitWatermark?: { sessionId: string; seq: number },
): ConsolidationBatch | undefined {
  // 1. 若调用方未显式给出水位，则从最新一段倒序查找最后一条 assistant.memory_consolidated（回退不撤销）
  let watermark = explicitWatermark;
  if (watermark === undefined) {
    outer: for (let pIdx = parts.length - 1; pIdx >= 0; pIdx -= 1) {
      const events = parts[pIdx]?.events;
      if (events === undefined) continue;
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i];
        if (ev?.type === "assistant.memory_consolidated") {
          watermark = ev.payload.through;
          break outer;
        }
      }
    }
  }

  // 2. 用完整日志列表（包括不可读的）确定先后；有水位却完全找不到所在段时绝不回扫旧日志
  const wmPartIdx =
    watermark === undefined ? -1 : parts.findIndex((p) => p.sessionId === watermark.sessionId);
  if (watermark !== undefined && wmPartIdx < 0) {
    return undefined;
  }

  const startIdx = wmPartIdx >= 0 ? wmPartIdx : 0;
  const units: RawUserUnit[] = [];
  for (let pIdx = startIdx; pIdx < parts.length; pIdx += 1) {
    const part = parts[pIdx];
    if (part?.events === undefined) continue;
    const effective = effectiveEvents(part.events);
    let lastCompletedSeq = 0;
    for (const ev of effective) {
      if (ev.type === "turn.completed") lastCompletedSeq = ev.seq;
    }
    if (lastCompletedSeq === 0) continue;

    const includedTurnIds = new Set<string>();
    const wmSeq = watermark?.seq ?? 0;
    const afterWatermark = (seq: number) => wmPartIdx < 0 || pIdx > wmPartIdx || seq > wmSeq;

    for (const ev of effective) {
      if (ev.seq > lastCompletedSeq) break;
      if (!afterWatermark(ev.seq)) continue;
      if (ev.type === "message.user") {
        if (!isHumanUserMessage(ev.payload)) continue;
        const text = userEntryText(ev.payload);
        if (text.trim() === "") continue;
        units.push({
          sessionId: part.sessionId,
          seq: ev.seq,
          date: formatLocalDate(ev.time),
          rawText: text,
          assistantReplies: [],
        });
        if (ev.turnId !== undefined) includedTurnIds.add(ev.turnId);
      } else if (ev.type === "message.assistant") {
        if (ev.turnId === undefined || !includedTurnIds.has(ev.turnId)) continue;
        const visible = ev.payload.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("")
          .trim();
        if (visible === "") continue;
        const target = units.at(-1);
        if (target !== undefined) {
          target.assistantReplies.push(sliceCodePoints(visible, ASSISTANT_CONTEXT_MAX_CHARS));
        }
      }
    }
  }

  if (units.length === 0) return undefined;

  const selected: RawUserUnit[] = [];
  let tokens = 0;
  for (const unit of units) {
    const unitTokens =
      estimateTokens(unit.rawText) +
      unit.assistantReplies.reduce((sum, r) => sum + estimateTokens(r), 0) +
      16;
    if (selected.length > 0 && tokens + unitTokens > batchTokens) break;
    selected.push(unit);
    tokens += unitTokens;
    // 单条自己就超限时独占一批，不把后面的消息挡住
    if (selected.length === 1 && unitTokens > batchTokens) break;
  }

  return makeBatchFromUnits(selected, batchTokens);
}

export interface ConsolidatorSession {
  id: string;
  durableEvents(): readonly DurableEvent[];
  subscribe(listener: (event: RuntimeEvent) => void): () => void;
  isConsolidationIdle(): boolean;
  onStateChange(listener: () => void): () => void;
  modelInfo(): { modelRef: string; maxOutputTokens?: number | undefined };
  callModel(
    request: ModelRequest,
    signal: AbortSignal,
  ): Promise<{ text: string; usage?: Usage | undefined; finishReason?: FinishReason | undefined }>;
  emitConsolidated(payload: AssistantMemoryConsolidated): Promise<void>;
}

export interface ConsolidatorDeps {
  parts(assistantId: string): Promise<AssistantPartSummary[]>;
  readPartEvents(sessionId: string): Promise<readonly DurableEvent[]>;
  listAssistantMemory(assistantId: string): Promise<readonly MemoryEntryMeta[]>;
  listGlobalMemory(): Promise<readonly MemoryEntryMeta[] | undefined>;
  snapshotAssistantMemoryRaw(assistantId: string): Promise<ReadonlyMap<string, string>>;
  applyAssistantMemoryChanges(
    assistantId: string,
    preSnapshot: ReadonlyMap<string, string>,
    ops: { saves: readonly ValidatedSaveOp[]; deletes: readonly ValidatedDeleteOp[] },
  ): Promise<{ saved: string[]; deleted: string[] }>;
  diagnostics: Diagnostics;
  timing?: AssistantMemoryTimingOptions | undefined;
}

function classifyFailure(error: unknown): { counted: boolean; reason: string } {
  if (isProviderError(error)) {
    if (error.kind === "content_filter" || error.kind === "context_overflow") {
      return { counted: true, reason: error.kind };
    }
    return { counted: false, reason: error.kind };
  }
  return { counted: false, reason: "unknown" };
}

export function createAssistantMemoryConsolidator(deps: ConsolidatorDeps) {
  const enabled = deps.timing?.enabled !== false;
  const idleMs = deps.timing?.idleMs ?? DEFAULT_CONSOLIDATE_IDLE_MS;
  const retryMs = deps.timing?.retryMs ?? DEFAULT_CONSOLIDATE_RETRY_MS;
  const batchTokens = deps.timing?.batchTokens ?? DEFAULT_CONSOLIDATE_BATCH_TOKENS;
  const now = deps.timing?.now ?? (() => Date.now());

  let activeSession: ConsolidatorSession | undefined;
  let activeAssistantId: string | undefined;
  let unsubSession: (() => void) | undefined;
  let unsubState: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlightController: AbortController | undefined;
  let inFlightPromise: Promise<void> | undefined;
  let lastTurnEndAt = 0;
  let lastFailureAt: number | undefined;
  let failureStreak: { key: string; count: number } | undefined;
  let caughtUp = false;
  let detached = false;
  const reportedCorruptParts = new Set<string>();

  function clearTimer(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function initialTurnEndTime(session: ConsolidatorSession): number {
    const events = session.durableEvents();
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (ev?.type === "turn.completed") {
        const parsed = Date.parse(ev.time);
        if (Number.isFinite(parsed)) {
          // 防止测试注入自定义时钟导致日志时间落在“未来”
          const current = now();
          return parsed > current + 60_000 ? current : parsed;
        }
      }
    }
    return 0;
  }

  function nextTargetTime(): number {
    if (lastFailureAt === undefined) {
      return lastTurnEndAt + idleMs;
    }
    if (lastTurnEndAt > lastFailureAt) {
      return Math.min(lastTurnEndAt + idleMs, lastFailureAt + retryMs);
    }
    return lastFailureAt + retryMs;
  }

  function scheduleCheck(): void {
    clearTimer();
    if (!enabled || detached || caughtUp || !activeSession || !activeAssistantId) return;
    if (inFlightPromise !== undefined) return;
    if (!activeSession.isConsolidationIdle()) return;
    const target = nextTargetTime();
    const remaining = Math.max(0, target - now());
    const delay = Math.min(remaining, MAX_TIMER_MS);
    timer = setTimeout(() => {
      timer = undefined;
      if (detached || caughtUp || !activeSession || !activeAssistantId) return;
      if (inFlightPromise !== undefined) return;
      if (!activeSession.isConsolidationIdle()) return;
      const stillLeft = nextTargetTime() - now();
      if (stillLeft > 0) {
        // 测试中自定义时钟尚未推进，短暂等待后再查
        timer = setTimeout(
          () => {
            timer = undefined;
            scheduleCheck();
          },
          Math.min(stillLeft, 25),
        );
        return;
      }
      startRun(activeSession, activeAssistantId);
    }, delay);
  }

  async function loadPartsForConsolidation(
    session: ConsolidatorSession,
    assistantId: string,
  ): Promise<
    | {
        kind: "ready";
        parts: PartLog[];
        watermark: { sessionId: string; seq: number } | undefined;
      }
    | { kind: "watermark_missing"; watermark: { sessionId: string; seq: number } }
  > {
    const summaries = await deps.parts(assistantId);
    const loadedEvents = new Map<string, readonly DurableEvent[] | undefined>();

    const readPart = async (
      part: AssistantPartSummary,
    ): Promise<readonly DurableEvent[] | undefined> => {
      if (part.sessionId === session.id) {
        const events = session.durableEvents();
        loadedEvents.set(part.sessionId, events);
        return events;
      }
      if (loadedEvents.has(part.sessionId)) {
        return loadedEvents.get(part.sessionId);
      }
      try {
        const events = await deps.readPartEvents(part.sessionId);
        loadedEvents.set(part.sessionId, events);
        return events;
      } catch (error) {
        loadedEvents.set(part.sessionId, undefined);
        if (!reportedCorruptParts.has(part.sessionId)) {
          reportedCorruptParts.add(part.sessionId);
          deps.diagnostics.record("assistant.memory_consolidate_part_skipped", {
            assistantId,
            sessionId: part.sessionId,
            part: part.part,
            reason: error instanceof Error ? error.name : "read_failed",
          });
        }
        return undefined;
      }
    };

    // 从最新一段往前找最后一条整理记录，找到即停，避免反复读更早的旧日志
    let watermark: { sessionId: string; seq: number } | undefined;
    for (let i = summaries.length - 1; i >= 0; i -= 1) {
      const part = summaries[i];
      if (part === undefined) continue;
      const events = await readPart(part);
      if (events === undefined) continue;
      for (let j = events.length - 1; j >= 0; j -= 1) {
        const ev = events[j];
        if (ev?.type === "assistant.memory_consolidated") {
          watermark = ev.payload.through;
          break;
        }
      }
      if (watermark !== undefined) break;
    }

    if (watermark === undefined) {
      // 首次回填：所有段已在倒序扫描时读取完毕
      return {
        kind: "ready",
        watermark: undefined,
        parts: summaries.map((p) => ({
          sessionId: p.sessionId,
          part: p.part,
          events: loadedEvents.get(p.sessionId),
        })),
      };
    }

    const wmIdx = summaries.findIndex((p) => p.sessionId === watermark.sessionId);
    if (wmIdx < 0) {
      return { kind: "watermark_missing", watermark };
    }

    // 定位后只读 through 所在段及其后的段；更早的段不再读取
    for (let i = wmIdx; i < summaries.length; i += 1) {
      const part = summaries[i];
      if (part !== undefined) {
        await readPart(part);
      }
    }

    return {
      kind: "ready",
      watermark,
      parts: summaries.map((p, idx) => ({
        sessionId: p.sessionId,
        part: p.part,
        events: idx >= wmIdx ? loadedEvents.get(p.sessionId) : undefined,
      })),
    };
  }

  async function runOneBatch(
    session: ConsolidatorSession,
    assistantId: string,
    signal: AbortSignal,
  ): Promise<"done" | "more" | "failed"> {
    const loaded = await loadPartsForConsolidation(session, assistantId);
    signal.throwIfAborted();
    if (loaded.kind === "watermark_missing") {
      const latestSeq = session.durableEvents().at(-1)?.seq ?? 0;
      const resetThrough = { sessionId: session.id, seq: latestSeq };
      deps.diagnostics.record("assistant.memory_consolidate_watermark_missing", {
        assistantId,
        sessionId: session.id,
        through: loaded.watermark,
        resetTo: resetThrough,
        reason: "watermark_part_missing",
      });
      await session.emitConsolidated({
        through: resetThrough,
        saved: [],
        deleted: [],
        rejected: 0,
        model: session.modelInfo().modelRef,
      });
      failureStreak = undefined;
      lastFailureAt = undefined;
      return "done";
    }
    let batch = selectNextConsolidationBatch(loaded.parts, batchTokens, loaded.watermark);
    if (batch === undefined) return "done";

    for (;;) {
      signal.throwIfAborted();
      const [assistantMemory, globalMemory, preSnapshot] = await Promise.all([
        deps.listAssistantMemory(assistantId),
        deps.listGlobalMemory(),
        deps.snapshotAssistantMemoryRaw(assistantId),
      ]);
      signal.throwIfAborted();

      const { modelRef, maxOutputTokens } = session.modelInfo();
      const slash = modelRef.indexOf("/");
      const modelId = slash >= 0 ? modelRef.slice(slash + 1) : modelRef;
      const outputCap = Math.min(
        CONSOLIDATE_MAX_OUTPUT_TOKENS,
        maxOutputTokens ?? CONSOLIDATE_MAX_OUTPUT_TOKENS,
      );
      const userMessage = formatConsolidationUserMessage({
        today: formatLocalDate(new Date(now())),
        assistantMemory,
        globalMemory,
        batch,
      });

      const request: ModelRequest = {
        purpose: "memory_consolidate",
        model: modelId,
        system: [{ text: ASSISTANT_MEMORY_CONSOLIDATE_SYSTEM_PROMPT }],
        messages: [{ role: "user", content: [{ type: "text", text: userMessage }] }],
        tools: [],
        maxOutputTokens: outputCap,
        sessionId: session.id,
      };

      const firstItem = batch.items[0];
      const batchKey =
        firstItem === undefined ? "empty:0" : `${firstItem.sessionId}:${String(firstItem.seq)}`;
      let callResult:
        | { text: string; usage?: Usage | undefined; finishReason?: FinishReason | undefined }
        | undefined;
      let countedFailure: { reason: string; usage?: Usage | undefined } | undefined;
      let uncountedFailure: { reason: string } | undefined;

      try {
        callResult = await session.callModel(request, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        const classified = classifyFailure(error);
        if (classified.counted) countedFailure = { reason: classified.reason };
        else uncountedFailure = { reason: classified.reason };
      }

      signal.throwIfAborted();

      if (callResult !== undefined) {
        if (callResult.finishReason === "length") {
          if (batch.items.length > 1) {
            batch = halveBatch(batch);
            continue;
          }
          countedFailure = { reason: "length", usage: callResult.usage };
        } else if (callResult.finishReason === "content_filter") {
          countedFailure = { reason: "content_filter", usage: callResult.usage };
        } else if (callResult.text === "") {
          countedFailure = { reason: "empty_response", usage: callResult.usage };
        } else {
          const parsed = parseConsolidationResponse(callResult.text);
          if (parsed === undefined) {
            countedFailure = { reason: "invalid_json", usage: callResult.usage };
          } else {
            const existingNames = new Set(assistantMemory.map((m) => m.name));
            const validated = validateConsolidationItems(parsed, batch, existingNames);
            signal.throwIfAborted();
            const applied = await deps.applyAssistantMemoryChanges(assistantId, preSnapshot, {
              saves: validated.saves,
              deletes: validated.deletes,
            });
            signal.throwIfAborted();
            await session.emitConsolidated({
              through: batch.through,
              saved: applied.saved,
              deleted: applied.deleted,
              rejected: validated.rejected,
              ...(callResult.usage !== undefined ? { usage: callResult.usage } : {}),
              model: modelRef,
            });
            failureStreak = undefined;
            lastFailureAt = undefined;
            return "more";
          }
        }
      }

      if (countedFailure !== undefined) {
        const count = failureStreak?.key === batchKey ? failureStreak.count + 1 : 1;
        failureStreak = { key: batchKey, count };
        if (count >= MAX_COUNTED_FAILURES) {
          deps.diagnostics.record("assistant.memory_consolidate_skipped", {
            assistantId,
            sessionId: session.id,
            through: batch.through,
            reason: countedFailure.reason,
            attempts: count,
          });
          await session.emitConsolidated({
            through: batch.through,
            saved: [],
            deleted: [],
            rejected: 0,
            ...(countedFailure.usage !== undefined ? { usage: countedFailure.usage } : {}),
            model: modelRef,
          });
          failureStreak = undefined;
          lastFailureAt = undefined;
          return "more";
        }
        deps.diagnostics.record("assistant.memory_consolidate_failed", {
          assistantId,
          sessionId: session.id,
          reason: countedFailure.reason,
          counted: true,
          attempts: count,
        });
        lastFailureAt = now();
        return "failed";
      }

      deps.diagnostics.record("assistant.memory_consolidate_failed", {
        assistantId,
        sessionId: session.id,
        reason: uncountedFailure?.reason ?? "unknown",
        counted: false,
      });
      lastFailureAt = now();
      return "failed";
    }
  }

  function startRun(session: ConsolidatorSession, assistantId: string): void {
    const ac = new AbortController();
    inFlightController = ac;
    const run = (async () => {
      try {
        while (!ac.signal.aborted && !detached && activeSession === session) {
          const outcome = await runOneBatch(session, assistantId, ac.signal);
          if (outcome === "done") {
            caughtUp = true;
            break;
          }
          if (outcome !== "more") break;
          // 回填时如果期间来了新一轮或刚结束新一轮未满空闲阈值，停下等下次空闲再接着做
          if (!session.isConsolidationIdle() || now() < nextTargetTime()) break;
        }
      } catch (error) {
        if (!ac.signal.aborted) {
          deps.diagnostics.record("assistant.memory_consolidate_failed", {
            assistantId,
            sessionId: session.id,
            reason: error instanceof Error ? error.name : "unexpected_error",
            counted: false,
          });
          lastFailureAt = now();
        }
      } finally {
        if (inFlightController === ac) {
          inFlightController = undefined;
          inFlightPromise = undefined;
        }
        if (!detached && activeSession === session) {
          scheduleCheck();
        }
      }
    })();
    inFlightPromise = run;
  }

  function attach(session: ConsolidatorSession, assistantId: string): void {
    clearTimer();
    unsubSession?.();
    unsubState?.();
    activeSession = session;
    activeAssistantId = assistantId;
    detached = false;
    caughtUp = false;
    lastFailureAt = undefined;
    failureStreak = undefined;
    lastTurnEndAt = initialTurnEndTime(session);

    unsubSession = session.subscribe((event) => {
      if (event.type === "turn.completed") {
        lastTurnEndAt = now();
        caughtUp = false;
        scheduleCheck();
      } else if (
        event.type === "runtime.status" ||
        event.type === "context.compacted" ||
        event.type === "session.rewound" ||
        event.type === "permission.resolved" ||
        event.type === "subagent.permissions" ||
        event.type === "input.pending"
      ) {
        scheduleCheck();
      }
    });
    unsubState = session.onStateChange(() => {
      scheduleCheck();
    });
    // 不拖慢启动：在下一轮事件循环安排定时器
    scheduleCheck();
  }

  async function detach(): Promise<void> {
    detached = true;
    clearTimer();
    unsubSession?.();
    unsubSession = undefined;
    unsubState?.();
    unsubState = undefined;
    activeSession = undefined;
    activeAssistantId = undefined;
    inFlightController?.abort();
    const pending = inFlightPromise;
    if (pending !== undefined) {
      await pending.catch(() => undefined);
    }
  }

  return { attach, detach };
}
