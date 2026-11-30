import { expect, it } from "vitest";
import { hasUniversalMacArchitectures, nodePackagePlatforms } from "../fetch-node.mjs";

it.each(["arm64", "x64"])("selects both macOS Node archives on a %s host", (arch) => {
  expect(nodePackagePlatforms("darwin", arch)).toEqual(["darwin-arm64", "darwin-x64"]);
});

it("selects the existing Windows x64 archive and rejects unsupported platforms", () => {
  expect(nodePackagePlatforms("win32", "x64")).toEqual(["win32-x64"]);
  expect(() => nodePackagePlatforms("win32", "arm64")).toThrow("win32-arm64");
  expect(() => nodePackagePlatforms("linux", "x64")).toThrow("linux-x64");
});

it("accepts only Mach-O architecture output containing both required slices", () => {
  expect(hasUniversalMacArchitectures("x86_64 arm64\n")).toBe(true);
  expect(hasUniversalMacArchitectures("arm64\t x86_64 ")).toBe(true);
  expect(hasUniversalMacArchitectures("arm64")).toBe(false);
  expect(hasUniversalMacArchitectures("x86_64")).toBe(false);
  expect(hasUniversalMacArchitectures("x86_64h arm64e")).toBe(false);
});
