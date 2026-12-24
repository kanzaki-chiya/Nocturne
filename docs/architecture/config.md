# 配置（Config）

> 状态：已接受 v0.1 ｜ 前置阅读：[modules.md](modules.md)、[permissions.md](permissions.md) ｜ 决策：[ADR-0007](../decisions/ADR-0007-config-format.md)、[ADR-0008](../decisions/ADR-0008-project-trust-grants.md)

`config` 模块负责把分散的配置来源合并成一份带出处、带信任标记的运行时配置。它只负责**加载、校验、合并、标注来源**；配置的含义由各模块自己消费（权限规则的解释在 permission，Provider 配置的解释在 provider）。

## 1. 配置来源与分层

服务商 `auth` 省略等同 `{ kind: "apiKey" }`。非 API key 鉴权只允许用户级来源：项目声明的非 API key `auth` 被忽略；用户账号条目的项目 `auth`、`baseURL`、`headers` 覆盖被忽略并告警。非 API key 条目忽略 `apiKeyEnv`，报告 `provider_auth_conflict`。`openai-siwc` 的生效地址必须精确为 `https://api.openai.com/v1`（[ADR-0042](../decisions/ADR-0042-provider-oauth.md) 第 2 节）。

```text
内置默认 < models.dev < 向导配置 / MCP 管理 / 外部 agent 管理 < 用户编辑 < 程序设置 < 用户配置 < Magpie 接入 < 项目配置 < 环境变量 < 命令行参数
```

| 层 | 位置 / 来源 | 信任 | 说明 |
|---|---|---|---|
| 内置默认 | 代码内常量 | 可信 | 预设名 `default`、Turn 默认值等；不是一个文件 |
| models.dev | 随版本快照或 `<NOCTURNE_HOME>/cache/models-dev.json` | 可信 | 只为已有模型补全推理、图片输入、上下文与最大输出；低于上游逐字段声明，不写入 `providers.json`（ADR-0025）；条目声明 `modelsDevProvider` 时另按服务商提供逐模型 `endpoints`（ADR-0031 §4，[providers.md](providers.md) 第 2 节） |
| 向导配置 | `<NOCTURNE_HOME>/providers.json` | 可信 | `nctrn setup` 与 `/provider` 原子写服务商；旧 `model` 继续读取但不再写入，默认模型改存程序设置层（[provider-setup.md](provider-setup.md)） |
| MCP 程序维护 | `<NOCTURNE_HOME>/mcp.json` | 可信 | 与 providers.json 同级，低于所有手写配置，逐条校验与原子串行写；详情见 [mcp.md](mcp.md) |
| 外部 agent 程序维护 | `<NOCTURNE_HOME>/external-agents.json` | 可信 | 低于用户手写配置，逐条校验与原子串行写；仅用户级，详情见第 2 节 |
| 用户编辑（`userModels`） | 同上 providers.json 条目的 `userModels` 字段 | 可信 | **合成层**：加载时由条目内 `userModels` 包成 `{providers:[{id,models:userModels}]}`，插在向导层与用户配置之间；只作用于 `models` 逐字段合并，不产生权限规则等其他字段（ADR-0024，见第 2 节） |
| 程序设置 | `<NOCTURNE_HOME>/settings.json` | 可信 | 白名单设置参与合并，界面偏好只保留；低于所有手写配置（[ADR-0034](../decisions/ADR-0034-settings-layer.md)，见第 2 节） |
| 用户配置 | `<NOCTURNE_HOME>/config.json` | 可信 | 用户手写的偏好；除 [ADR-0082](../decisions/ADR-0082-computer-use.md) 软件权限规则（`RuntimeConfig.appPermissions`，见第 6 节）外，程序不改写它 |
| Magpie 接入 | `<NOCTURNE_HOME>/magpie.json` | 可信（用户级） | 由 Magpie 的 Agent 插件维护，Nocturne **只读**；只贡献默认模型与一条名为 `magpie` 的服务商，位于用户配置之上，使 Magpie 页的模型选择压过旧的默认模型；以 `magpie.baseURL` 存在为「已接入」，断开即视为不存在。契约、鉴权与生命周期见 [magpie.md](magpie.md)、[ADR-0062](../decisions/ADR-0062-magpie-agent-plugin.md) |
| 项目配置 | `<workspaceRoot>/.nocturne/config.json` | **默认不可信** | 来自被操作的仓库，见第 3 节信任模型 |
| 环境变量 | `NOCTURNE_*` | 可信 | 见第 5 节；API key 经环境变量或操作系统凭据后端进入。`credentials.json` 默认只存索引或密文；用户显式选择后，账号登录记录可以 `plaintext` 写入该文件（[provider-setup.md](provider-setup.md) 第 3 节） |
| 命令行参数 | `nctrn` 参数 | 可信 | 本次启动的显式意图，优先级最高 |

机器维护的运行时数据（信任列表、项目 Grant、向导配置、MCP 与外部 agent 管理、程序设置、凭据索引、最近模型列表、models.dev 缓存、插件启用与信任状态；另有只读的 Magpie 接入文件 `magpie.json`，由 Magpie 写）不放在 `config.json` 里，而是各自独立的 JSON 文件（`trust.json`、`grants/`、`providers.json`、`mcp.json`、`external-agents.json`、`settings.json`、`credentials.json`、`recent-models.json`、`cache/models-dev.json`、`plugins.json`，见第 3、4 节与 [provider-setup.md](provider-setup.md) 第 2 节）——程序写自己的文件，不碰用户手写的配置。定时任务同样是程序维护的 `<NOCTURNE_HOME>/schedules.json` 和 `schedules/`，不参与上面的分层合并，见 [schedule.md](schedule.md)。

