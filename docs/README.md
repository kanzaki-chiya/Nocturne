# Nocturne 文档索引

本页是导航索引，不是介绍文档。每篇文档只负责一个概念；按"总览 → 模块设计 → 协议"逐层深入，只读与当前任务相关的部分。

文档状态：**已接受；Phase 0–6 已验收**。各文档开头的 `v0.x` 是文档修订号，不是产品版本号。修改需走 [development/workflow.md](development/workflow.md) 中的流程，影响多个模块或难以逆转的修改需要新增 ADR。

## 从这里开始

| 读者 | 建议阅读顺序 |
|---|---|
| 第一次了解项目 | [../README.md](../README.md) → [architecture/overview.md](architecture/overview.md) |
| 准备写代码 | [../AGENTS.md](../AGENTS.md) → [architecture/overview.md](architecture/overview.md) → [architecture/modules.md](architecture/modules.md) → 相关模块文档 |
| 修改桌面端或手机网页界面 | [../DESIGN.md](../DESIGN.md) → [apps/desktop.md](apps/desktop.md) |
| Coding Agent | [../AGENTS.md](../AGENTS.md) 第 1、2 节给出按任务的阅读清单 |

## Architecture（设计与行为）

- [skills.md](architecture/skills.md)：Agent Skills 发现、快照、预算、按需加载与启停。

| 文档 | 回答的问题 |
|---|---|
| [overview.md](architecture/overview.md) | Nocturne 是什么、设计原则、核心模块、一次请求的数据流 |
| [modules.md](architecture/modules.md) | 每个模块负责什么、不负责什么、公开接口、依赖方向 |
| [agent-loop.md](architecture/agent-loop.md) | 一次 Turn 如何开始、执行工具、处理错误与中断、结束 |
| [sessions.md](architecture/sessions.md) | 会话的持久化、生命周期、恢复与崩溃处理 |
| [usage.md](architecture/usage.md) | 跨会话用量、费用估算、事件口径与只读缓存 |
| [context.md](architecture/context.md) | 如何从会话历史构建模型上下文，token 预算与压缩 |
| [tools.md](architecture/tools.md) | 工具注册、执行管线、结果归一化、内置工具 |
| [permissions.md](architecture/permissions.md) | allow / ask / deny 规则模型、默认规则、审批流程 |
| [config.md](architecture/config.md) | 分层配置、程序设置与 Runtime 设置接口、配置文件格式、项目信任模型、Grant 持久化、外部 agent 程序管理 |
| [mcp.md](architecture/mcp.md) | MCP 客户端：stdio / Streamable HTTP、设置管理与探测、热更新、工具包装与结果映射、`mcp` 权限类别 |
| [hooks.md](architecture/hooks.md) | Hooks：事件点、外部命令契约、与权限的关系、项目信任 |
| [subagent.md](architecture/subagent.md) | Subagent（子代理）：`task` 工具契约、Launcher 注入、交互权限转发与收敛、ACP 外部 agent 的管理、探测、斜杠点名与审计边界 |
| [assistant.md](architecture/assistant.md) | 助理配置、分段常开、定时投递、聊天软件与信任边界 |
| [schedule.md](architecture/schedule.md) | 定时任务：计划、存储、调度与补跑、无人值守会话（ADR-0064） |
| [observability.md](architecture/observability.md) | 诊断日志：开关与输出位置、记录种类、脱敏规则 |
| [providers.md](architecture/providers.md) | Provider 抽象、模型能力、流式与错误归一化 |
| [magpie.md](architecture/magpie.md) | Magpie 接入：Agent 插件、只读接入文件 `magpie.json` 的契约、分层位置、`external-file` 网关 key、模型与协议映射、断开恢复与排障（ADR-0062） |
| [provider-setup.md](architecture/provider-setup.md) | 服务商配置（`nctrn setup`、`/provider`；Core 数据接口 `describeProviderSetup` / `addProvider`）、向导配置层、操作系统凭据后端、模型限额以上游为准；v0.3 起向导不再选模型，模型选择收归 `/model`（v0.2/v0.3）；服务商与模型启停（`setProviderEnabled` / `setModelsEnabled` / `describeToggleImpact`，ADR-0054） |
| [pitfalls.md](architecture/pitfalls.md) | 最容易犯的架构错误、早期症状与规避方式 |

