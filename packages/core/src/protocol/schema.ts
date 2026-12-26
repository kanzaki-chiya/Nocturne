/**
 * 持久化事件的运行时校验与稳定序列化（events.md 第 5、8 节）。
 * 会话恢复时逐行使用；不认识的持久化事件类型必须拒绝（session_log_newer）。
 * 已知事件中的未知字段按演进规则忽略（Zod object 默认剥离）。
 */
import { z } from "zod";
import { DURABLE_EVENT_TYPES, type DurableEvent, type DurableType } from "./events.js";
import { PROTOCOL_ENDPOINTS, normalizePermissionPreset, type ModelProtocol } from "./types.js";
import { GOAL_STATUSES } from "./work-modes.js";

// ── 公共类型 schema ────────────────────────────────────────

const modelRefSchema = z.object({
  provider: z.string(),
  model: z.string(),
});

const contentBlockSchema = z.union([
  z.object({
    type: z.literal("text"),
    text: z.string(),
    provider: z.string().optional(),
    providerData: z.unknown().optional(),
  }),
  z.object({
    type: z.literal("reasoning"),
    text: z.string(),
    provider: z.string().optional(),
    providerData: z.unknown().optional(),
  }),
]);

const toolCallRefSchema = z.object({
  callId: z.string(),
  providerCallId: z.string().optional(),
  providerData: z.unknown().optional(),
  name: z.string(),
  input: z.unknown().optional(),
  rawInput: z.string().optional(),
});

const usageSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number().optional(),
  cacheWriteTokens: z.number().optional(),
  reasoningTokens: z.number().optional(),
});

const assistantTimingSchema = z.object({
  ttftMs: z.number().nonnegative().optional(),
  durationMs: z.number().nonnegative(),
});

/** 权限主体的 kind（含 subagent；Grant 与规则共用，config 不再维护第二份枚举） */
export const subjectKindSchema = z.enum([
  "read",
  "edit",
  "shell",
  "network",
  "mcp",
  "subagent",
  "schedule",
  "assistant",
  "memory",
  "session",
  "app",
  "site",
  "page",
]);

const permissionSubjectSchema = z.object({
  kind: subjectKindSchema,
  builtinAccess: z.enum(["read", "write"]).optional(),
  builtinAction: z.string().optional(),
  elevated: z.boolean().optional(),
  ownDispatch: z.boolean().optional(),
  replyClass: z.enum(["deny", "allow", "persistent"]).optional(),
  app: z
    .object({
      pid: z.number().optional(),
      windowId: z.number().optional(),
      name: z.string().optional(),
      title: z.string().optional(),
      icon: z.string().optional(),
      identity: z.string().optional(),
      packageFamilyName: z.string().optional(),
    })
    .optional(),
  appUnresolved: z.boolean().optional(),
  target: z.string(),
  detail: z.string().optional(),
  browser: z.enum(["chrome", "edge"]).optional(),
  resolved: z.string().optional(),
  where: z.enum(["workspace", "outside"]).optional(),
  // ADR-0022：执行该命令的 shell 种类（旧日志无此字段 → 按 POSIX 保守求值）
  shell: z.string().optional(),
});

const permissionActionSchema = z.enum(["allow", "ask", "deny"]);
// "hook" 在 Phase 5 已写入日志（PermissionRequest / PreToolUse 的结算来源）；
// 漏列会让含该来源的会话在恢复时校验失败——补齐是缺陷修复而非演进
const permissionSourceSchema = z.enum([
  "user",
  "rule",
  "grant",
  "hook",
  "reviewer",
  "non_interactive",
  "cancelled",
]);

const grantHitSchema = z.object({
  scope: z.enum(["session", "project"]),
  createdAt: z.string(),
  match: z.literal("pattern").optional(),
  pattern: z.string().optional(),
});

const finishReasonSchema = z.enum(["stop", "tool_calls", "length", "content_filter", "other"]);

/** ReasoningEffort（types.ts）：七档中性思考档位，ADR-0018 */
const reasoningEffortSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const sessionReasoningEffortSchema = reasoningEffortSchema.or(z.enum(["auto", "default"]));

const errorInfoSchema = z.object({ code: z.string(), message: z.string() });

