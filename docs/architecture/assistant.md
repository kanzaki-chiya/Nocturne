# 助理

[ADR-0147](../decisions/ADR-0147-assistant.md) 第一期把用户对话、简报、检查和提醒交给同一条顶层会话。Core 负责持有当前段、接收定时输入和记录事件。系统通知与推送由客户端决定。

## 1. 配置与分段

`assistant/store.ts` 维护 `<NOCTURNE_HOME>/assistants.json`，格式为 `{ version: 1, assistants: AssistantConfig[] }`。启动时不创建助理。首期只允许创建一个，按 `id` 查找。写入先经过进程内队列，再用 `assistants.lock` 互斥，持锁重读，逐条校验并跳过无效项和重复 id。整份文件损坏时先更名为 `assistants.json.corrupt-<UUID>`，再用临时文件和 rename 写入。

首次点击时桌面调用 `assistant.create({})`。名称默认为「助理」，模型取新会话默认，权限固定为 `default`，工作目录与附加指令为空。没有默认模型时返回 `no_model`。显式传值优先。创建不会建立任务。配置已有时返回 `assistant_exists`，窗口重读概览。只有新建配置会标记 `openingPending`。取得调度权并打开首段时先认领并清除此标记，再以 [开场输入](../protocols/events.md) 发起一轮，开场轮次不提供工具。失败不重试，旧配置不补发。

可选 `avatar` 保存当前形象、各形象的选项与上传文件标识。缺省用云朵，无效选项逐项回退。桌面居中裁方后输出 512×512 像素，Core 校验文件头、尺寸与 1 MiB 上限。PNG、JPEG、WebP 按内容哈希存于 `assistants/<id>/`。接口见 [RPC](../protocols/rpc.md)。

