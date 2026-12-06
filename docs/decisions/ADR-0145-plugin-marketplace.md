# ADR-0145：插件市场与 Claude Code 插件兼容扩展

- 状态：已接受
- 日期：2026-12-06
- 相关：[ADR-0096](ADR-0096-hook-context-and-plugins.md)（读取 Codex / Claude Code 已装插件）、[ADR-0100](ADR-0100-native-plugins.md)（自有插件、本地目录安装）、[ADR-0105](ADR-0105-plugin-subagents.md)（插件子代理）、[ADR-0108](ADR-0108-project-subagents.md)（Claude Code 工具名映射）、[ADR-0048](ADR-0048-skills.md)、[ADR-0047](ADR-0047-mcp-settings.md)、[architecture/hooks.md](../architecture/hooks.md)、[architecture/mcp.md](../architecture/mcp.md)、[architecture/skills.md](../architecture/skills.md)

## 背景

ADR-0100 第 3 节写明「git 地址、市场清单安装：后续另立 ADR，复用同一套启用与指纹规则」。现在插件只有三个来源：内置、本地目录安装、只读 Codex / Claude Code 已装插件。用户要从网上找插件，只能先用别的工具装好，或者自己下载目录再「安装插件…」。

市场装进来的主要是 Claude Code 插件。2026-12-06 在本机统计 Anthropic 官方市场 `anthropics/claude-plugins-official`（`marketplace.json` 共 316 个条目，其中 57 个的源码就在仓库内可直接统计）：

- 条目来源：`url` 161、`git-subdir` 99、仓库内相对路径 55、`command` 1。
- 57 个仓库内插件的组成：`skills/` 21、`.mcp.json` 15（服务器共 15 个，stdio 9、http 6）、`commands/` 14、清单 `lspServers` 12、`agents/` 10、`hooks/` 8、`userConfig` 2。
- Hook 事件出现次数：`Stop` 4、`SessionStart` 4、`PostToolUse` 3、`UserPromptSubmit` 3、`PreToolUse` 2、`PostToolUseFailure` 2、`PermissionRequest` 1，其余各 1。
- 6 个 http 服务器里只有 `github` 带 `headers`，其余 5 个（context7、gitlab、linear 等）不带请求头，需登录的走 OAuth。

按现有兼容范围（技能、4 个上下文类 Hook、stdio MCP），斜杠命令、子代理、工具类 Hook、http MCP 都接不上，相当一部分插件装上后只剩部分功能。所以本 ADR 把市场和兼容扩展一起定，按成本从低到高分期。

格式依据：

