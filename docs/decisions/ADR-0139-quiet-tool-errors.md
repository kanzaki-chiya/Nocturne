# ADR-0139：隐藏模型可自行纠正的工具报错

> 状态：已接受 ｜ 相关：[view.md](../protocols/view.md)、[tool-api.md](../protocols/tool-api.md)、[permissions.md](../architecture/permissions.md)、[ADR-0137](ADR-0137-code-mode.md)

## 背景

对话里有很多红色报错行，例如 `note_write` 的「add[0] 超过单条上限（至多 500 字符）」、`edit` 的原文未命中、读了不存在的文件。这些都是模型调错了，下一步它自己就会改过来。用户看到它们，得不到任何需要处理的信息。

2026-12-02 统计了最近 150 个会话里 `tool.completed` 的 `status: "error"`：

| 错误码 | 次数 |
|---|---|
| `file_not_found` | 59 |
| `not_read` | 51 |
| `stale_file` | 50 |
| `timeout` | 47 |
| `invalid_input` | 44 |
| `no_match` | 38 |
| `unknown_tool` | 15 |
| `tool_error` | 14 |
| `tool_failed` | 8 |
| `http_error` | 8 |
| `not_unique`、`is_directory`、`invalid_argument`、`binary_file` | 各 1 |

另外，会话当前在主目录、却去改另一个工作树里的文件时，权限层的内置规则会直接拒绝（`SIBLING_WORKTREE_EDIT_DENY`）。界面上会出现一行「✕ 已拒绝修改」，模型随后切换工作树重试。这一行同样不需要用户处理。

## 决定

### 1. 哪些不显示

以下情况的工具调用，在桌面端、手机端、TUI、CLI 的对话里**整行不显示**：

- `status: "error"`，且 `error.code` 是下列之一：
  - `file_not_found`
  - `not_read`
  - `stale_file`
  - `invalid_input`
  - `no_match`
  - `unknown_tool`
  - `not_unique`
  - `is_directory`
  - `invalid_argument`
  - `binary_file`
- `status: "denied"`，且拒绝来自「文件在另一个工作树」这条内置规则（第 3 节的 `other_worktree`）。

以下照常显示：

- `timeout`、`tool_error`、`tool_failed`、`http_error`，以及上面列表之外的所有错误码。
- 用户在确认卡片上点的拒绝、用户配置的规则、Hook、审查器做出的拒绝，以及越出工作树（`WORKTREE_DENY`）的拒绝。

运行中的行照常显示；结算后命中上述条件的才隐藏。

### 2. 范围

- 只影响对话里的显示。事件继续写入会话日志，模型收到的内容与用量统计不变。
- Code Mode 的嵌套调用、子代理会话中的调用，按同一规则处理。
- CLI 是追加式输出。命中的结算和对应的工作树权限拒绝提示不输出，已经写出的启动行和实时输出保留。
- 隐藏的行不参与会话内查找的命中，也不计入任何「N 个工具调用」之类的汇总。
- 不显示被隐藏的条数，也不加任何「已隐藏」之类的提示或开关。

### 3. 协议

- 错误码列表与判断函数放在 `packages/core/src/protocol`，四个客户端都调用它，不各写一份列表。
- 「文件在另一个工作树」的拒绝改为带结构化标记，客户端不解析拒绝原因的文字：
  - `tool.completed` 的 `error.code` 由 `permission_denied` 改为 `other_worktree`，`status` 仍为 `"denied"`。
  - `permission.resolved` 新增可选字段 `code: "other_worktree"`。归约器保存工具的权限结算字段，省略该次结算的通知条目。CLI 据此省略权限结算行。
- 多主体调用如果还命中其他拒绝规则，沿用既有的主拒绝理由和 `permission_denied`，让其他拒绝照常显示。
- `modelContent` 和拒绝原因的文字不变。
- 新错误码写进 `tool-api.md` 的错误码表，新字段写进 `events.md`。旧版读端遇到新字段时忽略，不提升 `formatVersion`。

## 后果

- 对话里只剩用户需要关心的失败。
- 想追查模型的每次调错，要看会话日志或导出，界面上看不到。
- 将来新增的错误码默认显示；需要隐藏的，加进第 1 节的列表，并同步本 ADR。
