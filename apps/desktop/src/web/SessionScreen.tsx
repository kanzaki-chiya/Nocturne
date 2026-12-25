import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { AssistantFigure } from "../AssistantFigure";
import "../assistant-page.css";
import { assistantMood, assistantSessionRow, reportOutcomes } from "../assistant-activity";
import { displayPart, useAssistantHistory, type AssistantHistory } from "../assistant-history";
import { createPortal } from "react-dom";

import {
  allPendingPermissions,
  buildReviewPrompt,
  externalAgentSessionRecipe,
  goalStatusLines,
  parseWorkModeSlash,
  type EnsembleMemberView,
  type ExternalAgentOverview,
  type SkillOverview,
  type SuiteThreadView,
} from "@nocturne/core/protocol";
import { RpcError, type RpcRuntime } from "@nocturne/rpc/client";

import type { AttachmentImageSource } from "../attachment-images";
import { isCompactionInterrupted } from "../compaction-feedback";
import type { ComposerSubmit } from "../Composer";
import { validateDraftAttachments } from "../draft-attachments";
import { pendingDraft, localTurnEntries, mergePending } from "../outgoing";
import { type AssistantChat, Conversation, PermissionCard, QuestionCard } from "../Conversation";
import { phoneWarningText } from "../open-warnings";
import { sessionWorkModes, useDraftControls, useSessionControls } from "../session-controls";
import { resolveSidebarStatuses } from "../session-tree";
import { PhoneComposer } from "./PhoneComposer";
import { PhoneSidePanel, type PhonePanelPage } from "./PhoneSidePanel";
import { Icon } from "../ui";
import { SessionHeaderTools, sessionInputHistory } from "./SessionHeaderTools";
import { SessionGrants, useSessionGrants } from "../SessionGrants";
import { TodoPanel } from "../TodoList";
import {
  loadSessionTodosCollapsed,
  recordSessionTodosCollapsed,
  saveSessionTodosCollapsed,
} from "./local";
import { checkSubmitSize, submitOversizeMessage } from "./phone-images";
import {
  phoneStatus,
  bindPhoneOutgoing,
  failPhoneOutgoing,
  phoneSubmitBody,
  retargetPhoneOutgoing,
  submitAccepted,
  trackPhoneOutgoing,
  type PhoneCreateOptions,
  type PhoneSession,
  type PhoneSessions,
} from "./sessions";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function AssistantScreen({
  target,
  onOpenSession,
  canOpenSettings = false,
  onOpenSettings,
  ...props
}: Pick<
  ComponentProps<typeof SessionScreen>,
  "sessions" | "connected" | "images" | "openUrl" | "onError" | "onOpenEnsemble"
> & {
  target: string | undefined;
  onOpenSession: (id: string) => void;
  canOpenSettings?: boolean | undefined;
  onOpenSettings?: (() => void) | undefined;
}) {
  const { sessions, connected } = props;
  const overview = sessions.assistant;
  const current = overview?.current;
  const entry = current && sessions.opened.get(current.sessionId);
  const draft = useRef<ComposerSubmit>({ text: "", attachments: [] });
  const [initialPart] = useState(current?.sessionId);
  const hit = useMemo(
    () => (target && initialPart === current?.sessionId ? { sessionId: target, nonce: 1 } : null),
    [target, initialPart, current?.sessionId],
  );
  const history = useAssistantHistory(sessions.client?.runtime, overview, true, hit);
  const [photo, setPhoto] = useState<{ name: string; url: string }>();
  const file = overview?.avatar?.figure === "image" ? overview.avatar.image : undefined;
  const id = overview?.id;
  useEffect(() => {
    if (!file || !id || !connected) return;
    let live = true;
    void sessions.avatarImage(id, file).then((url) => {
      if (live && url) setPhoto({ name: file, url });
    });
    return () => {
      live = false;
    };
  }, [sessions, connected, file, id]);
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => {
      tick((n) => n + 1);
    }, 60000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  if (!overview || !current || !entry || entry.replaying || (connected && entry.dead))
    return (
      <section className="phone-body">
        {connected &&
          (sessions.assistantError ? (
            <>
              <p role="alert" className="phone-error">
                {sessions.assistantError}
              </p>
              <button
                onClick={() => {
                  void sessions.refreshAssistant();
                }}
              >
                重试
              </button>
            </>
          ) : (
            <p role="status">正在打开会话…</p>
          ))}
      </section>
    );
  const now = Date.now();
  const statuses = resolveSidebarStatuses(
    sessions.list,
    Object.fromEntries([...sessions.opened].map(([key, value]) => [key, phoneStatus(value)])),
  );
  const source = {
    sessions: sessions.list,
    statuses,
    now,
    outcomes: reportOutcomes([
      ...history.parts.map((part) => part.view.entries),
      entry.view.entries,
    ]),
  };
  const sessionRow = (key: string) => assistantSessionRow(key, source);
  const mood = assistantMood({
    now,
    waiting:
      overview.awaitingApproval ||
      phoneStatus(entry) === "pending" ||
      (Array.isArray(overview.dispatched) &&
        overview.dispatched.some((key) => sessionRow(key)?.tone === "warn")),
    running: phoneStatus(entry) === "running",
    activeAt: Date.parse([...(entry.assistantTimes?.values() ?? [])].at(-1) ?? current.createdAt),
  });
  const image = file && photo?.name === file ? photo.url : undefined;
  const faceContent = (
    <>
      <AssistantFigure
        avatar={overview.avatar?.figure === "image" && !image ? undefined : overview.avatar}
        image={image}
        mood={mood}
        size={56}
      />
      <span className="assistant-name">
        <span>{overview.name}</span>
      </span>
    </>
  );
  return (
    <>
      {canOpenSettings && onOpenSettings ? (
        <button
          type="button"
          className="assistant-face assistant-face-trigger"
          aria-label={overview.name}
          onClick={onOpenSettings}
        >
          {faceContent}
        </button>
      ) : (
        <h1 className="assistant-face">{faceContent}</h1>
      )}
      <SessionScreen
        {...props}
        assistantChat={{ phone: true, sessionRow, onOpenSession }}
        key={entry.session.id}
        entry={entry}
        assistantHistory={{ ...history, current, times: entry.assistantTimes }}
        assistantDraft={draft}
        onChanged={() => {
          void sessions.refresh().catch(() => undefined);
        }}
      />
    </>
  );
}

