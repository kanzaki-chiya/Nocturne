# 派生视图（SessionView）

> 状态：已接受 v1.0（2026-09-24 验收）｜ 前置阅读：[events.md](events.md) ｜ 代码位置：`packages/core/src/protocol/view.ts`（测试在 `packages/core/test/view.test.ts`——reducer 测试依赖 Runtime 组装，按 depcheck 约定放测试目录）

面向客户端的会话视图投影。`protocol` 中的纯函数 reducer 把事件流折叠成 `SessionView`，供 TUI 及后续所有客户端渲染使用（ADR-0002 第 5 条：派生视图由 `protocol` 提供，客户端不得各自重写投影逻辑）。

文件附件（[ADR-0072](../decisions/ADR-0072-file-attachments.md)）在 `UserEntry.files?` 与工具历史 `files?` 中投影；缺省保持旧日志形状。`userEntryText` 按 `files` 是否非空隐藏尾部一个引用说明文本块。

### 外部 agent 会话

[外部常驻会话](../architecture/subagent.md#外部常驻会话)复用 `SessionView.ensemble` 和 `SessionView.suite`。成员在 `turn.started` 后为 `working`，`external.turn_completed` 正常结束且无后续输入时为 `waiting`，失败时为 `paused` 并记录 `pauseError`。`toolActivity` 使用当前 `tool_call` 标题。待确认成员进入 `awaitingPermissionMembers`。线程汇报使用本轮最后一条 agent 消息的文本。

[外部指挥与协调者](../architecture/subagent.md#外部指挥与协调者)沿用合奏和组曲视图。安静提醒不投影。对话、标题、回退列表、历史搜索和 ACP 回放均通过 `userMessageContent` 按[消息标记](events.md)去掉角色说明，再处理引用和尾部快照。MCP 转发按[权限层的目标识别规则](../architecture/permissions.md#外部-agent-会话)取工具名，以 `Arguments` 和调用 ID 对应执行记录，合并为一行。

合奏之外，`externalCommands` 决定[外部执行方式](../architecture/sessions.md#外部-agent-会话)的可见范围。`message.user` 按普通消息投影技能和执行方式标签，命令快照不重复显示在正文中。

原生实时助手条目和接收中的外部助手段在本段首个非空正文分片到达时记录 `replyStartedAt`（事件时间，毫秒）。起始时间未知时省略。思考或工具接手时停止本段计时，`replyTextOffset` 记录已收正文长度，后续正文从该位置另计。已结算消息不保留这两个字段。

接收中的外部助手段带 `AssistantEntry.receivingExternal: true`，工具调用开始、用户插话或外部回合结束时移除。`currentExternalAssistant(view)` 返回当前归约器正在追加的条目，等待授权时该条目可能位于工具行之前。

`meta.agent` 来自会话元数据。`external.update` 将文本和思考块追加到助手行，将原生工具更新按 `toolCallId` 折叠成工具行，diff 沿用工具结果的文件列表。`tool.started.externalToolCallId` 将对应的 Nocturne MCP 调用并入同一行。`session_info_update` 的非空标题更新生成标题，用户标题优先显示，清除用户覆盖后显示最新生成标题或首句。`usage_update` 投影为 `externalContextUsage`，最后一条带有效命令数组的 `available_commands_update` 决定 `externalCommands`，空数组清除命令。清单更新按配方声明的工具和字段映射写入 `todos`。`external.turn_completed` 结算助手行、运行状态和用量。

Nocturne 对 MCP 调用请求确认时，工具行从权限主体取得名称，清除 ACP 转发器的标题、类型、路径和参数。执行开始后按 `tool.started` 显示实际输入。

`external.update.attachments` 投影到对应工具行的 `result.attachments`。已并入 Nocturne MCP 调用的工具行沿用原生执行事件里的结果附件。

配方声明 `todoFromPlan` 时，ACP `plan` 更新中的 `entries` 以 `content` 与 `status` 投影到会话清单。配方声明的清单工具仍可直接更新清单及对应工具行。

原生工具行保存 `externalKind`、`externalTitle` 与 `externalPaths`。路径取 `locations`，文件 diff 到达后使用其路径。配方映射出的清单保存在对应工具行的 `externalTodos`，并入 Nocturne MCP 执行事件时清除 agy 的行标题、类型和路径。等待外部确认时，`pendingPermission.externalTool` 保存操作字段及路径。

外部插话的 `message.user(steer: true)` 结束当前助手段，随后的文本另起一行。`external.question` 按 `toolCallId` 合并原生工具行，投影为 `ask_user` 问答。等待期间 `pendingQuestion.external` 为 `true`。

## 1. 定位与边界

- **纯函数、无 I/O**：只依赖 `protocol` 的类型；不触碰文件系统、网络、时钟。遵守 protocol 的全部依赖红线（modules.md §6）。
- **就地归约**：`reduceSessionView` 原地更新视图并递增 `revision`；客户端按需渲染。需要不可变快照的客户端自行 `structuredClone`（视图只含 JSON 数据）。
- **条目版本**：`entryVersion(entry)` 返回当前 `ViewEntry` 对象的内存计数。归约器就地改动条目（含嵌套数据）时推进计数。客户端应在渲染时同时捕获条目引用和版本值，并用这两个快照判断旧渲染是否有效。不同对象的计数不可比较，回退重建、结构化克隆或重放得到的新对象以新引用识别。计数独立于 `SessionView`，不进入序列化、RPC 或重放等价判断。顶层状态有各自的更新依据。`ensemble.member_added` 新增或替换同名成员时会替换 `ensemble.members` 数组，合奏对象保留原引用。
- **容差**：未知事件类型忽略（events.md §8 客户端规则）；事件乱序不崩溃——`tool.completed` 可能先于 `tool.started` 到达（权限拒绝路径），`permission.resolved` 先于 `tool.started`（ask 回复在闸门内结算后才放行执行）。持久事件 `hook.context`（[ADR-0096](../decisions/ADR-0096-hook-context-and-plugins.md)）仅面向模型上下文投影，`SessionView` 不将其投影到 `entries` 或任何视图字段（仅按持久事件规则推进 `lastSeq` 与 `revision`）。
- **不含行为**：视图不决定能不能做什么，只表达"发生了什么"。权限判定、Turn 推进都在 Runtime；客户端只发命令。

## 2. 视图状态形状

```ts
interface SessionView {
  /** 每次归约 +1，客户端用作重渲染信号；不参与重放等价（§6） */
  revision: number;
  /** 非空用户标题 > 生成标题 > 首条用户消息首句 */
  title: string | undefined;
  /** 首条用户消息的第一个文本块的第一个非空行 */
  firstTitle: string | undefined;
  /** 最近一次模型或外部 agent 提供的生成标题；旧 session.titled 缺省为 generated */
  generatedTitle: string | undefined;
  /** 最近一次用户标题；空串表示清除用户覆盖 */
  userTitle: string | undefined;
  /** 会话元信息（session.created 填充） */
  currentCwd?: string               // ADR-0081：执行目录，默认 session.created.cwd；随有效 worktree 事件推进
  meta: {
    cwd: string;
    workspaceRoot: string;
    formatVersion: number;
    nocturneVersion: string;
  } | undefined;
  /** 当前生效配置：session.created → session.config_changed 覆盖 */
  config: { model: ModelRef | undefined; permissionPreset: string | undefined; reasoningEffort: ReasoningEffort | undefined };
  /** 展示状态：runtime.status 的最近一次取值，收敛点回退 idle */
  status: RuntimeStatus;
  /** 重试信息（provider.retry 的 payload；离开 retrying 时清空） */
  retry: ProviderRetryPayload | undefined;
  /** 当前未闭合的 Turn（turn.started 设置，turn.completed 清除） */
  currentTurn: { turnId: string; turnIndex: number } | undefined;
  /** 最近一个已完结 Turn 的摘要（状态栏用） */
  lastTurn:
    | { turnIndex: number; reason: TurnEndReason; steps: number; usage: Usage; recovered: boolean }
    | undefined;
  /** 已完结 Turn 数 */
  turnCount: number;
  /** 累计用量（turn.completed、本会话 page.model_called 与 tool.completed.usage 的用量累加） */
  usage: Usage;
  /** 工具辅助调用累计量。已计入 usage，计算会话命中率时扣除。 */
  toolUsage?: Usage;
  /** 等待用户回复的权限请求（至多一个：执行管线串行） */
  pendingPermission: PendingPermission | undefined;
  /** 活动转发池中等待用户确认的子代理权限请求（只由临时事件 subagent.permissions 整份替换；持久重放恒为 []，ADR-0091） */
  pendingSubagentPermissions: SubagentPendingPermission[];
  /** 待回答的提问（ADR-0032；只由临时事件 question.requested 产生，
      至多一个；对应 callId 的 tool.completed 或 turn.completed 到达时清除；
      日志重放不重建，对存活 Runtime 的新订阅若仍有待回答提问会补发 eseq: 0 快照） */
  pendingQuestion: PendingQuestion | undefined;
  /** 时间线：只由持久事件创建，可重放（§3） */
  entries: ViewEntry[];
  /** 当前任务清单；全部完成后由下一条非插话的持久化 message.user 归档（ADR-0070） */
  todos: TodoItem[];
  /** 当前会话笔记（ADR-0095）；不归档，由模型显式删除 */
  notes: NoteItem[];
  /** 有效页面及版本（ADR-0109），面板页可含有效评论与讨论串（ADR-0115） */
  pages: SessionPage[];
  backgroundShells: BackgroundShellTask[]; // 包含已结束条目，客户端按结束五分钟后过滤（ADR-0083）
  /** ADR-0136：尚未收到最终回报的顶层会话派发 */
  dispatches: { dispatchId: string; targetSessionId: string; action: "start" | "send" }[];
  /** Ensemble 派生视图（ADR-0089）：持久骨架由 ensemble.* 事件归约，成员运行态由临时事件 ensemble.member_updated 更新 */
  ensemble?: EnsembleView;
  /** 组曲（Suite）派生视图（ADR-0097）：持久骨架由 suite.* 事件归约，线程运行态由临时事件 suite.thread_updated 更新 */
  suite?: SuiteView;
  /** 在途实体：只由临时事件创建，对应持久事件到达时转入 entries（§4） */
  live: {
    assistants: LiveAssistant[];
    tools: LiveTool[];
  };
  /** 运行时诊断：只由临时事件产生，不可重放（§4） */
  notices: SessionNotice[];
  /** MCP 服务器连接状态：只由临时事件 mcp.server 归约，键为服务器名，不可重放（§4） */
  mcpServers: Record<string, McpServerViewState>;
  /** 最后一个被归约的持久事件 seq（客户端对齐/诊断用） */
  lastSeq: number;
}
```

历史面板页面讨论串由持久事件中的 `message.user.pageComments`、历史成功的 `reply_page_comment` 和 `page.comment_resolved` 共同派生。`SessionPage.comments` 的原评论与回复均带 `seq` 和事件时间。按 [ADR-0125](../decisions/ADR-0125-open-artifact-replaces-cadenza.md) 第一批，不再接受新的页面评论提交与模型回复；历史讨论串继续只读回放，并保留本地解决操作（`page.comment_resolved`）。历史设计见 [ADR-0115](../decisions/ADR-0115-page-comment-threads.md)。

### 持久条目（entries）

ADR-0136 的 `session.dispatched` 加入 `dispatches`，匹配 `dispatchId` 与 `targetSessionId` 的 `message.user.sessionReport.kind = "final"` 才移除派发；权限或问题通知不结清。创建视图时该列表为空，持久事件重放可重建，回退按有效事件重算，分叉不继承来源会话的在途派发。用户条目保留可选 `dispatch` 与 `sessionReport` 快照，结构见 [events.md](events.md) §3.1。待发输入的 `mode` 新增 `session`，用于自动回报。`session.watched` 将 watch 项加入同一列表，`session.unwatched` 或最终回报将它移除。

Runtime 另外保留尚未落盘回报的去重状态，不能把 `dispatches` 仍在列表中解释为尚未排入回报。回退移除最终回报而保留派发时，Runtime 清除旧待发回报及去重键，按有效日志重新协调补报和引用。恢复补报的目标状态由 `sessionReport.status` 表达，`input.pending.paused` 只表达送达是否暂停，二者不互相替代。

时间线条目按**首个支撑持久事件的 seq** 排序，一个实体只占一格：

```ts
type ViewEntry =
  | { kind: "user"; key: string; seq: number; turnId: string; content: ContentBlock[];
      attachments?: ImageAttachment[]; fileRefs?: FileRef[]; skill?: { name: string; body: string }; delegate?: { agent: string; task: string }; steer?: true; subagent?: SubagentResult; suiteReport?: SuiteReportDelivery; workMode?: { name: string; body: string }; pageComments?: PageCommentsSnapshot; quotes?: MessageQuote[]; descriptions?: AttachmentDescribedPayload[] }
  | AssistantEntry
  | ToolEntry
  | NoticeEntry;

interface AssistantEntry {
  kind: "assistant";
  key: string;                  // "a:<messageId>"
  turnId: string;
  messageId: string;
  seq: number;                  // message.assistant 的 seq
  time: string;                 // message.assistant 事件时间（ISO 8601），不读当前时钟
  text: string;                 // content 中 text 块拼接
  reasoning: string;            // content 中 reasoning 块拼接
  toolCalls: ToolCallRef[];
  model: ModelRef;
  usage: Usage | undefined;
  finishReason: FinishReason | "aborted";
}

interface ToolEntry {
  kind: "tool";
  key: string;                  // "t:<callId>"
  turnId: string;
  callId: string;
  name: string | undefined;     // 首个带来名字的持久事件提供；requested 先于 started 时可能暂缺
  seq: number;                  // 首个支撑持久事件的 seq
  completedSeq?: number;        // tool.completed 的 seq（供跨会话搜索按完成事件 seq 定位工具行）
  /** Code Mode 嵌套调用所属 execute 的 callId（ADR-0137 §7）：来自 permission.requested / tool.started /
      tool.completed；新建的嵌套行插在所属 execute 及其已有嵌套行之后，客户端缩进显示 */
  parentCallId?: string;
  /** 展示状态机：awaiting_permission → running → 终态（无 preparing，见 §4） */
  status: "awaiting_permission" | "running"
        | "ok" | "error" | "denied" | "cancelled" | "interrupted";
  input: unknown;               // tool.started 的规范化 input
  subjects: PermissionSubject[]; // permission.requested / tool.started 带来；detail 只供确认框显示
  permission: { action: PermissionAction; source: PermissionSource; rule: string | undefined }
    | undefined;                // tool.started 带来
  resolution: PermissionResolvedPayload | undefined; // 最近一条 resolved
  review?: PermissionReviewedPayload; // 最近一条审查，工具上方与确认框显示
  descriptions?: AttachmentDescribedPayload[]; // 图片描述，按 attachmentRef 关联
  /** tool.progress 累计（临时数据）；completed 时清空，收敛点上必为空 */
  liveOutput: string;
  /** 成功完成后带 inline 标记的页面附件（ADR-0088、ADR-0109，纯函数 inlineFilesOfTool 读取）；图形端据此隐藏原工具行并渲染内嵌页面或面板入口行 */
  inlineFiles?: FileAttachment[];
  result:
    | { status: ToolCallStatus; modelContent: string; output: unknown;
        error: { code: string; message: string } | undefined; truncated: boolean;
        spillPath: string | undefined; attachments?: ImageAttachment[];
        files?: FileAttachment[]; durationMs: number | undefined }
    | undefined;
}

interface NoticeEntry {
  kind: "notice";
  key: string;                  // "n:<seq>"
  seq: number;
  subtype: "permission" | "turn_end" | "compacted" | "config";
  message: string;              // 已格式化的单行摘要（与 CLI 输出同文案口径）
  payload: unknown;             // 原始事件 payload，客户端需要更多细节时用
}
```

用户条目的 `content` 首尾带有给模型看的快照块：首部在 `quotes` 非空时带一块 Core 生成的引用块（[ADR-0116](../decisions/ADR-0116-quote-reply.md)），末尾按需带给模型看的快照块（每个非图片 `@` 引用一块、技能正文一块、委派指令一块、文件附件引用说明一块、执行方式说明一块、面板页面评论块一块），客户端不显示。显示、复制、重发与搜索用户正文一律调用 `@nocturne/core/protocol` 的 `userEntryText(entry)`，它在 `quotes` 非空时去掉首块，并按 `fileRefs`、`skill`、`delegate`、`files`、`workMode`、`pageComments` 的条数从末尾切掉快照块再拼接剩余 text 块；客户端不得各自实现这条规则。`SessionView.goal?` 是目标模式的折叠状态（目标、状态、旧上限字段可选，以及 `rounds`、累计 `activeMs`、进行中 Turn 的 `turnStartedAt`）；`reduceGoal` 从持久事件折叠连续无工具核对计数，一轮有工具重置，三轮无工具自动 blocked。`resumeGoal` 重算 `since`/`rounds`，不清零 `activeMs`；空闲、暂停时间不计。`goalStatusLines(view.goal, now)` 用于 `/goal` 状态行，时长共用 `formatGoalDuration`（毫秒转 8秒、12分8秒、1小时0分8秒）。界面用 `visibleGoal` 仅显示 active、blocked、stopped(user/interrupted) 和旧 limit；met、取消、rewound 隐藏。`SessionView.plan?` 是计划模式的折叠状态（`{ restorePreset }`，退出后为 `undefined`），由 `reducePlan` 推进；桌面与手机据此在空闲时为最后一条助手消息显示「批准」按钮。桌面端和手机网页在 `workMode` 条目的正文前显示可展开的执行方式图标与名字（[ADR-0076](../decisions/ADR-0076-work-modes.md)）。纯文本客户端和需要保留斜杠命令的操作用 `workModeDisplayText(text, entry.workMode)`。

### 在途实体（live）

```ts
interface LiveAssistant {
  kind: "assistant";
  messageId: string;
  turnId: string | undefined;   // 事件信封的 turnId
  text: string;                 // text delta 累计
  reasoning: string;            // reasoning delta 累计
}

interface LiveTool {
  kind: "tool";
  callId: string;
  name: string;                 // tool.input.delta 的 payload.name
  turnId: string | undefined;
  inputText: string;            // 参数 JSON 片段累计（仅供显示）
  queued?: boolean;             // 包含该 callId 的 message.assistant 已到达（参数已完整，排队等待执行）
}
```

`live` 是**纯瞬态**区：内容由 `message.assistant.delta` / `tool.input.delta` 创建；`live.assistants` 在对应的 `message.assistant` 到达时**转入 `entries`**，而 `live.tools` 在包含该 `callId` 的 `message.assistant` 到达时仅置 `queued = true`（参数已完整、尚未开始执行），等到对应的 `permission.reviewed` / `permission.requested` / `tool.started` / `tool.completed` 到达时才**转入 `entries`**（`inputText`、`queued` 等流式/瞬态字段随之丢弃——它们本来就不该出现在可重放视图里）。`live` 中的实体不保证有持久落点：流被中断、参数没发完的调用可能永远没有 `tool.started`，这类孤儿在 `turn.completed` 时随 `live` 整体清空（不按 `turnId` 筛选——`LiveTool.turnId` 可为空，且串行管线同一时刻至多一个 Turn）。

`PendingPermission` 与 `SubagentPendingPermission`：

```ts
interface PendingPermission {
  review?: PermissionReviewedPayload; // 同一 callId 的最近审查
  requestId: string;
  callId: string;
  toolName: string | undefined; // live.tools / entries 里能取到就填，否则 undefined
  subjects: PermissionSubject[];
  reason: string;
  options: PermissionOption[];
  seq?: number;                 // reduceSessionView 归约持久 permission.requested 时填入 event.seq，供与子请求按到达顺序混排
}

interface SubagentPendingPermission extends PendingPermission {
  childSessionId: string;       // 目标子会话 ID（respondSubagentPermission 入参）
  parentCallId: string;         // 父会话中发起该子代理链路最外层 task 的 callId
  profile: string;              // 与 SubagentSummary.profile 同口径（preset 优先，其次非 default 的 profile；缺省 ""）
  taskSummary: string;          // 与 SubagentSummary.taskSummary 同口径（单行最多 120 码点）
  afterSeq: number;             // 请求到达父转发池时父会话的 lastSeq
  order: number;                // 父会话单调递增到达序号，从 1 起
}
```

`SessionNotice`（临时诊断，不进入 `entries`）：

```ts
interface SessionNotice {
  level: "warning" | "error";
  code: string;                 // runtime.warning / runtime.error 的 code
  message: string;
  afterEntry?: number;          // 产生时 view.entries.length（仅本次打开有意义，不参与 V1 重放等价）
}
```

`attachment.described` 按附件所在事件 seq 与序号关联用户或工具条目，非空描述加入 `descriptions`；空描述只记录已尝试，不生成展示行。描述及其角色用量不加入主对话累计用量，重放与实时归约一致。

## 3. 持久事件归约

[助理](../architecture/assistant.md)的 `meta.assistant` 标识段。`UserEntry` 与 `input.pending.items` 透传 `origin`、`schedule` 和 `channel`。客户端按 `channel.platform` 显示平台图标，不认识的值按普通消息显示。`chatDeliveries[turnId]` 是这一轮回复（无 `requestId`）与确认卡片（带 `requestId`）发到聊天软件的结果，每个连接及请求各留一条 `{ requestId?, platform, connection, status }`，取自[最后一条 `assistant.chat_delivery`](events.md#31-持久化事件)。`turnOrigins[turnId]` 只由非插话的首条输入设置，缺省按 `user` 处理。`origin: "schedule"` 也可表示继承权限的回报或外部唤醒，只有 `schedule` 字段存在才显示计划触发行。开场只记 `turnOrigins`，不生成 `UserEntry`、待发项、搜索文本或标题。回复正常显示，完成时沿用 `schedule` 的静默规则。`localTimeContext` 不进入客户端 `content`。首句标题跳过 schedule 来源。`assistantRecords` 按日志顺序保留 `assistant.notified` 与 `assistant.approval_expired` 的事件信封和载荷，前者在忙时可无 turnId，后者还生成 `permission` 类型的 notice。`assistant.approval_snapshot` 不生成可答复的卡片。回退时随有效历史重建。

助理的待发用户消息以条目 id 作为送达时的 messageId，客户端按该值替换气泡。成功的 `ask_user` 从输入恢复题目，`output.asked` 标记不等待的提问，旧 `answers` 按题目与回答分别呈现。无需创建 pendingQuestion。

`entries` 只在持久事件到达时创建；同 `callId`/`messageId` 已存在条目则就地更新：

| 事件 | 归约 |
|---|---|
| `session.created` | 填充 `meta`、`config` |
| `session.titled` | 按 `source`（缺省 `generated`）更新 `userTitle` 或 `generatedTitle`，重算 `title`；空用户标题只清除覆盖，不创建时间线条目、不累计角色用量 |
| `page.model_called` | 累加本会话调用的用量。回退保留用量，分叉继承的事件不增加用量。不生成时间线条目 |
| `session.config_changed` | payload 中存在的键覆盖 `config`（`shell` 不进 `config`，ADR-0022）；有用户配置展示文字时追加 `config` notice 条目；仅含 MCP 环境状态时不追加空 notice（ADR-0071，状态已有临时事件展示）。shell 切换文案：`shell 已切换为 <kind>（<path>）` |
| `turn.started` | `currentTurn = {turnId, turnIndex}`；`turnCount = max(turnCount, turnIndex)` |
| `message.user` | 当前 `todos` 非空且每项均为 `completed` 且这条**不是插话**（`steer !== true`）时先置空；尚有未完成项或这条是插话时保留，历史工具快照不变（[ADR-0070](../decisions/ADR-0070-steer-and-queue-input.md) §7）。若 `ensembleQuietReminder === true`（[ADR-0089](../decisions/ADR-0089-ensemble.md) §9 修订），**不追加**对话条目且不更新 `firstTitle`/`title`。否则追加 `user` 条目（key `u:<messageId>`），保留 `attachments`、`fileRefs`、`skill`，插话另带 `steer: true`（不额外加界面标签，见 [apps/desktop.md](../apps/desktop.md#52-消息输入与交互请求)）；后台子代理结果另带 `subagent`（界面显示为结果卡片/结果行，不显示 `<subagent-result>` 外壳，[ADR-0073](../decisions/ADR-0073-background-subagents.md) §6）；首条消息以 `firstUserText`（[会话列表的首句规则](../architecture/sessions.md#8-会话列表)）记录 `firstTitle` 并重算 `title`；引用内容仍在 `content` 中，客户端可用元数据显示摘要 |
| `message.assistant` | `live.assistants` 中同 `messageId` 者移除并晋升：新建条目插入时间线（流式 text/reasoning 丢弃，以 `content` 为准）；无 live 对应物则直接新建条目；`live.tools` 中命中 `toolCalls[].callId` 的项置 `queued = true` |
| `permission.reviewed` | 同 callId 的 live 工具晋升为 awaiting 条目，记录 `review`；不写 notice，避免同一审查显示两次。后续 requested 将审查理由复制到 `pendingPermission.review` |
| `permission.requested` | `pendingPermission` 设置；同 `callId` 的 `live.tools` 项移除并晋升为 `awaiting_permission` 条目（回填 `subjects`），无 live/entries 对应物则新建 `awaiting_permission` 条目（`name` 暂缺）；记录进 `pendingByCallId` |
| `permission.resolved` | `requestId` 匹配则清 `pendingPermission`、`pendingByCallId`；`callId` 的 entries 条目更新 `resolution`（`deny` 时 `status` 仍等 `tool.completed` 落定）；追加 `permission` notice 条目（`source: "reviewer"` 的结论由工具条目的 `review` 展示，`code: "other_worktree"` 的结算按[工具行显示规则](#工具行的显示规则)省略通知）。归约器内部维护 `Map<callId, resolved>`，供晚到的 `started`/`completed` 回填 |
| `tool.started` | 同 `callId` 的 `live.tools` 项移除并晋升（`inputText` 丢弃）；`entries` 中已有条目（requested 建的 awaiting）则更新为 `running` 并填 `input`/`subjects`/`permission`/`turnId`/`name`；否则新建 `running` 条目 |
| `tool.completed` | 若为合法且成功的 `todo_write` / `note_write`（`todoItemsFromCompletion` / `noteItemsFromCompletion`），分别更新 `todos` / `notes`；同 `callId` 的 `live.tools` 项丢弃（未执行即终态）；`entries` 条目不存在则新建（`denied`/`cancelled` 路径无 `started`）；`status` 取 `payload.status`，填 `result`（含可选 `usage` / `usageModel`）/`seq`（若尚无）/`turnId`/`name`；清 `liveOutput`；同 `callId` 的 `pendingQuestion` 清除（ADR-0032）；本会话带 `usage` 时累加至 `view.usage`（回退保留、分叉继承事件不重复累加，不进入 `lastTurn.usage`） |
| `context.compacted` | `kind: "prune"` 的修剪不产生条目；`kind: "summary"` 追加 `compacted` notice 条目，`message` 为「上下文已压缩为摘要」（`compactedNoticeText`），不含 kind 与 throughSeq，payload 原样保留。两种事件均照常持久化并参与上下文构建，`lastSeq` 与重放事件簿记照常推进 |
| `turn.completed` | `currentTurn` 匹配则清除；`lastTurn`（含 `recovered`）/`turnCount`/`usage` 更新；`status=idle`；`retry`、`pendingPermission`、`pendingQuestion` 清空；**清空整个 `live`**（管线串行、同一时刻至多一个 Turn；`LiveTool.turnId` 可为空，按 turnId 筛选会留下无持久落点的孤儿，破坏 V8）；`reason!=="done"` 时追加 `turn_end` notice 条目（`recovered:true` 时文案区分"本次失败/中断"与"上次进程退出"） |

顺序约束：视图**不要求**事件全序——`resolved` 可在 `requested` 前（规则拒绝直接产生 `resolved`）、`completed` 可在 `started` 前、`requested` 可在 `input.delta` 前（Provider 不流式参数时）。所有关联都通过 `callId`/`messageId`/`requestId` 键查找。

后台命令（ADR-0083）：`BackgroundShellTask` 为 `{ taskId, callId, name, command, logPath, outputChars, status, startedAt, endedAt?, exitCode?, signal? }`。`tool.completed.output.background === true` 结合启动输入建立运行中任务；`message.user.backgroundShell` 更新状态与结束时间；撤回结果的 `shell.result_discarded`、停止的 `shell.task_stopped` 同样更新最终状态，但不追加对话条目。停止状态为 killed，恢复不补 interrupted；用户停止说明在下一回合追加一次为普通 note，留在模型历史并按现有规则投影、修剪和压缩，不进入对话视图。`UserEntry.backgroundShell` 保留结果元数据。条目不会因时间经过从视图删除；客户端按结束五分钟后过滤。关闭与重启之间尚未送达的结束结果按 interrupted 暂停条目恢复。

## 4. 临时事件归约

`shell.task_updated` 用任务 id 更新 `backgroundShells`，不追加对话条目。启动和结束各发送一次，运行中日志增长按同一任务最多每 500ms 一次发送。`outputChars` 是已写日志的字符数，只通过临时事件、`shell.tasks` 和 `shell.output` 获得；持久重放初始化为 0，不参与重放等价。客户端订阅后用 `shell.tasks` 校准，再以字符数增长驱动偏移读取（见 [rpc.md](rpc.md#321-shelladr-0083)）。状态与结果元数据仍由持久事件重建。

临时事件只写瞬态字段（`status`/`retry`/`live`/`notices`/`mcpServers`/`liveOutput`），**不创建 `entries` 条目**——这是重放等价（§6）成立的前提：

断流重发时 `provider.retry.discarded` 使被丢弃尝试的 live 条目立即撤回（[ADR-0055](../decisions/ADR-0055-retry-after-partial-stream.md)）。漏掉该临时事件时，同 messageId 的下一次增量可能暂时接到旧文字后；持久化 `message.assistant` 到达仍会移除该 live assistant，并以完整 `content` 创建持久条目，不会把混合增量写进历史。未落盘的孤儿工具增量在 Turn 收尾清空。

| 事件 | 归约 |
|---|---|
| `runtime.status` | `status = payload.status`；`status !== "retrying"` 时清 `retry` |
| `provider.retry` | `retry = payload`；`status = "retrying"`；带 `discarded` 时从 `live.assistants` 移除同 messageId 条目，从 `live.tools` 移除 callIds 指定条目；不带时保留 live |
| `runtime.warning` | 追加 `SessionNotice`（level=warning） |
| `runtime.error` | 追加 `SessionNotice`（level=error）；`code === "session_failed"` 时 `status = "failed"` |
| `message.assistant.delta` | 按 `messageId` 查找/新建 `live.assistants` 项；`kind` 分流追加 `text`/`reasoning` |
| `tool.input.delta` | 按 `callId` 查找/新建 `live.tools` 项；`inputText += payload.delta`；填 `name`/`turnId` |
| `tool.progress` | `callId` 的 entries 条目存在时，`stdout`/`stderr` 原样拼接到 `liveOutput`，允许半行；`info` 作为独立一行拼接并在视图中补换行；无条目则忽略——`progress` 不建占位，避免无支撑的幽灵工具行 |
| `question.requested` | `pendingQuestion = { requestId, callId, questions, external? }`（ADR-0032；不建 entries/live 条目；日志重放不重建，对存活 Runtime 的新订阅若存在待回答提问会补发 `eseq: 0` 快照） |
| `subagent.permissions` | `pendingSubagentPermissions = [...payload.pending]`（[ADR-0091](../decisions/ADR-0091-subagent-permission-forward.md)；整份替换当前活动转发池快照，不建 entries/live 条目，持久重放恒为 `[]`） |

| `mcp.server` | `state === "stopped"`（服务器被移除、停用或会话关闭）时删除 `mcpServers[name]`；否则 `mcpServers[name] = { state, toolCount?, error? }`，整体覆盖，同名以最新事件为准（恢复 `ready` 不残留旧 `error`） |

```ts
interface McpServerViewState {
  state: "standby" | "starting" | "ready" | "auth_required" | "failed" | "crashed";
  toolCount?: number;
  error?: string;
}
```

`mcpServers` 与 `notices` 同类：本次打开的运行态，不进持久日志，重放得到空对象。失败与崩溃另经 `runtime.warning` 进入 `notices`，供 TUI/CLI 输出；客户端按 `mcpServers` 展示当前状态（桌面端状态栏，见 [desktop.md](../apps/desktop.md) 5.4）。

Phase 6 的基础进度仍只经 `tool.progress`（`stream:"info"`）进入 `liveOutput`（[subagent.md](../architecture/subagent.md) 第 12 节）；子会话自身的持久事件（含 `permission.requested` / `permission.resolved`）只写入子日志，不进父会话日志，V1 重放等价不受影响。交互父会话下正在等待的子代理权限请求由临时事件 `subagent.permissions` 整体刷新 `pendingSubagentPermissions`（[ADR-0091](../decisions/ADR-0091-subagent-permission-forward.md)），父会话持久化重放时该字段始终为 `[]`，重启后旧未决不再展示实时等待。

合奏（内部标识 `ensemble`，[ADR-0089](../decisions/ADR-0089-ensemble.md)）：`SessionView.ensemble` 由指挥（Maestro，`@maestro`）日志中的 `ensemble.created` / `member_added` / `posted` / `member_model_changed` / `member_removed` / `ended` 持久事件建立成员清单（含每名成员的 `model`、`lastPostNumber`、最近活动 `activity`）与留言板帖子列表；持久重放时未移除成员的状态均为 `"waiting"`、`pendingPermissions` 为空。`ensemble.overview_updated` 事件（[ADR-0131](../decisions/ADR-0131-ensemble-overview-board.md) §1）以按 ID 增量维护 `ensemble.overview`：目标、检查点（按时间先后排列，末位为当前检查点）、有序工作线（`id`、`title`、`owner`、可选来源帖号、可选进展短句）与任务（`id`、`line`、`title`、`owner`、四态 `todo/work/wait/done`、可选来源帖号）及单调递增的 `revision`；删除工作线级联删除其任务，从未写入概览的旧合奏 `overview` 缺省。视图顶层记录两个事件坐标：`createdSeq`（建群事件自身的 `seq`）与其后紧凑排列的 `endedSeq?`（`ensemble.ended` 事件自身的 `seq`）——活动期间 `endedSeq` 为 `undefined`；同一会话再次 `ensemble.created` 时整个视图重建，`createdSeq` 换新值，`endedSeq` 回到 `undefined`。运行中成员的实时状态（`working` / `waiting` / `paused`、当前工具行摘要、暂停错误及等待用户确认的权限请求）经临时事件 `ensemble.member_updated` 更新，并汇总出 `awaitingPermissionMembers`（成员在等确认时客户端据此提示并跳转到成员会话）。分叉（`session.created.forkedFrom`）不继承分叉点及之前的合奏；对话回退到 `ensemble.created` 之前时 Runtime 追加 `ensemble.ended(reason: "rewound")`，折叠时记录该事件的 `endedSeq`。成员实时运行态字段（如 `paused` 与 `toolActivity`）与 `mcpServers`、`backgroundShells[].outputChars` 同属运行期瞬态投影。

指挥与成员的 `activity` 是结构化的 `EnsembleActivity`，协议层不产出给人看的句子，由客户端按 `kind` 组成文字：`{ kind: "tool", tool, detail? }`（正在执行的工具及主要参数）、`{ kind: "permission", target? }`（等待用户确认，`target` 为首个确认对象或原因）、`{ kind: "paused", code, message }`（上一轮以错误结束）、`{ kind: "post", number, line }`（最近帖子首行）、`{ kind: "charter", line }`（尚未发帖时取任务书「负责」段首行）、`{ kind: "removed", reason? }`。成员的 `toolActivity` 为 `{ tool, detail? }`。

组曲（Suite，[ADR-0097](../decisions/ADR-0097-suites.md)）：`SessionView.suite` 仅在组曲指挥会话（`session.created.suite.role === "coordinator"` 且非分叉）出现，由持久事件 `suite.thread_started`、`suite.thread_reported`、`suite.thread_resolved`、`suite.thread_reopened`、`suite.thread_model_changed` 与 `tool.completed(name: "apply_subagent_changes", status: "ok")`（清除对应线程 `hasUnmergedWorktree`）归约出线程清单、最近汇报首行（`lastReportLine`）与未并回标记；每条线程按 `computeSuiteThreadGroup` 归入五个总览分组之一：`needs_attention`（待确认权限/提问或 `paused`）、`running`（`working`）、`unmerged`（独立工作树有未并回提交）、`resolved`（已标记完成）、`idle`（其余）。临时事件 `suite.thread_updated` 更新线程实时 `status`（`working`/`idle`/`paused`）、`toolActivity`、`pauseError`、`pendingPermissions`、`hasPendingQuestion` 与 `hasUnmergedWorktree`，并重算 `group` 与 `needsAttentionThreads`。持久重放时未结束线程的状态归为 `idle`（上一轮为 `paused` 且 `pauseError` 来自最近 `suite.thread_reported` 时保持 `paused`）、`toolActivity` 为 `undefined`、`pendingPermissions` 为 `[]`、`hasPendingQuestion` 为 `false`。指挥对话回退不撤销 `suite.*` 事件也不回收线程。

## 5. 权限请求生命周期

```
ask 判定
  → permission.requested       pendingPermission 设置；live 工具晋升为 awaiting 条目
  → permission.resolved        pendingPermission 清除，permission notice，resolution 回填
  → （allow）tool.started      条目 running（permission.source=user）
  → （deny） tool.completed    条目终态 denied
规则拒绝（无 requested）
  → permission.resolved(action=deny, source=rule) → tool.completed(denied)
规则/授权允许（无 requested/resolved）
  → tool.started(permission.source=rule|grant)   → tool.completed
中断发生在 ask 等待期间
  → permission.resolved(action=deny, source=cancelled) → tool.completed(cancelled)
    → turn.completed(reason=aborted)
进程在 ask 等待期间被杀
  → 日志止于 permission.requested；恢复修复只补写
    tool.completed(interrupted) + turn.completed(reason=error,
    error.code=process_exited, recovered=true)——不补 resolved。
    pendingPermission 由 turn.completed 的防御规则清除。
```

视图不变量：`pendingPermission` 仅在"有未决 requested 且 Turn 未闭合"时非空；同一时刻至多一个待决请求（执行管线串行）。

提问（ADR-0032）的生命周期对应更简单：`question.requested` 是临时事件，设置 `pendingQuestion`；它没有独立的 resolved 事件——回答、逐题拒绝、中断、超时都经等待中的 `ask_user` 调用以 `tool.completed` 落定（外部表单经 `external.question` 落定），`pendingQuestion` 随之清除；`turn.completed` / `external.turn_completed` 的防御规则兜底。日志重放仍不重建 `pendingQuestion`（进程在等待期间被杀时日志止于 `tool.started`，恢复补写 `tool.completed(interrupted)` + `turn.completed(recovered)`，重放路径上 `pendingQuestion` 从未出现，天然一致）；但对存活 Runtime 的新订阅（含取消订阅后重订与从 `afterSeq` 续订），若提问仍在等待，会补发 `eseq: 0` 的 `question.requested` 快照（置于回放持久事件之后应用，外部表单保留 `external: true`），已结算请求不再补发。客户端对 `ask_user` 条目的标题与回答只读取持久事件 `tool.started.input`、`tool.completed.output`（取消/超时/非交互读取其状态与错误码），不插入提交前的临时摘要，恢复后显示相同。

### 工具行的显示规则

[ADR-0139](../decisions/ADR-0139-quiet-tool-errors.md) 的 `isHiddenToolResult(status, code)` 由协议入口导出，供桌面、手机、TUI 和 CLI 共用。`status: "error"` 且错误码在 `QUIET_TOOL_ERROR_CODES`（`file_not_found`、`not_read`、`stale_file`、`invalid_input`、`no_match`、`unknown_tool`、`not_unique`、`is_directory`、`invalid_argument`、`binary_file`）中，或者 `status: "denied"` 且错误码为 `other_worktree` 时，隐藏结算后的工具行。运行中、等待确认、成功及其他结算照常显示。Code Mode 的嵌套调用与子代理的会话沿用此规则。

工具条目仍保存在 `SessionView.entries`，模型上下文和用量统计照常处理。对话内查找仅索引用户与助手正文，工具调用汇总只计算可见行。隐藏行不占位置，也没有条数提示、占位或开关。`permission.resolved.code: "other_worktree"` 会回填工具的 `resolution`，省略权限通知行。CLI 省略命中的结算行及这条权限通知，保留已写出的启动行与实时输出。

## 6. 重放与实时一致性

**收敛点**：`currentTurn === undefined && pendingPermission === undefined && pendingQuestion === undefined && live` 为空。

> **不变量 V1（重放等价）**：对任意合法事件序列 E（持久事件 + 任意交织的临时事件），在收敛点上，`reduce(E)` 与 `reduce(E.durable)` 在除 `revision`、`notices`、`mcpServers`、`backgroundShells[].outputChars`、`pendingSubagentPermissions` 外的全部字段相等。

支撑 V1 的三条构造规则：

1. `entries` 条目只能由持久事件创建/更新（§3）——`permission.reviewed`/`requested`/`resolved`/`tool.started`/`completed` 都是持久事件，两条路径产生**相同顺序相同内容**的条目；
2. 临时事件只写瞬态区（§4），且每个瞬态字段都有归零/晋升规则：`live` 条目在持久落点到达时转入 entries（流式字段丢弃），`liveOutput` 在 `completed` 时清空，`retry` 离开 `retrying` 时清空，`status` 在 `turn.completed` 归 `idle`，`pendingSubagentPermissions` 随 `subagent.permissions` 整份替换并在取消/结算/关闭时清空；
3. `revision`、`notices`、`mcpServers`、`backgroundShells[].outputChars`、`pendingSubagentPermissions` 被显式排除（日志字符数与实时转发队列只在运行时取得，重放分别为 `0` 与 `[]`）：`revision` 随临时事件计数，两路径必然不同；`notices`、`mcpServers` 与 `pendingSubagentPermissions` 只由临时事件产生，重放缺失是设计行为（CLI 的对应输出同样不进日志，重启也不应恢复已断开的实时等待）。

重放等价允许客户端用**同一 reducer** 处理两条路径：

- 实时：`session.subscribe(ev => reduceSessionView(view, ev))`
- 恢复：`session.durableEvents().forEach(ev => reduceSessionView(view, ev))` 后继续 `subscribe`

恢复模式下，修复补写的事件（`tool.completed(interrupted)`、`turn.completed(recovered)`）按 §3 正常归约，无需特殊分支。TUI 全屏模式把持久 `entries`、实时流式文本与 `live` 排进对话视口的可见窗口；`--inline` 模式把已结束块追加到 `<Static>` 回滚区、未结束块留在活动区。写入窗口/回滚区是客户端渲染行为，不改变 `SessionView` 的持久事件规则。

## 7. 不变量清单

| # | 不变量 | 验证方式 |
|---|---|---|
| V1 | 收敛点重放等价（§6；排除 `revision`、`notices`、`mcpServers`、`backgroundShells[].outputChars`、`pendingSubagentPermissions`） | 场景矩阵 × {live 序列, 仅持久序列} 深比较 |
| V2 | 每个 `toolCalls[].callId` 恰有一条 `tool` 条目；`tool.completed` 落定且只落定一次 | 场景断言 |
| V3 | `pendingPermission` 至多一个，且其 `requestId` 未被 `resolved`；`pendingQuestion` 至多一个，且其 `callId` 无对应 `tool.completed` | 场景断言 |
| V4 | `entries` 顺序 = 首个支撑持久事件的 `seq` 升序；条目 `seq` 单调不降 | 场景断言 |
| V5 | 视图 JSON 可序列化：`JSON.parse(JSON.stringify(view))` 与原件深比较相等（`live` 用数组不用 Map） | 全场景 |
| V6 | 确定性：同一事件序列归约两次结果相等 | 全场景 |
| V7 | 未知事件类型被忽略，`revision` 仍递增 | 单测 |
| V8 | 收敛点上 `status==="idle"`、`retry===undefined`、`pendingQuestion===undefined`、`live` 为空、`liveOutput` 全空 | 场景断言 |

## 8. API

`@nocturne/core/protocol` 导出：

```ts
function createSessionView(): SessionView;
function reduceSessionView(view: SessionView, event: RuntimeEvent): void;
function replaySessionView(events: readonly DurableEvent[]): SessionView; // ≡ fold
function replayPersistedSessionView(view: SessionView): SessionView;
function sessionUsageSoFar(view: SessionView): Usage;
function userEntryText(entry: UserEntry): string;   // 用户正文，去掉首部引用块与末尾快照块（见第 2 节）
function allPendingPermissions(
  view: Pick<SessionView, "pendingPermission" | "pendingSubagentPermissions">,
): AggregatedPendingPermission[];
```

`allPendingPermissions(view)` 将父会话自身的 `pendingPermission`（归并键 `(pendingPermission.seq ?? 0, 0)`）与活动转发池的 `pendingSubagentPermissions`（归并键 `(p.afterSeq, p.order)`，`order >= 1`）按升序混排输出，供所有客户端统一按到达顺序展示父对话确认卡或终端交互队列（[ADR-0091](../decisions/ADR-0091-subagent-permission-forward.md)）。

`sessionUsageSoFar` 给状态栏的累计用量：`view.usage` 加上进行中 Turn 已写入的 assistant 消息用量，每步结束即更新，不等 `turn.completed`；无进行中 Turn 时就是 `view.usage`。TUI 与桌面端的缓存命中率都用它。

`RuntimeEvent = DurableEvent | EphemeralEvent`（`subscribe` 的回调类型即此）。

`replayPersistedSessionView(view)` 用该视图已归约的持久事件构建新视图。客户端可借此丢弃实时覆盖层和运行时快照，同时保留后续回退归约所需的事件记录。

`sessionViewDurableEvents(view)` 提供同一份持久事件的只读列表，包含回退标记，供客户端直接使用基于事件的投影。

### 测试覆盖（packages/core/test/view.test.ts）

场景矩阵（每个场景跑 live 序列与 durable-only 序列两条路径，断言 V1）：

1. 纯文本一轮（含 text/reasoning delta）；
2. 工具调用一轮：input.delta → requested → resolved(allow) → started → progress → completed(ok)；
3. 规则拒绝：resolved(rule,deny) → completed(denied)（无 requested/started）；
4. ask 拒绝 `d`：requested → resolved(user,deny,feedback) → completed(denied)；
5. ask 拒绝并停止 `x`：requested → resolved(user,deny) → completed(denied) → turn.completed(aborted)；
6. 实时中断：Turn 中 interrupt → completed(cancelled) → turn.completed(aborted)；
7. 崩溃恢复：日志止于 requested → 修复补写 completed(interrupted) + turn.completed(error, process_exited, recovered)；
8. 多轮 + compacted + config_changed；
9. provider.retry → runtime.status(retrying) → 成功完成；
10. **V1 顺序专项**：按 stream.ts / executor.ts 的真实发出顺序构造 live 序列（input.delta 早于 message.assistant 落盘、resolved 早于 started、规则拒绝无 requested），断言与 durable-only 重放在收敛点相等。

另加：乱序注入（completed 先于 started 的人工序列）、未知事件、V5–V8 通用断言。

## 9. 暂不设计

- 条目内细粒度 diff/文件变更投影：客户端从 `result.output`/`input` 自取（edit/write 的结构化 output 已含 diff）；
- 视图增量 diff 协议（op-based patch）：客户端用 `revision` 全量重渲染，Ink/React 自行 diff；
- 跨会话聚合视图、搜索索引；
- 虚拟滚动窗口化（条目量过大时的裁剪策略——TUI 静态回放天然规避）。

## 回退

`session.rewound` 含对话时，归约器使用与 Core 折叠同源的 `effectiveEvents` 重建条目、清单、笔记、页面列表（`pages`）、附件描述和工具簿记，移除目标用户消息及后续事件（其 turn.started 同时移除）。当前配置、标题、累计用量与 Turn 计数保留。通知是可重放的 `NoticeEntry(subtype="rewound")`，显示目标首行、成功还原数、失败数；分叉追加的回退（`fork: true`）只截断，不生成通知；仅还原文件时保留已有条目并追加通知。`checkpoint.file` 不创建条目。在线与重放遵循相同规则，见 [ADR-0041](../decisions/ADR-0041-checkpoints-rewind-fork.md)。

`SessionView.pages` 的每项形状为 `SessionPage`（`{ page, title, display, origin?, versions }`，其中 `title` 为最新一版标题，`display` 为有效版本第一版的显示方式，`origin` 为页面来源 `{ sessionId, page }`，用于跨会话项目页面库合并同源副本，`versions` 每项为 `{ version, file, title, seq }`，定义于 `packages/core/src/protocol/pages.ts`）。`origin` 在派生时计算：本会话新建页面的来源为自身；分叉复制的页面沿用源会话对应页面来源；经 `render_html` 跨会话接着改（`inline.from`）生成的页面沿用被指页面来源（[ADR-0114](../decisions/ADR-0114-project-page-library.md) §3）。`inline` 不含 `page` 字段的旧会话附件各自投影为单版本、`display: "inline"` 的页面，页面 id 为 `legacy-<file>`，不与新建页面 `page-<n>` 冲突（[ADR-0109](../decisions/ADR-0109-page-versions.md)）。

`SessionView.artifacts`（[ADR-0125](../decisions/ADR-0125-open-artifact-replaces-cadenza.md)）由成功 `tool.completed.artifact` 按有效事件派生，按作品编号合并单复数前缀的引用并忽略片段，见[事件协议](events.md)。每项为 `SessionArtifact`（`{ url, id, title, type, summary?, mobileChoices?, seq, updatedAt }`，仅保存稳定 `open-artifact://artifact/<id>` 标识，不含本机回环地址；删除事件 `removed: true` 会将其移出，对话回退时同步重建）。`UserEntry.openArtifactWake` 保留所有者评论或请求唤醒的来源快照供界面展示来源作品与锚点位置，正文可含换行，客户端要保留，取值规则见[事件协议](events.md)。

回退目标只取非插话的 `message.user`（`steer !== true`）：回退到一条插话会把 Turn 截成半截（[ADR-0070](../decisions/ADR-0070-steer-and-queue-input.md) §7）。`rewindTargets()` 不列插话，`rewind` / `forkSession` 指向插话一律返回 `invalid_command`。

## 待发输入（预览状态）

待发输入（插话与排队，[ADR-0070](../decisions/ADR-0070-steer-and-queue-input.md)）**不属于** `SessionView`：它在被消费前不是对话事实，消费后以 `message.user` 进入视图（安全点消费的插话带 `steer: true`，空闲时或 `done` 后接续的新 Turn 不带）。它只在临时事件 `input.pending` 里以完整快照出现，客户端各自保存一份（桌面/手机/TUI 都是整份覆盖）。编辑只改用户正文的文本，非文本块及附件、`@` 引用、技能与委派快照保留；要换附件或引用须撤回后重发。

后台子代理的结果在送达前也以待发条目出现，`mode: "subagent"`（[ADR-0073](../decisions/ADR-0073-background-subagents.md) §3）：可撤回（等于丢弃结果），`updateInput` 一律 `invalid_command`，不能在插话/排队间切换；客户端显示「子代理结果 · 等待送达」，不显示正文。重启补报的 `interrupted` 条目同样以暂停条目出现。

`input.pending` 不回放，因此附加到已有会话的客户端在 `session.subscribe` 之后另调一次 `session.pendingInputs()` 取当前快照：两者同形（`{ items, paused }`），快照由服务端在收到请求时按当前列表生成，晚于此前发出的任何 `input.pending`，所以"订阅后取快照 + 之后按事件整份覆盖"不会把旧状态盖回去。进行中的权限请求与 `currentTurn` 不需要这种方法——它们分别由持久事件 `permission.requested`、`turn.started` 回放得出。
