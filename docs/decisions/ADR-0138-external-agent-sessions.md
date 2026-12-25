# ADR-0138：外部 agent 会话（Antigravity）

> 状态：已接受 ｜ 修订：2026-12-03（二期：插话、提问、订阅额度）、2026-12-05（外部模型进最近使用）、2026-12-07（外部工具结果图片）、2026-12-22（分叉、技能、执行方式、压缩、只还原文件）、2026-12-23（合奏成员、组曲线程、多代理攻坚；指挥与协调者）、2026-12-22（内置浏览器）、2026-12-25（等用户确认、工具加载；助理见 ADR-0153） ｜ 相关：[ADR-0049](ADR-0049-external-agent-subagent.md)、[ADR-0130](ADR-0130-external-agents-settings.md)、[ADR-0132](ADR-0132-external-agents-batch1.md)、[ADR-0136](ADR-0136-session-dispatch-tools.md)、[ADR-0074](ADR-0074-mcp-server-for-outside-agents.md)、[permissions.md](../architecture/permissions.md)、[events.md](../protocols/events.md)

## 背景

用户希望在模型选择器里直接选 Antigravity 的模型。对话由原版 `agy acp` 自己的循环完成，Nocturne 负责显示，并把自己特有的工具经 MCP 提供给 agy。

ADR-0049 当时没有把外部 agent 包成 Provider，原因是两层循环叠在一起，思考强度、token 计数和工具调用都无法如实映射。本 ADR 也不把它当 Provider：这是一种**新的会话类型**，Nocturne 不跑 Agent Loop，也不组装模型请求。界面上入口放在模型选择器里，选中后整个会话都交给 agy。

### Antigravity 条款边界

Antigravity Additional Terms of Service（2026-12-01 版）第 6 条：

- **禁止**：(a) 在官方运行时之外直接使用它的凭据（如 OAuth token）；(b) 修改或绕过运行时，或者把 harness 当作外部 agent loop 或推理后端的 raw model proxy；(c) 多人共享、拼号或转售额度。
- **允许**：经支持的接口运行未修改的 harness，包括用第三方界面经 ACP 包装、作为工具或子代理调用、headless CLI，以及用 MCP servers、skills、rules、hooks、plugins 等受支持机制配置它。

本 ADR 的每一项设计都必须留在「允许」一侧，见第 8 节的硬性约束。

### 实测依据（2026-12-02，agy 1.5.18，临时目录工作区）

- `session/new` 传入的 stdio `mcpServers` 会被加载并调用。工具在 agy 里显示为 `mcp_<server>_<tool>`，调用前 agy 会先发一次 `session/request_permission`。
- `session/new` 返回的 `configOptions` 中有 `model`（8 个，含 Gemini 4 系列与 Claude Opus/Sonnet 5.5）、`thought_level`（low/medium/high/xhigh）和 `mode`（default/accept-edits/plan）。`session/set_config_option` 可用，设置后会推送 `config_option_update`。
- `session/prompt` 的结果里带 `usage`（input/output/cachedRead/thought tokens）。过程中还会推 `usage_update`（上下文已用量和窗口大小）和 `session_info_update`（标题）。
- 清单不走 ACP 的 `plan` 更新，而是 agy 自带的 `update_steps` 工具，入参是 `steps: [{ status: pending | in_progress | done, title }]`。
- 原生编辑在 `tool_call_update.content` 里带 `diff`：新建文件只有 `newText`，修改时有 `oldText` 和 `newText`。default 模式下原生编辑没有请求确认。
- `session/resume` 可以跨进程接回历史。`session/cancel` 返回 `stopReason: "cancelled"`。
- `available_commands_update` 中有 `/compact`、`/goal`、`/schedule`、`/plan` 等命令和用户技能。
- 启动参数 `--dangerously-skip-permissions` 会自动批准全部工具权限请求，`--process-per-session` 让每个会话使用独立进程。

## 决定

### 1. 会话类型与入口

