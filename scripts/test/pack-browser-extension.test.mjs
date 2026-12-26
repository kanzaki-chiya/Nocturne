import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { listZipEntries, packBrowserExtension } from "../pack-browser-extension.mjs";

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("pack-browser-extension", () => {
  it("构建并打出 Chrome 和 Edge 两个干净、可复现的商店 zip", () => {
    const out1 = mkdtempSync(join(tmpdir(), "nocturne-ext-zip-1-"));
    const out2 = mkdtempSync(join(tmpdir(), "nocturne-ext-zip-2-"));
    dirs.push(out1, out2);

    const first = packBrowserExtension({ out: out1 });
    const second = packBrowserExtension({ out: out2, skipBuild: true });

    for (const target of ["chrome", "edge"]) {
      const zipPath = first[target];
      const entries = listZipEntries(readFileSync(zipPath));
      const names = entries.map((e) => e.name);
      expect(names).toContain("manifest.json");
      expect(names).toContain("background.js");
      expect(names).toContain("icon-32.png");
      expect(names).toContain("icon-128.png");
      for (const name of names) {
        expect(name).not.toMatch(/\.map$/u);
        expect(name).not.toMatch(/\.test\./u);
        expect(name).not.toContain("/");
      }
      const manifest = JSON.parse(
        entries.find((e) => e.name === "manifest.json").content.toString("utf8"),
      );
      expect(manifest.manifest_version).toBe(3);
      expect(manifest.key).toBeUndefined();
      const bg = entries.find((e) => e.name === "background.js").content.toString("utf8");
      expect(bg).not.toMatch(/sourceMappingURL/u);
      expect(bg).not.toMatch(/[A-Za-z]:\\\\|\/Users\/|\/home\//u);

      // 同一份源码打两次，内容完全相同
      const sha1 = createHash("sha256").update(readFileSync(first[target])).digest("hex");
      const sha2 = createHash("sha256").update(readFileSync(second[target])).digest("hex");
      expect(sha1).toBe(sha2);
    }
  });
});
