# Agent Loop

> 状态：已接受 v0.2 ｜ 前置阅读：[overview.md](overview.md) ｜ 相关契约：[events.md](../protocols/events.md)、[tool-api.md](../protocols/tool-api.md)、[provider-api.md](../protocols/provider-api.md)

本文定义一次 Turn 从开始到结束的完整流程。Agent Loop 只做编排：它不知道工具的具体行为、不知道 Provider 的协议、不知道权限规则、也不知道界面如何显示。

## 1. Turn 的边界

- **开始**：客户端调用 `session.submit(input)`，会话处于空闲状态。Runtime 写入 `turn.started` 与 `message.user`。
- **进行中**：若干个 Step。每个 Step 是一次模型请求；模型返回工具调用时执行工具，然后进入下一个 Step。
- **结束**：先执行已注册工具的通用 `finishTurn(sessionId, turnId)` 资源收尾（按函数去重，持久化失败也尝试），再写入 `turn.completed`。`reason` 的取值与含义见 [events.md](../protocols/events.md) 第 3.1 节。**任何出口**在写入 `turn.completed` 之前，都必须先结算本 Turn 中所有尚未结算的工具调用（第 2 节的 `finish`）。

MVP 中会话同一时间只有一个 Turn。Turn 进行中再次 `submit` 仍会被拒绝（`session_busy`）；运行中追加指令（插话）与输入排队改用 `session.enqueueInput`（[ADR-0070](../decisions/ADR-0070-steer-and-queue-input.md)）。CLI 在 Turn 期间只接受中断；插话与排队由桌面、手机和 TUI 提供。待发输入是 Runtime 内存状态，不进日志。

