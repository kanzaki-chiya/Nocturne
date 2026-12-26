# 事件协议（Event Protocol）

> 状态：已接受 v0.2 ｜ 设计依据：[sessions.md](../architecture/sessions.md)、[ADR-0003](../decisions/ADR-0003-session-event-log.md) ｜ 代码位置：`packages/core/src/protocol/`

本文是事件类型与字段的唯一主文档。修改任何事件，先改本文。

### 外部 agent 会话事件

- 外部 `message.user.workMode.body` 和末尾文本块保存实际斜杠命令，`name` 沿用执行方式标识。技能快照格式不变。[只还原文件](../architecture/sessions.md#回退)后的说明只随 ACP 请求发送。

- `session.created`、`session.config_changed` 可带 `agent: { recipe, externalSessionId? }`。其中 `recipe` 在空会话上设定，外部进程返回会话 ID 后追加 `externalSessionId`。
- 这两个事件的 `reasoningEffort` 允许保存外部 ACP 配置项提供的 `auto` 与 `default`。普通模型档位的校验规则沿用 ADR-0018。
- 新建或恢复连接后，首个 `session/prompt` 发送前的 `agent_message_chunk` 不产生 `external.update`。声明 `syncPresetFromMode` 的配方收到已映射的模式变化时，另写一次 `session.config_changed.permissionPreset`，相同值和未知值不写。
- `external.update` 的 payload 为 `{ recipe, update, attachments? }`。`attachments` 是已保存到本会话附件目录的外部工具图片引用（`ImageAttachment[]`），在工具成功结算时记录。`update` 保留 ACP `session/update` 的其余字段，图片内容块中的 `data` 不写入日志。旧日志可以没有 `attachments`。初始化阶段可以没有 `turnId`。新事件类型由旧读端以 `session_log_newer` 拒绝，`formatVersion` 沿用原值。
- `session_info_update` 的非空标题去除首尾空白后参与生成标题投影。与上次记录的有效外部标题相同的更新不追加日志。`available_commands_update` 的完整命令数组与上次记录的有效数组内容相同也不追加日志，比较保留数组顺序。重开会话后沿用日志中最后的有效值进行比较。其他更新照常记录，仍可读取含重复更新的旧日志。
- `external.turn_completed` 的 payload 为 `{ recipe, stopReason, usage?, rawUsage?, error?, recovered? }`，记录 `session/prompt` 的结束原因、归一化与原始用量，或连接失败及恢复结算。用户输入、轮次起点继续使用 `message.user` 和 `turn.started`。
- agy 原生工具调用由 `external.update` 记录。Nocturne 的会话级 MCP 工具仍通过正常执行器写入 `tool.started`、`tool.completed`，`tool.started.externalToolCallId` 记录可匹配的 ACP 工具 ID。
- 外部确认的 `permission.requested` 可带 `externalOptions` 和 `externalTool`，其中 `externalTool.paths` 来自该请求的 `toolCall.locations[].path`。`permission.resolved` 可带 `externalOptionId` 和 `externalOptionName`。

`external.question` 记录外部表单结算，字段为 `{ requestId, toolCallId?, message, questions, action, answers? }`。`action` 为 `accept`、`decline` 或 `cancel`，`answers` 按题排序，元素为 `{ declined: true }` 或 `{ selected, text? }`。等待复用瞬时 `question.requested`，外部表单带 `external: true`。题目可声明 `allowText: false` 和 `allowAttachments: false`。

## 1. 核心结论

| 问题 | 结论 |
|---|---|
| Event 是不是事实来源？ | 持久化事件是会话的唯一事实来源；临时事件不是 |
| 是否持久化？ | 按类型区分：持久化事件写入会话日志；临时事件只发布 |
| 是否 append-only？ | 是。任何更正都以新事件表达 |
| 序号？ | 持久化事件独占会话内连续递增的 `seq`（1, 2, 3, …，无空洞）。临时事件不占用 `seq`，使用本次运行的 `runId` 与运行内序号 `eseq` |
| 需要 event id 吗？ | 不需要。持久化事件由 `(sessionId, seq)` 唯一标识；临时事件由 `(sessionId, runId, eseq)` 唯一标识 |
| 需要 parent id 吗？ | 不需要。关联用有类型的字段（`turnId`、`messageId`、`callId`、`requestId`） |
| 需要 correlation id 吗？ | `turnId` 关联一次 Turn 内的所有事件；父子会话关联由 `session.created.parent` 的类型化字段记录（Phase 6）；跨进程 `traceId` 推迟到 RPC 阶段评估（[subagent.md](../architecture/subagent.md) 第 13 节、[ADR-0013](../decisions/ADR-0013-subagent.md)） |
| Tool Call 如何关联？ | Runtime 为每个工具调用分配会话内唯一的 `callId`，贯穿所有生命周期事件；Provider 给出的原始 ID 保存在 `providerCallId` 中，仅用于回传 Provider |
| Message 与 Event 的关系？ | 消息就是事件：`message.user`、`message.assistant` 本身就是会话中的消息记录，工具结果就是 `tool.completed`。没有另一张消息表 |
| Session state 如何得到？ | 由持久化事件折叠重建；MVP 不做快照 |
| CLI/TUI 消费什么？ | CLI（行式输出）直接消费事件；TUI 等需要整体视图的客户端使用 `protocol` 提供的纯函数 reducer 派生视图（[view.md](view.md)，Phase 4）；远程客户端先按 `seq` 回放持久化事件，再接收实时事件（`session.subscribe`，见 [rpc.md](rpc.md)） |

## 2. 事件信封

```ts
/** 持久化事件：写入日志 */
interface DurableEvent<T extends DurableType = DurableType> {
  type: T
  sessionId: string
  seq: number          // 会话内从 1 开始连续递增；日志中出现空洞或倒序即视为损坏
  time: string         // ISO 8601
  turnId?: string      // 属于某个 Turn 的事件必须携带
  payload: DurablePayload<T>
}

/** 临时事件：只发布，不写日志 */
interface EphemeralEvent<T extends EphemeralType = EphemeralType> {
  type: T
  sessionId: string
  runId: string        // 本次打开会话时生成（每次恢复都不同）
  eseq: number         // 运行内从 1 开始递增
  afterSeq: number     // 发出时最后一个持久化事件的 seq，用于与持久化事件对齐顺序
  time: string
  turnId?: string
  payload: EphemeralPayload<T>
}

type RuntimeEvent = DurableEvent | EphemeralEvent
```

为什么拆开序号：若临时事件也占用永久序号，进程在发出临时事件 101～130 后崩溃，仅凭日志（最后是 100）无法得知 101～130 已被使用，恢复后再次分配会破坏唯一性。让持久化序号只由日志决定，恢复后从"最后一个有效 `seq` + 1"继续即可，不需要额外的高水位记录。

字段取舍：

| 字段 | MVP | 说明 |
|---|---|---|
| `type`、`sessionId`、`time`、`payload` | 必须 | |
| `seq`（持久化）/ `runId` + `eseq` + `afterSeq`（临时） | 必须 | 见上 |
| `turnId` | 必须（Turn 内事件） | 会话级事件（如 `session.created`）没有 |
| `messageId`、`callId`、`requestId` | 放在 payload | 只对相关事件有意义 |
| 日志格式版本 | 在 `session.created.formatVersion` | 整个日志共用 |
| `eventId`、`parentId` | 不需要 | 见第 1 节 |
| `traceId`、`spanId` | RPC 阶段再评估 | 兼容变更；Phase 6 决定推迟，理由见 [subagent.md](../architecture/subagent.md) 第 13 节 |

## 3. 事件类型

[助理](../architecture/assistant.md)沿用当前 formatVersion。仅助理段在 `session.created` 加 `assistant?: { assistantId, part }`，在 `message.user`、PreparedInput 和待发快照的输入项加 `origin?: "user" | "schedule"`（旧日志缺省 user，新输入按[来源规则](../architecture/assistant.md#3-轮次记忆与工具)判定）。新建助理的开场在 `message.user` 标记 `opening: true`，来源为 `schedule`，不附任务信息，见[视图](view.md)。仅计划触发的输入还带 `schedule: { taskId, kind, scheduledAt, trigger }`，其中 kind 见[任务类别](../architecture/schedule.md)，scheduledAt 是 ISO 8601 计划时刻，trigger 为 schedule、catchup 或 manual。来自或追溯到[聊天软件](../architecture/assistant.md#5-聊天软件)的输入带 `channel?: { platform, connection, input?, sentAt?, quoteMissing? }`：平台标识、本机连接标识、本机来信标识、平台给出的发送时间、引用了消息但取不到原文。继承得来的只有前两项。不含平台账号，不参与权限判定。插话保持 steer 标记。助理 `message.user.localTimeContext?` 保存本地日期、星期、时间和时区，补跑另含原计划本地时刻。`session.dispatched` 在助理段带启动轮 `turnId`，用于回报追溯。

### 3.1 持久化事件

#### 导入会话（[ADR-0148](../decisions/ADR-0148-session-import.md)）

`session.created.imported?: { source: "claude-code" | "codex", sourceId: string, importedAt: string }` 记录来源、原会话 ID 与导入时刻（ISO 8601）。首行 `model` 是本机续聊模型。来源轮次使用 `imported-` 前缀的 `turnId`，其中 `message.assistant.model.provider` 是来源名，`model` 是 Claude Code 消息模型或 Codex 线程模型，缺失记 `unknown`。不修改 `ModelRef` 契约。来源时间写在事件信封上，`session.titled.source` 为 `user`。

`tool.started` 和 `tool.completed` 的 payload 均可带 `imported?: true`。原始参数在 `input`，输出在 `output`，文本形式在 `modelContent`。历史调用没有可执行的 `message.assistant.toolCalls`，不产生授权、检查点或本机任务。新增字段均可选，日志版本不变。转换与去重见[会话导入](../architecture/sessions.md#会话导入)。

ADR-0136 的顶层会话派发字段见下表。权限主体类别增加 `session`，并可携带 `elevated`、`ownDispatch` 和 `replyClass: "deny" | "allow" | "persistent"` 事实供权限层判定。

最终回报的 `status` 表示目标终态，与待发输入是否暂停分开：正常结束为 idle，执行错误为 error，中断及进程退出为 paused。目标日志恢复生成的 `recovered: true`、`error.code: "process_exited"` 结束事件在回报中映射为 `turnOutcome: "aborted"`。恢复补报始终排入暂停待发输入，不自动唤醒；只有回报实际写成 `message.user` 后才结清持久派发。未消费的派发因目标队列暂停而结清后，用户仍可恢复其输入，但不再为同一派发重复回报。

这些扩展保持 `formatVersion = 1`，新读端继续读取旧 agent 日志。旧读端可忽略 `message.user` 的两个新字段并显示普通正文；基线 Runtime 遇到 `session.dispatched` 返回 `session_log_newer`，遇到首行 `client.kind = "session"` 返回 `session_log_corrupt`。若非法来源事件是日志唯一一行，旧 `store.load` 会先将其视为损坏尾部，备份并截断，再因缺少合法首行报错；若后面还有完整事件，则直接报错且不截断。因此降级到旧 Runtime 不保证恢复新派发日志。

Code Mode（[ADR-0137](../decisions/ADR-0137-code-mode.md)）：`execute` 代码里发起的嵌套调用照常写 `permission.requested` / `tool.started` / `tool.completed`，带可选 `parentCallId`（所属 `execute` 的 `callId`），`callId` 形如 `<execute callId>-n<k>`。带 `parentCallId` 的调用不是模型发起的，不进入模型可见历史；各消费者的处理见 ADR-0137 §6。新增会话级持久事件 `session.code_mode`，记录 Turn 装配工具时所用的模式。保持 `formatVersion = 1`；旧 Runtime 遇到 `session.code_mode` 返回 `session_log_newer`，因此不会把嵌套调用当成模型调用组出错误请求；旧只读客户端忽略未知事件，嵌套调用显示为普通工具行。

`session.config_changed.branch?: { current: string; previous?: string }`（[ADR-0079](../decisions/ADR-0079-branch-switch.md)）记录 Turn 前读取的分支基准；首次只带 current，不生成 note，变化时带 previous 并折叠为一条持久 note。基准和 note 只从有效事件重建，L1/L2 投影规则见 [context.md](../architecture/context.md#31-分支变化说明adr-0079)。不提升 formatVersion，旧日志不变，旧版本忽略此可选字段。

`session.config_changed.worktree?: { current: string; previous: string; branch?: string }`（[ADR-0081](../decisions/ADR-0081-session-worktree-switch.md)）记录执行目录；同事件的 `branch` 更新分支基线。创建时的项目目录不变。目录与说明按有效事件折叠为一条持久 note，不提升日志版本。

`session.config_changed.mcp` 的可用性与 note 只从回退后的有效事件折叠；`autoRetry` 表示无需用户操作，Runtime 后续仍会自行重连，具体条件见 [ADR-0071](../decisions/ADR-0071-mcp-availability-notes.md) 第 2 节。

| 类型 | turnId | payload |
|---|---|---|
| `assistant.approval_snapshot` | — | `pending` 为 `{ requestId, callId, targets }` 数组，仅供启动时恢复，空数组表示已清空 |
| `assistant.notified` | 可选 | `{ title, body }`，请求通知的时间用事件 `time` |
| `assistant.chat_delivery` | — | `{ turnId, requestId?, platform, connection, status }`，这一轮的回复（无 `requestId`）或确认卡片（带 `requestId`）发到聊天软件的结果。`status` 为 `sent`、`failed`、`unknown`（不确定，不重发）或 `waiting`（断网未发出，恢复后补发）。同一轮、同一连接与同一请求（或回复）以最后一条为准 |
| `assistant.approval_expired` | — | `{ requestId, callId, targets: string[] }`，记录未获批准的操作，不发起请求 |
| `assistant.memory_consolidated` | — | `{ through: { sessionId, seq }, saved: string[], deleted: string[], rejected: number, usage?, model: string }`（[ADR-0156](../decisions/ADR-0156-assistant-memory.md) 第 2 节）：助理空闲整理记忆每批完成后写入（无条目可存时也写），`saved`/`deleted` 只记名称，`model` 为 `provider/model`。按全部日志读取，回退不撤销；不进模型上下文、会话视图、搜索、标题、未读、通知与推送，用量按 `session.titled` 同口径计入跨会话统计。不提升 `formatVersion`，旧读端按 `session_log_newer` 拒绝 |
| `session.created` | — | `formatVersion`、`nocturneVersion`、`cwd`、`workspaceRoot`、`model: ModelRef`、`permissionPreset`、`reasoningEffort?`（思考档位，ADR-0018；缺省按 `off` 处理）、`parent?`（`{ sessionId, callId }`，仅子会话存在；Phase 6，[subagent.md](../architecture/subagent.md) 第 5 节）、`schedule?`（`{ taskId, scheduledAt, trigger }`，仅定时任务发起的会话存在；可选字段，旧版本忽略，ADR-0064，见 [schedule.md](../architecture/schedule.md)）、`client?`（`{ kind: "agent", name, deviceId, id? } \| { kind: "session", sessionId }`：agent 来源由 RPC 服务端在 `origin: "agent"` 连接创建会话时填入，session 来源由 Runtime 在顶层会话派发创建时填入，不取自工具入参；旧 agent 形状保持不变，降级恢复限制见本节上文；见 [ADR-0074](../decisions/ADR-0074-mcp-server-for-outside-agents.md) §5）、`suite?`（`{ id, role: "coordinator" | "thread", threadId? }`，仅组曲指挥与组曲线程存在；可选字段，旧版本忽略，不提升 `formatVersion`，见 [ADR-0097](../decisions/ADR-0097-suites.md)） |
| `session.dispatched` | — | `dispatchId`、`targetSessionId`、`action: "start" \| "send"`（ADR-0136：顶层会话派发关联） |
| `session.watched` | — | `dispatchId: string`、`targetSessionId: string`，助理登记一次盯会话，沿用派发回报关联 |
| `session.unwatched` | — | 同一对 ID，取消登记或结束与派发重叠的登记。旧 Runtime 读取两种新事件时拒绝打开并报 `session_log_newer` |
| `session.config_changed` | — | 配置或环境状态变化的字段（不只表示用户配置）：`mcp?: Array<{ server: string; available: boolean; reason?: string; autoRetry?: boolean }>`（ADR-0071，折叠为一条 note，每台一句；reason 截到 200 字符），`model?`、`permissionPreset?`、`reasoningEffort?`（思考档位切换，ADR-0018）、`shell?: { kind, path }`（shell 切换，ADR-0022：折叠时在该事件位置留 `note` 历史条目给模型，见 [context.md](../architecture/context.md) 第 3 节）、`goal?: { objective, status: "active" \| "met" \| "blocked" \| "limit" \| "stopped", maxMinutes?, maxRounds?, reason? } | null`（目标模式，[ADR-0076](../decisions/ADR-0076-work-modes.md) §2、§4：新目标写完整对象但不写旧 maxMinutes/maxRounds；取消写 null，旧字段与 limit 可读；不生成 note 与提示；回退到设定目标的那条消息或更早时，Runtime 在 `session.rewound` 之后写 `status: "stopped", reason: "rewound"`）、`plan?: { restorePreset: string } \| null`（计划模式，ADR-0076 §2、§5：进入时与 `permissionPreset: "read-only"` 一起记下原预设，`null` 为退出；同样不生成 note；回退到进入计划的那条消息或更早时，Runtime 在 `session.rewound` 之后写原预设与 `plan: null`） |
| `session.code_mode` | — | `enabled: boolean`（ADR-0137：适用会话在 Turn 开始、本 Turn 模式与上次记录不同（首次开启也算）时写在 `turn.started` 之前；按全部事件折叠，回退不撤销） |
| `page.model_called` | — | `page: string`、`model: string`（provider/model）、`usage?: Usage`、`durationMs: number`、`outcome: "ok" \| "error" \| "aborted"`。计入会话用量，回退保留。|
| `page.comment_resolved` | — | `{ page: string, comment: string }`。手动解决面板评论。回退保留该事实。若目标评论随回退移除，解决事件不再影响视图。见 [ADR-0115](../decisions/ADR-0115-page-comment-threads.md)。 |
| `session.titled` | — | `title: string`、`source?: "generated" \| "user"`（旧事件缺省 `generated`；用户空标题清除覆盖）、`model?: string`（生成时的 provider/model；用户改名不填）、`usage?`（标题角色用量） |
| `turn.started` | ✓ | `turnIndex` |
| `message.user` | ✓ | `dispatch?: { fromSessionId: string; dispatchId: string }`（ADR-0136：目标实际消费的派发消息）、`sessionReport?: { dispatchId: string; targetSessionId: string; kind: "final" \| "permission" \| "question"; status: "idle" \| "running" \| "waiting_for_permission" \| "waiting_for_answer" \| "paused" \| "error"; turnOutcome?: "done" \| "truncated" \| "refused" \| "aborted" \| "max_steps" \| "error" }`（ADR-0136：发起方收到的回报，`turnOutcome` 沿用 `turn.completed.reason`）、`messageId`、`content: ContentBlock[]`、`attachments?: ImageAttachment[]`、`fileRefs?: FileRef[]`（用户引用的快照元数据，见第 4 节）、`skill?: { name: string; body: string }`（渲染正文快照，末尾 content 同时含 skill 文本块）、`delegate?: { agent: string; task: string }`（外部委派任务原文快照，末尾 content 同时含明确的 task 工具指令；与 skill 互斥）、`workMode?: { name: string; body: string; source?: "runtime" }`（执行方式说明块快照，[ADR-0076](../decisions/ADR-0076-work-modes.md) §1：普通会话末尾 content 同时含 `<work-mode name="…">` 文本块，外部会话见[外部事件](#外部-agent-会话事件)；与 skill、delegate 互斥；`source` 缺省为用户提交，`"runtime"` 为 Runtime 写入的目标核对、继续目标与批准计划消息，客户端不对它提供重发，未知值同样视为非用户提交；兼容扩展，旧版本按普通用户消息处理，不提升 `formatVersion`）、`steer?: true`（运行中插话，[ADR-0070](../decisions/ADR-0070-steer-and-queue-input.md)：属于**当前** Turn 的补充消息，不是新 Turn 的开始；兼容扩展，旧版本按普通用户消息处理，不提升 `formatVersion`）、`subagent?: { childSessionId, callId, status: "ok" \| "error" \| "timeout" \| "cancelled" \| "interrupted", code?, profile?, durationMs?, changes?: { branch, base, head, snapshot, worktree, files: { path, status: "added" | "modified" | "deleted", additions?, deletions? }[] } }`（后台子代理结果，[ADR-0073](../decisions/ADR-0073-background-subagents.md) §3：`callId` 是启动它的 `task` 调用；`content` 是 `<subagent-result …>` 包裹的正文；`profile`、`durationMs` 供界面显示，补报的 `interrupted` 没有耗时；`changes` 为工作树结果，路径相对仓库根目录，二进制文件没有行数，详见 ADR-0075 §5；运行中送达时同时带 `steer: true`；兼容扩展，不提升 `formatVersion`）、`ensemble?: { postNumber: number; from: string; fromKind: "maestro" \| "member" \| "user" \| "runtime" }`（Ensemble 帖子投递标记，[ADR-0089](../decisions/ADR-0089-ensemble.md) §7）、`ensembleQuietReminder?: true`（Ensemble Runtime 安静提醒标记，ADR-0089 §9 修订：只送指挥模型，不上留言板、不在对话视图显示；兼容扩展，不提升 `formatVersion`）、`suiteReport?: { threadId: string; turnId: string; status: "idle" \| "paused" }`（组曲线程自动汇报投递标记，[ADR-0097](../decisions/ADR-0097-suites.md) §3.4；正文以 `<thread-report …>` 包裹；兼容扩展，不提升 `formatVersion`）、`pageComments?: { page: string; version: number; title: string; comments: ({ id?: string; path: string; text: string; x: number; y: number; note: string } \| { id?: string; replyTo: string; note: string })[] }`（面板页面评论快照，[ADR-0113](../decisions/ADR-0113-page-comments.md)、[ADR-0115](../decisions/ADR-0115-page-comment-threads.md)：`content` 末尾同时含 Core 生成的英文 `<page-comments>` 文本块；无可见文字元素且模型支持图片输入时，随评论传入的局部截图走普通图片附件落盘进 `attachments`；兼容扩展，旧版本按普通用户消息读取，不提升 `formatVersion`）、`openArtifactWake?: { artifactUrl: string; artifactId: string; title: string; reason: string; fromKind: string; fromName?: string; summary: string; threads?: { id: string; where?: string; text: string }[]; dedupeKey?: string }`（Open Artifact 所有者评论/请求唤醒快照，[ADR-0125](../decisions/ADR-0125-open-artifact-replaces-cadenza.md)：仅所有者来源可写入用户轮次，其他来源保留为通知；`dedupeKey` 基于稳定投递身份哈希，用于跨 Runtime 重建防重复投递；`summary` 是气泡正文，可含换行：请求带用户原文时用原文，`page` 作品经 `sendToAgentSession()` 发来的用完整文字，其余用上游的一行摘要，多条请求和同时到达的评论以空行分隔（[ADR-0151](../decisions/ADR-0151-choose-options.md) 第 6 节），旧日志不改写；兼容扩展，不提升 `formatVersion`）、`quotes?: { text: string; seq?: number }[]`（对话文字引用快照，[ADR-0116](../decisions/ADR-0116-quote-reply.md)：`seq` 为来源消息的持久事件序号；`content` 在用户正文前含 Core 生成的引用文本块，每段逐行加 `> ` 前缀、段间空一行、块末空一行；兼容扩展，旧版本忽略未知字段，不提升 `formatVersion`）。`externalRolePrompt?: true` 表示日志首块是外部角色说明，其后为可选引用块和用户正文。发给 agent 的顺序见[外部指挥与协调者](../architecture/subagent.md#外部指挥与协调者)。 |
| `message.assistant` | ✓ | `messageId`、`model: ModelRef`、`content: ContentBlock[]`、`toolCalls: ToolCallRef[]`、`usage?: Usage`、`timing?: AssistantTiming`（请求计时，见第 4 节；旧日志无此字段）、`finishReason: FinishReason \| "aborted"`、`protocol?: "openai-compatible" \| "anthropic" \| "openai-responses"`（产生该消息时的生效协议，ADR-0026 §6、ADR-0031 §1；旧日志无此字段，缺省时 `providerData` 回传只比较服务商） |
| `tool.started` | ✓ | `callId`、`name`、`input`（规范化后）、`target?: { name, input }`（经 `ToolTraits.dispatch` 代理调用时记录解析后的目标工具与目标输入，[ADR-0067](../decisions/ADR-0067-mcp-tool-search.md)）、`pinResult?: boolean`（工具结果不参与 L1 修剪）、`parentCallId?: string`（ADR-0137：Code Mode 嵌套调用所属 `execute` 的 `callId`；缺省为模型发起的调用）、`subjects: PermissionSubject[]`（解析后）、`permission: { action, source, rule?, grant?: { scope: "session" \| "project", createdAt, match?: "pattern", pattern?: string } }`（`rule` 为命中规则的人读说明，见 [permissions.md](../architecture/permissions.md) 5.3） |
| `permission.requested` | ✓ | `requestId`、`callId`、`parentCallId?`、`name?`（ADR-0137：仅 Code Mode 嵌套调用带这两项，`name` 为工具名，供客户端在 `tool.started` 之前给等待确认的行命名、归到所属 `execute` 下）、`subjects`（MCP 可带 [builtinAccess、builtinAction](../architecture/permissions.md#内置工具的读写声明)）、`reason`、`options`（权限层给出的选项子集：`PermissionOption` 枚举保持不变，通常五项，高风险命令、编码命令或工作区外 edit 只有 `allow_once`、`deny`、`deny_stop`）、`ruleSuggestion?: { pattern: string }`（满足单一非组合普通 shell 命令等六个条件时附带，兼容扩展、旧客户端忽略、不提升 `formatVersion`，见 [ADR-0106](../decisions/ADR-0106-command-rule-from-confirm.md) 与 [permissions.md](../architecture/permissions.md) 第 7 节；交互父会话下内置 `task` 子会话仅写入子日志，不写入父会话日志，见 [ADR-0091](../decisions/ADR-0091-subagent-permission-forward.md)） |
| `permission.resolved` | ✓ | `requestId?`、`callId`、`action: "allow" \| "deny"`、`source: "user" \| "rule" \| "grant" \| "non_interactive" \| "cancelled" \| "hook" \| "reviewer"`、`code?: "other_worktree"`、`rule?`、`grant?: { scope: "session" \| "project", createdAt, match?: "pattern", pattern?: string }`、`remember?: "session" \| "project" \| "always" \| "pattern"`、`feedback?`（同上：子会话权限结算只写入子会话自身日志，父日志不落外来 `callId`） |
| `permission.reviewed` | ✓ | `callId`、`requestId?`、`backend`、`model?: ModelRef`、`verdict: "allow" \| "block" \| "unsure"`、`reason`、`durationMs`、`cached`、`usage?: Usage`（审查来源用量；缓存不重复收费） |
| `tool.completed` | ✓ | `callId`、`name`、`status`、`modelContent`、`output?`、`error?`、`truncated?`、`spillPath?`（超预算输出的落盘文件绝对路径，见 [tools.md](../architecture/tools.md) 第 4 节）、`attachments?: ImageAttachment[]`（v0.5 新增：工具结果图片的附件引用，字节已落盘，见 [tools.md](../architecture/tools.md) 第 4 节）、`files?: FileAttachment[]`（工具结果文件附件引用，[ADR-0072](../decisions/ADR-0072-file-attachments.md)、[ADR-0088](../decisions/ADR-0088-inline-html.md)）、`ui?: { pluginId: string, serverId: string, resourceUri: string, surface?: string }`（插件工具声明 `_meta.ui.resourceUri` 时附带的页面定位信息，兼容扩展，不提升 `formatVersion`，见 [ADR-0101](../decisions/ADR-0101-mcp-apps-host.md)）、`artifact?: { url: string, id: string, title: string, type: string, summary?: string, open?: boolean, removed?: boolean, mobileChoices?: true }`（Open Artifact 作品元数据，`mobileChoices` 仅标记可在[手机上选择与核对](rpc.md#手机选择与核对)的作品。集成层将上游 `open-artifacts://artifact/<id>` 转换为单数前缀，作品卡仅持久化稳定 `open-artifact://artifact/<id>` 标识，不含本机回环地址，兼容扩展，不提升 `formatVersion`，见 [ADR-0125](../decisions/ADR-0125-open-artifact-replaces-cadenza.md)）、`usage?: Usage`（工具执行期间产生的辅助模型用量，兼容扩展、不提升 `formatVersion`，计入会话用量与跨会话用量统计，不计入 `turn.completed.usage`、主对话缓存命中率或速度，见 [ADR-0119](../decisions/ADR-0119-goal-check.md) §7）、`usageModel?: ModelRef`（产生 `usage` 的辅助模型，供跨会话统计按模型拆分用量与费用，省略时回落会话当前模型）、`sensitiveForModel?: true`（目标核对仅取该工具名与状态）、`durationMs?`、`parentCallId?`（ADR-0137：同 `tool.started.parentCallId`；嵌套调用的结算先于所属 `execute`） |
| `instructions.loaded` | ✓ | `files: { source, content, truncated? }[]`、`skipped?: string[]`（[ADR-0118](../decisions/ADR-0118-subdir-instructions.md)：成功工具结算后附加的子目录指令快照，`source` 和 `skipped` 使用工作区相对路径，`skipped` 记录超出会话预算的文件） |
| `context.compacted` | ✓ 或 — | `kind: "prune" \| "summary"`、`throughSeq`、`summary?`、`usage?: Usage`、`model?: ModelRef`（摘要请求成功时记录用量与模型；prune 不写，旧日志兼容；规则见 [context.md](../architecture/context.md) 第 6 节） |
| `hook.context` | ✓ 或 — | `point: "SessionStart" \| "SubagentStart" \| "UserPromptSubmit"`、`source?`、`entries: { hook: string; text: string; truncated?: number }[]`（[ADR-0096](../decisions/ADR-0096-hook-context-and-plugins.md)：Hook 注入模型上下文的唯一持久事件；`UserPromptSubmit` 携带 `turnId`，其余为会话级快照事件，不提升 `formatVersion`） |
| `turn.completed` | ✓ | `reason`、`steps`、`usage`、`error?`、`recovered?` |
| `attachment.described` | ✓ | `attachmentRef: { seq, index }`（`message.user` 或 `tool.completed` 的 seq、从 0 开始的附件序号）、`model: string`（provider/model）、`text`、`usage?` |
| `ensemble.created` | — | `title: string`（建立 Ensemble 留言板，[ADR-0089](../decisions/ADR-0089-ensemble.md) §7） |
| `ensemble.member_added` | — | `name`、`childSessionId`、`charter: { owns, handsOff, doneWhen }`、`model: ModelRef`、`reasoningEffort?`、`profile?`、`preset: "general" \| "explore"`、`isolated: boolean`、`worktree?: { path, branch, base }` |
| `ensemble.posted` | — | `number`（从 1 起连续递增）、`from`、`fromKind: "maestro" \| "member" \| "user" \| "runtime"`、`text`、`mentions: string[]`、`recipients: string[]`、`charterOf?: string` |
| `ensemble.member_model_changed` | — | `name`、`model: ModelRef`、`reasoningEffort?`、`profile?` |
| `ensemble.member_removed` | — | `name`、`reason?` |
| `ensemble.overview_updated` | — | `revision`（从 1 起递增）、`fingerprint`（规范化输入的 SHA-256，幂等重试识别）、规范化增量：`goal?`（`null` 清除）、`checkpoints?`、`lines?: { id, title?, owner?, post?, progress? \| null, before? }[]`、`tasks?: { id, line, title?, status?, owner?, post? }[]`、`removeLines?: string[]`、`removeTasks?: string[]`（[ADR-0131](../decisions/ADR-0131-ensemble-overview-board.md) §1：单事件原子提交，控制器与视图归约共用同一增量应用函数） |
| `ensemble.ended` | — | `reason: "maestro" \| "user" \| "rewound"`、`summary?`、`unmerged?: { name, childSessionId, branch, base, head, worktree, files }[]` |
| `suite.thread_started` | — | `threadId`、`childSessionId`、`title`、`task`、`workspace`、`model: ModelRef`、`reasoningEffort?`、`profile?`、`preset: "general" \| "explore"`、`isolated: boolean`、`worktree?: { path, branch, base }`（[ADR-0097](../decisions/ADR-0097-suites.md) §3.5） |
| `suite.thread_reported` | — | `threadId`、`childSessionId`、`turnId`、`status: "idle" \| "paused"`、`report`、`summaryLine?`、`error?: { code, message }`、`hasUnmergedWorktree?` |
| `suite.thread_resolved` | — | `threadId`、`source: "coordinator" \| "user"` |
| `suite.thread_reopened` | — | `threadId`、`source: "coordinator" \| "user"` |
| `suite.thread_model_changed` | — | `threadId`、`model: ModelRef`、`reasoningEffort?`、`profile?` |

`attachment.described` 与 `session.titled` 是 ADR-0040 的兼容扩展，不提升 `formatVersion`。成功描述供投影与界面复用；描述失败时写空 `text`，记录已尝试，恢复后也不重试，界面不显示空描述。标题后台写入，与 Turn 共用会话写入队列，保持连续 seq、先落盘后发布；生命周期见 [sessions.md](../architecture/sessions.md)。角色用量只保存在各自事件，不加入 `turn.completed.usage`、主对话缓存命中率或速度。

[ADR-0069](../decisions/ADR-0069-session-rename-title-sidecar.md) 为已知 `session.titled` 增加可选 `source` 并使 `model` 可选，不新增事件类型、不提升 `formatVersion`。用户清除标题仍写事件；旧事件缺省生成来源。标题事件不属于 Turn，回退不撤销。

`todo_write` 不新增事件类型或 `formatVersion`：成功且已持久化的 `tool.completed` 在 `output.items` 中携带规范化后的完整清单。折叠规则与边界见 [sessions.md](../architecture/sessions.md) 和 [tool-api.md](tool-api.md)；其他状态和无效输出均不改变当前清单。

`note_write` 同样复用 `tool.completed`，不新增事件类型或 `formatVersion`：成功且已持久化的 `tool.completed` 在 `output.notes` 中携带更新后的完整 `{ n, text }[]`。折叠规则与边界见 [sessions.md](../architecture/sessions.md) 和 [tool-api.md](tool-api.md)；其他状态和无效输出均不改变当前笔记。

`message.user.delegate` 是 ADR-0049 第 2 步的兼容可选字段，不提升 `formatVersion`。`agent` 为配置中的规范名称，`task` 保留用户任务原文。Core 只生成指令，不直接启动外部 agent 或授予权限。历史、在线视图和回放保留该字段与原消息内容，恢复时不重新查配置或改写旧委派。

`tool.completed.status`：`ok`、`error`、`denied`、`cancelled`、`interrupted`（仅恢复修复产生）。

`turn.completed.reason`：

| reason | 含义 |
|---|---|
| `done` | 模型以 `stop` 结束且没有工具调用 |
| `truncated` | 模型输出达到长度上限（`length`） |
| `refused` | 内容被 Provider 过滤（`content_filter`） |
| `aborted` | 用户中断，或在权限确认中选择"拒绝并停止" |
| `max_steps` | 达到单 Turn 步数上限：只在显式配置主会话 `turn.maxSteps` 或子代理显式上限时出现；主对话默认不限步数 |
| `error` | 不可恢复的错误：Provider 错误重试耗尽、意外的结束原因、压缩失败、Runtime 内部错误；`TurnStart` Hook 拦截时为 `error.code = "hook_blocked"`（hooks.md 第 1 节）。恢复修复补写的 Turn 也使用 `error`，`error.code = "process_exited"`，`recovered: true`。重复调用保护触发时为 `error.code = "loop_detected"`，`error.message` 说明重复的工具与次数（ADR-0063，见 [agent-loop.md](../architecture/agent-loop.md) 第 3.9 节） |

授权命中的可选 `grant` 元数据由 `RuleHit.grant` 原样传入上述两个事件；`scope` 为 `session` / `project`，`createdAt` 为授权记录时间；命中项目级 shell 模式 Grant 时额外附带 `match: "pattern"` 与 `pattern`（模式原文，精确 Grant 不填这两个字段，兼容扩展、不提升 `formatVersion`，见 [ADR-0106](../decisions/ADR-0106-command-rule-from-confirm.md)）。旧日志没有该字段时仍可按 `source: "grant"` 显示「已授权」，不解析 `rule` 文案推断范围（[ADR-0068](../decisions/ADR-0068-grants-management.md)）。

ADR-0082：`app` 主体表示软件身份，可带仅供显示与解析的 `app: { pid?, windowId?, name?, title?, icon?, identity?, packageFamilyName? }` 以及 `appUnresolved?: boolean`；未解析标记使权限层保守询问，图标等元数据不参与授权匹配。可选的 `packageFamilyName` 在持久化与恢复时保留，客户端据此隐藏包族名灰字。确认选项与回复校验由权限层完成，见 [permissions.md](../architecture/permissions.md) 5.6。

`site` 主体的 `target` 为主机名，带非默认端口；可选 `browser?: "chrome" | "edge"` 仅供工具行显示所属浏览器（不参与规则或授权，旧日志缺省时显示「浏览器」），详见[网站授权](../architecture/permissions.md#网站授权adr-0155)。

`PermissionReply.remember` 和 `permission.resolved.remember` 的 `"always"` 表示写入用户层精确软件或网站规则，`grant` 不因该值增加新 scope；写入失败降级为 `"session"` 并发 `runtime.warning(code: "app_permission_save_failed")`。`"pattern"`（[ADR-0106](../decisions/ADR-0106-command-rule-from-confirm.md)）配合 `PermissionReply.pattern` 表示写入项目级 `shell` 模式 Grant（仅请求带 `ruleSuggestion` 且经 `validateShellRulePattern` 校验通过时接受）；写盘失败降级为当前命令的会话精确 Grant、结算 `remember: "session"` 并发 `runtime.warning(code: "grant_persist_failed")`。

`permission.resolved` 在以下情况发出：经过用户确认的请求（有 `requestId`）；被规则直接拒绝的调用；由会话或项目授权放行原本需要确认的调用（`source: "grant"`）；Hook 直接结算的调用（`source: "hook"`——`PreToolUse` 的 deny/allow 与 `PermissionRequest` 的 allow/deny，`rule` 字段记 Hook 条目的人读描述，见 [hooks.md](../architecture/hooks.md)）。规则直接允许的调用不单独发事件，其决定记录在 `tool.started.permission` 中。审查 allow/block 也结算为 `permission.resolved(source: "reviewer")`，执行时 `tool.started.permission` 沿用该来源。

`permission.resolved.code` 为可选的 `"other_worktree"`，只在 `SIBLING_WORKTREE_EDIT_DENY` 是该调用唯一的拒绝类别时随 `action: "deny"` 和 `source: "rule"` 发出。匹配的 `tool.completed` 使用同一错误码。`formatVersion` 保持不变，旧读端忽略该字段。显示规则见 [view.md](view.md#工具行的显示规则)。

ADR-0083：`message.user.backgroundShell?: { taskId, callId, status: "exited" | "timeout" | "killed" | "interrupted", exitCode?, signal? }` 标记后台命令结果。正文以 `<shell-result id="…" status="…" exit="…">` 包裹尚未被输出工具读取的尾部，经通用待发输入进入历史；不是一次新的工具完成事件。`input.pending` 增加 Runtime 专用的 `mode: "shell"`，可撤回不可编辑。

ADR-0083 修订（2026-11-08）：撤回后台结果时写入会话级持久事件 `shell.result_discarded`，payload 与 `message.user.backgroundShell` 相同。该事件表示用户已丢弃结果，不投影对话消息；恢复不再补送 interrupted，视图据此保留最终状态。不提升 formatVersion；旧 Runtime 遇到此未知持久事件将拒绝恢复（session_log_newer），旧只读客户端忽略。待发输入本身仍不持久化。

ADR-0083 停止修订（2026-11-08）：新增会话级持久事件 `shell.task_stopped`（无 turnId），payload 为 `{ taskId, callId, status: "killed", source: "user" | "model", exitCode?, signal? }`，时间为结束时间。停止不再产生待发输入；恢复不补 interrupted。用户停止在其后第一个 `turn.started` 折叠为普通 note，复用现有上下文投影，不创建对话条目；追加后留在历史，按现有规则投影、修剪和压缩，不因回合结束而删除。恢复按持久事件顺序保证每个任务只追加一次，不新增第二条。模型停止直接返回工具结果。不提升 formatVersion；旧 Runtime 拒绝恢复含此未知持久事件的日志，旧只读客户端忽略。旧 `message.user.backgroundShell.status: "killed"` 仍可读，但新停止不再写它。`message.user.backgroundShell.name?` 与 `input.pending.items[].shellName?` 传递任务名（无名取启动命令首行），待发显示「后台任务 · <任务名> · 等待送达」。

ADR-0089：Ensemble 留言板在指挥（Maestro，`@maestro`）会话日志中记录会话级持久事件（`ensemble.created`、`ensemble.member_added`、`ensemble.posted`、`ensemble.member_model_changed`、`ensemble.member_removed`、`ensemble.ended`，ADR-0131 增加 `ensemble.overview_updated`），不提升 `formatVersion`（旧 Runtime 拒绝恢复含未知持久事件的指挥日志，只读端忽略）。送达给成员或指挥的帖子在目标会话日志中写为普通 `message.user`，附可选字段 `ensemble?: { postNumber: number; from: string; fromKind: "maestro" | "member" | "user" | "runtime" }`，正文以 `<ensemble-post n="…" from="…">…</ensemble-post>` 包裹；旧版本读取成员日志时按非严格 schema 忽略未知字段 `ensemble`，作为普通用户消息读取。Runtime 安静提醒写为指挥日志中的 `message.user`，附可选字段 `ensembleQuietReminder?: true`（不写 `ensemble.posted`、不带 `ensemble` 字段、不提升 `formatVersion`，旧版本按普通用户消息读取），`SessionView` 不投影到对话条目，模型上下文照常保留。

ADR-0096：新增持久事件 `hook.context` 记录 Hook 向模型注入的上下文（`SessionStart` / `SubagentStart` 快照与 `UserPromptSubmit` 上下文），`hook` 字段采用 `hook <点位> <command>` 格式，单条上限 10,000 字符、单事件合计上限 30,000 字符。不提升 `formatVersion`；旧版 Runtime 拒绝恢复包含该未知持久事件的日志（`session_log_newer`），旧只读客户端与 `SessionView` 忽略。

ADR-0097：组曲（Suite）指挥会话日志记录五个会话级持久事件（`suite.thread_started`、`suite.thread_reported`、`suite.thread_resolved`、`suite.thread_reopened`、`suite.thread_model_changed`），不提升 `formatVersion`（旧 Runtime 拒绝恢复含未知持久事件的指挥日志，旧只读客户端忽略）。线程每轮结束自动投递给指挥的 `<thread-report>` 写为普通 `message.user`，附可选字段 `suiteReport?: { threadId, turnId, status }`；指挥回退不撤销线程也不撤销组曲事件。

### 3.2 临时事件

`page.permission_requested` 的载荷为 `{ requestId, page, title, model }`，无 `turnId`。确认结果由等待中的模型调用返回，调用结束写 `page.model_called`。见 [ADR-0111](../decisions/ADR-0111-page-storage-and-model.md)。

ADR-0083：`shell.task_updated` 携带 `{ task: BackgroundShellTask }`，任务字段见 [view.md](view.md)。启动和结束时发送；运行中日志写入增长后按同一任务最多每 500ms 一次发送，`task.outputChars` 为已写日志的字符数，结束时发送最终状态并清除未触发的节流定时器。它不写日志、不占用持久 seq；订阅后以 `shell.tasks` 对齐当前内存快照。

| 类型 | turnId | payload |
|---|---|---|
| `message.assistant.delta` | ✓ | `messageId`、`kind: "text" \| "reasoning"`、`delta` |
| `tool.input.delta` | ✓ | `callId`、`name`、`delta`（参数 JSON 片段，仅供显示） |
| `tool.progress` | ✓ | `callId`、`stream: "stdout" \| "stderr" \| "info"`、`chunk` |
| `runtime.status` | ✓ 或 — | `status: "idle" \| "thinking" \| "running_tool" \| "waiting_permission" \| "waiting_user" \| "retrying" \| "compacting" \| "describing_images" \| "failed"` |
| `question.requested` | ✓ | `requestId`、`callId`、`questions: QuestionItem[]`（可带 `externalMarkdown` 标识[外部表单](../architecture/mcp.md#google-内置插件)）、`external?: true`（ADR-0032；等待 `respondQuestion`，回复校验失败返回 `invalid_reply` 且请求保持等待；订阅时若有待回答提问补发 `eseq: 0` 快照；不写日志，重放恒为空） |
| `provider.retry` | ✓ | `attempt`（第几次重试，从 1 起）、`maxAttempts`（含首次请求的总尝试次数，重试总数为它减 1）、`delayMs`、`error: { kind, message }`、`discarded?: { messageId: string; callIds: string[] }`（仅 Provider 错误已有输出并丢弃时；callIds 为该次已发布 tool.input.delta 的调用 ID，ADR-0055） |
| `runtime.warning` | ✓ 或 — | `code`、`message`（Phase 5 增补的 `code`：`project_config_untrusted`（含被忽略的 `mcp`/`hooks` 段）、`mcp_server_failed`、`mcp_server_crashed`、`mcp_tool_conflict`、`mcp_env_missing`、`hook_failed`、`debug_sink_failed`、`grant_persist_failed` 等；v0.2 增补 `model_capabilities_defaulted`、`provider_setup_invalid`，见 [provider-setup.md](../architecture/provider-setup.md)；ADR-0022 增补 `shell_env_invalid`（非法 `NOCTURNE_SHELL` 回退自动）、`shell_overridden`（settings 层的 shell 选择被 env/config 覆盖）；ADR-0025 增补 `provider_thinking_levels_ignored`（旧向导配置的服务商级 `thinking.levels` 已忽略，需逐模型设置）；`config_apply_failed`（配置已保存，但未能应用到该会话，见 [mcp.md](../architecture/mcp.md) 第 4 节）；ADR-0064 增补 `schedule_locked`（另一个 Nocturne 正在调度，本进程不启动调度循环）、`schedule_start_failed`、`schedule_config`（`schedules.json` 里被忽略的条目）、`schedule_check_failed`、`schedule_history_failed`，见 [schedule.md](../architecture/schedule.md)；ADR-0075 增补 `worktree_include_skipped`（项目不可信且存在 `.worktreeinclude` 时忽略）、`worktree_symlink_skipped`（创建工作树副本时跳过未跟踪的符号链接）、`worktree_cleanup_failed`（工作树或分支清理失败），见 [ADR-0075](../decisions/ADR-0075-worktree-isolation.md)） |
| `runtime.error` | ✓ 或 — | `code`、`message`（例如日志写入失败导致会话进入 `failed` 状态） |
| `mcp.server` | — | `name`、`state: "standby" \| "starting" \| "ready" \| "auth_required" \| "failed" \| "crashed" \| "stopped"`、`toolCount?`、`error?`（Phase 5，MCP 服务器生命周期状态转移，`standby` 为命中工具缓存尚未启动进程的插件服务器，见 [mcp.md](../architecture/mcp.md) 第 7、11 节；归约进 `SessionView.mcpServers`，见 [view.md](view.md) §4） |
| `input.pending` | — | `items: PendingInputItem[]`（每条 `{ id, mode: "steer" \| "queue" \| "subagent" \| "shell" \| "ensemble" \| "suite" \| "session" \| "compact", text, attachments, createdAt, paused, workMode? }`，`workMode` 为执行方式名，见 ADR-0076；`mode: "compact"` 是 [ADR-0123 修订](../decisions/ADR-0123-desktop-manual-compaction-feedback.md)加入的排队压缩条目：不是输入、`text` 固定为 `/compact`、只能取消不能编辑）、`paused`（ADR-0070；待发输入的**完整快照**，每次变化整份下发，会话语义见 [agent-loop.md](../architecture/agent-loop.md) §2.1）。临时状态、不写日志，不回放：新附加的客户端在订阅后另调 `session.pendingInputs`（`rpc.md` 第 3.6 节）对齐 |
| `ensemble.member_updated` | — | `name`、`status: "working" \| "waiting" \| "paused"`、`toolActivity?: { tool, detail? }`、`pauseError?: { code, message }`、`pendingPermissions?: { requestId, callId, reason, subjects, options }[]`（[ADR-0089](../decisions/ADR-0089-ensemble.md) §5、§8：指挥会话上的临时运行态同步，订阅指挥时立即推送活动快照） |
| `suite.thread_updated` | — | `threadId`、`status: "working" \| "idle" \| "paused"`、`toolActivity?: { tool, detail? }`、`pauseError?: { code, message }`、`pendingPermissions?: { requestId, callId, reason, subjects, options }[]`、`hasPendingQuestion?: boolean`、`hasUnmergedWorktree?: boolean`（[ADR-0097](../decisions/ADR-0097-suites.md) §3.5：组曲指挥会话上的临时运行态同步，订阅指挥时立即推送线程快照） |
| `subagent.permissions` | — | `pending: SubagentPendingPermission[]`（[ADR-0091](../decisions/ADR-0091-subagent-permission-forward.md)：父会话转发池的完整当前快照，每项同步透传子请求的可选 `ruleSuggestion?: { pattern: string }`，见 [ADR-0106](../decisions/ADR-0106-command-rule-from-confirm.md)；每次增删或结算清理整份推送，订阅父会话若存在待决请求时补发 `eseq: 0` 快照；不写日志，重放恒为空） |

临时事件的信息要么包含在随后的持久化事件中（增量 → 完整消息），要么是可丢弃的状态提示。客户端丢失临时事件不影响正确性。

Runtime 的 Turn 收尾在释放提交锁、检查待发队列之后才发布 `runtime.status(idle)`；`turn.completed` 本身不保证会话级收尾已结束（见 [agent-loop.md §2.1](../architecture/agent-loop.md#21-排队的接续)）。

定时任务不新增任何 `RuntimeEvent`（ADR-0064）：任务列表、启停与运行状态的变化走 RPC 的服务端通知 `schedule.changed`（[rpc.md](rpc.md) 3.8），它不属于会话事件流、不写日志；一次运行产生的是普通会话，来源只记在 `session.created.schedule`，被无人值守拒绝的操作照常是 `permission.resolved(source: "non_interactive")`。

Phase 5 新增事件的取舍：`mcp.server` 与 Hook 执行记录都选**临时事件/诊断**而非持久化——MCP 服务器进程是本次打开的运行态，恢复时重新拉起；Hook 的效果已体现在 `permission.resolved`、`tool.completed`、`turn.completed` 里。若写进持久日志，包含这些事件的会话将无法被旧版本 Runtime 恢复（第 8 节），没有对应收益。

## 4. 公共数据类型

```ts
type ModelRef = { provider: string; model: string }

type ContentBlock =
  | { type: "text"; text: string; provider?: string; providerData?: unknown }
  | { type: "reasoning"; text: string; provider?: string; providerData?: unknown }

type ToolCallRef = {
  callId: string            // Runtime 分配，会话内唯一，字符集 [A-Za-z0-9_-]
  providerCallId?: string   // Provider 返回的原始 ID，只保证在一次响应内唯一
  providerData?: unknown    // 适配器专有数据；仅同服务商、同协议回传（ADR-0061）
  name: string
  input?: unknown           // 参数解析失败时为空
  rawInput?: string         // 参数解析失败时的原文
}

type Usage = {
  inputTokens: number       // 本次请求模型看到的全部输入 token，包含缓存读取与缓存写入
  outputTokens: number
  cacheReadTokens?: number  // inputTokens 的子集：命中缓存读取的部分
  cacheWriteTokens?: number // inputTokens 的子集：本次写入缓存的部分
  reasoningTokens?: number
}

/** message.assistant 的请求计时（ADR-0053 修订 2026-10-11）；毫秒，单调时钟 */
type AssistantTiming = {
  ttftMs?: number           // 起点到首个内容事件；整条消息没有内容事件时省略
  durationMs: number        // 起点到消息收束（finish 或 aborted）
}

/** 解析后的权限主体，见 permissions.md */
type PermissionSubject = {
  kind: "read" | "edit" | "shell" | "network" | "mcp" | "subagent" | "schedule" | "app"
  target: string            // 工具给出的目标（规范化路径、命令、网络主机）
  detail?: string           // 仅供显示的补充说明，不参与规则、Grant 或 Hook 判定
  resolved?: string         // 路径类：解析符号链接 / junction 后的真实路径
  where?: "workspace" | "outside"
  shell?: string            // shell 主体：执行该命令的 shell 种类（ADR-0022；旧日志缺省按 POSIX 方言保守求值）
}

/** v0.5 新增（ADR-0023）：图片附件引用。字节不进事件——附件文件
    落盘在 <sessionsDir>/attachments/<sessionId>/ 下，事件里只存引用 */
type ImageMimeType = "image/png" | "image/jpeg" | "image/gif" | "image/webp"

/** ADR-0033：用户消息附带的 @ 引用，缺省时沿用旧消息显示。 */
type FileRef = {
  path: string
  kind: "file" | "directory" | "image"
  lines?: number            // 文本实际附带的行数
  totalLines?: number       // 文件总行数，换行规则同 read
  chars: number             // 附带原文的字符数（不含行号/标签）；图片为 0
  truncated: boolean
}

type FileAttachment = {
  type: "file"
  file: string
  bytes: number
  sha256: string
  label: string
  mimeType?: string
  text?: { lines: number }
  source: "paste" | "upload" | "answer"
  inline?: { title: string } // 仅在 tool.completed.files 上有效（ADR-0088）；用户提交入口与解码器在 message.user.files 上丢弃该字段，兼容扩展不升 formatVersion
}

type ImageRegion = {
  x: number
  y: number
  width: number
  height: number
}

type ProcessedImage = {
  file: string              // 相对 <attachmentsDir>/<sessionId>/ 的文件名，如 "img-3-1.jpg"
  mimeType: ImageMimeType
  bytes: number
  sha256: string
  width: number
  height: number
  region: ImageRegion       // 对应原图上的像素区域
}

type ImageAttachment = {
  type: "image"
  file: string              // 相对 <attachmentsDir>/<sessionId>/ 的文件名，如 "img-3.png"
  mimeType: ImageMimeType
  bytes: number             // 原始字节数
  sha256: string            // 小写 hex，load 时校验
  width?: number
  height?: number
  label?: string            // 人读名（如原始文件名）
  source: "paste" | "read" | "mcp"   // 附件来源
  processed?: ProcessedImage[]       // 可选（ADR-0090）：自动缩小或长图切段结果；旧日志缺省，不提升 formatVersion
  afterBlock?: number         // 可选（ADR-0127 第四阶段）：交错位置提示——该图片应插入所属 user 消息 content 文本块序列第 N 块（0-based）之后；取 -1 表示插入第 0 块之前（开头），越界（≥ 文本块数）追加到末尾；缺省 = 末尾追加。仅用户提交保序场景设置，read/mcp 工具结果图不使用；兼容扩展，旧版本忽略，不提升 formatVersion
}

/** ask_user 提问条目（ADR-0032 §1）；字段边界与校验规则
    见 tool-api.md「ask_user」段，此处只列形状 */
type QuestionItem = {
  question: string
  header?: string
  options?: { label: string; description?: string }[]  // 省略/为空 = 自由文本题
  multiSelect?: boolean
}

/** 用户对单题的答复（ADR-0032 §2）：按位置与 questions[i] 对应；
    selected 是已提供选项中被选中的 label 集（单选至多一项），
    text 为「其他」/自由文本题的回答（去首尾空白、至多 2000 字符） */
type QuestionAnswer = { declined: true } | {
  selected: string[]
  text?: string
  attachments?: { data: Uint8Array; mimeType: string; label?: string; source?: "paste" | "upload" | "answer" }[]
}
```

`inputTokens` 统一为包含口径：服务商分开报告未缓存输入与缓存读写时（如 Anthropic 原生 usage），由 Provider 适配器相加后写入；已是包含口径的来源（AI SDK 的 `LanguageModelUsage`，其 Anthropic provider 已完成相加）直接透传。Core 与客户端据此计算缓存命中率（`cacheReadTokens / inputTokens`）和上下文估算（[context.md](../architecture/context.md) 第 5 节），不再按服务商区分口径。

`AssistantTiming` 的起点是产生这条消息的那次尝试把请求交给 Provider 的时刻（Agent Loop 调用流式计时包装之前）；重试时失败的尝试不计入。内容事件指正文、推理（非空增量或整块）与工具调用（含参数增量），`usage`、`finish` 不算，`heartbeat` 在计时包装内消费、也不算（ADR-0014 修订）。输出后失败保存的部分消息与中断消息同样记录到收束时刻。计时在 Agent Loop 里用单调时钟（`TurnDeps.now`，缺省 `performance.now()`）取差值，各协议同一口径；标题、图片描述、权限审查与摘要请求不计时。读取方必须按字段缺省处理旧日志。

`providerData` 只能回传给 `provider` 字段所示的 Provider，且要求同一协议（ADR-0026 §6），见 [context.md](../architecture/context.md) 第 7 节。

ADR-0061：`message.assistant.protocol` 可为 `gemini`。正文与推理块的 `provider/providerData`、工具调用的 `providerData` 均可缺省，工具调用的来源取所在 assistant 消息的 model/protocol。schema 保持非严格，不提升 `formatVersion`；旧日志没有这些字段仍照常重放。签名不作为界面文本或工具参数解释。

## 5. 不变量

1. **先写后发，先写后执行**：持久化事件写入日志成功后才分发给订阅者；`tool.started` 写入成功后工具才开始执行。写入失败的处理见 [sessions.md](../architecture/sessions.md) 第 5 节。
2. **连续序号**：日志中持久化事件的 `seq` 从 1 开始连续递增。
3. **Turn 成对**：每个 `turn.started` 最终都有一个同 `turnId` 的 `turn.completed`。
4. **工具调用成对**：`message.assistant.toolCalls` 中的每个 `callId` 最终都有且只有一个 `tool.completed`，且位于同一 Turn 的 `turn.completed` 之前。Agent Loop 在任何出口结束 Turn 前都会结算未完成的调用（[agent-loop.md](../architecture/agent-loop.md) 第 2 节）；恢复修复会检查全部日志而不仅是未结束的 Turn。
5. **增量归属**：`message.assistant.delta` 的 `messageId` 与随后的 `message.assistant` 相同。
6. **有界**：`tool.completed.output`、`modelContent`、`summary` 都有大小上限（见 [tools.md](../architecture/tools.md) 第 4 节）。
7. **无密钥**：事件中不得出现凭据。

## 6. 订阅者契约

- 同一会话的事件按发出顺序交付给每个订阅者：持久化事件按 `seq`，临时事件按 `eseq`，两者之间按发出顺序（`afterSeq` 可用于事后对齐）。
- **订阅者不影响执行**：Runtime 不等待订阅者处理完成；订阅者抛出的异常被捕获并记录到诊断日志，不影响 Runtime，也不影响其他订阅者，该订阅者继续接收后续事件。
- 处理跟不上的订阅者：持久化事件不丢弃（可按 `seq` 从日志补读）；临时事件允许丢弃。进程内使用无界队列；RPC 服务端第一版同样不限流（事件直接写入传输，见 [rpc.md](rpc.md) 第 4 节），有界队列与临时事件丢弃策略留到出现慢连接问题时再定。

## 7. 客户端命令

客户端通过会话句柄发出命令（进程内为方法调用，将来 RPC 为消息）。命令不写入日志，其效果以事件体现：

| 命令 | 前置条件 | 效果事件 | 实现阶段 |
|---|---|---|---|
| `submit({ text?, content?, attachments?, skill?, delegate?, workMode?, quotes? })` | 会话空闲，否则返回 `session_busy`；`attachments` 是可选的 `{ data, mimeType, label?, afterBlock? }[]`，由 Core 校验并落盘；文本中的 `@文件` 由 Core 读取并固定为快照；`skill` 与 `delegate` 互斥，点名 agent 必须已启用、任务必须非空，否则 `invalid_command` 且不写 Turn 事件；`workMode` 与两者互斥、正文不得为空、子会话不可用，否则同样 `invalid_command`（[ADR-0076](../decisions/ADR-0076-work-modes.md)；按 [ADR-0125](../decisions/ADR-0125-open-artifact-replaces-cadenza.md) 第一批，`"cadenza"` 与新提交的 `pageComments` 不再接受，旧日志仍可只读解码与回放）；`quotes` 为对话文字引用（[ADR-0116](../decisions/ADR-0116-quote-reply.md)），允许正文为空，由 Core 校验并在 `content` 最前面写入 `> ` 引用文本块 | `turn.started`、`message.user`（含 `attachments`、`fileRefs`、`quotes` 及可选调用快照）、…… | 图片见 ADR-0023、ADR-0040；文件引用见 ADR-0033；外部点名见 ADR-0049；历史页面评论见 ADR-0113/ADR-0125；引用回复见 ADR-0116 |
| `enqueueInput(mode, input)` | `mode` 为 `"steer" \| "queue"`，否则 `invalid_command`（`"subagent"` 只由 Runtime 写入，见 ADR-0073）；子会话返回 `invalid_command`；`steer` 带 `workMode` 返回 `invalid_command`（ADR-0076）；Turn 运行中入列（返回 `{ id, queued: true }`），空闲时等同 `submit`（返回 `queued: false`，`id` 只是对齐标记）；暂停中提交追加到队尾并恢复 | 入列时 `input.pending`（临时）；插话在安全点写 `message.user(steer: true)`，排队在 `done` 后开新 Turn 写普通 `message.user` | ADR-0070 |
| `updateInput(id, { mode?, input?: { text? } })` | 条目仍在列表中；已被消费返回 `input_consumed` | `input.pending`（临时） | ADR-0070；只替换文本，附件、`@` 引用与技能、执行方式快照随原提交保留；带 `workMode` 的条目不能切成插话、文本不能改成空，否则 `invalid_command`（ADR-0076） |
| `cancelInput(id)` | 条目仍在列表中；已被消费返回 `input_consumed` | `input.pending`（临时） | ADR-0070 |
| `resumeInputs()` | 子会话返回 `invalid_command`；没有暂停的条目时无操作 | 空闲时立即发出队首（新 Turn 的事件）；`input.pending`（临时） | ADR-0070 §4 |
| `pendingInputs()` | 会话可用 | 无事件，返回 `{ items, paused }` 完整快照（`input.pending` 不回放，订阅后用它对齐） | ADR-0070 §6 |
| `stopGoal()` | 子会话返回 `invalid_command`；没有目标返回 `invalid_command`；目标不是 active 时无操作 | `session.config_changed`（`goal.status = "stopped"`、`reason = "user"`）；进行中的 Turn 不再续跑 | ADR-0076 §4.5 |
| `cancelGoal()` | 子会话或没有目标返回 `invalid_command` | 立刻中断进行中 Turn，写 `session.config_changed(goal: null)`；无需确认 | ADR-0076 修订 |
| `resumeGoal()` | 同上；目标已是 active 时无操作 | `session.config_changed`（`goal.status = "active"`）；会话空闲时随即开新 Turn（`message.user.workMode` 为 `name = "goal"`、`source = "runtime"`），Turn 或压缩进行中只改状态 | ADR-0076 §4.5 |
| `approvePlan()` | 子会话返回 `invalid_command`；不在计划模式返回 `invalid_command`；会话非空闲返回 `session_busy` | `session.config_changed`（`permissionPreset` 取 `restorePreset`，原本只读时改用 `default`；`plan = null`），随即开新 Turn（用户正文「批准」、`workMode` 为 `name = "plan"`、`source = "runtime"`）并等它结束 | ADR-0076 §5 |
| `cancelPlan()` | 子会话或不在计划模式返回 `invalid_command` | `session.config_changed`（`permissionPreset = restorePreset`、`plan = null`），不开 Turn | ADR-0076 §5 |
| `postToEnsemble({ text })` | 无活动合奏（内部标识 `ensemble`）或文本空白或提及已移除成员返回 `invalid_command` | `ensemble.posted`（`fromKind: "user"`；未 `@` 任何人时默认 `@maestro`），向提及目标投递 `ensemble` 待发输入 | ADR-0089 §10 |
| `removeEnsembleMember({ name })` | 无活动合奏、成员不存在/已移除或独立工作树有未并回提交返回 `invalid_command` | 中断并关闭成员子会话、清理工作树，写 `ensemble.member_removed` | ADR-0089 §4、§10 |
| `endEnsemble()` | 无活动合奏返回 `invalid_command` | 停止全部成员、清理已并回工作树、保留未并回分支，写 `ensemble.ended(reason: "user")` 并恢复指挥工具集 | ADR-0089 §10、§11 |
| `resolveThread({ thread, reopen? })` | 非组曲指挥会话或线程不存在返回 `invalid_command` | 写 `suite.thread_resolved(source: "user")` 或 `suite.thread_reopened(source: "user")`（已处于目标状态时幂等无新事件） | ADR-0097 §3.6 |
| `sendToThread({ thread, text })` | 非组曲指挥会话、线程不存在或文本空白返回 `invalid_command` | 经线程常驻句柄发消息（忙时插话、空闲时开新一轮）；若该线程原已标记完成则先写 `suite.thread_reopened(source: "user")` | ADR-0097 §3.6 |
| `interrupt()` | 有运行中的 Turn，否则无操作 | `turn.completed(reason="aborted")` | Phase 1 |
| `fileIndex()` | 会话可用；首次请求建立工作区索引，每个 Turn 后失效 | 无事件，返回至多 20,000 个文件与目录候选；规则见 [tools.md](../architecture/tools.md) | ADR-0033 |
| `respondPermission(requestId, reply)` | 请求处于等待中，否则返回 `unknown_request` | `permission.resolved` | Phase 2 起 ask 流程生效；Phase 3 起 `reply.remember` 生效，生成对应范围的 Grant（[permissions.md](../architecture/permissions.md) 5.4） |
| `respondSubagentPermission(childSessionId, requestId, reply)` | `(childSessionId, requestId)` 在当前父会话的活动转发池中处于等待中，否则返回 `unknown_request`（支持嵌套后代冒泡；选项/回复无效报 `invalid_reply` 且请求保持等待） | 子日志写 `permission.resolved`、父会话推 `subagent.permissions` 快照 | [ADR-0091](../decisions/ADR-0091-subagent-permission-forward.md)；委托目标子会话原 `gate.respond`，`"session"` 写入树共享 `sessionGrants` |
| `respondQuestion(requestId, reply)` | 请求处于等待中，否则返回 `unknown_request`；`reply` 为 `{ answers: QuestionAnswer[] }`，逐题为 `{ selected: string[], text?: string }` 或 `{ declined: true }`；拒绝项同时带 selected/text、答案数/选项归属与问题不匹配、单选多项或 text 超过 2000 字符返回 `invalid_reply` 且请求保持等待 | 无独立结算事件：等待中的 `ask_user` 调用以 `tool.completed` 结算（回答与逐题拒绝均为 `ok`；中断为 `cancelled`）；`runtime.status` 离开 `waiting_user` | ADR-0032 |
| `questionSuspend(requestId)` | 请求处于等待中，否则返回 `unknown_request`；进程内接口、不暴露 RPC——仅同进程 ACP 宿主在不能结构化回收但已把问题完整展示给用户时调用 | 无独立结算事件：等待中的 `ask_user` 调用以 `tool.completed` 结算，工具结果为 `handoff_suspended`（指引模型不按假设执行依赖该选择的动作、等下一轮用户答复）；`runtime.status` 离开 `waiting_user` | ADR-0127 第三阶段 |
| `setModel(ref)` | 空闲时可切换，忙时返回 `session_busy`。[常驻会话](../architecture/subagent.md#外部常驻会话)跨类型、跨配方或指定未声明的外部模型返回 `invalid_input`。普通模型的未知 provider 或严格清单外模型返回 `invalid_model` | `session.config_changed` | Phase 2（`/model`） |
| `setPermissionPreset(name)` | Turn 进行中、压缩进行中都可切换；未知预设名返回 `invalid_command` | `session.config_changed`（`permissionPreset`）；生效的是**下一次**权限求值；已在等待确认的请求保持原样，仍由用户决定 | Phase 3（`/preset`），ADR-0036 修订 |
| `setReasoningEffort(level)` | Turn 进行中同样允许（`config_changed` 无 turnId，对重放不变量无影响）；档位名未知或当前模型未声明该档位返回 `invalid_command`，外部常驻会话返回 `invalid_input`，并列出可用档位 | `session.config_changed`（`reasoningEffort`）；生效的是**下一个 Turn**——本 Turn 请求沿用 Turn 开始快照（Anthropic 单一思考模式约束） | ADR-0018（CLI `/effort`、TUI Shift+Tab） |
| `compact()` | 空闲立即执行；Turn 进行中（或待发列表暂停中）进入待发列表排队（ADR-0123 修订），本轮 `done` 后按待发顺序执行，请求挂到压缩实际结算。压缩进行中或待发已有压缩条目返回 `compaction_in_progress`（重复提交不产生第二个条目），执行被中断或排队中被撤回返回 `compaction_interrupted`，Provider 失败或无可行边界返回 `compaction_failed` | 入列时 `input.pending`（临时）；执行时 `context.compacted(kind="summary")`；压缩失败或被停止时按 ADR-0070 §4 暂停待发列表 | Phase 2（`/compact`，一次模型调用生成摘要；失败或中断不写入任何事件、历史不变，见 [context.md](../architecture/context.md) §6.2/§6.6） |
| `setShell(kind)` | 会话可用；未知种类或目标未安装（`auto` 无可解析结果同理）返回 `invalid_command` 并列出可选项——拒绝发生在写 settings.json 之前，不产生事件（Turn 进行中也可切换，已执行的命令不受影响） | 实际生效变化时发 `session.config_changed`（`shell: { kind, path }`）；生效的是**下一次** shell 工具调用——选择逐次解析、不在 Turn 开始快照。`"auto"` 清除 settings.json 的选择；被 `NOCTURNE_SHELL`/`config.json` 覆盖时照常写入但不生效、发 `runtime.warning(shell_overridden)`，不发 `config_changed` | ADR-0022（CLI/TUI `/shell`） |

会话处于 `failed` 状态时，除 `close` 外的命令都返回 `session_failed`。

`invalid_model` 在模型**不可用**时（协议不可识别，或[已停用](../decisions/ADR-0054-provider-model-toggle.md)）返回结构化补充 `CommandErrorDetail`：`{ disabled?: "provider" | "model", model?: ModelRef, providerDisabled?: boolean }`。双重停用（模型被逐个停用、其服务商也被停用）时 `disabled` 记 `"model"` 并带 `providerDisabled: true`，客户端一键重新启用需同时恢复两者。进程内是 `RuntimeCommandError.detail`，RPC 序列化进 `error.data`（见 [rpc.md](rpc.md) 第 5 节），客户端据此区分「已停用」（可重新启用）与「已删除」。

ADR-0072：`message.user.files?` 和 `tool.completed.files?` 是 `FileAttachment[]`，旧日志缺省时不添加字段，formatVersion 不变。原始字节不进入事件；用户内容末尾额外一个文本块包含文件引用。单个附件最多 20 MiB、单消息或整组回答合计最多 10 个；提交无效报 `invalid_command`，回答无效报 `invalid_reply`，远程合计原始字节超过 `remoteAttachmentLimit` 报 `attachment_too_large`。`input.pending` 条目可含 `files?: { label, bytes }[]`，不含字节。

## 8. 演进与未知内容

**读取方分两类，规则不同：**

| 读取方 | 未知持久化事件类型 | 已知事件中的未知字段 | `formatVersion` 高于自身支持 |
|---|---|---|---|
| Runtime（要恢复并继续写入会话） | 拒绝恢复，报 `session_log_newer`：不认识的事件可能改变状态语义，按旧逻辑折叠会得到错误状态 | 忽略 | 拒绝恢复 |
| 客户端 / 只读查看 | 忽略 | 忽略 | 尽力展示已知内容 |

演进规则：

- 新增临时事件类型、在已知事件中新增可选字段：兼容变更。新增字段不得改变已有字段的含义。v0.5 的 `message.user.attachments` 与 `tool.completed.attachments` 以及 [ADR-0101](../decisions/ADR-0101-mcp-apps-host.md) 的 `tool.completed.ui` 属于此类：不提升 `formatVersion`，旧版本按上表忽略未知字段；页面数据复用同一事件的 `modelContent` 与 `output.structured`，不另存一份。
- `session.config_changed.mcp`（[ADR-0071](../decisions/ADR-0071-mcp-availability-notes.md)）是已知事件的可选环境状态字段：不提升 `formatVersion`，旧版本忽略，旧日志折叠不变。
- `session.config_changed.goal`（含取消时的 `null`）、`session.config_changed.plan` 与 `message.user.workMode`（[ADR-0076](../decisions/ADR-0076-work-modes.md)）不提升 `formatVersion`。尚不认识 goal 的旧版本会忽略该字段；已实现最初版 ADR-0076、要求 maxMinutes/maxRounds 且不接受 null 的中间版本不能读取新的目标写入，需升级 Runtime 与客户端。新版本可读取旧字段、旧 limit 和旧日志，并以 null 清除目标；不能把这一方向的兼容误述为所有旧版本均可读取新日志。
- 新增持久化事件类型：旧版本 Runtime 将无法恢复包含它的会话（见上表）。这是有意的保守选择；变更说明中需写明。
- 删除字段、改变字段含义：不兼容变更，提升 `formatVersion`，提供旧格式日志的读取迁移，并新增 ADR。本次合奏内部标识改名（事件 `swarm.*` 改为 `ensemble.*`、作者 `coordinator` 改为 `maestro`）是例外：不提升 `formatVersion`、不提供迁移，原因是只有测试会话。见 [ADR-0089 修订（2026-11-14：内部标识改名）](../decisions/ADR-0089-ensemble.md#修订2026-11-14内部标识改名)。

重复调用保护（[ADR-0063](../decisions/ADR-0063-loop-guard.md)）不新增事件类型或字段：说明由既有 `message.assistant.toolCalls` 与 `tool.completed` 确定性重建，`loop_detected` 只出现在 `turn.completed.error.code`（该字段本就承载错误码）。因此旧日志在新版本下照常恢复，并按新规则重建上下文；反过来，新日志里的 `loop_detected` 在旧版本中就是普通的 `error`。

### 智能权限审计（ADR-0036 第一轮）

`permission.reviewed` 是持久事件，在审查结束、权限结算或用户确认之前发出；交给用户确认的审查也必须记录。`verdict` 取值保持 `allow | block | unsure`：ADR-0057 起内置审查器只产生放行与交人两档，交人写 `unsure`（旧会话里的 `block` 照常重放，客户端保留其显示）。它与工具共用 `callId`，客户端在工具行和确认框显示“审查：放行/拦截/交给你确认 — 理由”。`usage` 单独标注审查来源，折叠时计入会话总用量，Turn 的 `usage` 也包含它；不产生助手消息或模型上下文。未配置 smart 审查器时发一次 `runtime.warning(code: "permission_reviewer_missing")`。

`session.created` 与 `session.config_changed` 的 `permissionPreset` schema 接受六个预设 `read-only/default/auto-edit/guarded/smart/bypass`；旧日志 `full-access` 读入时归一化为 `guarded`。保留早期日志自定义预设字符串的恢复兼容性。

## 文件检查点（ADR-0041）

`session.created.forkedFrom?` 为 `{ sessionId, seq }`，标明分叉来源。复制日志只替换创建事件，其余 seq 与事件内容不变；从中间分叉再追加 `session.rewound(conversation)`，带 `fork: true`。不提升 `formatVersion`，旧版本仍会拒绝未知持久事件。

`session.rewound` 持久记录 `targetSeq`、`mode: both|conversation|files`、`files: { path, result: restored|deleted|skipped|failed, reason? }[]` 与可选的 `fork?: true`（分叉时追加的那条，视图不生成回退通知；旧日志没有该字段，照常显示）。含对话时历史及视图截到目标用户消息之前，单独回退对话或文件时按 ADR 插入 note。`tool.started.mutates?` 与 `fileEffects?`（`"none"` 表示不改动文件）保存执行时的工具声明，用于准确重放未追踪调用数及类别。

`checkpoint.file` 是持久化事实，字段为 `callId`、绝对 `path`、`phase`，子代理改动另带来源 `sessionId`。`before` 阶段包含 `before: { sha256, size } | null | { untracked: string }`；`after` 阶段包含 `sha256: string | null`。同一轮每路径只保留第一次 before，每次调用结束（包括失败）均记录 after。它不进入模型历史或 SessionView。读取失败、目录、大于 10MB 的文件发临时 `runtime.warning(code="checkpoint_untracked")`，不阻止工具执行。格式版本保持 1；旧实现遇到新持久事件按既有规则拒绝。设计见 [ADR-0041](../decisions/ADR-0041-checkpoints-rewind-fork.md)。

after 阶段同样保存字节（与 before 同目录、按 sha256 去重），事件字段不变；只读汇总接口见 [sessions.md「每轮文件改动」](../architecture/sessions.md#每轮文件改动)。