- 新增会话类型「外部 agent 会话」：`meta.agent = { recipe: string }`，一期只开放 `antigravity`。是否可用、能力和映射全部写在受管配方数据里（第 9 节），Core 不按 agent 名写分支。
- 只有「设置 › 外部 Agent」里已启用的配方才出现在模型选择器中，作为一个分组（如「Antigravity」），列出 agy 自己报告的模型，并配合思考档位选择。模型列表通过 ACP `initialize` 加 `session/new` 取得，按启动配置缓存并记录报告的 agent 版本。探测使用临时工作区，预算 30 秒，不发送 `session/prompt`。探测失败时保留上次成功的列表。无缓存时，下次打开模型选择器重试。
- 新会话页的草稿同时列出普通模型与全部已启用的外部 agent 模型分组，发送首条消息前可来回切换，会话创建后才固定为所选的外部类型。已创建的顶层普通空会话仍可设为外部会话，设定后类型固定。已有对话的普通会话只列普通模型，已建的外部会话只列所属配方的模型。会话内切换 agy 模型和思考档位使用 `session/set_config_option`。
- 外部 agent 会话只能是顶层会话。不能作为 `task` 子代理（那是 ADR-0049 的路径）、合奏成员或组曲线程。合奏成员和组曲线程由 [2026-12-23 修订](#修订2026-12-23合奏成员组曲线程与多代理攻坚)放开。

### 2. 生命周期

- 每个外部 agent 会话对应一个 agy 进程，进程常驻到会话被关闭或应用退出。不使用进程池，也不让多个会话共用进程。
- 第一次发消息时启动进程，依次执行 `initialize`、`session/new`（cwd 为会话工作区，`mcpServers` 见第 4 节），然后发 `session/prompt`。agy 返回的 `sessionId` 记进会话元数据。
- 30 秒的探测预算只用于收集模型列表。真实会话的 `session/new` 和 `session/prompt` 没有时长上限。
- 重新打开会话或进程退出后，用 `session/resume` 接回。接不回时如实报错，不把历史重放给新会话。
- 中断用 `session/cancel`，宽限期过后结束进程树，下次发消息时再 resume。
- 本机没有登录时，不在 Nocturne 里代为登录，沿用 ADR-0132 的认证引导。

### 3. 权限

| Nocturne 预设 | agy |
|---|---|
| read-only | `mode = plan` |
| default | `mode = default` |
| auto-edit | `mode = accept-edits` |
| bypass | 进程启动参数 `--dangerously-skip-permissions` |

- guarded 和 smart 没有对应项，外部 agent 会话的预设选择器里不列这两档。
- bypass 是进程级参数。切进或切出 bypass 时重启 agy 进程，再 `session/resume` 接回；其他三档用 `set_config_option` 即时切换。
- agy 发来的 `session/request_permission`：
  - 调用的是 Nocturne 自己经 MCP 提供的工具（按配方声明的前缀识别）时，Nocturne 直接答复允许，因为这些工具执行时还会经过 Nocturne 自己的权限层（第 4 节）。
  - 其他请求显示为 Nocturne 的确认卡片，按钮只列 agy 提供的选项。用户的选择原样回给 agy，不写入 Nocturne 的 Grant 或规则。
- agy 原生工具做的改动不经过 Nocturne 权限层，是否询问由 agy 的模式和它自己的设置决定。这一点写进 `permissions.md`。

### 4. 经 MCP 提供给 agy 的 Nocturne 工具

- Nocturne 提供一个 stdio MCP 服务（由 `nctrn` 的子命令启动），用 ACP 的 `mcpServers` 参数交给 agy。它经本机 RPC 连回 Runtime，只服务这一个会话。每次启动或恢复进程都重新生成鉴权令牌，令牌经环境变量传递，不写进日志。
- 暴露的工具按特性选取：新增特性 `traits.externalAgentExposed: true`，由工具自己声明，不按名字判断。一期应声明的有：
  - `ask_user`
  - 记忆工具组
  - `note_write`
  - `schedule`
  - 会话派发组（`session_*`、`model_list`）
  - Artifact 相关工具
  - `render_html`
- 文件读写、shell、grep、glob、`web_fetch`、`task`、`skill` 等 agy 自带同类能力的工具不暴露。
- 这些工具在 Nocturne 侧照常走完整执行管线：权限、Hooks、`tool.started` / `tool.completed`（见第 5 节）。
- **不能**用 hook、PATH 替换或 `--ide-mcp-port` 劫持来接入。

### 5. 事件与持久化

- ADR-0049 §5 的理由仍然成立：不把 agy 的消息和工具调用伪造成 `message.assistant` 和 `tool.started` / `tool.completed`。
- 新增持久事件 `external.update`，按[事件协议](../protocols/events.md#外部-agent-会话事件)记录 agy 发来的 `session/update`。`session/prompt` 的结果（`stopReason`、`usage`）记为 `external.turn_completed`。用户消息仍用 `message.user`。界面显示、搜索、会话标题等都从这些事件派生（`view.md`）。
- 外部工具成功结算时，Core 收取 ACP 图片块，并从 `read` 调用的 `locations` 读取本地图片。按文件内容识别格式，沿用[原生读图的校验与上限](ADR-0090-image-downscale-tiles.md)，将图片复制到本会话附件目录。读图或保存失败时继续记录工具结果。桌面和手机沿用现有工具图片预览，文本输出照常显示。
- 第 4 节 MCP 工具的执行走 Nocturne 执行器，照常写 `tool.started` / `tool.completed`，并带上对应的 agy `toolCallId`，界面据此合并成一行，不重复显示。
- 外部 agent 会话从不经过上下文构建、压缩、修剪和循环提醒。所有消费事件的模块都要确认，遇到外部 agent 会话时不会误把它当普通会话处理。
- 降级：旧版 Runtime 遇到 `external.update` 返回 `session_log_newer`。不提升 `formatVersion`。

### 6. 功能对照

| 功能 | 状态 |
|---|---|
| 消息、思考、工具调用、diff 显示 | 做，由 `external.update` 渲染 |
| 确认卡片、中断、图片、@文件、重开后继续 | 做 |
| 切换 agy 模型、思考档位、权限预设 | 做（第 1、3 节） |
| 清单面板 | 做。配方声明清单工具名与入参映射（agy 为 `update_steps`） |
| 会话标题 | 做，取 `session_info_update` |
| 用量 | 每轮 token 记入用量统计，费用记 0；上下文条用 `usage_update`。订阅额度见第 12 节 |
| 插话 | 见第 10 节 |
| 提问 | 见第 11 节 |
| 斜杠命令 | 输入框列出 agy 报告的 `available_commands`，原样发给 agy；`/compact`、`/goal` 等由 agy 自己执行 |
| 会话间派发 | 可以作为派发目标；也可以经第 4 节的工具派发出去 |
| 回退、分叉、编辑重发 | 不做，相关入口在外部 agent 会话里隐藏 |
| Code Mode、`task`、合奏、组曲、目标模式、Hooks 对原生工具 | 不适用 |

分叉、技能、执行方式、压缩和只还原文件由 [2026-12-22 修订](#修订2026-12-22分叉技能执行方式压缩与只还原文件)改为可用。合奏成员与组曲线程见 [2026-12-23 修订](#修订2026-12-23合奏成员组曲线程与多代理攻坚)，指挥与协调者见 [2026-12-23 第二次修订](#修订2026-12-23外部模型做指挥与协调者)。

### 7. 客户端

- 桌面端：模型选择器分组、预设选择器的四档、对话渲染、清单面板、输入框斜杠命令。界面上不写任何说明文字。
- 手机端：可查看、发送、插话、回复确认与提问，新建入口在桌面端。
- TUI、CLI：能列出、查看这类会话，不支持新建，也不能在里面发消息。外部提问由桌面、手机和 MCP 桥作答。

### 8. 硬性约束（条款边界）

1. 运行未修改的 agy。不拒绝或关闭它的原生工具，不替换它调用的外部程序，不改它的系统提示。系统提示只能通过 agy 声明的 `systemPrompt.append` 追加。一期什么都不追加，项目说明由 agy 自己读取。[ADR-0153](ADR-0153-assistant-antigravity.md) 第 5 节提议为助理追加说明。
2. 遥测、自动更新等保持 agy 的默认设置，不加 `--disable-telemetry`。
3. 只用 agy 当前登录的那一个账号。不读 agy 的凭据文件，不直连 Google 接口，不轮换账号。
4. 不把其他会话或其他模型的历史灌给 agy（第 1、2 节）。[ADR-0153](ADR-0153-assistant-antigravity.md) 第 3 节提议为助理切换模型增加一处例外。
5. `initialize` 的 `clientInfo` 如实写 Nocturne 自己的名字和版本，不冒充其他客户端。
6. MCP 只经 ACP `session/new` 和 `session/resume` 的 `mcpServers` 参数接入。

### 9. 配方数据

ADR-0132 的受管配方新增可选段 `session`，有这一段的配方才能作为外部 agent 会话。字段包括：

- 模型和思考档位对应的 config option id；
- 预设映射表（第 3 节）；
- bypass 启动参数；
- MCP 工具名前缀格式；
- 清单工具名和入参映射；
- 模型列表的获取方式。

一期只给 `antigravity` 配方写这一段。

### 10. 运行中插话

- 配方 `session.steering: "concurrent_prompt"` 声明后，Turn 运行中的插话以同一会话的另一个 `session/prompt` 发出。没有声明的配方保持原行为，等 Turn 结束后再发。
- 只取 `steer` 与 `session` 两类待发条目，按提交顺序发送。排队条目仍等 Turn 以 `done` 结束。首个 `session/prompt` 发出之前到达的插话，在它发出之后发送。
- 暂存的插话退回队列时，放回仍在队列中的最后一个原前驱之后。原前驱都已离开时放回队首。
- 插话写成 `message.user(steer: true)`，保留附件、`@` 引用、派发与回报字段。一个 Turn 只有一组 `turn.started` 和 `external.turn_completed`。
- Turn 内所有已取出的插话与在途的 `session/prompt` 都收束后，Turn 才结束。收束之后到达的插话走现有空闲路径，开新 Turn。
- 中断只发一次 `session/cancel`，共用一个宽限期。
- 插话请求失败时 Turn 继续，报 `external_steer_failed` 警告，不自动重发。消息留在日志中。
- 插话写入日志后，如果 Turn 在发送前结束，也报 `external_steer_failed` 警告。消息留在日志中，不自动重发。
- 首个请求失败时按原规则以错误结束，同时取消其余在途请求。
- 用量与 `stopReason` 的合并方式：agy 1.5.22 的首个请求提前返回，插话请求到轮末返回最终状态。取最后发出的成功请求的 `stopReason`，用户中断为 `cancelled`。多份用量重叠未核实，取 token 总量最大的一份。
- 命中「等待确认时插话」的处理：等待权限时 agy 返回 `-32603` 并要求先答复权限或提问。插话等 ACP 答复写入连接后发送。

### 11. 提问

- 配方 `session.elicitation: "form"` 声明后，`initialize` 才声明 `clientCapabilities.elicitation.form`，不声明 `url`。
- `elicitation/create` 转为现有的 `question.requested`，经同一个 `QuestionBroker` 等待回复，桌面、手机和 MCP 桥使用现有入口。没有能回答的客户端时回 `cancel`。
- ADR-0032 的题数和选项数上限只约束 `ask_user` 的工具入参，不约束外部表单。
- `QuestionItem` 新增可选字段 `allowText: false`（选项题不接受文字补充）和 `allowAttachments: false`（不接受附件）。缺省时行为不变。表单题一律不接受附件；选项题默认 `allowText: false`。实测配对的 `<field>_other` 可接受自由文字，直接回填越界选项时 agy 未获得答案。独立自由文本表单由通用映射支持，agy 原生工具独立发出该题型未核实。
- 字段映射：

| 表单字段 | 题目 | 回填 |
|---|---|---|
| `string`，无选项 | 自由文本 | 文本 |
| `string` + `oneOf` / `enum` | 单选，显示 title，重名时显示 `title (const)` | const |
| `array` + `items.anyOf` / `enum` | 多选 | const 数组 |
| `boolean` | 单选「是」「否」 | true / false |
| `number` / `integer` | 自由文本 | 数字 |
| 其他类型 | 不支持 | 见下 |

- 题干取 `description`，没有时取 `title`，再没有时取 `message`。多题且 `message` 不等于任何题干时，`message` 放在第一题题干之前。`title` 不超过 12 字符且不等于题干时作 `header`。
- 单选字段与配对的普通字符串 `<field>_other` 都是非必填时合成同一题，选项和「其他」择一填写。任一字段必填时保留两道题，单选题设为 `allowText: false`，配对字段单独显示为自由文本题。多选字段与配对字段合成同一题，选项和「其他」可同时填写。
- 没答的非必填字段不写进 `content`，由 agent 用自己的默认值。必填没答、数字不合法或不满足 `minimum`、`maximum`、`pattern`、`minLength`、`maxLength`、`format`、`minItems`、`maxItems` 时，用同一份表单重新提问。
- 全部拒绝，或必填题被拒绝，回 `decline`。只有非必填题被拒绝时，其余题回 `accept`。
- 含不支持字段的表单，或作用域不是当前会话的请求，回 `cancel` 并报 `external_question_unsupported` 警告。
- 同一会话的多个表单逐个显示。中断、关闭、进程退出时，等待中的请求回 `cancel`。无活动 Turn 时的处理与第 3 节的确认请求相同。
- 结算后写持久事件 `external.question`：`requestId`、`toolCallId?`、`message`、`questions`、`action`、`answers?`。重开会话后由它显示问题与回答。降级行为与第 5 节相同。

### 12. 订阅额度

- 配方 `session.quota: { args, format }` 声明读取命令与输出格式。命令由 Runtime 在临时目录启动，预算 30 秒。`packages/acp` 按 `format` 解析输出，Core 接收归一化的 `groups[{ name, models?, windows[{ label, remainingPercent, resetsAt? }] }]`。
- 只有命令不产生 token 用量、也不新建对话时才声明此项。agy 1.5.18 的 `agy -p /usage --output-format json` 报告空会话 ID、零轮次与零 token，退出码为 0，ACP 会话列表前后相同。
- 两个入口：外部会话的上下文弹层（`session.readExternalQuota`），以及设置 › 外部 Agent 的受管详情（`agents.readExternalAgentQuota({ name })`，不需要打开会话）。后者只认配置存在、已启用且配方声明了 `session.quota` 的 agent，其余返回 `null`。
- 缓存在 Runtime 级，设置页与所有外部会话共用：键为启动命令与环境变量，60 秒内复用，同时发起的读取合并为一次。读取跟随 Runtime 关闭中止；会话关闭只让该会话不再收到结果。配置变化后不再属于已启用 agent 的键被丢弃，在途读取随之中止。
- 弹层打开时读取，弹层打开期间 Turn 结束时，缓存过期则重读一次。详情在进入时、从停用变为启用后各读一次。都没有轮询，失败或没有额度数据时不显示。
- 不写入会话日志，不记录原始输出和账号信息。远程通道不开放。

**修订（2026-12-04）**

- `description` 以 `Models within this group:` 开头时，按逗号提取模型显示名，去掉首尾空白和空项，写入可选的 `models`。`reset_time` 可解析且 UTC 年份大于 1970 时，以 ISO 字符串写入可选的 `resetsAt`。字段缺失或无效时保留额度。`remainingPercent` 保留来源精度。
- `Gemini Models` 归一化为 `Gemini`，`Claude and GPT models` 归一化为 `Claude 和 GPT`，其余组名保留原值。
- 桌面弹层按组分段。当前 ACP 模型显示名与 `models` 逐项完整匹配，忽略大小写。首个匹配组移到最前，其余组保持返回顺序。没有匹配时沿用返回顺序。组内先显示「5 小时」，再显示「每周」，其余窗口保持返回顺序。
- 每个窗口显示四舍五入后的整数剩余百分比，进度条使用次要文字色并按原始比例填充。显示值小于 10% 时，百分比和进度条使用警告色。有效的未来重置时间按本地时区显示，当天省略日期，跨年带年份。
- 新增设置页入口 `agents.readExternalAgentQuota`，缓存从每个会话一份改为 Runtime 级共用，见正文。受管详情在「连接」与「模型」之间按返回顺序每组一张卡片，组内窗口顺序、重置时间、整数百分比、警告色、进度条颜色与读屏名称与弹层相同，规则由弹层与设置页共用一份实现。离开详情或换条目后迟到的结果丢弃；本次应用运行内的上次结果先显示，读到新结果再替换，失败或无数据保留上次结果；停用后立即不显示并丢弃上次结果。

## 后果

- Antigravity 的订阅模型可以在 Nocturne 里合规使用。代价是这类会话不在 Nocturne 循环的掌控范围内，回退、Hooks、权限预设对原生工具都不起作用。
- 新增一种会话类型、三种持久事件和一个 MCP 子命令。将来 Codex、Claude Code 等配方补上 `session` 段即可接入，不改 Core。
- 降级到旧版 Runtime 后，外部 agent 会话无法打开。

## 不做

- 回退、分叉、编辑重发。整段分叉和只还原文件见 [2026-12-22 修订](#修订2026-12-22分叉技能执行方式压缩与只还原文件)。
- TUI、CLI、手机端新建会话。
- Claude Code、Codex 与手写的 ACP 条目仍使用委派和斜杠入口。

## 修订（2026-12-05）：外部 agent 模型进「最近使用」

- Core 在新建外部 agent 会话、空会话经 `setAgent` 转为外部 agent 会话、外部 agent 会话内 `setModel` 切换模型时，均沿用 `provider/model`（`provider` 位写配方名）写入 `recent-models.json`，不改文件格式与 10 条上限，写入失败仍只记诊断、不阻塞操作。
- 桌面端模型菜单的「最近使用」按 recents 顺序同时匹配普通模型与当前已加载的外部 agent 模型（外部条目显示分组名作副文字、进入最近使用后不再在原外部分组重复、同 key 冲突按普通模型处理）；外部会话内仍只列出本 agent 分组。
- 桌面端新会话空状态的默认模型按 recents 顺序在普通模型与外部 agent 模型里一起挑第一个可用项；档位与权限预设沿用选中外部模型时的现有规则，发送后按等价参数建出外部会话。外部分组尚未加载完且排在前面的 recent 可能是外部模型时，模型 chip 保持加载中状态等待外部分组落定，避免先显示普通模型再跳变；用户手动选过模型后外部分组晚到不覆盖。
- `ModelRecoveryCard` 与 TUI `/model`（`scopeRows`）只匹配普通模型清单，自动忽略 recents 中的外部条目；TUI 新会话的默认模型规则不变。

## 修订（2026-12-10）标题旁路与重复更新

- 会话列表通过可重建的旁路显示外部 agent 提供的标题，用户改名优先。已有外部日志的补读规则见[会话列表](../architecture/sessions.md#8-会话列表)。
- 会话写入队列跳过相同标题和相同命令数组的重复更新，重开时以已有的最后一条有效记录为比较基准。事件的读取与归约规则见[事件协议](../protocols/events.md#外部-agent-会话事件)和[会话视图](../protocols/view.md#外部-agent-会话)。

## 修订（2026-12-11）opencode、Oh My Pi 与 Pi

| 配方 | 模型 / 思考配置项 | 预设 | Nocturne MCP 调用的 ACP 工具名 | 清单 | ACP 表单 |
|---|---|---|---|---|---|
| opencode | `model` / `effort` | `read-only` → `mode=plan`，`default` → `mode=build` | 2.5.1 实测为 `execute` | 未声明 | 支持 |
| Oh My Pi | `model` / `thinking` | `read-only` → `mode=plan`，`default` → `mode=default` | 19.4.10 实测为 `bash` | `todo` 接收增量操作，完整清单取 ACP `plan` | 支持 |
| Pi | `model` / `thought_level` | 无 | 无，pi-acp 不透传 MCP | 无已确认映射 | 无已确认支持 |

三个配方从 ACP 配置项读取档位，保留 opencode 的 `default` 与 Oh My Pi 的 `off`、`auto`。Pi 使用 `session/load` 恢复，同一段历史使用 Nocturne 已保存的事件。三家运行中的消息均等当前轮完成后发送。opencode 同一会话只运行一个 prompt。Oh My Pi 的上游插话使用独立 ACP 扩展。Pi 未确认并发 `session/prompt` 语义。权限映射对应的原生工具行为见[权限文档](../architecture/permissions.md#外部-agent-会话)。

四个会话配方的探测收集当前探测会话的 `available_commands_update`，随模型写入 `external-agent-models.json`。`session/new` 返回后最多等 500 毫秒，仍受原探测总时限约束。桌面和手机的新会话补全使用缓存，建会话后用当前工作区的实际列表。探测运行在临时目录，缓存没有工作区技能。

托管配方按清单从当前进程环境读取定位和模型变量，经精简环境传给探测、会话及委派进程。子进程继续继承精简环境中的代理变量。详见[配置文档](../architecture/config.md#外部-agent-配置)。

## 修订（2026-12-13）启动消息、模式同步与工具名

新建或恢复 ACP 连接时，首个 `session/prompt` 发出前收到的 `agent_message_chunk` 不进入会话日志和视图。命令、用量、标题和配置更新照常处理。

opencode 与 Oh My Pi 按 `presetMap` 反查 `current_mode_update` 和 `config_option_update` 中的模式。映射到不同预设时写一次 `session.config_changed` 并更新权限策略。未映射的模式不改预设。Antigravity 沿用原有行为。

opencode 2.5.1 的 `tools.nocturne.*` 出现在 `execute` 的代码中，`todowrite` 插件受功能开关控制，当前实测工具列表未提供它。Oh My Pi 的 `mcp__nocturne_*` 可出现在 `bash` 命令标题中。两家均保留 MCP 注入，均不按前缀自动允许原生工具，亦不解析代码或标题来推断权限。未对 v1 的工具名称作假设。

已知限制是新会话页的思考档位取自探测时的默认模型。部分模型提供的档位不同，例如实测 Flash-Lite 缺少 `xhigh`、多出 `minimal`。会话建立后以对方返回的选项为准。

## 修订（2026-12-22）分叉、技能、执行方式、压缩与只还原文件

用户希望外部 agent 会话少一些不能用的功能。下面几项都留在第 8 节的条款边界内：不改 agy、不读它的凭据、不让 Nocturne 循环调用它的模型，Nocturne 只经 ACP 发消息、调 agy 声明的方法，或者在本机改回自己记录过的文件。

### 实测依据（2026-12-22，agy 1.6.1，临时目录工作区）

- `initialize` 的 `agentCapabilities.sessionCapabilities` 声明 `resume`、`close`、`load`、`list`、`additionalDirectories`、`fork`。
- `session/fork { sessionId, cwd, mcpServers }` 返回新的 `sessionId` 和完整的 `configOptions`。分叉出的会话带着原会话的全部历史，模型和 `mode` 与原会话相同。分叉后两边各自继续，互不影响。
- 两个会话关闭后，另起一个 agy 进程用 `session/load` 接回，回放的历史各自完整，分叉后的内容只在分叉出的会话里。`session/resume` 接回分叉会话没有实测。
- ACP 的 `session/fork` 只能复制整段会话，没有指定位置的参数。agy 的命令里没有 rewind、undo 一类。
- `available_commands` 含 `/compact`、`/grill-me`、`/plan`、`/goal`、`/swarm`，以及用户技能目录里的技能。前五条的描述分别是压缩对话、对齐计划的访谈、执行前先规划、一直运行到目标完成、多 agent 并行；本机技能目录里没有同名技能。它们能否带正文没有实测，其他安装是否都有也没有核实。
- Nocturne 保存 `external.update` 时只去掉图片数据，`diff` 的 `oldText`、`newText` 原样保留。agy 给的是整份文件还是片段没有核实。

### 1. 分叉

- 能否分叉看 agent 自己的声明：`initialize` 的 `sessionCapabilities.fork`。模型探测把这项能力和模型一起缓存进 `external-agent-models.json`，客户端据此决定显示入口，不按配方名判断。
- 只能从最新位置分叉整段会话，且会话空闲时才行。`forkSession` 对外部会话带 `targetSeq` 且不是最新位置时报 `invalid_command`；运行中报 `session_busy`。客户端只在最后一轮显示分叉入口。
- 过程：在源会话的 agy 进程上调 `session/fork`（进程没在运行就先按第 2 节接回），随即在源进程里 `session/close` 分叉出的 agy 会话。Nocturne 照现有分叉复制事件日志，新会话的 `meta.agent` 配方不变，`externalSessionId` 换成分叉返回的 id。新会话第一次发送时在自己的进程里按第 2 节接回，与重开会话相同；`session/resume` 接不回分叉会话时，改用 agent 声明的 `session/load`，回放的更新不写进日志（与 Pi 配方的恢复相同）。
- 任何一步失败都不留下新会话；agy 侧已分叉而 Nocturne 写入失败时，尽力关闭分叉出的 agy 会话。
- 对话回退到中间某条、编辑重发仍然不做。不把历史重放进新的 agy 会话来模拟回退（第 8 节第 4 条）。

### 2. 技能

- 外部会话的输入框同时列出 agy 报告的命令和 Nocturne 的技能。同名时只列 agy 的命令，发出去是斜杠命令。
- 选中 Nocturne 独有的技能时，与普通会话一样把技能正文固定成快照随 `message.user` 落盘，发给 agent 的消息正文是快照块加用户文字。这是用户消息的内容，不改 agent 的系统提示，也不给 agent 装技能目录。
- `installSkills` 仍然跳过外部会话，Nocturne 的 `skill` 工具不暴露给 agent（第 4 节）。

### 3. 执行方式

- 配方新增可选段 `session.workModes`，把 Nocturne 的执行方式映射到 agent 自己的斜杠命令，agy 为 `grill-me` → `/grill-me`、`plan` → `/plan`、`goal` → `/goal`。只声明实测接受后续正文的命令。
- 映射只在当前会话最近一次报告的命令里有这条命令时生效，没有就隐藏这个执行方式。
- 选中已映射的执行方式时，发给 agent 的正文是「命令 + 空格 + 用户文字」。`message.user` 照常带 `workMode`，`body` 记实际使用的命令，界面显示与普通会话相同的模式标签。
- 不做 Nocturne 那一侧的副作用：不切换预设，不设定 Nocturne 目标，不显示「批准计划」和目标行。这些由 agent 自己的命令处理。agent 因此切换了自己的模式时，按配方现有的模式同步规则处理；没有声明同步的配方（Antigravity），预设显示可能与 agent 实际模式不一致，这一点如实记录，不另做猜测。
- 没有映射的执行方式（agy 为多代理攻坚、合奏、Open Artifact）在外部会话里继续隐藏。`/swarm` 与多代理攻坚的语义没有核实，不映射。

### 4. 压缩

- 配方新增可选字段 `session.compactCommand`，agy 为 `/compact`。声明后，外部会话上的 `session.compact` 等价于用户发送这条命令：写一条普通的 `message.user`，作为一轮交给 agent。没有声明时维持原来的 `invalid_command`。
- Nocturne 的上下文构建和压缩仍然不碰外部会话（第 5 节）。

### 5. 只还原文件与每轮改动

- 外部会话的 `rewindTargets` 和 `rewind` 只提供 `mode: "files"`；`conversation` 和 `both` 报 `invalid_command`。客户端只显示「只还原文件」。
- 依据是日志里已有的记录：原生工具 `tool_call_update` 带的 `diff`（`path`、`oldText?`、`newText`），以及 Nocturne 经 MCP 执行的工具照常写的 `tool.started` / `tool.completed`。
- 还原从目标之后最新的一次改动往前逐条撤销：当前文件里 `newText` 必须恰好出现一次，替换回 `oldText`；没有 `oldText` 的新建文件，当前内容等于 `newText` 时才删除。不满足条件的文件记 `skipped`，不猜测。整份 diff 和片段 diff 都按这一条规则处理，所以不依赖 agy 给的是哪一种。
- 只认会话工作区（含当前工作树）和经 ACP `additionalDirectories` 交给 agent 的目录以内的文件。范围外的 diff（例如 agent 写在自己数据目录里的计划文件）不列进每轮改动，也不还原，按 `other` 计入未追踪调用。
- 没有 diff 的改动类原生工具（命令执行、网络等）按 ACP `kind` 计入未追踪调用和 `untrackedByKind`，与普通会话的口径相同。
- `turnChanges` 与 `rewindTargets` 共用这份计算，外部会话因此也显示每轮改动。
- 还原后写 `session.rewound(mode = "files")`。普通会话靠 Context 的 note 告诉模型文件已还原；外部会话没有 Context，改为在其后第一次发给 agent 的消息前附同一条说明。说明只进发送内容，不写进 `message.user` 的正文。`session.rewound` 之后已有 `message.user` 的，视为已经附过。

### 6. 配方与文档

- 配方 `session` 段新增 `workModes`、`compactCommand`。分叉由 agent 声明决定，不进配方。opencode、Oh My Pi、Pi 按各自实测补充，未实测的不声明。
- 需要同步：`sessions.md`（外部 agent 会话、回退与每轮改动）、`view.md`、`events.md`（`message.user.workMode` 在外部会话里的含义）、`rpc.md`（`forkSession`、`rewind`、`compact` 对外部会话的限制）、`apps/desktop.md`（含手机端段落）和 `site-docs/`。

## 修订（2026-12-23）合奏成员、组曲线程与多代理攻坚

用户希望合奏成员和组曲线程也能用外部 agent 的模型，并让外部会话里的多代理攻坚交给 agy 自己的 `/boost`。下面几项仍留在第 8 节的条款边界内：成员和线程是普通的外部 agent 会话，Nocturne 只经 ACP 发消息，合奏和组曲的工具照第 4 节经 MCP 提供。

### 实测依据（2026-12-22，agy 1.6.1，握手不发 prompt）

- `available_commands` 含 `/boost`（描述为调用 Boost 多 agent 编排处理复杂任务）和 `/teamwork`（描述为调用一组 agent 自主处理大型项目）。本机技能目录里没有同名技能。两条命令能否带正文没有实测。

### 1. 范围

- 合奏成员和组曲线程可以是外部 agent 会话。指挥（Maestro）和组曲协调者不可以：合奏期间指挥要去掉改文件的工具，协调者靠线程干活，而 agy 的原生工具无法关闭，改它又违反条款（第 8 节）。这一限制由[第二次修订](#修订2026-12-23外部模型做指挥与协调者)取消。
- `task` 子代理仍走 ADR-0049，不变。
- 第 1 节「外部 agent 会话只能是顶层会话」改为：只能是顶层会话、合奏成员或组曲线程。外部会话的 `meta.parent` 只能是常驻成员的形式（`callId` 为 `ensemble:` 或 `suite:` 前缀）。

### 2. 创建

- `ensemble_add_member`、`ensemble_change_model`、`thread_start` 的 `model` 额外接受已启用配方的外部模型，标识与模型选择器外部分组相同。工具说明里的可选模型清单列出这些模型，不写价格。不在清单里的仍报 `invalid_input` 并列出全部可选项。
- 组曲的 `threadDefaults.model` 同样可以是外部模型。指挥和协调者的模型选择器不列外部分组。
- `effort` 按配方的思考档位处理，档位不在该模型报告的选项里时报 `invalid_input`。
- `preset: "explore"` 与外部模型同时给出报 `invalid_input`，因为 agy 的原生工具不能限制成只读。
- 成员和线程的权限预设沿用父会话的预设，按第 3 节映射到 agy 的模式。
- `isolated` 时 `session/new` 的 `cwd` 是成员或线程的工作树路径；组曲线程的 `workspace` 同理。

### 3. 经 MCP 提供的工具

- 成员会话的 MCP 服务除第 4 节的工具外，再提供该成员自己的 `ensemble_post`，隔离成员再加 `ensemble_checkout`。线程不另加工具，组曲范围的 `memory_read` 已在第 4 节之内。
- 这些工具在 Nocturne 侧照常走执行管线，权限请求与普通成员相同，汇总进指挥视图的 `awaitingPermissionMembers`。agy 原生工具的权限请求也按成员的确认冒泡处理。
- 成员和线程的系统说明（合奏的成员守则、组曲线程的任务）作为第一条消息的正文前缀发给 agent，写进 `message.user`，不改 agent 的系统提示。

### 4. 投递与状态

- 留言照常写成带 `ensemble` 字段的 `message.user`，正文同样用 `<ensemble-post>` 包装后发给 agent。成员运行中到达的留言按第 10 节处理：声明了 `concurrent_prompt` 的配方作为插话发出，否则等本轮结束。`forcePaused` 的语义不变。
- 成员状态由外部会话的 Turn 生命周期给出：`turn.started` 为 `working`；`external.turn_completed` 正常结束为 `waiting`，出错为 `paused` 并带 `pauseError`，用户中断与普通成员相同。`toolActivity` 取当前 `tool_call` 的标题。
- 组曲线程每轮结束的 `<thread-report>` 取本轮最后一条 agent 消息的文本，状态规则与普通线程相同。
- 隔离成员和线程每轮结束照常做工作树检查点，`apply_subagent_changes` 不变。

### 5. 切换模型

- 同一配方内切换模型和档位用 `session/set_config_option`，与第 1 节相同。普通模型与外部模型之间、不同配方之间切换报 `invalid_input`，成员或线程保持原模型。

### 6. 生命周期

- 每个外部成员和线程各自一个 agy 进程，与第 2 节相同。移除成员、合奏结束、线程标记完成时 `session/close` 并结束进程；重新打开线程时按第 2 节接回。
- 重启后按需接回，与普通成员和线程相同；错过的留言照常补成暂停。
- 外部成员和线程的分叉、回退按 2026-12-22 修订：只能从最新位置分叉，回退只还原文件。指挥回退到 `ensemble.created` 之前结束合奏，外部成员的进程随之关闭。

### 7. 多代理攻坚

- agy 配方的 `session.workModes` 增加 `fugue` → `/boost`，前提与 2026-12-22 修订第 3 节相同：实测接受后续正文才声明，且只在当前会话报告的命令里有 `/boost` 时生效。实测不接受正文时不映射，如实记录。
- `/teamwork` 不映射到合奏。合奏的成员、留言板和权限冒泡都在 Nocturne 一侧，`/teamwork` 是 agy 内部的编排，界面看不到成员；两者语义不同。`/swarm` 维持不映射。

### 8. 文档

- 需要同步：`sessions.md`（外部 agent 会话一段）、`subagent.md`（合奏与组曲成员）、ADR-0089 与 ADR-0097 的修订行、`tools.md`（成员 MCP 工具）、`view.md`、`apps/desktop.md`（含手机端段落）、`apps/tui.md` 和 `site-docs/`。

## 修订（2026-12-23）外部模型做指挥与协调者

上一次修订不让外部模型做指挥和协调者，理由是 agy 的原生工具关不掉，它可能不派活、自己改文件。用户了解这一点后决定放开，接受它偶尔自己动手。

### 实测依据

- agy 调用 MCP 工具有两种形式：直接调用 `mcp_<server>_<tool>`，或者调用 `call_mcp_tool`，在入参 `ServerName`、`ToolName`、`Arguments` 里指明目标。已有会话日志里两种都出现过，后一种也调用过 Nocturne 的会话 MCP 服务。
- 正文第 3 节的自动放行只识别第一种。2026-12-22 用 agy 1.6.1 核对合奏成员时，`ensemble_post` 弹出了 agy 的确认，没有自动放行。很可能就是第二种形式造成的，当时的原始请求没有保留，实现时要先核实。

### 1. 范围

- 外部 agent 会话可以做合奏指挥和组曲协调者。
- 指挥、协调者和合奏成员都要靠 Nocturne 的 MCP 工具工作，配方没有 `mcpServerName` 的（目前是 Pi）不能担任，不列进对应的选择和清单，直接指定时报 `invalid_input`。组曲线程靠每轮自动汇报，不受这条限制。

### 2. 原生工具

- 照正文第 8 节第 1 条，不关闭、不拒绝 agy 的原生工具，也不自动拒绝它的改文件请求。只在说明里要求它把改文件的活交给成员或线程。
- 它自己改文件时，确认、每轮改动和只还原文件都与顶层外部会话相同。

### 3. 启动合奏

- 空闲的顶层外部会话可以选「合奏」。前提条件与普通会话相同，不看 agent 报告的命令，也不发斜杠命令。
- 发给 agent 的正文是用户文字加 `<work-mode name="ensemble">` 说明块，与普通会话一样随 `message.user.workMode` 固定成快照。说明块按外部会话改写：不说改文件工具已停用，改为要求它不自己改文件；提到 Nocturne 没有提供给它的工具时，换成它自己的同类能力。

### 4. 经 MCP 提供的工具

- 指挥在合奏期间增加全部指挥用的 `ensemble_*` 工具和 `apply_subagent_changes`。协调者增加 `thread_*` 工具和 `apply_subagent_changes`，组曲范围的记忆工具已在正文第 4 节之内。
- 只在担任这个角色时提供。平时的顶层外部会话、成员和线程的工具列表不变。
- 合奏开始或结束会改变工具列表。进程还在运行时，在发送下一条消息之前重启进程并接回原会话，与进出 bypass 相同。不依赖 agent 处理 MCP 的 `tools/list_changed`。合奏在一轮中途结束时，这一轮剩下的时间里再调用这些工具，返回错误。
- 工具说明里的模型清单以进程启动时为准。清单过时的，由执行时的校验报错并列出当前可选项。

### 5. 自动放行

- 正文第 3 节的识别增加 `call_mcp_tool` 这种形式，格式写进配方数据，不按配方名写分支。只有 `ServerName` 等于本会话的 MCP 服务名、并且 `ToolName` 在当前提供的工具里，才算 Nocturne 的工具；其他服务的调用照常询问。
- 同一识别也用于把 agent 的工具调用与 Nocturne 的执行记录对应起来，界面合并成一行。

### 6. 角色说明

- 协调者的说明（组曲概况、说明、协作规则）放在第一条消息的正文前面，写进 `message.user`，不改 agent 的系统提示。线程名单不随每轮更新，由它调用 `thread_list` 查看。
- 组曲的名称、目标、说明或工作区改过之后，下一条消息重新附上协调者说明。
- 经 Nocturne 执行 `/compact` 之后，下一条消息重新附上当前角色的说明。agent 自己触发的压缩 Nocturne 不知道，角色说明可能被压缩掉，这是已知限制。
- 斜杠命令要保持在正文最前面。带映射执行方式的消息，角色说明放在「命令 + 空格 + 用户文字」之后；用户直接输入 agent 已报告的斜杠命令时不附说明，留到下一条普通消息。

### 7. 投递

- 发给指挥的留言、安静提醒和发给协调者的 `<thread-report>`，照常写成带对应标记的 `message.user`，包装和界面显示不变。
- 运行中到达的按正文第 10 节处理：声明了 `concurrent_prompt` 的配方作为插话发出，否则等本轮结束。
- 空闲判定、安静提醒和重启后补成暂停的规则，与普通指挥和协调者相同。

### 8. 模型

- 组曲的协调者会话还是空的时候，模型选择器列出外部分组，选中后按正文第 1 节设定配方。`createSuite` 的 `model` 也接受外部模型。
- 协调者开始对话后，以及合奏期间，外部会话只能在同一配方内切换，普通会话不能换成外部模型。
- 建成员和开线程没给模型时，照常沿用指挥或协调者的模型。沿用到的是外部模型而 `preset` 为 `explore` 时，报 `invalid_input`。

### 9. 回退、分叉与客户端

- 外部会话只能还原文件，不能回退对话，所以不能靠回退结束合奏，由指挥调用 `ensemble_end` 或用户结束。
- 从最新位置分叉外部指挥，新会话不带合奏。协调者仍不提供分叉。
- 手机、TUI 和 CLI 沿用正文第 7 节的边界：手机可以发送，新建在桌面端；TUI 和 CLI 只能查看外部指挥和协调者会话。

### 10. 文档

- 需要同步：`sessions.md`（外部 agent 会话）、`subagent.md`（合奏与组曲）、`permissions.md`（自动放行）、ADR-0089 与 ADR-0097 的修订行、`tools.md`、`view.md`、`rpc.md`、`apps/desktop.md`（含手机端段落）、`apps/tui.md` 和 `site-docs/`。

## 修订（2026-12-22）外部模型操作内置浏览器

用户希望外部 agent 会话也能操作面板里的内置浏览器。浏览器的工具、标签归属、接管和安全边界以 [desktop-browser.md](../protocols/desktop-browser.md) 为准，这里只写外部会话的差别。

### 实现前的状态（2026-12-22 核对代码）

- 桌面端的外部会话打开时已经连接内置浏览器来源并申请根会话绑定，但它的工具没有声明 `externalAgentExposed`，所以不在正文第 4 节的清单里。
- 普通会话每轮开始会等 MCP 启动完成，再应用暂存的工具。外部会话的轮次没有这一步。
- 会话 MCP 服务只把 `modelContent` 的文字交给 agent，工具结果里的图片不传。

### 1. 范围

- 只放开内置浏览器的全部工具。电脑操控、Gmail 与 Google 日历（[ADR-0149](ADR-0149-google-connection.md)）和用户自己配置的 MCP 服务器仍不提供。
- 顶层外部会话、外部指挥与协调者、外部合奏成员和组曲线程，与同样位置的普通会话一致：普通会话有浏览器工具的，外部会话也有。
- 沿用「设置 › 浏览器 › 模型操作网页」这一个开关，不另设。没有这个来源的环境（TUI、CLI）不提供。
- 配方没有 `mcpServerName` 的（目前是 Pi）不提供。`task` 委派的外部 agent（ADR-0049）不在本次范围。
- 不关闭 agent 自带的网页或浏览器工具，也不要求它优先用哪一个（正文第 8 节）。

### 2. 提供工具

- 能否提供由运行时来源声明，包装时变成 `traits.externalAgentExposed`。只采信内置来源的声明，用户、项目、插件和宿主的 MCP 服务器写了同样的标记也忽略。不按服务器名或工具名写分支。
- 工具名沿用普通会话的 `mcp__desktop_browser__<tool>`，权限主体、规则、Grant、Hook 和界面显示因此都相同。
- 会话开启了 MCP 按需加载时，浏览器工具仍逐个提供给 agent，不经 `mcp_search`、`mcp_call`。
- 启动 agent 进程之前先等浏览器来源就绪并应用工具，等待规则与普通会话相同。只等内置来源，不等用户配置的服务器。没有就绪时照常启动，本次不带浏览器工具；之后就绪的，在发送下一条消息之前重启进程并接回，与工具列表变化的现有处理相同。
- 来源短暂断开时不撤下工具，也不重启进程，调用返回错误。

### 3. 权限与执行

- agent 为这些工具发来的 `session/request_permission` 按正文第 3 节自动放行，是否询问由 Nocturne 的权限层决定，各预设的结果与普通会话相同。同一次调用不出现两次确认。
- 调用者信息（会话、轮次、调用）由 Nocturne 填写，不采信 agent 传来的值。标签归当前会话所有，接管、交回、对话框、下载拦截和五个标签的上限不变。
- 没有正在进行的轮次时，浏览器调用一律拒绝。中断之后迟到的调用不能再操作网页。
- agent 同时发出多个调用时，声明不能并行的工具依次执行。
- 等用户确认的时间不由 Nocturne 计入工具超时。agent 自己的 MCP 超时先到时，这次调用按取消处理，不再操作网页。

### 4. 截图

- 会话 MCP 服务把工具结果里的图片按 MCP 的 image 内容和文字一起交给 agent。对所有提供给外部 agent 的工具生效，不为浏览器特判。
- 上限沿用现有的 MCP 图片规则（单张 5 MiB、边长 8000 px、每次最多 4 张、合计 8 MiB），不缩放，保证按截图坐标点击仍然准确。
- 图片照常存成会话附件，`tool.completed` 记引用。agent 把同一张图片随工具结果回传时，界面只显示一份。
- Nocturne 不知道外部模型能不能看图，图片一律提供。`read` 的文字快照不依赖看图。

### 5. 实测要求

- agy、opencode、Oh My Pi 逐个用真实程序测：打开网页、读取、点击、输入、截图、中断、用户接管。截图要确认模型真的看到了内容，不能只看调用成功。
- 某一家收不到图片时，仍提供其余工具，并把限制写进 `site-docs/`。某一家完全不能用时，在配方数据里关闭，不按配方名写分支。
- 没有实测的不写成支持。

### 6. 文档

- 需要同步：`desktop-browser.md`、`mcp.md`、`tools.md`、`sessions.md`（外部 agent 会话）、`permissions.md`、`apps/desktop.md` 和 `site-docs/`（外部 Agent 与面板两页）。

### 确认记录

2026-12-22 用户确认：外部 agent 会话可以操作内置浏览器，电脑操控先不放开。

## 修订（2026-12-25）等用户确认与工具加载

> 状态：提议，待用户确认。

给助理测 Antigravity 模型时发现两个现有缺陷，用户随后又发现聊久了的会话不会主动画内嵌页面。三个问题影响所有 Antigravity 会话。

### 实测依据（2026-12-25，agy 1.6.4，临时目录）

- agy 的 [MCP 文档](https://antigravity.google/docs/mcp)写明每次工具调用默认限时 3 分钟。Nocturne 的工具在执行中等用户确认或回答，满 180 秒时 agy 发来 `notifications/cancelled`，确认卡片随之失效。直接加载工具时，模型接着又调用了一次，等于再弹一张卡。
- 经 ACP 传入的 MCP 服务改不了这个限时：在服务条目、它的 `_meta`、会话的 `_meta` 里写 `timeoutSeconds` 都不生效。每 20 秒发一次进度通知也不续时。MCP 服务发起的表单被 agy 直接取消，不转给 ACP 客户端。
- agy 调用 Nocturne 的工具之前，先发 `session/request_permission`，里面有工具名和完整入参，直接调用和 `call_mcp_tool` 两种形式都是如此。这个请求等 4.5 分钟和 40 分钟后再答复允许，调用都照常成功，过夜没有测。`default`、`accept-edits` 和 `plan` 模式都会发，带 `--dangerously-skip-permissions` 启动时不发。
- 用 `accept-edits` 模式启动，由客户端对 agy 的每个权限请求自动答复允许，与带 `--dangerously-skip-permissions` 启动对比：新建、改名和删除文件，在工作目录外写文件，运行命令，用子代理写文件，结果相同。Nocturne 工具的确认仍然收得到。
- agy 默认按需加载工具，把每个工具的说明写进 `~/.gemini/antigravity-cli/mcp/<服务名>/`。这个目录按服务名共用，后启动的会话工具较少时，会删掉前一个会话的说明文件（实测 19 个变成 5 个）。
- 按需加载时，模型聊了几轮、又读过几个技能之后，就想不起 Nocturne 的工具。重放一段六轮的对话，最后一句是「状态栏画一下看看效果」：按需加载 3 次都用文字线框代替，直接加载 3 次都调用 `render_html`。按需加载加一句追加的系统提示也是 3 次都画；同一句写进 MCP 服务的 `instructions` 没有作用，agy 只把它存成文件。
- `_meta.antigravity.eagerMcpServers` 让工具直接出现在模型的工具声明里，不写文件。它有总量上限，超出的工具被静默丢掉：40 个约 1500 字符的工具剩 37 个，60 个约 4000 字符的剩 15 个，合计都在 5.5 万字符以上。

### 1. 在权限请求阶段执行

- agy 为 Nocturne 的工具发来 `session/request_permission` 时，正文第 3 节原来是立即答复允许，等 MCP 调用到达后再执行。改为收到请求就用其中的工具名和入参开始执行，结束后再答复允许，随后到达的 MCP 调用直接取这次的结果。等用户确认或回答的时间不再受 agy 的工具限时影响。
- 能否提前执行仍按正文第 3 节和 2026-12-23 第二次修订第 5 节的识别判断。识别不出 Nocturne 工具的配方（opencode、Oh My Pi）维持原来的流程，它们的限时没有实测。
- 每次调用只执行一次，日志里只有一对 `tool.started` / `tool.completed`，`callId` 用请求里的 `toolCallId`。权限、Hook、并发和轮次检查与原来相同。
- MCP 调用按工具名对应已有的结果，同名的有多个时再用入参区分。有待取结果时不重新执行，避免重复开会话或建任务。
- 用户拒绝、规则拒绝和执行失败时，也答复 agy 允许，由 MCP 返回 Nocturne 的结果。对 agy 答复拒绝会让这一轮直接结束，模型没有机会说明原因。
- 中断、进程退出时取消执行中的调用，没有被取走的结果丢弃，日志里的记录保留。
- 执行期间 agy 认为自己在等权限，所以运行中到达的用户消息和回报要等执行结束才能发出，与正文第 10 节「等待权限」的处理相同。
- 没有先发权限请求的调用（用户在 agy 自己的设置里放行了这个工具）按原来的流程执行，仍有 3 分钟限时。

### 2. `bypass` 的实现方式

- `bypass` 不再带 `--dangerously-skip-permissions` 启动，改为 agy 的 `accept-edits` 模式，由 Nocturne 的权限层对 agy 原生操作的每个请求答复「允许一次」，不显示卡片。用户看到的效果不变。
- 原因是带这个参数时 agy 不发权限请求，第 1 节用不上，而 `bypass` 下建定时任务、定时轮次写记忆和提问仍然要等用户。
- 进出 `bypass` 因此不用重启进程。用户在 agy 设置里写的拒绝规则会生效。
- agy 自己的提问不自动回答。中断后和没有进行中的轮次时到达的请求，照旧取消。
- opencode、Oh My Pi 没有 `bypass` 映射，不受影响。

### 3. 直接加载工具

- 启动或接回 Antigravity 会话时声明直接加载 Nocturne 的 MCP 服务，键名写进配方数据。代价是工具说明每轮都随请求发送，助理的 19 个工具约多 2000 token。不追加系统提示，正文第 8 节第 1 条不变。
- 工具说明合计超过 4 万字符时不声明，维持按需加载，避免工具被丢掉。

### 4. 文档

- 需要同步：`sessions.md`（外部 agent 会话）、`permissions.md`（预设映射、自动放行）、`site-docs/outside-agents.md`。
