/**
 * 成员会话标签（ADR-0089 §8）：经 `session.open` 打开常驻成员子会话，复用 `Conversation`、
 * `QuestionCard` 与 `Composer` 实现私信、权限确认、回答提问与中断。
 * 成员被移除或 Ensemble 结束后转为只读冻结展示，隐藏输入区；关闭标签只释放句柄。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ApplicationTarget,
  EnsembleMemberStatus,
  EnsembleView,
} from "@nocturne/core/protocol";
import type { RpcClient } from "@nocturne/rpc/client";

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
import type { DesktopHost } from "./host";
import type { PrefsStore } from "./prefs";
import {
  acceptOutgoing,
  bindPending,
  dropOutgoing,
  emptyOutgoing,
  localTurnEntries,
  mergePending,
  nextLocalId,
  pushOutgoing,
  reconcileOutgoing,
  submitBody,
  userSeqs,
  draftTextOf,
  type LocalOutgoing,
} from "./outgoing";
import { useEnsembleMemberSession, useExternalResidentControls } from "./ensemble-member-session";

export interface EnsembleMemberPaneProps {
  onForked?: ((id: string, cwd: string) => Promise<void>) | undefined;
  childSessionId: string;
  memberName: string;
  memberStatus: EnsembleMemberStatus | undefined;
  ensembleStatus: EnsembleView["status"] | undefined;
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

export function EnsembleMemberPane({
  onForked,
  childSessionId,
  memberName,
  memberStatus,
  ensembleStatus,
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
}: EnsembleMemberPaneProps) {
  const store = useCompactionFeedbackStore(compactionStore);
  const compaction = useCompactionFeedback(store, childSessionId);
  const state = useEnsembleMemberSession({
    ensureClient,
    childSessionId,
    fallbackCwd: workspace,
  });
  const [submitError, setSubmitError] = useState<string>();
  const { controls, conversation } = useExternalResidentControls(state, onForked);
  const [outgoing, setOutgoing] = useState(emptyOutgoing);
  const outgoingRef = useRef(outgoing);
  outgoingRef.current = outgoing;
  const readyView = state.status === "ready" ? state.view : undefined;
  const readyPending = state.status === "ready" ? state.pendingInputs : undefined;
  // 视图对象原地更新：用 version 驱动重新对齐，否则新条目到达时不会重算
  const readyVersion = state.status === "ready" ? state.version : 0;
  const compactionStatus = compaction?.active?.status;
  useEffect(() => {
    if (readyView === undefined || readyPending === undefined) return;
    setOutgoing((book) => reconcileOutgoing(book, readyView.entries, readyPending));
    store.reconcile(childSessionId, readyView.entries);
  }, [store, childSessionId, readyView, readyPending, readyVersion, compactionStatus]);
  const frozen =
    ensembleStatus !== "active" || memberStatus === undefined || memberStatus === "removed";
  const questionLayout = useQuestionComposerLayout(
    frozen ? undefined : readyView?.pendingQuestion?.requestId,
  );
  const recipientLabel = `@${memberName}`;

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

  if (frozen) {
    return (
      <div className="sp-ensemble-member">
        <Conversation
          session={{
            id: session.id,
            readOnly: true,
            readAttachment: (file) => session.readAttachment(file),
          }}
          readOnly={{ frozen: true }}
          view={view}
          skills={skills}
          openUrl={openUrl}
          cwd={cwd}
          shellKind={shellKind}
          subscribeEvents={state.subscribeEvents}
          images={images}
          busy={false}
          compaction={compaction}
          fileLinks={fileLinks}
          ensembleRecipientLabel={recipientLabel}
        />
      </div>
    );
  }

  const compactionRunning = compaction?.active?.status === "running";
  const hasLocalTurn = outgoing.items.some((item) => item.place === "turn");
  const showRunning = running || hasLocalTurn || compactionRunning;

  const track = (input: ComposerSubmit, place: "turn" | "pending", mode: "steer" | "queue") => {
    const local: LocalOutgoing = {
      id: nextLocalId(),
      place,
      mode,
      draftText: draftTextOf(input),
      input,
      sentAt: new Date().toISOString(),
      excludeUserSeqs: userSeqs(view.entries),
      excludePendingIds: pendingInputs.items.map((item) => item.id),
    };
    setOutgoing((book) =>
      reconcileOutgoing(pushOutgoing(book, local), view.entries, pendingInputs),
    );
    return local;
  };

  const handleSubmit = async (
    input: ComposerSubmit,
    mode?: "steer" | "queue",
  ): Promise<boolean> => {
    setSubmitError(undefined);
    const queued = running || hasLocalTurn || pendingInputs.paused;
    const local = track(input, queued ? "pending" : "turn", mode ?? "steer");
    try {
      if (input.text !== "") void session.recordInputHistory(input.text).catch(() => undefined);
      if (queued) {
        const result = await session.enqueueInput(
          input.workMode ? "queue" : (mode ?? "steer"),
          submitBody(input),
        );
        if (!result.queued) {
          // 直接开了新 Turn：enqueueInput 在 Turn 结束后才返回，正式消息早已到达
          setOutgoing((book) => dropOutgoing(book, local.id));
        } else {
          setOutgoing((book) => bindPending(book, local.id, result.id));
        }
        return true;
      }
      const baseline = view.entries.length;
      const isAccepted = () => view.currentTurn !== undefined || view.entries.length > baseline;
      const accepted = new Promise<void>((resolve, reject) => {
        let settled = false;
        let stop: () => void = () => undefined;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          stop();
          if (error !== undefined && !isAccepted()) reject(error);
          else resolve();
        };
        stop = state.subscribeEvents(() => {
          if (isAccepted()) finish();
        });
        if (isAccepted()) finish();
        const submission = session.submit(submitBody(input));
        submission.then(
          () => {
            finish();
          },
          (error: unknown) => {
            finish(error instanceof Error ? error : new Error(String(error)));
          },
        );
        void submission.catch((cause: unknown) => {
          if (isAccepted()) setSubmitError(cause instanceof Error ? cause.message : String(cause));
        });
        // submit 落定时本地消息一律收掉，对不上正式条目也不会一直留着
        void submission
          .catch(() => undefined)
          .finally(() => {
            setOutgoing((book) => dropOutgoing(book, local.id));
          });
      });
      await accepted;
      setOutgoing((book) =>
        reconcileOutgoing(acceptOutgoing(book, local.id), view.entries, pendingInputs),
      );
      return true;
    } catch (cause) {
      setOutgoing((book) => dropOutgoing(book, local.id));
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
        view={view}
        skills={skills}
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
        ensembleRecipientLabel={recipientLabel}
        localEntries={localTurnEntries(outgoing, (key, data, mimeType) => {
          images.preview(key, data, mimeType);
        })}
        entryKey={(key) => outgoing.keys.get(key) ?? key}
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
        key={`member-composer:${childSessionId}`}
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
        pendingInputs={mergePending(pendingInputs, outgoing)}
        onUpdatePending={async (id, patch) => {
          if (outgoingRef.current.items.some((item) => item.id === id)) {
            setOutgoing((book) => ({
              items: book.items.map((item) =>
                item.id !== id
                  ? item
                  : {
                      ...item,
                      ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
                      ...(patch.text !== undefined
                        ? { input: { ...item.input, text: patch.text } }
                        : {}),
                    },
              ),
              keys: book.keys,
            }));
            return;
          }
          await session.updateInput(id, patch);
        }}
        onCancelPending={async (id) => {
          if (outgoingRef.current.items.some((item) => item.id === id)) {
            setOutgoing((book) => dropOutgoing(book, id));
            return;
          }
          await session.cancelInput(id);
        }}
        onResumePending={() => session.resumeInputs()}
        historyKey={cwd}
        readInputHistory={() => session.readInputHistory()}
        recordInputHistory={(text) => session.recordInputHistory(text)}
        fileRefs={fileRefs}
        pickImages={pickImages}
        onSlash={handleSlash}
      />
    </div>
  );
}
