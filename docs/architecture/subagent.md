# Subagent（子代理会话）

> 状态：已接受 v0.2（[ADR-0091](../decisions/ADR-0091-subagent-permission-forward.md) 更新交互父会话内置 `task` 权限转发）｜ 前置阅读：[tools.md](tools.md)、[sessions.md](sessions.md)、[permissions.md](permissions.md)、[agent-loop.md](agent-loop.md)、[mcp.md](mcp.md)、[hooks.md](hooks.md) ｜ 决策：[ADR-0013](../decisions/ADR-0013-subagent.md)、[ADR-0091](../decisions/ADR-0091-subagent-permission-forward.md)

Subagent 是"一个工具启动一个受控子会话"：父会话中的模型调用内置 `task` 工具，工具经注入的 `SubagentLauncher` 创建一条独立的会话日志并运行受控 Turn（受限工具集、独立上下文、继承或收紧的权限），子代理用 `finish` 工具交回结果，`task` 把结果作为普通工具结果返回父会话。

```text
父会话                          子会话（普通 Session，独立日志）
  │ 模型调用 task                │
  │   tool.started(task)         │
  │   └────────▶ launcher.launch │
  │              │  session.create（session.created.parent 记父关联）
  │              │  runTurn ──▶   │  turn.started / message.user(task)
  │              │               │    …受限工具集的正常执行管线…
  │              │               │  finish(result) → turn.completed(done)
  │              │  （缺 finish → 催促重试，末轮强制 toolChoice）
  │              │  session.close│
  │   tool.completed(task) ◀─────┘  结果文本/结构化结果作为 ToolResult
```

核心原则：

- **子会话是普通会话**：一条独立 JSONL 日志、一把锁、同一个 `runTurn`、同一个执行管线。除本文明列的差异外，没有任何"子会话专用分支"。
- **`task` 是普通工具**：走 `ToolDefinition` 注册接口与九步执行管线，Agent Loop 中没有 `task` 分支；父侧恰好一个 `tool.completed` 的不变量由执行器保证，与其他工具一致。
- **权限只继承或收紧**：子会话的有效判定对每个主体都不宽于父会话（第 7 节）。
- **不新增事件类型**：父子关联用 `session.created` 的 `parent` 字段；客户端可见进度走既有 `tool.progress` 临时事件；重放等价不变量不受影响。

[ADR-0081](../decisions/ADR-0081-session-worktree-switch.md)：`task` 从父会话当前执行目录起步，隔离副本基线与并回目标跟随当前工作树；配置、信任、项目 Grant 和技能仍来自创建时的项目目录。

## 1. 工具契约（`task`）

`task` 是内置工具（`tools/builtin/`），形状为普通 `ToolDefinition`：

| 输入字段 | 类型 | 说明 |
|---|---|---|
| `task` | `string`（必填） | 交给子代理的完整任务描述。子会话看不到父会话历史，任务必须自包含（需要的文件、约束、产出格式都写在这里） |
| `preset` | `"general" \| "explore"` | 工具集预设（第 6 节）。缺省 `general`；与 `tools` 互斥 |
| `tools` | `string[]` | 显式工具名白名单（与 `preset` 互斥）；未知名 → `invalid_input` 并列出可用名 |
| `profile` | `string` | 缺省 `default`；内置命名档位保留工具集上限和默认超时，也可选择外部 agent |
| `model` | `string` | 本次覆盖内置档位模型；接受完整 `provider/model` 或精确模型名，不限制于已建档位。完整 id 优先、模型名唯一匹配才使用；歧义返回 `invalid_input` 并列出候选完整 id，未知或不可用列出当前会话全部可选模型，不回退 |
| `effort` | `ReasoningEffort` | 本次覆盖档位或会话的思考意图，可单独给出；与最终模型不兼容时统一沿用既有就近降档规则 |
| `outputSchema` | `JsonSchema`（object） | 要求子代理按此 schema 提交结构化结果；无法编译 → `invalid_input` |
| `timeoutMs` | `integer` | 可选的本次超时，正整数生效，不设固定封顶；省略时依次采用 profile、Runtime 的显式值，否则不超时（读取规则见 tool-api.md 第 1 节） |

`traits`：`{ mutates: true, concurrencySafe: false, inputTimeoutMs: true, maxModelChars: 30_000 }`，不声明默认 `timeoutMs` 或 `maxTimeoutMs`。显式输入由执行器兜底；profile 与 Runtime 的显式值由 launcher 计时，避免较短的工具默认值截断较长的 profile 时限。优先级为显式输入 > profile > Runtime，均缺省时不启动计时器。存在关联子代理权限等待用户确认时，执行器（`inputTimeoutMs`）、launcher/profile 与嵌套祖先各层的显式超时计时器通过 `createPausableTimeout` 同步暂停、扣除等待时间，确认等待本身不设超时。`mutates: true` 如实声明（`general` 子代理可能写文件）；`concurrencySafe: false` 保留同步调用串行契约，后台隔离见第 20 节。

`permissionSubjects` 返回 `[{ kind: "subagent", target }]`：`target` 为预设名（`general`/`explore`）或 `"custom"`（`tools` 白名单）。新增的 `subagent` 主体类别让用户能在规则层把"派生子代理"本身当作受控动作（如 `subagent * → deny` 即为本特性的用户级开关），各预设的默认值见 [permissions.md](permissions.md) 第 6 节（`default`/`auto-edit` 下 `explore` 默认放行、`general`/`custom` 需确认）。

编码会话和助理共用 `context/prompt-sections.ts` 的委派提示。交互式父会话中，内置子代理通过父会话转发审批请求。非交互运行（如 `nctrn -p`）和 `task` 启动的外部 agent 在执行期间仍需确认的操作会被拒绝，详见第 7 节和第 17 节。

**ToolResult**：

