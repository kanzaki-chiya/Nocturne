/**
 * 待提交内容的已准备形态（ADR-0070）：附件已落盘、`@` 引用与技能正文已固定。
 * 普通提交、待发输入（插话/排队）与 Agent Loop 共用这一形状，避免 Agent Loop
 * 认识待发列表或 Provider 细节。
 */
import type { BackgroundShellResult, MessageUserPayload, SubagentResult } from "./events.js";
import type { EnsemblePostDelivery } from "./ensemble.js";
import type { SuiteReportDelivery } from "./suite.js";
import type {
  AssistantInput,
  AgentDelegation,
  ContentBlock,
  FileRef,
  ImageAttachment,
  FileAttachment,
} from "./types.js";
import type { SkillInvocation, SkillSnapshot } from "./skills.js";
import type { WorkModeSnapshot } from "./work-modes.js";
import type { PageCommentsSnapshot } from "./page-comments.js";
import type { OpenArtifactWakeSnapshot } from "./open-artifact.js";
import type { MessageQuote } from "./quotes.js";
import type { SessionDispatchSource, SessionReportDelivery } from "./session-dispatch.js";

/**
 * 是否是用户新发来的输入（含插话、批准计划、继续目标）或定时任务输入，而不是后台命令结果、子代理结果、
 * 会话汇报等自动唤起的轮次。用于只在真正的新输入边界恢复一次性权限。
 */
export function isFreshTurnInput(input: PreparedInput): boolean {
  if (input.opening === true) return false;
  if (
    input.sessionReport !== undefined ||
    input.subagent !== undefined ||
    input.backgroundShell !== undefined ||
    input.dispatch !== undefined ||
    input.ensemble !== undefined ||
    input.ensembleQuietReminder === true ||
    input.suiteReport !== undefined ||
    input.openArtifactWake !== undefined ||
    (input.workMode?.source === "runtime" && input.userAction !== true)
  )
    return false;
  return true;
}

export interface PreparedInput extends AssistantInput {
  pendingMessageId?: string | undefined;
  dispatch?: SessionDispatchSource | undefined;
  sessionReport?: SessionReportDelivery | undefined;
  subagent?: SubagentResult | undefined;
  backgroundShell?: BackgroundShellResult | undefined;
  ensemble?: EnsemblePostDelivery | undefined;
  /** Ensemble Runtime 安静提醒标记（ADR-0089 §9 修订） */
  ensembleQuietReminder?: true | undefined;
  /** 首个正文块是外部指挥或协调者的角色说明。 */
  externalRolePrompt?: true | undefined;
  /** 组曲线程自动汇报投递标记（ADR-0097 §3.4） */
  suiteReport?: SuiteReportDelivery | undefined;
  /** Core 放在最前面给模型看的快照块（如引用回复块），编辑文本时原样保留 */
  prepended?: ContentBlock[] | undefined;
  /** 用户输入的正文块；编辑待发输入时只替换这里 */
  content: ContentBlock[];
  /** Core 追加给模型看的快照块（`@` 引用、技能正文、委派指令），编辑文本时原样保留 */
  appended: ContentBlock[];
  attachments?: ImageAttachment[] | undefined;
  files?: FileAttachment[] | undefined;
  fileRefs?: FileRef[] | undefined;
  skill?: SkillSnapshot | undefined;
  /** 技能斜杠原始调用参数（仅供 UserPromptSubmit Hook，不写入持久化事件） */
  skillInvocation?: SkillInvocation | undefined;
  delegate?: AgentDelegation | undefined;
  /** 执行方式快照（ADR-0076）；说明块在 appended 里 */
  workMode?: WorkModeSnapshot | undefined;
  /** 用户点「批准」「继续」触发、由 Runtime 代写的输入；只供 isFreshTurnInput 判断，不写入持久化事件 */
  userAction?: true | undefined;
  /** 面板页面评论快照。写入用户消息时分配 ID 并生成英文块。 */
  pageComments?: PageCommentsSnapshot | undefined;
  pageCommentScreenshotIndices?: ReadonlySet<number> | undefined;
  /** Open Artifact 评论/请求唤醒快照（ADR-0125） */
  openArtifactWake?: OpenArtifactWakeSnapshot | undefined;
  /** 引用回复片段（ADR-0116）；引用文本块在 prepended 里 */
  quotes?: MessageQuote[] | undefined;
}

/** `message.user` 的 content：首部快照块 + 用户正文 + 尾部快照块（与普通提交同序） */
export function preparedContent(input: PreparedInput): ContentBlock[] {
  return [...(input.prepended ?? []), ...input.content, ...input.appended];
}

/** 从落盘内容还原用户消息的块序列，保留引用块和尾部快照供各视图解析。 */
export function userMessageContent(
  message: Pick<MessageUserPayload, "content" | "externalRolePrompt">,
): ContentBlock[] {
  return message.externalRolePrompt ? message.content.slice(1) : message.content;
}

export function steerMessage(item: PreparedInput, messageId: string): MessageUserPayload {
  return {
    messageId,
    ...(item.origin ? { origin: item.origin } : {}),
    ...(item.channel ? { channel: item.channel } : {}),
    content: preparedContent(item),
    ...(item.attachments?.length ? { attachments: item.attachments } : {}),
    ...(item.files?.length ? { files: item.files } : {}),
    ...(item.fileRefs?.length ? { fileRefs: item.fileRefs } : {}),
    ...(item.skill !== undefined ? { skill: item.skill } : {}),
    ...(item.delegate !== undefined ? { delegate: item.delegate } : {}),
    ...(item.subagent !== undefined ? { subagent: item.subagent } : {}),
    ...(item.backgroundShell !== undefined ? { backgroundShell: item.backgroundShell } : {}),
    ...(item.ensemble !== undefined ? { ensemble: item.ensemble } : {}),
    ...(item.ensembleQuietReminder === true ? { ensembleQuietReminder: true } : {}),
    ...(item.suiteReport !== undefined ? { suiteReport: item.suiteReport } : {}),
    ...(item.dispatch !== undefined ? { dispatch: item.dispatch } : {}),
    ...(item.sessionReport !== undefined ? { sessionReport: item.sessionReport } : {}),
    ...(item.workMode !== undefined ? { workMode: item.workMode } : {}),
    ...(item.pageComments !== undefined ? { pageComments: item.pageComments } : {}),
    ...(item.openArtifactWake !== undefined ? { openArtifactWake: item.openArtifactWake } : {}),
    ...(item.quotes?.length ? { quotes: item.quotes } : {}),
    ...(item.externalRolePrompt ? { externalRolePrompt: true as const } : {}),
    steer: true,
  };
}
