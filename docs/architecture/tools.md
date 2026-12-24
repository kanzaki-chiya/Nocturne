# 工具运行时（Tools）

> 状态：已接受 v0.3 ｜ 前置阅读：[overview.md](overview.md) ｜ 接口契约：[tool-api.md](../protocols/tool-api.md) ｜ 权限：[permissions.md](permissions.md)

顶层会话提供 `session_list`、`session_read`、`model_list`、`session_start`、`session_send`、`session_interrupt`、`session_answer` 和 `session_respond_permission`。助理还可[整理会话](../protocols/tool-api.md#整理会话)。派发立即返回，目标结束或等待确认时通过回报送达；详见 [ADR-0136](../decisions/ADR-0136-session-dispatch-tools.md)。

[ADR-0081](../decisions/ADR-0081-session-worktree-switch.md) 将项目目录与当前执行目录分开：每次调用组装 scope 时读取 `ExecutionEnvironment.currentDirectory()`，用于工具、相对路径、git、Hook 及外部 agent；配置和发现仍取项目目录。切换后 `fileIndex()` 和 `resolveFiles()` 以映射后的当前目录为根，保证文件面板选中项与执行相对路径一致；从未切换的会话保留原来的工作区根行为。

## 1. 原则

- 工具是一等公民：每个工具独立定义、独立注册、有输入 schema、声明自身特性、返回结构化结果。
- **运行时与工具实现分离**：Tool Runtime 负责注册、校验、权限、调用、中断、超时、结果归一化和生命周期事件；具体工具只负责"做这件事"。
- Agent Loop 只调用 `ToolExecutor.execute(call, ctx)`，从不按工具名分支；所有工具差异都通过 `ToolDefinition` 的声明表达。

## 2. 结构

```text
tools/
├── Tool Runtime
│   ├── registry     注册、查找、导出模型可见的工具规格
│   ├── executor     执行管线（第 3 节）
│   ├── budget       结果大小预算与截断
│   ├── image        图片文件头识别与尺寸解析（sniffImageMime / parseImageSize，纯函数）
│   └── attachments  AttachmentStore：图片附件的会话内落盘与按 sha256 校验的读回（第 4 节）
└── builtin/         read、write、edit、grep、glob、shell、task、web_fetch 等
```

内置工具与 MCP 工具（`packages/mcp`，见 [mcp.md](mcp.md)）、将来的插件工具走完全相同的注册接口和执行管线，没有特权通道。`task`（子代理，Phase 6）同样如此：它是普通 `ToolDefinition`，启动子会话的能力经 `SubagentLauncher` 接口注入，见 [subagent.md](subagent.md)。

## 3. 执行管线

```text
execute(call, ctx):
  1. 查找      registry.get(call.name)
               不存在 → 结果 error(code="unknown_tool")，列出可用工具名，交给模型自我修正
               若工具声明 traits.dispatch(input)（ADR-0067 §2）：先校验代理工具顶层输入，再解析为目标工具与目标输入
               （支持异步与中断信号；目标不在本会话工具池 → error(code="unknown_tool")，附可用服务器列表）；后续步骤 2–8 全部按目标工具执行
  2. 校验      按 inputSchema 校验并规范化输入（方言按根 $schema：2020-12、2019-09，
               其余按 draft-07，未识别的 $schema 忽略后按 draft-07 编译）
               失败 → error(code="invalid_input")，附带校验信息（代理调用时附带目标工具 inputSchema）
               schema 本身无法编译 → 该工具跳过本地校验（诊断 tool.schema_unsupported
               记一次），由工具自身校验；不因此结束 Turn
  2.5 PreToolUse Hook   见 hooks.md 第 3 节（代理调用传目标工具名与目标输入）：deny → permission.resolved(source:"hook")
                        + error(code="hook_denied")；ask 记入第 5 步的合并（强制确认，
                        不经 Grant/--yes 提升）；updatedInput 替换输入并重新走第 2 步校验；
                        无 allow（此点在主体解析前运行）
  2.6 输入预检  可选 tool.validateInput(input)：纯函数（无 I/O），作用在 Hook
               修改后的最终输入上；返回错误说明 → error(code="invalid_input")，
               不请求权限、不发 tool.started（tool-api.md 第 1 节）
  3. 权限主体  requests = tool.permissionSubjects(input, scope)   # 纯函数：本次调用会碰到什么
  4. 解析资源  subjects = platform.resolve(requests)               # 唯一做 I/O 的准备步骤：真实路径
               解析失败（如权限不足无法访问父目录）→ error(code="resource_unavailable")
  5. 权限      decision = permissionGate.check(subjects, signal) # 闸门实现位于 permission/
               deny → error(code="permission_denied")，附理由与用户反馈
               ask  → 先过 PermissionRequest Hook（hooks.md 第 6 节）；无回答则
                      先经 Hook 与 smart 审查，仍 ask 时发出 permission.requested，等待客户端回复（可被中断）
  6. 开始      emit tool.started（含解析后的 subjects 与权限决定，代理调用写 target: { name, input }），写入成功后才继续
  7. 执行      tool.execute(input, ctx)，ctx.subjects = 已批准的解析结果，携带 AbortSignal 与超时
               生效超时：工具声明 inputTimeoutMs: true 或 maxTimeoutMs，且 inputSchema 声明整数 timeoutMs
               时，输入正整数覆盖默认值（仅有 maxTimeoutMs 时封顶）；否则取可选
               traits.timeoutMs，无值时不启动执行器计时器
               （tool-api.md 第 1 节）。执行器计时器只是兜底，取生效值 + 1s 余量，
               让工具自带计时器（launcher、connector、spawn、callTool）先触发、
               给出更具体的超时说明；工具不响应 signal 时才轮到执行器结算
               工具抛出的异常 → error(code="tool_failed")；超时 → error(code="timeout")
  7.5 PostToolUse Hook  见 hooks.md（代理调用传目标工具名与目标输入）：feedback 追加进 modelContent（参与第 8 步预算）
  8. 归一化    按结果预算截断模型可见内容；保留结构化输出供客户端渲染
  9. 完成      emit tool.completed（持久化，name 保持模型原始调用名），返回 ToolResult
```

要点：

- 每个工具调用无论在哪一步结束，都**必须**产生恰好一个 `tool.completed`，这是模型请求中工具调用与结果能够配对的前提。调用以 Runtime 分配的 `callId` 标识。
- 权限在第 5 步由执行器统一处理，工具实现拿到执行机会时权限已经确定。工具不能自己弹确认，也不能跳过这一步。资源解析与权限求值的分工见 [permissions.md](permissions.md) 第 4 节。
- 会修改文件的工具在写入前重新解析目标路径，与 `ctx.subjects` 中批准时的结果不一致时返回 `resource_changed`，不写入。
- 枚举类工具（grep、glob）不跟随符号链接，并用 `ctx.permissions.check` 过滤每个结果条目，只保留求值为 allow 的条目，省略数量写入结果。
- Hooks 插入点：PreToolUse 位于第 2、3 步之间（可以拒绝或修改输入，修改后重新校验），PermissionRequest 在第 5 步 ask 分支内，PostToolUse 位于第 7、8 步之间。Hook 输出是建议——只能收紧（`deny`/`ask`/`updatedInput`/`feedback`/`block`），唯一放宽 `ask` 的点位是 `PermissionRequest`（看到解析后的主体），且越不过 `deny`；完整语义与信任规则见 [hooks.md](hooks.md)。**未配置 Hooks 时管线行为与事件序列和 Phase 4 完全一致**。

## 4. 结果预算

模型可见的工具输出必须有界：

- 每个工具声明 `maxModelChars`（默认 30,000 字符，约 7,500 token）。超出时保留开头与结尾，中间替换为"已省略 N 字符"的说明。
- 结构化 `output`（供客户端渲染，例如 diff、退出码）与模型可见的 `modelContent` 分开；前者也有独立上限（`maxOutputChars`，默认 100,000 字符，工具可在 `traits` 中显式覆盖），防止事件与日志膨胀。
- **完整输出落盘**：`modelContent` 因超预算被截断时，执行器把截断前的完整文本写入附件文件，模型可见内容中注明文件路径，可用 `read` 按需查看：
  - **截断说明**：模型可见内容末尾的说明写明总字符数与总行数、预算、保留的头尾字符数、被省略的行号范围（行号按完整输出的换行计，与 `read` 一致）、落盘路径，以及可直接使用的 `read` 参数（`offset=<起始行>`、`limit=<行数>`）；落盘不可用时说明未保留。`skill` 的正文超过预算时，在结果开头（不会被截掉的位置）先给出正文总长与 `<技能目录>/SKILL.md` 的读法。
  - 位置：`<sessionsDir>/attachments/<sessionId>/<callId>.txt`（`sessionsDir` 来自 `RuntimeOptions`，默认 `<NOCTURNE_HOME>/sessions`；不写入被操作的仓库）；文件随会话数据一起由用户管理，运行时不做自动清理。
  - 落盘本身有上限（默认 1 MB）：再大的输出只写头部并在文件末尾注明截断，避免无限写盘。
  - 落盘写失败时降级为普通截断（模型可见内容注明未落盘），不影响 `tool.completed` 的结算。
  - `tool.completed` 增加可选字段 `spillPath`（落盘文件的绝对路径，兼容新增）；客户端据此显示"输出已截断，完整内容在 \<path\>"，模型可见的 `modelContent` 中同样注明路径与预览。
  - 权限协同：所有预设都内置 `read <sessionsDir>/attachments/<sessionId>/** → allow`（[permissions.md](permissions.md) 第 6 节），**只放行当前会话**的落盘目录——读其他会话的附件仍走正常权限求值。
- **文件附件**（[ADR-0072](../decisions/ADR-0072-file-attachments.md)）：`AttachmentStore.saveFile` 在同一会话目录保存 `file-<n>.<ext>`，独立编号、串行保存、冲突让号；扩展名取 label 最后一段，只保留小写 `[a-z0-9]` 至多 10 字符。原名仅存于引用。严格 UTF-8 且不含 NUL 的文件记录行数，空文件为 0 行、末尾换行不另计一行；其余无 `text`。文件读回沿用字节数与 sha256 校验。事件只保存 `FileAttachment`，正文仅追加引用说明，不内联字节。入口统一校验单个 20 MiB、每条最多 10 个附件（图片文件合计）。
- **图片附件**（[ADR-0023](../decisions/ADR-0023-image-input.md)、[ADR-0090](../decisions/ADR-0090-image-downscale-tiles.md)）：`ToolResult.attachments` 携带的图片字节由执行器经 `AttachmentStore` 落盘到**同一目录** `<sessionsDir>/attachments/<sessionId>/`，用户提交的 `attachments` 也由 Core 落盘（`source: "paste"`）。原图文件名 `img-<n>.<ext>`（`n` 从该目录已有文件的最大编号续起，并发保存串行化、撞名让号）。非 `mcp` 来源且满足处理条件（大于 3.5 MB、任一边超 8000 px、或长边超 2576 px 且长短比超过 2576/768）的 PNG/JPEG/WebP 在 `node:worker_threads` 中经 `@jsquash` WebAssembly 解码、铺白底并缩小或切段（最多 8 段、重叠 64 px）编码为 JPEG `img-<n>-<k>.jpg`（单段不超 3.5 MB），记录在原图 `ImageAttachment.processed` 中；worker 单工串行、空闲 10 秒自动退出，中止或异常时终止 worker 并删除全部半成品；`mcp` 来源跳过处理以保留像素坐标。事件与历史只写 `ImageAttachment` 引用（events.md 第 4 节），字节绝不进事件。读回时校验 sha256，文件缺失或不符按缺失处理。会话级字节缓存以 sha256 为键，按总字节数做 64 MB LRU；淘汰后再次读取文件并重新校验。附件存储按会话独立：子会话使用自己的 `sessionId` 目录与实例（index.ts / subagent.ts 各建一份，挂在 `ExecutionEnvironment.attachments` 上）。保存失败的语义见 [tool-api.md](../protocols/tool-api.md) 第 3 节；字节如何进入模型请求见 [context.md](context.md) 第 3 节。

## 5. 超时、中断与并发

- 工具可声明默认超时；`inputTimeoutMs: true` 或 `maxTimeoutMs` 配合 `inputSchema` 整数 `timeoutMs` 声明允许输入覆盖，`maxTimeoutMs` 只对有限工具封顶。`task` 默认不设超时，显式输入 > profile > Runtime 配置；`shell` 的输入超时仍由其自带计时器实现，执行器不读取。读取规则见第 2 节第 7 步。
- 中断信号来自 Turn 的 `AbortController`。工具应尽快停止；超过宽限期后执行器放弃等待并记为 `cancelled`（默认 2000ms，工具可用 `traits.abortGraceMs` 声明更长的宽限期（`shell` 为 17000ms，覆盖 Windows 进程树终止的上限））。`shell` 尝试终止整个进程树（Windows 与 POSIX 的实现不同，由 `platform` 负责）；Nocturne 自身异常退出时子进程是否随之结束不作保证，见 [sessions.md](sessions.md) 第 6 节。
- **各平台进程树终止**：Windows 用 `taskkill /pid <pid> /T /F` 终止整棵树，`kill()` 等 taskkill 结束（上限 15 秒，超时或失败时至少收回根进程）——它自己启动就要约 2 秒（见下方实测记录），不能当成瞬时操作；POSIX 在 `spawn` 时以 `detached: true` 使子进程成为进程组组长，用 `kill(-pid, SIGKILL)` 整组终止。正常中断与主进程被强杀是不同场景；后者对 MCP 服务器的已知限制见 [mcp.md](mcp.md) 第 4 节。
- 工具声明 `concurrencySafe`。MVP 串行执行所有调用；以后可以并行执行连续的 `concurrencySafe` 调用，不需要修改工具。Code Mode 的嵌套调用已按此特性调度（见第 5.1 节）。

外部会话的 MCP 调用也按 `concurrencySafe` 调度。只有正在处理消息的轮次能发起调用。排队时中断、MCP 客户端取消请求或断开连接时，等待中的调用退出，执行中的调用收到中止信号。权限等待见[外部会话权限](permissions.md#外部-agent-会话)。

会话 MCP 服务从执行器记录的附件加载原图，按 [MCP 第 6 节](mcp.md#6-调用与结果映射)的图片预算返回 `image` 块。文字裁剪不占图片预算。同一轮里，agent 通过 ACP 图片块或原生读图回传相同字节时，沿用 `tool.completed` 的图片，不再保存第二份。

### 5.1 Code Mode（实验）

设置开关 `experimental.codeMode` 打开后（[config.md](config.md)），顶层交互主会话（含合奏指挥、组曲指挥）在每个 Turn 开始时改用内置工具 `execute({ code })`：工具池里可被代码调用的工具不再直接列给模型，而是以名字、description 与紧凑 inputSchema 写进 `execute` 的 description；模型写一段 async 函数体，在 WebAssembly 隔离的 QuickJS 引擎（`node:worker_threads` worker）里用 `await tools.<名字>(input)` 调用它们。每次嵌套调用经注入的 `CodeToolInvoker` 交给 `ToolExecutor.execute` 走完整管线（Hook、权限主体、闸门与确认、检查点、事件），事件带 `parentCallId`。目录排除只看特性：`needsUser`、`spawnsSubagent`、`pinResult` 与 `codeCallable: false` 的工具照旧直接列出。具备 `apply_patch` 编辑能力的模型直接调用 `apply_patch`，省去补丁原文在 JavaScript 字符串中的额外转义。完整决定、并发、中断与运行环境见 [ADR-0137](../decisions/ADR-0137-code-mode.md)。

`execute` 的嵌套调用按入口工具的 `concurrencySafe` 排队，`mcp_call` 独占。失败或中断后，已发起调用的摘要最多 4,000 字符（含标题），追加到 `modelContent` 末尾，落在默认结果预算的尾部保留段内。调用选择和状态见 [ADR-0137 修订](../decisions/ADR-0137-code-mode.md#修订2026-12-03)。

## 6. 内置工具（MVP）

会话技能目录非空时注册 `skill({ name, arguments? })`，返回正文、真实目录和第一层最多 50 个文件；非 mutating、可并发、声明 `pinResult: true`，重复加载与摘要后重载规则见 [skills.md](skills.md) 第 3 节。

| 工具 | 作用 | 副作用 | 关键约定 |
|---|---|---|---|
| `read` | 读取文本文件与 PNG、JPEG、GIF、WebP 图片，支持起始行与行数 | 无 | 带行号输出，默认至多 2000 行，且受 28,000 字符预算约束——按整行截止，末尾注明已读到第几行、其后还有几行、用 `offset=<下一行>` 继续（不交给执行器截掉中间一段）；单行超过预算时截断该行并注明；记录"已读状态"（路径、修改时间、内容哈希，完整且 ≤64KB 时附原文；只记录实际返回的部分）；图片约定见下 |
| `web_fetch` | 抓取公开网页、文档与图片 | 无 | 按主机申请 network 权限；HTML 转 Markdown；请求与结果约定见下 |
| `write` | 创建或整体覆盖文件 | 写文件 | 覆盖已存在的文件前必须在本会话读过它，且文件自读取后未被外部修改；`output` 携带 `path`、`created`、`lines`，有变化时附 `diff`（含新建） |
| `edit` | 精确字符串替换 | 写文件 | `old` 必须在文件中唯一出现（或显式 `replaceAll`）；同样要求先读且未过期；未命中只诊断、不写入；`output` 返回 unified 风格 `diff` 供客户端显示 |
| `apply_patch` | Codex 式多文件补丁（ADR-0035） | 写文件 | 只在 `capabilities.editTool` 为 `apply_patch` 的模型上暴露（取代 `edit`/`write`），开启 Code Mode 时仍是顶层工具；先读后写与过期检测同 `edit`；全部文件算完才写盘，中途失败回滚已写文件；`output.files` 逐文件给出 `op`/`movedTo?`/`diff?` |
| `grep` | 按正则搜索文件内容 | 无 | 优先使用 ripgrep；遵守 `.gitignore`；不跟随符号链接；结果逐条经权限过滤；数量有上限 |
| `history_read` | 按 seq 回读当前会话有效历史的原文 | 无 | 含完整工具调用组，按 `maxChars` 分页，返回 `nextSeq` |
| `history_search` | 按关键词搜索当前会话的有效历史 | 无 | 忽略大小写，按 seq 降序返回，支持 `before` 与 `limit` |
| `glob` | 按模式匹配文件路径 | 无 | 遵守 `.gitignore`；不跟随符号链接；结果逐条经权限过滤；按修改时间排序；数量有上限 |
| `shell` | 执行非交互式命令 | 执行命令 | 指定工作目录与超时；合并输出流并截断；返回退出码；shell 与进程树终止见下 |
| `task` | 启动一个子代理会话执行独立任务（Phase 6） | 运行一个受控子 Turn | 输入 `task`/`preset`/`tools`/`outputSchema`/`timeoutMs`；受限工具集、独立上下文、继承或收紧的权限；结果上限与落盘走第 4 节既有路径；完整契约见 [subagent.md](subagent.md) |
| `todo_write` | 完整替换当前会话任务清单 | 只改变会话派生状态 | 输入最多 20 项的完整 `items`；空数组清空；无文件、配置或网络 I/O。输入与结果契约见 [tool-api.md](../protocols/tool-api.md)，状态来源见 [sessions.md](sessions.md) |
| `note_write` | 增删当前会话持久笔记（[ADR-0095](../decisions/ADR-0095-session-notes-board-read.md)） | 只改变会话派生状态 | 输入 `{ add?, remove? }` 至少一项非空，先删后加并重排 `1..N`；单条 ≤ 500 字符（允许换行，禁控制字符）、合计 ≤ 8000 字符、不限条数；失败原子；声明 `pinResult` 与足以容纳合法最坏结果的 `maxModelChars`/`maxOutputChars`（各 256,000 字符）。输入与结果契约见 [tool-api.md](../protocols/tool-api.md)，状态来源见 [sessions.md](sessions.md) |
| `ask_user` | 需要用户拍板时暂停并提问（ADR-0032） | 无 | 输入与结果契约见 [tool-api.md](../protocols/tool-api.md)；等待经临时事件 `question.requested` 与会话命令 `respondQuestion`（[events.md](../protocols/events.md) 第 3、7 节）；声明 `needsUser`，子代理可选池按特性排除 |
| `render_html` | 将自包含的单文件 HTML 图表存为会话附件并在当前回复内嵌沙箱渲染，支持按图表多版本更新（[ADR-0088](../decisions/ADR-0088-inline-html.md)、[ADR-0109](../decisions/ADR-0109-page-versions.md)、[ADR-0125](../decisions/ADR-0125-open-artifact-replaces-cadenza.md)） | 仅写会话附件，不改工作区 | 新建 `{ title, html, images? }`、更新 `{ page, html \| edits, title?, images? }`（单行标题 ≤ 80 字符、UTF-8 HTML ≤ 256 KiB；`edits` 按序精确替换上一版且每条 `old` 须唯一命中；始终以 `"inline"` 渲染，拒绝 `display: "panel"`、跨会话 `<sessionId>/<page>` 及指向当前会话历史面板页的 `page` 更新，均返回 `invalid_input`；`page` 由 Core 分配 `page-<n>`、版本号从 1 递增；`images` 至多 20 个本地图片路径，替换后整页 ≤ 8 MiB）；本会话落盘附件目录由权限层 `read` 规则放行，不带 `images` 时无权限主体；声明 `mainSessionOnly`，仅对顶层交互主会话开放；页面自带浅色/深色 CSS 变量（宿主仅下发深浅色与兼容层变量），可从 cdnjs 加载精确版本的资源，`fetch` 等连接仍禁止，见 [ADR-0112](../decisions/ADR-0112-page-cdn.md)。注：原 `list_pages`、`reply_page_comment` 与跨会话面板编辑已在 [ADR-0125](../decisions/ADR-0125-open-artifact-replaces-cadenza.md) 第一批清退 |
| `schedule` | 列出、创建、修改、暂停、删除定时任务（ADR-0064） | 写 `schedules.json`，不改工作区文件 | 见下方；声明 `mutatesSchedule`，定时会话与子代理按特性排除 |

`history_read` 与 `history_search` 在各类会话的内置工具池中常驻，两个工具均声明 `mutates: false`、`fileEffects: "none"`、`concurrencySafe: true`，无权限主体，结果可参与 L1 修剪。Runtime 通过 `ToolContext.history` 提供当前会话的读取能力，tools 层独立于 session。输入与结果见 [tool-api.md](../protocols/tool-api.md#5-示例示意)，压缩与回读规则见 [ADR-0133](../decisions/ADR-0133-context-recall.md)。

顶层后台功能开启时另注册 `apply_subagent_changes({ id, mode?: "clean" | "3way", expectedHead?: string })`，声明 `mutates`，以改动文件的 `edit` 主体记录检查点；成功并回按有效事件判断，回退后允许再次并回。传入可选 `expectedHead`（完整 commit SHA 或至少 7 位十六进制前缀）时，要求目标当前待并回提交头与之匹配，不符或格式非法时以 `invalid_input` 拒绝且不改工作区，省略时保持原行为（见 [ADR-0089 2026-11-24 修订](../decisions/ADR-0089-ensemble.md#修订2026-11-24验证结论绑定版本与按必验项汇报覆盖)）。完整 Git 与冲突语义见 [ADR-0075 §5](../decisions/ADR-0075-worktree-isolation.md#5-交付与合并)。

主会话的目标为 active 时另注册 `update_goal({ status: "met" | "blocked", checklist?: { item, evidence }[], reason? })`（[ADR-0076](../decisions/ADR-0076-work-modes.md) §4.2）：在 Turn 边界与续跑时按目标状态装卸；`met` 须有至少一项、证据非空的清单，`blocked` 须有原因，否则 `invalid_input`；目标此刻已不是 active 时同样以 `invalid_input` 结算。无权限主体，`mutates: false`、`fileEffects: "none"`，写入由目标模块完成（`session.config_changed.goal`），`tool.completed.output` 保存清单与证据。

[外部指挥与协调者](subagent.md#外部指挥与协调者)分别增加指挥的 `ensemble_*` 和协调者的 `thread_*` 工具，两者都增加 `apply_subagent_changes`。结束合奏立即撤销，旧进程调用已撤销的工具会收到错误。

[外部常驻会话](subagent.md#外部常驻会话)沿用会话 MCP 工具。成员额外提供绑定当前身份的 `ensemble_post`，隔离成员再提供 `ensemble_checkout`。线程不增加合奏工具，`memory_read` 保留组曲作用域。

合奏（Ensemble）期间，指挥会话与未移除的普通成员会话（含 `explore` 只读成员）另挂载只读工具 `ensemble_read({ from?, mention?, query?, before?, limit? })`（[ADR-0095](../decisions/ADR-0095-session-notes-board-read.md) §2）：读取控制器内存中的留言板与成员名单，不读文件、不新增持久事件，无权限主体，`mutates: false`、`concurrencySafe: true`、不声明 `pinResult`（一次性查询结果可被 L1 正常修剪）。`limit` 默认 20、最大 50（由工具自身约束返回帖子条数），`before` 取编号严格小于它的命中帖按升序返回并附 `hasMore`；开头固定完整返回当前未移除成员名单（名字、状态、是否独立工作树、任务书三段）与命中帖子的完整原文。`output` 另附概览全文与修订号（[ADR-0131](../decisions/ADR-0131-ensemble-overview-board.md) §1，未写入概览的旧合奏缺省）。由于帖子正文、任务书三段及成员人数均无固定上限，工具声明 `maxModelChars`/`maxOutputChars` 为 `Number.MAX_SAFE_INTEGER` 以免执行器截断正文或丢弃结构化 `output`。成员被移除后拒绝调用，合奏结束或回退后随其他合奏工具一并卸载且不再可用；重启恢复在合奏仍 active 时继续保留。输入与结果契约见 [tool-api.md](../protocols/tool-api.md)。

指挥会话另挂载 `ensemble_overview`（[ADR-0131](../decisions/ADR-0131-ensemble-overview-board.md) §1）：指挥显式维护合奏概览（目标、检查点、有序工作线与任务四态）的增量更新工具。输入按 ID upsert 工作线/任务并支持删除与插入位重排；全部校验（负责人在场、帖号引用存在、必填字段、插入位与归属可解析）在控制器内一次收集，失败零写入；通过后追加**单条** `ensemble.overview_updated` 持久事件，控制器与 `SessionView` 归约共用同一个增量应用纯函数。`base` 乐观并发防止基于过期状态的覆盖；规范化输入的 SHA-256 指纹随事件持久化，完全相同的重试在重启前后都被识别为幂等成功、不重复追加事件。`mutates: false`、`concurrencySafe: false`（与其他合奏工具一致：变更经持久事件生效），无权限主体；合奏结束后调用被拒，最后一次接受的快照保持只读。输入与结果契约见 [tool-api.md](../protocols/tool-api.md)。

长期记忆工具组 `memory_read({ scope, name })`、`memory_write({ scope, name, description, type, content })` 与 `memory_delete({ scope, name })`（[ADR-0098](../decisions/ADR-0098-memory.md) §2、§4）按会话元数据由 `core/index` 在会话装配时按需挂载：交互顶层会话、合奏指挥与组曲指挥（含 `suite` 范围）挂载全套读写删；合奏成员、组曲线程（`suite` 范围）、外部 agent 会话（`meta.client.kind === "agent"`）、定时任务会话与非交互运行只挂载 `memory_read`；一次性 `task` 子代理不挂载。三个工具均不接收路径参数，只读写 `<NOCTURNE_HOME>/memory/` 下对应已开启范围的 `<name>.md`；除[助理定时轮](assistant.md)的记忆写删外，`permissionSubjects` 返回空数组，`memory_write`/`memory_delete` 声明 `mutates: true, fileEffects: "none", concurrencySafe: false`（不计入检查点与回退），`memory_read` 声明 `mutates: false, concurrencySafe: true`。`scope` 仅接受当前会话可用且在 `settings.json` 中启用的范围，非法或未启用时输入校验以 `invalid_input` 报错并列出可用范围。

组曲（Suite）指挥会话（[ADR-0097](../decisions/ADR-0097-suites.md) §3.3）在装配工具时按 `traits.editTool !== undefined` 过滤掉文件编辑工具（`edit`/`write`/`apply_patch`），按 `traits.spawnsSubagent === true` 过滤 `task`，保留只读工具、`shell`、后台命令、`apply_subagent_changes`、`todo_write`、`ask_user`、`skill`、MCP 工具与记忆工具组，并额外注册 `thread_start`、`thread_send`、`thread_list`、`thread_read`、`thread_resolve`（均声明 `mutates: true, fileEffects: "none", concurrencySafe: false`，除只读的 `thread_list`/`thread_read` 外；全部无权限主体）。组曲线程不注册 `task`、`thread_*` 与写删记忆工具。

另有只在**子会话**注册表中出现的 `finish` 工具：子代理用它提交结果结束 Turn（[subagent.md](subagent.md) 第 2 节）；它不是内置工具表的成员。

### `schedule`

[助理](assistant.md)按本轮来源筛选这个工具，并单独注册 `notify_user`。

契约见 [ADR-0064](../decisions/ADR-0064-scheduled-tasks.md) 第 7 节。动作 `list` / `create` / `update` / `pause` / `delete`，任务字段与存储里的定义一致。`list` 无权限主体；其余动作各声明一个 `schedule` 主体，`target` 为 `动作:任务名`（`create` 用名称，其余用 id），`detail` 为多行纯文本。全部交互式预设（含 `bypass`）默认要确认，规则见 [permissions.md](permissions.md) 第 6 节。

普通会话的工具说明写明三点：每次运行都在新会话里，看不到当前对话；运行所需的背景要写进 `prompt`；无人值守时需要确认的操作会被拒绝。调度器没在这个进程里运行时，工具照常读写 `schedules.json`，结果里注明「定时任务只在桌面端打开时运行」。

`traits` 为 `mutates: true`、`fileEffects: "none"`（不计入回退与本轮未追踪改动）、`concurrencySafe: false`、`mutatesSchedule: true`。定时任务发起的会话在注册工具时按 `mutatesSchedule` 排除它；子代理的可选池同样按该特性排除（[subagent.md](subagent.md) 第 6 节）。读写经 `ToolContext.schedule` 注入，tools 不依赖 schedule 模块；环境没注入时以 `schedule_unavailable` 结算。字段不合法以 `invalid_input` 结算并带出错字段，不写入。

"先读后写"与过期检测防止模型基于过时内容覆盖文件，是低成本、高收益的保护。`read` 与用户 `@文件` 在记录已读状态时同时保存内容哈希（sha256）与条件原文：完整读取且文件 ≤64KB 时保留原文（每会话最多 50 份，按最久未用淘汰，其余只留哈希）；部分读取、大文件只留哈希。状态保存在运行时内存中，会话恢复后需要重新读取或重新引用。判定细则（`edit`、`write`、`apply_patch` 共用 `guardWritable` 同一判定）：

- 写入工具以 `ctx.subjects` 中已批准的**解析后路径**为准；写入前重新 `stat`/`realpath`：解析结果与批准时不一致 → `resource_changed`；已存在文件在 `readState` 中无记录 → `error(code="not_read")`；记录的 `mtimeMs`/`size` 与当前一致 → 通过；不一致时比较内容哈希：相同 → 放行并用当前 `stat` 刷新记录（哈希忽略开头的 BOM，`read` 解码会去掉 BOM）（`prettier --write`、`eslint --fix`、`git checkout` 等只改 `mtime` 的情况不再误报）；不同 → `error(code="stale_file")`。
- `stale_file` 时若有旧文本，`modelContent` 附上「读取时 → 当前」的统一行级 diff（复用 `diffLines`），`error.message` 保持简短、`code` 仍是 `stale_file`，diff 只放在 `modelContent`；附带 diff 后用当前内容刷新记录，模型可据此直接重试。无旧文本（大文件、被淘汰、部分读取）或 diff 超过 4000 字符时不附 diff，保持原提示、要求重新 `read`，不刷新记录（模型没看到的改动不能当作已读）；部分读取按无旧文本处理，不拿部分内容做 diff。
- `write` 创建尚不存在的文件不要求先读；写入瞬间文件恰好出现（竞态）按已存在文件处理，即要求先读。
- `edit` 未命中仍返回 `no_match`，仅在路径和先读状态检查通过后，用已读的目标文本有界地诊断换行符、缩进、空白差异，或给出一处至多 5 行、带实际行号的相近片段；没有可信候选或文本过大时给简短提示。诊断只供模型修正精确的 `old`，绝不用于自动替换。
- `edit` 与 `write` 创建/覆盖在有变化时于 `output.diff` 携带行级 unified 风格差异，头部为 `@@ -旧起始行,旧行数 +新起始行,新行数 @@`，路径由 `output.path` 提供；行尾 CRLF/LF 与末尾换行变化按变更行表达。`modelContent` 是简短摘要，不含完整 diff；结构化 `output` 超过 100,000 字符时仍按第 4 节的预算省略。

`read` 的图片约定（ADR-0023）：

- **识别方式**：读出字节后先做魔数嗅探（PNG `89 50 4E 47…`、JPEG `FF D8 FF`、GIF `GIF87a/89a`、WebP `RIFF…WEBP`），命中则从文件头解析宽高（`tools/image.ts` 纯函数）；识别在二进制判定之前，因此扩展名与内容不一致时按内容为准——`.png` 扩展名的文本文件仍按文本读取，SVG（纯文本格式）走文本路径，BMP 等未识别二进制仍报 `binary_file`（其说明中列出支持的图片格式）。
- **限制**：单张原始文件不超过 50 MB、总像素不超过 64,000,000（`IMAGE_MAX_BYTES`/`IMAGE_MAX_PIXELS`，[ADR-0090](../decisions/ADR-0090-image-downscale-tiles.md)），超限报 `image_too_large`；满足处理条件的 GIF 同样报 `image_too_large` 并说明不支持自动缩小；文件头损坏或截断到无法解析尺寸报 `image_corrupt`。
- **结果**：成功时忽略 `offset`/`limit`、**不写 readState**（图片不解除"先读后写"）；未处理时 `modelContent` 为一行 `Image file: <path> (<mime>, <宽>×<高>, <大小>)`，已处理时写明原图尺寸大小及缩小后尺寸或分段数量、各段尺寸与从上到下/从左到右顺序；经 `ctx.saveImageAttachment` / 执行器落盘（第 4 节），由 Context Builder 按当前模型 `imageInput` 投影进请求（[context.md](context.md) 第 3 节）——工具本身不判断模型能力。

### `web_fetch`

契约见 [ADR-0033 §1](../decisions/ADR-0033-web-fetch-file-refs.md)。输入仅 `{ url: string }`，拒绝未知字段、非 HTTP(S) 协议、超过 2000 字符的 URL 和用户名密码段。只发 GET，User-Agent 使用共享版本基值 `nocturne/<version>`，Accept 为 `text/html, text/markdown, text/plain, application/json, */*;q=0.5`，沿用进程级 `configureEnvProxy`，不登录、不带 Cookie、不执行脚本，也没有搜索能力。

声明 `mutates: false`、`concurrencySafe: true`、`timeoutMs: 60_000`、`maxModelChars: 30_000`。超时和中断由执行器结算，响应体读取同时监听取消信号。文本/HTML 响应体超过 5 MB 时取消流并注明截断，图片响应体读取上限放宽至 `IMAGE_MAX_BYTES`（50 MB）；长结果走第 4 节的预算与完整输出落盘。重定向手动处理，至多跟随 5 次，每个目标重新校验协议、长度与凭据。授权主机相同才跟随：默认端口不写入主机，允许默认端口 HTTP → HTTPS 升级；非默认端口变化视作跨主机。跨主机以 `ok` 返回新地址，要求模型再次调用，由权限层批准新的主机。

HTML/XHTML 删除 `script/style/noscript/svg/iframe/nav/header/footer/aside/form`，优先取 `main`，其次 `article`，否则取页面内容；提取 `<title>`，用 `node-html-markdown` 转 Markdown。`text/*`、JSON、XML 与 `+json`/`+xml` 原文返回。字符集优先取响应头 charset，HTML 未声明时查看前 1024 字节的 meta charset，未知编码回退 UTF-8；仅使用 WHATWG TextDecoder。PNG/JPEG/GIF/WebP 复用 `read` 的魔数、尺寸与大小校验，经附件通道落盘（`source: "read"`），由上下文按模型能力投影，不写 readState。其他内容返回 `unsupported_content` 并说明类型与已读取大小。

2xx 的 `modelContent` 首行为 `URL: <最终地址>`，有标题时第二行为 `标题: <title>`，空行后是正文；HTTP 错误返回 `http_error`、状态码及正文前 2000 字符；连接、DNS、TLS 与无效重定向返回 `network_error`，超时仍为执行器的 `timeout`。`output` 只含 `{ url, finalUrl, status, contentType, title?, chars, truncatedBytes? }`，其中 chars 是预算截断前的模型结果字符数，不含正文。跨主机结果的 finalUrl 保留实际访问地址。

权限目标为小写 hostname（非默认端口带 `:端口`），完整 URL 放在只供显示的 `detail`。同主机的会话授权与 explore 子会话继承见 [permissions.md](permissions.md) 第 3、5.4 节和 [subagent.md](subagent.md) 第 6、7 节；工具不自行判断访问权限。

### 用户文件引用

`submit` 使用公开纯函数 `parseFileRefs` 识别开头或空白后的 `@路径`、`@"带空格的路径"`；相对路径以会话 cwd 为基准，支持工作区外绝对路径。先尝试原路径，不存在才去掉末尾中英文标点；仍不存在则保留普通文字。同一真实路径去重。引用是用户操作，不经过权限层与工具 Hooks。

文本复用 `read` 的 UTF-8 解码、前 8192 字节 NUL 二进制嗅探和行号规则。2000 行与 50,000 字符取较宽上限，只有同时超过才截断，并选择前 2000 行或 50,000 字符以内整行中内容更多的结果。一条消息的附加文本硬上限为 150,000 字符，包括标签、行号和提示；保持整行，预算不够容纳一行时仅保留路径并告警，达到总上限后的引用不再附加。成功附带的文本写入 `readState`。

目录列出一层，复用 walk 的隐藏项、符号链接与 `.gitignore` 过滤规则，包含祖先和当前目录的规则，至多 200 项，子目录以 `/` 结尾。图片复用 `read` 的格式、50 MB 与 64,000,000 像素硬上限以及自动缩小/切段规则，保存为 `source: "paste"` 附件；当前模型不支持图片时保留普通文字并告警。其他二进制文件同样只保留路径并告警。

文件与目录内容提交时写入消息，不因后续文件修改而变化；元数据契约见 [events.md](../protocols/events.md)，上下文处理见 [context.md](context.md)。`RuntimeSession.fileIndex()` 延迟建立工作区索引，复用 walk，最多 20,000 项，每个 Turn 结束后失效；公开纯函数 `completeFileRefs` 供客户端排序候选和生成补全文本。

`shell` 的约定（Phase 2 定案）：

[ADR-0083](../decisions/ADR-0083-background-shell.md)：宿主开启 `RuntimeOptions.shell.background` 时，顶层非定时会话另有 `background` 与 `name` 输入，以及 `shell_output({ id?, since?: "start" })`、`shell_kill({ id })`。后台启动立即结算一次工具调用，输出 `{ taskId, logPath, background: true }`；不绑定 Turn 中断，不设默认超时，显式 `timeoutMs` 才计时。已解码的 stdout/stderr 追加到 `<sessionsDir>/<sessionId>.tasks/<taskId>.log`，不再发 `tool.progress`。输出工具按游标读新内容，`since: "start"` 从头读，无 id 列出全部；超预算提供日志路径。停止工具声明 mutates、无权限主体，只停止本会话任务。自然结束（exited、timeout）或异常（interrupted）经通用待发输入送达，正文只含尚未读取的尾部。模型 shell_kill 等待结束，直接返回最终状态与未读尾部（超过 28000 字符取尾部并附日志路径，推进模型游标）；用户 RPC shell.kill 不送达、不唤起，在下一回合以现有 note 附一次停止说明，不显示对话条目。两种停止均写 shell.task_stopped 保证 killed 重放与恢复不补送；关闭与回退到启动前终止且不交付，撤回结果持久记录为 shell.result_discarded，恢复不再补送；其他未送达调用恢复补 interrupted 暂停条目，分叉不继承任务。子会话及关闭开关时沿用同步工具定义，不注册输出/停止工具。后台命令启动时经 `guardOrphan: true` 向 Core 看门狗登记、退出或主动停止后立即注销，主进程被强杀后由看门狗清理其进程树（见 [ADR-0104](../decisions/ADR-0104-orphan-process-watchdog.md)）。

- **shell 选择**（[ADR-0022](../decisions/ADR-0022-shell-selection.md)）：支持五种 shell——`pwsh`（PowerShell 7+，Windows/POSIX）、`powershell`（Windows PowerShell 5.1，只探测不自动入选）、`bash`（Windows 为 Git Bash，POSIX 为 bash）、`cmd`、`sh`（POSIX）。每种由 `platform/shells.ts` 的 `ShellDescriptor` 描述调用形态与随主体透传的元数据（分页器名单 `pagers`/`flagPagers`、高风险命令表 `risk`——纯数据，匹配判定在权限层，见 [permissions.md](permissions.md) 第 6 节）：PowerShell 系用 `-NoLogo -NoProfile -NonInteractive -EncodedCommand <UTF-16LE Base64>` 执行包装脚本——前奏把 `[Console]::OutputEncoding`/`$OutputEncoding` 置为 UTF-8 无 BOM 并静默 `$ProgressPreference`，退出码语义为末句是原生命令（AST 判定，`&`/`.` 调用运算符解引用）取 `$LASTEXITCODE`、非原生命令成功 0 / 出错 1；`bash`/`sh` 用 `-c`；`cmd` 用 `/d /s /c`（仅 cmd 走 Windows verbatim 传参，其余走 Node 常规参数转义）。探测只做文件存在性判断、结果进程内缓存：Git Bash 由 PATH 上的 `git.exe` 推导 `..\bin\bash.exe`，其次常见安装目录，刻意不取 PATH 上的裸 `bash`（`C:\Windows\System32\bash.exe` 是 WSL 入口）；pwsh 查 PATH 与 `%ProgramFiles%\PowerShell\7`。生效选择经通用配置链合并：程序设置 < 用户配置 < 已信任项目配置 < 环境变量；保持原有 shell 声明边界（[ADR-0034](../decisions/ADR-0034-settings-layer.md)）。未声明时自动选择（Windows：pwsh → Git Bash → cmd；POSIX：sh）（[config.md](config.md) 第 2、5 节）；非法 `NOCTURNE_SHELL` 在装配时警告一次（收入 `runtime.warnings` 便于 CLI/TUI 启动时展示）并回退自动，显式选择但可执行文件不存在时该次调用以 `error` 结算并列出已探测到的可选项。选择是**会话级可变**的：`session.setShell` 在写 `settings.json` 前先校验目标可执行——未安装（或 `auto` 无可解析结果）以 `invalid_command` 拒绝并列出可选项、不产生事件；校验通过后写入 `settings.json`，从**下一次** shell 调用生效——执行环境在每次工具调用时逐次解析，不在 Turn 开始快照，已执行的命令不受影响。工具 `description` 保持中性稳定（"种类与语法见环境信息"），模型看到的语法说明由环境信息 Shell 行与会话内切换说明承担（[context.md](context.md) 第 3 节）。
- **shell 子进程环境**（v0.2）：继承进程环境，但剥离全部已解析服务商的 `apiKeyEnv` 变量名以及 `NOCTURNE_API_KEY`、`ANTHROPIC_API_KEY`，避免模型通过命令读到密钥（[provider-setup.md](provider-setup.md) 第 4 节）。所有 shell 默认补入 `PYTHONUNBUFFERED=1`，让 Python 在输出接到管道时及时写出；父进程已设置该变量时保留原值，包括空字符串，不修改父进程环境。
- **宿主注入的变量不进子进程**：`nctrn` 入口为让 Ink 使用生产版渲染器，在未设置 `NODE_ENV` 时写入 `production`，并把变量名登记到进程私有变量 `NOCTURNE_HOST_INJECTED_ENV`（逗号分隔，`apps/cli/src/host-env.ts`）。`ProcessRunner` 构造子进程环境时（`spawn`、`spawnShell`、`spawnPipe` 的继承基线）剔除登记的变量和登记变量本身，所以 shell 工具、Hook、MCP 与外部 agent 启动的子进程里看不到这个 `NODE_ENV`，其中的测试与构建不会按生产环境运行；用户启动 `nctrn` 之前自己设置的变量不登记，原样继承。调用方显式传入的 `env` 仍然优先。
- **超时引导**：默认超时仍为 120 秒，上限为 1800 秒。工具 `description` 与 `timeoutMs` 参数说明分两种情况引导模型：可能卡住的命令（自己写的脚本、交互式可能等待输入的程序、网络请求）按预计耗时设较短的超时，或在命令里加超时（如 `timeout 30 python3 test.py`；PowerShell/cmd 用对应写法），超时后根据已有输出定位；已知耗时长的命令（全量测试、构建、安装依赖、大型编译）按预计耗时直接设足，宁可宽一些，一次跑完。
- **输入**：`{ command, timeoutMs?, cwd? }`。`cwd` 省略时会话 cwd；指定时经符号链接 / junction 解析后必须位于工作区内，否则 `invalid_input`。**注意：`cwd` 限制约束的只是执行起点，不是沙箱**——被批准的 `command` 本身仍可访问批准范围之外的资源；命令文本才是被确认的主体。
- **末尾分页拒绝**（v0.4，[ADR-0021](../decisions/ADR-0021-tui-daily-usability.md) 第 9 条）：模型有时给命令接上 `| more`/`| less` 分页——Windows 上 `more.com` 会改坏 UTF-8 输出（中文尤甚）且可能等待按键挂住。shell 工具声明了 `validateInput` 预检（tool-api.md 第 1 节）：`command` 经引号感知的轻量词法器（`pattern.ts` 的 `lexShellCommand`；权限层拆段不用它，见 [permissions.md](permissions.md) 5.3）切分后，任一独立命令（`&&`、`||`、`&`、`;`、换行、`$(`、反引号、`(`/`)` 均为边界）的管道末段若以分页器可执行名开头（basename 比较、大小写不敏感、允许引号包裹的路径如 `"C:\Windows\System32\more.com"`、忽略段首赋值与重定向），调用即以 `status:"error"`、`code:"invalid_input"` 结算。分页器名单随当前 shell 的描述符（`pagers`/`flagPagers`，ADR-0022）：`cmd`/`powershell`/`pwsh` 为 `more`/`more.com`，`bash`/`sh` 另加 `less`；PowerShell 系额外把 `Out-Host -Paging`/`oh -Paging`（允许参数前缀缩写）判为分页。该预检发生在权限求值与进程派生之前：不请求权限、不发 `tool.started`、不启动进程、不改写命令文本，模型收到的补救说明原文为：

  > 命令以分页工具结尾（more/less/Out-Host -Paging）。分页工具会改坏输出编码、可能等待按键卡住；输出会被自动收集，去掉末尾的分页命令后直接执行即可。需要筛选时先重定向到文件再用 grep 工具。

  管道中间段的分页工具（`more | sort`）、`more.txt`/`findstr more`、引号内的字样不误伤。词法器是提示性分词而非完整 shell 解析器：引号一律按 POSIX 习惯识别——`'` 在 cmd 中本不是引号符，单引号写法按 POSIX 语义近似处理（如 `'a | more'` 不判为管道）；引号内的 `$(…)`/反引号不展开，`^` 转义、here-doc 等复合语法不处理。
- **apply_patch 误用拒绝**（[ADR-0035](../decisions/ADR-0035-apply-patch.md) 第 6 节）：GPT 系模型有时把补丁写成 `apply_patch <<'EOF' …` 当 shell 命令执行。同一 `validateInput` 预检在整条命令的**第一个词**是 `apply_patch`（大小写不敏感、忽略段首赋值与重定向、`basename` 比较）时以 `error`/`invalid_input` 结算——同样不请求权限、不发 `tool.started`、不启动进程。补救说明原文：

  > `apply_patch` 不是 shell 命令；工具列表里有 `apply_patch` 时请直接调用该工具，并把补丁原文放进 `input`
- **输出合并与截断**：stdout 与 stderr 在工具内按到达顺序合并为单一输出流（不等价于 shell 重定向，由 ProcessRunner 的两条流归并）；逐块经 `tool.progress` 上报（带 `stream` 标记），累积内容按 `maxModelChars` 截断。进程持续输出超过缓冲上限时丢弃中间部分但继续排空管道，防止子进程阻塞。
- **结果**：`output` 携带 `exitCode`、`signal`、`timedOut`、`killed`、`durationMs`；`timedOut` 时另带 `timeoutMs`（本次的上限毫秒数，供客户端换算秒数而不解析文案），`status="error"`、`code="timeout"`。命令已退出但输出管道仍被占用时另带 `outputDetached=true`（见下条），`modelContent` 末尾追加一行提示（ok 时落在 `[exit code …]` 之前）：`命令已退出，但仍有后台进程占用输出管道，之后的输出未读取；如果启动了服务器等后台进程，它可能仍在运行。`
- **退出与输出管道分离**：`spawnShell` 的 `wait()` 在直接子进程（cmd/sh 本体）`exit` 时结算，而不是等 stdio 全部关闭的 `close`——`close` 会被继承了输出管道的后台孙进程无限期拖住（`start`、`nohup`、`detached` 派生等）。子进程退出后输出流最多再等 500ms 自然收尾；仍被占用则经 `SpawnedProcess.detachOutput()` 销毁读取端，已捕获输出按原解码规则冲刷后保留，读取方正常结束而非报错。通用 `spawn`/`spawnPipe`（MCP stdio、Hooks）仍按 `close` 结算，行为不变。`spawnPipe` 的原始字节读取与文本读取同样监听输出管道的 `close`：`detachOutput()` 销毁读取端时，即便没有 `end`，也要唤醒消费者、读完已捕获字节后结束，不能一直等待 EOF。
- **孤儿进程遗留**：中断/超时只保证终止进程树——Windows `taskkill /T` 沿父子链终止，中间进程已退出的 detached 孙进程会脱离链条杀不到；POSIX 进程组终止对已 `setsid` 逃逸的进程同理。分离输出后仍存活的后台进程需用户按提示自行清理。
- **输出解码**：Windows 取 `chcp` 代码页映射为 WHATWG 编码（如 CP936 → GBK），其余平台与未识别代码页按 UTF-8。探测到非 UTF-8 代码页时，stdout、stderr 各自按换行分段：整段字节能以 fatal UTF-8 解码就使用 UTF-8，否则按控制台编码解码，原样保留 `\r\n`。未换行尾巴超过 8KB 或空闲 50ms 后也按同一规则冲刷；末尾截断的 UTF-8 多字节字符（最多 3 字节）留待下一块。流结束时解码剩余字节。`NOCTURNE_CONSOLE_ENCODING` 可显式指定任意 WHATWG label（如 `utf-8`、`gbk`），设置后完全按该编码流式解码，不再逐行判定。残留风险：极短的 GBK 字节串偶然也是合法 UTF-8 时，会被识别为 UTF-8。PowerShell 系 shell 的前奏已把输出编码固定为 UTF-8（ADR-0022），逐行判定主要用于 cmd 与输出 GBK 的旧程序。
- **进程树终止实测记录**（tools.md 第 5 节要求）：Windows（`taskkill /pid /T /F`）：已实测——测试在 `cmd /c` 下启动 Node 父进程并派生孙进程，中断后孙进程消失（`packages/core/src/tools/write-edit-shell.test.ts` "中断：终止整个进程树"用例）；POSIX（`detached` 进程组 + `kill(-pid, SIGKILL)`）：未在当前平台验证，CI/其他平台需复跑该用例。**taskkill 启动耗时**（2026-10 补充）：在装有安全软件、WMI 负载高的 Windows 上，`taskkill` 连不存在的 pid 也要约 2.0–2.4 秒才返回。旧实现把等待上限设为 2 秒，等于在它动手前把它自己杀掉：根、子、孙进程全部遗留，表现为"终止整个进程树""cmd shim abort 清树"一类用例时好时坏、残留 `node` 夹具进程累积，ACP 探测在删除临时目录时因子进程仍占着 cwd 报 EBUSY。现在 `kill()` 等 taskkill 自己结束；`process-pipe.test.ts` 的"进程树终止"用例按根、子、孙进程是否存在断言。依赖"kill 之后马上返回"的有界时间断言（`write-edit-shell.test.ts`）为此留出 taskkill 启动的余量。

`apply_patch` 的约定（[ADR-0035](../decisions/ADR-0035-apply-patch.md)）：

- **格式**：`*** Begin Patch`/`*** End Patch` 包裹 `*** Add File:`、`*** Delete File:`、`*** Update File:`（可接 `*** Move to:` 改名）操作；`@@ <上下文>` 头定位、`*** End of File` 要求文件末尾应用，改动行用空格（上下文）/`-`/`+` 前缀；`@@` 可省略，省略时整个操作体构成一个隐式 hunk。heredoc 外壳（`apply_patch <<'EOF' …` 的包裹）宽松剥离。格式错误以 `invalid_input` 结算，不做猜测解析。
- **匹配**：Update 的 hunk 按四级降级——逐字 → 忽略行尾空白 → 忽略首尾空白 → Unicode 标点归一（连字符变体、弯引号、省略号、不换行空格）；`@@` 头是子串定位（找**包含**该上下文的行），多个 hunk 顺序应用、后一个从前一个的替换位置之后继续找。模糊命中的上下文行保留文件原字节，不把补丁里的空白写回去；CRLF/LF、BOM 与末尾有无换行按原状保留。
- **原子性**：所有文件的新内容先全部算好再统一落盘；任一写入失败时回滚已写文件——补丁整体要么成功要么不落盘。`Add`/`Move to` 目标已存在、源与目标相同、`Delete`/`Update` 未先读等均按 `invalid_input`/`not_read`/`stale_file` 返回，且所有文件保持原样；`Update` 匹配失败复用 `edit` 的诊断路径。
- **权限**：`permissionSubjects` 为每个涉及路径各产出一个 `edit` 主体（Move 含源与目标两条），权限求值仍在权限层。
- **按模型暴露**：注册表按 `traits.editTool` 与模型的 `capabilities.editTool` 筛选——`edit` 模型见 `edit`/`write`，`apply_patch` 模型只见 `apply_patch`；调用未暴露的编辑工具以 `unknown_tool` 结算，会话中途切换模型后下一次请求的工具单随之改变。系统提示对编辑工具保持中性（"file-editing tools"），两套工具下是同一份文本以保住缓存前缀。

### Open Artifact 工具

`bindRuntime` 可通过 `artifactTitles()` 取得上次已知的标题与时间。`onHostEvent` 的第二个可选参数传递作品原始更新时间或缺失记录的核对时间，仅用于[本机列表标题](sessions.md#artifacts-列表标题)，不改变宿主事件或会话日志。

`Artifact` 仅开放 `quickstart`、`list`、`publish`、`move`、`read`、`history`、`open`、`call`、`adopt`、`import`、`delete`。`quickstart` 收到一般需求时先列出类型，再带选定的 `type` 调用。`library_folder` 是参数，可用于创建和移动作品。`call` 的 `name` 由作品类型定义。分享动作、站点或局域网分享参数及分享面板均不向模型开放。权限见[权限主体](permissions.md)，版本选择见 [ADR-0150](../decisions/ADR-0150-open-artifacts-upgrade.md)。

工具结果写入 `tool.completed` 前，`packages/open-artifact` 会移除宿主生成的本机查看地址和嵌入链接。收件箱 `messages[]` 中的开始表单和评论消息可能带有交接说明，过滤只作用于最后一个 `---` 分隔线后的宿主页脚。用户正文中的本机地址、分隔线和仿页脚文字原样保留。宿主视图票据仅供[本机连接](../protocols/rpc.md)使用。

`Artifact` 处理单个 `page` 作品并成功返回后，`packages/open-artifact` 从返回的 `root` 或本地 daemon 的 Library API 取得作品目录。检查只读该目录中的 HTML、CSS、JS 和 MJS 文件，不跟随符号链接，跳过 `.`、`_` 开头的条目、`db/`、`history/` 和名称含凭据关键词的条目。单个文件上限为 2 MiB，累计上限为 8 MiB。

检查识别 `http:`、`https:` 和 `//` 开头的静态资源引用，包括 HTML 属性、CSS 资源、模块导入和 importmap 地址。普通链接、表单提交和 `fetch()` 等运行时请求不在检查范围内。发现外部依赖时，工具会在 `modelContent` 末尾附英文提示，要求把依赖放在 `index.html` 旁边，改用相对路径并保留第三方许可声明。提示也列出因扫描限制跳过的路径。地址和跳过路径各列至多 20 项，超出时注明总数。工具的 `status` 与 `output` 保持原样。站点与本机的差异见 [ADR-0140](../decisions/ADR-0140-artifact-sharing-site.md#修订)。

#### 界面方案的选择与对照

`present_options` 建立方案页，`present_result` 建立核对页，决定见 [ADR-0151](../decisions/ADR-0151-choose-options.md)。两者声明 `mainSessionOnly`、`externalAgentExposed: true` 和 `codeCallable: false`，只提供给能收到提交的主会话，子代理、合奏成员、组曲协调者和定时任务看不到。

- **内容**：`html` 与 `file` 二选一。`file` 按会话工作目录解析，图片按文件内容核对为 PNG、JPEG 或 WebP。一页的内容合计不超过 10 MiB，因为与 daemon 的连接收到过大的单条消息会断开。HTML 引用外部资源或旁边的文件时，结果末尾附英文提示，工具仍算成功。
- **名称**：组名在页内唯一，方案名在组内唯一，连续空白和控制字符合并成一个空格。提交消息里的固定文字超过 2048 字节时返回 `invalid_input`。
- **建立**：先创建不打开的 `page` 作品，再写入全部文件并声明 `room`，最后打开。创建之后失败或被中断，只删除这次建立的作品。
- **作品文件**：`index.html` 是页面，`choices.json` 是带版本号的数据，`options/g<组>-<项>.<类型>` 是内容。桌面页和[手机](../protocols/rpc.md#手机选择与核对)用同一份 `submission.json`，条件写入 `pending` 占位，会话接收后写回 `sent`。占位内容连续 120 秒不变可接手。
- **手机读取**已关闭会话的方案时，Core 根据日志大小、修改时间和文件身份复用解析结果。并发读取共享同一次解析，最多保留最近 16 个会话的可选作品 ID、已收到的唤醒标识及接收资格。打开会话时清除对应项，改查持久事件和当前队列。
- **手机提交**：连接器重新校验每组答案和整条消息的 4096 字节上限，无会话身份条件写入，避免消费会话收件箱。用 `wakeMessage()` 生成页面请求，经 `onWake` 投给当前归属会话。每件作品的手机提交共用固定去重标识。接手 Runtime 的占位时先查持久消息和待发输入，已收下就保留原答案并只重试写回，未收下可重新投递。写回失败后若作品库确认作品已删除或目录已丢失，则结束请求。投递失败释放占位。桌面页在发送后、写回前关闭的限制见 [ADR-0152](../decisions/ADR-0152-choose-options-phone.md#后果)。
- **核对**：`present_result` 只接受 `state` 为 `sent` 的方案页，组必须与方案页完全一致。选中的文件按序号和已知类型拼出路径，不使用 `submission.json` 里的路径，也不跟随符号链接。错误码有 `not_options_page`、`not_submitted`、`invalid_submission` 和 `invalid_input`。

提交后的用户气泡见[事件协议](../protocols/events.md)。

## 7. 暂不设计

工具别名、Provider 原生工具（如服务端网页搜索）。工具结果图片已有落地通道（`ToolResult.attachments` → `AttachmentStore` → 按 `imageInput` 投影，ADR-0023）；MCP 返回的图片目前仍按占位符处理（见 [mcp.md](mcp.md) 第 6 节），接入时转换为 `ToolResult.attachments`，不修改执行管线的步骤。

## 文件检查点

执行器在权限通过后，按解析后的 `edit` 主体，在执行前和执行结束后调用根会话检查点记录器；异常与中断同样记录 after，不按工具名识别文件改动。多文件编辑与改名自然覆盖所有 edit 路径。每轮首次 before、落盘与事件契约见 [sessions.md](sessions.md#文件检查点) 和 [events.md](../protocols/events.md#文件检查点adr-0041)。
