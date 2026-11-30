# ADR-0046：桌面端第一版：Tauri 外壳经 RPC 驱动 nctrn 后台

- 状态：已接受（维护者 2026-10-04 确认：要求用户自装 Node；React + Vite；第一版范围按第 5 节；只出 Windows 安装包；左栏采用按项目分组的会话树并支持置顶；上下文用量可点开查看占比）
- 日期：2026-10-04

## 背景

维护者 2026-10-03 选定 Tauri 做桌面端，理由是不想像 Electron 应用那样臃肿（[ADR-0044](ADR-0044-rpc-stdio.md) 背景）。ADR-0044 已经把进程外接口做完并随 0.5.0 发布：`nctrn rpc --stdio` 一个进程一个 Runtime、一个客户端，可以同时打开多个会话；服务商配置是"描述 + 准备 + 提交"的数据接口，登录拆成请求与通知；`@nocturne/rpc/client` 只依赖 `@nocturne/core/protocol`，传输由使用方注入（`LineTransport`）。

桌面端还缺这些决定：Node 从哪里来、外壳与后台怎么连、一个窗口对应几个后台、前端用什么技术栈、第一版做哪些界面、怎么打包和测试。本 ADR 把它们定下来。

现状约束：

- Runtime 的工作区根目录在进程启动时绑定（`nctrn rpc --stdio` 取进程 cwd），项目配置 `.nocturne/config.json`、权限规则、文件索引都跟着它走。一个后台只能服务一个项目目录。
- 维护者的验收环境是 Windows 11 + WebView2；macOS、Linux 没有日常测试条件。
- 默认测试集完全离线，`pnpm build` / `pnpm test` 不能要求装 Rust。

## 决定

### 1. 进程结构

```
┌──────────── Tauri 应用（一个进程）────────────┐
│ WebView 前端（TS）        Rust 外壳            │
│  @nocturne/rpc/client ⇄  逐行转发、进程管理    │
└─────────────────────────────┬─────────────────┘
                              │ stdin/stdout（JSON-RPC，按行）
              ┌───────────────┼───────────────┐
        node nctrn.mjs   node nctrn.mjs   …   每个有打开会话的项目一个后台
        rpc --stdio      rpc --stdio          cwd = 项目目录
```

- **一个项目一个后台，打开会话时才启动**。用户在某个项目里新建或打开会话时，Rust 外壳才以该项目目录为 cwd 启动一个 `nctrn rpc --stdio` 子进程；同一项目的多个会话共用这个后台，与 ADR-0044 第 2 节"一个进程多个会话"一致。一个项目的会话全部关闭后，它的后台退出。不同项目互不影响，一个后台崩溃不波及其他项目。
- **会话列表不依赖各项目的后台**。会话存储是全局的（`<NOCTURNE_HOME>/sessions`），任意一个后台的 `runtime.listSessions` 都能列出所有项目的会话。前端用任意一个运行中的后台查询列表；窗口打开期间至少保留一个后台（最近使用的项目），没有会话打开时也不退出。
- **一个窗口**。第一版只有一个主窗口，左栏是按项目分组的会话树（第 5 节）。多窗口留到以后。
- **前端是唯一的 RPC 客户端**。Rust 外壳不解析报文、不调用任何 RPC 方法，只做三件事：启停子进程、按行转发 stdin/stdout、把子进程退出通知前端。所有 Nocturne 语义（会话、权限、登录）都在前端经 `@nocturne/rpc/client` 处理，Core 不为桌面端改行为。

### 2. Node 运行时

后台就是 `nctrn` 本身的单文件构建（`nctrn.mjs`，无 `node_modules`），随应用放在资源目录。Node 本体按以下顺序查找：

1. 环境变量 `NOCTURNE_NODE` 指定的可执行文件；
2. 应用资源目录里随附的 `node(.exe)`（第一版不随附，见下）；
3. `PATH` 上的 `node`。

找到后先运行 `node --version` 检查 `>= 24.14`（与 CLI 的 `engines` 一致）。找不到或版本过低时，前端显示一页说明：当前找到的版本、要求的版本、Node 官网链接、"重新检测"按钮，不启动后台。

**第一版不随附 Node**，要求用户自己装 Node 24.14+。理由：随附 Node 会让安装包从十几 MB 涨到四五十 MB，和选 Tauri 的初衷相反；目标用户是开发者，本来就要装 Node 才能用 CLI。查找顺序里预留了第 2 步，以后要做"开箱即用"版本时只需把 `node.exe` 放进资源目录，不改代码。

### 3. 外壳与后台的连接

Rust 外壳提供四个 Tauri 命令，前端用它们实现 `LineTransport`：

| 命令 | 作用 |
|---|---|
| `backend_open { workspace, channel }` | 查找 Node、以 `workspace` 为 cwd 启动后台，返回 `backendId`；之后 stdout 的每一行经 `channel`（Tauri `Channel`）推给前端，子进程退出时推一条带退出码的关闭消息 |
| `backend_send { backendId, line }` | 写一行到 stdin（外壳负责加 `\n`） |
| `backend_close { backendId }` | 关闭 stdin，等待子进程自行退出（[rpc.md](../protocols/rpc.md) 第 6 节的清理流程），5 秒后仍未退出则强杀 |
| `node_probe {}` | 返回第 2 节的查找结果（路径、版本、是否满足），供说明页使用 |

