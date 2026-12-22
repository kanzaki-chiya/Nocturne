# ADR-0150：Open Artifact 升级到 0.34.1

- **状态**：已接受
- **日期**：2026-12-22
- **相关**：[ADR-0125](ADR-0125-open-artifact-replaces-cadenza.md)、[ADR-0140](ADR-0140-artifact-sharing-site.md)、[ADR-0134](ADR-0134-artifacts-library.md)

## 背景

随包的 Open Artifact 固定在 `0.19.2`。上游在 `0.23.0` 改名为 Open Artifacts，换了 npm 包名、命令、环境变量、链接前缀和本机目录，之后的版本只发布在新包名下。

以下事实读自上游 `v0.34.1` 的源码、文档和发布说明（2026-12-22），没有运行过：

| 事实 | 来源 |
|---|---|
| 新包为 `@openartifactsai/cli`、`harness-kit`、`protocol`，许可证仍是 Apache-2.0，CLI 解包后约 124 MB（`0.19.2` 约 70 MB） | npm |
| 新版程序第一次使用默认目录时，把 `~/.agents/open-artifact` 改名为 `~/.agents/open-artifacts`，原处留一个链接（Windows 是 junction）。改名失败时继续用旧目录，下次再试。两个目录都是真实文件夹时用旧的，不移动 | [`legacy.ts`](https://github.com/openartifactsai/open-artifacts/blob/v0.34.1/packages/harness-kit/src/legacy.ts) |
| 连接时发现正在运行的 daemon 比自己随包的版本旧，就停掉它再启动新的 | [`daemon.ts`](https://github.com/openartifactsai/open-artifacts/blob/v0.34.1/packages/harness-kit/src/daemon.ts) |
| 用新协议名连接时，返回的链接是 `open-artifacts://`；传入旧的 `open-artifact://` 仍然有效 | [`legacy-wire.ts`](https://github.com/openartifactsai/open-artifacts/blob/v0.34.1/packages/protocol/src/legacy-wire.ts) |
| 声明 `update: "bundled"` 的运行时先复制到 `<home>/runtime/<版本>/` 再启动，不再从安装目录运行 | [运行时说明](https://github.com/openartifactsai/open-artifacts/blob/v0.34.1/docs/integrating/runtime.md) |
| 连接没升级的站点时，先请求新路径，只有返回 404 才改用旧路径。`0.19.2` 站点对带登录的新路径请求返回 401，因此不会改用旧路径 | [`legacy-wire.ts`](https://github.com/openartifactsai/open-artifacts/blob/v0.34.1/packages/protocol/src/legacy-wire.ts) |
| 作品最后由更新的类型版本写入时，旧版运行时只读打开，并提示升级 | [工具说明](https://github.com/openartifactsai/open-artifacts/blob/v0.34.1/docs/integrating/tools.md#artifacts-written-by-a-newer-release) |
| 编辑器的「分享」面板多了官方站点 `open-artifacts.ai`，要用户自己登录后才能用 | [分享说明](https://github.com/openartifactsai/open-artifacts/blob/v0.34.1/docs/sharing.md) |

## 决定

### 1. 版本与名称

- CLI、harness-kit 和 protocol 换成新包名，一并固定在 `0.34.1`。运行时仍原样随包，不改上游源码。
- 界面和文档继续叫「Open Artifact」。`packages/open-artifact`、`openArtifact.*` 接口、安装包里的 `open-artifact-runtime/` 和作品视图的数据目录都不改名。改数据目录会丢掉用户在站点上的登录。

### 2. 作品链接

- 会话日志、侧栏状态和发给手机的数据继续使用 `open-artifact://artifact/<id>`。旧日志、旧版手机和旧版桌面端都认识它，不需要迁移。
- 读取时两种前缀都接受，按作品编号判断是不是同一个作品。上游返回的新前缀在集成层转换后再写入日志。
- 模型看到的工具说明和结果保持上游原样，传回哪种前缀都可以。

### 3. 本机目录

- 搬目录由上游完成，Nocturne 不另写迁移，也不读取或移动其中的文件。
- 需要在隔离的用户目录里验证：`0.19.2` 建立的作品、评论、会话归属和站点连接，升级后都在；旧 daemon 正在运行时也能完成升级；搬目录失败时照常可用。
- 开发、测试和截图一律使用非默认的 `OPEN_ARTIFACTS_HOME`。测试配置统一设置它，避免有用例漏传目录时碰到用户的真实作品库。

### 4. 模型可用的动作

| 动作 | 处理 |
|---|---|
| `history` | 放行，只读 |
| `move`、`library_folder` | 按修改作品处理。只整理本机作品库，不发布 |
| `import` | 除修改作品外，再按来源地址的域名请求网络权限 |
| `call` 的 `capture` | 除修改作品外，再按 `source` 的域名请求网络权限 |
| `call` 的 `media`，带 `kind` | 除修改作品外，再请求 `open-artifact/Artifact/media`，它会把内容发给用户配置的生成服务 |
| `share`、`cloud`、`lan`、`role`、打开分享面板 | 不提供，直接传入也拒绝，与 [ADR-0140](ADR-0140-artifact-sharing-site.md) 一致 |

- 以后升级时出现表里没有的 `Artifact` 动作，默认不提供给模型，决定后再加。`call` 的动作由作品类型定义，不受这一条限制。
- `quickstart` 收到一句需求时，不再替模型选类型，而是返回类型清单。`/artifact` 的说明相应改为：先看清单，选定后带 `type` 再调用一次。

### 5. 分享

- 站点的连接、断开和默认站点继续走原来的接口，「设置 › 连接 › Open Artifact」不变。
- 「分享」面板保留上游提供的官方站点，由用户自己决定是否登录。模型不能触发分享。
- 用户自己的站点要先升级到 `0.34.1`，再升级桌面端。实测（2026-12-23）：新版本机程序连接 `0.19.2` 站点时，已有登录会丢失，重新批准后也只能用到 daemon 下次重启；先升级站点，`0.19.2` 本机版和升级后的本机版都不用重新批准。

### 6. 退出时停止 daemon（Windows 桌面端）

上游的 daemon 使用启动它的程序的 Node，退出 Nocturne 后最多还会运行 30 分钟，占用安装目录里的 `node.exe`，可能挡住安装更新。Windows 桌面端设置 `daemon.endWithApp`：由它启动的 daemon 随它退出。本来就在运行的 daemon、终端启动的 daemon 和 macOS 保持原样。

本条取代 ADR-0125「普通退出只断开本客户端」在 Windows 桌面端的适用范围。

### 7. 发布前验收

- 在本机回环地址上把上游站点从 `v0.19.2` 升级到 `v0.34.1`，保留原数据和登录，再用升级后的 Nocturne 发布、更新、收评论和取消发布。
- 合并后由用户用自己的站点再试一次。
- 在装有 `0.80.0` 且作品视图刚用过的 Windows 上执行应用内更新，确认能装完，作品、评论和站点连接都在。

## 后果

- 安装包和 npm 包变大，首次启动要多复制一份约 124 MB 的运行时到用户目录，上游最多保留三个版本。
- 退回 `0.80.0` 后，原有的链接仍能找到作品库，但被新版写过的作品可能只读。
- 开发版和安装版共用一个作品库。先运行升级后的开发版，安装版也会改连新的 daemon。

## 不做

生成媒体、从作品里新建会话、文件夹和模板市场的 Nocturne 界面、`wake.held`。上游编辑器自带的入口保持原样。
