import { describe, expect, it } from "vitest";
import type { ToolEntry } from "@nocturne/core/protocol";

import { summarizeToolInput } from "../src/format.js";
import { layoutEntry } from "../src/lines.js";
import { toolDisplayName } from "../src/text-format-ensemble.js";
import { suiteToolLabel } from "../src/text-format-suite.js";

describe("TUI 用户浏览器工具展示", () => {
  it("toolDisplayName 按 site 主体显示 Chrome / Edge / 浏览器，suiteToolLabel 显示浏览器", () => {
    expect(
      toolDisplayName("mcp__user_browser__open", [
        { kind: "site", target: "acme.feishu.cn", browser: "chrome" },
      ]),
    ).toBe("Chrome");
    expect(
      toolDisplayName("mcp__user_browser__click", [
        { kind: "site", target: "github.com", browser: "edge" },
      ]),
    ).toBe("Edge");
    expect(
      toolDisplayName("mcp__user_browser__open", [{ kind: "site", target: "github.com" }]),
    ).toBe("浏览器");
    expect(toolDisplayName("mcp__user_browser__list_tabs")).toBe("浏览器");
    expect(suiteToolLabel("mcp__user_browser__open")).toBe("浏览器");
  });

  it("summarizeToolInput 与 layoutEntry 按动作和主机名渲染，无主机名只显示动作", () => {
    expect(
      summarizeToolInput(
        "mcp__user_browser__open",
        { url: "https://acme.feishu.cn/a" },
        undefined,
        [{ kind: "site", target: "acme.feishu.cn", browser: "chrome" }],
      ),
    ).toBe("open · acme.feishu.cn");
    expect(summarizeToolInput("mcp__user_browser__list_tabs", {}, undefined, [])).toBe("list_tabs");
    expect(summarizeToolInput("mcp__user_browser__close_tab", { tabId: "t1" }, undefined, [])).toBe(
      "close_tab",
    );

    const openEntry: ToolEntry = {
      kind: "tool",
      key: "t:1",
      seq: 1,
      turnId: "turn1",
      callId: "c1",
      name: "mcp__user_browser__open",
      status: "ok",
      input: { url: "https://acme.feishu.cn/docx/1" },
      subjects: [{ kind: "site", target: "acme.feishu.cn", browser: "chrome" }],
      permission: undefined,
      resolution: undefined,
      liveOutput: "",
      result: {
        status: "ok",
        modelContent: "",
        output: undefined,
        error: undefined,
        truncated: false,
        spillPath: undefined,
        durationMs: 200,
      },
    };
    const lines = layoutEntry(openEntry, 100, false);
    expect(lines.map((l) => l.text).join("\n")).toContain("Chrome open • acme.feishu.cn");
  });
});
