import type { QuestionAnswer, QuestionItem } from "./types.js";

const DECLINED_MESSAGE =
  "对用户拒绝回答的问题，请按你的判断继续，不要就同一问题再次提问，并在回复中说明所做的假设。";

function answerFileNames(files: unknown): string[] {
  if (!Array.isArray(files)) return [];
  const names: string[] = [];
  for (const item of files) {
    const file = item as { label?: unknown; file?: unknown } | null;
    const name = typeof file?.label === "string" && file.label !== "" ? file.label : file?.file;
    if (typeof name !== "string") continue;
    const basename = name.split(/[\\/]/).at(-1);
    if (basename) names.push(basename);
  }
  return names;
}

/** 只投影用户能看到的字段。旧日志缺少回答时仍可从输入恢复题目。 */
export function assistantAnswers(rawInput: unknown, rawOutput: unknown) {
  const input = rawInput as { questions?: { question?: unknown }[] } | undefined;
  const output = rawOutput as
    | {
        answers?: {
          question?: unknown;
          declined?: unknown;
          selected?: unknown;
          text?: unknown;
          files?: unknown;
          images?: unknown;
        }[];
      }
    | undefined;
  const questions = Array.isArray(input?.questions) ? input.questions : [];
  const answers = Array.isArray(output?.answers) ? output.answers : [];
  const lines: { role: "user" | "assistant"; text: string }[] = [];
  for (let i = 0; i < Math.max(questions.length, answers.length); i++) {
    const answer = answers[i];
    const question = answer?.question ?? questions[i]?.question;
    if (typeof question === "string" && question) lines.push({ role: "assistant", text: question });
    if (!answer || answer.declined === true) continue;
    const parts: string[] = [];
    if (Array.isArray(answer.selected)) {
      const choices = answer.selected.filter((x): x is string => typeof x === "string").join("、");
      if (choices) parts.push(choices);
    }
    if (typeof answer.text === "string" && answer.text) parts.push(answer.text);
    const names = [...answerFileNames(answer.files), ...answerFileNames(answer.images)];
    if (names.length) parts.push(names.join("、"));
    if (parts.length) lines.push({ role: "user", text: parts.join("\n") });
  }
  return lines;
}

export interface AskedQuestion {
  question: string;
  options: string[];
}

/** 这次提问已经显示、不等回答；等待回答的提问结果里是 `answers` */
export const isAskedOutput = (output: unknown): boolean =>
  (output as { asked?: unknown } | null | undefined)?.asked === true;

/**
 * 助理的提问（ADR-0147 修订 2026-12-25）：题目和选项在工具入参里，结果只标记已经问过。
 */
export function askedQuestion(input: unknown, output: unknown): AskedQuestion | undefined {
  if (!isAskedOutput(output)) return undefined;
  const { questions } = (input ?? {}) as {
    questions?: { question?: unknown; options?: { label?: unknown }[] }[];
  };
  const item = Array.isArray(questions) ? questions[0] : undefined;
  if (typeof item?.question !== "string") return undefined;
  return {
    question: item.question.trim(),
    options: (Array.isArray(item.options) ? item.options : []).flatMap((option) =>
      typeof option.label === "string" ? [option.label.trim()] : [],
    ),
  };
}

/** 题目和带编号的选项，供聊天软件和终端按文字显示 */
export const askedQuestionText = ({ question, options }: AskedQuestion): string =>
  [question, options.map((label, index) => `${index + 1}. ${label}`).join("\n")]
    .filter(Boolean)
    .join("\n\n");

export function formatQuestionAnswers(
  questions: readonly QuestionItem[],
  answers: readonly (QuestionAnswer & { references?: string })[],
  includeDeclineInstruction = false,
): string {
  const lines: string[] = [];
  for (const [index, question] of questions.entries()) {
    const answer = answers[index];
    if (answer !== undefined && "declined" in answer) {
      lines.push("问：" + question.question, "答：用户拒绝回答");
      continue;
    }
    const parts: string[] = [];
    if (answer !== undefined && answer.selected.length > 0) parts.push(answer.selected.join("、"));
    if (answer?.text !== undefined) parts.push("补充：" + answer.text);
    lines.push("问：" + question.question);
    lines.push("答：" + (parts.length > 0 ? parts.join("；") : "（未回答）"));
    if (answer?.references) lines.push(answer.references);
  }
  if (includeDeclineInstruction && answers.some((answer) => "declined" in answer))
    lines.push(DECLINED_MESSAGE);
  return lines.join("\n");
}
