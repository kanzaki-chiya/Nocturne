# 助理

[ADR-0147](../decisions/ADR-0147-assistant.md) 第一期把用户对话、简报、检查和提醒交给同一条顶层会话。Core 负责持有当前段、接收定时输入和记录事件。系统通知与推送由客户端决定。

## 1. 配置与分段

`assistant/store.ts` 维护 `<NOCTURNE_HOME>/assistants.json`，格式为 `{ version: 1, assistants: AssistantConfig[] }`。启动时不创建助理。首期只允许创建一个，按 `id` 查找。每次写入串行重读，逐条校验并跳过无效项和重复 id。整份文件损坏时先更名为 `assistants.json.corrupt-<UUID>`，再用临时文件和 rename 写入。

配置包含程序分配的 `id`、`name`、`model`（`provider/model`）、可选的 `reasoningEffort`、`permissionPreset`、`workspaces` 和 `instructions`。工作目录均为绝对路径。新段取首项作为执行目录和项目权限根，空数组沿用 Runtime 的目录。所有目录及附加指令进入系统上下文。其他目录沿用现有跨工作区权限规则。修改配置时更新当前段的模型、档位、预设与指令，已创建段的工作区根不变。`assistant.update` 省略的字段保持原值，档位传 `null` 清除；清除后当前段改用不带档位新建会话时的档位（工作区默认），没有默认时设为 `off`，发送侧与缺省一样省略思考参数。

每段拥有独立的普通日志和锁。`session.created.assistant` 保存 `{ assistantId, part }`。按会话摘要中的 `part` 升序列段，包含归档段，最大编号为当前段，从 1 起。新段只读配置与记忆，不复制历史。旧段保留供读取和搜索，分叉不继承助理身份。删除配置会暂停目标任务、释放句柄，保留日志、记忆、任务与历史。

## 2. 持有与恢复

[接手调度](schedule.md#1-存什么)时，如果本后台的客户端已打开当前段，控制器复用同一会话句柄，保留现有订阅。

`assistant/controller.ts` 串行处理创建、更新、换段、删除和停机。带 `--scheduler` 的后台取得调度锁后，在第一次补跑之前恢复当前段。取锁或打开失败时，每次调度检查和客户端打开当前段都会通过同一串行队列重试。写入失败的句柄先释放，再重开原段。RPC Hub 跟踪常开句柄和实时状态，客户端解除订阅或关闭标签不会释放这个句柄。仅持有当前段的 Runtime 接受该段的对话输入。运行中更新配置或换段返回忙，避免切断当前轮。释放时按普通会话关闭流程中断、结算并解锁。

审批请求只在进程内有效。恢复先走[会话修复](sessions.md)，随后合并崩溃时未结算的直接请求与最近一次 `assistant.approval_snapshot`。子代理转发池变化时记录快照，正常停机在取消前保存仍在等待的直接和转发请求。用户停止产生的取消属于已结算请求。按 `requestId` 排除已有失效记录的项，逐项写入 `assistant.approval_expired`。不重建审批卡片，不自动重试操作。`assistant.get` 的 `awaitingApproval` 只反映当前句柄正在等待的确认，包含转发的子代理请求。

## 3. 轮次、记忆与工具

每轮以开头的 `PreparedInput.origin` 为准。只有用户通过 `submit`、`enqueueInput` 直接提交的消息赋予 `user` 来源。后台命令和子代理结果按调用及任务标识追溯，派发回报通过 `dispatchId` 找到启动轮，目标续跑沿用启动来源。恢复时同样查日志。无法追溯、其他会话发来的派发、作品唤醒等按 `schedule` 执行。只有助理段写来源，排队预览和持久消息保留它。插话记录自己的来源，不改变当前工具视图和权限主体。定时输入只能排队，可撤回，不允许改成插话或替换正文。客户端无法通过普通提交指定定时来源。

每条助理输入在落盘时固定[本地时间快照](../protocols/events.md)，仅进入模型的消息正文。`schedule` 来源跳过首句标题和后台标题请求。

| 来源 | 交互 | `schedule` | `memory_write`、`memory_delete` |
|---|---|---|---|
| `user` | 等待确认 | 只管理本助理任务，沿用原确认规则 | 直接执行 |
| `schedule` | 等待确认 | 注册表的枚举、规格和查找都隐藏 | 按[记忆权限](permissions.md)逐次确认 |

助理专属记忆随助理启用，使用 `memory/assistants/<assistantId>/`，不设独立开关。全局记忆沿用 `memory.global`。助理不加载项目或组曲记忆，其他会话不会挂载助理范围。新段和压缩后重建索引。`assistant.get.memoryCount` 只统计专属目录中有效的记忆，客户端用 `memory.describeMemory({ assistantId })` 列出条目。

`notify_user({ title, body })` 只注册在助理段。模型调用和忙时直接提醒均产生 `assistant.notified`，送达状态由客户端掌握。检查轮默认安静，客户端按[事件](../protocols/events.md)和[视图](../protocols/view.md)区分来源，按 [ADR-0056](../decisions/ADR-0056-session-notifications.md) 决定实时通知，回放不重发。

## 4. 定时投递

计划和类别见[定时任务](schedule.md)。`assistant/prompts.ts` 将内置英文指令与任务正文组合，简报和检查的正文可以为空，此时只发内置指令。简报汇总当天要事，检查只在有价值时调用 `notify_user`，提醒要求用它告知用户。模型从当前段获取配置，任务不另开会话或覆盖助理权限。

简报和检查有审批等待时首先跳过，记 `awaiting_approval`。否则同任务仍在排队或执行时记 `previous_running`。其余输入走 [ADR-0070](../decisions/ADR-0070-steer-and-queue-input.md) 的队列，空闲立即消费，繁忙排队，用户仍可排队或插话。出错、中断和恢复后台结果时，用户排队消息仍按原规则暂停。带计划触发信息的条目不受暂停影响，已排队和随后到点的都能继续执行。提交入队时开始计入历史并关联当前段 `sessionId`，按该条输入开启的轮次结束原因结算，撤回记 `aborted`。助理目标不占普通任务两个并发名额，不启动 `maxDurationMinutes` 计时器。后台关闭或用户中断仍可结束该轮。

一次性或重复提醒到点后，助理空闲时走模型。等待批准、等待回答、执行或压缩期间，Core 直接写一条无 `turnId` 的 `assistant.notified`，标题取任务名，正文取 `prompt` 原文。历史记 `done` 和当前段 id，不排队、不补发给模型、不改变原轮的上下文和等待状态。一次提醒失败重试见[调度循环](schedule.md#3-调度循环)。

读取、管理和广播见 [RPC](../protocols/rpc.md)。