配置包含程序分配的 `id`、`name`、`model`（`provider/model`）、可选的 `reasoningEffort`、`permissionPreset`、`workspaces` 和 `instructions`。工作目录均为绝对路径。列表只界定[权限范围](permissions.md#4-路径主体的解析)。保存后下一次判定立即使用新范围，同一轮也适用。修改任何设置都沿用当前会话。`assistant.update` 省略的字段保持原值，档位传 `null` 清除；清除后当前段改用不带档位新建会话时的档位（用户默认），没有默认时设为 `off`，发送侧与缺省一样省略思考参数。

每段拥有独立的普通日志和锁。`session.created.assistant` 保存 `{ assistantId, part }`。按会话摘要中的 `part` 升序列段，包含归档段，最大编号为当前段，从 1 起。旧配置里的 `movedFrom` 在读取时忽略，保存时丢弃。旧日志开头的 `context.compacted` 摘要继续参与上下文，客户端不单独显示。旧段保留供读取和搜索，分叉不继承助理身份。删除配置会暂停目标任务、释放句柄，保留日志、记忆、任务与历史。

### 固定目录

Core 在首次使用或恢复时创建 `<NOCTURNE_HOME>/assistant-workspace`（POSIX `0700`）。所有段的命令、相对路径、终端、项目授权都以这里为准。恢复、列举和只读观察把旧的创建目录映射到这里，忽略旧工作树切换记录，不回写日志。删除助理保留文件，重新创建时继续使用。普通对话里的旧文件不迁移。

这个目录没有项目记忆，页面和作品归入「对话」。助理只使用[用户层配置](config.md#3-项目配置的信任模型)。未指明项目时，提示模型在普通对话目录派发会话，目标的信任条件见[工具协议](../protocols/tool-api.md)。

## 2. 持有与恢复

[接手调度](schedule.md#1-存什么)时，如果本后台的客户端已打开当前段，控制器复用同一会话句柄，保留现有订阅。

`assistant/controller.ts` 串行处理创建、更新、删除和停机。带 `--scheduler` 的后台取得调度锁后，在第一次补跑之前恢复当前段。取锁或打开失败时，每次调度检查和客户端打开当前段都会通过同一串行队列重试。写入失败的句柄先释放，再重开原段。RPC Hub 跟踪常开句柄和实时状态，客户端解除订阅或关闭标签不会释放这个句柄。仅持有当前段的 Runtime 接受该段的对话输入。运行中只有更改模型、思考档位或权限预设的保存返回 `assistant_busy`。面板和设置工具共用串行保存入口。释放时按普通会话关闭流程中断、结算并解锁。

助理通过 `basePrompt` 使用 `assistant/prompts.ts` 中的个人助理提示。普通轮次、上下文用量、手动与自动压缩都使用相同的首个 system 块。历史查找、工具和四条安全规则与编码会话共用 `context/prompt-sections.ts`。已有助理重新打开即生效，无需迁移。

`assistants.json` 对应的用户指令块包含名称、当前形象和搭配、工作目录及其用法、普通对话路径、附加指令。上传图片只传 `image` 标识。修改设置从下一轮生效，基础提示保持不变。

审批请求只在进程内有效。恢复先走[会话修复](sessions.md)，随后合并崩溃时未结算的直接请求与最近一次 `assistant.approval_snapshot`。子代理转发池变化时记录快照，正常停机在取消前保存仍在等待的直接和转发请求。用户停止产生的取消属于已结算请求。按 `requestId` 排除已有失效记录的项，逐项写入 `assistant.approval_expired`。不重建审批卡片，不自动重试操作。`assistant.get` 的 `awaitingApproval` 只反映当前句柄正在等待的确认，包含转发的子代理请求。

## 3. 轮次、记忆与工具

思考和工具记录仍按原有协议写入会话日志和模型上下文。[桌面助理对话页](../apps/desktop.md#助理)、手机网页和安卓在当前段和旧段都隐藏思考和工具行，等待时只显示「正在回复…」。TUI 的对话显示保持原样。跨会话搜索按 `session.created.assistant` 识别助理段，只匹配标题和正文。首次扫描、缓存复用、增量追加及包含归档的查询都跳过工具结果。

每轮以开头的 `PreparedInput.origin` 为准。只有用户通过 `submit`、`enqueueInput` 直接提交的消息赋予 `user` 来源。后台命令和子代理结果按调用及任务标识追溯，派发回报通过 `dispatchId` 找到启动轮，目标续跑沿用启动来源。恢复时同样查日志。无法追溯、其他会话发来的派发、作品唤醒等按 `schedule` 执行。只有助理段写来源，排队预览和持久消息保留它。插话记录自己的来源，不改变当前工具视图和权限主体。定时输入只能排队，可撤回，不允许改成插话或替换正文。客户端无法通过普通提交指定定时来源。

每条助理输入在落盘时固定[本地时间快照](../protocols/events.md)，仅进入模型的消息正文。`schedule` 来源跳过首句标题和后台标题请求。

| 来源 | 交互 | `schedule` | `memory_write`、`memory_delete` |
|---|---|---|---|
| `user` | 等待确认 | 只管理本助理任务，沿用原确认规则 | 直接执行 |
| `schedule` | 等待确认 | 注册表的枚举、规格和查找都隐藏 | 按[记忆权限](permissions.md)逐次确认 |

### 整理、派发与回报

用户来源的轮次可以用 [session_manage](../protocols/tool-api.md#整理会话) 整理会话。用户直接发言还可使用[始终允许](permissions.md#助理的始终允许)。开关保存在配置的可选字段 `alwaysAllow` 中，`start` 和 `send` 各自缺省为关，按项合并并立即用于下一次权限判定。开关不进入提示词。

助理段的派发回报在安全点插入或空闲时启动。停止和出错只暂停其他可暂停输入，已消费的回报不再入队。重启后由控制器接管当前段，再恢复未完成派发，整批补报入队后唤醒一次。用户队列仍需手动继续。通知见 [ADR-0056](../decisions/ADR-0056-session-notifications.md#助理通知修订)。

`assistant_settings` 只在顶层助理的用户轮次可见。可提交 `name`、`addWorkspaces`、`removeWorkspaces` 和 `instructions`，校验沿用存储层，见[确认规则](permissions.md)。系统提示要求把代码修改和长任务派给会话，结束本轮等待回报，不轮询、不绕过确认。

助理专属记忆随助理启用，使用 `memory/assistants/<assistantId>/`，不设独立开关。全局记忆沿用 `memory.global`。助理不加载项目或组曲记忆，其他会话不会挂载助理范围。打开会话和压缩后重建索引。`assistant.get.memoryCount` 只统计专属目录中有效的记忆，客户端用 `memory.describeMemory({ assistantId })` 列出条目。

`notify_user({ title, body })` 只注册在助理段。模型调用和忙时直接提醒均产生 `assistant.notified`，送达状态由客户端掌握。检查轮默认安静，客户端按[事件](../protocols/events.md)和[视图](../protocols/view.md)区分来源，按 [ADR-0056](../decisions/ADR-0056-session-notifications.md) 决定实时通知，回放不重发。

## 4. 定时投递

计划和类别见[定时任务](schedule.md)。`assistant/prompts.ts` 将内置英文指令与任务正文组合，简报和检查的正文可以为空，此时只发内置指令。简报按「今天」「会话」组织 Markdown，提及会话用 `[标题](nocturne://session/会话ID)`，检查只在有价值时调用 `notify_user`，提醒要求用它告知用户。模型从当前段获取配置，任务不另开会话或覆盖助理权限。

简报和检查有审批等待时首先跳过，记 `awaiting_approval`。否则同任务仍在排队或执行时记 `previous_running`。其余输入走 [ADR-0070](../decisions/ADR-0070-steer-and-queue-input.md) 的队列，空闲立即消费，繁忙排队，用户仍可排队或插话。出错、中断和恢复后台结果时，用户排队消息仍按原规则暂停。带计划触发信息的条目不受暂停影响，已排队和随后到点的都能继续执行。提交入队时开始计入历史并关联当前段 `sessionId`，按该条输入开启的轮次结束原因结算，撤回记 `aborted`。助理目标不占普通任务两个并发名额，不启动 `maxDurationMinutes` 计时器。后台关闭或用户中断仍可结束该轮。

一次性或重复提醒到点后，助理空闲时走模型。等待批准、等待回答、执行或压缩期间，Core 直接写一条无 `turnId` 的 `assistant.notified`，标题取任务名，正文取 `prompt` 原文。历史记 `done` 和当前段 id，不排队、不补发给模型、不改变原轮的上下文和等待状态。一次提醒失败重试见[调度循环](schedule.md#3-调度循环)。

读取、管理和广播见 [RPC](../protocols/rpc.md)。
