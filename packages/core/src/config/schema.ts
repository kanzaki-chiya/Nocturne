/**
 * 配置文件 schema（config.md 第 2 节）。
 * 严格 JSON、Zod 校验；未知字段剥离（与事件演进规则一致），
 * 但 provider 条目中出现凭据形字段名时拒绝（config_credential_rejected）。
 */
import { z } from "zod";

import {
  DEFAULT_SUBAGENT_PROFILE,
  GIT_MERGE_METHODS,
  GIT_REVIEW_VIEWS,
  GOAL_CHECK_BACKENDS,
  REASONING_EFFORT_LEVELS,
  REASONING_EFFORT_ORDER,
  PERMISSION_PRESET_NAMES,
  isValidPluginSubagentId,
  isValidSubagentProfileName,
  parseCompactionPruneLimit,
  parseCompactionThreshold,
  subjectKindSchema,
  validateGitBranchPrefix,
  validateWorktreeKeepCount,
  validateWorktreeRoot,
} from "../protocol/index.js";
import type {
  ConfigFile,
  ExternalAgentConfig,
  McpServerEntry,
  SubagentProfileConfig,
} from "./types.js";
import { ConfigError } from "./errors.js";

export const externalAgentSchema = z.object({
  // (?![\s\S]) 要求真实字符串末尾，不接受 $ 可匹配的末尾换行。
  name: z.string().regex(/^[a-z0-9-]+$(?![\s\S])/),
  command: z.string().min(1),
  args: z.array(z.string()),
  env: z.record(z.string(), z.string()).optional(),
  mode: z.string().min(1).optional(),
  configOptions: z.record(z.string().min(1), z.string()).optional(),
  description: z.string().optional(),
  enabled: z.boolean(),
  // ADR-0130：受管配方标记（一次性启用流程写入；手写生成的条目不带该字段）。
  // adapterVersion 只在适配器型配方上有值，原生配方（ADR-0132）不带。
  managedAdapter: z
    .object({
      recipe: z.string().regex(/^[a-z0-9-]+$(?![\s\S])/),
      adapterVersion: z.string().min(1).optional(),
    })
    .strict()
    .optional(),
});

/** 逐模型协议（ADR-0026；Responses 由 ADR-0031 §1 接入）：models/userModels 的 protocol 字段取值 */
const modelProtocolSchema = z.enum([
  "openai-compatible",
  "anthropic",
  "openai-responses",
  "gemini",
]);

/** 思考档位（ADR-0018）：全部七档（含 off）/ 可用档位（六档，不含 off） */
const reasoningEffortSchema = z.enum(REASONING_EFFORT_ORDER);
const reasoningEffortLevelSchema = z.enum(REASONING_EFFORT_LEVELS);

/** 子代理档位声明（ADR-0058）：必填字段缺失整条忽略；可选字段逐个降级并发出警告 */
const profileModelSchema = z.string().regex(/^[^/]+\/.+$/u);
const PROFILE_FIELDS = ["description", "model", "effort", "tools", "timeoutMs", "enabled"] as const;

function parseSubagentProfile(
  filePath: string,
  name: string,
  value: unknown,
  warnings: string[],
): SubagentProfileConfig | undefined {
  if (!isValidSubagentProfileName(name)) {
    warnings.push(
      `subagent_profile_config_invalid：${filePath} 中的档位名 "${name}" 无效` +
        `（只允许小写字母、数字和 -，最长 32；"${DEFAULT_SUBAGENT_PROFILE}" 是保留名），已忽略`,
    );
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    warnings.push(`subagent_profile_config_invalid：${filePath} 中档位 ${name} 不是对象，已忽略`);
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!PROFILE_FIELDS.includes(key as (typeof PROFILE_FIELDS)[number]))
      warnings.push(
        `subagent_profile_config_invalid：${filePath} 中档位 ${name} 的字段 ${key} 无效，已忽略`,
      );
  }
  const description = z.string().min(1).safeParse(raw.description);
  const enabled = z.boolean().safeParse(raw.enabled);
  if (!description.success || !enabled.success) {
    warnings.push(
      `subagent_profile_config_invalid：${filePath} 中档位 ${name} 缺少有效的 description/enabled，已忽略`,
    );
    return undefined;
  }
  const profile: SubagentProfileConfig = { description: description.data, enabled: enabled.data };
  for (const [field, schema] of [
    ["model", profileModelSchema],
    ["effort", reasoningEffortSchema],
    ["tools", z.enum(["general", "explore"])],
    ["timeoutMs", z.number().int().positive()],
  ] as const) {
    if (raw[field] === undefined) continue;
    const parsed = schema.safeParse(raw[field]);
    if (parsed.success) (profile as unknown as Record<string, unknown>)[field] = parsed.data;
    else
      warnings.push(
        `subagent_profile_config_invalid：${filePath} 中档位 ${name} 的 ${field} 无效，已忽略`,
      );
  }
  return profile;
}