const imageRegionSchema = z.object({
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

const processedImageSchema = z.object({
  file: z.string(),
  mimeType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
  bytes: z.number().int().nonnegative(),
  sha256: z.string(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  region: imageRegionSchema,
});

/** ImageAttachment（ADR-0023 第 2 节、ADR-0090）：事件里只有引用，字节在附件目录 */
const imageAttachmentSchema = z.object({
  type: z.literal("image"),
  file: z.string(),
  mimeType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
  bytes: z.number().int().nonnegative(),
  sha256: z.string(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  label: z.string().optional(),
  source: z.enum(["paste", "read", "mcp"]),
  processed: z.array(processedImageSchema).min(1).optional(),
});

const fileAttachmentSchema = z.object({
  type: z.literal("file"),
  file: z.string(),
  bytes: z.number().int().nonnegative(),
  sha256: z.string(),
  label: z.string(),
  mimeType: z.string().optional(),
  text: z.object({ lines: z.number().int().nonnegative() }).optional(),
  source: z.enum(["paste", "upload", "answer"]),
});

const inlinePageFromSchema = z.object({
  session: z.string().min(1),
  page: z.string().min(1),
});

const inlinePageMetaSchema = z.object({
  title: z.string(),
  page: z.string().min(1).optional(),
  version: z.number().int().positive().optional(),
  display: z.enum(["inline", "panel"]).optional(),
  from: inlinePageFromSchema.optional(),
});

const toolResultFileAttachmentSchema = fileAttachmentSchema.extend({
  inline: inlinePageMetaSchema.optional(),
});

const fileRefSchema = z.object({
  path: z.string(),
  kind: z.enum(["file", "directory", "image"]),
  lines: z.number().int().nonnegative().optional(),
  totalLines: z.number().int().nonnegative().optional(),
  chars: z.number().int().nonnegative(),
  truncated: z.boolean(),
});

const pageCommentItemSchema = z.union([
  z.object({ id: z.string().optional(), replyTo: z.string().min(1), note: z.string() }),
  z.object({
    id: z.string().optional(),
    replyTo: z.undefined().optional(),
    path: z.string(),
    text: z.string(),
    x: z.number(),
    y: z.number(),
    note: z.string(),
  }),
]);

const pageCommentsSchema = z.object({
  page: z.string().min(1),
  version: z.number().int().positive(),
  title: z.string(),
  comments: z.array(pageCommentItemSchema).min(1),
});

const sessionAgentSchema = z.object({
  recipe: z.string(),
  externalSessionId: z.string().optional(),
});

const externalPermissionOptionSchema = z.object({
  optionId: z.string(),
  name: z.string(),
  kind: z.string().optional(),
});

const assistantApprovalSchema = z.object({
  requestId: z.string(),
  callId: z.string(),
  targets: z.array(z.string()),
});

const messageQuoteSchema = z.object({
  text: z.string(),
  seq: z.number().int().positive().optional(),
});

const sessionWatchSchema = z.object({ dispatchId: z.string(), targetSessionId: z.string() });

// ── payload schema ─────────────────────────────────────────

const payloadSchemas = {
  "session.dispatched": z.object({
    dispatchId: z.string(),
    targetSessionId: z.string(),
    action: z.enum(["start", "send"]),
  }),
  "session.watched": sessionWatchSchema,
  "session.unwatched": sessionWatchSchema,
  "session.rewound": z.object({
    targetSeq: z.number().int().positive(),
    mode: z.enum(["both", "conversation", "files"]),
    files: z.array(
      z.object({
        path: z.string(),
        result: z.enum(["restored", "deleted", "skipped", "failed"]),
        reason: z.string().optional(),
      }),
    ),
    fork: z.literal(true).optional(),
  }),
  "checkpoint.file": z.intersection(
    z.object({ callId: z.string(), path: z.string(), sessionId: z.string().optional() }),
    z.discriminatedUnion("phase", [
      z.object({
        phase: z.literal("before"),
        before: z.union([
          z.object({
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
            size: z.number().int().nonnegative(),
          }),
          z.null(),
          z.object({ untracked: z.string() }),
        ]),
      }),
      z.object({
        phase: z.literal("after"),
        sha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .nullable(),
      }),
    ]),
  ),
  "session.titled": z
    .object({
      title: z.string(),
      source: z.enum(["generated", "user"]).optional(),
      model: z.string().optional(),
      usage: usageSchema.optional(),
    })
    .refine((p) => p.title !== "" || p.source === "user"),
  "session.code_mode": z.object({ enabled: z.boolean() }),
  "page.model_called": z.object({
    page: z.string().min(1),
    model: z.string().min(1),
    usage: usageSchema.optional(),
    durationMs: z.number().nonnegative(),
    outcome: z.enum(["ok", "error", "aborted"]),
  }),
  "page.comment_resolved": z.object({ page: z.string().min(1), comment: z.string().min(1) }),
  "attachment.described": z.object({
    attachmentRef: z.object({
      seq: z.number().int().positive(),
      index: z.number().int().nonnegative(),
    }),
    model: z.string(),
    text: z.string(),
    usage: usageSchema.optional(),
  }),
  "session.created": z.object({
    imported: z
      .object({
        source: z.enum(["claude-code", "codex"]),
        sourceId: z.string().min(1),
        importedAt: z.iso.datetime(),
      })
      .optional(),
    assistant: z
      .object({ assistantId: z.string().min(1), part: z.number().int().positive() })
      .optional(),
    formatVersion: z.number().int(),
    nocturneVersion: z.string(),
    cwd: z.string(),
    workspaceRoot: z.string(),
    model: modelRefSchema,
    permissionPreset: z.string().transform(normalizePermissionPreset),
    reasoningEffort: sessionReasoningEffortSchema.optional(),
    parent: z.object({ sessionId: z.string(), callId: z.string() }).optional(),
    forkedFrom: z.object({ sessionId: z.string(), seq: z.number().int().positive() }).optional(),
    schedule: z
      .object({
        taskId: z.string(),
        scheduledAt: z.string(),
        trigger: z.enum(["schedule", "catchup", "manual"]),
      })
      .optional(),
    client: z
      .discriminatedUnion("kind", [
        z.object({
          kind: z.literal("agent"),
          name: z.string(),
          deviceId: z.string(),
          id: z.string().optional(),
        }),
        z.object({ kind: z.literal("session"), sessionId: z.string() }),
      ])
      .optional(),
    suite: z
      .object({
        id: z.string(),
        role: z.enum(["coordinator", "thread"]),
        threadId: z.string().optional(),
      })
      .optional(),
    agent: sessionAgentSchema.optional(),
  }),
  "session.config_changed": z.object({
    agent: sessionAgentSchema.optional(),
    model: modelRefSchema.optional(),
    permissionPreset: z.string().transform(normalizePermissionPreset).optional(),
    reasoningEffort: sessionReasoningEffortSchema.optional(),
    shell: z.object({ kind: z.string(), path: z.string() }).optional(),
    branch: z.object({ current: z.string(), previous: z.string().optional() }).optional(),
    worktree: z
      .object({ current: z.string(), previous: z.string(), branch: z.string().optional() })
      .optional(),
    // ADR-0076：目标模式；旧版本读取时丢弃
    goal: z
      .object({
        objective: z.string(),
        status: z.enum(GOAL_STATUSES),
        maxMinutes: z.number().positive().optional(),
        maxRounds: z.number().int().positive().optional(),
        reason: z.string().optional(),
      })
      .nullable()
      .optional(),
    // ADR-0076：计划模式；null = 退出
    plan: z.object({ restorePreset: z.string() }).nullable().optional(),
    mcp: z
      .array(
        z.object({
          server: z.string(),
          available: z.boolean(),
          reason: z.string().optional(),
          autoRetry: z.boolean().optional(),
        }),
      )
      .optional(),
  }),
  "shell.task_stopped": z.object({
    taskId: z.string(),
    callId: z.string(),
    status: z.literal("killed"),
    source: z.enum(["user", "model"]),
    exitCode: z.number().int().optional(),
    signal: z.string().optional(),
  }),
  "shell.result_discarded": z.object({
    taskId: z.string(),
    callId: z.string(),
    status: z.enum(["exited", "timeout", "killed", "interrupted"]),
    exitCode: z.number().int().optional(),
    signal: z.string().optional(),
  }),
  "turn.started": z.object({ turnIndex: z.number().int() }),
  "assistant.notified": z.object({ title: z.string(), body: z.string() }),
  "assistant.chat_delivery": z.object({
    turnId: z.string(),
    requestId: z.string().optional(),
    platform: z.string(),
    connection: z.string(),
    status: z.enum(["sent", "failed", "unknown", "waiting"]),
  }),
  "assistant.approval_snapshot": z.object({ pending: z.array(assistantApprovalSchema) }),
  "assistant.approval_expired": assistantApprovalSchema,
  "assistant.memory_consolidated": z.object({
    through: z.object({ sessionId: z.string(), seq: z.number().int().positive() }),
    saved: z.array(z.string()),
    deleted: z.array(z.string()),
    rejected: z.number().int().nonnegative(),
    usage: usageSchema.optional(),
    model: z.string(),
  }),
  "message.user": z.object({
    localTimeContext: z.string().optional(),
    origin: z.enum(["user", "schedule"]).optional(),
    channel: z
      .object({
        platform: z.string(),
        connection: z.string(),
        input: z.string().optional(),
        sentAt: z.string().optional(),
        quoteMissing: z.literal(true).optional(),
      })
      .optional(),
    schedule: z
      .object({
        taskId: z.string(),
        scheduledAt: z.string(),
        trigger: z.enum(["schedule", "catchup", "manual"]),
        kind: z.enum(["briefing", "check", "reminder"]),
      })
      .optional(),
    opening: z.literal(true).optional(),
    messageId: z.string(),
    content: z.array(contentBlockSchema),
    attachments: z.array(imageAttachmentSchema).optional(),
    files: z.array(fileAttachmentSchema).optional(),
    fileRefs: z.array(fileRefSchema).optional(),
    skill: z.object({ name: z.string(), body: z.string() }).optional(),
    backgroundShell: z
      .object({
        name: z.string().optional(),
        taskId: z.string(),
        callId: z.string(),
        status: z.enum(["exited", "timeout", "killed", "interrupted"]),
        exitCode: z.number().int().optional(),
        signal: z.string().optional(),
      })
      .optional(),
    subagent: z
      .object({
        childSessionId: z.string(),
        callId: z.string(),
        status: z.enum(["ok", "error", "timeout", "cancelled", "interrupted"]),
        code: z.string().optional(),
        profile: z.string().optional(),
        durationMs: z.number().optional(),
        changes: z
          .object({
            branch: z.string(),
            base: z.string(),
            head: z.string(),
            snapshot: z.boolean(),
            worktree: z.string(),
            files: z.array(
              z.object({
                path: z.string(),
                status: z.enum(["added", "modified", "deleted"]),
                additions: z.number().optional(),
                deletions: z.number().optional(),
              }),
            ),
          })
          .optional(),
      })
      .optional(),
    delegate: z.object({ agent: z.string(), task: z.string() }).optional(),
    // ADR-0089：Ensemble 留言板投递标记；旧版本按普通用户消息读取
    ensemble: z
      .object({
        postNumber: z.number().int().positive(),
        from: z.string(),
        fromKind: z.enum(["maestro", "member", "user", "runtime"]),
      })
      .optional(),
    // ADR-0089 修订：Runtime 安静提醒只送指挥模型，不在对话视图显示；旧版本按普通用户消息读取
    ensembleQuietReminder: z.literal(true).optional(),
    externalRolePrompt: z.literal(true).optional(),
    // ADR-0097：组曲线程自动汇报投递标记；旧版本按普通用户消息读取
    suiteReport: z
      .object({
        threadId: z.string(),
        turnId: z.string(),
        status: z.enum(["idle", "paused"]),
      })
      .optional(),
    dispatch: z.object({ fromSessionId: z.string(), dispatchId: z.string() }).optional(),
    sessionReport: z
      .object({
        dispatchId: z.string(),
        targetSessionId: z.string(),
        kind: z.enum(["final", "permission", "question"]),
        status: z.enum([
          "idle",
          "running",
          "waiting_for_permission",
          "waiting_for_answer",
          "paused",
          "error",
        ]),
        turnOutcome: z
          .enum(["done", "aborted", "error", "truncated", "refused", "max_steps"])
          .optional(),
      })
      .optional(),
    // ADR-0070：运行中插话的持久消息；旧版本按普通用户消息读取
    steer: z.literal(true).optional(),
    // ADR-0076：执行方式说明块快照；未知名字的旧/新日志照常读取
    workMode: z
      .object({ name: z.string(), body: z.string(), source: z.string().optional() })
      .optional(),
    // ADR-0113：面板页面评论快照；兼容扩展，旧版本按普通用户消息读取
    pageComments: pageCommentsSchema.optional(),
    // ADR-0125：Open Artifact 评论/请求唤醒快照；兼容扩展，旧版本按普通用户消息读取
    openArtifactWake: z
      .object({
        artifactUrl: z.string(),
        artifactId: z.string(),
        title: z.string(),
        reason: z.string(),
        fromKind: z.string(),
        fromName: z.string().optional(),
        summary: z.string(),
        threads: z
          .array(
            z.object({
              id: z.string(),
              where: z.string().optional(),
              text: z.string(),
            }),
          )
          .optional(),
        dedupeKey: z.string().optional(),
      })
      .optional(),
    // ADR-0116：引用回复片段；兼容扩展，旧版本按普通用户消息读取
    quotes: z.array(messageQuoteSchema).optional(),
  }),
  "message.assistant": z.object({
    messageId: z.string(),
    model: modelRefSchema,
    // ADR-0026 §6：产生该消息的生效协议（可选，旧版本忽略）；取值随 ModelProtocol
    protocol: z
      .enum(Object.keys(PROTOCOL_ENDPOINTS) as [ModelProtocol, ...ModelProtocol[]])
      .optional(),
    content: z.array(contentBlockSchema),
    toolCalls: z.array(toolCallRefSchema),
    usage: usageSchema.optional(),
    // 请求计时（ADR-0053 修订 2026-10-11）：可选，旧日志没有
    timing: assistantTimingSchema.optional(),
    finishReason: z.union([finishReasonSchema, z.literal("aborted")]),
  }),
  "tool.started": z.object({
    imported: z.literal(true).optional(),
    callId: z.string(),
    externalToolCallId: z.string().optional(),
    name: z.string(),
    input: z.unknown().optional(),
    target: z
      .object({
        name: z.string(),
        input: z.unknown().optional(),
      })
      .optional(),
    subjects: z.array(permissionSubjectSchema),
    permission: z.object({
      action: permissionActionSchema,
      source: permissionSourceSchema,
      rule: z.string().optional(),
      grant: grantHitSchema.optional(),
    }),
    pinResult: z.boolean().optional(),
    mutates: z.boolean().optional(),
    fileEffects: z.literal("none").optional(),
    parentCallId: z.string().optional(),
  }),
  "permission.requested": z.object({
    requestId: z.string(),
    callId: z.string(),
    parentCallId: z.string().optional(),
    name: z.string().optional(),
    subjects: z.array(permissionSubjectSchema),
    reason: z.string(),
    options: z.array(
      z.enum(["allow_once", "allow_session", "allow_project", "allow_always", "deny", "deny_stop"]),
    ),
    ruleSuggestion: z.object({ pattern: z.string() }).optional(),
    externalOptions: z.array(externalPermissionOptionSchema).optional(),
    externalTool: z
      .object({
        toolCallId: z.string(),
        name: z.string().optional(),
        title: z.string().optional(),
        kind: z.string().optional(),
        paths: z.array(z.string()).optional(),
        rawInput: z.unknown().optional(),
      })
      .optional(),
  }),
  "permission.reviewed": z.object({
    callId: z.string(),
    requestId: z.string().optional(),
    backend: z.string(),
    model: modelRefSchema.optional(),
    verdict: z.enum(["allow", "block", "unsure"]),
    reason: z.string(),
    durationMs: z.number().nonnegative(),
    cached: z.boolean(),
    usage: usageSchema.optional(),
  }),
  "permission.resolved": z.object({
    requestId: z.string().optional(),
    callId: z.string(),
    action: z.enum(["allow", "deny"]),
    source: permissionSourceSchema,
    code: z.literal("other_worktree").optional(),
    rule: z.string().optional(),
    remember: z.enum(["session", "project", "always", "pattern"]).optional(),
    grant: grantHitSchema.optional(),
    feedback: z.string().optional(),
    externalOptionId: z.string().optional(),
    externalOptionName: z.string().optional(),
  }),
  "tool.completed": z.object({
    imported: z.literal(true).optional(),
    callId: z.string(),
    name: z.string(),
    status: z.enum(["ok", "error", "denied", "cancelled", "interrupted"]),
    modelContent: z.string(),
    output: z.unknown().optional(),
    error: errorInfoSchema.optional(),
    truncated: z.boolean().optional(),
    spillPath: z.string().optional(),
    attachments: z.array(imageAttachmentSchema).optional(),
    files: z.array(toolResultFileAttachmentSchema).optional(),
    ui: z
      .object({
        pluginId: z.string(),
        serverId: z.string(),
        resourceUri: z.string(),
        surface: z.string().optional(),
      })
      .optional(),
    artifact: z
      .object({
        url: z.string(),
        id: z.string(),
        title: z.string(),
        type: z.string(),
        summary: z.string().optional(),
        open: z.boolean().optional(),
        removed: z.boolean().optional(),
        mobileChoices: z.literal(true).optional(),
      })
      .optional(),
    sensitiveForModel: z.literal(true).optional(),
    usage: usageSchema.optional(),
    usageModel: modelRefSchema.optional(),
    durationMs: z.number().optional(),
    parentCallId: z.string().optional(),
  }),
  "instructions.loaded": z.object({
    files: z.array(
      z.object({ source: z.string(), content: z.string(), truncated: z.boolean().optional() }),
    ),
    skipped: z.array(z.string()).optional(),
  }),
  "context.compacted": z.object({
    kind: z.enum(["prune", "summary"]),
    throughSeq: z.number().int(),
    summary: z.string().optional(),
    usage: usageSchema.optional(),
    model: modelRefSchema.optional(),
  }),
  "hook.context": z.object({
    point: z.enum(["SessionStart", "SubagentStart", "UserPromptSubmit"]),
    source: z.string().optional(),
    entries: z.array(
      z.object({
        hook: z.string(),
        text: z.string(),
        truncated: z.number().int().positive().optional(),
      }),
    ),
  }),
  "turn.completed": z.object({
    reason: z.enum(["done", "truncated", "refused", "aborted", "max_steps", "error"]),
    steps: z.number().int(),
    usage: usageSchema,
    error: errorInfoSchema.optional(),
    recovered: z.boolean().optional(),
  }),
  "ensemble.created": z.object({
    title: z.string(),
  }),
  "ensemble.member_added": z.object({
    name: z.string(),
    childSessionId: z.string(),
    charter: z.object({
      owns: z.string(),
      handsOff: z.string(),
      doneWhen: z.string(),
    }),
    model: modelRefSchema,
    reasoningEffort: reasoningEffortSchema.optional(),
    profile: z.string().optional(),
    preset: z.enum(["general", "explore"]),
    isolated: z.boolean(),
    worktree: z
      .object({
        path: z.string(),
        branch: z.string(),
        base: z.string(),
      })
      .optional(),
  }),
  "ensemble.posted": z.object({
    number: z.number().int().positive(),
    from: z.string(),
    fromKind: z.enum(["maestro", "member", "user", "runtime"]),
    text: z.string(),
    mentions: z.array(z.string()),
    recipients: z.array(z.string()),
    charterOf: z.string().optional(),
  }),
  "ensemble.member_model_changed": z.object({
    name: z.string(),
    model: modelRefSchema,
    reasoningEffort: reasoningEffortSchema.optional(),
    profile: z.string().optional(),
  }),
  "ensemble.member_removed": z.object({
    name: z.string(),
    reason: z.string().optional(),
  }),
  "ensemble.overview_updated": z.object({
    revision: z.number().int().positive(),
    fingerprint: z.string(),
    goal: z.string().nullable().optional(),
    checkpoints: z.array(z.string()).optional(),
    lines: z
      .array(
        z.object({
          id: z.string(),
          title: z.string().optional(),
          owner: z.string().optional(),
          post: z.number().int().positive().nullable().optional(),
          progress: z
            .object({
              text: z.string(),
              post: z.number().int().positive().optional(),
              wait: z.boolean().optional(),
            })
            .nullable()
            .optional(),
          before: z.string().optional(),
        }),
      )
      .optional(),
    tasks: z
      .array(
        z.object({
          id: z.string(),
          line: z.string(),
          title: z.string().optional(),
          status: z.enum(["todo", "work", "wait", "done"]).optional(),
          owner: z.string().optional(),
          post: z.number().int().positive().nullable().optional(),
        }),
      )
      .optional(),
    removeLines: z.array(z.string()).optional(),
    removeTasks: z.array(z.string()).optional(),
  }),
  "ensemble.ended": z.object({
    reason: z.enum(["maestro", "user", "rewound"]),
    summary: z.string().optional(),
    unmerged: z
      .array(
        z.object({
          name: z.string(),
          childSessionId: z.string(),
          branch: z.string(),
          base: z.string(),
          head: z.string(),
          worktree: z.string(),
          files: z.array(
            z.object({
              path: z.string(),
              status: z.enum(["added", "modified", "deleted"]),
              additions: z.number().optional(),
              deletions: z.number().optional(),
            }),
          ),
        }),
      )
      .optional(),
  }),
  "suite.thread_started": z.object({
    threadId: z.string(),
    childSessionId: z.string(),
    title: z.string(),
    task: z.string(),
    workspace: z.string(),
    model: modelRefSchema,
    reasoningEffort: reasoningEffortSchema.optional(),
    profile: z.string().optional(),
    preset: z.enum(["general", "explore"]),
    isolated: z.boolean(),
    worktree: z
      .object({
        path: z.string(),
        branch: z.string(),
        base: z.string(),
      })
      .optional(),
  }),
  "suite.thread_reported": z.object({
    threadId: z.string(),
    childSessionId: z.string(),
    turnId: z.string(),
    status: z.enum(["idle", "paused"]),
    report: z.string(),
    summaryLine: z.string().optional(),
    error: errorInfoSchema.optional(),
    hasUnmergedWorktree: z.boolean().optional(),
  }),
  "suite.thread_resolved": z.object({
    threadId: z.string(),
    source: z.enum(["coordinator", "user"]),
  }),
  "suite.thread_reopened": z.object({
    threadId: z.string(),
    source: z.enum(["coordinator", "user"]),
  }),
  "suite.thread_model_changed": z.object({
    threadId: z.string(),
    model: modelRefSchema,
    reasoningEffort: reasoningEffortSchema.optional(),
    profile: z.string().optional(),
  }),
  "external.update": z.object({
    recipe: z.string(),
    update: z.record(z.string(), z.unknown()),
    attachments: z.array(imageAttachmentSchema).optional(),
  }),
  "external.question": z.object({
    requestId: z.string(),
    toolCallId: z.string().optional(),
    message: z.string(),
    questions: z.array(
      z.object({
        question: z.string(),
        header: z.string().optional(),
        options: z
          .array(z.object({ label: z.string(), description: z.string().optional() }))
          .optional(),
        multiSelect: z.boolean().optional(),
        allowText: z.literal(false).optional(),
        allowAttachments: z.literal(false).optional(),
      }),
    ),
    action: z.enum(["accept", "decline", "cancel"]),
    answers: z
      .array(
        z.union([
          z.object({ declined: z.literal(true) }),
          z.object({ selected: z.array(z.string()), text: z.string().optional() }),
        ]),
      )
      .optional(),
  }),
  "external.turn_completed": z.object({
    recipe: z.string(),
    stopReason: z.string(),
    usage: usageSchema.optional(),
    rawUsage: z.record(z.string(), z.unknown()).optional(),
    error: errorInfoSchema.optional(),
    recovered: z.boolean().optional(),
  }),
} satisfies Record<DurableType, z.ZodType>;

// ── 事件信封 schema ────────────────────────────────────────

function envelope<T extends DurableType>(type: T, payload: (typeof payloadSchemas)[T]) {
  return z.object({
    type: z.literal(type),
    sessionId: z.string(),
    seq: z.number().int().positive(),
    time: z.string(),
    turnId: z.string().optional(),
    payload,
  });
}

export const durableEventSchema = z.discriminatedUnion("type", [
  envelope("session.dispatched", payloadSchemas["session.dispatched"]),
  envelope("session.watched", payloadSchemas["session.watched"]),
  envelope("session.unwatched", payloadSchemas["session.unwatched"]),
  envelope("shell.task_stopped", payloadSchemas["shell.task_stopped"]),
  envelope("shell.result_discarded", payloadSchemas["shell.result_discarded"]),
  envelope("session.rewound", payloadSchemas["session.rewound"]),
  envelope("checkpoint.file", payloadSchemas["checkpoint.file"]),
  envelope("session.created", payloadSchemas["session.created"]),
  envelope("session.config_changed", payloadSchemas["session.config_changed"]),
  envelope("session.titled", payloadSchemas["session.titled"]),
  envelope("session.code_mode", payloadSchemas["session.code_mode"]),
  envelope("page.model_called", payloadSchemas["page.model_called"]),
  envelope("page.comment_resolved", payloadSchemas["page.comment_resolved"]),
  envelope("turn.started", payloadSchemas["turn.started"]),
  envelope("message.user", payloadSchemas["message.user"]),
  envelope("assistant.notified", payloadSchemas["assistant.notified"]),
  envelope("assistant.chat_delivery", payloadSchemas["assistant.chat_delivery"]),
  envelope("assistant.approval_expired", payloadSchemas["assistant.approval_expired"]),
  envelope("assistant.approval_snapshot", payloadSchemas["assistant.approval_snapshot"]),
  envelope("assistant.memory_consolidated", payloadSchemas["assistant.memory_consolidated"]),
  envelope("message.assistant", payloadSchemas["message.assistant"]),
  envelope("tool.started", payloadSchemas["tool.started"]),
  envelope("permission.requested", payloadSchemas["permission.requested"]),
  envelope("permission.resolved", payloadSchemas["permission.resolved"]),
  envelope("permission.reviewed", payloadSchemas["permission.reviewed"]),
  envelope("tool.completed", payloadSchemas["tool.completed"]),
  envelope("instructions.loaded", payloadSchemas["instructions.loaded"]),
  envelope("attachment.described", payloadSchemas["attachment.described"]),
  envelope("context.compacted", payloadSchemas["context.compacted"]),
  envelope("hook.context", payloadSchemas["hook.context"]),
  envelope("turn.completed", payloadSchemas["turn.completed"]),
  envelope("ensemble.created", payloadSchemas["ensemble.created"]),
  envelope("ensemble.member_added", payloadSchemas["ensemble.member_added"]),
  envelope("ensemble.posted", payloadSchemas["ensemble.posted"]),
  envelope("ensemble.member_model_changed", payloadSchemas["ensemble.member_model_changed"]),
  envelope("ensemble.member_removed", payloadSchemas["ensemble.member_removed"]),
  envelope("ensemble.overview_updated", payloadSchemas["ensemble.overview_updated"]),
  envelope("ensemble.ended", payloadSchemas["ensemble.ended"]),
  envelope("suite.thread_started", payloadSchemas["suite.thread_started"]),
  envelope("suite.thread_reported", payloadSchemas["suite.thread_reported"]),
  envelope("suite.thread_resolved", payloadSchemas["suite.thread_resolved"]),
  envelope("suite.thread_reopened", payloadSchemas["suite.thread_reopened"]),
  envelope("suite.thread_model_changed", payloadSchemas["suite.thread_model_changed"]),
  envelope("external.update", payloadSchemas["external.update"]),
  envelope("external.question", payloadSchemas["external.question"]),
  envelope("external.turn_completed", payloadSchemas["external.turn_completed"]),
]);

// ── 解析错误 ───────────────────────────────────────────────

export type EventParseErrorCode =
  /** 该行不是合法 JSON 或不是对象 */
  | "invalid_json"
  /** 结构或字段不符合信封 / payload 契约 */
  | "invalid_event"
  /** 不认识的持久化事件类型（恢复时必须拒绝，events.md 第 8 节） */
  | "unknown_event_type";

export class EventParseError extends Error {
  readonly code: EventParseErrorCode;
  constructor(code: EventParseErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EventParseError";
    this.code = code;
  }
}

const DURABLE_TYPES: ReadonlySet<string> = new Set(DURABLE_EVENT_TYPES);

/**
 * 把一行日志文本解析为持久化事件。
 * 只做解析与校验；seq 连续性、formatVersion 检查由调用方（session）负责。
 */
export function decodeDurableEvent(line: string): DurableEvent {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (cause) {
    throw new EventParseError("invalid_json", "日志行不是合法 JSON", {
      cause,
    });
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new EventParseError("invalid_event", "日志行不是事件对象");
  }
  const type = (raw as { type?: unknown }).type;
  if (typeof type === "string" && !DURABLE_TYPES.has(type)) {
    throw new EventParseError("unknown_event_type", `不认识的持久化事件类型: ${type}`);
  }
  const parsed = durableEventSchema.safeParse(raw);
  if (!parsed.success) {
    throw new EventParseError(
      "invalid_event",
      `事件不符合契约: ${parsed.error.issues[0]?.message ?? "unknown"}`,
      { cause: parsed.error },
    );
  }
  return parsed.data as DurableEvent;
}

/** 稳定序列化：持久化事件只含 JSON 可表达的数据 */
export function encodeDurableEvent(event: DurableEvent): string {
  if (
    event.type !== "message.user" ||
    !event.payload.pageComments?.comments.some((item) => item.replyTo !== undefined)
  ) {
    return JSON.stringify(event);
  }
  const snapshot = event.payload.pageComments;
  // The v1 reader requires all four anchor keys. Empty placeholders encode no new location,
  // and the reply branch in the current decoder drops them.
  const comments = snapshot.comments.map((item) =>
    item.replyTo === undefined ? item : { path: "", text: "", x: 0, y: 0, ...item },
  );
  return JSON.stringify({
    ...event,
    payload: { ...event.payload, pageComments: { ...snapshot, comments } },
  });
}
