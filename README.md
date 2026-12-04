# Nocturne

**项目主页**：<https://nocturne.koxia.cn/> · **用户文档**：<https://nocturne.koxia.cn/docs/> · **下载安装**：[GitHub Releases](https://github.com/kanzaki-chiya/Nocturne/releases)

Nocturne 是在本地代码仓库里工作的编程助手。你可以用自然语言让它阅读和搜索代码、修改文件、运行命令与测试；所有操作都受你设定的权限约束，对话过程和每一次文件改动都保存在本地，支持恢复、整轮撤销、回退与分叉。

它提供三种使用方式，**共用同一套本地会话、服务商与权限配置**：

- **桌面版（Windows x64、macOS Apple Silicon 和 Intel）**：左侧按项目组织会话并设有 Artifacts 作品库，右侧面板可查看文件、Diff 变更、终端、网页、子代理状态和 Open Artifact 编辑器；内置可视化设置页。
- **终端 (`nctrn`)**：在项目目录直接启动，支持全屏终端界面（TUI）、普通屏幕模式、逐行模式、单次命令执行，以及通过 `nctrn acp` 接入外部 ACP 宿主。
- **手机远程控制**：通过端到端加密中继在手机浏览器上继续电脑里的会话、审批权限或发送新任务。

---

## 快速开始

### 方式一：桌面版（推荐）

