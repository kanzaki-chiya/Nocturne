import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "@nocturne/core";
import type { ToolCallResult } from "@openartifactsai/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { createOpenArtifactTools, type OpenArtifactToolBackend } from "../src/tools.js";

const id = "art_testpage01";
const url = `open-artifact://artifact/${id}`;
const typeUrl = "open-artifact://type/page";
const notice = "External dependencies in this Page artifact";
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function makeFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "nct-oa-deps-"));
  tempDirs.push(dir);
  return dir;
}

function runArtifact(
  result: ToolCallResult,
  args: Record<string, unknown> = { action: "publish", type_url: typeUrl, open: "never" },
  findArtifact?: OpenArtifactToolBackend["findArtifact"],
) {
  const tool = createOpenArtifactTools(
    {
      callTool: async () => result,
      knownArtifacts: new Map(),
      ...(findArtifact && { findArtifact }),
    },
    { mainSession: true },
  ).find((entry) => entry.name === "Artifact");
  if (!tool) throw new Error("Artifact tool unavailable");
  return tool.execute(args, {
    sessionId: "session",
    cwd: tmpdir(),
    signal: new AbortController().signal,
  } as ToolContext);
}

it("appends the import map and referenced resources to modelContent only", async () => {
  const root = await makeFolder();
  await writeFile(
    join(root, "index.html"),
    `<script type="importmap">{"imports": {
      "three": "https://cdn.example.test/three.module.js",
      "three/addons/": "https://cdn.example.test/addons/"
    }}</script>
    <script type="module">import { x } from "three/addons/x.js";</script>
    <link rel="stylesheet" href="https://cdn.example.test/page.css">
    <style>@font-face { src: url('https://cdn.example.test/font.woff2') }</style>
    <img src="//cdn.example.test/art.png">`,
  );
  const raw = { url, root, file_path: root, type_url: typeUrl, instructions: "Write index.html." };
  const result = await runArtifact({ ...raw, view_url: "http://127.0.0.1:4100/a/art_page" });
  expect(result.status).toBe("ok");
  expect(result.output).toEqual(raw);
  expect(result.modelContent.slice(JSON.stringify(raw, null, 2).length)).toContain(`\n\n${notice}`);
  for (const address of [
    "https://cdn.example.test/three.module.js",
    "https://cdn.example.test/addons/",
    "https://cdn.example.test/addons/x.js",
    "https://cdn.example.test/page.css",
    "https://cdn.example.test/font.woff2",
    "//cdn.example.test/art.png",
  ]) {
    expect(result.modelContent).toContain(`"index.html": "${address}"`);
  }
  expect(result.modelContent).toContain("relative paths");
  expect(result.modelContent).toContain("license notices");
});

it("keeps import results intact except for local addresses and appends the advisory only to model text", async () => {
  const root = await makeFolder();
  await writeFile(join(root, "index.html"), '<img src="https://example.test/photo.jpg">');
  const record = {
    url: `open-artifacts://artifact/${id}`,
    type_url: "open-artifacts://type/page",
    root,
  };
  const result = await runArtifact(
    { ...record, view_url: "http://localhost:4100/a/art_page" },
    { action: "import", source: "https://example.test/page" },
  );
  expect(result.output).toEqual(record);
  expect(result.artifact).toMatchObject({ id, url, type: "page" });
  expect(result.modelContent).toContain(notice);
  expect(result.modelContent).not.toContain("localhost");
});

it("looks up an existing artifact with a publish result that only has its URL", async () => {
  const root = await makeFolder();
  await writeFile(join(root, "index.html"), '<script src="//cdn.example.test/module.js"></script>');
  const raw = { url, written: [{ path: "index.html" }] };
  const findArtifact = vi.fn(async () => ({ type: "page", root }));
  const result = await runArtifact(raw, { action: "publish", url, files: {} }, findArtifact);
  expect(result.output).toEqual(raw);
  expect(result.modelContent).toContain('"index.html": "//cdn.example.test/module.js"');
  expect(findArtifact).toHaveBeenCalledWith(id, expect.any(AbortSignal));
});

