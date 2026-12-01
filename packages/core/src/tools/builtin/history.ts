import {
  HISTORY_READ_DEFAULT_CHARS,
  HISTORY_READ_MAX_CHARS,
  HISTORY_SEARCH_DEFAULT_LIMIT,
  HISTORY_SEARCH_MAX_LIMIT,
  type HistoryReadInput,
  type HistoryReadPage,
  type HistorySearchInput,
  type HistorySearchPage,
} from "../../protocol/history-recall.js";
import type { ToolDefinition, ToolResult } from "../types.js";

// ADR-0137：按 ctx.callId 所在的模型步骤截取历史，依赖「这是模型发起的调用」，不进代码目录
const traits = {
  mutates: false,
  fileEffects: "none",
  concurrencySafe: true,
  codeCallable: false,
} as const;
const seqSchema = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } as const;

const invalidInput = (message: string): Promise<ToolResult<never>> =>
  Promise.resolve({
    status: "error",
    modelContent: message,
    error: { code: "invalid_input", message },
  });

export const historyReadTool: ToolDefinition<HistoryReadInput, HistoryReadPage> = {
  name: "history_read",
  description:
    `读取当前会话有效历史的原文。fromSeq、toSeq 含两端，toSeq 缺省时读到当前工具调用所在步骤之前。` +
    `maxChars 缺省 ${HISTORY_READ_DEFAULT_CHARS}，最大 ${HISTORY_READ_MAX_CHARS}。` +
    `工具调用及其结果成组返回。如果只返回一页，可从 nextSeq 续读。`,
  inputSchema: {
    type: "object",
    properties: {
      fromSeq: { type: "integer" },
      toSeq: { type: "integer" },
      maxChars: { type: "integer", minimum: 1, maximum: HISTORY_READ_MAX_CHARS },
    },
    required: ["fromSeq"],
    additionalProperties: false,
  },
  traits: {
    ...traits,
    maxModelChars: HISTORY_READ_MAX_CHARS + 128,
    // JSON may need six characters to encode a single UTF-16 code unit.
    maxOutputChars: 6 * HISTORY_READ_MAX_CHARS + 128,
  },
  permissionSubjects: () => [],
  execute(input, ctx) {
    const page = ctx.history?.read(input, ctx.callId);
    if (page === undefined) return invalidInput("当前会话的历史读取不可用。");
    if ("error" in page) return invalidInput(page.error);
    const text = page.text === "" ? "此范围内没有可显示的历史。" : page.text;
    return Promise.resolve({
      status: "ok",
      modelContent:
        page.nextSeq === undefined ? text : `${text}\n\n[续读 nextSeq: ${page.nextSeq}]`,
      output: page,
    });
  },
};

export const historySearchTool: ToolDefinition<HistorySearchInput, HistorySearchPage> = {
  name: "history_search",
  description:
    `在当前会话有效历史中的用户消息、助手正文、工具结果和历次摘要里搜索子串，忽略大小写。` +
    `before 只取 seq 更小的命中，结果按 seq 降序。limit 缺省 ${HISTORY_SEARCH_DEFAULT_LIMIT}，最大 ${HISTORY_SEARCH_MAX_LIMIT}。`,
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1 },
      before: seqSchema,
      limit: { type: "integer", minimum: 1, maximum: HISTORY_SEARCH_MAX_LIMIT },
    },
    required: ["query"],
    additionalProperties: false,
  },
  traits: { ...traits, maxModelChars: 40_000, maxOutputChars: 512_000 },
  permissionSubjects: () => [],
  execute(input, ctx) {
    const page = ctx.history?.search(input, ctx.callId);
    if (page === undefined) return invalidInput("当前会话的历史搜索不可用。");
    const last = page.hits.at(-1);
    return Promise.resolve({
      status: "ok",
      modelContent: [
        ...page.hits.map(
          ({ seq, kind, name, snippet }) =>
            `[seq ${seq}] [${kind}${name === undefined ? "" : ` ${name}`}] ${snippet}`,
        ),
        last === undefined
          ? "没有匹配的历史。"
          : `hasMore: ${page.hasMore}${page.hasMore ? `（续搜 before: ${last.seq}）` : ""}`,
      ].join("\n"),
      output: page,
    });
  },
};
