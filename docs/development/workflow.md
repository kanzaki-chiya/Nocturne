# 开发流程

> 状态：已接受 v0.2 ｜ 规则摘要见 [AGENTS.md](../../AGENTS.md)，本文是完整版本。

## 1. 顺序：先契约，后代码

```text
研究 → 设计文档 → 接口 / 协议 → 实现 → 测试 → 文档复核
```

- 新增或改变行为前，先确认对应的设计文档是否覆盖；没有覆盖就先补文档，写清楚：规则、状态归属、接口、验收场景。
- 涉及公开接口、事件、工具接口、Provider 接口的修改，先改 `docs/protocols/` 中的对应文档。
- 影响多个模块、难以逆转或有明显取舍的决定，新增 ADR（见 [decisions/README.md](../decisions/README.md)）。

## 2. 文档同步清单

每个改动（以及每个阶段结束时）逐项检查：

- [ ] 代码是否改变了设计？→ 更新 `docs/architecture/` 对应文档。
- [ ] 设计是否改变了协议？→ 更新 `docs/protocols/` 对应文档，并检查演进规则（兼容 / 不兼容）。
- [ ] 是否新增了模块或包？→ 更新 [modules.md](../architecture/modules.md)、[repository-layout.md](repository-layout.md)，包内加简短 README。
- [ ] 是否新增了重要文档？→ 更新 [docs/README.md](../README.md)。
- [ ] 是否需要更新 [AGENTS.md](../../AGENTS.md) 中的阅读清单？
- [ ] 是否产生了需要 ADR 的决定？
- [ ] 用户可见行为是否变化？→ 更新 README 或用户文档中的用法说明。

**实现与文档不一致时**，不能默认代码是对的。必须二选一并写明原因：修改实现使之符合文档；或正式修改文档（重大变化配 ADR）。

## 3. 文档写作规则

- 一个概念一个主文档；其他地方一句摘要 + 链接。
- 渐进披露：总览只讲是什么和去哪里找；细节在模块文档；精确字段在协议文档。
- 每篇文档开头写明状态、前置阅读与相关文档。
- 描述当前设计与已排期的计划；不写"以后也许"的长篇设想。明确不做的事写在"暂不设计"一节即可。
- 研究记录放在 `docs/research/`，注明是快照，不作为约束来源。

## 4. 测试要求

- 修改代码 → 运行相关测试 → 必要时补充或更新测试 → 检查对应文档。
- Agent Loop、会话恢复、权限求值、Provider 流式归一化必须有测试覆盖，包括失败路径：
  - Agent Loop：Provider 错误与重试、各种结束原因（`length`、`content_filter`、意外原因）、工具失败、权限拒绝、"拒绝并停止"、中断；每个出口都满足"每个调用恰好一个 `tool.completed`"；
  - 会话：损坏尾部截断、中间损坏拒绝打开、两个进程同时恢复、写入失败进入 `failed`、未结算调用与未结束 Turn 的修复、版本高于自身时拒绝恢复；
  - 权限：不可信项目规则只能收紧、Grant 不能改变 deny、符号链接与 `..` 逃逸、枚举结果过滤、shell 组合命令；
  - 压缩：边界不拆分工具调用对、多次压缩叠加、摘要失败与必须压缩时失败。
- Agent Loop 的测试使用脚本化的假 Provider，不访问真实模型服务；真实 Provider 的冒烟测试单独运行，不进入默认测试集。
- 测试要监听本机随机端口、再用 `fetch` 访问时，用共用的 `scripts/test/ports.mjs`（`listenFetchSafe` / `unusedFetchSafePort`，类型在 `ports.d.mts`）：系统分配的随机端口可能落在 fetch 规范的禁用端口上，Node 的 fetch 会直接报 `bad port`，测试偶发失败。relay、mcp、rpc、cli 与 core 的 HTTP 测试都用它。
- 测试中需要假 `Runtime` 时，从 `@nocturne/core/testing` 导入 `createRuntimeStub(overrides)`（实现在 [runtime-stub.ts](../../packages/core/test/runtime-stub.ts)），不要手写 `as unknown as Runtime` 或 `as never` 对象。
- 测试中禁止使用固定毫秒等待（`new Promise` 配合 `setTimeout`），应等待真实事件 / Promise、`vi.useFakeTimers()` 或 `vi.waitFor()`；机器检查规则见 [eslint.config.mjs](../../eslint.config.mjs)，确需保留的反向断言或测试替身延时用 `eslint-disable-next-line` 注明原因。
- 测试的临时文件写到系统临时目录（`os.tmpdir()`），不得写入仓库工作区。
- 测试不得写入真实系统剪贴板，由测试 setup 拦截。
- 涉及文件系统与子进程的行为需考虑 Windows、macOS、Linux 差异；无法在当前平台验证的，在变更说明中如实写明。
- 代码、测试、文档三者冲突时必须显式指出，不得静默跳过或修改测试迁就实现。

