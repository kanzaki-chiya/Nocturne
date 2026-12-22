import type { ReactNode } from "react";
import type { ApplicationTarget } from "@nocturne/core/protocol";
import { Button } from "./ui";

/** 正在操作的软件名和「停止」（ADR-0082 第 5 节） */
export function ComputerStatus({
  active,
  onStop,
}: {
  active: ApplicationTarget;
  onStop?: (() => void) | undefined;
}) {
  return (
    <span className="head-computer">
      <span>{active.name ?? active.identity ?? "电脑操控"}</span>
      {onStop && (
        <Button size="sm" variant="ghost" onClick={onStop}>
          停止
        </Button>
      )}
    </span>
  );
}

export function ConversationHeader({
  title,
  workspace,
  branch,
  computerActive,
  onStopComputer,
}: {
  title: string;
  workspace: string;
  branch: ReactNode;
  computerActive?: ApplicationTarget | undefined;
  onStopComputer?: (() => void) | undefined;
}) {
  return (
    <div className="head">
      <span className="conversation-title" title={workspace}>
        {title}
      </span>
      {branch}
      <span className="sp" />
      {computerActive && <ComputerStatus active={computerActive} onStop={onStopComputer} />}
    </div>
  );
}
