# 模块边界与依赖方向

> 状态：已接受 v0.2 ｜ 前置阅读：[overview.md](overview.md) ｜ 目录落点：[repository-layout.md](../development/repository-layout.md)

本文是模块职责与依赖方向的唯一主文档。每个模块的内部设计在各自文档中展开，这里只写边界。

## 1. 依赖方向

箭头表示"可以 import"。任何未画出的依赖都视为禁止；禁止循环依赖。

```text
                        apps/cli ──────────────┐
                        apps/tui ──────────────┤
                           │ 只用公开 API        │ 只用类型
                           ▼                    ▼
                    core/index（公开 API） ──▶ protocol
                           │
                           ▼
                         agent
          ┌────────┬───────┼─────────┬──────────┬────────┐
          ▼        ▼       ▼         ▼          ▼        ▼
       session  context  provider   tools     config   skills
          │        │       │         │  ╲        │        │
          │        │       │         ▼   ╲       │        │
          │        │       │     permission ╲    │        │
          ▼        ▼       ▼         ▼       ▼   ▼        ▼
       platform   (types)  protocol protocol platform  protocol、platform
```

规则汇总：

- `protocol` 不依赖任何模块，只包含类型和少量纯函数。
- `agent` 是 Core 内唯一的编排者，位于依赖图顶端；除 `core/index` 外，任何模块都不能 import `agent`。
- `tools` 可以调用 `permission`，但 `permission` 不知道任何具体工具。`permission` 可调用 `provider` 的公开接口实现安全审查；不按工具名、Provider 或模型写分支。
- `provider` 不依赖 `tools`、`session`、`agent`；它只看到中性的消息与工具规格数据。
- `context` 只依赖 `protocol` 与 `provider` 的**类型**，不调用 Provider，也不执行工具。
- 真实 I/O（文件系统、子进程、环境变量、网络之外的系统访问）集中在 `platform` 与 Provider 适配器中，业务逻辑不直接调用 `node:fs`、`node:child_process`。
- `hooks`（实现模块）依赖 protocol、platform、tools（`HookRunner` 接口类型）、plugins（`PluginHookSpec` 类型）与 diagnostics；`HookRunner` 接口定义在 `permission`（`tools` 保留类型重导出），实例由 `core/index` 按会话配置装配注入——`tools` 与 `agent` 只见接口，不 import 实现（见 [hooks.md](hooks.md)）。
- `plugins`（只读插件发现与启用信任存储）依赖 protocol、platform、skills（`parseSkill`）与 config（原子写文件原语）；不依赖 agent、tools、hooks、session。由 `core/index` 装配查询、启停与会话 Hook / 技能注入。
- `memory`（长期记忆三层存储、范围解析与索引快照，[ADR-0098](../decisions/ADR-0098-memory.md)）依赖 protocol 与 platform；不依赖 agent、tools、session、context、config、provider。只由 `core/index` 引用，装配进上下文快照、记忆工具与 Runtime 管理接口（由 dependency-cruiser `memory-deps` 与 `only-index-imports-memory` 固化）。
- `diagnostics`（调试通道）只依赖 protocol、platform；被 agent / context / tools / hooks / index 经注入使用，并经 `McpConnector` 传给 `packages/mcp`（见 [observability.md](observability.md)）。
- `skills`（技能发现与目录构建）只依赖 protocol、platform；由 `core/index` 与 `tools` 使用，不经公开 API 导出（见 [skills.md](skills.md)）。
- `schedule`（定时任务的计划、存储与调度循环）依赖 protocol、platform，以及 session 的锁和 config 的原子写；不依赖 agent、tools。由 `core/index` 装配，`tools` 只经注入的接口读写（见 [schedule.md](schedule.md)）。
- `resident`（常驻子会话共享层）只依赖 protocol、platform 与 tools（`ToolDefinition` 类型）；不得依赖 `ensemble`、`agent`、`session`。由 `core/index` 装配并注入给 `ensemble` 与 `suites`。
- `suites`（组曲，[ADR-0097](../decisions/ADR-0097-suites.md)）只依赖 `resident`、`protocol`、`platform`、`config`（原子写）、`tools`（类型）与 `provider`（`clampReasoningEffort`、`ResolvedModel` 类型）；不得依赖 `ensemble`、`agent`、`session`；只由 `core/index` 引用（由 dependency-cruiser `suites-deps` 与 `only-index-imports-suites` 固化）。
- `packages/mcp`（`@nocturne/mcp`）只允许依赖 `@nocturne/core` 的 `index` / `protocol/index` 两个入口与 `@modelcontextprotocol/sdk`——与 `apps/*` 同一检查规则；**Core 不依赖 `mcp`**（见 [mcp.md](mcp.md)、[ADR-0011](../decisions/ADR-0011-mcp-client.md)）。
- `packages/mcp-server`（`@nocturne/mcp-server`，[ADR-0074](../decisions/ADR-0074-mcp-server-for-outside-agents.md)）是对外 MCP 服务器桥：对外经 `@modelcontextprotocol/sdk` 提供 stdio MCP 服务，对内经 `@nocturne/rpc/client` 与 `@nocturne/remote` 连接桌面后台的本机管道，并使用 `@nocturne/core/protocol` 折叠会话视图。**不依赖 `@nocturne/core` 运行时或 `@nocturne/rpc/server`**，不读写会话日志与凭据；仅由 `apps/cli`（`nctrn mcp` 子命令入口）调用，由 depcheck `mcp-server-*` 与 `only-cli-imports-mcp-server` 规则强制。
- `packages/acp`（`@nocturne/acp`）只依赖 Core 公开入口与 `@agentclientprotocol/sdk`；主入口经 `RuntimeOptions.externalAgents` 注入客户端连接器（[subagent.md](subagent.md#17-外部-agentacp)），子入口 `@nocturne/acp/agent` 为 `nctrn acp` 提供 ACP Agent 服务端（[ADR-0120](../decisions/ADR-0120-acp-agent-stdio.md)）。Core 不依赖 ACP 实现，权限判定留在 Core 权限层。
- `packages/remote`（`@nocturne/remote`）负责同构配对、签名握手、加密通道与中继客户端，只用标准 Web API，不依赖 Node、第三方或任何项目内包；见 [remote-channel.md](../protocols/remote-channel.md) 与 [relay.md](../protocols/relay.md)。`packages/rpc` 服务端（远程主机与本机 agent 管道）及 `packages/mcp-server`、`apps/relay` 运行时依赖它。Core 不依赖它。
- `apps/browser-extension`（[ADR-0155](../decisions/ADR-0155-user-browser-extension.md)）是独立 MV3 扩展，只用自己的 `src/` 和浏览器 API，不依赖任何 packages、其他 apps 或 Node 内置模块（depcheck `browser-extension-*` 强制）；只通过原生消息/profile 与浏览器和本机程序交互。
- `apps/browser-host` 是独立 Rust crate（不属 workspace 包、不依赖 Node），只做管道客户端、长度帧转发和启动 Nocturne；桌面外壳的 `src/user_browser` 负责登记/开关/版本目录、扩展连接、网站核对、输入协作和第二个 `AgentBrowserState`。`packages/mcp` 的 `user-browser.ts` 只依赖 Core 公开入口（同其他 MCP 来源）和 Node `net` 读控制管道；不把浏览器逻辑放进 Core。
- `apps/relay` 只依赖 remote、ws 与 Node 内置模块，不依赖 Core、RPC 或其他 workspace；Core/RPC 仅为端到端开发测试依赖，depcheck relay-only-remote 强制 src 边界。
- 客户端（`apps/*`）只能使用 `@nocturne/core` 的公开入口与 `protocol` 类型，不得深度导入内部路径。CLI 对 TUI 可惰性 `import()` 主入口，或静态引用 `@nocturne/tui/slash-catalog`、`@nocturne/tui/text-format`、`@nocturne/tui/provider-setup-flow`、`@nocturne/tui/provider-prompts` 与 `@nocturne/tui/provider-login`；命令表不得 import 任何模块，纯文本入口仅复用格式函数、protocol 类型与 `string-width`，三个共享向导入口及其间接依赖也不得加载 Ink/React，保证逐行模式不加载 Ink/React。其余 apps→apps 依赖禁止（[tui.md](../apps/tui.md) 第 9 节）。
- 桌面端（`apps/desktop/src`）边界更窄：只能引 `@nocturne/rpc/client`、`@nocturne/core/protocol` 与同构 `@nocturne/remote`，不引 core 运行时、其他 workspace 包与 Node 内置模块（[ADR-0046](../decisions/ADR-0046-desktop-tauri.md) 第 7 节，depcheck `desktop-*` 规则强制）。手机入口 `src/web` 及其可达依赖不得加载 Tauri API、`tauri-host`、`updater` 或桌面行传输，由 `phone-web-no-tauri` 强制；模块职责见 [桌面应用第 8 节](../apps/desktop.md#8-手机网页)。
- 安卓 App（`apps/android/src`，[ADR-0059](../decisions/ADR-0059-android-app.md)）复用手机网页入口 `apps/desktop/src/web` 及其可达模块，边界与桌面端相同（只引 `@nocturne/rpc/client`、`@nocturne/core/protocol`、`@nocturne/remote`，不引 Node 内置模块），并且不得引入网页专属的 `browser-push`（service worker 与 Web Push）、桌面外壳（`tauri-host`、`updater`、`transport`）与桌面专属 Tauri 插件，由 `android-*` 规则强制。反方向由 `desktop-no-other-workspace` 保证：桌面端与网页入口不依赖 `apps/android`。

依赖规则已由 dependency-cruiser 固化，见 [workflow.md](../development/workflow.md)。

## 2. 为什么没有独立的 `events` 模块

事件有两部分：**契约**（事件类型与字段）属于 `protocol`；**发布**（分配序号、持久化、分发给订阅者）是会话的职责，因为序号和日志都是按会话划分的。单独设一个 events 模块只会多出一层转发，所以不设。事件契约见 [events.md](../protocols/events.md)。

## 3. Core 模块

### usage

只读跨会话统计模块，由 core/index 装配；依赖 protocol、platform 与 skill 工具名常量，不编排请求、不判权限。结果与费用纯函数在 protocol，口径、缓存与缺口见 [usage.md](usage.md)。

### protocol

- **负责**：事件信封与事件类型；客户端命令类型（submit、interrupt、respondPermission 等）；跨模块公共数据（消息内容块、用量、工具调用引用）；面向客户端的派生视图 reducer（`SessionView`，Phase 4，见 [view.md](../protocols/view.md)）。
- **不负责**：任何行为、I/O、可变状态（reducer 是纯函数，状态由调用方持有）。
- **公开接口**：`RuntimeEvent`、`ClientCommand`、`ContentBlock`、`Usage` 等类型；`createSessionView` / `reduceSessionView` / `replaySessionView`；`firstUserText`（用户消息第一个文本块的第一个非空行）、`parseCompactionThreshold` 与 `estimateTokens`（共享的 token 估算）；`BUILTIN_SLASH_COMMANDS`、`parseSkillSlash` 与 `skillListLines`（技能命令名单与斜杠解析，skills.md 第 6 节）。
- **依赖**：无。**不能依赖**：一切。
- 行级差异纯函数：`lineDiff(oldText, newText)` 返回多块 unified diff 与增删行数（每块三行上下文）；编辑距离超过 1000 时退回首尾裁剪单块并标记 `approximate`。`diffLines` 保留工具现有的单块输出。

### pull-requests

识别命令输出中的 PR，维护[会话关联的 PR](sessions.md#会话关联的-pr)，通过本机 `gh` 查询并定时检查自动归档条件。依赖 protocol、session、platform。Runtime 注入会话访问、归档和调度器状态。

### session

`session/import/` 包含[会话导入](sessions.md#会话导入)的来源读取器和日志转换。Runtime 注入默认模型解析与图片保存，依赖方向不变。

- **负责**：会话的创建、加载、列表；事件发布（为持久化事件分配 `seq`、先写日志再分发；为临时事件分配运行内序号）；把持久化事件折叠成 `SessionState`；日志校验、尾部截断与恢复修复；会话锁；写入失败时进入 `failed` 状态。
- **不负责**：决定下一步做什么（agent）；构建模型请求（context）；渲染。
- **公开接口**：`SessionStore`（create / load / list）、`Session`（`emit`、`state`、`subscribe`、`close`）。
- **依赖**：protocol、platform。**不能依赖**：agent、context、provider、tools。
- 详见 [sessions.md](sessions.md)。

### agent

- **负责**：Turn 与 Step 的循环；调用 Context Builder、Provider、Tool Executor；把结果作为事件写入会话；中断传播、重试、步数上限；`SubagentLauncher` 的实现（`agent/subagent.ts`，Phase 6）——唯一能 import `runTurn` 的地方，接口定义在 `tools`，由 `core/index` 装配进 `task` 工具。
- **不负责**：Provider 协议细节；工具具体行为；权限规则；持久化格式；任何 UI 概念。
- **公开接口**：`AgentRuntime.runTurn(session, input, signal)`、`createSubagentLauncher`，只被 `core/index` 使用。
- **依赖**：session、context、provider、tools、permission（仅用于组装 `PermissionGate` 并转交客户端回复）、config、protocol。**不能依赖**：apps、platform（通过 tools 与 session 间接使用）。
- 详见 [agent-loop.md](agent-loop.md)。

### context

- **负责**：系统提示与项目指令（`AGENTS.md` 等）的收集；从 `SessionState` 选取有效历史；token 估算与预算；压缩（截断旧工具输出、摘要）；输出中性的 `ModelRequest`。
- **不负责**：发送请求；决定会话历史如何存储。
- **公开接口**：`ContextBuilder.build(input): BuiltContext`、`ContextBuilder.estimate(...)`。
- **依赖**：protocol、provider（仅类型）。**不能依赖**：agent、tools（工具规格作为数据传入）、session 的持久化实现。
- 详见 [context.md](context.md)。

### provider

- **负责**：`Provider` 接口；`ModelInfo` 与能力声明；各模型服务适配器，把中性请求转换为服务协议、把流式响应归一化为 `ModelStreamEvent`、把错误归一化为 `ProviderError`。
- **不负责**：重试策略（由 agent 决定）；工具执行；上下文裁剪。
- **公开接口**：见 [provider-api.md](../protocols/provider-api.md)。`provider/index` 也导出 Gemini Decisions 与 Jev 共用的 `requestDecisions`，供安全审查与目标核对传入共享文本和题表，返回各题答案、用量或结构化失败原因。详见 [ADR-0119](../decisions/ADR-0119-goal-check.md)。
- **依赖**：protocol。**不能依赖**：agent、session、tools、context。
- 详见 [providers.md](providers.md)。

### tools

- **负责**：工具注册表；执行管线（输入校验 → 资源解析（经 platform）→ 权限 → 执行 → 结果归一化 → 生命周期事件）；中断与超时；结果大小预算；内置工具实现；图片附件存储（`AttachmentStore`，ADR-0023——字节落盘在 tools，Agent Loop 经注入接口读回，依赖方向不变）。
- **不负责**：权限规则本身；决定何时调用工具；渲染工具结果。
- **公开接口**：`ToolRegistry`、`ToolExecutor`、`ToolDefinition`（见 [tool-api.md](../protocols/tool-api.md)）；重导出权限层的 `HookRunner`（hooks 实现的注入点），另定义 `McpConnector` / `McpSession`（`packages/mcp`）、`SubagentLauncher`（`agent`）与 `ExternalAgentConnector`（`packages/acp`）注入类型，见 [subagent.md](subagent.md)。
- **依赖**：protocol、permission、platform、diagnostics（仅接口注入，未启用时为空实现）。**不能依赖**：agent、session、provider、context、hooks（实现）。
- 详见 [tools.md](tools.md)。

### permission

规则求值与异步闸门都在本模块；闸门负责审查、缓存、超时、一次性选项与确认，模型后端通过 Provider 公开接口调用。

- **负责**：规则分层与求值（allow / ask / deny）；生成决定的理由；管理待确认请求与会话级授权。
- **不负责**：展示确认对话框（客户端）；判断某个工具碰到了什么（工具通过 `permissionSubjects` 声明）；文件系统 I/O（真实路径等由 Tool Executor 经 platform 解析后传入，见 [permissions.md](permissions.md) 第 4 节）。
- **公开接口**：`PermissionPolicy.evaluate(subjects)`、`PermissionGate.check(request, signal)`、`SecurityReviewer.review(input, signal)`。
- **依赖**：protocol、provider。**不能依赖**：tools、agent、任何 UI。
- 详见 [permissions.md](permissions.md)。

### config

- **负责**：按层级加载配置（模型字段加入内置目录 < models.dev < 上游 < 用户编辑 < 手写配置）；校验并标注来源；项目配置的信任判定；按工作区读写项目 Grant 文件；读取 Provider 凭据所需的环境变量；在 config 层读取内置 models.dev 快照、原子缓存和显式刷新。config 只产生模型字段声明，Provider 层负责解释能力与档位；依赖方向仍为 config → platform/protocol，Provider 装配消费 config 结果。
- **不负责**：解释配置含义（各模块自己消费自己的配置段）；权限求值（permission 只接收已合并、已标注来源与信任状态的规则与 Grant 集合）。
- **公开接口**：`loadConfig(platform, { cliArgs })` → `RuntimeConfig`（`base` + `forWorkspace(workspaceRoot)`，见 [config.md](config.md) 第 6 节）。v0.2 增补向导写入与凭据读取（`saveSetupProvider`、`setCredential`、`removeSetupProvider`、`describeProviders`、`credentials`），以及 `runtime.updateProviders`，见 [provider-setup.md](provider-setup.md) 第 6 节。ADR-0022 增补 `shellSetting()` / `setShellSetting(kind, path?)`——`settings.json` 的读取与原子写。
- **依赖**：protocol、platform。
- 详见 [config.md](config.md)。

### skills

- **负责**：技能的运行时逻辑——目录扫描与 `SKILL.md` 解析（`discoverSkills`）、模型目录构建与预算（`skillCatalog`）、正文参数与变量渲染（`renderSkill`）。
- **不负责**：技能类型与客户端可见的纯函数（在 `protocol`）；`skill` 工具的执行管线（`tools`）；发现触发时机、启停与目录更新的编排（`core/index`）。
- **公开接口**：`discoverSkills`、`skillCatalog`、`renderSkill`、`DiscoveredSkill`——Core 内部模块，不经 `core/index` 重导出；客户端只见 `protocol` 的类型、`parseSkillSlash`、`skillListLines` 与 `BUILTIN_SLASH_COMMANDS`。
- **依赖**：protocol、platform。**不能依赖**：config、tools、agent、session、provider、context。
- 详见 [skills.md](skills.md)。

### assistant

负责[助理](assistant.md)配置、当前段生命周期、空闲自动整理记忆（`assistant/memory-consolidate.ts`）与内置提示词。依赖 protocol、platform、config（文件写入与凭据键名规则）与 provider（错误分类与中性请求类型），不直接依赖 memory 或 agent；Runtime 注入会话、记忆读写、只读旧段与调度能力。

### schedule

- **负责**：定时任务的计划校验、`schedules.json` 与运行历史、调度循环和补跑。开会话由 `core/index` 注入，本模块不碰 Agent。
- **不负责**：权限判定、工具声明、界面。
- **依赖**：protocol、platform、session（只为会话锁）、config（只为原子写）。**不能依赖**：agent、tools。
- 详见 [schedule.md](schedule.md)。

### diagnostics

- **负责**：接收各模块的诊断记录（模型请求、上下文构成、token、工具耗时、权限决定、Hook/MCP 调用），脱敏后写 JSONL 文件或 stderr；未启用时为零开销空实现。
- **不负责**：会话事件（那是 session/protocol 的职责）；日志轮转与上传。
- **依赖**：protocol、platform。**不能依赖**：agent、session、tools、hooks。
- 详见 [observability.md](observability.md)。

### hooks

- **负责**：`HookRunner` 的实现——按配置在固定事件点 spawn 外部命令、stdin 传 JSON、解析 stdout JSON / 退出码、超时与输出上限控制（含插件 Hook 翻译执行）。
- **不负责**：决定 Hook 输出如何生效（`PreToolUse`/`PostToolUse` 的效果合并在 tools 管线，`PermissionRequest` 在 gate，生命周期点在 index/agent）；信任判定（config 层按 `trust.json` 决定项目 Hook 是否进入配置；plugins 层按整目录指纹决定插件 Hook 是否启用）。
- **依赖**：protocol、platform、tools（类型）、plugins（`PluginHookSpec` 类型）、diagnostics。**不能依赖**：agent、session。
- 详见 [hooks.md](hooks.md)。

### plugins（`src/plugins/`）

- **负责**：只读发现内置、本地安装及本机已安装的 Codex / Claude Code 插件（版本选择、清单查找、路径 containment、hooks/skills/MCP/UI surface 解析）、本地插件安装前纯只读校验（`check.ts` 的 `checkLocalPluginDirectory`，与 `installLocalPluginFiles` 共用同一份规则）、本地目录安装/卸载（`install.ts`）、整目录 SHA-256 指纹计算（`nocturne-plugin-bundle-v1`），以及 `<NOCTURNE_HOME>/plugins.json` 的启用与信任状态读写（经 config 写入队列原子写）。
- **不负责**：修改 `~/.codex` 或 `~/.claude`；Hook 进程执行（由 `hooks` 消费 `PluginHookSpec`）；技能目录构建（由 `core/index` 将已启用且未变化插件的技能目录传入 `skills`）；界面展示（由客户端经 RPC 调用）。
- **公开接口**：`describePlugins`、`setPluginEnabled`、`resolvePlugins`、`resolveActivePluginSkillDirs`、`PluginHookEntry`、`PluginHookSpec` 供 `core/index` 装配与 `hooks`（类型）引用；`checkLocalPluginDirectory` 经 `@nocturne/core` 与轻量子路径 `@nocturne/core/plugin-check` 导出，供 `plugins-src` 构建内置插件 `plugin-creator` 的 `check_plugin` 工具时静态打入单文件服务器，避免复制校验规则；客户端只见 `Runtime.describePlugins` / `setPluginEnabled` / `installLocalPlugin` / `uninstallPlugin` 与 `protocol` 的 `PluginOverview` / `PluginsDescription`。
- **依赖**：protocol、platform、skills（`parseSkill`）、config（`files.ts` 原子写原语、`schema.ts` MCP 校验）。**不能依赖**：agent、tools、hooks、session、provider、context（由 dependency-cruiser `plugins-deps` 强制）。
- 详见 [ADR-0096](../decisions/ADR-0096-hook-context-and-plugins.md)、[ADR-0100](../decisions/ADR-0100-native-plugins.md) 与 [hooks.md](hooks.md)。

### memory（`src/memory/`）

- **负责**：全局（`memory/global/`）、项目（`memory/projects/<目录名>-<8 位哈希>/`，通过 `platform/workspace-branches.ts` 的 `gitMainRepository` 将工作树映射回主仓库并在首次写入时保存 `workspace.json`）与组曲预留（`memory/suites/<suiteId>/`）三层目录解析；判断默认工作区无项目范围；带 YAML 前言的 `<name>.md` 原子读写与删除、作用域清空；上下文索引快照（`snapshotMemoryContext`，单范围 25,000 字符上限截断）与 `describeMemoryStore` 总览查询（含 `otherProjects` 与损坏前言警告）。
- **不负责**：会话元数据权限判定、工具注册与执行、上下文组装或 `settings.json` 开关读写（均由 `core/index` 在会话装配与 Runtime 接口层协调）。
- **公开接口**：Core 内部模块（`scopes.ts`、`store.ts`），不经 `@nocturne/core` 直接导出；客户端经 `Runtime.describeMemory`、`readMemory`、`deleteMemory`、`clearMemory` 与 `onMemoryChanged` 操作。
- **依赖**：`protocol`、`platform`；只由 `core/index` 引入（由 dependency-cruiser `memory-deps` 与 `only-index-imports-memory` 强制）。
- 详见 [ADR-0098](../decisions/ADR-0098-memory.md)。

### platform

- **负责**：文件系统访问、子进程启动与终止（含进程树）、主进程被强杀后的子进程清理看门狗（`watchdog.ts`，[ADR-0104](../decisions/ADR-0104-orphan-process-watchdog.md)，按需单实例管理 `guardOrphan` 登记的 stdio MCP 服务器与后台命令）、路径规范化、用户目录解析、剪贴板图片读取（Windows PowerShell 5.1 STA，其他平台暂不支持），屏蔽 Windows / macOS / Linux 差异；shell 种类描述符与安装探测（`shells.ts`，ADR-0022：调用形态、语法说明、分页器名单、大小写敏感性等元数据随 `ShellDescriptor` 交给 tools / permission 消费，platform 不 import 权限语义）。
- **不负责**：任何业务判断（例如"是否在工作区内"属于 permission；shell 命令的风险判定同）。
- `configureEnvProxy()` 提供显式进程入口代理初始化，公开经 `core/index` 导出；导入与 Runtime 创建不自动调用，行为见 [config.md](config.md#网络代理)。
- **依赖**：无（仅 Node.js 标准库）。

### input-history（`src/input-history.ts`，单文件）

- **负责**：交互输入历史的读写——`<NOCTURNE_HOME>/history.jsonl`（明文 JSONL），按工作区过滤、连续去重、满 1000 条截断重写；由 `core/index` 装配进 `RuntimeSession.readInputHistory` / `recordInputHistory`（见 [config.md](config.md) 第 1 节）。
- **不负责**：历史的上屏与键位（各客户端实现）。
- **依赖**：platform。**不能依赖**：session、agent、tools 等其余模块。

### pending-inputs（`src/pending-inputs.ts`，单文件）

- **负责**：待发输入（运行中插话与排队，[ADR-0070](../decisions/ADR-0070-steer-and-queue-input.md)）的内存列表——入列、同步取出插话、取队首排队、编辑、撤回、暂停与恢复，以及每次变化后的完整快照。条目保存**已准备好**的内容（附件已落盘、`@` 引用与技能正文已固定），消费时不再读盘；用户正文与 Core 追加的快照块分开保存，编辑文本不会丢掉附件与引用。
- **不负责**：Turn 编排与安全点（Agent Loop，`agent/turn.ts`）、跨 Turn 接续与暂停策略（`core/index` 的 Turn 循环）、瞬态事件的发布（由 `core/index` 注入的回调交给 `Session.emitEphemeral`）。
- **依赖**：仅 `protocol` 的类型。**不能依赖**：agent、session、tools、provider 等具体模块（避免与 `core/index` 循环）。

### work-modes（`src/work-modes/`）

- **负责**：执行方式的说明块与 `<work-mode>` 文本块拼装，以及目标报告时的独立核对、证据预算和脱敏。`core/index` 注入生效模型、会话事件、权限主体分类与目标状态写入。斜杠解析与显示文本由客户端共用。详见 [ADR-0076](../decisions/ADR-0076-work-modes.md) 和 [ADR-0119](../decisions/ADR-0119-goal-check.md)。
- **不负责**：Turn 编排、权限判定。
- **依赖**：`protocol`、`provider/index` 和 `config/schema` 的 `CREDENTIAL_NAME`，由 dependency-cruiser `work-modes-deps` 固化。

### resident（`src/resident/`）

- **负责**：常驻子会话的中性接口与纯函数（[ADR-0097](../decisions/ADR-0097-suites.md)）——常驻子会话句柄（`ResidentChildSession`）、打开规格（`ResidentChildOpenSpec`）、工作树句柄与操作接口（`ResidentWorktreeHandle` / `ResidentWorktreeOps`）、以及 `callId` 前缀生成与判定（`residentCallId`、`residentKindOf`）。供 `ensemble`（与后续组曲）共同注入。
- **不负责**：会话打开与装配实现（留在 `core/index` 的 `openResidentChild` / `residentWorktreeOps`）、合奏或组曲自身的业务逻辑与工具定义、权限判定。
- **依赖**：`protocol`、`platform`（预留）与 `tools`（`ToolDefinition` 类型）；不得依赖 `ensemble`、`agent`、`session`（dependency-cruiser 规则 `resident-deps` 固化）。

### ensemble（`src/ensemble/`）

- **负责**：Ensemble 执行方式（[ADR-0089](../decisions/ADR-0089-ensemble.md)）的会话级控制器、留言板提及解析与投递、常驻成员生命周期与安静提醒、模型/档位校验以及六个指挥（Maestro，`@maestro`）工具与成员发帖/检出工具定义。工作树操作与常驻子会话打开由 `core/index` 注入。
- **不负责**：Turn 编排与安全点（Agent Loop 不感知 Ensemble）、权限判定（走成员自身 `PermissionGate`）、视图纯函数归约（在 `protocol`）。
- **依赖**：`resident`、`protocol`、`tools`、`provider`（类型）、`session`（类型）；仅由 `core/index` 引用（dependency-cruiser 规则 `ensemble-deps` 与 `only-index-imports-ensemble` 固化）。

### suites（`src/suites/`）

- **负责**：长期工作流「组曲（Suite）」（[ADR-0097](../decisions/ADR-0097-suites.md)）的持久化存储（`store.ts`：`<NOCTURNE_HOME>/suites/<suiteId>/suite.json`，共用 `config/files.ts` 原子写队列）、指挥与线程提示词构造（`prompts.ts`）、五个指挥工具（`tools.ts`：`thread_start` / `thread_send` / `thread_list` / `thread_read` / `thread_resolve`）以及指挥会话控制器（`controller.ts`：管理线程生命周期、常驻子会话懒打开、工作树增量检查点与并回、每轮 `<thread-report>` 自动汇报、状态广播、重启补报与用户直连动作）。工作树操作与常驻子会话打开由 `core/index` 经 `resident` 接口注入。
- **不负责**：Turn 编排与安全点（Agent Loop 不感知组曲）、权限判定（走线程自身 `PermissionGate`）、组曲记忆读写（复用 `memory` 模块 `suite` 范围）、视图纯函数归约（在 `protocol/suite.ts`）。
- **依赖**：`resident`、`protocol`、`platform`、`config`（`files.ts` 原子写）、`tools`（类型）、`provider`（`clampReasoningEffort`、`ResolvedModel` 类型）；不得依赖 `ensemble`、`agent`、`session`，仅由 `core/index` 引用（dependency-cruiser 规则 `suites-deps` 与 `only-index-imports-suites` 固化）。

### core/index（公开 API）

客户端看到的全部能力都经由这里：

```ts
const runtime = await createRuntime({ cwd, providerConfigs, interactive, config })  // 选项见 RuntimeOptions
const session = await runtime.createSession({ model: "provider/model" })  // 或 resumeSession(id, { force?, model? }) / listSessions()
const unsubscribe = session.subscribe((event) => render(event))
session.durableEvents()                                      // 已写入日志的持久事件（旧→新）；先回放再 subscribe，见 view.md 第 6 节
await session.readAttachment("img-1.png")                     // → { data: Uint8Array, mimeType, bytes }；授权与校验见 sessions.md
await session.submit({ text: "修复登录测试" })                 // 返回在 Turn 结束时 resolve
session.interrupt()
await session.respondPermission(requestId, { decision: "allow", remember: "project" })  // Phase 3 起生成 Grant
await session.setModel({ provider: "…", model: "…" })          // → session.config_changed
await session.setPermissionPreset("auto-edit")                // → session.config_changed（Phase 3）
await session.setReasoningEffort("high")                      // → session.config_changed；Turn 中允许，下一个 Turn 生效（ADR-0018）
await session.setShell("pwsh")                                // → session.config_changed（shell）；下一次 shell 调用生效（ADR-0022）
session.shellInfo() / session.listShells()                    // 生效 shell 与来源层 / 全部种类的探测结果（含不可用）
await session.compact()                                       // → context.compacted("summary")
const { report, overBudget } = session.describeContext()       // ContextReport 查询，不产事件
runtime.listModels()                                          // 全部可用模型（/model 用）
await runtime.renameSession(sessionId, "新标题")              // 写 session.titled(user)；空标题清除覆盖
await session.close()
```

`createRuntime` 的选项（`RuntimeOptions`）直接接收各模块的配置：`cwd`、`workspaceRoot`、`sessionsDir`、`providers`（直接注入的 Provider 实例，如测试用 `FakeProvider`）、`providerConfigs`（声明式 Provider 配置：`openai-compatible` 与 `anthropic` 的判别联合）、`modelOverrides`、`policy`、`permissions`、`interactive`（是否有回复权限请求的客户端；默认 `false`）、`instructions`、`turn`（`maxSteps` / `retryLimit` / `retryBaseDelayMs` / `retryMaxDelayMs`）、`config`、`mcp`（`McpConnector`，`packages/mcp` 装配）、`debug`（诊断开关，`{ enabled?, file? }`）。

`permissions` 选项在 Phase 3 扩展为：`{ preset?: PermissionPresetName, rules?: { user?: PermissionRule[], cli?: PermissionRule[] }, autoApproveAsk?: boolean }`——预设与按层标注的规则；项目层规则与 Grant 集合在 `wrapSession` 时按会话的 `workspaceRoot` 从 `config` 取得（[config.md](config.md) 第 6 节），因为项目配置的信任与生效范围都以会话绑定的目录为准。`policy` 直注入保留，用于测试与特殊客户端；给定 `policy` 时规则系统不生效。

Phase 6 增补：`subagent` 选项（`enabled`/`maxDepth`/`maxConcurrent`/`maxStepsPerTurn`/`maxAttempts`/`timeoutMs`）控制子代理特性；启用时 `wrapSession` 创建 `SubagentLauncher` 并把 `task` 工具注册进会话注册表（[subagent.md](subagent.md) 第 3 节）。

`config` 是 `loadConfig` 返回的 `RuntimeConfig`（可选）：缺省时等价于 Phase 2 行为——无配置文件、固定 `default` 预设、无项目层与 Grant 持久化。CLI 在启动时调用 `loadConfig(platform, { cliArgs })` 并把结果连同 `providerConfigs`、`turn` 等派生字段一起注入（见 [apps/cli.md](../apps/cli.md) 第 8 节）。

`RuntimeConfig` 与 `Runtime` 的通用字符串偏好读写接口及未注入配置时的行为见 [config.md](config.md) 第 2 节；Core 不解释 TUI 主题取值。

恢复相关的会话 API：`resumeSession(id, { force?: boolean })`（`force` 对应强制解锁，见 [sessions.md](sessions.md) 第 4 节）；`listSessions({ cwd? })` 的摘要含 `locked` 字段；`session.recovery` 暴露本次打开执行的修复（截断尾部、补齐调用与 Turn）。`Runtime.renameSession` 对未打开的根会话经 session 模块离线取得锁并只写事件，不启动模型或 MCP；标题旁路与竞态见 [ADR-0069](../decisions/ADR-0069-session-rename-title-sidecar.md)。

`RuntimeSession` 只暴露上面这些方法，不暴露内部 `Session` 对象：客户端回放视图用 `durableEvents()`，不得绕道读会话内部状态（[ADR-0044](../decisions/ADR-0044-rpc-stdio.md) 第 5 节）。Core 与客户端自己的测试需要直接发事件时，经 `createRuntime` 挂在会话对象上的 `Symbol.for("nocturne.core.internalSession")` 属性取内部 `Session`——该属性不在公开类型里，也不可枚举。

`describeContext` 与 `listModels` 是**只读查询**：不改变会话状态、不产生事件，只为客户端展示服务。

Phase 4 增补的客户端共享入口（已验收，[apps/tui.md](../apps/tui.md) 第 9 节）：`normalizeModelRef`（`provider/model` 归一化，CLI 与 TUI 的 `/model` 共用）。配置收集与会话打开语义留在 CLI，`nctrn --tui` 在打开会话后把 `Session` 交给 `runTui`。

这组命令与事件就是将来 RPC 需要序列化的全部内容；进程内客户端和远程客户端使用同一份语义（见 [ADR-0002](../decisions/ADR-0002-ui-independent-core.md)）。

`session.mcpServers()` 是 Phase 5 增补的只读查询：返回本会话各 MCP 服务器的状态（`McpServerStatus[]`），不产事件，供 `/mcp` 命令展示（见 [mcp.md](mcp.md) 第 7 节）。

### packages/mcp（独立于 Core 的包）

`@nocturne/mcp` 是 MCP 客户端实现：按 `McpConnector` 接口把 MCP 服务器（stdio 子进程）的工具包装成 `ToolDefinition`，并管理服务器进程生命周期（启动、initialize、崩溃重连、关闭时进程树清理）。只依赖 `@nocturne/core` 的公开入口与 `@modelcontextprotocol/sdk`；由 `apps/cli` 装配后经 `RuntimeOptions.mcp` 注入。详见 [mcp.md](../architecture/mcp.md) 与 [ADR-0011](../decisions/ADR-0011-mcp-client.md)。

### packages/acp（独立于 Core 的包）

`@nocturne/acp` 包含两侧独立入口：主入口实现 `ExternalAgentConnector`（每调用启动并清理一个 ACP 进程，映射外部权限请求，保存审计 transcript、转发单行工具进度并返回最终文本，见 [subagent.md](subagent.md#17-外部-agentacp)）；子入口 `@nocturne/acp/agent` 实现 ACP Agent 服务端，由 `apps/cli` 的 `nctrn acp` 入口装配并经 stdio 服务外部宿主（见 [ADR-0120](../decisions/ADR-0120-acp-agent-stdio.md)）。依赖方向与 MCP 同类，Core 不依赖 ACP SDK。


### packages/mcp-server（独立于 Core 的包，[ADR-0074](../decisions/ADR-0074-mcp-server-for-outside-agents.md)）

`@nocturne/mcp-server` 是对外 MCP 服务器桥：把本机桌面端后台的会话能力暴露为 `nocturne_*` MCP 工具，供 Claude Code、Codex 等外部 agent 调用。只依赖 `@nocturne/rpc/client`、`@nocturne/remote`、`@nocturne/core/protocol` 与 `@modelcontextprotocol/sdk`；不依赖 Core 运行时，由 `apps/cli` 的 `nctrn mcp` 子命令入口调用。详见 [outside-agents.md](../apps/outside-agents.md) 与 [ADR-0074](../decisions/ADR-0074-mcp-server-for-outside-agents.md)。

### packages/open-artifact（独立于 Core 的包，[ADR-0125](../decisions/ADR-0125-open-artifact-replaces-cadenza.md)）

`@nocturne/open-artifact` 封装上游 `@openartifactsai/harness-kit`、`@openartifactsai/protocol` 与随包交付的 `@openartifactsai/cli` 运行时：按 Core 定义的 `OpenArtifactConnector` 接口提供 `Artifact` / `ArtifactData` / `ArtifactComments` 工具、按需发现或启动本地 daemon、会话权限/状态同步、文件写入通知（`agent.wrote`）、评论唤醒投递与去重、短期编辑器视图票据及精确来源列表。Page 作品的外部依赖由包内的语法解析器静态检查，见 [Open Artifact 工具](tools.md#open-artifact-工具)。包间依赖仅使用 `@nocturne/core` 的公开入口（depcheck `open-artifact-deps` 强制），由 `apps/cli` 装配后经 `RuntimeOptions.openArtifact` 注入 Core。三个上游包锁定为 `0.34.1`，由上游在首次访问时迁移本机目录，搬迁失败时继续使用旧目录，见 [ADR-0150](../decisions/ADR-0150-open-artifacts-upgrade.md)。

## 4. 客户端

### apps/relay（独立中继服务）

- 负责：邀请、登记、挑战认证、密文路由、限额、本地管理通道、静态托管、无载荷 Web Push。
- 不负责：解密、RPC 语义、Agent 行为、桌面接入、手机网页。
- 依赖：`@nocturne/remote` 与 `ws`；详见 [apps/relay.md](../apps/relay.md)。

### apps/cli（`nctrn`）

- **负责**：参数解析；REPL 输入；把事件渲染为终端输出（流式文本、工具状态、diff 摘要）；权限确认提示并调用 `respondPermission`；退出码。
- **不负责**：任何 Agent 行为、会话状态、权限判定、上下文构建。
- **依赖**：`@nocturne/core` 公开 API 与 `protocol`；`rpc --stdio` 入口使用 `@nocturne/rpc/server`；对 `apps/tui` 仅有 `@nocturne/tui` 的惰性 `import()` 及上述五个子路径的静态引用。
- 详见 [apps/cli.md](../apps/cli.md)。

### apps/tui（Phase 4，已验收）

- **负责**：终端界面客户端——会话回放、工具状态与 diff、权限对话框、状态栏、会话选择器、鼠标滚轮翻阅与拖动选中复制；渲染 `SessionView`，把按键翻译为公开命令。
- **不负责**：任何 Agent 行为、事件投影（用 `protocol` 的 reducer）、权限判定；不复用 CLI 渲染代码。
- **依赖**：`@nocturne/core` 公开 API 与 `protocol`；终端依赖 Ink、React、`string-width` 按 [ADR-0010](../decisions/ADR-0010-tui-rendering.md)，Markdown 词法分析依赖 `marked` 按 [ADR-0021](../decisions/ADR-0021-tui-daily-usability.md) 批准。
- 详见 [apps/tui.md](../apps/tui.md)。

### apps/desktop（v0.5，[ADR-0046](../decisions/ADR-0046-desktop-tauri.md)）

- **负责**：桌面端客户端——Tauri 外壳（Rust）管理 `nctrn rpc --stdio` 后台进程（启动、按行转发、stderr 内存缓冲与 `backend_stderr` 按需读取、关闭与 Job Object 清理、Node 查找），React 前端经 `@nocturne/rpc/client` 完成握手与全部会话操作；窗口与会话树界面、崩溃横幅与单后台重启恢复（`resumeSession` + `afterSeq`）、本地界面状态。
- **不负责**：任何 Agent 行为、事件投影、权限判定、RPC 语义（外壳不解析报文，前端复用 `@nocturne/rpc/client`）、发布流水线（`pnpm release:build` 与 GitHub Actions 承担）。打包：release 用 `scripts/bundle-nctrn.mjs` 打的单文件 `nctrn.mjs`，随附官方 Node（`scripts/fetch-node.mjs` 校验 SHA-256 后解进 `resources/node/`，ADR-0050），NSIS per-user 安装包，Tauri updater 自动更新。
- **依赖**：前端只能引 `@nocturne/rpc/client` 与 `@nocturne/core/protocol`，由 depcheck `desktop-*` 规则强制（不引 core 运行时、其他 workspace、Node 内置模块）；UI 依赖 React 19、Vite、@tauri-apps/api 及 dialog/opener 插件（ADR-0046 第 4 节）。
- 详见 [apps/desktop.md](../apps/desktop.md)。

### packages/rpc（v0.5，[ADR-0044](../decisions/ADR-0044-rpc-stdio.md)）

- **负责**：把 `Runtime` / `RuntimeSession` 的公开 API 映射成 JSON-RPC 2.0 方法，把会话事件推成 `event` 通知（`@nocturne/rpc/server`，与传输无关）；提供类型化客户端（`@nocturne/rpc/client`）。方法、报文与错误码见 [rpc.md](../protocols/rpc.md)。
- **不负责**：任何 Agent 行为、权限判定（只转发 `permission.requested` 与回复）、配置加载与 MCP 装配（由 `apps/cli` 的 `nctrn rpc --stdio` 入口完成）、传输之外的网络与鉴权。
- **依赖**：服务端依赖 `@nocturne/core` 公开入口；客户端运行时只依赖 `@nocturne/core/protocol`，对 `@nocturne/core` 只有 `import type`，不用 Node 内置模块。由 depcheck 的 `rpc-*` 规则强制。

## 5. 未来模块（现在不创建目录）

RPC 多客户端、远程能力边界、加密与中继已落地；桌面接入与手机网页按 [ADR-0052](../decisions/ADR-0052-remote-web-client.md) 后续轮次实施。`packages/protocol` 拆包仍暂缓。

`subagent` 已在 Phase 6 落地：它不是独立模块——接口在 `tools`、实现在 `agent`、装配在 `core/index`，见 [subagent.md](subagent.md) 第 3 节。

新增这些模块时，先更新本文与对应架构文档，再写代码。
