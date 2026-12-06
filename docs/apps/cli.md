# CLI（`nctrn`）

> 状态：已接受 v0.3；v0.3 修订（[ADR-0019](../decisions/ADR-0019-tui-visual-provider-page.md)，提议，待验收）｜ 前置阅读：[modules.md](../architecture/modules.md) 第 4 节、[events.md](../protocols/events.md)、[config.md](../architecture/config.md) ｜ 代码位置：`apps/cli/`

本文是 `nctrn` 命令行客户端的设计文档：命令行参数、REPL、事件渲染、权限确认、退出码与 Provider 配置。

## 1. 定位与边界

ADR-0061：`/provider model <服务商> <模型>` 的逐字段问答在「协议」接受 `gemini`（与 `chat/messages/responses` 并列），在「协议」之后增加「接口地址」（与桌面端、TUI 同序，其后是「编辑工具」）。输入 HTTP(S) URL 保存到 `userModels.<id>.baseURL`，回车保留、`-` 清除覆盖并自动选择；提示展示自动地址。地址规则见 [provider-setup.md](../architecture/provider-setup.md) 第 2 节。
task 的工具行对新调用展示 `[profile]` 和选择理由，结果显示实际模型、思考档位；旧调用保留原样。档位配置与权限规则见 [subagent.md 第 19 节](../architecture/subagent.md#19-子代理档位)。


`nctrn` 是 Runtime 的进程内客户端：采集输入、渲染事件、把权限确认交给用户。**它不包含任何 Agent 行为、会话状态、权限判定或上下文构建逻辑**，只使用 `@nocturne/core` 的公开入口与 `@nocturne/core/protocol` 的类型；该约束由 dependency-cruiser 规则强制（见第 9 节），不是靠代码评审自觉。

## 2. 命令行

```text
nctrn                        # 交互模式：TTY 时进入 TUI（v0.3 起），非 TTY 进逐行 REPL
nctrn --cli                  # 交互模式：逐行 REPL（v0.3 新增）
nctrn --tui                  # 交互模式：终端界面（兼容参数，等价默认形态）
nctrn -p "<prompt>"          # 非交互模式：执行一轮后退出
nctrn -p                     # 非交互模式：prompt 从 stdin 读取（stdin 非 TTY 时）
nctrn --continue             # 恢复当前目录最近的会话后进入所选模式
nctrn --resume <id>          # 恢复指定会话后进入所选模式
nctrn --sessions             # 列出会话后退出（只读）
nctrn grants [list] [--workspace <dir>]  # 按编号列出项目授权（默认当前目录）
nctrn grants revoke <编号|--all> [--workspace <dir>]  # 撤销项目授权
nctrn trust | untrust        # 把当前目录加入/移出用户配置的 trustedWorkspaces 后退出
nctrn setup                  # 服务商配置向导（TTY 打开服务商页，provider-setup.md）
nctrn rpc --stdio            # RPC 服务端：stdin/stdout 上的 JSON-RPC（ADR-0044，v0.5）
nctrn rpc --stdio --agent-pipe # 同上，并监听本机外部 agent 管道（桌面端后台使用，ADR-0074）
nctrn mcp [--name <label>]   # 对外 MCP 服务器桥（stdio，连接桌面端后台驱动会话，ADR-0074）
nctrn acp                    # ACP Agent 服务端（stdio，供 Paseo 等外部宿主调用，ADR-0120）
```

| 参数 | 说明 |
|---|---|
| `-p, --print [prompt]` | 非交互模式。值可省略：省略时从 stdin 读全部输入作为 prompt |
| `-c, --continue` | 恢复绑定到当前目录（`workspaceRoot` 相同）的最近会话；没有时按"新建会话"处理 |
| `--resume <id>` | 恢复指定会话；支持 `-p` 组合（恢复后直接执行该 prompt）与 `--model` 组合（见下） |
| `--sessions` | 列出全部顶层会话（id、创建时间、绑定目录、模型、锁状态），按修改时间倒序，随后退出（退出码 0）；子代理会话（`session.created.parent` 存在者）默认不列出（[subagent.md](../architecture/subagent.md) 第 5 节） |
| `--force-unlock` | 与 `--resume` / `--continue` 搭配：先删除残留锁再打开（[sessions.md](../architecture/sessions.md) 第 4 节） |
| `--preset <name>` | 会话权限预设：`read-only` \| `default` \| `auto-edit` \| `guarded`，写入 `session.created`；恢复会话时该参数拒绝（预设以日志为准，改用 `/preset`） |
| `--model <id>` | 模型 id（当前 Provider 内），覆盖 `NOCTURNE_MODEL` 与配置文件；`provider/model` 写法在前缀等于当前 Provider 时剥掉前缀，前缀是另一种 api-type 时拒绝；其余含斜杠的值（如 `deepseek/deepseek-v4.1-flash` 这类命名空间 id）按模型 id 原样使用。生效协议为 unavailable 的模型以同一说明拒绝（ADR-0026 §5） |
| `--api-type <type>` | `openai-compatible`（默认）或 `anthropic`，覆盖 `NOCTURNE_API_TYPE` |
| `--base-url <url>` | Provider 端点，覆盖 `NOCTURNE_BASE_URL`；`anthropic` 类型省略时用官方端点 |
| `--api-key-env <NAME>` | 读取凭据的环境变量名。默认：`anthropic` → `ANTHROPIC_API_KEY`，其余 → `NOCTURNE_API_KEY` |
| `--cli` | 以逐行 REPL 启动交互模式（v0.3）；与 `--tui` 互斥（用法错误，退出码 2） |
| `--tui` | 以终端界面（TUI）启动交互模式（[apps/tui.md](tui.md)）；与 `-p`/`--print`/`--cli`/`--sessions` 互斥（退出码 2）；显式给出且 stdin/stdout 非 TTY 时报错退出 2 |
| `--inline` | TUI 走普通屏幕模式（已完结内容进终端回滚区，见 [tui.md](tui.md) §2 末节）；与 `-p`/`--print`/`--cli`/`--sessions` 互斥（退出码 2） |
| `--stdio` | 只与 `rpc` 子命令搭配：传输走 stdin/stdout（缺省或脱离 `rpc` 都是用法错误，退出码 2） |
| `--agent-pipe` | 只与 `rpc` 子命令搭配：监听本机外部 agent 管道（[ADR-0074](../decisions/ADR-0074-mcp-server-for-outside-agents.md) §2） |
| `--name <label>` | 只与 `mcp` 子命令搭配：指定独立桥身份槽 `<NOCTURNE_HOME>/mcp-bridge/<label>.json`（[outside-agents.md](outside-agents.md)） |
| `-y, --yes` | 把需要确认的操作按"允许一次"自动批准（第 6 节）；对两类模式都生效 |
| `--debug` | 启用诊断日志（JSONL；[observability.md](../architecture/observability.md)），等价 `NOCTURNE_DEBUG=1` |
| `--debug-file <path>` | 诊断输出文件；`-` 表示 stderr。缺省写 `<NOCTURNE_HOME>/logs/debug-<时间戳>-<pid>.jsonl` |
| `-h, --help` | 打印用法后退出（退出码 0） |
| `-v, --version` | 打印版本后退出（退出码 0） |

**交互模式选择**（v0.3，ADR-0019）：

| 条件 | 模式 |
|---|---|
| stdin 与 stdout 均为 TTY | 默认 TUI（全屏）；`--cli` 选逐行 REPL；`--tui` 显式选 TUI（与默认等价）；`--inline` 选普通屏幕 TUI |
| stdin 或 stdout 非 TTY | 自动逐行 REPL（不因默认选择 TUI 报错）；显式 `--tui` 报错退出 2 |
| `-p/--print` | 非交互模式，与界面参数互斥，行为不变 |

- `-c`/`--resume` 等恢复参数按同一规则选择模式；`--sessions`、`trust`/`untrust` 是只读命令，不参与模式选择。
- 没有任何已配置服务商时，TTY 下的交互模式先走首次配置流程（服务商页 → 模型页，[provider-setup.md](../architecture/provider-setup.md) 第 1 节），选完模型才创建会话；有服务商但没有可解析默认模型时直接进入模型选择页。`-c`/`--resume` 的恢复失败语义不变。

规则：

- 工作目录即进程 cwd；`workspaceRoot` 取 cwd 的真实路径。
- **归档会话**（[ADR-0080](../decisions/ADR-0080-session-archive.md)）：`--sessions`、`--continue` 和 `/resume` 选择列表使用缺省 `includeArchived: false`，不显示已归档会话；`--resume <id>` 与 `/resume <id>` 直接按 ID 打开，仍可打开归档会话。打开不恢复，发送消息自动恢复；CLI 不提供归档入口。
- **恢复与会话目录绑定**：`--resume` / `--continue` 打开的会话记录了它自己的 `cwd`/`workspaceRoot`（sessions.md 第 7 节）。会话目录与进程 cwd 不一致时：交互模式提示并默认拒绝（显式确认后继续，工具仍以会话记录的目录为准）；非交互模式直接报错（退出码 2）。
- **锁冲突**：会话被其他进程占用时报 `session_locked` 并显示锁内容（pid、主机名、启动时间），退出码 2；确认持有者已退出时用 `--force-unlock`。
- **恢复失败的其余情形**（不存在、`session_log_corrupt`、`session_log_newer`）同样以退出码 2 退出并打印原因。
- **模型已不可解析**（Provider 清单或配置变了）也拒绝恢复：Core 的错误信息只给中性说明，CLI 在 stderr 追加用法提示「加 `--model <id>` 指定替代模型」——Runtime 在取锁、修复之后先写入 `session.config_changed { model }` 再进入空闲（sessions.md 第 4 节），组合写法：`nctrn --resume <id> --model <id>`。
- 恢复成功后打印一行恢复摘要（`session.recovery`：截断尾部、补齐的中断调用与 Turn 计数；无修复则不打印）。
- 凭据来自环境变量或用户级凭据文件（v0.2，[provider-setup.md](../architecture/provider-setup.md) 第 3 节），**不接受命令行上的密钥值**；`--api-key-env` 指定的是变量名。
- 启动时校验配置：缺 `baseURL`（openai-compatible）、缺凭据、缺模型 id，都打印缺失项并以退出码 2 退出，两种模式一致；stdin/stdout 均为交互终端时提示可运行 `nctrn setup`——完全没有任何服务商来源（无 `providers.json` 条目、无 `config.json` providers、无环境变量/命令行合成）时该提示置首，环境变量与手写说明退为次要；非 TTY 输出不变，不含向导提示。
- 未知参数、参数缺值：打印用法并以退出码 2 退出。
- `grants`（[ADR-0068](../decisions/ADR-0068-grants-management.md)）不要求配置模型，按授予时间倒序输出编号、类别、目标、时间；`revoke <编号>` 精确撤销对应 kind + target，`revoke --all` 全部撤销。工作区可用 `--workspace` 指定（相对当前目录解析），写失败报错退出 1；没有记录显示「还没有授权」。权限判定仍由 Core 实时读取存储，撤销下一次调用生效。
- `trust` / `untrust` 子命令原子写 `<NOCTURNE_HOME>/trust.json`（[config.md](../architecture/config.md) 第 3 节），打印结果后以退出码 0 退出；程序不改写手写的 `config.json`。
- `rpc --stdio` 子命令（[ADR-0044](../decisions/ADR-0044-rpc-stdio.md)，协议见 [rpc.md](../protocols/rpc.md)）：把 Runtime 经 stdin/stdout 上的 JSON-RPC 交给进程外客户端（桌面端后台）。`--scheduler` 只在这个子命令上有效（`nctrn rpc --stdio --scheduler`），本进程才运行定时任务调度器；TUI、`-p` 和普通 `rpc` 不带，同一 `NOCTURNE_HOME` 也不会有两个调度器（[schedule.md](../architecture/schedule.md)）。桌面端拉起后台时带上它。脱离 `rpc` 使用是用法错误。复用本 CLI 的配置加载（含 `--model`/`--base-url` 等配置层参数与 `--debug`）、代理设置与 MCP 装配；一个进程一个 Runtime，stdio 是唯一的本机连接，可同时打开多个会话；服务端已支持附加远程连接，接入按 ADR-0052 后续轮次实施。**stdout 只写 JSON-RPC 报文**，配置警告、诊断与错误一律写 stderr（`console.log` 也被改道到 stderr）。本机握手时才创建 Runtime，`interactive` 取自本机客户端声明。不接受会话与交互参数（`-c`/`--resume`/`--sessions`/`--preset`/`-p`/`--cli`/`--tui`/`-y`）：会话与权限由客户端决定，`-y`（自动批准）在这里没有意义。与 `trust` 一致，不要求已配置模型或服务商（桌面端首次启动时还没有），但已声明却无法解析的配置照常报错退出 2。
  - **生命周期**：stdin 关闭（客户端退出或崩溃）、收到 `shutdown` 请求、收到 SIGINT/SIGTERM/SIGHUP 都走同一套清理——中断运行中的 Turn（落盘为 `aborted`）、关闭全部会话（刷盘、释放会话锁；会话关闭时其 MCP 服务器进程树随之清理）——然后以退出码 0 退出；清理完成后事件循环自然排空，另设 3 秒兜底定时器防残留句柄。
  - `-p`/`--print` 与 `--stdio` 不能同用；缺 `--stdio` 报用法错误。
- `setup` 子命令：TTY 下打开服务商页（第 1 步），完成后无默认模型时自动进入模型选择页（第 2 步），流程结束即退出；`setup --cli` 走逐行向导（v0.3 起向导不再包含选模型步骤，配置完第一个服务商后提示"用 /model 选择模型"）；非 TTY 以退出码 2 退出并提示手写配置方式。密钥输入不回显，**不存在**把密钥放在命令行参数上的形式（provider-setup.md 第 1、8 节）。

## 3. 交互模式（REPL）

启动后进入 `nctrn>` 提示符循环：

- 普通输入：`session.submit({ text })`，期间渲染事件流（第 5 节）。
- `/` 开头的输入：内置斜杠命令不进入模型上下文；技能与外部 agent 点名通过 `submit.skill` / `submit.delegate` 交给 Core（第 4 节）。
- 空行忽略；Ctrl+D（EOF）退出；空闲时 Ctrl+C 退出，Turn 进行中 Ctrl+C 调用 `session.interrupt()`。退出后打印「会话 \<id\> 已保存，nctrn -c 继续」（与 TUI 同一句，TUI 在恢复主屏之后打印，见 [tui.md](tui.md)）。
- 逐行模式用 readline 的 `completer`，候选与 TUI `/help` 共用同一张命令表（`@nocturne/tui/slash-catalog`，该模块不加载 Ink）。覆盖范围相同：命令名前缀/包含匹配；`/effort`、`/provider`、`/preset` 在命令名加空格后做参数补全。
- 权限详情经 `@nocturne/tui/text-format` 纯文本入口复用 `truncateMiddle`，按显示列宽保留 URL 两端；该静态入口不加载 Ink。
- `@` 开头或紧跟空白的路径词用同一 completer 补全：异步读取 `session.fileIndex()`，复用 Core 的排序与逐级目录补全，空格路径自动加双引号。索引最多包含 20000 个工作区文件与目录，遵守 `.gitignore`，排除隐藏项与链接；当前 Turn 内复用，Turn 结束后重建。提交读取规则由 Core 统一处理，见 [ADR-0033](../decisions/ADR-0033-web-fetch-file-refs.md)。
- `--cli` 的 TTY readline ↑/↓ 从当前工作区的持久输入历史回填，切换会话后改用新会话的工作区；历史经 Core 公开 API 保存，明文文件与保留规则见 [config.md](../architecture/config.md)。`/help` 同样提示明文存储。
- EOF 发生在 Turn 进行中时：先 `session.interrupt()` 中断并等待该 Turn 收束后再退出；回退或分叉正在执行时等待操作完成。执行期间 Ctrl+C 提示等待，不取消文件还原或释放忙碌状态。readline 关闭后任何异步回调不得再显示提示符。
- Turn 进行中不接受新的输入行（只响应中断）；权限确认提示出现时优先处理（第 6 节）。运行中插话与输入排队（[ADR-0070](../decisions/ADR-0070-steer-and-queue-input.md)）不在行模式 CLI 提供：需要边跑边追加指令时用桌面端、手机或 TUI。
- Phase 2 单行输入；多行与粘贴不作特殊处理。

## 4. 斜杠命令

面向用户的文案与桌面端统一：对话使用「轮」、task 使用「子代理」、reasoning effort 使用「思考档位」；数值后用 `tokens`，说明文字与「每百万 token」用单数。`/effort` 输出「当前思考档位」，本轮快照与新值不同时显示「本轮生效中：…（新档位下一轮生效）」；配置变更显示「◇ 思考档位已切换为 …」。忙时提示「会话忙（本轮进行中）」，恢复摘要显示「N 个未完成的轮次已标记为进程退出」「N 个未完成调用已标记为中断」，异常结束提示「本轮结束」。内部 Turn 概念、事件名、命令参数保持原名。

`/skills` 只读列出当前会话的技能、来源、覆盖和模型目录状态。补全在命令之后列技能，含 argument-hint 和最多 250 字符说明；内置命令优先，停用与 user-invocable false 不出现。`/技能名 参数` 通过 `submit.skill` 固定正文快照，事件输出显示技能名与附加字数，详见 [skills.md](../architecture/skills.md)。

`/agents` 只读列出外部 agent、来源、启停、配置警告与斜杠重名警告，不运行探测、不提供管理子命令。补全分组顺序是内置命令、技能、外部 agent；仅已启用且无重名的 agent 出现。名称比较不区分大小写，优先级为内置命令 > 技能 > agent；冲突 agent 不可斜杠点名，但仍可由模型调用。`/agent名 任务` 通过 `submit.delegate: { agent, task }` 保留任务原文，Core 生成明确的工具委派指令，入口仍经现有权限层。费用与额度计在该 agent 自己的账号上。管理与无 prompt 探测在桌面端设置页，配置与边界见 [ADR-0049](../decisions/ADR-0049-external-agent-subagent.md)。

`/provider login <名称>` 发起浏览器登录并接受手动粘贴，`/provider logout <名称>` 删除本地保存的登录凭据；没有服务端吊销承诺。没有系统凭据后端时，ChatGPT 登录必须在明文保存与仅本次运行中显式选择一项，不默认明文，并说明文件被拷走时 refresh token 会泄漏。`nctrn setup --cli` 使用同一流程。登录等待可取消，错误信息不含授权码或令牌，详见 [ADR-0042](../decisions/ADR-0042-provider-oauth.md) 与 [provider-setup.md](../architecture/provider-setup.md) 第 1、3 节。

| 命令 | 行为 | 对应 Runtime 能力 |
|---|---|---|
| `/help` | 列出命令与快捷键 | — |
| `/model` | 编号表格列出可用模型：`服务商/模型 id`、推理/图片输入标记、上下文长度、价格（`$输入/输出` 每百万 token）；未声明的列留空，不编造数据。标注「当前会话」「默认模型」，生效协议为 unavailable 的模型照常列出并标注「协议不支持」（ADR-0026 §5）（v0.2，列信息与 TUI 模型选择页一致，见 [apps/tui.md](tui.md) 第 7 节） | `runtime.listModels()`、`session.state().config.model`、`runtime.defaultModel()`、`runtime.listRecentModels()` |
| `/model <关键词>` | 同上表格按关键词过滤后列出 | 同上 |
| `/model <id>` | 会话内切换模型；生效协议为 unavailable 的模型以「协议不支持」说明拒绝 | `session.setModel(ref)` → `session.config_changed` |
| `/effort` | 列出当前思考档位与该模型的可用档位（ADR-0018）；模型未声明档位时提示如何声明 | `session.reasoningEffortInfo()`（只读） |
| `/effort <档位>` | 切换会话思考档位：`off` 或当前模型声明的档位；不支持时报错并列出可用档位 | `session.setReasoningEffort(level)` → `session.config_changed` |
| `/preset` | 显示当前权限预设 | `session.state().config.permissionPreset` |
| `/preset <name>` | 会话内切换权限预设；Turn 进行中也可切换，从下一次权限判定起生效（ADR-0036） | `session.setPermissionPreset(name)` → `session.config_changed` |
| `/shell` | 编号列表：当前生效 shell 与来源层、`auto` 加五种 shell 的探测结果（未安装标注「（未安装）」、`← 当前` 标注生效层声明值）；settings 层被 env/config 覆盖时给出提示 | `session.shellInfo()`、`session.listShells()` |
| `/shell <种类\|编号>` | 会话内切换 shell（`auto` 清除选择回自动）；写入 `settings.json`，下一次 shell 调用生效；目标未安装时拒绝并列出可选项（`invalid_command`，不写 `settings.json`）；被 `NOCTURNE_SHELL`/`config.json` 覆盖时提示已写入但不生效 | `session.setShell(kind)` → `session.config_changed`（`shell`） |
| `/context` | 显示若现在构建请求，上下文由什么组成 | `session.describeContext()` → `{ report: ContextReport; overBudget: boolean }`（见下） |
| `/cost` | 只读显示当前会话与近 30 天全部本机会话（含子代理）的模型用量、缓存命中率与预估费用；未声明价格显示「未计价」，完整统计见桌面设置 › 用量 | `sessionUsageSoFar(replaySessionView(...))`、`runtime.usageStats({ days: 30 })` |
| `/compact` | 手动触发 L2 摘要压缩 | `session.compact()` → `context.compacted(kind="summary")` |
| `/grill-me <需求>` | 追问需求：模型先读代码，再用 `ask_user` 一次问一个问题，确认需求清单后再动手；只有命令名时打印用法（[ADR-0076](../decisions/ADR-0076-work-modes.md) §3） | `session.submit({ text, workMode: "grill-me" })` |
| `/goal <目标>` | 目标模式：Turn 想结束时由 Runtime 拦下核对证据，未完成就接着做；无轮数/时长上限，连续三轮核对无任何工具调用时受阻。Runtime 写入的核对说明打印为一行原文 `/goal`，CLI 不设常驻目标状态（ADR-0076 修订） | `session.submit({ text, workMode: "goal" })` |
| `/goal` | 打印目标、状态、已用轮数与时长；没有目标时打印「没有目标」 | `session.state().goal`、`goalStatusLines` |
| `/goal stop`、`/goal resume` | 停止目标（打印「目标已停止」；非 active 时不改动）；继续目标，空闲时开新 Turn 并等它结束；旧 limit 可继续 | `session.stopGoal()`、`session.resumeGoal()` |
| `/goal cancel` | 立刻中断进行中的轮次并取消目标（持久写 `goal: null`，无确认）；没有目标报 `invalid_command` | `session.cancelGoal()` |
| `/plan <任务>` | 计划模式：Turn 开始前切到 `read-only` 并记下原预设，只读探索后产出 Markdown 计划（ADR-0076 §5）；直接回复即评论并修订计划 | `session.submit({ text, workMode: "plan" })` |
| `/plan approve`、`/plan cancel` | 批准计划：恢复原预设（原本只读时改用 `default`）、退出计划模式并开新 Turn 实施；放弃计划：恢复原预设且不开 Turn | `session.approvePlan()`、`session.cancelPlan()` |
| `/fugue <任务>` | 多代理攻坚：拆解子任务、用后台子代理（`isolation: "worktree"` 或只读）并行实现与调查、`apply_subagent_changes` 并回并做回归（ADR-0076 §6） | `session.submit({ text, workMode: "fugue" })` |
| `/ensemble end` | 结束当前合奏（[ADR-0089](../decisions/ADR-0089-ensemble.md)）；CLI 没有留言板界面，`/ensemble board` 只打印用法 | `session.endEnsemble()` |
| `/artifact <需求>`、`/artifact list`、`/artifact open [url]` | Open Artifact 作品模式（[ADR-0125](../decisions/ADR-0125-open-artifact-replaces-cadenza.md)）：带需求以 `workMode: "artifact"` 提交；`list` 列出当前项目作品；`open` 解析本机地址并在系统浏览器打开（缺省打开本会话最近作品）。`nctrn` npm 包随附锁定版本 `open-artifact-runtime/`，无需额外全局安装 | `session.submit({ text, workMode: "artifact" })`、`runtime.listPages`、`runtime.resolveLocalArtifactUrl` |
| `/rewind` | 编号选择轮次、操作和预览确认；空行或默认 `N` 取消 | `session.rewindTargets()`、`session.rewind()` |
| `/fork` | 从当前位置分叉，复制会话后切换 | `runtime.forkSession()` + `/resume` 的打开逻辑 |
| `/resume` | 列出**当前目录**的会话（编号、id、创建时间、绑定目录、模型、锁状态），与 `-c/--continue` 同口径；输入编号切换，空行取消；其他目录的会话用 `/resume <id>`，全部会话用 `--sessions` 查看 | `runtime.listSessions({ cwd })` + 会话打开逻辑（见下） |
| `/resume <id>` | 直接切换到指定会话 | 同上 |
| `/rename <标题>`、`/rename` | 修改当前会话标题；无参数或纯空白参数清空显式标题，标题中的内部空格保留。成功显示「会话已改名为『标题』」或「会话标题已清空」；锁冲突显示「这个会话正在别处打开，关掉后再改名」。失败不退出 REPL | `runtime.renameSession(session.id, title)`，空标题传 `""` |
| `/settings` | 按会话默认、界面、执行分组列出生效值、来源和覆盖提示；安全审查显示独立后端与模型引用，选择用 TUI `/settings` 或 settings.json；默认模型与档位只读，修改去 `/model`，Shell 去 `/shell`，`/theme` 仅 TUI | `runtime.describeSettings()` |
| `/settings preset <名称\|reset>` | 保存默认预设，`reset` 清除；可选 `read-only`、`default`、`auto-edit`、`guarded`、`smart`、`bypass` | `runtime.updateSettings()` |
| `/new`、`/clear` | 新建空会话并切换，使用最新生效的默认模型、思考档位与权限预设；未注入配置时沿用当前会话值；旧会话仍可恢复，`/clear` 不是清屏 | CLI 注入的 `newSession` 回调 |
| `/grants`、`/grants revoke <编号>` | 列出本会话和本项目授权（标范围、合并编号），或撤销对应项；下次调用生效，失败仅显示错误 | `session.listGrants/revokeGrant`、`runtime.listGrants/revokeGrant` |
| `/mcp` | 列出本会话各 MCP 服务器的状态（`standby`/`starting`/`ready`/`failed`/`crashed`/`stopped`）、工具数与失败原因；未配置 MCP 时打印提示 | `session.mcpServers()`（Phase 5，只读查询不产事件，[mcp.md](../architecture/mcp.md) 第 7 节） |
| `/mcp login <名称>`、`/mcp logout <名称>` | HTTP 服务器需要登录时 `/mcp` 显示「需要登录」。登录打印授权地址并尝试打开浏览器；退出删除对应凭据 | [HTTP 登录](../architecture/mcp.md#http-登录) |
| `/agents` | 只读列出外部 agent 的来源、启停与碰撞警告，不探测、不写配置 | `session.describeExternalAgents()` |
| `/provider` | 列出服务商与来源，不显示密钥或令牌；附鉴权描述、凭据状态与保存位置。TUI 中打开服务商页。`add` 与 `nctrn setup --cli` 共用向导；`key` / `refresh` / `remove` / `login` / `logout` 为快捷操作。`model <名> <模型>` 逐字段显示 `当前值（来源）`，来源可为 models.dev；回车保留、`-` 清除用户编辑。图片输入和推理接受 `y`/`n`/`-`，推理为否时不询问档位；编辑工具接受 `edit`/`patch`/`apply_patch`/`-`（ADR-0035 §5）；来源为手写配置的字段只读。成功后写入 `userModels`，详见 [provider-setup.md](../architecture/provider-setup.md) 第 1 节 | `describeProviders()`、`saveModelSettings()` 等 + `runtime.updateProviders` |
| `/exit`、`/quit` | 关闭会话并退出 | `session.close()` |

- 未知命令打印提示（不报错退出）。Turn 进行中 `/preset`（含无参列表与带参切换）照常可用；其余命令在 Turn 进行中给出"会话忙"提示（`setModel` / `compact` 的前置条件是空闲，见 events.md 第 7 节）。
- `/model` 参数先按模型 id 精确匹配：匹配到已知 id（含 `provider/model` 归一化后）时直选切换，行为与 v0.1 一致；未匹配时按关键词过滤列表（子串、大小写不敏感），不切换。
- `/model <id>` 在 Provider 内切换：裸 id 与 `provider/model` 写法都按 `--model` 同规则归一化（前缀等于当前 Provider 时剥掉、是另一种 api-type 时报错、其余含斜杠的值按模型 id 原样），再以 `<当前 Provider>/<id>` 调 `session.setModel`。CLI 的 Provider 配置以 `allowUndeclaredModels` 创建（`strictModels=false`），清单外的模型 id 也可切换，能力回退内置目录/保守默认（见 provider-api.md）。
- `/context` 渲染 `ContextReport`：各 section 的名称、来源、字符数、估算 token，加上合计 `estimatedTokens / budgetTokens` 与 `overBudget`；`history` 段下一级缩进列出 `breakdown` 细分（user/assistant/tool/summary，为 0 的项省略，见 [context.md](../architecture/context.md) 第 4 节"可解释"）；请求会携带图片附件时另有 `images <count> 张 ~<tok> tok` 行（`report.images`，按估算模式计数，见 [context.md](../architecture/context.md) 第 3、5 节）。查询只读，不构建请求也不产生事件。
- `/compact` 输出结果摘要（`throughSeq`、摘要字符数）；没有可压缩内容或摘要失败时打印原因，返回码不产生——REPL 命令的错误只显示，不影响进程。
- **`/resume` 会话内切换**：复用第 2 节的会话打开语义（锁冲突 `session_locked`、日志损坏、跨目录默认拒绝需 `y/N` 确认）。Turn 进行中拒绝并提示先中断；**先打开新会话**——失败时报错并留在原会话；打开成功后才 `session.close()` 旧会话（释放锁），打印一行"已切换到会话 \<id\>"与恢复摘要（`session.recovery`，若有修复）。该打开逻辑由 CLI 统一实现并以回调注入 TUI（[apps/tui.md](tui.md) 第 6 节）。
- `/resume` 列表为分叉会话显示「分叉」标记，标题沿用复制日志中的最新标题，见 [ADR-0041](../decisions/ADR-0041-checkpoints-rewind-fork.md)。
- **回退与分叉**（[ADR-0041](../decisions/ADR-0041-checkpoints-rewind-fork.md)）：`/rewind` 按最新在前列出当前有效用户消息，显示首行、时间、改动文件数和未追踪调用提示。输入轮次编号后，选择对话和文件、只回退对话、只还原文件、从这里分叉或取消；没有可还原文件时前者和只还原文件不可用。预览列出文件结果、外部修改标记与未追踪调用，`[y/N]` 默认取消，空行及 Ctrl+C 取消当前流程。确认后只打印回退通知，不重新输出旧对话；TTY 把目标原文放回 readline，管道模式打印可修改后重发的文字，图片未放回时单独提示。Turn 或压缩进行中拒绝操作；`/fork` 与中途分叉均复用会话切换，失败保留原会话。中途分叉切换后同样回填目标原文（执行方式消息带命令名，Runtime 写入的消息不填，与桌面、TUI 一致），不打印回退通知；不带位置的 `/fork` 不回填。
- **`/new` 会话内新建**：Turn 进行中拒绝；按最新默认设置创建并换入新会话（未配置默认模型时沿用当前模型），创建失败保留旧会话，成功后才关闭旧会话。逐行模式打印新会话分隔行；`/clear` 是同义别名，不删除旧日志也不清屏。`/settings` 保存只影响之后的新会话，当前会话仍用 `/preset`、`/effort` 切换。

## 5. 事件渲染

行式输出，无全屏 UI。渲染层是把 `RuntimeEvent` 映射为"写哪个流、写什么文本"的纯函数集合，便于离线测试；颜色经 `node:util` 的 `styleText`（终端不支持或 `NO_COLOR` 时自动降级为纯文本）。

CLI 按[工具行显示规则](../protocols/view.md#工具行的显示规则)省略对应的结果行与工作树拒绝通知，已经写出的启动行和实时输出留在终端。

| 事件 | 渲染（交互模式） |
|---|---|
| `message.assistant.delta`（text） | 原样流式写到 stdout |
| `message.assistant.delta`（reasoning） | 暗淡样式写 stdout |
| `tool.started` | `● <name>(<参数摘要>)`，参数摘要取 input 的短 JSON，截断约 100 字符；带 `target` 时按目标工具名与目标输入显示，`mcp_search` 显示为 `● 搜索 MCP 工具：<query>`（[ADR-0067](../decisions/ADR-0067-mcp-tool-search.md)） |
| `tool.input.delta` | 不渲染（Phase 4 的 TUI 才需要增量展示） |
| `tool.progress` | `stdout`/`stderr` 的片段按顺序拼接，只在原始换行处结束行；`info` 每次调用是一行独立摘要，渲染层补换行。两类输出均缩进两格（约定见 [tool-api.md](../protocols/tool-api.md) 第 2 节） |
| `tool.completed` | `└ <status>` + 耗时；`error`/`denied`/`cancelled`/`interrupted` 附 `error.code` 与原因；`edit`/`write` 的 `output.diff` 完整显示旧/新行号、`+`/`-` 标记及「新增 N 行，删除 M 行」，无色终端仍保留标记，旧头部不臆造行号；结构化输出超限时显示省略提示；`truncated` 为真时附一行"输出已截断，完整内容在 \<path\>"（落盘路径见 [tools.md](../architecture/tools.md) 第 4 节） |
| `tool.started` / `tool.completed`（带 `parentCallId`） | Code Mode 嵌套调用（[ADR-0137](../decisions/ADR-0137-code-mode.md)）按上两行的普通格式渲染，整行前加两格缩进，表示属于上方的 `execute` |

| `permission.reviewed` | `审查：放行/拦截/交给你确认 — 理由`（`unsure` 显示为「交给你确认」，`拦截` 只出现在旧记录里），附缓存标记与审查来源用量；非交互写 stderr，交互显示在工具之前 |
| `permission.requested` | 第 6 节的确认提示 |
| `permission.resolved` | `└ 权限：<allow\|deny>（<source>：<rule\|reason>）` 一行——命中规则时展示 `rule`（如"用户配置第 3 条 {…}"），无规则时展示原因；`source: "reviewer"` 时不输出（结论已在「审查：」行） |
| `context.compacted` | `kind: "prune"` 不输出任何行；`kind: "summary"` 为 `◇ 上下文已压缩为摘要`（不显示 kind 与 throughSeq），见[视图协议](../protocols/view.md#3-持久事件归约) |
| `session.config_changed` | `◇ 模型已切换为 <provider>/<model>`；`reasoningEffort` 变化时 `◇ 思考档位已切换为 <档位>`；`shell` 变化时 `◇ shell 已切换为 <kind>（<path>）` |
| `provider.retry` | 默认 `! Provider 错误（<kind>），<delayMs>ms 后第 <n>/<重试总数> 次重试`；带 `discarded` 时另起一行 `! 响应流中断，已丢弃上面的部分输出，<delayMs>ms 后第 <n>/<max> 次重试`（已打印的增量无法撤回，ADR-0055） |
| `runtime.warning` / `runtime.error` | `! <code>: <message>` |
| `mcp.server` | `ready` 以外状态的转移打印一行 `! MCP <server>：<state>（<error?，含工具数>）`；`starting`/`ready` 不打扰（Phase 5） |
| `runtime.status` | 不逐条渲染；`compacting` 时显示一行"压缩中" |
| `turn.completed` | 收尾：`reason` 非 `done` 时打印原因与 `error.message`；交互模式附一行用量摘要（input/output token） |

成功的 `todo_write` 结果在状态行后逐次打印「已完成 N/M」和完整编号清单；`[ ]`、`[>]`、`[x]` 分别表示待办、进行中、完成。清空时打印 `已完成 0/0`。CLI 不回改历史输出；非交互模式仍按下述分流写 stderr。

输出分流：**非交互模式下**模型文本写 stdout，其余一切（工具状态、diff、诊断、用量）写 stderr，使 `nctrn -p "..." > out.txt` 得到纯模型输出。**交互模式**全部写 stdout；进程级致命错误（无法启动、配置缺失）写 stderr。

`message.user.quotes` 存在时（[ADR-0116](../decisions/ADR-0116-quote-reply.md)）以弱色 `> ` 行输出每段引用，每段最多两行（超出加省略号）；打印模式写 stderr。`message.user.fileRefs` 存在时逐条显示 `附带 @路径（M/N 行）`，目录与图片显示对应类型；引用快照不铺开。用户输入由 readline 回显，不重复打印原文。打印模式的引用摘要同样写 stderr。

换行规则：渲染结果分为**流式片段**（模型文本、shell 输出，原样拼接）与**整行**（其余一切状态行与提示块）。写出层按流记录当前是否停在行首，整行输出前若上一段流式内容停在半行，先补一个换行，因此两种模式下状态行都各占一行、不会与模型文本粘连；非交互模式的 stdout 只含流式模型文本，不被插入额外换行。

## 6. 权限确认

预设与规则由配置决定（第 8 节、permissions.md 第 6 节），`--preset` 或 `/preset` 切换会话预设。父会话自身 ask 走 `permission.requested` → `session.respondPermission(requestId, reply)` → `permission.resolved`；交互模式下一并按全局到达顺序（`allPendingPermissions`）处理内置 `task` 子代理冒泡上来的确认请求（临时事件 `subagent.permissions`），在提示块中注明来源子代理（`子代理 [档位] · 任务摘要`），回复经 `session.respondSubagentPermission(childSessionId, requestId, reply)` 路由给对应子会话。

smart 审查交给你确认时，确认提示的原因包含审查理由；权限回复只接受事件给出的选项，隐藏的 s/p 不会授予长期权限。`full-access` 在 --preset、/preset 与 /settings preset 输入时兼容为 guarded，但不在补全中显示。

主体有 `detail` 时在目标下方显示一行，过宽时省略中间并保留两端；`web_fetch` 的该行是完整 URL。`schedule` 主体的 `detail` 是多行纯文本，按原换行完整打印、不截断。网络主体的 `s` 选项显示「本会话允许访问 <主机>」，明确授权范围；`detail` 只用于展示，判定仍由权限层完成。

- **交互模式**：提示块列出主体（kind、target、解析后路径）、原因与命中的规则（`reason` 与规则来源），按事件 `options` 提供选项（高风险/编码命令及工作区外 edit 只有 a/d/x）：

  | 按键 | 选项 | reply |
  |---|---|---|
  | `a` | 允许一次 | `{ decision: "allow" }` |
  | `s` | 本会话内允许 | `{ decision: "allow", remember: "session" }` |
  | `p` | 在此项目中始终允许 | `{ decision: "allow", remember: "project" }` |
  | `d` | 拒绝（可附一句反馈给模型） | `{ decision: "deny", feedback? }` |
  | `x` | 拒绝并停止本轮 | `{ decision: "deny", stop: true }` |

  回复经 `respondPermission`（或子代理请求走 `respondSubagentPermission`）送回；回复到达前相应操作挂起（Ctrl+C 可中断，该请求记 `cancelled`）。
- **非交互模式**：不产生等待（内置 `task` 子代理在此模式下也不向父会话转发 `ask`）——smart 审查 allow 执行、block 拒绝，审查后的剩余 `ask` 拒绝，`permission.resolved` 记 `source: "non_interactive"`。CLI 以 `RuntimeOptions.interactive` 告知 Runtime 是否有回复能力（交互 `true`，非交互 `false`，默认 `false`）。
- **`-y, --yes`**：只把**最终判定为 `ask`** 的调用提升为 `allow`（`source: "rule"`，理由注明来自命令行参数）；不覆盖显式 `deny`（包括不可信项目规则的 `deny`），不绕过输入校验、路径限制或工具边界，转换在权限层完成（permissions.md 第 5.3 节）。是用户主动选择的自动批准能力（非交互批处理等场景），默认不开启；程序化的测试也可以注入限定范围的 `policy`，不必依赖它。
- `deny` 后模型会收到带理由的工具结果并可自我修正。

## 7. 提问（ask_user，ADR-0032）

模型调用 `ask_user` 时 Runtime 发出临时事件 `question.requested`（`requestId`、`callId`、`questions`），CLI 逐题交互后 `session.respondQuestion(requestId, reply)` 送回。与权限确认同级优先处理输入；等待期间 Ctrl+C 中断 Turn（该调用记 `cancelled`）。

- **逐题打印**：`?` 开头的问题行（多题时带「第 n/N 题」，有 `header` 时前缀 `[header]`），选项逐行编号显示 `1. label — description`，最后一个编号是「拒绝回答」（无选项题也提供该编号）。
- **回答**：有选项时输入编号选择（多选提示「可输入多个编号，用逗号分隔」）；直接输入文字即「其他」自由文本；无选项的问题整行就是回答。编号越界、单选题输入多个编号等非法输入提示后重新输入，不提交。
- **拒绝与空行**：最后一个编号只拒绝当前题，回复项为 `{ declined: true }`；拒绝编号不可与其他编号混选。空行重新提示，不提交；非法输入提示后重输。回答文本上限为 2000 字符。
- **工具显示**：工具开始仅打印「? 提问」（多题加「（N 题）」），不打印 JSON；完成事件只打印一次摘要——每题一行「问题 → 回答」，多选用「、」连接，「其他」文本附在后面，拒绝为「拒绝回答」。取消、超时、非交互分别显示「已取消」「已超时」「无法提问（非交互）」。
- **非交互模式**（`-p`）：`interactive` 为 false，`question.requested` 不产生，`ask_user` 以 `error`/`not_interactive` 结算，由模型自行采用默认方案——打印模式不会卡住等待输入。

## 8. 配置来源（config 模块）

CLI 不再自己拼装 Provider 配置：启动时调用 Core `config` 模块的分层加载（[config.md](../architecture/config.md)），把 `ResolvedConfig` 注入 `createRuntime`；命令行参数构成最高优先级的一层。

| 环境变量 | 参数覆盖 | 说明 |
|---|---|---|
| `NOCTURNE_API_TYPE` | `--api-type` | `openai-compatible`（默认）\| `anthropic` |
| `NOCTURNE_BASE_URL` | `--base-url` | 端点；anthropic 缺省用官方端点 |
| `NOCTURNE_API_KEY` | — | 凭据（默认变量名，可由 `--api-key-env` 改） |
| `NOCTURNE_MODEL` | `--model` | 模型 id |
| `NOCTURNE_HOME` | — | 数据目录（已有约定，repository-layout.md 第 5 节） |
| `NOCTURNE_SHELL` | — | shell 选择的最高层：种类名（`auto \| pwsh \| powershell \| bash \| cmd \| sh`）或可执行文件路径/文件名；非法值警告并回退自动（tools.md 第 6 节、config.md 第 5 节） |
| `NOCTURNE_CONSOLE_ENCODING` | — | 子进程输出解码的 WHATWG 编码覆盖（tools.md 第 6 节） |
| `NOCTURNE_ASCII` | — | TUI 下框线/徽标退回 ASCII（[apps/tui.md](tui.md) 第 5 节） |
| `NOCTURNE_DEBUG` | `--debug` | 诊断日志开关（[observability.md](../architecture/observability.md)） |
| `NOCTURNE_DEBUG_FILE` | `--debug-file` | 诊断输出文件；`-` 表示 stderr |

约定：

- 用户配置 `<NOCTURNE_HOME>/config.json` 可声明多个 Provider 与默认模型；`--api-*`/`--model` 参数与 `NOCTURNE_*` 变量按 [config.md](../architecture/config.md) 第 5 节合成为一个环境变量/命令行层的 Provider 条目参与按 id 合并。只有环境变量、没有配置文件时行为与 Phase 2 一致。
- 凭据只进入 Provider 配置：不出现在诊断信息、持久化事件、日志或配置回显中；`--api-key-env` 回显的是变量名而非值。
- 配置文件错误（用户配置解析失败/不合 schema）、缺失或无效的配置在启动时快速失败（退出码 2），不带着半截配置进入会话。
- 项目配置存在但未信任时打印一行提示（对应 `runtime.warning(code="project_config_untrusted")`）：其收紧方向的权限规则仍生效，其余字段（含 `mcp`、`hooks`——可执行配置一律不生效，见 [config.md](../architecture/config.md) 第 3 节）被忽略，可用 `nctrn trust` 信任当前目录。
- `NOCTURNE_DEBUG` / `NOCTURNE_DEBUG_FILE`（上表）：诊断日志开关与输出位置；未指定文件时写 `<NOCTURNE_HOME>/logs/` 下按时间戳命名的 JSONL。
- 冒烟测试用独立的 `NOCTURNE_SMOKE_*` / `NOCTURNE_SMOKE_ANTHROPIC_*` 变量（workflow.md 第 5 节），与 CLI 运行变量分离。

## 9. 工程约束

- **目录**：`apps/cli/`，包名 `@nocturne/cli`，`bin: { nctrn: dist/main.js }`；`tsdown` 构建 ESM。
- **第三方运行时依赖：零**（npm registry 依赖；workspace 包 `@nocturne/mcp`、`@nocturne/acp`、`@nocturne/tui` 除外——MCP/ACP 装配点在 CLI，`--tui` 惰性加载 TUI，见下）。参数解析用 `util.parseArgs`，行输入用 `node:readline`，颜色用 `util.styleText`。非 Node 内置的新依赖需要理由，并在本文登记。该约定按包生效：`apps/tui` 经 [ADR-0010](../decisions/ADR-0010-tui-rendering.md) 单独批准终端依赖，不影响本包。
- **MCP 装配**：`createRuntime` 时构造 `createMcpConnector(platform)`（`@nocturne/mcp`）注入 `RuntimeOptions.mcp`；`--debug*` 参数映射到 `RuntimeOptions.debug`。TUI 路径（`nctrn --tui`）由 CLI 完成装配后把 `Session` 交给 `runTui`，MCP/Hook/诊断对 TUI 透明。
- **ACP 装配**：三个 main Runtime 创建路径及 `nctrn rpc --stdio`、`nctrn acp` 均注入 `createAcpConnector(platform)`（ADR-0127 第五阶段起 connector 自管 worker 持久化 store，目录派生自 `platform.nocturneHome()`；同一 worker 的续派互斥为进程内串行链加 `<NOCTURNE_HOME>/external-workers/<workerId>.lock.db` 跨进程互斥锁（每 worker 一个 SQLite 数据库文件的 `BEGIN IMMEDIATE` 写事务，崩溃由事务回滚自动恢复，无失效判定临界区）——独立宿主进程共享同一 home 时也不会并发恢复同一外部会话，详见 [subagent.md](../architecture/subagent.md#17-外部-agentacp)）；调用的 agent 配置不固化在 connector，Core 每次运行传入当前 Turn 的条目快照，热更新机制见 [subagent.md](../architecture/subagent.md#17-外部-agentacp)。`nctrn acp`（`apps/cli/src/acp.ts`）另通过 `@nocturne/acp/agent` 暴露 ACP Agent 服务端（stdio NDJSON，stdout 仅写协议帧、诊断走 stderr），按宿主 `cwd` 与会话级 `mcpServers` 装配独立 Core 会话，协议与能力契约见 [ADR-0120](../decisions/ADR-0120-acp-agent-stdio.md)。
  `session/new` 回报真实 `configOptions`（ADR-0127 第一阶段）：`model` 选择器列出该工作区已配置的可用模型（值为完整 `provider/model` ID），`thought_level` 选择器列出当前模型实际支持的思考档位；`session/set_config_option` 复用 Core `setModel` / `setReasoningEffort`，返回更新后的完整配置并同步 `config_option_update` 通知，非法值或忙时切换模型被拒绝且保留原配置。
  `session/load`（ADR-0127 第二阶段）跨进程恢复此前经 ACP 创建的会话：`session/new` 在 `session.created.client` 写入 `{ kind: "agent", name: "acp" }` 归属标记。校验分两段——触碰会话锁**之前**先拒绝格式非法的 ID、非绝对/不存在/非目录的 `cwd`、以及 `additionalDirectories`；`cwd` 真实路径也在锁前解析（失败即拒绝）。**归属、子会话与工作区校验放进 Core `resumeSession` 的 `validate` 回调，在取得会话锁、读取持久化状态之后，装配宿主 MCP、绑定工具或投递任何历史之前执行**——与最终恢复读取的是同一份会话状态（无读改竞态），校验失败关闭会话、释放锁，宿主工具从未绑定。不符合的 ID、外来会话与子会话一律 `resourceNotFound`；工作区不匹配 `invalidParams(workspace_mismatch)`（请求 `cwd` 与会话当前执行目录 `config.worktree.current ?? meta.cwd` 按平台真实路径语义比较——POSIX 上大小写或反斜杠不同的是独立目录，Windows 等价路径仍匹配；目标 realpath 失败时拒绝而非靠未验证的字符串匹配继续）；锁被占用返回 `session_locked` 错误，不强制夺锁。携带 `validate` 的恢复从进入 Core 起只走取锁、校验、包装这一条路径，跳过活动合奏/组曲成员的共享快路径（不查询、不打开、不借用 Runtime 托管的共享成员）——活动成员会话因被托管持锁，受校验恢复在取锁时以 `session_locked` 拒绝，而非返回绕过校验的借用 proxy。恢复经 Core `resumeSession` 并注入本连接的宿主 MCP（`ResumeSessionOptions.sessionMcp`），加载响应之前按协议时序回放有效历史：`user_message_chunk`（`userEntryText` 去快照块）、`agent_message_chunk`/`agent_thought_chunk`、终态 `tool_call`——不重新执行工具、不重放审批、历史不重复计入上下文；此后新轮使用当前连接的 MCP 与审批桥。`initialize` 如实广告 `loadSession: true`。
  `ask_user` 提问经 `question.requested` 按宿主能力分流（ADR-0127 第三阶段）。宿主在 `initialize` 显式声明 `clientCapabilities.elicitation.form` 时发起结构化 `elicitation/create`（每题映射 `q1..qN` 属性：单选 `oneOf`、多选 `array`+`anyOf`、自由文本 `string`，带 `sessionId`/`toolCallId` 让用户知道在回答哪个问题）：`accept.content` 按位置映射回 `QuestionAnswer[]` 经 `respondQuestion` 回写原会话/轮次/请求；**只有用户明确拒绝才**逐题 `declined`；`cancel`、请求失败或未知 action 一律取消当前 Turn，绝不写成「用户拒绝回答」。宿主未声明该能力（Paseo 0.17.5 发送 `clientCapabilities: {}`）时按文本退化路径：把问题与编号选项作为 `agent_message_chunk` 展示给宿主用户，然后经 Core `questionSuspend(requestId)` 把提问结算为 `handoff_suspended`——ask_user 工具结果明确指引「宿主已把问题展示给用户并交还控制……不要按假设执行依赖该选择的动作；等用户在下一轮给出答复后继续」，当前轮以可见问题**有序收尾、不再发起下一次推理**（broker 登记 `turnId`，`shouldFinish` 按结果语义命中），控制正常交还，下一轮用户答复作为普通消息进入、由模型按真实回答继续。`session/load` 回放**重建可见问题**：文本问题块是当轮的临时 `agent_message_chunk`（不持久化），但 handoff 的 `ask_user` 输入（含完整 `questions`）随 `tool.started.input` 持久化——回放检测到 `handoff_suspended` 的 `ask_user` 时从其 input 重建同一份问题展示，提问后、回答前重开会话的用户仍能看到问题与选项，历史展示恰一份、不重新发 elicitation。结构化路径的 elicitation 处理绑定发起轮次：旧轮迟到的 cancel/错误不取消新轮（`question_response_stale` 诊断丢弃），accept 的非法答案被 `respondQuestion` 拒绝时对活动轮明确收尾、broker 不悬空。审批桥只服务于权限请求，与提问通道完全分离。
  第四阶段（ADR-0127）叠加附件输入与执行进度。`session/prompt` 接受混合文本、图片与内嵌文本资源：`image` 块进 Core 附件通道并携带 `afterBlock` 交错位置——投影与适配器据此把图片部件穿插进有序文本流而非一律堆到末尾；内嵌文本资源转为 `<resource>` 快照块保持顺序；`resource_link` 保留链接语义不抓取 URL/文件。模型不支持 imageInput 时 prompt 明确拒绝（`image_input_unsupported`），不降级丢弃、不提交残缺；`initialize` 如实广告 `promptCapabilities.image/embeddedContext: true`。执行进度按真实事件源映射：成功的 `todo_write` 投影为完整清单替换式 `plan` 更新（签名去重，状态逐项映射，清空同样发空清单）；`turn.completed.usage` 逐轮累计并结合 `describeContext()` 上下文水位投影为 `usage_update`（used=estimatedTokens、size=budgetTokens，累计用量进 `_meta`）；压缩生命周期按 `runtime.status=compacting`（开始）→`context.compacted`（完成）/无配对的 idle（cancelled）投影为 `compaction_update`，compactionId 会话内唯一、按会话归属。会话就绪即发布 `available_commands_update`——只公布真实能经 ACP 工作的 `/compact`（prompt 拦截调用 `session.compact()`，不进入模型推理）；其余 CLI 斜杠命令依赖 TUI/REPL 本地交互、经 ACP 无法工作，不公布。`/compact` 在 busy/取消/关闭生命周期内执行压缩：session/cancel 经 `session.interrupt()` 中断在途压缩（`stopReason=cancelled`、in_progress 配对 cancelled 终态、宿主无残留进行中）、session/close 中断压缩并完成关闭、压缩在途时并发 prompt 拒绝 `session_busy`——明确区分成功（end_turn）/取消（cancelled）/普通失败（end_turn + 「压缩失败」消息）。compaction 是 UNSTABLE 能力，规范约束 `MUST only send when the Client advertised ClientSessionCapabilities::compaction`——仅当宿主在 initialize 声明 `clientCapabilities.session.compaction` 时才发送 `compaction_update`，未声明（如 Paseo 0.17.5 的 `clientCapabilities: {}`）遵从协议兼容路径不发送；`plan`（sessionUpdate:`"plan"`）与 `usage_update` 是稳定协议、无能力门槛，总是发送。子代理状态因宿主不可表达未发送（见 ADR-0127 实施记录）。
- **依赖方向**（dependency-cruiser 固化）：
  - 规则 `no-deep-import-from-outside-core` 的语义收紧为：`apps/` 解析到 `packages/core/src/` 的 import 只允许命中 `index.ts` 或 `protocol/index.ts`——即只有 `@nocturne/core` 包入口与 `@nocturne/core/protocol` 两个入口可用，任何内部路径（包括 `protocol/` 下的散文件）一律禁止。
  - 根 `depcheck` 脚本扫描 `packages apps`；CLI→TUI 的两种允许边及命令表零依赖约束见 [modules.md](../architecture/modules.md) 第 1 节。逐行路径只加载纯命令表，不加载 Ink。
  - 解析方式：`tsconfig.base.json` 的 `paths` 把 `@nocturne/core` 映射到 `packages/core/src/index.ts`、`@nocturne/core/*` 到 `packages/core/src/*`，使 depcheck 与 typecheck 在源码层工作；运行期经 pnpm workspace 链接解析到 `dist`。
- **测试分层**：
  - `apps/cli/test/*.test.ts`：离线单测——参数解析、渲染映射、配置收集、命令分发（注入假会话，不需要 `dist`；vitest 用 `resolve.alias` 把 `@nocturne/core` 指到 core 源码）。
  - `apps/cli/test/rpc.e2e.test.ts` 与 `apps/cli/test/acp-stdio.test.ts`：`nctrn rpc --stdio` 与 `nctrn acp` 端到端——启动真实子进程，模型是测试内的本地假 SSE 服务（不访问网络）；子进程跑构建产物，所以 `beforeAll` 先执行一次 `pnpm build`（几秒），避免用过期 `dist` 给出假通过。
  - `apps/cli/test/*.smoke.ts`：真实服务验收（fixture 仓库 + 非交互 `nctrn --yes -p`），只在设置 `NOCTURNE_SMOKE_*` 时运行；根 `test:smoke` 先 `pnpm build` 再跑各包冒烟。
  - 涉及写文件与 shell 的测试一律在 `tmpdir` 下新建的临时目录中执行，不得触碰仓库与用户目录。
- **dev 运行**：`pnpm build` 后 `node apps/cli/dist/main.js`；不改写 Node 的 `.ts` 直跑假设。

## 10. 退出码（非交互模式与进程级）

| 退出码 | 场景 |
|---|---|
| 0 | Turn 以 `done` 结束；`--help` / `--version` / `--sessions` / `trust` / `untrust` 正常输出；`rpc --stdio` 与 `acp` 在客户端断开、关闭或终止信号后完成清理退出 |
| 1 | Turn 非 `done` 结束：`error`、`max_steps`、`truncated`、`refused`；会话进入 `failed` |
| 2 | 用法或配置错误：未知参数、缺 `baseURL`/凭据/模型、模型未配置；恢复失败：会话不存在、被锁占用、日志损坏或版本过高、跨目录恢复被非交互模式拒绝 |
| 130 | 被中断（SIGINT → `aborted`） |

交互模式的斜杠命令错误与 Turn 失败只显示，不退出进程。

## 11. 暂不设计

多行输入与粘贴模式、输出分页、`--output-format`、stdin 以外的非交互输入源。Phase 4 的 TUI 复用同一 Runtime 与事件流，不重用本 CLI 的渲染代码；`--tui` 入口与界面设计见 [apps/tui.md](tui.md)。
