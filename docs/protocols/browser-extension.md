# 用户浏览器扩展契约（ADR-0155）

> 状态：v1.0，协议版本整数 `1`｜决策与范围见 [ADR-0155](../decisions/ADR-0155-user-browser-extension.md)｜代码：`apps/browser-extension`、`apps/browser-host`、`apps/desktop/src-tauri/src/user_browser`、`packages/mcp/src/user-browser.ts`

本文约定用户自己的 Chrome / Edge 扩展、本机程序和桌面外壳之间的消息与位置。网页操作复用[桌面面板浏览器](desktop-browser.md)的实现与 13 个工具，本文只写扩展链路。

## 1. 组成与边界

```text
Chrome / Edge 扩展（建标签、归组、转发 CDP、报告变化）
  ↕ 原生消息：标准输入输出，4 字节小端长度 + UTF-8 JSON
nocturne-browser-host（浏览器启动，只转发；必要时启动 Nocturne）
  ↕ 命名管道：当前用户可连接，拒绝远程
桌面外壳 user_browser（登记、开关、网站核对、带 Ctrl、录制、第二个 AgentBrowserState）
  ↕ 127.0.0.1 回环 HTTP MCP，每个根会话一个随机 bearer
packages/mcp 的 user_browser 运行时来源 → Core 工具、权限层、附件管线
```

- 扩展只做建标签和标签页组、转发允许的调试命令、报告标签变化。页面读取、点击、输入、截图与 13 个工具在外壳里，与内置浏览器共用；用户浏览器只多 `site` 判定、`open.browser`、后台打开和录制等差异。
- 不开远程调试端口，也不让扩展开本机端口。扩展无内容脚本、无网站权限、无弹窗和设置页，不联网、不收集数据。最低 Chrome / Edge 120。
- 权限固定为 `debugger`、`tabs`、`tabGroups`、`nativeMessaging`、`alarms`、`storage`、`favicon`、`webNavigation`。`webNavigation` 只用于 `onCreatedNavigationTarget` 的 `sourceTabId`：来源不是模型标签就忽略，不记录、不转发。
- 扩展只操作自己建的标签和这些标签里网页打开的新标签。独立小窗口不接管；用户把标签拖出组或关闭，之后不再操作。
- 允许转发的 CDP 方法写死为 `src/commands.ts`：`Accessibility.getFullAXTree`、`DOM.focus`、`DOM.getBoxModel`、`DOM.getNodeForLocation`、`DOM.resolveNode`、`Input.dispatchKeyEvent`、`Input.dispatchMouseEvent`、`Input.insertText`、`Page.captureScreenshot`、`Page.getLayoutMetrics`、`Page.getNavigationHistory`、`Page.navigate`、`Page.navigateToHistoryEntry`、`Runtime.callFunctionOn`、`Runtime.evaluate`。其余拒绝。
- 两个浏览器都未同意启用，或已连接过且都已关闭时，不建管道、不启动本机程序、不写登记、不复制文件、不启动回环服务器，模型工具列表没有 `user_browser`。开关只对下一轮生效；关掉开关立即停止操作、断开并删登记。这一组与内置浏览器开关独立。

### 安全边界

