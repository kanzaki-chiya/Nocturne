# ADR-0136 会话间派发：内置会话工具与完成唤醒

状态：已接受
日期：2026-11-30



## 背景

Nocturne 的会话要操作别的会话，现在只能绕道对外 MCP 桥（[ADR-0074](ADR-0074-mcp-server-for-outside-agents.md)）：在「设置 › MCP」里加一个 `nctrn.cmd mcp --name nocturne-self`，让会话通过 `mcp_call` 调 `nocturne_start_session`、`nocturne_send`、`nocturne_wait` 等工具。实际用法几乎都是一个模式：开一个编码会话，等它结束，读结果，再发返工。

截至 2026-12-01 的会话日志里，`nocturne_wait` 共调用 275 次。能解析出结果的 272 次中：

| 返回 | 次数 |
|---|---|
| 超时，会话仍在运行（`status: "running"`） | 247 |
| 多会话等待超时（`timedOut: true`） | 10 |
| 这一轮结束（`idle` / `paused` / `error`） | 10 |
| 其他 | 5 |

桥的问题：

- **轮询**：等待最多 600 秒，到时返回「仍在运行」，模型只能再调一次。每次空转都多花一次请求和一段上下文，发起方这一轮一直占着不能结束。
- **依赖桌面端和配对**：只开 TUI 不能用。第一次要在桌面端批准配对，命令和参数要分开填，调用超时要手动调大。
- **来源不对**：被开出来的会话标成「外部 agent」，看不出是哪个会话派的。
- **工具要先搜**：MCP 工具不常驻，模型每次先用 `mcp_search` 找。

已有的唤醒机制可以直接参照：后台命令结束时把 `<shell-result>` 排进待发输入（[ADR-0083](ADR-0083-background-shell.md) 第 3 节），合奏成员 `@maestro` 唤醒指挥（[ADR-0089](ADR-0089-ensemble.md) 第 6 节），组曲线程每轮结束自动 `<thread-report>`（[ADR-0097](ADR-0097-suites.md)）。区别在于：那些都是父会话管自己的子会话，本 ADR 处理的是顶层会话之间。

## 决定

### 1. 工具

只注册在顶层会话里，包括普通会话、定时任务会话、合奏指挥和组曲指挥。一次性 `task` 子代理、合奏成员、组曲线程没有这组工具。

| 工具 | 输入 | 作用 |
|---|---|---|
| `session_list` | `{ cwd?, limit? }` | 列出顶层会话：id、标题、工作区、模型、权限预设、状态、最后活动时间、来源。新的在前，缺省 20 条，上限 100 |
| `session_read` | `{ sessionId, turns? }` | 读目标会话最近 `turns` 轮（缺省 3），格式同桥的 `nocturne_read_session` |
| `model_list` | `{}` | 可用模型与默认模型 |
| `session_start` | `{ cwd, prompt, title?, model?, reasoningEffort?, permissionPreset? }` | 新建顶层会话并提交首条消息，立即返回 `sessionId` |
| `session_send` | `{ sessionId, prompt }` | 往目标会话排一条消息，用 `queue` 模式：从不打断，忙时排到下一轮，空闲时立即开始。立即返回 |
| `session_interrupt` | `{ sessionId }` | 中断目标会话当前这一轮 |
| `session_answer` | `{ sessionId, requestId, answers }` | 回答目标会话挂起的提问，见第 5 节 |
| `session_respond_permission` | `{ sessionId, requestId, childSessionId?, reply }` | 回复目标会话挂起的权限确认，见第 5 节 |

共同规则：

- **目标范围**：任一顶层会话，不限于自己开的，与桥一致。目标是子会话时报 `invalid_input`，错误里给出它的父会话 id。目标是发起方自己时报 `invalid_input`。
- **不阻塞**：没有 `wait` 类工具，结果靠第 3 节的回报送达。工具说明写明：派完活就结束本轮，不要轮询。
- **能力注入**：由 Runtime 以 `ToolContext.sessions` 注入，和 `history`、`notes`、`pages` 一样，tools 层不依赖 session 模块。
- **工具声明**：`session_list`、`model_list` 不声明权限主体。其余工具都声明 `session` 主体，见第 4 节。
- **跨进程锁**：目标被另一个进程持有锁时，报 `session_locked`，说明要先在那个进程里关掉它。
- **工作区信任**（2026-12-24 修订）：`cwd` 有项目配置但还没有信任时，`session_start` 报 `workspace_untrusted`；没有项目配置的目录直接可用。原来要求一律先信任，但没有项目配置的目录在界面上没有信任入口，用户无法满足。信任仍只能由用户决定，错误说明指向「设置 › 授权」，被拒的目录要能在那一页找到。不沿用手机「已有会话用过即可」的例外。