const permissionRuleSchema = z.object({
  kind: z.union([subjectKindSchema, z.literal("*")]).optional(),
  pattern: z.string().min(1),
  action: z.enum(["allow", "ask", "deny"]),
  where: z.enum(["workspace", "outside"]).optional(),
  label: z.string().optional(),
  userOnly: z.boolean().optional(),
  app: z.object({ name: z.string().optional(), icon: z.string().optional() }).optional(),
});

const capabilitiesSchema = z.object({
  toolCalls: z.boolean().optional(),
  parallelToolCalls: z.boolean().optional(),
  reasoning: z.enum(["none", "hidden", "visible"]).optional(),
  /** 逐模型可用思考档位（ADR-0018）：只接受合法档位名 */
  reasoningEffort: z.array(reasoningEffortLevelSchema).optional(),
  imageInput: z.boolean().optional(),
  promptCache: z.boolean().optional(),
  /** 编辑工具选择（ADR-0035 §5） */
  editTool: z.enum(["edit", "apply_patch"]).optional(),
  /** 是否允许 L1 上下文修剪（ADR-0066 修订） */
  historyPrune: z.boolean().optional(),
});

const tokenPricesSchema = z.object({
  input: z.number().nonnegative().optional(),
  output: z.number().nonnegative().optional(),
  cacheRead: z.number().nonnegative().optional(),
  cacheWrite: z.number().nonnegative().optional(),
});

/** 模型条目 schema（config.json 与 providers.json 共用） */
export const modelOverrideSchema = z.object({
  displayName: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  capabilities: capabilitiesSchema.optional(),
  pricing: tokenPricesSchema
    .extend({
      tiers: z
        .array(tokenPricesSchema.extend({ aboveInputTokens: z.number().int().nonnegative() }))
        .optional(),
    })
    .optional(),
  // ADR-0026 第 2 节：手写协议指定（最高优先级）与上游/手写接口声明
  protocol: modelProtocolSchema.optional(),
  endpoints: z.array(z.string().min(1)).optional(),
});

/** Provider 条目 schema（config.json 与 providers.json 共用） */
const providerAuthSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("apiKey") }).strict(),
  z.object({ kind: z.literal("openai-siwc") }).strict(),
  z.object({ kind: z.literal("xai-oauth2") }).strict(),
  z
    .object({
      kind: z.literal("external-file"),
      path: z
        .string()
        .min(1)
        .refine((value) => value.trim().length > 0),
      keyPath: z.array(z.string().min(1)).min(1),
      renewHint: z.string().trim().min(1),
    })
    .strict(),
]);

