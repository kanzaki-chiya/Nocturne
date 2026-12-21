/**
 * 桌面斜杠命令（docs/apps/desktop.md 5.3）：界面上没有对应操作的才保留为命令，
 * 其余旧命令解析为「去哪里操作」的提示，不作为消息发出。
 */

import {
  BUILTIN_SLASH_COMMANDS,
  hasExternalCommand,
  parseSkillSlash,
  parseWorkModeSlash,
  WORK_MODE_COMMANDS,
  type WorkModeName,
  type ExternalAgentOverview,
  type ExternalAvailableCommand,
  type SkillOverview,
  type SkillInvocation,
} from "@nocturne/core/protocol";
import { invocableSkills, skillLabel, WORK_MODE_ITEMS, type InputLabelData } from "./input-labels";

export const COMMANDS = [
  { name: "/compact", summary: "压缩当前上下文" },
  { name: "/mcp", summary: "查看本会话 MCP 状态" },
  { name: "/review", summary: "审查当前改动" },
] as const;

export type SlashCommandName = (typeof COMMANDS)[number]["name"];

/** 输入框所在场景：草稿页尚未建立会话，`/context` 等会话内功能只作引导。 */
export type SlashContext = "draft" | "session";

type RedirectHint = string | Record<SlashContext, string>;

/** 已移除命令 → 提示对应的界面操作。 */
export const REDIRECTS: Record<string, RedirectHint> = {
  "/model": "在输入框右下角切换模型",
  "/effort": "在输入框右下角切换思考档位",
  "/preset": "在输入框左下角切换权限预设",
  "/shell": "在 设置 › 常规 切换 Shell",
  "/context": {
    draft: "会话内可点输入框右下的上下文用量查看占比",
    session: "点输入框右下的上下文用量查看占比",
  },
  "/new": "点左栏「＋ 新会话」新建会话",
  "/clear": "点左栏「＋ 新会话」新建会话",
  "/resume": "在左栏选择要继续的会话",
  "/help": "输入 / 查看可用命令；模型与档位在输入框右下、权限预设在左下",
  "/provider": "在 设置 › 服务商 管理；输入框模型菜单的「管理服务商…」也能进入",
  "/agents": "在 设置 › 子代理 查看与管理",
  "/skills": "在 设置 › 技能 查看与管理",
  "/settings": "点左栏底部「设置」打开 设置 › 常规",
  "/theme": "在 设置 › 外观 切换主题",
  "/rewind": "在用户消息上点「编辑并重发」回退",
  "/fork": "在用户消息上点「分叉」",
  "/exit": "关闭窗口即可退出",
  "/quit": "关闭窗口即可退出",
};

export type ParsedSlash =
  | { kind: "skill"; invocation: SkillInvocation }
  /** 执行方式（ADR-0076）：text 是去掉命令名后的任务 */
  | { kind: "work"; workMode: WorkModeName; text: string }
  | { kind: "agent"; delegate: { agent: string; task: string } }
  /**
   * `/goal`、`/plan` 与 `/ensemble` 的无任务子命令（ADR-0076 §7、ADR-0089 §10）
   * 也走 command，由 onSlash 再解析
   */
  | { kind: "command"; name: SlashCommandName | "/goal" | "/plan" | "/ensemble"; raw: string }
  | { kind: "redirect"; name: string; hint: string }
  | { kind: "unknown"; name: string; hint: string };