### 2. 新会话的权限预设

- `session_start` 的 `permissionPreset` 不能高于发起方当前的权限预设，超出报 `invalid_input`。
- 缺省取「用户默认预设」与「发起方当前预设」中较低的一个。
- 预设高低按 `PERMISSION_PRESET_NAMES` 的顺序比较。现在 `presetRank` 等函数在 `packages/rpc/src/server/agent/host.ts`，要挪到 Core 的权限模块共用，RPC 改为引用。

### 3. 派发、回报与唤醒

**派发记录**

- `session_start` 和 `session_send` 各产生一次派发，分配 `dispatchId`。
- 发起方日志写持久事件 `session.dispatched { dispatchId, targetSessionId, action: "start" | "send" }`。
- 送进目标会话的那条 `message.user` 带 `dispatch: { fromSessionId, dispatchId }`。
- 一次派发绑定到消费这条消息的那一轮。

**回报**

- **最终回报**：那一轮结束时（`done`、`aborted`、`error`，或者队列暂停），向发起方排一条回报。
- **中途回报**：那一轮停在权限确认或提问上时，每个请求各回报一次。这一轮之后结束，再发最终回报。
- **只报一次**：目标会话后续的轮次如果不是这次派发触发的，不回报。所以两个会话互相派发，不会自动来回唤醒；要来回，得模型每次重新派发。助理可以另外盯着别处开启的会话，见 [ADR-0147](ADR-0147-assistant.md)「修订（2026-12-25）」第 4 节。

**回报的格式**

- 待发模式新增 `"session"`：空闲时开新一轮，忙时在安全点插入，规则与 `shell`、`ensemble`、`suite` 相同。
- `pending-inputs.ts` 里所有列举 `subagent`、`shell`、`ensemble`、`suite` 的判断都要补上 `session`。
- 回报落盘为 `message.user`，新增可选字段 `sessionReport`，包含：`dispatchId`、`targetSessionId`、`kind`（`final` / `permission` / `question`）、`status`、`turnOutcome?`。
- `content` 的格式：

  ```
  <session-report session="…" title="…" status="…" outcome="…">
  （正文）
  </session-report>
  ```

  - `final` 的正文保留这一轮最后一条助手回复的全部文本块；之前消息中的过程文字合并后截到 300 字符。
  - `permission` 的正文第一行只写操作和目标，例如 `命令 pnpm install --frozen-lockfile=false`；工具名、`requestId` 以及子代理转发确认的 `childSessionId` 放在后面的行。
  - `question` 的正文第一行写题目，`requestId` 放在后面的行。
  - 界面回报行取正文第一行，所以第一行不放代答用的标识，也不加「等待权限确认」这类状态句；回报类型由 `kind` 和状态点体现。
  - 单条超过 64 KB 时按 UTF-8 字节预算截正文，保留外层闭合标签，末尾一句说明可用 `session_read` 读全文。
- 兼容：旧版本把它当普通用户消息显示，不提升 `formatVersion`。基线 Runtime 遇到 `session.dispatched` 返回 `session_log_newer`，遇到首行 `client.kind = "session"` 返回 `session_log_corrupt`，因此降级到旧 Runtime 不保证恢复新派发日志，细节见 [events.md](../protocols/events.md) §3.1。
- 不触发 `UserPromptSubmit` Hook。它开启的这一轮照常触发 `TurnStart`。

**送达保障**

- **目标会话保持打开**：有未结的派发时，Runtime 持有目标会话的一个内部引用，所以用户没打开它也不会被关掉、中断。最终回报送出后释放这个引用。
- **发起方不算空闲**：view 新增 `dispatches`，记录未结的派发（`dispatchId`、`targetSessionId`、`action`）。三端共用这个字段判断：
  - 桌面端 `closeIfIdle`：`dispatches` 非空时不关；
  - 手机端会话释放规则：同上；
  - TUI 只有当前会话，不涉及。
- **重启补报**：发起方恢复时，对每个没有回报的派发去查目标日志。
  - 目标那一轮已经结束：补一条最终回报。
  - 目标那一轮被关闭中断：按 `aborted` 补一条最终回报。
  - 补的回报一律作为**已暂停**的待发输入，不自动唤醒，做法同 ADR-0089 第 7 节、ADR-0083 第 4 节。发起方是助理段时例外，见 [ADR-0147](ADR-0147-assistant.md)「修订（2026-12-22）」第 9 节。
  - 目标终态与输入暂停分开：done 显示 idle，执行 error 显示 error；store 恢复追加的 process_exited 视作 aborted，显示 paused。同进程仍在执行的派发继续等待该轮次，恢复检查须与已排入但未落盘的回报协调去重，避免重新持有已结引用。
  - 目标会话已删除：补一条 `status: "error"` 的回报，正文写明目标不存在。