/** /mcp 的文字输出（与桌面 runSlash 相同格式） */
export function mcpText(
  servers: readonly { name: string; state: string; error?: string | undefined }[],
): string {
  return servers.length === 0
    ? "本会话没有配置 MCP 服务器"
    : servers
        .map((server) =>
          server.state === "auth_required"
            ? `${server.name}  需在电脑上登录`
            : `${server.name}  ${server.state}${server.error === undefined ? "" : `：${server.error}`}`,
        )
        .join("\n");
}

/**
 * 会话页：消息流 + 输入框 + 工具栏 + 权限/提问面板，顶栏右侧的会话菜单与侧边栏按钮
 * 经 portal 放进外壳给的 headerSlot。模型、档位、预设与桌面状态栏共用
 * useSessionControls；手机不写桌面的 lastEffort 偏好。
 */
export function SessionScreen({
  entry,
  assistantHistory,
  assistantChat,
  assistantDraft,
  connected,
  images,
  openUrl,
  onError,
  onChanged,
  plain = false,
  sessions,
  onForked,
  onManageGrants,
  headerSlot,
  onRename,
  panel,
  onPanel,
  onPanelBack,
  onPanelClose,
  onOpenEnsemble,
  onOpenEnsembleMember,
  onOpenSuiteThread,
  ensembleMember,
  suiteThread,
}: {
  assistantHistory?: AssistantHistory;
  assistantChat?: AssistantChat;
  assistantDraft?: { current: ComposerSubmit };
  panel?: PhonePanelPage | undefined;
  onPanel?: ((panel: PhonePanelPage) => void) | undefined;
  onPanelBack?: (() => void) | undefined;
  onPanelClose?: (() => void) | undefined;
  /**
   * 侧边栏合奏组头（无参，通用入口落在「概览」）或 `/ensemble board`（`board: true` 直达留言板，ADR-0131 §6）进入全屏合奏页
   */
  onOpenEnsemble?: ((options?: { board?: boolean | undefined }) => void) | undefined;
  /** 侧边栏合奏成员行进入该成员会话页 */
  onOpenEnsembleMember?: ((member: EnsembleMemberView) => void) | undefined;
  /** 侧边栏组曲线程行或指挥汇报行进入该线程页 */
  onOpenSuiteThread?: ((thread: SuiteThreadView) => void) | undefined;
  /** 成员会话模式：标题 `@name`，移除或结束后只读冻结 */
  ensembleMember?: { name: string; frozen: boolean } | undefined;
  /** 组曲线程模式：发送走指挥会话的 sendToThread，「…」菜单含完成 / 重开 */
  suiteThread?:
    | {
        threadId: string;
        resolved: boolean;
        onSend: (text: string) => Promise<void>;
        onToggleResolve: () => Promise<void>;
      }
    | undefined;
  entry: PhoneSession;
  /** 回退、改动摘要与分叉经由会话管理器（与桌面 Conversations 相同的刷新规则） */
  sessions: PhoneSessions;
  /** 分叉出的新会话已打开，跳过去 */
  onForked?: (sessionId: string) => void;
  onManageGrants?: (() => void) | undefined;
  /** 顶栏右侧的位置：会话菜单与侧边栏按钮渲染在这里 */
  headerSlot?: HTMLElement | null;
  /** 会话菜单「重命名」：弹框在外壳里 */
  onRename?: (() => void) | undefined;
  /** 普通对话工作区：没有项目文件索引，@ 引用不可用（同桌面） */
  plain?: boolean;
  connected: boolean;
  images: AttachmentImageSource;
  openUrl: (url: string) => void;
  onError: (message: string) => void;
  /** 发送、压缩后刷新会话列表 */
  onChanged: () => void;
}) {
  const { session, view } = entry;
  const observed = entry.observed === true;
  const hasTodos = !assistantChat && view.todos.length > 0;
  const [todoFold, setTodoFold] = useState<{
    sessionId: string;
    ready: boolean;
    collapsed: boolean;
  }>(() =>
    hasTodos
      ? {
          sessionId: session.id,
          ready: true,
          collapsed: loadSessionTodosCollapsed(session.id, sessions),
        }
      : { sessionId: session.id, ready: false, collapsed: true },
  );
  if (todoFold.sessionId !== session.id) {
    setTodoFold(
      hasTodos
        ? {
            sessionId: session.id,
            ready: true,
            collapsed: loadSessionTodosCollapsed(session.id, sessions),
          }
        : { sessionId: session.id, ready: false, collapsed: true },
    );
  } else if (hasTodos && !todoFold.ready) {
    setTodoFold({
      sessionId: session.id,
      ready: true,
      collapsed: loadSessionTodosCollapsed(session.id, sessions),
    });
  }
  useEffect(() => {
    if (!hasTodos || !todoFold.ready || todoFold.sessionId !== session.id) return;
    recordSessionTodosCollapsed(session.id, todoFold.collapsed, sessions);
  }, [hasTodos, todoFold.ready, todoFold.sessionId, todoFold.collapsed, session.id, sessions]);
  const { grants } = useSessionGrants(session, entry.client, observed);
  // 查询函数按会话稳定：圆环的刷新边界由 replaying/key 决定，不因父组件重绘重建。
  const loadContext = useCallback(() => session.describeContext(), [session]);
  const controls = useSessionControls(
    session,
    entry.client.runtime,
    view,
    undefined,
    0,
    entry.workspace,
    entry.replaying,
    observed,
    false,
    undefined,
    undefined,
    entry.residentModels,
  );
  const externalRecipe = view.meta?.agent?.recipe;
  const externalCommands = externalRecipe === undefined ? undefined : (view.externalCommands ?? []);
  const [skills, setSkills] = useState<SkillOverview[]>([]);
  const [agents, setAgents] = useState<ExternalAgentOverview[]>([]);
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState("");
  // 分叉后的原消息只填一次：取用后清掉，切走再回来或重新打开都不再填
  const [fill, setFill] = useState<
    | { text: string; seq: number; append?: boolean; attachments?: ComposerSubmit["attachments"] }
    | undefined
  >(() => {
    const text = sessions.forkDrafts.get(session.id);
    return text === undefined ? undefined : { text, seq: 1 };
  });
  useEffect(() => {
    sessions.forkDrafts.delete(session.id);
  }, [sessions, session.id]);
  const runtime = entry.client.runtime;
  const skillWorkspace = view.meta?.workspaceRoot ?? entry.workspace;
  useEffect(() => {
    let active = true;
    void Promise.resolve()
      .then(() =>
        observed
          ? runtime.describeSkills({ workspaceRoot: skillWorkspace })
          : session.describeSkills(),
      )
      .then(
        (result) => {
          if (active) setSkills(result.skills);
        },
        () => {
          if (active) setSkills([]);
        },
      );
    if (!observed) {
      void Promise.resolve()
        .then(() => session.describeExternalAgents())
        .then(
          (result) => {
            if (active) setAgents(result.agents);
          },
          () => {
            if (active) setAgents([]);
          },
        );
    }
    return () => {
      active = false;
    };
  }, [runtime, session, skillWorkspace, view.turnCount, observed]);

  const running =
    busy || entry.busy || view.currentTurn !== undefined || view.status === "compacting";
  /**
   * 发送（ADR-0070 修订 2026-11-01）：Turn 运行中入列为排队，在 done 之后开新 Turn
   * （待发列表的「立即发送」再将其转为插话并入当前 Turn）；空闲时与普通发送相同。
   */
  const submit = async (
    input: ComposerSubmit,
    mode: "steer" | "queue" = "queue",
    historyText = input.text,
  ): Promise<boolean> => {
    if (entry.dead) throw new Error("电脑尚未连接");
    if (suiteThread !== undefined) {
      if (input.text.trim() === "") return false;
      await suiteThread.onSend(input.text);
      void session.recordInputHistory(input.text).catch(() => undefined);
      onChanged();
      return true;
    }
    if (
      !assistantChat &&
      (allPendingPermissions(view).length > 0 || view.pendingQuestion !== undefined)
    ) {
      throw new Error("请先处理待确认的请求");
    }
    const queued =
      running ||
      entry.pendingInputs.paused ||
      entry.outgoing.items.some((item) => item.place === "turn");
    const local = trackPhoneOutgoing(entry, input, queued ? "pending" : "turn", mode);
    if (!queued) {
      entry.busy = true;
      setBusy(true);
    }
    onChanged();
    try {
      if (queued) {
        const result = await session.enqueueInput(
          input.workMode ? "queue" : mode,
          phoneSubmitBody(input),
        );
        if (!result.queued) {
          // 直接开了新 Turn：enqueueInput 在 Turn 结束后才返回，正式消息早已到达
          retargetPhoneOutgoing(entry, local.id);
          failPhoneOutgoing(entry, local.id);
        } else {
          bindPhoneOutgoing(entry, local.id, result.id);
        }
        if (historyText !== "") void session.recordInputHistory(historyText).catch(() => undefined);
        onChanged();
        return true;
      }
      if (entry.observed === true) {
        await sessions.ensureLive(session.id);
      }
      await submitAccepted(
        entry,
        phoneSubmitBody(input),
        (error) => {
          entry.busy = false;
          if (
            error !== undefined &&
            !(error instanceof RpcError && error.code === "connection_closed")
          )
            onError(errorText(error));
          onChanged();
        },
        local.id,
      );
    } catch (error) {
      failPhoneOutgoing(entry, local.id);
      entry.busy = false;
      onChanged();
      throw error;
    } finally {
      setBusy(false);
    }
    // 与桌面相同：消息被接收后才记入输入历史，记录失败不影响发送
    if (historyText !== "") void session.recordInputHistory(historyText).catch(() => undefined);
    onChanged();
    return true;
  };
  const approvePlan = () => {
    void session.approvePlan().then(onChanged, (error: unknown) => {
      onError(errorText(error));
    });
  };
  /**
   * 手动压缩（ADR-0123 修订）：空闲立即执行；Turn 进行中进入待发列表排队，
   * Promise 挂到压缩实际结算。因此不在 await 期间置 busy——排队等待期间
   * 输入框照常可用；压缩真正开始由 view.status(compacting) 驱动运行显示。
   * 排队中被撤回（压缩从未开始）静默吞掉：撤回本身就是用户的取消动作，不是错误。
   */
  const compact = async () => {
    const compactionState = { started: false };
    const offEvent = session.onEvent((event) => {
      if (event.type === "runtime.status" && event.payload.status === "compacting")
        compactionState.started = true;
    });
    try {
      await session.compact();
    } catch (reason: unknown) {
      if (!compactionState.started && isCompactionInterrupted(reason)) return;
      throw reason;
    } finally {
      offEvent();
      onChanged();
    }
  };
  const slash = async (line: string): Promise<string | boolean> => {
    if (assistantHistory && /^\/review(?:\s|$)/i.test(line.trim())) {
      // review.start 仅本机可用。用相同的内联审查提示词，在当前段提交。
      const text = buildReviewPrompt(line.trim().slice("/review".length), { reviewView: "inline" });
      return submit({ text, attachments: [] }, "steer", line);
    }
    void session.recordInputHistory(line).catch(() => undefined);
    // ADR-0076 §7 / ADR-0089 §10：无任务子命令
    const work = parseWorkModeSlash(line);
    if (work?.kind === "action") {
      if (suiteThread !== undefined) return false;
      if (work.action === "ensemble-board" || work.action === "ensemble-end") {
        if (view.ensemble === undefined) return "用法：/ensemble 任务";
        if (work.action === "ensemble-board") {
          onOpenEnsemble?.({ board: true });
          return true;
        }
        await session.endEnsemble();
        return true;
      }
      if (work.action === "goal-status") return goalStatusLines(view.goal, Date.now()).join("\n");
      if (work.action === "goal-cancel") {
        await session.cancelGoal();
        return true;
      }
      if (work.action === "goal-stop" || work.action === "goal-resume") {
        if (view.goal === undefined) throw new Error("没有目标");
        if (work.action === "goal-stop") await session.stopGoal();
        else
          void session.resumeGoal().then(onChanged, (error: unknown) => {
            onError(errorText(error));
          });
        return true;
      }
      if (view.plan === undefined) throw new Error("不在计划模式");
      if (work.action === "plan-cancel") await session.cancelPlan();
      else if (running) throw new Error("会话正忙，不能批准计划");
      else approvePlan();
      return true;
    }
    if (line.trim().toLowerCase().startsWith("/compact")) {
      // /compact 的 Promise 挂到压缩实际结算（排队等待可能持续整个慢速轮）：
      // 不能 await——composer 会因此卡住输入框不清空。立即返回，输入框照常可用；
      // 结算时的重绘与失败错误（含 compaction_in_progress 去重）经回调兜底。
      void compact().then(
        () => {
          onChanged();
        },
        (error: unknown) => {
          onError(errorText(error));
        },
      );
      return true;
    }
    return mcpText(await session.mcpServers());
  };
  const subscribeEvents = useCallback(
    (listener: Parameters<NonNullable<Parameters<typeof Conversation>[0]["subscribeEvents"]>>[0]) =>
      entry.client.onEvent((id, event) => {
        if (id === session.id) listener(event);
      }),
    [entry.client, session.id],
  );

  const pendingPermissions = allPendingPermissions(view);
  const firstPermission = pendingPermissions[0];
  const pendingKey =
    firstPermission !== undefined
      ? firstPermission.kind === "subagent"
        ? `subagent:${firstPermission.permission.childSessionId}:${firstPermission.permission.requestId}`
        : firstPermission.permission.requestId
      : view.pendingQuestion?.requestId;
  const reply = {
    ...session,
    respondPermission: async (...args: Parameters<typeof session.respondPermission>) => {
      try {
        await session.respondPermission(...args);
      } catch (e) {
        if (!(e instanceof RpcError && e.code === "unknown_request")) throw e;
      }
      setDismissed(args[0]);
    },
    respondSubagentPermission: async (
      ...args: Parameters<typeof session.respondSubagentPermission>
    ) => {
      try {
        await session.respondSubagentPermission(...args);
      } catch (e) {
        if (!(e instanceof RpcError && e.code === "unknown_request")) throw e;
      }
      setDismissed(`subagent:${args[0]}:${args[1]}`);
    },
    respondQuestion: async (...args: Parameters<typeof session.respondQuestion>) => {
      try {
        await session.respondQuestion(...args);
      } catch (e) {
        if (!(e instanceof RpcError && e.code === "unknown_request")) throw e;
      }
      setDismissed(args[0]);
    },
  };

  if (ensembleMember?.frozen === true) {
    return (
      <Conversation
        session={{
          id: session.id,
          readOnly: true,
          readAttachment: (file) => session.readAttachment(file),
        }}
        readOnly={{ frozen: true }}
        view={view}
        skills={skills}
        openWarnings={entry.warnings.map(phoneWarningText)}
        openUrl={openUrl}
        cwd={entry.workspace}
        shellKind={controls.shell?.effective?.kind}
        images={images}
        busy={false}
        hidePersistentPermissions
        hideRequests={!assistantChat}
        virtualize
        subscribeEvents={subscribeEvents}
        ensembleRecipientLabel={`@${ensembleMember.name}`}
      />
    );
  }

  return (
    <>
      {headerSlot &&
        ensembleMember === undefined &&
        createPortal(
          <>
            <SessionHeaderTools
              connected={connected && !entry.dead}
              running={view.currentTurn !== undefined}
              shell={{
                label: controls.shell?.effective?.kind ?? controls.shell?.selected ?? "—",
                probing: controls.shells === undefined,
                load: () => {
                  controls.loadShells();
                },
              }}
              onRename={onRename}
              onCompact={
                externalRecipe !== undefined &&
                !externalAgentSessionRecipe(externalRecipe)?.session.compactCommand
                  ? undefined
                  : () => {
                      void compact().catch((reason: unknown) => {
                        onError(errorText(reason));
                      });
                    }
              }
              loadMcp={async () => mcpText(await session.mcpServers())}
              inputHistory={() => sessionInputHistory(view.entries)}
              onPickHistory={(text) => {
                setFill((current) => ({ text, seq: (current?.seq ?? 0) + 1 }));
              }}
              suiteThread={
                suiteThread !== undefined
                  ? {
                      resolved: suiteThread.resolved,
                      onToggleResolve: () => {
                        void suiteThread.onToggleResolve().catch((reason: unknown) => {
                          onError(errorText(reason));
                        });
                      },
                    }
                  : undefined
              }
            />
            {suiteThread === undefined && onPanel !== undefined && (
              <button
                type="button"
                className={`phone-icon-button${panel ? " on" : ""}`}
                aria-label="侧边栏"
                aria-expanded={panel !== undefined}
                aria-controls="phone-side-panel"
                onClick={() => {
                  if (panel) onPanelClose?.();
                  else onPanel({ kind: "overview" });
                }}
              >
                <Icon name="layout_right" size={22} />
              </button>
            )}
          </>,
          headerSlot,
        )}
      <Conversation
        session={session}
        assistantHistory={assistantHistory}
        assistantChat={
          assistantChat && {
            ...assistantChat,
            pending: mergePending(entry.pendingInputs, entry.outgoing).items,
            choose: (text) => submit({ text, attachments: [] }),
            withdraw: async (item) => {
              const draft = pendingDraft(entry.outgoing, item);
              try {
                await session.cancelInput(item.id);
                setFill((current) => ({ ...draft, append: true, seq: (current?.seq ?? 0) + 1 }));
              } finally {
                entry.pendingInputs = await session
                  .pendingInputs()
                  .catch(() => entry.pendingInputs);
                onChanged();
              }
            },
          }
        }
        onOpenSession={assistantChat?.onOpenSession}
        view={assistantHistory ? displayPart(view) : view}
        skills={skills}
        openWarnings={entry.warnings.map(phoneWarningText)}
        openUrl={openUrl}
        cwd={entry.workspace}
        shellKind={controls.shell?.effective?.kind}
        images={images}
        busy={running}
        backendUnavailable={entry.dead}
        localEntries={localTurnEntries(entry.outgoing, (key, data, mimeType) => {
          images.preview(key, data, mimeType);
        })}
        entryKey={(key) => entry.outgoing.keys.get(key) ?? key}
        remote
        hidePersistentPermissions
        hideRequests={!assistantChat}
        virtualize
        subscribeEvents={subscribeEvents}
        ensembleRecipientLabel={ensembleMember ? `@${ensembleMember.name}` : undefined}
        onOpenSuiteThread={
          view.suite !== undefined && onOpenSuiteThread !== undefined
            ? (threadId) => {
                const thread = view.suite?.threads.find((item) => item.threadId === threadId);
                if (thread !== undefined) onOpenSuiteThread(thread);
              }
            : undefined
        }
        {...(ensembleMember === undefined &&
        suiteThread === undefined &&
        view.meta?.agent === undefined
          ? {
              onResubmit: async (targetSeq, text, mode, workMode, quotes, attachments) => {
                // 同桌面 resubmit：先回退再按普通发送；重发带文本、附件、用户提交的执行方式与引用
                const list = attachments ?? [];
                const invalid = validateDraftAttachments(list);
                if (invalid !== undefined) throw new Error(invalid);
                const { tooLarge, messageBytes } = checkSubmitSize(text, list);
                if (tooLarge) {
                  throw new Error(submitOversizeMessage(messageBytes));
                }
                setBusy(true);
                try {
                  await sessions.rewind(entry, targetSeq, mode);
                } finally {
                  setBusy(false);
                }
                await submit({
                  text,
                  attachments: list,
                  ...(workMode ? { workMode } : {}),
                  ...(quotes?.length ? { quotes } : {}),
                });
              },
              onApprovePlan: approvePlan,
            }
          : {})}
        {...((ensembleMember === undefined && suiteThread === undefined) ||
        externalRecipe !== undefined
          ? {
              // ADR-0138 2026-12-22 修订 §1、§5：外部会话也有分叉（agent 声明 fork 时）、每轮改动与只还原文件
              ...(!assistantHistory &&
              onForked &&
              view.suite === undefined &&
              (view.meta?.agent === undefined || entry.externalFork === true)
                ? {
                    onFork: async (targetSeq: number) => {
                      const forked = await sessions.fork(entry, targetSeq);
                      onForked(forked.session.id);
                    },
                    forkLatestOnly: view.meta?.agent !== undefined,
                  }
                : {}),
              turnChanges: entry.turnChanges,
              onRewindFiles: async (seq) => {
                setBusy(true);
                try {
                  await sessions.rewind(entry, seq, "files");
                } finally {
                  setBusy(false);
                }
              },
              loadChangeDiff: (seq, path) => sessions.turnChangeDiff(entry, seq, path),
            }
          : {})}
      />
      {panel && (
        <PhoneSidePanel
          entry={entry}
          page={panel}
          connected={connected && !entry.dead}
          context={{
            load: loadContext,
            replaying: entry.replaying === true,
            key: `${view.entries.length}:${view.status}`,
          }}
          images={images}
          openUrl={openUrl}
          onNavigate={(next) => onPanel?.(next)}
          onBack={() => onPanelBack?.()}
          onClose={() => onPanelClose?.()}
          onOpenEnsemble={onOpenEnsemble}
          onOpenEnsembleMember={onOpenEnsembleMember}
          onOpenSuiteThread={onOpenSuiteThread}
          onError={onError}
          loadDiff={(seq, path) => sessions.turnChangeDiff(entry, seq, path)}
          shellKind={controls.shell?.effective?.kind}
        />
      )}
      {!assistantChat && (
        <TodoPanel
          items={view.todos}
          goal={view.goal}
          goalActions={{
            onStopGoal: () => session.stopGoal(),
            onResumeGoal: () => session.resumeGoal(),
            onCancelGoal: () => session.cancelGoal(),
          }}
          onGoalError={(error) => {
            onError(errorText(error));
          }}
          mobile={{
            collapsed: todoFold.collapsed,
            onChange: (next) => {
              setTodoFold({ sessionId: session.id, ready: true, collapsed: next });
              saveSessionTodosCollapsed(session.id, next, sessions);
            },
          }}
        />
      )}
      <PhoneComposer
        key={session.id}
        assistantDraft={assistantDraft}
        variant="session"
        controls={controls.controls}
        grantsFooter={<SessionGrants grants={grants} session={session} onManage={onManageGrants} />}
        running={running}
        disabled={connected && !entry.dead ? undefined : "电脑尚未连接"}
        skills={skills}
        externalAgents={agents}
        externalCommands={externalCommands}
        externalWorkModes={sessionWorkModes(
          view,
          running || !!entry.scheduled || observed || !!ensembleMember || !!suiteThread,
        )}
        externalEnsembleActive={view.ensemble?.status === "active"}
        onSubmit={submit}
        onInterrupt={() => {
          session.interrupt();
        }}
        pendingInputs={mergePending(entry.pendingInputs, entry.outgoing)}
        onUpdatePending={async (id, patch) => {
          try {
            await session.updateInput(id, {
              ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
              ...(patch.text !== undefined ? { input: { text: patch.text } } : {}),
            });
          } finally {
            entry.pendingInputs = await session.pendingInputs().catch(() => entry.pendingInputs);
          }
        }}
        onCancelPending={async (id) => {
          try {
            await session.cancelInput(id);
          } finally {
            entry.pendingInputs = await session.pendingInputs().catch(() => entry.pendingInputs);
          }
        }}
        onResumePending={async () => {
          setBusy(true);
          try {
            await session.resumeInputs();
          } finally {
            setBusy(false);
            entry.pendingInputs = await session.pendingInputs().catch(() => entry.pendingInputs);
          }
        }}
        onSlash={slash}
        fileRefs={plain ? null : { load: () => session.fileIndex(), key: view.turnCount }}
        fill={fill}
        inputHistory={() => sessionInputHistory(view.entries)}
        getVisionHint={controls.visionHint}
        allowAttachments={suiteThread === undefined}
        allowWorkMode={
          !assistantChat && suiteThread === undefined && !(ensembleMember && externalRecipe)
        }
      />
      {!assistantChat &&
        pendingKey !== undefined &&
        pendingKey !== dismissed &&
        connected &&
        (firstPermission !== undefined || view.pendingQuestion !== undefined) && (
          <div
            className="phone-sheet"
            role="dialog"
            aria-modal="true"
            aria-label={firstPermission !== undefined ? "权限面板" : "提问面板"}
          >
            {firstPermission !== undefined ? (
              firstPermission.kind === "subagent" ? (
                <PermissionCard
                  key={pendingKey}
                  pending={firstPermission.permission}
                  onRespond={(value) =>
                    reply.respondSubagentPermission(
                      firstPermission.permission.childSessionId,
                      firstPermission.permission.requestId,
                      value,
                    )
                  }
                  source={{
                    profile: firstPermission.permission.profile,
                    taskSummary: firstPermission.permission.taskSummary,
                  }}
                  primaryShortcut={panel === undefined}
                  cwd={entry.workspace}
                  shellKind={controls.shell?.effective?.kind}
                  hidePersistentPermissions
                />
              ) : (
                <PermissionCard
                  key={pendingKey}
                  pending={firstPermission.permission}
                  session={reply}
                  primaryShortcut={panel === undefined}
                  cwd={entry.workspace}
                  shellKind={controls.shell?.effective?.kind}
                  hidePersistentPermissions
                />
              )
            ) : view.pendingQuestion ? (
              <QuestionCard
                key={pendingKey}
                pending={view.pendingQuestion}
                session={reply}
                attachmentLimit={Math.floor(((16 * 1024 * 1024 - 64 * 1024) * 3) / 4) - 1024}
              />
            ) : null}
          </div>
        )}
    </>
  );
}

