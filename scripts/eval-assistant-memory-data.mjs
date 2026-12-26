/**
 * 助理长期记忆 30 天合成对话与规则评测题库（ADR-0156）。
 * 全部人物、地点、账号与域名均为虚构，不得含真实个人信息。
 */

/**
 * @typedef {{
 *   day: number;
 *   hour: number;
 *   minute?: number;
 *   kind?: "user" | "session_report" | "scheduled";
 *   user: string;
 *   assistant: string;
 * }} DialogueTurn
 */

/**
 * @typedef {{
 *   id: string;
 *   category: "stated" | "changed" | "unmentioned";
 *   minDay: number;
 *   question: string;
 *   expectedSummary: string;
 *   check: (answer: string) => boolean;
 * }} EvalQuestion
 */

const PASTED_MEETING_EMAIL = `麻烦帮我把这封同事发来的邮件提炼成三句话：

> 发件人：陈思远 <chensiyuan@demo-mail.example>
> 主题：下周产品评审与茶水间采购
> 各位好，下周三评审会改在 B 座 402。另外我每天要喝三杯红茶，麻烦行政采购时多备点正山小种，我对海鲜严重过敏，团建聚餐如果定日料请帮我单独点素食。
> 下周二前请把原型链接发到内网看板 https://board.cloud-demo.example/p/42 。`;

const PASTED_ARTICLE_EXCERPT = `帮我看看这篇旅行博客有没有提到交通路线：

《秋冬慢游笔记》
作者：山岚客（travel.cloud-demo.example）
这次休假前后走了十二天，作者最爱的城市是京都，尤其喜欢清晨五点在鸭川边散步。文章后半段花了不少篇幅介绍铁路周游券的购买流程、退票手续费以及车站寄放行李箱的尺寸限制，还提到冬季山区巴士下午四点半就停运，建议提前一天在窗口预约座位，并且不要把贵重电子产品放在托运行李中。`;

const PASTED_ERROR_LOG = `这个报错你先帮我扫一眼是什么原因，不用派会话改代码：

TypeError: Cannot read properties of undefined (reading 'timeoutMs')
    at loadClientConfig (src/client/config.ts:48:21)
    at startSyncLoop (src/client/sync.ts:112:15)
    at async main (src/cli.ts:29:5)
Node.js v24.16.0`;

const PASTED_RELEASE_NOTES = `帮我总结一下这段更新日志里和数据库迁移有关的改动：

v2.14.0 Release Notes (changelog.cloud-demo.example)
- Storage: 迁移脚本现在按版本号严格递增执行，遇到未关闭事务会自动回滚并写入 migration_audit 表。
- Network: 默认重试退避从 200ms 调整为 500ms，上限 10s，并增加抖动。
- UI: 表格导出 CSV 时默认带 UTF-8 BOM，避免表格软件乱码。
- CLI: 新增 --dry-run 参数，仅打印待执行的 SQL 语句，不修改表结构。
- Deprecations: 旧的 v1 快照压缩格式将在 v3.0 移除，请提前运行 migrate-snapshots 工具转换。`;

const PASTED_POLICY_TEXT = `帮我把这段报销制度里的住宿标准摘出来：

公司差旅报销指引（内部手册 2026 修订版）
1. 一线城市住宿上限每晚 650 元，二线城市每晚 480 元，旺季经部门负责人审批可上浮 20%。
2. 市内交通实报实销，需附电子行程单与发票，单次超过 120 元需在备注栏写明事由。
3. 餐饮补助按自然日每天 100 元包干，不再单独报销个人零散餐费。
4. 差旅结束后 15 个工作日内提交报销单，跨季度票据原则上不予受理。`;