`model`、`effort` 与外部 agent 互斥（无论通过 `agent` 还是 `profile` 选择）。主模型不清楚用户指哪个模型或遇到多个候选时，有 `ask_user` 就让用户选；没有提问工具时仍以 `invalid_input` 返回。精确决策见 [ADR-0013 修订](../decisions/ADR-0013-subagent.md#修订2026-11-06本次调用的模型与思考档位)。

- `status: "ok"`：`modelContent` 为子代理 `finish` 提交的结果文本（`outputSchema` 时为序列化 JSON）；`output` 携带 `{ childSessionId, childLogPath, model, turns, steps, usage, structured? }`。`modelContent` 超预算走既有截断+落盘路径（[tools.md](tools.md) 第 4 节，`spillPath` 在父会话附件目录）；完整过程永远在子会话日志里，`childLogPath` 随结果告知。
- `status: "error"` 的错误码：

| code | 含义 |
|---|---|
| `subagent_turn_failed` | 子会话 Turn 以 `error`/`max_steps`/`truncated`/`refused` 结束（message 带 reason 与 error 摘要） |
| `subagent_no_result` | 催促与强制轮次用尽仍未收到 `finish`；`modelContent` 附子会话最后文本尾部供父模型利用 |
| `subagent_concurrency` | 运行级并发上限已满（第 11 节），提示稍后重试 |
| `invalid_input` | `outputSchema` 无法编译、`tools` 含未知名、`preset` 与 `tools` 同给 |
| `subagent_unavailable` | 运行时未启用本特性（正常装配下工具不注册，此为防御分支） |

`cancelled`/`timeout` 由执行器或 launcher 按中止信号来源结算（第 4 节：父会话中断 → `cancelled`，本次 task 超时 → `timeout`）；`permission_denied`/`hook_denied` 由父侧权限管线产生——`task` 调用本身与其他工具一样先过主体声明与权限求值。

## 2. 结束协议（`finish` 工具与催促）

子会话必须显式提交结果，不能靠"输出停了"判定完成：

- `finish` 是**只在子会话注册表中出现**的工具（不进父会话注册表）。输入 `{ result }`：`outputSchema` 缺省时 `result` 为字符串；给出 `outputSchema` 时 `finish` 的 `inputSchema` 为 `{ properties: { result: <outputSchema> }, required: ["result"] }`——**结构化校验复用管线第 2 步的既有 schema 校验**，不符时子模型收到 `invalid_input` 并可修正重试，不需要新机制。
- `finish` 的 `permissionSubjects` 返回 `[]`（自动放行——它只是返回通道，不触碰任何资源）；`traits.mutates = false`。
- 终止判定：`TurnDeps` 新增可选 `shouldFinish(state)` 谓词，Agent Loop 在每个工具调用结算后检查；launcher 提供的实现是"子会话历史中已存在 `name = finish` 且 `status = ok` 的 `tool.completed`"。命中即 `finish("done")`——子 Turn 以正常 `done` 收尾，不是中断。谓词由 launcher 注入，Agent Loop 本身仍不出现工具名。
- **催促与兜底**：一个子 Turn 以 `done` 结束但没有 `finish` 调用时，launcher 在同一子会话上再开一个 Turn，message.user 为催促提示（如 `你还没有提交结果；请立即调用 finish 工具提交 {result}`）。上限 `maxAttempts`（默认 3：首轮 + 2 次催促）；**最后一轮**通过 `ModelRequest` 新增的可选字段 `toolChoice: { name: "finish" }` 强制模型调用结束工具（provider-api.md 第 3 节）。全部轮次用尽仍无 `finish` → `subagent_no_result`。
- **`toolChoice` 与扩展思考**：部分服务在开启思考时不接受强制指定工具（如 Anthropic extended thinking 下 `tool_choice` 只接受 `auto`/`none`，强行发送返回 400）。采用**兜底轮临时关闭思考**：最后一轮的 TurnDeps 不携带 `reasoningEffort`（仅这一轮，子会话此前轮次不受影响），使 `toolChoice` 可正常表达（ADR-0018 第 3 节）。另加一层通用防御——适配器知道自己发出的组合不被服务端接受时（思考 + 强制 tool_choice 等），**主动丢弃 `toolChoice`** 并在 `provider.request` 诊断中标注，而不是把必然失败的请求发出去。
- 非 `done` 的结束（`error`/`max_steps`/`truncated`/`refused`）不进入催促循环，直接 `subagent_turn_failed`——这些是失败信号，不是"忘了提交"。

## 3. Launcher 接线（无循环依赖）

沿用 `HookRunner`/`McpConnector` 的同一注入模式：

| 件 | 位置 | 说明 |
|---|---|---|
| `SubagentLauncher`、`SubagentRequest`、`SubagentOutcome` 接口 | `tools`（`tools/types.ts`） | 纯类型；`launch(request, ctx)`，`ctx` 携带父会话 `sessionId`/`turnId`/`callId`/`signal` 与 `progress(chunk)` 回调 |
| `task` 工具 | `tools/builtin/task.ts` | `createTaskTool(launcher)` 工厂；`execute` 只做输入预检与 `launcher.launch` 结果映射 |
| `finish` 工具 | `agent` 内部（`agent/subagent.ts`） | 由 launcher 按 `outputSchema` 现场构造，只出现在子注册表 |
| `createSubagentLauncher(deps)` | `agent/subagent.ts` | 唯一允许 import `runTurn` 的装配实现；`agent` 依赖 `tools`/`session`/`permission`/`config` 本已合法 |
| 装配 | `core/index.ts` `wrapSession` | 创建 depth=0 的 launcher 并把 `createTaskTool(launcher)` 注册进会话注册表 |

**为什么不成环**：`tools` 只持有 `SubagentLauncher` **接口**（与 `HookRunner` 相同手法）；`agent` 依赖 `tools` 拿接口、提供实现；`core/index` 是唯一同时看到两者的装配点。`tools` 不 import `agent`，依赖方向与 depcheck 规则不变。

**launcher 依赖（`SubagentDeps`，全部由 index 在 `wrapSession` 内捕获注入）**：

- `store`（`SessionStore`）与 `sessionsDir`：创建/关闭子会话；
- `platform`、`diagnostics`：子会话执行环境的共享部分；
- `instructions`/`environment`/`model`（`ResolvedModel`）/`turnConfig` 基值：子 TurnDeps 的输入；
- `makePolicy(sessionId): PermissionPolicy`：按子会话参数重建规则的工厂闭包（规则、Grant、预设上下文都留在 index 手中）；
- `makeHookRunner(sessionId, subagentMeta): HookRunner | undefined`：同一批已过滤的 Hook 条目换会话绑定重建（第 10 节）；
- `mcpTools(): readonly ToolDefinition[]`：父会话 `McpSession.tools()` 的快照读取（第 10 节）；
- `depth` 与 `limits`（`maxDepth`/`maxConcurrent`/`maxStepsPerTurn`/`maxAttempts`）：见第 6、11 节；
- `limiter`：Runtime 级并发信号量（`createRuntime` 创建一份，所有会话/层级共享）。

**递归结构**：launcher 在创建子会话的注册表时，若子会话自身 `depth < maxDepth`，以同一 deps 构造 depth+1 的 launcher 并注册子级 `task`——嵌套派生是同一条路径的自然递归，不是第二套机制。

**`RuntimeOptions.subagent`**（缺省即启用默认值）：

```ts
subagent?: {
  enabled?: boolean          // 默认 true；false 时 task 不注册（模型不可见）
  maxDepth?: number          // 允许的最大会话深度，默认 1（子代理默认不能再派生）
  maxConcurrent?: number     // Runtime 级并存 task 子会话上限，默认 4（第 11 节）
  maxStepsPerTurn?: number   // 子会话单 Turn 步数上限；省略时不限
  maxAttempts?: number       // 缺 finish 时的总轮次上限（首轮 + 催促），默认 3
  timeoutMs?: number         // 可选 task 超时；省略时不设默认超时
}
```

运行级限制仍由 `RuntimeOptions.subagent` 提供；命名档位配置为 `subagents.profiles`（第 19 节），用户级权限开关仍是 `subagent * → deny`。

## 4. 子会话生命周期

```text
launch(request, ctx)
  → limiter 占位（满 → subagent_concurrency）
  → store.create({ …父会话 cwd/workspaceRoot/model/preset,
                   parent: { sessionId: ctx.sessionId, callId: ctx.callId } })
       # session.created 持久记录父子关联（events.md 3.1 兼容新增字段）
  → 组装子会话部件：注册表（第 6 节）、子 policy/gate（第 7 节）、子 execEnv、
    子 HookRunner、TurnDeps（含 shouldFinish、basePrompt、独立 maxSteps）
  → runTurn(childDeps, [task 文本])            # message.user = 任务原文
  → 未 finish 则催促轮次（第 2 节），直到 finish-ok 或轮尽
  → finally：child.close()（释放锁；不写父会话任何事件）、归还 limiter 占位
  → 返回 SubagentOutcome
```

**中断传播**：前台子 Turn 的 signal 是 `AbortSignal.any([ctx.signal, launcher 超时计时器, 父会话 failedSignal, 子会话 failedSignal])`——父会话中断/本次调用超时/任一侧持久化失败都会取消子会话；后台子代理（第 20 节）不绑定父 Turn `ctx.signal`，但若父会话中断时该后台子代理正处于转发权限等待状态，父中断会结算其未决请求并经其专属等待中止控制器（含嵌套后代沿用的根后台等待控制器）中止该等待中的子代理（无等待的后台子代理仍不被中断，见 [ADR-0073](../decisions/ADR-0073-background-subagents.md) 与 [ADR-0091](../decisions/ADR-0091-subagent-permission-forward.md)）。launcher 等到子 Turn 实际收束（子日志写下 `turn.completed(reason="aborted")`）后才返回，保证子日志自洽。

**恰好一个 `tool.completed`**：`launch` 只被 `task.execute` 调用一次、只返回一次；无论子会话内部经历了多少轮/多少工具，父日志中这次调用的事件序列与普通工具完全一致（`tool.started` → `tool.completed`；期间的子会话进度以 `tool.progress` 临时事件呈现，见第 12 节）。子会话的所有事实（含 `permission.requested` / `permission.resolved`）都写在子日志里，父日志绝不记录子会话内部事件或外来 `callId`。

**出错、超时、超步数**：子 Turn 的 `turn.completed` reason 映射为结果——`done` 且有 `finish` → `ok`；`done` 无 `finish` → 进入催促；`error`/`max_steps`/`truncated`/`refused` → `subagent_turn_failed`；`aborted` 按中止信号来源结算：父会话中断（`ctx.signal` 非超时中止）→ `cancelled`，本次 task 超时（launcher 自己的计时器，或经 `ctx.signal` 传入的执行器超时信号，reason 为 `TimeoutError`；各层计时器在权限等待用户确认期间均已暂停扣除）→ `timeout` 并附显式时限及检查工作区改动的提示，父/子日志 `failedSignal` 中止 → `subagent_turn_failed`。`timeout`/`cancelled` 与 `subagent_turn_failed`、`subagent_no_result` 一样附子会话已有的产出（`partialOutputOf`）和 `statsOf`（子会话路径、已完成步数）：已完成工具调用的清单（最近 15 条：工具名、参数摘要、状态、结果首行至多 120 字）加最后一段助手文本；`task` 工具把它以「子会话没有提交结果，以下是它已有的产出（未完成，可能不完整，请自行核对）」交给模型。超时常落在写报告的最后一步，那一步的文字不会落盘，前面的调研靠这份清单留给父模型。父会话中断时执行器按既有规则把整个调用归一为 `cancelled`（Turn 随之结束），产出只留在子会话日志里，不进入父模型的上下文。子会话创建失败、`close` 抛错等内部异常 → `tool_failed`（执行器既有兜底）。

**重复调用保护**（[ADR-0063](../decisions/ADR-0063-loop-guard.md)）：`turnConfig` 原样传给子 Turn（只额外压 `maxSteps`），所以 `turn.loopGuard` 在子会话同样生效。子模型在自己的 Turn 里连续重复同一调用到 `stopAt` 时，子 Turn 以 `error(code = "loop_detected")` 收束，按上面的规则映射为 `subagent_turn_failed`（message 为「子会话 Turn 以 error 结束」），父模型拿到普通错误结果、附已有的产出清单。触发第 `warnAt` 次的说明由子会话的 Builder 用同一份实现重建，因此子日志里同样没有额外事件。

## 5. 会话与持久化

- **日志**：`<NOCTURNE_HOME>/sessions/<childSessionId>.jsonl` + `.lock`，与顶层会话同目录、同格式、同锁语义（ADR-0009）。子会话的落盘附件在 `attachments/<childSessionId>/` 下——`presetContext.sessionId` 传子会话 id，预设规则自动放行它自己的附件目录。
- **父子关联**：`session.created` 增加可选字段 `parent?: { sessionId: string; callId: string }`（兼容新增，旧版本忽略）。`callId` 是父会话中那次 `task` 调用的标识——由此可从子日志找到父会话与触发它的那格调用。
- **列表可见性**：`SessionSummary` 增加 `parent` 字段；`SessionStore.list`/`listSessions` 增加 `includeSubagents?: boolean`，**默认 false**——`--sessions`、`/resume`、`-c/--continue` 都只面向顶层会话，子会话是运行痕迹而非可交互会话（避免 `-c` 误恢复一条子日志）。按 id 显式 `resumeSession(childId)` 仍然可行，但它会取得锁并可能修复日志，不是只读接口；只读查看采用第 12 节的独立设计。
- **恢复**：
  - 父会话被杀/中断时子代理在跑：父侧按既有修复把未结算的 `task` 调用补 `tool.completed(interrupted)` + `turn.completed(process_exited, recovered)`；
  - 子日志到 kill 点为止的内容是完整的已提交前缀（每条日志独立）；未收束的 Turn 与调用**在下一次打开该子日志时**按第 6 节惰性修复——与任何崩溃会话一致，父侧恢复不主动触碰子日志（打开、取锁、修复是子日志自己的生命周期动作）。
  - 正常中断（非强杀）时子 Turn 先收束再返回，子日志以 `turn.completed(aborted)` 闭合，不需要修复。

## 6. 受限工具集与递归

父会话存在技能目录时，可选池包含非 mutating 的 `skill`，general 与 explore 默认可用。子会话使用启动时父目录与正文快照，加载记录和摘要后重载属于子会话；技能支持文件的读取沿用父会话权限策略与树共享 Grant（交互父会话下可转发 `ask`）。详见 [skills.md](skills.md) 第 3 节。

**可选池** = 内置工具 ∪ 父会话 MCP 工具（`mcpSession.tools()` 快照）∪ `task`（仅子会话自身 `depth < maxDepth` 时），再按特性排除 `traits.needsUser === true` 的工具——子会话不支持自由提问，`ask_user`（ADR-0032）永远不在池内；同样排除 `traits.mutatesSchedule === true` 的工具——子代理不能创建或改写定时任务（ADR-0064）。子注册表 = 池 ∩ 选择 + `finish`（恒在，不可被 `tools` 列出也不可被排除）。

| 选择方式 | 语义 |
|---|---|
| `preset: "general"`（默认） | 可选池全部 |
| `preset: "explore"` | 只读探索：`traits.mutates === false` 的工具（read/grep/glob/web_fetch 与声明 `readOnlyHint` 的 MCP 工具自动在内；write/edit/shell/task 自动排除）。按特性筛选而非按名字列表（pitfalls #3）。注意 `readOnlyHint` 是**服务器自己声明**的标注，不可信——它只决定工具能否进入 explore 工具集，调用时的放行仍由权限层逐项判断（第 7 节） |
| `tools: [...]` | 显式白名单 ∩ 可选池；未知名 → `invalid_input` 并列出可用名（自愈路径与 `unknown_tool` 一致）；`finish` 不接受列出；点名 `needsUser` 或 `mutatesSchedule` 工具（如 `ask_user`、`schedule`）因不在池内同样以 `invalid_input` 拒绝 |
| `preset` + `tools` 同给 | `invalid_input` |

工具名空间不变（子会话里仍是 `read`、`mcp__x__y`）；模型在子会话中调用池外/不存在工具 → `unknown_tool` 正常结算。

`web_fetch` 自动进入 explore 工具集，但未获规则或 Grant 放行的主机在非交互宿主下仍被拒绝（交互式父会话下经父会话转发确认或继承父「本会话允许」后的主机可直接放行）。父会话「本会话允许」过的主机按第 7.2 节共享会话 Grant，可以直接读取其他页面；非交互被拒访问应写入 finish 结果，由父代理处理。网页抓取契约见 [tools.md](tools.md) 第 6 节。

**递归上限**：`maxDepth`（默认 1）是会话深度上限——`depth` 为祖先进会话数（顶层 0）。`depth == maxDepth` 的会话注册表里没有 `task`，模型硬调会得到 `unknown_tool`；这靠**不注册**实现，不靠运行时分支。

## 7. 权限模型

硬约束：**子会话的有效权限不得宽于父会话；权限判定仍只发生在权限层。**

### 7.1 方案演进与交互转发（[ADR-0091](../decisions/ADR-0091-subagent-permission-forward.md)）

| 方案 | 子会话 ask 的处理 | 能力 | 适用范围 |
|---|---|---|---|
| (a) 冒泡到交互父会话（[ADR-0091](../decisions/ADR-0091-subagent-permission-forward.md)） | 经 `SubagentPermissionsDeps` 登记到最外层交互父会话的活动转发池与 `SessionView.pendingSubagentPermissions`，在父会话直接回应；`permission.requested` / `resolved` 仅落子会话日志 | 完整（子代理在 `default`/`smart` 等预设下可获批写/执行，会话 Grant 树共享） | **交互父会话（`interactive: true`）下的全部内置 `task` 子代理**（前/后台、`general`/`explore`、隔离与否、直接及 `maxDepth > 1` 嵌套后代），以及经 `resident` 机制运行的**合奏常驻成员（[ADR-0089](../decisions/ADR-0089-ensemble.md)）与组曲线程（[ADR-0097](../decisions/ADR-0097-suites.md)）** |
| (b) 非交互拒绝 | `ask` 一律 `deny`（`source: "non_interactive"` 既有路径） | 仅规则、Grant、`--yes`、Hook 或 smart 审查放行的操作可执行 | **非交互宿主**（`interactive: false`、定时任务、`nctrn -p`）以及 **外部 ACP agent**（`task({ agent })`） |
| (c) 按工具集预设 | 正交能力裁剪：`explore` 只含只读工具 | 只读场景在默认规则下自动放行 | 与 (a)/(b) 均兼容；工作区外读取、`mcp` 等仍按规则进入 ask/转发或非交互拒绝 |

**当前契约（[ADR-0091](../decisions/ADR-0091-subagent-permission-forward.md)）**：

- 交互父会话派生的内置 `task` 子代理不再以 `non_interactive` 直接拒批，而是通过注入的 `SubagentPermissionsDeps` 打开子会话 `PermissionGate` 的交互开关（`interactive: true`）并将待决请求登记到最外层交互父会话的活动转发池（`smart` 预设仍先经过 `PermissionRequest` Hook 与安全审查，仅 `unsure` 或 `userOnly` 主体进入等待确认）。
- 非交互宿主（`interactive: false`、定时任务、`nctrn -p`）与外部 ACP agent（[ADR-0049](../decisions/ADR-0049-external-agent-subagent.md)）保持原非交互语义不变；`ask_user` 工具（[ADR-0032](../decisions/ADR-0032-ask-user-tool.md)）仍不向子代理暴露、也不参与转发。
- **修订（[ADR-0089](../decisions/ADR-0089-ensemble.md) §8、[ADR-0097](../decisions/ADR-0097-suites.md) §3.4：常驻子会话权限确认）**：合奏常驻成员与组曲线程除了冒泡到父会话（经 `respondSubagentPermission` 确认），其请求也原样保留在自身 `SessionView.pendingPermission` 上，并分别通过 `ensemble.member_updated` 与 `suite.thread_updated` 汇报给指挥与总览；用户可直接打开线程或成员会话确认，也可经父会话转发池确认；桌面端对合奏成员只在指挥主会话显示待确认提示行、点击进入成员会话标签确认（见 [desktop.md](../apps/desktop.md)），TUI 只在成员 / 线程视图确认，见 [tui.md](../apps/tui.md)。

#### 外部指挥与协调者

[ADR-0138 指挥与协调者修订](../decisions/ADR-0138-external-agent-sessions.md#修订2026-12-23外部模型做指挥与协调者)允许提供会话 MCP 的配方做指挥、协调者和成员。没有该服务的配方仅可做组曲线程。合奏期间和协调者开始对话后，普通会话保留普通模型，外部会话只在原配方内切换。成员或线程沿用外部模型时同样拒绝 `explore`。

指挥首轮的 `workMode.body` 要求把文件修改交给成员。协调者首次发送时附上组曲概况、说明与协作规则，线程列表按需用 `thread_list` 查询。组曲名称、目标、说明或工作区变化后，协调者重新附上说明。经 Nocturne 压缩后，两种角色都重新附上说明。外部工具自行压缩时无法感知。两种角色均保留原生工具。

角色说明通常放在正文前。使用映射执行方式时，发给 agent 的首块是「命令 + 空格 + 用户文字」，说明放在其后。直接输入本会话已上报的斜杠命令时，命令在最前，本条不附说明也不写 `externalRolePrompt`，下一条普通消息再补。按完整命令名匹配，`/plan/notes.txt` 这样的路径仍按普通文字处理。插话也遵循这一规则。

留言、安静提醒和汇报复用普通会话的投递、空闲判定与恢复逻辑，运行中按配方插话或排队。重开时未送达的留言和汇报补为暂停输入，发送时才接回。外部指挥从末轮分叉不复制合奏，协调者不提供分叉。

#### 外部常驻会话

`ensemble_add_member`、`thread_start` 和 `threadDefaults.model` 可以指定已启用配方的 `配方名/模型 ID`。工具清单列出外部模型时省略价格。外部会话沿用父会话权限预设，不接受 `explore`，档位必须由所选模型声明。`ensemble_change_model` 和直接切换都限同一配方，跨类型或配方返回 `invalid_input`。

指挥和协调者每轮用已启用配方的有效缓存生成工具清单，不等待外部进程。缓存缺失或 CLI 指纹变化时，各配方独立在后台探测，成功后从下一轮起列出模型。同一配方和指纹复用进行中的探测，失败后 5 分钟内不自动重试。停用后重新启用、CLI 指纹变化或打开模型选择器主动探测不受这段等待时间限制。中断轮次不会取消其他会话共享的探测，关闭 Runtime 时取消后台探测。

外部成员运行时，`ensemble_change_model` 返回 `ensemble_error`，保留原模型和档位。外部进程拒绝切换也返回该错误。模型和档位都接受后才写入会话。若进程已切换模型却拒绝档位，关闭该进程，下次按原配置接回。普通成员仍可在运行时切换模型。

`meta.parent.callId` 保留 `ensemble:` 或 `suite:` 前缀。每个成员或线程独占一个 [ACP 会话](sessions.md#外部-agent-会话)，在实际工作树或所选工作区启动。成员守则或线程任务写入首条 `message.user` 正文前缀。留言保留 `ensemble` 字段和 `<ensemble-post>` 包装。仅声明 `concurrent_prompt` 时在轮内投递，否则等下一轮。暂停留言仍需恢复后投递。原生确认与 [MCP 工具](tools.md)的确认都进入常驻会话的权限转发。

每轮结束沿用工作树检查点。移除成员、结束合奏、指挥回退至建群前或标记线程完成时关闭支持 `session/close` 的 ACP 会话并回收进程。重新打开线程或重启后按需接回，不重放历史。分叉与回退遵循[外部会话规则](sessions.md#会话分叉)。

### 7.2 子会话的有效策略

子会话的 `PermissionPolicy` 由 `makePolicy(childSessionId)` 用**与父会话相同的输入**重建，并且在**每次判定时**用父会话的当前输入重新构建（与主会话 gate 同一手法），而不是在派生时构建一次——运行期间写入的软件规则、切换的权限预设、重新加载的配置，对同一子代理的下一次求值即生效：

- 同一 `workspaceRoot`、同一预设名、同一批已合并的可信规则与不可信收紧规则（含受保护路径、高风险命令）；工作树隔离额外携带隔离根目录与 cwd 限制；
- 同一 `project` Grant 集合（工作区级，本就按目录归属）；
- **会话 Grant 树共享**：父会话的 `sessionGrants` 集合与整个会话树共享——在交互父会话下，无论是父会话自身还是子代理（含嵌套后代）通过确认生成的 `remember: "session"` Grant，都写入同一棵树的 `sessionGrants`，父会话与同树其他/后续子代理对同一精确目标立即免问。非交互宿主与外部 ACP 仍以只读方式继承父会话 `sessionGrants`，不产生新授权；
- 同一 `autoApproveAsk`：`--yes` 是运行级操作者决定，子会话继承它（提升范围与父会话逐点一致，不覆盖 deny、不绕过 Hook 强制的 ask）；
- `presetContext.sessionId` 换为**子会话** id（附件目录规则绑定自己的落盘目录）。

子会话 gate：`createPolicyGate(childPolicy, { interactive, pauseTimeouts?, onPendingSettled?, saveAppPermissions?, hooks: childHookRunner, caseSensitive, preset, reviewer, ...reviewSources })`（`reviewSources` 是父会话的审查输入来源：用户消息、项目说明、可信 remote、补充事实与追加规则；审查器 getter 沿用父会话实例）。交互父会话下注入 `SubagentPermissionsDeps` 后，子会话的 `interactive()` 为 `true`、`gate.respond` 与 `gate.cancelAll` 完整工作，并可通过父会话 `respondSubagentPermission(childSessionId, requestId, reply)` 在活动转发池内精确路由回该子会话（支持 `maxDepth > 1` 嵌套后代直接冒泡到当前父会话；未匹配、已结束或跨会话树调用抛出 `RuntimeCommandError("unknown_request")`）。

**不宽于父会话的论证**：对每个主体，子会话的求值输入（规则、Grant、`autoApproveAsk`、Hook 建议、审查器与审查来源）与父会话完全一致（隔离工作树额外收紧路径边界）。差异仅在于非交互宿主下剩余 `ask` 被 `deny(source: "non_interactive")`，而交互宿主下剩余 `ask` 经父转发池由同一用户确认（且选项集合、远程禁止持久授权边界与父会话完全相同）。因此子会话的任何 `allow` 都不可能宽于父会话。

### 7.3 各机制在子会话中的行为

| 机制 | 子会话行为 |
|---|---|
| 规则 deny（含不可信项目收紧、受保护路径） | 照常 deny——没有任何子会话机制能越过 |
| 规则 ask | 先按父策略经 `PermissionRequest` Hook 与 `smart` 审查（`allow`/`block` 直接结算）；交互父会话下剩余 `ask` 转发给父会话，触发子会话日志写入 `permission.requested`，父会话推送临时事件 `subagent.permissions` 并挂入 `SessionView.pendingSubagentPermissions`（不设等待超时，且暂停任务/档位/运行级显式超时计时器），等待用户经父 `respondSubagentPermission` 回应后在子会话日志落盘 `permission.resolved`（父日志绝不写外来 `callId`）。非交互宿主与外部 ACP 仍直接 `non_interactive` deny，拒绝消息由 `nonInteractiveDenyHint` 注入提示文案 |
| 会话 Grant | 共享同一会话树的 `sessionGrants`：父或任一子代理确认 `allow_session` 后，同树父会话及兄弟/后续子代理精确匹配直接 `allow(source:"grant")` |
| 项目 / 软件持久化 Grant | 同一 `workspaceRoot` 照常生效；交互转发回应 `remember: "project" \| "always"` 时按父会话同口径写入项目 Grant 或 `saveAppPermissions`（远程连接拦截 `project`/`always`）；写入后同一子代理的下一次调用即生效（策略在每次判定时重建，见 7.2） |
| `--yes` / `autoApproveAsk` | 继承：规则判定的 ask 提升为 allow；**仍不覆盖 deny，也不提升 Hook 强制的 ask** |
| `PreToolUse` Hook | 照常触发（deny/ask/updatedInput 语义不变）；强制的 ask 经 `PermissionRequest` Hook 后在交互父会话下转发确认（非交互则 `non_interactive` deny） |
| `PermissionRequest` Hook | 照常触发：可信 Hook 的 `allow`/`deny` 直接结算，无回答时交由 `smart` 审查或转发确认 |
| `PostToolUse` Hook | 照常触发（feedback 追加进子会话的工具结果） |
| `task` 调用本身 | 在**父会话**走正常权限管线：`subagent <preset|custom>` 主体；`default`/`auto-edit` 预设下 `explore` 默认 `allow`，`general`/`custom` 保持 `ask`；`deny_stop` 等选项语义不变 |

## 8. 上下文

- **不继承父会话历史**：子会话的 `message.user` 就是 `task` 文本；父会话的对话、工具结果、压缩记录一律不进入子上下文。
- **系统提示**：`BuildContextInput` 新增可选 `basePrompt`（缺省即现有 `BASE_SYSTEM_PROMPT`），子会话传入子代理提示：身份（父代理派生的任务会话）、`finish` 提交协议（含 `outputSchema` 要求）、不能向用户提问的约束、其余工作约定。工具规格、项目指令、环境信息段的组装不变。
- **继承**：项目指令（用户级与各级 `AGENTS.md`——它们是项目事实）、环境信息、由 task 角色决定的 `ResolvedModel`（未配置时继承父模型，模型清单与 Provider 由会话级注册表解析，子会话不另建）。思考档位同样继承：子会话 `session.created.reasoningEffort` 写父会话当前档位按子模型可用集合就近降档后的值（ADR-0018 第 5 节）。
- **预算与压缩**：按子模型自己的能力与窗口独立计算；L1/L2 压缩机制照常（它就是一次普通 Turn）。子会话通常短命，压缩很少触发，但机制不需要例外。
- **回读原文**：子代理基础提示说明如何用 `history_search` 定位 seq、用 `history_read` 回读自己的会话。`explore` 同样可用，显式工具白名单仍限定模型可调用的范围。详见 [ADR-0133](../decisions/ADR-0133-context-recall.md)。
- **token 成本**：子会话的用量记在子日志的 `turn.completed.usage`，并随 `task` 结果的 `output.usage` 汇总给父侧。

## 9. 模型选择与 Turn / Agent Loop

[ADR-0040](../decisions/ADR-0040-model-roles.md)：子代理独立模型由 `task` 角色决定，未配置或引用无效时继承父会话当前模型。派生时固定模型与档位，催促轮继续使用同一个子模型；档位继承父会话意图并按子模型可用集合就近降档。`session.created.model` 与 `task.output.model` 记录实际模型，TUI 工具行显示该模型。

自定义档位可覆盖模型和思考强度，完整规则见第 19 节；default 仍使用上述角色行为。`runTurn` 的注入点不含工具名/角色分支：

- `TurnDeps.basePrompt?: string` → 传给 `buildContext`（第 8 节）；
- `TurnDeps.shouldFinish?(state): boolean` → 每个工具调用结算后检查，命中走 `finish("done")`；
- `TurnDeps.toolChoice?: { name: string }` → 设置时进入本 Turn 每个 `ModelRequest`（催促兜底轮专用）。

子会话内没有 `setModel`/`setPermissionPreset`/`compact` 命令入口（它是工具驱动的会话，没有客户端命令面）；`compact` 作为 Turn 内自动压缩照常工作。

## 10. MCP 与 Hooks

- **MCP**：子注册表直接放入父会话 `mcpSession.tools()` 返回的 `ToolDefinition`（经第 6 节裁剪）——这些定义已绑定既有连接，**不产生新的服务器进程、不做第二次 initialize**。子会话取的是创建时刻的快照；`list_changed`/重连的暂存切换只发生在父会话自己的 Turn 边界。`mcp` 主体求值照常（子会话里同样只能得到"父会话也会自动放行"的结果）。
- **Hooks**：子会话沿用父会话**已按信任过滤后的同一批条目**，以子会话 `sessionId`/`cwd`/`workspaceRoot` 重建 runner。`SessionStart`（`resumed: false, source: "startup"`）之后、首个 Turn 之前触发 `SubagentStart`（携带 `agentType`：档位名，无档位或 `default` 为 `"general"`，自定义工具集为 `"custom"`；外部 ACP agent 不触发 `SubagentStart`），之后 `TurnStart`（`text` 为任务或催促文本）、`PreToolUse`/`PermissionRequest`/`PostToolUse`、`TurnEnd`、`SessionEnd`（`close` 时）照常触发（子会话不触发 `UserPromptSubmit`）。`HookInput` 增加可选 `subagent?: { parentSessionId, parentCallId, depth }`：Hook 脚本据此区分子会话（例如只审计、或对子会话一律不放宽）。Hook 失败降级、`hook_failed` 警告、只能收紧的边界全部不变；子会话里的 `runtime.warning` 写子会话自己的临时事件。

## 11. 并发

- 当前执行管线**串行**（agent-loop.md 3.2），同一 Turn 内多个 `task` 调用顺序执行；`task` 标 `concurrencySafe: false`，将来并行调度也不参与。
- 仍然需要上限：`maxConcurrent`（默认 4）是 **Runtime 级**信号量，覆盖两种真实并发达成路径——同一 Runtime 的多个会话同时跑子代理（多会话宿主/未来 RPC），以及嵌套派生形成的祖先链各占一个槽。槽满时 `launch` 立即以 `subagent_concurrency` 失败（fail-fast 而非排队：排队在嵌套持槽时会形成等待环）。失败是普通工具结果，模型可稍后重试。合奏成员与组曲线程不占槽（[ADR-0089](../decisions/ADR-0089-ensemble.md) §6）。

## 12. 客户端呈现

**不新增事件类型。** `task` 在父会话就是一格普通工具条目（`tool.started`/`tool.completed`）；运行期间 launcher 订阅子会话事件并把**一行式摘要**经 `ctx.progress` 转发为父会话的 `tool.progress(stream:"info")`：子 Turn 开始、每个子工具调用的 `<name> → <status>` 结算行。发送方不补换行；CLI 为每条 `info` 单独成行，TUI 的视图归约在 `liveOutput` 中分行后展示尾部（[tool-api.md](../protocols/tool-api.md) 第 2 节）。

**为什么不流式转发子会话内部内容**：子代理的文本与工具明细全量复制到父时间线会淹没父会话视图，且这些信息已经完整、可审计地写在子日志里（`output.childLogPath` 指路）。一行一结算的进度在"知道它在干活"与"不打扰"之间取平衡；要看全程，在独立只读视图里观察子会话，不把它的事件混入父 reducer。

`--sessions` 与 `/resume` 默认不列出子会话（第 5 节）；子代理调用本身在父会话的权限确认提示中显示为 `subagent <preset>` 主体，文案与其他主体一致。

### 12.1 只读发现与观察（ADR-0060 第 4 轮）

精确类型、RPC 方法、回放算法、错误与清理契约以 [rpc.md 第 4.1 节](../protocols/rpc.md#41-子会话只读观察adr-0060-第-4-轮) 为主文档。实现位于 `session/subagent-registry.ts`、`session/subagent-observe.ts` 与 `session/readonly-log.ts`，由 Runtime 装配并向 launcher 注入共享登记簿。

- **发现不靠解析进度文本**：新增 `Runtime.listSubagents({parentSessionId})`，返回直接内置子会话（不含 Ensemble 常驻成员，见 [ADR-0089](../decisions/ADR-0089-ensemble.md)）的 child id、父 callId、启动档位/任务摘要、起止时间与可证明的状态。`session.created.parent` 是持久映射；运行中无需等父 `tool.completed.output`。可复用只读日志头索引查历史映射，不新增事件或事件字段，也不把当前档位配置用于解释历史。
- **Runtime 级观察登记簿**：与运行级 limiter 同寿命，注入所有 launcher（递归共享），不是 Hub 的 sessions 表。子创建事件提交后、执行和进度转发前登记 child Session（Ensemble 常驻成员不进入活动子代理登记簿，其生命期、状态与界面入口归 `SessionView.ensemble` 与 `session.open`，仅通过 `trackSession` 参与会话树授权 root 解析）；登记时可捕获 request 的档位与摘要，父日志仍保留原始任务。索引以 `(parentSessionId, callId, childSessionId)` 关联；同一父调用意外出现多个 child 时保留各自 id，不任取一个覆盖。launcher 在 finally 中处理 SessionEnd、等写入与 close 后才发内存终止信号并移除活动项；异常和失败也必须走这条清理路径。观察者抛错或退出不得影响运行、锁、并发槽或结果返回。
- **结束和重启**：活动登记簿不落盘；结束后无需永久保留 Session 引用，按子日志 parent 重建映射，父工具输入补展示元数据。重启不复活子代理，不把旧的 running 工具行当作活动登记；只读日志前缀决定可显示内容。已结束、未收束和来自别的进程的日志都能看，但后两者不能被伪装成本后台实时运行或成功。子会话被删除后保留的面板标签显示不可用，不自动派生或恢复运行。
- **无缝接流与自然结束**：新增 `Runtime.observeSubagent` 返回观察对象，不返回 `RuntimeSession`。活动 child 直接接已有 Session 的已提交事件，回放先监听后取快照、按 seq 去重；终止信号与事件一起衔接。不能在一个 `turn.completed(done)` 后就退订，因为 launcher 可能继续催促。无活动项走独立只读 reader，不经 load/repair；不完整尾行仅在内存略过，不取锁、不写任何文件。EOF 是读取完成，不是子代理成功。
- **嵌套**：观察 API 以直接父子关系校验，能看任意深度的内置 child；先 list 当前 child 的直接子级，再携带该 child 作为 parent 观察孙级。本轮桌面不做嵌套跳转入口，不展开递归树；顶层概览只列直接子代理。
- **外部 ACP**：没有 Nocturne 子会话，不伪装为 SessionView、不把 `external/<callId>.jsonl` 翻译成 RuntimeEvent。保留父工具行的进度、最终结果与已有审计路径；不提供「在面板中查看」。概览可由父工具条目的 `subagent external:<name>` 主体识别运行中的外部调用，显示「外部 agent · 仅主对话进度」，不作为可点击项。审计文件可能缺失/不完整（第 17 节），本轮不增加专用解析器。

### 12.2 视图与权限边界

每个被观察 child 使用独立的 `createSessionView` / `reduceSessionView`，无需改变 reducer、事件类型或持久重放规则。`message.user` 是任务原文（后续可能是催促），展示层标成「任务」/「催促」，保留可展开的原文，不把它当成用户可编辑气泡；思考、普通工具、输出使用主对话的同一渲染原语。`finish` 是普通工具条目，成功提交时从其持久 input.result 展示「最终结果」（字符串为 Markdown、结构化值为格式化 JSON）；`finish.tool.completed.modelContent` 只是提交回执，不是结果正文。父 task 结算到达后以其状态和耗时为准；无成功 finish 时显示失败/最后输出，不能拿最后一条 assistant 文本冒充最终结果。

图片输出由只读 `Runtime.readSubagentAttachment` 提供，复用既有附件引用/路径/哈希校验，不创建 RpcSession；文件引用的展示可以复用主对话渲染，但不为此打开 child 或启用任何交互命令。

观察完成状态放在视图外的只读来源元数据中，不给 reducer 注入虚假的 turn.completed；未收束日志可以仍有 currentTurn / pendingPermission，但界面停止转圈并提示「日志未收束／运行状态未知」。实时订阅前丢失的思考增量不能补造；持久 message.assistant 到达后按完整内容收敛，思考时长只展示已知值。

**权限语义与直接回应边界（[ADR-0091](../decisions/ADR-0091-subagent-permission-forward.md)）**：交互父会话下的内置子会话通过 `SubagentPermissionsDeps` 将剩余 `ask` 转发给最外层父会话的活动转发池，由父会话 `SessionView.pendingSubagentPermissions` 实时聚合展示。在桌面端右侧子代理标签中，当该子会话存在来自活动转发池的待决请求（按 `childSessionId` 匹配）时，面板复用同一张确认卡片并通过父会话 `respondSubagentPermission` 直接回应；无活动转发请求，或读取已结束、重启后遗留、未收束的只读日志（即便日志中存在历史未闭合 `permission.requested`）时，子标签不展示确认提示也无应答按钮，避免对过期历史请求提供伪实时操作。父 `task` 启动前的确认仍在主对话，此时尚未创建 child。外部 ACP 与非交互宿主的子代理维持原有非交互 deny 边界。

只读观察本身不启动会话、不授予交互句柄，不进入工具权限管线、不新增 Grant。已有 `resumeSession` 仍是显式打开；不得借只读观察对象调用 `submit`、`respondPermission`、`respondQuestion` 或 `interrupt`。远程仅按 [ADR-0084](../decisions/ADR-0084-phone-side-panel.md) 开放 `list` / `subscribe` / `unsubscribe`，并限本连接已打开父会话的直接子会话；转发权限回应经父会话 `session.respondSubagentPermission`（纳入远程白名单且与 `session.respondPermission` 同口径拦截持久授权）；`readAttachment` 与工作树操作保持本机边界，具体规则见 [rpc.md 第 7 节](../protocols/rpc.md#7-安全与日志)。

## 13. 诊断与关联（含 traceId 决定）

诊断记录新增三类（observability.md 第 2 节表）：

| kind | 内容 |
|---|---|
| `subagent.launch` | 子 sessionId、`parentSessionId`/`parentCallId`、preset 或 tools、depth |
| `subagent.attempt` | 子 sessionId、turnIndex、是否强制 toolChoice |
| `subagent.done` | 子 sessionId、status、turns、steps、usage、durationMs、error? |

父子关联的事实源是 `session.created.parent`（持久、类型化）；诊断记录里子会话条目带 `sessionId = <子会话>` 与上述 parent 字段，串起一次调用链。

**`traceId` 本阶段不引入**：events.md 第 1 节曾预留"引入 Subagent 时加可选 traceId"，但本阶段的真实需求只是"父子会话关联"——已由 `session.created.parent` 的类型化字段覆盖；`traceId` 设计给跨进程链路，唯一的消费场景在 RPC 阶段。现在给每个事件信封加没有消费方的字段属于为假想需求设计（pitfalls #18）。observability.md 第 5 节"RPC 化之后再引入"维持不变；events.md 的预留措辞改为指向 RPC 阶段与本节。

## 14. 角色系统边界（结论）

**本阶段仍不开放用户级自定义 agent 定义文件**；经 [ADR-0105](../decisions/ADR-0105-plugin-subagents.md) 与 [ADR-0108](../decisions/ADR-0108-project-subagents.md) 修订，**已放开 Nocturne 自有插件通过清单 `agents` 目录提供的子代理定义，以及项目级定义文件（`.nocturne/agents/*.md` 与 `.claude/agents/*.md`）**：

- 用户级自定义 agent 文件依然不做。
- 项目级与原生插件提供的子代理均以受控方式接入既有档位解析与 launcher：只能提供角色说明、可选工具收窄与可选 `effort`，不能指定模型或放宽权限；固定子代理提示词（`subagentBasePrompt`，第 8 节）保持逐字不变，角色说明仅以独立段落追加在其后并注明来源（相对 `workspaceRoot` 的文件路径或来源插件），不得替换或删减固定提示词。
- 其他内置子代理仍使用内置工具集预设（`general`/`explore`）与配置层档位（第 19 节），任务本身由父模型经 `task` 字段传入。

## 15. 协议与类型变更清单

全部为兼容变更（events.md 第 8 节、tool-api.md 第 6 节、provider-api.md 第 6 节口径）：

| 变更 | 位置 | 兼容性 |
|---|---|---|
| `session.created` payload 增加 `parent?: { sessionId, callId }` | events.md 3.1、`CreateSessionInput` | 可选新增字段，旧版本忽略 |
| `session.created` / `session.config_changed` payload 增加 `reasoningEffort` | events.md 3.1、ADR-0018 | 可选新增字段，旧版本忽略；子会话记录继承父会话（就近降档后）的档位 |
| `SessionSummary.parent`、`listSessions({ includeSubagents })` | sessions.md 8、store | 默认隐藏，行为只增不改 |
| `PermissionSubject.kind` / `SubjectRequest.kind` 增加 `"subagent"` | events.md 4、tool-api.md 1、permissions.md 3/6 | 新类别；旧日志不受影响；预设新增一行规则 |
| `BuildContextInput.basePrompt?`、`TurnDeps.basePrompt?/shouldFinish?/toolChoice?` | context.md、agent-loop.md | 可选注入点，缺省行为不变 |
| `ModelRequest.toolChoice?: { name }` | provider-api.md 3 | 可选请求字段；适配器映射或忽略 |
| `HookInput.subagent?` | hooks.md 2 | 可选 stdin 字段 |
| `RuntimeOptions.subagent` | modules.md 3.3 | 可选，缺省启用默认值 |
| 诊断 `subagent.*` | observability.md 2 | 诊断通道新增记录种类 |

**权限转发补充（[ADR-0091](../decisions/ADR-0091-subagent-permission-forward.md)）**：`PendingPermission` 新增可选 `seq?: number`、新增 `SubagentPendingPermission`、`SessionView.pendingSubagentPermissions`、`allPendingPermissions(view)` 与临时事件 `subagent.permissions`（详情见 [events.md](../protocols/events.md) 与 [view.md](../protocols/view.md)）；`RuntimeSession` 新增 `respondSubagentPermission(childSessionId, requestId, reply)`。父日志仍绝不落盘子会话 `permission.requested` / `permission.resolved` 或外来 `callId`，重放等价不变量不受影响。

## 16. 本阶段不做

- **Ensemble / 编排**：Phase 6 的 `task` 子代理不做编排；常驻成员与留言板协作的 `/ensemble` 执行方式见 [ADR-0089](../decisions/ADR-0089-ensemble.md)；
- **角色系统 / 自定义 agent 定义文件**：第 14 节；
- **Agent 间消息总线**：一次性 `task` 子代理之间无直接通道；Ensemble 成员间共享留言板与 `@` 提及见 [ADR-0089](../decisions/ADR-0089-ensemble.md)；
- **分布式执行**：子会话在同一进程内运行；
- **子代理常驻与唤醒**：`task` 在 `finish` 后即关闭；Ensemble 常驻成员与 `@` 唤醒见 [ADR-0089](../decisions/ADR-0089-ensemble.md)；
- **同步隔离工作区**：同步子代理与父会话共享工作区；后台工作树见第 20 节；
- **外部 ACP 与子代理提问转发**：交互父会话内置 `task` 的权限转发已由 [ADR-0091](../decisions/ADR-0091-subagent-permission-forward.md) 实现；`task` 委派的外部 ACP agent 保持非交互拒绝，且子代理仍不挂载 `ask_user`；
- **并行 task 数组**：一次调用一个子会话；批量并行等并行调度存在后再评估；

- **配置文件 `subagent` 段**：默认值已覆盖本阶段；开关走 `RuntimeOptions.subagent.enabled` 或权限规则 `subagent * → deny`。

[ADR-0036](../decisions/ADR-0036-smart-permissions.md) / [ADR-0091](../decisions/ADR-0091-subagent-permission-forward.md)：子会话沿用父会话的审查器实例与最近用户意图，smart 的剩余 ask 先经审查放行；`unsure` 或 `userOnly` 主体在交互父会话下经 `SubagentPermissionsDeps` 登记到父会话活动转发池等待用户确认（在非交互宿主与外部 ACP 下仍按 `non_interactive` deny 处理）。审查用量随子会话汇总，详见 [permissions.md](permissions.md) 第 5.3、7 节。

## 17. 外部 agent（ACP）

[ADR-0049](../decisions/ADR-0049-external-agent-subagent.md) 定义外部委派。`RuntimeOptions.externalAgents` 注入无状态 `ExternalAgentConnector`，由 `@nocturne/acp` 实现、CLI 装配；Core 不依赖 ACP SDK。connector 不维护名称列表，`run(config, request, ctx)` 每次接收 Core 的配置快照。Core 从程序维护层与用户配置合并结果中筛选 `enabled` 条目，重载后在空闲时立即重建 `task`，正在运行的 Turn 暂存到边界再切换；当前 Turn 的工具描述、schema 和每次外部调用配置保持一致。`task.agent` 选择已启用的外部 agent，与 `preset`、`tools`、`outputSchema` 互斥。没有已启用外部 agent 时，工具 schema 与描述不出现此字段；内置子代理禁用但外部启用时仍注册 `task`，此时 `agent` 必填。嵌套子会话的 `task` 不暴露外部 agent。

入口主体为 `subagent external:<name>`，所有交互式预设默认 `ask`。执行期 connector 仅按 [ADR-0049 第 3 节](../decisions/ADR-0049-external-agent-subagent.md#3-权限入口把关加上外部请求进权限层) 映射 ACP 请求，权限层用父策略重建非交互 gate：同一审查器与只读会话 Grant，剩余 `ask` 拒绝，不产生新 Grant。回调返回决定及来源，供审计记录。只选择 `allow_once`；没有该选项也拒绝，永不选择 `allow_always`。不支持客户端文件系统或终端能力。

每次调用新进程，依次 `initialize`、`session/new`（工作区根）、可选 `session/set_mode`、逐项 `session/set_config_option`、`session/prompt`，完成后清理整个进程树；中断先 `session/cancel`，短宽限后清理。`configOptions` 的键和值是不透明字符串；对方拒绝某项时返回 `external_agent_config_rejected` 并指出该 id。需要认证时返回 `external_agent_auth_required`，由用户去相应命令行工具登录。外部调用与内置子代理共用 Runtime 级并发槽，不常驻；会话复用仅经下述 worker 续派的显式恢复路径。

**worker 续派（ADR-0127 第五阶段）**：一次性 `task(agent=…)` 语义不变，但 agent 在 `initialize` 声明 `agentCapabilities.loadSession` 时，connector 在首个成功 `session/new` 后把 worker 记录原子写入 `<NOCTURNE_HOME>/external-workers/<workerId>.json`（`workerId` 形如 `ew-<16 hex>`），内容含归属 agent 名、外部会话 ID、原工作树 cwd、provider 身份摘要 `providerDigest`、最小化 provider 快照（仅 command 与 env 键名——args 与 configOptions 的原值**不持久化**，它们可能含敏感路径或凭据片段；env 值与凭据永不落盘）、`loadSessionCapable`、创建与最后使用时间；损坏记录按不存在处理并记诊断。`output.workerId`/`externalSessionId`/`resumed` 随工具结果返回，模型可持之续派。`task(worker=ew-…)` 与 `agent`/`profile`/`preset`/`tools`/`outputSchema`/`model`/`effort`/`background` 互斥（worker 自带归属）。

**权限归属（fix2 返工）**：创建（`agent=…`）与续派（`worker=…`）在同一权限管线内按**同一具体执行者主体**判定。`permissionSubjects`（纯函数，无 I/O）对创建同步产出 `subagent external:<agent 名>`；对续派先产出保守占位 `subagent external:worker:<workerId>`（命中 `external:*` 通配，只紧不松），随后执行管线的资源解析步调用 task 的 `resolveSubject`，只读 worker 归属元数据（agentName，**不读外部历史**）把它精确化为 `subagent external:<agent 名>`——与创建完全相同的主体。因此同一权限配置下两条路径决策一致：`deny external:<agent>` 与 `ask external:<agent>` 规则在重启续派后继续生效，不会出现重复审批或通配绕行；worker 不存在/损坏时主体退回保守占位 `external:worker`（仍命中通配，不放宽）。只约束某一执行者的规则不影响其他 agent。deny 在 executor 结算为 `status:"denied"`，ask 走交互/审批——两者都在副作用（进程、注入、`session/load`）发生之前拦截。

**归属与 provider 变更核对（Core 装配层，spawn 前）**：续派先按 workerId 读记录解析 agent 名做启用校验，再依次核对——(1) 归属：worker 记录 cwd 与**调用方当前真实工作区**经 `resolveReal` 解析后比较（而非记录比自身；Windows 8.3 短名、junction 等同一物理位置的合法别名不误判），不一致或原工作树已消失即 `worker_mismatch`，合法重启续派（同一原工作区）仍放行；(2) provider 变更：重算当前同名 agent 配置的身份摘要并与 `providerDigest` 比对，不匹配在披露外部会话 ID 或注入 MCP 之前拒绝——缺失摘要的历史记录（早期 formatVersion 1）按"不可验证"一律拒绝，需重建 worker，不以宽松匹配放行。`providerDigest` 是 command/args/envKeys/mode/configOptions 结构归一化后的 sha256：单向、不含任何 env 值，落盘不泄露原值。记录缺失/损坏 `worker_not_found`、`loadSessionCapable=false` `worker_unresumable`——全部在 spawn 进程前拒绝。

**恢复与并发**：续派每次仍新起进程，但握手后改发 `session/load`（`sessionId` 为记录中的外部会话 ID，cwd 沿 worker 原工作树）；mode 与 configOptions 只在新建时下发，恢复路径不重发以避免重置外部会话状态。`session/load` 失败返回 `worker_resume_failed`——**绝不**静默新建会话冒充恢复。同一 worker 的互斥为两层：进程内 Promise 链串行（完成后删除链键，Map 不单调增长）+ `<NOCTURNE_HOME>/external-workers/<workerId>.lock.db` 跨进程互斥锁。锁原语是成熟的事务机制（替代 ADR-0009 式存在性锁，见下）：每 worker 一个独立 SQLite 数据库文件，获取锁即 `BEGIN IMMEDIATE` 写事务写入占位行并**保持事务不提交**，SQLite 在文件层强制同一时刻该文件至多一个未提交写事务。锁在 worker 记录校验通过之后、任何副作用之前取得，最后随进程树清理与 transcript 落盘完成才释放（release 即 `ROLLBACK`，占位行不落地）。持有者存活时竞争者的 `BEGIN IMMEDIATE` 立即报 `database is locked`（busy_timeout=0，不等待）→ 可识别的 `worker_busy`（不重复 prompt、不并发 `session/load`）；持有进程崩溃（含未提交事务被强杀）时操作系统关闭其文件句柄、SQLite 在下次访问自动回滚该未完成事务，锁随之释放——**无需 pid 探测、开机时间判定或 token 归属校验**，不存在「检查旧锁与 unlink」的临界区（这正是上一版存在性锁无法闭合、曾需 token 守卫竞争窗口的根本缺陷），崩溃恢复不留下永久锁。采用每 worker 独立文件而非单一数据库，是因为 SQLite 写事务是全库级写锁、无行级写锁——单库会把不同 worker 错误串行化；文件独立使不同 worker（不同 workerId）的写事务互不干扰，天然保持并行。取消与超时仍走 `session/cancel` 与进程树清理，worker 记录只在成功后 touch `lastUsedAt`，其余字段不可变。

**按任务注入 MCP（ADR-0127 第五阶段）**：`task` 输入新增可选 `mcpServers`（非空字符串数组），仅外部派工（`agent`/`worker`）可用；内置子代理给出时 `invalid_input`。Core 把名字对照会话当前 MCP 池（配置层 ∪ 宿主注入 ∪ 插件，随配置重载刷新）解析并物化：明文值做 `${NAME}` 环境展开，`{ stored: true }` 凭据按服务器来源解析（host 来源只读会话级内存凭据，严禁回退用户凭据库；其余来源用户凭据库 fresh 读取），缺失即拒绝整个注入（不注入残缺工具）。物化结果只经内存传给 connector、序列化进本次 `session/new`/`session/load` 的 `mcpServers` 线格式，不落盘、不入事件/诊断/transcript，每次派工重新解析（凭据轮换自然生效，worker 记录永不持久化凭据）。恢复路径同样只绑定本次任务显式列出的服务器——首次创建时的注入不残留到后续任务。connector 侧二次校验：`{ stored: true }` 残留、缺 command/url、名称重复（不区分大小写）在 spawn 前以 `invalid_input` 拒绝。未列出的会话服务器不进入外部进程——其他 worker 既看不到也不能调用。

外部 `task` 无默认超时；显式输入由执行器和 connector 计时，Runtime 显式值由 connector 计时。外部调用不使用内置 profile。connector 不另设隐式默认超时，已有可选 `request.timeoutMs` 设置对应计时器。

显式超时时，connector 的计时器或执行器的 TimeoutError 信号导致超时时，失败信息附最近至多 5 条进度标题，并提示「它可能已修改工作区文件，请先检查 git status」。标题去控制字符、压成单行并截断至 300 字符，名称至 100 字符，整条超时说明不超过 2048 字符。

仅带非空 `title` 的 `tool_call` / `tool_call_update` 输出进度，不用 `status` 或 `kind` 兜底；同一调用的相同标题去重。`failed` 单独输出一次「<名称>：<标题>（失败）」，没有新标题时使用该调用先前记录的标题；没有任何标题的失败更新也不输出。原始更新仍完整进入审计日志。

进程退出通过 `PipeProcess.exited()` 提前检测，异常时 `detachOutput()` 关闭本地输出，避免后代继承管道拖住调用。Windows 清树沿 MCP 的 `taskkill /T /F`，覆盖根进程仍存活时的正常关闭与取消；根已崩溃形成的孤儿后代是该机制的限制，见 [ADR 修订](../decisions/ADR-0049-external-agent-subagent.md#修订)。POSIX 清理独立进程组。

外部过程不创建 Nocturne 子会话或事件类型。只转发带配置名称前缀的单行工具进度，不转发回复片段；最终回复作为 `modelContent`，沿现有预算截断与落盘。`output` 为 `{ agent, agentVersion?, transcriptPath, transcriptError?: true, stopReason, permissionDecisions: { allowed, denied }, workerId?, externalSessionId?, resumed?, resumeFailure? }`（worker 字段见上文续派契约），不填 `usage`。原始 `session/update` 与权限判定（主体、结果、来源）逐行写入父附件目录的 `external/<callId>.jsonl`；初始化或追加写入失败只记录一次 `external_agent.transcript_failed` 诊断，设置 `output.transcriptError: true`，停止后续写入，调用与权限判定继续正常进行。此时 `transcriptPath` 可能指向缺失或不完整的审计文件。

**保证边界**：只拦截外部 agent 主动请求的操作，应配置其逐项询问模式；费用与额度计在对方账号上；检查点和回退不追踪外部 agent 改动的文件；外部 agent 看不到 Nocturne 的 `task`，不能嵌套。配置与默认禁用的 omp/Codex 预设见 [config.md](config.md#外部-agent-配置)。

## 18. 管理、探测与用户点名

Runtime 提供 `describeExternalAgents({workspaceRoot?})`、`saveExternalAgent({mode,name,config})`、`deleteExternalAgent({name})`、`setExternalAgentEnabled({name,enabled})`、`probeExternalAgent({name}|{config})`、`prepareExternalAgent({name})`；会话提供异步 `describeExternalAgents()`。查询返回 `{agents,warnings}`，保留停用条目与来源信息；写操作只修改程序维护层并重载，手写条目只读，配置细节见 [config.md](config.md#外部-agent-配置)。

**受管配方与一次性启用（[ADR-0130](../decisions/ADR-0130-external-agents-settings.md)、[ADR-0132](../decisions/ADR-0132-external-agents-batch1.md)）**：Core 持有数据表 `EXTERNAL_AGENT_RECIPES`（按序含 `claude-code`、`codex`、`opencode`、`pi`、`omp`、`antigravity`；适配器型与原生型两类，行为差异全部声明式表达）。`describeExternalAgents` 对带 `managedAdapter` 标记的条目附只读展示元数据（`displayName`、`adapterPackage`、`adapterVersion`），并在同名配方没有任何已配置条目时合成一行未配置的默认条目（`enabled: false`、无启动命令、`editable: false`，不落盘——手写同名条目存在时视为自定义、不再合成）。`prepareExternalAgent` 实现一次性启用：`RuntimeOptions.externalAgentPreparer` 注入的配方无关准备器（`@nocturne/acp` 的 `createManagedPreparer`）负责发现本机 CLI（按配方数据表：PATH（含 npm shim 旁挂原生二进制解析）→ 配方声明的通用安装位置（`%LOCALAPPDATA%\agy\bin` 等，支持 `${VAR}`/`~` 展开）→ `~/.local/bin` 与 `/usr/local/bin`，以 `--version` 验证）；适配器型配方再按随版本固定的 npm 闭包清单安装受管适配器到 `<NOCTURNE_HOME>/acp-adapters/<配方>/<版本>/`，原生型配方（opencode/omp/antigravity）不经适配器、无网络动作，CLI 自带 `acp` 子命令直接做 agent 进程（逐包 SHA-512 校验、拒绝路径穿越与符号链接、`.install-complete` 原子完成标记，重复启用直接复用；闭包清单由 `scripts/build-acp-adapter-manifest.mjs` 生成，固定版本与 integrity，不含约 400MB 的可选原生二进制——`claude` CLI 本是先决条件）；随后 Core 进行真实 ACP 握手（initialize + `session/new`，不发送 prompt），成功才经程序维护层保存 `enabled: true` 与受管标记，失败（含握手失败）不写入任何配置。返回 `{ok,agent?,usedNetwork,probe?,stage?,error?}`；同一配方的并发调用合并为一次准备。适配器型保存的启动形态为 `node <适配器入口>` 加 `cliExecutableEnv`（如 `CLAUDE_CODE_EXECUTABLE`/`CODEX_PATH`；`node` 取启用时 backend 的 `process.execPath`；pi 配方另把 pi 目录前置进适配器进程 PATH），原生型保存的启动形态为 `<CLI 绝对路径> acp`。同名手写条目存在时（无论程序层还是用户 config.json）一次性启用以 `external_agent_name_conflict` 拒绝——手写条目永不被覆盖（ADR-0132 §名称冲突）；`configOptions`、`mode` 等沿用 ADR-0049 的执行契约，即委派路径不感知「受管」与否。用户环境本就设置 `CLAUDE_CONFIG_DIR` 时按配方透传，否则不注入（沿用默认 `~/.claude`）。受管条目不提供命令 / 环境变量的手改入口；该契约不含 agent 卸载。

探测可以使用已保存名称或未保存草稿，不依赖启用状态。connector 的 `probe(config,{nocturneHome,timeoutMs?})` 先解析命令（Windows 上不带扩展名的命令只按 PATHEXT 补扩展名，不命中同名无扩展名文件——npm 目录里给 Git Bash 用的 `npx` 脚本不会抢在 `npx.cmd` 之前，命令直接写 `npx` 即可；带扩展名的命令与非 Windows 平台原样查找；找不到报 `external_agent_not_installed`），再 `initialize`、在 `<NOCTURNE_HOME>` 临时目录 `session/new`，读取 agent 信息、认证方式与会话可选配置项，最后关闭进程并移除临时目录；不发送 prompt、不代办登录，探测结果不持久化。清理约定：移除临时目录带重试（`maxRetries: 6`、`retryDelay: 100`，node 内部覆盖 EBUSY/EPERM/ENOTEMPTY；node 的重试节奏为递增间隔，重试时点约 0.1/0.3/0.6/1.0/1.5/2.1 秒，覆盖 Windows 进程刚终止时 cwd 句柄延迟释放的毫秒级竞态与秒级孤儿句柄，最坏约 3 秒）；清理失败或收尾任一步骤抛错都不影响探测结果——成功仍返回 `ok: true`，失败仍返回原错误码，清理失败只记一条 `external_agent.probe_cleanup_failed` 诊断；每次探测开始前 best-effort 清扫 `<NOCTURNE_HOME>` 下修改时间早于 10 分钟的 `acp-probe-*` 残留目录，失败忽略、不阻塞探测。

客户端把 `/<agent名> 任务` 提交为 `delegate:{agent,task}`，与 `skill` 互斥。Core 在 Turn 边界校验名称对应已启用 agent（忽略大小写定位、使用配置中的规范名称），附明确的 `task` 工具指令、指定的 `agent` 和未转义改写的任务原文；`message.user.delegate` 与消息内容共同构成快照，历史折叠、在线视图、恢复与回放均读取日志，不根据当前配置重新生成。该指令不会直接调用 connector，也不会自动授权；模型发起的 `task` 仍走入口权限管线。

斜杠优先级为内置命令、技能、外部 agent。命令或技能与 agent 重名时不能斜杠点名，列表显示警告，模型仍可调用。CLI/TUI 的 `/agents` 只读，桌面端管理与探测入口见 [desktop.md](../apps/desktop.md)。

## 19. 子代理档位

[ADR-0058](../decisions/ADR-0058-subagent-profiles.md)：task.profile 缺省 default；可选值为 default、已启用且模型可用的内置档位、已启用外部 agent。只有 default 时不公开 profile 字段且描述保持原状。agent 字段兼容一个版本，按同名 profile 处理；同时指定时报 invalid_input。外部档位仍与 preset/tools/outputSchema 互斥。

桌面端在「设置」→「子代理」中用列表管理档位；点击档位进入详情。已有档位的模型、思考档位、工具集上限、超时与启用状态按字段即时写入设置，描述在失焦且非空时写入；保存失败恢复已保存值。新建档位仍使用取消 / 保存表单，删除经详情页「更多」菜单确认后返回列表。

声明为 `{description, model?, effort?, tools?, timeoutMs?, enabled}`，由 config 层解析，launcher 使用解析结果；Agent Loop 不认识档位。default 模型即 modelRoles.task，不迁移数据，不能删或停用。其他档位模型留空跟随当前会话；effort 留空继承父会话，再以 clampReasoningEffort 就近降档。实际模型和强度记 session.created，并由 task.output.model / reasoningEffort 供客户端呈现（后者可选，旧输出兼容）。运行中以既有 tool.progress 传递模型和强度。

explore 档位不能请求 general，显式 tools 必须是只读池子集；general 可用 preset/tools 收窄。档位 `timeoutMs` 是可选默认值，显式请求可覆盖，不封顶；profile 配置不再有 3600 秒上限。不存在、停用或模型不可用报 invalid_input 并列出可选档位，不换模型；模型不可用时排除出选择表，并与 `model_role_unavailable` 同一方式提示：写入 `session.warnings`、发 runtime.warning(subagent_profile_unavailable)，同一档位同一模型只提示一次。档位表、default 模型和可用性在设置保存或模型开关后的下一个空闲边界（submit / setModel 开头）随服务商注册表一起重建，当前会话无需重开。枚举外的 profile 在 schema 校验阶段即被拒绝，报错附带可选值。嵌套子会话使用同一内置档位表，但不暴露外部 agent。

选择表由共享 subagentSelectionTable 生成，首行只写一次单位（每百万 token 的输入/输出美元），default 与各自定义档位在括号末尾追加基础档输入/输出单价（`$<input>/$<output>`，与用量统计同源解析；跟随当前模型时写当前模型价格，价格为 0 时照写，查不到完整输入/输出价格时不写价格与占位文字）；外部 agent 不写价格，标记账号费用。选择表在创建 `task` 工具时定下，会话中途刷新价格不会改变已创建工具的选择表；切换会话模型时重建，跟随当前模型的档位随之换价。reason 可选，展示前截到 200 字，不参与判断。profile/reason 留在工具参数中，不新增事件字段；权限主体与第 7 节不变，档位只改变工具上限。配置分层、补丁和名称约束见 [config.md](config.md#子代理档位设置)。

**项目子代理（[ADR-0108](../decisions/ADR-0108-project-subagents.md)）**：从 `cwd` 上溯到 `workspaceRoot`，每级单层扫描 `.nocturne/agents/*.md`（与插件子代理同一格式，正文非空且最长 10,000 字）与 `.claude/agents/*.md`（受 `skills.sources.claude` 控制，支持逗号字符串/YAML 列表的 `tools`/`disallowedTools` 映射到 Nocturne 工具名，非法 `effort` 忽略告警，其余不支持字段按文件合并告警），不要求项目信任。同名时离 `cwd` 近的优先、同级 `.nocturne` 优先于 `.claude`，被覆盖者记警告并在公开查询中标 `shadowedBy`。档位 id 为 `project:<名字>`，排在用户档位之后、插件子代理之前（与插件 id 冲突时项目子代理优先，插件条目跳过并告警）；超过 300 字符的 `description` 在选择表中截断到 300 字符加省略号（公开查询保留全文）。在配置层解析为统一档位形状，模型始终跟随 `default`（`modelRoles.task`，不可用时按同一规则排除并告警，`task` 显式 `model` 参数仍可覆盖），`effort` 有定义则用、否则继承父会话并经 `clampReasoningEffort` 降档。固定 `subagentBasePrompt` 保持逐字不变，角色说明单独成段追加在其后（段首注明相对 `workspaceRoot` 的文件路径），工作树段落照旧追加；工具池按第 6 节算出后与白名单取交集（或仅声明 `disallowedTools` 时剔除），只剩 `finish` 时报 `invalid_input`。会话打开时取快照，文件增删改在下一会话或配置重载后生效；`Runtime.describeProjectSubagents({ workspaceRoot? })` 每次重新扫描。

**插件子代理（[ADR-0105](../decisions/ADR-0105-plugin-subagents.md)）**：Nocturne 自有插件可通过清单 `agents` 目录提供子代理定义，档位 id 为 `<插件 name>:<子代理 name>`（如 `pptx:visual-judge`；同名已启用插件按发现顺序保留第一个并警告；与项目子代理 id 冲突时跳过并警告），排在项目子代理之后、外部 agent 之前，随插件启停在下一个空闲边界与档位表一起重建。在配置层解析为同一档位形状（另带角色说明、来源插件与可选工具白名单），launcher 照用解析结果，Agent Loop 不按名字分支。模型优先读取用户设置 `subagents.pluginModels.<id>`，未设时跟随 `default`（`modelRoles.task`）；所选模型不可用时按同一规则排除出选择表并发 `subagent_profile_unavailable` 警告，不回退。`effort` 有定义则用、否则继承父会话，均经 `clampReasoningEffort` 降档；超时用默认值。固定 `subagentBasePrompt` 保持逐字不变，角色说明单独成段追加在其后（段首注明来源插件），工作树段落照旧追加。工具池按第 6 节算出后与 `tools` 取交集（忽略池外工具名），交集只剩 `finish` 时报 `invalid_input` 提示该子代理在当前会话没有可用工具；插件停用后直接调用按不存在/停用档位报 `invalid_input` 并列出可选值。

## 20. 后台子代理

后台交付与生命周期见 [ADR-0073](../decisions/ADR-0073-background-subagents.md)，可写后台隔离见 [ADR-0075](../decisions/ADR-0075-worktree-isolation.md)。Git 操作集中在 `agent/worktree.ts`；`task.isolation: "worktree"` 与 `background` 同显同隐，只接受后台调用，工作区与预设路径映射到副本，项目配置和信任仍来自父会话。收束时提交结果并附 `changes`；`apply_subagent_changes` 经过 edit 主体权限与检查点。

- **开关**：`RuntimeOptions.subagent.background`（缺省关闭）。TUI、逐行 CLI、桌面端后台、`nctrn rpc` 开启；`nctrn -p` 与定时任务会话关闭。只有顶层、非定时任务会话的 `task` 才在 schema 与描述里出现 `background`，子会话里没有。多代理攻坚（`/fugue`，[ADR-0076](../decisions/ADR-0076-work-modes.md) §6）依赖这一开关，未开启或子代理停用时在提交准备阶段拒绝 `invalid_command`。
- **准入**：`agent/background-subagents.ts` 的 `backgroundAdmission({ tools, isolation, external })` 拒绝外部 agent，以及显式 `"none"` 的可写工具集。launcher 根据最终选定工具集，在省略 isolation 时为含写操作的后台任务创建工作树，只读任务不检查 git、不建工作树。非 git、无 HEAD 提交、裸仓库在创建子会话前准确拒绝并建议只读子代理或主代理完成；其他创建失败保留 git 错误，不回退共享目录。外部 agent 由 `task` 的 `validateInput` 经注入的同一函数拒绝。
- **启动**：子会话建好即返回 `output: { childSessionId, childLogPath, model, background: true }`，不发 `tool.progress`。子 Turn 的中止信号不绑定父 Turn 的 `ctx.signal`，而绑定该后台子代理专属的等待中止控制器（在父会话 `interrupt` 时仅当其正在等待转发权限确认才中止该子代理；无等待的后台子代理继续运行）；显式 `timeoutMs` 在其自身或后代存在转发权限等待期间暂停计时。占用 `maxConcurrent` 槽直到收束；另有每父会话 `maxBackground`（缺省 3）。
- **交付与生命周期**：`BackgroundSubagents` 集中收束、取消（`Runtime.cancelSubagent`，同时结算该子树在父会话的转发待决权限）、丢弃（父会话关闭、回退到启动调用之前）与重启补报（按父日志补 `interrupted` 暂停条目，分叉继承的前缀不补）。结果以 `message.user.subagent` 交付，作为 `mode: "subagent"` 的待发输入（[agent-loop.md](agent-loop.md) §2、[view.md](../protocols/view.md)）。
- **远程离开**：远程客户端离开不算父会话关闭；宿主保留后台子代理与后台命令，待结果交付及其接续 Turn 收尾后再按引用数关闭，其间重连复用原实例。本机断开、宿主退出、删除与回退的丢弃规则不变；生命周期接口见 [rpc.md §6.1](../protocols/rpc.md#61-core-进程内空闲接口)。
- **观察**：`listSubagents` 的 `SubagentSummary.background` 标出后台项；运行状态以登记簿为准，父 `task` 已结算不代表子代理结束。
- **展示**：桌面、手机与 TUI 收起的准入失败工具行只显示「未启动」；模型仍接收完整错误，桌面/手机和 TUI 全屏展开可看原因，inline 不额外输出原始错误。工具行、后台结果、运行登记与历史观察共用 `subagentProfile`：优先显式 preset，其次非 default 的 profile，无标识时省略 default。当存在等待确认的转发请求（按 `parentCallId` 匹配）时，桌面端父 `task` 行、概览子代理行与右侧子代理标签（标签图标与文字）以及手机端侧栏子代理行均显示警告色，桌面窗口失焦时通过 `subagent.permissions` 触发与合奏成员同款的确认通知。
- **路径**：工作树子模型系统说明包含绝对路径和主仓库到副本的映射；权限层的 WORKTREE_DENY 带实际工作树路径，具体规则见 ADR-0075 §3。


