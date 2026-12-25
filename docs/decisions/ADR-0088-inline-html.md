# ADR-0088：回复内嵌页面（`render_html` 与隔离空壳沙箱）

- 状态：已接受
- 日期：2026-11-11

## 背景

模型在展示对比表、统计图、结构示意图、界面草图或轻量交互演示时，自包含的单文件 HTML 明显比纯文本或静态代码块更直观。Nocturne 同时运行在桌面端（Tauri + WebView2 / WKWebView / WebKitGTK）、手机网页（经密文中继提供静态资源）、安卓 App（Tauri + Android WebView）与终端 TUI 四种客户端上，需要一套统一的数据契约与三端一致的图形渲染沙箱。

三端图形宿主的 `Content-Security-Policy` 均为 `script-src 'self'`（桌面端 `apps/desktop/src-tauri/tauri.conf.json`、安卓端 `apps/android/src-tauri/tauri.conf.json`、中继 `apps/relay/src/csp.ts` 的 `staticCsp`）。按 CSP3 规范（见 `w3c/webappsec-csp#700`），`srcdoc`、`blob:`、`data:` 的 `<iframe>` 会继承嵌入方文档的策略容器，页面内的内联 `<script>` 与内联 `<style>` 会被宿主策略拦截；而为宿主放宽 `'unsafe-inline'` 会削弱主界面自身的跨站脚本防线。

此外，在 Tauri 2（`wry`）上，Windows WebView2 的 `AddScriptToExecuteOnDocumentCreated` 与 Android WebView 的 `addDocumentStartJavaScript(..., setOf("*"))` / `@JavascriptInterface` 会把初始化脚本与底层 `window.ipc` 注入到主窗口内的所有子框架，且 Tauri 把 `register_uri_scheme_protocol` 注册的自定义协议视为本地源（`Origin::Local`）。若不在 IPC 密钥层隔离主框架与子框架，沙箱内的脚本将能调通主窗口的外壳命令。

## 决定

### 1. 七项边界决定

1. **允许沙箱脚本**：页面内允许运行内联脚本与内联样式，但关在无同源权限的沙箱中，碰不到 Nocturne 界面 DOM、会话数据、本地存储与 Tauri 外壳命令。
2. **完全断网**：页面内禁止任何网络请求；远程脚本、样式表、图片、字体、`fetch`、`XMLHttpRequest`、`WebSocket` 一律拦截，资源只能内联（允许 `data:` 图片/字体/媒体与页内生成的 `blob:` 图片/媒体）。第一版不做按本地工作区路径引用图片。
3. **禁用外跳与副作用**：页面内的链接跳转、表单提交、`window.open` 弹窗、`<a download>` 下载、原生模态框（`alert`/`confirm`/`prompt`）与顶层页面导航一律无效。
4. **自适应高度、折叠与全屏**：页面框无标题栏、无说明文字；高度随内容自适应并夹紧在 `48px`–`4096px` 之间；内容高于 `420px` 时默认折叠至 `420px`，底部渐隐并居中放置展开/收起箭头按钮；桌面悬停或聚焦（手机窄于 `600px` 常显，`44px` 触控区）在右上角显示全屏按钮；全屏遮罩挂在窗口根部，仅提供下载（保存为 `.html`）与关闭两个图标按钮。
5. **仅主会话可用、免确认**：内置工具 `render_html` 只对主会话开放；因其 `permissionSubjects` 为空（第二版起带 `images` 时为每个路径一条 `read` 主体，见文末）且 `traits.mutates` 为 `false`，在 `read-only` 权限预设与计划模式（`/plan`）下均直接可用且不产生权限确认；通过工具特性 `traits.mainSessionOnly: true` 从子代理工具池中排除（显式传入 `tools: ["render_html"]` 亦被过滤）。
6. **完成后再显示**：参数流式到达期间（`tool.input.delta`）及工具执行中仅显示动词为 `页面` 的普通工具行，不在流式阶段渲染半成品 HTML；工具成功完成后隐藏该次调用的工具行，直接原地渲染内嵌页面（运行失败时保留工具行报错）。
7. **显示时动态注入主题**（**已由文末 2026-11-25 修订替代**）：落盘保存的 HTML 原文不写入当前主题色值；客户端在显示时读取宿主计算样式，向空壳页动态注入一组稳定的主题 CSS 变量与 `color-scheme`。切换深浅色或外观字体字号时通过 `postMessage` 热更新空壳页样式，不重新加载页面、不丢失页面内脚本与交互状态。不涉及被编辑项目自身的设计系统。

