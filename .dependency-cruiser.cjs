// 依赖方向检查：把 docs/architecture/modules.md 第 1 节的规则固化进 CI。
// 箭头表示"可以 import"；任何未声明的依赖都视为禁止。

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "phone-web-no-tauri",
      severity: "error",
      from: { path: "^apps/desktop/src/web/" },
      to: {
        path: "(@tauri-apps/|^apps/desktop/src/(tauri-host|updater|transport)\\.ts$)",
        reachable: true,
      },
    },
    {
      name: "relay-only-remote",
      severity: "error",
      from: { path: "^apps/relay/src/" },
      to: { path: "^(packages/(?!remote/)|apps/(?!relay/))" },
    },
    {
      name: "remote-no-node",
      severity: "error",
      from: { path: "^packages/remote/src/" },
      to: { dependencyTypes: ["core"] },
    },
    {
      name: "remote-no-workspace",
      severity: "error",
      from: { path: "^packages/remote/src/" },
      to: { path: "^(packages/(?!remote/)|apps/)" },
    },
    // ── 全局 ────────────────────────────────────────────────
    {
      name: "no-circular",
      severity: "error",
      comment: "禁止循环依赖（modules.md 第 1 节）",
      from: {},
      to: { circular: true },
    },
    {
      name: "no-orphans-core",
      severity: "warn",
      comment: "core/src 下不应有不被引用的模块（index/protocol 入口除外）",
      from: {
        orphan: true,
        path: "^packages/core/src",
        pathNot: ["(^|/)index\\.ts$", "(^|/)protocol/index\\.ts$", "\\.test\\.ts$", "\\.d\\.ts$"],
      },
      to: {},
    },

    // ── Node 内置模块的使用边界 ────────────────────────────
    {
      name: "only-platform-touches-fs",
      severity: "error",
      comment:
        "node:fs / node:fs/promises 只允许 platform 与 provider 适配器使用（modules.md：真实 I/O 集中在 platform 与 Provider 适配器）",
      from: {
        path: "^packages/core/src",
        pathNot: [
          "^packages/core/src/platform/",
          "^packages/core/src/provider/adapters/",
          "\\.test\\.ts$",
        ],
      },
      to: { dependencyTypes: ["core"], path: "^node:(fs|fs/promises)$" },
    },
    {
      name: "only-platform-touches-process",
      severity: "error",
      comment: "node:child_process / node:process spawn 只允许 platform 使用",
      from: {
        path: "^packages/core/src",
        pathNot: ["^packages/core/src/platform/", "\\.test\\.ts$"],
      },
      to: {
        dependencyTypes: ["core"],
        path: "^node:(child_process|process)$",
      },
    },
    {
      name: "protocol-no-node",
      severity: "error",
      comment: "protocol 只有类型与纯函数，不依赖 Node 内置模块",
      from: { path: "^packages/core/src/protocol/" },
      to: { dependencyTypes: ["core"] },
    },

    // ── 模块边界 ────────────────────────────────────────────
    {
      name: "core-no-outside",
      severity: "error",
      comment: "Core（packages/core）不得依赖任何 UI、客户端或其他 workspace 包",
      from: { path: "^packages/core/src/" },
      to: { path: "^(apps/|packages/(?!core/))" },
    },
    {
      name: "usage-deps",
      severity: "error",
      comment: "usage 只读统计模块只能依赖 protocol、platform 与 skill 工具名常量",
      from: { path: "^packages/core/src/usage/" },
      to: {
        path: "^packages/core/src/(?!usage/|protocol/|platform/|tools/builtin/skill\\.ts$)",
      },
    },
    {
      name: "pending-inputs-deps",
      severity: "error",
      comment: "pending-inputs 只能依赖 protocol 类型",
      from: { path: "^packages/core/src/pending-inputs\\.ts$" },
      to: { path: "^packages/core/src/(?!protocol/)" },
    },
    {
      name: "builtin-tools-no-permission-decision",
      severity: "error",
      comment: "内置工具不得直接导入权限判定/审批实现（gate/policy/presets/reviewer）",
      from: { path: "^packages/core/src/tools/builtin/" },
      to: {
        path: "^packages/core/src/permission/(?:gate|policy|presets|reviewer|decision-reviewer|gemini-decision-reviewer|jev-reviewer)\\.ts$",
      },
    },
    {
      name: "protocol-depends-on-nothing",
      severity: "error",
      comment: "protocol 不依赖任何项目内模块",
      from: { path: "^packages/core/src/protocol/" },
      to: { path: "^packages/core/src/(?!protocol/)" },
    },
    {
      name: "platform-depends-on-nothing",
      severity: "error",
      comment: "platform 只依赖 Node 标准库，不依赖项目内模块",
      from: { path: "^packages/core/src/platform/" },
      to: { path: "^packages/core/src/(?!platform/)" },
    },
    {
      name: "session-deps",
      severity: "error",
      comment: "session 只能依赖 protocol 与 platform",
      from: { path: "^packages/core/src/session/" },
      to: {
        path: "^packages/core/src/(?!session/|protocol/|platform/)",
      },
    },
    {
      name: "provider-deps",
      severity: "error",
      comment: "provider 只能依赖 protocol（不能依赖 session/agent/tools/context/platform）",
      from: { path: "^packages/core/src/provider/" },
      to: {
        path: "^packages/core/src/(?!provider/|protocol/)",
      },
    },
    {
      name: "context-deps",
      severity: "error",
      comment:
        "context 只能依赖 protocol 与 provider 的类型（import type）；不能依赖 agent/tools/session/platform",
      from: { path: "^packages/core/src/context/" },
      to: {
        path: "^packages/core/src/(?!context/|protocol/|provider/)",
      },
    },
    {
      name: "tools-deps",
      severity: "error",
      comment: "tools 只能依赖 protocol、permission、platform、skills",
      from: { path: "^packages/core/src/tools/" },
      to: {
        path: "^packages/core/src/(?!tools/|protocol/|permission/|platform/|skills/)",
      },
    },
    {
      name: "schedule-deps",
      severity: "error",
      comment:
        "schedule（定时任务）只能依赖 protocol、platform、session（会话锁）与 config（原子写文件原语）；会话由 core/index 经注入的 runner 开，不依赖 agent（ADR-0064）",
      from: { path: "^packages/core/src/schedule/" },
      to: {
        path: "^packages/core/src/(?!schedule/|protocol/|platform/|session/|config/)",
      },
    },
    {
      name: "skills-deps",
      severity: "error",
      comment: "skills（发现/目录/正文渲染）只能依赖 protocol 与 platform（modules.md）",
      from: { path: "^packages/core/src/skills/" },
      to: {
        path: "^packages/core/src/(?!skills/|protocol/|platform/)",
      },
    },
    {
      name: "permission-deps",
      severity: "error",
      comment:
        "permission 只能依赖 protocol 与 provider（模型审查公开接口）（不能依赖 tools/agent/platform）",
      from: { path: "^packages/core/src/permission/" },
      to: {
        path: "^packages/core/src/(?!permission/|protocol/|provider/)",
      },
    },
    {
      name: "decision-client-public-entry",
      severity: "error",
      comment: "决策客户端由 provider/index 公开，模块外不直接导入实现（ADR-0119）",
      from: { path: "^packages/core/src/", pathNot: "^packages/core/src/provider/" },
      to: { path: "^packages/core/src/provider/decisions\\.ts$" },
    },
    {
      name: "config-deps",
      severity: "error",
      comment: "config 只能依赖 protocol 与 platform",
      from: { path: "^packages/core/src/config/" },
      to: {
        path: "^packages/core/src/(?!config/|protocol/|platform/)",
      },
    },
    {
      name: "diagnostics-deps",
      severity: "error",
      comment: "diagnostics 只依赖 protocol 与 platform（observability.md 第 4 节）",
      from: { path: "^packages/core/src/diagnostics/" },
      to: { path: "^packages/core/src/(?!diagnostics/|protocol/|platform/)" },
    },
    {
      name: "hooks-deps",
      severity: "error",
      comment:
        "hooks 只能依赖 protocol、platform、tools（HookRunner 接口类型）、plugins（PluginHookSpec 类型）与 diagnostics（注入）",
      from: { path: "^packages/core/src/hooks/" },
      to: {
        path: "^packages/core/src/(?!hooks/|protocol/|platform/|tools/|plugins/|diagnostics/)",
      },
    },
    {
      name: "plugins-deps",
      severity: "error",
      comment:
        "plugins 只能依赖 protocol、platform、skills（parseSkill）与 config（原子写文件原语）",
      from: { path: "^packages/core/src/plugins/" },
      to: {
        path: "^packages/core/src/(?!plugins/|protocol/|platform/|skills/|config/)",
      },
    },
    {
      name: "memory-deps",
      severity: "error",
      comment:
        "memory 只能依赖 protocol 与 platform（不能依赖 agent/tools/session/context/config/provider，ADR-0098）",
      from: { path: "^packages/core/src/memory/" },
      to: {
        path: "^packages/core/src/(?!memory/|protocol/|platform/)",
      },
    },
    {
      name: "only-index-imports-memory",
      severity: "error",
      comment: "除 core/index（src/index.ts）外，任何模块不能 import memory",
      from: {
        path: "^packages/core/src",
        pathNot: ["^packages/core/src/index\\.ts$", "^packages/core/src/memory/"],
      },
      to: { path: "^packages/core/src/memory/" },
    },
    {
      name: "agent-deps",
      severity: "error",
      comment:
        "agent 能依赖 session/context/provider/tools/permission/config/protocol，不能依赖 platform 或 apps",
      from: { path: "^packages/core/src/agent/" },
      to: {
        path: "^packages/core/src/(?!agent/|session/|context/|provider/|tools/|permission/|config/|protocol/)",
      },
    },
    {
      name: "work-modes-deps",
      severity: "error",
      comment:
        "work-modes 依赖 protocol、provider 公开入口与 config 的凭据键名规则（ADR-0119）；由 core/index 装配",
      from: { path: "^packages/core/src/work-modes/" },
      to: {
        path: "^packages/core/src/(?!work-modes/|protocol/|provider/index\\.ts$|config/schema\\.ts$)",
      },
    },
    {
      name: "resident-deps",
      severity: "error",
      comment:
        "resident（常驻子会话共享层，ADR-0097）只依赖 protocol、platform 与 tools（ToolDefinition 类型），不得依赖 ensemble/agent/session",
      from: { path: "^packages/core/src/resident/" },
      to: { path: "^packages/core/src/(?!resident/|protocol/|platform/|tools/)" },
    },
    {
      name: "ensemble-deps",
      severity: "error",
      comment:
        "ensemble（Ensemble 执行方式，ADR-0089）只能依赖 resident/protocol/tools/provider/session；工作树与会话托管由 core/index 注入",
      from: { path: "^packages/core/src/ensemble/" },
      to: {
        path: "^packages/core/src/(?!ensemble/|resident/|protocol/|tools/|provider/|session/)",
      },
    },
    {
      name: "only-index-imports-ensemble",
      severity: "error",
      comment: "除 core/index（src/index.ts）外，任何模块不能 import ensemble",
      from: {
        path: "^packages/core/src",
        pathNot: ["^packages/core/src/index\\.ts$", "^packages/core/src/ensemble/"],
      },
      to: { path: "^packages/core/src/ensemble/" },
    },
    {
      name: "suites-deps",
      severity: "error",
      comment:
        "suites（组曲，ADR-0097）只能依赖 resident/protocol/platform/config/tools/provider（不依赖 ensemble/agent/session）",
      from: { path: "^packages/core/src/suites/" },
      to: {
        path: "^packages/core/src/(?!suites/|resident/|protocol/|platform/|config/|tools/|provider/)",
      },
    },
    {
      name: "only-index-imports-suites",
      severity: "error",
      comment: "除 core/index（src/index.ts）外，任何模块不能 import suites",
      from: {
        path: "^packages/core/src",
        pathNot: ["^packages/core/src/index\\.ts$", "^packages/core/src/suites/"],
      },
      to: { path: "^packages/core/src/suites/" },
    },
    {
      name: "input-history-deps",
      severity: "error",
      comment: "input-history 只能依赖 platform（modules.md：单文件业务模块）",
      from: { path: "^packages/core/src/input-history\\.ts$" },
      to: { path: "^packages/core/src/(?!platform/)" },
    },
    {
      name: "only-index-imports-agent",
      severity: "error",
      comment: "除 core/index（src/index.ts）外，任何模块不能 import agent",
      from: {
        path: "^packages/core/src",
        pathNot: ["^packages/core/src/index\\.ts$", "^packages/core/src/agent/"],
      },
      to: { path: "^packages/core/src/agent/" },
    },
    {
      name: "no-deep-import-from-outside-core",
      severity: "error",
      comment:
        "包外（apps、packages/acp、packages/mcp、packages/mcp-server、packages/open-artifact、packages/rpc）只能 import @nocturne/core（src/index.ts）或 @nocturne/core/protocol（src/protocol/index.ts），任何内部路径一律禁止",
      from: {
        path: "^(apps|packages/acp|packages/mcp|packages/mcp-server|packages/open-artifact|packages/rpc)/",
      },
      to: {
        path: "^packages/core/src/",
        pathNot: ["^packages/core/src/index\\.ts$", "^packages/core/src/protocol/index\\.ts$"],
      },
    },
    {
      name: "mcp-deps",
      severity: "error",
      comment:
        "packages/mcp 只能依赖 @nocturne/core 公开入口与 MCP SDK（modules.md：Core 不依赖 mcp，mcp 不依赖 apps）",
      from: { path: "^packages/mcp/src" },
      to: { path: "^(packages/(?!mcp)|apps)/" },
    },
    {
      name: "mcp-server-deps",
      severity: "error",
      comment:
        "packages/mcp-server 只能依赖 @nocturne/rpc/client、@nocturne/remote 与 @nocturne/core/protocol（ADR-0074：不依赖 Core 运行时，不依赖 apps 与其他 packages）",
      from: { path: "^packages/mcp-server/src" },
      to: { path: "^(packages/(?!mcp-server|rpc|remote|core)|apps)/" },
    },
    {
      name: "mcp-server-no-core-runtime",
      severity: "error",
      comment:
        "packages/mcp-server 不能依赖 @nocturne/core 运行时，只能依赖 @nocturne/core/protocol（ADR-0074 第 1 节）",
      from: { path: "^packages/mcp-server/src" },
      to: {
        path: "^packages/core/src/",
        pathNot: "^packages/core/src/protocol/index\\.ts$",
      },
    },
    {
      name: "mcp-server-rpc-client-only",
      severity: "error",
      comment:
        "packages/mcp-server 只作为 RPC 客户端，不依赖 @nocturne/rpc/server（ADR-0074 第 1 节）",
      from: { path: "^packages/mcp-server/src" },
      to: {
        path: "^packages/rpc/src/",
        pathNot: "^packages/rpc/src/client/index\\.ts$",
      },
    },
    {
      name: "only-cli-imports-mcp-server",
      severity: "error",
      comment:
        "除 apps/cli（nctrn mcp 子命令入口）外，其他包与宿主不依赖 packages/mcp-server（ADR-0074 第 1 节）",
      from: {
        path: "^(packages/(?!mcp-server/)|apps/(?!cli/))",
      },
      to: { path: "^packages/mcp-server/" },
    },
    {
      name: "acp-deps",
      severity: "error",
      comment:
        "packages/acp 只能依赖 @nocturne/core 公开入口与 ACP SDK（ADR-0049：Core 不依赖 acp，acp 不依赖 apps）",
      from: { path: "^packages/acp/src" },
      to: { path: "^(packages/(?!acp)|apps)/" },
    },
    {
      name: "open-artifact-deps",
      severity: "error",
      comment:
        "packages/open-artifact 只能依赖 @nocturne/core 公开入口与 Open Artifact SDK（ADR-0125：Core 不依赖 open-artifact，open-artifact 不依赖 apps）",
      from: { path: "^packages/open-artifact/src" },
      to: { path: "^(packages/(?!open-artifact|core)|apps)/" },
    },
    {
      name: "rpc-deps",
      severity: "error",
      comment:
        "packages/rpc 只能依赖 @nocturne/core 公开入口（modules.md：rpc 不依赖 apps 与 mcp）",
      from: { path: "^packages/rpc/src" },
      to: { path: "^(packages/(?!rpc|core)|apps)/" },
    },
    {
      name: "rpc-client-runtime-deps",
      severity: "error",
      comment:
        "RPC 客户端与共享层运行时只能依赖 @nocturne/core/protocol（可在浏览器等无 Node 环境使用）；对 @nocturne/core 的引用只能是 import type（被擦除，依赖图中不可见）",
      from: { path: "^packages/rpc/src/(client|shared)/" },
      to: {
        path: "^packages/core/src/",
        pathNot: "^packages/core/src/protocol/index\.ts$",
      },
    },
    {
      name: "rpc-client-no-node",
      severity: "error",
      comment: "RPC 客户端与共享层不使用 Node 内置模块，传输由使用方注入",
      from: { path: "^packages/rpc/src/(client|shared)/" },
      to: { dependencyTypes: ["core"] },
    },
    {
      name: "rpc-client-no-server",
      severity: "error",
      comment: "RPC 客户端与共享层不依赖服务端",
      from: { path: "^packages/rpc/src/(client|shared)/" },
      to: { path: "^packages/rpc/src/server/" },
    },
    // ── 用户浏览器扩展（ADR-0155）：独立 MV3 扩展，只用自己的源码与浏览器 API
    {
      name: "browser-extension-standalone",
      severity: "error",
      comment: "浏览器扩展不依赖工作区包或其他 app（ADR-0155）",
      from: { path: "^apps/browser-extension/src/" },
      to: { path: "^(packages/|apps/(?!browser-extension/))" },
    },
    {
      name: "browser-extension-no-node",
      severity: "error",
      comment: "浏览器扩展不使用 Node 内置模块",
      from: { path: "^apps/browser-extension/src/" },
      to: { dependencyTypes: ["core"] },
    },
    // ── 桌面端前端（ADR-0046 第 7 节：只能引 @nocturne/rpc/client 与
    //    @nocturne/core/protocol，不引 core 运行时、其他 workspace、Node 内置模块）
    {
      name: "desktop-no-core-runtime",
      severity: "error",
      comment: "桌面端不能引 @nocturne/core 运行时（ADR-0046 第 7 节）",
      from: { path: "^apps/(desktop|android)/src/" },
      to: {
        path: "^packages/core/src/",
        pathNot: "^packages/core/src/protocol/index\\.ts$",
      },
    },
    {
      name: "desktop-rpc-client-only",
      severity: "error",
      comment: "桌面端只能引 @nocturne/rpc/client 入口（ADR-0046 第 7 节）",
      from: { path: "^apps/(desktop|android)/src/" },
      to: {
        path: "^packages/rpc/src/",
        pathNot: "^packages/rpc/src/client/index\\.ts$",
      },
    },
    {
      name: "desktop-no-other-workspace",
      severity: "error",
      comment: "桌面端不依赖其他 apps 与 packages（ADR-0046 第 7 节）",
      from: { path: "^apps/desktop/src/" },
      to: { path: "^(apps/(?!desktop/)|packages/(?!rpc/|core/|remote/))" },
    },
    {
      name: "desktop-no-node",
      severity: "error",
      comment: "桌面端前端不使用 Node 内置模块（ADR-0046 第 7 节）",
      from: { path: "^apps/(desktop|android)/src/" },
      to: { dependencyTypes: ["core"] },
    },
    // ── 安卓 App（ADR-0059）：复用手机网页入口 apps/desktop/src/web 及其可达依赖；
    //    网页入口不能反过来依赖 App（desktop-no-other-workspace 已禁止 desktop → apps/android）
    {
      name: "android-no-web-only",
      severity: "error",
      comment: "App 入口不引入网页专属的 service worker 与 Web Push（ADR-0059 第 1 节）",
      from: { path: "^apps/android/src/" },
      to: { path: "^apps/desktop/src/web/browser-push\\.ts$", reachable: true },
    },
    {
      name: "android-no-desktop-shell",
      severity: "error",
      comment: "App 入口不引桌面外壳（桌面命令、更新器、桌面行传输）与桌面专属 Tauri 插件",
      from: { path: "^apps/android/src/" },
      to: {
        path: "(@tauri-apps/plugin-|^apps/desktop/src/(tauri-host|updater|transport)\\.ts$)",
        reachable: true,
      },
    },
    {
      name: "android-no-other-workspace",
      severity: "error",
      comment: "App 只依赖自己、桌面端的手机网页入口与 rpc/core/remote 的公开入口",
      from: { path: "^apps/android/src/" },
      to: { path: "^(apps/(?!android/|desktop/)|packages/(?!rpc/|core/|remote/))" },
    },
    {
      name: "cli-tui-static-boundary",
      severity: "error",
      comment: "CLI 仅能静态引用命令表、纯文本格式与三个共享向导入口；其余 TUI 入口必须惰性加载",
      from: { path: "^apps/cli/src/" },
      to: {
        path: "^apps/tui/(?:src|dist)/(?!(?:slash-catalog|text-format|provider-setup-flow|provider-prompts|provider-login)\\.(?:ts|m?js)$)",
        dependencyTypesNot: ["dynamic-import"],
      },
    },
    {
      name: "text-format-pure-boundary",
      severity: "error",
      comment:
        "CLI 复用的文本格式入口只允许纯格式函数、protocol 类型与 string-width，不加载 Ink/React",
      from: {
        path: "^apps/tui/(?:src|dist)/(?:text-format|text-format-[^/]+|format)\\.(?:ts|m?js)$",
      },
      to: {
        pathNot: [
          "^apps/tui/(?:src|dist)/(?:format|text-format-[^/]+)\\.(?:ts|m?js)$",
          "^packages/core/(?:src/protocol/index\\.ts|dist/protocol/index\\.mjs|dist/protocol\\.mjs)$",
          "node_modules/string-width/",
        ],
      },
    },
    {
      name: "slash-catalog-depends-on-nothing",
      severity: "error",
      comment: "逐行 REPL 引用的命令表不得加载 Ink 或任何其他模块",
      from: { path: "^apps/tui/(?:src|dist)/slash-catalog\\.(?:ts|m?js)$" },
      to: {},
    },
    {
      name: "provider-setup-no-ui",
      severity: "error",
      comment: "CLI 静态复用的向导入口及其间接依赖不得加载 Ink/React",
      from: {
        path: "^apps/tui/(?:src|dist)/(?:provider-setup-flow|provider-prompts|provider-login)\\.(?:ts|m?js)$",
      },
      to: { path: "(^|/)(?:ink|react)(?:/|@)", reachable: true },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    // 桌面端与安卓的前端构建产物（vite 打包的 dist、dist-web）不参与依赖方向检查
    exclude: { path: "(^|/)src-tauri/|^apps/desktop/dist(?:-web)?/|^apps/android/dist/" },
    tsConfig: { fileName: "tsconfig.base.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default"],
      extensions: [".ts", ".js", ".json"],
      mainFields: ["module", "main", "types"],
    },
    reporterOptions: {
      text: { highlightFocused: true },
      dot: { collapsePattern: "node_modules/[^/]+" },
    },
  },
};
