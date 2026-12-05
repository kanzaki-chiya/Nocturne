import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";

const agentContextBoundaryMessage =
  "不得在 Agent Loop、Context 或 Permission 中按工具名或 Provider 写分支；请改为在工具声明或 Provider 适配器中表达（见 AGENTS.md 第 3 节）。";
const memberOrChain = (attrs) =>
  `:matches(MemberExpression${attrs}, ChainExpression:has(> MemberExpression${attrs}))`;
const toolNameSelector = memberOrChain("[computed=false][property.name=/^(name|toolName)$/]");
const providerIdSelector = `:matches(${[
  memberOrChain("[computed=false][property.name=/^(provider|providerId|protocol|api)$/]"),
  memberOrChain('[computed=false][property.name=/^(id|type)$/][object.name="provider"]'),
  memberOrChain('[computed=false][property.name=/^(id|type)$/][object.property.name="provider"]'),
  "Identifier[name=/^(providerId|currentModelProvider|currentModelProtocol)$/]",
].join(", ")})`;
const stringLiteralSelector =
  ":matches(Literal[raw=/^['\"]/], TemplateLiteral[expressions.length=0])";
const toolNameStringLiteralSelector =
  ":matches(Literal[raw=/^['\"]/]:not([value=/Error$/]), TemplateLiteral[expressions.length=0]:not([quasis.0.value.raw=/Error$/]))";
const eqComparisonBothSides = (expr, literal) => [
  `BinaryExpression[operator=/^(===|!==|==|!=)$/]:has(> .left${expr}):has(> .right${literal})`,
  `BinaryExpression[operator=/^(===|!==|==|!=)$/]:has(> .left${literal}):has(> .right${expr})`,
];

const fixedWaitInTestMessage =
  "测试中禁止 new Promise + setTimeout 固定等待；请改用 await 真实事件/Promise、vi.useFakeTimers() 或 vi.waitFor()，确需反向断言或测试替身延时时用 eslint-disable-next-line 注明原因（见 docs/development/workflow.md 第 4 节）。";
const testFixedWaitSelector = [
  'NewExpression[callee.name="Promise"]:not(:has(CallExpression[callee.name="reject"])):not(CallExpression[callee.object.name="Promise"][callee.property.name="race"] > ArrayExpression > NewExpression)',
  'CallExpression:matches([callee.name="setTimeout"], [callee.object.name=/^(globalThis|window)$/][callee.property.name="setTimeout"]):matches([arguments.1.raw=/^[0-9]/], [arguments.1.type="Identifier"])',
].join(" ");
const rawListenZeroMessage =
  "测试监听随机本地端口请使用 scripts/test/ports.mjs 的 listenFetchSafe，避免落到 fetch 禁用端口导致偶发 bad port。";
const rawListenZeroSelector =
  'CallExpression[callee.type="MemberExpression"][callee.property.name="listen"][arguments.0.type="Literal"][arguments.0.value=0]';
const asRuntimeCastMessage =
  "测试中构造假 Runtime 请使用 @nocturne/core/testing 的 createRuntimeStub(overrides)，不要手写 as Runtime / as unknown as Runtime。";
const asRuntimeCastSelector =
  'TSAsExpression[typeAnnotation.type="TSTypeReference"][typeAnnotation.typeName.name="Runtime"]';
const killByNameMessage =
  "脚本与测试禁止按进程名结束进程（taskkill /IM、Stop-Process -Name）；请仅按自身启动并记录的 PID 终止。";
const killByNameSelector =
  ":matches(Literal[value=/(?:taskkill\\s+\\/IM|Stop-Process\\s+-Name)/i], TemplateElement[value.raw=/(?:taskkill\\s+\\/IM|Stop-Process\\s+-Name)/i])";
const uiApiKeyCopyMessage = "界面文案统一写「API Key」，不写「API 密钥」。";
const uiApiKeyCopySelector =
  ":matches(Literal[value=/API\\s*密钥/], TemplateElement[value.raw=/API\\s*密钥/], JSXText[value=/API\\s*密钥/])";
const uiEllipsisCopyMessage =
  "中文界面进行中文案统一使用全角省略号「…」（U+2026），不用三个点「...」。";
const uiEllipsisCopySelector =
  ":matches(Literal[value=/[\\u4e00-\\u9fff]\\.\\.\\./], TemplateElement[value.raw=/[\\u4e00-\\u9fff]\\.\\.\\./], JSXText[value=/[\\u4e00-\\u9fff]\\.\\.\\./])";
