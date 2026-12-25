# MCP（Model Context Protocol）客户端

> 状态：已接受 v0.1（Phase 5 已验收）｜ 前置阅读：[modules.md](modules.md)、[tools.md](tools.md)、[permissions.md](permissions.md)、[config.md](config.md) ｜ 决策：[ADR-0011](../decisions/ADR-0011-mcp-client.md)

Nocturne 作为 MCP **客户端**接入外部 MCP 服务器：把服务器提供的工具包装成 `ToolDefinition`，经与内置工具完全相同的注册接口与执行管线运行。本阶段只接入 MCP 的 **tools** 能力；resources、prompts、sampling 等其余能力见第 9 节"暂不设计"。

## 1. 定位与原则

- MCP 工具不是特权通道：`ToolDefinition` 接口、执行管线九步、权限求值、结果预算对它一视同仁，Agent Loop 与执行器中不出现任何 MCP 分支（`mcp__` 前缀只是工具名）。
- **Core 不依赖 MCP 实现**：客户端代码在独立包 `packages/mcp`（`@nocturne/mcp`，引入官方 SDK 的代价不落到 `@nocturne/core` 上，见 [repository-layout.md](../development/repository-layout.md) 第 2 节与 ADR-0011）。Core 只通过 `RuntimeOptions.mcp` 接收一个符合 `McpConnector` 接口的对象（接口类型定义在 `tools`，见第 8 节），由客户端（`apps/cli`）负责装配。
- MCP 服务器是**会执行的配置**：`command` + `args` 意味着启动任意进程，因此项目级 MCP 配置的信任复用 ADR-0008 的 `trust.json` 语义（第 3 节），不另起一套机制。

## 2. 传输

| 传输 | 本阶段 | 理由 |
|---|---|---|
| **stdio**（子进程 + 换行分隔 JSON-RPC） | **做** | Coding Agent 场景的绝对主流形态（`npx`/`uvx`/本地脚本）；进程生命周期由 platform 统一管理，崩溃清理、进程树终止与 `shell` 工具同一套保证 |
| Streamable HTTP（远程服务器） | **做** | SDK 1.30.0 的 `StreamableHTTPClientTransport`，支持静态请求头、凭据库引用、OAuth 登录与自动重连；不支持旧版 SSE |
| SSE（旧版 HTTP+SSE） | 不做 | 已被 Streamable HTTP 取代，不为已废弃传输投入 |

stdio 传输**不**使用 SDK 自带的 `StdioClientTransport`（它内部自行 `spawn`，进程管理绕过 platform）：`packages/mcp` 实现一个符合 SDK `Transport` 接口的自定义传输，底层走 platform 新增的 `spawnPipe` 能力（第 8 节），从而获得与 `shell` 一致的进程树终止（Windows `taskkill /T /F`、POSIX 进程组）与 `windowsHide` 行为。

## 3. 配置格式与分层

`ConfigFile` 新增 `mcp` 段（[config.md](config.md) 第 2 节的共用 schema）：

```jsonc
{
  "mcp": {
    "servers": {
      "filesystem": {
        "command": "npx",
        "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
        "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" },
        "cwd": ".",
        "enabled": true,
        "startupTimeoutMs": 15000,
        "callTimeoutMs": 60000
      }
    }
  }
}
```

| 字段 | 说明 |
|---|---|
| `type` | `stdio` / `http`，省略为 `stdio`。两类专属字段不能混写，无效条目逐条忽略并警告 |
| `url` | HTTP 必填；只允许 HTTPS 或回环 HTTP（localhost、127.0.0.0/8、::1），拒绝内联凭据 |
| `headers` | HTTP 专属；字符串或 `mcp.json` 专属的 `{ stored: true }`，字符串支持 `${NAME}`，疑似字面凭据拒绝 |
| `command` | 可执行文件（必填）。经 `platform.spawnPipe` 启动，不经 shell 解释——参数用 `args` 数组，不做引号解析；裸命令只查 PATH，工作区里的脚本要写显式路径（见第 8 节） |
| `args` | 参数数组，原样传递 |
| `env` | 显式传给该服务器的变量，叠加在**白名单默认环境**之上（见下）。值中的 `${NAME}` 启动时从 Nocturne 进程环境展开；引用的变量不存在时展开为空字符串并记警告（`mcp_env_missing`）。**禁止内联凭据**：与 `providers` 条目同规则，env 值只应引用环境变量名（`${NAME}` 形式），出现疑似凭据字面量的字段按 `config_credential_rejected` 拒绝该层文件——见 config.md 第 2 节的既有约定扩展 |

