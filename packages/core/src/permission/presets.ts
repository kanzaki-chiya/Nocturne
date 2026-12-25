/**
 * 权限预设（permissions.md 第 6 节）。
 * 预设只是一组有序规则（后写优先），没有隐藏逻辑：
 *   1. 宽规则（按预设表）
 *   2. 本会话落盘目录可读（sessionsDir/attachments/<sessionId>/**）
 *   3. 受保护路径 edit 至少 ask（read-only 中不生成，保持 deny）
 *   4. Nocturne 授权数据 edit 至少 ask（label "修改 Nocturne 授权配置"）
 *
 * 高风险 shell 命令不再由预设规则表达（ADR-0022 第 1 节）：表集中在
 * platform 的 ShellDescriptor.risk，guarded 的宽 allow 命中时由
 * policy 按主体透传的元数据降级为 ask。
 */
import type { PermissionPresetName, PermissionRule } from "../protocol/index.js";
import { normalizePathText } from "./pattern.js";
import { PERMISSION_PRESET_NAMES } from "../protocol/index.js";
export { PERMISSION_PRESET_NAMES } from "../protocol/index.js";

export function isPermissionPresetName(name: string): name is PermissionPresetName {
  return (PERMISSION_PRESET_NAMES as readonly string[]).includes(name);
}

/** 预设构造上下文：生成具体路径模式所需的绝对路径（调用方传 realpath 后的值） */
export interface PresetContext {
  workspaceRoot: string;
  caseSensitive: boolean;
  /** 会话目录与当前会话 id：生成"本会话落盘目录可读"规则 */
  sessionsDir?: string | undefined;
  sessionId?: string | undefined;
  /** Nocturne 数据目录：生成授权数据保护规则 */
  nocturneHome?: string | undefined;
  /** 已发现技能的真实目录：生成技能目录只读放行规则（skills.md 第 3 节） */
  skillRoots?: readonly string[] | undefined;
  /** 已发现命令文件技能的真实文件路径：只放行该文件本身，不放行整个目录 */
  skillFiles?: readonly string[] | undefined;
  /** 同项目其他会话面板页面的版本 HTML 真实文件路径：只读放行（ADR-0114 §5） */
  projectPageFiles?: readonly string[] | undefined;
}

const PROTECTED_LABEL = "受保护路径";
const AUTH_DATA_LABEL = "修改 Nocturne 授权配置";
const ATTACHMENTS_LABEL = "本会话落盘目录";
const PROJECT_PAGES_LABEL = "同项目面板页面";

/** 同一组路径用于授权保护和工具证据的外发分类。 */
export function authorizationDataPatterns(nocturneHome: string, caseSensitive: boolean): string[] {
  const home = normalizePathText(nocturneHome, caseSensitive);
  return [
    "config.json",
    "trust.json",
    "assistants.json",
    "grants/**",
    "providers.json",
    "mcp.json",
    "external-agents.json",
    "settings.json",
    // ADR-0130：受管适配器目录装的是会以宿主权限执行的可执行代码，
    // 直接改写等同于替换外部 agent 本体
    "acp-adapters/**",
  ].map((name) => `${home}/${name}`);
}

interface BroadRule {
  kind?: PermissionRule["kind"];
  pattern: string;
  action: PermissionRule["action"];
  where?: PermissionRule["where"];
}

function broadRules(name: PermissionPresetName): BroadRule[] {
  const readWs: BroadRule = { kind: "read", pattern: "**", where: "workspace", action: "allow" };
  const readOut = (a: PermissionRule["action"]): BroadRule => ({
    kind: "read",
    pattern: "**",
    where: "outside",
    action: a,
  });
  const edit = (a: PermissionRule["action"], where?: PermissionRule["where"]): BroadRule => ({
    kind: "edit",
    pattern: "**",
    ...(where !== undefined ? { where } : {}),
    action: a,
  });
  const shell = (a: PermissionRule["action"]): BroadRule => ({
    kind: "shell",
    pattern: "*",
    action: a,
  });
  const other = (a: PermissionRule["action"]): BroadRule[] => [
    { kind: "network", pattern: "*", action: a },
    { kind: "mcp", pattern: "*", action: a },
  ];
  // subagent（Phase 6，subagent.md 第 7 节）：explore 是只读工具集，
  // 它能拿到的 allow 都是父会话本就会自动放行的，default/auto-edit 下直接放行；
  // general/custom 不落规则 → 无匹配默认 ask（求值取最严命中，不能靠 * 兜底）
  const subagentExplore: BroadRule[] = [{ kind: "subagent", pattern: "explore", action: "allow" }];

  switch (name) {
    case "read-only":
      return [
        readWs,
        readOut("ask"),
        edit("deny"),
        shell("ask"),
        ...other("ask"),
        { kind: "subagent", pattern: "*", action: "ask" },
      ];
    case "default":
      return [
        readWs,
        readOut("ask"),
        edit("ask"),
        shell("ask"),
        ...other("ask"),
        ...subagentExplore,
      ];
    case "auto-edit":
      return [
        readWs,
        readOut("ask"),
        edit("allow", "workspace"),
        edit("ask", "outside"),
        shell("ask"),
        ...other("ask"),
        ...subagentExplore,
      ];
    case "smart":
      // ADR-0057：shell / network / mcp 默认 ask，policy 再按只读白名单、
      // 直接交人与 readOnlyHint 逐项放行或送审；read、工作区 edit、subagent 不变
      return [
        readWs,
        readOut("allow"),
        edit("allow", "workspace"),
        edit("ask", "outside"),
        shell("ask"),
        ...other("ask"),
        { kind: "subagent", pattern: "*", action: "allow" },
      ];
    case "guarded":
      return [
        readWs,
        readOut("allow"),
        edit("allow", "workspace"),
        edit("ask", "outside"),
        shell("allow"),
        ...other("allow"),
        { kind: "subagent", pattern: "*", action: "allow" },
      ];
    case "bypass":
      return [
        readWs,
        readOut("allow"),
        edit("allow"),
        shell("allow"),
        ...other("allow"),
        { kind: "subagent", pattern: "*", action: "allow" },
      ];
  }
}