## 5. 验证命令

在仓库根目录运行（以 `package.json` scripts 为准）：

GitHub Actions 的 `ci` 工作流（`.github/workflows/ci.yml`）在推送 main 与 Pull Request 时于 windows-latest 干净检出上依次跑 typecheck、lint、format:check、depcheck、build、`pnpm test:browser-host`（仅新本机程序 crate 的 cargo test）与 test（桌面外壳 Rust 的 cargo test 与真实服务冒烟仍为手动），并在 test 后检查工作区是否干净。发布流水线复用该提交的检查结果，见第 8.1 节。

并行的 Ubuntu 任务 `relay-docker` 在构建后先运行 `pnpm --dir apps/relay test --maxWorkers=2`，覆盖中继包全部测试，再运行 `pack-relay.mjs` 和 `smoke-relay.mjs`。最后调用 `apps/relay/deploy/ci-smoke.sh` 构建 Docker 镜像，验证静态网页、容器内管理命令、正常重启和强制结束后的数据持久化、同卷重复启动保护及正常停止。此任务不推送镜像。

```bash
pnpm install        # 安装依赖
pnpm verify         # 本地日常验证入口（scripts/verify.mjs）：自动清代理，依次跑 typecheck / lint / format:check / depcheck / 相关包测试（--maxWorkers=2）/ build；支持 --base <ref>、--report <绝对路径>、--skip-build、--no-cache
pnpm shot           # 隔离环境启动调试版桌面端并按步骤脚本 CDP 截图（scripts/shot.mjs），详见下方「桌面端截图」
pnpm typecheck      # tsc --noEmit（src 与 test 两套 tsconfig）
pnpm lint           # eslint（strictTypeChecked + stylisticTypeChecked）、stylelint 样式检查（pnpm lint:css，含警告数上限 --max-warnings 577，只能减不能增；实际数低于上限时同样失败，需把上限改成实际数）、gen-tokens --check、桌面端未定义 CSS 变量检查、界面功能地图路径检查（check-ui-map.mjs）与已跟踪 Markdown 的相对链接检查（check-doc-links.mjs，只查目标文件是否存在，不查锚点）
pnpm lint:css       # stylelint 检查 apps/desktop/src/**/*.css（排除 tokens.css），锁定存量间距警告上限 598（实际数低于上限时同样失败，需把上限改成实际数）
pnpm format:check   # prettier --check；修复用 pnpm format
pnpm test           # vitest run，默认测试集：完全离线，不依赖网络/API key/外部服务；各包依次运行，TUI 包内限 4 个 worker，避免渲染测试在并行负载下超时；`CI=true` 时（GitHub runner 明显更慢）core 与 cli 单测超时由 5s 放宽到 30s、TUI 由 15s 放宽到 60s，各包（含 `scripts/` 测试，其超时本地 30s、CI 60s）失败重试 2 次，本地不重试；TUI 测试固定 `CI=false`，避免 Ink 在 CI 下关闭增量渲染。本轮实测大致耗时：core 约 25 秒、TUI 约 312 秒、ACP 约 112 秒、桌面端约 9 秒，全量约 8 分钟；Agent 在本仓库跑全量测试时把 shell `timeoutMs` 设为 1800000，或以后台命令运行。
pnpm -r --workspace-concurrency=1 --no-bail test  # 全部包串行，失败后仍继续看各包结果（scripts/ 测试另跑下一行）
pnpm exec vitest run --root scripts
pnpm depcheck       # dependency-cruiser 依赖方向检查（modules.md 依赖图固化为规则）
pnpm build          # tsdown 构建 packages/core/dist
pnpm build:browser-host  # 构建 apps/browser-host release 并复制到 src-tauri/resources/browser-host（Windows；macOS 跳过）
pnpm test:browser-host   # cargo test --locked 跑本机程序 crate（Windows）
pnpm --dir apps/browser-extension build       # 打 Chrome / Edge 商店扩展到 dist/chrome、dist/edge
pnpm pack:browser-extension                   # 构建、校验并打出 Chrome / Edge 两个可复现商店 zip
pnpm --dir apps/browser-extension run build:dev  # 打开发版扩展到 dist/dev（固定公钥在 dev-key.json）
pnpm --dir apps/browser-extension test        # 假 chrome API 的扩展测试
```

