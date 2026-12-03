import { assert, expect, it } from "vitest";
import { externalQuestionForm } from "../src/external-question.js";
import type { ExternalQuestionAnswer } from "../src/protocol/index.js";

it("maps primitive fields, duplicate titles and enum values by key", () => {
  const form = externalQuestionForm(
    {
      type: "object",
      properties: {
        color: {
          type: "string",
          title: "Choose",
          oneOf: [
            { title: "Same", const: "a" },
            { title: "Same", const: "b" },
          ],
        },
        color_other: { type: "string" },
        colors: {
          type: "array",
          title: "Choose",
          items: {
            anyOf: [
              { const: "r", title: "Red" },
              { const: "b", title: "Blue" },
            ],
          },
        },
        legacy: { type: "array", items: { enum: ["A", "B"] } },
        boolean: { type: "boolean" },
        text: { type: "string", format: "date" },
        size: { type: "number", minimum: 0 },
        count: { type: "integer", maximum: 10 },
        optional: { type: "string", enum: ["X"] },
      },
    },
    "",
  );
  assert(form !== undefined);
  const [color, colors, legacy, boolean, text, size, count, optional] = form.questions;
  expect(color).toMatchObject({
    question: "Choose",
    options: [{ label: "Same (a)" }, { label: "Same (b)" }],
  });
  expect(colors).toMatchObject({ question: "Choose", multiSelect: true, allowText: false });
  expect(legacy?.options).toHaveLength(2);
  expect(boolean).toMatchObject({ options: [{ label: "是" }, { label: "否" }], allowText: false });
  expect([text, size, count].every((item) => item?.options === undefined)).toBe(true);
  expect(optional?.options).toEqual([{ label: "X" }]);
  expect(form.questions.every((item) => item.allowAttachments === false)).toBe(true);
  expect(
    form.reply([
      { selected: ["Same (b)"], text: "custom" },
      { selected: ["Blue", "Red"] },
      { selected: ["B"] },
      { selected: ["否"] },
      { selected: [], text: "2026-12-02" },
      { selected: [], text: "1.5" },
      { selected: [], text: "4" },
      { declined: true },
    ]),
  ).toEqual({
    action: "accept",
    content: {
      color: "b",
      color_other: "custom",
      colors: ["b", "r"],
      legacy: ["B"],
      boolean: false,
      text: "2026-12-02",
      size: 1.5,
      count: 4,
    },
  });
});

it.each<{
  name: string;
  required: string[];
  answers: ExternalQuestionAnswer[];
  content: Record<string, string>;
}>([
  {
    name: "both optional",
    required: [],
    answers: [{ selected: [], text: "Mint" }],
    content: { color_other: "Mint" },
  },
  {
    name: "choice required",
    required: ["color"],
    answers: [{ selected: ["Red"] }, { declined: true }],
    content: { color: "Red" },
  },
  {
    name: "text required",
    required: ["color_other"],
    answers: [{ declined: true }, { selected: [], text: "Mint" }],
    content: { color_other: "Mint" },
  },
  {
    name: "both required",
    required: ["color", "color_other"],
    answers: [{ selected: ["Red"] }, { selected: [], text: "Mint" }],
    content: { color: "Red", color_other: "Mint" },
  },
])(
  "single choice with paired text can be answered in the card ($name)",
  ({ required, answers, content }) => {
    const form = externalQuestionForm(
      {
        properties: {
          color: { type: "string", title: "Color", enum: ["Red", "Blue"] },
          color_other: { type: "string", title: "Other color" },
        },
        required,
      },
      "",
    );
    assert(form !== undefined);
    expect(form.reply(answers)).toEqual({ action: "accept", content });
    expect(form.questions[0]?.options).toEqual([{ label: "Red" }, { label: "Blue" }]);
    if (required.length === 0) {
      expect(form.questions).toHaveLength(1);
      expect(form.questions[0]?.allowText).toBeUndefined();
    } else {
      expect(form.questions).toHaveLength(2);
      expect(form.questions[0]?.allowText).toBe(false);
      expect(form.questions[1]?.question).toBe("Other color");
      expect(form.questions[1]?.options).toBeUndefined();
      expect(form.questions[1]?.allowText).toBeUndefined();
    }
  },
);

it.each([
  { required: [] },
  { required: ["colors"] },
  { required: ["colors_other"] },
  { required: ["colors", "colors_other"] },
])("multi-select with paired text keeps one answerable card ($required)", ({ required }) => {
  const form = externalQuestionForm(
    {
      properties: {
        colors: { type: "array", items: { enum: ["Red", "Blue"] } },
        colors_other: { type: "string" },
      },
      required,
    },
    "",
  );
  assert(form !== undefined);
  expect(form.questions).toHaveLength(1);
  expect(form.questions[0]?.multiSelect).toBe(true);
  expect(form.questions[0]?.allowText).toBeUndefined();
  expect(form.reply([{ selected: ["Red", "Blue"], text: "Mint" }])).toEqual({
    action: "accept",
    content: { colors: ["Red", "Blue"], colors_other: "Mint" },
  });
});

it("retries missing required values and invalid dates or numbers, and declines a skipped required field", () => {
  const form = externalQuestionForm(
    {
      properties: {
        date: { type: "string", format: "date" },
        number: { type: "integer", minimum: 1, maximum: 4 },
      },
      required: ["number"],
    },
    "",
  );
  assert(form !== undefined);
  const date = { selected: [], text: "2026-12-02" };
  for (const text of [undefined, "0", "5", "1.5", "NaN", "Infinity", "0x3"]) {
    expect(form.reply([date, { selected: [], text }])).toEqual({ action: "retry" });
  }
  expect(
    form.reply([
      { ...date, text: "2026-02-30" },
      { selected: [], text: "3" },
    ]),
  ).toEqual({ action: "retry" });
  expect(form.reply([date, { declined: true }])).toEqual({ action: "decline" });
  expect(form.reply([{ declined: true }, { declined: true }])).toEqual({ action: "decline" });
  expect(form.reply([{ declined: true }, { selected: [], text: "3" }])).toEqual({
    action: "accept",
    content: { number: 3 },
  });
});

it("rejects unsupported fields and maps all ten options and five questions", () => {
  expect(externalQuestionForm({ properties: { nested: { type: "object" } } }, "")).toBeUndefined();
  expect(
    externalQuestionForm({ properties: { arr: { type: "array", items: { type: "object" } } } }, ""),
  ).toBeUndefined();
  const form = externalQuestionForm(
    {
      properties: Object.fromEntries(
        Array.from({ length: 5 }, (_, i) => [
          String(i),
          {
            title: "Long title for field " + i,
            type: "string",
            enum: Array.from({ length: 10 }, (_, j) => "Choice " + j),
          },
        ]),
      ),
    },
    "",
  );
  expect(form?.questions).toHaveLength(5);
  expect(form?.questions[0]?.options).toHaveLength(10);
  expect(form?.questions[0]?.question).toBe("Long title for field 0");
});
