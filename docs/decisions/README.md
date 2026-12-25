# 架构决策记录（ADR）

ADR 只记录满足以下至少一条的决定：难以逆转；影响多个模块；存在明显取舍；将来很可能有人问"为什么当初这么设计"。日常的小决定写在对应设计文档里即可。

## 索引

| 编号 | 标题 | 状态 |
|---|---|---|
| [ADR-0001](ADR-0001-typescript-node.md) | 使用 TypeScript + Node.js 实现 | 已接受 |
| [ADR-0002](ADR-0002-ui-independent-core.md) | Core 与 UI 解耦：命令进、事件出 | 已接受 |
| [ADR-0003](ADR-0003-session-event-log.md) | 追加式事件日志作为会话唯一事实来源 | 已接受（第 2 版） |
| [ADR-0004](ADR-0004-permission-rules.md) | 规则化的权限策略层 | 已接受（第 2 版） |
| [ADR-0005](ADR-0005-own-provider-interface.md) | 自有 Provider 接口，不暴露第三方 SDK 类型 | 已接受（第 2 版） |
| [ADR-0006](ADR-0006-anthropic-transport.md) | anthropic 适配器使用 @ai-sdk/anthropic 传输 | 已接受 |
| [ADR-0007](ADR-0007-config-format.md) | 配置文件格式与分层 | 已接受 |
| [ADR-0008](ADR-0008-project-trust-grants.md) | 项目配置信任模型与 Grant 持久化 | 已接受 |
| [ADR-0009](ADR-0009-session-lock.md) | 会话锁机制 | 已接受 |
| [ADR-0010](ADR-0010-tui-rendering.md) | TUI 渲染方案：Ink + React | 已接受；部分被 ADR-0020 取代 |
| [ADR-0011](ADR-0011-mcp-client.md) | MCP 客户端：独立包 + 官方 SDK + 自定义 stdio 传输 | 已接受 |
| [ADR-0012](ADR-0012-hooks.md) | Hooks：外部命令 + JSON 契约 + 复用项目信任 | 已接受 |
| [ADR-0013](ADR-0013-subagent.md) | Subagent：注入式 launcher、非交互权限收敛、普通会话日志 | 已接受 |
| [ADR-0014](ADR-0014-stream-timeout-empty-response.md) | 流式超时与空响应的失败语义 | 已接受 |
| [ADR-0015](ADR-0015-provider-setup-credentials.md) | 服务商配置向导、机器维护的向导配置层与操作系统凭据后端 | 已接受 |
| [ADR-0016](ADR-0016-model-limits-from-upstream.md) | 模型上下文窗口与最大输出长度以上游声明为准 | 已接受；用户编辑层见 ADR-0024，models.dev 来源层见 ADR-0025 |
| [ADR-0017](ADR-0017-model-picker-alternate-screen.md) | 模型选择页使用终端备用屏幕 | 已接受；逐页切屏由 ADR-0021 恢复 |
| [ADR-0018](ADR-0018-reasoning-effort.md) | 思考强度：统一中性档位、按声明决定可用档位、适配器归一化 | 已接受；逐模型用户编辑见 ADR-0024；服务商级档位被 ADR-0025 取消 |
| [ADR-0019](ADR-0019-tui-visual-provider-page.md) | TUI 视觉风格与服务商页重构 | 部分被 ADR-0029 取代 |
| [ADR-0020](ADR-0020-tui-fullscreen-rendering.md) | TUI 全屏渲染模型 | 已接受；主界面备用屏幕与自管滚动被 ADR-0021 取代 |
| [ADR-0021](ADR-0021-tui-daily-usability.md) | TUI 日常可用性：全屏鼠标选中复制、--inline、/new、Markdown、输入编辑、Esc 中断、历史保留、思考折叠、系统提示重写 | 已接受 |
| [ADR-0022](ADR-0022-shell-selection.md) | shell 工具可选 shell（pwsh / Git Bash / cmd） | 已接受 |
| [ADR-0023](ADR-0023-image-input.md) | 图片输入：沿用 imageInput 能力位、附件落盘引用、按当前模型投影 | 已接受；第 1 节声明入口被 ADR-0024 取代 |
| [ADR-0024](ADR-0024-model-settings-editor.md) | 模型设置编辑页：逐模型用户覆盖取代 `/provider image` | 已接受；显式 none 规则被 ADR-0025 取代；协议字段见 ADR-0026 |
| [ADR-0025](ADR-0025-per-model-reasoning.md) | 模型能力来源：接入 models.dev，推理与档位只按模型声明 | 已接受 |
| [ADR-0026](ADR-0026-per-model-protocol.md) | 按模型选择协议：同一服务商下的模型按上游声明各走各的接口 | 已接受 |
| [ADR-0027](ADR-0027-edit-diagnostics-diff-display.md) | edit 未命中诊断与带行号的 diff 显示 | 已接受 |
| [ADR-0028](ADR-0028-session-task-list.md) | 会话任务清单工具与进度显示 | 已接受 |
| [ADR-0029](ADR-0029-tui-themes.md) | TUI 深浅主题与配色切换 | 已接受 |
| [ADR-0030](ADR-0030-dialog-settings-pages.md) | TUI 对话框式设置页 | 已接受 |
| [ADR-0031](ADR-0031-opencode-presets-responses.md) | OpenCode Zen / Go 预设、Responses 协议与会话标识请求头 | 已接受 |
| [ADR-0032](ADR-0032-ask-user-tool.md) | 向用户提问工具 | 已接受 |
| [ADR-0033](ADR-0033-web-fetch-file-refs.md) | 网页抓取工具与 `@文件` 引用 | 已接受 |
| [ADR-0034](ADR-0034-settings-layer.md) | 设置层与 `/settings` 页、默认模型与档位成对保存 | 已接受 |
| [ADR-0035](ADR-0035-apply-patch.md) | `apply_patch` 编辑工具与系统提示更新 | 已接受 |
| [ADR-0036](ADR-0036-smart-permissions.md) | 权限预设重排：guarded / smart / bypass 与安全审查 | 已接受 |
| [ADR-0037](ADR-0037-compaction-retention.md) | 压缩保留最近原文、可设置阈值与缓存友好的压缩请求 | 已接受 |
| [ADR-0038](ADR-0038-transcript-polish.md) | 界面打磨第一批：点击展开、对话节奏与会话标题、速度与用量条 | 已接受 |
| [ADR-0039](ADR-0039-welcome-provider-dialogs.md) | 空会话欢迎区与服务商页对话框化 | 已接受 |
| [ADR-0040](ADR-0040-model-roles.md) | 模型角色：子代理、看图与标题 | 已接受 |
| [ADR-0041](ADR-0041-checkpoints-rewind-fork.md) | 检查点、回退与会话分叉 | 已接受 |
| [ADR-0042](ADR-0042-provider-oauth.md) | 服务商账号登录：ChatGPT、Grok CLI 凭据与 OpenRouter | 已接受；Grok 自有登录被 ADR-0043 取代 |
| [ADR-0043](ADR-0043-grok-build-oauth.md) | Grok Build 账号登录 | 已接受 |
| [ADR-0044](ADR-0044-rpc-stdio.md) | RPC 第一版：stdio 上的 JSON-RPC，一个进程一个 Runtime | 已接受 |
| [ADR-0045](ADR-0045-fullscreen-page-shell.md) | 统一全屏页骨架：双栏布局、页面与对话框分层、页头/选中/底部统一、设置页逐项保存 | 已接受 |
| [ADR-0046](ADR-0046-desktop-tauri.md) | 桌面端第一版：Tauri 外壳逐行转发、一个项目一个 nctrn 后台（由 ADR-0051 改为单后台）、要求自装 Node（由 ADR-0050 改为随附）、React 前端经 RPC 驱动 | 已接受 |
| [ADR-0047](ADR-0047-mcp-settings.md) | MCP 设置管理：程序维护的 mcp.json、凭据库引用、连接探测与会话热更新 | 已接受 |
| [ADR-0048](ADR-0048-skills.md) | 技能：兼容 .claude/skills 与 .agents/skills、模型按需加载、设置页 | 已接受 |
| [ADR-0049](ADR-0049-external-agent-subagent.md) | 外部 agent 子代理：经 ACP 调用 omp、Codex 等命令行工具，task 新增 agent 字段，执行期请求进权限层 | 已接受 |
| [ADR-0050](ADR-0050-distribution.md) | 分发：npm 单文件包、桌面端随附 Node 与自动更新、草稿发布流水线 | 已接受 |
| [ADR-0051](ADR-0051-desktop-single-backend.md) | 桌面端改为单后台：一个 nctrn 后台服务所有项目，工作区随会话；切换会话立即生效 | 已接受 |
| [ADR-0052](ADR-0052-remote-web-client.md) | 远程网页客户端：自建中继、邀请制、端到端加密，同一后台服务多个客户端，复用桌面前端的手机网页 | 已接受（第 2 版）；远程只读观察与会话内受限读文件见 ADR-0084 |
| [ADR-0053](ADR-0053-usage-and-cost.md) | 用量统计与费用估算：pricing 增加缓存读写与分档、models.dev 取价、Runtime.usageStats、桌面用量页与 /cost | 已接受 |
| [ADR-0054](ADR-0054-provider-model-toggle.md) | 服务商与模型启停：停用即不可用、记在 settings.json、注册表盖不可用标记、桌面开关与 TUI 命令 | 已接受 |
| [ADR-0055](ADR-0055-retry-after-partial-stream.md) | 流式输出中途失败时丢弃部分输出并重发 | 已接受 |
| [ADR-0056](ADR-0056-session-notifications.md) | 会话通知：只在没看时提醒需要确认、出错与完成 | 已接受 |
| [ADR-0057](ADR-0057-reviewer-v2.md) | 安全审查第二版：smart 扩大送审范围、是非题、直接交人 | 已接受 |
| [ADR-0058](ADR-0058-subagent-profiles.md) | 子代理档位：按任务选择模型、强度和工具集上限 | 已接受 |
| [ADR-0059](ADR-0059-android-app.md) | 安卓 App：Tauri 套壳、后台常驻连接、本地通知 | 已接受 |
| [ADR-0060](ADR-0060-desktop-side-panel.md) | 桌面端右侧面板：变更、文件、终端、内置浏览器、子代理，标题栏会话概览 | 已接受；手机侧边栏见 ADR-0084 |
| [ADR-0061](ADR-0061-gemini-protocol.md) | Gemini 协议、思考签名回传与按模型的接口地址 | 已接受 |
| [ADR-0062](ADR-0062-magpie-agent-plugin.md) | Magpie Agent 插件与只读接入层 `magpie.json`（单文件写入、`external-file` 网关 key、完整模型 id） | 已接受 |
| [ADR-0063](ADR-0063-loop-guard.md) | 重复调用保护与修剪不足时升级摘要 | 已接受 |
| [ADR-0064](ADR-0064-scheduled-tasks.md) | 定时任务：桌面端后台调度、无人值守非交互、每次运行一个会话 | 已接受 |
| [ADR-0065](ADR-0065-compaction-per-request.md) | 长 Turn 内可以多次压缩：配额按两次模型请求之间计 | 已接受 |
| [ADR-0066](ADR-0066-prune-limit.md) | 大窗口模型的修剪绝对上限（默认 200k） | 已接受 |
| [ADR-0067](ADR-0067-mcp-tool-search.md) | MCP 工具按需加载：搜索 + 代理调用 | 已接受 |
| [ADR-0068](ADR-0068-grants-management.md) | 授权管理：设置页查看与撤销项目授权、桌面端信任入口、工具行「已授权」、手机只能收紧 | 已接受 |
| [ADR-0069](ADR-0069-session-rename-title-sidecar.md) | 用户改名与会话标题旁路文件：日志为事实来源，列表有界读取 | 已接受 |
| [ADR-0070](ADR-0070-steer-and-queue-input.md) | 运行中插话与输入排队：安全点消费、待发列表、done 后接续 | 已接受 |

