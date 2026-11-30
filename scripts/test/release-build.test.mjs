import { expect, it } from "vitest";
import {
  buildLatestManifest,
  buildMacReleasePlatforms,
  macReleaseNames,
} from "../release-build.mjs";

it("names universal macOS release assets and keeps Tauri's app name", () => {
  expect(macReleaseNames("Nocturne", "1.2.3-rc.1")).toEqual({
    app: "Nocturne.app",
    dmg: "Nocturne_1.2.3-rc.1_universal.dmg",
    archive: "Nocturne_1.2.3-rc.1_universal.app.tar.gz",
  });
});

it("points both macOS updater keys at the same signed universal archive", () => {
  const archive = "Nocturne_1.2.3_universal.app.tar.gz";
  const entry = {
    signature: "mac-signature",
    url: `https://github.com/kanzaki-chiya/Nocturne/releases/download/v1.2.3/${archive}`,
  };
  expect(buildMacReleasePlatforms("1.2.3", archive, "mac-signature")).toEqual({
    version: "1.2.3",
    platforms: { "darwin-aarch64": entry, "darwin-x86_64": entry },
  });
  expect(() => buildMacReleasePlatforms("1.2.3", archive, "")).toThrow("更新签名为空");
});

it("keeps the Windows updater manifest pointed at the x64 NSIS installer", () => {
  const version = "1.2.3";
  expect(
    buildLatestManifest({
      version,
      signature: "win-signature",
      setupName: "Nocturne_1.2.3_x64-setup.exe",
      changelogText: "## 1.2.3\n\n- Release notes\n",
      pubDate: "2026-11-30T00:00:00.000Z",
    }).platforms,
  ).toEqual({
    "windows-x86_64": {
      signature: "win-signature",
      url: "https://github.com/kanzaki-chiya/Nocturne/releases/download/v1.2.3/Nocturne_1.2.3_x64-setup.exe",
    },
  });
});