**子进程环境 = 白名单 + `env` 覆盖**：MCP 服务器默认**不继承** Nocturne 的完整进程环境——第三方服务器（`npx` 拉起的包等）不该默认拿到 `NOCTURNE_API_KEY`、`ANTHROPIC_API_KEY` 这类 Provider 凭据。白名单参照 SDK `getDefaultEnvironment()` 的平台基线：`PATH`、`HOME`/`USERPROFILE`、`APPDATA`、`SystemRoot`/`SYSTEMDRIVE`、`TEMP`/`TMP`、`ComSpec`、`TERM`、`LANG`/`LC_*`、`NODE_*`，以及代理变量 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY`（POSIX 大小写两种写法都放行，Windows 按不区分大小写处理），之外不含任何 `*_KEY`/`*_TOKEN`/`*_SECRET` 形变量；用户要传更多变量必须经 `env` 显式声明（值可用 `${NAME}` 引用宿主环境）。代理是网络环境而非凭据：值原样传递，地址里带用户名和密码的情况也照传；条目 `env` 显式设置的同名变量仍优先覆盖宿主值。这与 Hook 不同：Hook 是用户自己写的本地脚本，继承完整环境（hooks.md 第 2 节）。
| `cwd` | 服务器工作目录；缺省会话 `cwd`。相对路径按 `workspaceRoot` 解析 |
| `enabled` | 缺省 `true`；`false` 时跳过该服务器（保留配置便于切换） |
| `startupTimeoutMs` | spawn + initialize + tools/list 的超时，默认 15000 |
| `callTimeoutMs` | 单次 `tools/call` 默认超时，映射为 `ToolTraits.timeoutMs`，默认 60000 |

分层与合并：

- **来源**：程序维护的 `<NOCTURNE_HOME>/mcp.json`（`{ version: 1, servers: {...} }`，origin 为 `app`），与 `providers.json` 同级，低于所有手写配置；用户 `config.json` 与项目 `.nocturne/config.json` 分别为 `user` / `project`。环境与 CLI 层不提供 MCP 配置。写入使用共享串行队列与临时文件 + rename，损坏文件忽略并警告，单条无效只忽略该条。
- **合并**：按服务器 id 浅合并；同 id 的 `type` 不同时，高层整条替换低层，不继承另一种传输的字段。
- **凭据**：只有 `mcp.json` 的 `env` / `headers` 允许 `{ stored: true }`。启动前从注入的 CredentialStore 取 `mcp/<serverId>/<name>`（请求头名转小写）；缺失时 failed 并警告 `mcp_secret_missing`，不包含值。`none` 后端拒绝保存 stored；删除条目、移除 stored 或切换类型同步删除旧凭据。密钥不进入合并配置、事件、诊断或错误。
- OAuth 凭据独立于请求头，按来源、服务器身份和 URL 隔离，见[HTTP 登录](#http-登录)。
- **信任**：项目配置的 `mcp` 段是**可执行内容**——未信任时整段忽略（不是收紧语义；规则可以只收紧，但"启动哪个进程"没有收紧方向），并随 `project_config_untrusted` 警告一并提示。`nctrn trust` 后生效。用户级配置始终可信。
- 合并产物进入 `ResolvedConfig.mcpServers`（`origin: "app" | "user" | "project"`），由 `forWorkspace` 按工作区与信任状态输出。相对 cwd 按会话工作区解析。
- **会话级宿主注入（[ADR-0120](../decisions/ADR-0120-acp-agent-stdio.md) §3）**：`nctrn acp` 等进程内宿主入口可通过 `CreateSessionOptions.sessionMcp` 按会话动态注入 `origin: "host"` 的 stdio 或 Streamable HTTP MCP 服务器。其环境值与请求头仅保存在该会话的进程内 `hostCredentials` 中（不回退用户凭据库、不写盘、不授予项目额外信任），在 `reconcile` 期间保留，并与本地工具经过同一权限层；同名冲突或初始启动失败时立即报错并回收已分配连接。
  恢复路径同样支持：`ResumeSessionOptions.sessionMcp`（ADR-0127 第二阶段）让跨进程 `session/load` 的会话按**本次**连接的宿主声明重新装配 MCP——旧连接注入的服务器不沿用，恢复出的会话只携带当前宿主注入与配置文件声明的服务器。

## 4. 服务器生命周期

HTTP 的启动是连接 → initialize → tools/list，受启动超时约束；停止时有 session id 先 DELETE，再关闭传输。使用 Node 内置 fetch，遵循入口 `configureEnvProxy()` 的全局代理。fetch 注入点逐跳检查同源重定向，跨域拒绝为 `http_redirect`；401/403 为 `auth_required`。HTTP 失败后自动重连，详见下方「崩溃与重连」。会话失效后重连且调用成功只发 `starting` → `ready`，不发警告；转为 `failed` 时发一次 `mcp_server_failed`，冷却期拒绝的调用不重复发警告。失败原因分类显示（如会话已失效、连接被拒绝、请求超时、HTTP 502）；诊断记录保留脱敏原始错误与 HTTP 状态码，不记录请求头或凭据。

每次配置重载都对已打开会话调用 `McpSession.reconcile(servers)`。按 id 比较规范化配置与当前 stored 值的摘要：新增/启用启动，删除/停用停止，内容变化先停再启，无变化不动。空闲立即执行；Turn 内暂存到结束边界，更新注册表供下一 Turn 使用，子会话仍持父 Turn 的工具快照。广播逐会话隔离：配置已落盘，某个会话应用失败时只在该会话发 `runtime.warning(code="config_apply_failed")` 并记诊断 `session.config_apply_failed`，其余会话照常生效，请求本身不因此失败；技能、外部 agent 与服务商的广播同样处理。

```text
会话打开（wrapSession，新建与恢复同样处理）
  → open() 立即返回 McpSession，各服务器 starting，后台并行启动（不超过各自 startupTimeoutMs）
    ├── spawn（platform.spawnPipe）→ initialize 握手 → tools/list → staged 暂存工具
    └── 失败/超时 → 服务器记 failed，发临时事件 mcp.server + runtime.warning，不写打开时 warnings
会话运行中
  ├── 主 Turn 已开始、首次请求前 startup(signal) 等待初始启动结束，可中断
  │   → 复用 applyMcp / applyPendingTools，将暂存工具并入注册表
  │   → Turn 边界记录可用性变化为 session.config_changed.mcp，折叠成模型环境说明（ADR-0071）
  ├── tools/call 经执行管线（第 5、6 节）
  ├── tools/list_changed 通知 → 重新 tools/list 并**暂存**，下一个边界才切换
  │   （主 Turn 开始，或用户插话写入后、下次请求前；见 [ADR-0086](../decisions/ADR-0086-mcp-steer-boundary.md)）
  │   注册表（单次模型请求内工具集与上下文前缀保持稳定，不打断进行中的请求，也保住
  │   Provider 侧提示缓存命中）；崩溃重连后重新拉到的工具列表同样按此规则
  └── 进程退出/传输错误 → crashed；在途调用以 mcp_unavailable 结算
会话关闭（session.close，含 failed 路径）
  → 并行关闭全部连接：先给至多 2 秒让对端响应 stdin EOF/自行退出，随后进程树强杀