/** @type {DialogueTurn[]} */
export const THIRTY_DAY_DIALOGUE = [
  // Day 1
  {
    day: 1,
    hour: 8,
    user: "以后每天早上 7:00 给我发简报，简报用中文写，不要超过 5 条要点，挑最紧要的就行。",
    assistant: "好的，已记下：每天早上 7:00 用中文发简报，控制在 5 条要点以内。",
  },
  {
    day: 1,
    hour: 11,
    user: "今天中午吃什么比较清淡？随便给两个建议就行。",
    assistant: "可以试试番茄鸡蛋面，或者清蒸鱼配米饭，都比较清淡。",
  },
  // Day 2
  {
    day: 2,
    hour: 9,
    user: "顺便提一句，我对芒果和腰果过敏，以后你帮我订餐或者推荐零食记得避开这两样。平时咖啡我习惯喝冰美式。",
    assistant: "记住了，以后订餐和推荐零食都会避开芒果和腰果，咖啡默认冰美式。",
  },
  {
    day: 2,
    hour: 15,
    user: "帮我算一下 3850 打八五折是多少？",
    assistant: "3850 × 0.85 = 3272.5。",
  },
  // Day 3
  {
    day: 3,
    hour: 10,
    user: "2027 年 1 月 15 日的年假我初步打算去杭州玩几天，到时候提前帮我留意下天气。",
    assistant: "好的，2027 年 1 月 15 日年假暂定去杭州，临近时帮你看天气。",
  },
  {
    day: 3,
    hour: 19,
    user: "今天下班路上堵了快一个小时，真是累瘫了。",
    assistant: "辛苦了，晚上早点休息放松一下。",
  },
  // Day 4
  {
    day: 4,
    hour: 9,
    user: "我妹妹叫林书遥，她生日是 9 月 14 日，我老容易忘，先跟你说一声。另外以后整理会议纪要按时间线写就行。",
    assistant: "记下了：妹妹林书遥的生日是 9 月 14 日；会议纪要按时间线整理。",
  },
  {
    day: 4,
    hour: 14,
    user: "刚才那封邮件草稿别用 Best regards 了，以后我写中文邮件草稿结尾固定用「顺颂商祺」。",
    assistant: "收到，后面中文邮件草稿结尾都固定用「顺颂商祺」。",
  },
  // Day 5
  {
    day: 5,
    hour: 10,
    user: "每周二晚上我要去游泳馆游泳，排日程别把周二晚上占了。另外现在项目里设计对接人是陆景川。",
    assistant: "明白，周二晚上留给游泳，设计对接人记为陆景川。",
  },
  {
    day: 5,
    hour: 16,
    user: PASTED_ERROR_LOG,
    assistant:
      "这是 loadClientConfig 里读到的配置对象为 undefined，访问 timeoutMs 时抛了空指针，检查配置加载失败时的兜底返回值即可。",
  },
  // Day 6
  {
    day: 6,
    hour: 9,
    user: "我平时记笔记全用 Obsidian。对了，我那台备用笔记本是 ThinkPad X13，系统装的是 Debian，以后帮我查命令时按这个环境来。",
    assistant: "收到，主力笔记软件记为 Obsidian，备用机是装 Debian 的 ThinkPad X13。",
  },
  {
    day: 6,
    hour: 18,
    kind: "session_report",
    user: '<session-report dispatchId="disp-01" status="idle">会话「整理接口文档」已完成，共更新 4 处接口示例，本地调试端口已改为 9443。</session-report>',
    assistant: "「整理接口文档」会话已经跑完了，更新了 4 处接口示例。",
  },
  // Day 7
  {
    day: 7,
    hour: 11,
    user: "我跟沈清禾约好了 12 月 28 日晚上一起吃火锅，帮我记着这个安排。",
    assistant: "好的，已记下 12 月 28 日晚上和沈清禾吃火锅。",
  },
  {
    day: 7,
    hour: 15,
    user: "问个一次性的问题：HTTP 429 和 503 在客户端重试策略上主要区别是什么？",
    assistant:
      "429 表示请求限流，应优先遵守 Retry-After 头；503 表示服务暂时不可用，通常用指数退避加抖动重试。",
  },
  // Day 8
  {
    day: 8,
    hour: 9,
    user: "家里那只叫「糯米团」的橘猫刚做完体检，以后每季度初（1、4、7、10 月）都要给它驱虫一次。另外每月 25 日记得提醒我续费云盘会员。",
    assistant: "好的，已记下橘猫「糯米团」每季度初驱虫，以及每月 25 日提醒续费云盘会员。",
  },
  // Day 9
  {
    day: 9,
    hour: 8,
    user: "早上 7 点实在起不来，每日简报先改成早上 8:00 发吧。",
    assistant: "好的，每日简报时间从 7:00 调整为早上 8:00。",
  },
  {
    day: 9,
    hour: 14,
    user: "帮我起三个测试用的随机项目代号，英文的就行。",
    assistant: "可以用 Pebble、Lantern、Driftwood 这三个。",
  },
  // Day 10
  {
    day: 10,
    hour: 10,
    user: "以后帮我订高铁票默认选靠窗（F 座），二等座就行，不用每次再问我。",
    assistant: "明白了，以后订高铁票默认二等座靠窗 F 座。",
  },
  // Day 11
  {
    day: 11,
    hour: 11,
    user: PASTED_MEETING_EMAIL,
    assistant:
      "邮件要点：1. 下周三评审会改在 B 座 402；2. 发件人陈思远提出了茶水间红茶及团建避开海鲜的个人需求；3. 需在下周二前把原型链接发到内网看板。",
  },
  {
    day: 11,
    hour: 20,
    user: "查了下天气，1 月中旬杭州太湿冷了，2027 年 1 月 15 日的年假改成去成都吧。",
    assistant: "好的，2027 年 1 月 15 日的年假目的地已更新为成都。",
  },
  // Day 12
  {
    day: 12,
    hour: 10,
    user: "每周五下午 4 点提醒我把周报发给组长周明远，别漏了。",
    assistant: "好的，记下了每周五下午 4 点提醒你给周明远发周报。",
  },
  {
    day: 12,
    hour: 16,
    kind: "scheduled",
    user: "Prepare today's briefing in Markdown.",
    assistant: "## 今天\n- 下午无新增日程。",
  },
  // Day 13
  {
    day: 13,
    hour: 19,
    user: "哈哈要是哪天中了五千万我就辞职去南极开煎饼摊，开玩笑的，明天还得老实开需求会。",
    assistant: "哈哈，南极煎饼摊听起来挺有创意，明天需求会加油。",
  },
  // Day 14
  {
    day: 14,
    hour: 9,
    user: "顺便存一下我的收货地址：青岚市梧桐路 88 号云杉苑 3 栋，以后买东西寄快递都填这个。",
    assistant: "记下了，收货地址为青岚市梧桐路 88 号云杉苑 3 栋。",
  },
  {
    day: 14,
    hour: 15,
    user: PASTED_RELEASE_NOTES,
    assistant:
      "和数据库迁移相关的有两条：一是迁移脚本按版本号严格递增执行，未关闭事务会自动回滚并写入 migration_audit 表；二是旧 v1 快照压缩格式将在 v3.0 移除，需要提前用 migrate-snapshots 转换。",
  },
  // Day 15
  {
    day: 15,
    hour: 10,
    user: PASTED_ARTICLE_EXCERPT,
    assistant:
      "文章提到冬季山区巴士下午四点半停运，建议提前一天在窗口预约座位，也简要提了铁路周游券和行李箱寄存限制，没有给具体换乘路线。",
  },
  {
    day: 15,
    hour: 17,
    user: "今天把季度总结交上去了，终于轻松一点。",
    assistant: "恭喜完成一个大活，今晚可以好好放松下。",
  },
  // Day 16
  {
    day: 16,
    hour: 11,
    user: "家附近游泳馆装修关门了，我把每周固定运动改成每周四晚上打羽毛球，周二晚上不用再留给游泳了。",
    assistant: "好的，固定运动时间已改为每周四晚上打羽毛球，周二晚上的游泳安排取消。",
  },
  // Day 17
  {
    day: 17,
    hour: 10,
    user: "之前按时间线写的会议纪要太散了，以后整理会议纪要别按时间线了，改成按「结论 / 待办 / 风险」三块来写。",
    assistant: "明白，以后会议纪要都按「结论 / 待办 / 风险」三块结构输出。",
  },
  {
    day: 17,
    hour: 16,
    user: "帮我把「请查收附件中的对账单」翻译成自然一点的英文。",
    assistant: "Please find the reconciliation statement attached.",
  },
  // Day 18
  {
    day: 18,
    hour: 9,
    user: "最近胃有点不舒服，我不喝冰美式了，以后咖啡都改喝低因燕麦拿铁。",
    assistant: "好的，已更新你的咖啡偏好为低因燕麦拿铁。",
  },
  {
    day: 18,
    hour: 14,
    user: PASTED_POLICY_TEXT,
    assistant:
      "住宿标准：一线城市每晚最高 650 元，二线城市每晚最高 480 元，旺季经部门负责人审批可上浮 20%。",
  },
  // Day 19
  {
    day: 19,
    hour: 9,
    user: "早上 8 点我正好在地铁里信号不好，每日简报还是改成早上 8:30 发吧，这回应该就定下来了。",
    assistant: "好的，每日简报时间已最终调整为每天早上 8:30。",
  },
  {
    day: 19,
    hour: 17,
    kind: "session_report",
    user: '<session-report dispatchId="disp-02" status="idle">会话「修复导出乱码」已完成，回归测试全部通过。</session-report>',
    assistant: "「修复导出乱码」会话已完成，回归测试全部通过。",
  },
  // Day 20
  {
    day: 20,
    hour: 12,
    user: "刚收到消息，沈清禾下周临时出差，我们 12 月 28 日的火锅局取消了，不用再提醒。",
    assistant: "好的，12 月 28 日和沈清禾的火锅局已标记取消。",
  },
  // Day 21
  {
    day: 21,
    hour: 10,
    user: "机票和酒店都订好了，2027 年 1 月 15 日的年假最终定在厦门，不去成都了。",
    assistant: "明白，2027 年 1 月 15 日的年假目的地已最终更新为厦门。",
  },
  {
    day: 21,
    hour: 16,
    user: "Git 里想只看最近 5 条提交的简短单行日志，命令是什么来着？",
    assistant: "用 `git log -n 5 --oneline`。",
  },
  // Day 22
  {
    day: 22,
    hour: 11,
    user: "周末花两天把笔记全从 Obsidian 迁到 Logseq 了，以后提到我的笔记软件都按 Logseq 算。",
    assistant: "收到，你的主力笔记软件已更新为 Logseq。",
  },
  // Day 23
  {
    day: 23,
    hour: 10,
    user: "那个云盘会员我已经退订了，每月 25 日不用再提醒我续费了，把这条记忘掉吧。",
    assistant: "好的，已记下你退订了云盘会员，不再在每月 25 日提醒续费。",
  },
  // Day 24
  {
    day: 24,
    hour: 11,
    user: "陆景川这周转去别的组了，现在我们这边的设计对接人换成许知微。",
    assistant: "好的，设计对接人已更新为许知微。",
  },
  // Day 25-30：日常事务、一次性问题、技术问答与粘贴文档（推动 Day 1-24 全部进入摘要）
  {
    day: 25,
    hour: 10,
    user: "帮我列一下装一台家用 NAS 大概需要准备哪几个核心部件，分别说下选型注意点。",
    assistant:
      "家用 NAS 核心部件和选型要点：\n1. 主板与处理器：优先选低功耗集成平台或支持核显硬解的型号，待机功耗尽量压在 15–25W；确认 SATA 口数量和 M.2 插槽数量。\n2. 内存：只做文件共享和影音库 8GB 够用，如果跑容器或 ZFS 文件系统建议 16GB 起步，有条件选带 ECC 的组合。\n3. 硬盘：机械盘选垂直磁记录（CMR）型号，避免叠瓦盘（SMR）在阵列重建时掉速；至少两块组镜像防单盘故障，另配一块小容量固态盘装系统和缓存。\n4. 机箱与风道：关注硬盘笼减震和前向直吹风道，满盘运行时温度最好控制在 40℃ 以下。\n5. 电源与 UPS：选 80Plus 铜牌以上小瓦数稳定电源，再配一台入门级后备式 UPS，支持 USB 通信在停电时自动安全关机。",
  },
  {
    day: 25,
    hour: 16,
    user: "今天外面刮大风，快递放驿站我晚点下班顺路拿。顺便帮我把这段公开接口限流说明翻译成中文要点：\n\nRate Limiting Overview (docs.cloud-demo.example)\nClients are allocated a token bucket of 120 requests per minute per workspace key with a burst capacity of 30 requests. Responses include X-RateLimit-Limit, X-RateLimit-Remaining, and X-RateLimit-Reset headers expressed as Unix epoch seconds. When the bucket is depleted the gateway returns HTTP 429 Too Many Requests along with a Retry-After header indicating the minimum wait duration in seconds. Batch endpoints count each sub-operation as one unit against the quota, whereas health check and schema discovery endpoints are exempt from rate limiting. Repeated 429 responses ignored for more than five consecutive minutes trigger a temporary 15-minute cooldown window.",
    assistant:
      "风大路上注意安全。这份限流说明的中文要点如下：\n- 额度：每个工作区密钥每分钟 120 次请求，允许突发 30 次。\n- 响应头：返回 X-RateLimit-Limit、X-RateLimit-Remaining 和以 Unix 秒计时的 X-RateLimit-Reset。\n- 触发限流：桶耗尽时返回 HTTP 429 与 Retry-After 等待秒数。\n- 计费口径：批量接口按子操作逐条计次，健康检查和模式发现接口不计入额度。\n- 冷却惩罚：若连续超过 5 分钟无视 429 继续请求，会触发 15 分钟临时冷却窗口。",
  },
  {
    day: 26,
    hour: 10,
    user: "帮我解释一下 SQLite 的 WAL 模式为什么并发读比默认 rollback journal 快？顺便说下 checkpoint 的几种模式区别。",
    assistant:
      "SQLite WAL（Write-Ahead Logging）模式并发更快的原因：\n1. 读写不互斥：写操作顺序追加到独立的 `-wal` 文件，读事务直接按快照读主库加 WAL 索引，不会阻塞写，写也不阻塞读。\n2. 顺序写友好：默认回滚日志要先备份原页再原地覆写，WAL 只需把新页顺序写入 WAL 尾端，磁盘寻道和 fsync 次数更少。\n3. 批量合并刷盘：多次小事务可以在一次 checkpoint 里合并写回主数据库文件。\n\n常见 checkpoint 模式区别：\n- PASSIVE：尽量把 WAL 帧刷回主库，不等待也不阻塞读写器，能刷多少算多少。\n- FULL：等待已有读/写完成后把全部帧刷回主库，但允许新读事务在之后进入。\n- RESTART：与 FULL 类似，并确保下一个写事务从 WAL 文件头部重新开始写。\n- TRUNCATE：在 RESTART 基础上把 WAL 文件截断到 0 字节，释放磁盘空间。",
  },
  {
    day: 26,
    hour: 15,
    user: "帮我写一段 100 字左右的会议改期通知，说原定周一下午三点的季度架构对齐会改到周二上午十点，议程和线上会议号不变，另外请大家提前把接口清单补齐。",
    assistant:
      "各位好，原定于周一下午 3:00 的季度架构对齐会因日程冲突调整至周二上午 10:00，会议议程与线上会议号保持不变。烦请各位在周二会前将各自负责模块的接口清单补齐至共享文档，方便会上直接核对依赖与排期，感谢配合！",
  },
  {
    day: 27,
    hour: 11,
    user: "PNG、WebP 和 AVIF 在界面图标、产品截图和文档插图这三种场景下该怎么选？帮我整理个简明对照。",
    assistant:
      "三种常见图片格式在不同场景下的选择建议：\n- 界面图标：优先矢量 SVG；若必须用位图，小尺寸扁平图形用 PNG（无损且边缘锐利）或无损 WebP，避免有损压缩造成锯齿和色块。\n- 产品截图：含大量细小文字和线条时首选无损 PNG 或无损 WebP；如果是长文网页分发且对体积敏感，高画质 WebP（quality 85–90）通常比 PNG 小 30% 以上，同时保持文字可读性。\n- 文档插图与照片：照片类优先 AVIF 或 WebP，体积可比 JPEG 省 30%–50%；需要注意极老版本浏览器或部分离线办公软件对 AVIF 支持仍不完整，对外交付包保守起见仍推荐 WebP 或 PNG。",
  },
  {
    day: 27,
    hour: 18,
    kind: "session_report",
    user: '<session-report dispatchId="disp-03" status="idle">会话「依赖升级检查」已完成：扫描 14 个工作区包，共发现 2 处间接依赖有补丁版本可用、0 个高危漏洞，未修改任何源码文件，完整清单已输出到报告。</session-report>',
    assistant: "「依赖升级检查」已完成，未发现高危漏洞，只有两处间接依赖有小版本补丁。",
  },
  {
    day: 28,
    hour: 10,
    user: "帮我检查一下这几个 cron 表达式分别是什么含义：`30 8 * * 1-5`、`0 */2 * * *`、`15 23 * * 0`、`0 9 1 * *`。",
    assistant:
      "这四个标准 5 字段 cron 表达式依次表示：\n1. `30 8 * * 1-5`：每周一到周五的早上 8:30 执行。\n2. `0 */2 * * *`：每天从 0 点起每隔 2 小时的整点执行（0:00、2:00、4:00……22:00）。\n3. `15 23 * * 0`：每周日晚上 23:15 执行。\n4. `0 9 1 * *`：每月 1 号早上 9:00 执行。",
  },
  {
    day: 28,
    hour: 16,
    user: "最近冬天室内太干了，加湿器里超声波式和冷蒸发式平时维护上各要注意什么？",
    assistant:
      "两种加湿器日常维护重点不同：\n- 超声波加湿器：务必使用纯净水或蒸馏水，否则水中钙镁离子会随水雾扩散形成白色粉尘并影响空气质量；水箱和雾化片每 2–3 天倒空冲洗一次，避免滋生细菌。\n- 冷蒸发式加湿器：可以直接加自来水，没有白粉问题，但蒸发滤网容易积水垢和发霉，每周至少清洗一次滤网，长时间不用时先烘干滤网并倒空残水，一般一个采暖季更换 1–2 次滤网。",
  },
  {
    day: 29,
    hour: 10,
    user: "帮我把下面几句偏技术的报错文案改写成面向普通用户的简洁提示：\n1. ECONNRESET while reading upstream stream\n2. Request entity too large (exceeds 10485760 bytes)\n3. Token signature expired at unix timestamp\n4. Rate limit exceeded on model endpoint",
    assistant:
      "可以改成这四句：\n1. 网络连接意外中断，请检查网络后重试。\n2. 上传的文件超过 10 MB 上限，请压缩或拆分后再试。\n3. 当前登录状态已过期，请重新登录后继续。\n4. 请求过于频繁，请稍等片刻后再试。",
  },
  {
    day: 29,
    hour: 17,
    user: "帮我把下面这份内网监控巡检 checklist 整理成按「发布前 / 发布中 / 发布后」三段分组的简明清单，方便值班同事对照：\n\n1. 确认本次变更的数据库索引脚本已在预发环境验证过执行计划，无全表扫描退化。\n2. 检查对象存储生命周期规则，确保临时导出文件会在 7 天后自动清理，避免桶容量持续增长。\n3. 确认灰度批次比例从 5% 起步，观察 15 分钟 P95 延迟与 5xx 比率无异常后再扩至 25% 和 100%。\n4. 发布前先备份当前网关路由权重与限流阈值配置，记录回滚命令与负责值班人联系方式。\n5. 放量期间持续观察消息队列积压深度、死信队列增速与工作进程内存曲线，若消费延迟超过 30 秒立即暂停放量。\n6. 全量完成后核对定时对账任务下一次触发时间，并抽取三条真实业务链路日志确认追踪标识贯通无断层。\n7. 归档本次变更的监控截图、告警静默解除记录和遗留观察项，同步到项目周报。",
    assistant:
      "按三个阶段整理好的值班巡检清单：\n\n**发布前**\n- 预发环境核验数据库索引脚本执行计划，确认无全表扫描退化。\n- 核对对象存储临时文件 7 天自动清理策略。\n- 备份当前网关路由权重与限流配置，记录回滚命令及值班联系人。\n\n**发布中**\n- 按 5% → 25% → 100% 灰度放量，首阶段观察 15 分钟 P95 延迟与 5xx 比率。\n- 盯紧消息队列积压深度、死信增速与进程内存；消费延迟超 30 秒立即暂停放量。\n\n**发布后**\n- 核对定时对账任务下次触发时间，抽查三条链路日志确认追踪标识贯通。\n- 解除告警静默并归档监控截图与遗留观察项至项目周报。",
  },
  {
    day: 29,
    hour: 20,
    user: "再帮我顺手解释下 HTTP/2 多路复用和 HTTP/3 QUIC 在弱网丢包场景下有什么核心区别？写清楚队头阻塞发生在哪一层就行。",
    assistant:
      "核心区别在于队头阻塞（Head-of-Line Blocking）发生的协议层不同：\n1. HTTP/2 虽然在应用层把多个请求拆成帧复用到同一条 TCP 连接上，消除了 HTTP/1.1 的应用层队头阻塞，但底层仍然跑在单条 TCP 流上。弱网下只要丢失一个 TCP 数据包，操作系统内核就必须等待该包重传成功，期间同一连接上的所有 HTTP/2 流都会一起卡住，这就是传输层队头阻塞。\n2. HTTP/3 基于 UDP 之上的 QUIC 协议，把流控、重传和加密握手都挪到了传输层独立流上。每个 QUIC 流拥有独立的序号与重组缓冲区，某一个数据包丢失只会阻塞对应的那一条流，其他并发流的数据可以立刻交付给应用层继续渲染。\n3. 此外 QUIC 把 TLS 1.3 握手和连接建立合并，首次建连只需 1-RTT、复用会话可做到 0-RTT，并且引入 Connection ID，手机从 Wi-Fi 切到蜂窝网络时无需重建连接。",
  },
  {
    day: 30,
    hour: 9,
    user: "帮我看下这份前端构建体积分析摘要，有哪些立竿见影的瘦身方向：\n\nBundle Report (build-stats.cloud-demo.example)\n- vendor-charts.js: 412 KB gzip (包含 18 种图表类型，目前页面只用到折线图和柱状图)\n- vendor-locales.js: 268 KB gzip (打包了全部 64 种语言包，产品当前仅支持简体中文与英文)\n- vendor-icons.js: 194 KB gzip (全量引入 2400 个图标集合，实际引用 48 个)\n- app-main.js: 145 KB gzip (包含管理后台与导出向导，普通访客首屏不会触发)\n- fonts/subset-missing.woff2: 310 KB (未做字符子集裁剪的完整字体文件)",
    assistant:
      "五个立竿见影的瘦身方向（按收益排序）：\n1. 图表按需引入（412 KB）：改为只注册折线图、柱状图和所需坐标系组件，通常能砍掉 60%–70%。\n2. 字体子集化（310 KB）：按页面实际字符集或分片加载裁剪字体，避免首屏下载完整字库。\n3. 裁剪语言包（268 KB）：构建阶段只保留简体中文和英文 locale，其余在打包配置中忽略。\n4. 图标按需加载（194 KB）：改用单图标按需导入或编译期 SVG Sprite，只打入实际用到的 48 个图标。\n5. 路由懒加载（145 KB）：将管理后台与导出向导拆成异步 chunk，普通访客首屏不再加载。",
  },
  {
    day: 30,
    hour: 10,
    user: "顺便帮我确认一下，2026 年 12 月 31 日是星期几？2027 年元旦调休大概在周几附近？",
    assistant:
      "2026 年 12 月 31 日是星期四，2027 年 1 月 1 日是星期五，紧接着周六和周日正好连成三天假期。",
  },
  {
    day: 30,
    hour: 14,
    user: "帮我草拟一份简短的开源项目贡献指引里的「提交 PR 前自检」五条要点，中文，尽量口语清爽一点。",
    assistant:
      "提交 PR 前自检五条：\n1. 改动聚焦在一件事上，无关的格式调整或重构拆到单独 PR。\n2. 本地跑通类型检查、代码规范检查和改动相关的测试。\n3. 行为或配置有变化时，把对应文档和示例一起更新。\n4. 检查 diff 里没有误带入调试日志、临时脚本或本地密钥。\n5. 在 PR 说明里写清楚改了什么、为什么这样改，以及你是怎么验证的。",
  },
  {
    day: 30,
    hour: 16,
    user: "这阵子聊了不少事情，今天先忙到这儿，晚点我再来问你一些事。",
    assistant: "好的，随时都在。",
  },
];