## Apps（客户端）

| 文档 | 回答的问题 |
|---|---|
| [apps/cli.md](apps/cli.md) | `nctrn` 命令行客户端：参数、REPL、事件渲染、权限确认、会话恢复、退出码、配置来源 |
| [apps/relay.md](apps/relay.md) | 邀请制密文中继：配置、数据、管理通道、限额、日志；用户部署见[自建指南](../apps/relay/deploy/README.md) |
| [apps/tui.md](apps/tui.md) | 终端界面客户端：布局、主题、欢迎框、状态栏、模型选择页、服务商页、键位、降级行为；TTY 时为 `nctrn` 默认界面 |
| [apps/desktop.md](apps/desktop.md) | 桌面端（Tauri）：进程结构、十个外壳命令与消息格式、stderr 缓冲与后台日志页、崩溃恢复、Node 查找与说明页、会话树、单文件后台与 NSIS 打包（随附 Node）、自动更新、界面状态与安全边界（ADR-0046、ADR-0050）；视觉与交互设计规范见 [../DESIGN.md](../DESIGN.md) |
| [apps/outside-agents.md](apps/outside-agents.md) | 对外 MCP 接口（`nctrn mcp`）：在 Claude Code、Codex 中登记、本机配对与范围、`nocturne_*` 工具与安全口径（ADR-0074） |
| [apps/android.md](apps/android.md) | 安卓 App（Tauri）：工程结构与构建命令、`AppHost`、前台服务与 WebView 后台保持、渲染进程恢复、后台探针、与网页版的差异（ADR-0059） |

## Protocols（精确契约）

修改接口、事件字段或跨模块数据结构时阅读。

| 文档 | 内容 |
|---|---|
| [events.md](protocols/events.md) | 事件信封、事件类型、持久化规则、顺序与关联 |
| [view.md](protocols/view.md) | `SessionView` 派生视图：reducer 状态形状、归约规则、重放等价不变量 |
| [rpc.md](protocols/rpc.md) | RPC 协议：JSON-RPC 2.0 报文、握手、方法映射、订阅回放、错误码、生命周期（`@nocturne/rpc`） |
| [remote-channel.md](protocols/remote-channel.md) | 同构远程加密通道：身份、扫码配对、签名握手、帧格式与生命周期（`@nocturne/remote`） |
| [relay.md](protocols/relay.md) | 中继入口、签名认证、严格控制消息、二进制路由、关闭码与无载荷推送 |
| [tool-api.md](protocols/tool-api.md) | `ToolDefinition`、`ToolContext`、`ToolResult` |
| [desktop-browser.md](protocols/desktop-browser.md) | 桌面内置浏览器 MCP 接入、会话/actor 绑定、工具、权限、隔离和生命周期（ADR-0060 第 5 轮） |
| [browser-extension.md](protocols/browser-extension.md) | 用户自己的 Chrome / Edge 扩展：本机程序、管道消息、握手、标签归属、Ctrl/最小化、录制与卸载（ADR-0155） |
| [provider-api.md](protocols/provider-api.md) | `Provider`、`ModelInfo`、`ModelRequest`、`ModelStreamEvent`、`ProviderError` |

## Development（开发流程）

| 文档 | 内容 |
|---|---|
| [repository-layout.md](development/repository-layout.md) | 仓库目录、代码放在哪里、何时拆包 |
| [workflow.md](development/workflow.md) | 修改流程、文档同步清单、测试要求 |
| [ui-map.md](development/ui-map.md) | 桌面端、手机网页与 TUI 界面功能地图（界面名、入口、源码、测试与截图定位） |
| [site.md](development/site.md) | 静态主页与用户文档构建、Pages 部署、字体子集与隔离截图重拍 |

## Decisions（架构决策记录）

[decisions/README.md](decisions/README.md) 列出全部 ADR 及其状态。

