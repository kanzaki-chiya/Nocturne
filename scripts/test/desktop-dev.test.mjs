import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { IMAGE_WASM_FILES } from "../lib/image-wasm.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const tauriDir = "apps/desktop/src-tauri";
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const tauri = JSON.parse(readFileSync(join(root, tauriDir, "tauri.conf.json"), "utf8"));

const generatedResources = new Map([
  ["resources/nctrn.mjs", "bundle-nctrn.mjs"],
  ["resources/image-worker.mjs", "bundle-nctrn.mjs"],
  ["resources/code-worker.mjs", "bundle-nctrn.mjs"],
  ["resources/search-worker.mjs", "bundle-nctrn.mjs"],
  ...IMAGE_WASM_FILES.map(([file]) => [`resources/wasm/${file}`, "bundle-nctrn.mjs"]),
  ["resources/plugins/", "bundle-nctrn.mjs"],
  ["resources/open-artifact-runtime/", "bundle-nctrn.mjs"],
  ["resources/node/node.exe", "fetch-node.mjs"],
  ["resources/node/LICENSE", "fetch-node.mjs"],
  ["resources/computer/", "fetch-computer.mjs"],
  ["resources/browser-host/nocturne-browser-host.exe", "build-browser-host.mjs"],
]);

it("regenerates bundled resources before preparing Node and starting desktop dev", () => {
  expect(manifest.scripts["desktop:dev"].split(/\s*&&\s*/)).toEqual([
    "node scripts/bundle-nctrn.mjs",
    "node scripts/fetch-node.mjs",
    "node scripts/build-browser-host.mjs",
    "pnpm --filter @nocturne/desktop dev",
  ]);
});

it.each(Object.keys(tauri.bundle.resources))("has a source for Tauri resource %s", (source) => {
  const path = `${tauriDir}/${source}`;
  const gitOptions = { cwd: root, encoding: "utf8" };
  const committed = execFileSync(
    "git",
    ["ls-tree", "-r", "--name-only", "HEAD", "--", path],
    gitOptions,
  );
  if (committed.trim()) return;

  expect(generatedResources.has(source), `No generator for ${source}`).toBe(true);
  const ignored = execFileSync("git", ["check-ignore", "--verbose", "--", path], gitOptions);
  expect(ignored).toMatch(/^\.gitignore:\d+:[^!]/);

  if (generatedResources.get(source) === "fetch-computer.mjs") {
    expect(tauri.build.beforeDevCommand.split(/\s*&&\s*/)[0]).toBe(
      "node ../../scripts/fetch-computer.mjs",
    );
  }
});
