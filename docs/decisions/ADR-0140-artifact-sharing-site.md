# ADR-0140：经 Open Artifact 站点分享作品

> 状态：已接受 ｜ 相关：[ADR-0125](ADR-0125-open-artifact-replaces-cadenza.md)、[ADR-0134](ADR-0134-artifacts-library.md)

## 背景

作品默认私有。作者可以发布作品、选择访问范围、复制链接和停止分享。访客可以在作者电脑关机时访问站点上的副本。Open Artifact 提供站点、内容隔离、分享角色、双向同步和评论投递。部署见 [Open Artifact 部署文档](https://github.com/JimLiu/open-artifact/blob/v0.19.2/docs/hosting.md)。

## 决定

### 1. 范围

- 支持 Open Artifact 作品。华彩时期的历史页面继续按原方式查看和导出。
- 一期部署场景为 `owners-only`，由部署者登录并发布。访客权限由站点访问范围控制。
- 用户部署和运维站点。Nocturne 复用 Open Artifact 的站点和本机 daemon。

### 2. 集成的 Open Artifact 版本

- 按开工时 npm 的稳定版升级 CLI、harness-kit 和 protocol，三个包一并固定在 `0.19.2`。
- 沿用 ADR-0125 的随包布局，分发时检查 CLI 的 `LICENSE` 和 `NOTICE`，随包保留 harness-kit 和 protocol 的许可文件。

### 3. 连接站点

- 桌面「设置 › 常规 › Open Artifact」管理本机作品运行时的站点连接。填写站点地址后，Open Artifact daemon 在系统浏览器启动设备授权并轮询完成状态。
- 列表显示已授权站点的应用源。可断开连接或选择默认站点。仍有作品已发布时，原样显示 daemon 返回的冲突消息和作品编号。
- Nocturne 通过 harness-kit 的 Library API 调用 `remotes`、`remotes.add`、`remotes.add.wait`、`remotes.add.cancel`、`remotes.remove` 和 `cloud.settings`。批准地址、站点账户和凭据不进入 Nocturne RPC、日志或通知。站点返回的授权失败正文可能回显批准数据，Nocturne 对设备授权失败显示通用错误。

### 4. 分享

- 会话面板和 Artifacts 查看器复用 Open Artifact 编辑器自带的「分享」面板。首次发布后，仍打开的本机面板可复制链接或取消发布。访问范围在站点的「分享」面板调整。
- 重新打开在线的已发布作品时，daemon 将原编辑器重定向到站点。原生视图只增加已连接站点的精确应用源。内容源由站点编辑器按作品通过 `frame-src` 限定在子框架内。Open Artifact `0.19.2` 的站点状态 API 未返回内容源，因此不将内容域加入顶层导航白名单。连接状态变化刷新已打开视图的来源列表。远程类型继续使用 `remote: "deny"`。
- 用户点击的分享链接和站点链接经系统浏览器打开。站点编辑器需要登录时也转到系统浏览器继续。设备授权与站点登录的浏览器会话是独立的，上游没有将授权移交到嵌入视图的接口。
- 模型工具保持作品创建、写入与评论能力。移除可触发站点发布的 `Artifact share` 动作、`cloud` 参数以及打开分享面板的模型参数。通过上游 harness profile 注册 `NOCTURNE_SESSION_ID`，模型的前台和后台 shell 都带此变量。上游 CLI 的检查针对常规模型调用。手动改环境或自行调用本机接口属于操作系统权限范围。上游另允许用户在自己的站点设置里授权 CLI agent 发起发布。
- 由上游决定自动发布设置，初始为手动。Nocturne 的连接和设默认操作保持当前发布模式。

### 5. 状态显示

Artifacts 列表和查看器的标题、徽标和布局保持原有行为。发布状态与分享链接在编辑器的「分享」面板中查看。

### 6. 客户端

桌面客户端提供站点连接及编辑器入口。手机端、TUI 和 CLI 的客户端界面维持现有范围。

## 后果

- 作者电脑离线时，访客仍可打开已分享的站点副本。站点可用性、域名和备份由部署者管理。
- 应用源和作品内容源使用不同的可注册域名。在发布前遵循上游的域名及内容隔离配置。

## 修订 ADR-0125

ADR-0125 中原来排除的公开分享由本 ADR 接入。

## 修订

- 本机 `openArtifact.sites` 的 `connect` 响应将 daemon 的 `user_code` 作为 `userCode` 返回给设置页，用于在等待批准时核对。`device_code`、`verification_uri` 和 `verification_uri_complete` 仍不进入 Nocturne 的 RPC、日志、通知或会话事件。配对代码本身只随 `connect` 响应返回，不写入日志、通知或会话事件。
- 站点设置入口移到「设置 › 连接 › Open Artifact」。
- 2026-12-03：已连接站点的所有者密钥登录和退出留在作品视图，登录状态保存在作品视图独立的数据目录。第三方登录和设备批准仍走系统浏览器。断开站点后清除该应用源的登录状态。取舍是本机多保存一份站点登录状态，作品内容在不同站点的子框架内，读不到它。本条取代 §4 中「站点编辑器需要登录时也转到系统浏览器继续」一句。
- 2026-12-04：站点默认 CSP 只允许 Page 作品加载同源网络资源，本机内置 Page 的预览没有这项限制。模型即使看到上游的自包含说明，仍可能照搬含 CDN 依赖的 HTML。Nocturne 在 [`Artifact` 工具结果](../architecture/tools.md#open-artifact-工具)中提示外部依赖，并要求 `/artifact` 将已有 HTML 的依赖放进作品目录，改用相对路径后再结束。检查在 Nocturne 的工具封装层执行，随包运行时仍由上游提供原版，升级时可直接替换。
- 2026-12-04：Windows 作品视图共用面板浏览器的网页全屏规则，退出放映时恢复面板位置和窗口状态。Open Artifact 0.19.2 的内容 iframe 已委托 `fullscreen`，详见[桌面端右侧面板](../apps/desktop.md#510-右侧面板adr-0060)。
- 2026-12-22：随包版本升级到 0.34.1，「分享」面板多出上游官方站点，见 [ADR-0150](ADR-0150-open-artifacts-upgrade.md)。本文描述 0.19.2 站点行为的部分以升级时的实测为准。