- 原生消息只收已登记扩展的消息；本机程序核对管道服务端进程路径与配置的 Nocturne 程序是同一个文件，防止别的程序抢先占用固定管道名。
- 扩展管道 `nocturne[-dev]-user-browser-<当前用户SID>` 只给当前用户，`FILE_FLAG_FIRST_PIPE_INSTANCE` 防抢先；控制管道随机名，每次后台启动的 `NOCTURNE_USER_BROWSER_BOOTSTRAP` 给 `{version:1,pipe,secret}`，secret 为常量时间比较。
- 回环 MCP 只绑 `127.0.0.1`，请求鉴权沿用 [desktop-browser.md 的边界与生命周期](desktop-browser.md#1-边界与接入)：Host、Origin、bearer、绑定撤销与 `/mcp/<bindingId>` 规则相同；`/bindings/<id>/finish`、`/bindings/<id>/tab-site` 与 `/bindings/<id>/browser` 只对本机 bearer 开放。浏览器标签与网页内容不会进入另一浏览器或另一用户配置。
- 管道同一用户下的恶意进程、调试器和管理员不在防护范围；浏览器自己的取消提示条是用户停止操作的入口。

## 2. 扩展安装与版本目录

- 源码 `apps/browser-extension/`，`pnpm --dir apps/browser-extension build` 生成 `dist/chrome` 和 `dist/edge` 两个 MV3 商店包；`pnpm pack:browser-extension` 在构建后检查并打出 Chrome 和 Edge 两个可复现的商店 zip（根目录即 `manifest.json`，不含开发版公钥、sourcemap、测试文件与本机路径，不进仓库、不挂 Release）；`pnpm --dir apps/browser-extension run build:dev` 生成 `dist/dev`。商店包不压缩、不混淆。
- 商店扩展 ID 在 `store-ids.json` 的 `chrome`、`edge` 中，目前为空；开发版固定公钥在 `dev-key.json`，由它得到固定 ID，私钥不进仓库。商店某个 ID 为空时正式版不显示该浏览器；开发版仍显示。
- 本机程序是可执行文件 `nocturne-browser-host.exe`。它随桌面端安装原件打包，源在 `apps/browser-host/`；不放进 macOS 包。
- 启用时把程序复制到用户本地数据目录：
  - 正式版：`<app_local_data_dir>/user-browser/host/<版本号>-<内容摘要>/`，登记名 `io.github.kanzaki_chiya.nocturne`；
  - 开发版：`<app_local_data_dir>/user-browser-dev/host/<版本号>-<内容摘要>/`，登记名 `io.github.kanzaki_chiya.nocturne.dev`。
  - 目录里的程序、`config.json`（`{pipe,app}`）和 `manifest.json` 按需覆盖；内容摘要避免同版本重编撞名。Nocturne 启动时列出旧目录，删掉不被占用的旧程序；还在运行的留到下次。安装目录里的原件只作复制源，不直接被浏览器占用。
- 登记写当前用户注册表：Chrome 为 `HKCU\Software\Google\Chrome\NativeMessagingHosts\<登记名>`，Edge 为 `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\<登记名>`，默认字符串指向 `manifest.json`。清单 `type: "stdio"`，`allowed_origins` 列出两个商店的扩展 ID；开发版只列开发版 ID。Edge 找不到自己的登记时会改读 Chrome 的登记，所以实际浏览器由扩展的 `hello.browser` 决定，不能凭登记路径或扩展 ID 推断。
- 设置了 `WEBVIEW2_USER_DATA_FOLDER` 的隔离环境不写登记。卸载 Nocturne 时由 NSIS `installer-hooks.nsh` 删除本机程序和两个浏览器的原生消息登记，不碰其他键。
- 查找已安装浏览器：先读 `App Paths\chrome.exe` / `msedge.exe`（当前用户与 HKLM），再找标准安装目录；核对文件名和版本信息 `ProductName`（`Google Chrome` / `Microsoft Edge`）。当前用户的 `App Paths` 可能指向别的 Chromium 程序，不能拿到第一个就用。

## 3. 连接与握手

浏览器启动本机程序后，本机程序在标准输入输出上用**4 字节小端无符号长度 + UTF-8 JSON** 分帧；发给扩展单帧正文最大 1,048,576 字节，扩展发来最大 64 MiB（67,108,864）。半帧、截断、超限均断开；本机程序不解析业务消息，仅识别启动请求 `open_app` 并生成 `host` 状态通知。原生消息通道断开时本机程序退出，浏览器关闭时标准输入 EOF 退出。

本机程序不断尝试连接配置里的管道（约每秒一次）。连接状态通过标准输出告诉扩展：

```json
{"type":"host","connected":true}
{"type":"host","connected":false}
```

- 刚启动或连接断开时发 `connected:false`（同一断线只发一次）；连上后发 `connected:true`。和 Nocturne 的管道断开后继续等待重连，不退出。
- 本机程序没连上 Nocturne 时收到 `{type:"open_app"}`，用 `config.app` 启动 Nocturne；消息不补发。连上后像普通消息一样转发。
- 开发版使用独立的登记名、管道名和扩展 ID，可与正式版同时运行。

扩展每次收到 `connected:true`、以及每次后台脚本启动重连后发送：

```json
{
  "type": "hello",
  "protocol": 1,
  "extVersion": "1.0.0",
  "browser": "chrome",
  "profile": "<本浏览器用户配置的随机 ID>",
  "focused": 1790000000000,
  "tabs": ["<扩展标签键>"]
}
```

`browser` 只能是 `chrome` 或 `edge`（从浏览器品牌识别，认不出为空，拒绝）。`profile` 在浏览器本次运行的 `storage.session` 生成，用于区分同一浏览器的多个用户配置。`focused` 是该配置窗口最后一次获得焦点的时间（毫秒）；`tabs` 是当前仍认作模型标签的键，重连时不在其中的标签由外壳清理。

外壳核对协议版本整数 `1`、浏览器类型和该浏览器是否启用后回复：

- 成功：`{"type":"welcome","protocol":1,"instance":"<Nocturne 本次运行随机标识>"}`。相同 `profile` 的旧连接被替换；后台脚本看到 `instance` 与上次不同就丢弃旧标签映射（标签保留给用户），下一次打开重新归属。
- 拒绝：`{"type":"reject","code":"not_enabled" | "version_mismatch" | "browser_unknown" | "bad_hello","protocol":1}`，随后断开。协议较新时不会接受；版本不符在外壳记下应更新“Nocturne 扩展”或“Nocturne”，之后 `open` 等连接返回 `version_mismatch`。

首次连上在设置里记“连接过”并自动打开开关；之后重连不再改变开关。每个浏览器独立记录：**同意过**、**连接过**、**开关**。同意后到首次连接前允许登记并监听；连接后关闭开关会删登记、断开连接但保留“连接过”；再打开重新登记，扩展最多 30 秒自动重连（`chrome.alarms` 0.5 分钟）。浏览器在运行但等待满（40 秒）仍连不上，认为扩展被移除或停用，清掉“连接过”和开关，设置回到“安装扩展”。

## 4. 请求、回复与事件

外壳→扩展请求：

```json
{"type":"req","id":12,"op":"cdp","tab":"<标签键>","method":"Page.navigate","params":{"url":"https://example.test/"}}
```

- `id` 单调递增。回复与请求同 `id`：`{"type":"res","id":12,"result":...}` 或 `{"type":"res","id":12,"error":{"code":"...","message":"..."}}`。
- 扩展的固定错误码：`command_not_allowed`（不在白名单/未知 op）、`tab_closed`、`devtools_attached`、`dialog_open`。其他错误 `code` 为空，外壳保留 `message` 为内部原因；带错误码的回复在发给模型的错误里映射为 `<code>|<message>`。
- 分帧命令正文超过 1 MiB 时外壳在发送前直接返回 `command_too_large`；扩展回传的截图/可访问性树按 64 MiB 上限接收。
- 超时：普通请求 20 秒，CDP 30 秒；标签关闭、拖出组、用户取消或网页弹对话框时，外壳可不等到回复提前结束（见下）。上一轮断开时留下的对话框由 `prepare` 探测，最多等 4 秒就返回 `dialog_open`，不等满 20 秒普通超时；页面答完后同步执行长任务时 `Page.enable` 也会延后回复，4 秒覆盖实测 2.5 秒同步任务并留出余量（`chrome.debugger` 没有在不回答对话框的前提下查询是否还开着的可靠命令）。

| `op` | 参数 | 结果 |
|---|---|---|
| `open` | `{tab:键, url, group, title}` | 后台建标签、归入组并设组名；`{url,title,loading}`，`url` 取不到最终地址时用待导航地址 |
| `prepare` | `{tab:键, group, title, dialog}` | 更新组名，标签还没连调试就 attach（后台脚本恢复时先清掉遗留调试连接），开启 32×32 JPEG 录屏（每帧在扩展内立即 ack，不外传），返回 `{url,title,loading}`。`dialog:true` 表示这个标签上一轮断开时可能还有没回答的对话框（断开后外壳只保留这一提示，不再把它当成确认还开着）：attach 后等最多 4 秒 `Page.enable`，没回复才返回 `dialog_open` 并记下等待；同一次连接里等待中的对话框再次 `prepare` 立即返回 `dialog_open`；之后 `Page.enable` 回复（用户已回答、页面忙完）就继续 `DOM.enable` 并上报一次 `Page.javascriptDialogClosed`，下一次 `prepare` 正常返回。页面只是同步忙时 `Page.enable` 会在忙完后回复，按普通等待继续处理，不报 `dialog_open` |
| `info` | `{tab:键}` | `{url,title,loading}` |
| `input` | `{tab:键}` | 扩展记下窗口当前 `minimized`，返回 `{minimized}`；点击前调用 |
| `cdp` | `{tab:键, method, params}` | 转发白名单内调试命令并返回其 JSON 结果 |
| `openLink` | `{tab:键, url, referrer, direct}` | 给最小化窗口里网页打开的链接代开：在源窗口后台建标签、归组并上报 `tabAdopted`；`direct:false` 先 `about:blank` 再用可选 `referrer` 导航 |
| `icon` | `{site}` | 经 `chrome-extension://<ID>/_favicon/?pageUrl=...&size=32` 取 PNG，返回 `data:image/png;base64,...` 或 `null`；与默认图标（未知主机）相同也算没有 |
| `finish` | `{tab:键}` | 停止本次录制，保留调试连接和标签；无结果（null） |
| `detach` | `{tab:键}` | 停录屏、关闭录制/调试连接但保留标签；无结果 |
| `release` | `{tab:键}` | 去掉扩展的标签记录并断开调试，不关浏览器标签 |
| `close` | `{tab:键}` | 去掉记录、断开调试并关闭浏览器标签 |

扩展→外壳（`type:"event"`，均带 `event` 名）：

| 事件 | 字段 | 含义 |
|---|---|---|
| `tabUpdated` | `tab,url,title,loading` | 标签地址、标题或加载状态变化 |
| `tabRemoved` | `tab` | 标签被关闭；外壳记标签已失效 |
| `tabUngrouped` | `tab` | 标签被拖出所属组；外壳立即停止后续操作 |
| `tabAdopted` | `tab,source,url,title,loading` | 模型标签里的网页打开的新标签（或代开链接），已归组；`source` 为来源标签键，外壳建立新的操作标签记录 |
| `detached` | `tab,reason` | 调试断开；`reason:"canceled_by_user"` 表示用户点提示条“取消”，立即取消进行中的调用。从这个根会话这一轮的用户消息起，根会话及其所有子代理在本轮都不能再操作这个浏览器（不管取消时是谁在用、根会话这一轮是否用过工具，也不管根会话的轮次是否已经结束）；只有用户新发来的输入（包括用户插话，以及点「批准」计划、「继续」目标）和定时任务的输入会让根会话和子代理一起恢复；后台命令结果、子代理结果、会话汇报、目标自动续跑等自动唤起的轮次沿用同一标识，不解除封锁。每轮边界的输入性质由 Core 按输入字段判定，`packages/mcp` 据此决定是否换新的 `rootTurn`（内置会话和外部会话都一样） |
| `cdp` | `tab,method,params` | 只转发 `Page.frameNavigated`（顶层）、`Page.javascriptDialogOpening`、`Page.javascriptDialogClosed`；对话框打开期间 CDP 等待返回 `dialog_open`，不由模型/扩展代答。跨轮探测确认对话框已关闭时也补发一次 `Page.javascriptDialogClosed`；断开调试后外壳不再把旧对话框当成事实（`list_tabs` 不标 `dialog=open`），只有本次连接里收到打开事件才报告 |
| `focus` | `at` | 该用户配置窗口最后获得焦点的时间 |

- 外壳在标签不可操作后（关闭、移出组、取消、断开）以对应错误码结束等待：`tab_closed`、`tab_ungrouped`、`user_cancelled`、`not_connected`、`dialog_open`、`version_mismatch`、`devtools_attached`、`command_too_large` 等。用户关掉标签、拖出组或关掉浏览器后，模型收到的是 `<错误码>: <具体原因>`（如 `tab_closed: 用户关掉了这个标签`，提示「需要时用 open 重新打开」），不出现「标签已不能操作」这类内部概括；`session` 等非网站主体的解析失败说明不变。
- 网页打开的新标签由扩展监听 `webNavigation.onCreatedNavigationTarget`，只在来源是模型标签、新标签与来源同窗口且不是独立小窗口时归入同组并上报。收到后若浏览器把新标签切到前台，扩展立即切回此前的用户标签；正在操作时若窗口原本最小化，按下面规则收回。
- 后台标签没有焦点：attach 后开启 `Emulation.setFocusEmulationEnabled`，断开前关闭；每次 attach 先尝试 detach 自己遗留的调试连接，再用 `chrome.debugger.getTargets` 核对是否被其他调试占用，然后 attach。用户已打开开发者工具（目标已被占用）返回 `devtools_attached`，不抢占。

### 网页内容、Ctrl 与最小化窗口的协作

外壳在点击/回车前调用 `input` 记录窗口是否最小化，再通过 `Runtime.callFunctionOn` 在点中节点上判定：链接/提交按钮目标是否 `_blank`（按元素→表单→`<base target>` 顺序），跨源 iframe、认不出的元素、多行文本框中的回车不带 Ctrl。单行输入框中的回车在无表单或表单目标为 `_blank` 时带 Ctrl。需要时遮住这次鼠标松开或回车的 `ctrlKey`/`getModifierState("Control")`，只影响该次输入，输入命令返回后立即恢复；回车在用户浏览器用 `DOM.focus` 代替先点击。携带 Ctrl 的 CDP 输入参数只加在 `mouseReleased` 或按键事件上，按下仍按原样派发；不带 Ctrl 时命令参数与内置浏览器相同。

窗口最小化且目标是 `_blank` 的 http(s) 链接、没有 `download`/`ping`/`rel=opener` 时，点击监听装在捕获阶段，网页自己的点击处理调用 `stopPropagation()`/`stopImmediatePropagation()` 也截不住，仍由扩展拦下默认动作并代开。是否拦下按点击那一刻链接的地址决定（网页在 `mousedown` 里改 `href` 以新地址为准）：同协议同主机直接建标签；确定跨站则空白标签后带来源页地址导航（来源页地址最多到 origin，只在链接 `referrerpolicy` 或 `<meta name="referrer">` 已知策略时计算，`rel=noreferrer` 不传）；拿不准是否同站、文档已取消默认动作、其他点击或不需要代开时不拦，照常带 Ctrl 点击并收到 `Page.windowOpen` 时由扩展立即反复最小化该窗口最多 300 毫秒。拦下后网页自己的点击处理又把地址改成 http(s) 时按新地址一般代开（空白标签），改成无法打开的协议则返回 `browser_failed` 说明没有打开，不能回「已点击」；网页自己取消了默认动作则不打开。原本不是最小化的窗口不被主动最小化。`Page.screencastFrame` 收到后立即回 `Page.screencastFrameAck`，帧不离开扩展。

## 5. 生命周期

- 根会话的一轮结束（包括外部会话的 `finishTurn`）、中断、会话关闭、关开关和后台退出都会取消进行中的操作并断开对应标签调试；标签留在浏览器，下一轮可按新快照重新操作，Nocturne 重启后不再认旧标签。
- 每个根会话绑定独立 bearer。`POST /bindings/<id>/finish` 的 JSON 可带 `sessionId`：带上时只断开该 actor 的标签；省略时断开整个根会话绑定下的标签。`POST /bindings/<id>/tab-site` 带 `{sessionId, tabId}`，返回 `{site, path, browser?}`，失败返回 `{error:{code,message}}`；`POST /bindings/<id>/browser` 带 `{sessionId, tabId?, browser?}`，返回 `{browser}`（用于 `open` 与 `navigate` 为 `site` 主体补齐浏览器名，查询失败不阻断操作）。确认卡用主机名和路径显示（不含查询参数），工具执行前外壳再核对权限层交来的主机名。
- `open` 等扩展连接至少 40 秒才判定超时（开关刚打开时扩展最多约 30 秒才能被 alarm 唤醒重连）；等待期间可取消，已关闭开关立即失败。浏览器没运行且权限通过后由外壳启动它。扩展报告版本过旧时提前返回 `version_mismatch` 并指出更新哪一边；运行满 40 秒仍无连接按“扩展未安装/停用”处理。`open` 等完后若网页跳到另一个网站，只返回新的主机名。
- 网站规则的查询/设置/删除由本机 RPC 的 `sites.describe`、`sites.setPermission` 完成并通知 `sites.changed`；开关、浏览器是否安装/连接过、同意、用指定浏览器打开商店页与图标走 Tauri 命令 `user_browser_status`、`user_browser_consent`、`user_browser_open_url`、`user_browser_set_enabled`、`user_browser_site_icon` 与事件 `user-browser-changed`。详见 [rpc.md 第 3.13.1 节](rpc.md#3131-sitesadr-0155) 与 [mcp.md](../architecture/mcp.md#10-桌面与用户浏览器运行时来源)。五个命令同时登记在 `build.rs` 的命令生成器、`lib.rs` 的 `invoke_handler` 和 `capabilities/main.json` 的主窗口能力清单；缺任一处，运行时会返回 `Command not found`。