- **回退与分叉**：
  - 发起方回退到某次派发之前：这次派发作废，不再回报，已经送达的回报随回退移除。目标会话不受影响，不会被中断。
  - 回退只移除最终回报、保留派发时，在同一进程按有效日志重新补报；清除旧的待发回报与去重标记。
  - 分叉不继承未结的派发。

### 4. 权限：`session` 主体

`SubjectKind` 新增 `session`，`target` 写成 `动作:目标`：

- `read:<sessionId>`
- `start:<cwd>`
- `send:<sessionId>`
- `interrupt:<sessionId>`
- `answer:<sessionId>`
- `approve:<sessionId>`

`detail` 给出目标会话标题、工作区、权限预设，以及消息全文（`start`、`send` 时），用法同 `schedule` 的多行 `detail`。

**提权标记**

- 主体带结构化字段 `elevated?: boolean`。`send`、`interrupt`、`answer`、`approve` 的目标会话当前预设高于发起方当前预设时，取 `true`。
- 这个字段由 Runtime 注入的读取能力算出，工具只透传，判定只在权限层做。

**各预设的默认规则**

| 预设 | `read:*` | 其他动作 | `elevated` |
|---|---|---|---|
| `read-only` | allow | deny | deny |
| `default`、`auto-edit`、`guarded` | allow | ask | ask，只由用户确认 |
| `smart` | allow | ask，送审查器 | ask，只由用户确认 |
| `bypass` | allow | allow | 不会出现（没有比 `bypass` 更高的预设） |

- **只由用户确认**：`elevated` 进入 permissions.md 的「只由用户确认」集合，`smart` 不送审，确认仅提供 allow_once、deny、deny_stop，不写 Grant；显式 deny 保留，历史 Grant、显式 allow、--yes 与 Hook allow 均不能代批。普通 session 只接受本会话同动作、同目标的精确 Grant，忽略项目 Grant。
- **授权键**：Grant 授权键取 `target` 原值，「本会话允许」只覆盖同一动作、同一目标。
- **助理段**：另有按类别的「始终允许」，以及 `rename`、`archive`、`unarchive`、`watch`、`unwatch`、`model` 六个动作，见 [ADR-0147](ADR-0147-assistant.md)「修订（2026-12-22）」第 9 节和「修订（2026-12-25）」第 4、5 节。助理的确认只有「允许」和「拒绝」。
- **非交互宿主**：定时任务、ACP 等宿主里，剩余的 ask 照常拒绝。

### 5. 代答

`session_answer` 和 `session_respond_permission` 沿用 ADR-0074 2026-11-20 修订的三条边界，判定都在权限层：

1. **只限自己发起的会话**：目标会话（子代理转发的确认按父会话算）的 `session.created.client` 必须是 `{ kind: "session", sessionId: <发起方> }`，否则以 `permission_denied` 结算。
2. **允许类回复只限 `bypass`**：拒绝类回复（`decision: "deny"`，可带 `stop` 和 `feedback`）先通过本节的代答边界，随后仍按第 4 节的 approve 动作矩阵判定（例如 read-only 仍拒绝）；允许类回复（本次允许、`remember: "session"`）只在发起方当前预设为 `bypass` 时可以。`decision: "allow"` 携带 stop 或 feedback 仍是允许类。
3. **不写持久授权**：允许回复的 `remember: "project"`、`"always"` 和会生成项目规则的 `"pattern"` 一律拒绝。

桌面端照常弹出确认和提问，用户和发起方谁先回复谁生效。另一方的界面随事件更新，之后重复回复按 `unknown_request` 返回。

### 6. 来源标记

- `SessionClient` 改为联合类型，新增一种：`{ kind: "session", sessionId: string }`。`session_start` 建的会话由 Runtime 填入，不取自工具入参。
- 现有按 `client.kind === "agent"`、`client.id` 判断的地方（桥的改名、代答归属校验）都要检查，确保 `session` 来源不会被误认成外部 agent。
- **界面**：
  - 会话列表里，标题旁加一个图标，和外部 agent 的图标不同，悬停显示发起会话的标题。不加文字标签。
  - 桌面端点这个图标跳到发起会话。

### 7. 界面（一期）

- **回报行**：带 `sessionReport` 的 `message.user` 在桌面端渲染成一行，样式参照组曲的汇报行：
  - 状态点；
  - 目标会话标题（加粗）；
  - 正文首行（淡色，截断）。
  - 点这一行跳到目标会话。
  - 不显示 `<session-report>` 原文，不加说明文字。