### 2. 独立空壳页、CSP 与 Tauri 子框架 IPC 封锁

三端共用唯一静态空壳源文件 `apps/desktop/public-web/sandbox.html`，通过独立来源响应头赋予空壳页专属 CSP，宿主再经 `postMessage` 将 HTML 文本与主题变量交给空壳页：

- **桌面端与安卓端**：通过 `Builder::register_uri_scheme_protocol("nct-sandbox", ...)` 提供空壳页（Windows 与 Android 映射为 `http://nct-sandbox.localhost/sandbox.html`，macOS 与 Linux 为 `nct-sandbox://localhost/sandbox.html`）。协议处理器只接受无查询串的 `GET`/`HEAD` `/sandbox.html`，其余路径或方法一律返回 `404`。桌面内置浏览器的内部地址黑名单同步登记 `nct-sandbox` / `nct-sandbox.localhost`；安卓 `on_navigation` 仅额外放行精确的 `http://nct-sandbox.localhost/sandbox.html`。
- **手机网页与中继**：`sandbox.html` 随 `dist-web` 打包进 `apps/relay/public/sandbox.html`；中继仅对该路径返回空壳页专属 CSP，不接触端到端加密的 HTML 正文。
- **空壳页响应头 `Content-Security-Policy`**：
  ```text
  default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; frame-ancestors <宿主源>; sandbox allow-scripts
  ```
  其中 `<宿主源>` 在中继为 `'self'`，在桌面端为 `http://tauri.localhost tauri://localhost`（调试构建附加 `http://localhost:31420`），在安卓端为 `http://tauri.localhost`（调试构建附加 `http://localhost:31421`）。
- **嵌入方 `<iframe>` 属性**：固定为 `sandbox="allow-scripts"`，不含 `allow-same-origin`、`allow-top-navigation`、`allow-popups`、`allow-forms`、`allow-downloads`、`allow-modals`，使子框架处于不透明源（`window.origin === "null"`）。
- **宿主页面 CSP 改动**：仅在桌面端、安卓端 `tauri.conf.json` 的 `csp`/`devCsp` 增加 `frame-src nct-sandbox: http://nct-sandbox.localhost`，在中继 `staticCsp` 增加 `frame-src 'self'`；`script-src` 与 `style-src` 不做任何放宽。
- **Tauri 子框架 IPC 封锁**：桌面端与安卓端通过 `Builder::invoke_system` 将 `__INVOKE_KEY__` 仅绑定在 `window === window.top` 的顶层主框架闭包内；任何 `window !== window.top` 的子框架（含沙箱页及页内动态创建的嵌套 `<iframe>`）均拿不到调用密钥，`window.__TAURI_INTERNALS__.invoke(...)` 立即返回拒绝，绕过封装直接调用 `window.ipc.postMessage` 伪造报文亦在 Rust `Webview::on_message` 入口因密钥不匹配被直接丢弃。
- **消息校验**：空壳页仅接受 `event.source === window.parent` 的消息且只执行一次 `render` 装载，后续仅接受 `theme` 变量更新；父页面仅接受 `event.source === iframe.contentWindow` 且实例 `id` 匹配的有限数值高度与 `Escape` 关闭通知。

### 3. `render_html` 参数、上下文修剪与大小上限

