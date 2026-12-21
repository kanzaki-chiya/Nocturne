# ADR-0148：从其他 agent 导入会话

- **状态**：已接受
- **日期**：2026-12-21
- **名称**：「导入会话」

## 背景

用户在 Claude Code 和 Codex 里也有大量会话，希望把其中一段搬进 Nocturne，用 Nocturne 里的任意模型接着做，并且像普通会话一样能搜索、分叉、在手机上查看。

这和 [ADR-0138](ADR-0138-external-agent-sessions.md) 的外部 agent 会话不同。外部会话由对方的 agent 继续跑，Nocturne 只负责显示，而且只能续接在 Nocturne 里新建的那些。导入是把历史转成 Nocturne 自己的会话，之后由 Nocturne 的 Agent Loop 继续。

两个来源的本机数据（2026-12-21 核对，只看结构，没读内容）：

| 来源 | 位置 | 说明 |
|---|---|---|
| Claude Code | `~/.claude/projects/<项目>/<会话 id>.jsonl`，设了 `CLAUDE_CONFIG_DIR` 时在那里 | 每行一条记录，按 `parentUuid` 连成树。正文在 `message.content`，块类型有 `text`、`thinking`、`tool_use`、`tool_result`、`image`、`server_tool_use`。另有大量 `attachment`、`system`、标题、文件快照等记录。子代理在 `<会话 id>/subagents/` 下另存 |
| Codex | 桌面版和 CLI 的会话已从 `~/.codex/sessions/**/rollout-*.jsonl` 迁入本机 SQLite，大部分 JSONL 已不存在 | 官方的 `codex app-server`（0.166.0，标为实验性）提供 `thread/list` 和 `thread/read { includeTurns }`，按回合返回 `userMessage`、`agentMessage`、`reasoning`、`commandExecution`、`fileChange`、`mcpToolCall`、`webSearch`、`imageView`、`contextCompaction` 等条目 |

两边的格式都不是稳定的对外契约：Claude Code 的 JSONL 没有公开文档，Codex 的 app-server 标为实验性。

## 决定

### 1. 入口

设置区「数据与安全」组，在「已归档的会话」下面加「导入会话」。

- 页面顶部用分段按钮切换来源：「Claude Code」「Codex」。
- 列表的写法沿用「已归档的会话」：搜索框，按项目分组，组内按最后活动时间倒序，每行是标题、时间和按钮。
- 没导入过的行，按钮是「导入」；导入中禁用；已导入的行，按钮是「打开」，点了离开设置并打开那个会话。
- 导入失败时，在这一行显示 Core 返回的原因，按钮恢复成「导入」。
- 某个来源找不到数据或程序时，显示「没有可导入的会话」。
- 页面不加说明文字、徽标或 toast。

第一期只在桌面端提供入口。手机、TUI、CLI 能照常查看导入后的会话，但没有导入入口。

### 2. 读取方式

导入逻辑放在 Core 新增的 `session/import/`，每个来源一个读取器，实现同一个接口：列出会话（id、标题、工作目录、最后活动时间），以及把一个会话转成第 3 节的中间形式。客户端只调 RPC，不碰来源文件。

- **Claude Code**：直接读 JSONL，只读不写。目录取 `CLAUDE_CONFIG_DIR`，没设时取 `~/.claude`。从最后一条记录沿 `parentUuid` 回溯，得到当前生效的那条分支，这与 Claude Code 自己续接时看到的一致。跳过 `isSidechain`、`isMeta` 的记录，以及非 `user`、`assistant` 的记录。标题依次取会话里最后一条自定义标题、生成标题、第一条用户消息的首行。
- **Codex**：启动 `codex app-server`，用 `thread/list` 列出、`thread/read { includeTurns: true }` 读取，读完关闭进程。不直接读 Codex 的 SQLite，它的表结构随版本迁移。找不到 `codex` 命令时，Codex 这一栏为空。
- 两边都不读取任何凭据或配置文件，也不读 `~/.codex/config.toml`。

### 3. 转换规则

| 来源内容 | Nocturne 事件 |
|---|---|
| 用户输入的文字和图片 | `message.user` |
| 助手回复的文字 | `message.assistant`，`model` 记来源的模型名，界面不显示 |
| 工具调用和结果（Claude Code 的 `tool_use`/`tool_result`；Codex 的命令、改文件、MCP、搜索、看图） | `tool.started` + `tool.completed`，名称、参数、输出原样保留，payload 带 `imported: true` |
| 思考、推理 | 不导入。它带原服务商的签名，换了模型就不能用 |
| 来源里的上下文压缩 | `context.compacted`（`kind: "summary"`），摘要正文取来源的 |
| 无法识别的条目 | 跳过，导入结果里给出跳过的条数 |

