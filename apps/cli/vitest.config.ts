import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    // 离线测试直接对 core 源码运行（cli.md 第 9 节），不需要先构建 dist
    alias: [
      {
        find: /^@nocturne\/mcp$/,
        replacement: path.resolve(here, "../../packages/mcp/src/index.ts"),
      },
      {
        find: /^@nocturne\/mcp-server$/,
        replacement: path.resolve(here, "../../packages/mcp-server/src/index.ts"),
      },
      {
        find: /^@nocturne\/remote$/,
        replacement: path.resolve(here, "../../packages/remote/src/index.ts"),
      },
      {
        find: /^@nocturne\/tui$/,
        replacement: path.resolve(here, "../tui/src/index.ts"),
      },
      {
        find: /^@nocturne\/acp$/,
        replacement: path.resolve(here, "../../packages/acp/src/index.ts"),
      },
      {
        find: /^@nocturne\/acp\/agent$/,
        replacement: path.resolve(here, "../../packages/acp/src/agent.ts"),
      },
      {
        find: /^@nocturne\/open-artifact$/,
        replacement: path.resolve(here, "../../packages/open-artifact/src/index.ts"),
      },
      {
        find: /^@nocturne\/tui\/provider-setup-flow$/,
        replacement: path.resolve(here, "../tui/src/provider-setup-flow.ts"),
      },
      {
        find: /^@nocturne\/tui\/provider-prompts$/,
        replacement: path.resolve(here, "../tui/src/provider-prompts.ts"),
      },
      {
        find: /^@nocturne\/tui\/provider-login$/,
        replacement: path.resolve(here, "../tui/src/provider-login.ts"),
      },
      {
        find: /^@nocturne\/tui\/text-format$/,
        replacement: path.resolve(here, "../tui/src/text-format.ts"),
      },
      {
        find: /^@nocturne\/core\/protocol$/,
        replacement: path.resolve(here, "../../packages/core/src/protocol/index.ts"),
      },
      {
        find: /^@nocturne\/core\/testing$/,
        replacement: path.resolve(here, "../../packages/core/test/runtime-stub.ts"),
      },
      {
        find: /^@nocturne\/rpc\/server$/,
        replacement: path.resolve(here, "../../packages/rpc/src/server/index.ts"),
      },
      {
        find: /^@nocturne\/rpc\/client$/,
        replacement: path.resolve(here, "../../packages/rpc/src/client/index.ts"),
      },
      {
        find: /^@nocturne\/core$/,
        replacement: path.resolve(here, "../../packages/core/src/index.ts"),
      },
      {
        find: /^@nocturne\/tui\/slash-catalog$/,
        replacement: path.resolve(here, "../tui/src/slash-catalog.ts"),
      },
    ],
  },
  test: {
    // 不管外层环境是什么（例如继承来的 NODE_ENV=production），测试都按测试环境跑；
    // vitest 只在 NODE_ENV 未设置时才默认 test
    env: { NODE_ENV: "test" },
    include: ["test/**/*.test.ts"],
    environment: "node",
    globalSetup: [
      "test/global-setup-run-id.ts",
      path.resolve(here, "../../scripts/lib/open-artifact-test-home.mjs"),
    ],
    setupFiles: ["test/setup-isolated-home.ts"],
    // 同 packages/core：仅在 CI 放宽单测超时，本地保持默认 5s
    testTimeout: process.env.CI === "true" ? 30_000 : 5_000,
    // 本地测试时电脑还在使用，不按核数开满；CI 保持默认。
    ...(process.env.CI === "true" ? {} : { maxWorkers: 6 }),
    // 仅 CI：失败重试 2 次，吸收慢速 runner 上的时序抖动；本地不重试，偶发问题照常暴露
    retry: process.env.CI === "true" ? 2 : 0,
  },
});