支持插话的外部配方通过同一会话的并发 ACP prompt 送达。参见 [ADR-0138 第 10 节](../decisions/ADR-0138-external-agent-sessions.md#10-运行中插话)。

## 2. 伪代码

以下为设计说明，不是实现代码。所有 `emit` 持久化事件都会等待日志写入完成；写入失败时抛出 `PersistenceError`，处理见第 3.6 节。

```text
runTurn(session, input, signal):
  emit turn.started, message.user(input)
  hooks?.run("TurnStart", { text: input })          # Phase 5，可选；block → return finish("error", hook_blocked)
  prepareTools?.(signal)                          # 可选工具边界准备；运行时在此等待初始 MCP、调用 prepareTurn 恢复并切换暂存工具（见 mcp.md §4），子会话和压缩不注入
  step = 0

  loop:
    if signal.aborted:           return finish("aborted")
    if config.maxSteps 已设置 and step >= config.maxSteps:
                                 return finish("max_steps")
    step += 1

    # 1. 构建上下文（纯计算）；需要压缩时执行压缩计划后重建
    built = contextBuilder.build(session.state, tools.specs(), model)
    while built.compaction and 该计划类型本 Turn 未尝试过:
      ok = runCompaction(built.compaction, signal)       # 见第 3.7 节；每类每 Turn 至多一次
      if not ok and built.mustCompact: return finish("error", compaction_failed)
      built = contextBuilder.build(session.state, tools.specs(), model)
    if built.overBudget:         return finish("error", compaction_failed)

    # 2. 调用模型并消费流
    messageId = newId()
    result = streamWithRetry(provider, built.request, signal):
      text / reasoning 增量 → emit message.assistant.delta（临时）
      tool_call             → 分配 callId，记录 providerCallId
      usage / finish        → 记录
    emit message.assistant(messageId, content, toolCalls, usage, timing, finishReason)

    # 3. 按结束原因决定去向（在执行任何工具之前）
    switch result.finishReason:
      "aborted"        → return finish("aborted")          # 流式中被中断；不完整的工具调用已丢弃
      "length"         → return finish("truncated")
      "content_filter" → return finish("refused")
      "stop"           → if toolCalls is empty:            # 安全点 2（ADR-0070 §2）
                          if deliverSteers(): continue     # 有插话：写入后继续下一个 Step，不结束 Turn
                          if deliverContinuation(): continue   # 注入点 continueTurn（第 3.10 节）
                          return finish("done")
      "tool_calls"     → if toolCalls is empty: return finish("error", unexpected_finish)
      "other"          → return finish("error", unexpected_finish)
    # 只有 stop / tool_calls 且存在工具调用时才会走到这里

    # 4. 按模型给出的顺序执行工具
    for call in toolCalls:
      if signal.aborted: break
      outcome = toolExecutor.execute(call, scope(session, signal))
      # execute 内部：校验 → PreToolUse Hook → 输入预检（可选 validateInput，
      #   tools.md 第 3 节 2.6 步）→ 权限主体 → 解析资源 → 权限（ask 时先经
      #   PermissionRequest Hook，可能等待用户）→ tool.started → 执行
      #   → PostToolUse Hook → 归一化 → tool.completed
      if outcome.approvedSubjects: load and persist any new subdirectory instructions
      if outcome.stopTurn: return finish("aborted")         # 用户选择"拒绝并停止"；剩余调用由 finish 结算
      if loopGuard 命中 stopAt:                            # ADR-0063；签名与计数见第 3.9 节
        return finish("error", { code: "loop_detected", message })
      if deps.shouldFinish?(session.state): return finish("done")   # Phase 6 注入点（subagent.md 第 2 节）
    if signal.aborted: return finish("aborted")
    deliverSteers()                                        # 安全点 1（ADR-0070 §2）：工具全部结算后、下一次请求前
    # 回到循环顶部：工具结果与插话都已写入会话，下一次 build 会把它们带给模型

# 注入点（ADR-0070 §2）：与 prepareTools / shouldFinish 同形，Agent Loop 不认工具名、
# 不认 Provider；子会话与压缩不注入，即没有插话
deliverSteers() -> bool:
  if signal.aborted: return false                        # 中断信号已触发时不消费
  taken = deps.takeSteers?.() ?? []                      # 同步取出并立刻从待发列表移除、发 input.pending 快照
  for item in taken:                                     # 按提交顺序逐条写
    emit message.user(item, steer = true)                # 此后不可再编辑或撤回（input_consumed）
  if taken 非空: afterSteers?(signal)                    # 写入后、下次请求前；continueTurn 不经过这里（ADR-0086）
  return taken 非空

# 注入点（ADR-0076 §4.3）：只在安全点 2 调用；子会话不注入
deliverContinuation() -> bool:
  if signal.aborted: return false
  item = await deps.continueTurn?.(signal)
  if item is undefined or signal.aborted: return false
  emit message.user(item, steer = true)
  return true
```

第二个安全点在第 3 步的 `"stop"` 分支里：用户的选择是「等它说完再接」，所以不打断模型流，只是不结束 Turn。

## 2.1 排队的接续

一个 Turn 以 `done` 结束后，Runtime（不是 Agent Loop）取队首一条排队输入作为新的 `submit`，等它再次以 `done` 结束后取下一条（[ADR-0070](../decisions/ADR-0070-steer-and-queue-input.md) §3）。其他结束原因（`aborted`、`error`、`truncated`、`refused`、`max_steps`）把剩余待发输入转成排队并暂停（[助理段](assistant.md)除外），不自动发送（§4）。新 Turn 与普通提交完全相同：TurnStart Hook、附件、`@` 引用、技能都在 Turn 边界重新生效。

助理段在安全点取插话，其他输入在轮次结束后继续。助理提问工具成功后通过 `shouldFinish` 结束当轮，不执行同批后续调用，也不再请求模型。

后台子代理的结果（[ADR-0073](../decisions/ADR-0073-background-subagents.md) §3）也是待发输入（`mode: "subagent"`）：Turn 运行中按插话在安全点写入 `message.user(steer: true, subagent)`；空闲时立即开新 Turn；处于暂停时追加为暂停条目、不唤起。一个 Turn 以 `done` 结束，或开始新一轮且待发列表中没有暂停条目时，即解除这种暂停追加。多个同时收束按收束顺序在同一安全点取出。Agent Loop 不认识它，差异只在 `message.user.subagent` 字段。

后台命令结果（[ADR-0083](../decisions/ADR-0083-background-shell.md)）复用同一待发路径，以 `mode: "shell"` 暂存，消费后写 `message.user.backgroundShell`。运行中安全点送达、空闲开新 Turn、暂停只追加，均与后台子代理一致；结果条目可撤回不可编辑。目标续跑仍只等待后台子代理，后台命令不进入该计数。Turn 中断不停止命令，会话关闭终止且不交付。

未暂停的残留插话在没有进行中的 Turn 时也按排队消费，顺序与其他待发输入一致；运行循环完成清理并释放忙状态后立即复查列表，空闲时编辑和恢复也触发消费，详见 ADR-0070 §3。

Runtime 通过 `TurnDeps.deferIdle` 接管 Turn 结束后的 `idle` 发布：先完成技能/MCP 等会话级收尾、释放提交锁，再检查待发队列；没有后续 Turn 时才发布 `runtime.status(idle)`。`turn.completed` 表示日志中的 Turn 已完成，不能单独用作立即提交的就绪信号。未注入此回调的独立 `runTurn` 仍在自身收尾后发布 idle。

```text
finish(reason, error?):
  for call in session.state.unsettledCalls(turnId):         # 本 Turn 中还没有 tool.completed 的调用
    emit tool.completed(call, status = "cancelled", error = { code: cancelCode(reason) })
  emit turn.completed(reason, steps, usage, error)
  hooks?.run("TurnEnd", { reason, steps, usage })           # Phase 5，可选；仅通知，无效果
```

`finish` 是 Turn 的唯一出口。第 3 步中因 `length` 等原因结束时，该 assistant 消息里的工具调用同样由 `finish` 记为 `cancelled`，因此"每个调用恰好一个 `tool.completed`"在所有出口上都成立。

## 3. 关键行为

### 3.1 工具结果如何回到模型

工具结果不经由内存中的"消息数组"传回，而是：`tool.completed` 写入会话 → `SessionState` 折叠出历史 → 下一个 Step 由 Context Builder 重新构建请求。内存状态与持久化状态始终一致，恢复会话时不需要额外逻辑。

### 3.2 一个 Step 返回多个工具调用

- 按模型给出的顺序执行，结果按同样顺序记录；每个调用都有且只有一个 `tool.completed`（包括拒绝、取消、失败）。
- 工具调用的标识是 Runtime 分配的 `callId`（会话内唯一）。Provider 返回的 ID 只保证在一次响应内唯一，不同 Step 可能重复（例如都叫 `call_1`），因此只作为 `providerCallId` 保存，用于回传 Provider。
- MVP 串行执行。之后可以把连续的、声明了 `concurrencySafe` 且权限结果为 allow 的调用并行执行，只改变 Tool Executor 的调度，不改变事件语义。
- 权限确认一次只弹一个，按调用顺序进行。

### 3.3 中断如何传播

每个 Turn 持有一个 `AbortController`，其 `signal` 传给：Provider 流、Tool Executor、每个工具的 `ToolContext`、等待中的权限请求、等待中的提问（ADR-0032）、压缩用的摘要请求。
Provider 流每次等待前都检查是否已中止，因此中断落在两次读取之间也能送达，不再调用下一次读取，并照常执行流清理。

| 中断发生时 | 处理 |
|---|---|
| 模型流式输出中 | 停止读取流；已收到的文本写入 `finishReason = "aborted"` 的 assistant 消息；不完整的工具调用丢弃 |
| 等待权限确认 | 权限请求以取消结束，该调用记为 `cancelled` |
| 等待提问回答（`waiting_user`） | 提问请求以取消结束，该调用记为 `cancelled`（ADR-0032） |
| 工具执行中 | 工具收到 signal 自行停止（shell 终止进程树）；超出宽限期由执行器放弃等待；记为 `cancelled` |
| 同一 Step 中尚未开始的调用 | 由 `finish` 记为 `cancelled` |
| 压缩的摘要请求中 | 放弃摘要，不写压缩事件 |

中断以 `turn.completed(reason="aborted")` 收尾，会话回到空闲状态，可以继续对话。
`close()` 在提交准备、流式执行或压缩尚未收束时也先发出中断信号，等待收束后才关闭日志和释放会话锁。

### 3.4 错误的分类

| 类别 | 来源 | 处理 | 是否结束 Turn |
|---|---|---|---|
| 工具失败 | 工具返回 `status: "error"`、输入校验失败、工具不存在、超时 | 作为工具结果（`isError`）交给模型，模型可以自我修正 | 否 |
| 权限拒绝 | 规则 deny 或用户拒绝 | 作为工具结果交给模型，附带理由和用户反馈 | 否（"拒绝并停止"时是） |
| 模型未正常结束 | `length`、`content_filter`、意外的结束原因 | 分别以 `truncated`、`refused`、`error` 结束 | 是 |
| Provider 错误 | `ProviderError` | 可重试的按策略重试；否则结束 | 重试耗尽或不可重试时是 |
| 中断 | 用户 | 见 3.3 | 是 |
| 持久化失败 | 日志写入失败 | 见 3.6 | 是（会话进入 `failed`） |
| Runtime 内部错误 | 代码缺陷、不变量被破坏 | 记录错误并结束 Turn；不把内部堆栈交给模型 | 是 |

工具的异常必须在 Tool Executor 内转换为工具结果；Provider 的错误必须被适配器归一化为 `ProviderError`，Agent Loop 只看 `kind` 与 `retryable`，不解析错误文本。

### 3.5 重试

- 可重试的 Provider 错误在尚未输出或已经开始流式输出后都可重发：丢弃本次尝试的全部累积，以同一 messageId 从空开始；已有输出时 `provider.retry.discarded` 通知客户端清掉对应 live 条目。消息尚未持久化、工具尚未执行，因此不会重复落盘或执行（[ADR-0055](../decisions/ADR-0055-retry-after-partial-stream.md)）。重试用尽或不可重试时才保存最后一次尝试的部分输出，Turn 以 `error` 结束；最后一次 network / timeout 失败已有输出时提示实际重试次数与发送「继续」，不再提示地址配置有误。
- Provider 失败或用户中断时，若没有任何 assistant 内容和工具调用，不写入空的 `message.assistant`；Turn 仍以对应原因结束。已有部分输出时照常保存。
- 仅当 `ProviderError.retryable` 为真时重试；退避从 `retryBaseDelayMs`（默认 1 秒）起翻倍，封顶 `retryMaxDelayMs`（默认 10 秒），`retryAfterMs` 也受封顶约束（`min(retryAfterMs ?? base × 2^(attempt−1), retryMaxDelayMs)`）；次数上限可配置（默认 10 次）。流已开始后无 HTTP 状态的流内错误由适配器归为可重试的 `server`，上下文超限、内容过滤除外。每次重试发出临时事件 `provider.retry`。
- 公共流包装分别限制首个事件等待和事件间空闲（默认 30 秒、300 秒；`turn.firstEventTimeoutMs` / `turn.idleTimeoutMs` 可调）。尚未收到内容事件时，适配器在上游开始响应或保活时发出的 `heartbeat` 满足首事件等待并重置空闲计时；收到首个内容事件（与 TTFT 共用 `isContentEvent` 判定，空增量不算）后，仅内容事件重置空闲计时，`heartbeat` 不再重置（按剩余时间继续等待），且不转发、不算输出。超时视为 `ProviderError(kind="timeout", retryable=true)`；普通 Step 已有输出时也按上述规则丢弃并重发。普通 Step、自动与手动摘要共用这一计时限制，见 [ADR-0014](../decisions/ADR-0014-stream-timeout-empty-response.md) 及其 [ADR-0055 修订](../decisions/ADR-0055-retry-after-partial-stream.md)。
- 每次尝试单独计时：`timing` 只取产生该消息的那次尝试（TTFT 与总耗时，口径见 [events.md](../protocols/events.md) 第 4 节 `AssistantTiming`），失败重试的尝试不计入。
- `stop` 但没有文本与工具调用时，Agent Loop 在持久化 assistant 消息前按可重试的空响应处理；受同一重试上限约束，用尽后以 `error.code="provider_empty_response"` 结束。该判断不改变 Provider 的公共事件与错误类型，因此没有新的 Provider kind；错误语义变化见同一 ADR。
- `context_overflow` 不重试同一请求，而是要求 Context Builder 给出压缩计划（`mustCompact`）并重建后重试一次；可尝试的计划按 prune → summary 顺序，两次模型请求之间每类至多一次（`message.assistant` 写入后清零；摘要失败后本 Turn 不再摘要，两种形式都失败才算失败，见 [ADR-0065](../decisions/ADR-0065-compaction-per-request.md)），当前请求窗口内都已尝试后仍溢出则以 `error(code="compaction_failed")` 结束。

### 3.6 持久化失败

任何持久化事件写入失败，会话进入 `failed` 状态（[sessions.md](sessions.md) 第 5 节）：Agent Loop 立即停止，不再发起模型请求、不再开始工具执行，也**不再尝试写入** `tool.completed` 或 `turn.completed`。未结算的调用与未结束的 Turn 留给下次恢复时的修复逻辑处理。这是 `finish` 唯一不执行的情况，因为此时已无法可靠写入。

### 3.7 压缩的执行

Context Builder 是纯计算，不调用 Provider。需要压缩时它返回压缩计划，由 Agent Loop 执行：

- `prune` 计划：直接写入 `context.compacted(kind="prune")`。
- `summary` 计划：先用计划中给出的摘要请求调用 Provider（受中断信号约束）；若沿用前缀形式失败且未被中断，以同一 `throughSeq` 退回文本转录形式再试一次。任一成功即写入 `context.compacted(kind="summary")`；两种形式都失败或被中断才算失败，不写任何压缩事件。

计划的边界规则、叠加方式与失败处理见 [context.md](context.md) 第 6 节。

### 3.8 步数上限

主对话默认不限制单 Turn 步数：`maxSteps` 未配置（undefined）时 Turn 不会因步数上限结束；正常由模型 `stop` 或用户中断收尾，其余结束原因（Provider 错误、截断、拒绝、持久化失败等）遵循原有规则。显式配置 `maxSteps`（正整数）后达到上限时 Turn 以 `max_steps` 结束，用户可以发送"继续"开启新 Turn。子会话同样默认不限步数，可用独立的 `maxStepsPerTurn` 显式设限，见 [subagent.md](subagent.md)。原地打转的循环由下一节的重复调用保护拦下。

### 3.9 重复调用保护（ADR-0063）

模型有时会连续重发同一个调用（`202610220716-f0136a6d` 里摘要压缩后连发 14 次相同的 `git status`）。判定与执行如下：

- **签名**：`工具名 + 规范化入参（JSON 键排序，解析失败时用原文）+ 结果正文哈希`。实现在 `protocol/loop-guard.ts`，纯函数、无 Node 依赖，Builder 重建说明时用的是同一份实现。结果正文取 `tool.completed.modelContent`——就是执行器交给模型的那份（含截断说明）。
- **判定点**：在 Loop 第 4 步，**每次 `tool.completed` 写入之后**（`turn.ts` 执行循环里）。同一步里并行/串行的多个调用各算一次；`cancelled`/`interrupted` 的结算不算"工具返回的结果"，不计数。不按工具名分支——只看签名。
- **重置**：签名变化即从 1 重计；同一 Turn 内只穿插模型的文本或推理不算打断；`turn.started`/`turn.completed` 清除计数，所以跨 Turn 不累计。
- **第 `warnAt` 次**（默认 3）：不在此处做任何事——说明由 Context Builder 在投影时从持久事件确定性地重建，附在那条工具结果之后（[context.md](context.md) 第 3 节）。Loop 不写事件、不改工具结果。
- **第 `stopAt` 次**（默认 6）：立即 `finish("error", { code: "loop_detected", message })`，message 形如「检测到重复调用：shell 连续 6 次返回相同结果，已停止这一轮」。不再发下一次模型请求；剩余未执行的调用由 `finish` 按既有规则结算为 `cancelled`。沿用 `error` 结束原因，不新增 `TurnEndReason`。
- **配置**：`turn.loopGuard`（[config.md](config.md) 第 2 节），默认 `{ warnAt: 3, stopAt: 6 }`，`false` 关闭。
- **子会话同样生效**：`turnConfig` 原样传给子 Turn，子 Turn 触发时以 `error` 结束，launcher 按既有规则返回 `subagent_turn_failed`（[subagent.md](subagent.md) 第 4 节），父模型拿到普通错误结果。

已知局限：只拦"同一调用原样连续重复"。A、B、A、B 交替的循环，以及每次结果都略有不同的循环（例如每次截图都不一样的界面操作）拦不住。

### 3.10 Turn 的可选注入点（Phase 6）

`TurnDeps` 的以下可选字段缺省时行为与既有版本逐项一致（前三个为 Subagent 引入）：

| 字段 | 作用 |
|---|---|
| `basePrompt?: string` | 覆盖基础系统提示段（context.md 第 3 节第 1 项）；子会话用它换成子代理提示 |
| `shouldFinish?(state): boolean` | 每个工具调用结算后检查；返回 true 即 `finish("done")`。谓词由调用方注入，Agent Loop 不读工具名 |
| `toolChoice?: { name: string }` | 设置时进入本 Turn 每个 `ModelRequest`（强制调用某工具，见 provider-api.md 第 3 节）；仅 Subagent 的催促兜底轮使用 |
| `afterSteers?(signal): Promise<void>` | `takeSteers` 的插话全部写入之后、下一次模型请求之前调用。`continueTurn` 不经过这里。Agent Loop 不区分插话来源，也不认识 MCP。Runtime 用它在用户插话后复用 Turn 开始的 MCP 准备（[ADR-0086](../decisions/ADR-0086-mcp-steer-boundary.md)）；中断信号在等待中生效 |
| `continueTurn?(signal): Promise<PreparedInput \| undefined>` | 与 `takeSteers` 同形，只在安全点 2（模型 `stop`、没有工具调用、没有待消费插话、本来要 `done`）调用；返回内容时写成 `message.user(steer: true)` 并继续下一个 Step，`maxSteps` 照常计数；返回空照常 `done`。目标模式用它在 Turn 想结束时拦下核对（[ADR-0076](../decisions/ADR-0076-work-modes.md) §4.3）；Agent Loop 不知道内容来自哪个模块。这条路径不调用 `afterSteers` |

子会话由 `SubagentLauncher` 用同一 `runTurn` 驱动另一条会话日志（[subagent.md](subagent.md)）——没有"子会话模式"的 Agent Loop 分支。

## 4. 运行状态

Agent Loop 通过临时事件 `runtime.status` 告知客户端当前状态：

```text
idle ──submit──▶ thinking ──工具调用──▶ running_tool ──ask──▶ waiting_permission
  ▲                 │  ▲                     │└─提问─▶ waiting_user │
  │                 │  └──────下一个 Step─────┘◀──回复/回答/跳过──────┘
  └──turn.completed─┘   retrying（Provider 重试等待中）  compacting（执行摘要）
                        failed（持久化失败，见 3.6）
```

`waiting_user` 是 ADR-0032 的提问等待态：`needsUser` 工具经 `ToolContext.askUser` 发出 `question.requested` 后进入；`respondQuestion` 到达或提问被取消后回到 `running_tool` 继续本 Step。

提问有三种结算：`respondQuestion` 的正常回答/逐题拒绝（`ok`）、中断/取消（`cancelled`）、以及 ADR-0127 第三阶段的宿主挂起（`questionSuspend` → `handoff_suspended`）。挂起不是错误失败也不是用户拒答——宿主已把问题完整展示给用户但不能结构化回收时，broker 在 `suspend` 结算时登记 `turnId`，handoff 的 `tool.completed` 写入后命中本轮 `shouldFinish`（按 `isTurnSuspended` 结果语义判定，非工具名分支）：当前轮以可见问题**有序收尾、不再发起下一次推理**，批内尚未开始、依赖答复的后续调用随收尾结算为 cancelled，控制交还宿主。ask_user 的工具结果指引模型不按假设执行依赖该选择的动作、等下一轮用户答复；下一轮答复作为普通消息进入，由模型按真实回答继续。用户明确拒绝仍走 `respondQuestion` 的 `declined`，宿主不支持/取消/断连/超时绝不写成「用户拒绝回答」。

状态是派生信息，丢失不影响正确性。

## 5. 明确不在 Agent Loop 中的内容

- 按工具名或 Provider 名的分支（由 [eslint.config.mjs](../../eslint.config.mjs) 检查）；
- "是否需要确认"的判断；
- 渲染、颜色、spinner；
- 持久化格式；
- 计划模式、目标管理、定时任务等产品功能（作为独立模块通过工具或事件接入；定时任务见 [ADR-0064](../decisions/ADR-0064-scheduled-tasks.md)，由独立的调度模块新建会话驱动，不改 Agent Loop；四种执行方式见 [ADR-0076](../decisions/ADR-0076-work-modes.md)，状态在 `core/work-modes` 与 `session.config_changed`，Agent Loop 只多一个通用注入点 `continueTurn`）。
