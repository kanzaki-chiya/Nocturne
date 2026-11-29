# ADR-0132 外部 Agent 第一批配方：Codex、opencode、Pi、Oh My Pi、Antigravity

- 状态：已接受
- 日期：2026-11-30

产品方向已确认。本批在 ADR-0130 的一次性启用框架下接入五个新配方，并把配方系统推广为两类：原生 ACP 与适配器桥接。

## 1. 两类配方与声明式区分

ACP 直连有两种形态，行为差异全部以配方数据表达，Core 与连接层不按配方名写分支：

- **adapter**：CLI 自身不说 ACP，由随版本固定的 npm 适配器桥接（ADR-0130 的原始形态）。启用流程：发现 CLI → 准备适配器（下载/校验/布局）→ 握手 → 保存。受管条目的启动形态是 `node <适配器入口>`。
- **native**：CLI 自带 ACP 子命令，直接以发现的 CLI 做 agent 进程，无适配器、无下载、无网络动作。受管条目的启动形态是 `<cli> acp`。

区分键是配方的 `kind` 字段；适配器型配方才有 `adapterPackage/adapterVersion/adapterEntry/adapterNodeArgs/cliExecutableEnv/prependCliDirToPath` 等字段，原生配方只有 `cliCommand`（调用形态，供界面副标题展示）。受管标记沿用 `managedAdapter`：适配器型写入 `{recipe, adapterVersion}`，原生写入 `{recipe}`（无版本——没有可随包固定的版本对象）。

## 2. 六个配方与固定顺序

设置页列表按配方表顺序固定呈现：Claude Code、Codex、opencode、Pi、Oh My Pi、Antigravity。六行共用同一行结构（图标、名称、副标题、开关），行内不出现品牌以外的装饰。

| 配方名 | 展示名 | 类型 | 启动形态 | 适配器（固定版本，许可证） |
|---|---|---|---|---|
| claude-code | Claude Code | adapter | node + claude-agent-acp | @agentclientprotocol/claude-agent-acp 0.113.0（沿用 ADR-0130） |
| codex | Codex | adapter | node + codex-acp，CODEX_PATH 指向本机 codex | @agentclientprotocol/codex-acp **2.12.1**（Apache-2.0） |
| opencode | opencode | native | `opencode acp` | — |
| pi | Pi | adapter | node + pi-acp，pi 目录前置进 PATH | pi-acp **0.0.35**（MIT） |
| omp | Oh My Pi | native | `omp acp` | — |
| antigravity | Antigravity | native | `agy acp` | — |

版本与形态核实（维护机 2026-11-30）：opencode 1.19.4 / codex 0.166.0 / pi 1.7.0 / omp 18.6.0 / agy 1.5.18；`opencode acp`、`omp acp`、`agy acp` 均为 CLI 原生子命令。Pi 是 `@earendil-works/pi-coding-agent`（pi.dev，badlogic/pi-mono 的延续分叉），Oh My Pi 是 [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi)（omp.sh，pi-mono 分叉）。

## 3. 适配器闭包与生成流程

`codex-acp` 与 `pi-acp` 以与 Claude 相同的机制随包固定：npm install 闭包的安装清单（`adapter-manifest-<recipe>.json`），运行时按 sha512 校验解包。两条额外事实已核实：

- `codex-acp` 2.12.1 声明运行时依赖 `@openai/codex ^0.172.0`，但它是版本约束而非源码检查；随附闭包**不**含 `@openai/codex` 的平台原生二进制（任何时候不随适配器分发 CLI 运行时）。本机 `CODEX_PATH` 优先指向用户已装 codex；闭包里仍按 npm 依赖关系带上 `@openai/codex` 的 JS 引导层，因为 codex-acp 的模块解析需要它。
- `pi-acp` 0.0.35 通过 cross-spawn 以名字 `pi` 从进程 PATH 解析 pi CLI（`--mode rpc`）。因此 pi 配方把发现的 CLI 目录前置进适配器进程的 PATH 条目；pi CLI 本体始终来自用户本机安装。

清单生成脚本（`scripts/build-acp-adapter-manifest.mjs`）泛化为全部适配器型配方。npm 的 semver 解析随时间漂移（已实测 `cross-spawn` 7.0.6→7.1.2），为保证**同一版本号重跑输出逐字节一致**，每个配方携带 `adapter-lock-<recipe>.json`（首次完整安装产生的 package-lock 快照）作为种子；已验证 Claude Code 清单重跑逐字节一致。

## 4. CLI 发现

发现逻辑不再内嵌 Claude 专属路径，全部由配方数据驱动：

- PATH 逐目录查找 `cliBinaryName`（Windows 按 PATHEXT）；
- npm shim（`.cmd/.bat` 或无扩展名脚本）命中后按 `cliNativePaths` 在旁挂 `node_modules` 布局里找原生二进制（覆盖 Claude Code 的 `claude.exe` 与 opencode npm 布局的 `opencode.exe`）；找到原生则使用，找不到照常使用 shim；
- `cliExtraDirs` 声明常见安装位置（Windows 已知位置之后追加 POSIX 的 `~/.local/bin` 与 `/usr/local/bin`），`${VAR}` 与 `~` 在发现时展开。Windows Antigravity 官方安装位置 `%LOCALAPPDATA%\agy\bin` 由此覆盖；omp/codex/pi/opencode 的常见安装路径经 npm shim（PATH）、`~/.local/bin` 与 `/usr/local/bin` 覆盖。

## 5. 认证引导

握手遇到 `-32000`（Authentication required）时，错误消息逐字引用对方 `authMethods[].description`（来自错误载荷 `data.authMethods`，opencode 实测为「Run `opencode auth login` in the terminal」）；没有可用描述时退回通用登录提示。界面与命令行不得编造登录命令——此前的"请在终端运行 claude 并登录"硬编码文案已移除。

## 6. 名称冲突的数据保留规则

手写/自定义条目与配方同名时：

1. 该手写条目抑制同名受管默认行（沿用 ADR-0130），列表不重复出现两行，手写条目原样保留、可继续管理；
2. 一次性启用流程**拒绝**覆盖：在任何网络/进程动作之前以 `external_agent_name_conflict` 失败，提示移除或改名手写条目后重试；
3. 唯一允许覆盖的是同配方的受管条目（`managedAdapter.recipe` 相等），语义是重启用/升级；
4. 其他受管条目或任何手写条目同名时，准备与保存都失败，配置内容不被改写。

## 7. 已知限制（如实呈现）

- **pi 经 pi-acp**：外部 Nocturne 会话注入的 MCP servers 不透传给 pi（pi-acp 不支持）；pi 不经我们代理 fs/terminal（无 fs/terminal 委托）。这些限制记录于用户文档。
- Pi 的配置固定在 `~/.pi`（无配置目录重定向变量）；omp 是 pi-mono 分叉，`PI_CONFIG_DIR` 等变量经配方透传白名单传给进程。
- codex/omp/agy 的版本向下兼容不设下限门槛（适配器与 CLI 均无版本检查）；过旧版本的功能缺失按握手/会话错误如实呈现。

## 8. 验收

离线单测覆盖：清单与配方一致性（含原生排除）、合成 tarball 的安装布局与完整性、CLI 发现的新位置（`cliExtraDirs` 模板展开、PATH 优先、npm 旁挂原生）、原生配方准备（无网络、无 adapterVersion）、pi 的 PATH 前置、认证描述原文传递、名称冲突三种形态、设置页六行顺序/副标题/品牌图标、原生与适配器详情页对照。另按 ADR-0130 第 4 节的方式以隔离 home + 假 CLI 做截图核对。
