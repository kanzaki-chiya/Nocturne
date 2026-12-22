import { googleDefine } from "../../scripts/google-client.mjs";
import { defineConfig } from "tsdown";

export default defineConfig({
  entry: { main: "src/main.ts" },
  format: "esm",
  sourcemap: true,
  define: googleDefine,
  clean: true,
  outDir: "dist",
  platform: "node",
  target: "node24",
  // bin 入口需要 .js 扩展名
  outExtensions: () => ({ js: ".js" }),
});
