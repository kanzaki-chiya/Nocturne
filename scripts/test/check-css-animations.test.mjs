import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { checkCssAnimations } from "../check-css-animations.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptDir, "..", "..");

describe("check-css-animations", () => {
  const dirs = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("apps/desktop/src 中所有 infinite 动画的关键帧只改合成器属性", () => {
    const res = checkCssAnimations({ srcDir: join(repoRoot, "apps", "desktop", "src") });
    expect(res.violations).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.infiniteNames).toContain("nct-shimmer-band");
    expect(res.infiniteNames).toContain("nct-shimmer-text");
  });

  it("检出 infinite 动画在关键帧中修改 background-position 或其他非白名单属性", () => {
    const srcDir = mkdtempSync(join(tmpdir(), "nctrn-cssanim-"));
    dirs.push(srcDir);

    writeFileSync(
      join(srcDir, "defs.css"),
      [
        "@media (prefers-reduced-motion: no-preference) {",
        "  @keyframes bad-shimmer {",
        "    from { background-position: 100% 0; }",
        "    to { background-position: 0 0; }",
        "  }",
        "}",
        "@keyframes bad-width {",
        "  from { width: 10px; opacity: 0.5; }",
        "  to { width: 20px; opacity: 1; }",
        "}",
        "@keyframes once-layout {",
        "  from { height: 0; background-color: var(--a-bg); }",
        "  to { height: 24px; }",
        "}",
        "@keyframes good-all {",
        "  from { transform: translateX(-80%); translate: 0 0; scale: 1; rotate: 0deg; opacity: 0.4; filter: brightness(1); }",
        "  to { transform: translateX(80%); translate: 4px 0; scale: 1.02; rotate: 1turn; opacity: 1; filter: brightness(1.1); }",
        "}",
      ].join("\n"),
    );

    writeFileSync(
      join(srcDir, "use.css"),
      [
        "/* 注释里的 animation: once-layout 1s infinite 不算 */",
        ".a { animation: bad-shimmer var(--shimmer-cycle) linear infinite; }",
        ".b { animation-name: good-all, bad-width; animation-iteration-count: 1, infinite; }",
        ".c { animation: once-layout 200ms cubic-bezier(0.2, 0.8, 0.3, 1) forwards; }",
        ".d { animation: good-all 1s linear infinite; }",
      ].join("\n"),
    );

    const res = checkCssAnimations({ srcDir });
    expect(res.ok).toBe(false);
    expect(res.violations).toEqual([
      {
        file: "defs.css",
        line: 3,
        keyframe: "bad-shimmer",
        property: "background-position",
        usedAt: ["use.css:2"],
      },
      {
        file: "defs.css",
        line: 4,
        keyframe: "bad-shimmer",
        property: "background-position",
        usedAt: ["use.css:2"],
      },
      {
        file: "defs.css",
        line: 8,
        keyframe: "bad-width",
        property: "width",
        usedAt: ["use.css:3"],
      },
      {
        file: "defs.css",
        line: 9,
        keyframe: "bad-width",
        property: "width",
        usedAt: ["use.css:3"],
      },
    ]);
  });
});
