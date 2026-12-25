import { randomUUID } from "node:crypto";
import type { PermissionReply, QuestionAnswer } from "../../protocol/index.js";
import type { ToolDefinition, ToolResult } from "../types.js";

const common = {
  externalAgentExposed: true,
  mutates: false,
  fileEffects: "none",
  concurrencySafe: true,
  topLevelOnly: true,
} as const;
const sessionMutation = {
  externalAgentExposed: true,
  mutates: true,
  fileEffects: "none",
  concurrencySafe: false,
  topLevelOnly: true,
} as const;
type Obj = Record<string, unknown>;
// 字符串输出（session_read 的已格式化文本）原样给模型，不再编码第二次
const result = (output: unknown): ToolResult => ({
  status: "ok",
  modelContent: typeof output === "string" ? output : JSON.stringify(output),
  output,
});
const failure = (code: string, message: string): ToolResult => ({
  status: "error",
  modelContent: `${code}: ${message}`,
  error: { code, message },
});
const need = (ctx: Parameters<NonNullable<ToolDefinition["execute"]>>[1]) => ctx.sessions;
const dispatchId = (): string => randomUUID();
const promptSchema = { type: "string", minLength: 1 } as const;
const stringProp = { type: "string", minLength: 1 } as const;

function objectInput(value: unknown): Obj {
  return value as Obj;
}
function permissionReply(value: unknown): PermissionReply {
  return value as PermissionReply;
}
function answerList(value: unknown): QuestionAnswer[] {
  return value as QuestionAnswer[];
}

function permissionSubject(
  action: string,
  target: (input: Obj, ctx: Parameters<NonNullable<ToolDefinition["execute"]>>[1]) => string,
  reply?: (input: Obj) => "deny" | "allow" | "persistent",
) {
  return (input: Obj, ctx: Parameters<NonNullable<ToolDefinition["execute"]>>[1]) => [
    {
      kind: "session" as const,
      target: `${action}:${target(input, ctx)}`,
      ...(typeof input.prompt === "string" ? { detail: input.prompt } : {}),
      ...(reply ? { replyClass: reply(input) } : {}),
    },
  ];
}

interface OrganizeInput {
  action: "rename" | "archive" | "unarchive";
  sessionId: string;
  title?: string;
}
interface ManageInput {
  action: OrganizeInput["action"] | "watch" | "unwatch" | "set_model";
  sessionId: string;
  title?: string;
  model?: string;
  reasoningEffort?: string;
}
const change = (label: string, from: string | undefined, to: string | undefined) =>
  `${label}：${from ?? "未设置"}${to !== undefined && to !== from ? ` → ${to}` : ""}`;