- **输入契约**：`title`（必填，去首尾空白后非空、单行不含换行、至多 `80` 个字符）与 `html`（必填，去首尾空白后非空、UTF-8 编码至多 `256 KiB` 即 `262,144` 字节）。
- **事件落点与体积分析**：调用参数在流式阶段经临时事件 `tool.input.delta` 传输，完成后写入持久事件 `message.assistant.toolCalls[i].input` 与 `tool.started.input`（日志中出现两次）；工具执行将 HTML 经 `AttachmentStore.saveFile` 落盘为 `attachments/<sessionId>/file-<n>.html`（`label` 为清洗非法文件名字符后的 `<title>.html`，`mimeType: "text/html"`），`tool.completed` 仅携带 `files: [FileAttachment]` 与简短 `modelContent` 确认，不重复存放 HTML 原文。
- **上下文修剪与 `256 KiB` 上限依据**：
  - 在触发 ADR-0066 L1 修剪时，`pruneArgument` 会将历史 `message.assistant.toolCalls` 中超过 `200` 字符的字符串参数截短为 `<前200字符>…[已省略 N 字符]`；但在同源带推理签名的模型轮次中（`preserveArguments = true`），进入 L2 摘要前需保留原始 `toolCalls` 参数以维持签名有效。
  - 主流模型单次最大输出在 `16k`–`64k` tokens（约 `64 KiB`–`256 KiB` 文本）；若采用暂定的 `512 KiB`（约 `130k` tokens），单次调用即可耗尽 `128k` 窗口模型的全部可用输入预算。定为 `256 KiB` 既足以容纳带内联 SVG/Canvas、样式、脚本及小型 `data:` 资源的完整单页视图，又与 `64k` 输出上限对齐，且单条事件体积远低于远程加密通道 `15.9375 MiB`（`REMOTE_MESSAGE_LIMIT`）报文上限，会话恢复逐行解析无阻塞。
- **工具行详情展示**：当运行中或失败的工具行被用户展开「详情」时，对多行或超长字符串参数沿用折叠文本展示（`FoldedPlainText`），不将整份 HTML 原文一次性铺入 DOM。

### 4. 内嵌标记与旧版本兼容性

- **`FileAttachment` 扩展**：在 `FileAttachment`（[ADR-0072](ADR-0072-file-attachments.md)）上新增可选字段 `inline?: { title: string }`；`source` 沿用现有枚举值 `"upload"`。
- **前后向兼容依据**：旧版本 `packages/core/src/protocol/schema.ts` 的 `fileAttachmentSchema` 将 `source` 校验为严格枚举 `z.enum(["paste", "upload", "answer"])`，若新增 `"tool"` 枚举值会导致旧版本 Runtime 恢复会话时校验失败；而 `z.object(...)` 默认剥离未知字段（`strip`），因此保留 `source: "upload"` 并新增可选 `inline` 字段无需提升 `formatVersion`（保持 `1`），旧版本 Runtime 可正常恢复日志，旧版本客户端忽略 `inline` 并将其回退显示为普通 `.html` 文件附件卡片。
- **信任边界**：`inline` 标记仅在 `tool.completed.files` 上生效；Core 在用户消息入口（`submit` / 排队输入）显式剥离用户传入 `FileAttachment` 上的 `inline` 字段，`message.user.files` 始终按普通文件卡片渲染。
- **共享派生视图与终端显示**：`packages/core/src/protocol/view.ts` 在归约 `SessionView` 时识别成功完成的带 `inline` 附件工具结果（不按工具名硬编码）；图形端渲染 `InlinePage` 组件并在附件读取失败或远程被拒时回退为普通文件附件卡片；TUI 在全屏与内联模式下均显示一行 `▣ <title>`（不含 `.html` 后缀）。
- **会话生命周期**：HTML 存于会话标准附件目录 `attachments/<sessionId>/`，会话分叉、回退、归档及清理行为与现有图片和文件附件完全一致。

### 5. 主题变量清单（兼容旧页面，已由文末 2026-11-25 修订）

原设计由客户端从宿主根元素读取计算样式并注入以下 12 个变量。2026-11-25 修订后，新页面在 `:root` 上自带浅色与深色变量，工具说明不再公布这组变量；空壳页与独立导出保留以下 12 个变量（改为固定的默认主题浅色与深色两组值，不再读取外观自定义颜色）及零特异度 `:where(:root)` / `:where(body)` 默认规则，仅用于兼容旧页面：

| 页面 CSS 变量 | 含义 | 宿主 Token 来源 |
|---|---|---|
| `--bg` | 页面底色 | `--a-panel` |
| `--raised` | 凸起面 / 次级底色 | `--a-raised` |
| `--text` | 主文字色 | `--a-text` |
| `--secondary` | 次要文字色 | `--a-secondary` |
| `--muted` | 弱文字 / 辅助色 | `--a-muted` |
| `--border` | 边框与分割线色 | `--a-border` |
| `--accent` | 强调色 | `--a-accent` |
| `--ok` | 成功状态色 | `--a-success` |
| `--warn` | 警告状态色 | `--a-warning` |
| `--bad` | 危险 / 错误状态色 | `--a-error` |
| `--sans` | 正文字体栈 | `--sans` |
| `--mono` | 等宽字体栈 | `--mono` |