日常改动在本地以 `pnpm verify` 为准（支持 `--base <ref>` 默认 `main`、`--report <绝对路径>` 写 Markdown 汇总、`--skip-build`、`--no-cache`）：自动去掉 `HTTP_PROXY` / `HTTPS_PROXY` 环境变量，按顺序执行 `typecheck`、`lint`、`format:check`、`depcheck`、相关测试与 `build`，任一步失败后继续执行其余步骤并在最后以非 0 退出。每步通过后按「工作区内容指纹 + 步骤名 + 完整命令参数」即时写入当前工作树 git 目录下的 `verify-cache.json`（仅保留最近一个指纹、仅缓存通过步骤，运行期间文件变动则不写），工作区未变时重跑直接复用已通过步骤并在报告中标记为 `PASS (cached)`。传入 `--no-cache` 时本轮忽略已有缓存重跑全部步骤，通过的步骤仍照常写入缓存。本机一次通常要 10–15 分钟（四项静态检查合计约 5.5 分钟，另加相关测试与构建）；Agent 调用时把 shell `timeoutMs` 设为 1800000，或以后台命令运行，不要设 600000。测试范围规则不变，由脚本自动判定：改动所在包跑整包测试；按 workspace `package.json` 递归依赖这些包的下游包，通过 vitest alias 跑 `vitest related --run --passWithNoTests` 只测关联用例；`scripts/` 有改动时跑 `vitest run --root scripts`；仅改了 `docs/`、`site-docs/` 或根目录 Markdown 时跳过测试；vitest 统一加 `--maxWorkers=2` 且各包串行，不跑全量测试（全量交给推送后的 CI）。需要在本地看所有包结果时使用 `pnpm -r --workspace-concurrency=1 --no-bail test`，随后运行 `pnpm exec vitest run --root scripts`。不要用并行的 `pnpm -r --no-bail test` 作为常规全量命令：CLI 的 `rpc.e2e.test.ts` 会执行根目录 `pnpm build`，清空并重建各包 dist，可能与其他测试读取构建产物冲突。普通单测的兄弟包导入应通过 vitest alias 指向源码；CLI e2e 故意运行构建产物，保持独立验证该路径。

在 git 工作树（`git worktree add`）里工作时，读写文件一律用工作树下的绝对路径。相对路径会按进程的当前目录解析，PowerShell `[IO.File]`、.NET API 和部分工具的当前目录可能仍是主目录，改动会写进主目录而不是工作树。

测试或截图时只停自己启动、并记下 PID 的进程，不按进程名停（`taskkill /IM`、`Stop-Process -Name`、`Get-Process <名字> | Stop-Process` 等）。用户正在使用的 Nocturne 安装版与调试包同名（`nocturne-desktop`），按名字停会把它一起关掉。

本地 vitest 按包限制并发（TUI 4 个 worker，core、rpc、cli、desktop、`scripts/` 6 个）。Windows CI 的 TUI 限为 2 个 worker，避免 Ink 帧渲染与工具执行在并行负载下超时。

各包与 `scripts/` 的 vitest 配置都固定 `test.env.NODE_ENV = "test"`（vitest 只在未设置时才默认取 `test`），外层环境——包括 Agent 从 `nctrn` 继承来的值——不影响测试，跑测试前不需要手动设 `NODE_ENV`。

