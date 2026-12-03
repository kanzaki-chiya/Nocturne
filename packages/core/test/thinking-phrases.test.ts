import { expect, it } from "vitest";
import {
  REPLY_PHRASES,
  replyPhrase,
  THINKING_PHRASES,
  THINKING_PHRASE_INTERVAL_MS,
  thinkingPhrase,
} from "../src/protocol/index.js";

it("回复文案前四秒固定，随后按顺序循环并跳过首句", () => {
  const phrases = [
    "回复中",
    "撰写回复",
    "组织语言",
    "整理要点",
    "落笔成文",
    "斟酌措辞",
    "补充细节",
    "安排段落",
  ];
  expect(REPLY_PHRASES).toEqual(phrases);
  expect(replyPhrase(undefined, 99999)).toBe("回复中");
  expect(replyPhrase(100, 4099)).toBe("回复中");
  expect(Array.from({ length: 10 }, (_, i) => replyPhrase(100, 100 + i * 4000))).toEqual([
    ...phrases,
    "撰写回复",
    "组织语言",
  ]);
});

it("开头与 startedMs 未定义时返回第 1 条「思考中」", () => {
  expect(THINKING_PHRASES[0]).toBe("思考中");
  expect(THINKING_PHRASES).toHaveLength(12);
  expect(thinkingPhrase(undefined, 0)).toBe("思考中");
  expect(thinkingPhrase(undefined, 99_999)).toBe("思考中");
  expect(thinkingPhrase(1000, 1000)).toBe("思考中");
  expect(thinkingPhrase(1000, 1000 + THINKING_PHRASE_INTERVAL_MS - 1)).toBe("思考中");
  expect(thinkingPhrase(5000, 3000)).toBe("思考中");
});

it("按间隔依次轮换，循环时跳过第 1 条", () => {
  const started = 10_000;
  for (let i = 1; i < THINKING_PHRASES.length; i += 1) {
    expect(thinkingPhrase(started, started + i * THINKING_PHRASE_INTERVAL_MS)).toBe(
      THINKING_PHRASES[i],
    );
  }
  const wrappedStep = THINKING_PHRASES.length;
  expect(thinkingPhrase(started, started + wrappedStep * THINKING_PHRASE_INTERVAL_MS)).toBe(
    THINKING_PHRASES[1],
  );
  expect(thinkingPhrase(started, started + (wrappedStep + 1) * THINKING_PHRASE_INTERVAL_MS)).toBe(
    THINKING_PHRASES[2],
  );
});