- 前端的 `TauriLineTransport` 把 `send` 映射到 `backend_send`，`onLine` / `onClose` 映射到 channel 消息，`close` 映射到 `backend_close`。`@nocturne/rpc/client` 不改。
- **日志**：外壳不记录 stdin/stdout 的内容。`provider.setCredential` 等方法的参数含密钥明文（[rpc.md](../protocols/rpc.md) 第 7 节），只允许在两个进程之间的管道里出现。子进程的 stderr 是 rpc.md 规定的诊断与警告输出，外壳保留最近 500 行放在内存里，前端可在"后台日志"面板查看；不写盘。
- **退出**：关闭主窗口时，外壳对所有后台执行 `backend_close`，全部退出（或超时强杀）后再退出应用。Windows 上子进程放进 Job Object，外壳被强杀时后台一起结束，避免孤儿进程。
- **崩溃**：后台意外退出时，前端在该项目顶部显示横幅（退出码与 stderr 最后几行）和"重启后台"按钮。重启后对原先打开的会话逐个 `resumeSession` 并 `subscribe { afterSeq }`，按 ADR-0044 第 5 节回放衔接。

### 4. 前端技术栈

- **TypeScript + React + Vite**。TUI 已经用 React（Ink），团队熟悉；会话视图的折叠逻辑在 `@nocturne/core/protocol` 的 `reduceSessionView` 里（[view.md](../protocols/view.md)），与框架无关，桌面端直接复用。
- **样式**：普通 CSS + CSS 变量。颜色变量按 TUI 主题的语义名（`accent`、`muted`、`selectionBg`、`border`、`success`、`warning`、`error` 等）定义深色与浅色两套，跟随系统，也可在设置里切换。第一版不引入组件库。
- **Markdown**：选用一个只把 Markdown 转成 React 元素、默认不渲染原始 HTML 的库（候选 `react-markdown`，许可证与体积在实现时核对）；代码块高亮第一版只做等宽与语言标签，不引高亮库。模型输出不可信，**任何情况下都不用 `dangerouslySetInnerHTML` 渲染模型或工具输出**。
- 新增依赖都在实现时列入 [repository-layout.md](../development/repository-layout.md) 第 6 节的工具链表并注明许可证。

### 5. 第一版界面范围

主窗口布局：

```
┌────────────────────────┬──────────────────────────────────────────────┐
│ Nocturne            ⌕  │ nocturne › 修复服务商页状态                   │
│ ＋ 新会话               ├──────────────────────────────────────────────┤
│ 置顶                    │ › 服务商页刷新后还显示已失效                  │
│   发布 0.5.0  [nocturne]│ ● 读取 packages/core/src/config/load.ts       │
│   重设计前端  [Inkloom] │ ● 编辑 load.ts  +2 −1           [展开 diff]   │
│ 项目                    │ ┌ 需要确认 ─────────────────────────────────┐ │
│ ▾ nocturne           ＋ │ │ shell: pnpm test                          │ │
│  ▌● 修复服务商页状态    │ │ [允许一次] [会话内允许] [项目内允许] [拒绝]│ │
│     桌面端 ADR   2 小时 │ └───────────────────────────────────────────┘ │
│     展开显示（还有 12） ├──────────────────────────────────────────────┤
│ ▾ Inkloom            ＋ │ 输入消息，Enter 发送，Shift+Enter 换行         │
│   ● 修复预览页面 待确认 │                                              │
│ ▸ omp                 4 ├──────────────────────────────────────────────┤
│ ⛁ 服务商  ⚙ 设置        │ gpt-5.5 · 思考 high · smart · 上下文 12% · 缓存 83% │
└────────────────────────┴──────────────────────────────────────────────┘
```

第一版包含：

- **项目与会话**：左栏是按项目分组的会话树。项目来自已有会话的工作目录，加上用户用「打开项目」（系统文件夹对话框）手动添加的目录；从列表移除只隐藏，不删会话。每个项目默认列最近 5 个会话，其余折进「展开显示」；项目标题旁的 ＋ 在该项目里新建会话。运行中的会话带主色圆点，等待权限确认的会话（包括其他项目里的）带警告色圆点和「待确认」，被其他进程锁定的会话显示锁，打开时提示可强制打开。
- **置顶**：会话可以置顶，置顶区在会话树上方，每条都标出所属项目。置顶列表、手动添加与隐藏的项目都是桌面端自己的界面状态，存在应用数据目录，不进 Core。
- **对话**：消息流按 view reducer 的条目渲染（用户消息、助手回答、思考折叠、工具调用卡片、diff、警告与通知）；输入框支持多行、粘贴或拖入图片（`attachments`）；运行中可中断。
- **权限与提问**：`permission.requested` 和提问请求显示为消息流底部的卡片，按钮与 TUI 相同；界面只把用户的选择回传，不做任何判定（[permissions.md](../architecture/permissions.md)）。
- **输入框的斜杠命令**：支持与 TUI 相同的会话命令和补全（`/compact`、`/model`、`/effort`、`/preset`、`/context` 等），手动压缩只走命令，界面上不另设按钮。
- **底部状态栏**：模型、思考档位、权限预设（点击切换，对应 `setModel` / `setReasoningEffort` / `setPermissionPreset`）、上下文用量、缓存命中、Turn 状态。点上下文用量弹出占比面板：总量与预算、按 `describeContext` 报告各段（系统提示、工具定义、项目说明、环境与任务清单、对话历史、图片）的堆叠条与数值，对话历史再按用户消息、助手回答、工具调用与结果、压缩摘要细分。
- **上下文报告的历史细分**：现有 `ContextReport` 的 `history` 段只有总数。在该段增加可选字段 `breakdown`（`user`、`assistant`、`tool`、`summary` 各自的字符数与估算 token），由 Context Builder 在组装历史时顺带统计；TUI `/context` 同步显示。这是 Core 公开类型的增量扩展，按 [rpc.md](../protocols/rpc.md) 第 8 节先改公开 API，RPC 自动带出，主文档 [context.md](../architecture/context.md)（`ContextReport` 说明处）同步。
- **服务商**：原生表单走 `describeProviderSetup` → `prepareProvider` → `commitProvider`；账号登录走 `login.*`，授权地址用系统浏览器打开，远程粘贴用输入框；模型列表与模型设置编辑。
- **设置**：`describeSettings` / `updateSettings`，逐项保存，规则与 [ADR-0045](ADR-0045-fullscreen-page-shell.md) 第 7 节相同；模型角色、安全审查。

