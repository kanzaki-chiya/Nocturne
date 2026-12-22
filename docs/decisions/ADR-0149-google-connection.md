# ADR-0149：内置 Google 登录（Gmail 与日历）

- **状态**：已接受
- **日期**：2026-12-22

## 背景

助理（[ADR-0147](ADR-0147-assistant.md)）的简报和检查要能看邮件和日程。Google 提供官方的远程 MCP 服务器，但它的授权服务器不支持动态客户端注册，而 Nocturne 的 MCP 登录依赖动态注册（[mcp.md](../architecture/mcp.md#http-登录)），所以现在登录不了。

让每个用户自己去 Google Cloud 建客户端太繁琐。用户决定由 Nocturne 申请一个统一的客户端并通过 Google 审核，用户只需要点「登录」。

核对过的事实（2026-12-22，Google 官方文档）：

| 事实 | 来源 |
|---|---|
| Gmail 地址 `https://gmailmcp.googleapis.com/mcp/v1`，日历地址 `https://calendarmcp.googleapis.com/mcp/v1`。客户端必须勾选「Use this client for an AI-powered agent」，可用的工具受授予的权限范围限制 | [Gmail](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server)、[日历](https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server) |
| Google 自己也会确认：发邮件、改共享日程一类操作返回 `input_required`，客户端问过用户后带着答复重发同一个调用。能力要在每次 `tools/call` 的 `_meta` 里声明，不声明的调用会被拒绝。个人账号的读取、存草稿不会触发 | [中途确认](https://developers.google.com/workspace/guides/mcp-elicitation) |
| 不登录也能 `initialize` 和 `tools/list`，只有 `tools/call` 返回 401 | 2026-12-22 实测 |
| 转发工具只接受 `gmail.modify` 或完整邮箱权限 | [`forward`](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/forward) |
| 桌面应用属于公开客户端，Google 不把它的客户端密钥当机密，要求使用 PKCE 和本机回环地址 | [桌面应用](https://developers.google.com/identity/protocols/oauth2/native-app) |
| 读取邮件属于受限权限，要审核。获准用途包括提高效率的应用和生成式 AI 摘要 | [数据政策](https://developers.google.com/workspace/workspace-api-user-data-developer-policy) |
| 数据经过或能经过第三方服务器时，每年要做一次安全评估（CASA） | [受限权限审核](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) |
| 主页和隐私政策要在同一个自己拥有并验证过的域名下 | 同上 |
| 审核通过前最多 100 个用户，登录时有「未验证」警告 | [未验证的应用](https://support.google.com/cloud/answer/7454865) |
| 发布状态为「Testing」时，只有名单里的测试用户能登录，授权 7 天后失效 | [发布状态](https://support.google.com/cloud/answer/10311615) |
| 撤销令牌会撤销用户给这个项目的全部授权 | [撤销令牌](https://developers.google.com/identity/protocols/oauth2/web-server) |

## 决定

### 1. 一个内置客户端

- 建一个「Desktop app」类型的客户端，Gmail 和日历共用。
- 客户端 ID 和密钥不写进仓库，由发布流程从 CI 机密注入。自行编译的版本没有这一对值，不显示这个登录入口。
- 登录仍走现有的 MCP 登录：系统浏览器、PKCE、本机回环地址，令牌存系统凭据库。只对这两个固定地址使用内置客户端，不发给其他服务器。
- 请求离线访问，避免每小时重新登录。

### 2. 权限范围

| 权限 | 提供的工具 |
|---|---|
| `gmail.readonly` | `search_threads`、`get_thread`、`get_message`、`list_labels` |
| `gmail.compose` | `list_drafts`、`get_draft`、`create_draft`、`update_draft`、`send_message`、`reply` |
| `calendar.calendarlist.readonly` | `list_calendars` |
| `calendar.events` | `list_events`、`get_event`、`search_events`、`suggest_time`、`create_event`、`update_event`、`delete_event`、`respond_to_event` |

不申请 `gmail.modify` 和 `gmail.settings.basic`，所以不能删除邮件、改标签、标垃圾邮件或改邮箱设置，也没有转发工具。要转发时，模型写一封引用原文的新邮件，不带原附件。增加权限要重新审核。

登录时用户可以取消勾选其中一部分。以令牌返回的权限为准，缺哪项就不提供对应的工具。

模型只看得到上表的工具，Google 以后新增的默认不提供。没登录时一个都不提供。

### 3. 确认

- **读取不询问。** 登录即表示同意读取，否则定时简报会停在确认上。
- **写草稿、发送、回复和一切日程改动每次都询问**，只有「允许一次」和「拒绝」，任何权限预设（包括 `bypass`）和已有授权都不能跳过。卡片写明收件人、主题、正文或日程内容；参数里只有编号时（发送已有草稿、回复、修改或删除日程），先读出对应内容再显示。
- 判定在权限层，工具通过声明表达是读还是写，不按工具名写分支。
- **支持 Google 的中途确认。** 只对这两个内置来源声明表单能力，用现有提问卡片显示 Google 的原文和选项，不替用户回答。定时轮次和非交互环境里没有人能回答，按取消处理。其他 MCP 服务器的行为不变。
- 所以发一封邮件可能先后出现两次确认：Nocturne 一次，Google 一次。Google 的选项里通常有「总是允许」，用户选了以后只剩 Nocturne 这一次。

### 4. 入口

做成两个内置插件「Gmail」和「Google 日历」，在「设置 › 插件」的「内置」分组，与文档插件并列（[ADR-0100](ADR-0100-native-plugins.md)）。

- 插件行和详情页都有「登录」，「更多」里有「退出登录」。两个插件各自登录，不想用日历的人不用授权日历。
- 默认开启。没登录时没有工具，也不连接服务器。关闭插件后工具撤下，令牌保留。
- 内置客户端、权限声明和中途确认只认随 Nocturne 分发的这两个插件。其他插件写同样的名字或地址，得不到这些能力。
- 「设置 › MCP」不为它们加专门的行，「来自插件」分组照现有规则显示。

「退出登录」只删除本机的令牌。不向 Google 撤销，因为撤销会连带另一个一起失效；隐私政策写明怎样在 Google 账号里彻底撤销。

登录前先弹对话框，这是 Google 政策要求的说明，属于「界面不写说明文字」的例外：

> 邮件内容会发给你选用的模型服务商，用来回答你的问题。Nocturne 的开发者看不到。

日历把「邮件内容」换成「日程内容」。带「隐私政策」链接，按钮为「取消」「继续」。

### 5. 数据流向

- 邮件和日程从 Google 直接到用户的电脑，不经过 Nocturne 的服务器。
- 内容会发给用户自己选的模型服务商。登录前的对话框和隐私政策都写明这一点。
- 从手机查看对话时，中继只转发端到端加密的内容（[ADR-0052](ADR-0052-remote-web-client.md)）。
- 数据不用于训练，Nocturne 的开发者看不到。

### 6. 防提示注入

邮件正文是外部内容。沿用助理现有的边界：定时轮次不能改定时任务，写记忆要确认。发送和修改每次确认，见第 3 节。Google 的数据政策要求有提示注入防护，审核材料里写明这些措施。

### 7. 审核期间

登录功能在审核前就能做完并使用，只是会出现「未验证」警告，且有 100 人上限。Google 项目的发布状态要设为「In production」，否则授权 7 天就失效。审核通过后警告消失，用户不用重新安装。

## 风险

- **可能被拒。** 用户能选任意模型服务商，而政策禁止用邮件训练模型。Google 可能要求限制可用的服务商。
- **是否要做安全评估由 Google 决定。** 数据不经过我们的服务器，但会发给模型服务商。要做的话，每年一次，由第三方机构收费。
- 只解决 Google。QQ、163 等邮箱没有对应的登录方式，仍要用授权码。

## 备选方案

- **用户自己建客户端**：不用审核，但每个用户都要去 Google Cloud 操作。用户认为太繁琐，不采用。
- **在内置浏览器里登录网页邮箱**：不用开发，但不稳定，权限也过大。不采用。

## 确认记录

2026-12-22 用户确认：

1. 由 Nocturne 统一申请客户端并通过审核，不要求用户自己建。
2. 权限为读邮件、写草稿和发邮件、查看和修改日历。发送和修改每次都经用户确认。不申请删除邮件和改邮箱设置。
3. 入口在插件页，不放在 MCP 页。别的产品都把它们当作插件或连接器，用户不需要知道背后是 MCP。

同日核对逐个工具的权限要求后，去掉转发和单独的空闲时间权限，见第 2 节。