### 6. 可行性实测结论（三端实证）

在动界面实现前，已分别在**桌面端（Windows Tauri + WebView2）**、**手机网页 + 中继（Chromium 390×844）**与**安卓端（Android 16 模拟器 `p0_16k` + Tauri Android WebView）**对全部六项安全与运行指标进行了实测：

1. **内联脚本与内联样式运行**：三端均正常执行内联 `<script>`、计算内联 `<style>` 与注入的主题变量，并正常解码内联 `data:` 图片。
2. **网络请求全面阻断**：三端沙箱内的 `fetch`（HTTP/HTTPS）、`<img src="https://...">`、`<script src="...">`、`<link rel="stylesheet" href="...">` 与 `WebSocket` 均触发 CSP 违规并失败，本地回环探针服务器收到请求数均为 `0`。
3. **父窗口与存储隔离**：三端 `window.origin` 均为 `"null"`；读取 `parent.document`、赋值 `top.location`、访问 `localStorage` 与读写 `document.cookie` 均抛出 `SecurityError`，`window.open` 返回 `null`，宿主地址保持不变。
4. **桌面端与安卓端 Tauri 通道隔离**：`window.__TAURI__` 为 `undefined`；尽管底层 WebView 初始化机制在子框架创建了 `window.__TAURI_INTERNALS__`（及安卓 `window.ipc`），经 `invoke_system` 顶层守卫后，直接调用 `invoke(...)` 与嵌套 `about:blank` 子框架调用均立即被拒（`Tauri IPC is disabled in subframes`），`fetch("http://ipc.localhost/...")` 与 `fetch("ipc://localhost/...")` 被 CSP 阻断，直接调用底层 `postMessage` 伪造密钥报文在 Rust `Webview::on_message` 入口被丢弃（桌面端 `shell_log` 与安卓 `logcat` 均证实命令未执行）。
5. **下载与外链拦截**：桌面端在开启 `on_main_download` 免弹窗自动保存并经主窗口正向对照确认生效的前提下，沙箱内点击 `<a download>`（`data:` 与 `blob:`）及 `<a target="_blank">`（脚本点击与真实坐标物理点击）触发下载数为 `0`，安卓端 `Download is disallowed` 且前台 Activity 保持 `MainActivity`，三端均未打开外部浏览器或新窗口。
6. **死循环脚本表现（如实记录）**：三端沙箱内执行同步 `while (true) {}` 死循环时，网页层宿主界面在死循环期间均无法响应点击来卸载该 `<iframe>`。原因在于：中继 `/sandbox.html` 与父页面同源，桌面端 `http://nct-sandbox.localhost` 与 `http://tauri.localhost` 的可注册域同为 `localhost`（Chromium Site Isolation 将其归为同一站点进程），而 Android WebView 为单渲染进程模型，三者的 `sandbox="allow-scripts"` 子框架均与父文档共享同一渲染主线程。桌面端可通过系统窗口关闭结束应用，切走会话或刷新后因未自动重入交互可恢复，第一版接受此浏览器引擎同站点进程限制。

## 后果

- **正面**：模型可在不触碰工作区文件、不弹权限确认、不放宽宿主 CSP 的前提下直接交付可交互的单文件图表与原型页；三端共用同一份 `sandbox.html` 与同一套 React 组件，深浅色与字体无缝同步，旧版客户端与 Runtime 平滑兼容。
- **负面与约束**：`html` 作为工具参数会占用当轮及同源签名未摘要轮次的模型上下文（上限约束在 `256 KiB`）；同渲染线程下恶意或错误的同步死循环脚本会阻塞当前页面渲染线程；Tauri 升级时需由版本单测提醒复核 `main_frame_only_invoke_script`。

## 未纳入第一版的事项

- 按本地工作区路径引用图片：第二版已实现（见下文「第二版」第 1 节）；其他本地静态资源（字体、样式表、脚本）仍未纳入；
- 读取或注入被编辑项目自身的设计系统 token；
- TUI 内在外部浏览器打开该页面：第二版已实现单击打开（见下文「第二版」第 2 节），仍不加快捷键或提示文案；
- 通过额外独立域名或独立原生子 WebView 隔离同步死循环脚本的 CPU 占用。