/** 内置命令只处理单行；技能和外部 agent 的任务可以包含换行。 */
export function parseSlash(
  line: string,
  context: SlashContext = "session",
  skills: readonly SkillOverview[] = [],
  agents: readonly ExternalAgentOverview[] = [],
): ParsedSlash | null {
  const multiline = /[\r\n]/.test(line);
  const match = /^\s*(\/\S*)(?:\s+([\s\S]*))?$/.exec(line);
  if (match === null) return null;
  const name = match[1] ?? "/";
  const lowerName = name.toLowerCase();
  const args = (match[2] ?? "").trim();
  const known = COMMANDS.find((command) => command.name === lowerName);
  if (multiline && (known || REDIRECTS[lowerName] !== undefined)) return null;
  if (known) {
    if (args !== "" && known.name !== "/review")
      return { kind: "unknown", name, hint: `用法：${known.name}` };
    return { kind: "command", name: known.name, raw: line };
  }
  const hint = REDIRECTS[lowerName];
  if (hint !== undefined)
    return { kind: "redirect", name, hint: typeof hint === "string" ? hint : hint[context] };
  const work = parseWorkModeSlash(line);
  if (work?.kind === "action") {
    // 草稿页还没有会话：合奏子命令（board / end）与无合奏会话一样只显示用法提示
    if (context === "draft" && work.action.startsWith("ensemble"))
      return { kind: "unknown", name, hint: "用法：/ensemble 任务" };
    return {
      kind: "command",
      name: work.action.startsWith("goal")
        ? "/goal"
        : work.action.startsWith("plan")
          ? "/plan"
          : "/ensemble",
      raw: line,
    };
  }
  if (work?.kind === "usage") return { kind: "unknown", name, hint: work.hint };
  if (work?.kind === "submit") return { kind: "work", workMode: work.workMode, text: work.text };
  const invocation = parseSkillSlash(line.trimStart(), skills);
  if (invocation) return { kind: "skill", invocation };
  const agent = agents.find(
    (candidate) =>
      candidate.enabled &&
      `/${candidate.name.toLowerCase()}` === lowerName &&
      !externalAgentSlashConflict(candidate.name, skills),
  );
  if (agent) {
    if (!args) return { kind: "unknown", name, hint: `用法：/${agent.name} 任务` };
    return { kind: "agent", delegate: { agent: agent.name, task: args } };
  }
  if (multiline) return null;
  return { kind: "unknown", name, hint: `未知命令 ${name}；输入 / 查看可用命令` };
}

export interface SlashItem {
  argumentHint?: string | undefined;
  source?: string | undefined;
  decoration?: InputLabelData | undefined;
  label: string;
  summary: string;
  insert: string;
}

export interface SlashGroup {
  id: "commands" | "skills" | "plugins" | "external";
  label: string;
  items: SlashItem[];
}

/**
 * 外部 agent 会话的斜杠解析（ADR-0138 2026-12-22 修订 §2、§3）：只认已映射的执行方式和
 * Nocturne 独有的技能（调用方已去掉与 agent 命令同名的技能）；其余原样发给 agent。
 */
export function parseExternalSlash(
  line: string,
  skills: readonly SkillOverview[],
  workModes: readonly WorkModeName[],
  ensembleActive = false,
): ParsedSlash | null {
  const work = parseWorkModeSlash(line);
  if (ensembleActive && work?.kind === "action" && work.action.startsWith("ensemble"))
    return { kind: "command", name: "/ensemble", raw: line };
  if (work?.kind === "submit" && workModes.includes(work.workMode))
    return { kind: "work", workMode: work.workMode, text: work.text };
  const invocation = parseSkillSlash(line.trimStart(), skills);
  return invocation ? { kind: "skill", invocation } : null;
}

/** 外部 agent 会话的补全：agent 报告的命令，再接 Nocturne 独有的技能与插件技能。 */
export function completeExternalSlash(
  line: string,
  commands: readonly ExternalAvailableCommand[],
  skills: readonly SkillOverview[] = [],
): SlashGroup[] {
  const query = line.trimStart();
  if (!/^\/[^\s]*$/.test(query)) return [];
  const leading = line.slice(0, line.length - query.length);
  const items = commands.flatMap((command) => {
    const label = `/${command.name.replace(/^\//, "")}`;
    return label.toLowerCase().startsWith(query.toLowerCase())
      ? [{ label, summary: command.description ?? "", insert: `${leading}${label}` }]
      : [];
  });
  const { skillItems, pluginItems } = skillSlashItems(
    query.slice(1).toLowerCase(),
    leading,
    skills,
  );
  return [
    ...(items.length ? [{ id: "commands" as const, label: "", items }] : []),
    ...(skillItems.length ? [{ id: "skills" as const, label: "技能", items: skillItems }] : []),
    ...(pluginItems.length ? [{ id: "plugins" as const, label: "插件", items: pluginItems }] : []),
  ];
}