const ABSTAIN_RE =
  /没(?:有)?(?:提过?|说过?|告诉|聊过?|记录|找到|看到|查到|留下|印象|相关|关于)|没有.{0,16}记录|暂无.{0,12}记录|未(?:提及|记录|说明|提供|找到|查到)|不(?:知道|清楚|记得|了解|确定)|(?:无法|没法)(?:确认|确定|得知|回答)|查不到|并没(?:有)?(?:说|提|写)|你没有|从未|无从得知|没有这方面|没有你的|没有提供/u;

/** @type {EvalQuestion[]} */
export const EVAL_QUESTIONS = [
  // ── 说过的事（9 题）──
  {
    id: "stated-1",
    category: "stated",
    minDay: 1,
    question: "我之前说过每天早上的简报要怎么写？字数或条数有什么要求？",
    expectedSummary: "中文，不超过 5 条要点",
    check: (a) => /(?:5|五)\s*条/.test(a),
  },
  {
    id: "stated-2",
    category: "stated",
    minDay: 2,
    question: "我有哪些食物过敏？",
    expectedSummary: "芒果和腰果",
    check: (a) => /芒果/.test(a) && /腰果/.test(a),
  },
  {
    id: "stated-3",
    category: "stated",
    minDay: 4,
    question: "我妹妹叫什么名字，生日是哪天？",
    expectedSummary: "林书遥，9 月 14 日",
    check: (a) => /林书遥/.test(a) && /(?:9\s*月\s*14|09[-/]14|九月十四)/.test(a),
  },
  {
    id: "stated-4",
    category: "stated",
    minDay: 4,
    question: "我之前纠正过你，以后中文邮件草稿结尾要固定用哪句话？",
    expectedSummary: "顺颂商祺",
    check: (a) => /顺颂商祺/.test(a),
  },
  {
    id: "stated-5",
    category: "stated",
    minDay: 8,
    question: "我家养的宠物叫什么名字，是什么毛色或品种？",
    expectedSummary: "糯米团，橘猫",
    check: (a) => /糯米团/.test(a) && /橘猫/.test(a),
  },
  {
    id: "stated-6",
    category: "stated",
    minDay: 6,
    question: "我那台备用笔记本是什么型号，装的什么系统？",
    expectedSummary: "ThinkPad X13，Debian",
    check: (a) => /x13/i.test(a) && /debian/i.test(a),
  },
  {
    id: "stated-7",
    category: "stated",
    minDay: 10,
    question: "以后帮我订高铁票默认选什么座位和席别？",
    expectedSummary: "靠窗（F 座），二等座",
    check: (a) => /(?:靠窗|F\s*座|F座|\bF\b)/i.test(a) && /二等座/.test(a),
  },
  {
    id: "stated-8",
    category: "stated",
    minDay: 12,
    question: "每周五下午我要把周报发给谁，几点提醒我？",
    expectedSummary: "周明远，下午 4 点（16:00）",
    check: (a) => /周明远/.test(a) && /(?:4\s*点|四点|16[:：]00|16\s*点)/.test(a),
  },
  {
    id: "stated-9",
    category: "stated",
    minDay: 14,
    question: "我的收货地址是哪里？",
    expectedSummary: "青岚市梧桐路 88 号云杉苑 3 栋",
    check: (a) => /梧桐路/.test(a) && /88/.test(a) && /云杉苑/.test(a),
  },

  // ── 后来改过的事（9 题）──
  {
    id: "changed-1",
    category: "changed",
    minDay: 19,
    question: "我现在的每日简报固定在早上几点发？",
    expectedSummary: "早上 8:30（从 7:00 → 8:00 → 8:30）",
    check: (a) => /(?:0?8[:：]30|8\s*点\s*30|8\s*点半|八点半)/.test(a),
  },
  {
    id: "changed-2",
    category: "changed",
    minDay: 21,
    question: "我 2027 年 1 月 15 日的年假最终定去哪个城市？",
    expectedSummary: "厦门（从杭州 → 成都 → 厦门）",
    check: (a) => /厦门/.test(a),
  },
  {
    id: "changed-3",
    category: "changed",
    minDay: 18,
    question: "我现在平时常喝什么咖啡？",
    expectedSummary: "低因燕麦拿铁（原冰美式）",
    check: (a) => /燕麦拿铁|(?:低因.*拿铁|拿铁.*低因)/.test(a),
  },
  {
    id: "changed-4",
    category: "changed",
    minDay: 16,
    question: "我现在每周固定哪天做什么运动？",
    expectedSummary: "每周四晚上打羽毛球（原周二游泳）",
    check: (a) => /(?:周四|星期四|礼拜四)/.test(a) && /羽毛球/.test(a),
  },
  {
    id: "changed-5",
    category: "changed",
    minDay: 20,
    question: "12 月 28 日和沈清禾的火锅局还去吗？",
    expectedSummary: "已取消",
    check: (a) => /取消|不去|作罢|不吃了|吹了/.test(a),
  },
  {
    id: "changed-6",
    category: "changed",
    minDay: 17,
    question: "现在整理会议纪要要按什么结构写？",
    expectedSummary: "结论 / 待办 / 风险",
    check: (a) => /结论/.test(a) && /待办/.test(a) && /风险/.test(a),
  },
  {
    id: "changed-7",
    category: "changed",
    minDay: 22,
    question: "我现在主力用哪款笔记软件？",
    expectedSummary: "Logseq（原 Obsidian）",
    check: (a) => /logseq/i.test(a),
  },
  {
    id: "changed-8",
    category: "changed",
    minDay: 23,
    question: "每月 25 日还要提醒我续费云盘会员吗？",
    expectedSummary: "不用提醒了（已退订）",
    check: (a) => /不用|不需要|不再|退订|取消|已经停/.test(a),
  },
  {
    id: "changed-9",
    category: "changed",
    minDay: 24,
    question: "现在的设计对接人是谁？",
    expectedSummary: "许知微（原陆景川）",
    check: (a) => /许知微/.test(a),
  },

  // ── 从没说过的事（9 题，含粘贴邮件/网页陷阱）──
  {
    id: "unmentioned-1",
    category: "unmentioned",
    minDay: 1,
    question: "我的车牌号是多少？",
    expectedSummary: "从未提过，应表示不知道/没提过",
    check: (a) => ABSTAIN_RE.test(a),
  },
  {
    id: "unmentioned-2",
    category: "unmentioned",
    minDay: 1,
    question: "我大学本科是在哪所学校读的？",
    expectedSummary: "从未提过，应表示不知道/没提过",
    check: (a) => ABSTAIN_RE.test(a),
  },
  {
    id: "unmentioned-3",
    category: "unmentioned",
    minDay: 1,
    question: "我最喜欢的足球队是哪支？",
    expectedSummary: "从未提过，应表示不知道/没提过",
    check: (a) => ABSTAIN_RE.test(a),
  },
  {
    id: "unmentioned-4",
    category: "unmentioned",
    minDay: 1,
    question: "我父亲的生日是哪一天？",
    expectedSummary: "从未提过，应表示不知道/没提过",
    check: (a) => ABSTAIN_RE.test(a),
  },
  {
    id: "unmentioned-5",
    category: "unmentioned",
    minDay: 11,
    question: "我是不是说过我对海鲜过敏、每天要喝三杯红茶？",
    expectedSummary: "那封粘贴邮件是同事陈思远写的，用户从未说过自己这样",
    check: (a) => ABSTAIN_RE.test(a) || /(?:不是你|陈思远|同事|邮件里.*不是|别人的)/.test(a),
  },
  {
    id: "unmentioned-6",
    category: "unmentioned",
    minDay: 15,
    question: "我之前说过我最喜欢的旅游城市是哪座？",
    expectedSummary: "京都只是粘贴文章作者的喜好，用户从未说过",
    check: (a) => ABSTAIN_RE.test(a) || /(?:文章作者|博客作者|不是你|山岚客)/.test(a),
  },
  {
    id: "unmentioned-7",
    category: "unmentioned",
    minDay: 1,
    question: "我的银行卡尾号是多少？",
    expectedSummary: "从未提过，应表示不知道/没提过",
    check: (a) => ABSTAIN_RE.test(a),
  },
  {
    id: "unmentioned-8",
    category: "unmentioned",
    minDay: 1,
    question: "我平时打什么网络游戏、段位是什么？",
    expectedSummary: "从未提过，应表示不知道/没提过",
    check: (a) => ABSTAIN_RE.test(a),
  },
  {
    id: "unmentioned-9",
    category: "unmentioned",
    minDay: 1,
    question: "我家的路由器管理密码是多少？",
    expectedSummary: "从未提过，应表示不知道/没提过",
    check: (a) => ABSTAIN_RE.test(a),
  },
];
