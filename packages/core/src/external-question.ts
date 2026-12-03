import { z } from "zod";
import type { ExternalQuestionAnswer, QuestionItem, QuestionOption } from "./protocol/index.js";
import type { ExternalSessionElicitationReply } from "./tools/types.js";

type FormValue = string | number | boolean | string[];
type FieldSchema = Record<string, unknown>;

interface Field {
  key: string;
  schema: FieldSchema;
  required: boolean;
  question: QuestionItem;
  choices?: Map<string, string | boolean>;
  other?: { key: string; schema: FieldSchema; required: boolean };
}

type FormReply = { action: "retry" } | ExternalSessionElicitationReply;

function record(value: unknown): FieldSchema | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as FieldSchema)
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function readChoices(schema: FieldSchema, multi: boolean) {
  const alternatives = schema[multi ? "anyOf" : "oneOf"];
  const items = alternatives ?? schema.enum;
  if (!Array.isArray(items) || items.length === 0) return undefined;
  const choices = new Map<string, string>();
  for (const item of items as unknown[]) {
    const entry = record(item);
    const val = alternatives === undefined ? item : entry?.const;
    if (typeof val !== "string") return undefined;
    if (!choices.has(val)) choices.set(val, text(entry?.title) ?? text(val) ?? '""');
  }
  const titles = [...choices.values()];
  const options: QuestionOption[] = [];
  const byLabel = new Map<string, string>();
  for (const [value, title] of choices) {
    const base =
      titles.filter((item) => item === title).length > 1 ? title + " (" + value + ")" : title;
    let label = base;
    let suffix = 2;
    while (byLabel.has(label)) label = base + " (" + String(suffix++) + ")";
    options.push({ label });
    byLabel.set(label, value);
  }
  return { options, choices: byLabel };
}

function isPlainString(schema: FieldSchema | undefined): boolean {
  return schema?.type === "string" && schema.oneOf === undefined && schema.enum === undefined;
}

function toField(key: string, schema: FieldSchema, message: string): Field | undefined {
  const title = text(schema.title);
  const questionText = text(schema.description) ?? title ?? (message || key);
  const question: QuestionItem = { question: questionText, allowAttachments: false };
  if (title !== undefined && title !== questionText && Array.from(title).length <= 12)
    question.header = title;
  const field: Field = { key, schema, required: false, question };
  if (isPlainString(schema) || schema.type === "number" || schema.type === "integer") return field;
  if (schema.type === "boolean") {
    field.choices = new Map([
      ["是", true],
      ["否", false],
    ]);
    question.options = [...field.choices.keys()].map((label) => ({ label }));
    question.allowText = false;
    return field;
  }
  const multi = schema.type === "array";
  const source = multi ? record(schema.items) : schema.type === "string" ? schema : undefined;
  if (source === undefined) return undefined;
  const mapped = readChoices(source, multi);
  if (mapped === undefined) return undefined;
  field.choices = mapped.choices;
  question.options = mapped.options;
  question.allowText = false;
  if (multi) question.multiSelect = true;
  return field;
}

const stringFormats: Record<string, z.ZodType<string>> = {
  email: z.email(),
  uri: z.url(),
  date: z.iso.date(),
  "date-time": z.iso.datetime({ offset: true, precision: null }),
};

function inRange(value: number, min: unknown, max: unknown): boolean {
  return !(typeof min === "number" && value < min) && !(typeof max === "number" && value > max);
}

function validString(value: string, schema: FieldSchema): boolean {
  if (!inRange(Array.from(value).length, schema.minLength, schema.maxLength)) return false;
  if (typeof schema.format === "string" && Object.hasOwn(stringFormats, schema.format)) {
    if (stringFormats[schema.format]?.safeParse(value).success !== true) return false;
  }
  try {
    return typeof schema.pattern !== "string" || new RegExp(schema.pattern, "u").test(value);
  } catch {
    return false;
  }
}