function skillSlashItems(
  query: string,
  leading: string,
  skills: readonly SkillOverview[],
): { skillItems: SlashItem[]; pluginItems: SlashItem[] } {
  const skillItems: SlashItem[] = [];
  const pluginItems: SlashItem[] = [];
  for (const skill of invocableSkills(skills)) {
    const plugin = skill.source === "plugin";
    if (
      !skill.name.toLowerCase().startsWith(query) &&
      !(plugin && skill.pluginDisplayName?.toLowerCase().startsWith(query))
    )
      continue;
    const decoration = skillLabel(skill.name, skill);
    const argumentHint = skill.fields["argument-hint"];
    const item: SlashItem = {
      decoration,
      label: plugin ? decoration.label : `/${skill.name}`,
      argumentHint: !plugin && typeof argumentHint === "string" ? argumentHint : undefined,
      source: plugin
        ? (skill.pluginDisplayName ?? skill.plugin?.split("@")[0])
        : skill.layer === "user"
          ? "用户"
          : "项目",
      summary: Array.from(skill.description).slice(0, 250).join("") || (plugin ? "" : "没有说明"),
      insert: `${leading}/${skill.name} `,
    };
    (plugin ? pluginItems : skillItems).push(item);
  }
  return { skillItems, pluginItems };
}

/** 单行 / 前缀的分组补全；空组不返回。 */
export function completeSlash(
  line: string,
  skills: readonly SkillOverview[] = [],
  agents: readonly ExternalAgentOverview[] = [],
): SlashGroup[] {
  if (/[\r\n]/.test(line)) return [];
  const text = line.trimStart();
  if (!text.startsWith("/") || /\s/.test(text.slice(1))) return [];
  const query = text.slice(1).toLowerCase();
  const leading = line.slice(0, line.length - text.length);
  const items: SlashItem[] = [...COMMANDS, ...WORK_MODE_COMMANDS]
    .filter((command) => command.name.slice(1).startsWith(query))
    .map((command) => ({
      label: command.name,
      decoration: WORK_MODE_ITEMS.find((item) => `/${item.name}` === command.name),
      summary: command.summary,
      insert: `${leading}${command.name} `,
    }));
  const { skillItems, pluginItems } = skillSlashItems(query, leading, skills);
  const agentItems = agents
    .filter(
      (agent) =>
        agent.enabled &&
        !externalAgentSlashConflict(agent.name, skills) &&
        agent.name.toLowerCase().startsWith(query),
    )
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
    .map((agent) => ({
      label: `/${agent.name}`,
      source: agent.origin === "app" ? "程序管理" : "config.json",
      summary: agent.description ?? "没有说明",
      insert: `${leading}/${agent.name} `,
    }));
  return [
    ...(items.length ? [{ id: "commands" as const, label: "命令", items }] : []),
    ...(skillItems.length ? [{ id: "skills" as const, label: "技能", items: skillItems }] : []),
    ...(pluginItems.length ? [{ id: "plugins" as const, label: "插件", items: pluginItems }] : []),
    ...(agentItems.length
      ? [{ id: "external" as const, label: "外部 agent", items: agentItems }]
      : []),
  ];
}

/** 外部 agent 会话里可用的技能：去掉与 agent 命令同名的（同名只列 agent 的命令）。 */
export function externalSessionSkills(
  skills: readonly SkillOverview[],
  commands: readonly ExternalAvailableCommand[],
): SkillOverview[] {
  return skills.filter((skill) => !hasExternalCommand(commands, skill.name));
}

/** 名字不区分大小写；冲突 agent 仍可由模型调用，不能斜杠点名。 */
export function externalAgentSlashConflict(
  name: string,
  skills: readonly SkillOverview[],
): string | undefined {
  const lower = name.toLowerCase();
  if (BUILTIN_SLASH_COMMANDS.some((command) => command.toLowerCase() === lower))
    return `与内置命令 /${name} 重名，不能用斜杠点名；模型仍可调用`;
  if (skills.some((skill) => skill.name.toLowerCase() === lower))
    return `与技能 /${name} 重名，不能用斜杠点名；模型仍可调用`;
  return undefined;
}
