import type { AssistantConfig, SubjectRequest } from "../../protocol/index.js";
import type { ToolDefinition } from "../types.js";

export interface AssistantSettingsInput {
  name?: string | undefined;
  addWorkspaces?: string[] | undefined;
  removeWorkspaces?: string[] | undefined;
  instructions?: string | undefined;
}

/**
 * 助理按用户的话改自己的名称、工作目录和附加指令（ADR-0147 修订第 2 节）。
 * 模型、思考档位和权限预设不在入参里。保存与设置面板走同一个入口。
 */
export function createAssistantSettingsTool(
  save: (input: AssistantSettingsInput) => Promise<AssistantConfig>,
): ToolDefinition<AssistantSettingsInput> {
  const dirs = { type: "array", minItems: 1, items: { type: "string", minLength: 1 } } as const;
  return {
    name: "assistant_settings",
    description:
      "Change your own name, workspaces or instructions when the user asks. Workspace paths are absolute. `instructions` replaces the current text, so include everything that should stay. Changes apply from the next turn.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", pattern: "\\S" },
        addWorkspaces: dirs,
        removeWorkspaces: dirs,
        instructions: { type: "string" },
      },
    },
    traits: {
      topLevelOnly: true,
      userTurnOnly: true,
      mutates: true,
      fileEffects: "none",
      concurrencySafe: false,
      timeoutMs: 10_000,
    },
    validateInput: (input) =>
      Object.values(input).every((value) => value === undefined) ? "至少要改一项" : undefined,
    permissionSubjects({ addWorkspaces, removeWorkspaces, instructions }): SubjectRequest[] {
      const subjects: SubjectRequest[] = [];
      if (addWorkspaces || removeWorkspaces)
        subjects.push({
          kind: "assistant",
          target: "工作目录",
          detail: [
            ...(addWorkspaces ?? []).map((dir) => `添加 ${dir}`),
            ...(removeWorkspaces ?? []).map((dir) => `移除 ${dir}`),
          ].join("\n"),
        });
      if (instructions !== undefined)
        subjects.push({
          kind: "assistant",
          target: "附加指令",
          detail: instructions.trim() === "" ? "清空" : instructions,
        });
      return subjects;
    },
    async execute(input) {
      try {
        const { name, workspaces, instructions } = await save(input);
        return {
          status: "ok",
          modelContent: `Saved. ${JSON.stringify({ name, workspaces, instructions })}`,
          output: { name, workspaces, instructions },
        };
      } catch (error) {
        const code =
          error instanceof Error && "code" in error && typeof error.code === "string"
            ? error.code
            : undefined;
        if (code === undefined) throw error;
        const message = (error as Error).message;
        return { status: "error", modelContent: message, error: { code, message } };
      }
    },
  };
}
