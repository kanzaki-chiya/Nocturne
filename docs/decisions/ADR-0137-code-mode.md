# ADR-0137：Code Mode（实验）

> 状态：已接受（2026-12-01） ｜ 相关：[tools.md](../architecture/tools.md)、[tool-api.md](../protocols/tool-api.md)、[permissions.md](../architecture/permissions.md)、[events.md](../protocols/events.md)、[context.md](../architecture/context.md)、[config.md](../architecture/config.md)、[ADR-0067](ADR-0067-mcp-tool-search.md)、[ADR-0090](ADR-0090-image-downscale-tiles.md)、[ADR-0098](ADR-0098-memory.md)

## 背景

Claude Code（v2.1.323 起，实验）和 OpenCode 都提供了 Code Mode：模型不再逐个请求 Read、Edit、Bash，而是写一段 JavaScript，在代码里调用工具、并行发起调用、用上一次的结果驱动下一次，最后只把需要的部分返回给模型。两家的共同点：

- 代码里的每次工具调用仍按各自的权限规则判定，界面上仍显示为普通工具调用。
- 开启后，可被代码调用的工具不再直接列给模型；关闭后恢复为直接工具。

Nocturne 要提供同样的能力，作为设置里的实验开关，可以随时打开或关闭。

## 决定

### 1. 开关

- 全局 `settings.json` 用户级专用字段 `experimental: { codeMode?: boolean }`，缺省 `false`。经 `describeSettings` / `updateSettings` 以 `experimental.codeMode` 键读写，`effective` / `saved` 为 `"true"` / `"false"`，传 `null` 删除保存值。做法与 `memory.global` 相同：不参与 `config.json` 与项目配置合并，项目配置中出现时忽略，非法类型单独警告并忽略。`RuntimeConfig.codeModeEnabled?()` 返回生效值，未实现视为 `false`。细节见 [config.md](../architecture/config.md)。
- 生效时机：每个适用会话在 **Turn 开始时**读取当前值，本 Turn 内不变。切换后，已打开会话的下一个 Turn 即按新模式装配工具。
- 适用范围（一期）：顶层交互主会话，包括合奏指挥和组曲指挥。子代理、合奏成员、组曲线程（常驻子会话）、定时任务会话、外部 agent 会话（`meta.client.kind === "agent"`）和非交互运行一律不受开关影响，照旧使用直接工具。适用与否在会话装配时按会话元数据确定一次。

### 2. 工具 `execute`

开启时，适用会话在本 Turn 的模型工具视图里加入内置工具 `execute({ code: string })`：

- `code` 作为 **async 函数体**执行，用 `return` 返回结果；返回值按 JSON 序列化（字符串原样），`console.log` 等输出按顺序收集，两者合成模型可见结果（都为空时为「[代码已执行，没有输出]」）。结果走 [tools.md](../architecture/tools.md) 第 4 节既有的结果预算与落盘。`output` 为 `{ calls }`（嵌套调用次数）。
- 代码里通过 `tools.<名字>(input)` 或 `tools["<名字>"](input)` 调用目录中的工具，返回 `Promise<{ status, content, output?, error?: { code: string } }>`：`status` 即 `tool.completed.status`，`content` 是该调用**未经结果预算截断**的完整模型可见文本（落盘上限内），`output` 是结构化输出。嵌套调用失败（权限拒绝、输入无效、超时、未知工具等）不抛异常，以 `status` 表达。非 `ok` 时透传 `tool.completed.error.code`（如有）。
- 代码抛错、或在没有在途工具调用时仍等待一个永不结算的 Promise（运行环境没有定时器与事件，代码已无法推进），以 `error(code="code_error")` 结算并附错误信息与已收集的输出。
- `execute` 自身没有权限主体，不触发确认；它能做的事全部经由嵌套工具调用完成。
- 声明 `mutates: true`（可能经嵌套调用改变状态）、`fileEffects: "none"`（文件改动由嵌套调用各自记录检查点、计入回退与本轮改动，`execute` 不重复计为未追踪调用）、`concurrencySafe: false`、`codeCallable: false`，以及 `abortGraceMs` = 执行器默认宽限的两倍加 1 秒（中断后先等在途嵌套调用按各自宽限结算）。
- 工具说明（description）用中文写明用法、运行环境限制与目录。

### 3. 工具目录