## 第二版（2026-11-12）

### 1. 页面引用本地图片

- **做法**：Core 在保存时把图片转成 `data:` 内联进存下的 HTML，客户端与沙箱策略都不改动。
- **参数**：`render_html` 新增可选 `images: string[]`（至多 `20` 项，每项是相对 cwd 或绝对路径，不得重复）。模型在 HTML 里用与数组项完全相同的字符串引用图片。
- **权限**：`permissionSubjects` 为每个路径返回一条 `{ kind: "read", target: paths.resolve(cwd, 路径) }`（与 `read` 工具相同写法），工具内不判断是否需要确认。工作区内路径在 `read-only` 预设下由宽规则 `read ** where=workspace → allow` 放行；计划模式（ADR-0076）进入时把会话预设切为 `read-only`，因此同样放行；工作区外路径在这两种情况下都是 `ask`（[permissions.md](../architecture/permissions.md) 第 6 节预设表）。不带 `images` 时主体仍为空，第一版第 5 条的免确认行为不变。
- **格式识别**：PNG、JPEG、GIF、WebP 按 `sniffImageMime` 的魔数识别；SVG 另判：扩展名为 `.svg`，且内容去掉 BOM 与前导空白后以 `<svg` 或 `<?xml` 开头，MIME 为 `image/svg+xml`。不存在、是目录、识别不了的路径使整次调用失败，`modelContent` 写明路径与原因。
- **匹配规则**：只做五种精确的字符串替换，不解析 HTML，不改其他文字：属性值 `="路径"`、`='路径'`，CSS `url(路径)`、`url("路径")`、`url('路径')`。`images` 里有、HTML 中一处都没匹配到的路径使整次调用失败并点名。
- **上限与依据**：`html` 参数仍 ≤ `256 KiB`；替换后存下的整份 HTML ≤ `8 MiB`（`MAX_INLINE_HTML_SAVED_BYTES`），超出则整次调用失败。依据是手机网页经远程通道读取附件的原始字节上限 `remoteAttachmentLimit()` = `floor((16 MiB − 64 KiB) × 3 / 4) − 1024` = `12,532,736` B（约 `11.95 MiB`）。Core 不能依赖 `packages/rpc`，因此单独定常量并留出余量，保证内联后的页面在手机端也能读取。
- **事件**：工具调用参数、`tool.started` 与 `tool.completed` 只含路径，不含图片内容；`modelContent` 与 `output.bytes` 为替换后的大小。

### 2. TUI 单击页面行在浏览器打开

- **入口**：全屏模式下单击内嵌页面那一行（`▣ <标题>`），鼠标判定沿用 [tui.md](../apps/tui.md) 第 11 节「对话折叠块」的规则；不加提示文字、按键或说明。`--inline` 不提供入口。
- **外壳文件**：内容经 `RuntimeSession.readAttachment` 读取，写为 `os.tmpdir()/nocturne-pages/<会话 id>-<附件文件名>`（只保留 `[A-Za-z0-9._-]`，同名覆盖），再用系统默认程序打开（Windows 用 `rundll32.exe url.dll,FileProtocolHandler`，不经 `cmd`）。打开失败时复用登录向导的原词，在状态栏短暂显示「! 未能打开浏览器」。
- **外壳结构**：`<head>` 第一个元素是
  ```html
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'">
  ```
  与空壳页响应头的策略相同，去掉 `<meta>` 不支持的 `frame-ancestors` 与 `sandbox`，另加 `form-action 'none'; base-uri 'none'`。外壳自身没有脚本；页面放在铺满窗口的 `<iframe sandbox="allow-scripts" srcdoc="…">` 中，`srcdoc` 文档继承外壳的策略，因此页面的任何脚本都不会早于策略生效。
