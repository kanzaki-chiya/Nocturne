import type { SubjectKind } from "../../protocol/index.js";

/** 发到聊天软件里的全部固定文字。只写必要的内容。 */
export const CHAT_TEXTS = {
  allow: "允许一次",
  deny: "拒绝",
  allowed: "已允许",
  denied: "已拒绝",
  /** 不支持按钮的旧版客户端 */
  buttonUnsupported: "请在电脑上处理",
  stopped: "已停止",
  failed: (reason: string) => `出错了：${reason}`,
  notStarted: "没能开始，请在电脑上查看",
  untranscribed: "语音没有转写，请发文字",
  attachmentFailed: "附件没有收到",
  attachmentTooLarge: "附件超过大小限制",
  tooManyAttachments: "每条消息最多 10 个附件",
  approvalTooLong: "需要确认，内容太长，请在电脑或手机上处理",
  /** 确认的选项里没有「允许一次」 */
  approvalElsewhere: "需要确认，请在电脑或手机上处理",
  questionTooLong: "有一个问题要回答，内容太长，请在电脑或手机上处理",
  multiple: "可多选，编号用空格隔开",
  invalidOption: "没有这个编号",
  answerTooLong: "回答不能超过 2000 字",
  scheduledApproval: "助理有一项待批准",
} as const;

/** 没有错误说明时的结束原因 */
export const END_REASONS: Record<string, string> = {
  truncated: "回复被截断",
  refused: "模型拒绝回答",
  max_steps: "步数用完",
  error: "这一轮没有完成",
};

export const OPERATIONS: Partial<Record<SubjectKind, string>> = {
  shell: "执行命令",
  edit: "修改文件",
  read: "读取文件",
  network: "访问网络",
  mcp: "调用 MCP 工具",
  subagent: "启动子代理",
  schedule: "定时任务",
  assistant: "助理设置",
  app: "操作软件",
};
export const OTHER_OPERATION = "操作";

export const SESSION_ACTIONS: Record<string, string> = {
  start: "开会话",
  send: "发送到会话",
  read: "读取会话",
  interrupt: "停止会话",
  answer: "回答会话",
  approve: "代为确认会话",
  rename: "重命名会话",
  archive: "归档会话",
  unarchive: "恢复会话",
};
