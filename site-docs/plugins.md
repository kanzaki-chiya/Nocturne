# 插件

Nocturne 支持内置、本地和市场插件，也可以只读接入本机已安装的 Codex 与 Claude Code 插件。Nocturne 不会修改 `~/.codex` 或 `~/.claude` 下的任何文件。

## 从市场安装

1. 打开「设置 → 插件 → 市场」，从市场下拉菜单选择「添加市场…」，输入 `owner/repo`、Git 地址或本地目录。
2. 搜索插件，点「安装」。新安装的插件不会自动运行。在详情打开开关、核对权限；如有必填配置，填好后启用。之后可通过详情「⋯ → 配置」修改。敏感值只存入系统凭据后端。
3. 点「刷新」检查版本；打开超过一天未刷新的市场也会检查。看到「可更新」后，在详情「⋯ → 更新到 …」手动更新，内容更改后需重新确认。
4. 卸载单个插件用详情「⋯ → 卸载」；移除整个市场用市场下拉里的「移除当前市场…」，确认框会列出一起卸载的插件。

桌面端和手机网页可在 `/` 补全的「插件」组或「＋ › 插件」选择已启用、允许手动调用的插件技能。输入框和消息用插件图标与名字显示调用。同名技能用插件的显示名，其余显示技能名。

## 来源与发现

打开「设置」→「插件」时，Nocturne 按来源分组列出已发现的插件：

- **内置**：随 Nocturne 桌面安装包或 `nctrn` npm 包分发的插件，位于发行包自带的 `plugins/<name>/` 目录，使用 `.nocturne-plugin/plugin.json` 清单，标识为 `nocturne:<name>@builtin`。
- **Nocturne（本地安装）**：位于 `~/.nocturne/plugins/installed/local/<name>/<version>/` 的插件，标识为 `nocturne:<name>@local`；优先读取 `.nocturne-plugin/plugin.json`，不存在时依次回退 `.codex-plugin/plugin.json`、`.claude-plugin/plugin.json`。
- **Codex**：只读解析 `$CODEX_HOME/config.toml`（默认 `~/.codex/config.toml`）中 `[plugins."<name>@<marketplace>"]` 且 `enabled = true` 的条目，并在 `$CODEX_HOME/plugins/cache/<marketplace>/<name>/` 下选取活跃版本（存在 `local` 时优先，否则按版本号取最新），读取 `.codex-plugin/plugin.json` 或 `.claude-plugin/plugin.json`。
- **Claude Code**：只读解析 `$CLAUDE_CONFIG_DIR/plugins/installed_plugins.json`（默认 `~/.claude/plugins/installed_plugins.json`）中 `scope` 为 `"user"` 的安装路径与 `settings.json` 中 `enabledPlugins[id] === true` 的条目，读取 `.claude-plugin/plugin.json`（缺失时按默认布局尝试 `hooks/hooks.json` 与 `skills/`）。

同一插件在不同宿主同时存在时互相独立，各自单独启停。Codex 系统市场（`openai-bundled`、`openai-primary-runtime`）中的插件，以及解析后既无受支持 Hook、又无技能、也无受支持 MCP 服务器和子代理的插件会被跳过，不列出也不加载。

## 自有清单格式

自有插件在插件根目录下放置 `.nocturne-plugin/plugin.json`：

- `name` 只允许小写字母、数字和连字符；可选字段包括 `version`、`description`、`skills`、`agents`、`hooks`、`mcpServers`、`ui` 与 `interface`（`displayName`、`composerIcon`、`logo` 等）。
- 清单内的相对路径必须以 `./` 开头且解析后不得越出插件根目录。
- 插件图标优先取 `interface.composerIcon`，回退 `interface.logo`（仅接受插件目录内不超过 64 KB 的 png / jpg / webp / svg）。

### 插件子代理定义（`agents`）

自有清单可声明可选的 `agents` 字段指向插件根目录内的相对目录（例如 `"agents": "./agents"`），目录下每个 `*.md` 文件定义一个子代理：