远程登记单独保存在 `<NOCTURNE_HOME>/remote.json`，只属于用户层，不参与分层合并，项目配置不能覆盖或引用。原子写入，POSIX 权限 0600；只存中继地址、电脑 id、远程总开关 `enabled`、局域网直连开关 `lanDirect`（布尔值，缺省 `false`，见 [ADR-0087](../decisions/ADR-0087-lan-direct.md)）及首次开启后固定的监听端口 `lanPort`（`1..65535`，占用时重新分配并写回）、以及配对设备公钥，私钥存凭据后端。损坏时保留文件、按未登记并警告。精确格式与主机生命周期见 [RPC 远程主机](../protocols/rpc.md#11-远程主机)。

交互输入历史由 Core 的 `RuntimeSession.readInputHistory()` / `recordInputHistory(text)` 管理，保存在 `<NOCTURNE_HOME>/history.jsonl`，**明文保存输入原文**，文件创建权限 `0600`（POSIX）；每行是 `{text, workspaceRoot, time}`。历史按会话绑定的工作区过滤，连续重复输入只记录一次，超过 1000 条保留最近 1000 条。TUI 提交前展开粘贴占位，读取后在输入框重新收起多行原文。读写故障发 `runtime.warning`，不阻断输入；CLI 与 TUI 都不直接读写此文件。

逐层合并后的结果叫 `ResolvedConfig`：每个字段都知道自己来自哪一层（用于诊断与权限规则的命中解释）。

## 2. 配置文件格式与 schema

用户 config.json 支持 `skills: { sources?: { agents?: boolean, claude?: boolean }, extraDirs?: string[] }`；兼容来源默认启用，extraDirs 支持 `~`。项目配置的 skills 段忽略。用户 settings.json 的 `skills.disabled: string[]` 使用既有写队列，按不区分大小写的名字启停；详细来源与 Turn 边界行为见 [skills.md](skills.md) 第 4 节。

两个配置文件都是**严格 JSON**（不支持的写法：注释、尾逗号、单引号）。理由与备选见 ADR-0007。

- 解析失败或不符合 schema：**用户配置**直接报错（快速失败，不带着半截配置启动）；**项目配置**整份忽略并发出警告（仓库里的坏文件不应阻塞会话，但也不能静默生效一半）。
- 文件不存在即跳过该层；`NOCTURNE_HOME` 改变时全部位置随之移动。

```ts
// 配置字段共用一个 schema；项目 config.json 程序从不改写，用户 config.json 仅 ADR-0082 appPermissions 会写回 kind: "app" 规则
interface ConfigFile {
  /** 摘要阈值（ADR-0037，缺省 90%，相对可用输入预算或绝对 token）与修剪绝对上限（ADR-0066，缺省 200000，0 不设上限） */
  compaction?: { threshold?: string | number; pruneLimit?: number };
  /** false 时不联网更新 models.dev，仍使用随版本内置的快照 */
  modelsDev?: false;
  /** 默认模型，"provider/model" 形式 */
  model?: string;
  /** 模型角色（ADR-0040）：逐角色覆盖；不可信项目忽略 */
  modelRoles?: { task?: string; vision?: string; smol?: string };
  subagents?: { profiles?: Record<string, SubagentProfileConfig> };
  /** 新会话的默认思考档位（ADR-0018；缺省 off）。档位是否可用由所选模型的声明决定，
      不支持时按就近降档生效 */
  reasoningEffort?: ReasoningEffort;
  /** Provider 声明式配置，形状即 RuntimeOptions.providerConfigs 的元素；
      条目上的 thinking.format / thinking.budgets 见 provider-api.md；旧 levels/source 忽略 */
  providers?: ProviderConfig[];
  permissions?: {
    /** 预设名；缺省 "default" */
    preset?: "read-only" | "default" | "auto-edit" | "guarded" | "smart" | "bypass";
    /** 追加的权限规则，形状即 PermissionRule（permissions.md 第 2 节） */
    rules?: PermissionRule[];
  };
  /** 独立的安全审查器；仅 smart 调用 */
  permission?: { reviewer?: SecurityReviewerConfig };
  /** 目标核对（ADR-0119）：`/goal` 声称完成时的独立抽查；缺省 `{ backend: "off" }`，不可信项目忽略 */
  goalCheck?: { backend: "off" | "decision" | "smol" };
  /** shell 选择（ADR-0022）：auto | pwsh | powershell | bash | cmd | sh */
  shell?: string;
  /** 非标准安装位置的可执行文件路径；种类仍由 shell 决定。
      未给 shell 时：文件名匹配已知 shell（pwsh/powershell/bash/cmd/sh）可推断种类，
      否则声明无效——合并层警告后忽略（不静默回退 auto 吞掉路径） */
  shellPath?: string;
  /** Turn 参数覆盖（agent-loop.md 3.5 / 3.8）。maxSteps 为可选正整数：设置后主对话
      单 Turn 步数受其限制并以 max_steps 收尾；未设即不限制。
      重试缺省值：retryLimit=10、retryBaseDelayMs=1000、retryMaxDelayMs=10000。
      loopGuard（ADR-0063）为重复调用保护：{ warnAt, stopAt }，缺省
      { warnAt: 3, stopAt: 6 }，false 关闭；整值覆盖，不与低层逐字段合并 */
  turn?: {
    maxSteps?: number;
    retryLimit?: number;
    retryBaseDelayMs?: number;
    retryMaxDelayMs?: number;
    firstEventTimeoutMs?: number;
    idleTimeoutMs?: number;
    loopGuard?: { warnAt: number; stopAt: number } | false;
  };
  /** MCP 服务器（stdio，Phase 5；见 architecture/mcp.md 第 3 节）与工具按需加载（ADR-0067，缺省 "auto"） */
  mcp?: {
    servers?: Record<string, McpServerEntry>;
    toolSearch?: "auto" | "always" | "never";
  };
  /** Hooks（外部命令，Phase 5；见 architecture/hooks.md 第 2 节） */
  hooks?: Partial<Record<HookPoint, HookEntry[]>>;
  /** 外部 agent：仅用户级生效，见下文 */
  externalAgents?: ExternalAgentConfig[];
}
```

`mcp` 与 `hooks` 的条目形状分别在 [mcp.md](mcp.md) 第 3 节与 [hooks.md](hooks.md) 第 2 节定义。两段都是**可执行内容**：`command`/`args` 意味着启动任意进程，信任语义见第 3 节。`env` 中的 `${NAME}` 引用只记变量名、值在启动时从进程环境展开（mcp.md 第 3 节）；与 `providers` 同规则，出现疑似凭据字面量的字段按 `config_credential_rejected` 拒绝该层。

合并规则：

| 字段 | 合并方式 |
|---|---|
| `model`、`permissions.preset`、`permission.reviewer`、`goalCheck`、`reasoningEffort`、`compaction.threshold`、`compaction.pruneLimit`、`mcp.toolSearch`、`turn.*`（含 `turn.loopGuard`，整值覆盖）、`shell`、`shellPath` | 高层覆盖低层 |
| `providers` | 按 `id` 合并：同 id 条目浅合并（高层字段覆盖），其中 `models` 按模型 id **逐字段合并**（ADR-0024 第 2 节）：顶层字段（`displayName`/`contextWindow`/`maxOutputTokens`/`pricing`/`protocol`/`endpoints`）逐个覆盖、`capabilities` 逐键覆盖、数组字段（`reasoningEffort`/`endpoints`）由最高层整体替换（显式空数组同样生效、不并集）；不同 id 并存 |
| `permissions.rules` | 追加：高层规则排在低层之后（权限"后写优先"语义见 permissions.md 5.1） |
| `mcp.servers` | 按服务器 id 浅合并（同 `providers`）；不同 id 并存 |
| `hooks.*` | 按事件点追加：用户级条目在前、项目级在后，执行顺序即此顺序（hooks.md 第 2 节） |
| `externalAgents` | 程序层与用户手写层按不区分大小写的名称合并，手写层整条覆盖；同层重复警告并保留首条，项目段无条件忽略 |

**`userModels` 合成层**（ADR-0024 第 2 节）：providers.json 条目里的 `userModels`（模型编辑页 / `/provider model` 写入的逐模型用户编辑）不是合并结果的一部分，而是加载时被包成一个独立层——`providers: [{ id, models: userModels }]`——插在向导层（setup）与 `config.json`（user）之间参与 `models` 逐字段合并。因此用户编辑优先于上游声明、低于任何手写层；只由该层引入、其他层都不声明的模型条目在合并后被丢弃。推理为 `none` 时没有可用思考档位；冲突处理见 [providers.md](providers.md) 第 2 节。`capabilities.editTool`（`"edit" | "apply_patch"`，ADR-0035 §5）同样经该链生效：手写配置与 `userModels` 都可声明；都未声明时由内置默认表按模型 id 末段匹配（含 `gpt`/`codex`，不区分大小写 → `apply_patch`，否则 `edit`）。`capabilities.historyPrune`（`boolean`，缺省 `true`，[ADR-0066](../decisions/ADR-0066-prune-limit.md) 修订）仅通过模型条目与 `config.json` 分层合并（不进设置页与 `userModels` / `ModelSettingsView`），用于控制是否允许 L1 上下文修剪；在 `magpie` 接入层映射中，`id` 以 `agy-cli/` 开头的模型默认设为 `false`。

models.dev 数据在启动时从缓存或内置快照读取，启动不联网；添加服务商或刷新模型列表时才 GET 更新，10 秒超时，失败沿用本地数据并提示。`config.json` 的 `modelsDev: false` 关闭联网并只使用内置快照。缓存比快照新时优先使用缓存。匹配规则与字段映射见 [providers.md](providers.md) 第 2 节。

`pricing` 作为整体值替换（包括缓存读写价与分档，不逐字段合并）；手写配置 > 上游清单 > models.dev。服务商可声明 `modelsDevPricing: string`，只从指定 models.dev 服务商键取价，缺省时回退到该条目已有的 `modelsDevProvider`；两个键分别按层覆盖，最后取 `modelsDevPricing ?? modelsDevProvider`，取价不改变既有协议推断路径。前三者都没有时按模型厂商兜底（来源 `vendor`）：按 models.dev 匹配规则在扁平表找到规范 ID `<厂商>/<模型>`（扁平表没有时用同一规则在厂商服务商的模型里找），取该厂商服务商下同名模型的价格，厂商未列出时取 OpenRouter 下同一规范 ID 的价格；快照与缓存为此另收录扁平表厂商前缀中 api.json 存在的服务商，每个保留全部带价格的模型，只保留价格。缓存只在比快照新时使用，旧格式缓存没有这部分价格时厂商价缺失，下一次刷新 models.dev 后补上。形状与来源标记见 [provider-api.md](../protocols/provider-api.md#2-模型与能力)，估算决定见 [ADR-0053](../decisions/ADR-0053-usage-and-cost.md)。

**程序设置层 `settings.json`**（[ADR-0034](../decisions/ADR-0034-settings-layer.md)）：白名单为 `modelRoles`、`model`、`reasoningEffort`、`permissions.preset`、`permission.reviewer`、`goalCheck`、`compaction.threshold`、`compaction.pruneLimit`、`shell`、`shellPath`、`notifications`、`git`、`worktree`，与 `config.json` 共用 schema，按第 1 节的顺序参与通用合并。损坏文件忽略并警告；无效字段逐个忽略并警告，其余合法字段继续生效，不阻塞启动。白名单外字段（包括 `permissions`、`compaction` 中的未知成员）原样保留，但不参与合并；`theme` 等界面偏好仍由客户端解释。写入采用临时文件 + rename，成功后才更新内存，失败保留旧值，同进程并发写入串行执行，避免设置与偏好互相覆盖。

**Git 与工作树偏好**：
- `git` 段支持 `branchPrefix`（默认 `"nocturne/"`，仅用于自动分支命名，手输分支与既有记录原样保留；拒绝空串、空白或非法 Git 引用字符）、`forcePush`（默认 `false`，开启时推送偏好使用 `--force-with-lease`，绝不用裸 `--force`）、`mergeMethod`（`"merge" | "squash"`，默认 `"merge"`）、`draftPr`（默认 `true`）、`reviewView`（`"inline" | "separate"`，默认 `"inline"`）及 `instructions: { commit?, prTitle?, prBody? }`（均默认空串）。逐字段参与通用分层合并（手写优先、可信项目可覆盖、不可信项目忽略），经 `describeSettings` / `updateSettings` 以 `git.*` 键读写（`null` 清除设置层值）；生效值在每轮 `buildContext` 环境上下文与 `startReview` / 子代理隔离分支命名中消费，但不自动触发网络写入或绕过权限判定。
- `worktree` 段支持 `sessionRoot`（默认空串，留空沿用 `<仓库父目录>/<仓库名>-wt`）、`subagentRoot`（默认空串，留空沿用 `<sessionsDir>/worktrees`；两项非空时须为当前平台合法绝对路径或 `~` 路径，仅影响之后新建的工作树）、`fetchBeforeCreate`（默认 `false`，开启时创建前执行非交互 `git fetch --all --prune` 更新跟踪引用且保留父仓库工作区/快照，失败明确报错）、`autoDelete`（默认 `true`）、`keepCount`（默认 `15`，须为正整数）与 `askBeforeDelete`（默认 `true`）。逐字段参与通用分层合并，经 `worktree.*` 键读写。托管工作树登记在 `<sessionsDir>/worktrees/managed.json`，恢复快照保存在 `<sessionsDir>/worktrees/snapshots/<id>/`（含 bundle、分离的暂存区补丁 `staged.patch` 与工作区补丁 `working.patch`、未跟踪文件、状态指纹与 SHA-256 清单，并用临时索引机械核验补丁可应用与索引一致）；绝不复制被 `.gitignore` 忽略的文件或目录，遇到被忽略文件、脏/偏离/含未跟踪文件的子模块或未完成 Git 操作等无法安全捕获的状态时，自动与手动清理均跳过并保留工作树；真正删除前重新核对保护条件（含 `git worktree lock` 锁定保护，不做 `rm`+`prune` 破坏性回退）、归属与状态指纹，仅在当前检出分支确为创建登记自有分支且无其他检出时通过 `git update-ref -d <ref> <sha>` 原子删除分支，仅清理经身份核验的受管子代理元数据；置顶与使用中不计入保留数且禁止自动删除。

**通知偏好**（[ADR-0056](../decisions/ADR-0056-session-notifications.md)）：`notifications` 段六个字段（`enabled`、`events.attention`、`events.error`、`events.done`、`doneAfterSeconds`、`sound`，缺省 `true/true/true/true/60/true`）逐字段参与通用合并（手写优先、可信项目可覆盖、不可信项目忽略）。`settings.json` 侧逐字段校验，非法字段分别忽略并警告，其他合法字段继续生效；未知成员保留但不参与合并。`SettingItem` / `SettingsPatch` 为六个逐字段条目，`effective` 和 `saved` 为字符串（`"true"` / `"60"`），`null` 清除；Core 只做校验读写，提醒判定在各客户端。

**外观主题预设与自定义主题**（[ADR-0093](../decisions/ADR-0093-appearance-theme-presets.md)、[ADR-0094](../decisions/ADR-0094-custom-themes.md)）：全局 `settings.json` 专用字段 `appearance.themePreset`（非空字符串）与 `appearance.customThemes`（`CustomTheme[]` 数组），经 `describeSettings` / `updateSettings` 读写，`null` 删除保存值（`appearance` 段为空时一并移除，未知成员原样保留）。Core 对 `themePreset` 只校验非空字符串、保存和返回，不枚举预设、不依赖 UI；`customThemes` 每项严格为 `{ id, name, bg, text, accent }`（拒绝多余或缺失字段），其中 `id` 匹配 `/^custom-[a-z0-9]+$/` 且数组内唯一，`name` 经 `trim()` 后非空且最多 24 个 Unicode 码点（保存 trim 后值），`bg` / `text` / `accent` 严格为小写 `/^#[0-9a-f]{6}$/`，无条数上限。`SettingsPatch["appearance.customThemes"]` 整组原子校验，非法时抛 `TypeError` 说明原因；加载时 `appearance`、`appearance.themePreset` 或 `appearance.customThemes` 整组非法仅警告并忽略，不影响其他设置。两者均不参与用户或项目 `config.json` 合并；未设置时 `effective` 与 `saved` 均为 `undefined`（`source: "default"`），已保存时 `source: "settings"`（`customThemes` 的 `effective` 与 `saved` 为 JSON 数组字符串），缺省与未知字符串均由客户端回退为工作台。

**长期记忆开关**（[ADR-0098](../decisions/ADR-0098-memory.md)）：全局 `settings.json` 用户级专用字段 `memory: { global?: boolean; project?: boolean }`（缺省皆为 `true`），经 `describeSettings` / `updateSettings` 以 `memory.global`、`memory.project` 键读写（`effective` / `saved` 为 `"true"` / `"false"`；传 `null` 删除保存值并回退 `"true"`，与 `skills.disabled`、`appearance.*` 同类，不参与 `config.json` 与项目配置合并；项目配置中出现 `memory` 时忽略，非法类型单独警告并忽略）。`RuntimeConfig.memoryConfig()` 返回生效的 `{ global, project }`；开关变更仅影响之后新打开的会话，不影响已打开会话。

**Code Mode 开关**（[ADR-0137](../decisions/ADR-0137-code-mode.md)）：全局 `settings.json` 用户级专用字段 `experimental: { codeMode?: boolean }`（缺省 `false`），经 `describeSettings` / `updateSettings` 以 `experimental.codeMode` 键读写（`effective` / `saved` 为 `"true"` / `"false"`，未保存时 `effective` 为 `"false"`、`source: "default"`；传 `null` 删除保存值，`experimental` 段为空时一并移除）。与记忆开关同类：不参与 `config.json` 与项目配置合并，项目配置中出现 `experimental` 时忽略，`experimental` 或 `codeMode` 类型非法时单独警告并忽略。`RuntimeConfig.codeModeEnabled?()` 返回生效值（未实现视为 `false`）；与记忆开关不同，适用会话在**每个 Turn 开始时**读取，已打开的会话下一个 Turn 即按新值装配工具。

**压缩阈值与修剪上限**（[ADR-0037](../decisions/ADR-0037-compaction-retention.md)、[ADR-0066](../decisions/ADR-0066-prune-limit.md)）：`compaction.threshold` 支持 `"90%"`（须在 `(0,100%]`）、正整数 token（如 `200000`）或简写字符串（`"200k"`、`"1.5m"`，解析后须为正整数），默认 `"90%"`；绝对值超过当前可用输入预算时按预算处理。`compaction.pruneLimit` 为正整数 token 数（默认 `200000`），`0` 表示不设绝对上限（回到只按比例 `0.8·B`）；大于 `0.8·B` 时等于未设、不报错。两者在 `config.json`、`settings.json` 与可信项目配置按通用分层高层覆盖低层，不可信项目忽略，`settings.json` 内两个字段独立校验降级。保存值不随模型窗口改写；`threshold` 为 `100%` 或达到预算的绝对值时关闭预防性修剪与摘要。触发与保留区见 [context.md](context.md) §6。

**重复调用保护**（[ADR-0063](../decisions/ADR-0063-loop-guard.md)）：`turn.loopGuard` 取 `{ warnAt, stopAt }` 或 `false`，缺省 `{ warnAt: 3, stopAt: 6 }`。schema 要求 `warnAt ≥ 2` 且 `warnAt < stopAt`，否则该层校验失败（`config_invalid`）。按通用分层合并，但**整值覆盖**——给出一层就替换低层整份阈值，不逐字段合并；`false` 同样是整值，关闭保护。它不在 `settings.json` 白名单内，只出现在手写的 `config.json`（或可信项目配置）里。判定与说明见 [agent-loop.md](agent-loop.md) 第 3.9 节与 [context.md](context.md) 第 3 节。

Shell 也走通用合并，`session.setShell` 仍先探测可执行文件，再写 `shell`/`shellPath`；`auto` 清除保存值。保留 ADR-0022 的声明边界：手写层之间逐字段覆盖；手写配置覆盖程序 shell 设置、环境变量覆盖配置时，替换整份 shell 声明，不继承低层路径。自动选择与非法环境变量降级见 [tools.md](tools.md) 第 6 节。

运行时级 `listShells({ workspaceRoot? })` 与 `setShellSetting(kind, { workspaceRoot? })` 无需打开会话，共用会话版的探测、写入与变化计算；后者返回最新 SettingItem[]（含覆盖来源）。已打开会话通过 live getter 从下一次调用起使用新值，实际生效变化时逐会话写 session.config_changed.shell，环境前缀不改。

公开 Runtime 设置接口：

```ts
describeSettings(): SettingItem[]
describeModelRoles(): ModelRoleInfo[]
setModelRole(role: "task" | "vision" | "smol", ref: string | null): Promise<SettingItem[]>
updateSettings(patch: SettingsPatch, options?: { reviewerKey: string }): Promise<SettingItem[]>
listReviewerProviders(): Promise<ProviderOverview[]>
defaultReviewer(endpoint: JevEndpoint, baseURL?: string): Promise<JevReviewerConfig>
listReviewerModels(reviewer: JevReviewerConfig, signal?: AbortSignal): Promise<{ models: string[]; warning?: string }>
listReviewerSamples(): ReviewerSampleInfo[]
testReviewerSample(sampleId: string, signal?: AbortSignal): Promise<ReviewerSampleResult>
setDefaultModel(model: string, reasoningEffort: ReasoningEffort | null): Promise<SettingItem[]>
setProviderEnabled({ provider, enabled }): Promise<void>
setModelsEnabled({ provider, models, enabled }): Promise<void>
describeToggleImpact({ provider, models? }): ToggleImpact
```

`setProviderEnabled` / `setModelsEnabled` / `describeToggleImpact` 是服务商与模型启停（[ADR-0054](../decisions/ADR-0054-provider-model-toggle.md)）：前两者写 `settings.json` 的 `disabledProviders` / `disabledModels`（专用读写，用户级），写盘成功后重建 Provider 注册表并让已打开会话在下一空闲边界重解析；`describeToggleImpact` 只读，返回受影响的打开会话数、默认模型是否命中与受影响的模型角色，供客户端在停用前确认。默认模型指向停用模型时 `defaultModel()` 返回 `undefined`；角色按 ADR-0040 的「不可用按未配置」路径处理。

`SettingItem` 给出默认预设、安全审查模型、默认模型、默认档位、shell、压缩阈值（`compaction.threshold`）与修剪上限（`compaction.pruneLimit`）、三个模型角色、六个通知偏好（`notifications.enabled`、`notifications.events.attention/error/done`、`notifications.doneAfterSeconds`、`notifications.sound`，`effective` 为字符串）、外观主题预设（`appearance.themePreset`）和自定义主题列表（`appearance.customThemes`，`effective`/`saved` 为 JSON 数组字符串），以及长期记忆开关（`memory.global`、`memory.project`，`effective` 默认 `"true"`）与 Code Mode 开关（`experimental.codeMode`，`effective` 默认 `"false"`）的生效值、来源、保存值与覆盖标记；默认模型与默认档位只读。`SettingsPatch` 接受 `permissions.preset`、`permission.reviewer` 、`permission.reviewerRules`、`compaction.threshold`、`compaction.pruneLimit`、`mcp.toolSearch`、`modelRoles.*`、`notifications.*`、`subagents.profiles.*`、`subagents.pluginModels.*`、`appearance.themePreset`、`appearance.customThemes`、`memory.global`、`memory.project` 与 `experimental.codeMode`，`null` 清除；默认档位不能单独修改，只随默认模型经 `setDefaultModel` 成对保存（ADR-0034 修订），`setDefaultModel` 按该模型的可用档位校验，不支持时以 `invalid_command` 拒绝并列出可选值。`setDefaultModel` 在一次原子写入中保存模型和档位，`null` 清除档位；不再写 `providers.json`，其中旧 `model` 仍按向导层读取。完整类型见 ADR-0034 第 3 节。未注入 `RuntimeConfig` 时读取返回空数组，写入 Promise 拒绝。

这些默认值只影响之后新建的会话，已有会话和恢复的会话继续使用自己的配置快照；`/new` 使用最新生效默认值。`/model` 页「设为默认」是显式切换，会同时修改当前会话；`/settings` 不修改当前会话的模型、档位或权限。

压缩阈值是运行时设置：保存后当前及恢复会话在下一 Turn 按工作区读取最新生效值，子会话继承父工作区设置；`/context` 同样使用最新值，不把阈值写入会话配置快照。

**决策模型 `decisionModel`**（[ADR-0117](../decisions/ADR-0117-decision-model.md)）：独立设置项，位于 `settings.json` 白名单并与 `config.json` 共用 schema，按通用分层高层覆盖低层，**不可信项目整段忽略**。支持两个来源：
- `source: "gemini"`：接入点 `ai-studio`（`https://generativelanguage.googleapis.com/v1beta`，默认模型 `gemini-decision-1`，默认变量 `GEMINI_API_KEY`）或 `custom`；凭据为 `{ env }` 或 `{ stored: true }`。
- `source: "jev"`：接入点沿用 `JEV_ENDPOINTS`（`opencode-zen` / `typesafe` / `custom`）；凭据在 `opencode-zen` 保留 `{ provider }` 借用，其余仅 `{ env }` 与 `{ stored: true }`。
- `baseURL` 只在 `custom` 时保存（HTTP(S)、无内联凭据、无查询与片段）；对象拒绝未知字段与内联密钥。单独密钥经 `updateSettings(patch, { decisionModelKey })` 存系统凭据库 id `decision-model`（保存失败回滚）。`GEMINI_API_KEY` 与用户所选环境变量均从 shell 子进程环境剥离。`listDecisionModels(decisionModel)` 统一拉取 Gemini（`GET <baseURL>/models`，去掉 `models/` 前缀筛选含 `decision`）与 Jev 模型列表。

**安全审查器**（[ADR-0036](../decisions/ADR-0036-smart-permissions.md)、[ADR-0117](../decisions/ADR-0117-decision-model.md)）：`permission.reviewer`（单数 permission）是独立设置，按通用分层覆盖，项目不可信时不参与放宽。支持四种形状：`{ "backend": "off" }`、`{ "backend": "decision", "minConfidence"?: number }`（读取当前生效的 `decisionModel`）、`{ "backend": "model", "model": { "provider": "…", "model": "…" } }`，以及继续兼容的旧 `{ "backend": "jev", endpoint, model, credential, minConfidence }`。旧 Jev 配置在未保存时行为不变，且在 `decisionModel` 未设置时由旧字段派生生效决策模型；在决策模型弹窗或审查弹窗任一处保存时，Core 在一次原子写入中改写为新形状（`decisionModel` + `{ backend: "decision", minConfidence }`），并将旧 `{ stored: true }` 密钥在凭据库内从 `reviewer` 迁到 `decision-model`。首次向某个接收方（Google、TypeSafe、OpenCode 与 TypeSafe 或自定义地址）外发审查数据时显示一次说明，已接受接收方记在偏好 `decisionDisclosureAccepted`（旧 `jevDisclosureAccepted: "yes"` 视为已接受 OpenCode 与 TypeSafe）。模型后端的形状为：

```json
{
  "permission": {
    "reviewer": { "backend": "model", "model": { "provider": "my-provider", "model": "my-model" } }
  }
}
```

`{ "backend": "off" }` 显式关闭低层审查器，清除设置则跟随低层配置。第一轮的 model 引用形状保持兼容，无需迁移。Jev 配置形状为：

```json
{
  "permission": {
    "reviewer": {
      "backend": "jev",
      "endpoint": "opencode-zen",
      "model": "jev-1.13-free",
      "credential": { "provider": "opencode-go" },
      "minConfidence": 0.7
    }
  }
}
```

`SecurityReviewerConfig` 是 off / model / jev 的判别联合。Jev 的 `endpoint`、`model`、`credential` 必填；`minConfidence` 可省略，生效值默认 0.7，允许 0–1。接入点表 `JEV_ENDPOINTS` 是 config 层的纯数据：

| endpoint | baseURL | 默认模型 | 会话头 | 模型筛选 |
|---|---|---|---|---|
| opencode-zen | `https://opencode.ai/zen/v1` | jev-1.13-free | x-opencode-session（借用条目可覆盖） | id 包含 jev，不区分大小写 |
| typesafe | `https://api.typesafe.ai/v1` | jev-latest | 无 | 同上 |
| custom | 用户输入 | jev-latest | 借用条目的 sessionHeader | 同上 |

`baseURL` 只在 custom 时保存，必须是 HTTP(S) 地址，不能含内联凭据、查询或片段；内置接入点禁止写该字段。`credential` 严格三选一：`{ "provider": "id" }` 从凭据库借用该 id 的密钥（不改其服务商 baseURL）；`{ "env": "变量名" }` 读取所选环境变量；`{ "stored": true }` 从 ADR-0015 的系统凭据库取 id `reviewer`。settings.json 不保存密钥，Jev 对象拒绝未知字段与内联密钥。默认按 baseURL 主机匹配已有服务商，优先选有凭据来源的条目（例如 Zen 自动借用 opencode-go）；没有匹配时默认变量分别为 `OPENCODE_API_KEY` / `TYPESAFE_API_KEY`。审查环境变量与服务商密钥变量同样从 shell 子进程环境剥离。

`defaultReviewer` 返回接入点默认模型、阈值与自动匹配凭据；`listReviewerModels` 实时 GET 接入点 `/models`，最多等待 10 秒，按表筛选并去重，网络、HTTP、格式错误或无匹配模型时返回默认模型与提示，界面保留手动输入。审查模型不进入 Provider 模型目录或 `/model` 的对话模型清单。

`SettingItem` 保留可显示的保存值（model 为 `provider/model`，关闭为 `off`，Jev 为后端/接入点/模型），并通过可选 `reviewer: { saved, effective }` 提供结构化配置给客户端；`SettingsPatch["permission.reviewer"]` 接受上述对象或 `null`。单独输入密钥经 `updateSettings(patch, { reviewerKey })` 写凭据库，再原子保存配置；配置写入失败时恢复原密钥或撤销新条目，凭据写入失败则不保存设置。同一 Runtime 的此类更新串行执行，避免失败回滚覆盖另一笔成功保存的密钥。

`/settings` 的交互见 [tui.md](../apps/tui.md) 第 11 节。首次开启 Jev 的披露确认在设置页成功保存时记为界面偏好 `jevDisclosureAccepted: "yes"`，取消不写入。审查器独立于主模型，已有 smart 会话的下一次审查使用最新设置；该项是前段“仅影响新会话”的例外。未配置时，原本要送审的调用直接询问用户并提示一次；模型不可用或请求失败按 unsure，见 [permissions.md](permissions.md) 5.3。

**审查追加规则 `permission.reviewerRules`**（ADR-0057）：`{ ask?: string; allow?: string }`，与 `permission.reviewer` 并列放在 settings.json 白名单的 `permission` 段（config.json 层同样接受，逐层逐字段合并，后层覆盖前层），两段都是自然语言，单段最多 1000 字。`ask`（界面「需要确认」）和 `allow`（界面「自动放行」）原样拼进审查提示词，标题为「用户追加：以下情况交人」「用户追加：以下情况放行」；它们只影响审查器答题，**不改变**白名单、直接交人和纯函数判定（因此追加规则无法放行「直接交人」的命令）。`SettingsPatch["permission.reviewerRules"]` 接受 `{ ask?, allow? }` 或 `null`：整段替换，空串视为删除该段，两段都空或 `null` 删除整个字段；超长或类型不符的补丁整体拒绝，不落盘。读取时 `permission.reviewer` 与 `permission.reviewerRules` 各自校验，追加规则写坏只丢它自己并给出警告，不连累已配置的审查器。`SettingItem` 的键 `permission.reviewerRules` 给出一行摘要（如「需要确认 9 字 · 自动放行 15 字」），并通过可选 `reviewerRules: { saved, effective }` 提供结构化值。

**样例检查**（ADR-0057 §8）：`listReviewerSamples()` 返回内置样例（约 20 条，`permission/reviewer-samples.ts`，含越界样例与应当放行的样例）的 `{ id, title, expect }`，`testReviewerSample(id)` 用**当前已保存**的审查器配置和追加规则跑一条，返回 `{ id, title, expected, actual, match, durationMs, reason }`（`expected` / `actual` 为 `allow` 或 `ask`，`ask` 即交人；`block` 与 `unsure` 都记为 `ask`）。审查器关闭或未配置报 `invalid_command`，审查模型不可用报 `invalid_model`；审查失败或超过 30 秒按「交人」记录并带原因，不抛错，调用方中止则抛出中止原因。核心函数 `runReviewerSamples(reviewer, samples, signal)` 逐条返回同样的结果，命中率由 `summarizeSampleResults` 计算。

**绕过审查的显式规则**：用户 / 项目 / CLI 的显式规则命中时不进入 smart 的分流，因此 `shell allow *` 这类规则等于关掉 shell 审查（白名单、直接交人、送审都不再生效）；Runtime 没有为此提供检测接口，设置页不据此硬猜，只在这里说明。

**目标核对 `goalCheck`**（[ADR-0119](../decisions/ADR-0119-goal-check.md)）：`{ backend: "off" | "decision" | "smol" }`（严格对象，不单独配置模型、接入点或凭据），位于 `settings.json` 白名单与 `config.json` 通用合并链中，高层覆盖低层，缺省按 `off` 处理，不可信项目忽略整段。`SettingItem.key` 为 `"goalCheck"`，`effective` 为生效后端原文（`"off"` / `"decision"` / `"smol"`），`saved` 为设置层保存的后端原文或 `undefined`；`SettingsPatch["goalCheck"]` 接受 `{ backend }` 或 `null`（删除设置层值）。首次外发披露偏好记为顶层字符串偏好 `goalCheckDisclosureAccepted`（经 `getPreference`/`setPreference` 读写）。

**通用界面偏好**（[ADR-0029](../decisions/ADR-0029-tui-themes.md) 第 3 节）：`RuntimeConfig` 与公开的 `Runtime` 都提供 `getPreference(key: string): string | undefined`、`setPreference(key: string, value: string | undefined): Promise<void>`。它们读写 `settings.json` 顶层的普通字符串字段；`undefined` 删除字段。写入拒绝无效字段名、`shell`/`shellPath` 等有专用接口的保留字段和非字符串值；原子写盘成功后才更新内存，失败时旧值不变，未知字段原样保留。`Runtime` 委托注入的 `RuntimeConfig`；`createRuntime` 未传 `config` 时，读取返回 `undefined`，写入返回被拒绝的 Promise，错误为「未注入 RuntimeConfig，无法保存偏好」。Core 不解释偏好值的 UI 含义；TUI 在首次渲染前读取 `theme`，由 TUI 判断 `dark`/`light`，非法值回退 `dark`；`/theme` 保存失败时保持原主题并留在选择页提示错误。

### 子代理档位设置

`subagents.profiles` 加入 settings.json 白名单。用户层和可信项目层按名称整条覆盖，不可信项目忽略整段。值为 `{ description: string, model?: "provider/model", effort?: ReasoningEffort, tools?: "general" | "explore", timeoutMs?: number, enabled: boolean }`。加载时非法字段分别忽略并警告；保存补丁非法时整体拒绝。名称只能含小写字母、数字、`-`，最长 32，default 保留；保存时与外部 agent 不区分大小写重名则报错。

`SettingItem.key` 为 `subagents.profiles.<name>`，effective/saved 是档位 JSON 字符串，其余来源与覆盖标记沿用模型角色。`SettingsPatch` 同键，值为档位对象，null 删除设置层条目（高层手写值仍可生效）。不新增 RPC 方法，经 describeSettings/updateSettings 读写。default 模型仍是 modelRoles.task。运行、可用性、工具上限与权限规则见 [subagent.md 第 19 节](subagent.md#19-子代理档位)。

`subagents.pluginModels`（[ADR-0105](../decisions/ADR-0105-plugin-subagents.md)）同在 settings.json 白名单，保存插件子代理的模型覆盖，形状为 `Record<"<插件 name>:<子代理 name>", "provider/model">`。键名必须满足 `<合法插件名>:<合法档位名>`，值为非空 `"provider/model"` 字符串；加载时非法键或非字符串值分别忽略并警告，保存补丁非法时整体拒绝。用户层和可信项目层按 id 覆盖，不可信项目忽略整段（规则同 `subagents.profiles`）。`SettingItem.key` 与 `SettingsPatch` 键均为 `subagents.pluginModels.<插件>:<子代理>`，值为模型引用字符串，`null` 清除设置层条目（回到跟随 `default`）；停用或卸载插件不删除该设置。

### 外部 agent 配置

受管配方可声明 `session` 段。当前 Antigravity、opencode、Oh My Pi 与 Pi 支持会话。启用对应受管配方后才开放会话入口，手写同名配置继续作为自定义条目。字段和行为见 [ADR-0138](../decisions/ADR-0138-external-agent-sessions.md#9-配方数据)。

受管配方的 `passEnv` 声明要从 Nocturne 进程传给外部 agent 的变量名，例如 Pi 的 `GEMINI_API_KEY` 与 Claude Code 的 `ANTHROPIC_BASE_URL`。启动时才读取，显式 `env` 可覆盖同名项。启用配方时，运行时读取的值不写入受管配置。

外部 agent 可以在用户手写的 `<NOCTURNE_HOME>/config.json` 的 `externalAgents` 数组中声明，也可以通过管理界面写入 `<NOCTURNE_HOME>/external-agents.json`：

```ts
interface ExternalAgentConfig {
  name: string; // 非空，仅小写字母、数字和 -
  command: string;
  args: string[];
  env?: Record<string, string>;
  mode?: string; // ACP session/set_mode 的不透明 id
  configOptions?: Record<string, string>; // ACP configId → value，不透明字符串
  description?: string;
  enabled: boolean;
  /** 受管适配器标记（ADR-0130）：一次性启用流程写入；手写同名条目不带此字段视为自定义 */
  managedAdapter?: { recipe: string; adapterVersion: string };
}
```

程序维护文件的形状为 `{ version: 1, agents: ExternalAgentConfig[] }`。写入先创建临时文件，再原子替换，与 `providers.json`、`mcp.json`、`settings.json` 共用配置写入队列；写盘失败不更新内存。程序文件损坏、版本不符时整份忽略并警告，单个条目无效时只忽略该条。

合并结果内名称不区分大小写唯一；同层重复时警告并保留首条，用户手写条目整条覆盖同名程序条目，不浅合并字段。项目配置中的该段无条件忽略并警告，已信任项目也不例外。配置只是命令声明，Core 与 connector 不按 agent 名称写行为分支。仅已启用条目进入 `task` 的可选列表。

条目校验沿 MCP 的逐条降级方式：非法名称或字段发警告并忽略该条目；用户段本身不是数组时配置加载失败。`env` 只接受字符串（字面值或 `${NAME}`，在进程启动时展开），不支持 `{ stored: true }` 或 Nocturne 凭据库引用。外部 agent 使用自己的登录。`mode` 与 `configOptions` 都由 ACP 服务端解释；`session/new` 后逐项设置配置项，拒绝时返回 `external_agent_config_rejected` 并指明 configId。

Core 公开导出 `EXTERNAL_AGENT_PRESETS` 数据表，默认全部禁用：omp 为 `omp acp`；Codex 为 `npx @agentclientprotocol/codex-acp`（Windows 由进程平台层处理 `npx.cmd`）。此表供设置界面填入草稿，不自动启动、探测或登录，也不强制逐项询问模式。Nocturne 只能拦截外部 agent 主动请求的权限。

受管配方（`EXTERNAL_AGENT_RECIPES`）在 `externalAgents` 之上提供一键启用路径：Claude Code、Codex、opencode、Pi、Oh My Pi、Antigravity 六个配方分两类型（原生 ACP 子命令 / 随包固定版本的 npm 适配器），行为差异全部以配方数据表达。手写条目与配方同名时抑制默认行并阻止准备流程覆盖（`external_agent_name_conflict`），只有同配方受管条目允许重装升级。配方细节、适配器闭包、CLI 发现与冲突规则见 [ADR-0130](../decisions/ADR-0130-external-agents-settings.md) 与 [ADR-0132](../decisions/ADR-0132-external-agents-batch1.md)。

`RuntimeConfig` 与 `Runtime` 提供 `describeExternalAgents({ workspaceRoot? })`、`saveExternalAgent({ mode: "create" | "replace", name, config })`、`deleteExternalAgent({ name })`、`setExternalAgentEnabled({ name, enabled })`。查询返回 `{ agents, warnings }`，条目包括命令、参数、env、mode、configOptions、description、enabled 及 `origin: "app" | "user"`、`editable`、`path`。仅程序维护且未被手写条目覆盖的条目可编辑，名称创建后不可改；创建时各来源间重名拒绝，字段错误携带 `field`。程序从不改写 `config.json`。

`Runtime.probeExternalAgent({ name } | { config })` 可测试已保存条目或草稿。只在用户点测试时解析 PATH、`initialize`、在 `<NOCTURNE_HOME>` 临时目录 `session/new`、返回 agentInfo、authMethods 与可选 configOptions，然后关闭进程；从不发送 prompt，探测结果不持久化。

CLI 注入无状态的 `createAcpConnector(platform)`。Core 从当前合并配置维护已启用列表，每次调用把配置传给 connector；管理写入或重载配置后，已打开会话在 Turn 边界重建 `task`，在途调用保留原快照。生命周期、账号费用、检查点边界与 transcript 见 [subagent.md 第 17 节](subagent.md#17-外部-agentacp)。

### 插件启用与信任状态（`plugins.json`）

#### 市场与插件配置

下载、复制和校验在配置写队列之外执行。提交时才替换副本、登记安装记录和市场索引；不同市场可以并行准备，同一市场的刷新、安装、更新、移除和插件配置变更串行。尚未读到市场名的添加操作按来源串行，登记时重读索引并拒绝重名。GitHub 归档按字节解析局部 pax `path`，与普通 tar 名称共用越界检查，不创建符号链接或硬链接。

市场不预置。`plugins/marketplaces.json` 保存每个市场的名称、来源、刷新时间、提交和已安装远程来源的最新版本信息；`plugins/marketplaces/<市场名>/` 是校验后的副本。添加或刷新先在临时目录解析清单，再替换副本和索引。手动刷新或打开超过 24 小时未刷新的市场时才获取新目录，不自动更新插件。清单取舍与字段合并见 [ADR-0145 §1–2](../decisions/ADR-0145-plugin-marketplace.md)。

本地相对路径解析真实路径后不能越界；远程来源支持 GitHub、Git URL 及仓库子目录。`url` 必须是完整地址；`file://` 仅接受用户直接添加的本地来源，不允许远端清单读取本机仓库。Git 浅获取指定提交或引用、禁用可执行传输与递归子模块；无 Git 时仅 GitHub 能下载归档。新装经本地插件校验后复制到 `plugins/installed/<市场名>/<name>/<version>/`，跳过 `.git` 和符号链接，无版本用提交前 12 位。刷新先比较插件清单版本，再比较条目版本，都没有时比提交；更新原子替换插件目录，不改 `plugins/data/`。卸载市场会卸载其全部插件。

`plugins.json` 条目的 `installation` 保存安装时的提交、目录提交与可选版本；`values` 保存普通选项，`sensitiveKeys` 只保存待清理的键名。敏感值仅写入系统凭据后端 `plugin/<插件标识>/<KEY>`；卸载同时删除。配置保存于安装目录之外，不参与插件信任指纹。未填必填项或不能安全读取敏感选项时不得启用。

已发现的 Codex / Claude Code 插件默认不启用，启用与整目录指纹信任记录保存在 `<NOCTURNE_HOME>/plugins.json`，形状为：

```json
{
  "version": 1,
  "plugins": {
    "<host>:<name>@<marketplace>": {
      "enabled": true,
      "hash": "sha256:<hex>"
    }
  }
}
```

- 与 `mcp.json`、`external-agents.json` 共用配置写入队列（`enqueueConfigWrite`），先写同目录临时文件再原子 `rename`。非内置插件停用时保留安装与选项记录；没有这两类数据才删除条目。内置插件（`nocturne:<name>@builtin`）默认开启且不做指纹确认，停用时写 `{ "enabled": false }`，再开启时删除条目。
- 本地目录安装的插件复制到 `<NOCTURNE_HOME>/plugins/installed/local/<name>/<version>/`（`version` 缺省或不合法时为 `local`）。同名重装时整体替换 `local/<name>/` 并保留 `plugins.json` 记录（内容变化后按指纹进入 `changed`）；卸载时删除 `local/<name>/`、`plugins.json` 记录以及 `<NOCTURNE_HOME>/plugins/cache/mcp-tools/` 下该插件的缓存文件，不动 `plugins/data/`（`PLUGIN_DATA`），删除目录失败时回滚以保证磁盘与 `plugins.json` 一致。
- 文件损坏或 `version !== 1` 时整份忽略并告警；单个条目无效时仅忽略该条目并告警，不阻塞会话启动。Codex 系统市场（`openai-bundled`、`openai-primary-runtime`）及受支持 Hook、技能、受支持 MCP 服务器三者均为空的插件在发现阶段跳过，其已有记录保持原样不删改。详见 [ADR-0096](../decisions/ADR-0096-hook-context-and-plugins.md)、[ADR-0100](../decisions/ADR-0100-native-plugins.md)。

## 3. 项目配置的信任模型

[助理](assistant.md#固定目录)以 `userOnly` 打开工作区，保留固定目录的 Grant，不读该目录或列表项目中的配置、Hook、MCP、技能或子代理定义。用户层照常生效。

`session_start` 只拦截存在项目配置且尚未信任的目标。被拦截的真实路径暂存于当前 Runtime，参与 `listGrantWorkspaces` 枚举，无需先有会话或授权。用户信任后从待处理集合移除，重试立即使用新的信任状态。

`modelRoles` 属于 `settings.json` 白名单，与用户配置、可信项目配置逐角色合并。三个值均为 `provider/model`；不可信项目忽略整段，避免改变数据接收方。`describeModelRoles()` 返回每个角色的 `configured`、生效 `model`、`source` 与 `available`，`SettingItem` 含 `modelRoles.task`、`modelRoles.vision`、`modelRoles.smol`。未知服务商、清单外模型、不可用模型或不支持图片的 vision 发 `runtime.warning(model_role_unavailable)` 并按未配置处理。`setModelRole` 原子保存单个角色，`null` 清除设置层值；设置页也可通过 `updateSettings` 一次保存多个 `modelRoles.*` 补丁。task/smol 未配置时跟随会话模型，vision 未配置时停用（[ADR-0040](../decisions/ADR-0040-model-roles.md)）。角色在使用时读取当前工作区设置。

`RuntimeSession.visionInfo()` 返回 `imageInput`、`available` 与可用时的 `model`（provider/model），供客户端决定图片入口提示。task 继承父会话思考档位并按子模型就近降档；vision 与 smol 请求不携带档位。模型角色设置页只修改草稿，统一保存后落盘，界面与过滤规则见 [tui.md §11](../apps/tui.md#11-鼠标折叠与-settings-设置页)。

项目配置来自被操作的仓库——它可能是恶意的。因此：

- **未信任时**，项目配置里只有 `permissions.rules` 中**收紧方向**（`ask` / `deny`）的规则参与求值：与可信结果取更严格者，`allow` 被忽略。其余字段（`model`、`providers`、`preset`、`reasoningEffort`、`turn`、`shell`、`shellPath`）全部忽略；`mcp` 与 `hooks` 两段同样**整段忽略**——它们定义的是要启动的进程，"运行但收紧"没有意义（进程一旦启动就是任意代码），收紧方向在可执行配置上不存在。这保证一份仓库配置永远无法放宽用户的安全边界、无法把会话引到别的 Provider 或模型，也无法让它在用户不知情时执行任何命令。
- **信任后**，项目配置进入第 1 节的正常分层（规则排序位于用户配置之后、环境变量之前）；用户级专属字段仍不生效，尤其 `externalAgents` 无条件忽略并警告。
- 信任的标记存放在**机器维护的** `<NOCTURNE_HOME>/trust.json`：`{ version, workspaces: string[] }`，列出工作区真实路径（`realpath` 后比较，大小写规则同平台）。文件由 `nctrn trust` / `nctrn untrust` 原子写（临时文件 + rename）；用户也可以手工编辑。它是唯一能授予信任的来源——项目配置里没有这个字段，仓库不能自我授权。
- 会话打开（create / resume）时若发现项目配置存在但未信任，发出临时事件 `runtime.warning(code="project_config_untrusted")` 告知客户端；CLI 显示如何信任（`nctrn trust`，见 [apps/cli.md](../apps/cli.md)）。
- **不需要信任的项目内容**：项目指令（`AGENTS.md` 等）、项目技能（[skills.md](skills.md)）与项目子代理定义（`.nocturne/agents/*.md`、`.claude/agents/*.md`，[ADR-0108](../decisions/ADR-0108-project-subagents.md)）均只提供提示词文本或工具收窄，不能放宽权限、切换模型或启动进程，因此不要求先信任工作区即可加载。

## 4. Grant 的持久化

同一进程内同一 NOCTURNE_HOME 下同一工作区的项目授权共享一份存储，重新加载配置不重建：缓存是进程级的，按规范化的 grants 目录 + 工作区真实路径作键，不论经 `reload()` 还是重新调用 `loadConfig()`（CLI/TUI 的 `/login`、`/provider` 等）都拿到同一对象。加载被拒绝时从缓存移除、下次重试；损坏文件按空集合加载并告警，照常缓存。

项目 Grant 是运行期积累的授权记录（不是配置，不写入 `config.json`），按工作区存放在 `<NOCTURNE_HOME>/grants/<workspaceKey>.json`（`{ version: 1, workspaceRoot, grants }`）。条目可选字段 `match?: "pattern"` 用于项目级 `shell` 命令模式授权（[ADR-0106](../decisions/ADR-0106-command-rule-from-confirm.md)），不提升文件版本号；加载时校验 `match` 只能缺省或为 `"pattern"` 且 `"pattern"` 仅配 `kind: "shell"`，非法条目跳过并告警。增删与去重均按三元键 `(kind, target, match)` 比对（`GrantStore.remove(kind, target, match?)`）。其余形状、匹配、原子增删、坏条目跳过与损坏备份规则见 [permissions.md](permissions.md) 第 5.4 节。

授权管理（[ADR-0068](../decisions/ADR-0068-grants-management.md)）的工作区汇总合并授权文件的 `workspaceRoot`、`trust.json` 和已打开会话目录，按真实路径去重，返回 `{ workspace, grantCount, trusted, hasProjectConfig }[]`。损坏、版本不符、文件名与工作区键不符的授权文件跳过，并向已打开会话发 `runtime.warning(grants_invalid)`（同时记诊断）。信任状态来自 `trust.json`；查询不会启动项目进程。

`Runtime.describeProject({ workspace })` 只读校验项目配置，返回 `{ mcpServers: [{ name, command }], hooks: [{ event, count }], relaxedRuleCount }`，命令包含参数，放宽规则统计 `action: allow`；不启动 MCP、不执行 Hook。`setWorkspaceTrusted({ workspace, trusted })` 复用原子信任写入，新开或恢复会话时应用项目配置。授权与信任变化通过易失的 `grants.changed` 通知刷新客户端，方法与远程边界见 [rpc.md](../protocols/rpc.md)。

## 5. 环境变量层

环境变量在分层中是一个普通层（位于项目配置之上、命令行之下）：

| 变量 | 映射到 |
|---|---|
| `NOCTURNE_MODEL` | `model` |
| `NOCTURNE_API_TYPE` + `NOCTURNE_BASE_URL` + `NOCTURNE_API_KEY` / `--api-key-env` 指定的变量 | 合成一个 Provider 条目：`id` 取 api-type 值，`apiKeyEnv` 记录变量名（凭据值本身不进配置对象，由适配器经 `platform.env` 读取） |
| `NOCTURNE_HOME` | 数据目录位置（由 platform 消费，见 [repository-layout.md](../development/repository-layout.md) 第 5 节） |
| `NOCTURNE_SHELL` | shell 选择的最高层（ADR-0022）：种类名 `auto \| pwsh \| powershell \| bash \| cmd \| sh`，或可执行文件路径/文件名（按文件名识别种类，忽略大小写与 `.exe`）；无法识别时启动警告并回退自动选择（tools.md 第 6 节） |

- `NOCTURNE_API_TYPE` 缺省 `openai-compatible`；仅当该层至少能提供 `type` 之外的必填字段（openai-compatible 需要 `baseURL`）或显式设置了 `NOCTURNE_API_TYPE` 时才合成 Provider 条目。
- 命令行参数层同理合成一个条目（id 同 api-type），按 id 合并规则覆盖同 id 的环境变量条目。
- 合成条目的模型清单：环境变量/参数只给出"当前要用的模型"，其余行为与 Phase 2 一致（`allowUndeclaredModels`）。

### 网络代理

`nctrn` 在入口启动时、创建 Runtime 和任何网络请求之前调用公开的 `configureEnvProxy()`；逐行 CLI、TUI 与 `nctrn setup` 共用这个入口。函数位于 Core 的 platform 层，只在入口显式调用时设置进程全局代理，导入 Core 或调用 `createRuntime` 不会修改全局代理。

读取 `HTTP_PROXY`、`HTTPS_PROXY` 及小写 `http_proxy`、`https_proxy`，并将 `NO_PROXY` / `no_proxy` 交给 Node 处理；同名大小写变量都设置时小写优先。`NO_PROXY` 是逗号分隔的绕过列表，可匹配主机、域名、端口等，`*` 绕过所有地址；具体语法遵循 [Node 内置代理文档](https://nodejs.org/docs/latest-v24.x/api/http.html#built-in-proxy-support)。这些变量是进程级网络设置，不参与 `NOCTURNE_*` 配置分层，也不控制 MCP 子进程自身的网络实现。

自动初始化使用 Node 的 `http.setGlobalProxyFromEnv`，该 API [自 Node 24.14.0 提供](https://nodejs.org/docs/latest-v24.x/api/http.html#httpsetglobalproxyfromenvproxyenv)。仓库要求 Node >=24.14（`engines`），但运行时不强制；在更早的 Node 上有代理地址而缺少该 API 时，启动警告提示升级到 24.14.0 或设置 `NODE_USE_ENV_PROXY=1`，不阻断启动。无代理地址时不做任何设置；已设 `NODE_USE_ENV_PROXY=1` 时沿用 Node 在进程启动时完成的初始化，不重复调用。代理配置触发 `ERR_PROXY_INVALID_CONFIG` 时，启动警告仅报告变量名，不输出地址或用户名、密码；本次自动初始化未完成。启动后修改变量不会自动重配全局代理。

Node 的 fetch dispatcher 对不支持的代理协议也可能抛 `UND_ERR_INVALID_ARG`，按同样的无地址警告处理。

Core 冒烟配置在加载根目录 `.env` 后调用同一函数，冒烟专用 setup 也在 Vitest 测试 worker 入口调用它（worker 继承环境变量，但不继承配置进程的全局 dispatcher）。因此代理地址可以来自启动环境或冒烟环境文件；默认离线测试不会启用全局代理。

## 6. 与 Runtime 的接线

```text
CLI:   loadConfig(platform, { cliArgs })          → RuntimeConfig
         ├── base: ResolvedConfig                  用户+环境+命令行（与项目无关的部分）
         └── forWorkspace(workspaceRoot)           每个会话一次：
               → { resolved: ResolvedConfig        base + 项目层
                  , projectConfig: { present, trusted }
                  , grants: GrantStore             项目 Grant（含 add/持久化）
                  , warnings: string[] }
         setWorkspaceTrusted(root, trusted)        nctrn trust/untrust：原子写 trust.json
```

- `createRuntime` 接受可选的 `config: RuntimeConfig`；缺省时行为与 Phase 2 相同（无配置文件、固定 `default` 预设），测试不受影响。
- 项目层按**会话记录的 `workspaceRoot`** 加载，而不是进程 cwd：恢复会话时信任判定与规则都以会话绑定的目录为准。项目指令（AGENTS.md 等）同样按会话的 `workspaceRoot`/`cwd` 加载并按 `(workspaceRoot, cwd)` 缓存（ADR-0051：一个 Runtime 服务多个工作区）；运行时级的设置/模型/审查器查询与写入接受可选 `workspaceRoot` 指定按哪个工作区合并（缺省为启动目录），方法本身只读已加载的工作区层——`forWorkspace` 的加载由调用方（会话打开或 RPC 服务端派发前）负责。
- `ResolvedConfig` 的各段经原有 `RuntimeOptions` 字段注入：`providers`→`providerConfigs`、`models`→`modelOverrides`、`turn`→`turn`、权限层（preset + 各层规则 + Grant 集合 + 命令行提升）→ 新的 `permissions` 选项。`policy` 直注入仍保留，供测试与特殊客户端使用。`reasoningEffort` 落在 `ResolvedConfig` 上，新建会话时作为 `session.created.reasoningEffort` 的默认值（ADR-0018 第 4 节）。
- Phase 5 增补：`mcp.servers` → `ResolvedConfig.mcpServers`（按会话 workspaceRoot 解析，带 `origin` 标注，供 `RuntimeOptions.mcp` 的 connector 消费，见 [mcp.md](mcp.md) 第 8 节）；`hooks` → `ResolvedConfig.hooks`（供 `wrapSession` 构造 `HookRunner`，见 [hooks.md](hooks.md) 第 6 节）。两段都只在 `forWorkspace` 展开——项目层是否参与取决于信任状态（第 3 节）。
- ADR-0082 增补：`RuntimeConfig.appPermissions` 管理用户级 `~/.nocturne/config.json` 中 `kind: "app"` 的软件权限规则（原子写回并保留未知字段，`*` 排在具体软件规则之前保证精确规则后匹配生效）。确认卡选择「始终允许」或设置页修改软件权限时直接写入该存储，新会话立即读取最新规则。

## 7. 暂不设计

- Nocturne 服务商的内联凭据值（`config.json` 与 `providers.json` 不存服务商密钥；API key 只在环境变量或系统凭据后端，账号记录的明文例外只在 `credentials.json`，见 [provider-setup.md](provider-setup.md) 第 3 节）；外部 agent 的字符串 `env` 不接入该凭据库，见第 2 节；
- JSONC / TOML / 其他格式（ADR-0007 记录了取舍）；
- 通用的配置编辑命令（服务商的交互配置见 [provider-setup.md](provider-setup.md)）；
- 每会话不同的用户配置 profile。
