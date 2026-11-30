import { expect, it } from "vitest";
import { mergeReleasePlatforms } from "../merge-release-platform.mjs";

const latest = {
  version: "1.2.3",
  notes: "notes",
  changelog: [{ version: "1.2.3" }],
  pub_date: "date",
  platforms: { "windows-x86_64": { url: "setup.exe", signature: "win" } },
};
const mac = { url: "app.tar.gz", signature: "mac" };
const addition = { version: "1.2.3", platforms: { "darwin-aarch64": mac, "darwin-x86_64": mac } };

it("merges both macOS entries while preserving Windows and release metadata", () => {
  expect(mergeReleasePlatforms(latest, addition)).toEqual({
    ...latest,
    platforms: { ...latest.platforms, "darwin-aarch64": mac, "darwin-x86_64": mac },
  });
  expect(Object.keys(latest.platforms)).toEqual(["windows-x86_64"]);
});

it("rejects platform entries for another version", () => {
  expect(() => mergeReleasePlatforms(latest, { ...addition, version: "1.2.2" })).toThrow("版本");
});

it("rejects an empty platform map or a missing field in either entry", () => {
  expect(() => mergeReleasePlatforms(latest, { ...addition, platforms: {} })).toThrow("条目不完整");
  expect(() =>
    mergeReleasePlatforms(latest, {
      ...addition,
      platforms: { ...addition.platforms, "darwin-x86_64": { url: mac.url } },
    }),
  ).toThrow("条目不完整：darwin-x86_64");
  expect(() =>
    mergeReleasePlatforms(latest, {
      ...addition,
      platforms: { ...addition.platforms, "darwin-aarch64": { signature: mac.signature } },
    }),
  ).toThrow("条目不完整：darwin-aarch64");
});