- **主题**：在页面 `<!doctype>` 之后（无 doctype 时放在最前）注入一个 `<style>`：12 个主题变量与 `color-scheme`，取桌面端默认主题 `tokens.css` 的 `:root`（深色）与 `@media (prefers-color-scheme: light)`（浅色）两组值，按 `prefers-color-scheme` 切换；另加 `sandbox.html` 那组零特异度默认样式（不含内嵌框专用的高度与滚动规则）。TUI 不依赖 `apps/desktop`，取值写成常量，由测试读取 `tokens.css` 与 `InlinePage.tsx` 的映射比对。
- **实测**（Edge 157 无头模式，`file:` 打开外壳，浅色、深色各一次，结果存 `nocturne-mockups/impl/r1112b/tui-browser/result.json`）：内联脚本与样式运行，主题变量随配色切换，带 doctype 的页面 `document.compatMode` 为 `CSS1Compat`，`window.origin` 为 `"null"`；`fetch`、远程 `<img>`/`<script>`/样式表、`WebSocket` 均被 CSP 拦截，回环探针收到 `0` 次请求；读取 `parent.document`、`localStorage`、`document.cookie` 与赋值 `top.location` 均抛 `SecurityError`；`window.open` 返回 `null`，`target=_blank` 被拦（缺 `allow-popups`），`<a download>` 未触发下载，没有新开页面；用 `file:` 读同目录文件时 `fetch` 与 XHR 被 `connect-src` 拦、`<img>` 报 `Not allowed to load local resource`。

### 3. 回复正文不复述页面

成功时的 `modelContent` 改为「内嵌页面「<标题>」已显示给用户（<文件>，<字节数> B）。回复中不要复述页面里的数据、结论或说明。」，工具说明中的对应句改为「回复正文不要复述页面里的数据、结论或说明」。

## 第三版（2026-11-19）：下载为图片

- **交互入口**：全屏查看右上角的下载按钮点击后弹出下拉菜单（`Menu`），提供「下载为 HTML」（行为与第一版完全一致）与「下载为图片」两项；Esc 先关闭菜单并归还焦点至下载按钮。导出图片期间下载按钮禁用，失败时沿用原有做法将简短错误「导出失败」写入下载按钮 `title`。
- **隔离通信协议**（不放宽 CSP、不增设 iframe `sandbox` 权限、不加载任何外部脚本）：
  - 父 → 子：`{ type: "nocturne:inline-html:capture", id, requestId }`；空壳页仅响应 `event.source === window.parent` 且 `id` 与当前实例匹配、非空字符串 `requestId` 的消息，不修改实时页面状态与滚动位置。
  - 子 → 父：`{ type: "nocturne:inline-html:captured", id, requestId, png: ArrayBuffer }`（成功时以 `png` 作为 transferable 传回），失败时返回 `{ type: "nocturne:inline-html:captured", id, requestId, error: string }`。
- **沙箱内光栅化**（`apps/desktop/public-web/sandbox.html` 与同步的 `apps/relay/public/sandbox.html`）：
  - 按完整文档尺寸（`Math.max(documentElement.scrollWidth, body.scrollWidth, documentElement.clientWidth)` 与对应高度）构建 DOM → SVG `<foreignObject>` → `<canvas>` → PNG 管线，截取脚本运行后的当前 DOM 与表单值状态；通过 SVG `viewBox` 裁剪至导出范围，不触发页面重新排版。`<svg>` 的宽高取查看窗口的 `innerWidth`、`innerHeight`（配 `preserveAspectRatio="none"`），不取画布尺寸：SVG 图片里的 `@media` 按 `<svg>` 宽高判断，取画布尺寸会让手机页面按两倍宽度排版；放大到画布尺寸由 `drawImage` 完成。双指放大时按 `body` 的缩放原点还原内容坐标，用根元素的布局尺寸代替含缩放溢出的滚动尺寸，只在副本上移除双指缩放。
  - **导出范围**：以文档坐标计算绘制内容包围盒，四边外扩 `24 CSS px` 后夹紧在完整文档范围内作为导出区域（宽、高、比例降级与 `<canvas>` 尺寸均按该区域计算）。计入包围盒的内容包括：非空白文本节点（`Range.getClientRects()`）、替换元素（`img`、`svg`、`canvas`、`video`、`picture`、`iframe`、`input`、`textarea`、`select`、`button`），以及计算样式含非透明背景色、`background-image` 非 `none`、可见边框（宽 > 0、样式非 `none`/`hidden`、颜色非透明）、`box-shadow` 或 `outline` 的元素；跳过 `html`/`body` 本身、`display: none` 或 `visibility: hidden` 元素及零宽高矩形。高度等于窗口高度（误差 1px 内）、只有背景、没有边框、阴影和轮廓的非替换元素算底板，不计入包围盒，其中的内容照常计入。`html` 或 `body` 含 `background-image`（如渐变或整页底图），或页面有底板时，保持整页宽，只把上下裁到内容：上下各留 `24 CSS px`，`body` 与底板同侧内边距之和更大时留内边距，均夹紧在文档范围内。未找到任何绘制内容时不裁剪，导出完整文档。
  - 收集所有样式表（含 `adoptedStyleSheets` 与 `<style>` 内的 `data:` `@font-face` 字体），样式表自身的 `media` 属性转为外层 `@media`，将视口单位换算为像素，将 `@media` 中 SVG 图片无法继承的环境条件（指针、分辨率、设备尺寸、系统偏好等）按查看窗口的 `matchMedia` 结果换成恒真或恒假的条件，并在克隆文档中禁用动画与过渡（避免关键帧回到首帧），同时对克隆节点内联计算样式；页面内 `<canvas>` 先经 `toDataURL("image/png")` 替换为 `<img>`；`<img>`、SVG `<image>` 与 CSS 中的 `blob:` 图片经离屏 `<canvas>` 转为 `data:` URL（不触发 `fetch`，满足 `connect-src 'none'`）；背景取 `body` 计算背景色，透明时回退至 `:root` / 主题变量 `--bg`。
