# 上下文管理（Context）

> 状态：已接受 v0.3 ｜ 前置阅读：[sessions.md](sessions.md) ｜ 相关契约：[provider-api.md](../protocols/provider-api.md)

文件附件引用由 Core 在提交时追加到用户消息，Builder 不变，见 [ADR-0072](../decisions/ADR-0072-file-attachments.md)。

[ADR-0081](../decisions/ADR-0081-session-worktree-switch.md)：当前执行目录的变化由 `worktree` 事件折叠成持久 note，沿用分支说明的投影、修剪和摘要边界；系统提示环境、项目指令与技能发现仍取创建时的项目目录。

## 1. 两个不同的东西

| | 会话历史（Session History） | 模型上下文（Model Context） |
|---|---|---|
| 是什么 | 会话日志折叠出的完整历史 | 某一个 Step 实际发给模型的请求 |
| 生命周期 | 持久化，只追加 | 每个 Step 临时构建，用完即弃 |
| 大小 | 可以无限增长 | 受模型上下文窗口限制 |
| 所有者 | session | context |

Context Builder 的职责就是：**从会话历史中选出、变换出一个装得进窗口、对模型有用、前缀尽量稳定的请求。** 两者永远不能混为一谈：压缩上下文不会删除历史，只会追加一个"从这里开始用摘要代替"的事件。

### 1.1 `describeContext` 的会话级缓存

`/context` 在 Turn 中使用该 Turn 的模型工具视图，并跟随用户插话后的 MCP 目录刷新。空闲时按当前开关和工具池预览下一 Turn 的定义，不写事件、不改工具池、不启动 MCP。缓存键与 Builder 使用同一份工具定义。

`RuntimeSession.describeContext()` 缓存最近一次完整构建。键包含最后一条持久事件的 seq，以及实际模型信息（含协议、能力、预算）、工具规格、技能目录、指令、环境和当前解析的压缩阈值。历史、清单、附件描述、回退、压缩及持久配置变化都会推进 seq；没有写事件的模型能力、MCP 工具、技能或设置变化仍按实际输入失效。其他不参与 Builder 的设置不需要使结果失效。命中时不再折叠历史或调用 Builder。

缓存与每次返回值分别深拷贝：Builder 请求可能引用历史中的内容块/工具参数，不能让进程内调用者修改缓存或持久历史；冻结调用者对象也会改变既有可变返回值契约。缓存只保留一个版本，会话关闭后随句柄释放，不持久化。Agent Loop 的实时构建（含 pendingMessages/附件字节）不使用此报告缓存。

保留区仍按原顺序逐候选边界投影，不假设尾部 token 单调；同次候选扫描只记忆化 `estimateTokens(text)` 的结果，避免反复扫描相同的长文本。每个内容块仍独立取整，工具调用/结果配对、note 延迟、压缩和图片上限规则不变；局部缓存不跨构建存活。

## 2. 输入与输出

```text
build({
  state: SessionState,            # 历史、配置
  model: ModelInfo,               # 上下文窗口、能力
  tools: ToolSpec[],              # 由 agent 从 ToolRegistry 取得后作为数据传入
  instructions: InstructionSet,   # 已加载的 AGENTS.md 等
  environment: EnvironmentInfo,   # 操作系统、shell、cwd、会话日期
  attachmentData?: Map<sha256, base64>,  # 图片附件字节，由 Agent Loop 预先读入（见下）
}) → BuiltContext {
  request: ModelRequest,          # 中性请求，交给 Provider
  report: ContextReport,          # 每个部分的来源与 token 估算，用于调试与 /context 命令
  overBudget: boolean,            # 当前请求超出可用预算
  compaction?: CompactionPlan,    # 建议或必须执行的压缩（第 6 节）
  mustCompact: boolean,           # 不压缩就无法发出请求
  missingAttachments?: ImageAttachment[],  # 引用了但取不到字节的附件，由 Loop 记诊断
}
```

Context Builder 不做 I/O，也不调用 Provider：指令文件由 `config` / `platform` 在会话开始时读取并传入；需要模型参与的摘要由 Agent Loop 按计划执行。这让它可以用纯数据测试。

