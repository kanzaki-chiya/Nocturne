/**
 * 一次性夹具生成（需要网络）：按受管清单把全部 tarball 下载到
 * packages/acp/test/fixtures/adapter-tarballs/，供离线测试经本地 HTTP 服务分发。
 * 升级适配器版本并重新生成清单后需重跑一次（node 直接执行本文件）。
 * 产物入库：约 12 MB（gzip 后），是离线测试的固定输入。
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(
  readFileSync(join(here, "../../src/adapter-manifest-claude-code.json"), "utf8"),
);
const outDir = join(here, "adapter-tarballs");
mkdirSync(outDir, { recursive: true });

let done = 0;
for (const entry of manifest.packages) {
  const file = join(
    outDir,
    `${createHash("sha256").update(entry.path).digest("hex").slice(0, 16)}.tgz`,
  );
  const response = await fetch(entry.url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`下载失败 ${entry.url}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (digest !== entry.integrity) throw new Error(`完整性校验失败：${entry.path}`);
  writeFileSync(file, bytes);
  done += 1;
  if (done % 20 === 0) console.log(`${done}/${manifest.packages.length}`);
}
console.log(`完成：${done} 个 tarball（离线测试夹具，与清单 integrity 一一对应）`);