- 目录取**本会话当前的工具池**（已按会话类型、预设、组曲等规则过滤之后，并按当前模型的 `editTool` 筛选），不是注册表全集。会话不能用的工具，代码里同样不能用。
- 以下工具不进目录，开启 Code Mode 后仍直接列给模型：
  - `execute` 自身；
  - 声明 `needsUser` 的工具（如 `ask_user`）；
  - 声明 `spawnsSubagent` 的工具（如 `task`）；
  - 声明 `pinResult` 的工具（结果需要单独钉在上下文中，如 `skill`、`todo_write`、`note_write`）；
  - 声明 `traits.codeCallable: false` 的工具。凡结果由 Agent Loop 或 Turn 直接读取、或依赖「这是模型发起的调用」语义的工具，都必须声明它。接收大段原文参数、嵌套进代码会多一层转义的工具也可声明。内置工具包括 `execute`、`history_read`、`history_search`、`update_goal`、`switch_worktree`、子会话的 `finish`（理由见 [tool-api.md](../protocols/tool-api.md) 第 1 节），以及 `apply_patch`（直接接收补丁原文，省去 JavaScript 字符串的额外转义）。
- 排除只看特性（`isCodeCallable`），不按工具名判断。
- 目录中的工具不再直接列给模型，它们的名字、description 和 inputSchema（紧凑 JSON）写进 `execute` 的 description。目录在 Turn 开始生成，Turn 内的 MCP 边界（[ADR-0086](ADR-0086-mcp-steer-boundary.md) 的 prepareTurn 与插话后边界）应用之后重新生成；合奏工具的装卸本身发生在 Turn 边界，下一 Turn 的目录自然随之变化。
- 嵌套调用的执行器只能查到当前目录里的工具；模型侧工具视图的 `list()` 仍含全池，Turn 收尾照常按 `finishTurn` 清理每个工具。
- `mcp_call` 等代理工具（`traits.dispatch`）在代码里照常可用，执行时仍按 ADR-0067 解析目标工具（目标工具对象由代理直接交给执行器，不经目录查找）。

### 4. 嵌套调用的执行