type PresetRule = PermissionRule & { exactResolvedPath?: true };

/** 生成预设的规则序列（按"后写优先"排序：靠后的规则覆盖靠前的） */
export function presetRules(name: PermissionPresetName, ctx: PresetContext): PresetRule[] {
  const rules: PresetRule[] = broadRules(name);
  rules.push({ kind: "page", pattern: "*", action: name === "bypass" ? "allow" : "ask" });
  // ADR-0136：跨会话读取默认放行，其余动作逐项确认；提权与代答硬限制由 policy 收口。
  rules.push(
    {
      kind: "session",
      pattern: "*",
      action: name === "read-only" ? "deny" : name === "bypass" ? "allow" : "ask",
    },
    ...["read", "watch", "unwatch"].map((action) => ({
      kind: "session" as const,
      pattern: action + ":*",
      action: "allow" as const,
    })),
  );
  if (name !== "read-only")
    for (const action of ["rename", "archive", "unarchive"])
      rules.push({ kind: "session", pattern: action + ":*", action: "allow" });
  // ADR-0049：委派入口默认须确认，不继承 guarded/smart/bypass 的宽放行。
  rules.push({
    kind: "subagent",
    pattern: "external:*",
    action: "ask",
    label: "外部 agent 委派",
    userOnly: true,
  });
  // ADR-0064：创建、修改、暂停、删除定时任务会留下以后无人值守执行的东西，全部交互式预设
  // （含 bypass）默认须确认；userOnly 使 smart 不送审、直接交人。用户可写显式规则
  // `schedule * → allow` 放行。
  rules.push({
    kind: "schedule",
    pattern: "*",
    action: "ask",
    label: "定时任务",
    userOnly: true,
  });
  // ADR-0147：助理改自己的工作目录和附加指令，影响以后的权限范围和系统提示，每次由用户确认。
  rules.push({
    kind: "assistant",
    pattern: "*",
    action: "ask",
    label: "助理设置",
    userOnly: true,
  });

  // 本会话落盘目录可读：模型回读自己的完整输出不触发确认；
  // 只放行当前 sessionId，其他会话附件仍走正常求值
  if (ctx.sessionsDir !== undefined && ctx.sessionId !== undefined) {
    const dir = normalizePathText(
      `${ctx.sessionsDir}/attachments/${ctx.sessionId}`,
      ctx.caseSensitive,
    );
    rules.push({ kind: "read", pattern: `${dir}/**`, action: "allow", label: ATTACHMENTS_LABEL });
  }
  // 同项目其他会话的面板页面版本 HTML 只读放行（ADR-0114 §5）：按文件精确放行，不放行整个目录
  for (const file of ctx.projectPageFiles ?? []) {
    const filePath = normalizePathText(file, ctx.caseSensitive);
    rules.push({
      kind: "read",
      pattern: filePath,
      action: "allow",
      label: PROJECT_PAGES_LABEL,
      exactResolvedPath: true,
    });
  }

  for (const root of ctx.skillRoots ?? []) {
    const dir = normalizePathText(root, ctx.caseSensitive);
    rules.push({ kind: "read", pattern: `${dir}/**`, action: "allow", label: "本会话技能目录" });
  }
  for (const file of ctx.skillFiles ?? []) {
    const filePath = normalizePathText(file, ctx.caseSensitive);
    rules.push({ kind: "read", pattern: filePath, action: "allow", label: "本会话技能文件" });
  }

  // 受保护路径与授权数据"至少 ask"：read-only 中 edit 已一律 deny，不再生成 ask 规则
  if (name !== "read-only") {
    for (const pattern of name === "bypass"
      ? ["**/.nocturne/**"]
      : ["**/.git/**", "**/.nocturne/**"]) {
      rules.push({
        kind: "edit",
        pattern,
        action: "ask",
        label: PROTECTED_LABEL,
        userOnly: pattern === "**/.nocturne/**",
      });
    }
    if (ctx.nocturneHome !== undefined) {
      const home = normalizePathText(ctx.nocturneHome, ctx.caseSensitive);
      // 授权数据组（permissions.md 第 6 节）：providers.json 是向导写入的
      // 服务商清单，与 config.json/trust.json/grants 同级保护；
      // credentials.json 不在这里——它是内置硬拒绝（policy.ts），非 ask
      for (const pattern of authorizationDataPatterns(ctx.nocturneHome, ctx.caseSensitive)) {
        rules.push({
          kind: "edit",
          pattern,
          action: "ask",
          label: AUTH_DATA_LABEL,
          userOnly: true,
        });
      }
      rules.push({
        kind: "edit",
        pattern: `${home}/memory/assistants/**`,
        action: "ask",
        label: "修改助理数据",
        userOnly: true,
      });
      // 直接改任务文件会绕过 schedule 主体的确认。与授权数据一样只是提示：shell 仍可绕过。
      for (const pattern of [`${home}/schedules.json`, `${home}/schedules/**`]) {
        rules.push({
          kind: "edit",
          pattern,
          action: "ask",
          label: "修改定时任务",
          userOnly: true,
        });
      }
    }
  }
  return rules;
}
