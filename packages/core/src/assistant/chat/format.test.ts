import { describe, expect, it } from "vitest";

import { approvalText, parseAnswer, parseApproval } from "./cards.js";
import { plainText, splitText, visibleText } from "./format.js";
import { createChatHttp, parseJson } from "./http.js";

const NO_TITLES = new Map<string, string>();

describe("要批准的内容", () => {
  it("不同的内容一定显示成不同的样子", () => {
    const samples = [
      "a b",
      "a\u00a0b",
      "a\u3000b",
      "a\tb",
      "a\nb",
      "a\r\nb",
      "a↵\nb",
      "a\u202eb",
      "a⟨U+202E⟩b",
      "a\u200bb",
      "ab",
      "a\u{e0041}b",
      "a\u2028b",
      "a\ufe0fb",
    ];
    const shown = samples.map(visibleText);
    expect(new Set(shown).size).toBe(samples.length);
    for (const value of shown) expect(value).toMatch(/^[\x20-\x7e⟨⟩↵\n]*$/);
  });

  it("每一项都写出来，会话操作写明是哪个会话", () => {
    const { numbered, markdown } = approvalText(
      [
        { kind: "session", target: "send:s1", detail: "继续处理" },
        { kind: "edit", target: "a.txt", resolved: "C:/real/a.txt" },
      ],
      new Map([["s1", "周报"]]),
    );
    expect(numbered).toBe(
      "发送到会话「周报」：\n继续处理\n\n修改文件：\na.txt → C:/real/a.txt\n\n1 允许一次\n2 拒绝",
    );
    expect(markdown).toContain("```\n周报\n继续处理\n```");
  });

  it("内容能跳出代码块时不用按钮卡片", () => {
    expect(
      approvalText([{ kind: "shell", target: "echo ```" }], NO_TITLES).markdown,
    ).toBeUndefined();
  });
});

describe("答复", () => {
  it("只认单独的 1 和 2，全角也算", () => {
    expect(["1", " 2 ", "１", "1 好", "允许", "11", ""].map(parseApproval)).toEqual([
      true,
      false,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("按编号或文字回答问题", () => {
    const options = [{ label: "甲" }, { label: "乙" }, { label: "丙" }];
    const single = { question: "选", options };
    const multiple = { ...single, multiSelect: true };
    expect(parseAnswer(single, "２")).toEqual({ selected: ["乙"] });
    expect(parseAnswer(single, "1 2")).toHaveProperty("error");
    expect(parseAnswer(single, "0")).toHaveProperty("error");
    expect(parseAnswer(multiple, "3、1，3")).toEqual({ selected: ["丙", "甲"] });
    expect(parseAnswer(single, "都不要")).toEqual({ selected: [], text: "都不要" });
    expect(parseAnswer({ question: "几点" }, "8")).toEqual({ selected: [], text: "8" });
  });
});

describe("回复正文", () => {
  it("去掉 Markdown 语法，代码原样保留", () => {
    expect(
      plainText(
        "# 标题\n**重点** 和 *次要*，见 [文档](https://a.example/x)\n\n```sh\necho **a**\n```\n- [会话](nocturne:session/1) `a*b*c`\n2 * 3 * 4",
      ),
    ).toBe(
      "标题\n重点 和 次要，见 文档 https://a.example/x\n\necho **a**\n- 会话 a*b*c\n2 * 3 * 4",
    );
  });

  it("拆开后每段不超长，内容不丢，代码块两边补齐", () => {
    const code = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
    const parts = splitText(`前言\n\n\`\`\`js\n${code}\n\`\`\`\n\n结尾`, 120, true);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(120);
      expect((part.match(/```/g) ?? []).length % 2).toBe(0);
    }
    for (let i = 0; i < 40; i++) expect(parts.join("\n")).toMatch(new RegExp(`line ${i}$`, "m"));
    // 不拆开表情
    expect(splitText("😀".repeat(5), 3)).toEqual(["😀", "😀", "😀", "😀", "😀"]);
  });
});

describe("连接的地址", () => {
  const { trusted } = createChatHttp(["weixin.qq.com"]);
  it("只连平台自己的域名", () => {
    expect(trusted("https://ilinkai.weixin.qq.com/a").host).toBe("ilinkai.weixin.qq.com");
    for (const address of [
      "http://ilinkai.weixin.qq.com",
      "https://weixin.qq.com.example.net",
      "https://notweixin.qq.com",
      "https://user@ilinkai.weixin.qq.com",
      "https://ilinkai.weixin.qq.com:8443",
      "https://127.0.0.1",
      "file:///c:/x",
      "",
    ])
      expect(() => trusted(address), address).toThrow("untrusted_host");
  });

  it("超过安全整数的编号保留原文", () => {
    expect(parseJson('{"a":9007199254740993,"b":1,"c":1.5}')).toEqual({
      a: "9007199254740993",
      b: 1,
      c: 1.5,
    });
  });
});