- 每次嵌套调用都走完整的 `ToolExecutor.execute` 管线：查找、校验、PreToolUse Hook、权限主体、权限闸门（含审查、Grant、确认卡片）、`tool.started`、执行、PostToolUse Hook、`tool.completed`。工具实现和权限层不知道自己是否被代码调用。
- 执行能力经注入接口 `CodeToolInvoker` 交给 `execute`（与 `SubagentLauncher` 同一手法，tools 层不依赖 session）：Runtime 用会话执行环境为每次嵌套调用组装 `ExecutionScope`（带 `parentCallId`），交给只认目录工具的执行器；嵌套调用读写子目录时与 Agent Loop 一样补读子目录指令（[ADR-0118](ADR-0118-subdir-instructions.md)）。
- 嵌套调用的 `callId` 为 `<execute callId>-n<k>`，`k` 从 1 起按代码发起顺序编号。
- **并发**：遵守入口工具的 `concurrencySafe`。声明为并发安全的调用可同时执行；其他调用独占执行，开始前等待正在执行的调用全部结束，执行期间新的调用排队（按到达顺序）。MCP 按需入口见 [2026-12-03 修订](#修订2026-12-03)。
- **中断**：Turn 中断时，终止代码运行环境，所有已开始的嵌套调用按既有中断语义结算，最后结算 `execute`。每个 `tool.started` 仍恰好对应一个 `tool.completed`。Turn 收尾与恢复修复补结算时同样嵌套在前、所属 `execute` 在后（`settlementOrder`）。嵌套权限确认选择「拒绝并停止」时，Runtime 在该调用结算为 `denied` 后中断 Turn。
- **不设时长、调用次数上限**。纯计算的死循环必须能被中断（见第 5 节）。
- 嵌套调用返回的图片附件按调用顺序并入 `execute` 结果的附件，受 [ADR-0023](ADR-0023-image-input.md) 既有上限约束（每次请求的图片上限在上下文构建时执行）。

### 5. 运行环境

- 代码在 **WebAssembly 隔离的 JavaScript 引擎**中运行：`quickjs-emscripten-core` 0.32.0 加单文件变体 `@jitl/quickjs-singlefile-mjs-release-sync` 0.32.0（QuickJS 编译为 WebAssembly 并内嵌在 mjs 中，均为 MIT，登记于 `THIRD-PARTY-NOTICES.md`）。不使用聚合包 `quickjs-emscripten`：它会把全部引擎变体一并打进产物；单文件变体让打包只多一个自包含的 worker 文件。不使用 `node:vm`：它不是安全边界，逃逸即可绕过权限层。
- 引擎运行在 `node:worker_threads` 的 worker 中（与 ADR-0090 图片处理同一做法），工具调用经消息往返由主线程执行。中断时主线程直接终止 worker，因此纯 CPU 死循环也能停下。worker 入口 `code-worker` 与 `image-worker` 一样独立打包（`packages/core` 的 tsdown 入口、`bundle-nctrn` 输出 `code-worker.mjs`，随 npm 包与桌面资源分发）。
- 运行环境不暴露任何宿主能力：没有文件系统、进程、网络（不提供 `fetch`）、`import`/`require`（不提供模块加载器）、定时器。只有 `tools`、`console` 和语言内置对象；`tools` 与 `console` 为冻结、不可改写的全局量，宿主桥接函数只留在引导脚本的闭包里。工具输入与结果只以 JSON 文本跨越边界。网络访问只能经 `web_fetch` 等工具，从而受权限层约束。
- 引擎堆设上限（默认 512 MiB），超出时以 `tool_failed` 结算；worker 异常退出同样以 `tool_failed` 结算。这是资源保护，不是时长或步数限制。

### 6. 事件与上下文

- 嵌套调用照常写 `tool.started` / `tool.completed`，新增可选字段 `parentCallId`（所属 `execute` 调用的 `callId`）。等待确认时的 `permission.requested` 同样带 `parentCallId`，并带工具名 `name`（嵌套调用没有模型流式参数，客户端要在 `tool.started` 之前给等待确认的行命名、归组）。这样权限、检查点与回退、改动统计、用量和界面不需要另走一套。
- 嵌套调用不是模型发起的调用，**不得**作为工具调用或工具结果进入模型请求。所有消费 `tool.started` / `tool.completed` 的模块逐一判断如何对待 `parentCallId`，至少包括：上下文构建（`build.ts`，否则产生孤立工具结果）、历史回读与搜索、L1 修剪、摘要、循环提醒、清单提醒、目标检查、视图归约、回退计数。归纳如下（逐文件清单见实现报告）：
  - **跳过**：会话折叠不把嵌套结果折成历史条目（因此 L1 修剪、L2 摘要输入、`history_read` 都看不到它们）；步骤边界计算、`history_search`、重复调用保护、清单久未更新提醒都不计嵌套调用。
  - **照常**：权限、检查点与回退计数、本轮改动、用量、目标核对的证据输入、后台任务、页面与作品派生、跨会话搜索、对外进度。
  - **登记与结算**：嵌套调用在 `tool.started` 时登记为未结算（它们不在 `message.assistant.toolCalls` 里），补结算先于所属 `execute`。
  - **归组**：共享视图 `ToolEntry.parentCallId`；新嵌套行排在所属 `execute` 及其已有嵌套行之后。
- 新增持久事件 `session.code_mode { enabled: boolean }`：适用会话在 Turn 开始时，若本 Turn 模式与该会话上一次记录不同（首次开启也算），在 `turn.started` 之前先写这条会话级事件。按全部事件折叠，回退不撤销，从未开启过的会话不写。用途：重放时知道每个 Turn 模型看到的是哪套工具；旧版 Runtime 遇到未知事件类型返回 `session_log_newer`，不会把嵌套调用当成模型调用、组出错误请求。不提升 `formatVersion`。
- 关闭后历史中的 `execute` 调用与结果原样保留在模型可见历史中，与合奏工具卸载后的历史处理一致：上下文构建按历史条目投影，不按当前注册的工具过滤。

### 7. 客户端

- 桌面端「设置 › 常规」新增分组「实验」，一行「Code Mode」加开关。不写任何说明文字。
- 对话中 `execute` 显示为一行工具行，标签「运行代码」，参数位是代码首个非空行，展开后显示代码（等宽、超过 10 行折叠）与输出。它的嵌套调用作为普通工具行缩进显示在其下，确认卡片照常出现。
- TUI、CLI、手机端一期不加开关，只要求嵌套调用按普通工具行正确显示、不重复、不错位：手机网页与安卓共用桌面的对话渲染；TUI 与 CLI 把嵌套行缩进两格；ACP 把每个嵌套调用平铺为独立的 `tool_call`。

## 后果

- 对话类、批量类任务的工具往返和中间结果进上下文的量减少；模型写错代码时会多一轮。
- 新增一个 WebAssembly 依赖和一个 worker 文件（`code-worker.mjs`），每次 `execute` 起一个 worker 并实例化引擎。
- 所有 `tool.*` 事件消费者都要理解 `parentCallId`；漏处理的模块会把嵌套调用当成模型调用。这是本 ADR 实现的主要风险，靠逐模块清单和测试兜住。新增消费者时同样要判断。
- 降级到旧版 Runtime 后，开过 Code Mode 的会话无法恢复（`session_log_newer`）。
- 本次实现已在 Windows 实测。现有 macOS CI 会运行 Core 测试，但本分支未运行该流水线，Linux 也尚未实测。单文件变体是纯 WebAssembly 加 JavaScript，不含原生二进制。

## 不做（一期）

- 会话级单独开关、子代理及其他会话类型。
- 代码里调用 `ask_user`、`task` 等排除在目录之外的工具。
- 审查与 `smart` 预设按整段代码判定。嵌套调用逐个判定，不改。

## 实现中对草案的修订

1. `execute` 增加 `fileEffects: "none"`、`codeCallable: false` 与加长的 `abortGraceMs`（第 2 节）。草案只写了 `mutates: true`；不声明 `fileEffects` 会让每次 `execute` 都被回退与本轮改动计为一次未追踪调用，而它的文件改动已由嵌套调用逐个记录。
2. `permission.requested` 也带 `parentCallId`，并加可选 `name`（第 6 节）。草案只给 `tool.started` / `tool.completed` 加字段；但确认发生在 `tool.started` 之前，缺这两项时客户端无法把等待确认的嵌套行放到所属 `execute` 下，也只能用 callId 当行名。
3. 依赖由「`quickjs-emscripten`」具体为 `quickjs-emscripten-core` + 单文件同步变体（第 5 节），理由见该节。
4. 增加「等待永不结算的 Promise」的失败结算（第 2 节）。运行环境没有定时器与事件，这种代码永远无法推进；不结算就要靠用户中断。
5. 明确嵌套调用的 `callId` 格式、Turn 收尾与恢复修复的结算顺序、目录在 Turn 内 MCP 边界后重新生成（第 3、4 节）。
6. 三平台实测要求已完成 Windows，macOS 和 Linux 验证尚未完成（见「后果」）。

## 修订（2026-12-03）

1. `mcp_call` 按第 4 节的入口并发规则独占执行，覆盖 Turn 内重连才出现目标的情况。按需入口的区别见 [ADR-0067](ADR-0067-mcp-tool-search.md#2-代理调用按目标工具执行)。
2. `/context` 与模型请求使用同一工具视图，空闲时按当前开关预览。缓存与 MCP 边界规则见 [context.md](../architecture/context.md#11-describecontext-的会话级缓存)。
3. 非 `ok` 的 `execute` 在至少发起一次嵌套调用时将调用摘要追加到结果末尾。按发起顺序列出状态变更与未成功的调用，含工具名、限长的原始参数与最终状态（`error` 带错误码）；已解析的代理按目标工具名、参数及 `mutates` 判断。只读成功仅计数，排队取消显示「未执行」，执行后取消显示 `cancelled`。摘要超限时优先保留未成功的调用，再从最新的成功状态变更选取，报告两类省略条数。摘要随正常失败和宽限期内的中断结果进入模型历史。父执行超过中断宽限期仍按通用取消结算。嵌套返回值见第 2 节。

## 修订（2026-12-03，二）

`apply_patch` 声明 `codeCallable: false`。开启 Code Mode 时，具备 `apply_patch` 编辑能力的模型仍直接调用它，补丁原文无须再嵌入 JavaScript 字符串。`shell`、`edit`、`write` 及其他工具沿用原有目录规则。代价是应用补丁后立即运行命令需要两次工具调用，无法写在同一段代码里。已有会话历史中的嵌套 `apply_patch` 记录原样保留。

下表来自同一模型、同一思考强度的实现会话日志，两组的任务不同。

| 指标 | 嵌套在 `execute` 中（4 个会话） | 直接调用（7 个会话） |
|---|---:|---:|
| `apply_patch` 完成次数（不含权限拒绝） | 264 | 206 |
| 补丁格式错误 | 7 | 0 |
| Hunk 未命中 | 12 | 2 |
| 读取后文件已变化 | 7 | 8 |
| 其他错误 | 1 | 1 |

在补丁交给工具之前就发生的代码错误未计入，例如补丁原文中的 `${config.name}` 被外层模板求值。Hunk 未命中有多种原因，读取后文件变化与转义无关。两组数据反映日志中实际观察到的结果，任务差异限制了对额外转义影响的判断。