第一版不包含（以后另行排期）：回退与分叉界面、MCP 服务器管理、多窗口、系统托盘、自动更新、代码签名、内置终端、文件树与编辑器、macOS/Linux 安装包。

### 6. 安全边界

- Tauri capabilities 只开放第 3 节的四个命令、文件夹选择对话框和"用系统浏览器打开链接"；不启用 fs、shell、http 插件，前端不能直接读写文件或启动进程。
- 打开链接只接受 `https:` 和 `http://127.0.0.1` / `http://localhost`（本机回调页），其他协议忽略。
- CSP 只允许加载应用自带资源，禁止远程脚本、样式和 `eval`；图片附件预览用 `blob:`。
- 前端不持久化任何凭据或会话内容；项目列表、置顶的会话 id 与窗口尺寸存在 Tauri 的应用数据目录，内容只有路径、id 与布局。

### 7. 仓库与构建

- 新增 `apps/desktop`：`src/`（前端）、`src-tauri/`（Rust 外壳）、`index.html`、`vite.config.ts`。
- 依赖方向：`apps/desktop/src` 只能引 `@nocturne/rpc/client` 和 `@nocturne/core/protocol`，不能引 `@nocturne/core` 运行时、`apps/*`、Node 内置模块；在 `.dependency-cruiser.cjs` 增加 `desktop-*` 规则强制。
- **默认流程不需要 Rust**：`pnpm typecheck`、`pnpm lint`、`pnpm test` 覆盖 `apps/desktop/src` 的 TS 代码；`pnpm build` 不构建桌面端。桌面端单独用 `pnpm desktop:dev`（Vite + `tauri dev`）和 `pnpm desktop:build`（打包）。Tauri CLI 作为 `apps/desktop` 的开发依赖安装，不要求全局装。
- **后台构建脚本**：新增 `scripts/bundle-nctrn.mjs`，用 tsdown `noExternal` 把 `apps/cli` 打成单文件 `nctrn.mjs`。`desktop:build` 先跑它，再把产物放进 `src-tauri` 资源目录。v0.7 的分发复用同一脚本。
- 版本：桌面端与 `nctrn` 同版本发布；握手时比对 `protocolVersion`，不一致直接报错（ADR-0044 第 3 节），正常打包不会出现。
- 安装包：第一版只出 Windows NSIS 安装包（按当前用户安装，不需要管理员权限），未签名，SmartScreen 会提示。

### 8. 测试

- **前端**：Vitest + jsdom。用 `createMemoryTransportPair` 接一个假服务端（或真实 `@nocturne/rpc/server` + 假 Provider 的 Runtime），测试会话列表、消息流渲染、权限卡片回复、服务商表单字段错误（`-32005` 的 `data.field`）、后台断开横幅与重连回放。进入默认测试集。
- **Rust**：`cargo test` 覆盖逐行切分（半行、超长行、CRLF）、Node 版本解析、关闭超时；不进入默认测试集，在 `desktop:build` 前运行。
- **手测**：维护者在 WT 之外的真实窗口里验收，按第 9 节每步列出的清单进行；界面改动以截图核对。

### 9. 实现分步

1. **骨架与连接**：`apps/desktop` 脚手架、Rust 四个命令、Job Object、Node 查找与说明页、`TauriLineTransport`；界面只做打开项目、握手、列出会话。
2. **对话**：新建/恢复/关闭会话，消息流、输入框与斜杠命令、中断，权限与提问卡片，状态栏切换模型、档位、预设，上下文占比面板（含 Core 的历史细分与 TUI `/context` 同步）。
3. **服务商与设置**：服务商表单、登录、模型设置；设置页。
4. **打磨与打包**：图片附件、后台崩溃与重连、后台日志面板、深浅主题；`bundle-nctrn` 脚本与 NSIS 安装包；文档同步（新增 `docs/apps/desktop.md`，更新 modules.md、repository-layout.md、README）。

每步完成后维护者验收再进入下一步。

## 后果

- 桌面端不改 Core 与 RPC 协议，验证了 ADR-0044 的接口足够驱动一个完整客户端；若实现中发现缺口，按 [rpc.md](../protocols/rpc.md) 第 8 节先补公开 API，再暴露到 RPC。
- 一个项目一个 Node 进程，同时打开多个项目时内存按进程数增长（每个后台约一百多 MB）。换来项目之间完全隔离，且与 Runtime 绑定工作区的现有设计一致。
- 要求用户自装 Node，没装 Node 的人第一次打开会看到说明页；以后可以出随附 Node 的版本而不改代码。
- 仓库多了 Rust 代码和 Tauri 工具链，但只影响 `desktop:*` 脚本，默认的检查与测试流程不变。
- 需要新增 `docs/apps/desktop.md` 作为桌面端主文档，ADR 只记录决定。

## 备选方案

- **随附 Node（Node SEA 或直接带 `node.exe`）**：开箱即用，但安装包大三四倍。保留为以后的选项，见第 2 节。
- **用 Bun / Deno 编译成单个可执行文件**：体积比随附 Node 小一些，但 Core 依赖 Node 的 `child_process`、DPAPI 调用方式和一些 Node 24 行为，换运行时要重新验证，风险大于收益。
- **一个后台服务所有项目**：进程少，但 Runtime 绑定工作区，需要改 Core 让工作区随会话走，影响配置加载、权限规则与文件索引，超出桌面端第一版的范围。
- **Rust 外壳解析 RPC、前端调 Tauri 命令**：Rust 侧要重写一遍类型与方法，和 `@nocturne/rpc/client` 重复；且密钥会经过 Rust 的结构化处理，日志边界更难守。
- **前端用 Svelte / Solid**：产物更小，但团队已有 React 经验，view reducer 与 TUI 的条目渲染思路可以直接参照；体积差异对桌面应用不关键。

