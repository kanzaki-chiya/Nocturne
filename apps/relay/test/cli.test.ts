import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { build } from "tsdown";
import { RelayServer } from "../src/server.js";
import { adminAddress, requestAdmin, startAdmin } from "../src/admin.js";
import { fetchSafeListen } from "../../../scripts/test/ports.mjs";
import { makeAdminDir } from "./admin-dir.js";

let bundle: string, entry: string, manifest: string, dir: string;
beforeAll(async () => {
  bundle = await mkdtemp(join(tmpdir(), "relay-cli-"));
  await build({
    config: false,
    entry: { main: fileURLToPath(new URL("../src/main.ts", import.meta.url)) },
    outDir: join(bundle, "dist"),
    format: "esm",
    platform: "node",
    target: "node24",
    dts: false,
    alias: {
      "@nocturne/remote": fileURLToPath(
        new URL("../../../packages/remote/src/index.ts", import.meta.url),
      ),
    },
    noExternal: ["@nocturne/remote", "ws"],
    outExtensions: () => ({ js: ".mjs" }),
  });
  entry = join(bundle, "dist", "main.mjs");
  manifest = await readFile(new URL("../package.json", import.meta.url), "utf8");
  await writeFile(join(bundle, "package.json"), manifest);
});
afterAll(async () => {
  await rm(bundle, { recursive: true, force: true });
});
beforeEach(async () => {
  dir = await makeAdminDir("relay-");
});
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await rm(dir, { recursive: true, force: true });
});

function command(entry: string, args: string[]): Promise<{ code: number | null; output: string }> {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (data) => {
      output += data.toString();
    });
    child.stderr.on("data", (data) => {
      output += data.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => done({ code, output }));
  });
}
it("真实命令行经管理通道输出邀请与电脑列表；服务未运行退出码 1", async () => {
  const relay = new RelayServer(
    { dataDir: dir, listen: "127.0.0.1:0", publicOrigin: "https://relay.example" },
    () => {
      /* 不污染 CLI 输出。 */
    },
  );
  try {
    expect(await command(entry, ["--version"])).toEqual({
      code: 0,
      output: `${(JSON.parse(manifest) as { version: string }).version}\n`,
    });
    await relay.start();
    const admin = await startAdmin(relay);
    try {
      const invite = await command(entry, ["invite", "create", "--data-dir", dir]);
      expect(invite.code, invite.output).toBe(0);
      expect(invite.output).toMatch(/nocturne-invite:relay.example\/[A-Za-z0-9_-]{24}/);
      expect(await command(entry, ["host", "list", "--data-dir", dir])).toMatchObject({
        code: 0,
        output: "暂无电脑\n",
      });
    } finally {
      await new Promise<void>((done) => admin.close(() => done()));
    }
    const absent = await command(entry, ["host", "list", "--data-dir", dir]);
    expect(absent.code).toBe(1);
    expect(absent.output).toContain("中继未运行");
  } finally {
    await relay.close();
  }
});