- **frontmatter 字段**：
  - `name`（必填）：小写字母、数字和连字符，最长 32 字符，不能为 `default`；生效后的档位 id 为 `<插件 name>:<子代理 name>`（如 `pptx:visual-judge`）。
  - `description`（必填）：一句话说明何时选用；超过 300 字符时整条跳过并记警告，不截断。
  - `tools`（可选）：字符串数组，列 Nocturne 工具名（支持 `mcp__<server>__<tool>`），运行时只收窄工具池。
  - `effort`（可选）：思考档位（`off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`）；实际运行时按所选模型支持范围就近降档。
  - 其他字段（含 `model`）一律忽略并记警告；插件不能替用户指定模型。
- **正文（必填）**：该子代理的角色说明，非空且最长 10,000 字符；运行时追加在 Nocturne 固定子代理提示词之后并注明来源插件，不替换固定提示词。
- 单个 `.md` 解析或校验失败只会跳过该文件并记入警告，不影响同一插件的技能、Hook、MCP 服务器和其他有效子代理。Codex 与 Claude Code 兼容插件里的 agent 文件暂不读取。

## 启用与信任

- 内置分组包括 [Word、电子表格、演示文档和 PDF](documents.md)、插件创建器，以及提供 Google 登录时的 [Gmail 和 Google 日历](#gmail-与-google-日历)。
- **内置插件**：随 Nocturne 版本分发，默认开启且不做整目录指纹确认；关闭后在 `~/.nocturne/plugins.json` 记录 `{ "enabled": false }`，再开启时恢复。
- **其他插件（本地安装、Codex、Claude Code）**：默认不启用；打开开关前会弹出确认对话框，列出将运行的 Hook、技能、MCP 服务器及不运行项。启用状态与整目录 SHA-256 指纹保存在 `~/.nocturne/plugins.json`，不写入 `config.json`。含符号链接或非普通文件/目录的插件会校验失败并禁止启用。
- **文件变化后重新确认**：每次会话打开与刷新插件列表都会重新计算非内置插件的整目录指纹。若文件被修改或校验失败，状态变为「已更改」，其 Hook 停止运行、技能与 MCP 服务器立即移除，并在会话打开时发出警告；重新确认启用后恢复。
- **生效时机**：插件启停后，技能与 MCP 服务器在空闲会话立即更新（运行中会话在 Turn 边界应用），Hook 对之后打开的会话生效。

## Gmail 与 Google 日历

在桌面端「设置 › 插件 › 内置」找到 Gmail 或 Google 日历，点「登录」。读过数据用途后点「继续」，在浏览器里选择要授予的权限。两者分别登录。自行编译的版本没有这两个插件。

- Gmail 可以搜索和阅读邮件、查看标签和草稿、写草稿、发送和回复邮件。不能删除邮件或更改邮箱设置。
- Google 日历可以列出日历、查询日程、建议时间、新建、修改或删除日程、回复邀请。

可用操作取决于授权范围。读取默认放行，每次写入都要先核对内容并确认。Google 可能再问一次。发送超时后先检查已发送邮件，避免重复发送。

关闭开关会保留登录，重新开启后可继续使用。在已登录插件的「更多」菜单点「退出登录」会删除该服务在本机的令牌。要同时撤销 Google 端的访问权限，请在 [Google 账号的第三方应用页面](https://myaccount.google.com/connections) 移除 Nocturne。

### 删除对话记录

退出登录不会清除对话。归档也会保留原文。要删除本机对话记录，请先退出 Nocturne，在数据目录（默认 `~/.nocturne`）的 `sessions` 下按会话 ID 核对并删除对应的 `<会话 ID>.jsonl` 文件。这会移除整段对话。若内容还保存在分叉会话或备份中，需要分别清理。

## 安装、试用与卸载

- **安装本地插件**：打开「设置」→「插件」，点右上角「更多」→「安装插件…」，选择包含插件清单的本地文件夹。安装完成后会自动进入该插件详情页，新装插件默认关闭，打开开关并确认后生效。重新安装同名插件会用新副本替换旧版本；如果该插件原本已启用且内容有变化，状态会变为「已更改」，需要在详情页右上角「更多」中点「重新确认」（或重新打开开关）后再次启用。
- **立即试用**：在已启用插件的详情页中，如果该插件包含可直接调用的技能，右侧会显示「立即试用」。点击后会在当前工作区新开会话、关闭设置页，并在输入框中预填 `/<技能名> `，你可以接着补充需求再发送；如果插件包含多个可用技能，会先弹出列表供选择。
- **卸载本地插件**：打开本地安装插件的详情页，点右上角「更多」→「卸载」，在弹出的确认框中再次点「卸载」即可移除插件。内置插件以及来自 Codex、Claude Code 的插件不支持在 Nocturne 内卸载；卸载不会删除该插件保存的数据目录。

## 创建插件

Nocturne 内置了「插件创建器」（`plugin-creator`，默认开启），用于辅助编写和校验 Nocturne 自有插件：

1. 打开「设置」→「插件」，点击右上角「创建插件」（或在任意会话输入框输入 `/plugin-creator `）；该按钮会新开会话并预填 `/plugin-creator `，不会自动发送。若已关闭「插件创建器」，按钮会呈禁用状态。
2. 描述插件需要实现的能力与一个具体的试用例子，模型会在工作区（默认 `<工作区>/plugins/<name>/`）编写 `.nocturne-plugin/plugin.json` 及所需的技能、Hook 或 MCP 服务器配置（stdio 或流式 HTTP）。
3. 模型会调用只读工具 `check_plugin`（与「安装插件…」共用同一套安装前校验规则）确认插件可安装且无错误，并做当前环境能执行的自测。
4. 源码完成后，模型不会自动安装插件或修改 `plugins.json`；请按模型给出的路径，在「设置」→「插件」点「安装插件…」选择插件根目录安装，打开开关确认启用后即可试用。更新已有插件时提高清单 `version` 再重新选择同一目录安装，状态变为「已更改」后在详情页「更多」中点「重新确认」即可生效。

## Hook

- **自有清单（`.nocturne-plugin/plugin.json`）**：支持 Nocturne 全部 9 个 Hook 事件点（含 `PreToolUse`、`PermissionRequest`、`PostToolUse`、`TurnStart`、`TurnEnd`、`UserPromptSubmit`、`SessionStart`、`SubagentStart`、`SessionEnd`），输入、输出、超时与执行方式与配置文件 Hook 一致（`PreToolUse` 无 `allow`，仅 `PermissionRequest` 可放宽 `ask`）。子进程运行在最小白名单环境，叠加 `PLUGIN_ROOT`、`PLUGIN_DATA`，命令和参数中的 `${PLUGIN_ROOT}`、`${PLUGIN_DATA}` 按字符串单次替换。
- **兼容清单（Codex / Claude Code 来源及本地兼容清单）**：仅接入以下 4 个点位：

| 点位 | 触发范围 | 作用 |
|---|---|---|
| `SessionStart` | 仅父会话 | 会话新建、恢复、分叉首次打开及压缩后注入上下文 |
| `UserPromptSubmit` | 仅父会话 | 用户提交输入时注入上下文或拦截本次输入 |
| `SubagentStart` | 仅子会话 | 子代理启动前注入上下文 |
| `SessionEnd` | 仅父会话 | 会话结束时运行清理钩子 |

插件 Hook 均在最小白名单环境变量下执行，可使用插件根目录与 Nocturne 分配的数据目录（`~/.nocturne/plugins/data/<name>-<marketplace>`），不读写 `~/.codex` 或 `~/.claude` 运行时数据目录。

## MCP 服务器

插件详情中的 HTTP 服务器显示「需要登录」时，可直接在该行登录；退出登录在对应服务器的「更多」菜单中。

插件可在清单的 `mcpServers` 字段声明 MCP 服务器（内联对象或指向 `{ "mcpServers": { ... } }` 的 `./` 相对路径），省略时读取插件根目录的 `.mcp.json`（若存在）：

- 本地和市场安装的插件支持 **stdio** 与 **流式 HTTP**。
- `command`、`args`、`env` 中的 `${PLUGIN_ROOT}`、`${PLUGIN_DATA}`、`${NOCTURNE_NODE}` 按字符串单次替换，其中 `${NOCTURNE_NODE}` 指向当前运行 Nocturne 的 Node 可执行文件。
- 插件不能声明 `{ stored: true }` 凭据引用。
- 服务器 id 与用户、项目或 `mcp.json` 中的服务器同名时，配置文件优先，插件条目跳过并发出告警。
- 工具名、权限主体（`mcp <server>/<tool>`）、按需加载、重连与输出预算与普通 MCP 服务器相同；插件自带的服务器在「设置 › 插件」的插件详情里查看和启停，已启用插件的服务器同时列在「设置 › MCP」的「来自插件」分组（见 [MCP](mcp.md)）。

## 插件面板

部分插件带有右侧面板页面，可在「设置 › 插件」的插件详情「面板」分组里查看插件提供的面板名称。桌面端可通过以下方式打开：

- **对话中的工具调用**：模型调用关联了面板的插件工具后，右侧面板会自动打开并切到对应标签，显示本次调用的结果。
- **点击文件引用**：当「默认打开方式」为「Nocturne 面板」时，点击对话中扩展名与插件面板匹配的文件引用，会在右侧面板中打开对应面板查看。

内置的四个文档插件（Word 文档、电子表格、演示文档、PDF）均带有文档查看器面板：

- 让模型创建、修改文档或直接说「打开」「给我看看」某份文档时，模型可调用 `show_in_viewer` 在右侧面板中打开查看器；再次修改后重新调用会在同一标签内刷新内容。
- 当「默认打开方式」为「Nocturne 面板」时，点击对话中 `.docx`、`.doc`、`.odt`、`.rtf`、`.xlsx`、`.xls`、`.ods`、`.pptx`、`.ppt`、`.odp`、`.pdf` 文件引用，也会自动在右侧面板对应的文档查看器中打开。
- 查看 `.pdf` 文档不依赖外部软件；查看 Word、电子表格、演示文档需要本机安装 [LibreOffice](https://www.libreoffice.org/download/)，由插件自动转换为 PDF 后在查看器中显示。

## 插件技能的优先级

已启用且未变化的插件所含技能目录（清单 `skills` 字段或默认 `skills/`）会作为用户级来源排在 `skills.extraDirs` 之后，**优先级最低**：任何用户技能或项目技能同名时都会覆盖插件技能。插件停用或变为「已更改」后，其技能立即从可用列表中移除。详见 [技能](skills.md)。

## 不支持的内容

以下内容在 Nocturne 中不会运行（确认框与插件详情会列出跳过原因）：

- **兼容清单的工具与权限点位**：如 `PreToolUse`、`PermissionRequest`、`PostToolUse` 等（标为「不支持的点位」）。
- **非命令型 Hook 与其他 MCP 传输**：`prompt`、`agent`、`mcp_tool` 等非 `command` 类型 Hook，以及 `sse` / `ws` MCP 服务器。
- **异步 Hook**：`async: true` 的条目（标为「异步」）。
- **不安全的配置替换**：shell 形式的 Hook 命令和 MCP `headersHelper` 不接受 `${user_config.*}`；插件 MCP 不能声明 `{ stored: true }`。
- **自定义命令与兼容插件子代理**：不支持 `commands/`、`modules`、band、statusline 等宿主界面扩展，也不读取 Codex / Claude Code 兼容插件中的子代理定义。
