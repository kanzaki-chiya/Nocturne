import { describe, expect, it } from "vitest";
import { isHiddenToolResult } from "./index.js";

describe("isHiddenToolResult", () => {
  it.each([
    "file_not_found",
    "not_read",
    "stale_file",
    "invalid_input",
    "no_match",
    "unknown_tool",
    "not_unique",
    "is_directory",
    "invalid_argument",
    "binary_file",
  ])("hides a completed error with code %s", (code) => {
    expect(isHiddenToolResult("error", code)).toBe(true);
  });

  it.each([
    "timeout",
    "tool_error",
    "tool_failed",
    "http_error",
    "permission_denied",
    "future_code",
  ])("shows a completed error with code %s", (code) =>
    expect(isHiddenToolResult("error", code)).toBe(false),
  );

  it.each(["running", "ok", "awaiting_permission", "cancelled", "interrupted"] as const)(
    "shows a %s tool even if an error code is present",
    (status) => {
      expect(isHiddenToolResult(status, "not_read")).toBe(false);
      expect(isHiddenToolResult(status, "other_worktree")).toBe(false);
    },
  );

  it("requires the corresponding status and code", () => {
    expect(isHiddenToolResult("denied", "other_worktree")).toBe(true);
    expect(isHiddenToolResult("denied", "permission_denied")).toBe(false);
    expect(isHiddenToolResult("denied", "not_read")).toBe(false);
    expect(isHiddenToolResult("error", "other_worktree")).toBe(false);
    expect(isHiddenToolResult("error", undefined)).toBe(false);
  });
});