## 修订

### 2026-10-04：普通对话、左栏结构与第 1 步验收中的偏差

第 1 步验收时维护者确认了以下调整，正文保留原决定，以本节为准。

1. **普通对话**。除项目内的会话外，增加不属于任何项目的"普通对话"，工作区固定为 `<NOCTURNE_HOME>/workspace`（不存在时由桌面端创建）。不用安装目录，是因为卸载或重装会清掉安装目录、装在 Program Files 时没有写权限，且 CLI 用户没有安装目录；不用用户主目录，是为了不把主目录当工作区加载。cwd 等于该目录的会话归入左栏「对话」分区，以前在其他目录建的会话仍按项目显示，不迁移。想把数据挪出 C 盘时设置 `NOCTURNE_HOME` 即可整体搬走；第 3 步的设置页另加「普通对话工作区位置」，属于桌面端界面状态，不进 Core。Core 不需要改动，普通对话只是 cwd 固定的会话。
2. **启动即有一个后台**（修订第 1 节"打开会话时才启动""至少保留一个后台（最近使用的项目）"）。应用启动时以普通对话工作区为 cwd 启动一个后台，用它列出全部会话，并在窗口打开期间常驻；项目的后台仍按原规则在打开该项目的会话时才启动。因此第一次启动、没有任何项目时，左栏也能直接列出全部会话。
3. **左栏结构**（修订第 5 节的布局草图）。从上到下：「＋ 新会话」、置顶、「对话」（普通对话平铺，最近 5 条加「展开显示」）、「项目」（按项目分组，规则不变）。「项目」标题行右侧的「…」和「＋」在鼠标悬停时显示：「＋」打开项目（系统文件夹对话框），「…」弹出菜单：排序（最近活动 / 名称，默认最近活动）和「已移除的项目…」（列出用「从列表移除」隐藏的项目，可逐个恢复）；项目行悬停显示的「＋」在该项目里新建会话。去掉左栏底部的「＋ 打开项目…」。
4. **过滤空会话**。没有用户消息（`firstText` 缺省）且未被锁定的会话不在桌面端左栏显示；TUI `/resume` 不受影响。
5. **空状态**（第 2 步实现）。没有选中会话时，主区居中显示图标、一句标题和输入框，输入框上方切换「普通对话 / 选择项目」，默认普通对话；项目列表的最后一项是「打开其他文件夹…」。
6. **界面状态的存放位置**（修订第 5 节"存在应用数据目录"）。置顶、手动添加与隐藏的项目等界面状态存 WebView 的 localStorage，键与结构见 [desktop.md](../apps/desktop.md)。
7. **Node 版本**（修订第 2 节"与 CLI 的 engines 一致"）。实现按 `>= 24.14.0` 检查，CLI 与仓库根的 `engines` 同步提到 `>=24.14`。
8. **第五个外壳命令**（补充第 3 节）。第 4 步的后台日志面板需要查看运行中后台的 stderr，增加 `backend_stderr { backendId } → string[]`，返回外壳缓存的最近 500 行，前端需要时才拉取，stderr 平时不进前端。第 1 步只在后台退出时随关闭通知带出最近 500 行。
9. **普通对话工作区命令**（补充第 3 节）。增加 `plain_workspace {} → string`：解析 `<NOCTURNE_HOME>/workspace`（`NOCTURNE_HOME` 规则与 Core 相同），不存在时创建（POSIX 上新建目录 0700），返回绝对路径。单独成命令而不并入 `backend_open`，是因为前端归类「对话」需要这个路径、目录必须由外壳创建，而 `backend_open` 仍只接受已存在的目录，前端不能借它创建任意目录。外壳命令因此共六个（含第 4 步的 `backend_stderr`）。
10. **超长行**（补充第 3 节）。stdout 单行超过 64 MiB 时，外壳在 stderr 记一行说明并结束该后台，不丢弃这条报文后继续运行，避免对应请求一直挂起。
11. **文档时间**（修订第 9 节第 4 步）。`docs/apps/desktop.md` 在第 1 步已新增，后续各步随实现更新。

### 2026-10-04：第 2 步验收后的输入框与消息流

第 2 步验收时维护者确认了以下调整，视觉依据是 `Z:\nocturne-mockups\desktop-v2.html`（仓库外的效果图）。

1. **输入框统一**（修订第 5 节"底部状态栏"）。空状态和会话内用同一个输入框组件。卡片内工具栏：左侧 ＋ 菜单，右侧模型、思考档位和发送键（运行中变为中断）。思考档位只显示档位名，不画信号格，因为各模型的档位数不同。卡片下方的托盘放目录标签和权限预设；目录标签在空状态可选（普通对话、各项目、「打开其他文件夹…」），会话内只读。空状态选好的模型、档位、预设在发第一条消息时随 `createSession` 传入。底部状态栏只保留 Shell、上下文用量、缓存命中和 Turn 状态。修订第 5 条空状态里的「普通对话 / 选择项目」切换由托盘的目录标签承担，空状态标题随目录变化。
2. **＋ 菜单与图片附件提前**（修订第 9 节）。＋ 菜单有「添加图片…」（系统文件对话框，也支持粘贴和拖入）和「引用文件…」（按 `fileIndex` 模糊搜索，插入 `@路径`；普通对话工作区置灰）。图片附件从第 4 步提前到第 2 步返工。
3. **斜杠命令收窄**（修订第 5 节"输入框的斜杠命令"）。桌面端按桌面操作习惯，界面上有对应操作的功能不再提供斜杠命令：模型、档位、预设、Shell、上下文、新建与切换会话都只走界面。斜杠命令只保留界面上没有对应操作的 `/compact` 和 `/mcp`。输入其他 TUI 命令时提示对应的界面位置，不作为消息发出。
4. **消息流收紧**。用户消息靠右显示为气泡，助手回答不加角色标签；工具行和 diff 标题用相对会话工作目录的路径和简短结果，不显示毫秒级耗时；允许类的权限决定和权限预设切换等回执不进消息流，拒绝只留一行提示；权限卡片只写操作与一句原因，命令或路径单独一行并截断。顶部路径用 `~` 缩写用户主目录。
5. **会话内恢复状态栏**（同日补充，修订本节第 1 条）。输入框卡片内的模型、档位标签和卡片下方的托盘只在空状态出现。进入会话后，输入框只留 ＋ 菜单和发送键（运行中为中断），快捷键提示并入占位文字；底部状态栏恢复为第 5 节原样：模型、思考档位、权限预设、Shell（均可点击切换），以及上下文用量、缓存命中和 Turn 状态。