macOS 通用桌面包的构建与发布见 [ADR-0135](decisions/ADR-0135-macos-universal.md)。

子目录 `AGENTS.md` 按需加载与摘要保留见 [ADR-0118](decisions/ADR-0118-subdir-instructions.md)。

`edit` 未命中诊断与 diff 显示方案见 [ADR-0027](decisions/ADR-0027-edit-diagnostics-diff-display.md)。

会话任务清单工具与进度显示方案见 [ADR-0028](decisions/ADR-0028-session-task-list.md)。

TUI 深浅主题与配色切换方案见 [ADR-0029](decisions/ADR-0029-tui-themes.md)。

TUI 对话框式设置页方案见 [ADR-0030](decisions/ADR-0030-dialog-settings-pages.md)。

OpenCode Zen / Go 预设、Responses 协议与会话标识请求头方案见 [ADR-0031](decisions/ADR-0031-opencode-presets-responses.md)。

向用户提问工具方案见 [ADR-0032](decisions/ADR-0032-ask-user-tool.md)。

网页抓取工具与 `@文件` 引用方案见 [ADR-0033](decisions/ADR-0033-web-fetch-file-refs.md)。

设置层与 `/settings` 页方案见 [ADR-0034](decisions/ADR-0034-settings-layer.md)。

当前 TUI 交互规格见 [apps/tui.md](apps/tui.md)；v0.4 的普通屏幕与临时切屏方案见 [ADR-0021](decisions/ADR-0021-tui-daily-usability.md)，它部分取代已接受的 [ADR-0020](decisions/ADR-0020-tui-fullscreen-rendering.md)。

服务商与模型启停（停用即不可用、记在 settings.json、注册表盖不可用标记）见 [ADR-0054](decisions/ADR-0054-provider-model-toggle.md)。

流式输出中途失败时丢弃部分输出并重发的规则与客户端撤回行为见 [ADR-0055](decisions/ADR-0055-retry-after-partial-stream.md)。

会话通知（三类事件、没在看才提醒、settings.json 通知偏好、判定放客户端）见 [ADR-0056](decisions/ADR-0056-session-notifications.md)。

用户改名与会话标题旁路缓存（日志仍为事实来源）见 [ADR-0069](decisions/ADR-0069-session-rename-title-sidecar.md)，主文档是 [sessions.md](architecture/sessions.md)。

运行中插话与输入排队（安全点消费、待发列表不写日志、`done` 后逐条接续）见 [ADR-0070](decisions/ADR-0070-steer-and-queue-input.md)，主文档是 [agent-loop.md](architecture/agent-loop.md) §2 与 [events.md](protocols/events.md)。

任意文件附件、大段粘贴转附件和提问回答附文件见 [ADR-0072](decisions/ADR-0072-file-attachments.md)。图片自动缩小与长图切段（50 MB / 64,000,000 像素硬上限、WebAssembly worker 后台处理与分段投影）见 [ADR-0090](decisions/ADR-0090-image-downscale-tiles.md)。回复内嵌图表（`render_html` 工具、隔离空壳沙箱与 `FileAttachment.inline` 标记）见 [ADR-0088](decisions/ADR-0088-inline-html.md)，清退华彩与面板页新建/更新见 [ADR-0125](decisions/ADR-0125-open-artifact-replaces-cadenza.md)。历史面板页面数据与模型调用见 [ADR-0111](decisions/ADR-0111-page-storage-and-model.md)，从 cdnjs 加载资源见 [ADR-0112](decisions/ADR-0112-page-cdn.md)，历史面板页面直接评论见 [ADR-0113](decisions/ADR-0113-page-comments.md)，历史项目页面库见 [ADR-0114](decisions/ADR-0114-project-page-library.md)，历史评论讨论串见 [ADR-0115](decisions/ADR-0115-page-comment-threads.md)，选中对话文字引用回复见 [ADR-0116](decisions/ADR-0116-quote-reply.md)。

后台工作树隔离、快照、并回与清理见 [ADR-0075](decisions/ADR-0075-worktree-isolation.md)。