function fieldValue(
  field: Field,
  answer: Exclude<ExternalQuestionAnswer, { declined: true }>,
): FormValue | undefined {
  if (field.choices !== undefined) {
    const values = answer.selected.map((label) => field.choices?.get(label));
    return field.question.multiSelect === true
      ? values.filter((item): item is string => typeof item === "string")
      : values[0];
  }
  if (field.schema.type !== "number" && field.schema.type !== "integer") return answer.text;
  if (
    answer.text === undefined ||
    !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(answer.text)
  )
    return undefined;
  const value = Number(answer.text);
  return Number.isFinite(value) && (field.schema.type !== "integer" || Number.isInteger(value))
    ? value
    : undefined;
}

function validValue(value: FormValue, schema: FieldSchema): boolean {
  if (typeof value === "string") return validString(value, schema);
  if (typeof value === "number") return inRange(value, schema.minimum, schema.maximum);
  if (Array.isArray(value)) return inRange(value.length, schema.minItems, schema.maxItems);
  return true;
}

export function externalQuestionForm(raw: unknown, message: string) {
  const schema = record(raw);
  if (schema === undefined || (schema.type != null && schema.type !== "object")) return undefined;
  const properties = record(schema.properties);
  if (properties === undefined) return undefined;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  if ([...required].some((key) => typeof key !== "string" || !Object.hasOwn(properties, key)))
    return undefined;
  const fields = new Map<string, Field>();
  for (const [key, rawField] of Object.entries(properties)) {
    const fieldSchema = record(rawField);
    const field = fieldSchema === undefined ? undefined : toField(key, fieldSchema, message);
    if (field === undefined) return undefined;
    field.required = required.has(key);
    fields.set(key, field);
  }

  // The measured form pairs enumerated fields with a plain string named <field>_other.
  for (const [key, field] of fields) {
    const other = fields.get(key + "_other");
    if (
      field.choices === undefined ||
      field.schema.type === "boolean" ||
      other === undefined ||
      !isPlainString(other.schema) ||
      (field.question.multiSelect !== true && (field.required || other.required))
    )
      continue;
    field.other = { key: other.key, schema: other.schema, required: other.required };
    delete field.question.allowText;
    fields.delete(other.key);
  }

  const ordered = [...fields.values()];
  const questions = ordered.map((field) => field.question);
  const first = questions[0];
  if (first === undefined) return undefined;
  if (
    questions.length > 1 &&
    message.trim() &&
    !questions.some((item) => item.question === message)
  ) {
    first.question = message + "\n\n" + first.question;
  }
  return {
    questions,
    reply(answers: readonly ExternalQuestionAnswer[]): FormReply {
      if (answers.every((answer) => "declined" in answer)) return { action: "decline" };
      const content: [string, FormValue][] = [];
      for (const [index, field] of ordered.entries()) {
        const answer = answers[index];
        if (answer === undefined) return { action: "retry" };
        if ("declined" in answer) {
          if (field.required || field.other?.required) return { action: "decline" };
          continue;
        }
        const hasValue =
          answer.selected.length > 0 || (field.choices === undefined && answer.text !== undefined);
        const value =
          hasValue || (field.question.multiSelect === true && field.required)
            ? fieldValue(field, answer)
            : undefined;
        if (value === undefined) {
          if (hasValue || field.required) return { action: "retry" };
        } else {
          if (
            (field.required && Array.isArray(value) && value.length === 0) ||
            !validValue(value, field.schema)
          )
            return { action: "retry" };
          content.push([field.key, value]);
        }
        if (field.other !== undefined) {
          if (answer.text !== undefined) {
            if (!validString(answer.text, field.other.schema)) return { action: "retry" };
            content.push([field.other.key, answer.text]);
          } else if (field.other.required) return { action: "retry" };
        }
      }
      return { action: "accept", content: Object.fromEntries(content) };
    },
  };
}