### 2026-10-05：第 2 步返工验收后的窗口与显示调整

第 2 步返工的后续几轮验收中，维护者确认了以下调整。显示细节的主文档是 [desktop.md](../apps/desktop.md) 第 5 节，这里只记录决定。

1. **自绘标题栏**（修订第 5 节布局与第 6 节权限）。主窗口关闭原生标题栏（`decorations: false`），右侧主区顶部自绘 32px 标题栏，左栏延伸到窗口顶部；空白处可拖动、双击最大化，右端是最小化、最大化/还原、关闭，关闭悬停为红底白字。贴靠、还原尺寸与边框缩放交给系统，不自行计算。为此 capabilities 增加六项 `core:window:*` 权限（最小化、切换最大化及其 drag-region 内部版本、关闭、开始拖动、查询最大化），仍不授予 `core:default`。Windows 11 最大化按钮悬停时的贴靠布局菜单暂不提供。
2. **会话内输入框为两层**（细化上一节第 5 条）。会话内输入框与空状态卡片同一结构：上层文字区，下层工具行左侧 ＋、右侧发送键（运行中为中断），只是不带模型、档位标签和托盘；不压成单行。
3. **状态栏始终单行**（补充第 5 节"底部状态栏"）。窗口变窄时只收缩模型名并省略，悬停显示全名；主区宽度不超过 700px 时先隐藏累计缓存命中和上下文进度条，保留上下文数值与 Turn 状态。
4. **消息流的显示规则**（补充上一节第 4 条）。diff 只在标记列显示 `+`/`-`，增删两行对齐且正文用默认文字色，只以背景区分；失败的工具行标红「失败」，下一行是一句中文简述，完整错误原文默认折叠；压缩回执只显示「上下文已压缩」；不足一秒的思考只显示「思考」；Turn 结束回执用中文（如「已中断」）；「回到最新消息」放在输入框上方的独立一行，不压正文。空状态占位文字为「输入消息，@ 引用文件」，不提斜杠命令。
5. **历史图片缩略图**（补充"后果"第一条）。消息流里的历史图片需要读回附件字节，这是 RPC 的缺口；按"后果"所述先补公开 API 再暴露到 RPC，新增 `RuntimeSession.readAttachment` 与 `session.readAttachment`，约束见 [ADR-0044](ADR-0044-rpc-stdio.md) 2026-10-05 修订。用户气泡里的图片进入可视区后加载缩略图，失败时退回文件名标签；工具结果里的图片暂不显示缩略图。

### 2026-10-05：第 3 步验收后的设置区、凭据状态与 RPC 补充

第 3 步（9b9c13b）验收后，维护者确认了以下调整，作为第 3 步返工实现。

1. **设置区接管左栏**（修订第 5 节布局草图底部的「⛁ 服务商 ⚙ 设置」与第 9 节第 3 步）。服务商和设置合并为一个设置区，进入后左栏整列换成设置导航，会话树不再显示；理由是设置是独立的操作模式，保留会话列表既挤占内容宽度，也容易在编辑一半时误点切走，与常见桌面应用的做法一致。

   ```
   ┌────────────────────────┬──────────────────────────────────────────────┐
   │ ← 返回                  │ 服务商                                        │
   │                        ├───────────────┬──────────────────────────────┤
   │   常规                  │ 已配置         │ opencode-go  当前   [换密钥]… │
   │   模型                  │ ● opencode-go │ 类型 · 地址 · 认证 · 凭据 …   │
   │ ▌ 服务商                │ ● chatgpt     │ 模型表                       │
   │   外观                  │ 可添加 …       │                              │
   └────────────────────────┴───────────────┴──────────────────────────────┘
   ```

   - 左栏底部只留一个「设置」入口（齿轮），打开时进入「常规」；原「服务商」入口去掉，改为导航里的一项。空状态和状态栏的模型菜单底部加「管理服务商…」，直接进入「服务商」。
   - 导航四项：**常规**（权限预设、安全审查、Shell、压缩阈值、普通对话工作区）、**模型**（默认模型与档位、子代理/看图/轻量模型）、**服务商**（现有服务商页，页内的「已配置 / 可添加」列表保留为第二列）、**外观**（主题）。设置项的保存规则不变（ADR-0045 第 7 节）。
   - 「← 返回」或 Esc 回到进入前的会话或空状态，保留其滚动位置；设置区内切换导航不触发返回。自绘标题栏与窗口按钮不变。
   - `/provider`、`/settings`、`/theme` 的提示文案改为指向「设置」中对应的导航项。

