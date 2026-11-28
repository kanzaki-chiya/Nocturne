/**
 * 一次性夹具生成（需要网络）：按受管清单把全部 tarball 下载到
 * packages/acp/test/fixtures/adapter-tarballs/，供离线测试使用。
 * 升级适配器版本并重新生成清单后需重跑一次（node 直接执行本文件）。
 *
 * 许可边界：`@anthropic-ai/claude-agent-sdk` 是专有许可（不允许再分发），
 * 它的夹具不是真实 tarball，而是本脚本合成的占位包（同名同版本 package.json +
 * 空实现文件），测试用清单（adapter-manifest-fixture.json）记录对应的完整性。
 * 真实 tarball 的解包与完整性链路由实机验证（pnpm shot 一键启用）覆盖。
 * 产物入库：约 9.6 MB（不含专有包内容），是离线测试的固定输入。
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(
  readFileSync(join(here, "../../src/adapter-manifest-claude-code.json"), "utf8"),
);
const outDir = join(here, "adapter-tarballs");
mkdirSync(outDir, { recursive: true });

const PROPRIETARY = "node_modules/@anthropic-ai/claude-agent-sdk";

function key(pathname) {
  return createHash("sha256").update(pathname).digest("hex").slice(0, 16) + ".tgz";
}

/** 按 ustar 格式手工打包一个小 tarball（确定性：mtime 固定为 0） */
function buildTarball(files) {
  const blocks = [];
  for (const { name, body } of files) {
    const header = Buffer.alloc(512);
    header.write(name, 0, Math.min(name.length, 100), "utf8");
    header.write("0000644" + String.fromCharCode(0), 100, 8, "latin1"); // mode
    header.write(
      "0000000" + String.fromCharCode(0) + "0000000" + String.fromCharCode(0),
      108,
      16,
      "latin1",
    ); // uid/gid
    header.write(
      body.length.toString(8).padStart(11, "0") + String.fromCharCode(0),
      124,
      12,
      "latin1",
    ); // size
    header.write("00000000000" + String.fromCharCode(0), 136, 12, "latin1"); // mtime（0，确定性）
    header.write("        ", 148, 8, "latin1"); // chksum 占位（空格）
    header.write("0", 156, 1, "latin1"); // typeflag 普通文件
    header.write("ustar" + String.fromCharCode(0) + "00", 257, 8, "latin1"); // magic + version
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, "0") + String.fromCharCode(0) + " ", 148, 8, "latin1");
    blocks.push(header);
    blocks.push(body);
    const pad = (512 - (body.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(1024)); // 两个零块结尾
  return Buffer.concat(blocks);
}

/** 专有包占位 tarball：同名 package.json + 可被解析的空入口 */
function buildProprietaryStub(version) {
  const pkg = Buffer.from(
    JSON.stringify({
      name: "@anthropic-ai/claude-agent-sdk",
      version,
      description: "FIXTURE STUB — 专有包不入库，测试用占位；真实安装从 npm 获取",
      license: "SEE LICENSE IN README.md",
      main: "sdk.mjs",
      type: "module",
    }),
    "utf8",
  );
  const sdk = Buffer.from("// fixture stub: 离线测试不执行适配器运行时代码\nexport {};\n", "utf8");
  const readme = Buffer.from(
    "Fixture stub. The real @anthropic-ai/claude-agent-sdk is proprietary and is never\nredistributed; production installs download it from npm at enable time.\n",
    "utf8",
  );
  return gzipSync(
    buildTarball([
      { name: "package/package.json", body: pkg },
      { name: "package/sdk.mjs", body: sdk },
      { name: "package/README.md", body: readme },
    ]),
  );
}

async function downloadWithRetry(url) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(90_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      if (attempt === 3) throw e;
      await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
    }
  }
  throw new Error("unreachable");
}

const fixtureManifest = JSON.parse(JSON.stringify(manifest));
let failed = 0;
for (let i = 0; i < manifest.packages.length; i++) {
  const entry = manifest.packages[i];
  let bytes;
  if (entry.path === PROPRIETARY) {
    bytes = buildProprietaryStub(entry.version);
    fixtureManifest.packages[i].integrity =
      "sha512-" + createHash("sha512").update(bytes).digest("base64");
    fixtureManifest.packages[i].url = `fixture://${entry.path}`;
  } else {
    try {
      bytes = await downloadWithRetry(entry.url);
    } catch (e) {
      console.error(`失败 ${entry.path}: ${e instanceof Error ? e.message : String(e)}`);
      failed++;
      continue;
    }
    const digest = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    if (digest !== entry.integrity) {
      console.error(`失败 ${entry.path}: 完整性不符`);
      failed++;
      continue;
    }
  }
  const target = join(outDir, key(entry.path));
  const tmp = target + ".tmp";
  writeFileSync(tmp, bytes);
  renameSync(tmp, target);
  if ((i + 1) % 20 === 0) console.log(`进度 ${i + 1}/${manifest.packages.length}`);
}
writeFileSync(
  join(here, "adapter-manifest-fixture.json"),
  JSON.stringify(fixtureManifest, null, 2) + "\n",
);
console.log(
  `完成 ${manifest.packages.length - failed}/${manifest.packages.length}，测试用清单已更新`,
);
process.exit(failed > 0 ? 1 : 0);