it("scans nested HTML, CSS and JS with static syntax and import-map scope precedence", async () => {
  const root = await makeFolder();
  await mkdir(join(root, "assets"));
  await writeFile(
    join(root, "index.html"),
    `<link rel="preload" href="http://example.test/font.woff2">
    <link rel="modulepreload" href="//example.test/preload.js">
    <link rel="shortcut icon" href="//example.test/favicon.ico">
    <link rel="manifest" href="//example.test/app.webmanifest">
    <div style="background-image: url(//example.test/bg.png)"></div>
    <video src="//example.test/video.mp4" poster="//example.test/poster.png">
    <source srcset="data:image/png;base64,abc 1x, //example.test/photo.png 2x">
    <track src="//example.test/subs.vtt"></video><audio src="//example.test/audio.mp3"></audio>
    <script type="importmap">{"imports":{"lib/":"//example.test/lib/"},
      "scopes":{"./assets/":{"lib/":"https://example.test/scoped/"}}}</script>
    <script type="module" src="./assets/main.js"></script>`,
  );
  await writeFile(
    join(root, "assets", "main.js"),
    `import './other.mjs';
    export * from 'https://example.test/export.js';
    import('https://example.test/dynamic.js');
    import 'lib/main.js';
    // import "https://ignored.example/comment.js";
    const str = 'import "https://ignored.example/string.js"';`,
  );
  await writeFile(join(root, "assets", "other.mjs"), 'import "lib/other.js";');
  await writeFile(
    join(root, "assets", "page.css"),
    `@import "https://example.test/reset.css";
    @import url(//example.test/theme.css) screen;
    body { background: url(https://example.test/texture.png); }
    /* div { background: url(https://ignored.example/comment.png); } */`,
  );
  const result = await runArtifact({ url, type_url: typeUrl, root });
  for (const fileAndAddress of [
    '"index.html": "http://example.test/font.woff2"',
    '"index.html": "//example.test/preload.js"',
    '"index.html": "//example.test/favicon.ico"',
    '"index.html": "//example.test/app.webmanifest"',
    '"index.html": "//example.test/bg.png"',
    '"index.html": "//example.test/video.mp4"',
    '"index.html": "//example.test/poster.png"',
    '"index.html": "//example.test/photo.png"',
    '"index.html": "//example.test/subs.vtt"',
    '"index.html": "//example.test/audio.mp3"',
    '"assets/main.js": "https://example.test/export.js"',
    '"assets/main.js": "https://example.test/dynamic.js"',
    '"assets/main.js": "https://example.test/scoped/main.js"',
    '"assets/other.mjs": "https://example.test/scoped/other.js"',
    '"assets/page.css": "https://example.test/reset.css"',
    '"assets/page.css": "//example.test/theme.css"',
    '"assets/page.css": "https://example.test/texture.png"',
  ]) {
    expect(result.modelContent).toContain(fileAndAddress);
  }
  expect(result.modelContent).not.toContain("ignored.example");
});

it("leaves a page with only local assets, navigations or runtime requests unchanged", async () => {
  const root = await makeFolder();
  await writeFile(
    join(root, "index.html"),
    `<script src="./app.js"></script><img src="data:image/png;base64,abc">
    <img srcset="./small.png 1x, ./large.png 2x"><img src="blob:http://example.test/id">
    <a href="https://example.test/site">Go</a><form action="https://example.test/post"></form>
    <style>use { filter: url(#local) }</style>
    <script type="module">fetch("https://example.test/data");</script>
    <!-- <script src="https://example.test/comment.js"></script> -->`,
  );
  for (const dir of [".cache", "_blobs", "db", "history"]) {
    await mkdir(join(root, dir));
    await writeFile(join(root, dir, "ignored.js"), 'import "//example.test/ignored.js";');
  }
  const raw = { url, type_url: typeUrl, root };
  expect(await runArtifact(raw)).toEqual({
    status: "ok",
    modelContent: JSON.stringify(raw, null, 2),
    output: raw,
    artifact: { url, id, title: id, type: "page" },
  });
});

it("leaves non-page results and unavailable folders unchanged", async () => {
  const root = await makeFolder();
  await writeFile(join(root, "index.html"), '<img src="https://example.test/image.png">');
  for (const raw of [
    { url, type: "design", root },
    { url, type: "page" },
    { url, type: "page", root: join(root, "missing") },
  ]) {
    expect(await runArtifact(raw, { action: "read", url })).toEqual({
      status: "ok",
      modelContent: JSON.stringify(raw, null, 2),
      output: raw,
      artifact: { url, id, title: id, type: raw.type },
    });
  }
});

it("reports skipped files and the total when reaching scan and display limits", async () => {
  const root = await makeFolder();
  await writeFile(
    join(root, "index.html"),
    Array.from({ length: 26 }, (_, i) => `<img src="//example.test/img${i}.png">`).join(""),
  );
  await writeFile(join(root, "oversize.js"), " ".repeat(2 * 1024 * 1024 + 1));
  for (let i = 0; i < 5; i++) {
    await writeFile(join(root, `part-${i}.css`), " ".repeat(2 * 1024 * 1024));
  }
  const result = await runArtifact({ url, type_url: typeUrl, root });
  expect(result.modelContent).toContain('"oversize.js" (over the per-file byte limit)');
  expect(result.modelContent).toContain('"part-4.css" (over the total byte limit)');
  expect(result.modelContent.match(/"index\.html": "\/\/example\.test\//g)).toHaveLength(20);
  expect(result.modelContent).toContain("Showing 20 of 26 external dependencies");
});

it("does not follow a symlink outside the artifact folder or a linked root", async () => {
  const root = await makeFolder();
  const outside = await makeFolder();
  await writeFile(join(outside, "index.html"), '<img src="https://example.test/outside.png">');
  await symlink(outside, join(root, "linked-dir"), "junction");
  for (const folder of [root, join(root, "linked-dir")]) {
    const raw = { url, type_url: typeUrl, root: folder };
    const result = await runArtifact(raw);
    expect(result.modelContent).toBe(JSON.stringify(raw, null, 2));
  }
});
