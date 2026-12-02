import type { QuestionAnswer, QuestionItem } from "./types.js";

const DECLINED_MESSAGE =
  "对用户拒绝回答的问题，请按你的判断继续，不要就同一问题再次提问，并在回复中说明所做的假设。";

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