export const providerEntrySchema = z
  .object({
    id: z
      .string()
      .min(1)
      .refine((id) => !id.includes("/"), "服务商 id 不能含 /"),
    // 显示名（U-07）：仅展示用，引用仍按 id；缺省显示 id
    displayName: z.string().min(1).optional(),
    type: z.enum(["openai-compatible", "anthropic"]).optional(),
    baseURL: z.string().min(1).optional(),
    // v0.2：可选——缺省时凭据经凭据索引/系统后端解析（provider-setup.md 第 3 节）
    apiKeyEnv: z.string().min(1).optional(),
    auth: providerAuthSchema.optional(),
    models: z.record(z.string(), modelOverrideSchema).optional(),
    allowUndeclaredModels: z.boolean().optional(),
    providerOptions: z.record(z.string(), z.unknown()).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    // 会话标识请求头名（ADR-0031 §3）：如 "x-opencode-session"；
    // 请求带 sessionId 时写该头，未声明不发送任何会话头
    sessionHeader: z.string().min(1).optional(),
    modelHeader: z
      .string()
      .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/)
      .optional(),
    // models.dev 服务商键（ADR-0031 §4）：启用按服务商的接口声明参与合并
    modelsDevProvider: z.string().min(1).optional(),
    modelsDevPricing: z.string().min(1).optional(),
    // 思考兼容开关（ADR-0018）：format 由预设写死；levels/source 仅为旧文件读取；
    // budgets 覆盖 anthropic 档位预算表（正整数 token 数）
    thinking: z
      .object({
        format: z.enum(["openai", "openrouter"]).optional(),
        levels: z.array(reasoningEffortLevelSchema).optional(),
        source: z.literal("user").optional(),
        budgets: z
          .partialRecord(reasoningEffortLevelSchema, z.number().int().positive())
          .optional(),
      })
      .optional(),
    // 逐模型用户编辑（ADR-0024 第 1 节）：仅向导层 providers.json 有意义
    // （编辑模型页 / /provider model 写入）；作为独立"用户编辑"层参与
    // 逐字段合并，高层条目里的同名字段只作数据
    userModels: z
      .record(
        z.string(),
        z.object({
          displayName: z.string().optional(),
          contextWindow: z.number().int().positive().optional(),
          maxOutputTokens: z.number().int().positive().optional(),
          capabilities: z
            .object({
              reasoning: z.enum(["none", "hidden", "visible"]).optional(),
              imageInput: z.boolean().optional(),
              reasoningEffort: z.array(reasoningEffortLevelSchema).optional(),
              // ADR-0035 §5：编辑页「编辑工具」字段的用户编辑
              editTool: z.enum(["edit", "apply_patch"]).optional(),
            })
            .optional(),
          // ADR-0026 第 7 节：编辑页「协议」字段的用户编辑
          protocol: modelProtocolSchema.optional(),
          baseURL: z.url().optional(),
        }),
      )
      .optional(),
    // 向导/"refresh"写入的上游来源标注（provider-setup.md 第 7 节）
    source: z.literal("upstream").optional(),
    fetchedAt: z.string().optional(),
  })
  .check((ctx) => {
    // openai-compatible（含缺省 type）必须有 baseURL——适配器构造必需
    const e = ctx.value;
    if ((e.type === undefined || e.type === "openai-compatible") && e.baseURL === undefined) {
      ctx.issues.push({
        code: "custom",
        input: e,
        path: ["baseURL"],
        message: "openai-compatible 必须提供 baseURL",
      });
    }
  });

const hookPointSchema = z.enum([
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "TurnStart",
  "TurnEnd",
  "UserPromptSubmit",
  "SessionStart",
  "SubagentStart",
  "SessionEnd",
]);

const hookEntrySchema = z.object({
  /** 工具名通配符（只用于工具相关点位）；缺省或 "*" 匹配全部 */
  matcher: z.string().optional(),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  timeoutMs: z.number().int().positive().optional(),
});

const mcpCommon = {
  enabled: z.boolean().optional(),
  startupTimeoutMs: z.number().int().positive().optional(),
  callTimeoutMs: z.number().int().positive().optional(),
};
export const MCP_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;
export const mcpValueSchema = z.union([z.string(), z.object({ stored: z.literal(true) }).strict()]);
export function mcpEntrySchema(stored: boolean) {
  const values = z.record(z.string(), stored ? mcpValueSchema : z.string());
  return z.union([
    z
      .object({
        ...mcpCommon,
        type: z.literal("stdio").optional(),
        command: z.string().min(1),
        args: z.array(z.string()).optional(),
        env: values.optional(),
        cwd: z.string().min(1).optional(),
      })
      .strict(),
    z
      .object({
        ...mcpCommon,
        type: z.literal("http"),
        url: z.string().refine((value) => {
          try {
            const url = new URL(value);
            return (
              !url.username &&
              !url.password &&
              !url.hash &&
              (url.protocol === "https:" ||
                (url.protocol === "http:" &&
                  (url.hostname === "localhost" ||
                    url.hostname === "[::1]" ||
                    /^127(?:\.\d{1,3}){3}$/.test(url.hostname))))
            );
          } catch {
            return false;
          }
        }, "地址必须是 HTTPS 或回环 HTTP，且不能含凭据"),
        headers: values.optional(),
      })
      .strict(),
  ]);
}