- **中途回报**：目标会话停在确认或提问上时，发起方只显示这一行回报，确认卡片不搬进发起方，用户点进目标会话去处理。
- **确认卡片**：`session` 主体的确认卡片沿用现有卡片，`detail` 按多行纯文本显示，消息全文可以折叠、能展开。
- **工具行**：沿用现有显示规则。工具标签表如果每个工具都有动词，就补上，用词参照现有标签。
- **TUI、手机**：一期先保证兼容显示（回报按普通用户消息显示）和手机端释放规则。单行回报行和来源图标放二期。

### 8. 与桥的关系

- 桥（ADR-0074）保留不变，继续给 Claude Code、Codex 这类外部工具用。
- 用户在「设置 › MCP」里加的 `nocturne-self` 由用户自己决定删不删，Nocturne 不自动改用户配置。

## 对既有文档的修订

- **ADR-0133**：第 1 节「子代理、合奏成员、组曲线程都只读自己的日志」不变。「本期不做」里的「跨会话回读……不提供给模型」改成：顶层会话可以用 `session_read` 读其他顶层会话，见本 ADR；`history_read`、`history_search` 仍然只读本会话。
- **ADR-0074**：第 81 行说的是不把 Nocturne 自身能力包装成**对外** MCP 工具，与内置工具不冲突，加一句交叉引用指向本 ADR。
- **permissions.md**：
  - 第 2 节主体表加 `session`；
  - 第 6 节预设表加一列；
  - 「只由用户确认」集合加 `elevated`；
  - 第 7 节写明 `session` 主体不提供项目级 Grant。
- **tools.md、tool-api.md**：八个工具的声明、输入与结果契约。
- **events.md**：
  - `session.dispatched`；
  - `message.user` 的 `dispatch`、`sessionReport`；
  - `SessionClient` 的新变体。
- **view.md**：`dispatches`，以及回报条目的派生。
- **sessions.md**：派发、回报与重启补报的生命周期，链接本 ADR。
- **desktop.md、手机相关文档**：关闭和释放规则加上 `dispatches`。
- **site-docs**：先用 `rg` 找介绍 MCP 自连或多会话的页面，写一句内置工具的用法。

## 验收

离线测试（FakeProvider）至少覆盖：

- **派发与回报**：
  - `session_start` 立即返回；目标那一轮结束后，发起方收到一条最终回报，空闲时开新一轮，忙时在安全点插入。
  - `session_send` 给忙的目标：排到下一轮，回报绑定在那一轮，不绑定当前这一轮。
  - 中途回报：目标停在权限确认上时，发起方收到一条 `permission` 回报；用户批准后这一轮结束，再收到一条最终回报。
  - 目标后续不是派发触发的轮次，不回报。
  - A、B 互相派发各一次：各收一次回报，不会自动来回。
- **保持打开**：
  - 用户没打开目标会话时，派发后目标照常跑完，回报后释放内部引用。
  - 发起方有未结派发时 `dispatches` 非空；桌面端 `closeIfIdle` 不关。
- **重启补报**：发起方关闭后重开，补报的回报是已暂停的待发输入，不自动开新一轮。分别覆盖：目标已结束、目标被中断、目标已删除。
- **回退与分叉**：发起方回退到派发之前，回报不再送达；分叉不继承未结的派发。
- **权限**：
  - 各预设的默认结果与第 4 节的表一致。
  - `elevated` 在 `smart` 下不送审查器。
  - 授权键是 `target` 原值。
  - `session_start` 的预设高于发起方时报错；缺省取两者中较低的。
- **代答**：
  - 非自己发起的会话被拒。
  - 非 `bypass` 发起方的允许类回复被拒，拒绝类回复照常通过。
  - `project` / `always` 一律被拒。
  - 用户先回复后，发起方再回复得到 `unknown_request`。
- **错误**：目标是子会话、是自己、被另一个进程锁住、工作区未信任时，各自报对应的错误。
- **注册**：顶层会话有这八个工具；`task` 子代理、合奏成员、组曲线程没有。
- **兼容**：旧版本 Runtime 读到含新字段的日志时，能正常恢复。

界面：桌面端用调试构建和 CDP 截图，覆盖以下情况：

- 最终回报行：深色、浅色各一张；
- 中途回报行；
- 来源图标及悬停；
- `session` 主体的确认卡片。

## 本期不做

- **TUI、手机的单行回报行和来源图标**：二期做。
- **把 `nocturne-self` 自动迁移到内置工具**：用户配置由用户自己改。
- **派发给子会话**：子会话只由各自的父会话、指挥管。
- **派发链的深度限制**：按「不设固定上限」，靠一次派发只回报一次和手动中断来控制。
