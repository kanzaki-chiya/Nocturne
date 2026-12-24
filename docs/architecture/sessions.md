# 会话（Session）

> 状态：已接受 v0.3 ｜ 前置阅读：[overview.md](overview.md) ｜ 相关契约：[events.md](../protocols/events.md) ｜ 决策：[ADR-0003](../decisions/ADR-0003-session-event-log.md)、[ADR-0009](../decisions/ADR-0009-session-lock.md)

顶层会话间派发、目标保持打开、完成回报与重启补报遵循 [ADR-0136](../decisions/ADR-0136-session-dispatch-tools.md)；派发记录与回报均进入事件日志，恢复时未送达回报以暂停待发输入补入。

## 1. Session 与 Agent 分离

- **Session** 是持久的数据实体：一条事件日志加上从中派生的状态。它不会"思考"。
- **Agent Loop** 是无状态的执行过程：每次 Turn 读取会话状态、写入事件。它不保存会话数据。

分离的收益：恢复会话只需加载日志；同一个 Agent 实现可以驱动任何会话；子会话（Subagent，Phase 6）只是另一条日志——它复用同一套日志、锁与恢复语义，仅在 `session.created` 里多记一个 `parent` 关联字段（[subagent.md](subagent.md) 第 5 节）。

### 外部 agent 会话