1. 前往 [GitHub Releases](https://github.com/kanzaki-chiya/Nocturne/releases) 下载安装包。安装包内置了 Node.js 运行时，无需额外配置环境。
   - **Windows x64**：下载 `Nocturne_<版本>_x64-setup.exe` 并运行，不需要管理员权限。安装包暂未做代码签名，若 Windows SmartScreen 弹出提示，点击「更多信息」→「仍要运行」即可。
   - **macOS（Apple Silicon 和 Intel，macOS 14 或更新）**：下载 `Nocturne_<版本>_universal.dmg`，打开后把 Nocturne 拖进「应用程序」。安装包没有 Apple 开发者签名。第一次打开时系统提示无法验证、没有打开，到「系统设置 › 隐私与安全性」页面底部点「仍要打开」，再确认一次即可。
2. 打开 Nocturne，进入左下角 **「设置 › 服务商」**（见[连接服务商](https://nocturne.koxia.cn/docs/providers/)）：
   - 可以登录 **ChatGPT**、**Grok** 账号，读取本机 **Grok CLI** 登录凭据，或通过浏览器授权 **OpenRouter**；
   - 也可以添加任意 OpenAI 兼容、Anthropic、Gemini 或内置的 OpenCode Zen / Go 服务商并填入 API Key（密钥保存在系统安全凭据库中，不写明文配置）。
3. 在左侧点击新建会话，选择一个本地项目文件夹（或直接开始普通对话），即可开始提问和改代码。

### 方式二：命令行 (`nctrn`)

需要 **Node.js 24.16** 或更高版本。

1. 从 [GitHub Releases](https://github.com/kanzaki-chiya/Nocturne/releases) 下载 `nctrn-<版本>.tgz` 并全局安装：
   ```sh
   npm install -g ./nctrn-<版本>.tgz
   ```
2. 首次运行向导配置服务商与模型：
   ```sh
   nctrn setup
   ```
3. 进入你的代码仓库目录，启动交互界面：
   ```sh
   cd /path/to/your-repo
   nctrn
   ```

---

## 日常使用

### 对话与代码改动

- **引用文件、对话文字与添加附件**：输入 `@` 可搜索并附带仓库内的文件；桌面端在消息内选中文字后点「回复」可引用追问，点击输入框左下角回形针按钮或直接粘贴、拖入图片（PNG、JPEG、GIF、WebP）与任意文件（粘贴满 32 KB 的长文本会自动转为文件附件，见[第一个会话](https://nocturne.koxia.cn/docs/first-session/#提问-引用文件与发图)）。
- **数学公式**：回复中的 `$…$`、`\(…\)`、`$$…$$` 与 `\[…\]` 会自动排版显示，复制消息仍保留原始 Markdown（见[查看思考、代码定位与改动](https://nocturne.koxia.cn/docs/first-session/#查看思考-代码定位与改动)）。
- **执行方式**：在消息前加上 `/grill-me`（追问需求）、`/plan`（只读探索并出计划，批准后再实施）、`/goal`（设定交付清单并自动核对推进，可在设置中开启完成时独立「目标核对」）、`/fugue`（拆分子任务交后台子代理并行执行）、`/ensemble`（组建合奏，由指挥派活与验收、常驻成员在留言板协作并通过「概览」跟进进度）或 `/artifact`（创建可独立编辑与导出的 Open Artifact 作品），按对应方式推进任务（见[执行方式](https://nocturne.koxia.cn/docs/work-modes/)）。
- **运行中插话与排队**：模型执行期间可以继续发送消息，选择立即插话调整方向，或放入待发队列在当前回合结束后自动接续（见[排队和插话](https://nocturne.koxia.cn/docs/queue/)）。
- **改动卡片与整轮撤销**：每一轮修改过文件后，对话中会生成一张改动卡片，列出增删行数与涉及的文件；点击卡片右上角的「↶ 撤销」即可还原该轮修改的文件（见[撤销本轮文件改动](https://nocturne.koxia.cn/docs/first-session/#撤销本轮文件改动)）。
- **回退与分叉**（见[回退和分叉](https://nocturne.koxia.cn/docs/rewind/)）：
  - **回退（Rewind）**：回到之前的某条消息重新发送，可选择是否同时还原之后产生的文件修改。
  - **分叉（Fork）**：从任意历史消息切出一条新会话，尝试不同的实现方案而不影响原对话。终端、桌面端和手机远程都支持分叉。
- **自动压缩上下文与子目录约定**：长对话接近上下文预算时会自动压缩（运行中 `/compact` 会在本轮结束后执行），压缩后模型仍可回读本会话原话、报错与工具输出。在仓库子目录放置 `AGENTS.md` 写明目录约定，模型访问该目录时会自动读取并在压缩后保留（见[上下文和用量](https://nocturne.koxia.cn/docs/context/#自动与手动压缩)）。

### 桌面版工作区

桌面版右侧配有跟随当前会话的工作区面板（点击标题栏按钮或按 `Ctrl+B` 开关，见[右侧面板](https://nocturne.koxia.cn/docs/panels/)）：

- **文件**：按 `Ctrl+P` 搜索文件名，只读预览并带语法高亮；点击回答里提到的代码路径（如 `src/index.ts:42`）或带标题的本地文件链接会直接打开并跳到对应行，Windows 上右键文件引用可选择打开、打开方式、在资源管理器中显示或复制路径。
- **变更**：查看本会话每一轮改动的完整 Diff 和目录树统计。
- **终端**：按 `` Ctrl+` `` 打开，工作目录自动设为当前项目，切换会话不会中断正在运行的进程。
- **浏览器**：可打开网址或预览本地 HTML 文件。在「设置 › 浏览器」中开启「模型操作网页」后，Agent 可以在专属标签页中打开网页、截图和点击操作；遇到需要登录的页面，可点击「接管」手动登录，完成后再交还给 Agent。
- **子代理**：点击工具调用行上的「在面板中查看」，可查看子代理的思考过程、工具调用和输出。
- **Open Artifact 与 Artifacts**：通过 `/artifact` 或自然语言创建的 Design、Page、Slides 等作品可在右侧面板编辑、发评论和导出，左栏 `Artifacts` 以缩略图网格汇集各项目作品，点开即可查看或回到原对话。若部署了自有 Open Artifact 站点，在「设置 › 连接 › Open Artifact」连接后，即可在编辑器的「分享」面板发布、调整访问范围或取消发布（见[图表、Open Artifact 与 Artifacts](https://nocturne.koxia.cn/docs/panels/#图表-open-artifact-与-artifacts)）。
- **跨会话搜索**：点击左栏「搜索」或按 `Ctrl+K`（macOS 为 `Cmd+K`），可在「全部」、「会话」、「项目」、「设计」和「定时任务」中搜索会话标题、消息正文、工具输出、项目及定时任务，并直接跳转到命中位置（见[第一个会话](https://nocturne.koxia.cn/docs/first-session/#打开项目或开始对话)）。
- **切换和新建分支**：点击对话标题行右侧（或新会话页输入框下方）的分支名可搜索并切换 Git 分支，输入不存在的分支名可从当前提交新建并切换（见[切换 Git 分支](https://nocturne.koxia.cn/docs/context/#桌面端切换-git-分支)）。
- **会话归档**：在侧栏右键点击会话可选择「归档」；在「设置 › 已归档的会话」中可搜索、查看或恢复已归档会话（见[归档和恢复会话](https://nocturne.koxia.cn/docs/first-session/#归档和恢复会话)）。
- **外观与用量**：在「设置 › 外观」中可切换内置主题或自定义主题，并设置内容宽度、界面字体、代码字体与字号；在「设置 › 用量」可按时间范围查看热力图、费用构成及按模型排序明细（见[配置参考](https://nocturne.koxia.cn/docs/config/#文件位置与职责)与[跨会话用量统计](https://nocturne.koxia.cn/docs/context/#跨会话用量统计)）。
- **通知与定时任务**：当后台会话需要确认、报错停止或长任务完成时，会发送系统通知（可在「设置 › 常规」调整）；支持在「定时任务」中配置按日、按周、间隔或 Cron 自动运行的无人值守任务（见[定时任务](https://nocturne.koxia.cn/docs/schedule/)）。

### 终端命令行 (`nctrn`)

在项目目录下运行（见[TUI 和命令行](https://nocturne.koxia.cn/docs/tui-cli/)）：

```sh
nctrn                              # 默认全屏终端界面（TUI）
nctrn --inline                     # 普通屏幕模式，保留终端原生滚动与搜索
nctrn --cli                        # 传统逐行命令行模式
nctrn -p "概述这个仓库的结构"       # 单次执行并输出结果后退出
nctrn -c                           # 继续当前目录最近一次会话
nctrn --resume <会话 ID>            # 恢复指定会话
nctrn --sessions                   # 列出历史会话及 ID
nctrn acp                          # 启动 ACP Agent 服务端，接入 Paseo 等外部宿主
```

**常用斜杠命令**（在对话输入框中直接使用）：

| 命令 | 作用 |
|---|---|
| `/grill-me` / `/plan` / `/goal` / `/fugue` / `/ensemble` / `/artifact` | 按追问需求、计划模式、目标模式、多代理攻坚、合奏或 Open Artifact 推进任务 |
| `/artifact list` / `/artifact open` | 在终端列出当前项目的 Open Artifact 作品并在本机浏览器打开 |
| `/model` | 切换当前模型 |
| `/effort` | 切换思考深度档位（如 `low` / `medium` / `high`） |
| `/preset` | 切换权限预设 |
| `/provider` | 管理服务商、登录账号或修正单个模型的能力声明 |
| `/rewind` / `/fork` | 回退到历史消息（可撤销文件修改） / 从历史消息分叉新会话 |
| `/compact` / `/context` | 手动压缩上下文 / 查看当前上下文各部分占比 |
| `/cost` | 查看本会话 Token 用量与预估费用 |
| `/mcp` | 查看 MCP 服务器连接状态 |
| `/shell` | 查看或切换命令执行 Shell（PowerShell / Git Bash / cmd 等） |
| `/settings` / `/theme` | 修改默认权限、安全审查小模型与界面配色主题 |
| `/resume` / `/exit` | 切换到其他会话 / 退出 |

> **TUI 快捷操作**：鼠标滚轮翻阅历史，拖动选中文字松开即复制；`Ctrl+O` 展开或收起思考过程；`Alt+V` 粘贴剪贴板中的图片或文件。

### 手机远程控制

电脑保持运行时，可以通过手机浏览器连接并操作桌面端会话（见[手机远程](https://nocturne.koxia.cn/docs/remote/)）：

1. 获取中继邀请码，或按 [中继自建指南](apps/relay/deploy/README.md) 部署自己的中继服务。
2. 在桌面端打开 **「设置 › 远程」** 填入邀请完成登记，点击 **「配对新手机」**。
3. 用手机相机扫描二维码（或粘贴配对链接）并确认设备名即可完成配对。
   - **iOS 提示**：建议通过 Safari 分享菜单「添加到主屏幕」以获得完整界面并支持推送通知；由于 iOS 主屏幕应用与 Safari 存储隔离，添加到主屏幕后请在新图标打开的应用内重新粘贴一次配对链接。

手机端支持新建会话、发送文字与图片/文件、`@` 引用文件、审批权限、查看每轮代码改动、切换模型与权限预设、执行斜杠命令以及回退/分叉。所有会话内容均在电脑与手机之间**端到端加密**，中继服务器无法解密。

---

## 模型、权限与扩展

### 服务商与模型

- **多协议原生支持**：支持 OpenAI 兼容、Anthropic、OpenAI Responses 和 Google Gemini 原生协议。
- **能力自动识别**：自动从上游接口与 [models.dev](https://models.dev) 获取模型的上下文窗口、思考能力与视觉支持；也可在服务商页针对单个模型手动修正（完全离线环境可在配置中设 `"modelsDev": false` 使用内置快照）。
- **配合 Magpie 使用**：如果使用 [Magpie](https://usemagpie.ai) 管理本机订阅账号与 API 网关，可通过仓库内的 [`packaging/magpie-plugin`](packaging/magpie-plugin/README.md) 插件接入，断开后自动还原，不影响 Nocturne 原有配置。

### 权限控制

所有工具调用均经过权限层判定。你可以通过输入框左下方的按钮或 `/preset` 切换六档权限预设（见[权限模式](https://nocturne.koxia.cn/docs/permissions/)）：

| 预设 | 行为说明 |
|---|---|
| `read-only` | 仅允许读取和搜索代码，禁止任何文件修改与命令执行 |
| `default` | 只读操作自动放行；修改文件、运行非常规命令、联网等操作需你确认 |
| `auto-edit` | 在 `default` 基础上自动允许工作区内的文件修改 |
| `smart` | 除只读操作外，先交由独立的安全审查器（可配置决策模型或小模型）判断风险，确认无风险时放行，无法确定时交由你确认 |
| `guarded` | 自动放行工作区内的文件读写与常规命令，仅拦截高风险操作与工作区外写入 |
| `bypass` | 放开工作区外写入与内建风险提示（仍保留敏感凭据保护与你显式配置的拒绝规则） |

当某个操作需要审批时，你可以选择**允许一次**、**本会话允许**、**本项目允许**或**拒绝**（软件授权确认与子代理运行期间的确认另提供**始终允许**）；运行中切换权限预设或批准子代理确认也会立即对子代理生效。

### 子代理、会话派活与外部 Agent

- **子代理档位**：主模型可以把独立子任务（如代码检索、模块修改）委派给子代理处理。内置 `default` 档位默认跟随当前会话或使用 `modelRoles.task` 指定的模型；你也可以在「设置 › 子代理」（或配置 `subagents.profiles`）中添加自定义档位，分别指定模型、思考档位、默认超时和工具集上限（见[子代理](https://nocturne.koxia.cn/docs/subagents/#配置子代理档位-profiles)）。
- **会话之间派活**：顶层会话可直接新建会话或给已有会话发消息、读取最近几轮、中断它以及代为回答提问与确认。对方完成或等待确认时结果会自动回到发起会话，且新会话权限预设不高于发起方（见[对外提供 MCP 服务](https://nocturne.koxia.cn/docs/mcp/#对外提供-mcp-服务-nctrn-mcp)）。
- **外部 Agent 与 Antigravity**：在桌面端「设置 › 外部 Agent」可一键接入本机已安装的 Claude Code、Codex、opencode、Pi、Oh My Pi 与 Antigravity，自动完成连接准备与验证。启用 Antigravity 后，还可在桌面端直接选其模型开会话、运行中插话、回答提问，并在「上下文用量」和设置详情按模型组查看剩余额度与重置时间（见[外部 Agent](https://nocturne.koxia.cn/docs/outside-agents/)）。
- **接入外部 ACP 宿主 (`nctrn acp`)**：运行 `nctrn acp` 可让 Paseo 等外部宿主启动 Nocturne 进行多轮对话、切换模型与思考档位、发送图片与文本、审批权限并在重启后恢复会话（见[外部 Agent](https://nocturne.koxia.cn/docs/outside-agents/#在外部宿主-如-paseo-中运行-nocturne-nctrn-acp)与[TUI 和命令行](https://nocturne.koxia.cn/docs/tui-cli/#子命令)）。

### Git 与工作树

- **切换工作树**：主会话可调用 `switch_worktree` 切换到同一 Git 仓库中已存在的其他工作树；切换后相对路径、命令执行、分支读取、文件面板、新开终端以及子代理工作树隔离的基准目录均跟随新工作树，而项目配置、信任与授权仍沿用原项目目录（见[切换工作树](https://nocturne.koxia.cn/docs/context/#切换工作树)）。
- **Git 与工作树管理**：在桌面端「设置 › Git」可配置自动分支前缀、推送与 PR 偏好、提交与 PR 指引以及 `/review` 呈现方式。在「设置 › 工作树」可按项目置顶、清理工作树（清理前保存可恢复快照），并分别设置新会话与子代理的工作树根目录（见[配置参考](https://nocturne.koxia.cn/docs/config/#config-json-常用字段)）。

### 记忆、MCP、Skills 与 Hooks

- **长期记忆**：自动跨会话记住偏好、纠正过的做法与项目约束，按全局与项目分开存放；在桌面端「设置 › 记忆」可查看各项目路径、浏览正文并逐条删除或清空（见[记忆](https://nocturne.koxia.cn/docs/memory/)）。

- **Agent Skills**：自动发现项目或用户目录下（`.agents/skills`、`.claude/skills`）的技能包，既可由模型按需加载，也能用 `/技能名 参数` 直接调用（见[技能](https://nocturne.koxia.cn/docs/skills/)）。
- **MCP 服务器**：在「设置 › MCP」中添加本地命令行（`stdio`）或远程 HTTP MCP 服务器以扩展工具；也可运行 `nctrn mcp` 将正在运行的桌面端作为 MCP 服务器暴露给 Claude Code、Cursor 等外部工具调用（见[MCP](https://nocturne.koxia.cn/docs/mcp/)）。
- **Hooks**：支持在特定生命周期事件（如工具调用前 `PreToolUse`、回合结束 `TurnEnd`）触发自定义本地脚本。

---

## 进阶配置与开发

绝大多数设置可以直接通过桌面端「设置」或终端 `nctrn setup`、`/settings`、`/provider` 完成，无需手写配置文件（见[配置参考](https://nocturne.koxia.cn/docs/config/)）。

如果你需要手写配置、在团队仓库中共享项目级权限规则，或使用环境变量启动：

- **配置文件位置**：用户级配置位于 `~/.nocturne/config.json`（可通过 `NOCTURNE_HOME` 环境变量更改目录），项目级配置位于仓库下的 `.nocturne/config.json`。程序自动维护的数据（服务商向导、MCP、设置等）保存在各自独立的 JSON 文件中，不会覆盖你手写的 `config.json`。
- **项目配置信任**：克隆他人仓库时，仓库内的 `.nocturne/config.json` 默认不受信任（只能收紧权限，不能替换模型或启动 MCP / Hook）。确认安全后可在仓库目录运行 `nctrn trust` 信任，或用 `nctrn untrust` 撤销。
- **网络代理**：代理环境下设置 `HTTPS_PROXY`（如 `http://127.0.0.1:7897`）、`HTTP_PROXY` 或 `NO_PROXY` 环境变量即可自动生效。
- **环境变量直连**：不使用配置向导时，也可以直接设置 `NOCTURNE_API_KEY`、`NOCTURNE_BASE_URL` 和 `NOCTURNE_MODEL` 启动 `nctrn`。
- **完整配置 Schema 与架构文档**：见 [文档索引 (`docs/README.md`)](docs/README.md) 与 [配置说明 (`docs/architecture/config.md`)](docs/architecture/config.md)。

### 从源码构建

需要 **Node.js ≥ 24.16** 与 **pnpm 11.24.0**：

```sh
git clone https://github.com/kanzaki-chiya/Nocturne.git
cd Nocturne
pnpm install --frozen-lockfile
pnpm build

# 将源码构建出的 nctrn 链接为全局命令（后续拉取新代码只需重新 pnpm build）
cd apps/cli
npm link
nctrn --version
```

卸载源码链接：`npm unlink -g @nocturne/cli`。

## 许可证

本项目基于 [GNU GPL v3.0](LICENSE) 开源。