四种执行方式（`/grill-me`、`/goal`、`/plan`、`/fugue`）的入口、状态存放、上限与各端支持见 [ADR-0076](decisions/ADR-0076-work-modes.md)；第五种执行方式 `/ensemble`（指挥（Maestro，`@maestro`）不写文件、常驻命名成员、公开任务书与共享留言板、成员权限请求等用户确认）见 [ADR-0089](decisions/ADR-0089-ensemble.md)，合奏概览、常驻搜索与留言筛选见 [ADR-0131](decisions/ADR-0131-ensemble-overview-board.md)。原华彩执行方式 `/cadenza` 已由 [ADR-0125](decisions/ADR-0125-open-artifact-replaces-cadenza.md) 第一批清退（旧日志仍可恢复回放）。

目标完成时独立抽查工具证据与清单覆盖见 [ADR-0119](decisions/ADR-0119-goal-check.md)。

外部 agent 经 MCP 驱动 Nocturne 会话（`nctrn mcp` 桥、本机管道、配对与范围）见 [ADR-0074](decisions/ADR-0074-mcp-server-for-outside-agents.md)。
外部 agent 会话的 ACP 生命周期、插话、提问和订阅额度见 [ADR-0138](decisions/ADR-0138-external-agent-sessions.md)。
`nctrn acp` 让外部宿主运行 Nocturne 的入口与分期能力见 [ADR-0120](decisions/ADR-0120-acp-agent-stdio.md) 与 [ADR-0127](decisions/ADR-0127-acp-capability-roadmap.md)。

托管工作树的保留、清理和恢复策略见 [ADR-0121](decisions/ADR-0121-managed-worktree-retention.md)。

后台子代理（准入、启动即返回、结果作为待发输入交付、生命周期）见 [ADR-0073](decisions/ADR-0073-background-subagents.md)，一次性内置子代理权限确认向父会话转发（实时聚合、直接回应、树共享授权与等待暂停超时）见 [ADR-0091](decisions/ADR-0091-subagent-permission-forward.md)，主文档是 [subagent.md](architecture/subagent.md)。

MCP 服务器可用性变化的持久环境说明见 [ADR-0071](decisions/ADR-0071-mcp-availability-notes.md)。用户插话后刷新 MCP 工具（全量模式与启动时全部失败的会话）见 [ADR-0086](decisions/ADR-0086-mcp-steer-boundary.md)。

安全审查第二版（smart 的送审范围、只读白名单、直接交人、七道是非题与纯函数判定、追加规则、样例集）见 [ADR-0057](decisions/ADR-0057-reviewer-v2.md)；决策模型独立配置（Gemini Decisions 与 Jev、`decisionModel`、`permission.reviewer` `decision` 后端）见 [ADR-0117](decisions/ADR-0117-decision-model.md)。

