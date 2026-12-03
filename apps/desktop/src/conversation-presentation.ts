import type { ContextSummary, RpcRuntime, RpcSession } from "@nocturne/rpc/client";
import type { ModelRef } from "@nocturne/core/protocol";

export interface ResolvedCodeRef {
  path: string;
  line?: number | undefined;
  endLine?: number | undefined;
  absolutePath: string;
  relativePath?: string | undefined;
  withinWorkspace: boolean;
  exists: boolean;
  isDirectory: boolean;
}

type EffortInfo = Awaited<ReturnType<RpcSession["reasoningEffortInfo"]>>;
type SnapshotEffort = Omit<EffortInfo, "current" | "effective"> & {
  current?: EffortInfo["current"] | undefined;
  effective?: EffortInfo["effective"] | undefined;
};

export interface SessionControlValues {
  recipe?: string | undefined;
  model: ModelRef | undefined;
  preset: string | undefined;
  effort: SnapshotEffort | undefined;
  shell: Awaited<ReturnType<RpcSession["shellInfo"]>> | undefined;
}

/** Display data owned by an open conversation and its bounded history entry. */
export interface ConversationPresentation {
  controls?: SessionControlValues;
  externalModel?: { recipe: string; ref: ModelRef; name: string } | undefined;
  context?: ContextSummary;
  branch?: {
    workspace: string;
    value: Awaited<ReturnType<RpcRuntime["workspaceBranches"]>> | undefined;
  };
  fileRefs: Map<string, { text: string; refs: ReadonlyMap<string, ResolvedCodeRef> }>;
}

export function createConversationPresentation(): ConversationPresentation {
  return { fileRefs: new Map() };
}
