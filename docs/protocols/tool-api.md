# Tool API

> 状态：已接受 v0.2 ｜ 设计依据：[tools.md](../architecture/tools.md)、[permissions.md](../architecture/permissions.md) ｜ 代码位置：`packages/core/src/tools/`

Runtime 通过 `ToolContext.sessions` 注入会话能力；会话工具仅在顶层会话注册，派发后自动回报，详见 [ADR-0136](../decisions/ADR-0136-session-dispatch-tools.md)。

本文定义工具的最小接口。所有工具（内置、MCP（见 [mcp.md](../architecture/mcp.md)）与将来的插件）都实现同一接口，经同一执行管线运行。

ADR-0072：自由回答的 `QuestionAnswer.attachments` 经提问通道校验后由执行器保存，工具只接收文件／图片引用；`ToolResult.files` 与 `savedImages` 传递已保存引用到 `tool.completed`，文件说明写入 `modelContent`。工具实现不判权限，字节不进入事件或输出，见 [文件附件设计](../decisions/ADR-0072-file-attachments.md)。

## 1. ToolDefinition

```ts
interface ToolDefinition<Input = unknown, Output = unknown> {
  /** 模型可见的唯一名称：小写字母、数字、下划线。外部来源的工具带命名空间，如 mcp__github__create_issue */
  name: string
  /** 模型可见的说明：做什么、何时使用、关键约束 */
  description: string
  /** 模型可见的输入 schema（JSON Schema），同时用于运行时校验 */
  inputSchema: JsonSchema
  /** 执行特性，由运行时读取 */
  traits: ToolTraits
  /** 纯函数：本次调用会碰到哪些对象（未解析），供执行器解析后交给权限层判定。不得做 I/O */
  permissionSubjects(input: Input, scope: ToolScope): SubjectRequest[]
  confirmationPreview?(input: Input, ctx: Pick<ToolContext, "sessionId" | "origin" | "signal" | "askUser"> & { read(subject: SubjectRequest): Promise<void> }): Promise<string>
  resolveSubject?(request: SubjectRequest, scope: ToolScope, input?: unknown): Promise<PermissionSubject>
  finishTurn?(sessionId: string, turnId: string): Promise<void>
  /**
   * 可选的输入语义预检（纯函数，无 I/O）：在 schema 校验与 PreToolUse Hook
   *（含 updatedInput 重新校验）之后、permissionSubjects 之前调用；返回非空
   * 错误说明即以 invalid_input 拒绝——不请求权限，execute 不会被调用。
   * 未声明时跳过。用途：schema 表达不了的语义约束（如 shell 拒绝末尾分页）。
   * scope 参数（ADR-0022）携带当前生效 shell，供按种类的检查使用。
   */
  validateInput?(input: Input, scope?: ToolScope): string | undefined
  /** 工具来源标记（ADR-0023）：MCP 连接器包装的声明为 "mcp"；
      缺省视为内置/本地。目前用于标注结果图片附件的来源（ImageAttachment.source） */
  origin?: "mcp"
  /** 执行。只在权限允许后被调用 */
  execute(input: Input, ctx: ToolContext): Promise<ToolResult<Output>>
}

interface ToolTraits {
  /** 结果不参与 L1 修剪；经 tool.started 持久化，L2 摘要与执行时预算不豁免 */
  pinResult?: boolean
  /** 执行是否可能改变外部状态（文件、进程、远端）。用于崩溃恢复提示与将来的调度 */
  mutates: boolean
  /** 能否与其他 concurrencySafe 调用并行执行 */
  concurrencySafe: boolean
  /** 可选默认超时；省略且未由输入覆盖时不启动执行器超时计时器 */
  timeoutMs?: number
  /** 中断或超时后执行器等待该工具自行结束的宽限期（毫秒）；未声明时使用全局默认值 */
  abortGraceMs?: number
  /** 声明为 true 且 inputSchema 声明整数 timeoutMs 时，输入正整数可覆盖默认值；
      maxTimeoutMs 存在时封顶，否则不封顶。未声明时不读输入 */
  inputTimeoutMs?: boolean
  /** 兼容有限时工具：单独声明也允许整数 timeoutMs 输入覆盖并封顶 */
  maxTimeoutMs?: number
  /** 模型可见输出的字符上限，默认 30000 */
  maxModelChars?: number
  /** 结构化 output 序列化后的字符上限，默认 100000 */
  maxOutputChars?: number
  /** 执行时需要与用户交互输入（ADR-0032）：声明后 ToolContext.askUser 可用；
      子代理（非交互）的可选工具池按此特性排除（subagent.md 第 6 节） */
  needsUser?: boolean
  /** 会新建、修改或删除定时任务（ADR-0064）：定时会话与子代理按此特性排除 */
  mutatesSchedule?: boolean
  /** 仅对顶层交互主会话开放（ADR-0088）：子代理与非交互定时会话按此特性排除 */
  mainSessionOnly?: boolean
  /** 编辑工具族标记（ADR-0035）：edit/write 声明 "edit"，apply_patch 声明
      "apply_patch"；未声明的工具不参与该筛选。携带模型的
      capabilities.editTool 时注册表只暴露同值成员 */
  editTool?: EditToolKind   // "edit" | "apply_patch"，定义在 protocol
  /** 声明 "none" 表示调用不会改动工作区文件（如桌面面板浏览器）：mutates 仍为真，
      但不计入回退与本轮改动的未追踪调用。未声明即可能改动文件，宁可计入 */
  fileEffects?: "none"
  /** 代理调用分派（ADR-0067 §2）：执行管线第 1 步（查找）之后将调用解析为目标工具与目标输入，
      之后的 schema 校验、Hook、权限主体、调用、超时、结果预算全部按目标工具进行；
      tool.started 记录 target: { name, input } */
  dispatch?: (input: unknown, signal?: AbortSignal) => ToolDispatchResult | Promise<ToolDispatchResult>
  /** Code Mode（ADR-0137 §3）：声明 false 的工具不进 execute 的代码目录，开启后仍直接列给模型。
      结果由 Agent Loop 或 Turn 直接读取、或依赖「这是模型发起的调用」语义（按 ctx.callId
      定位模型步骤等）的工具必须声明。接收大段原文参数、嵌套进代码会多一层转义的工具也可声明。
      缺省可被代码调用 */
  codeCallable?: false
}
```

