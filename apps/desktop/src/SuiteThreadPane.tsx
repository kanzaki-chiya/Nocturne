/**
 * 组曲线程会话标签（ADR-0097 §3.7）：复用 `useEnsembleMemberSession`、`Conversation`、
 * `QuestionCard` 与 `Composer` 查看线程对话与确认权限；底部输入框发送走 `sendToThread`。
 */
import { useEffect, useMemo, useState } from "react";
import type { ApplicationTarget } from "@nocturne/core/protocol";
import type { RpcClient, RpcSession } from "@nocturne/rpc/client";

import type { AttachmentImageSource } from "./attachment-images";
import { parseSlash } from "./commands";
import {
  runSessionCompaction,
  useCompactionFeedback,
  useCompactionFeedbackStore,
  type CompactionFeedbackStore,
} from "./compaction-feedback";
import { useQuestionComposerLayout } from "./card-focus";
import { Composer, type ComposerSubmit, type FileRefSource } from "./Composer";
import { Conversation, QuestionCard, type FileLinkHooks } from "./Conversation";
import { useEnsembleMemberSession, useExternalResidentControls } from "./ensemble-member-session";
import type { DesktopHost } from "./host";
import type { PrefsStore } from "./prefs";

export interface SuiteThreadPaneProps {
  onForked?: ((id: string, cwd: string) => Promise<void>) | undefined;
  threadId: string;
  childSessionId: string;
  coordinatorSession: Pick<RpcSession, "sendToThread">;
  workspace: string;
  ensureClient: () => Promise<RpcClient>;
  images: AttachmentImageSource;
  openUrl: (url: string) => void;
  fileLinks?: FileLinkHooks | undefined;
  prefs?: PrefsStore | undefined;
  pickImages: DesktopHost["pickImages"];
  compactionStore?: CompactionFeedbackStore | undefined;
  resolveAppIcon?: ((app: ApplicationTarget) => Promise<string | undefined>) | undefined;
  resolveSiteIcon?: ((site: string) => Promise<string | undefined>) | undefined;
}

export function SuiteThreadPane({
  onForked,
  threadId,
  childSessionId,
  coordinatorSession,
  workspace,
  ensureClient,
  images,
  openUrl,
  fileLinks,
  prefs,
  pickImages,
  compactionStore,
  resolveAppIcon,
  resolveSiteIcon,
}: SuiteThreadPaneProps) {
  const store = useCompactionFeedbackStore(compactionStore);
  const compaction = useCompactionFeedback(store, childSessionId);
  const state = useEnsembleMemberSession({
    ensureClient,
    childSessionId,
    fallbackCwd: workspace,
  });
  const [submitError, setSubmitError] = useState<string>();
  const { controls, conversation } = useExternalResidentControls(state, onForked);
  const readyView = state.status === "ready" ? state.view : undefined;
  const questionLayout = useQuestionComposerLayout(readyView?.pendingQuestion?.requestId);
  const readyVersion = state.status === "ready" ? state.version : 0;
  const compactionStatus = compaction?.active?.status;
  useEffect(() => {
    if (readyView === undefined) return;
    store.reconcile(childSessionId, readyView.entries);
  }, [store, childSessionId, readyView, readyVersion, compactionStatus]);

  const readySession = state.status === "ready" ? state.session : undefined;
  const readyTurnCount = state.status === "ready" ? state.view.turnCount : 0;
  const fileRefs = useMemo<FileRefSource | null>(
    () =>
      readySession === undefined
        ? null
        : {
            load: () => readySession.fileIndex(),
            key: `${childSessionId}:${readyTurnCount}`,
          },
    [readySession, childSessionId, readyTurnCount],
  );

  if (state.status === "loading") {
    return <div className="sp-ensemble-member" />;
  }
  if (state.status === "error") {
    return (
      <div className="sp-ensemble-member">
        <p className="conversation-error" role="alert">
          {state.message}
        </p>
      </div>
    );
  }

  const { session, cwd, shellKind, view, running, pendingInputs, skills, externalAgents } = state;
  const compactionRunning = compaction?.active?.status === "running";
  const showRunning = running || compactionRunning;

  const handleSubmit = async (input: ComposerSubmit): Promise<boolean> => {
    setSubmitError(undefined);
    const trimmed = input.text.trim();
    if (trimmed === "") return false;
    try {
      void session.recordInputHistory(input.text).catch(() => undefined);
      await coordinatorSession.sendToThread({ thread: threadId, text: input.text });
      return true;
    } catch (cause) {
      setSubmitError(cause instanceof Error ? cause.message : String(cause));
      throw cause;
    }
  };

  const handleSlash = (line: string): boolean => {
    const parsed = parseSlash(line, "session", skills, externalAgents);
    if (parsed?.kind === "command" && parsed.name === "/compact") {
      // ADR-0123 修订：Turn 进行中进入待发列表排队，不再拒绝；只拦明显重复
      if (
        compactionRunning ||
        view.status === "compacting" ||
        pendingInputs.items.some((item) => item.mode === "compact")
      ) {
        throw new Error("已有压缩在进行中");
      }
      void session.recordInputHistory(line).catch(() => undefined);
      void runSessionCompaction(store, session, () => view.entries);
      return true;
    }
    return false;
  };

  return (
    <div className="sp-ensemble-member">
      <Conversation
        session={session}
        {...conversation}
        skills={skills}
        view={view}
        openUrl={openUrl}
        cwd={cwd}
        shellKind={shellKind}
        subscribeEvents={state.subscribeEvents}
        images={images}
        busy={showRunning}
        compaction={compaction}
        fileLinks={fileLinks}
        resolveAppIcon={resolveAppIcon}
        resolveSiteIcon={resolveSiteIcon}
      />
      {submitError !== undefined ? (
        <p className="conversation-error" role="alert">
          {submitError}
        </p>
      ) : null}
      {view.pendingQuestion !== undefined ? (
        <div className="question-dock">
          <QuestionCard
            key={view.pendingQuestion.requestId}
            pending={view.pendingQuestion}
            session={session}
            autoFocus={questionLayout.questionAutoFocus}
          />
        </div>
      ) : null}
      <Composer
        key={`suite-thread-composer:${childSessionId}`}
        sessionId={childSessionId}
        controls={controls}
        externalCommands={view.meta?.agent ? (view.externalCommands ?? []) : undefined}
        hidden={questionLayout.composerHidden}
        focusNonce={questionLayout.returnFocusNonce}
        variant="session"
        {...(prefs !== undefined ? { prefs } : {})}
        skills={skills}
        externalAgents={externalAgents}
        workModeDisabled={{
          "grill-me": "子会话不能使用执行方式",
          goal: "子会话不能使用执行方式",
          plan: "子会话不能使用执行方式",
          fugue: "子会话不能使用执行方式",
          ensemble: "子会话不能使用执行方式",
        }}
        todos={view.todos}
        running={showRunning}
        onSubmit={handleSubmit}
        onInterrupt={() => {
          session.interrupt();
        }}
        pendingInputs={pendingInputs}
        onUpdatePending={(id, patch) => session.updateInput(id, patch)}
        onCancelPending={(id) => session.cancelInput(id)}
        onResumePending={() => session.resumeInputs()}
        historyKey={cwd}
        readInputHistory={() => session.readInputHistory()}
        recordInputHistory={(text) => session.recordInputHistory(text)}
        fileRefs={fileRefs}
        pickImages={pickImages}
        allowAttachments={false}
        onSlash={handleSlash}
      />
    </div>
  );
}