export function createSessionManageTool(
  manage: (input: OrganizeInput) => Promise<void>,
): ToolDefinition<ManageInput> {
  return {
    name: "session_manage",
    description:
      "按用户要求管理顶层会话。rename 重命名，需要 title；archive 归档；unarchive 恢复。watch 盯着一个会话，它停下来时自动回报一次，中途等确认或提问时也会回报；结果里 watching 为 true 才算登记成功。unwatch 不再盯。set_model 给已有会话换模型（model，写成 服务商/模型）、思考档位（reasoningEffort）或两者；正在跑的一轮会停下，换好后在原会话接着做并自动回报，不要另开会话或重发任务。",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["rename", "archive", "unarchive", "watch", "unwatch", "set_model"],
        },
        sessionId: stringProp,
        title: { type: "string" },
        model: stringProp,
        reasoningEffort: stringProp,
      },
      required: ["action", "sessionId"],
      additionalProperties: false,
    },
    traits: { ...sessionMutation, externalAgentExposed: false, userTurnOnly: true },
    validateInput: ({ action, title, model, reasoningEffort }) => {
      if ((action === "rename") !== (title !== undefined)) return "只有 rename 需要 title";
      const changes = model !== undefined || reasoningEffort !== undefined;
      return (action === "set_model") === changes
        ? undefined
        : "set_model 需要 model 或 reasoningEffort，其他动作不需要";
    },
    permissionSubjects: ({ action, sessionId, title }) => [
      {
        kind: "session",
        target: (action === "set_model" ? "model" : action) + ":" + sessionId,
        ...(title !== undefined ? { detail: title } : {}),
      },
    ],
    async resolveSubject(request, scope, input) {
      if (!request.target.startsWith("model:")) return { ...request, kind: "session" };
      const session = await scope.sessions?.resolve({
        action: "model",
        target: request.target.slice("model:".length),
      });
      if (!session) throw new Error("目标会话不存在或不可读取");
      const to = objectInput(input ?? {}) as Partial<ManageInput>;
      return {
        kind: "session",
        target: request.target,
        elevated: session.elevated,
        detail: [
          session.title,
          `工作区：${session.cwd}`,
          `权限预设：${session.permissionPreset}`,
          change("模型", session.model, to.model),
          change("思考档位", session.reasoningEffort, to.reasoningEffort),
          ...(session.running ? ["会停下当前这一轮，换好后接着做"] : []),
        ].join("\n"),
      };
    },
    async execute(input, ctx) {
      try {
        const { action, sessionId } = input;
        if (action === "watch" || action === "unwatch" || action === "set_model") {
          const sessions = need(ctx);
          if (!sessions) return failure("unavailable", "会话工具不可用");
          if (action === "watch")
            return result(await sessions.watch({ sessionId, dispatchId: dispatchId() }));
          if (action === "unwatch") return result(await sessions.unwatch({ sessionId }));
          return result(
            await sessions.setModel({
              sessionId,
              dispatchId: dispatchId(),
              model: input.model,
              reasoningEffort: input.reasoningEffort,
            }),
          );
        }
        await manage({ ...input, action });
        return result({ sessionId, action });
      } catch (error) {
        return failure(
          error instanceof Error && "code" in error ? String(error.code) : "invalid_input",
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  };
}
const sessionList: ToolDefinition = {
  name: "session_list",
  description:
    "列出最近的顶层会话及其状态、来源与权限预设。派发工作后结束本轮并等待自动回报，不要轮询。",
  inputSchema: {
    type: "object",
    properties: {
      cwd: stringProp,
      archived: { type: "boolean", description: "为 true 时只列已归档的会话。" },
      limit: { type: "integer", minimum: 1, maximum: 100 },
    },
    additionalProperties: false,
  },
  traits: common,
  permissionSubjects: () => [],
  async execute(input, ctx) {
    const sessions = need(ctx);
    return sessions
      ? result(await sessions.list(input as { cwd?: string; limit?: number; archived?: boolean }))
      : failure("unavailable", "会话工具不可用");
  },
};

const sessionRead: ToolDefinition = {
  name: "session_read",
  description: "读取顶层会话最近几轮的正文与工具摘要。派发工作后结束本轮并等待自动回报，不要轮询。",
  inputSchema: {
    type: "object",
    properties: { sessionId: stringProp, turns: { type: "integer", minimum: 1, maximum: 50 } },
    required: ["sessionId"],
    additionalProperties: false,
  },
  traits: common,
  permissionSubjects: permissionSubject("read", (i) => String(i.sessionId)),
  async resolveSubject(request, scope) {
    const target = request.target.slice("read:".length);
    const session = await scope.sessions?.resolve({ action: "read", target });
    if (!session) throw new Error("目标会话不存在或不可读取");
    return {
      kind: "session",
      target: request.target,
      detail: `${session.title}\n工作区：${session.cwd}\n权限预设：${session.permissionPreset}`,
    };
  },
  async execute(input, ctx) {
    const sessions = need(ctx);
    return sessions
      ? result(await sessions.read(input as { sessionId: string; turns?: number }))
      : failure("unavailable", "会话工具不可用");
  },
};

const modelList: ToolDefinition = {
  name: "model_list",
  description: "列出可用模型和默认模型。",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  traits: common,
  permissionSubjects: () => [],
  async execute(_input, ctx) {
    const sessions = need(ctx);
    return sessions ? result(await sessions.models()) : failure("unavailable", "会话工具不可用");
  },
};

const sessionStart: ToolDefinition = {
  name: "session_start",
  description:
    "在指定目录启动顶层会话并提交任务（有项目配置时须先信任），立即返回 sessionId；本轮随后结束并等待自动回报，不要轮询。回报格式为 <session-report>，最终回报含目标轮次完整最终答复。",
  inputSchema: {
    type: "object",
    properties: {
      cwd: stringProp,
      prompt: promptSchema,
      title: stringProp,
      model: stringProp,
      reasoningEffort: { type: "string" },
      permissionPreset: stringProp,
    },
    required: ["cwd", "prompt"],
    additionalProperties: false,
  },
  traits: sessionMutation,
  permissionSubjects: permissionSubject("start", (i) => String(i.cwd)),
  async resolveSubject(request, scope, input) {
    const target = request.target.slice("start:".length);
    const options = objectInput(input ?? {});
    const session = await scope.sessions?.resolve({
      action: "start",
      target,
      permissionPreset: options.permissionPreset as string | undefined,
      title: options.title as string | undefined,
    });
    return {
      kind: "session",
      target: request.target,
      detail: session
        ? `${session.title}\n工作区：${session.cwd}\n权限预设：${session.permissionPreset}\n\n${request.detail ?? ""}`
        : `${target}\n\n${request.detail ?? ""}`,
    };
  },
  async execute(input, ctx) {
    const sessions = need(ctx);
    if (!sessions) return failure("unavailable", "会话工具不可用");
    return result(
      await sessions.start({
        ...(input as Omit<
          Parameters<NonNullable<typeof sessions.start>>[0],
          "dispatchId" | "fromSessionId"
        >),
        dispatchId: dispatchId(),
        fromSessionId: ctx.sessionId,
      }),
    );
  },
};

const sessionSend: ToolDefinition = {
  name: "session_send",
  description:
    "向顶层会话排入一条消息，不打断当前轮次；空闲时立即开始。派发后结束本轮并等待自动回报，不要轮询。",
  inputSchema: {
    type: "object",
    properties: { sessionId: stringProp, prompt: promptSchema },
    required: ["sessionId", "prompt"],
    additionalProperties: false,
  },
  traits: sessionMutation,
  permissionSubjects: permissionSubject("send", (i) => String(i.sessionId)),
  async resolveSubject(request, scope) {
    const session = await scope.sessions?.resolve({
      action: "send",
      target: request.target.slice("send:".length),
    });
    return {
      ...request,
      ...(session
        ? {
            elevated: session.elevated,
            detail: `${session.title}\n工作区：${session.cwd}\n权限预设：${session.permissionPreset}\n\n${request.detail ?? ""}`,
          }
        : {}),
    };
  },
  async execute(input, ctx) {
    const sessions = need(ctx);
    return sessions
      ? result(
          await sessions.send({
            ...(input as { sessionId: string; prompt: string }),
            dispatchId: dispatchId(),
            fromSessionId: ctx.sessionId,
          }),
        )
      : failure("unavailable", "会话工具不可用");
  },
};

const sessionInterrupt: ToolDefinition = {
  name: "session_interrupt",
  description: "中断顶层会话当前轮次。",
  inputSchema: {
    type: "object",
    properties: { sessionId: stringProp },
    required: ["sessionId"],
    additionalProperties: false,
  },
  traits: sessionMutation,
  permissionSubjects: permissionSubject("interrupt", (i) => String(i.sessionId)),
  async resolveSubject(request, scope) {
    const id = request.target.slice("interrupt:".length);
    const s = await scope.sessions?.resolve({ action: "interrupt", target: id });
    return {
      kind: "session",
      target: request.target,
      ...(s
        ? {
            elevated: s.elevated,
            detail: `${s.title}\n工作区：${s.cwd}\n权限预设：${s.permissionPreset}`,
          }
        : {}),
    };
  },
  async execute(input, ctx) {
    const sessions = need(ctx);
    return sessions
      ? result(await sessions.interrupt(input as { sessionId: string }))
      : failure("unavailable", "会话工具不可用");
  },
};

const sessionAnswer: ToolDefinition = {
  name: "session_answer",
  description: "回答顶层会话当前挂起的问题。",
  inputSchema: {
    type: "object",
    properties: {
      sessionId: stringProp,
      requestId: stringProp,
      answers: { type: "array", items: { type: "object" } },
    },
    required: ["sessionId", "requestId", "answers"],
    additionalProperties: false,
  },
  traits: sessionMutation,
  permissionSubjects: permissionSubject("answer", (i) => String(i.sessionId)),
  async resolveSubject(request, scope) {
    const id = request.target.slice("answer:".length);
    const s = await scope.sessions?.resolve({ action: "answer", target: id });
    return {
      kind: "session",
      target: request.target,
      ...(s
        ? {
            elevated: s.elevated,
            ownDispatch: s.ownDispatch,
            detail: `${s.title}\n工作区：${s.cwd}\n权限预设：${s.permissionPreset}`,
          }
        : { ownDispatch: false }),
    };
  },
  async execute(input, ctx) {
    const sessions = need(ctx);
    return sessions
      ? result(
          await sessions.answer({
            ...(input as { sessionId: string; requestId: string; answers: QuestionAnswer[] }),
            answers: answerList(objectInput(input).answers),
          }),
        )
      : failure("unavailable", "会话工具不可用");
  },
};

const sessionRespondPermission: ToolDefinition = {
  name: "session_respond_permission",
  description: "回复顶层会话或其子代理转发的权限确认。",
  inputSchema: {
    type: "object",
    properties: {
      sessionId: stringProp,
      requestId: stringProp,
      childSessionId: stringProp,
      reply: {
        type: "object",
        properties: {
          decision: { type: "string", enum: ["allow", "deny"] },
          stop: { type: "boolean" },
          remember: { type: "string", enum: ["session", "project", "always", "pattern"] },
          pattern: stringProp,
          feedback: { type: "string" },
        },
        required: ["decision"],
        additionalProperties: false,
      },
    },
    required: ["sessionId", "requestId", "reply"],
    additionalProperties: false,
  },
  traits: sessionMutation,
  permissionSubjects: permissionSubject(
    "approve",
    (i) => String(i.sessionId),
    (i) => {
      const r = permissionReply(i.reply);
      return r.decision === "deny"
        ? "deny"
        : r.remember === "project" || r.remember === "always" || r.remember === "pattern"
          ? "persistent"
          : "allow";
    },
  ),
  async resolveSubject(request, scope) {
    const id = request.target.slice("approve:".length);
    const s = await scope.sessions?.resolve({ action: "approve", target: id });
    return {
      kind: "session",
      target: request.target,
      ...(s
        ? {
            elevated: s.elevated,
            ownDispatch: s.ownDispatch,
            detail: `${s.title}\n工作区：${s.cwd}\n权限预设：${s.permissionPreset}`,
          }
        : { ownDispatch: false }),
    };
  },
  async execute(input, ctx) {
    const sessions = need(ctx);
    return sessions
      ? result(
          await sessions.respondPermission({
            ...(input as {
              sessionId: string;
              requestId: string;
              childSessionId?: string;
              reply: PermissionReply;
            }),
            reply: permissionReply(objectInput(input).reply),
          }),
        )
      : failure("unavailable", "会话工具不可用");
  },
};

export const sessionTools: ToolDefinition[] = [
  sessionList,
  sessionRead,
  modelList,
  sessionStart,
  sessionSend,
  sessionInterrupt,
  sessionAnswer,
  sessionRespondPermission,
];
for (const tool of sessionTools) {
  const execute = tool.execute.bind(tool);
  tool.execute = async (input, context) => {
    try {
      return await execute(input, context);
    } catch (error) {
      const code =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string"
          ? error.code
          : "tool_failed";
      return failure(code, error instanceof Error ? error.message : String(error));
    }
  };
}