const uiPlaceholderShortcutMessage =
  "输入框 placeholder 不写快捷键提示（Ctrl+ / Cmd+ / ⌘ / Esc），仅保留简洁意图。";
const uiPlaceholderShortcutSelector =
  'JSXAttribute[name.name="placeholder"] :matches(Literal[value=/(?:Ctrl\\+|Cmd\\+|⌘|\\bEsc\\b)/i], TemplateElement[value.raw=/(?:Ctrl\\+|Cmd\\+|⌘|\\bEsc\\b)/i])';

export default tseslint.config(
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  prettier,
  {
    linterOptions: {
      reportUnusedDisableDirectives: "error",
    },
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],
      "@typescript-eslint/restrict-template-expressions": "off",
    },
  },
  {
    // 桌面端与安卓 App 前端不使用 Node 全局（types 里带 node 仅为上游源码 typecheck）
    files: ["apps/desktop/src/**/*.{ts,tsx}", "apps/android/src/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-globals": [
        "error",
        "process",
        "Buffer",
        "require",
        "module",
        "exports",
        "__dirname",
        "__filename",
        "global",
        "setImmediate",
        "clearImmediate",
      ],
    },
  },
  {
    // 主界面不弹浏览器自带的 alert / confirm / prompt，且强制文案规范（API Key、中文省略号 …）
    files: ["apps/desktop/src/**/*.{ts,tsx}"],
    rules: {
      "no-alert": "error",
      "no-restricted-syntax": [
        "error",
        {
          selector: uiApiKeyCopySelector,
          message: uiApiKeyCopyMessage,
        },
        {
          selector: uiEllipsisCopySelector,
          message: uiEllipsisCopyMessage,
        },
        {
          selector: uiPlaceholderShortcutSelector,
          message: uiPlaceholderShortcutMessage,
        },
      ],
    },
  },
  {
    // 硬性约束：Agent Loop、Context 与 Permission 不按工具名或 Provider 写分支
    files: [
      "packages/core/src/agent/turn.ts",
      "packages/core/src/agent/stream.ts",
      "packages/core/src/context/**/*.ts",
      "packages/core/src/permission/**/*.ts",
    ],
    ignores: ["**/*.test.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...[
          ...eqComparisonBothSides(toolNameSelector, toolNameStringLiteralSelector),
          ...eqComparisonBothSides(providerIdSelector, stringLiteralSelector),
          `SwitchStatement:has(> .discriminant:matches(${toolNameSelector}, ${providerIdSelector})) > SwitchCase:has(> .test${stringLiteralSelector})`,
        ].map((selector) => ({
          selector,
          message: agentContextBoundaryMessage,
        })),
      ],
    },
  },
  {
    files: [
      "**/*.test.{ts,tsx,mjs}",
      "packages/*/test/**/*.{ts,tsx}",
      "apps/*/test/**/*.{ts,tsx}",
      "scripts/test/**/*.test.mjs",
    ],
    ignores: ["scripts/test/ports.test.mjs", "packages/core/test/runtime-stub.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: testFixedWaitSelector,
          message: fixedWaitInTestMessage,
        },
        {
          selector: rawListenZeroSelector,
          message: rawListenZeroMessage,
        },
        {
          selector: asRuntimeCastSelector,
          message: asRuntimeCastMessage,
        },
        {
          selector: killByNameSelector,
          message: killByNameMessage,
        },
      ],
    },
  },
  {
    files: ["scripts/**/*.{mjs,js,ts}"],
    ignores: ["scripts/test/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: killByNameSelector,
          message: killByNameMessage,
        },
      ],
    },
  },
  {
    files: [
      "**/*.test.{ts,tsx}",
      "**/*.smoke.ts",
      "test/**/*.{ts,tsx}",
      "**/test/**/*.{ts,tsx}",
      "**/test/**/*.d.mts",
      "**/*.config.ts",
      "**/*.config.mts",
      "**/*.config.mjs",
      "apps/desktop/public-web/*.js",
      // Magpie 在自己的 moejs 里运行的纯 JS 插件，不属于任何 tsconfig
      "packaging/magpie-plugin/*.js",
    ],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    files: ["**/*.cjs", "**/*.mjs"],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    ignores: [
      "dist/",
      "node_modules/",
      "**/dist/",
      "apps/desktop/dist-web/",
      "coverage/",
      "**/src-tauri/target/",
      "**/src-tauri/gen/",
      // 打包产物：scripts/bundle-nctrn.mjs 生成的单文件后台
      "**/src-tauri/resources/",
    ],
  },
);