const windows = process.platform === "win32";
function serve(listen: string) {
  const origin = `http://${listen}`;
  const child = spawn(
    process.execPath,
    [entry, "serve", "--listen", listen, "--public-origin", origin, "--data-dir", dir],
    {
      stdio: ["ignore", "ignore", "pipe"],
      env: Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith("NOCTURNE_RELAY_")),
      ),
    },
  );
  let error = "";
  child.stderr.setEncoding("utf8").on("data", (part: string) => {
    error += part;
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  async function kill() {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
  cleanups.push(kill);
  return {
    kill,
    closed,
    async stop() {
      child.kill("SIGTERM");
      await vi.waitFor(() => expect(child.exitCode, error).toBe(0), { timeout: 5000 });
      await closed;
    },
    async ready() {
      await vi.waitFor(
        async () => {
          expect(child.exitCode, error).toBeNull();
          expect(await (await fetch(`${origin}/healthz`)).text()).toBe("ok");
          expect((await requestAdmin(dir, { command: "host list" })).ok).toBe(true);
        },
        { timeout: 5000 },
      );
    },
    async failure() {
      expect(await closed).toBe(1);
      return error.trim();
    },
  };
}

async function snapshot() {
  const file = async (name: string) => {
    const path = join(dir, name);
    return {
      digest: createHash("sha256")
        .update(await readFile(path))
        .digest("hex"),
      mtimeNs: (await lstat(path, { bigint: true })).mtimeNs,
    };
  };
  return { data: await file("relay-data.json"), vapid: await file("vapid.json") };
}

async function runningRelay() {
  const listen = await fetchSafeListen();
  const first = serve(listen);
  await first.ready();
  expect((await requestAdmin(dir, { command: "invite create", note: "persist" })).ok).toBe(true);
  return { first, listen, before: await snapshot() };
}

it("强制结束中继后可重启，邀请和推送密钥保持不变", async () => {
  const { first, listen, before } = await runningRelay();
  await first.kill();
  const address = adminAddress(dir);
  if (!windows) expect((await lstat(address)).isSocket()).toBe(true);
  await serve(listen).ready();
  if (!windows) expect((await lstat(address)).mode & 0o777).toBe(0o600);
  expect((await requestAdmin(dir, { command: "invite list" })).output).toContain("persist");
  expect(await snapshot()).toEqual(before);
});

it("不同端口共用数据目录时拒绝第二个中继，原服务可用且两个文件均未写入", async () => {
  const { first, before } = await runningRelay();
  const error = await serve(await fetchSafeListen()).failure();
  expect.soft(error).toBe("该数据目录已有中继在运行");
  expect.soft(await snapshot()).toEqual(before);
  await first.ready();
  expect((await requestAdmin(dir, { command: "invite list" })).output).toContain("persist");
});

it("同一目录和端口都被占用时，先报告目录冲突", async () => {
  const { listen } = await runningRelay();
  expect(await serve(listen).failure()).toBe("该数据目录已有中继在运行");
});

it.skipIf(windows).each(["普通文件", "目录", "符号链接"])(
  "保留 admin.sock 上的%s 并拒绝启动",
  async (kind) => {
    const address = adminAddress(dir);
    if (kind === "目录") await mkdir(address);
    else if (kind === "符号链接") await symlink(join(dir, "missing"), address);
    else await writeFile(address, "keep");
    const before = await lstat(address);
    expect(await serve(await fetchSafeListen()).failure()).not.toBe("");
    expect(await lstat(address)).toMatchObject({ ino: before.ino, mode: before.mode });
    if (kind === "普通文件") expect(await readFile(address, "utf8")).toBe("keep");
    await expect(lstat(join(dir, "vapid.json"))).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.skipIf(windows)("端口被占用时保留原始错误并清理 admin.sock", async () => {
  const listen = await fetchSafeListen();
  const relay = new RelayServer({
    dataDir: join(dir, "other"),
    listen,
    publicOrigin: `http://${listen}`,
  });
  await relay.start();
  try {
    expect(await serve(listen).failure()).toContain("EADDRINUSE");
    await expect(lstat(adminAddress(dir))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await relay.close();
  }
});

it.skipIf(windows)("数据格式错误时不覆盖原文件，不留下 admin.sock", async () => {
  const path = join(dir, "relay-data.json");
  await writeFile(path, "{}");
  expect(await serve(await fetchSafeListen()).failure()).toBe("中继数据格式错误");
  expect(await readFile(path, "utf8")).toBe("{}");
  await expect(lstat(adminAddress(dir))).rejects.toMatchObject({ code: "ENOENT" });
});

it.skipIf(windows)("两个进程同时恢复残留 socket 时只有一个取得管理通道", async () => {
  const { first, before, listen } = await runningRelay();
  const other = await fetchSafeListen();
  await first.kill();
  const a = serve(listen),
    b = serve(other);
  const [loser, winner] = await Promise.race([
    a.closed.then(() => [a, b] as const),
    b.closed.then(() => [b, a] as const),
  ]);
  expect(await loser.failure()).toBe("该数据目录已有中继在运行");
  await winner.ready();
  expect(await snapshot()).toEqual(before);
  await winner.stop();
  await expect(lstat(adminAddress(dir))).rejects.toMatchObject({ code: "ENOENT" });
});

it.skipIf(windows)("旧进程退出不删除同一路径上的新管理通道", async () => {
  const { first } = await runningRelay();
  await rename(adminAddress(dir), join(dir, "old.sock"));
  const replacement = serve(await fetchSafeListen());
  await replacement.ready();
  await first.stop();
  await replacement.ready();
  expect((await requestAdmin(dir, { command: "invite list" })).output).toContain("persist");
});