- **比例与尺寸上限**：默认导出比例 `2×`；受 Chromium 2D `<canvas>` 限制，单边上限取 `16384 px`、面积上限取 `67,108,864 px²`（`8192 × 8192`），超限时等比下调比例并向下取整，确保超长页面（如高度 > `20000 px`）可完整导出。
- **宿主校验与保存**（`apps/desktop/src/InlinePage.tsx`）：仅接受 `event.source === iframe.contentWindow`、`id` 匹配且 `requestId` 等于当前挂起请求的回应；校验 `png` 为 `ArrayBuffer`、字节数 ≤ `16 MiB`（`INLINE_PAGE_CAPTURE_MAX_BYTES`，与安卓 `save_file` 上限对齐）且开头匹配 8 字节 PNG 魔数；超时时间 `15000 ms`（`INLINE_PAGE_CAPTURE_TIMEOUT_MS`）。校验通过后经 `triggerBytesDownload` 保存，文件名将原 `.html`/`.htm` 后缀替换为 `.png`（无对应后缀则追加 `.png`），MIME 为 `image/png`。
- **已知限制（Windows WebView2 实测）**：
  - 未开启 `preserveDrawingBuffer: true` 的 WebGL `<canvas>` 在合成后绘图缓冲被清空，实测 `toDataURL()` 读出为全透明空白（开启 `preserveDrawingBuffer: true` 时可正常导出）；
  - `backdrop-filter: blur(...)` 在 Windows WebView2（Chromium）的 `<foreignObject>` 实测可产生模糊效果，但在其他渲染引擎或复杂合成层下仍可能退化或失真；
  - `<video>` 实时画面、嵌套 `<iframe>` 及滚动容器内部未展开的溢出内容不随 `<foreignObject>` 光栅化；
  - CSS 动画与过渡在克隆快照中会被冻结停用，不保证捕获特定中间帧。

## 修订（2026-11-25）：页面自带配色，下载为独立 HTML

- **状态**：已接受（2026-11-25）
- **修订**：本 ADR 第 1 节第 7 条、第 5 节、第三版「下载为 HTML」；[ADR-0109](ADR-0109-page-versions.md) 面板与手机全屏的下载沿用本修订

### 背景

原第 1 节第 7 条规定页面不写颜色，由客户端注入 12 个主题变量，带来两个问题：页面配色只是借用宿主界面颜色，不由模型设计；「下载为 HTML」（桌面全屏、面板标签、手机与安卓全屏，`apps/desktop/src/InlinePage.tsx`）保存附件原始字节，单独打开时主题变量未定义、颜色与字体丢失，且空壳页 CSP 不在文件里。本修订改为页面自带浅色与深色两套变量，宿主只告知深浅色，下载直接输出可独立打开的 HTML 文件。

### 决定

1. **页面自带配色**：`render_html` 工具说明删掉 `Theme CSS variables: …` 列表，改为要求：
   - 在 `:root` 上把所有颜色定义成 CSS 变量（先写浅色值），并由页面自己写字体栈；
   - 在 `@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { … } }` 与 `:root[data-theme="dark"] { … }` 里重定义同一组变量的深色值，两处都设置 `color-scheme: dark`；
   - 组件只引用这些变量，不在媒体查询或 `[data-theme]` 块里单独写组件颜色；
   - 保留 `body` 设置背景的要求。