core 的默认测试经 `test/setup-offline.ts` 把全局 `fetch` 限制为只能访问本机地址，访问外网直接报错；需要网络行为的用例自行注入 fetch（如 `modelsDevFetch`）或用 `vi.stubGlobal` 桩掉。rpc 包的同名文件还把 `NOCTURNE_HOME` 指向每个测试文件独立的临时目录，测试不得读写维护者的真实数据目录。

发布前手动运行 `node scripts/update-models-dev-snapshot.mjs` 更新随版本内置的 models.dev 裁剪快照；检查生成文件的模型数、大小与变更。运行时启动不联网，添加服务商或刷新模型列表才更新本地缓存（[config.md](../architecture/config.md)）。

真实 OpenAI 兼容服务冒烟测试与默认测试集分离，不进 `pnpm test`：

```bash
# 需要环境变量（凭据只从环境变量读取）：
#   NOCTURNE_SMOKE_BASE_URL  例如 https://api.deepseek.com/v1
#   NOCTURNE_SMOKE_API_KEY   服务凭据
#   NOCTURNE_SMOKE_MODEL     模型 id，例如 deepseek-chat
#   NOCTURNE_SMOKE_SESSION_HEADER  可选；会话头名，例如 x-opencode-session
pnpm test:smoke     # vitest run --config vitest.smoke.config.ts；未设置时跳过
```

主组服务要求每个请求带会话标识时（如 OpenCode Go 不带 `x-opencode-session` 返回 400 MissingSessionID），设置 `NOCTURNE_SMOKE_SESSION_HEADER`：`openai-compatible.smoke.ts` 与 `reasoning-effort.smoke.ts` 的主组服务商配置随之带上 `sessionHeader`（规则见 [ADR-0031](../decisions/ADR-0031-opencode-presets-responses.md)），未设置时配置不变。这些变量也可以写在仓库根目录的 `.env`（`KEY=value` 格式，已被 `.gitignore` 忽略，不得提交）；冒烟配置启动时加载它，已设置的环境变量优先。冒烟测试覆盖纯文本 Turn、`read` 工具、假 MCP 服务器 `echo` 工具、子代理往返，均在临时生成的工作区中运行。若另设 `NOCTURNE_SMOKE_DEEPSEEK_REASONING_MODEL`（同一 OpenAI 兼容端点上支持推理内容的模型 id），还会验证含 reasoning 历史的多轮回传与聊天模板标记不泄漏；未设时该专项跳过，不把普通 DeepSeek 模型误报为推理模型。另设 `NOCTURNE_SMOKE_IMAGE=1`（要求 `NOCTURNE_SMOKE_MODEL` 真能看图）时，会跑读图冒烟：临时工作区写一张小 PNG，让模型用 `read` 读取并回答主色，断言回复命中颜色词；模型不能看图时该用例会失败而非跳过，故默认不开启。

