# ADR-0134：Artifacts 卡片网格、主区查看器与覆盖页内容宽度

- 状态：已接受
- 日期：2026-11-30
- 修订：[ADR-0114](ADR-0114-project-page-library.md) 第 4 节、[ADR-0125](ADR-0125-open-artifact-replaces-cadenza.md)「从项目页面库打开」、[ADR-0093](ADR-0093-appearance-theme-presets.md) 内容宽度适用范围

## 背景

此前桌面端侧栏的「页面」入口（[ADR-0114](ADR-0114-project-page-library.md) 第 4 节）以纯文字列表展示历史面板页面与 Open Artifact 作品，点击任意一行都会关掉页面库、切回所在会话并在右侧面板打开作品，用户无法留在库里连续浏览与预览作品。此外，外观设置中的「内容宽度」（[ADR-0093](ADR-0093-appearance-theme-presets.md)）此前只作用于主窗口对话区（`.mainpane` 的 `--w-thread`），覆盖主区的库页与列表页（`.settings-over`）未跟随宽度切换。

## 决定

### 1. 改名

- 桌面侧栏入口、主区标题及用户可见文案中指代项目页面库的「页面」统一改为 `Artifacts`，侧栏图标沿用现有页面图标。
- 代码内部标识（如 `PageLibraryPage`、`pagesOpen`）保持兼容不强制重命名。

### 2. 覆盖主区页面的内容宽度（`--w-page`）

- 修订 [ADR-0093](ADR-0093-appearance-theme-presets.md) 中「只作用于桌面主窗口的对话与输入框」的限制：覆盖主区的非设置页面（Artifacts 网格、组曲列表页、定时任务页等）同样跟随「设置 › 外观 › 内容宽度」。
- 在 token 中新增 `--w-page: 720px`（标准），在 `conversation.css` 中按 `data-content-width` 覆盖：`wide` 为 `960px`，`full` 为 `none`。
- Artifacts 网格与顶栏置于 `max-width: var(--w-page)` 的居中栏内（顶栏下方不设通栏分隔线）；主区查看器不受内容宽度限制，铺满主区。
- 组曲列表页（`SuitesPage`）宽度改为 `var(--w-page)`；设置页继续保留 `880px`（`--w-readable`）。

### 3. 卡片网格

- 顶栏左侧为标题 `Artifacts`，右侧保留项目下拉与搜索框，筛选逻辑不变。
- 分组保留「置顶」「最近」，组内按 `updatedAt` 倒序。
- 卡片上半为缩略图区域，下半为标题（置顶项带图钉图标）与日期（今天 `HH:mm`，否则 `MM-DD`）。列数随栏宽自适应：「宽」960px 一排 3 张，「标准」720px 一排 2 张。栏宽不足 260px 时，单列卡片继续缩窄。
- 右键菜单保留「置顶 / 取消置顶」，新增「打开所在对话」（切到所在会话并在面板打开同一作品）。
- 卡片支持键盘 `Tab` 聚焦与 `Enter` 打开。
- 不新增标签筛选（全部 / 我的 / 共享）、新建入口行、视图切换按钮或任何说明/空状态文字。

### 4. 缩略图与缓存

- **旧面板页面**：使用懒加载的沙箱 iframe（`nct-sandbox`，沿用现有沙箱策略与来源，不放宽），以 `IntersectionObserver` 仅在进入视口时挂载并按比例缩小显示，`pointer-events: none`，离开视口后卸载。页面 HTML 经桌面端只读 RPC 直接读取，不打开会话。
- **Open Artifact**：上游 `@open-artifact/harness-kit` 提供 `saveThumbnail(url, jpeg)`、已捕获图片的 `HarnessArtifact.thumbnail` 地址，以及依赖宿主提供 `capture()` 的 `embedArtifact` 回调。Nocturne 由原生子 WebView 提供像素，作品在主区查看器或会话面板加载完成后，通过 `artifact_view_capture` 截图，按 `artifact id + updatedAt` 缓存 PNG 到 `<NOCTURNE_HOME>/cache/artifact-thumbs/`。`updatedAt` 变更时旧缓存键失效，保存新图后清理旧文件。
- **无缩略图占位**：尚未生成或读取到缩略图时显示无文字的灰色骨架占位块。

### 5. 主区查看器与「对话」按钮

- 点击卡片不再切换会话，而在 Artifacts 覆盖区域内直接打开主区查看器，左侧栏保持不变。
- 顶栏左侧显示作品标题与旧页面的版本切换 `‹ N / M ›`（多版本时）。右侧依次为「对话」、下载（仅旧页面，支持 HTML 和图片）和关闭。
- 点击「对话」按钮切到所在会话并在该会话右侧面板打开同一作品（等同原有点击行为）。
- 旧页面复用 `PagePane`，经只读 RPC（`runtime.getPage` 与既有 `session.observeAttachment`）读取版本、评论与 HTML 附件，无需打开会话。评论沿用面板的圆点和讨论串，查看器只提供阅读。缩略图缓存经桌面端本地 RPC `runtime.getArtifactThumbnail` / `runtime.saveArtifactThumbnail` 读写。
- Open Artifact 复用 `ArtifactPane` 的短期视图票据、隔离子 webview、遮挡截图占位、来源白名单和导出处理，布局跟随主区尺寸；编辑器内评论照常送回所属会话。每次 `openView` 分配独立 `view` 票据与子 webview，支持同一作品在查看器与会话面板并存。
- 关闭按钮或 `Esc` 返回网格，网格滚动位置与筛选条件保持不变。
- 点击侧栏会话、新会话、设置、定时任务或组曲时，查看器随覆盖页关闭并销毁子 webview。

## 后果

- 用户可在 Artifacts 网格里直接浏览、预览与打开作品，不再被迫跳出当前上下文；需要继续围绕作品对话时再通过「对话」或右键「打开所在对话」回到原会话。
- 查看历史页面不触发 `session.open`，保持既有会话打开与锁规则不变。
- 桌面端通过本机 RPC 读取历史页面和读写 `<NOCTURNE_HOME>/cache/artifact-thumbs/`。现有持久事件格式和 `formatVersion` 可直接使用，远程客户端沿用原白名单。

## 备选方案

- **只用上游 `saveThumbnail` + daemon Library API 取缩略图**：需要为列举库页拉起 daemon 且离线时无缩略图；改用 `<NOCTURNE_HOME>/cache/artifact-thumbs/` 本地缓存可在 daemon 未启动时直接显示已缓存缩略图。
- **查看旧页面时临时 `session.open`**：会改动会话打开/锁状态并产生额外恢复开销；改为只读日志与附件读取可保持会话状态不变。

## 修订（2026-12-02）

- 第 3 节「右侧保留项目下拉与搜索框，筛选逻辑不变」一句已修订。顶栏第一行只显示 `Artifacts`，第二行左侧是搜索框，右侧是项目下拉，控件与网格左右对齐。
- 项目下拉默认选「全部」，列出所有项目的作品。跨项目作品沿用按来源取最近副本的规则，按更新时间倒序展示。切换项目后，桌面窗口在本次运行期间保留该选择。
- 「最近」默认显示三行，超出时在分组下方提供「展开」和「收起」。每行卡片数跟随网格实际列数。切换项目恢复收起状态，搜索时显示全部匹配项，从查看器返回时保留展开状态与滚动位置。「置顶」始终完整显示。