| [ADR-0071](ADR-0071-mcp-availability-notes.md) | MCP 服务器不可用时告诉模型：Turn 边界持久环境说明 | 已接受 |

| [ADR-0072](ADR-0072-file-attachments.md) | 任意文件附件、大段粘贴转附件、提问回答附文件 | 已接受 |
| [ADR-0073](ADR-0073-background-subagents.md) | 后台子代理：只读准入、启动即返回、结果作为待发输入交付 | 已接受 |
| [ADR-0074](ADR-0074-mcp-server-for-outside-agents.md) | 对外 MCP 接口：外部 agent 经桌面后台驱动会话 | 已接受 |
| [ADR-0075](ADR-0075-worktree-isolation.md) | 后台子代理的工作树隔离：副本与分支、并回工具、保留与清理 | 已接受 |
| [ADR-0076](ADR-0076-work-modes.md) | 四种执行方式：追问需求、目标模式、计划模式、多代理攻坚 | 已接受 |
| [ADR-0077](ADR-0077-cross-session-search.md) | 桌面端跨会话搜索：无索引流式扫描、复用回退折叠、连接内新查询取代旧查询、仅限本机桌面端 | 已接受 |
| [ADR-0078](ADR-0078-browser-settings.md) | 桌面端设置里独立的「浏览器」页：模型操作网页开关、回复链接打开方式、浏览数据清除、下载位置 | 已接受 |
| [ADR-0079](ADR-0079-branch-switch.md) | 桌面端状态栏切换分支 | 已接受 |
| [ADR-0080](ADR-0080-session-archive.md) | 会话归档 | 已接受 |
| [ADR-0081](ADR-0081-session-worktree-switch.md) | 会话切换工作树 | 已接受 |
| [ADR-0082](ADR-0082-computer-use.md) | 电脑操控 | 已接受 |
| [ADR-0083](ADR-0083-background-shell.md) | 后台命令 | 已接受 |
| [ADR-0084](ADR-0084-phone-side-panel.md) | 手机侧边栏：右抽屉总览、只读子视图与远程只读方法 | 已接受 |
| [ADR-0085](ADR-0085-new-session-branch-picker.md) | 新会话页选择分支与工作树 | 已接受 |
| [ADR-0086](ADR-0086-mcp-steer-boundary.md) | 用户插话作为 MCP 边界 | 已接受 |
| [ADR-0087](ADR-0087-lan-direct.md) | 远程访问的局域网直连（安卓 App） | 已接受 |
| [ADR-0088](ADR-0088-inline-html.md) | 回复内嵌页面（`render_html` 与隔离空壳沙箱） | 已接受 |
| [ADR-0089](ADR-0089-ensemble.md) | Ensemble 执行方式：指挥（Maestro，`@maestro`）、常驻成员与共享留言板 | 已接受 |
| [ADR-0090](ADR-0090-image-downscale-tiles.md) | 图片自动缩小与长图切段 | 已接受 |
| [ADR-0091](ADR-0091-subagent-permission-forward.md) | 一次性内置子代理权限确认向父会话转发 | 已接受 |
| [ADR-0092](ADR-0092-desktop-redesign-workbench.md) | 桌面端界面改版（工作台方向） | 已接受 |
| [ADR-0093](ADR-0093-appearance-theme-presets.md) | 外观主题预设、桌面内容宽度与手机配色同步 | 已接受 |
| [ADR-0094](ADR-0094-custom-themes.md) | 自定义主题：单面三色 OKLCH 推算、双面卡片、导入导出与手机缓存同步 | 已接受 |
| [ADR-0095](ADR-0095-session-notes-board-read.md) | 会话笔记与合奏留言板查询（`note_write` 增删与 `pinResult` 补注、`ensemble_read` 过滤翻页与成员名单） | 已接受 |
| [ADR-0096](ADR-0096-hook-context-and-plugins.md) | Hook 上下文注入（`SessionStart` / `UserPromptSubmit` / `SubagentStart`、`hook.context` 与 `hookContext` section）与第二期插件兼容设计 | 已接受 |
| [ADR-0097](ADR-0097-suites.md) | 长期工作流「组曲 / Suite」：常驻指挥 + 线程 + 总览（先行抽出 `resident` 常驻子会话共享层） | 已接受 |
| [ADR-0098](ADR-0098-memory.md) | 长期记忆（全局 / 项目 / 组曲三层范围、`memory` 上下文段、记忆工具、开关与 Runtime / RPC） | 已接受 |
| [ADR-0099](ADR-0099-top-level-session-readonly-observe.md) | 顶层会话只读快照观察与手机端按需唤醒（`session.observe` / `session.observeAttachment`、免取锁回放与 `afterSeq` 无损升级） | 已接受 |
| [ADR-0100](ADR-0100-native-plugins.md) | Nocturne 自有插件（`.nocturne-plugin` 清单、内置与本地目录安装、插件 MCP 服务器与 9 点位 Hook）与内置文档插件（Word、表格、演示、PDF，LibreOffice + UNO；插件 MCP 按需启动） | 已接受 |
| [ADR-0101](ADR-0101-mcp-apps-host.md) | MCP Apps 宿主：插件 `ui://` 页面在桌面端右侧面板显示，`ui.surfaces` 清单、页面调用工具只放行只读、复用 `nct-sandbox` 隔离 | 已接受 |
| [ADR-0102](ADR-0102-file-open-system-apps.md) | 「文件」标签用系统建议的应用打开：`list_file_apps` / `open_file_with_app` 直接调 Shell COM（独立 STA 线程、每次重查、只读不改关联），脚本类沿用 ADR-0046 不列系统应用 | 已接受 |
| [ADR-0103](ADR-0103-remote-channel-compression.md) | 远程通道压缩：电脑→手机下行共享 `deflate-raw` 流、`initialize` 能力协商与流式上限保护 | 已接受 |
| [ADR-0104](ADR-0104-orphan-process-watchdog.md) | 主进程被强杀后的子进程清理：Core 按需看门狗、管道 EOF 触发、登记 stdio MCP 与后台命令、桌面端不加嵌套 Job | 已接受 |
| [ADR-0105](ADR-0105-plugin-subagents.md) | 插件定义子代理：原生插件清单 `agents` 目录、`<插件>:<子代理>` 档位 id、用户侧模型覆盖、固定提示词后追加角色说明、工具池交集收窄与四文档插件 `visual-judge` | 已接受 |
| [ADR-0106](ADR-0106-command-rule-from-confirm.md) | 确认卡片里把命令改成规则：`Grant.match: "pattern"` 项目模式授权、`ruleSuggestion`、校验与预填纯函数、桌面确认表单与授权页「命令规则」 | 已接受 |
| [ADR-0107](ADR-0107-conversation-find-and-turn-nav.md) | 会话内搜索与按轮跳转（桌面端）：`Ctrl+F` 浮层、CSS Custom Highlight、共用虚拟化跳转函数、右侧轮次导航与 `Alt+↑/↓` | 已接受 |
| [ADR-0108](ADR-0108-project-subagents.md) | 项目级子代理定义（`.nocturne/agents`、`.claude/agents`）：不要求项目信任、Claude 工具名映射与 description 截断、`project:<名字>` 档位与只读界面 | 已接受 |
| [ADR-0109](ADR-0109-page-versions.md) | 页面版本与右侧面板（`render_html` `page`/`edits`/`display`、版本派生视图、桌面面板标签与手机全屏版本切换） | 已接受 |
| [ADR-0110](ADR-0110-macos-desktop.md) | Apple Silicon 桌面端、系统窗口、登录 shell、WKWebView 隔离与发布门槛 | 已接受 |
| [ADR-0111](ADR-0111-page-storage-and-model.md) | 页面存数据与调用模型 | 已接受 |
| [ADR-0112](ADR-0112-page-cdn.md) | 回复页面从 cdnjs 加载资源 | 已接受 |
| [ADR-0113](ADR-0113-page-comments.md) | 面板页面上直接评论（沙箱空壳评论层、圆点与弹窗、无文字元素局部截图、`message.user.pageComments` 与英文 `<page-comments>` 提示块） | 已接受 |
| [ADR-0114](ADR-0114-project-page-library.md) | 项目页面库（共用项目键、来源派生 `origin`、跨会话聚合与旁路缓存、桌面侧栏「页面」入口、`list_pages` 与 `render_html` 跨会话接着改、同项目面板页面只读放行） | 已接受 |
| [ADR-0115](ADR-0115-page-comment-threads.md) | 面板评论即时发送、跨版本讨论串、回复与解决 | 已接受 |
| [ADR-0116](ADR-0116-quote-reply.md) | 选中对话文字引用回复（桌面选中浮出「回复」、输入框引用列表、`message.user.quotes` 与首部引用块、已发消息引用与跳回高亮、TUI/CLI 弱色 `> ` 显示） | 已接受 |
| [ADR-0117](ADR-0117-decision-model.md) | 决策模型（`decisionModel` 独立配置 Gemini Decisions / Jev、`permission.reviewer` 新增 `backend: "decision"`、旧 Jev 原子迁移与凭据迁库、桌面与 TUI 设置页改造） | 已接受 |
| [ADR-0118](ADR-0118-subdir-instructions.md) | 子目录 AGENTS.md 按需加载、日志快照与摘要补注 | 已接受 |
| [ADR-0119](ADR-0119-goal-check.md) | `/goal` 完成时独立抽查工具证据与清单覆盖 | 已接受 |
| [ADR-0120](ADR-0120-acp-agent-stdio.md) | 通过 `nctrn acp` 让外部宿主运行 Nocturne（ACP Agent stdio 服务端与会话级宿主 MCP 注入） | 已接受 |
| [ADR-0121](ADR-0121-managed-worktree-retention.md) | 托管工作树的保留、清理与恢复 | 提议（补记 0.67.0 实现） |
| [ADR-0122](ADR-0122-project-memory-browser.md) | 设置页按项目浏览与删除记忆（其他项目摘要在总览返回、项目子页、删除位置与焦点规则） | 已接受 |
| [ADR-0123](ADR-0123-desktop-manual-compaction-feedback.md) | 桌面会话中的手动压缩反馈（提交 `/compact` 即刻清草稿与就地秒表计时、保护新草稿、合入摘要回执、停止/失败收束与按会话归属） | 已接受 |
| [ADR-0124](ADR-0124-file-reference-context-menu.md) | Windows 桌面会话文件引用右键菜单（五项顺序、「打开方式 ›」前三推荐应用与原生 `SHOpenWithDialog` 选择器、目录与工作区外及可执行保护） | 已接受 |
| [ADR-0125](ADR-0125-open-artifact-replaces-cadenza.md) | 用 Open Artifact 替换华彩（第一批清退 `/cadenza` 与 `render_html` 面板创建/更新，保留聊天内嵌图表与历史只读查看；第二批接入 Open Artifact） | 已接受 |
| [ADR-0126](ADR-0126-conversation-math.md) | 聊天正文中的数学公式（KaTeX 本地资产按需加载、四种定界符的 marked tokenizer、`render` 直建 DOM 不放宽 CSP） | 已接受 |
| [ADR-0127](ADR-0127-acp-capability-roadmap.md) | ACP 能力分期：派单选模型与思考档位、跨进程恢复、宿主提问、附件与进度、外部 agent 续派 | 已接受 |
| [ADR-0128](ADR-0128-stable-streaming-markdown.md) | 会话输出的阅读稳定性（2026-12-04 修订：助手正文整条显示，跟随最新时停在末尾，交接保留阅读位置与选区） | 已接受 |
| [ADR-0129](ADR-0129-markdown-local-file-links.md) | 会话 Markdown 链接引用本地文件（保留标题样式、复用 `session.resolveFiles` 与文件引用打开/右键菜单边界、拦截非本地与危险 URI） | 已接受 |
| [ADR-0130](ADR-0130-external-agents-settings.md) | 桌面设置将「外部 Agent」独立，首版接入 Claude Code（一键发现 CLI、准备受管适配器、真实握手后保存启用） | 已接受 |
| [ADR-0131](ADR-0131-ensemble-overview-board.md) | 合奏概览、常驻搜索与留言筛选（指挥维护的目标/检查点/工作线/任务、`ensemble_overview` 增量工具、留言板常驻搜索与来自/发给筛选） | 已接受 |
| [ADR-0132](ADR-0132-external-agents-batch1.md) | 外部 Agent 第一批配方（Codex、opencode、Pi、Oh My Pi、Antigravity；原生/适配器两类声明式区分、名称冲突保留规则、认证引导原文引用） | 已接受 |
| [ADR-0133](ADR-0133-context-recall.md) | 压缩后回读原文与摘要规则 | 已接受 |
| [ADR-0134](ADR-0134-artifacts-library.md) | Artifacts 卡片网格、缩略图与缓存、主区查看器及覆盖主区页面内容宽度（`--w-page`），修订 ADR-0114 第 4 节、ADR-0125 与 ADR-0093 | 已接受 |
| [ADR-0135](ADR-0135-macos-universal.md) | macOS 通用桌面安装包、随附 Node、更新清单与双架构冒烟 | 已接受 |
| [ADR-0136](ADR-0136-session-dispatch-tools.md) | 会话间派发：内置会话工具与完成唤醒 | 已接受 |
| [ADR-0137](ADR-0137-code-mode.md) | Code Mode（实验）：`execute` 工具在 WebAssembly 隔离的 QuickJS 中运行代码调用工具，嵌套调用走完整执行管线并以 `parentCallId` 标注 | 已接受 |
| [ADR-0138](ADR-0138-external-agent-sessions.md) | Antigravity 外部 agent 会话 | 已接受 |
| [ADR-0139](ADR-0139-quiet-tool-errors.md) | 隐藏模型可自行纠正的工具报错 | 已接受 |
| [ADR-0140](ADR-0140-artifact-sharing-site.md) | 经 Open Artifact 站点分享作品 | 已接受 |
| [ADR-0141](ADR-0141-settings-cards-accent.md) | 设置页分组卡片、工作台强调色与控件约束 | 已接受 |
| [ADR-0142](ADR-0142-desktop-session-switch.md) | 桌面会话切换与历史视图缓存 | 已接受 |
| [ADR-0143](ADR-0143-desktop-conversation-entry-rendering.md) | 桌面主对话复用条目渲染 | 已接受 |
| [ADR-0144](ADR-0144-session-search-cache.md) | 会话搜索 worker、正文缓存与两批结果，修订 ADR-0077（2026-12-19 修订：助理到点输入不进正文） | 已接受 |
| [ADR-0145](ADR-0145-plugin-marketplace.md) | 插件市场与 Claude Code 插件兼容扩展（http MCP、MCP OAuth、命令、子代理、工具 Hook），修订 ADR-0047、ADR-0100、ADR-0105 | 已接受 |
| [ADR-0147](ADR-0147-assistant.md) | 助理：常驻对话、按本轮来源判定交互与记忆写入、定时检查、提醒与主动通知 | 已接受 |
| [ADR-0148](ADR-0148-session-import.md) | 从 Claude Code 和 Codex 导入会话为 Nocturne 会话 | 已接受 |
| [ADR-0149](ADR-0149-google-connection.md) | 内置 Google 登录：Gmail 与日历的统一客户端、权限范围、逐次确认与审核 | 已接受 |
| [ADR-0150](ADR-0150-open-artifacts-upgrade.md) | Open Artifact 升级到 0.34.1：新包名、作品链接、目录搬迁、模型可用的动作、Windows 退出时停止 daemon | 已接受 |
| [ADR-0151](ADR-0151-choose-options.md) | 界面方案的选择与对照：两个工具、固定页面、沙箱预览、提交送回会话与气泡全文 | 已接受 |
| [ADR-0152](ADR-0152-choose-options-phone.md) | 手机上选择与核对界面方案：手机自己的界面、三个远程接口、与桌面共用提交记录 | 已接受 |
| [ADR-0153](ADR-0153-assistant-antigravity.md) | 助理使用 Antigravity 的模型：选择条件、跨类型切换与一次性接续、说明与工具、专用空目录，修订 ADR-0138、ADR-0147 | 提议（暂缓） |
| [ADR-0154](ADR-0154-pull-request-status.md) | 在会话概览里显示 PR 和 CI 状态：PR 的两个来源、菜单、合并后自动归档、用本机 `gh` 查询 | 已接受 |
| [ADR-0155](ADR-0155-user-browser-extension.md) | 操作用户自己的 Chrome 和 Edge：自己的扩展加原生消息、与内置浏览器共用网页操作逻辑、按网站询问（`site`）、设置页「我的浏览器」 | 已接受 |
| [ADR-0156](ADR-0156-assistant-memory.md) | 助理的长期记忆：空闲时自动整理并附原话、折叠旧轮次、聊天用摘要、派活带用户原话，修订 ADR-0098 对助理「不自动抽取」的决定 | 已接受 |

状态取值：`提议`（等待确认）、`已接受`、`已废弃`、`被 ADR-xxxx 取代`。已接受的 ADR 不修改正文；改变决定时新增 ADR 并更新旧 ADR 的状态。

## 模板

```markdown
# ADR-xxxx：标题

- 状态：提议
- 日期：YYYY-MM-DD

## 背景
需要做决定的原因与约束。

## 决定
决定了什么。

## 后果
正面与负面影响，以及由此带来的约束。

## 备选方案
考虑过但没有采用的方案，以及理由。
```