声明 `codeCallable: false` 的内置工具包括 `execute` 自身、`history_read` / `history_search`（按 `ctx.callId` 所在的模型步骤截取历史）、`update_goal`（目标核对回看模型发起的调用序列）、`switch_worktree`（切换后同一段代码的后续嵌套调用仍沿用 `execute` 开始时的目录）、子会话的 `finish`（结束信号由 Turn 直接读取）与 `apply_patch`（直接接收补丁原文，省去 JavaScript 字符串的额外转义）。

`execute({ code: string })`（[ADR-0137](../decisions/ADR-0137-code-mode.md) §2）仅在开启 Code Mode 的适用会话里出现：`code` 作为 async 函数体执行，`return` 的值（非字符串按 JSON 序列化）与按顺序收集的 `console` 输出合成 `modelContent`，没有输出时为「[代码已执行，没有输出]」；`output` 为 `{ calls }`（嵌套调用次数）；嵌套调用返回的图片按调用顺序并入本次结果的附件。代码里 `await tools.<名字>(input)` 返回 `{ status, content, output?, error?: { code: string } }`：`status` 即嵌套 `tool.completed.status`，`content` 为结果预算截断之前的完整模型可见文本，失败（拒绝、输入无效、超时、未知工具）不抛异常；非 `ok` 时透传已有的 `tool.completed.error.code`。`execute` 失败或中断时的调用摘要见 [tools.md](../architecture/tools.md#51-code-mode实验)。代码抛错、等待永不结算的 Promise 以 `error(code="code_error")` 结算；引擎堆超出上限（默认 512 MiB）或 worker 异常退出以 `error(code="tool_failed")` 结算。无权限主体；`traits` 为 `mutates: true, fileEffects: "none", concurrencySafe: false, codeCallable: false`，`abortGraceMs` 为执行器默认宽限的两倍加 1 秒，让在途嵌套调用先按各自宽限结算。嵌套调用的 `callId` 为 `<execute callId>-n<k>`（`k` 从 1 起按发起顺序）。

设计取舍：

- **声明而不是猜测**：权限所需信息来自 `permissionSubjects`，执行特性来自 `traits`。运行时从不根据工具名推断任何东西。
- **没有 `riskLevel` / `needsApproval` 字段**：是否需要确认由权限规则对"主体"求值决定，工具不预先声明结论。这避免同一信息在工具声明、权限配置里各存一份（ZCode 的 `ToolMetadata` 与 `ToolPermissionSpec` 就重复了风险、副作用和审批字段）。
- **`permissionSubjects` 必须是纯函数**：它只做词法层面的规范化（按 `cwd` 把相对路径变成绝对路径）。解析符号链接等需要 I/O 的工作由执行器通过 `platform` 完成，结果再交给权限层（[permissions.md](../architecture/permissions.md) 第 4 节）。

`confirmationPreview` 只在权限层决定询问用户后执行。读取详情前用 `ctx.read` 检查对应主体，规则见[内置工具的读写声明](../architecture/permissions.md#内置工具的读写声明)。

`resolveSubject` 的第三个参数是 schema 校验及 Hook 改写后实际执行的输入，用于在权限判定前显示有效配置；旧的二参数实现继续兼容。`session_start` 以与创建相同的预设推导显示工作区、目标标题、最终权限预设及完整 prompt；`session_respond_permission` 依据 `decision` 提取回复类别，允许回复中的 stop/feedback 不会将其降级为拒绝类，project/always/pattern 均为持久授权类。策略仍由权限层判定。

```ts
/** 工具声明的未解析主体（subagent 为 Phase 6 新增，见 subagent.md；
    shell 主体的可选 shell/shellRisk 字段记录执行种类与高风险元数据，ADR-0022） */
type SubjectRequest = {
  kind: "read" | "edit" | "shell" | "network" | "mcp" | "subagent"
  target: string
  /** 仅用于显示，不参与规则匹配、Grant 键与 Hook 判定 */
  detail?: string
  shell?: string
  /** 生效 ShellDescriptor 的纯数据高风险元数据（表集中在 platform，
      匹配判定在权限层）；缺省时权限层按 POSIX 基础表保守处理 */
  shellRisk?: ShellRiskProfile
  builtinAccess?: "read" | "write"
  builtinAction?: string
  /** mcp 主体：服务器经 readOnlyHint: true 自我声明只读。smart 预设据此直接放行
      （信任服务器的自我声明，ADR-0057）；不参与规则匹配、Grant 键与 Hook 判定 */
  readOnly?: boolean
  /** read 主体：目标是切换当前工作树（ADR-0081）。权限判定仍按 read 进行，
      但不附加「文件位于其他工作树」的结果提示 */
  switchesWorktree?: boolean
}
// 解析后的 PermissionSubject 定义见 events.md 第 4 节
```

## 2. 上下文

ADR-0081：装配层可以注入 `ExecutionEnvironment.currentDirectory(): { cwd, workspaceRoot }`；Agent Loop 在每次调用构建 scope 时读取，未注入时使用会话创建目录。正在执行的 scope 保留本次快照。

```ts
/** 求值权限主体时可用的最少信息 */
interface ToolScope {
  origin?: "user" | "schedule" // 助理段本轮当前来源；用户插话后从下一步起按 user 处理
  cwd: string              // 会话工作目录（绝对路径）
  workspaceRoot: string
  paths: PathOps           // 来自 platform：词法路径规范化与包含判断；大小写敏感性由 platform 决定
  shell?: ShellResolution  // 当前生效 shell 的解析结果（ADR-0022）：scope 组装时按次取值，不在 Turn 开始快照；供方言化分词与分页器名单使用
}

/** 执行时可用的能力。刻意保持窄：工具需要新能力时，先在本文增加字段 */
interface ToolContext extends ToolScope {
  sessionId: string
  turnId: string
  callId: string                    // Runtime 分配的调用标识
  signal: AbortSignal               // 中断或超时时触发；工具必须响应
  subjects: PermissionSubject[]     // 已批准的、解析后的主体；修改类工具写入前据此复核路径
  permissions: {                    // 只读的策略查询，供枚举类工具过滤结果；不触发确认
    check(subject: SubjectRequest): "allow" | "ask" | "deny"
  }
  fs: FileSystem                    // 来自 platform
  process: ProcessRunner            // 来自 platform；支持超时与进程树终止；spawnShell 的 exit 结算与输出管道分离见 tools.md 第 6 节
  shell?: ShellResolution           // 本次调用生效 shell 的解析结果（ADR-0022）；descriptor 缺失（显式选择不可用）时 error 给出可选项
  shellEnvStrip?: readonly string[] // shell 子进程环境中要剥离的凭据变量名（provider-setup.md 第 4 节）
  readState: ReadStateStore         // "先读后写"所需的已读记录
  progress(chunk: string, stream?: "stdout" | "stderr" | "info"): void   // 产生 tool.progress 临时事件
  /** 向用户提问（ADR-0032 §3）：发出 question.requested 并等待 respondQuestion
      命令。非交互环境返回 unavailable（不发事件）；中断/超时经 signal 使
      返回的 Promise 拒绝，由执行器统一结算为 cancelled / timeout。
      缺省 = 运行环境未提供提问通道，工具按 not_interactive 结算 */
  askUser?(request: AskUserRequest): Promise<AskUserReply>
  /** 将工具产出的内容经会话 AttachmentStore 落盘为 file-<n>.<ext>（ADR-0088），
      返回 FileAttachment 引用；缺省表示当前环境未挂载附件存储 */
  saveFileAttachment?(input: {
    data: Uint8Array
    mimeType?: string
    label: string
    inline?: { title: string }
  }): Promise<FileAttachment>
  /** 读取当前会话持久化笔记（ADR-0095）；子会话独立 */
  notes?(): readonly NoteItem[]
  /** 当前会话的有效历史，截止于本次调用所在的助手步骤之前（ADR-0133） */
  history?: HistoryAccess
}

/** askUser 的入参与返回（ADR-0032 §3）；QuestionItem / QuestionAnswer
    的字段边界见 ADR-0032 §1/§2 与 events.md 第 3 节 */
type AskUserRequest = { questions: QuestionItem[] }
type AskUserReply =
  | { kind: "answered"; answers: QuestionAnswer[] }
  | { kind: "unavailable" }  // 非交互：不发 question.requested
```

`permissions.check` 对传入路径做词法判定（不解析链接），因此只适用于不跟随符号链接、结果位于已解析根目录之下的枚举场景。

`ToolContext` 不暴露会话对象、事件发布器、Provider 或其他工具。工具之间不能互相调用；需要组合能力时由模型在多个 Step 中完成。

`task` 的内置子代理输入支持 `model?: string`、`effort?: ReasoningEffort`，临时覆盖 `profile`（缺省 `default`）的模型和思考档位，保留工具集上限与超时。模型精确匹配、歧义/不可用的 `invalid_input`、外部 agent 互斥及就近降档规则以 [subagent.md §1](../architecture/subagent.md#1-工具契约task) 为准；模型集合不作为 enum 写入 schema。`SubagentRequest` 透传这两个兼容可选字段，后台启动回执的 `reasoningEffort` 记录实际强度。

`progress` 允许发送半行。`stdout`/`stderr` 的 `chunk` 是原始片段；客户端按同一工具、同一输出流的到达顺序拼接，遇到 `\n` 才结束一行，不在每次调用后自动换行。`info` 用于独立的一行式状态摘要：每次调用传一行内容，不带末尾换行；CLI/TUI 在呈现时结束该行。因此发送方不必为客户端补换行。这只明确了现有 `tool.progress` 的显示约定，没有更改事件字段、`ToolResult` 或执行管线保证，不触发本协议第 6 节的 ADR 条件；也不是 Provider 流式契约或错误语义变更。

## 3. ToolResult

```ts
type ToolResult<Output = unknown> =
  | { status: "ok";    modelContent: string; output?: Output; attachments?: RawImageAttachment[]; files?: FileAttachment[]; usage?: Usage; usageModel?: ModelRef }
  | { status: "error"; modelContent: string; output?: Output; attachments?: RawImageAttachment[]; files?: FileAttachment[]; usage?: Usage; usageModel?: ModelRef; error: { code: string; message: string } }

/** 工具结果携带的图片字节（ADR-0023）；执行器负责落盘，
    事件里只出现 ImageAttachment 引用（events.md 第 4 节） */
type RawImageAttachment = {
  mimeType: ImageMimeType    // events.md 第 4 节
  data: Uint8Array
  label?: string
}
```

- `modelContent`：交给模型的文本。执行器会按 `maxModelChars` 截断并标注。
- `output`：结构化结果，供客户端渲染（例如 `edit` 返回 diff，`shell` 返回退出码）。有独立大小上限（`maxOutputChars`，默认 100,000 字符）；不发送给模型。写文件类工具的结果约定为两种形状之一：`{ path: string, diff: string }`，或 `{ files: [{ path: string, diff: string }] }`（可另带其他字段）；检查点字节缺失时按这个形状估算行数（[sessions.md](../architecture/sessions.md#每轮文件改动)）。
- `edit` 成功时的 `output` 为 `{ path, replaced, diff }`；`write` 为 `{ path, created, lines, diff? }`，新建与覆盖只要有变化均提供 diff。`diff` 仍是字符串，头部 `@@ -旧起始行,旧行数 +新起始行,新行数 @@`，后续源码行以空格、`-`、`+` 标记；行尾差异用 `\ CRLF` / `\ CR` / `\ No newline at end of file` 标记。路径由 `path` 提供，不嵌入头部。旧日志的 `@@ 路径 @@` 或无头部结果仍可展示，但无可推定的行号。客户端按 `+`/`-` 源码行计算新增/删除数，不计上下文或行尾标记。
- `edit` 的 `old` 未命中返回 `no_match`，提示写入 `error.message` / `modelContent`；只基于通过路径、权限及先读状态检查的目标文本生成有界建议，不改变文件。`not_unique`、`not_read`、`resource_changed` 等语义保持不变。`stale_file` 在有旧文本且 diff 不超过 4000 字符时于 `modelContent` 附带读取时到当前的 diff 并已刷新记录，可直接重试；无旧文本或 diff 过长时需重新 `read`。
- `apply_patch`（[ADR-0035](../decisions/ADR-0035-apply-patch.md)）的输入仅 `{ input: string }`（补丁原文；语法见 [tools.md](../architecture/tools.md) 第 6 节）。成功的 `output` 为 `{ files: [{ path, op, movedTo?, diff? }] }`——按补丁操作顺序逐文件给出 `op`（`add`/`update`/`delete`/`move`）、改名时的 `movedTo` 与该文件的行级 `diff`（格式同上）；`modelContent` 为逐文件摘要。`permissionSubjects` 为每个涉及路径各产出一个 `edit` 主体（Move 含源与目标）。解析错误、目标冲突或先读检查失败时**不写任何文件**，返回 `error`（`invalid_input`/`not_read`/`stale_file` 等）；写盘中途失败回滚已写文件后同样以 `error` 结算。
- `attachments`：图片字节；执行器经会话的 `AttachmentStore` 逐张落盘（tools.md 第 4 节），成功的写入 `tool.completed.attachments` 引用，`source` 取 `origin === "mcp" ? "mcp" : "read"`；工具也可直接通过 `ctx.saveImageAttachment` 保存后经 `savedImages` 返回引用（`read`/`web_fetch` 借此在 `modelContent` 中写入分段或缩小结果）。某张保存失败不影响其余：成功的照常引用，失败的在 `modelContent` 末尾追加 `[图片附件保存失败：<原因>]` 并记 `tool.attachment_failed` 诊断；无论成败都恰好一个 `tool.completed`。`read` 的图片相关错误码为 `image_too_large`（原文件超 50 MB、总像素超 64,000,000，或需要自动处理的 GIF）与 `image_corrupt`（文件头损坏/截断或无法解码）。
- `files`：已落盘的文件附件引用（[ADR-0072](../decisions/ADR-0072-file-attachments.md)、[ADR-0088](../decisions/ADR-0088-inline-html.md)），原样写入 `tool.completed.files`。按 [ADR-0125](../decisions/ADR-0125-open-artifact-replaces-cadenza.md) 第一批，`render_html` 仅用于在当前回复内创建与更新内嵌图表（不再提供 `display: "panel"`、`list_pages` 与跨会话 `<sessionId>/<page>` 面板编辑，也不再允许传入已有历史面板页 ID 更新，均以 `invalid_input` 拒绝）。成功时产出 `output: { page, version, display: "inline", title, file, path, bytes }` 与 `files: [FileAttachment]`（带 `inline: { title, page, version, display: "inline" }`）。`bytes` 为图片内联后大小，附件存储缺失或写盘失败时分别以 `attachment_unavailable`、`io_error` 结算；`images` 的路径不存在、是目录、不是图片、未被 HTML 引用、替换后超过 8 MiB 时分别以 `file_not_found`、`is_directory`、`unsupported_image`、`image_unreferenced`、`html_too_large` 结算，`modelContent` 点名出错的路径。匹配规则见 [ADR-0088](../decisions/ADR-0088-inline-html.md) 第二版；历史面板页（含 `inline.display: "panel"`、`inline.from`）与历史 `reply_page_comment` 工具结果（[ADR-0115](../decisions/ADR-0115-page-comment-threads.md)）继续按原格式解码和只读回放，`reply_page_comment` 与 `list_pages` 已不再注册为模型工具。
- `usage` / `usageModel`：可选，表示工具执行期间产生的辅助模型用量与对应模型（[ADR-0119](../decisions/ADR-0119-goal-check.md) §7）。执行器无论 `ok` 还是 `error` 均透传到 `tool.completed.usage` / `tool.completed.usageModel`（未提供 `usage` 时不写 `usageModel`）；不计入 `turn.completed.usage`。
- 可预期的失败（文件不存在、`old` 字符串不唯一、先读检查失败）返回 `status: "error"` 与工具自定义的 `code`；非预期异常直接抛出，由执行器转换为 `tool_failed`。
- `denied`、`cancelled`、`interrupted` 等状态只由执行器或恢复逻辑产生，工具不会返回它们。

执行器使用的通用错误码：

| code | 含义 |
|---|---|
| `unknown_tool` | 模型调用了不存在的工具 |
| `invalid_input` | 输入不符合 schema（含 `PreToolUse` Hook 修改后的输入未通过重新校验；枚举不匹配时报错附带可选值），或未通过工具可选的 `validateInput` 语义预检 |
| `permission_denied` | 规则或用户拒绝 |
| `other_worktree` | `SIBLING_WORKTREE_EDIT_DENY` 拒绝修改同仓库的另一个工作树，且该调用只命中这一类拒绝。状态为 `denied`，见 [显示规则](view.md#工具行的显示规则) |
| `hook_denied` | `PreToolUse` Hook 拒绝（Phase 5，见 [hooks.md](../architecture/hooks.md)） |
| `cancelled` | 被中断 |
| `timeout` | 超时；shell 超时时 `output.timeoutMs` 为本次上限毫秒数，供客户端换算秒数 |
| `tool_failed` | 工具抛出非预期异常 |
| `resource_unavailable` | 执行器无法解析权限主体（例如无权访问父目录） |
| `resource_changed` | 修改类工具发现目标路径的解析结果与批准时不同（工具返回，名称统一） |

`web_fetch` 的工具错误码（请求、响应与结果结构见 [tools.md](../architecture/tools.md) 第 6 节）：

| code | 含义 |
|---|---|
| `unsupported_content` | 内容类型不受支持，说明 MIME 与已读取字节数 |
| `http_error` | HTTP 非成功状态，给出状态码与正文前 2000 字符；重定向缺少 Location 同样报此错误 |
| `network_error` | DNS、连接、TLS、读取失败，或无效目标、超过 5 次重定向；超时仍由执行器结算为 `timeout` |

图片复用 `image_too_large` 与 `image_corrupt`，经既有附件通道返回，source 为 `read`。

## 4. 注册表与执行器

[助理工具](../architecture/assistant.md)按当前轮次来源过滤：`mutatesSchedule` 和 `userTurnOnly` 只在用户轮次提供，`scheduledTurnOnly` 只在定时轮次提供；通过 `permissionSubjects` 为定时轮的记忆修改声明 `memory` 主体。用户插话后从下一步起按用户轮次处理，会话回报轮次不提供 `scheduledTurnOnly` 工具。`notify_user({ title, body })` 接受两个非空字符串，只在助理段的定时轮次注册，用户发起的轮次、会话回报以及定时轮次被用户插话后的下一步起都没有。

```ts
interface ToolRegistry {
  register(tool: ToolDefinition): void      // 名称重复时抛错，不静默覆盖
  unregister(name: string): void
  /** 携带模型的 capabilities.editTool 时按 traits.editTool 筛选可见性
      （ADR-0035 §5）；缺省不筛，未声明该特性的工具不受筛选影响 */
  get(name: string, editTool?: EditToolKind): ToolDefinition | undefined
  list(): ToolDefinition[]
  /** 同上筛选；返回交给 Context Builder / Provider 的模型可见部分。
      执行器查找走同一筛选——未暴露的名字以 unknown_tool 结算 */
  specs(editTool?: EditToolKind): ToolSpec[]
}

type ToolSpec = { name: string; description: string; inputSchema: JsonSchema }

interface ToolExecutor {
  /** 运行执行管线，保证发出恰好一个 tool.completed */
  execute(call: ToolCallRef, ctx: ExecutionScope): Promise<ToolExecution>
}

type ToolExecution = {
  status: "ok" | "error" | "denied" | "cancelled"
  result: ToolResult
  stopTurn: boolean                          // 用户选择了"拒绝并停止"
  started?: true                             // 已进入工具实现
  target?: { name: string; input: unknown; mutates: boolean } // 已解析代理目标，input 为原始目标参数
}
```

`ExecutionScope` 由 Agent Loop 提供，包含会话、Turn 标识、中断信号、权限闸门与资源解析器；工具看不到它。`call.callId` 由 Agent Loop 在收到 Provider 的工具调用时分配（[agent-loop.md](../architecture/agent-loop.md) 第 3.2 节）。

执行器对可选 `validateInput` 的调用顺序是固定的（[tools.md](../architecture/tools.md) 第 3 节第 2.6 步）：在 `PreToolUse` Hook 处理完成、且 Hook 给出的 `updatedInput` 通过最终 schema 重新校验之后，`permissionSubjects` 计算与权限闸门求值之前调用。返回非空错误说明时，该调用以 `error`/`invalid_input` 结算并发出唯一的 `tool.completed`——不发出 `permission.requested`、不发出 `tool.started`，`execute` 不会被调用；返回 `undefined` 或未声明该字段时管线照常继续。

## 5. 示例（示意）

`history_read` 接受 `{ fromSeq: number, toSeq?: number, maxChars?: number }`，三项均为整数。`toSeq` 默认到当前调用所在助手步骤之前的最后一条有效事件；两端包含在范围内。`maxChars` 默认 20,000，接受 1 至 100,000 个 UTF-16 代码单元。成功时 `output` 为 `{ text, nextSeq? }`，`modelContent` 包含带 `[seq N]` 的转录与可选续读游标。任一端点命中工具调用组时纳入整组。超出页预算时在完整条目处截止，`nextSeq` 指向下一条或下一组开头；首组过大时以 `invalid_input` 告知所需字符数。倒序、越界或命中回退空洞的端点返回 `invalid_input`，并说明有效 seq 范围。

`history_search` 接受 `{ query: string, before?: number, limit?: number }`。`query` 为非空子串，保留首尾空白，匹配忽略大小写。`before` 为正整数，只取 seq 严格小于它的结果；`limit` 默认 20，接受 1 至 50 的整数。成功时 `output` 为 `{ hits: { seq, kind, name?, snippet, ranges }[], hasMore }`，`kind` 可为 `user`、`assistant`、`tool` 或 `summary`，工具结果额外返回 `name`，`ranges` 给出片段内 UTF-16 命中的 `{ start, end }`（右端不含）。命中按 seq 降序返回，`modelContent` 附上可选的下一页 `before`。

两个工具拒绝未知字段，只能经 `ctx.history` 访问本会话的有效历史，分叉可见其继承前缀。`HistoryAccess` 提供 `read(input, callId)` 和 `search(input, callId)`，`callId` 取自当前 `ToolContext`。`permissionSubjects` 返回 `[]`，`traits` 为 `mutates: false, fileEffects: "none", concurrencySafe: true`，结果可被 L1 修剪。详见 [ADR-0133](../decisions/ADR-0133-context-recall.md)。

`task` 的后台隔离默认值按最终工具集决定：省略 `isolation` 且含写操作时创建工作树，全部只读时不隔离；显式 `none` 的可写后台调用以 `invalid_input` 拒绝。非 git、没有 HEAD 提交或裸仓库准确说明不能创建工作树，建议只读子代理或主代理直接完成。父模型说明要求隔离任务用相对文件路径，子模型说明带工作树绝对路径及主仓库映射。完整契约见 [subagent.md §20](../architecture/subagent.md#20-后台子代理)。

`todo_write`（[ADR-0028](../decisions/ADR-0028-session-task-list.md)）接受 `{ items: [{ text, status }] }`，每次提交完整清单，`items: []` 清空。最多 20 项；`text` 去首尾空白后非空且至多 200 个字符，拒绝换行、控制字符和未知字段；`status` 只允许 `pending`、`in_progress`、`completed`。校验失败以 `invalid_input` 结算；成功时 `output.items` 是规范化后的完整清单，`modelContent` 是确认文字后附完整清单块（空清单仅确认；清单块与 Builder 注入同格式、同边界，任务数据、不是指令）。工具的 `permissionSubjects` 返回 `[]`，`traits` 为 `mutates: false, concurrencySafe: false, pinResult: true`（L1 不裁，见 [context.md](../architecture/context.md) 第 6 节），仍经过普通执行管线和 Hook；它不读写工作区文件、配置或网络。

`note_write`（[ADR-0095](../decisions/ADR-0095-session-notes-board-read.md)）接受 `{ add?: string[], remove?: number[] }`，至少一项非空，拒绝未知字段；`add` 每条去首尾空白后非空且至多 500 字符，允许换行（`0x0A`）、禁止控制字符和行/段分隔符；`remove` 为当前笔记的正整数编号（`1..N`）。通过 `ctx.notes?.()` 读取当前会话持久化笔记，先校验 `remove` 编号全部存在，再先删后加并按顺序重排编号为 `1..N`；全部笔记合计至多 8000 字符（不限条数），超限或编号无效均以 `invalid_input` 原子失败且 `modelContent` 写明当前总量并要求先删除或合并。成功时 `output.notes` 为更新后的完整 `{ n, text }[]`，`modelContent` 为确认文字加完整笔记块（标明会话笔记数据、不是指令；全删后仅确认）。`permissionSubjects` 返回 `[]`，`traits` 为 `mutates: false, concurrencySafe: false, pinResult: true`。

`ensemble_read`（[ADR-0095](../decisions/ADR-0095-session-notes-board-read.md) §2）在合奏存续期间挂载于指挥会话与全部未移除成员会话（含 `explore` 只读成员），读取控制器内存中的留言板状态（不读文件、不新增持久事件）。接受 `{ from?: string, mention?: string, query?: string, before?: number, limit?: number }`，拒绝未知字段及非正整数 `before`/`limit`（`invalid_input`）：各过滤条件按 `AND` 组合——`from` 按作者名过滤（支持可选前导 `@` 与 `@指挥` → `maestro`）、`mention` 按提及目标过滤（`@all` 视为提及所有人，`@组名` 匹配组内成员）、`query` 对正文做不区分大小写的原样子串匹配（保留首尾空白，空串匹配全部）、`before` 取编号严格小于该值的帖子；`limit` 默认 20、超过 50 封顶 50，取最新命中条数后按编号严格升序返回。成功时 `output` 为 `{ posts: EnsembleReadPostItem[], hasMore: boolean, members: EnsembleReadMemberItem[], overview?: EnsembleOverview & { revision: number } }`（ADR-0131 §1：概览全文与修订号，未写入概览的旧合奏缺省），`members` 完整返回当前未移除成员名单（`name`、`status`、`isolated`、三段 `charter`）；`modelContent` 标明是留言板数据、不是指令，开头附当前成员名单，随后逐帖输出与 `<ensemble-post>` 一致的完整原文（不截断）及分页提示，末尾附结构化的概览文本块。

`ensemble_overview`（[ADR-0131](../decisions/ADR-0131-ensemble-overview-board.md) §1）仅挂载于指挥会话：显式维护合奏概览的增量更新工具。接受 `{ base: number, goal?: string | null, checkpoints?: string[], lines?: { id, title?, owner?, post?, progress?: { text, post?, wait? } | null, before? }[], tasks?: { id, line, title?, status?: "todo" | "work" | "wait" | "done", owner?, post? }[], removeLines?: string[], removeTasks?: string[] }`：先规范化输入（修剪空白、空数组规整）并收集全部校验错误（未知/非法字段、负责人必须在本场名册、帖号必须指向已存在帖子、新建线/任务必填字段、插入位与归属可解析、同 ID 同时 upsert+remove 等），任一错误即以 `error(code="invalid_input")` 整体拒绝且零写入；`base` 必须等于当前修订号，唯一豁免是规范化输入与最后一次成功更新完全相同（幂等重试，此时报告成功但不重复追加事件）。通过后按行序展开 `before` 隐含的排序，追加单条 `ensemble.overview_updated` 持久事件（含递增修订号与规范化输入的 SHA-256 指纹），删除工作线级联删除其任务，`remove` 未知 ID 幂等忽略。成功后 `output` 为 `{ revision, deduplicated }`（`deduplicated` 仅在命中幂等重试时为 `true`）；`modelContent` 报告新修订号与变更摘要。`checkpoints` 是按时间先后排列的检查点历史，整体替换；界面只把末位作为当前检查点显示，推进时追加新项、保留旧项。合奏结束后调用被拒。`permissionSubjects` 返回 `[]`，`traits` 为 `mutates: false, concurrencySafe: false`（与其他合奏工具一致：变更经持久事件生效）。工具 `permissionSubjects` 返回 `[]`，`traits` 为 `mutates: false, concurrencySafe: true`（不声明 `pinResult`，查询结果可被 L1 正常修剪）；工具自身以 `limit` 约束返回帖子条数并完整返回成员名单，由于单帖正文、任务书三段及成员人数均无固定字符上限，声明 `maxModelChars`/`maxOutputChars` 为 `Number.MAX_SAFE_INTEGER` 以避免执行器截断原文或丢弃结构化 `output`。成员被移除后调用被拒，合奏结束或回退后从指挥卸载（再调用报 `unknown_tool`）且重开成员会话不再挂载；重启恢复时若合奏仍为 `active` 则保留。

`ask_user`（[ADR-0032](../decisions/ADR-0032-ask-user-tool.md)）接受 `{ questions: [{ question, header?, options?, multiSelect? }] }`，一次调用 1–4 题。`question` 去首尾空白后非空；`header` 至多 12 字符；`options` 省略或为空表示自由文本题、提供时 2–6 项，界面始终额外提供「其他」与「拒绝回答」（模型不得自行添加）；`label` 去首尾空白后非空、至多 60 字符、同题不重复；`description` 至多 200 字符；所有文本字段禁止控制字符（`question`、`description` 允许换行，`label`、`header` 不允许），未知字段一律拒绝。任一不满足即以 `invalid_input` 结算。成功时 `output.answers` 逐题给出 `{ question, selected, text? }` 或 `{ question, declined: true }`（`selected` 是已提供选项中被选中的 label 集，`text` 是「其他」/自由文本回答）。`respondQuestion(requestId, { answers })` 的每项为 `{ selected: string[], text?: string }` 或 `{ declined: true }`，条数必须与题数一致；拒绝项不得同时携带 `selected` 或 `text`。`modelContent` 逐题列出「问/答」，拒绝题写「答：用户拒绝回答」；只要有拒绝项，末尾追加「对用户拒绝回答的问题，请按你的判断继续，不要就同一问题再次提问，并在回复中说明所做的假设。」工具描述同时要求拒绝后不得就同一问题再次调用本工具。非交互环境（`interactive` 为假或 `ctx.askUser` 未装配）返回 `error(code="not_interactive")`、不发 `question.requested`。提问经 `ToolContext.askUser` 实现：发出临时事件 `question.requested`、`runtime.status` 置 `waiting_user`，等待 `respondQuestion`（[events.md](events.md) 第 3、7 节）；回复与问题不匹配时命令以 `invalid_reply` 拒绝且请求保持等待。中断以 `cancelled` 结算、等待超时以 `timeout` 结算（`traits.timeoutMs` 默认 24 小时），进程退出由恢复补 `interrupted`。`traits` 为 `mutates: false, concurrencySafe: false, needsUser: true`，`permissionSubjects` 返回 `[]`——提问不是权限请求，不经权限层；子代理的可选池按 `needsUser` 排除本工具（[subagent.md](../architecture/subagent.md) 第 6 节）。

```ts
const read: ToolDefinition<{ path: string; offset?: number; limit?: number }> = {
  name: "read",
  description: "读取文本文件，返回带行号的内容。修改文件前必须先读取。",
  inputSchema: { type: "object", required: ["path"], properties: { path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } } },
  traits: { mutates: false, concurrencySafe: true, timeoutMs: 10_000 },
  permissionSubjects: (input, scope) => [{ kind: "read", target: resolvePath(scope.cwd, input.path) }],
  async execute(input, ctx) { /* 读取、加行号、记录 readState、返回 ok 或 error(file_not_found) */ },
}
```

## 6. 演进规则

执行环境可注入 `checkpoint(phase, callId, resolvedSubjects, sourceSessionId)`，执行器在执行前后调用，工具实现不接触该能力。`tool.started.mutates` 与 `fileEffects` 保存工具声明，回退预览与本轮改动按 `mutates=true`、没有 edit 主体且未声明 `fileEffects: "none"` 统计未追踪调用，不按工具名猜测；旧日志无该字段时不推断。类别取调用第一个非 edit 主体的 kind（没有主体为 `other`），客户端用 protocol 的 `untrackedCallsText` 写成「命令 2 次、MCP 工具 1 次」。检查点记录与回退契约见 [ADR-0041](../decisions/ADR-0041-checkpoints-rewind-fork.md)。

- 新增可选的 `traits` 字段、`ToolDefinition` 可选方法（如 `validateInput`）或 `ToolContext` 能力：兼容变更，更新本文。
- 修改 `ToolResult` 形状或执行管线的保证：不兼容变更，需要 ADR。

## 7. 桌面运行时来源的调用者元数据

决策见 [ADR-0060 修订（六）](../decisions/ADR-0060-desktop-side-panel.md#2026-10-22六agent-操作面板浏览器)，完整来源/传输契约见 [desktop-browser.md](desktop-browser.md)。

`packages/mcp` 的受信运行时来源（不是服务器自报的 annotations）在 tools/call 的 `_meta["nocturne/caller"]` 注入 `ToolContext.sessionId/turnId/callId`；模型 schema 无这些字段，用户参数不能覆盖。`RuntimeMcpSource.callerMeta(ctx)` 还可把合并后的 `sites`（当前调用解析出的 `site` 主体目标）与 `title`（根会话标题）写入同一个对象，供外壳核对网站与组织标签组（ADR-0155）。这是连接器绑定和审计元数据，用来绑定会话和区分 actor，不改变 permissionSubjects 纯函数约束。子会话复用同连接、用自身 ctx 区分 actor，不发明新的权限类别或人工确认路径。手机发起的 Turn 也可以用这组工具，权限照常处理。

`ToolDefinition.finishTurn(sessionId, turnId)` 和 `McpSession.finishTurn(sessionId)` 在根 Turn 正常结束、中断或外部会话 `promptTurn` 退出时由 Core 的统一收尾调用；同一函数只调用一次，失败只记诊断。`user_browser` 用它通知外壳断开本轮用过的标签调试（标签保留）。工具的 `permissionSubjects` 与 `resolveSubject` 可返回 `site` 主体；`open` 的目标由 URL 给出，其他带标签的工具在执行前向外壳查询当前标签网址。

图片仍使用第 3 节现有 ToolResult.attachments，不改变结果形状。MCP 连接器对所有 MCP image 做通用、受预算的解码与映射，不按工具名特殊处理；执行器/模型能力/客户端沿现有附件通道，origin=mcp。见 [mcp.md 第 6 节](../architecture/mcp.md#6-调用与结果映射)。

## 派发会话

所有顶层会话的 `session_start` 都可以在无项目配置的目录启动。目标有项目配置且未信任时返回 `workspace_untrusted`，说明目标路径和「设置 › 授权」入口。用户信任后即可重试，见[信任模型](../architecture/config.md#3-项目配置的信任模型)。

`shell` 的 `cwd` 必须在主根或调用方提供的额外真实根内。未传 `cwd` 时仍使用会话目录，详见[路径判定](../architecture/permissions.md#4-路径主体的解析)。

## 整理会话

顶层助理段在用户来源轮次提供 `session_manage({ action, sessionId, title?, model?, reasoningEffort? })`。仅 `rename` 需要标题，`archive` 和 `unarchive` 不接受标题。这三个动作的主体为 `session`，目标为动作加冒号和会话 id，不计提权。只读预设拒绝，其余预设允许，显式规则可收紧。不能整理助理段和子会话，忙时不能归档。调用 Runtime 后返回会话 id 和动作或原始失败原因，成功时通知列表刷新。

- `watch` 和 `unwatch` 沿用读取权限，可由规则收紧。只有结果中的 watching 为 true 才承诺回报。登记时已有的确认和问题直接返回。空闲目标返回状态和最近结局，其他进程持锁时返回 session_locked。登记不授予代答权。
- `set_model` 接受 model（服务商/模型）和 reasoningEffort 中至少一个。权限主体为 model:会话ID。read-only 拒绝，bypass 放行，smart 送审，其余询问，提权始终需人工确认。结果包含原设置、新设置与是否中断续做，失败报告所处步骤。被停下的一轮带着发起方的几个派发，就都转到接着做的一轮，各自在它结束时回报一次。

助理自己的 ask_user 仅供直接调用，questions 仅一题，可带 label 选项，不接受多选、题头和选项说明。成功返回 { asked: true }，不进入等待。编码会话继续使用原提问协议。

所有提供 `session_list` 的会话均接受 `archived?: boolean`。默认排除归档，传 true 则在取前 limit 条之前只保留已归档项。