2. **宿主只给深浅色**：
   - 桌面端、手机网页、安卓：空壳页（`apps/desktop/public-web/sandbox.html` 及同步副本 `apps/relay/public/sandbox.html`）在页面根元素上设置 `data-theme="light" | "dark"`，取值来自 `readInlineTheme` 算出的 `colorScheme`（宿主根元素有 `data-theme` 时采用之，否则跟随系统），同时继续设置 `color-scheme` 与字号 `--nct-fs`；切换深浅色时沿用 `nocturne:inline-html:theme` 消息热更新，不重新加载页面。
   - TUI 在浏览器打开时不设 `data-theme`，页面跟随系统 `prefers-color-scheme`。
   - 页面显示自身底色，不再要求与对话区底色一致。
3. **旧页面兼容**：空壳页继续注入第 5 节的 12 个变量与零特异度默认样式作为兼容层，取值改为固定的默认主题两组值（与 `INLINE_PAGE_THEMES` 一致），按 `data-theme` 切换浅色或深色，不再读取外观设置中的自定义颜色。`readInlineTheme` 删除颜色读取，仅保留 `colorScheme` 与字号。
4. **下载为独立 HTML**：「下载为 HTML」（桌面全屏、面板标签、手机与安卓全屏）改为保存注入后的独立文件——在页面的 `<!doctype>` 之后（无 doctype 时放在最前，保留首位 BOM）依次插入：
   - `<meta http-equiv="Content-Security-Policy" content="…">`，策略与 TUI 外壳 `INLINE_PAGE_SHELL_CSP` 相同（含 [ADR-0112](ADR-0112-page-cdn.md) 的 cdnjs 白名单）；
   - `<meta charset="utf-8">`；
   - 兼容层样式：默认主题浅色与深色两组零特异度变量（按 `prefers-color-scheme` 切换）及零特异度默认样式；新页面自行定义的同名变量按 CSS 规则覆盖兼容层。
   页面正文不改、不套 iframe，不带 `window.nocturne`、页面数据、评论与评论圆点；入口、按钮文字、文件名、保存通道与「下载为图片」均不变，不新增菜单项，也不保留「下载原始 HTML」。
5. **共用代码**：`INLINE_PAGE_SHELL_CSP`、`INLINE_PAGE_THEMES`、`INLINE_PAGE_BASE_STYLE`、`INLINE_PAGE_COMPAT_STYLE`、`injectInlinePageTheme` 与 `buildStandaloneInlineHtml` 置于 `@nocturne/core/protocol`（`packages/core/src/protocol/inline-page-export.ts`，纯函数、无 Node 依赖），供 TUI、桌面端（含手机网页与安卓）共用；静态文件 `sandbox.html` 内嵌的兼容常量由测试与 `@nocturne/core/protocol` 比对。TUI 的 iframe 外壳与临时目录逻辑留在 `apps/tui/src/inline-page-open.ts`。

## 后续修订

- [ADR-0109](ADR-0109-page-versions.md)（2026-11-21）：扩展页面版本管理与 `display: "panel"` 显示方式，修订第 1 节第 4 条与第 6 条（面板页面在回复里显示为入口行并在桌面右侧面板或手机全屏中按版本查看，内嵌页面行为不变）。
- [ADR-0111](ADR-0111-page-storage-and-model.md)：增加受控的页面数据与模型调用宿主通道。
- [ADR-0112](ADR-0112-page-cdn.md)：修订第 1 节第 2 条、第 2 节空壳页 CSP 和第二版第 2 节 TUI 外壳 CSP，允许从 cdnjs 加载资源。
- [ADR-0125](ADR-0125-open-artifact-replaces-cadenza.md)（第一批，2026-11-26）：收窄 `render_html` 的工具声明、参数与使用说明，仅在当前回复内生成与更新内嵌图表（移除面板创建与旧面板更新入口）；沿用现有沙箱、自带配色与独立 HTML/图片导出，历史面板工具调用继续按原格式回放。
- 2026-12-25：修订第三版「沙箱内光栅化」。导出时 `@media` 的判断结果与查看窗口一致；有整页背景图或底板的页面也按内容裁剪上下，不再导出整个窗口。

