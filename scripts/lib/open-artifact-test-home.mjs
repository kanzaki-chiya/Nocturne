import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** @param {import("vitest/node").TestProject} project */
export default async function setup(project) {
  const root = await mkdtemp(join(tmpdir(), "nct-artifacts-"));
  for (const prefix of ["OPEN_ARTIFACTS", "OPEN_ARTIFACT"]) {
    Object.assign(project.config.env, {
      [`${prefix}_HOME`]: join(root, "home"),
      [`${prefix}_HOME_WORKSPACE`]: join(root, "workspace"),
      [`${prefix}_PORT`]: "0",
      [`${prefix}_BROWSER`]: "none",
      [`${prefix}_DESKTOP_LAUNCH`]: "off",
      [`${prefix}_RUNTIME_UPDATE`]: "off",
    });
  }
  return async () => rm(root, { recursive: true, force: true, maxRetries: 5 });
}