2. **账号凭据状态以刷新令牌为准**（修订 Core 的 `describeProviders`，TUI `/provider` 同步受益）。现在 ChatGPT、Grok 账号的 `credentialStatus` 按访问令牌的 `expiresAt` 计算。访问令牌有效期短，过期后在下一次请求时自动用刷新令牌续期，所以长时间不用后列表显示「已失效」，发一条消息才变回「有效」，误导用户去重新登录。改为：访问令牌过期但刷新令牌仍在、且没有发生过终止性刷新失败时，状态为 `valid`；只有刷新被服务端拒绝（`invalid_grant`、`refresh_token_expired` 等终止性错误）或记录缺失时才是 `expired` / `missing`。终止性刷新失败需要能被下一次 `describeProviders` 看到（记在凭据记录里或等效机制，由实现决定）；`describeProviders` 不为算状态而发网络请求。主文档 [provider-setup.md](../architecture/provider-setup.md) 第 1 节的状态说明同步。

3. **RPC 补充**（按"后果"第一条：先补 Core 公开 API，再暴露到 RPC；主文档 [rpc.md](../protocols/rpc.md)）。第 3 步实现时发现的缺口一并补齐，均为增量字段或新增方法，旧客户端不受影响：
   - `PrepareProviderResult` 增加 `models`：上游返回的模型摘要数组，每项含 id、显示名、推理、图片输入、上下文、最大输出（缺省的字段省略），与详情页模型表同口径。桌面端获取结果按效果图显示前几个名字，可展开为限高、内部滚动的完整列表。
   - `prepareProvider` 与 `commitProvider` 都检查名称冲突：新 id 不得与合并后任一层已有的服务商同名（不分大小写），以 `-32005` 和 `data.field: "name"` 报告，准备阶段就能发现重名。此前重新添加同名服务商会静默覆盖已有条目，这一行为作为缺陷一并修正，不保留兼容路径（规则见 [provider-setup.md](../architecture/provider-setup.md) 第 2 节「名称唯一性」）。
   - `ProviderOverview` 增加 `authKind`（`apiKey` / `env` / `account` / `external-file` / `none`）。桌面端删除按预设登录名和显示文案推断认证类型的代码，按钮组只看这个字段。
   - `LoginStarted` 增加 `expiresAt`（Unix 毫秒），登录等待卡片的倒计时以它为准，删除前端按服务商写死的超时。
   - 新增 `runtime.reloadConfig {}`：重新加载全部配置（服务商、凭据、设置）、重建 Provider 注册表并推 `runtime.providersChanged`，与变更方法之后的重载走同一串行队列；运行中的 Turn 不受影响，下一个 Turn 起生效。桌面端是多后台的协调者：任一后台完成服务商变更（收到 `providersChanged`）或 `updateSettings` 成功后，对其他已连接的后台各调用一次 `reloadConfig`。后台之间不直接通信，Core 不感知多进程。
   - 不做：RPC 请求的中途取消。「取消获取」继续由前端丢弃结果并释放晚到的草稿。

4. **窄窗口状态栏的让位顺序**（细化上一节第 3 条）。宽度不够时依次隐藏：累计缓存命中 → 上下文进度条 → Shell 项 → 模型名前的服务商前缀；模型名本身最后才省略，且至少保留约 10 个字符，悬停显示全名。避免出现模型名被挤成「o…」而其他项都还完整的情况。

### 2026-10-06：第 4 步实现中的偏差与补充

第 4 步（后台日志面板、崩溃恢复、单文件后台与 NSIS 安装包）实现时确认了以下细节，正文与 [desktop.md](../apps/desktop.md) 以此为准。

