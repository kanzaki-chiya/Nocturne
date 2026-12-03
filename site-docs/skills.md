# 技能

技能（Skill）是一组按需加载的提示词与支持文件。每个技能是一个包含 `SKILL.md` 的子目录：会话启动时只将技能名与简短描述放入系统提示词，真正用到时才读取 `SKILL.md` 正文。

## 技能放在哪

Nocturne 按以下顺序扫描技能目录，同名技能以**项目级优先于用户级**为准：

1. **用户级（「用户」分组）**：
   - `~/.nocturne/skills/<name>/SKILL.md`
   - `~/.agents/skills/<name>/SKILL.md`（兼容目录，默认开启）
   - `~/.claude/skills/<name>/SKILL.md`（兼容目录，默认开启）
   - `config.json` 中 `skills.extraDirs` 指定的附加目录
   - 已启用且未变化插件的技能目录排在 `extraDirs` 之后，优先级最低（同名用户或项目技能优先），详见 [插件](plugins.md)
2. **项目级（「项目」分组，从当前工作目录向工作区根目录逐级查找）**：
   - `.nocturne/skills/<name>/SKILL.md`
   - `.agents/skills/<name>/SKILL.md`
   - `.claude/skills/<name>/SKILL.md`

如果不需要扫描 `.agents/skills` 或 `.claude/skills`，可在 `config.json` 中将 `skills.sources.agents` 或 `skills.sources.claude` 设为 `false`。

### 从本地文件夹导入技能

1. 在桌面端打开「设置」→「技能」，点击右上角「更多」→「导入技能…」（还没有技能时直接点「导入技能…」）。
2. 在弹窗的「导入到」中选择「用户技能」或「当前工作区」，点击「选择文件夹…」选中包含 `SKILL.md` 的文件夹（或包含多个技能子目录的上级文件夹）。
3. 预检列表会显示每个候选技能的大小与状态；若目标目录已存在同名技能，可在「改名」、「覆盖」、「跳过」之间切换。确认后点击底部的导入按钮完成复制。

## `SKILL.md` 格式

`SKILL.md` 顶部必须有闭合的 YAML 前言（`---`），常用字段如下：

```markdown
---
name: code-review
description: 审查当前分支改动并列出潜在缺陷
when_to_use: 当用户要求做代码审查或检查 PR 时使用
argument-hint: "[文件或分支]"
user-invocable: true
disable-model-invocation: false
---

请按以下步骤审查代码（参数：$ARGUMENTS）：
1. ...
```

- `name`：技能名称（省略时取目录名）。
- `description` 与 `when_to_use`：告诉模型何时调用该技能。
- `argument-hint`：斜杠命令补全时显示的参数提示。
- `user-invocable`：设为 `false` 时不在 `/` 补全菜单中显示，仅供模型调用（显示为「只限模型」）。
- `disable-model-invocation`：设为 `true` 时不注入模型目录，仅允许用户通过 `/<name>` 手动触发（显示为「只限用户」）。
- 正文支持 `$ARGUMENTS` 占位符替换传入参数，变量 `NOCTURNE_SKILL_DIR`、`CLAUDE_SKILL_DIR`、`CLAUDE_PROJECT_DIR` 和 `CLAUDE_SESSION_ID` 会分别替换为技能目录真实路径、工作区根目录和当前会话 ID。

技能正文只提供操作指引，**不会改变当前会话的权限、模型或思考档位**。`SKILL.md` 中若包含 `allowed-tools`、`model`、`effort`、`hooks` 等外部字段，Nocturne 会安全忽略并在技能详情页列出原因。

## 命令文件

如果只需要一段简短的提示词模板、不需要附带脚本或支持文件，可以直接写单个 Markdown 命令文件，Nocturne 会将其与普通技能一并读入，同样支持 `/<name>` 补全调用、参数替换与模型自动加载：

- **用户级**：`~/.nocturne/commands/**/*.md`、`~/.claude/commands/**/*.md`（受 `skills.sources.claude` 控制）
- **项目级**：`.nocturne/commands/**/*.md`、`.claude/commands/**/*.md`（受 `skills.sources.claude` 控制）

子目录仅用于分类整理，技能名取文件名去掉 `.md`。同一层级中，目录技能（`skills/<name>/SKILL.md`）优先于同名命令文件。命令文件的 YAML 前言可选；未写 `description` 时自动取正文第一行非空文字（去掉行首 `#` 与空白）作为说明。

最小示例（`.nocturne/commands/deploy.md`）：

```markdown
# 部署当前分支到指定环境

检查 git 状态与构建产物，按项目发布流程部署到 $ARGUMENTS。
```

保存后即可在输入框使用 `/deploy staging` 调用，或在「设置」→「技能」中查看与启停。

## 怎么调用技能

- **手动调用（`/<name>`）**：在桌面端、手机网页或安卓 App 输入 `/`，从「技能」组选择；也可在「＋ › 技能」中选择，或直接输入 `/<name>` 后接空格。手机在新建草稿和重开历史会话时也能选择技能。输入框用魔杖图标和技能名显示调用，标签后可以继续输入参数，按退格可移除标签。发送后点击消息中的标签可查看技能正文。
- **模型自动调用**：调用范围包含模型的已启用技能，模型会根据描述自行调用内置 `skill` 工具加载正文。
- **启用或停用**：在「设置」→「技能」列表中直接切换启用开关（对应配置项 `skills.disabled`）；点击技能进入详情，也可切换右上角开关，或点击「在资源管理器中打开」文件夹图标查看技能目录。点击页头「技能」返回列表，列表右上角可按名称和说明搜索。

## 诊断与常见问题排查

在「设置」→「技能」页面（终端输入 `/skills`）可以查看全部已发现技能与诊断信息：

- **前言解析失败**：当 `SKILL.md` 缺少 YAML 前言、前言未闭合或字段类型错误时，列表底部会显示折叠条，展开可查看具体文件路径、行号与错误原因。
- **缺少说明或命令冲突**：未写 `description` 时，列表和详情的「说明」组显示「缺说明」；与内置命令（如 `clear`、`compact`）重名时，详情的「斜杠」行显示「与内置命令重名」。
- **同名覆盖**：列表只显示实际生效的技能；低优先级目录中的同名副本不列出，其路径显示在生效技能详情的「同名」一行。
- **不生效写法说明**：当技能包含外部工具专有字段时，详情页的「写法」组逐行列出写法与在 Nocturne 里的处理方式。
- **模型目录预算**：列表页标题旁显示「模型目录 已用 / 上限」（默认上限为上下文窗口的 2% 且不超过 8,000 tokens）；上下文窗口未知时，悬停预算文字可查看回退上限。