用户的 `@文件` 引用在 Core `submit` 时读取并固定为消息快照：原文之后追加 `<file>` 或 `<directory>` 文本块，图片使用既有 `attachments` 通道；读取与截断规则见 [tools.md](tools.md#用户文件引用)。`fileRefs` 只供客户端显示摘要，Builder 不据此读取文件或区别处理内容，文件块照常参与上下文预算与压缩，恢复时使用日志中的内容。

图片附件（[ADR-0023](../decisions/ADR-0023-image-input.md)、[ADR-0090](../decisions/ADR-0090-image-downscale-tiles.md)）：历史条目上的 `attachments` 只是引用（events.md 第 4 节）。若 `ImageAttachment.processed` 非空，投影与估算按顺序展开为这组处理结果，否则发送原图。每个 Step 构建前，Agent Loop 先调 `attachmentsToLoad(history, model)`——与构建共用同一套 6.4 压缩边界——得到本次实际会作为图片发出的文件引用集（模型 `imageInput` 为 false 时为空；跳过摘要/修剪覆盖的条目；含进行中 Turn 被摘要覆盖而重注入的 `message.user`；按最新 20 张实际输出图片整组截断——同一原图的分段要么全部保留要么全部丢弃——再按 `sha256` 去重），再经会话的 `AttachmentStore` 读字节、转 base64 放进 `attachmentData` 传给 Builder。当前模型不能看图且 vision 可用时，Loop 在构建前逐个描述同一投影窗口内最新 20 张上限下的图片附件（用户与工具结果均适用，有 `processed` 时优先发处理结果），复用 Provider 图片适配器；固定指令附同条用户文字或工具名和路径，最大输出 1000 token，不带工具定义或 reasoningEffort。成功或失败均写 `attachment.described`，每个附件只尝试一次；失败警告后继续，Esc 同时取消正在进行的请求。Builder 只读这些事件，不做 I/O。投影规则：

- `imageInput` 为 true 且 `attachmentData` 命中该附件全部待发项（原图或全部 `processed` 分段）的 sha256 → 消息按顺序带上 `images`（`ModelImage`，provider-api.md 第 3 节）；user 消息的图片走消息级 `images` 字段，tool 消息同理。对 `user` 消息中分段数 `> 1` 的原图，投影同时在其 `content` 末尾（紧邻该组图片之前）追加一条英文说明文本块（`Image (original W×H, split into N JPEG tiles ordered top to bottom|left to right, 64 px overlap)`；只缩小未分段的不加；`tool` 消息沿用 `read` 的 `modelContent` 不重复添加）。
- `imageInput` 为 false → 有 `attachment.described` 描述的附件投影为 `[图片 #n 描述（由 <模型> 生成）]\n<描述>`；没有描述或描述失败时保留占位文字 `[image omitted: current model does not support image input]`。
- 任一段或原图数据缺失 → `[image unavailable: attachment file missing]`，整组丢弃不发半截，引用记入 `missingAttachments`；Builder 不记诊断，由 Agent Loop 逐条记 `context.attachment_missing`。
- 占位文字的落位：user 消息追加一个 text 块；tool 消息在 `content` 末尾每个占位前加 `\n` 追加。L1 修剪覆盖的 tool 条目保持原占位说明，不附加任何图片占位或图片。
- **交错位置提示**（ADR-0127 第四阶段，2026-11-27）：`ImageAttachment` 与 `ModelImage` 支持可选 `afterBlock`（兼容扩展，不提升 `formatVersion`，旧版本忽略）。用户提交（ACP 混合内容等保序场景）可声明该图片应插入 user 消息 content 第 N 个文本块（0-based）之后；取 -1 表示插入第 0 块之前（开头，与“在第 0 块之后”区分），越界位置（≥ 文本块数）追加到末尾；投影时按此把占位/描述文本穿插到对应块之后，适配器据此把图片部件穿插进有序文本流，而不是一律堆到全部文字之后。无文本块（纯图片）时带位置的图片仍按位置顺序输出、不丢失。无 `afterBlock` 的附件（read/mcp 工具结果图、旧消息）沿用末尾追加行为不变。带位置与无位置附件混合时：带位置的穿插、无位置的追加末尾。占位/分片说明文本插入文本流后会使 textParts 索引膨胀，图片的 `afterBlock` 在投影时同步重映射到膨胀后的文本块索引（一致重映射，而非按原始索引错位——否则如 `[A,缺失图,B,有效蓝图,C]` 的蓝图会被提前到 B 之前），同一锚点的混合附件（有效图与缺图占位/分片说明交错）按每项输入顺序穿插——重映射时图片只计入锚点严格小于自身位置的占位总数，再加上同锚点中按提交顺序在它之前的占位/说明文本数，故有效图先于缺图提交则落在占位之前、反之在占位之后，而非一律被抬到占位之后；开头锚点 -1 同样按此前驱计数重映射（首图前的 b 个占位对应新位置 -1+b，占位插入开头占据 textParts 最前索引，b≥1 时有效图移出开头 leading 桶、插到对应占位之后，b=0 时保持 -1 仍在最前），未指定 afterBlock 的附件不参与重映射、沿用末尾追加（r1126n-fix2）。压缩后重注入在原 content 前插入固定说明块（占索引 0），原任务内部的顺序仍可保留：原 `afterBlock=N` 平移为 `N+1`、`-1`（开头）平移为 `0`（说明块后、原首块前），再经同一套占位膨胀重映射；重注入前缀与后续插话是额外内容，插话附件的位置提示失真，剥掉 `afterBlock` 追加末尾（r1126n-fix2）。
- `attachmentData` 缺省（`undefined`）是**估算模式**——`describeContext`（`/context` 报告）走这条路：支持看图的模型按实际将发出的图片张数（含分段）和每张 1600 token 估算，并将上述切段说明块计入 `user` 字符/token 估算（超出 20 张上限被整组丢弃时移除该说明并替换为上限占位），不产生 `images` 也不算缺失。
- 全部消息组装完（含 `pendingMessages`）做一次上限后处理：从最新往前按整组保留最多 20 张输出图片（同一原图的全部处理结果要么全留要么全舍），更早的从 `images` 移除（`user` 消息同时去掉对应的切段说明块）并按同一落位规则换成 `[image omitted: exceeds the per-request limit of 20 images]`。

## 3. 组装顺序（稳定的放前面）

[助理段](assistant.md#固定目录)的环境说明使用固定目录。用户指令块列出工作目录，提示使用项目完整路径，并给出未指定项目时的派发目录。设置变更在下一轮写入提示。保留用户级指令，不加载工作目录或固定目录下的项目指令，读取子目录文件也不追加 `AGENTS.md`。

助理将持久化的 `localTimeContext` 作为每条 user 消息末尾的独立文本块，沿用该条记录的时间和时区。系统前缀保持不变。

项目指令之后、环境信息之前注入有界的技能目录（`skills` section，含截断标记），其发现、快照和预算规则见 [skills.md](skills.md) 第 3 节。

1. **基础系统提示**：英文的 Nocturne 身份、先读后改与验证的工作方式、工具使用约定（命令输出自动收集，勿接分页工具——shell 会对末尾接 `more`/`less` 的命令硬拒绝并回以补救说明，见 [tools.md](tools.md) 第 6 节；大量输出先重定向到文件再用 `grep` 工具搜索）、安全边界、按用户语言回复。正文以 [ADR-0021](../decisions/ADR-0021-tui-daily-usability.md) 第 9 条及附录为准；2026-10-08 起按 ADR-0021 修订节更新了开头、先读后写、shell 超时与 task 委派（含 2026-10-31 明确同一步多个 `task` 依次执行、不并行）几条；其中编辑工具一节经 [ADR-0035](../decisions/ADR-0035-apply-patch.md) 第 7 节修订——提示对编辑工具保持中性（"file-editing tools" 标题、不点名 `edit`/`write`/`apply_patch`），两种 `editTool` 能力下是同一份文本以保住缓存前缀。随版本变化，会话内不变。基础系统提示按 [ADR-0133](../decisions/ADR-0133-context-recall.md) 引导模型用 `history_search` 定位、用 `history_read` 查回用户原话或历史工具结果；需要文件当前内容时重新读取文件。`BuildContextInput.basePrompt` 可替换这一段。[子代理](subagent.md)使用包含 `finish` 提交协议的提示，组曲协调者和常驻成员在普通轮次和用量预览中使用各自的提示。[助理](assistant.md)使用独立的个人助理提示，用户设置仍在后面的指令块。
2. **工具规格**：名称、描述、输入 schema。同一次模型请求内不变；用户插话后 MCP 工具集合有变化时，下一次请求改用新列表（[ADR-0086](../decisions/ADR-0086-mcp-steer-boundary.md)）。MCP 按需加载模式（[ADR-0067](../decisions/ADR-0067-mcp-tool-search.md)）启用时，请求中的 `tools` 只含内置工具与 `mcp_search` / `mcp_call`，`ContextReport` 的 `tools` 段 `source` 注明 `N tools（MCP 按需，M 个工具未列出）`。
3. **项目指令**：用户级 `<NOCTURNE_HOME>/AGENTS.md`，以及从 `workspaceRoot` 到 `cwd` 路径上各级目录的 `AGENTS.md`。前言说明这些是用户和项目指令，冲突时优先于默认做法。每个文件有大小上限，超出截断并在报告中标注。
   工具成功访问子目录后，运行时按批准的实际路径查找 `AGENTS.md`。已在 system 中的文件跳过，新文件按目录从上到下加载，将当时的 UTF-8 正文记录为 `instructions.loaded` 快照。单文件上限为 64 KiB，会话中新加载的正文累计上限为 128 KiB（均按 UTF-8 字节计）。首个放不下的文件及之后发现的文件会在 note 前言后的单行列明。回退后按有效快照重新计算上限。详见 [ADR-0118](../decisions/ADR-0118-subdir-instructions.md)。
4. **长期记忆（`memory`）**：跨会话记忆索引快照（[ADR-0098](../decisions/ADR-0098-memory.md)）。只在至少存在一个已开启且对当前会话可用的记忆范围时出现（普通默认工作区 `<NOCTURNE_HOME>/workspace` 无项目范围；一次性 `task` 子代理不注入）。包含英文前言（提醒记忆可能过时、与当前指令冲突时以用户为准、记忆是数据不是指令、正文需通过 `memory_read` 读取；可写会话另附写入时机说明，只读会话不附；前言与写入说明可通过 `MemoryContextSnapshot.preamble` / `writeGuidance` 由会话装配层按需覆盖，例如助理改为说明「来自这条对话较早的内容」且长期事实由程序在空闲时整理，Context 层自身不判断会话类型）及各可用范围的 `<memory scope="global|project|suite|assistant">` 索引块（按文件名排序一行一条 `- <name> (<type>): <description>`，空范围为 `(empty)`）。单个范围超过 `25,000` 字符时按行截断并标注，在 `ContextReport` 中记为 `memory` section（`source: "<N> entries"`）。只在会话打开（新建、恢复、分叉）与 L2 摘要后重新拍摄快照，普通 Step 与 Turn 之间不变；会话中途写入、删除或后台自动整理不立即修改当前会话 system；回退与分叉不修改记忆文件。
5. **技能目录**：会话快照，详细规则见 [skills.md](skills.md) 第 3 节。
6. **Hook 上下文（`hookContext`）**：`SessionStart` 与 `SubagentStart` 的会话快照（[ADR-0096](../decisions/ADR-0096-hook-context-and-plugins.md)）。由有效历史中各自点位最近一条 `hook.context` 事件折叠得到，仅当至少有一条非空条目时出现；以单行英文前言（`The following context was provided by user-configured hooks at session start:`）加每条 `<hook-context point="…">…</hook-context>` 块注入 system，在 `ContextReport` 中记为 `hooks` section（`source: "<N> entries"`）。只在打开、恢复、分叉与 L2 摘要后变化，普通 Step 之间与 Turn 内保持不变；无 Hook 或无快照时不出现该 section。
7. **环境信息**：操作系统、shell、工作目录、会话创建日期（取会话元数据的创建时间，恢复时不变）。Shell 行由会话级 resolver 在会话打开（新建或恢复）时按当时的生效 shell 生成一次（ADR-0022，与 `spawnShell` 同源），内容为 `Commands run with <名称>（<可执行文件>）<调用形态>: <语法说明>`——`cmd` 说明 `&` 是顺序执行而非后台（长命令直接执行并调大 `timeoutMs`），并提醒 `findstr` 控制台代码页关键词无法匹配 UTF-8 输出中的非 ASCII 文字；`pwsh`/`powershell` 说明 PowerShell 语法（7+ 支持 `&&`/`||`，5.1 不支持）；Git Bash 说明 Windows 路径写法（`C:/…` 或 `/c/…`）与 MSYS 参数转换；`sh` 说明 POSIX sh 语法。取会话级的值，不在每个 Step 刷新，避免破坏缓存前缀。会话中途切换 shell 时该行**不改写**（改它会让整段历史的提示缓存失效）：`session.config_changed { shell }` 折叠时在事件位置生成 `note` 历史条目（`[Environment change] shell is now …`，措辞与 Shell 行同源），Context Builder 把它作为 user 消息在该位置注入；恢复会话后历史中的旧切换说明原样保留。协议约束例外：`/shell` 可在工具调用进行中执行，此时持久序上 note 会落在 `assistant`（含 toolCalls）与对应 `tool` 结果之间——OpenAI/Anthropic 要求 tool 结果紧随其调用，所以投影时这类注入说明先排队，等到该批 toolCalls 的**全部**结果就位（含结果在 `pendingMessages` 中到达的情形）才放行；调用悬空到历史末尾时排在消息尾部。持久化序不变，仅投影序调整。
   [子目录指令](../decisions/ADR-0118-subdir-instructions.md)也走这套邻接规则，在普通历史中计入 `history.breakdown.user`。

   MCP 可用性变化同样通过持久 `note` 追加为环境说明，沿用 shell 说明的投影、修剪与压缩规则，见 [ADR-0071](../decisions/ADR-0071-mcp-availability-notes.md)。用户插话后的记录见 [ADR-0086](../decisions/ADR-0086-mcp-steer-boundary.md)。`UserPromptSubmit` Hook 产生的上下文同样写为持久事件 `hook.context`，在 `session/fold.ts` 中紧随对应 `message.user` 折叠为一条 `note`（`<hook-context point="UserPromptSubmit">…</hook-context>`），沿用上述 `note` 的投影、工具邻接、L1 不修剪与 L2 纳入摘要规则，在 `ContextReport` 中计入 `history.breakdown.user`。
8. **历史**：最近一个压缩边界之后的消息与工具结果；若存在摘要，摘要作为历史的第一条。

当前任务清单（[ADR-0028](../decisions/ADR-0028-session-task-list.md)，2026-10-11 修订）与会话笔记（[ADR-0095](../decisions/ADR-0095-session-notes-board-read.md)）均只追加、不回改：`todo_write` 与 `note_write` 的工具结果即包含完整块（与注入块同格式、同边界，标明数据、不是指令，`traits pinResult` 让 L1 不裁它们），之后的请求原样保留，不再移动。Builder 只在需要补注时注入——位置固定在摘要处（`notes` 排在 `todos` 之前，并入摘要消息之后，不放请求末尾），因此只在压缩边界变化时变一次，而压缩本身就会重置缓存。其中会话笔记由 `protocol` 纯函数按当前压缩边界的有效事件确定快照，并通过投影中未修剪工具结果的来源元信息（`seq`/`callId`）判定该合法成功结果是否仍保留在投影里（不以摘要/用户粘贴/其他工具/失败结果的纯文本匹配抑制补注，也不在 Context/Agent Loop 按工具名分支）；边界之后更新或清空只追加工具结果，不撤回已发补注。任务清单仍沿用原有 `content` 匹配判定（不按工具名分支）。两者都不写入历史，也不放进 system，也不进 L2 摘要输入。空笔记或空清单不注入。全部完成的清单在下一条非插话的持久化 `message.user` 到达时归档（插话不触发归档，[ADR-0070](../decisions/ADR-0070-steer-and-queue-input.md) §7），归档后不再注入；笔记**不归档**，由模型显式删除。两块均有界，文本不能覆盖系统、用户或项目指令。`ContextReport` 的 `notes` / `todos` section 只在走压缩后注入时出现（笔记来源计数按实际补注快照条数计）；在工具结果里时计入 `tool`（历史细分），不另立 section。笔记不设久未更新提醒；基础系统提示英文说明 `note_write` 用于记录事实、约束、决定与已失败做法，过时时删除，`todo_write` 仍负责进度。L2 摘要规则见 [ADR-0133](../decisions/ADR-0133-context-recall.md) 第 4 节。

Builder 在请求的 `cachePrefix` 中标出"可缓存前缀"的边界：全部 system 块加全部消息（只追加保证每次请求都是下一次的严格前缀）。是否以及如何使用提示缓存由 Provider 适配器决定（Anthropic 的做法见 [providers.md](providers.md) 第 4 节）。

**循环说明**（[ADR-0063](../decisions/ADR-0063-loop-guard.md)）：同一 Turn 内同一调用连续第 `warnAt` 次（默认 3）返回完全相同的结果时，Builder 在该条 `tool` 消息的 `content` 末尾追加一段英文说明（前导空行 + `[Loop guard] In this turn, the tool "<name>" has returned an identical result <n> times in a row …`），告诉模型继续重复不会得到新信息、要么换做法要么停下说明。它**不写事件**：说明由 `loopGuardWarnings(events, config)` 从持久事件按与 Agent Loop 相同的签名与计数规则重建（`protocol/loop-guard.ts`），投影时按 `tool.completed` 的 seq 挂上去。因此同一份历史每次构建结果逐字节相同、位置固定在原结果之后（L1 修剪成占位时说明同样保留），下一次请求只是上一次的严格前缀，缓存不被打断；回放与恢复也一样。`config` 取本 Turn 的 `turn.loopGuard`，`false` 时不生成任何说明。判定点与 `loop_detected` 停止见 [agent-loop.md](agent-loop.md) 第 3.9 节。**清单久未更新提醒**（[ADR-0028 2026-10-25 修订](../decisions/ADR-0028-session-task-list.md)）走同一套确定性投影机制：当前清单存在且有未完成项时，从最近一次成功的清单更新后每满 30 次有效 `tool.completed`（跨 Turn 累计，`cancelled`/`interrupted` 不计），在该条 `tool` 消息末尾追加 `[Task list] ...` 提醒（与循环说明同处一条时排在循环说明之后，L1 修剪后同样保留）。

### 3.1 分支变化说明（ADR-0079）

每个 Turn 准备请求前，Runtime 有超时地读取当前 Git 分支（游离 HEAD 为提交号前 8 位），与有效历史里最近的 `session.config_changed.branch` 比较。首次读取只持久化基准，不生成说明；变化时持久化新旧分支，在该事件位置折叠为一条 `note`，只说明分支从何处切到何处，以及之前读到的文件内容可能已过时。非仓库、读取失败和超时不记录、不说明，也不阻断 Turn。

分支基准和 note 沿用 MCP 环境状态的有效事件规则：恢复时从日志重建，能发现离线切换；对话回退和分叉按有效事件前缀重建基准，文件回退保留比较基准。note 沿用现有 user 角色投影和工具结果邻接规则，L1 不修剪 note，L2 将其随被覆盖历史纳入摘要，不另加系统提示。分支显示和切换见 [desktop.md](../apps/desktop.md#54-状态栏与上下文)，写入过时文件仍由文件 guard 判定。

### 3.2 用户停止后台命令（ADR-0083）

`session/fold.ts` 从有效 `shell.task_stopped(source: "user")` 收集尚未进入回合的停止任务，在随后第一个 `turn.started` 折叠为现有 `note`，使用原有 user 角色投影和工具结果邻接规则。每个任务一句：`[Background command] Stopped by the user: <name> (taskId: <taskId>).`，name 取启动名字或命令首行，至多 200 字符。它不生成 message.user、待发输入或客户端对话条目，不主动开回合。

此 note 在首次追加后和其他 note 一样留在历史，按现有规则投影、修剪和压缩，不因回合结束而删除；除压缩边界外，后续请求保留已发送的消息前缀。后续 turn.started 不再为同一任务新增第二条说明，日志中的停止事件与 Turn 边界保证恢复后仍只追加一次。停止发生在回合进行中时等待下一回合；分叉不继承来源前缀里的待说明任务。模型停止只从 shell_kill 工具结果获取，不附此 note。

## 4. 基本原则

- **增量构建**：除压缩边界外，不改写已经发给模型的历史，让相邻 Step 的请求共享最长前缀。
- Code Mode 嵌套调用（带 `parentCallId`，[ADR-0137](../decisions/ADR-0137-code-mode.md) §6）不进入历史条目，模型只看到所属 `execute` 的调用与结果；它们不构成步骤边界，也不参与循环提醒、清单提醒和 `history_read` / `history_search`。关闭 Code Mode 后，历史中的 `execute` 调用与结果按普通工具调用原样投影，与合奏工具卸载后的历史相同。
- 旧会话日志中无内容且无工具调用的 assistant 条目在请求投影时跳过；事件日志本身保持原样，避免向 Messages 接口发送空消息。
- **每一项都有上限**：工具结果在执行时就按预算截断（见 [tools.md](tools.md)），指令文件有上限，任何注入内容都不能无界增长。上下文层不负责修补无界输入。
- **可解释**：`ContextReport` 列出每一部分的来源与估算 token，用户和开发者能看到"窗口被什么占满了"。`history` 段附带 `breakdown`（[ADR-0046](../decisions/ADR-0046-desktop-tauri.md) 第 5 节）：user / assistant / tool / summary 各自的字符数与估算 token，四项之和即该段总数——assistant 的 toolCalls 序列化归 `tool`（调用上的 `providerData` 含在这次序列化里）、推理块的文本与该块上的 `providerData` 归 `assistant`、L1 修剪占位归 `tool`、摘要注入（含最近文件提示）归 `summary`、以 user 角色投影的 note 归 `user`；图片附件不计入任何一项（`report.images` 单列），其占位/描述文字随所在消息归类。估算模式与正式请求同口径给出。跨服务商或跨协议被剥掉的 `providerData` 不计入。

## 5. Token 预算

```text
可用输入预算 = model.contextWindow − 输出预留（min(maxOutputTokens, 上限)；maxOutputTokens 未知时按兜底值预留，只用于本地估算，见 [provider-setup.md](provider-setup.md) 第 7 节）− 安全余量
当前估算     = 最近一次同一模型主请求的 inputTokens + outputTokens + 此后新增内容的估算
```

`inputTokens` 已包含缓存读写，不重复加缓存用量（[events.md](../protocols/events.md) 的 Usage 口径）。`inputTokens` 为 0 的用量不作锚点（真实请求至少带有系统提示，输入不可能为 0）。锚点之后发生图片描述、压缩或切换模型/服务商（包括切走再切回）即失效；没有有效锚点时完全使用估算，直到主请求再次返回用量。摘要请求不建立锚点。

所有字符估算统一为：CJK 统一表意文字、假名、谚文、全角标点按 1 字 1 token，其余按 4 字符 1 token；适用于纯估算、锚点后的增量、保留区边界和 `/context`。各 section 仍展示本地估算，总用量在有效时采用上游锚点。估算用于预算和压缩判定，不是计费用量。

明细（各 section，history 用四项细分而不重复该段总数，再加上 `report.images`）按上面的字符估算。正文与推理块的 `providerData` 计入 assistant 明细。总量比这些明细之和更大时，`report.unattributedTokens` 等于差额，且只在差额为正时出现；桌面端这一行显示为「其他」，TUI 与 CLI 的 `/context` 显示为 `other`。明细之和大于总量时不设该字段，并在所有压缩与预算判定完成后按比例缩小报告中各 section、`history.breakdown` 四项和 `report.images` 的 `estimatedTokens`（最大余数法取整），取整后各 section 与图片之和恰好等于总量、`history` 四项之和恰好等于缩放后的 `history`，各 `chars` 保持不变。无锚点时，压缩判定用的 `estimatedTokens` 仍不含这部分 `providerData`，与补记之前的字符估算相同；有锚点时总量就是锚点，不随明细调整。

protocol.estimateTokenUnits 返回未取整的四分之一 token 单位；estimateTokens 统一 ceil(units / 4)。技能目录按单位增量累计、最后取整，避免逐项重扫整段文本，输出与预算保持相同。

图片附件按**每张固定 1600 token** 计入估算（`IMAGE_TOKEN_ESTIMATE`），与实际分辨率、base64 长度无关——base64 长度绝不进入字符/token 估算；`report.images` 仅在 count>0 时给出 `{ count, estimatedTokens }`（`/context` 显示为 `images` 行），占位文字按普通字符计入。

## 6. 压缩

### 6.1 两级压缩

工具声明 `pinResult: true` 的结果不参与 L1 修剪，持久化特性由历史投影读取；L2 摘要的固定指令要求列出已加载技能名，摘要后允许重新加载正文。工具结果的执行时输出预算仍适用。

每一级都以持久化事件 `context.compacted` 记录，使后续构建结果确定、可恢复：

| 级别 | 做法 | 成本 | 事件内容 |
|---|---|---|---|
| L1 修剪（prune） | 把 `throughSeq` 及之前的非固定工具结果替换为占位说明，并截短对应调用的长字符串参数（签名例外见 §6.5）；调用与结果仍成对保留 | 无模型调用，确定性 | `kind: "prune"`、`throughSeq` |
| L2 摘要（summary） | 用模型把 `throughSeq` 及之前的历史总结为一段结构化摘要（目标、已完成、关键文件、未决事项） | 一次模型调用 | `kind: "summary"`、`throughSeq`、`summary` |

### 6.2 职责划分

自动摘要和手动 `/compact` 成功后均在 `context.compacted` 保存请求的 `usage` 与 `model`，仅供跨会话统计读取，不改变状态折叠或会话视图的 Turn 用量累计（[ADR-0053](../decisions/ADR-0053-usage-and-cost.md#修订)）。

```text
Context Builder（纯计算）  → CompactionPlan { kind, throughSeq, summaryRequest? }
Agent Loop                 → prune：直接写入事件
                             summary：用 summaryRequest 调用 Provider，成功后写入事件
```

### 6.3 边界规则

`throughSeq` 必须指向一个**已闭合的步骤边界**，即以下两者之一：

- 某个 `turn.completed` 事件；
- 某条 `message.assistant` 的所有工具调用都已结算后，其最后一个 `tool.completed` 事件。

因此压缩永远不会把一对工具调用与结果拆到边界两侧，也不会切进一条消息内部。

修剪和摘要共用保留区 `K = min(clamp(0.2·B, 20k, 40k), 0.25·B)`（`B` 为可用输入预算，[ADR-0037](../decisions/ADR-0037-compaction-retention.md)）。从最新摘要之后、之前确有新内容的闭合边界中，选择最早且其后历史估算不超过 `K` 的边界；其后的最近原文保留。最后一步本身超过 `K` 时退到最新闭合边界；摘要请求装不下时继续按 §6.6 提前边界。

进行中的 Turn 被摘要覆盖时（长 Turn 的中途压缩），该 Turn 的 `message.user` 原文在摘要之后保留，模型不会丢失当前任务的原始要求。重新注入的消息**紧跟摘要**（压缩后清单注入若存在，排在两者之间）、位于保留区**之前**，首块是固定说明「这是被摘要覆盖后重新附上的原始请求，不是新的请求，其后是真实进展，不要从头重做」。它在时间上先于保留区里的一切进展；若放在请求末尾，最新一条 user 消息会被模型当成新请求而从头开工（日志分析：摘要压缩后待办被重置、重复开工检查）。摘要请求切片按运行期补注的对象身份跳过它（不按正文文本判定，避免误删同文用户消息）。该 Turn 里被覆盖的插话（`message.user(steer: true)`，[ADR-0070](../decisions/ADR-0070-steer-and-queue-input.md)）按提交顺序并入**同一条**重新注入的消息（原始请求在前、插话在后），它们的图片附件同样计入本次重注入的附件集；插话不单独成为一条新的 user 消息，否则会被当成新请求。

### 6.4 多次压缩的叠加

- 同一会话中，每种压缩的 `throughSeq` 必须严格递增；Agent Loop 保证这一点，折叠时遇到不递增的压缩事件视为不变量被破坏（记录诊断并忽略该事件）。
- **摘要是累积的**：新摘要的输入是"上一个摘要 + 其后到新边界为止的历史"，因此只有最新的摘要生效，更早的摘要与其覆盖的历史都不再进入上下文。
- 最新摘要首行为 `[会话历史摘要]（覆盖 seq ≤ N；原文可用 history_read / history_search 查）`，`N` 为摘要的 `throughSeq`。回读只在历史末尾追加工具结果，已投影的历史前缀保持原样。工具契约见 [tool-api.md](../protocols/tool-api.md#5-示例示意)。
- **子目录指令保留原文**。L1 保留其历史 note。L2 生效时，取摘要事件之前的所有有效 `instructions.loaded` 快照，按 `source` 排序合并成一条补注，放在摘要之后、会话笔记与任务清单之前。摘要生效后新加载的指令仍追加到历史。补注单列 `subdirInstructions` 统计，来源列出相对路径，正文按事件投影时的内容计量。
- **修剪只作用于最新摘要之后的历史**：生效的修剪截止点是最新摘要之后、`throughSeq` 最大的那次修剪；覆盖的工具结果与调用参数按 §6.5 投影。
- 最新摘要之后附上「本会话最近读过或改过的文件」提示：从被覆盖的 `tool.started.subjects` 中取 `kind: read/edit` 的路径，去重、最近优先，最多 20 个；不按工具名判断、不带文件内容。来源仍是持久事件，恢复后投影相同，不改变旧会话的事件重放与状态折叠结果。
- 有效历史 = 最新摘要（若有）+ 最近文件提示 + 摘要之后的事件（修剪截止点之前的工具输出替换为占位）+ 被覆盖的进行中 Turn 的 `message.user` 原文。

### 6.5 触发

- 摘要阈值 `S` 来自 `compaction.threshold`（默认 `90%`，格式与分层见 [config.md](config.md) §2）；修剪绝对上限 `L` 来自 `compaction.pruneLimit`（默认 `200000` token，`0` 表示不设绝对上限，[ADR-0066](../decisions/ADR-0066-prune-limit.md)）；修剪阈值 `P = min(0.8·B, S, L)`（`L = 0` 时退回比例阈值 `P_rel = min(0.8·B, S)`）。估算超过 `P` 时先尝试修剪；修剪后或不可修剪时仍超过 `S` 才尝试摘要。这类压缩是预防性的（`mustCompact = false`）。若模型声明 `capabilities.historyPrune === false`（见 [ADR-0066](../decisions/ADR-0066-prune-limit.md#修订2026-11-15模型级禁用-l1-修剪capabilitieshistoryprune)），Builder 跳过修剪计划（`P` 与 `L` 不起作用），预防性路径仅在超过 `S` 时直接给出 `summary`，`mustCompact` 或 `context_overflow` 时也直接尝试 `summary`；已有 `prune` 事件照常投影，手动 `/compact` 不受影响。
- **修剪不足时升级为摘要**（[ADR-0063](../decisions/ADR-0063-loop-guard.md) §2、[ADR-0065](../decisions/ADR-0065-compaction-per-request.md) §3、[ADR-0066](../decisions/ADR-0066-prune-limit.md) §3）：本次模型请求前刚执行过修剪（`compactionState.pruneAttempted`）而重建后的估算**仍在比例阈值 `P_rel = min(0.8·B, S)` 以上**时，同一配额窗口内接着给出 `summary` 计划，不必等再次超过 `S`。只因为超过 `L` 而修剪、修剪后仍高于 `L` 但低于或等于 `P_rel` 的，不升级为摘要，等待回收量再次满足下述门槛。判定同样在 Builder 的压缩计划里，Agent Loop 只执行计划。这一次摘要算作当前请求窗口内的那一次，失败按 §6.6 处理，不额外重试。
- `S = B`（`100%` 或绝对值达到预算）时两种预防性压缩都停用，只在超预算或 `context_overflow` 时走强制路径。
- 请求已超出预算，或 Provider 返回 `context_overflow` 时，`mustCompact = true`（见 [agent-loop.md](agent-loop.md) 第 3.5 节）。
- 用户可以用 `/compact` 手动触发摘要，走同一条路径。

落地细节（自动摘要自 Phase 3 起启用，与手动 `/compact` 共用同一条 L2 路径）：

- Builder 的 `compaction` 计划按序给出：超过 `P` 且存在更新于当前修剪点的保留区边界时，用修剪前后同一投影口径计算实际回收的估算 token（工具结果占位、调用参数截短及图片均计入）。基础回收门槛为 `R = min(20k, 0.1·B)`；若本次仅因超过 `L` 触发，即非强制、`L > 0` 且估算不高于 `P_rel`，门槛提高为 `max(R, L/2)`（默认 100k）。超过 `P_rel`、强制压缩或 `L` 不参与时仍用 `R`；`pruneLimit = 0` 保持原有门槛。回收不足时跳过；超过 `S`、本次请求窗口已修剪后仍在 `P_rel` 以上（上一节）、或必须压缩时再尝试 `summary`（计划携带 `summaryRequest`）。两种计划的判定都在 Builder 内完成，Agent Loop 只按计划执行。
- **两次模型请求之间每种压缩至多执行一次**（[ADR-0065](../decisions/ADR-0065-compaction-per-request.md)）：每次模型请求完成（`message.assistant` 写入）后清零修剪和摘要的「已尝试」标记，长 Turn 在后续步骤再次超过阈值时可以继续自动修剪或摘要；但摘要请求一旦失败，本 Turn 内不再尝试摘要（§6.6），之后若超预算或收到 `context_overflow`，能修剪就修剪，否则以 `compaction_failed` 结束；同一请求窗口内 `context_overflow` 到达时从未尝试过的下一级继续（prune 未试过先 prune，否则 summary），两级都已尝试后仍溢出发 `compaction_failed`。
- `summary` 计划执行成功后重建一次；重建结果仍超硬预算时不再追加尝试，Turn 以 `error(code = "compaction_failed")` 结束。
- **L2 摘要成功后重跑 `SessionStart` 与刷新长期记忆快照（[ADR-0096](../decisions/ADR-0096-hook-context-and-plugins.md)、[ADR-0098](../decisions/ADR-0098-memory.md)）**：无论是 Turn 内自动 L2 摘要还是手动 `/compact`，在 `context.compacted(kind="summary")` 写入之后、下一次模型请求（重建上下文）之前，以 `{ resumed: false, source: "compact" }` 重新运行 `SessionStart` Hook（若结果与当前快照不同则写入 `hook.context`），并重新拍摄一次长期记忆索引快照（摘要本身不纳入记忆内容），使下一次模型请求即刻使用更新后的 `hookContext` 与 `memory` section（此事件同时使上游锚点失效）。
- 摘要可以在 Turn 进行中发生：此时摘要边界只落在已闭合的步骤边界上（6.3），被覆盖的进行中 Turn 的 `message.user` 原文由 Builder 依据 `state.openTurn` 在摘要后重新注入。
- prune 的呈现：最新摘要之后、`throughSeq` 及之前的非 `pinResult` 工具结果替换为占位说明（保留工具名与参数摘要，标注"输出已省略"）；参数摘要来自 `tool.started.input` 折叠进历史条目的 `inputSummary` 字段（见 [events.md](../protocols/events.md) 第 8 节）。对应 assistant `toolCalls` 的参数同时按 JSON 结构递归投影：保留对象所有键、数组顺序、数字、布尔、null 和短字符串；超过 200 字符的字符串保留前 200 字符，追加 `…[已省略 N 字符]`。常量位于 `build.ts`，不按工具名分支；可解析的 `rawInput` 按同一规则序列化，解析失败的原文保留。范围由结果的 seq 与 `pinResult` 决定，不能只看 assistant 的 seq。
- 参数签名例外：同源回传时，若该 assistant 的任一内容块或调用含 `providerData`，整组调用参数原样保留；Context 不解释不透明数据，以此覆盖推理块签名和并行调用只在首项带签名的情况。跨服务商/协议按第 7 节剥离专有数据后可正常截短。所有修剪仅改投影，不改事件；同一历史重建逐字节一致，截止点不变且只追加历史时已有前缀保持一致。`projectedTokens`、回收量及 `ContextReport.history.breakdown.tool` 的字符数/token 均以最终参数投影计数。

占位说明固定为 `[输出已省略] 工具 <工具名>（<参数摘要>）的结果（seq N）已被修剪。需要当时的原文用 history_read 读取；需要文件当前内容请重新读取文件。不要凭记忆复述或补写。` 无参数摘要时省略该括号。`N` 为工具结果事件的 `seq`，同一份历史每次构建逐字节一致。升级后的缓存变化见 [ADR-0133](../decisions/ADR-0133-context-recall.md) 第 6 节。

### 6.6 摘要请求本身的约束与失败处理

摘要流的中性 `usage` 事件与正文一起返回，只有成功的摘要写入用量；失败、超时或中断仍不写任何压缩事件。

- **沿用主请求前缀**：摘要请求直接复用主请求的全部 system、工具声明，以及投影中直到边界的消息，包含上一个摘要、修剪占位与当前模型的图片投影。末尾追加一条 user 消息，禁止调用工具，给出按显示顺序排列的 seq，并按 [ADR-0133](../decisions/ADR-0133-context-recall.md) 第 4 节要求生成摘要。`cachePrefix` 覆盖全部 system 与边界内消息，末尾摘要指令不缓存。请求省略 `reasoningEffort`。
- **摘要请求必须装得进窗口**：沿用前缀装不下时，退回独立 system + 文本转录 + 空工具集。助理启用 `retainBasePromptInTranscript`，转录请求在压缩指令前保留助理基础提示，选择边界时一并计入预算。转录沿用修剪规则。仍装不下则把边界提前到更早的闭合边界；不存在任何可行边界时不给出计划。沿用前缀的请求失败时（非中断），也以同一 `throughSeq` 退回文本转录再试一次——有的网关不接受末尾是截断历史里 `tool_result` 的请求，两种形式都失败才算这次摘要失败。自动压缩与 `/compact` 共用该路径。
- **边界只取新内容**：候选边界必须落在最新摘要的 `throughSeq` 之后（即摘要覆盖之后存在新的闭合边界）；最新摘要之后没有新内容时不给出计划，手动 `/compact` 因此返回 `compaction_failed` 而不是对同一历史再压出第二份摘要。
- **摘要输出有上限**（默认约 4,000 token），并作为有界内容写入事件。
- **回退转录**：`renderTranscript` 为每条消息加 `[seq N]`，只渲染正文与工具调用及结果。每个图像附件写为 `[image: <label ?? file>]`。沿用前缀的请求保留主请求的图片投影。
- **摘要只取非空文本**：有非空文本即采用并忽略模型输出的工具调用；只有工具调用、推理或空文本则按摘要失败处理，不执行工具。
- **失败、超时、被中断**：不写任何压缩事件，会话历史不变。
  - 预防性压缩失败：本 Step 照常使用未压缩的上下文，不发出 `runtime.warning`；本 Turn 内不再尝试预防性压缩，避免每个 Step 重复失败。
  - 必须压缩却失败（或没有可行边界）：Turn 以 `error` 结束，`error.code = "compaction_failed"`，提示用户手动 `/compact` 或切换到更大窗口的模型。
- 摘要请求遵守与普通请求相同的重试规则，但只尝试一轮，不嵌套压缩。

### 6.7 阶段安排

Phase 2 提供自动修剪与手动 `/compact`；Phase 3 加入自动摘要（6.5）。

## 7. 切换模型或 Provider

[导入会话](sessions.md#会话导入)的来源轮次不参与服务商同源匹配，即使本机恰有同名服务商。折叠时按工具事件的 `imported: true` 将调用参数和结果转成普通文字记录，按原顺序投影为文本，不向模型发送工具调用或工具结果块。未标记的工具继续按原有规则投影。

ADR-0061 将下述同一来源条件扩展到正文与工具调用的 `providerData`：不满足时正文保留文字、去掉 provider/providerData，工具调用保留中性字段、去掉 providerData；签名推理块沿用丢弃规则。满足时三者原样回传。Context 不解释签名、不填占位值，Gemini 的缺签名兜底在适配器中完成。

历史中的内容大多是中性的（文本、工具调用、工具结果），可以直接用于新模型。例外：

- 推理内容若携带 Provider 专有数据（签名、加密内容），只能回传给产生它的 Provider **且同一协议**（ADR-0026 §6）：历史 `message.assistant` 记录的协议与当前模型的生效协议相同才保留 `providerData`，否则（跨 Provider、跨协议，或新模型协议无从比对时）丢弃这类推理块的专有数据。历史条目缺 `protocol` 字段（旧日志）时按旧规则只比较服务商。
- 新模型不支持图片输入（`capabilities.imageInput` 为 false）时，历史中的图片附件优先使用已持久化的描述；vision 可用时在下一次请求前补描述，没有描述则投影为占位文字 `[image omitted: current model does not support image input]`——附件引用仍在历史里，切回支持图片的模型后同一附件会重新以图片发出（第 3 节投影规则）。同一逻辑还产出另外两种占位：`[image unavailable: attachment file missing]`（附件文件读不回）与 `[image omitted: exceeds the per-request limit of 20 images]`（超出单请求 20 张上限的较旧图片）。
- 新模型窗口更小时，按第 6 节的规则压缩。

这些判断依据 `ModelInfo.capabilities` 与内容块上记录的来源 Provider，而不是按 Provider 名字写分支。

## 8. 暂不设计

仓库地图（repo map）、语义检索（含记忆的向量检索与跨会话全文搜索）。它们将来可作为新的上下文来源（section）接入第 3 节的顺序中，并在 `ContextReport` 中可见。

## 回退说明

[ADR-0041](../decisions/ADR-0041-checkpoints-rewind-fork.md) 使用既有 `note` 条目：只回退对话时插入「对话已回退，但文件保持回退前的状态，可能包含已撤销对话中的改动」；只还原文件时追加「用户把以下文件还原到了某一轮之前的状态：<成功路径列表>」；两者一起回退无需 note。图片描述与已尝试描述的缓存只从有效事件派生，被撤销的描述不继续投影。压缩边界随有效历史截断，原始日志中的角色用量保持累计。