手机侧边栏（顶栏只留会话菜单与侧边栏按钮、88% 右抽屉总览与只读子视图、远程只读子代理观察与会话内受限读文件）见 [ADR-0084](decisions/ADR-0084-phone-side-panel.md)，用户行为见 [apps/desktop.md](apps/desktop.md#8-手机网页)。

桌面端新会话页选择分支与自动工作树（`<repo>-wt/<branch>`）见 [ADR-0085](decisions/ADR-0085-new-session-branch-picker.md)。

桌面端工作台界面改版（单层平铺、中性灰选中态、随包 Inter / JetBrains Mono 字体、去底部状态栏与输入框「+」菜单规划，分三轮落地）见 [ADR-0092](decisions/ADR-0092-desktop-redesign-workbench.md)。外观主题预设、内容宽度与电脑到手机配色同步见 [ADR-0093](decisions/ADR-0093-appearance-theme-presets.md)，第二期自定义主题（单面三色 OKLCH 双面推算、亮暗双面卡片、编辑与导入导出浮窗及三色首帧缓存）见 [ADR-0094](decisions/ADR-0094-custom-themes.md)。Windows 桌面会话文件引用右键菜单（「打开」「打开方式 ›」前三系统推荐应用与原生选择器、「在资源管理器中显示」、复制相对/绝对路径）见 [ADR-0124](decisions/ADR-0124-file-reference-context-menu.md)；会话 Markdown 带标题链接引用本地文件（保留标题格式、复用 `session.resolveFiles` 与既有打开/菜单边界）见 [ADR-0129](decisions/ADR-0129-markdown-local-file-links.md)。

会话笔记（`note_write` 增删事实与压缩后补注）与合奏留言板查询（`ensemble_read` 过滤翻页与当前成员名单）见 [ADR-0095](decisions/ADR-0095-session-notes-board-read.md)。

Hook 上下文注入（`SessionStart` / `UserPromptSubmit` / `SubagentStart`、`hook.context` 持久事件与 `hookContext`）及第二期已装插件兼容（Core 部分）见 [ADR-0096](decisions/ADR-0096-hook-context-and-plugins.md)。

长期工作流「组曲 / Suite」（常驻指挥 + 线程 + 总览；先行抽出 `resident` 常驻子会话共享层）见 [ADR-0097](decisions/ADR-0097-suites.md)。

长期记忆（全局 / 项目 / 组曲三层存储、`memory` 上下文索引、`memory_read` / `memory_write` / `memory_delete`、`memory.global` / `memory.project` 开关与 `memory.*` 本机 RPC）见 [ADR-0098](decisions/ADR-0098-memory.md)。

桌面会话手动 `/compact` 即时反馈与计时（立即清命令、就地显示进度与用时、保留新草稿、与摘要回执合为一条、按会话归属）见 [ADR-0123](decisions/ADR-0123-desktop-manual-compaction-feedback.md)。

上下文压缩后的原文回读、历史搜索和摘要规则见 [ADR-0133](decisions/ADR-0133-context-recall.md)。

Code Mode 实验开关（`experimental.codeMode`、`execute` 工具与 QuickJS worker、嵌套调用的 `parentCallId`、`session.code_mode` 事件）见 [ADR-0137](decisions/ADR-0137-code-mode.md)。

桌面主对话条目渲染复用见 [ADR-0143](decisions/ADR-0143-desktop-conversation-entry-rendering.md)。

跨会话搜索的正文缓存与两批结果见 [ADR-0144](decisions/ADR-0144-session-search-cache.md)。

插件市场与 Claude Code 插件兼容扩展见 [ADR-0145](decisions/ADR-0145-plugin-marketplace.md)。

Gmail 与 Google 日历内置插件见 [ADR-0149](decisions/ADR-0149-google-connection.md)。

助理（常驻对话、定时检查与主动提醒）见 [ADR-0147](decisions/ADR-0147-assistant.md)。

用浏览器扩展操作用户自己的 Chrome 和 Edge 见 [ADR-0155](decisions/ADR-0155-user-browser-extension.md)。

助理的长期记忆（自动整理、折叠旧轮次、聊天用摘要、派活带原话）见 [ADR-0156](decisions/ADR-0156-assistant-memory.md)。

## Roadmap
子代理档位（按任务选择执行者）见 [ADR-0058](decisions/ADR-0058-subagent-profiles.md)，插件定义子代理见 [ADR-0105](decisions/ADR-0105-plugin-subagents.md)，项目级子代理定义（`.nocturne/agents`、`.claude/agents`）见 [ADR-0108](decisions/ADR-0108-project-subagents.md)，主文档是 [subagent.md](architecture/subagent.md)。


[roadmap/roadmap.md](roadmap/roadmap.md)：阶段划分与验收标准。

## Persona（角色设定）

[persona.md](persona.md)：看板娘 Noctelia（夜璃）的命名与人设，供后续人设功能与文案参考。

## Research（研究记录，按需阅读）

研究记录是写作当时的快照，不随代码维护，不作为约束来源。

| 文档 | 内容 |
|---|---|
| [research/zcode-review.md](research/zcode-review.md) | ZCode 源码架构评审：哪些借鉴、哪些简化、哪些不带入 |
| [research/provider-oauth.md](research/provider-oauth.md) | 主流 Provider OAuth 官方开放范围、首批选型与接入边界 |