const configFileSchema = z.object({
  skills: z
    .object({
      sources: z
        .object({ agents: z.boolean().optional(), claude: z.boolean().optional() })
        .optional(),
      extraDirs: z.array(z.string().min(1)).optional(),
    })
    .optional(),
  compaction: z
    .object({
      threshold: z
        .union([z.string(), z.number()])
        .refine((value) => {
          try {
            parseCompactionThreshold(value);
            return true;
          } catch {
            return false;
          }
        }, "无效的压缩阈值")
        .optional(),
      pruneLimit: z
        .number()
        .refine((value) => {
          try {
            parseCompactionPruneLimit(value);
            return true;
          } catch {
            return false;
          }
        }, "无效的修剪上限")
        .optional(),
    })
    .optional(),
  modelsDev: z.literal(false).optional(),
  notifications: z
    .object({
      enabled: z.boolean().optional(),
      events: z
        .object({
          attention: z.boolean().optional(),
          error: z.boolean().optional(),
          done: z.boolean().optional(),
        })
        .optional(),
      doneAfterSeconds: z.number().int().nonnegative().optional(),
      sound: z.boolean().optional(),
    })
    .optional(),
  model: z.string().min(1).optional(),
  modelRoles: z
    .object({
      task: z
        .string()
        .regex(/^[^/]+\/.+$/u)
        .optional(),
      vision: z
        .string()
        .regex(/^[^/]+\/.+$/u)
        .optional(),
      smol: z
        .string()
        .regex(/^[^/]+\/.+$/u)
        .optional(),
    })
    .optional(),
  /** 决策模型（ADR-0117）：Gemini Decisions 或 Jev，拒绝未知字段与内联密钥 */
  decisionModel: z
    .discriminatedUnion("source", [
      z
        .object({
          source: z.literal("gemini"),
          endpoint: z.enum(["ai-studio", "custom"]),
          baseURL: z.url().optional(),
          model: z.string().min(1),
          credential: z.union([
            z.object({ env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) }).strict(),
            z.object({ stored: z.literal(true) }).strict(),
          ]),
        })
        .strict(),
      z
        .object({
          source: z.literal("jev"),
          endpoint: z.enum(["opencode-zen", "typesafe", "custom"]),
          baseURL: z.url().optional(),
          model: z.string().min(1),
          credential: z.union([
            z.object({ provider: z.string().min(1) }).strict(),
            z.object({ env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) }).strict(),
            z.object({ stored: z.literal(true) }).strict(),
          ]),
        })
        .strict(),
    ])
    .superRefine((cfg, ctx) => {
      if (cfg.source === "jev" && cfg.endpoint !== "opencode-zen" && "provider" in cfg.credential) {
        ctx.addIssue({ code: "custom", message: "provider 凭据借用只用于 opencode-zen 接入点" });
      }
      if (cfg.endpoint !== "custom" && cfg.baseURL !== undefined) {
        ctx.addIssue({ code: "custom", message: "baseURL 只用于 custom 接入点" });
      }
      if (cfg.endpoint === "custom") {
        let url: URL | undefined;
        try {
          url = new URL(cfg.baseURL ?? "");
        } catch {
          /* 校验错误见下 */
        }
        if (
          !url ||
          !["https:", "http:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.search ||
          url.hash
        ) {
          ctx.addIssue({
            code: "custom",
            message: "custom 需要不含凭据、查询或片段的 HTTP(S) baseURL",
          });
        }
      }
    })
    .optional(),
  goalCheck: z
    .object({ backend: z.enum(GOAL_CHECK_BACKENDS) })
    .strict()
    .optional(),
  /** 子代理档位（ADR-0058）与插件子代理模型（ADR-0105）：按名称逐条校验 */
  subagents: z
    .object({
      profiles: z.record(z.string(), z.unknown()).optional(),
      pluginModels: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  /** 会话默认思考档位（ADR-0018） */
  reasoningEffort: reasoningEffortSchema.optional(),
  /** shell 选择（ADR-0022 第 2 节）：auto | pwsh | powershell | bash | cmd | sh */
  shell: z.enum(["auto", "pwsh", "powershell", "bash", "cmd", "sh"]).optional(),
  /** 非标准安装位置的可执行文件路径；种类仍由 shell 决定 */
  shellPath: z.string().min(1).optional(),
  providers: z.array(providerEntrySchema).optional(),
  permission: z
    .object({
      reviewer: z
        .discriminatedUnion("backend", [
          z.object({
            backend: z.literal("model"),
            model: z.object({ provider: z.string().min(1), model: z.string().min(1) }),
          }),
          z.object({ backend: z.literal("off") }),
          z
            .object({
              backend: z.literal("decision"),
              minConfidence: z.number().min(0).max(1).optional(),
            })
            .strict(),
          z
            .object({
              backend: z.literal("jev"),
              endpoint: z.enum(["opencode-zen", "typesafe", "custom"]),
              baseURL: z.url().optional(),
              model: z.string().min(1),
              credential: z.union([
                z.object({ provider: z.string().min(1) }).strict(),
                z.object({ env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) }).strict(),
                z.object({ stored: z.literal(true) }).strict(),
              ]),
              minConfidence: z.number().min(0).max(1).optional(),
            })
            .strict(),
        ])
        .superRefine((reviewer, ctx) => {
          if (reviewer.backend !== "jev") return;
          if (reviewer.endpoint !== "custom" && reviewer.baseURL !== undefined)
            ctx.addIssue({ code: "custom", message: "baseURL 只用于 custom 接入点" });
          if (reviewer.endpoint === "custom") {
            let url: URL | undefined;
            try {
              url = new URL(reviewer.baseURL ?? "");
            } catch {
              /* 校验错误见下 */
            }
            if (
              !url ||
              !["https:", "http:"].includes(url.protocol) ||
              url.username ||
              url.password ||
              url.search ||
              url.hash
            )
              ctx.addIssue({
                code: "custom",
                message: "custom 需要不含凭据、查询或片段的 HTTP(S) baseURL",
              });
          }
        })
        .optional(),
      /** ADR-0057：用户追加的审查规则，单段最多 1000 字 */
      reviewerRules: z
        .object({
          ask: z.string().max(1000).optional(),
          allow: z.string().max(1000).optional(),
        })
        .strict()
        .optional(),
    })
    .optional(),
  permissions: z
    .object({
      preset: z
        .enum([...PERMISSION_PRESET_NAMES, "full-access"])
        .transform((name) => (name === "full-access" ? ("guarded" as const) : name))
        .optional(),
      rules: z.array(permissionRuleSchema).optional(),
    })
    .optional(),
  turn: z
    .object({
      maxSteps: z.number().int().positive().optional(),
      retryLimit: z.number().int().nonnegative().optional(),
      retryBaseDelayMs: z.number().int().nonnegative().optional(),
      retryMaxDelayMs: z.number().int().nonnegative().optional(),
      firstEventTimeoutMs: z.number().int().positive().optional(),
      idleTimeoutMs: z.number().int().positive().optional(),
      // ADR-0063：重复调用保护；false 关闭，缺省 { warnAt: 3, stopAt: 6 }
      loopGuard: z
        .union([
          z.literal(false),
          z
            .object({
              warnAt: z.number().int().min(2),
              stopAt: z.number().int().min(3),
            })
            .refine((v) => v.warnAt < v.stopAt, "loopGuard.stopAt 必须大于 warnAt"),
        ])
        .optional(),
    })
    .optional(),
  hooks: z.partialRecord(hookPointSchema, z.array(hookEntrySchema)).optional(),
  externalAgents: z.array(z.unknown()).optional(),
  mcp: z
    .object({
      servers: z.record(z.string(), z.unknown()).optional(),
      toolSearch: z.enum(["auto", "always", "never"]).optional(),
    })
    .optional(),
  git: z
    .object({
      branchPrefix: z
        .string()
        .superRefine((v, ctx) => {
          const err = validateGitBranchPrefix(v);
          if (err !== null) ctx.addIssue({ code: "custom", message: err });
        })
        .optional(),
      forcePush: z.boolean().optional(),
      mergeMethod: z.enum(GIT_MERGE_METHODS).optional(),
      draftPr: z.boolean().optional(),
      reviewView: z.enum(GIT_REVIEW_VIEWS).optional(),
      instructions: z
        .object({
          commit: z.string().optional(),
          prTitle: z.string().optional(),
          prBody: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
  worktree: z
    .object({
      sessionRoot: z
        .string()
        .superRefine((v, ctx) => {
          const err = validateWorktreeRoot(v);
          if (err !== null) ctx.addIssue({ code: "custom", message: err });
        })
        .optional(),
      subagentRoot: z
        .string()
        .superRefine((v, ctx) => {
          const err = validateWorktreeRoot(v);
          if (err !== null) ctx.addIssue({ code: "custom", message: err });
        })
        .optional(),
      fetchBeforeCreate: z.boolean().optional(),
      autoDelete: z.boolean().optional(),
      keepCount: z
        .number()
        .superRefine((v, ctx) => {
          const err = validateWorktreeKeepCount(v);
          if (err !== null) ctx.addIssue({ code: "custom", message: err });
        })
        .optional(),
      askBeforeDelete: z.boolean().optional(),
    })
    .optional(),
});

/**
 * provider 条目中出现这些字段名（小写比较）视为试图内联凭据，
 * 拒绝整份配置而不是静默剥离——剥离会让用户以为凭据已生效。
 * `apiKeyEnv` 是合法字段，不在此列。
 */
const CREDENTIAL_KEYS = new Set([
  "apikey",
  "api_key",
  "key",
  "token",
  "secret",
  "password",
  "authorization",
  "auth",
  "credential",
  "credentials",
  "bearer",
]);

/** mcp.servers.*.env 中合法的凭据引用形态：`${NAME}` 引用运行时环境变量 */
const ENV_REFERENCE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
export const CREDENTIAL_NAME = /key|token|secret|password|credential|auth/i;

/**
 * 凭据字段硬拒绝（config.md 第 3 节）：providers 条目的内联凭据字段、
 * MCP env 的疑似凭据字面量。外部 agent env 按 ADR-0049 只校验字符串，
 * 不解释凭据语义；外部 agent 使用自己的登录。
 */
export function rejectCredentialKeys(raw: unknown, filePath: string): void {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
  const providers = (raw as { providers?: unknown }).providers;
  if (Array.isArray(providers)) {
    for (const entry of providers as unknown[]) {
      if (typeof entry !== "object" || entry === null) continue;
      for (const key of Object.keys(entry)) {
        // auth 现在是声明式鉴权对象；字符串凭据与旧内联字段仍硬拒绝。
        const value = (entry as Record<string, unknown>)[key];
        if (key === "auth" && typeof value === "object" && value !== null && !Array.isArray(value))
          continue;
        if (CREDENTIAL_KEYS.has(key.toLowerCase())) {
          throw new ConfigError(
            "config_credential_rejected",
            `provider 条目不允许内联凭据字段 "${key}"；凭据只经环境变量进入，请改用 apiKeyEnv 指定变量名`,
            filePath,
          );
        }
      }
    }
  }
  // MCP env：凭据形变量名只接受 ${NAME} 引用，拒绝疑似凭据字面量（config.md 第 3 节）
  const servers = (raw as { mcp?: { servers?: unknown } }).mcp?.servers;
  if (typeof servers !== "object" || servers === null) return;
  for (const [name, server] of Object.entries(servers as Record<string, unknown>)) {
    const env = {
      ...(server as { env?: Record<string, unknown> } | null)?.env,
      ...(server as { headers?: Record<string, unknown> } | null)?.headers,
    };
    for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
      if (
        typeof value === "string" &&
        (CREDENTIAL_NAME.test(key) || /^(sk-|ghp_|ntn_|Bearer\s)/i.test(value)) &&
        !ENV_REFERENCE.test(value)
      ) {
        throw new ConfigError(
          "config_credential_rejected",
          `mcp.servers.${name}.env.${key} 疑似内联凭据；请写成 "${key}": "\${${key}}" 引用环境变量`,
          filePath,
        );
      }
    }
  }
}

/**
 * 校验一份已解析的 JSON 为 ConfigFile。
 * 抛出 ConfigError；调用方决定快速失败（用户配置）还是忽略（项目配置）。
 */
export function parseConfigFile(
  raw: unknown,
  filePath: string,
  layer: "user" | "project" = "user",
): ConfigFile {
  const externalAgentWarnings: string[] = [];
  const worktreeWarnings: string[] = [];
  // 项目中的任意命令声明与本机工作树根目录/清理策略永不生效；先剥离，避免非法段拖累其他合法字段。
  if (layer === "project" && typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (Object.hasOwn(obj, "externalAgents")) {
      const { externalAgents: _ignored, ...fields } = obj;
      raw = fields;
      externalAgentWarnings.push(
        `项目配置 ${filePath} 中的 externalAgents 配置已忽略（只允许用户级配置，信任项目也不生效）`,
      );
    }
    if (Object.hasOwn(raw as Record<string, unknown>, "worktree")) {
      const { worktree: _ignoredWt, ...fields } = raw as Record<string, unknown>;
      raw = fields;
      worktreeWarnings.push(
        `项目配置 ${filePath} 中的 worktree 配置已忽略（只允许用户级配置，信任项目也不生效）`,
      );
    }
  }
  rejectCredentialKeys(raw, filePath);
  const parsed = configFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue !== undefined ? `${issue.path.join(".")}: ${issue.message}` : "unknown";
    throw new ConfigError("config_invalid", `配置不符合 schema（${where}）`, filePath, {
      cause: parsed.error,
    });
  }
  const servers: Record<string, McpServerEntry> = {};
  const mcpWarnings: string[] = [];
  for (const [id, entry] of Object.entries(parsed.data.mcp?.servers ?? {})) {
    const result = mcpEntrySchema(false).safeParse(entry);
    if (MCP_ID.test(id) && result.success) servers[id] = result.data;
    else mcpWarnings.push(`mcp_config_invalid：${filePath} 中服务器 ${id} 无效，已忽略`);
  }
  const externalAgents: ExternalAgentConfig[] = [];
  for (const [index, entry] of (parsed.data.externalAgents ?? []).entries()) {
    const result = externalAgentSchema.safeParse(entry);
    if (result.success) externalAgents.push(result.data);
    else
      externalAgentWarnings.push(
        `external_agent_config_invalid：${filePath} 中 externalAgents.${index} 无效，已忽略`,
      );
  }
  const subagentProfiles: Record<string, SubagentProfileConfig> = {};
  const pluginSubagentModels: Record<string, string> = {};
  const subagentProfileWarnings: string[] = [];
  for (const [name, entry] of Object.entries(parsed.data.subagents?.profiles ?? {})) {
    const profile = parseSubagentProfile(filePath, name, entry, subagentProfileWarnings);
    if (profile !== undefined) subagentProfiles[name] = profile;
  }
  for (const [id, entry] of Object.entries(parsed.data.subagents?.pluginModels ?? {})) {
    if (!isValidPluginSubagentId(id)) {
      subagentProfileWarnings.push(
        `subagent_profile_config_invalid：${filePath} 中的插件子代理名 "${id}" 无效（格式为 <插件名>:<子代理名>），已忽略`,
      );
      continue;
    }
    const model = profileModelSchema.safeParse(entry);
    if (!model.success) {
      subagentProfileWarnings.push(
        `subagent_profile_config_invalid：${filePath} 中插件子代理 ${id} 的模型无效，已忽略`,
      );
      continue;
    }
    pluginSubagentModels[id] = model.data;
  }
  const {
    mcp,
    externalAgents: configuredAgents,
    subagents: configuredSubagents,
    ...fields
  } = parsed.data;
  return {
    ...fields,
    ...(mcp
      ? {
          mcp: {
            ...(mcp.servers !== undefined ? { servers } : {}),
            ...(mcp.toolSearch !== undefined ? { toolSearch: mcp.toolSearch } : {}),
          },
          mcpWarnings,
        }
      : {}),
    ...(configuredAgents ? { externalAgents } : {}),
    ...(externalAgentWarnings.length > 0 ? { externalAgentWarnings } : {}),
    ...(worktreeWarnings.length > 0 ? { worktreeWarnings } : {}),
    ...(configuredSubagents
      ? {
          subagents: {
            ...(configuredSubagents.profiles !== undefined ? { profiles: subagentProfiles } : {}),
            ...(Object.keys(pluginSubagentModels).length > 0
              ? { pluginModels: pluginSubagentModels }
              : {}),
          },
        }
      : {}),
    ...(subagentProfileWarnings.length > 0 ? { subagentProfileWarnings } : {}),
  };
}
