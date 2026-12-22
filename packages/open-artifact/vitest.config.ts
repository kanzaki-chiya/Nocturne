import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@nocturne\/core\/protocol$/,
        replacement: path.resolve(here, "../core/src/protocol/index.ts"),
      },
      {
        find: /^@nocturne\/core\/testing$/,
        replacement: path.resolve(here, "../core/test/runtime-stub.ts"),
      },
      { find: /^@nocturne\/core$/, replacement: path.resolve(here, "../core/src/index.ts") },
    ],
  },
  test: {
    globalSetup: path.resolve(here, "../../scripts/lib/open-artifact-test-home.mjs"),
    env: { NODE_ENV: "test" },
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    retry: process.env.CI === "true" ? 2 : 0,
  },
});