Core 冒烟配置在加载 `.env` 后自动初始化环境代理：设置 `HTTPS_PROXY` / `HTTP_PROXY` 即可，无需额外设置 `NODE_USE_ENV_PROXY=1`（Node 24.14.0 起；版本与绕过规则见[网络代理说明](../architecture/config.md#网络代理)）。

Anthropic 适配器的冒烟用独立变量，与 `NOCTURNE_SMOKE_*` 分离、互不影响：

```bash
#   NOCTURNE_SMOKE_ANTHROPIC_API_KEY   Anthropic 凭据
#   NOCTURNE_SMOKE_ANTHROPIC_MODEL     模型 id，例如 claude-sonnet-4-5
#   NOCTURNE_SMOKE_ANTHROPIC_BASE_URL  可选；缺省用官方端点
#   NOCTURNE_SMOKE_ANTHROPIC_THINKING_MODEL  可选；同端点支持扩展思考的模型 id
```

未设置时跳过；扩展思考模型变量未设置时，只跳过“缺 finish → 催促 → 兜底轮强制 finish”专项。该用例前两轮临时从模型请求中隐藏 `finish` 工具，以稳定触发原有兜底路径；首轮与催促轮仍由真实服务生成带 thinking 的响应，第三轮仍由真实服务接受含历史 thinking 的强制工具请求。只验证到跳过路径时在汇报中如实说明。

按模型选择协议的冒烟（ADR-0026 §8，`test/per-model-protocol.smoke.ts`）：复用 Anthropic 冒烟的凭据变量，另需一个 Chat Completions 模型 id——

```bash
#   NOCTURNE_SMOKE_ANTHROPIC_API_KEY   双协议网关凭据（两协议共用同一密钥）
#   NOCTURNE_SMOKE_ANTHROPIC_BASE_URL  同时提供 /chat/completions 与 /messages 的网关
#   NOCTURNE_SMOKE_ANTHROPIC_MODEL     Messages 协议模型 id
#   NOCTURNE_SMOKE_MODEL               Chat Completions 协议模型 id（复用 openai 冒烟变量）
```

四个变量齐备才运行（缺一即跳过）：在同一个 `openai-compatible` 条目、同一密钥下，默认协议模型请求 `<baseURL>/chat/completions`，手写 `protocol: "anthropic"` 的模型请求 `<baseURL>/messages`，各跑一轮纯文本对话并断言 `message.assistant.protocol` 分别为 `openai-compatible`/`anthropic`。

OpenCode Go 的三协议冒烟（ADR-0031 §5，`test/opencode.smoke.ts`）用独立变量——

```bash
#   NOCTURNE_SMOKE_OPENCODE_API_KEY            OpenCode Zen/Go 凭据
#   NOCTURNE_SMOKE_OPENCODE_CHAT_MODEL         Chat Completions 模型 id（如 claude-sonnet-4-5）
#   NOCTURNE_SMOKE_OPENCODE_MESSAGES_MODEL     Messages 协议模型 id
#   NOCTURNE_SMOKE_OPENCODE_RESPONSES_MODEL    Responses 协议模型 id
#   NOCTURNE_SMOKE_OPENCODE_GEMINI_MODEL       可选，例如 gemini-4-argon-contributor
```

四个变量齐备才运行（缺一即跳过）：在 `opencode-go` 预设形态（baseURL + `x-opencode-session` + `modelsDevProvider`）下，三个模型各跑一轮带 `read` 工具调用的对话，断言 `message.assistant.protocol` 分别为 `openai-compatible`/`anthropic`/`openai-responses`、每次请求都写 `x-opencode-session`、不出现网关「缺少 x-opencode-session」报错；Responses 模型额外断言推理加密内容的多轮回传。若某 id 实际不走对应协议（models.dev 接口声明与假设不符）会失败而非跳过，此时应核对 models.dev 对该模型的 `npm` 声明。

Phase 2 的 CLI 冒烟（`apps/cli`）：在临时目录生成一个含失败测试的 fixture 仓库，以非交互模式 `nctrn --yes -p "<任务>"` 驱动真实模型完成"阅读项目 → 定位 bug → 修改文件 → 运行测试 → 报告结果"，断言 fixture 的测试在运行后通过。纯文本回复或只读工具调用不算验收。

仅在不含敏感信息的测试工作区中运行冒烟测试——工作区内容会发送给模型服务。文档改动至少检查所有相对链接可达。

助理长期记忆真实模型评测（[ADR-0156](../decisions/ADR-0156-assistant-memory.md)）同样独立于 `pnpm test` 与 `pnpm test:smoke`，通过单独命令运行：

```bash
pnpm build
node --env-file=.env scripts/eval-assistant-memory.mjs \
  --model opencode-go/muse-ember-1.1 \
  --days 30 --mode both --runs 2
```

脚本使用完全虚构的 30 天合成对话（`scripts/eval-assistant-memory-data.mjs`），在临时 `NOCTURNE_HOME` 中分别在「自动整理（`consolidate`）」与「不整理（`baseline`）」两种设置下跑完真实整理流程与两次以上真实摘要，再逐题向助理提问并按确定性规则汇报「记对 / 记错 / 没说过的事编出」三项计数、判错回答与总用量。凭据与端点地址只从 `.env` / 环境变量读取（`NOCTURNE_SMOKE_API_KEY` + `NOCTURNE_SMOKE_BASE_URL`，或 `NOCTURNE_SMOKE_OPENCODE_API_KEY` + `NOCTURNE_SMOKE_OPENCODE_BASE_URL`），不读取用户真实助理日志或记忆。

ADR-0061 Gemini 冒烟只要求 `NOCTURNE_SMOKE_OPENCODE_API_KEY` 与 `NOCTURNE_SMOKE_OPENCODE_GEMINI_MODEL`，覆盖纯文本、带工具调用的后续一步（签名回传）、`high` 思考档位；与三协议回归独立跳过。用例经隔离的 providers.json 和内置快照装配，实际请求走 models.dev `/inference/go/...` 地址，测试输出仅记录 URL，不输出鉴权头。可临时设置模型变量为 `gemini-4-argon-contributor`，无需改 `.env`。

### UI 截图验收清单

修改桌面端或手机网页的界面、布局与样式时，按以下清单逐项验收（设计规范见根目录 [`DESIGN.md`](../../DESIGN.md)，各界面组件、测试与截图定位见 [界面功能地图](ui-map.md)）：

- 改 UI 必须看实际渲染，不凭代码或单测推测视觉结果；
- 深浅色主题各截一张；
- 设置页和布局改动要截宽、窄多个尺寸；
- 涉及手机网页要截 `390×844`；
- 与上一版或效果图并排对比；
- 检查有没有新增说明文字。

#### 桌面端截图（`pnpm shot`）

桌面端截图统一用 `pnpm shot`（`scripts/shot.mjs`），不要临时手写一次性 CDP 脚本：

```bash
# 先构建后台与调试版桌面 exe（未填充打包 resources 时用 TAURI_CONFIG 置空）
pnpm build
TAURI_CONFIG='{"bundle":{"resources":null}}' cargo build --manifest-path apps/desktop/src-tauri/Cargo.toml

# 隔离目录运行步骤脚本截图
pnpm shot \
  --home <隔离目录> \
  --fixture <可选夹具目录> \
  --size 1440x900 \
  --theme light \
  --steps <步骤脚本.mjs> \
  [--port <CDP端口>] \
  [--exe <调试版exe路径>]
```

- **环境隔离**：`--home` 必填且禁止等于或位于真实 `~/.nocturne` 内；`WEBVIEW2_USER_DATA_FOLDER` 自动隔离到 `<home>/webview2`；自动去掉代理环境变量。
- **启动与调试端口**：最小化启动（不抢前台），通过命令行 `--edge-webview-switches=--remote-debugging-port=<端口>` 开启 CDP（不使用会被 wry 覆盖的 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`），经 CDP `Page.captureScreenshot` 截 PNG 并在写入后校验文件存在与 PNG 像素尺寸。
- **前端来源**：默认针对标准调试版 exe（`devUrl=http://localhost:31420`）由脚本自行拉起独立的 `apps/desktop` Vite 开发服务器（改动前端代码后无需重编 Rust）；启动前先检查 IPv4/IPv6 的 `31420` 端口是否空闲，若被已有 `pnpm dev` 占用则直接报错退出，绝不复用或停止已有服务。若传入的是内嵌前端的自定义构建，可加 `--no-vite`。
- **步骤脚本**：`--steps` 指向一个 ES 模块，默认导出 `async ({ eval, click, waitFor, shot }) => {}`（亦提供 `evaluate` 作为 `eval` 的别名，便于严格模式解构）；在其中导航到目标界面并调用 `shot(<绝对路径>)`。
- **进程清理**：结束后只按脚本自身记录的 PID 停止自己启动的桌面端（含 `nctrn rpc` 子进程）与 Vite 进程树，不影响本机其他 Nocturne 或开发服务。

## 6. 许可证与第三方代码

- Nocturne 以 GPL-3.0 发布（见仓库根目录 `LICENSE`）。各包的 `package.json` 使用 `"license": "GPL-3.0-only"`。
- 引入第三方代码、提示词或素材前，确认其许可证与 GPL-3.0 兼容（例如 MIT、BSD、Apache-2.0 可以并入；许可证不明或不兼容的不能并入）。
- 从参考项目复制或改写代码时，保留原版权与许可声明；Apache-2.0 来源（如 ZCode、Codex）还需保留其 NOTICE 中适用的内容，并在文件中注明修改。来源记录在根目录 `THIRD-PARTY-NOTICES.md`（首次引入第三方代码时创建）。
- npm 依赖的许可证同样需要与 GPL-3.0 兼容，新增依赖时检查；v0.1.0 直接依赖的许可证核对见根目录 [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md)。

## 7. 安全与隐私

- 文档、示例、测试数据、日志、提交信息中不得出现真实凭据、个人路径或未授权内容；示例使用占位值。
- 凭据只通过环境变量或用户级凭据文件读取，不写入会话日志与事件。

## 8. 发布

[Google 内置插件](../architecture/mcp.md#google-内置插件)的构建变量为 `NOCTURNE_GOOGLE_CLIENT_ID` 和 `NOCTURNE_GOOGLE_CLIENT_SECRET`。

> 决策见 [ADR-0050](../decisions/ADR-0050-distribution.md)。npm 包名 `nctrn`；桌面端 Windows x64 安装包内随附官方 Node.js 并支持自动更新。

### 8.1 常规发布顺序

1. **版本号**：`node scripts/release-version.mjs <version>` 一次改齐所有 `package.json`、桌面与安卓的 `tauri.conf.json`、`Cargo.toml`、`Cargo.lock` 本包版本、npm 模板，以及源码里的版本常量（core `NOCTURNE_VERSION`、mcp `CLIENT_VERSION`、mcp-server `SERVER_VERSION`、cli `VERSION`、tui `APP_VERSION`、relay `RELAY_VERSION`、plugins-src `PLUGIN_SERVER_VERSION`）；ACP 的 `CLIENT_VERSION` 跟随 core `NOCTURNE_VERSION`；重复执行同一版本号不报错；`--check <version>` 只校验不写（流水线用它核对标签）。
2. **CHANGELOG.md**：为 `<version>` 补一节（`## <version>` 标题格式），[release-notes.mjs](../../scripts/release-notes.mjs) 提取该节作为 Release 说明与 `latest.json` 的 `notes`，同时解析全部版本小节写入 `latest.json` 的 `changelog` 数组（从新到旧，`--notes` 只覆盖 `notes`、不影响 `changelog`）；找不到对应小节会让发布构建失败。
3. **打标签**：审阅变更后先推送 `main`，等该提交的 `ci.yml` 和 `macos.yml` 都通过，再 `git tag v<version>` 并推送标签。
4. **流水线**：`.github/workflows/release.yml` 通过 GitHub API 确认标签所指提交的 `ci.yml` 和 `macos.yml` 最新运行均为 `success`。Windows 随后校验版本与标签，运行带签名的 `pnpm release:build`（内含 `pnpm build`；Tauri 的 beforeBuildCommand 会构建并复制 `nocturne-browser-host.exe`，打包进安装目录的 resources/browser-host，卸载钩子清理原生消息登记）和两种 tgz 安装冒烟，再创建或复用草稿，上传 `setup.exe`、`.sig`、`latest.json`、`nctrn-<version>.tgz`、`nocturne-relay-<version>.tgz`。版本号含 `-` 时创建预发布草稿。ubuntu-latest 与 macos-latest 对两种 tgz 做安装冒烟，并更新草稿说明。Release 仍是草稿时，可以安全重跑失败任务。重跑会覆盖同名资产和结果条目，遇到已发布的 Release 会停止写入。
   macOS 桌面任务等 Windows 与 tgz 冒烟结束后构建通用 `.app` 并做双架构启动冒烟。安卓任务再等它结束，以免覆盖同一份草稿说明。仓库变量 `RELEASE_MACOS_DESKTOP` 缺省关闭，仅在实机验收通过后设为 `true`。开启时核对通用 dmg、更新包与签名，并确认 `latest.json` 保留 `windows-x86_64`，且 `darwin-aarch64` 和 `darwin-x86_64` 共用同一个更新包 URL 与签名。关闭时草稿不应含 macOS 资产。

5. **审草稿**：核对产物（含 `android` 任务附上的 `nocturne-<version>.apk`，见 [android.md](../apps/android.md)）、说明与冒烟结果，确认无误后发布 Release（草稿转正式）。主页由 `pages.yml` 在 Release 发布后自动更新，不需要手动处理（[主页维护](site.md)）。
6. **npm 发布**（暂缓，见 [ADR-0050 修订](../decisions/ADR-0050-distribution.md#修订)；当前命令行版只随 Release 附 tgz）：`.github/workflows/publish-npm.yml`（workflow_dispatch，输入版本号）从已发布的 Release 下载 tgz 后 `npm publish`，走 npm 受信发布（OIDC）；预发布号挂 `next` 标签，不动 `latest`；版本号输入只经环境变量进入 shell，并先按 semver 正则校验。

### 8.2 预发布版（rc）策略

- 预发布版（版本号含 `-`，如 `0.6.0-rc.1`）**不进入 updater 与 npm `latest`**：流水线把它建成 prerelease 草稿；GitHub 的「latest release」不含预发布，桌面端 updater 端点 `/releases/latest/download/latest.json` 因此只指向正式版；npm 侧挂 `next` 标签。
- **唯一例外**：0.6.0 之前用 rc.1 → rc.2 做端到端更新测试。此时还没有正式版用户，维护者发布 rc 草稿时手动取消 prerelease 并勾选「Set as the latest release」，让 updater 能拿到 rc；测试结束后由 0.6.0 正式版发布接替 latest。
- 已装 rc 的用户能收到对应正式版：版本比较按 semver，`0.6.0` > `0.6.0-rc.2`（桌面端 `compareVersions`）。

### 8.3 本地演练

仅验收中继不需要 Tauri：`pnpm build` 后运行 `node scripts/pack-relay.mjs`（默认 dist/relay，可传 `--out`），再运行 `node scripts/smoke-relay.mjs dist/relay/nocturne-relay-<version>.tgz`。pack 脚本保留 relay dist（含 sourcemap），将手机 dist-web 整体放入 public，生成不含 workspace 引用、仅依赖精确 ws 的私有包；版本来自 apps/relay/package.json，无额外版本模板。smoke 在临时前缀安装，通过默认 public 检查 HTTP、管理命令与 5 秒内正常关闭，Windows 通过 IPC 触发同一 SIGTERM handler。完整发布入口在 nctrn pack 后调用 relay pack，二者一起收进 release/<version>/。

`pnpm release:build`（[release-build.mjs](../../scripts/release-build.mjs)）与 CI 调用同一个入口，产物统一收集到 `release/<version>/`（已被 `.gitignore`；每次构建先清空该版本目录）。本机演练时用临时测试密钥签名，并给 `release-build.mjs --config <覆盖.json>` 只覆盖 `plugins.updater.pubkey`，不得把测试公钥写进仓库配置。

```bash
# 测试密钥放 %TEMP%（示例），用完删除
pnpm --dir apps/desktop exec tauri signer generate --ci -p <临时密码> -w <临时目录>/test.key
TAURI_SIGNING_PRIVATE_KEY=<临时目录>/test.key \
TAURI_SIGNING_PRIVATE_KEY_PASSWORD=<临时密码> \
node scripts/release-build.mjs --config <临时目录>/config-override.json
node scripts/smoke-nctrn.mjs release/<version>/nctrn-<version>.tgz   # tgz 安装冒烟
```

### 8.4 一次性配置（维护者）

- **更新签名密钥**：正式密钥已由维护者生成，公钥固定在 `apps/desktop/src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`。私钥留在维护者本机，**必须离线备份**——丢失后已发布版本将无法升级到新签名。仓库 Actions 需要配置 secrets：`TAURI_SIGNING_PRIVATE_KEY`（私钥内容）与 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`（密码）。私钥与密码不进仓库、不进文档。
- **npm 首次发布**：受信发布（trusted publishing）要求包已存在并完成绑定。首个 `nctrn` 版本由维护者本机执行 `npm publish packaging` 产物手动发布，随后在 npmjs.com 为包绑定本仓库的 GitHub Actions 受信发布（workflow `publish-npm.yml` + 指定 environment 可选）。绑定后 CI 发布不再需要 `NPM_TOKEN`。
