import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptDir, "..", "..");

function workspacePackagePaths() {
  const paths = ["package.json"];
  for (const parent of ["packages", "apps"]) {
    const dir = join(repoRoot, parent);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkg = `${parent}/${entry.name}/package.json`;
      if (existsSync(join(repoRoot, pkg))) paths.push(pkg);
    }
  }
  return paths.sort();
}

describe("repository invariants", () => {
  const pkgPaths = workspacePackagePaths();

  it("all root and workspace packages declare license GPL-3.0-only", () => {
    const violations = [];
    for (const rel of pkgPaths) {
      const pkg = JSON.parse(readFileSync(join(repoRoot, rel), "utf8"));
      if (pkg.license !== "GPL-3.0-only") {
        violations.push(`${rel}: license=${String(pkg.license)}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("all dependencies across root and workspaces use exact versions (no ^, ~, *, >, <, latest)", () => {
    const violations = [];
    const floatingRe = /^[\^~><=*]|latest/i;
    for (const rel of pkgPaths) {
      const pkg = JSON.parse(readFileSync(join(repoRoot, rel), "utf8"));
      for (const field of [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
      ]) {
        const deps = pkg[field];
        if (!deps || typeof deps !== "object") continue;
        for (const [name, version] of Object.entries(deps)) {
          if (typeof version !== "string") continue;
          if (version.startsWith("workspace:")) continue;
          if (floatingRe.test(version)) {
            violations.push(`${rel} ${field}.${name}=${version}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("apps/cli has zero third-party runtime dependencies (workspace @nocturne/* only)", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "apps/cli/package.json"), "utf8"));
    const thirdParty = Object.keys(pkg.dependencies ?? {}).filter(
      (name) => !name.startsWith("@nocturne/"),
    );
    expect(thirdParty).toEqual([]);
  });

  it("archive timestamp selector enforces font-variant-numeric: tabular-nums", () => {
    const css = readFileSync(join(repoRoot, "apps/desktop/src/archive.css"), "utf8");
    const block = /\.archive-when\s*\{([^}]*)\}/.exec(css);
    expect(block, ".archive-when rule must exist in apps/desktop/src/archive.css").not.toBeNull();
    expect(block?.[1]).toMatch(/font-variant-numeric\s*:\s*tabular-nums/);
  });
});
