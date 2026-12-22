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
| 不支持 MCP 中途确认（elicitation）的客户端用 `/mcp/v1self`，总要确认的工具不提供，列表和搜索只返回不用确认就能看的内容 | [工具说明](https://developers.google.com/workspace/guides/mcp-server-tools) |
| 桌面应用属于公开客户端，Google 不把它的客户端密钥当机密，要求使用 PKCE 和本机回环地址 | [桌面应用](https://developers.google.com/identity/protocols/oauth2/native-app) |
| 读取邮件属于受限权限，要审核。获准用途包括提高效率的应用和生成式 AI 摘要 | [数据政策](https://developers.google.com/workspace/workspace-api-user-data-developer-policy) |
| 数据经过或能经过第三方服务器时，每年要做一次安全评估（CASA） | [受限权限审核](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) |
| 主页和隐私政策要在同一个自己拥有并验证过的域名下 | 同上 |
| 审核通过前最多 100 个用户，登录时有「未验证」警告 | [未验证的应用](https://support.google.com/cloud/answer/7454865) |

## 决定

### 1. 一个内置客户端

- 建一个「Desktop app」类型的客户端，Gmail 和日历共用。
- 客户端 ID 和密钥不写进仓库，由发布流程从 CI 机密注入。自行编译的版本没有这一对值，不显示这个登录入口。
- 登录仍走现有的 MCP 登录：系统浏览器、PKCE、本机回环地址，令牌存系统凭据库。只对这两个固定地址使用内置客户端，不发给其他服务器。
- 请求离线访问，避免每小时重新登录。

### 2. 权限范围

| 权限 | 用途 |
|---|---|
| `gmail.readonly` | 搜索和读取邮件 |
| `gmail.compose` | 写草稿、发送、回复和转发 |
| `calendar.calendarlist.readonly` | 列出日历 |
| `calendar.events` | 查看、新建、修改、删除日程和回复邀请 |
| `calendar.events.freebusy` | 查空闲时间 |

不申请 `gmail.modify` 和 `gmail.settings.basic`，所以不能删除邮件、改标签、标垃圾邮件或改邮箱设置。这些工具也不提供给模型。增加权限要重新审核。

模型看到的工具按白名单提供，Google 以后新增的工具默认不提供。

### 3. 确认

- **读取不询问。** 登录即表示同意读取，否则定时简报会停在确认上。
- **写草稿、发送、回复、转发和一切日程改动每次都询问**，只有「允许一次」和「拒绝」，任何权限预设（包括 `bypass`）和已有授权都不能跳过。卡片写明收件人、主题、正文或日程内容。
- 判定在权限层，工具通过声明表达是读还是写，不按工具名写分支。
- **支持 Google 的中途确认。** 发送、回复和转发只在 `/mcp/v1` 提供，它要求客户端支持 MCP 表单确认（elicitation），所以只对这两个内置来源声明并实现表单模式，用现有提问卡片显示，不替用户回答。没有人能回答时按取消处理。其他 MCP 服务器的行为不变。

### 4. 入口

「设置 › MCP」的列表顶部固定两行「Gmail」和「Google 日历」，沿用现有服务器行：状态、「登录」、「更多」里的「退出登录」。两者各自登录，不想用日历的人不用授权日历。不能编辑或移除。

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

登录功能在审核前就能做完并使用，只是会出现「未验证」警告，且有 100 人上限。审核通过后警告消失，用户不用重新安装。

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