外部 agent 会话由 `meta.agent.recipe` 标识。新建或空的顶层会话、空的组曲协调者会话可以选择配方，[合奏成员和组曲线程](subagent.md#外部常驻会话)在创建时选择。配方一经设定即固定。每个会话在首次发送时启动一个原生 ACP 进程，用 `session/new` 建立会话并记录返回的 `externalSessionId`。关闭时清理进程树。重开、进程退出或切换进程级权限时，按配方用 `session/resume` 或 `session/load` 接回原会话。分叉会话的恢复见[会话分叉](#会话分叉)。中断先发 `session/cancel`，超过宽限期后清理进程树。

外部会话跳过 Nocturne 的上下文构建、压缩、修剪与循环提醒。Nocturne 使用自身工具执行器承载通过 `session/new` 注入的会话级 MCP 服务。细节见 [ADR-0138](../decisions/ADR-0138-external-agent-sessions.md)，投影见 [派生视图](../protocols/view.md#外部-agent-会话)。

外部会话使用用户选中的技能快照，不注册 `skill` 工具。[外部指挥与协调者](subagent.md#外部指挥与协调者)按消息类型安排角色说明的发送顺序。协调者首次发送映射执行方式或以 `/` 开头的文字时，先启动进程获取本会话命令清单。开始或结束合奏后，下一次发送前若已提供的工具名集合有变，先关闭进程并按原 ID 接回。模型清单变化不触发重启。

[浏览器来源](mcp.md#10-桌面浏览器运行时来源)晚于首次启动就绪时，同样在下一轮发送前按工具名集合决定是否重启并接回原会话。短暂断线不改变工具名集合。

合奏之外的执行方式取配方 `session.workModes` 和本会话最近一次命令列表的交集。发送时用一个空格连接命令与正文。Nocturne 不主动切换预设或设置目标。Antigravity 没有声明模式同步，预设显示可能与 agy 的实际模式不同。声明 `session.compactCommand` 的配方把手动压缩当作一条普通输入。agy 报告 `/boost` 后，`fugue` 映射到该命令，`/teamwork` 和 `/swarm` 不参与映射。其余映射见 [ADR-0138 修订](../decisions/ADR-0138-external-agent-sessions.md#3-执行方式)。

运行中插话、结构化提问与额度读取由配方声明。参见 [ADR-0138 第 10–12 节](../decisions/ADR-0138-external-agent-sessions.md#10-运行中插话)。

## 2. 事件日志

- 每个会话一个 JSONL 文件，每行一个**持久化事件**，以换行符结束。第一行永远是 `session.created`。
- 只追加，不修改已有记录。压缩上下文、切换模型、修复中断，都以新事件的形式追加。唯一的例外是打开时对损坏尾部的截断（第 4 节），它只移除从未成为有效记录的字节。
- 持久化事件的 `seq` 从 1 连续递增，由日志决定；临时事件不写日志、不占用 `seq`（见 [events.md](../protocols/events.md) 第 2 节）。

`SessionState` 由持久化事件按顺序折叠得到，不单独存储：

```text
SessionState = fold(durableEvents)
  ├── meta：id、cwd、workspaceRoot、创建时间
  ├── config：当前模型、权限预设、思考档位、shell（取最近一次 session.config_changed）
  ├── history：用户消息、assistant 消息、工具调用与结果、压缩记录、note 说明（按顺序；shell 切换与 MCP 可用性变化在事件位置留 note，见 context.md 第 3 节；MCP 最近记录的可用性只由有效 config_changed 重建，缺省全部可用，回退后按有效历史重新比较，见 ADR-0071）
  ├── usage：累计 token 用量
  ├── lastSeq
  └── openTurn / unsettledCalls：未结束的 Turn 与未结算的工具调用
```

存储位置：`<NOCTURNE_HOME>/sessions/<sessionId>.jsonl`，锁文件 `<sessionId>.lock` 与之同目录。`NOCTURNE_HOME` 默认为用户主目录下的 `.nocturne`（Windows 为 `%USERPROFILE%\.nocturne`）。会话数据不写入被操作的仓库。

MVP 不做快照；若将来出现加载瓶颈，再追加 `session.snapshot` 事件作为折叠起点。存储介质若需替换（例如 SQLite），只替换 `SessionStore` 实现，事件模型与本文的保证不变。

## 3. 生命周期

[助理段](assistant.md)是独立的顶层日志，列表摘要与会话元数据均带可选的 `assistant`，当前段由调度后台持有。

```text
            create                         submit
  (none) ─────────▶ open/idle ◀────────────────────────┐
                     │  ▲                              │
              submit │  │ turn.completed               │
                     ▼  │                              │
                   running ── interrupt ──▶（见 agent-loop.md 第 3.3 节）
                     │
                     │ 日志写入失败
                     ▼
                   failed ──close──▶ closed
  open/idle ──close──▶ closed ──resume──▶ open/idle（按第 4 节打开）
```

| 操作 | 行为 |
|---|---|
| `create` | 按目标工作区配置检查模型 → 按需准备分支和工作树 → 生成时间有序的会话 ID → 取得排他锁并生成 `runId` → 排他创建日志并写入 `session.created`（`seq = 1`）→ 装配成功后开放。创建失败不留下新会话 |
| `resume` | 按第 4 节打开 |
| `submit` | 仅在 `idle` 时接受，启动一个 Turn；运行中的追加消息走 `enqueueInput`（[ADR-0070](../decisions/ADR-0070-steer-and-queue-input.md)） |
| `interrupt` | 中止当前 Turn；Turn 以 `aborted` 结束，会话回到 `idle`，剩余待发输入转排队并暂停，[助理段](assistant.md)除外 |
| `close` | 先拒绝新操作；取消后台标题请求；若 Turn 已被接受（包括尚在提交准备阶段）或正在压缩，先发出中断并等待全部请求收束，再清理资源、释放锁。Turn 按中断语义写入 `turn.completed(reason="aborted")`（`failed` 状态下不再写入）。日志保留，可随时恢复。**待发输入不阻止关闭**：它是内存状态，关闭即丢弃，提醒由客户端负责（桌面在关窗口前确认） |

新建原生会话时，Runtime 用目标工作区的服务商清单解析模型，装配会话时复用同一份清单和解析结果。清单包含可信项目配置，助理段只使用用户配置。服务商未配置、服务商或模型已停用、协议不可识别时，`createSession` 在准备分支、工作树和日志之前返回 `invalid_model`。已配置的服务商仍可按原有规则解析清单外的模型。外部 agent 会话按配方校验。

新日志创建后若写入或装配失败，Runtime 在仍持有创建锁时清除本次新建的日志和附属文件，释放锁并返回原错误。已有会话不受影响。此时已建好的会话工作树和分支保留，已登记的工作树仍按原有规则管理。恢复失败保留原日志，见第 4 节。

RPC 宿主的远程客户端离开不算父会话关闭：引用归零后仍保留正在运行或交付结果的后台子代理、后台命令，以及交付引起的接续 Turn；全部收束后再检查引用数，仍为零才关闭，其间重连直接复用原实例，不设保留时长上限。本机连接断开和宿主退出仍立即发起中断与丢弃。精确宿主规则与 Core 空闲接口见 [rpc.md §6](../protocols/rpc.md#6-生命周期)。

新建原生根会话首条 `message.user` 落盘后，Runtime 在后台用 smol 角色（未配置时用当时的会话模型）请求标题，不阻塞 Turn；只取用户文字前 2000 字符，要求同语言、不超过 20 字、不带工具与思考档位。结果去引号、换行、首尾空白并截到 40 显示宽度，写入 `session.titled`。与 Turn 共用 Session 写入队列，seq、日志与发布顺序一致；失败只记诊断，不发 warning。旧会话恢复与子会话均不生成。用户可改名或清除用户覆盖；已有任何标题事件（包括清空）时不启动自动生成，后台结果入队落盘前也要复查，避免覆盖用户操作。外部 agent 会话的生成标题取最近一个非空 `session_info_update.title`。标题展示优先用户标题、生成标题、首句；回退不撤销标题，见 [ADR-0069](../decisions/ADR-0069-session-rename-title-sidecar.md)。

### 3.1 工作目录分支操作（ADR-0079 / ADR-0081 / ADR-0085）

Runtime 的 `workspaceBranches({ workspace })` 与 `switchBranch({ workspace, branch, create? })` 按 Git 工作树根目录归并活动；会话切换工作树后按当前执行目录（`config.worktree.current ?? meta.cwd`）判定忙状态，工作树里运行的会话不阻塞项目目录切分支。新建会话时可通过 `createSession({ ..., branch: { name, create? } })`（[ADR-0085](../decisions/ADR-0085-new-session-branch-picker.md)）指定目标分支而不切换项目目录本身：选项目目录当前分支时直接在项目目录开始；选已在某工作树检出的分支时直接映射到该工作树（含仓库子目录映射）；选其他本地分支或新建分支（基准依次取本地 `main`、`origin/HEAD` 指向的分支、`master`，取不到时拒绝新建）时在 `<仓库父目录>/<仓库名>-wt/<分支名（/ 换 -）>` 创建工作树（目标目录已存在且非该分支工作树时报错），并在 `session.created`（仍记录原项目目录 `cwd` / `workspaceRoot`）后立即写入 `session.config_changed { worktree, branch }`。恢复时若记录的当前工作树目录已不存在，自动退回创建时的项目目录并补写 `session.config_changed` 与持久 note。同一仓库子目录的会话也共用准入判定。所有已打开会话的 Turn（含准备、收尾）、压缩、回退，以及仍登记的共享目录后台子会话都会阻止切换，返回 `session_busy`。隔离工作树中的后台子会话只影响自己的副本。切换持有目录准入锁，异步 Git 校验与切换期间不能插入新的 Turn、压缩或回退；切换结束（成功或失败）后唤醒该目录下已打开会话的待发输入队列。它是直接用户操作，不经过工具权限层。

Turn 前分支基准与说明从 `session.config_changed.branch` 的有效历史重建，恢复、回退与分叉规则见 [context.md 3.1](context.md#31-分支变化说明adr-0079)；Git 调用在 platform 边界，失败时不修改会话比较基准。接口见 [rpc.md 3.12](../protocols/rpc.md#312-workspaceadr-0079)。

## 4. 打开会话（恢复）的顺序

顺序不能调换：**先取得锁，再读取和修改日志**。否则两个进程同时恢复时，可能各自追加修复事件后才发现对方存在。

顶层派发目标只有仍由派发管理器持有（管理器打开，或用户关闭后由管理器承接延迟关闭）时，才允许由不带 `validate` 的 `resumeSession` 接管现有健康句柄；接管后管理器不再自动关闭它。普通用户已持有的顶层会话再次恢复仍走排他取锁并返回 `session_locked`，同一 Runtime 也不例外。

1. **取得排他锁**：以"文件不存在才创建"的原子方式创建锁文件 `<sessionId>.lock`（`writeFile` 的排他创建），内容为 `{ pid, hostname, startedAt, token }` JSON，`token` 是每把锁的随机值，释放时只删 `token` 与自己相同的锁（force 或失效清理后可能已有新持有者，同进程同一毫秒取的两把锁只能靠它区分）。锁已存在时按失效判定处理（ADR-0009）：锁的 `startedAt` 早于本机最近一次开机（`Date.now() - os.uptime() * 1000`）→ 失效；主机名相同且该 pid 已不存在 → 失效；两者皆判为失效时删除后重试一次，重试仍撞上锁则拒绝；主机名不同、pid 存活或无法判定 → 拒绝打开，`SessionError(code = "session_locked")`；`resumeSession(id, { force: true })`（CLI `--force-unlock`）先删锁再走正常流程。网络文件系统上的会话目录不受支持；锁的已知限制（pid 复用、非强制性）见 ADR-0009。
2. **读取并校验**：逐行解析。
   - 检查 `session.created.formatVersion` 与全部事件类型；遇到高于自身支持的版本或不认识的持久化事件类型，拒绝恢复（`session_log_newer`），见 [events.md](../protocols/events.md) 第 8 节。
   - 检查 `seq` 从 1 连续递增。
   - 恢复时校验会话记录的模型仍能在当前 Provider 清单中解析；不能解析时按调用方意图分流：`resumeSession(id, { model })` 携带替代模型（CLI `--resume`/`--continue` 与 `--model` 组合）时，在修复事件之后、开放之前写入 `session.config_changed { model }`，使新模型成为会话事实的一部分；未携带替代模型则拒绝恢复（`invalid_model`）。**已停用的模型走同一条路**（[ADR-0054](../decisions/ADR-0054-provider-model-toggle.md) §3）：没有替代模型时以 `invalid_model` 拒绝，带替代模型时先写 `session.config_changed` 再打开；错误带结构化 `disabled` 与模型引用，客户端据此区分「已停用」（给「重新启用」入口）与「已删除」。Core 的错误信息只给中性说明（恢复时可指定替代模型），用法提示由各客户端补充：CLI 在 `--resume`/`--continue` 失败时于 stderr 提示加 `--model <id>` 指定替代模型（[cli.md](../apps/cli.md) 第 2 节），桌面端在打开失败的界面上提供模型选择，再带上 `model` 恢复（[desktop.md](../apps/desktop.md) 5.1 节）。恢复出来的会话不能带着一个无法工作的模型进入 `idle`。
3. **处理损坏尾部**：只有**最后一行**可以被视为损坏尾部（文件不以换行符结束，或最后一行无法解析为合法事件——即使它看起来是合法 JSON，没有结尾换行符也说明写入中断过）。处理方式是把这部分字节另存为同目录的 `<sessionId>.jsonl.tail-<时间戳>` 以便诊断，然后**物理截断**日志到最后一个完整记录之后。只在读取时忽略是不够的：下一次追加会接在坏字节后面，把一条好记录也变成坏记录。
4. **中间损坏**：任何非最后一行无法解析、`seq` 不连续或倒序，都视为日志损坏，拒绝打开（`session_log_corrupt`），不自动修复、不跳过。用户可以用只读方式查看可解析的部分（只读查看工具暂缓实现）。
5. **追加修复事件**：见第 6 节。
6. **开放**：生成新的 `runId`，下一个 `seq = lastSeq + 1`，会话进入 `idle`。本次打开发生的修复（截断的尾部、补齐的调用与 Turn）以只读字段 `session.recovery` 提供给客户端展示（第 6 节末）。

新建和恢复都在最后一个可能失败的步骤之后才向 Runtime 登记回调（配置广播、技能预算、分叉入口）。打开失败时，已启动的 MCP 连接按与 `close` 共用的撤销步骤关闭。新建失败按第 3 节回滚。恢复失败时释放会话锁，保留原日志、已写入的修复事件与替代模型的 `session.config_changed`，同一会话可立即再次打开。打开途中发生的配置广播在登记时补成待应用，下一个 Turn 边界生效。

会话新建与恢复不等待 MCP 初始启动，工具暂存并在主 Turn 首次请求前等待与切换，见 [mcp.md](mcp.md) 第 4 节。

`resumeSession` 接受可选的 `sessionMcp`（`ResumeSessionOptions.sessionMcp`，ADR-0127 第二阶段）：与 `CreateSessionOptions.sessionMcp` 同为进程内宿主注入（ADR-0120 §3），恢复出的会话按**本次**连接的宿主声明重新装配 MCP 服务器，旧连接注入的服务器不沿用；权限审批回调同样来自当前连接。跨进程 `session/load`（`nctrn acp`）经此参数把当前宿主的注入带入恢复会话，见 [cli.md](../apps/cli.md) ACP 装配段。

`resumeSession` 另接受可选的 `validate`（`ResumeSessionOptions.validate`，进程内使用，RPC 不暴露）：恢复资格校验回调，在取得会话锁、读取持久化状态**之后**，装配宿主 MCP、绑定工具或投递任何历史**之前**调用；校验抛错则关闭会话、释放锁，宿主工具从未绑定。校验与最终恢复在同一把锁内，回调读到的 `state()` 即恢复所用的同一份会话状态，无读改竞态。用于按宿主归属/工作区决定是否允许恢复——`nctrn acp` 的 `session/load` 经此在锁内拒绝外来会话、子会话与工作区不匹配的请求，避免误关闭或误装配借来的会话。这是宿主侧资格判定注入点，不把任何特定宿主的判断写进通用恢复流程。

携带 `validate` 的恢复从进入 Core 起**只走取锁、校验、包装这一条路径**：`resumeSession` 对活动合奏/组曲成员本有一条共享快路径（`ensembleMember`/`suiteThread`，命中即返回 Runtime 托管的借用 proxy），但携带 `validate` 时该快路径整体跳过——不查询、不打开、不借用共享成员。原因有二：proxy 快路径会绕过 `validate`，而是否为合格顶层会话正是 `validate` 的职责，不能由快路径截胡；且解析器内部的 `openOrGetMemberBySessionId` 本身可能懒打开尚未在用的成员会话，校验中的恢复不应触发这种副作用。由此，活动成员会话因被 Runtime 托管持锁，受校验恢复会在取锁时以 `session_locked` 拒绝——这是预期的安全结果：宁可不恢复，也不返回一个绕过资格校验的借用会话。未携带 `validate` 的调用方（桌面端等）保持共享快路径行为不变。

## 5. 写入与持久性

- 所有持久化事件经由会话的单一写入通道按顺序追加；一个事件的写入调用完成后，才分发给订阅者（先写后发），才执行依赖它的动作（`tool.started` 写入后才执行工具）。
- **持久性承诺**：MVP 保证**进程崩溃级**持久性——写入调用返回即数据已交给操作系统，Nocturne 进程崩溃不会丢失已发布的持久化事件。**不保证断电或操作系统崩溃级持久性**：此时可能丢失最后若干事件或留下损坏尾部，第 4 节的尾部处理保证会话仍能打开。Turn 结束时执行一次 fsync 以缩小这个窗口，但不作为承诺。
- **写入失败**（磁盘满、I/O 错误、权限变化）时会话立即进入 `failed` 状态：
  - 中止当前 Turn 的中断信号，停止读取模型流；
  - 不再发起模型请求，**不再开始任何工具执行**；正在执行的工具收到中断信号；
  - 不再尝试写入日志（避免在不确定状态下追加），通过临时事件 `runtime.error` 通知客户端；
  - 会话只接受 `close`。之后重新恢复时，第 6 节的修复逻辑会补齐未结束的 Turn 与未结算的调用。

## 6. 恢复修复

打开时（第 4 节第 5 步）检查整条日志，而不只是最后一个 Turn：

1. 对每个出现在 `message.assistant.toolCalls` 中但没有 `tool.completed` 的 `callId`，追加 `tool.completed`，`status = "interrupted"`。若该调用已有 `tool.started`，结果文本注明"该工具可能已部分执行，请先检查当前状态再继续"，因为文件写入或命令的副作用可能已经发生；若没有 `tool.started`，注明"工具未执行"。
2. 对每个有 `turn.started` 而无 `turn.completed` 的 Turn，追加 `turn.completed`，`reason = "error"`，`error.code = "process_exited"`，`recovered: true`。
   Code Mode 嵌套调用（[ADR-0137](../decisions/ADR-0137-code-mode.md)）不在 `toolCalls` 里，在 `tool.started` 时登记为未结算；补齐时带原 `parentCallId`，且先于所属 `execute` 结算。Turn 正常收尾时的补结算同样按此顺序。
3. 正常运行时不应出现"已结束的 Turn 中存在未结算调用"。若恢复时发现，同样按第 1 条修复，并记录诊断日志，因为它意味着 Agent Loop 存在缺陷。

修复本身也是事件，日志仍然是完整、可审计的历史。打开会话时实际执行的修复汇总为 `session.recovery`（只读字段）：

```ts
interface SessionRecovery {
  /** 被截断的损坏尾部另存到的文件名；未发生截断时缺省 */
  truncatedTail?: string;
  /** 补齐为 interrupted 的工具调用数 */
  interruptedCalls: number;
  /** 以 process_exited 收束的未完成 Turn 数 */
  recoveredTurns: number;
}
```

| 能恢复 | 不能恢复 |
|---|---|
| 所有完整的用户消息、assistant 消息 | 崩溃时正在流式输出、尚未持久化的文本 |
| 所有已完成的工具调用与结果 | 崩溃时正在运行的子进程的输出与状态 |
| 权限决定、压缩记录、模型切换 | 当时待确认的权限请求（对应调用记为 interrupted） |
| 累计用量 | 会话级临时授权（重启后需要重新确认） |

关于子进程：Nocturne 在正常关闭与中断时会终止它启动的进程树，但在进程被强制结束或崩溃时，子进程是否随之结束取决于平台与进程组设置，**不作保证**。恢复逻辑不假设它们已经停止；上面第 1 条的提示文本正是为此。工具进程的正常终止语义见 [tools.md](tools.md)，MCP 服务器被强杀后的已知限制见 [mcp.md](mcp.md) 第 4 节。

## 7. 设计问题的结论

| 问题 | 结论 |
|---|---|
| Session 是否由事件重建？ | 是。持久化事件是唯一事实来源，状态由折叠得到 |
| 是否需要快照？ | MVP 不需要；保留以追加事件方式引入的空间 |
| 是否绑定工作目录？ | 是。`session.created` 记录 `cwd` 与 `workspaceRoot`；在其他目录恢复时，CLI 交互模式提示并默认拒绝，用户显式确认后继续；非交互模式直接报错退出（工具始终以会话记录的目录为准） |
| 是否允许切换模型？ | 允许。切换写入 `session.config_changed`；Context Builder 负责丢弃与新 Provider 不兼容的内容，见 [context.md](context.md) 第 7 节 |
| 是否允许不同 Client 接管？ | 同一时刻只有一个进程持有会话锁并写日志。接管 = 前一个进程关闭后由新进程恢复。多个客户端同时观察同一会话，在引入 RPC 时由持锁进程广播事件实现 |
| 如何中断？ | 见 [agent-loop.md](agent-loop.md) 第 3.3 节 |

## 8. 会话列表

列表先读取每份日志的修改时间和前 64 KiB，从完整行解析 `session.created`、第一条 `message.user` 与头部里的生成标题。首行被截断，或原生会话头部没有首条用户消息时，回退读整份日志。列表可按工作目录过滤，文件级扫描最多 8 个并发，按 `createdAt` 稳定倒序，同一创建时间保留目录枚举顺序。列表不取锁，单份损坏日志不阻塞其他会话。

用户标题优先取 `<sessionId>.title.json`。外部生成标题取 `<sessionId>.external-title.json`（`{ title, seq }`），由会话写入队列在有效标题变更落盘后原子刷新。标题旁路均由日志重建，恢复时对照日志修复。外部日志既没有旁路标题、头部也没有生成标题时，列表从头部最后一条完整行之后流式补读；同一后台按文件状态缓存结果，包括没有标题的结果。日志追加时续扫后续完整行；替换、截短或同长度修改后重新扫描。列表补读只读，旧日志保留原样。旧外部日志头部已有标题时，列表直接采用头部结果；打开会话后由完整日志补齐旁路。详见 [ADR-0069](../decisions/ADR-0069-session-rename-title-sidecar.md)。

最后一条用户发言时间优先取 `<sessionId>.activity.json`（`{ at, seq }`）旁路缓存并作为 `SessionSummary.lastUserMs` 返回。`Session` 写入用户发出的 `message.user`（排除 `subagent`、`backgroundShell`、`ensemble` 与 `workMode.source === "runtime"`）后，先写临时文件再原子重命名。写失败只记 `session.activity_write_failed`，损坏时按缺省 `lastUserMs` 处理并记 `session.activity_sidecar_invalid`，清理失败记 `session.activity_delete_failed`。恢复时对照日志修复或清理该旁路，分叉会话只看分叉之后新写入的用户消息。分叉不复制活动旁路，归档不动旁路，日志删除失败或回滚建会话时一并清理。摘要的 `locked` 表示会话锁持有者看起来仍存活，RPC 客户端可结合 `openHere` 区分本后台与其他进程（见 [rpc.md](../protocols/rpc.md)）。

首条用户消息用第一个文本块的首个非空行作摘要，引用附加的文本块除外。合奏留言板投递（`message.user.ensemble`）取解包后的帖子正文，安静提醒不参与。会话列表、会话视图、项目页面库和用量统计共用这条摘要规则。

定时任务发起的会话在 `session.created.schedule`（`{ taskId, scheduledAt, trigger }`）里记下来源，摘要带 `schedule` 供侧栏分组。是否仍无人值守不另存：日志里的 `message.user` 少于 2 条就是非交互（调度器提交的是第 1 条），出现第 2 条之后转为交互且不再变回去。回退不删事件，关闭再打开结论不变。分叉清掉 `schedule`。见 [schedule.md](schedule.md) 第 4 节。

子会话（`session.created.parent` 存在者）默认**不出现在列表中**：`listSessions({ includeSubagents?: boolean })` 缺省为 false，`--sessions`、`/resume`、`-c/--continue` 都只面向顶层会话（`/resume` 与 `-c/--continue` 另按当前目录过滤，`--sessions` 列出全部）；子会话是子代理运行的痕迹而非可交互会话。摘要带 `parent` 字段供需要时区分；按 id 显式恢复一条子日志仍然可行（它只是打开一条普通日志，见 [subagent.md](subagent.md) 第 5 节）。

`Runtime.searchSessions(query, { signal?, onProgress?, includeArchived? })` 在常驻 worker 内检索顶层会话，先交付标题和对话正文命中，再追加工具输出命中或原位补齐仅标题命中的条目。`onProgress(results, progress?)` 交付有序增量，`progress.updates` 按 `sessionId` 替换，`progress.firstBatchComplete` 标记首批结束。缓存、回退和 worker 生命周期见 [ADR-0144](../decisions/ADR-0144-session-search-cache.md)。

当前任务清单由 [ADR-0028](../decisions/ADR-0028-session-task-list.md) 的 `todo_write` 结果派生：只有持久化成功的 `tool.completed` 同时满足 `name: "todo_write"`、`status: "ok"`、`output.items` 有效，才原子替换 `SessionState.todos`。`[]` 清空；拒绝、失败、中断、只有 `tool.started` 或日志写入失败均保留旧清单。清单非空且每项均为 `completed` 时，下一条持久化的 `message.user` 先将 `SessionState.todos` 置空，再处理该消息；尚有未完成项时保留清单，历史工具快照始终保留。恢复时从日志逐事件重放同一归档规则，不读取独立清单文件；旧日志初始清单为空。子会话有独立状态，不向父会话合并。客户端遵循同一规则，见 [view.md](../protocols/view.md)。

会话笔记 `SessionState.notes`（`{ n, text }[]`）由 [ADR-0095](../decisions/ADR-0095-session-notes-board-read.md) 的 `note_write` 结果派生：仅有效事件前缀中持久化且 `name: "note_write"`、`status: "ok"`、`output.notes` 合法（顺序编号 `1..N`、单条 ≤ 500 字符、合计 ≤ 8000 字符）的 `tool.completed` 替换当前笔记；其他状态、结构无效、日志写入失败或只有 `tool.started` 均保留旧笔记。与清单不同，笔记**不归档**（`message.user` 不清空它），在会话内持续有效直至模型显式删除。恢复、回退与分叉按有效事件前缀重建；子会话笔记独立，不继承父会话也不向父会话合并。客户端遵循同一规则，见 [view.md](../protocols/view.md)。

目标模式的状态 `SessionState.goal` 与计划模式的状态 `SessionState.plan` 由 `session.config_changed` 的 `goal`、`plan` 字段折叠（[ADR-0076](../decisions/ADR-0076-work-modes.md) §2）：与预设一样对全部事件推进（折叠本身不看回退），恢复与分叉原样继承；回退到设定目标或进入计划的那条消息时，由 Runtime 另写 `config_changed` 停止目标（`reason: "rewound"`）或放弃计划（ADR-0076 §2）；目标的轮数与时长从持久事件算出（自最近一次变为 active 起的核对说明条数、各 Turn 的 `turn.started` 到 `turn.completed` 墙钟时间），恢复后照常累计。恢复会话不会因目标为 active 自动开 Turn。

### Artifacts 列表标题

`session/page-library.ts` 仍按有效会话事件和 `.pages.json` 归并作品。`session/artifact-titles.ts` 只覆盖列表项的标题，按作品 ID 比较作品更新时间与最新会话作品事件时间，较新的生效。没有记录时使用会话标题字段 `tool.completed.artifact.title`。作品排序、来源、缩略图键和会话日志保持不变。

Core 接收 `artifact_changed` 和成功的会话作品事件，在 `<sessionsDir>/artifact-titles.db` 中仅保存 ID、标题与毫秒时间，删除作品即移除该记录。多后台用 SQLite 写事务按 ID 合并，旧更新不能覆盖新标题。进程内先更新待写集合，忙时异步重试，关闭时等写入结束。读取以 `data_version` 判断其他连接的提交，未变时复用内存映射。缓存损坏、不可读或写入失败不阻止列出作品。

连接器首次连上本机服务和重连时，在已有连接上异步分页调用 `Artifact.list`，仅完整响应才用于核对缺失的作品。同步期间收到的实时变更优先。打开列表不启动服务、不新建连接、不等待同步。离线时使用上次已知标题。

## 会话导入

桌面通过[本机 RPC](../protocols/rpc.md#31-runtime)读取 Claude Code 或 Codex 主对话的快照。`session/import/` 的读取器提供 `list` 与 `read`。同一 Runtime 内，同一来源的并发 `list` 共享正在进行的请求，成功或失败后均释放。找不到来源数据或程序时返回空列表。Claude Code 列表仅在 `projects` 根目录存在但读取失败时整体报错。单个项目目录或会话文件读取失败时跳过该项，其余会话照常返回。跳过的项不保留缓存，下次列出时重新读取。Codex 列表的其他读取错误交给调用方重试。

Claude Code 只遍历 `CLAUDE_CONFIG_DIR`（缺省 `~/.claude`）下 `projects` 的项目级 JSONL。每次列出时重新枚举并检查文件大小和修改时间，在内存中复用未变文件的摘要，移除已删除文件。新文件和变更文件从末尾分块回读完整行，找到最后一条主线消息的时间、工作目录和最后的自定义标题即可停止。没有自定义标题时继续查到文件开头，依次回退到生成标题、该分支首条用户消息首行。父链乱序且无法确定结果时回退到完整索引。真正导入时始终从文件重新建立父指针和行偏移索引，选取最后一条主线消息所在分支，按文件顺序读取。

Codex 通过 `codex app-server` 分页调用 `thread/list`，对选中的线程调用 `thread/read` 并设 `includeTurns: true`，逐轮拆分响应，读完关闭子进程。两者忽略推理和子代理，无法识别的记录、坏行和无正文的压缩标记计入 `skipped`。保留有正文的摘要，缺摘要时保留之前的消息。

Claude Code 回溯到 `system/compact_boundary` 时沿 `logicalParentUuid` 继续，保留历次压缩前的主线消息，`isCompactSummary` 在原位置生成 `context.compacted`。Codex 的 `localImage` 和 `imageView` 按线程工作目录解析相对路径，图片分别存为用户消息和工具结果的附件。缺失的图片计入 `skipped`，其余内容与工具行保留。

Runtime 按来源目录选择续聊模型，不继承权限、信任或来源服务商配置。首次发送仍按普通会话校验信任。转换器按[事件协议](../protocols/events.md#31-持久化事件)分段写临时日志，图片走本机会话附件存储。完成后原子改名为会话日志，失败清理临时数据。`SessionSummary.imported` 来自首行，按来源与来源 ID 去重，包含已归档会话。分叉不继承去重标识。删除原导入日志后可以重新导入。来源变化不自动同步。

搜索、归档和手机查看沿用普通会话流程。来源轮次无文件检查点，不计入每轮改动，不提供回退或只还原文件。后续新轮次照常编辑重发、分叉。继续对话时的投影见 [Context 第 7 节](context.md#7-切换模型或-provider)。

## 会话归档

[ADR-0080](../decisions/ADR-0080-session-archive.md)：归档是日志之外的旁路状态，不改 `formatVersion`，不写任何会话事件，也不修改 `<id>.jsonl`。每个会话至多一个 `<sessionsDir>/<id>.archive.json`，内容为 `{ "archivedAt": "<ISO 时间>" }`；先写临时文件再原子重命名，恢复即删除该文件。

`Runtime.archiveSession(id)` / `unarchiveSession(id)` 只接受根会话，子会话返回 `invalid_command`。归档时，未打开的会话先按 `renameClosed` 同一正则校验 id 再构造路径，取得排他锁后只读日志首行确认 `session.created.parent` 缺省（不调用 `loadEvents` 或 `repair`，不会截尾、追加修复事件或改变日志 mtime），锁被占用时映射为 `session_busy`；已打开的会话走 `OpenSessionHooks`，Turn、压缩、回退、关闭、后台子代理计数或待发输入任一存在时返回 `session_busy`，归档写入进行中同样占忙，与 `startTurns` 同步置位的 `controller` 互斥。恢复（`unarchiveSession`）对已打开和未打开的会话都只校验 id 与根会话并删除旁路文件，不判断忙状态，也不取会话锁；旁路文件本来不存在时视为成功。

[助理整理会话](../protocols/tool-api.md#整理会话)沿用 Runtime 归档接口，更新会话列表时保持正在查看的对话打开。

盯会话不打开空闲日志。已打开的目标按派发机制保持存活。换模型先复用模型和思考档位校验，再独占目标，等待压缩或中断当前轮，应用新设置后把续做派发放在队首，再解除独占。旧队列的顺序与暂停状态保持不变。

`listSessions` 与 `searchSessions` 新增 `includeArchived`，缺省 false；摘要仅在归档时带 `archivedAt`。归档旁路损坏按未归档处理并记 `session.archive_sidecar_invalid`，不阻塞列表。已归档的会话在开始新一轮（`startTurns` 首个输入准备之前，涵盖 `submit`、`enqueueInput` 空闲与压缩后路径、`pumpQueue` 含「继续发送」、`resumeGoal`、`approvePlan`）时先删除旁路，实际删除了文件才通知列表变化，同一 `startTurns` 接续的下一轮不重复处理；删除失败记 `session.unarchive_failed`，不挡本轮。写入失败记 `session.archive_write_failed`。打开、查看、压缩、回退都不改变归档状态；分叉不复制旁路，新会话默认未归档。`Runtime.onSessionsChanged(listener)` 在归档、恢复及新一轮自动恢复实际删除旁路后通知，供 RPC Hub 并入 `runtime.sessionsChanged` 的合并窗口。

## 会话关联的 PR

[ADR-0154](../decisions/ADR-0154-pull-request-status.md) 的记录保存在 `<sessionsDir>/<id>.pulls.json`。字段 `pulls` 和 `removed` 分别是已记录和已移除的 GitHub PR 链接数组，`autoArchive` 是会话级开关，默认关闭。标题、CI 和合并状态只缓存在内存中。先校验会话 id，同一实例按会话串行更新，跨进程通过独立的 `<id>.pulls.json.lock` 保护读改写，写临时文件后原子改名。空记录不建文件，损坏时记诊断并按空记录读取。丢弃新建会话时删除旁路文件，定时检查也清理已失去日志的记录。

只监听新发生的命令事件。会话或子代理执行 `gh pr create` 或 `gh pr new` 后，输出中独占一行的 PR 链接归最上层会话。查看当前分支不会写入，轮次结束后查询时才记下仍未合并的分支 PR。回退、编辑重发保留记录，分叉不复制，导入不补记。只读观察时也可以更新旁路文件。

打开自动归档会记下当前显示的所有 PR。负责定时任务的进程在启动时及每五分钟合并检查一次，概览查询也会检查。仅当本次查到名下所有 PR 都已合并或关闭，才调用[会话归档](#会话归档)的 `Runtime.archiveSession`，失败保留开关供下次重试。手动或自动归档成功、移除最后一个未合并的 PR 都会关闭开关。

## 9. 暂不设计

分叉、回退见 [ADR-0041](../decisions/ADR-0041-checkpoints-rewind-fork.md)。跨设备同步、会话分享、断电级持久性选项仍待单独设计。

安全审查的 `permission.reviewed` 是持久事件（[events.md](../protocols/events.md)）：折叠仅将其可选 `usage` 加入会话累计用量，不插入模型历史；审查来源与理由由客户端派生视图按 callId 重放，见 [view.md](../protocols/view.md)。`turn.completed.usage` 已包含审查用量，SessionState 不再按该汇总重复计费。

## 回退

外部会话从带链接的路径打开时，预览和还原会核对工作区根的真实路径。根以上的链接不影响还原，工作区内的链接文件或经链接目录访问的文件仍会跳过。

外部会话仅支持 `files`。按 [ADR-0138 修订第 5 节](../decisions/ADR-0138-external-agent-sessions.md#5-只还原文件与每轮改动)，预览和还原只收集改动发生时位于会话工作区、当前工作树或通过 ACP `additionalDirectories` 交给 agent 的目录内的原生工具 diff。按路径收集目标之后尚未撤销的改动，在内存中按完成顺序倒推。每一步都要求 `newText` 在当前内容中恰好出现一次，才替换回 `oldText`。省略 `oldText` 时，只有全文等于 `newText` 才删除。任一步不匹配，整个文件保持原样并记 `skipped`。还原结果写入 `session.rewound`。下一次发送前附上与[上下文回退说明](context.md#回退说明)相同的说明，日志中已有后续 `message.user` 时不再附加。

`RuntimeSession.rewindTargets()` 返回有效用户消息（最新优先）、文字、时间、文件状态、未追踪调用数及按类别拆分的 `untrackedByKind`。`rewind(targetSeq, mode)` 仅在空闲时执行；Turn（包括中断未收束）、压缩、回退进行中拒绝 `session_busy`，非法目标或模式拒绝 `invalid_command`。关闭等待回退落盘。回退追加 `session.rewound`，原日志完整保留。还原扫描原日志所有 `seq > targetSeq` 的 before，每路径取最早一条；每文件独立报告结果，绕过权限层但仅写记录路径，缺失或损坏的快照、当前路径变成链接或目录均报告失败。历史、清单、笔记、图片描述按有效事件重建；配置、标题和累计用量保留。详见 ADR-0041 第 2、4 节。

## 每轮文件改动

外部会话将[回退](#回退)使用的原生 diff 按轮、路径汇总，合并经 MCP 调用的 Nocturne 工具记录。范围外的 diff 不列出，包含这类 diff 的每次调用在 `untrackedByKind` 中计一次 `other`，同一调用的范围内文件仍列出。没有 diff 的改动类原生调用按 ACP `kind` 计入未追踪统计，`execute` 归入命令，`fetch` 归入网络请求。

每轮文件改动和回退目标中的未追踪调用数遵循[工具行的显示规则](../protocols/view.md#工具行的显示规则)。

`RuntimeSession.turnChanges(): Promise<TurnChanges[]>` 与 `turnChangeDiff(seq, path): Promise<TurnChangeDiff>` 是只读查询，空闲或忙时均可用、不产生事件。类型 `TurnChangeFile`、`TurnChanges`、`TurnChangeDiff`、`RewindFileResult` 从 protocol 与 Core 公开导出；RPC 同名转发。

轮以原始日志里最近的 `message.user` 为界，检查点和未追踪调用始终归原轮；只返回 effectiveEvents 中仍有效的用户消息轮，按 seq 升序，空轮省略。路径经 canonicalize 合并，每轮每路径取首次 before 和最后 after；同字节或两端均不存在省略，其余标 added / modified / deleted。未追踪 before 标 modified 并保留原因；无 after 为「没有改动后的记录」。before 缺失或快照校验失败为「检查点内容缺失」；打开时已有的 after 哈希缺字节按旧会话兼容显示「旧会话没有保存改动后的内容」，本次打开后保存失败为「检查点内容缺失」（旧日志不含保存版本，无法精确辨别恢复前的保存失败）。任一侧超过 1 MB 或含 NUL 时分别显示「文件较大，不计算差异」「二进制文件」，不提供计数。UTF-8 解码并去 BOM 后用 protocol 的 lineDiff 计算净增删数；编辑距离超过 1000 时标 approximate。before 不可用（untracked）、after 记录缺失、after 字节缺失或哈希不符时，退回本轮 `tool.completed` 结果自带的 diff（形状见 [tool-api.md](../protocols/tool-api.md)，不按工具名）：同一文件多次调用按事件顺序拼接，行数为各段 +/- 行之和，标 `approximate: true`；退回也没有 diff 时维持 unavailable。二进制与超过 1 MB 不退回。每个文件带 `restorable`：撤销时能否还原或删除，与 rewind 的 `action !== "untracked"` 同口径。

每个 RuntimeSession 按 `(seq, canonical path, before, after sha, 参与退回拼接的 tool.completed seq 列表)` 缓存计算结果和 diff；external 每次重新读磁盘哈希，与原始日志顺序中该路径最后一次 Nocturne 实际写入状态比较，后续工具改动不会误报外部修改。文件回退后，以回退写回的内容为基准（restored 取回退前日志对应 before 的 sha，deleted 取 null，skipped/failed 保持原值；仅对话回退不影响文件基准）；turnChanges 与 rewindTargets 共用计算。未追踪调用复用 rewind 的规则（mutates 为真、无 edit 主体、未声明 `fileEffects: "none"`），限本轮；`untrackedByKind` 按第一个非 edit 主体的 kind 拆分，顺序固定为 shell、mcp、subagent、network、read、other，只含计数大于 0 的类别。最后一条 `session.rewound(mode="files")` 满足 `targetSeq <= 本轮 seq < 回退事件 seq` 时带 reverted（回退事件 seq 与逐文件结果）。只回退对话去掉的轮不重新归属。

turnChangeDiff 仅允许有可用差异的返回轮与路径；非法轮、无该路径或 unavailable 均报 invalid_command。缺失内容只降级显示，不尝试从当前工作区重建历史差异。

## 会话分叉

外部会话只在空闲时复制整段历史。模型探测把 `sessionCapabilities.fork` 缓存到 `external-agent-models.json`。源进程按需接回会话，调用 `session/fork` 后立即关闭分支。复制日志时保留配方，在末尾写入新的 `externalSessionId`，不追加对话回退。分支首次发送时独立启动进程，`session/resume` 失败且对方声明了加载能力时改用 `session/load`，回放历史不落盘。分叉或写入失败不发布新会话。

`Runtime.forkSession(sessionId, { targetSeq? })` 返回新 id，随后客户端沿用 `/resume` 切换并关闭原会话。复制全部持久事件，仅替换第一行的 id、创建时间与 `forkedFrom: { sessionId, seq }`；其余事件（包括信封）与 seq 原样保留，图片描述、压缩边界和回退引用无需重写。指定有效用户消息时，在复制日志末尾追加只回退对话的事件（带 `fork: true`，客户端不显示回退通知）。附件、检查点复制到新 id，子会话日志不复制，工作区文件保持当前状态。新会话保留标题，列表带「分叉」标记。正在 Turn、压缩、回退或分叉的会话拒绝操作；日志完成落盘后才发布到会话列表。详见 ADR-0041 第 3 节。

页面数据随会话附件存放。分叉只复制分叉点仍有版本的页面数据，回退清除已失去全部版本的页面数据，归档保留数据。详见 [ADR-0111](../decisions/ADR-0111-page-storage-and-model.md)。

## 附件读取

[ADR-0072](../decisions/ADR-0072-file-attachments.md)：授权引用包含 `attachments` 图片与 `files` 文件；返回 MIME 是任意字符串，缺省为 `application/octet-stream`。

`RuntimeSession.readAttachment(file)` 返回校验后的原始字节、`mimeType` 与 `bytes`，供进程内和 RPC 客户端读取持久附件，不产生事件。授权范围是当前会话全部持久 `message.user` / `tool.completed` 的附件引用，包括回退后保留的原始记录；只接受单文件名，不接受任意路径或跨会话目录。每次读取实际文件并校验大小和 sha256，缺失与损坏明确报错；精确参数与错误码见 [rpc.md](../protocols/rpc.md)。

分叉沿用上文的附件目录复制约定，读取新会话自己的副本。子会话附件目录与编号独立，仅允许自身日志登记的附件；未定义父附件继承，因此不回溯父会话日志或目录。文件链接不得逃逸当前会话附件目录。

## 文件检查点

[ADR-0041](../decisions/ADR-0041-checkpoints-rewind-fork.md) 的原始字节存于 `<sessionsDir>/checkpoints/<rootSessionId>/<sha256>`，按内容去重，不自动清理。不存在的文件记 null，无法追踪的路径记原因。根会话每条用户消息到下一条用户消息之前是一轮，所有层级的子代理共用这一轮的首次 before；检查点事件写入根日志，payload.sessionId 标明子会话来源。历史折叠与视图忽略检查点，恢复读取日志仍须校验它们。

工具调用结束后的普通文件字节同样保存在该目录，与 before 共用 sha256 排他创建去重及 10 MB 上限；保存失败只发 `checkpoint_untracked` warning，after 事件仍记录已计算的哈希。旧会话可能只有 after 哈希，没有改动后的字节；不改变事件字段或 formatVersion。分叉仍复制整个检查点目录，还原仍只读取 before 字节。
