/** 助理派过活的会话：状态点，以及对话里可以点开的一行（ADR-0147 修订第 6、7 节） */
import type { AssistantSessionRow as Row } from "./assistant-activity";

export function StateDot({ tone }: { tone: Row["tone"] }) {
  return (
    <span
      className={tone === "run" ? "assistant-spin" : `dot ${tone === "pause" ? "warn" : tone}`}
      aria-hidden="true"
    />
  );
}

export function AssistantSessionRow({ row, onOpen }: { row: Row; onOpen: (id: string) => void }) {
  return (
    <button
      type="button"
      className="assistant-session"
      title={row.cwd}
      onClick={() => {
        onOpen(row.id);
      }}
    >
      <StateDot tone={row.tone} />
      <span className="assistant-session-title">{row.title}</span>
      <span className="assistant-session-project">{row.project}</span>
      <span className={row.tone === "warn" ? "assistant-row-when need" : "assistant-row-when"}>
        {row.when}
      </span>
    </button>
  );
}