/**
 * 项目页底部的输入框：直接输入即在该目录新建会话。草稿控件不读设置（远程不开放
 * describeSettings），未选过的档位与预设显示「默认」，由 Core 解析项目默认。
 */
export function DraftComposer({
  runtime,
  workspace,
  connected,
  onCreate,
  restore,
  onRestoreUsed,
}: {
  runtime: RpcRuntime | undefined;
  workspace: string;
  connected: boolean;
  onCreate: (input: ComposerSubmit, options: PhoneCreateOptions) => Promise<void>;
  restore?: { text: string; attachments: ComposerSubmit["attachments"]; error: string } | undefined;
  onRestoreUsed?: () => void;
}) {
  const draft = useDraftControls(runtime, undefined, 0, workspace, false);
  const [skills, setSkills] = useState<SkillOverview[]>([]);
  useEffect(() => {
    setSkills([]);
    if (!runtime || !connected) return;
    let active = true;
    void Promise.resolve()
      .then(() => runtime.describeSkills({ workspaceRoot: workspace }))
      .then(
        (result) => {
          if (active) setSkills(result.skills);
        },
        () => undefined,
      );
    return () => {
      active = false;
    };
  }, [runtime, workspace, connected]);
  return (
    <PhoneComposer
      variant="draft"
      skills={skills}
      externalCommands={draft.externalCommands}

      controls={draft.controls}
      running={false}
      disabled={!connected ? "电脑尚未连接" : draft.loading ? "正在读取电脑上的模型…" : undefined}
      placeholder="输入消息"
      initialDraft={restore?.text}
      initialAttachments={restore?.attachments}
      initialError={restore ? `发送失败：${restore.error}` : undefined}
      onInitialUsed={onRestoreUsed}
      onSubmit={async (input) => {
        await onCreate(input, draft.createOptions());
        return true;
      }}
      onInterrupt={() => undefined}
      onSlash={() => Promise.reject(new Error("请先打开会话"))}
    />
  );
}