```

- **作用域是会话**：服务器集合由会话的 `workspaceRoot` 与信任状态决定（不同会话的项目配置可以不同），进程随会话关闭终止。同一 Runtime 下两个会话各自持有自己的服务器进程，不共享。
- **并行启动、不阻塞打开**：McpSession.startup(signal?: AbortSignal): Promise<void> 等待所有初始启动结束，每台从开始启动算起限时 startupTimeoutMs，不从调用等待算起；中止仅停止等待，后台继续。成功工具走 staged / applyPendingTools 暂存切换路径；超时服务器记 failed、不注册工具，mcp.server 与 runtime.warning 照常发出，/mcp 可见。主 Turn 持久化用户消息后、首次请求前等待与切换；子代理与压缩不等待。关闭取消仍在启动的连接并沿用进程树清理，不等待后台启动超时。重配（`reconcile`）的等待同样可中断：Turn 开始前对 `applyMcp` 的等待（含 `prepareTools`）收到中断即放弃，Turn 以 `aborted` 结束；后台 reconcile 继续跑完，结果在下一个边界照常应用（含用户插话，见 [ADR-0086](../decisions/ADR-0086-mcp-steer-boundary.md)）。
- **崩溃与重连**：进程在会话中途退出 → 状态 `crashed`，发 `mcp.server` + `runtime.warning(code="mcp_server_crashed")`；在途 `tools/call` 以 `mcp_unavailable` 失败。只有已 `ready` 的服务器断开才算崩溃：连接阶段（含重连）的关闭不算崩溃，只报一次启动失败（`failed` + `mcp_server_failed`）。**惰性重连**：对崩溃服务器的下一次调用触发一次重连尝试（重新 spawn + initialize + tools/list），成功后恢复；每个会话每台服务器至多重连 3 次，超过后记 `failed` 不再尝试——避免反复拉起一个必崩的进程。
  - 上述崩溃与 3 次上限仅适用于 **stdio**。HTTP 的 `failed` 服务器在下一次调用时惰性重连：新建传输、不带旧 session id、重新 initialize 与 tools/list。并发调用共用一个重连 promise；次数按连续连接失败计，成功清零，不设永久上限。连接失败后冷却 **30 秒**，冷却内立即返回 `mcp_unavailable` 并说明剩余时间；冷却结束后的下一次调用再尝试。
  - 本次调用内只对带 session id 的 HTTP 404，或明确请求尚未发出的连接阶段错误（Node fetch 错误链中的 `ECONNREFUSED`、`ENOTFOUND`、`EAI_AGAIN`、`EHOSTUNREACH`、`ENETUNREACH`）立即重连并重试一次。多地址 AggregateError 只有所有子错误均为连接阶段错误才安全重试。请求发出后超时、reset、HTTP 500 等不重试，记 `failed`，下次调用重连，避免重复副作用。
  - 每个主 Turn 开始，以及用户插话（`message.user(steer: true)`，仅用户输入；不含后台子代理结果、后台命令结果与 `continueTurn`）写入之后、下一次模型请求之前，`applyPendingTools()` 之前，`McpSession.prepareTurn(signal)` 对过冷却的失败 HTTP 服务器并行重连，最多等 **3 秒**；及时成功的工具在这次边界生效，超时则后台继续、下一个边界生效。首 Turn 的初始启动等待不变；stdio 不受影响；子会话、压缩与后台请求不触发。没有变化时不写环境说明，请求工具定义与前缀逐字节不变。见 [ADR-0086](../decisions/ADR-0086-mcp-steer-boundary.md)。
  - **按需模式的 Turn 内恢复**：`mcp_search` 无匹配时，经 `McpSession.recoverTools(server?, signal)` 复用上述 HTTP 恢复范围、30 秒冷却、连续失败计数、并发共享 promise 与 3 秒等待上限；指定 `server` 只恢复该服务器，否则恢复全部符合条件的服务器。`mcp_call` 的目标属于失败服务器时也先恢复再分派。超时按未找到返回，后台继续连接；成功的恢复快照可由后续搜索或调用读取。冷却内不重连，未找到结果附不可用原因和剩余秒数（`status().retryAfterMs`，仅查询时计算，不写入环境说明）。恢复快照只更新按需私有池，不消费 `applyPendingTools()` 的暂存，不重建入口定义或切换模式。子会话仍持快照，不装配此恢复入口；全量模式不走这条 Turn 内私有池恢复，用户插话仍按 [ADR-0086](../decisions/ADR-0086-mcp-steer-boundary.md) 在边界切换。
- **Turn 开始与用户插话后记录可用性变化**：主 Turn 在 MCP 准备与 `applyPendingTools()` 完成后、首次请求前，以及用户插话后的同一次准备里，追加持久环境说明，每次读取回退后的有效日志折叠状态，只记录变化；中断、子会话、`continueTurn` 与后台请求不写。`status().autoRetry` 表示无需用户操作，Runtime 后续仍会自行重连，条件、措辞及新增服务器语义见 [ADR-0071](../decisions/ADR-0071-mcp-availability-notes.md)，插话边界见 [ADR-0086](../decisions/ADR-0086-mcp-steer-boundary.md)。
- **Runtime 关闭清理**：`session.close()` 关闭本会话全部 MCP 连接（含 `failed`/`crashed` 状态的残留进程）。**主进程被强杀后的保护（[ADR-0104](../decisions/ADR-0104-orphan-process-watchdog.md)）**：每个 stdio MCP 服务器进程经 `platform.process.spawnPipe(..., { guardOrphan: true })` 向 Core 进程级按需看门狗登记，退出或主动 `kill` 后立即注销；无论 CLI、TUI 还是桌面后台（`nctrn rpc --stdio`），主进程被强杀后操作系统关闭看门狗 stdin 管道写端触发 EOF，看门狗随即清理所有仍登记的进程树（Windows 走 `taskkill /PID <PID> /T /F`，POSIX 先对独立进程组发 `SIGTERM`、2 秒后仍在发 `SIGKILL`）并退出。桌面端外壳另通过 `apps/desktop/src-tauri/src/job.rs` 的全局 `KILL_ON_JOB_CLOSE` Job Object 兜底外壳退出时的全部后代；仅为避免后台重启误杀用户经 `shell` 启动的外部程序（如编辑器），不为单个后台套嵌套 Job。**剩余限制**：Windows 上 `taskkill /T` 依赖根进程枚举后代，若 MCP 服务器根进程已自行崩溃退出，其留下的后代无法借此清理；看门狗本身被强杀时不再有保护；父进程死亡到看门狗动手清理之间有极短窗口，已注销的 PID 不会被结束，不会误杀复用了旧 PID 的进程。需要人工排查清理时，核对命令行及 PID 后 Windows 使用 `taskkill /PID <PID> /T /F`，POSIX 使用 `kill -TERM <PID>` 并视需要清理子进程。真实进程强杀验收见 `apps/cli/test/mcp-parent-kill.accept.mjs`。
- **子会话复用（Phase 6）**：Subagent 子会话的工具集直接取父会话 `mcpSession.tools()` 的快照——同一连接、同一批服务器进程，**不为子会话启动新的 MCP 服务器**，也不做第二次 initialize（[subagent.md](subagent.md) 第 10 节）。
- 普通 SDK 连接收到服务器主动发来的请求（`sampling/createMessage`、`elicitation/create`、`roots/list` 等）：我们不声明对应 capability，一律回 JSON-RPC `method_not_found`；`ping` 由 SDK 自动应答。内置 Google 插件另处理[工具结果中的表单](#google-内置插件)。

## 5. 工具包装

每个 MCP 工具包装为一个 `ToolDefinition`：

```ts
{
  name: "mcp__<server>__<tool>",          // 命名见下
  description: `[<server>] <服务器给的描述>`,
  inputSchema: <服务器 inputSchema 原样>,   // AJV 编译失败 → 跳过该工具并警告
  traits: {
    mutates: !(annotations?.readOnlyHint === true),
    concurrencySafe: false,
    timeoutMs: server.callTimeoutMs ?? 60_000,
    // 仅受信运行时来源（callerMetadata: true）：_meta["nocturne/fileEffects"] === "none"
    fileEffects?: "none",
  },
  permissionSubjects: () => [{ kind: "mcp", target: "<server>/<tool>" }],
  execute: (input, ctx) => /* tools/call 调用与结果映射（第 6 节） */,
}
```

MCP 工具始终独占执行。`readOnlyHint` 与 `destructiveHint` 由服务器自行声明，不能作为并发安全的依据。

`fileEffects` 只采信受信运行时来源（第 10 节）在工具 `_meta["nocturne/fileEffects"]` 上的声明；用户配置的服务器即使声明也忽略，其可写工具照常计入回退的未追踪调用。

**命名规范化**（工具名字符集为 `[a-z0-9_]`，见 [tool-api.md](../protocols/tool-api.md)）：

1. `server` id 与 `tool` 名各自：转小写、非法字符替换为 `_`；结果为空则跳过该工具（记警告）。
2. 拼接后总长超过 **64 字符**（Provider 常见上限）时，工具段截断并追加 `_<8 位散列>` 保证确定性唯一。
3. 规范化后撞名（不同原始名映射到同一名字）：先注册者保留，后到的工具跳过并记警告——不静默覆盖（注册表既有约定）。
4. `server` id 在配置层校验：`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$`，不合规的条目拒绝该层（用户配置报错 / 项目配置忽略并警告）。

工具集合随会话注册表存在：全量模式的 `ToolRegistry` = 内置工具 ∪ 本会话 MCP 工具。实际模型工具定义与 `/context` 的取值见 [context.md](context.md#11-describecontext-的会话级缓存)。`tools/list_changed` 与崩溃重连重新拉到的工具列表都**先暂存、在下一个边界一次性切换**。边界是主 Turn 开始，以及用户插话写入之后、下一次模型请求之前（[ADR-0086](../decisions/ADR-0086-mcp-steer-boundary.md)）。没有变化时不写环境说明，请求工具定义与前缀逐字节不变；有变化时只影响这次插话之后的请求。按需模式另有 HTTP 重连恢复的例外：注册表中只有固定的 `mcp_search` / `mcp_call` 入口，搜索与分派持有独立的私有 `toolMap`；Turn 内恢复只更新池子，入口说明中的名单与 schema 保持不变，因此请求工具定义不变。普通 `tools/list_changed` 仍等边界，入口名单和模式也只在边界刷新（[ADR-0067 修订](../decisions/ADR-0067-mcp-tool-search.md#修订2026-11-10按需模式的-turn-内重连)）。会话关闭后 MCP 工具随注册表一起消失。

按需模式 `mcp_call` 先按第 4 节尝试恢复目标所属的失败 HTTP 服务器；目标仍不存在或不在本会话工具池时，由工具的 dispatch 返回 unknown_tool，列可用服务器并提示先用 mcp_search；目标工具名的服务器段属于当前不可用服务器时，说明该服务器不可用及原因（[ADR-0071](../decisions/ADR-0071-mcp-availability-notes.md)）；不列注册表里的内置工具名。它在通用执行器的目标查找之前结算，不为 MCP 在执行器增加名字分支（[ADR-0067](../decisions/ADR-0067-mcp-tool-search.md)）。

## 6. 调用与结果映射

`execute` 把一次 `tools/call` 的结果映射为 `ToolResult`：

| MCP 结果 | 映射 |
|---|---|
| `content[].type = "text"` | 文本按序拼接进 `modelContent` |
| `content[].type = "image"` | 通用、受预算地解码并映射到 `ToolResult.attachments`（origin=mcp，不按工具名特殊处理）：单张原始文件不超过 5MB、每边不超过 8000px、每次最多4张且合计8MB；验证 MIME/文件头与 base64，拒绝畸形/过量数据。为保持电脑操控与浏览器截图的像素坐标对齐，MCP 图片仍按原规则处理，不做 [ADR-0090](../decisions/ADR-0090-image-downscale-tiles.md) 的自动缩小与切段。`modelContent` 保留简短占位（含 mime、尺寸、字节数），`output.content` 只保留元数据。后续沿现有附件通道落盘、进模型能力分支与客户端展示 |
| `content[].type = "resource"` | 带 `text` 的按文本拼接（前缀标注 `[resource <uri>]`）；带 `blob` 的记占位 `[resource <uri> (<mimeType>, <N> bytes)]` |
| `content[].type = "audio"` | 占位 `[audio <mimeType>, <N> bytes]` |
| `structuredContent` | 进 `ToolResult.output.structured`（受 `output` 独立上限约束）；当 `content` 无可传回文本时亦序列化进 `modelContent` 供模型消费（同走凭据脱敏与结果裁剪）；SDK 按工具 `outputSchema` 校验，校验器选项与 SDK 默认一致，非标准 format 只记诊断日志（`mcp.event` 的 warning），不打印到终端 |
| `isError: true` | `status: "error"`，`error.code = "mcp_error"`，`modelContent` 为拼接出的错误文本 |
| 传输错误 / 服务器不可用 | `error.code = "mcp_unavailable"`（崩溃、连接断开、重连失败或 HTTP 重连冷却中；冷却时说明剩余时间） |
| 插件按需启动后工具已不存在 | `error.code = "mcp_tool_missing"`（缓存命中的插件服务器在首次调用启动并拉取最新 `tools/list` 后发现该工具已移除；见第 11 节与 [ADR-0100](../decisions/ADR-0100-native-plugins.md)） |
| 服务器返回 JSON-RPC error | `error.code = "mcp_error"`，message 带服务器给的 message |

其余约定：

- **结果预算**：`modelContent` 超 `maxModelChars`（默认 30,000）时走执行器既有路径——截断 + 完整内容落盘 `<sessionsDir>/attachments/<sessionId>/<callId>.txt`（tools.md 第 4 节），MCP 无特殊通道。
- **超时**：以 `traits.timeoutMs` 为准由执行器统一计时；到达即中止信号。
- **取消**：`ctx.signal` 中止时向服务器发送 `notifications/cancelled`（带本次 `requestId`，best-effort），随后不等对端确认即按 `cancelled` 结算；对端不理会取消时进程仍在跑，会话关闭时统一清理。MCP 的取消只是通知不是保证，文档如实说明。
- **服务器→客户端的通知**（`notifications/message` 日志等）：进诊断日志（[observability.md](observability.md)），不进会话事件。

## 7. 权限与可见性

设置页的状态默认取当前会话的 `session.mcpServers()`。连接探测由用户主动操作，不经权限层；未信任项目的条目拒绝探测。stdio 走 spawn → initialize → tools/list → 清理进程树，HTTP 走连接 → initialize → tools/list → 结束会话。草稿未指定 `credentialServerId` 时只使用本次传入的 `secrets`，不查询凭据库；缺少 stored 对应值时失败为 `mcp_secret_missing`。探测结果只保存在界面内存，含耗时、服务器信息、工具和分类错误；stdio 附脱敏的最多 20 行 stderrTail，HTTP 附 httpStatus。精确字段与错误码见 [rpc.md](../protocols/rpc.md#35-mcp)。

- **主体**：`{ kind: "mcp", target: "<server>/<tool>" }`（target 用**服务器原始名**与**工具原始名**，不做规范化——规则匹配与确认框显示的都是用户配置里的名字）。
- **求值**：与 shell 相同的字符串通配符匹配（permissions.md 5.1），`mcp github/*`、`mcp *` 等模式可用；预设中 `network / mcp` 列已就位——`read-only`/`default`/`auto-edit` 为 `ask`，`guarded`/`smart`/`bypass` 为 `allow`；无匹配落 `ask`。
- **Grant**：`mcp` 授权键取 `target` 原值（permissions.md 5.4），"本会话允许 / 本项目始终允许"对该服务器工具精确生效。
- **不可信项目配置**：`mcp` 段整体忽略（第 3 节）——它定义的是要启动的进程，没有"收紧方向"可用。
- 权限确认框展示 `mcp <server>/<tool>`，与既有主体展示一致；`--yes`、非交互拒绝等规则照常。

**状态可见性**：

- 临时事件 `mcp.server`：`{ name, state: "standby"|"starting"|"ready"|"failed"|"crashed"|"stopped", toolCount?, error? }`，在状态转移时发出（`standby` 仅用于命中工具缓存、尚未启动进程的插件服务器）。选**临时**而非持久事件：服务器进程是本次打开的运行态，恢复时重新拉起，写进日志只会让旧版本 Runtime 拒绝恢复（events.md 第 8 节）。
- 失败同时发 `runtime.warning`（`mcp_server_failed` / `mcp_server_crashed` / `mcp_tool_conflict` / `mcp_env_missing`），TUI/CLI 走既有警告渲染；`mcp.server` 另归约进 `SessionView.mcpServers`，桌面端据此在状态栏显示「MCP 未连接」，不在消息流显示这几类状态警告（[view.md](../protocols/view.md) §4、[desktop.md](../apps/desktop.md) 5.2/5.4）。
- `session.mcpServers(): McpServerStatus[]`（只读查询，不产事件）：供 `/mcp` 命令列出每台服务器的状态、工具数与失败原因（[apps/cli.md](../apps/cli.md)）。
- **部分失败降级**：启动失败的服务器不阻塞会话——其工具不存在，模型调用到不存在的工具名时得到 `unknown_tool`（列出可用工具名，与工具名漂移的既有自愈路径一致）。
- **恢复兼容**：历史中含 `mcp__*` 调用、本次打开时该服务器未配置或启动失败——历史回放不受影响（`tool.completed` 是按 `callId` 配对的消息记录，发给 Provider 的请求不校验历史工具名是否仍在 `specs()` 中；openai-compatible 与 anthropic 两个适配器都要在验收中验证这一点，见 roadmap Phase 5）。

## 电脑操控运行时来源（ADR-0082）

Windows 桌面外壳将随附驱动路径经 `NOCTURNE_COMPUTER_USE_BOOTSTRAP` 传给后台，入口读取即删除。CLI/TUI 自行启动不装配来源。来源在后台装配层持有唯一 `mcp --direct` stdio 连接；`RuntimeMcpSource.open(scope)` 可返回 `connection: McpSession` 租约，connector 聚合其工具、启动、准备、变更、状态与收尾。每个租约维护已应用工具集合，关闭会话只退订；总开关关闭和后台退出关闭 owner。普通 MCP 仍保持每会话连接。

版本与全部文件哈希见 `packages/mcp/src/computer-release.json`；构建和本地开发经 `scripts/fetch-computer.mjs` 下载校验官方签名包，启动来源前再次逐文件校验。驱动子进程关闭遥测与启动更新检查，并把驱动自有目录变量（`CUA_DRIVER_RS_HOME`、`CUA_DRIVER_HOME`、`CUA_DRIVER_LOCAL_HOME`、`CUA_DRIVER_CURSOR_THEME_DIR`、`CUA_DRIVER_TELEMETRY_HOME`、`CUA_HOME`）指向 Nocturne 用户数据目录下的 `computer/`；保留系统原本的 `HOME`、`USERPROFILE`、`LOCALAPPDATA`、`APPDATA`，确保 `launch_app` 启动的软件使用用户真实环境（`mcp --direct` 仅在启动时只读尝试 `~/.cua-driver/config.json`，不向用户目录写入文件）。

来源严格按 `COMPUTER_TOOLS` 白名单包装工具，未知工具与 browser、更新、扩展、脚本、批处理、录制/回放不进入模型工具列表。无目标列举、桌面状态、剪贴板、光标控制不声明 app 主体；针对软件的请求声明 app，并由执行器在资源解析阶段调用声明式 `resolveSubject`。身份规则见 [permissions.md](permissions.md) 5.6。仅有未解析 PID/窗口/token 时仍询问，不能用通配 allow 或历史 Grant 跳过。

来源在执行器裁剪输出前保存成功结果的 `snapshot_id → {pid, windowId}`，元素句柄 `<snapshot_id>:<row>` 按快照归属解析软件；优先结构化元数据，缺少时解析文本首行 `window_id=… pid=… elements=… snapshot_id=…`，并兼容逐元素 `element_token` 字段。停止驱动时清空映射。未知快照仍保留未解析 app 主体；确认卡名字行有 PID 时显示 `PID n`，没有 PID 时复用现有标题「操作软件」，不显示身份灰字。不把窗口句柄或元素 token 当软件名，也不借用其他快照的软件身份。

启动主体按驱动的 `launch_path`、`path`、`aumid`、含 `!` 的 `bundle_id`、`name`、普通 `bundle_id` 优先级取目标。异步解析时只读查询 `list_apps`：名称去 `.exe` 后按不区分大小写的精确/最短前缀匹配安装索引，打包结果从 AUMID 提取包族名；显式 AppsFolder 路径按完整值匹配。已解析到 Windows/System32 的 notepad、calc、mspaint 转发 stub，且索引含对应已安装包时，也统一到包族名。自定义路径不套系统 stub 规则，普通 exe 保持小写文件名；不改实际启动入参，不缓存安装索引。索引不可用或未知第三方转发器仍可能无法在启动前获得最终身份。此过程只解析主体，是否询问由权限层判定。

打包应用的显示名在常驻 PowerShell 辅助进程中按包族名读取 `Get-AppxPackageManifest` 的 `Properties.DisplayName`，`ms-resource:` 用包完整名与资源 URI 经 `SHLoadIndirectString` 解析本地化字符串；启动、直接 PID 与 ApplicationFrameHost 子进程解析共用此函数，不使用 exe 的英文 FileDescription 或安装索引名称覆盖。资源不可用时不缓存失败名称，保留身份供显示回退。普通程序使用 `FileDescription`，为空时取去掉 `.exe` 的文件名。名称缓存按身份（不区分大小写）保存一份，PID/创建时间/窗口缓存不重复保存名称。

首次剪贴板写入先备份文本，通用 `ToolDefinition.finishTurn` 在所有 Turn 出口运行；当前剪贴板仍等于该 Turn 最后写入值时才恢复。共享连接序列化驱动调用，所有调用结果（包括无法核对的结果）只返回一次，工具说明要求先观察再决定下一步。图片沿通用附件管线返回。

## 8. 与 Core 的接线

Runtime 管理方法为 `describeMcpServers`、`saveMcpServer`、`deleteMcpServer`、`setMcpServerEnabled`、`probeMcpServer`；只修改 `app` 来源。保存先更新凭据再原子写配置，失败回滚凭据，成功自动重载并 reconcile。创建时任何来源同 id（不区分大小写）均报字段错误；手写来源只读。RPC 同名映射在 `mcp.*`；桌面端为单后台（ADR-0051），服务端重载即覆盖全部已打开会话，无跨后台传播。

```text
apps/cli:  createPlatform() → createMcpConnector(platform)（@nocturne/mcp）
           → createRuntime({ ..., mcp: connector })
core:      wrapSession 中 options.mcp 存在时（空集合也建会话以支持热添加）
           → connector.open({ servers, cwd, workspaceRoot, sessionId, events, diagnostics })
           → McpSession { startup(), prepareTurn?(), renewBrowser?(), recoverTools?(), tools(), status(), reconcile(), applyPendingTools(), close() }
           → 会话注册表 = 内置 ∪ mcpSession.tools()
           → session.mcpServers() 查询；close() 时连接全部关闭
```

- `McpConnector` / `McpSession` / `McpServerConfig` / `McpServerStatus` 接口类型定义在 `tools`（注册接口的消费方），经 `@nocturne/core` 公开导出；`@nocturne/mcp` 只依赖 `@nocturne/core` 的两个公开入口与 `@modelcontextprotocol/sdk`，depcheck 与 `apps/*` 同规则（只允许 `index` / `protocol/index` 两个入口）。
- `RuntimeOptions.mcp` 缺省时整个 MCP 路径不存在（行为与 Phase 4 一致）；测试可注入假 connector 或直接用 `RuntimeOptions.mcpServers` + 假 connector。
- `platform` 的 `spawnPipe(command, args, opts)`：`stdin` 可写、`stdout` 原始字节流（MCP 是换行分隔 UTF-8 JSON-RPC，不走控制台代码页解码）、`stderr` 按控制台编码解码，经脱敏后只进入探测尾部、`kill()` 走进程树终止。这是 platform 的通用能力，`hooks` 也使用它。
- Core 侧的公开导出：`ToolDefinition`、`ToolResult`、`ToolContext`、`ToolScope`、`ToolTraits`、`McpConnector` 等类型经 `@nocturne/core` 导出（纯类型，兼容变更；platform 的 `FileSystem`/`ProcessRunner`/`PathOps` 等类型同理）。
- 外部 agent 的 ACP 接入沿用同类 connector 注入与 `spawnPipe` 进程树清理，但作为 `task` 委派而不是 MCP 工具集合；见 [subagent.md](subagent.md#17-外部-agentacp)。
- `PipeProcess.exited()` 可提前检测根进程退出；`detachOutput()` 可结束被后代占用的本地管道，原 `wait()` 仍等待 close 以保留完整协议尾部。Windows `.cmd`/`.bat` 由平台按 PATH/PATHEXT 解析并引用参数，不按具体命令名称分支；不带扩展名的命令只试 PATHEXT 扩展名（空项忽略、不区分大小写），不命中同名无扩展名文件。不带路径的裸命令**只查 PATH，不搜 cwd**：MCP、Hooks、外部 agent 的 cwd 可能是用户打开的工作区，仓库根目录里的同名 `npx.cmd` 不能冒充用户层配置的命令（项目信任挡不住这一条，因为配置来自用户层）。PATH 里找不到时不把裸命令交给 spawn（libuv 在 Windows 上同样会先搜 cwd），而是模拟一次 spawn ENOENT：`pid` 为 -1，`wait()`/`exited()` 以 `code: null` 结算，各调用方沿用原有的启动失败路径与文案。要用工作区里的脚本，请写显式路径（`.\tool.cmd`、`./tool`、`sub\tool.exe` 或绝对路径），显式路径仍按 cwd 解析；此前依赖 cwd 搜索的裸命令配置需要改成显式路径。POSIX 不受影响（`execvp` 本来就不搜 cwd）。
- **MCP 工具按需加载**（[ADR-0067](../decisions/ADR-0067-mcp-tool-search.md)）：配置 `mcp.toolSearch: "auto" | "always" | "never"`（默认 `"auto"`）。`auto` 在本会话 MCP 工具定义估算超过 10,000 token 时启用按需模式（判定在会话打开与每个 MCP 边界的 `applyMcp`；边界含用户插话，见 [ADR-0086](../decisions/ADR-0086-mcp-steer-boundary.md)。同一次请求内不切换，无变化时提示缓存前缀逐字节稳定）：请求中的工具列表不放那 N 个 `mcp__<server>__<tool>`，换成 `mcp_search({ query, server? })`（说明按服务器列出全部工具名；按关键词匹配名称、说明和参数名，不区分大小写，CJK 按单字拆分，支持完整工具名精确命中，最多返回 5 条）与 `mcp_call({ tool, arguments })`（通过 `ToolTraits.dispatch` 将调用分派给目标工具，参数校验、Hook、权限主体 `mcp <server>/<tool>`、超时与输出预算均按目标工具执行，`tool.started` 写 `target: { name, input }`）。子会话复用父会话 MCP 工具快照并沿用父会话的按需/全量模式，受限池（如 `explore` 只读池）只搜得到、调得到池内工具。`/context` 的 `tools` 段在按需模式下注明「MCP 按需，N 个工具未列出」。

### HTTP 登录

除[内置 Google 插件](#google-内置插件)外，配置了 `Authorization` 头（按键名、不区分大小写，包括 stored 和环境变量引用）时只用该头。其余配置的 HTTP 服务器，包括插件声明的服务器，401 后只发现元数据；可登录时进入 `auth_required` 并警告一次，不打开浏览器。已登录且访问令牌被拒时静默刷新并重试一次；刷新失败保持需要登录，`invalid_grant` 移除令牌。

用户在本机发起登录后，客户端打开授权地址。授权使用 SDK 动态注册、S256 PKCE、一次性 state 回环回调及令牌交换；无注册端点且无已知客户端时不能登录，不提供手填 id。完成后重连同一服务器。取消、超时沿用服务商登录的生命周期。手机与远程客户端只能看状态。

系统凭据库键为 `mcp-oauth/app/<id>/account`、`mcp-oauth/user/<id>/account`、`mcp-oauth/project/<工作区路径 SHA-256>/<id>/account` 或 `mcp-oauth/plugin/<pluginId>/<id>/account`，两个 id 均按 `encodeURIComponent` 编码。记录包含原始 URL、授权服务器 issuer、客户端信息与令牌；URL 改变、退出、删除服务器、卸载所属插件时移除旧记录。无系统后端或明文后端不能登录。回调码、PKCE verifier 和令牌不经过 RPC。

### Google 内置插件

[ADR-0149](../decisions/ADR-0149-google-connection.md) 定义两个服务的固定地址、权限范围与工具表。发行包内置目录发现插件时，核对目录、清单真实路径和唯一 HTTP 目标，从连接器注册表取得对象引用。只有相同引用和对应内置插件身份才能走专用连接。缺任一构建变量时不注册也不展示。复制清单到其他来源仍走普通 MCP。

缺令牌时只在插件概览报告需要登录，不连接、不产生会话状态和工具。复用本机登录生命周期，先校验资源、发行方、授权和令牌端点，拒绝重定向，以 S256 PKCE、离线同意和精确 scope 授权，用 client_secret_post 交换。系统凭据键为 `mcp-oauth/builtin/<service>/account`，跨工作区只存令牌、有效期与授权范围。刷新从当前构建取客户端，网络失败保留凭据，invalid_grant 删除。退出只清本机。开关走插件重载，关闭保留令牌。会话在轮次边界按已授予范围与服务工具表的交集更新。启动、重新启用和轮次准备时两项服务并行，复用 HTTP 的 3 秒等待上限和失败后 30 秒冷却。尚未完成的请求在后台继续，后续轮次不重复等候。网络失败保留已有工具，权限收窄仍撤下对应工具。列表、描述和参数结构不变时沿用原工具对象。

两个无状态目标独立使用 [Google 表单协议](https://developers.google.com/workspace/guides/mcp-elicitation)。请求在 _meta 声明 2026-07-28 和表单能力，接收 JSON 或事件流。input_required 的外部 Markdown 和 enumNames 经提问卡片显示，每轮保留原名、参数，携最新 requestState 和累计 inputResponses 续调。拒绝也是 accept 加所选枚举值。用户取消、中断、会话结束、后台退出、非交互、定时、子代理和不支持的表单走 cancel。切换会话、关闭标签或离开手机页面不代答，其他客户端和重新进入的客户端可继续回答。等待用户期间暂停执行超时。发送中断线或超时不重试。写入前的回读与确认见[权限](permissions.md#内置工具的读写声明)。

## 9. 暂不设计

- **旧版 SSE**：导入时明确提示暂不支持并跳过。

## 10. 桌面与用户浏览器运行时来源

桌面外壳提供回环 HTTP MCP，经 CLI 的桌面后台启动凭证装配为临时来源，不写用户 mcp.json；根会话绑定、子 actor、停用、同名冲突和图片附件映射的契约见 [desktop-browser.md](../protocols/desktop-browser.md)。普通配置的传输、重载与权限语义不变。

桌面浏览器和用户浏览器（`user_browser`，[browser-extension.md](../protocols/browser-extension.md)）的 `RuntimeMcpSource.open()` 声明 `externalAgentExposed`。连接器从运行时来源取得这个标记，写入包装工具的 `traits`，忽略配置、宿主、插件和工具元数据中的同名字段。电脑操控、Gmail 和 Google 日历的连接不提供给外部会话。外部会话即使开启按需加载，也在会话 MCP 服务里逐个列出浏览器工具。

`McpSession.prepareExternalTurn(signal)` 只等上述来源的初始启动，再按第 4 节尝试恢复这些来源的 HTTP 连接。中断只停止等待。进程启动和复用前应用暂存工具，未就绪时照常发送。短暂断线保留已注册工具，调用按第 6 节报告错误。迟到的工具在[下一次发送前](sessions.md#外部-agent-会话)生效。外部会话插话时不准备工具，用户的插话只调用同步的 `renewBrowser()`，恢复用户在浏览器上取消过的操作；一轮进行中点「继续」目标也只调用它。

**用户浏览器来源**（`packages/mcp/src/user-browser.ts`、ADR-0155）：桌面外壳在 Windows 上每次启动后台都以 `NOCTURNE_USER_BROWSER_BOOTSTRAP` 传 `{ version: 1, pipe, secret }`（与内置浏览器凭证同列在子进程剥离名单）；`apps/cli/src/rpc.ts` 读取并删除它后创建 `createUserBrowserSource`，缺失或畸形时不注册来源。内层复用同一 `createMcpConnector` 的 HTTP 客户端和运行时来源：按需连控制管道取得 `{ version, port, secret }`，在 `POST /bindings` 为根会话拿独立 bearer，命名 `user_browser`、`origin: "app"`、`externalAgentExposed`。两个浏览器开关都关时控制管道不存在，来源没有工具；下一轮 `prepareTurn` / `prepareExternalTurn` 重新读取管道，端口或口令变化时关旧会话、建新绑定，因此开关无需重启后台。`callerMeta(ctx)` 把本次权限主体里的 `site` 主机名和根会话标题写进 `_meta["nocturne/caller"]`，只用于外壳核对与标签组名，不改变权限判定地点。外层包装给 `open` / `navigate` 按 URL、其余带标签工具按 `/tab-site` 解析 `site` 主体，`list_tabs` / `close_tab` 不设主体。工具包装的 `finishTurn` 在同一轮收尾时通知外壳断开本轮用过的 actor 的调试；`main` 与外部会话的收尾共用 `finishTurnTools`，所以外部会话退出也会收尾。外壳状态、同意、开关和图标走 Tauri 命令，不经过 MCP 或 RPC。

## 11. 插件来源的 MCP 服务器

通过 Nocturne 安装的插件及自有插件还可以声明 `type: "http"`，走相同的 Streamable HTTP 客户端：URL 与请求头中的插件路径及 `${user_config.KEY}` 单次替换。`sse`、`ws` 不连接。可登录的 401 在插件详情显示「需要登录」；修改配置后按上述 Turn 边界规则重连。配置存储见 [config.md](config.md#市场与插件配置)。

已启用插件可通过清单 `mcpServers`（内联对象或 `./` 相对路径 JSON）或根目录 `.mcp.json` 声明 stdio MCP 服务器（`origin: "plugin"`），`command` / `args` / `env` 单次展开 `${PLUGIN_ROOT}`、`${PLUGIN_DATA}`、`${NOCTURNE_NODE}`，不允许 `{ stored: true }`，与配置文件同名时配置文件优先并跳过发出 `plugin_mcp_conflict` 警告；插件启停时在空闲会话及运行中会话的 Turn 边界随 `reconcile` 增减，详见 [ADR-0100](../decisions/ADR-0100-native-plugins.md)。

**按需启动与工具缓存**（[ADR-0100 修订](../decisions/ADR-0100-native-plugins.md#4-插件-mcp-服务器按需启动补充第-2-节)）：仅作用于插件来源的服务器，配置文件中的服务器行为不变。

- **缓存路径与键**：首次连接取得 `tools/list` 后，以「临时文件 + rename」原子写入 `<NOCTURNE_HOME>/plugins/cache/mcp-tools/`；缓存键为插件 id、服务器 id 加上内置插件版本号（`version`；存在 `.nocturne-plugin/build-id` 时附带 `+<buildId>`）或已安装插件目录指纹（`fingerprint`），内容含服务器信息与工具列表（名称、说明、参数 schema、annotations）。文件损坏或键不匹配一律按未命中处理，不报错。
- **会话打开**：缓存命中时直接用缓存注册工具并进入 `standby`（未启动）状态，不启动进程，可用性检查视为可用；未命中时照常启动取工具列表并写缓存，本会话内不再退出。
- **首次调用**：收到该服务器的第一次 `tools/call` 时拉起进程并完成 initialize 与 `tools/list`（`standby` → `starting` → `ready`，不计入崩溃重连次数）。若实际工具列表与缓存不同，更新缓存并将新工具集暂存到下一个 MCP 边界（[ADR-0086](../decisions/ADR-0086-mcp-steer-boundary.md)）生效；若本次调用的工具已不存在，返回错误 `mcp_tool_missing`。启动后的退出、崩溃与重连规则同普通 stdio 服务器。

## 12. MCP Apps（ADR-0101）

仅对插件来源的 MCP 服务器开放 MCP Apps 扩展（SEP-1865，版本 `2026-01-26`）；用户或项目配置文件里的服务器不启用，其 `initialize` 报文保持不变。详见 [ADR-0101](../decisions/ADR-0101-mcp-apps-host.md)。

- **能力协商**：插件服务器 `initialize` 时在 `capabilities.extensions["io.modelcontextprotocol/ui"]` 声明 `{ mimeTypes: ["text/html;profile=mcp-app"] }`。
- **工具元数据与可见性**：保留工具 `_meta.ui.resourceUri`、`_meta.ui.visibility`、`_meta.ui.surface` 并随工具缓存一并持久化（缓存版本升级后旧缓存按未命中处理，重新拉取 `tools/list`）。`visibility` 缺省为 `["model", "app"]`：
  - 不含 `"model"` 的工具不进入模型工具列表、`mcp_search` 与 `/context` 工具计数，且在工具集不变时保持 `specs()` 逐字节稳定（[ADR-0086](../decisions/ADR-0086-mcp-steer-boundary.md)）；
  - 不含 `"app"` 的工具禁止页面调用；
  - 声明了 `resourceUri` 的工具完成时，在 `tool.completed.ui` 写入 `{ pluginId, serverId, resourceUri, surface? }`（见 [events.md](../protocols/events.md)）。
- **`resources/read` 约束**：经 `readAppResource(pluginId, serverId, uri)` 校验服务器属于该已启用插件；仅接受 `ui://` 开头的 URI，响应仅接受 `mimeType === "text/html;profile=mcp-app"`，内容可为 `text` 或 base64 `blob`，UTF-8 解码后不超过 **8 MiB**（超限拒绝，不截断）。服务器处于 `standby` 时按需启动后读取。
- **页面调用工具**：经 `callAppTool(pluginId, serverId, tool, arguments)` 仅允许调用同一会话、同一插件服务器上 `visibility` 含 `"app"` 的工具；跨服务器或越权插件一律拒绝。调用不写会话日志、不触发 Hook，权限判定完全交由权限层的 `callerSource: "app"` 分支完成（见 [permissions.md](permissions.md#57-mcp-apps-页面调用adr-0101)），返回原始 MCP `CallToolResult`（`{ content, structuredContent?, isError? }`）。