1. **已退出后台的 stderr 不可再读**（细化修订 8 的 `backend_stderr`）。后台退出即从注册表移除，`backend_stderr` 对已退出后台返回 `unknown_backend`——缓冲随进程回收，不保留可查询的副本。退出后唯一的 stderr 副本在 `closed` 消息的尾部里，由崩溃横幅展示。日志页的空态文案已写明这一点。
2. **崩溃恢复流程**（细化第 9 节第 4 步）。后台退出时前端把该后台上的已打开会话标为 `dead`，各保留 `SessionView` 与 `lastSeq`，空闲清理跳过、当前会话保持选中。「重启后台」只重开退出的那一个后台，随后逐会话 `resumeSession` 并以 `afterSeq: lastSeq` 重新订阅（取得退出期间落盘但没收到的持久事件）；恢复失败的会话单独记录并保持 dead，不阻塞其余会话，重新打开时重试。打开 dead 会话自动走同一恢复流程，不另设手动「恢复会话」按钮。
3. **握手失败带出 stderr 尾部**。`BackendPool.ensure` 在握手失败（含后台 spawn 后秒退）时等待 `exited` 拿到退出码与 stderr 最后几行并入抛出的错误——否则横幅只显示「连接已断开」，后台死因完全不可见。这正是排查出第 4 条问题所需的诊断通道。
4. **release 资源路径要剥 verbatim 前缀**（补充第 4 节）。Windows 上 Tauri 的 `resource_dir()` 经 `canonicalize` 返回 `\\?\` 前缀路径，Node 不能正确处理 `\\?\X:\…` 形式的入口参数（退化成 `lstat 'X:'`，EISDIR 退出码 1）。`AppState` 构造时统一 `strip_verbatim_prefix` 还原（`\\?\UNC\` → `\\`，`\\?\X:\` → `X:\`，其余保持原样），后台脚本与随附 Node 查找都消费还原后的路径。ADR 正文未提这个细节，属实现必要项而非设计变更。
5. **单文件后台的可选依赖处理**（细化第 9 节第 4 步打包）。`scripts/bundle-nctrn.mjs` 用 tsdown 把 `apps/cli` 打成单文件 `resources/nctrn.mjs`（全部依赖内联、不拆 chunk、shebang 保留、target node24、产物 .gitignore）。两处可选依赖按最小方式处理：`react-devtools-core`（Ink 的可选 peer，仅 `DEV=true` 才探测）别名成空模块；`bufferutil` / `utf-8-validate`（`ws` 的可选加速依赖，仅 devtools 路径间接引入）经 `WS_NO_BUFFER_UTIL` / `WS_NO_UTF_8_VALIDATE` 禁用。产物复制到无 `node_modules` 的目录可独立完成 `--version`、`--help` 与 `rpc --stdio` 握手。
6. **NSIS 打包参数**（细化第 9 节第 4 步）。`bundle.active: true`、`targets: ["nsis"]`、`installMode: "currentUser"`（装进 `%LOCALAPPDATA%\Nocturne`，无需管理员）、不签名、`resources` 把 `resources/nctrn.mjs` 映射到资源目录根；不打包 Node。根 `package.json` 新增 `desktop:build`：`pnpm build` → `bundle-nctrn.mjs` → `cargo test`（第 129 行要求的 Rust 测试）→ `tauri build`，`pnpm build` 本身不触发桌面构建。卸载器只删安装目录，`%APPDATA%\io.github.kanzaki-chiya.nocturne` 用户数据按 Tauri 默认保留。

### 2026-10-06：随附 Node 与自动更新（ADR-0050）

[ADR-0050](ADR-0050-distribution.md) 随分发方案把本 ADR 的两处第一版取舍改掉，正文保留原决策记录，实现以修订后为准：

1. **随附 Node**（修订第 2 节"第一版不随附 Node"）。安装包随附官方 Windows x64 Node（`scripts/node-version.json` 固定版本与官方压缩包 SHA-256，`scripts/fetch-node.mjs` 下载校验后只解出 `node.exe` 与 `LICENSE` 进 `resources/node/`，由 `bundle.resources` 装进安装目录）。查找顺序不变：`NOCTURNE_NODE` → 随附 → `PATH`，随附不再只是预留位。为消除说明页歧义，`backend_open` 成功后往该后台 stderr 缓冲写一行 `[nocturne-desktop] Node <来源>：<路径>（<版本>）`。Windows-only 发布使"安装包变大"的代价只落在桌面安装包上，npm 包不受影响。
2. **自动更新**（修订第 5 节"不包含自动更新"）。Tauri v2 updater + process 插件：`tauri.conf.json` 开 `bundle.createUpdaterArtifacts`，`plugins.updater` 配 minisign `pubkey` 与 GitHub Release `latest.json` endpoint、Windows `installMode: "passive"`。前端更新服务（`src/updater.ts`）按启动一次 + 24 小时节流检查，`autoUpdate`/`lastUpdateCheck`/`pendingUpdate` 存进 prefs；发现新版本在窗口底部提示（不打断输入），有非空闲会话先确认中断数，下载/签名失败可重试，装完重启。自动检查失败只写外壳日志（新增 `app_note`/`shell_log` 命令与「后台日志」页的「外壳」条目），手动检查在设置 › 常规。CLI 不做在线更新检查。
3. **NSIS 打包参数更新**（修订第 6 条）。"不打包 Node"作废：`resources` 增加 `resources/node/{node.exe,LICENSE}` 映射；`desktop:build` 链插入 `fetch-node.mjs`。`pnpm release:build`（`scripts/release-build.mjs`）是发布总入口：bundle → npm pack → 取 Node → cargo test → tauri build → 生成 `latest.json`，产物进 `release/<version>/`；GitHub `release.yml` 与 `publish-npm.yml` 复用同一入口，流程细节见 [workflow.md](../development/workflow.md) 第 8 节。

### 2026-10-07：问题报告后的服务商编辑与文件引用打开

维护者根据桌面端问题报告拍板：

- **编辑自定义服务商（U-07）**：服务商详情的操作行加「编辑」，打开与添加同款的对话框并预填当前值。只对自定义服务商开放，内置预设的地址由程序维护，不提供编辑。服务商 ID 锁定（会话、最近模型、默认模型都按 ID 引用）；显示名称、Base URL、协议、自定义请求头可改。密钥不在这里显示也不回传，仍走「更换密钥」。Base URL 或协议变化时，保存前用新配置拉一次模型列表，结果显示在对话框里（拿到多少模型、当前会话在用的模型是否还在）；失败时允许「仍然保存」，与添加流程一致。保存走已有的 `saveSetupProvider` replace 模式；TUI 服务商页是否加同样入口另议。
- **回答中的文件引用（U-09，方案 A）**：会话正文里形如 `路径` 或 `路径:行号[-行号]` 的引用，只有能在当前工作区内解析到存在的文件时才渲染成链接样式；不存在的保持普通行内代码。点击打开菜单：「用 <编辑器> 打开」（默认动作）、「复制路径」、「在资源管理器中显示」。存在性检查经后台公开接口完成，前端不直接读文件系统。工作区外的绝对路径只提供「复制路径」和「在资源管理器中显示」，不直接打开，避免点到可执行文件。
- **打开文件用的编辑器**：「设置 › 常规」新增「打开文件用」，默认「系统默认程序」（经已有的 opener 插件，不带行号）；检测到 VS Code、Cursor 时可选，选中后带行号跳转（`code -g file:line` 同类参数）。设置存应用数据，不进 `settings.json`。
- **侧边预览（方案 B）不做**：留给后续的侧边栏面板（编辑器、终端、内置浏览器），见路线图。

### 2026-10-07：U-07 实现与上一条修订的出入

- **会话标识请求头也可改**：上一条只列了显示名称、Base URL、协议、自定义请求头；实现把 `sessionHeader`（上游按此请求头区分会话）也放进编辑对话框，与添加表单字段一致。它不影响鉴权（密钥仍走「换密钥」），只改上游区分会话的标记位。
- **RPC 形状**：上一条说"保存走已有的 `saveSetupProvider` replace 模式"——Core 侧确实如此（`updateSetupProvider` 读条目、合 patch、经 `saveSetupProvider` replace 落盘，凭据保留在凭据存储）。但 RPC 层新增了三个独立方法（`provider.describeSetupProvider` 预填、`provider.probeSetupProviderModels` 候选探测、`provider.updateSetupProvider` 提交），而不是复用 `prepare/commit` 草稿流程：编辑不需要草稿生命周期，`parseUpdatePatch` 逐字段校验、`mutateAndReload` 触发重载与通知。
- **探测失败的「仍然保存」不带新清单**：与添加流程一致，但语义是"保留原模型列表"（`patch.models` 缺省），不是清空。

### 2026-10-07：U-09 实现与修订的出入

- **工作区外存在的文件也给链接样式**：修订说"只有能在当前工作区内解析到存在的文件时才渲染成链接样式"。实现是：工作区外**存在**的文件同样渲染链接样式，但点击菜单只有「复制路径」和「在资源管理器中显示」，没有「打开」项——否则这条路径连复制入口都没有。不存在的文件保持普通行内代码。直接打开可执行文件的风险仍被挡住（opener/`code` 都碰不到它）。
- **存在性接口是 session 级批量只读**：`session.resolveFiles({ paths })` 按会话工作区解析（相对路径相对工作区），一次查完一整条消息的候选，不产生事件。行号解析在前端（`splitCodeRef` 从尾部剥 `:行[-行]`，Windows 盘符冒号不受影响），不进后台。
- **编辑器打开走两个新外壳命令**：系统默认程序与资源管理器显示复用 opener 插件的 JS API（`openPath`/`revealItemInDir`，无新增插件）；VS Code/Cursor 带行号启动走新增 Rust 命令 `open_in_editor`（`code/cursor -g file:line`），是否安装走 `detect_editors`（只查 PATH 与默认安装位置，不启动进程）。capability `main` 加两条 allow；构建配置其余不变。
- **流式实时回复不链接化**：流式中引用不完整，只对落盘历史消息解析。

### 2026-10-07：改为单后台（ADR-0051）

第 1 节「一个项目一个后台，打开会话时才启动」、修订「启动即有一个后台」中「项目的后台仍按原规则启动」，以及备选方案里否决「一个后台服务所有项目」的理由，由 [ADR-0051](ADR-0051-desktop-single-backend.md) 取代：桌面端只保留以普通对话工作区为 cwd 的常驻后台，所有会话在其中创建和恢复，工作区随会话。崩溃恢复流程不变，范围扩大到全部打开的会话。

### 2026-10-08：文件引用的系统默认打开改走外壳命令

0.7.0 的 U-09 实现漏授 `opener:allow-open-path` 与 `opener:allow-reveal-item-in-dir`，点击文件引用菜单报 "not allowed by ACL"。补授权时发现「系统默认程序」直接对工作区文件调用 opener，`.bat`、`.ps1`、`.py` 等按系统默认方式打开就是执行。改为新增外壳命令 `open_with_default`：脚本与可执行类型改为在资源管理器中显示，其余交给系统默认程序；capability 只加 `opener:allow-reveal-item-in-dir` 与 `allow-open-with-default`，不授予 `opener:allow-open-path`。上一条修订中"系统默认程序复用 opener 插件的 JS API `openPath`"一句由此取代。

### 2026-10-08：文件引用改为左键打开、右键菜单

修订「回答中的文件引用（U-09，方案 A）」规定点击打开菜单，每次打开都要两次点击。改为参照常见编辑器与文件管理器的习惯：工作区内的引用左键按「打开文件用」直接打开（以后有内置浏览器与内置编辑器时，HTML 左键默认在内置浏览器打开，其余文件左键在内置编辑器打开，外部程序留在右键菜单），右键菜单为「打开」「资源管理器」、检测到的编辑器逐个一行、「复制绝对路径」「复制相对路径」。工作区外的引用仍不提供打开，左右键都只开菜单（资源管理器、复制绝对路径）。引用样式由行内代码改为类型图标加路径。`session.resolveFiles` 结果新增可选 `relativePath`（只在工作区内给出），属兼容扩展。菜单图标使用通用图标，不使用编辑器商标。

### 2026-10-08：常规设置支持 Shell 选择

Shell 行不再仅只读：无会话时也经运行时级 listShells / setShellSetting 探测与保存，菜单数据与状态栏共用；被环境变量或手写配置覆盖时保持只读。已打开会话下一次调用起生效，具体规则见 [config.md](../architecture/config.md)。

### 2026-10-08：压缩回执按种类区分

修订中「压缩回执只显示『上下文已压缩』」改为按 `context.compacted` 的种类显示：修剪为「已省略较早的工具输出」，摘要为「上下文已压缩为摘要」。自动压缩多数时候只是修剪，统一写「已压缩」会让人误以为生成了摘要。文案只在 Core 定义（`compactedNoticeText`），桌面端直接显示 notice 原文，仍不显示种类、序号或 payload。

### 2026-11-15：修剪不再显示回执

修剪频繁且回执没有提供有用信息，因此取消上一条修订中的修剪提示；摘要回执保留。各端遵循[视图协议](../protocols/view.md#3-持久事件归约)。

### 2026-10-14：RPC 不再只接一个客户端

背景里「一个进程一个 Runtime、一个客户端」是 0.5.0 时的情况；现在一个 Runtime 服务一条本机连接和多条远程连接，见 [ADR-0052](ADR-0052-remote-web-client.md) 与 [RPC 协议](../protocols/rpc.md)。桌面端仍是唯一的本机连接。

### 修订 2026-11-02

桌面端和手机网页的输入框占位统一改为「输入消息」，不再写「@ 引用文件」或斜杠命令提示。原因：用户确认界面不写说明文字。

macOS 桌面包的发布门槛见 [ADR-0110](ADR-0110-macos-desktop.md)。覆盖 Apple Silicon 和 Intel 的通用包见 [ADR-0135](ADR-0135-macos-universal.md)。