- Claude Code：[plugin-marketplaces](https://code.claude.com/docs/en/plugin-marketplaces)、[plugins-reference](https://code.claude.com/docs/en/plugins-reference)、[sub-agents](https://code.claude.com/docs/en/sub-agents)，以及本机官方市场的 `marketplace.json`。
- Codex：本机 `~/.codex/plugins/sources/*/.agents/plugins/marketplace.json` 样本，顶层 `name`、`interface`、`plugins`，条目 `source` 为 `{ "source": "local", "path": "./plugins/<name>" }`，另有 `policy`、`category`。Codex 其他来源类型未见样本，不支持。

## 决定

### 1. 市场

- **市场就是一个目录或仓库**，根目录有以下任一清单即可：
  - Claude Code：`.claude-plugin/marketplace.json`（`name`、`owner`、`plugins` 必填）；
  - Codex：`.agents/plugins/marketplace.json`。
  - 两者都有时用 Claude Code 的。
- **添加方式**：「设置 › 插件 › 市场」里填 `owner/repo`（GitHub 简写）、git 地址或本地目录。添加时拉取一次并校验清单，失败不保存。
- **存放**：`<NOCTURNE_HOME>/plugins/marketplaces/<市场名>/`（市场仓库副本）与 `<NOCTURNE_HOME>/plugins/marketplaces.json`（来源、上次刷新时间、上次提交）。市场名取清单 `name`，只允许小写字母、数字、连字符；`builtin`、`local` 保留；与已添加市场重名时拒绝。
- **不预置市场**。Nocturne 自己的官方目录以后也只是这样一个仓库，届时另行决定是否预置。
- **刷新**：手动「刷新」，或打开市场页时距上次刷新超过 24 小时自动拉取一次。刷新只更新目录，不动已安装插件。
- **删除市场**：同时卸载从该市场安装的插件（按 ADR-0100 卸载规则），删除前确认并列出受影响插件。

### 2. 条目来源与下载

- 支持的 `source`：
  - 字符串相对路径（Claude Code）或 `{ "source": "local", "path" }`（Codex）：从市场副本内复制。Claude Code 的 `.` 表示市场根目录；声明 `metadata.pluginRoot` 时，单段裸名从该目录解析，`./` 路径仍从市场根解析。其余来源路径必须以 `./` 开头。所有路径均不得含 `..` 路径段、不得为绝对路径，解析符号链接后仍须位于市场根内。
  - `{ "source": "github", "repo", "ref"?, "sha"? }`。
  - `{ "source": "url", "url", "ref"?, "sha"? }`：任意 git 地址。
  - `{ "source": "git-subdir", "url", "path", "ref"?, "sha"? }`：`url` 可为 `owner/repo`。
- 不支持：`archive`、`npm`、`command`（安装时在本机执行命令，越过权限层）。列表里仍显示，详情页安装按钮置灰并以 `title` 给原因。
- **下载**：本机有 `git` 时浅克隆（有 `sha` 时检出到该提交）；没有 `git` 时只支持 GitHub 来源，改为下载 GitHub 归档解压。`url` / `git-subdir` 指向非 GitHub 地址且无 `git` 时，安装按钮置灰。下载走入口 `configureEnvProxy()` 的全局代理。
- **安装**：下载到临时目录 → 定位插件根 → 用 `checkLocalPluginDirectory`（ADR-0100 修订）同一套规则校验 → 复制到 `<NOCTURNE_HOME>/plugins/installed/<市场名>/<name>/`（跳过 `.git` 与符号链接）→ 记入 `plugins.json`，状态 `off`。插件标识 `nocturne:<name>@<市场名>`。
- **条目字段**：无 `plugin.json` 时条目即清单，其中的 `mcpServers`、`lspServers`、`userConfig`、`channels` 生效（能否运行另受本期支持范围限制）。有 `plugin.json` 时以它为清单，忽略条目的这四项。`strict` 只管 `commands`、`agents`、`skills`、`hooks`、`outputStyles`、`themes`：默认 `true` 时追加，唯独 `hooks` 按事件替换 matcher；`false` 时只要有 `plugin.json` 且条目声明六项之一，即冲突、不安装。

### 3. 更新

- 刷新市场后，已安装插件的条目版本或提交与本地不同时，插件页显示可更新。由用户点「更新」，不做后台自动更新。
- 更新按同名重装（ADR-0100 修订「同名重装」）原子替换；内容变化后整目录指纹不一致，状态变为 `changed`，用户重新启用才生效。`PLUGIN_DATA` 保留。
- 版本比较：插件 `version` 优先（与 Claude Code 一致，清单 `version` 覆盖条目 `version`）；都没有时比较提交。

### 4. 信任与权限

- 市场来源与本地目录安装同等对待：安装后 `off`，启用时记录整目录指纹，内容变了为 `changed`。
- 自有清单（`.nocturne-plugin`）的市场插件可用全部 9 个 Hook 点，其 `PermissionRequest` 可 `allow`，与 ADR-0100 对本地安装第三方插件的规则一致。
- 兼容清单（Claude Code / Codex）的插件按本 ADR 第 5 节分期扩展，任何一期都不接受兼容插件的 `allow`。

### 5. Claude Code 插件兼容扩展（分期）

以下各期只作用于经 Nocturne 安装的兼容清单插件（市场或本地目录）；只读 Codex / Claude Code 已装插件的范围不变（ADR-0096），除非另有说明。

#### 5.1 第一期：http MCP 与 `userConfig`

- 兼容清单与自有清单都接 `type: "http"` 的 MCP 服务器，走现有 Streamable HTTP 客户端（mcp.md），`url`、`headers` 中的 `${CLAUDE_PLUGIN_ROOT}`、`${PLUGIN_ROOT}` 等变量单次替换。`sse`、`ws` 仍跳过并记入 `unsupported`。
- **OAuth**：修订 ADR-0047「仍不做：OAuth」，对所有 HTTP MCP 服务器生效（插件、用户 `mcp.json`、设置页添加的都算），不只插件。
  - 给 SDK 1.30.0 的 `StreamableHTTPClientTransport` 传 `authProvider`（实现 SDK 的 `OAuthClientProvider`）：服务器返回 401 并给出授权服务器元数据时，走发现 → 动态客户端注册（服务器支持时）→ PKCE 授权码流程。
  - 回调用本机回环地址，与 ADR-0042 服务商登录共用回环监听与打开浏览器的实现；桌面端打开系统浏览器，TUI / CLI 打印地址。手机端与远程客户端不能发起登录，只显示「需在电脑上登录」状态。
  - 令牌、刷新令牌、注册得到的客户端信息存系统凭据后端，键 `mcp-oauth/<serverId>/…`；凭据后端不可用时不能登录。刷新令牌失效后状态回到需要登录，不自动弹浏览器。
  - 登录由用户在 MCP 设置页或插件详情里点「登录」发起；会话里服务器启动时遇到需要登录，只把状态置为 `auth_required` 并发一次警告，不自动打开浏览器。
  - 服务器不支持动态客户端注册、又没有预先注册的客户端时，登录失败并保留 `auth_required`；不提供手填 client id 的入口（以后需要再议）。
- `auth_required` 状态在插件详情与 MCP 设置页显示为不可用，旁边是「登录」按钮。
- **`userConfig`**：按 Claude Code 规范读取（`type` 为 `string`/`number`/`boolean`/`directory`/`file`，`title`、`description`、`required`、`default`、`options`、`multiple`、`sensitive`、`min`/`max`）。
  - 启用插件时若有 `required` 且无值的项，先弹填写对话框，填完才启用；之后可在插件详情里修改。
  - `sensitive` 值存系统凭据后端，键 `plugin/<插件标识>/<KEY>`；其余存 `plugins.json`。凭据后端不可用时 `sensitive` 项无法保存，插件不能启用。
  - `userConfig` 声明按 §2 选择，不从条目覆盖已有清单。MCP `command`、`args`、`env`、`url`、`headers` 以及 exec 形式 Hook 的 `args` 可替换 `${user_config.KEY}`（包括 `sensitive`），exec 的可执行文件名不替换。shell 形式 Hook 命令或 MCP `headersHelper` 引用 `${user_config.*}` 时该组件记为 `unsupported`，不执行。Hook 子进程导出 `CLAUDE_PLUGIN_OPTION_<KEY 大写>`。技能与子代理正文只替换非 `sensitive` 值，`sensitive` 值替换为占位符；本期不新增兼容子代理。
  - 修改 `userConfig` 不改变插件指纹，不需要重新启用；已打开会话在下一个 Turn 边界按 MCP 热更新规则重连。
- 自有清单同样可以声明 `userConfig`，规则相同。

#### 5.2 第二期：斜杠命令

- 读取兼容插件的 `commands/`（默认目录，递归 `*.md`）或清单 `commands`（路径、路径数组或对象映射，对象映射支持 `source` 与 `content`），作为插件技能来源中的命令文件（`layout: "file"`），解析、参数替换、忽略字段与不执行 `` !`cmd` `` 的规则与现有命令文件完全相同（skills.md、ADR-0048）。
- 对象映射里的 `description`、`argumentHint` 对应命令前言的 `description`、`argument-hint`；`model`、`allowedTools` 记为忽略字段。
- 命名与去重规则与插件技能相同；只读的 Codex / Claude Code 已装插件同样接入（命令只是提示词，不扩大执行面）。

#### 5.3 第三期：子代理

- 读取兼容插件的 `agents/`（Claude Code 规则：递归，子目录计入名字）或清单 `agents`（`.md` 文件路径或数组），按 ADR-0105 的规则进入子代理选择表，档位 id `<插件 name>:<子代理名>`（子目录以 `:` 连接）。
- 解析规则与 Claude Code 工具名映射表沿用 [ADR-0108](ADR-0108-project-subagents.md)「`.claude/agents/*.md`」一节（`tools` / `disallowedTools` 的字符串与数组写法、`effort`、忽略字段合并成一条警告、正文上限），不另立映射表。
- 与 ADR-0108 的差别只在 `description`：按 ADR-0105 插件子代理规则，超过 300 字符整条跳过。`name` 含大写时转小写后再校验。
- 只读的 Codex / Claude Code 已装插件同样接入（修订 ADR-0105「范围边界」）。

#### 5.4 第四期：工具类 Hook（只收紧、只反馈）

- 兼容插件新增接入 `PreToolUse`、`PostToolUse`，以及 `PostToolUseFailure`（映射到 `PostToolUse`，仅失败结果）。
- `matcher` 中的 Claude 工具名按 ADR-0108 映射表换成 Nocturne 工具名后再匹配；`mcp__<server>__<tool>` 原样匹配；换不出的名字该条目永不匹配。
- 输入：stdin 按 Claude Code 格式提供 `tool_name`（Claude 名，换不回时给 Nocturne 名）、`tool_input`（Nocturne 输入原样，不做字段名转换）。
- 输出映射：
  - `PreToolUse`：`hookSpecificOutput.permissionDecision` 为 `deny` → `deny`，`ask` → `ask`，`allow` → 无意见（忽略并记诊断）；`updatedInput` 不接受（字段名不对应）。
  - `PostToolUse`：`hookSpecificOutput.additionalContext` 与 `decision: "block"` 的 `reason` → `feedback`。
- `PermissionRequest`、`Stop` 及其他事件仍不接。只读的 Codex / Claude Code 已装插件同样接入本期，因为只能收紧。

### 6. 界面

- 「设置 › 插件」新增「市场」分页：顶部市场选择与「添加市场…」「刷新」；列表按分类显示插件卡片（图标、名称、说明、已安装标记）；搜索按名称与说明过滤。
- 插件详情：在现有详情页（ADR-0100 修订第三期）基础上加「安装」「更新」「卸载」，以及 `userConfig` 填写入口。各节只列可用的部分；不可用的组件（LSP、`sse` MCP、不支持的来源等）不单独成节，在计数旁以 `title` 给原因。
- 不加说明文字、空状态解说或提示条。

### 7. Runtime 与 RPC

- 新增 `listMarketplaces`、`addMarketplace({ source })`、`refreshMarketplace({ name })`、`removeMarketplace({ name })`、`listMarketplacePlugins({ name })`、`installMarketplacePlugin({ marketplace, name })`、`updatePlugin({ id })`、`setPluginConfig({ id, values })`。
- 均不加入远程白名单（与 ADR-0100 安装、卸载一致）；手机端只读。
- `PluginOverview` 增加 `source`（`builtin` / `local` / `marketplace` / `codex` / `claude`）、`updateAvailable`、`userConfig`（字段定义与是否已填，不含 `sensitive` 值）。

### 8. 明确不做

- LSP 服务器（`lspServers` / `.lsp.json`）、输出样式、主题、monitors、workflows、`bin/` 加入 PATH、`channels`。
- `archive`、`npm`、`command` 来源；插件 `dependencies` 自动安装（缺依赖时详情页列出，不自动装）。
- `sse` / `ws` 传输、`.mcpb` / `.dxt` 包、MCP OAuth 的手填客户端 id。
- 兼容插件的 `allow`（任何点位）与 `updatedInput`。
- 后台自动更新、Claude Code 的组织托管市场设置。

## 分期

1. 市场（第 1–4、6、7 节）与第 5.1 期的 http MCP、`userConfig`。
1b. 第 5.1 期的 MCP OAuth（单独一轮，作为 ADR-0047 修订同步写进 mcp.md）。
2. 第 5.2 期：斜杠命令。
3. 第 5.3 期：子代理。
4. 第 5.4 期：工具类 Hook。

每期单独实现、验收、合并。

## 后果

- 用户可以在 Nocturne 里浏览、安装、更新 Claude Code 与 Codex 格式的插件，不再依赖先用别的工具安装。
- 安装面扩大到网络来源，但启用仍是显式操作、指纹不变才生效，兼容插件始终不能放宽权限。
- 新增 `plugins/marketplaces/` 目录与 `marketplaces.json`；凭据后端多一类键 `plugin/<id>/<KEY>`。
- MCP OAuth 落地后，需要登录的远程 MCP（插件自带的和用户自己配的）都能用；不支持动态客户端注册的服务器仍不可用。

## 备选方案

- **只做 Nocturne 自有市场格式**：没有现成插件，等于从零建生态。
- **只认 Codex 格式**：本机样本只见 `local` 来源，覆盖面远小于 Claude Code 官方市场。
- **安装后默认启用**（Claude Code `defaultEnabled` 默认 `true`）：跳过显式启用与指纹记录，与 ADR-0096、ADR-0100 的信任模型冲突。
- **兼容插件的 `PreToolUse` `allow` 也接**：与 hooks.md 第 3 节「PreToolUse 没有 allow」冲突，理由同 ADR-0096 备选方案。
- **支持 `command` 来源**：安装时在本机执行任意命令，且不经权限层。

## 修订：第一期市场安装与兼容规则

- §2 的目标目录保留 ADR-0100 的版本层：`installed/<市场名>/<name>/<version>/`，没有版本时用来源提交的前 12 位。
- §2 依照 [Marketplace reference](https://code.claude.com/docs/en/plugins/marketplace-reference#entry-and-plugin-json) 区分清单缺失与存在时的六字段合并规则，并支持 `.` 与 `metadata.pluginRoot` 下的裸名，不放宽真实路径包含检查。
- §5.1 依照 [Manifest reference](https://code.claude.com/docs/en/plugins/manifest-reference#user-configuration) 区分 exec 参数与传给 shell 的命令；市场安装不扩大只读宿主插件的兼容范围。

## 修订：第一期 1b，HTTP MCP 登录

SDK 1.30.0 的 transport 收到 401 后默认调用 `auth()`，可能在通知客户端之前就完成动态注册。§5.1 将两条路径分离：启动、探测和重连只能发现元数据或静默刷新；只有用户主动登录才允许注册、监听回环并发起 PKCE。`invalid_grant` 删除令牌，不转入交互授权。

依照 [2025-11-25 授权规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)，授权前要求服务端元数据明确声明 S256。授权和令牌请求必须带 `resource`：有受保护资源元数据时校验其中的 `resource` 同源且路径涵盖目标服务器，无元数据的兼容回退使用目标服务器 canonical URI，不省略。存储与客户端入口见 [mcp.md](../architecture/mcp.md#http-登录)。