- 每个来源回合是一个 Nocturne Turn：`turn.started` … `turn.completed`（`reason: "done"`）。事件时间用来源里的时间。
- `session.created` 的 `cwd` 和 `workspaceRoot` 取来源会话的工作目录，`model` 取导入时该目录的默认模型。新增字段 `imported: { source: "claude-code" | "codex", sourceId, importedAt }`。
- 标题写成 `session.titled`，`source: "user"`，之后不再自动生成标题。
- 导入在 Core 里流式写日志，大会话不整段读进内存。中途失败就删掉写了一半的会话，不留残片。

### 4. 继续对话时的上下文

导入的工具调用在 Nocturne 里没有对应的工具定义，有的服务商遇到历史里有未定义的工具调用会直接拒绝。所以 Context 构建时，带 `imported: true` 的工具调用和结果转成普通文字记录交给模型，不作为工具调用块发送。判断依据是这个 payload 字段，不按工具名分支（AGENTS.md 第 3 节）。

界面上它们仍显示为工具行，有输出的可以展开查看。它们不进「每轮文件改动」，不提供回退和只还原文件，因为导入时没有文件检查点。分叉和编辑重发对导入之后的新消息照常可用。

### 5. 去重与同步

- 一个来源会话只导入一次。按 `imported.source` + `sourceId` 判断，已导入的行显示「打开」。
- 删除导入出来的 Nocturne 会话后，可以再导入一次。
- 导入的是当时的快照。来源会话之后有新内容，不会同步过来。

### 6. 安全

- 导入不授予任何权限，不信任工作目录，不带入来源的授权和权限模式。第一次在未信任的目录里发消息，照常要求信任。
- 导入的内容和普通会话一样只存在本机，照常进入搜索索引和手机可见的会话列表。

### 7. 第一期不做

- 子代理、Codex 子线程：只导入主对话。
- 其他来源（opencode、Pi、Oh My Pi、agy）：以后按第 2 节的同一接口加。
- 同步来源的新内容、批量导入、导出为其他 agent 的格式。

## 后果

- 两个来源的格式随时可能变。读取器按字段做容错，未知内容跳过并计数，不让整个导入失败。测试用自己造的夹具覆盖已知的记录类型，夹具里不放真实会话内容。
- Codex 一栏依赖本机装有 `codex`，并依赖 app-server 的实验性接口。接口变动时 Codex 一栏会显示为空，不影响 Claude Code。
- 新增 RPC 方法（列出、导入）、`session.created.imported` 字段、工具事件的 `imported` 标记，要同步 `protocols/events.md`、`protocols/rpc.md`、`architecture/sessions.md`、`architecture/context.md`、`apps/desktop.md` 和 `site-docs/`。

## 备选方案

- **交回原 agent 续接**（经 ACP `session/load`）：继续跑的是对方的 agent，不能换成 Nocturne 的模型；Claude Code 和 Codex 也还不是 Nocturne 的外部会话类型。不采用。
- **直接读 Codex 的 SQLite**：不依赖 `codex` 命令，但表结构已迁移过 64 次，跟不上。不采用。
- **工具调用原样作为工具调用块发给模型**：最省事，但会被部分服务商拒绝，换模型后不可靠。不采用。

## 确认记录

2026-12-21 用户确认：

- 做法：转成 Nocturne 自己的会话，不交回原 agent。
- 入口：设置区「数据与安全」里的「导入会话」，按效果图（`nocturne-mockups/session-import`）实现。
- 第一批只做 Claude Code 和 Codex，只导入主对话。
- 导入的回复不显示来源模型名，界面与普通会话一致；来源模型只记在 `message.assistant.model`。
- 第一期只读 `CLAUDE_CONFIG_DIR` 或 `~/.claude`，不列出其他 Claude Code 配置目录。

## 修订（2026-12-21）

实现时核对 `codex app-server` 0.166.0 的接口，发现两处与第 3 节不符：

- `contextCompaction` 只有 `id` 和 `type`，没有摘要正文。没有正文的压缩标记跳过并计入跳过数，此前的对话原文照常导入，继续对话时由 Nocturne 自己的压缩处理。来源提供摘要正文时仍按第 3 节转换。
- `agentMessage` 和 `Turn` 都没有模型字段，只有线程级的 `model`，而且可以为空。Codex 导入的回复记线程级模型，线程模型为空时记 `unknown`；`provider` 一律记来源名（`claude-code` 或 `codex`），不与任何 Nocturne 服务商重名。界面不显示模型名，所以这只是近似记录，不保证每条回复的真实模型。
