/**
 * TUI 根组件（tui.md §2）：
 * - 有会话：欢迎区 + 启动通知块 + 回放区共用同一条 <Static> 流（Ink 单
 *   static 节点约束，见 StaticRow），只画一次 → 活动区 +
 *   权限对话框 + 弹层 + 输入行（上下横线）+ 分段状态栏；
 * - 无会话（首次配置，ADR-0019 第 4 条）：服务商页 → 模型页两步流程，
 *   完成后经注入的 openSession 回调创建会话再进入主界面。
 * 键位路由：Ctrl+C 忙时中断、空闲退出；Esc 忙时中断，空闲空输入双击打开回退；弹层优先自闭。
 * /resume：注入的 switchSession 回调执行切换；旧回放冻结进 Static，
 * 新会话重建 SessionView 重放（tui.md §4）。
 */
import { Box, Text, useApp, useInput, useStdout } from "ink";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import {
  listProviderPresets,
  logoutProvider,
  createPlatform,
  completeFileRefs,
  goalStatusLines,
  goalStopText,
  parseSkillSlash,
  parseWorkModeSlash,
  type FileIndexEntry,
  type ExternalAgentsDescription,
  type Clipboard,
  type ModelSettingsPatch,
  type ModelInfo,
  type ModelSettingsView,
  type ReasoningEffort,
  type PermissionReply,
  type ProviderOverview,
  type QuestionAnswer,
  type QuestionReply,
  type Runtime,
  type RuntimeSession,
  type SessionSummary,
  type ProviderPreset,
} from "@nocturne/core";
import type { spawn } from "node:child_process";

import {
  allPendingPermissions,
  IMAGE_MAX_BYTES,
  replaySessionView,
  type AggregatedPendingPermission,
  type RewindMode,
  type RewindTarget,
  type SessionView,
  type SuiteRecord,
  type SuiteThreadView,
  type ViewEntry,
} from "@nocturne/core/protocol";

import {
  contextLines,
  errText,
  helpLines,
  modelErrorText,
  runSlash,
  sessionNotes,
  type OverlayName,
  type ProviderBridge,
  type ProviderWizardStart,
} from "./commands.js";
import { interleaveClient, type ClientLine } from "./client-lines.js";
import { copyText } from "./clipboard.js";
import { composerWindow } from "./cursor.js";
import { checkImage, createImageStore, droppedImage } from "./images.js";
import { createFileStore } from "./files.js";
import { renderAssistant, splitMarkdownBlocks, takeMarkdownBlocks } from "./markdown.js";
import type { FocusSource, MouseSource } from "./mouse.js";
import { createClickTracker } from "./click.js";
import { inlinePageTitle } from "./attachment-line.js";
import { writeInlinePageShell } from "./inline-page-open.js";
import { BROWSER_OPEN_FAILED, openLocalFile, openLoginBrowser } from "./provider-login.js";
import type { DialogMouseFrame } from "./components/dialog/mouse.js";
import { createPasteStore } from "./paste.js";
import { resumeLabel } from "./resume-label.js";
import { PendingInputsPanel, pendingPanelRows } from "./components/pending-inputs.js";
import {
  bindLocalPending,
  localPendingItems,
  localUserEntry,
  reconcileLocals,
  type TuiLocal,
} from "./outgoing.js";
import { frameBudget } from "./frame.js";
import { truncateLine } from "./format.js";
import {
  searchInputHistory,
  splitHighlightSegments,
  truncateHighlightSegments,
  type MatchRange,
} from "./history-search.js";
import { isAltM, noteBareEscape, shouldSwallowAfterEscape } from "./keys.js";
import {
  layoutEntry,
  layoutLive,
  NEW_CONTENT_HINT,
  SCROLLED_HINT,
  transcriptBlocks,
} from "./lines.js";
import {
  applyClamp,
  scrollFollow,
  scrollPage,
  scrollToBottom,
  scrollToTop,
  type ScrollState,
} from "./scroll.js";
import {
  colFromDisplay,
  selCopyText,
  selIsEmpty,
  selRangeOnLine,
  selSegments,
  type Selection,
} from "./selection.js";
import {
  completeSlash,
  parseExternalAgentSlash,
  PRESET_NAMES,
  type Candidate,
} from "./slash-catalog.js";
import {
  countLaidLines,
  layoutCached,
  reanchorFromBottom,
  anchorFromBottom,
  selectVisible,
  type LaidLine,
  type LineBlock,
  type VisibleWindow,
} from "./viewport.js";
import { emptyWelcomeLines, welcomeLines } from "./welcome.js";
import { APP_VERSION } from "./version.js";
import { Composer } from "./components/composer.js";
import { ConfirmBox } from "./components/confirm-box.js";
import { InputCursor } from "./components/input-cursor.js";
import { ModelPicker, type PickerScope } from "./components/model-picker.js";
import { Panel } from "./components/panel.js";
import { PermissionDialog, permissionDialogRows } from "./components/permission-dialog.js";
import { PickList, type PickItem } from "./components/pick-list.js";
import { SessionSearch } from "./components/session-search.js";
import { QuestionDialog, questionDialogRows } from "./components/question-dialog.js";
import {
  ProviderPage,
  type ProviderOp,
  type ProviderToggleBridge,
} from "./components/provider-page.js";
import { Subagents } from "./components/subagents.js";
import { Tasks } from "./components/tasks.js";
import { StatusBar, type EffortSegment, type StatusHighlight } from "./components/status-bar.js";
import { ThemePage } from "./components/theme-page.js";
import { SettingsPage } from "./components/settings-page.js";
import { GrantsPage } from "./components/grants-page.js";
import { RewindPage } from "./components/rewind-page.js";
import { TodoPanel, todoPanelRows } from "./components/todo-panel.js";
import { EnsembleBoard } from "./components/ensemble-board.js";
import { EnsembleStrip, ensembleStripRows } from "./components/ensemble-strip.js";
import { SuiteOverview } from "./components/suite-overview.js";
import { SuiteStrip, suiteStripRows } from "./components/suite-strip.js";
import { Transcript, type TranscriptItem } from "./components/transcript.js";
import { useAltScreen, waitCommit } from "./alt-screen.js";
import { WizardView } from "./components/wizard-view.js";
import { TuiEnvContext, glyphs, type TuiEnv } from "./env.js";
import { useOptionalSessionView, useSessionView, usePendingInputs } from "./session-view.js";
import { useGenerationSpeed } from "./speed.js";
import stringWidth from "string-width";
import { useReasoning } from "./reasoning.js";
import { useNotifyBell, useEnsembleMemberBell, useSuiteThreadBell } from "./notify.js";
import { matchSuiteTarget } from "./text-format-suite.js";
import { useTheme, type ThemeId } from "./theme.js";
import type { NewSessionFn, OpenSuiteFn, SwitchSessionFn } from "./types.js";
import type { ConsoleLines } from "./console-capture.js";
import { useProviderWizard } from "./wizard-io.js";
import { safeLoginError } from "./provider-login.js";

const EMPTY_WINDOW: VisibleWindow = {
  lines: [],
  atTop: true,
  atBottom: true,
  clampedFromBottom: 0,
  collectedLength: 0,
  sliceStart: 0,
  exhausted: true,
};

interface SeqJump {
  seq?: number | undefined;
  query?: string | undefined;
}

function findEntryBySeq(entries: readonly ViewEntry[], seq: number): ViewEntry | undefined {
  return entries.find((e) => e.seq === seq || (e.kind === "tool" && e.completedSeq === seq));
}

function computeEntryScroll(
  blocks: readonly LineBlock[],
  entryKey: string,
  query: string | undefined,
  width: number,
  conversationHeight: number,
  cache: Map<string, LaidLine[]>,
): ScrollState {
  let total = 0;
  let blockStart = -1;
  let blockLines: LaidLine[] = [];
  for (const b of blocks) {
    const lines = layoutCached(b, width, cache);
    if (b.key === entryKey) {
      blockStart = total;
      blockLines = lines;
    }
    total += lines.length;
  }
  if (blockStart < 0) return scrollToBottom();
  const blockLen = blockLines.length;
  const bottomRows = Math.max(0, conversationHeight);
  if (total - blockStart <= bottomRows) {
    return scrollToBottom();
  }
  const viewport = Math.max(1, conversationHeight - 1);
  let topRow: number;
  if (blockLen <= viewport) {
    const lead = Math.floor((viewport - blockLen) / 2);
    topRow = Math.max(0, Math.min(blockStart - lead, total - viewport));
  } else {
    const needle = query?.trim().toLowerCase() ?? "";
    const hitOffset =
      needle !== "" ? blockLines.findIndex((line) => line.text.toLowerCase().includes(needle)) : -1;
    if (hitOffset >= viewport) {
      topRow = Math.max(
        0,
        Math.min(blockStart + hitOffset - Math.floor(viewport / 2), total - viewport),
      );
    } else {
      topRow = Math.max(0, Math.min(blockStart, total - viewport));
    }
  }
  const fromBottom = Math.max(0, total - (topRow + viewport));
  return fromBottom === 0 ? scrollToBottom() : { follow: false, fromBottom, newContent: false };
}

/** 未完成工具及其后的条目留在活动区；前缀可写入 <Static>。 */
export function splitCompletedPrefix(entries: readonly ViewEntry[]): {
  prefix: ViewEntry[];
  tail: ViewEntry[];
} {
  const cut = entries.findIndex(
    (e) => e.kind === "tool" && (e.status === "awaiting_permission" || e.status === "running"),
  );
  if (cut < 0) return { prefix: [...entries], tail: [] };
  return { prefix: entries.slice(0, cut), tail: entries.slice(cut) };
}

export const splitTextBlocks = splitMarkdownBlocks;

/**
 * 磁盘上的输入历史与读取期间新提交的条目合并。新条目的写入可能已先于
 * 读取落盘，此时 stored 末尾与 recent 开头重叠，只追加未重叠的部分。
 */
export function mergeInputHistory(stored: readonly string[], recent: readonly string[]): string[] {
  let overlap = Math.min(stored.length, recent.length);
  while (overlap > 0) {
    const tail = stored.slice(stored.length - overlap);
    if (tail.every((row, i) => row === recent[i])) break;
    overlap--;
  }
  return [...stored, ...recent.slice(overlap)].slice(-1000);
}

/**
 * 持久化助手条目 → 写入回滚区的块条目。流式期间已写入的前缀按字符位置
 * 记账（written），这里只切剩余部分；键含尝试序号与绝对偏移，晋升后不重发。
 */
function assistantBlocks(
  entry: Extract<ViewEntry, { kind: "assistant" }>,
  written: Map<string, number>,
  attempt: number,
): TranscriptItem[] {
  const from = Math.min(written.get(entry.messageId) ?? 0, entry.text.length);
  const { blocks } = splitMarkdownBlocks(entry.text.slice(from), true);
  written.set(entry.messageId, entry.text.length);
  // 空消息补一行占位；流式已写满时仅中断消息还要补"（中断）"标记行
  if (blocks.length === 0 && (from === 0 || entry.finishReason === "aborted")) blocks.push("");
  let at = from;
  return blocks.map((text, i) => {
    const key = `${entry.key}:try${attempt}:@${at}`;
    const bodyContinued = at > 0;
    at += text.length;
    return {
      ...entry,
      key,
      bodyContinued,
      text,
      reasoning: i === 0 ? entry.reasoning : "",
      finishReason: i === blocks.length - 1 ? entry.finishReason : "stop",
    };
  });
}

export interface SetupFlowSpec {
  /** 起始页：1=服务商页；2=跳过第 1 步直接进模型选择页（已有服务商但无默认模型） */
  step?: 1 | 2 | undefined;
  /**
   * 流程完成后打开会话（nctrn 首次运行）：缺省时为 nctrn setup
   * 独立命令形态——流程结束即退出（code 0）。
   */
  openSession?: ((model: string) => Promise<RuntimeSession>) | undefined;
}

/** SetupFlow 的收尾：交给外层 App——新会话挂载主界面，或带退出码结束 */
export type SetupDone =
  | { kind: "session"; session: RuntimeSession }
  | { kind: "exit"; code: number; message?: string | undefined };

export interface AppProps {
  /** 已打开的会话；undefined = 首次配置流程形态（setup 必给） */
  session?: RuntimeSession | undefined;
  runtime: Runtime;
  onThemeChange?: ((id: ThemeId) => void) | undefined;
  env: TuiEnv;
  switchSession?: SwitchSessionFn | undefined;
  newSession?: NewSessionFn | undefined;
  openSuite?: OpenSuiteFn | undefined;
  /** /provider 与全屏页的配置桥（cli 注入）；缺省时相关命令提示不可用 */
  provider?: ProviderBridge | undefined;
  /** 首次配置流程（session 为 undefined 时生效） */
  setup?: SetupFlowSpec | undefined;
  /**
   * 普通屏幕（行内）模式：<Static> 回滚区 + 页面临时备用屏。
   * 缺省为全屏：视口滚动、鼠标选中复制、页面同屏（ADR-0021 第 1 条）。
   */
  inline?: boolean | undefined;
  /** 全屏模式的鼠标事件源（runTui 的 stdin 包装提供；测试可注入假源） */
  mouse?: MouseSource | undefined;
  /** 终端焦点态（ADR-0056 §3；runTui 的 stdin 包装记录焦点回送，测试可注入） */
  focus?: FocusSource | undefined;
  /** Ink 帧外写出通道（OSC 52 序列经 cursor.ts 代理直落 stdout） */
  writeOob?: ((data: string) => boolean) | undefined;
  /** 全屏输出层取得当前视口边界与页面身份。 */
  onOutputLayout?: ((conversation: number, page: string) => void) | undefined;
  /** 复制用的 spawn（测试注入 mock；缺省 node:child_process.spawn） */
  copySpawn?: typeof spawn | undefined;
  /** 用系统浏览器打开本地文件（测试注入；缺省 openLocalFile） */
  openFile?: ((file: string) => Promise<boolean>) | undefined;
  clipboard?: Clipboard | undefined;
  clipboardPlatform?: NodeJS.Platform | undefined;
  /** 全屏退出前把对话铺成行写回主屏（runTui 注入容器，App 填实现） */
  transcriptOut?: { current?: (() => string[]) | undefined } | undefined;
  /** 结束回调：让 runTui 带出退出码与 stderr 提示（默认退出码 0） */
  onExitResult?: ((code: number, message?: string) => void) | undefined;
  /** 当前会话 id 变化时通知 runTui，退出提示要用切换后的 id */
  onSessionId?: ((id: string) => void) | undefined;
  /** 全屏接管的 console 输出（含 Node 进程警告），转成对话区本地提示行 */
  consoleLines?: ConsoleLines | undefined;
}

/**
 * 服务商页/模型页共享的数据与操作（SessionApp 与 SetupFlow 两处使用）：
 * describeProviders 数据、内嵌向导、四个操作（key/refresh/thinking/remove）、
 * 只读提示与结果行。业务逻辑全部走 Core 公开 API（provider-setup.md 第 6 节）。
 */
function useProviderOps(
  provider: ProviderBridge | undefined,
  runtime: Runtime,
): {
  entries: readonly ProviderOverview[];
  presets: readonly ProviderPreset[];
  wizard: ReturnType<typeof useProviderWizard>;
  notice: string | undefined;
  busyText: string | undefined;
  reload: () => Promise<void>;
  startWizard: (presetId: string) => void;
  runOp: (providerId: string, op: ProviderOp) => void;
  confirmRemove: (providerId: string) => void;
  readonlyHint: (entry: ProviderOverview) => string;
  listModels: (providerId: string) => Promise<ModelSettingsView[]>;
  saveModel: (
    providerId: string,
    modelId: string,
    patch: ModelSettingsPatch,
  ) => Promise<string | undefined>;
  /** 启停桥（ADR-0054 §5）：读 Core 的 disabled/enabled，写经 Runtime 开关接口 */
  toggle: ProviderToggleBridge | undefined;
} {
  const [entries, setEntries] = useState<readonly ProviderOverview[]>([]);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [busyText, setBusyText] = useState<string | undefined>(undefined);
  const wizard = useProviderWizard(provider?.config);
  const presets = useMemo(() => listProviderPresets(), []);

  const reload = useCallback(async () => {
    if (provider === undefined) return;
    setEntries(await provider.config.describeProviders(provider.workspaceRoot));
  }, [provider]);

  const afterWizard = useCallback(
    (outcome: {
      kind: string;
      providerId?: string;
      modelCount?: number;
      message?: string;
    }): void => {
      void (async () => {
        if (provider !== undefined) {
          await provider.updateProviders(await provider.reloadConfig());
          await reload();
        }
        if (outcome.kind === "added") {
          setNotice(
            `已保存 ${outcome.providerId}${(outcome.modelCount ?? 0) > 0 ? `，${outcome.modelCount} 个模型` : ""}`,
          );
        } else if (outcome.kind === "key-updated") {
          setNotice(`已更新 ${outcome.providerId} 的密钥`);
        } else if (outcome.kind === "logged-in") {
          setNotice(`已登录 ${outcome.providerId}`);
        } else if (outcome.kind === "error") {
          setNotice(`! ${outcome.message ?? ""}`);
        }
      })();
    },
    [provider, reload],
  );

  const startWizard = useCallback(
    (presetId: string): void => {
      wizard.start({ kind: "add", presetId }, afterWizard);
    },
    [wizard, afterWizard],
  );

  const runOp = useCallback(
    (providerId: string, op: ProviderOp): void => {
      if (provider === undefined) return;
      if (op === "key" || op === "login") {
        wizard.start({ kind: op, providerId }, afterWizard);
        return;
      }
      if (op === "logout") {
        void (async () => {
          try {
            await logoutProvider(provider.config, providerId);
            await provider.updateProviders(await provider.reloadConfig());
            await reload();
            setNotice(`已退出登录 ${providerId}`);
          } catch (error) {
            setNotice(`! ${safeLoginError(error).message}`);
          }
        })();
        return;
      }
      // refresh：同步执行（页面 busyText 显示进行中）
      void (async () => {
        setBusyText(`正在获取 ${providerId} 的模型列表…`);
        try {
          const warning = await provider.config.refreshUpstreamLimits(providerId);
          await provider.updateProviders(await provider.reloadConfig());
          await reload();
          setNotice(
            `已刷新 ${providerId} 的上游模型列表${warning !== undefined ? `；${warning}` : ""}`,
          );
        } catch (e) {
          setNotice(`! ${errText(e)}`);
        } finally {
          setBusyText(undefined);
        }
      })();
    },
    [provider, wizard, afterWizard, reload],
  );

  const confirmRemove = useCallback(
    (providerId: string): void => {
      if (provider === undefined) return;
      void (async () => {
        try {
          await provider.config.removeSetupProvider(providerId);
          await provider.updateProviders(await provider.reloadConfig());
          await reload();
          setNotice(`已删除 ${providerId}`);
        } catch (e) {
          setNotice(`! ${errText(e)}`);
        }
      })();
    },
    [provider, reload],
  );

  const readonlyHint = useCallback(
    (entry: ProviderOverview): string => {
      switch (entry.origin) {
        case "user":
          return `"${entry.id}" 手写在 ${provider?.config.nocturneHome ?? "~/.nocturne"}/config.json；页面内只读，请编辑该文件`;
        case "project":
          return `"${entry.id}" 手写在项目配置 .nocturne/config.json；页面内只读，请编辑该文件`;
        case "env":
        case "cli":
          return `"${entry.id}" 来自环境变量/命令行参数；页面内只读`;
        default:
          return `"${entry.id}" 为只读条目`;
      }
    },
    [provider],
  );

  const listModels = useCallback(
    async (providerId: string): Promise<ModelSettingsView[]> => {
      if (provider === undefined) return [];
      return await provider.config.listModelSettings(providerId, provider.workspaceRoot);
    },
    [provider],
  );

  const saveModel = useCallback(
    async (
      providerId: string,
      modelId: string,
      patch: ModelSettingsPatch,
    ): Promise<string | undefined> => {
      if (provider === undefined) return "当前环境不支持模型设置编辑";
      try {
        await provider.config.saveModelSettings(providerId, modelId, patch, provider.workspaceRoot);
        await provider.updateProviders(await provider.reloadConfig());
        await reload();
        setNotice(`已保存 ${providerId}/${modelId}`);
        return undefined;
      } catch (e) {
        return errText(e);
      }
    },
    [provider, reload],
  );

  // 启停桥（ADR-0054 §5/A）：读只认 Core（ProviderOverview.enabled /
  // ModelInfo.disabled / describeToggleImpact），写走 Runtime 的开关接口，
  // 成功后 reload 刷新 describeProviders 的计数与列表。
  const toggle = useMemo<ProviderToggleBridge | undefined>(() => {
    if (provider === undefined) return undefined;
    const ws = provider.workspaceRoot;
    return {
      disabledModels: (providerId) =>
        runtime
          .listModels({ includeDisabled: true, ...(ws !== undefined ? { workspaceRoot: ws } : {}) })
          .filter((m) => m.ref.provider === providerId && m.disabled === "model")
          .map((m) => m.ref.model),
      impact: (providerId, models) =>
        runtime.describeToggleImpact({
          provider: providerId,
          ...(models !== undefined ? { models: [...models] } : {}),
        }),
      setProviderEnabled: async (providerId, enabled) => {
        await runtime.setProviderEnabled({ provider: providerId, enabled });
        await reload();
      },
      setModelsEnabled: async (providerId, models, enabled) => {
        await runtime.setModelsEnabled({ provider: providerId, models: [...models], enabled });
        await reload();
      },
    };
  }, [provider, runtime, reload]);

  return {
    entries,
    presets,
    wizard,
    notice,
    busyText,
    reload,
    startWizard,
    runOp,
    confirmRemove,
    readonlyHint,
    listModels,
    saveModel,
    toggle,
  };
}

/** 首次配置流程（无会话形态）：服务商页 →（无默认模型时）模型页；inline 走临时备用屏 */
function SetupFlow({
  runtime,
  provider,
  setup,
  inline,
  mouse,
  copySpawn,
  onOutputLayout,
  onDone,
}: {
  runtime: Runtime;
  provider: ProviderBridge;
  setup: SetupFlowSpec;
  inline: boolean;
  mouse?: MouseSource | undefined;
  copySpawn?: typeof spawn | undefined;
  onOutputLayout?: ((conversation: number, page: string) => void) | undefined;
  onDone: (d: SetupDone) => void;
}): React.JSX.Element | null {
  const theme = useTheme();
  const { stdout } = useStdout();
  const alt = useAltScreen(inline);
  const dialogMouse = useRef<DialogMouseFrame | undefined>(undefined);
  const dialogClicks = useRef(createClickTracker());
  const reportDialogMouse = useCallback((next: DialogMouseFrame | undefined): void => {
    if (next?.layer !== dialogMouse.current?.layer) dialogClicks.current.reset();
    dialogMouse.current = next;
  }, []);
  useEffect(() => {
    if (inline || mouse === undefined) return;
    return mouse.subscribe((event) => {
      const frame = dialogMouse.current;
      if (frame === undefined) return;
      if (event.type === "wheel") frame.wheel(event);
      else {
        const id = dialogClicks.current.feed(event, frame.boxes);
        if (id !== undefined) frame.click(id, event);
      }
    });
  }, [inline, mouse]);
  const [width, setWidth] = useState(stdout.columns || 80);
  const [rows, setRows] = useState(stdout.rows || 24);
  useEffect(() => {
    const on = (): void => {
      setWidth(stdout.columns || 80);
      setRows(stdout.rows || 24);
    };
    stdout.on("resize", on);
    return () => {
      stdout.off("resize", on);
    };
  }, [stdout]);
  const frame = frameBudget(rows, 0);

  const ops = useProviderOps(provider, runtime);
  const [page, setPage] = useState<"provider" | "model">(setup.step === 2 ? "model" : "provider");
  const [ready, setReady] = useState(false);
  const readyCommitted = useRef(false);
  useLayoutEffect(() => {
    readyCommitted.current = ready;
  }, [ready]);

  useEffect(() => {
    void ops.reload().finally(() => {
      void alt.enter(async () => {
        setReady(true);
        await waitCommit(readyCommitted, true);
      });
    });
  }, [ops.reload]);

  const finish = useCallback(
    (d: SetupDone): void => {
      void alt
        .leave(async () => {
          setReady(false);
          await waitCommit(readyCommitted, false);
        })
        .then(() => {
          onDone(d);
        });
    },
    [alt, onDone],
  );

  /** 第 1 步 Esc：无默认模型 → 第 2 步模型页；否则收尾（openSession 时用默认模型开新会话） */
  const finishStep1 = useCallback((): void => {
    const def = runtime.defaultModel();
    if (def !== undefined) {
      if (setup.openSession !== undefined) {
        void (async () => {
          try {
            const session = await (setup.openSession as (model: string) => Promise<RuntimeSession>)(
              `${def.provider}/${def.model}`,
            );
            finish({ kind: "session", session });
          } catch (e) {
            finish({ kind: "exit", code: 1, message: errText(e) });
          }
        })();
      } else {
        finish({ kind: "exit", code: 0 });
      }
      return;
    }
    setPage("model");
  }, [runtime, setup, finish]);

  /** 选中模型：成对保存默认模型与档位，再交给 openSession 或退出 */
  const pick = useCallback(
    (ref: string, setDefault: boolean, effort: ReasoningEffort | null): void => {
      void (async () => {
        try {
          if (setDefault) {
            await runtime.setDefaultModel(ref, effort);
          }
          if (setup.openSession !== undefined) {
            const session = await setup.openSession(ref);
            finish({ kind: "session", session });
          } else {
            finish({ kind: "exit", code: 0 });
          }
        } catch (e) {
          finish({ kind: "exit", code: 1, message: errText(e) });
        }
      })();
    },
    [runtime, setup, finish],
  );

  // Ctrl+C：先回主屏再退出，不把终端留在备用屏（ADR-0017/0019）
  useInput((ch, key) => {
    if (key.ctrl && ch === "c") {
      ops.wizard.cancel();
      finish({ kind: "exit", code: 0 });
    }
  });

  if (!ready) {
    return null;
  }
  onOutputLayout?.(0, `setup-${page}`);

  if (page === "provider") {
    return (
      <ProviderPage
        presets={ops.presets}
        entries={ops.entries}
        wizard={ops.wizard.state.running ? ops.wizard : undefined}
        onStartWizard={(presetId) => {
          ops.startWizard(presetId);
        }}
        onOp={(id, op) => {
          ops.runOp(id, op);
        }}
        onReadonlyHint={ops.readonlyHint}
        onConfirmRemove={(id) => {
          ops.confirmRemove(id);
        }}
        onListModels={ops.listModels}
        onSaveModel={ops.saveModel}
        toggle={ops.toggle}
        onClose={finishStep1}
        notice={ops.notice}
        busyText={ops.busyText}
        stepLabel="第 1 步，共 2 步"
        width={width}
        height={frame.frameHeight}
        termRows={rows}
        onMouseFrame={inline ? undefined : reportDialogMouse}
        copySpawn={copySpawn}
        active
      />
    );
  }

  const entries = ops.entries;
  const configured = new Set(entries.map((p) => p.id));
  return (
    <Box flexDirection="column" width={width} height={frame.frameHeight}>
      <Text color={theme.info}>第 2 步，共 2 步 — 选择模型并设为默认</Text>
      <ModelPicker
        models={runtime.listModels()}
        recents={runtime.listRecentModels()}
        providers={entries}
        presets={ops.presets.filter((p) => !configured.has(p.id))}
        current={undefined}
        defaultModel={runtime.defaultModel()}
        savedEffort={
          runtime.describeSettings().find((item) => item.key === "reasoningEffort")?.saved as
            ReasoningEffort | undefined
        }
        wizard={ops.wizard.state.running ? ops.wizard : undefined}
        onStartWizard={(presetId) => {
          ops.startWizard(presetId);
        }}
        onPick={pick}
        onClose={() => {
          finish(
            setup.openSession !== undefined
              ? { kind: "exit", code: 2, message: "未选择模型；可运行 nctrn setup 或 --model 指定" }
              : { kind: "exit", code: 0 },
          );
        }}
        width={width}
        height={Math.max(1, frame.frameHeight - 1)}
        onMouseFrame={inline ? undefined : reportDialogMouse}
        copySpawn={copySpawn}
        active
      />
    </Box>
  );
}

export function App({
  session: initialSession,
  runtime,
  onThemeChange,
  env,
  switchSession,
  newSession,
  openSuite,
  provider,
  setup,
  inline,
  mouse,
  focus,
  writeOob,
  onOutputLayout,
  copySpawn,
  openFile,
  clipboard,
  clipboardPlatform,
  transcriptOut,
  onExitResult,
  onSessionId,
  consoleLines,
}: AppProps): React.JSX.Element | null {
  const { exit } = useApp();
  const [session, setSession] = useState<RuntimeSession | undefined>(initialSession);

  const onSetupDone = useCallback(
    (d: SetupDone): void => {
      if (d.kind === "session") {
        onSessionId?.(d.session.id);
        setSession(d.session);
        return;
      }
      onExitResult?.(d.code, d.message);
      exit();
    },
    [exit, onExitResult, onSessionId],
  );

  if (session === undefined) {
    return (
      <TuiEnvContext.Provider value={env}>
        {provider !== undefined && setup !== undefined ? (
          <SetupFlow
            runtime={runtime}
            provider={provider}
            setup={setup}
            inline={inline === true}
            mouse={mouse}
            copySpawn={copySpawn}
            onOutputLayout={onOutputLayout}
            onDone={onSetupDone}
          />
        ) : null}
      </TuiEnvContext.Provider>
    );
  }

  return (
    <SessionApp
      session={session}
      runtime={runtime}
      onThemeChange={onThemeChange}
      env={env}
      switchSession={switchSession}
      newSession={newSession}
      openSuite={openSuite}
      provider={provider}
      inline={inline === true}
      mouse={mouse}
      focus={focus}
      writeOob={writeOob}
      onOutputLayout={onOutputLayout}
      copySpawn={copySpawn}
      openFile={openFile}
      clipboard={clipboard}
      clipboardPlatform={clipboardPlatform}
      transcriptOut={transcriptOut}
      onSessionId={onSessionId}
      consoleLines={consoleLines}
    />
  );
}

function SessionApp({
  session: initialSession,
  runtime,
  onThemeChange,
  env,
  switchSession,
  newSession,
  openSuite,
  provider,
  inline = false,
  mouse,
  focus,
  writeOob,
  onOutputLayout,
  copySpawn,
  openFile,
  clipboard,
  clipboardPlatform,
  transcriptOut,
  onSessionId,
  consoleLines,
}: {
  session: RuntimeSession;
  runtime: Runtime;
  onThemeChange?: ((id: ThemeId) => void) | undefined;
  env: TuiEnv;
  switchSession?: SwitchSessionFn | undefined;
  newSession?: NewSessionFn | undefined;
  openSuite?: OpenSuiteFn | undefined;
  provider?: ProviderBridge | undefined;
  /** 普通屏幕（行内）模式；缺省 false = 全屏 */
  inline?: boolean | undefined;
  mouse?: MouseSource | undefined;
  focus?: FocusSource | undefined;
  writeOob?: ((data: string) => boolean) | undefined;
  onOutputLayout?: ((conversation: number, page: string) => void) | undefined;
  copySpawn?: typeof spawn | undefined;
  openFile?: ((file: string) => Promise<boolean>) | undefined;
  clipboard?: Clipboard | undefined;
  clipboardPlatform?: NodeJS.Platform | undefined;
  transcriptOut?: { current?: (() => string[]) | undefined } | undefined;
  onSessionId?: ((id: string) => void) | undefined;
  consoleLines?: ConsoleLines | undefined;
}): React.JSX.Element {
  const theme = useTheme();
  const fullscreen = !inline;
  const { exit } = useApp();
  const { stdout } = useStdout();
  const alt = useAltScreen(!fullscreen);
  const [width, setWidth] = useState(stdout.columns || 80);
  const [rows, setRows] = useState(stdout.rows || 24);

  // resize 跟随：Ink 不因终端 resize 自动重渲染
  useEffect(() => {
    const on = (): void => {
      setWidth(stdout.columns || 80);
      setRows(stdout.rows || 24);
    };
    stdout.on("resize", on);
    return () => {
      stdout.off("resize", on);
    };
  }, [stdout]);

  // /resume 切换：session 变为新会话（useSessionView 自动重放新日志）
  // Ensemble 成员会话（tui.md §6）：指挥会话 `maestro` 始终打开，成员只是叠在上面的显示视图；
  // 下文的 `session` / `view` 指当前显示的会话，状态块与留言板读指挥
  const [maestro, setSession] = useState(initialSession);
  const [memberSession, setMemberSession] = useState<
    { session: RuntimeSession; name: string } | undefined
  >(undefined);
  const memberRef = useRef(memberSession);
  memberRef.current = memberSession;
  const [suiteThreadSession, setSuiteThreadSession] = useState<
    { session: RuntimeSession; threadId: string; title: string } | undefined
  >(undefined);
  const suiteThreadRef = useRef(suiteThreadSession);
  suiteThreadRef.current = suiteThreadSession;
  const session = suiteThreadSession?.session ?? memberSession?.session ?? maestro;
  const coordView = useSessionView(maestro);
  const childView = useOptionalSessionView(suiteThreadSession?.session ?? memberSession?.session);
  const view = childView ?? coordView;
  const coordEnsemble = coordView.ensemble;
  const coordSuite = coordView.suite;
  // 待发输入（ADR-0070）：运行中插话/排队，临时状态按整份快照覆盖
  const pendingInputs = usePendingInputs(session);
  const [pendingIndex, setPendingIndex] = useState(0);
  const [editingPending, setEditingPending] = useState<string | undefined>(undefined);
  const pendingInputsRef = useRef(pendingInputs);
  pendingInputsRef.current = pendingInputs;
  const [locals, setLocals] = useState<TuiLocal[]>([]);
  const localSeqRef = useRef(0);
  // 视图原地更新：用 revision 驱动重算，entries 的引用不变
  const shownLocals = useMemo(
    () => reconcileLocals(locals, view.entries, pendingInputs, view.turnCount),
    [locals, view.entries, pendingInputs, view.revision, view.turnCount],
  );
  useEffect(() => {
    setLocals((list) => {
      const next = reconcileLocals(list, view.entries, pendingInputs, view.turnCount);
      return next.length === list.length ? list : next;
    });
  }, [view.entries, pendingInputs, view.revision, view.turnCount]);
  const pendingIndexRef = useRef(0);
  const editingPendingRef = useRef<string | undefined>(undefined);
  /** 早于 pushLine 定义的效果里要用它提示原因 */
  const pushLineRef = useRef<((line: string) => void) | undefined>(undefined);
  useEffect(() => {
    const count = pendingInputs.items.length;
    setPendingIndex((index) => (count === 0 ? 0 : Math.min(index, count - 1)));
    if (
      editingPendingRef.current !== undefined &&
      !pendingInputs.items.some((i) => i.id === editingPendingRef.current)
    ) {
      // 正在编辑的条目已被 Turn 取走：退出编辑态，提示原因
      editingPendingRef.current = undefined;
      setEditingPending(undefined);
      pushLineRef.current?.("! 这条待发消息已经发出，编辑没保存");
    }
  }, [pendingInputs]);
  useEffect(() => {
    pendingIndexRef.current = pendingIndex;
  }, [pendingIndex]);
  useEffect(() => {
    editingPendingRef.current = editingPending;
  }, [editingPending]);
  // 通知响铃（ADR-0056 §3）：终端没在看时三类事件各响一次 BEL（帧外写出）
  useNotifyBell({ session, runtime, focus, writeOob });
  // 成员的新待确认请求（实时到达）同样响铃；正在看的成员由上面那条覆盖
  useEnsembleMemberBell({
    session: maestro,
    runtime,
    focus,
    writeOob,
    viewing: memberSession?.name,
  });
  // 组曲线程的新待确认请求 / 提问（实时到达）同样响铃；正在看的线程由上面那条覆盖
  useSuiteThreadBell({
    session: maestro,
    runtime,
    focus,
    writeOob,
    viewing: suiteThreadSession?.threadId,
  });
  const { parts: reasoning, now: reasoningNow } = useReasoning(session);
  const speed = useGenerationSpeed(session);
  // 成员会话/指挥会话的自动投递不露出 `<ensemble-post>` / `<thread-report>` 标签；线程视图显示线程标题
  const baseTitle =
    view.title !== undefined && /^<(?:ensemble-post|thread-report)[^>]*>/u.test(view.title)
      ? undefined
      : view.title;
  const suiteThreadTitle =
    suiteThreadSession !== undefined
      ? (coordSuite?.threads.find((t) => t.threadId === suiteThreadSession.threadId)?.title ??
        suiteThreadSession.title)
      : undefined;
  const title = suiteThreadTitle ?? baseTitle;
  useEffect(() => {
    onSessionId?.(maestro.id);
  }, [maestro, onSessionId]);
  const [input, setInput] = useState("");
  const [cursor, setCursor] = useState(0);
  const [rewindImageHint, setRewindImageHint] = useState<string>();
  const inputRef = useRef("");
  const cursorRef = useRef(0);
  const images = useMemo(() => createImageStore(), []);
  const files = useMemo(() => createFileStore(), []);
  const pastes = useMemo(() => createPasteStore(), []);
  const imagePlatform = useMemo(() => createPlatform(), []);
  const updateInput = (value: string, at: number): void => {
    setRewindImageHint(undefined);
    inputRef.current = value;
    cursorRef.current = at;
    images.prune(value);
    files.prune(value);
    setInput(value);
    setCursor(at);
    setCompletionIndex(0);
    setCompletionOn(!historySearchOpenRef.current);
  };
  const [inputHistory, setInputHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | undefined>(undefined);
  const [historyDraft, setHistoryDraft] = useState("");
  const [overlay, setOverlay] = useState<OverlayName | undefined>(undefined);
  const [backgroundCount, setBackgroundCount] = useState(0);
  const [shellOutputs, setShellOutputs] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    let active = true;
    const refresh = () => {
      void runtime
        .listSubagents({ parentSessionId: session.id })
        .then((items) => {
          if (active)
            setBackgroundCount(
              items.filter((item) => item.background && item.state === "running").length,
            );
        })
        .catch(() => undefined);
    };
    refresh();
    const timer = setInterval(refresh, 1000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [runtime, session]);
  const [clientLines, setClientLines] = useState<ClientLine[]>([]);
  const clientLineId = useRef(0);
  const [exiting, setExiting] = useState(false);
  const submitting = useRef(false);
  const [submitPending, setSubmitPending] = useState(false);
  const switching = useRef(false);
  const [switchPending, setSwitchPending] = useState(false);
  useLayoutEffect(() => {
    if (switching.current) {
      switching.current = false;
      setSwitchPending(false);
    }
  }, [session]);
  /** 全屏模式：对话视口滚动状态（fromBottom=0 跟随最新） */
  const [scroll, setScroll] = useState<ScrollState>(scrollFollow);
  const [expanded, setExpanded] = useState(false);
  const [reasoningExpanded, setReasoningExpanded] = useState<ReadonlyMap<string, boolean>>(
    new Map(),
  );
  const reasoningExpandedRef = useRef(reasoningExpanded);
  reasoningExpandedRef.current = reasoningExpanded;
  const transcriptClicks = useRef(createClickTracker());
  const [diffExpanded, setDiffExpanded] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    let active = true;
    const refresh = async () => {
      const output = new Map<string, string>();
      for (const task of session.shellTasks()) {
        if (!diffExpanded.has(`t:${task.callId}`)) continue;
        const result = await session.shellOutput(task.taskId);
        output.set(task.callId, result.text);
      }
      if (active) setShellOutputs(output);
    };
    void refresh().catch(() => undefined);
    const timer = setInterval(() => {
      void refresh().catch(() => undefined);
    }, 1000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [session, diffExpanded]);
  const [recordOpen, setRecordOpen] = useState(false);
  /** `/ensemble board` 全屏留言板（仅全屏，tui.md §2） */
  const [boardOpen, setBoardOpen] = useState(false);
  /** `/suite overview` 全屏组曲总览页（仅全屏，tui.md） */
  const [suiteOverviewOpen, setSuiteOverviewOpen] = useState(false);
  // 常驻子会话（合奏成员 / 组曲线程）权限保留在各自成员视图 / 线程视图中确认，不在指挥主界面抢占输入框或打断全屏页
  const nonResidentSubagentPermissions = view.pendingSubagentPermissions.filter(
    (p) => !p.parentCallId.startsWith("ensemble:") && !p.parentCallId.startsWith("suite:"),
  );
  // 当前会话出现权限确认或提问时让出整帧，确认框照常显示
  useEffect(() => {
    if (
      view.pendingPermission !== undefined ||
      nonResidentSubagentPermissions.length > 0 ||
      view.pendingQuestion !== undefined
    ) {
      setBoardOpen(false);
      setSuiteOverviewOpen(false);
    }
  }, [view.pendingPermission, nonResidentSubagentPermissions.length, view.pendingQuestion]);
  // Ensemble / 组曲不存在时关闭对应全屏页
  useEffect(() => {
    if (coordEnsemble === undefined) setBoardOpen(false);
  }, [coordEnsemble]);
  useEffect(() => {
    if (coordSuite === undefined) setSuiteOverviewOpen(false);
  }, [coordSuite]);
  const [recordScroll, setRecordScroll] = useState<ScrollState>(scrollFollow);
  const recordTotal = useRef<number | undefined>(undefined);
  const recordCommitted = useRef(false);
  useLayoutEffect(() => {
    recordCommitted.current = recordOpen;
  }, [recordOpen]);
  /** 全屏模式：/resume 切换时冻结的旧会话条目（新会话内容在其后铺开） */
  const [frozen, setFrozen] = useState<TranscriptItem[]>([]);
  /** 全屏模式：拖动选区（内容行+列坐标；滚动不漂移，宽度变化清除） */
  const [sel, setSel] = useState<Selection | undefined>(undefined);
  /** 状态栏短暂提示（复制结果等），约 2 秒 */
  const [note, setNote] = useState<string | undefined>(undefined);
  /** Ink Static 只按数组下标追加；流式块晋升为持久条目时也不能重排或缩短。 */
  const staticQueue = useRef<TranscriptItem[]>([]);
  const staticKeys = useRef(new Set<string>());
  /** 每条助手消息已写入回滚区的前缀长度（字符数），会话内跨流式/持久化保持；切换会话清零。 */
  const staticWritten = useRef(new Map<string, number>());
  /** 同一 messageId 重发时递增键前缀，已作废的 Static 块保留而不与新块冲突。 */
  const staticAttempts = useRef(new Map<string, number>());
  const sessionEpoch = useRef(0);
  useEffect(() => {
    if (fullscreen) return;
    return session.subscribe((event) => {
      if (event.type !== "provider.retry" || event.payload.discarded === undefined) return;
      const { messageId } = event.payload.discarded;
      const { attempt, maxAttempts } = event.payload;
      if ((staticWritten.current.get(messageId) ?? 0) > 0) {
        const key = `${sessionEpoch.current}:discarded:${messageId}:${attempt}`;
        staticQueue.current.push({
          kind: "header",
          key,
          lines: [
            {
              key,
              text: `! 响应流中断，以上部分输出已作废，正在重试（${attempt}/${maxAttempts - 1}）`,
              dim: true,
            },
          ],
        });
      }
      staticWritten.current.delete(messageId);
      staticAttempts.current.set(messageId, attempt);
    });
  }, [session, fullscreen]);
  /** /resume 弹层的会话清单（打开弹层时拉取） */
  const [resumeList, setResumeList] = useState<readonly SessionSummary[] | undefined>(undefined);
  /** /suite 弹层的未归档组曲清单（打开弹层时拉取） */
  const [suiteList, setSuiteList] = useState<readonly SuiteRecord[] | undefined>(undefined);
  /** 组曲 id → 名称缓存（供状态块与总览页头部显示） */
  const [suiteNames, setSuiteNames] = useState<ReadonlyMap<string, string>>(() => new Map());
  const coordSuiteId = coordSuite?.suiteId;
  useEffect(() => {
    if (coordSuiteId === undefined || coordSuiteId === "") return;
    let alive = true;
    void runtime
      .listSuites({ includeArchived: true })
      .then((rows) => {
        if (!alive) return;
        setSuiteNames((prev) => {
          const next = new Map(prev);
          for (const row of rows) next.set(row.id, row.name);
          return next;
        });
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [coordSuiteId, runtime]);
  /** /search 弹层的挂载纪元与预填查询词 */
  const [searchInit, setSearchInit] = useState<{ key: number; query: string }>({
    key: 0,
    query: "",
  });
  /** 跨会话打开搜索结果后待执行的条目定位 */
  const pendingJumpRef = useRef<
    { sessionId: string; entryKey: string; query?: string | undefined } | undefined
  >(undefined);
  /** /resume 与 /search 跨目录确认（foreign → 用户确认后带 allowForeign 重试） */
  const [foreign, setForeign] = useState<
    { id: string; root: string; jump?: SeqJump | undefined } | undefined
  >(undefined);
  // 模型选择页 / 服务商页临时进出备用屏；输入文字留在父状态。
  const [picker, setPicker] = useState<
    { focus: "left" | "right"; scope?: PickerScope | undefined } | undefined
  >(undefined);
  /** picker remount 计数：向导完成后重开并选中新服务商 */
  const [pickerKey, setPickerKey] = useState(0);
  /** 打开时快照的左栏数据（providers + 未配置预设） */
  const [pickerData, setPickerData] = useState<
    | {
        providers: Pick<ProviderOverview, "id" | "modelCount">[];
        presets: ProviderPreset[];
        external?: ModelInfo[];
      }
    | undefined
  >(undefined);
  const pickerOpen = picker !== undefined;
  const [providerPageOpen, setProviderPageOpen] = useState(false);
  const [rewindTargets, setRewindTargets] = useState<readonly RewindTarget[]>();
  const rewindCommitted = useRef(false);
  const openingRewind = useRef(false);
  useLayoutEffect(() => {
    rewindCommitted.current = rewindTargets !== undefined;
  }, [rewindTargets]);
  const dialogMouse = useRef<DialogMouseFrame | undefined>(undefined);
  const dialogClicks = useRef(createClickTracker());
  const reportDialogMouse = useCallback((frame: DialogMouseFrame | undefined): void => {
    if (frame?.layer !== dialogMouse.current?.layer) dialogClicks.current.reset();
    dialogMouse.current = frame;
  }, []);
  /** /provider model 直达目标（ADR-0024）；每次打开页自增 key 让页内状态重挂 */
  const [providerPageTarget, setProviderPageTarget] = useState<
    { providerId: string; modelId?: string | undefined } | undefined
  >(undefined);
  const [providerPageKey, setProviderPageKey] = useState(0);
  const pickerCommitted = useRef(false);
  const providerCommitted = useRef(false);
  const settingsCommitted = useRef(false);
  useLayoutEffect(() => {
    pickerCommitted.current = pickerOpen;
    providerCommitted.current = providerPageOpen;
    settingsCommitted.current = overlay === "settings" || overlay === "grants";
  }, [pickerOpen, providerPageOpen, overlay]);
  const [completionOn, setCompletionOn] = useState(true);
  const [completionIndex, setCompletionIndex] = useState(0);
  const [historySearchOpen, setHistorySearchOpen] = useState(false);
  const historySearchOpenRef = useRef(false);
  historySearchOpenRef.current = historySearchOpen;
  const [indexed, setIndexed] = useState<
    { session: RuntimeSession; turn: number; entries: readonly FileIndexEntry[] } | undefined
  >();
  const [highlight, setHighlight] = useState<StatusHighlight | undefined>(undefined);
  const [providerIds, setProviderIds] = useState<readonly string[]>([]);
  const hiddenNotices = useRef(new Set<string>());
  const suppressConfigNotice = useRef(false);
  const swallowUntil = useRef(0);
  const escapeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastEscape = useRef(0);
  const swallowRef = useRef(false);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const noteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** 全屏视口的排版缓存与几何信息（鼠标处理器经 ref 读最新帧） */
  const lineCache = useRef(new Map<string, LaidLine[]>());
  const laidTotal = useRef<number | undefined>(undefined);
  const geomRef = useRef<{
    visible: VisibleWindow;
    transcriptRows: number;
    blocked: boolean;
  }>({ visible: EMPTY_WINDOW, transcriptRows: 0, blocked: true });
  const selRef = useRef<Selection | undefined>(undefined);
  selRef.current = sel;
  const diffExpandedRef = useRef(diffExpanded);
  diffExpandedRef.current = diffExpanded;
  const blocksRef = useRef<{ blocks: LineBlock[]; width: number }>({ blocks: [], width: 0 });
  const sourceRef = useRef<Parameters<typeof transcriptBlocks>[0] | undefined>(undefined);
  const exportBlocksRef = useRef<{ blocks: LineBlock[]; width: number }>({ blocks: [], width: 0 });
  /** 异步回调（doSwitch）读当前会话条目/本地行，冻结进视口前缀 */
  const entriesRef = useRef(view.entries);
  entriesRef.current = view.entries;
  const clientLinesRef = useRef(clientLines);
  clientLinesRef.current = clientLines;
  /** 拖动状态：视口内按下为真；越过边缘时记方向（-1 上 / +1 下）并持续滚动 */
  const dragRef = useRef<{
    dragging: boolean;
    edge: -1 | 0 | 1;
    timer: ReturnType<typeof setInterval> | undefined;
  }>({ dragging: false, edge: 0, timer: undefined });

  // 服务商页数据与操作（与 SetupFlow 共用一套编排）
  const ops = useProviderOps(provider, runtime);

  // /provider 向导（add/key）：主屏弹层 + 全屏页内嵌共用一份状态机
  const wizard = useProviderWizard(provider?.config);
  const [wizardOverlay, setWizardOverlay] = useState<ProviderWizardStart | undefined>(undefined);
  /** /provider remove 确认 */
  const [providerRemove, setProviderRemove] = useState<string | undefined>(undefined);

  // 成员视图是中途订阅的：`runtime.status` 是临时事件、不落盘，起始快照也没补发，
  // 所以成员 Turn 进行中切进来时 view.status 仍是 idle。用 live 状态补齐忙闲，
  // 插话/排队与 Esc/Ctrl+C 中断才和指挥一致。
  const memberLiveBusy =
    childView !== undefined &&
    (childView.currentTurn !== undefined ||
      childView.live.tools.length > 0 ||
      childView.live.assistants.length > 0 ||
      allPendingPermissions(childView).length > 0);
  const busy = view.status !== "idle" || submitPending || memberLiveBusy;
  // 回复发出到事件回来之间有异步间隔，本地先结算，这段时间的按键才不会被权限框吞掉。
  const [settledPermissions, setSettledPermissions] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  useEffect(() => {
    setSettledPermissions(new Set());
  }, [session]);
  const pendingPermissionKey = (item: AggregatedPendingPermission): string =>
    item.kind === "subagent"
      ? `subagent:${item.permission.childSessionId}:${item.permission.requestId}`
      : `session:${item.permission.requestId}`;
  const pendingItems = allPendingPermissions({
    pendingPermission: view.pendingPermission,
    pendingSubagentPermissions: nonResidentSubagentPermissions,
  });
  const activePendingKeys = pendingItems.map(pendingPermissionKey).join("\n");
  useEffect(() => {
    setSettledPermissions((prev) => {
      if (prev.size === 0) return prev;
      const active = new Set(activePendingKeys === "" ? [] : activePendingKeys.split("\n"));
      let changed = false;
      for (const k of prev) {
        if (!active.has(k)) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      const next = new Set<string>();
      for (const k of prev) {
        if (active.has(k)) next.add(k);
      }
      return next;
    });
  }, [activePendingKeys]);
  const pendingItem = pendingItems.find(
    (item) => !settledPermissions.has(pendingPermissionKey(item)),
  );
  const pending = pendingItem?.permission;
  const pendingKey = pendingItem === undefined ? undefined : pendingPermissionKey(pendingItem);
  const pendingSource =
    pendingItem?.kind === "subagent"
      ? { profile: pendingItem.permission.profile, taskSummary: pendingItem.permission.taskSummary }
      : undefined;
  // 待回答的提问与权限确认同级独占焦点。
  const pendingQ = view.pendingQuestion?.external === true ? undefined : view.pendingQuestion;
  const activeForm = useRef<string | undefined>(undefined);
  useEffect(() => {
    const id = pendingQ?.requestId;
    activeForm.current = id;
    if (!id || !pendingQ.questions.some((q) => q.externalMarkdown)) return;
    return () => {
      activeForm.current = undefined;
      queueMicrotask(() => {
        if (activeForm.current !== id)
          void session
            .respondQuestion(id, { answers: pendingQ.questions.map(() => ({ declined: true })) })
            .catch(() => undefined);
      });
    };
  }, [pendingQ, session]);
  // 面板页码按 requestId 记录并在渲染时派生：新提问自动回到第 1 题。
  // 不用挂载 effect 重置——它会在挂载后多触发一轮渲染，赶上 Ink 按键订阅的时机丢键
  const [questionPageState, setQuestionPage] = useState<{
    requestId: string | undefined;
    index: number;
    confirm: boolean;
    answers: QuestionAnswer[];
  }>({ requestId: undefined, index: 0, confirm: false, answers: [] });
  const questionPage =
    pendingQ !== undefined && questionPageState.requestId === pendingQ.requestId
      ? questionPageState
      : { index: 0, confirm: false, answers: [] };
  // schedule 权限详情（ADR-0064）的展开状态按 requestId 记录并在渲染时派生：新请求默认折叠
  const [expandedPermission, setExpandedPermission] = useState<string | undefined>(undefined);
  const permissionExpanded = pendingKey !== undefined && expandedPermission === pendingKey;
  const interruptible = useRef(false);
  interruptible.current = busy || pending !== undefined;
  // 80ms 定时器到期后不立刻中断：Node 先跑 timers 再读 stdin。字母如果已经在
  // I/O 队列里，要等这次 poll 先把它吞掉，再在 check 阶段决定要不要中断。
  const escapeImmediate = useRef<ReturnType<typeof setImmediate> | undefined>(undefined);
  const clearEscapeTimer = (): void => {
    if (escapeTimer.current !== undefined) clearTimeout(escapeTimer.current);
    escapeTimer.current = undefined;
    if (escapeImmediate.current !== undefined) clearImmediate(escapeImmediate.current);
    escapeImmediate.current = undefined;
  };
  const armEscapeInterrupt = (): void => {
    clearEscapeTimer();
    escapeTimer.current = setTimeout(() => {
      escapeTimer.current = undefined;
      escapeImmediate.current = setImmediate(() => {
        escapeImmediate.current = undefined;
        if (interruptible.current) session.interrupt();
      });
    }, 80);
  };
  useEffect(
    () => () => {
      clearEscapeTimer();
    },
    [],
  );

  const { prefix } = splitCompletedPrefix(view.entries);

  // 思考档位段（ADR-0018/0019）：Turn 中切档显示 旧档→新档 并变色
  const effortInfo = session.reasoningEffortInfo();
  const effort: EffortSegment | undefined =
    effortInfo.available.length > 0
      ? {
          effective: effortInfo.effective,
          current: effortInfo.current,
          transition: busy && effortInfo.effective !== effortInfo.current,
        }
      : undefined;

  // 上下文占用（tui.md §2：已用/声明的上下文长度，ADR-0016）；
  // 只在条目/状态变化时重算，流式 delta 不触发 describeContext
  const contextReport = useMemo(
    () => session.describeContext().report,
    // 只在条目/状态变化时重算，流式 delta 不触发 describeContext
    [session, view.entries.length, view.status],
  );
  const contextWindow = useMemo(() => {
    const m = view.config.model;
    if (m === undefined) return undefined;
    return runtime
      .listModels()
      .find((x) => x.ref.provider === m.provider && x.ref.model === m.model)?.contextWindow;
  }, [runtime, view.config.model]);

  const pushLine = useCallback(
    (text: string) => {
      if (text === "") return;
      // 记下推入时的条目数，提示行随对话滚走而不是钉在末尾
      const after = entriesRef.current.length;
      const added = text
        .split("\n")
        .map((line) => ({ id: clientLineId.current++, text: line, after }));
      setClientLines((prev) => [...prev.slice(-199), ...added]);
      if (fullscreen) {
        // 翻阅中不拉回底部，标"有新内容"
        setScroll((s) => (s.follow ? s : { ...s, newContent: true }));
      }
    },
    [fullscreen],
  );
  pushLineRef.current = pushLine;

  useEffect(
    () =>
      consoleLines?.subscribe((text) => {
        pushLine(`! ${text}`);
      }),
    [consoleLines, pushLine],
  );

  const flash = useCallback((which: StatusHighlight) => {
    setHighlight(which);
    if (highlightTimer.current !== undefined) clearTimeout(highlightTimer.current);
    highlightTimer.current = setTimeout(() => {
      setHighlight(undefined);
    }, 1200);
  }, []);

  useEffect(
    () => () => {
      if (highlightTimer.current !== undefined) clearTimeout(highlightTimer.current);
    },
    [],
  );

  /** 退出：进行中先中断，等 Turn 与待决权限收敛后再退（与 REPL close 路径同语义） */
  const requestExit = useCallback(() => {
    if (busy || submitting.current || pending !== undefined) {
      session.interrupt();
      setExiting(true);
      return;
    }
    exit();
  }, [busy, pending, session, exit]);

  useEffect(() => {
    if (exiting && !busy && pending === undefined) exit();
  }, [exiting, busy, pending, exit]);

  const replyPermission = useCallback(
    (reply: PermissionReply) => {
      if (pendingItem === undefined || pendingKey === undefined) return;
      const key = pendingKey;
      // 先让输入框/权限框立即退出独占态，命令本身异步结算
      setSettledPermissions((prev) => new Set([...prev, key]));
      const promise =
        pendingItem.kind === "subagent"
          ? session.respondSubagentPermission(
              pendingItem.permission.childSessionId,
              pendingItem.permission.requestId,
              reply,
            )
          : session.respondPermission(pendingItem.permission.requestId, reply);
      promise.catch((e: unknown) => {
        setSettledPermissions((prev) => {
          if (!prev.has(key)) return prev;
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
        pushLine(`! ${errText(e)}`);
      });
    },
    [pendingItem, pendingKey, session, pushLine],
  );

  // 回复只结算工具；对话摘要由持久工具事件显示。
  const replyQuestion = useCallback(
    (reply: QuestionReply) => {
      if (pendingQ === undefined) return;
      session.respondQuestion(pendingQ.requestId, reply).catch((e: unknown) => {
        pushLine(`! ${errText(e)}`);
      });
    },
    [pendingQ, session, pushLine],
  );

  /** 拖动越过视口边缘时的自动滚动停止 */
  const stopEdgeScroll = useCallback((): void => {
    if (dragRef.current.timer !== undefined) clearInterval(dragRef.current.timer);
    dragRef.current.timer = undefined;
    dragRef.current.edge = 0;
  }, []);

  /** 可见窗口 lines[i] 在完整行表中的绝对序号 = absStart + i */
  const absStartOf = useCallback((v: VisibleWindow): number => {
    if (v.exhausted) return v.sliceStart;
    const { blocks: bs, width: w } = blocksRef.current;
    return countLaidLines(bs, w, lineCache.current) - v.collectedLength + v.sliceStart;
  }, []);

  const allLaidLines = useCallback((): LaidLine[] => {
    const { blocks: bs, width: w } = blocksRef.current;
    return bs.flatMap((b) => layoutCached(b, w, lineCache.current));
  }, []);

  const flashNote = useCallback((text: string | undefined): void => {
    setNote(text);
    if (noteTimer.current !== undefined) clearTimeout(noteTimer.current);
    if (text !== undefined) {
      noteTimer.current = setTimeout(() => {
        noteTimer.current = undefined;
        setNote(undefined);
      }, 2000);
    }
  }, []);

  /** 单击 Open Artifact 作品行或 /artifact open：解析本机编辑地址并交给系统浏览器（ADR-0125） */
  const openArtifactUrl = useCallback(
    (url: string, notify?: (line: string) => void): void => {
      void (async () => {
        const resolved = await runtime.resolveLocalArtifactUrl(url);
        const ok = await openLoginBrowser(resolved.viewUrl);
        if (ok) {
          notify?.(`已在浏览器打开：${resolved.title ?? url}（${resolved.viewUrl}）`);
        } else {
          notify?.(`本机打开地址：${resolved.viewUrl}`);
          flashNote(`! ${BROWSER_OPEN_FAILED}`);
        }
      })().catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (notify) notify(`! 无法打开 Open Artifact 作品：${msg}`);
        else flashNote(`! 无法打开作品：${msg}`);
      });
    },
    [runtime, flashNote],
  );

  /** 单击内嵌页面行：写外壳文件后交给系统浏览器（ADR-0088 第二版第 2 节） */
  const openInlinePage = useCallback(
    (file: string): void => {
      const target = session;
      const att = target
        .durableEvents()
        .flatMap((e) => (e.type === "tool.completed" ? (e.payload.files ?? []) : []))
        .find((f) => f.file === file && f.inline !== undefined);
      if (att === undefined) return;
      void (async () => {
        const read = await target.readAttachment(file);
        const html = new TextDecoder().decode(read.data);
        const shell = await writeInlinePageShell(target.id, file, html, inlinePageTitle(att));
        return await (openFile ?? openLocalFile)(shell);
      })()
        .catch(() => false)
        .then((ok) => {
          if (!ok) flashNote(`! ${BROWSER_OPEN_FAILED}`);
        });
    },
    [session, openFile, flashNote],
  );

  /**
   * 复制选区：渲染后的可见文字（折行续行拼回、行尾空白去掉），
   * 系统剪贴板与 OSC 52 并行，任一成功即算成功。
   */
  const copySelection = useCallback(
    (clear: boolean): void => {
      const s = selRef.current;
      if (s === undefined || selIsEmpty(s)) return;
      const text = selCopyText(allLaidLines(), s);
      if (clear) setSel(undefined);
      if (text === "") return;
      void copyText(text, { spawn: copySpawn, osc52: writeOob }).then((ok) => {
        flashNote(ok.length > 0 ? `已复制 ${Array.from(text).length} 个字符` : "! 复制失败");
      });
    },
    [allLaidLines, copySpawn, writeOob, flashNote],
  );

  const moveScroll = useCallback(
    (change: (s: ScrollState) => ScrollState) => {
      if (recordOpen) setRecordScroll(change);
      else setScroll(change);
    },
    [recordOpen],
  );

  // 鼠标（全屏）：滚轮翻阅视口；视口内左键按下/拖动扩展选区、越沿持续滚动、
  // 松开复制。页面/弹层/权限待决时忽略。
  useEffect(() => {
    if (!fullscreen || mouse === undefined) return;
    const off = mouse.subscribe((ev) => {
      const dialog = dialogMouse.current;
      if (dialog) {
        transcriptClicks.current.reset();
        if (ev.type === "wheel") dialog.wheel(ev);
        else {
          const id = dialogClicks.current.feed(ev, dialog.boxes);
          if (id !== undefined) dialog.click(id, ev);
        }
        return;
      }
      const g = geomRef.current;
      if (g.blocked) {
        transcriptClicks.current.reset();
        return;
      }
      if (ev.type === "wheel") {
        transcriptClicks.current.reset();
        moveScroll((s) => scrollPage(s, ev.dir === "up" ? 3 : -3));
        return;
      }
      const boxes = g.visible.lines.flatMap((line, i) =>
        line.toggle
          ? [{ id: line.toggle.id, row: i + 1, colStart: 1, colEnd: stringWidth(line.text) }]
          : [],
      );
      const clicked = transcriptClicks.current.feed(ev, boxes);
      const base = absStartOf(g.visible);
      const row = ev.y - 1;
      const lineAt = (r: number): LaidLine | undefined =>
        r >= 0 && r < g.visible.lines.length ? g.visible.lines[r] : undefined;
      if (ev.type === "press") {
        const line = lineAt(row);
        if (ev.button !== 0 || line === undefined) return;
        dragRef.current.dragging = true;
        dragRef.current.edge = 0;
        const col = colFromDisplay(line.text, ev.x - 1);
        const pressed = { anchor: { abs: base + row, col }, head: { abs: base + row, col } };
        selRef.current = pressed;
        setSel(pressed);
        return;
      }
      if (ev.type === "drag" && dragRef.current.dragging && ev.button === 0) {
        // 对话区从屏幕第一行开始，终端报告的坐标不会小于它：拖到第一行即向上滚
        if (row <= 0 || row >= g.transcriptRows) {
          dragRef.current.edge = row <= 0 ? -1 : 1;
          dragRef.current.timer ??= setInterval(() => {
            const gg = geomRef.current;
            if (gg.blocked || dragRef.current.edge === 0) return;
            // scrollPage 的正数是向上翻（离底部更远），与 edge 的方向相反
            moveScroll((s) => scrollPage(s, -dragRef.current.edge * 2));
            const b2 = absStartOf(gg.visible);
            const edgeRow = dragRef.current.edge < 0 ? 0 : gg.visible.lines.length - 1;
            const edgeLine = gg.visible.lines[edgeRow];
            if (edgeLine === undefined) return;
            const col = dragRef.current.edge < 0 ? 0 : edgeLine.text.length;
            setSel((prev) =>
              prev === undefined ? prev : { ...prev, head: { abs: b2 + edgeRow, col } },
            );
          }, 60);
          return;
        }
        dragRef.current.edge = 0;
        const line = lineAt(row);
        if (line === undefined) return;
        const head = { abs: base + row, col: colFromDisplay(line.text, ev.x - 1) };
        const next = selRef.current === undefined ? undefined : { ...selRef.current, head };
        selRef.current = next;
        setSel(next);
        return;
      }
      if (ev.type === "release") {
        if (!dragRef.current.dragging) return;
        dragRef.current.dragging = false;
        stopEdgeScroll();
        const s = selRef.current;
        if (s === undefined) return;
        if (clicked !== undefined) {
          setSel(undefined);
          if (clicked.startsWith("page:")) {
            openInlinePage(clicked.slice("page:".length));
            return;
          }
          if (clicked.startsWith("artifact:")) {
            openArtifactUrl(clicked.slice("artifact:".length));
            return;
          }
          const toggle = g.visible.lines.find((line) => line.toggle?.id === clicked)?.toggle;
          const source = sourceRef.current;
          if (toggle === undefined || source === undefined) return;
          let nextSource = source;
          if (
            clicked.startsWith("reasoning:") ||
            clicked.startsWith("description:") ||
            clicked.startsWith("subagent:") ||
            clicked.startsWith("suite-report:")
          ) {
            const next = new Map(reasoningExpandedRef.current);
            const fallback =
              clicked.startsWith("suite-report:") || clicked.startsWith("subagent:")
                ? false
                : source.expanded;
            next.set(clicked, !(next.get(clicked) ?? fallback));
            reasoningExpandedRef.current = next;
            setReasoningExpanded(next);
            nextSource = { ...source, reasoningExpanded: next };
          } else {
            const owner = clicked.slice("tool:".length);
            const next = new Set(diffExpandedRef.current);
            if (next.has(owner)) next.delete(owner);
            else next.add(owner);
            diffExpandedRef.current = next;
            setDiffExpanded(next);
            nextSource = { ...source, diffExpanded: next };
          }
          const after = transcriptBlocks(nextSource);
          const bottom = selectVisible(after, width, g.transcriptRows, 0, lineCache.current);
          if (!g.visible.atBottom || !bottom.lines.some((line) => line.key === toggle.anchor)) {
            const screenRow = g.visible.lines.findIndex((line) => line.key === toggle.anchor);
            // 离开跟随态会新增翻阅提示，视口相应少一行。
            const viewport = g.transcriptRows - (g.visible.atBottom ? 1 : 0);
            const fromBottom = anchorFromBottom(
              after,
              width,
              viewport,
              toggle.anchor,
              screenRow,
              lineCache.current,
            );
            setScroll((current) => ({ ...current, fromBottom, follow: fromBottom === 0 }));
          }
          laidTotal.current = undefined;
          return;
        }
        if (selIsEmpty(s)) {
          setSel(undefined);
          return;
        }
        copySelection(false);
      }
    });
    return () => {
      off();
      dragRef.current.dragging = false;
      if (dragRef.current.timer !== undefined) {
        clearInterval(dragRef.current.timer);
        dragRef.current.timer = undefined;
      }
    };
  }, [
    fullscreen,
    mouse,
    absStartOf,
    copySelection,
    stopEdgeScroll,
    moveScroll,
    width,
    openInlinePage,
    openArtifactUrl,
  ]);

  // 跨会话或本会话搜索命中条目定位：在新会话块表与展开态提交后一次算出滚动位置
  useLayoutEffect(() => {
    const pendingJump = pendingJumpRef.current;
    if (pendingJump?.sessionId !== session.id) return;
    pendingJumpRef.current = undefined;
    if (!fullscreen) return;
    const nextScroll = computeEntryScroll(
      blocks,
      pendingJump.entryKey,
      pendingJump.query,
      width,
      conversationHeight,
      lineCache.current,
    );
    laidTotal.current = undefined;
    setScroll(nextScroll);
  });

  // 在同一次提交中维护滚动；延后的被动 effect 会把旧 scroll 与新几何混用，
  // 将展开增加的行重复补偿，或用旧帧的夹紧结果覆盖刚到达的滚轮。
  useLayoutEffect(() => {
    if (!fullscreen) return;
    if (scroll.follow) {
      laidTotal.current = undefined;
      return;
    }
    const total = countLaidLines(blocks, width, lineCache.current);
    const prev = laidTotal.current;
    laidTotal.current = total;
    if (prev !== undefined && total > prev) {
      setScroll((s) =>
        s.follow ? s : { ...s, fromBottom: s.fromBottom + (total - prev), newContent: true },
      );
    } else if (visible.clampedFromBottom !== scroll.fromBottom) {
      setScroll((s) => (s === scroll ? applyClamp(s, visible.clampedFromBottom) : s));
    }
  });

  useLayoutEffect(() => {
    if (!recordOpen) return;
    if (recordScroll.follow) {
      recordTotal.current = undefined;
      return;
    }
    const total = countLaidLines(blocks, width, lineCache.current);
    const prev = recordTotal.current;
    recordTotal.current = total;
    if (prev !== undefined && total > prev) {
      setRecordScroll((s) =>
        s.follow ? s : { ...s, fromBottom: s.fromBottom + total - prev, newContent: true },
      );
    } else if (visible.clampedFromBottom !== recordScroll.fromBottom) {
      setRecordScroll((s) => (s === recordScroll ? applyClamp(s, visible.clampedFromBottom) : s));
    }
  });

  // 宽度变化 → 整段对话重排：作废排版缓存与选区（abs 行号随重排失效）
  useEffect(() => {
    if (!fullscreen && !recordOpen) return;
    lineCache.current.clear();
    transcriptClicks.current.reset();
    laidTotal.current = undefined;
    setSel(undefined);
  }, [fullscreen, width, recordOpen]);

  // 全屏退出前把对话按当前宽度铺成纯文本行（runTui 在恢复主屏后打印）
  useEffect(() => {
    if (!fullscreen || transcriptOut === undefined) return;
    transcriptOut.current = () =>
      exportBlocksRef.current.blocks.flatMap((b) =>
        layoutCached(b, exportBlocksRef.current.width, lineCache.current).map((line) => {
          if (b.key === "welcome") return line.segments?.at(-1)?.text ?? line.text;
          return line.text;
        }),
      );
  }, [fullscreen, transcriptOut]);

  /** 思考强度循环（Shift+Tab）：只改档位并高亮状态栏，不插入对话条目 */
  const cycleEffort = useCallback(() => {
    const info = session.reasoningEffortInfo();
    if (info.available.length === 0) return;
    const cycle = ["off", ...info.available];
    const next = cycle[(cycle.indexOf(info.current) + 1) % cycle.length] ?? "off";
    suppressConfigNotice.current = true;
    session.setReasoningEffort(next).then(
      () => {
        flash("effort");
      },
      () => {
        suppressConfigNotice.current = false;
      },
    );
  }, [session, flash]);

  /** Alt+M：与 /preset 同一条 setPermissionPreset 路径；
   * ADR-0036 修订：Turn 进行中、等待确认中都可切换（请求保持原样） */
  const cyclePreset = useCallback(() => {
    const current = session.state().config.permissionPreset;
    const at = PRESET_NAMES.indexOf(current as (typeof PRESET_NAMES)[number]);
    const next = PRESET_NAMES[(at + 1) % PRESET_NAMES.length] ?? "default";
    suppressConfigNotice.current = true;
    session.setPermissionPreset(next).then(
      () => {
        flash("preset");
      },
      () => {
        suppressConfigNotice.current = false;
      },
    );
  }, [session, flash]);

  const jumpToCurrentSeq = useCallback(
    (seq: number, query?: string): void => {
      const entry = findEntryBySeq(entriesRef.current, seq);
      if (entry === undefined) return;
      if (entry.kind === "tool" && !diffExpandedRef.current.has(entry.key)) {
        const updated = new Set(diffExpandedRef.current);
        updated.add(entry.key);
        diffExpandedRef.current = updated;
        setDiffExpanded(updated);
      }
      pendingJumpRef.current = { sessionId: session.id, entryKey: entry.key, query };
    },
    [session.id],
  );

  /**
   * Ensemble 成员会话（tui.md §6）：换绑显示视图，不经 switchSession——指挥始终打开，
   * 成员句柄是 Runtime 托管的共享代理（close 为空操作），进出都不 close、不 interrupt。
   * 视口与 /resume 一样整体换成目标会话，旧内容冻结（全屏）或留在回滚区（--inline）。
   */
  const showSession = useCallback(
    (next: { session: RuntimeSession; name: string } | undefined): void => {
      const target = next?.session ?? maestro;
      if (target === session) return;
      const epoch = sessionEpoch.current++;
      const sep: TranscriptItem = {
        kind: "separator",
        key: `sw-${epoch}`,
        text: `已切换到会话 ${target.id}`,
      };
      if (fullscreen) {
        const frozenItems = interleaveClient<ViewEntry, TranscriptItem>(
          entriesRef.current,
          0,
          clientLinesRef.current,
          (e) => [{ ...e, key: `z${epoch}:${e.key}` }],
          (line) => ({
            kind: "header",
            key: `z${epoch}:c${line.id}`,
            lines: [{ key: `z${epoch}:c${line.id}`, text: line.text, dim: true }],
          }),
        );
        setFrozen((prev) => [...prev, ...frozenItems, sep]);
        setClientLines([]);
        setSel(undefined);
        setScroll(scrollToBottom());
      } else {
        staticQueue.current.push(sep);
        staticWritten.current.clear();
        staticAttempts.current.clear();
      }
      pastes.reset(inputRef.current);
      setMemberSession(next);
    },
    [maestro, session, fullscreen, pastes],
  );
  const openMember = useCallback(
    async (childSessionId: string): Promise<boolean> => {
      const member = coordEnsemble?.members.find((m) => m.childSessionId === childSessionId);
      if (member === undefined) return false;
      if (memberRef.current?.session.id === childSessionId) return true;
      try {
        // rpc.md 3.2：Ensemble 存续期间按 id 打开成员拿到的是 Runtime 托管的同一常驻实例
        const opened = await runtime.resumeSession(childSessionId);
        showSession({ session: opened, name: member.name });
        return true;
      } catch (e) {
        pushLine(`! ${errText(e)}`);
        return false;
      }
    },
    [coordEnsemble, runtime, showSession, pushLine],
  );
  const backToMaestro = useCallback((): void => {
    showSession(undefined);
  }, [showSession]);

  /**
   * 组曲线程视图（tui.md、ADR-0097）：照合奏成员视图的做法换绑显示视图，指挥始终打开，
   * 进出都不 close、不 interrupt；旧内容冻结（全屏）或留在回滚区（--inline）。
   */
  const showSuiteThread = useCallback(
    (next: { session: RuntimeSession; threadId: string; title: string } | undefined): void => {
      const target = next?.session ?? maestro;
      if (target === session) return;
      const epoch = sessionEpoch.current++;
      const sep: TranscriptItem = {
        kind: "separator",
        key: `sw-${epoch}`,
        text: `已切换到会话 ${target.id}`,
      };
      if (fullscreen) {
        const frozenItems = interleaveClient<ViewEntry, TranscriptItem>(
          entriesRef.current,
          0,
          clientLinesRef.current,
          (e) => [{ ...e, key: `z${epoch}:${e.key}` }],
          (line) => ({
            kind: "header",
            key: `z${epoch}:c${line.id}`,
            lines: [{ key: `z${epoch}:c${line.id}`, text: line.text, dim: true }],
          }),
        );
        setFrozen((prev) => [...prev, ...frozenItems, sep]);
        setClientLines([]);
        setSel(undefined);
        setScroll(scrollToBottom());
      } else {
        staticQueue.current.push(sep);
        staticWritten.current.clear();
        staticAttempts.current.clear();
      }
      pastes.reset(inputRef.current);
      setMemberSession(undefined);
      setSuiteThreadSession(next);
    },
    [maestro, session, fullscreen, pastes],
  );
  const openSuiteThread = useCallback(
    async (thread: SuiteThreadView): Promise<boolean> => {
      if (suiteThreadRef.current?.session.id === thread.childSessionId) return true;
      try {
        const opened = await runtime.resumeSession(thread.childSessionId);
        showSuiteThread({ session: opened, threadId: thread.threadId, title: thread.title });
        return true;
      } catch (e) {
        pushLine(`! ${errText(e)}`);
        return false;
      }
    },
    [runtime, showSuiteThread, pushLine],
  );
  const backToCoordinator = useCallback((): void => {
    showSuiteThread(undefined);
  }, [showSuiteThread]);

  /** /suite 打开组曲指挥会话：先换回指挥视图（若在成员/线程视图），再走注入的 openSuite */
  const doOpenSuite = useCallback(
    async (suite: SuiteRecord): Promise<void> => {
      const fromChild = memberRef.current !== undefined || suiteThreadRef.current !== undefined;
      if (memberRef.current !== undefined) setMemberSession(undefined);
      if (suiteThreadRef.current !== undefined) setSuiteThreadSession(undefined);
      if (submitting.current || (busy && !fromChild)) {
        pushLine("! 会话忙（本轮进行中）；先 Ctrl+C 中断再切换");
        return;
      }
      if (switching.current) return;
      if (openSuite === undefined && switchSession === undefined) {
        pushLine("! 当前环境不支持会话切换");
        return;
      }
      switching.current = true;
      setSwitchPending(true);
      let switched = false;
      try {
        const res =
          openSuite !== undefined
            ? await openSuite(suite.id)
            : switchSession !== undefined
              ? await switchSession(suite.coordinatorSessionId, { allowForeign: true })
              : { kind: "error" as const, message: "当前环境不支持会话切换" };
        if (res.kind === "ok") {
          const epoch = sessionEpoch.current++;
          const sep: TranscriptItem = {
            kind: "separator",
            key: `sw-${epoch}`,
            text: `已切换到会话 ${res.session.id}`,
          };
          if (fullscreen) {
            const frozenItems = interleaveClient<ViewEntry, TranscriptItem>(
              entriesRef.current,
              0,
              clientLinesRef.current,
              (e) =>
                e.kind === "notice" && e.subtype === "config" && hiddenNotices.current.has(e.key)
                  ? []
                  : [{ ...e, key: `z${epoch}:${e.key}` }],
              (line) => ({
                kind: "header",
                key: `z${epoch}:c${line.id}`,
                lines: [{ key: `z${epoch}:c${line.id}`, text: line.text, dim: true }],
              }),
            );
            setFrozen((prev) => [...prev, ...frozenItems, sep]);
            setClientLines([]);
            setSel(undefined);
            setScroll(scrollToBottom());
          } else {
            staticQueue.current.push(sep);
            staticWritten.current.clear();
            staticAttempts.current.clear();
          }
          switched = true;
          pastes.reset(inputRef.current);
          setSuiteNames((prev) => {
            const next = new Map(prev);
            next.set(suite.id, suite.name);
            return next;
          });
          setSuiteOverviewOpen(false);
          setSession(res.session);
          setOverlay(undefined);
          for (const n of sessionNotes(res.session)) pushLine(`! ${n}`);
          return;
        }
        pushLine(
          res.kind === "busy"
            ? "! 会话忙（本轮进行中）；先 Ctrl+C 中断再切换"
            : res.kind === "foreign"
              ? `! 会话绑定到 ${res.workspaceRoot}`
              : `! ${res.message}`,
        );
      } finally {
        if (!switched) {
          switching.current = false;
          setSwitchPending(false);
        }
      }
    },
    [openSuite, switchSession, pushLine, fullscreen, busy, pastes],
  );
  const doOpenSuiteByTarget = useCallback(
    async (target: string): Promise<void> => {
      try {
        const suites = await runtime.listSuites();
        const matched = matchSuiteTarget(suites, target);
        if (matched.kind === "not_found") {
          pushLine(`! 组曲不存在：${target}`);
          return;
        }
        if (matched.kind === "ambiguous") {
          pushLine(
            `! 组曲 ${target} 有多个匹配；可选：${matched.matches.map((s) => s.name).join(", ")}`,
          );
          return;
        }
        await doOpenSuite(matched.suite);
      } catch (e) {
        pushLine(`! ${errText(e)}`);
      }
    },
    [runtime, doOpenSuite, pushLine],
  );

  /** 会话切换：冻结旧回放进 Static、换绑 session、新日志重放进 SessionView */
  const doSwitch = useCallback(
    async (
      id: string,
      allowForeign = false,
      draft?: RewindTarget,
      jump?: SeqJump,
    ): Promise<void> => {
      // 成员视图 / 线程视图下切换会话：先回到指挥视图，再走原来的 switchSession（tui.md §6）；
      // 这时的 busy 是子会话的，忙闲以 switchSession 对指挥的判定为准
      const fromMember = memberRef.current !== undefined || suiteThreadRef.current !== undefined;
      if (memberRef.current !== undefined) setMemberSession(undefined);
      if (suiteThreadRef.current !== undefined) setSuiteThreadSession(undefined);
      if (submitting.current || (busy && !fromMember)) {
        pushLine("! 会话忙（本轮进行中）；先 Ctrl+C 中断再切换");
        return;
      }
      if (switching.current) return;
      if (switchSession === undefined) {
        pushLine("! 当前环境不支持会话切换");
        return;
      }
      switching.current = true;
      setSwitchPending(true);
      let switched = false;
      try {
        const res = await switchSession(id, { allowForeign });
        if (res.kind === "ok") {
          const epoch = sessionEpoch.current++;
          const sep: TranscriptItem = {
            kind: "separator",
            key: `sw-${epoch}`,
            text: `已切换到会话 ${res.session.id}`,
          };
          if (fullscreen) {
            // 旧会话的完结条目与本地提示行冻结进视口前缀；键加纪元前缀防碰撞
            const frozenItems = interleaveClient<ViewEntry, TranscriptItem>(
              entriesRef.current,
              0,
              clientLinesRef.current,
              (e) =>
                e.kind === "notice" && e.subtype === "config" && hiddenNotices.current.has(e.key)
                  ? []
                  : [{ ...e, key: `z${epoch}:${e.key}` }],
              (line) => ({
                kind: "header",
                key: `z${epoch}:c${line.id}`,
                lines: [{ key: `z${epoch}:c${line.id}`, text: line.text, dim: true }],
              }),
            );
            setFrozen((prev) => [...prev, ...frozenItems, sep]);
            setClientLines([]);
            setSel(undefined);
            setScroll(scrollToBottom());
          } else {
            staticQueue.current.push(sep);
            staticWritten.current.clear();
            staticAttempts.current.clear();
          }
          if (jump?.seq !== undefined) {
            const replayed = replaySessionView(res.session.durableEvents());
            const hit = findEntryBySeq(replayed.entries, jump.seq);
            if (hit !== undefined) {
              if (hit.kind === "tool" && !diffExpandedRef.current.has(hit.key)) {
                const updated = new Set(diffExpandedRef.current);
                updated.add(hit.key);
                diffExpandedRef.current = updated;
                setDiffExpanded(updated);
              }
              pendingJumpRef.current = {
                sessionId: res.session.id,
                entryKey: hit.key,
                query: jump.query,
              };
            }
          }
          switched = true;
          pastes.reset(inputRef.current);
          setSession(res.session);
          setOverlay(undefined);
          if (draft !== undefined) {
            images.clear();
            files.clear();
            updateInput(draft.text, draft.text.length);
            setCompletionOn(false);
            if (draft.hasImages) setRewindImageHint("原消息的图片未放回");
          }
          for (const n of sessionNotes(res.session)) pushLine(`! ${n}`);
          return;
        }
        if (res.kind === "foreign") {
          setForeign({ id, root: res.workspaceRoot, ...(jump !== undefined ? { jump } : {}) });
          return;
        }
        pushLine(
          res.kind === "busy" ? "! 会话忙（本轮进行中）；先 Ctrl+C 中断再切换" : `! ${res.message}`,
        );
      } finally {
        if (!switched) {
          switching.current = false;
          setSwitchPending(false);
        }
      }
    },
    [switchSession, pushLine, fullscreen, busy, pastes],
  );

  const closeRewind = useCallback(
    () =>
      alt.leave(async () => {
        setRewindTargets(undefined);
        await waitCommit(rewindCommitted, false);
      }),
    [alt],
  );
  const openRewind = useCallback((): void => {
    if (busy || submitting.current || switching.current || openingRewind.current) {
      pushLine("! 请先等待或按 Esc 中断");
      return;
    }
    openingRewind.current = true;
    void session
      .rewindTargets()
      .then((targets) =>
        alt.enter(async () => {
          updateInput("", 0);
          setSel(undefined);
          setRewindTargets(targets);
          await waitCommit(rewindCommitted, true);
        }),
      )
      .catch((e: unknown) => {
        pushLine(`! ${errText(e)}`);
      })
      .finally(() => {
        openingRewind.current = false;
      });
  }, [session, busy, pushLine, alt]);
  const doRewind = useCallback(
    async (target: RewindTarget, mode: RewindMode): Promise<void> => {
      await session.rewind(target.seq, mode);
      await closeRewind();
      if (mode !== "files") {
        images.clear();
        files.clear();
        pastes.reset(inputRef.current);
        updateInput(target.text, target.text.length);
        setCompletionOn(false);
        if (target.hasImages) setRewindImageHint("原消息的图片未放回");
      }
      lineCache.current.clear();
      laidTotal.current = undefined;
      setSel(undefined);
      setScroll(scrollToBottom());
    },
    [session, closeRewind, images, pastes],
  );
  const doFork = useCallback(
    async (target?: RewindTarget): Promise<void> => {
      if (busy || submitting.current || switching.current) throw new Error("请先等待或按 Esc 中断");
      if (switchSession === undefined) throw new Error("当前环境不支持会话切换");
      switching.current = true;
      setSwitchPending(true);
      try {
        const id = await runtime.forkSession(session.id, target ? { targetSeq: target.seq } : {});
        await closeRewind();
        switching.current = false;
        await doSwitch(id, false, target);
      } finally {
        switching.current = false;
        setSwitchPending(false);
      }
    },
    [runtime, session, busy, switchSession, closeRewind, doSwitch],
  );

  const doNew = useCallback(async (): Promise<void> => {
    const fromMember = memberRef.current !== undefined || suiteThreadRef.current !== undefined;
    if (memberRef.current !== undefined) setMemberSession(undefined);
    if (suiteThreadRef.current !== undefined) setSuiteThreadSession(undefined);
    if (submitting.current || (busy && !fromMember)) {
      pushLine("! 会话忙（本轮进行中）；先中断再新建");
      return;
    }
    if (switching.current) return;
    if (newSession === undefined) {
      pushLine("! 当前环境不支持新建会话");
      return;
    }
    switching.current = true;
    setSwitchPending(true);
    let switched = false;
    try {
      const res = await newSession();
      if (res.kind === "ok") {
        images.clear();
        files.clear();
        updateInput(
          files.strip(images.strip(inputRef.current)),
          files.strip(images.strip(inputRef.current)).length,
        );
        pastes.reset(inputRef.current);
        if (fullscreen) {
          // 视口整体换成新会话：欢迎区重新出现，翻阅与选区清空（ADR-0021 第 2 条）
          setFrozen([]);
          setSel(undefined);
          setScroll(scrollToBottom());
          lineCache.current.clear();
        } else {
          const sep: TranscriptItem = {
            kind: "separator",
            key: `new-${res.session.id}`,
            text: `新会话 ${res.session.id}`,
          };
          staticQueue.current.push(sep);
          sessionEpoch.current++;
          staticWritten.current.clear();
          staticAttempts.current.clear();
        }
        switched = true;
        setSession(res.session);
        setClientLines([]);
        setOverlay(undefined);
      } else {
        pushLine(
          res.kind === "busy"
            ? "! 会话忙（本轮进行中）；先中断再新建"
            : `! ${res.kind === "error" ? res.message : "新建会话失败"}`,
        );
      }
    } finally {
      if (!switched) {
        switching.current = false;
        setSwitchPending(false);
      }
    }
  }, [newSession, pushLine, fullscreen, busy, pastes]);

  /** 模型选择页左栏数据快照（打开时与向导完成后拉取） */
  const loadPickerData = useCallback(async () => {
    const recipe = childView?.meta?.agent?.recipe;
    if (recipe) {
      const group = (await runtime.listExternalAgentSessionGroups()).find(
        (g) => g.recipe === recipe,
      );
      const external: ModelInfo[] = (group?.models ?? []).map((m) => ({
        ref: { provider: recipe, model: m.id },
        displayName: m.name,
        capabilities: {
          toolCalls: true,
          parallelToolCalls: false,
          imageInput: true,
          promptCache: false,
          editTool: "edit",
          reasoning: m.reasoningEffort?.length ? "visible" : "none",
        },
      }));
      return { providers: [{ id: recipe, modelCount: external.length }], presets: [], external };
    }
    if (provider === undefined) return { providers: [], presets: [] };
    const providers = await provider.config.describeProviders(provider.workspaceRoot);
    const configured = new Set(providers.map((p) => p.id));
    const presets = listProviderPresets().filter((p) => !configured.has(p.id));
    return { providers, presets };
  }, [provider, childView, runtime]);

  /** 打开模型选择页：保留草稿，临时进入备用屏幕。 */
  const openPicker = useCallback(
    (focus: "left" | "right"): void => {
      if (
        session === maestro &&
        coordView.meta?.agent &&
        (coordSuite || coordEnsemble?.status === "active")
      ) {
        pushLine("当前客户端只能查看外部 agent 会话");
        return;
      }
      if (submitting.current || busy || pending !== undefined) {
        pushLine("! 会话忙，模型选择页仅在空闲时可打开");
        return;
      }
      if (provider === undefined) {
        pushLine("! 当前环境不支持模型选择页");
        return;
      }
      void loadPickerData()
        .then((data) => {
          void alt.enter(async () => {
            setPickerData(data);
            setPicker({ focus });
            await waitCommit(pickerCommitted, true);
          });
        })
        .catch((e: unknown) => {
          pushLine(`! ${errText(e)}`);
        });
    },
    [
      busy,
      pending,
      provider,
      loadPickerData,
      pushLine,
      alt,
      session,
      maestro,
      coordView,
      coordSuite,
      coordEnsemble,
    ],
  );

  const closePicker = useCallback(
    () =>
      alt.leave(async () => {
        setPicker(undefined);
        await waitCommit(pickerCommitted, false);
      }),
    [alt],
  );

  /** picker 内 ○ 预设 Enter → 向导内嵌；完成后回到本页并选中新服务商 */
  const startWizardInPicker = useCallback(
    (presetId: string): void => {
      if (provider === undefined) return;
      wizard.start({ kind: "add", presetId }, (outcome) => {
        if (outcome.kind === "added") {
          void (async () => {
            await provider.updateProviders(await provider.reloadConfig());
            const data = await loadPickerData().catch(() => undefined);
            if (data !== undefined) setPickerData(data);
            // 回到本页并选中刚添加的服务商（tui.md §7）
            setPicker({ focus: "right", scope: { kind: "provider", id: outcome.providerId } });
            setPickerKey((k) => k + 1);
          })();
        }
      });
    },
    [provider, wizard, loadPickerData],
  );

  /** 打开服务商页：保留草稿，临时进入备用屏幕。 */
  const openProviderPage = useCallback(
    (
      presetId?: string,
      modelTarget?: { providerId: string; modelId?: string | undefined },
    ): void => {
      if (submitting.current || busy || pending !== undefined) {
        pushLine("! 会话忙，服务商页仅在空闲时可打开");
        return;
      }
      if (provider === undefined) {
        pushLine("! 当前环境不支持服务商页");
        return;
      }
      void ops.reload().catch((e: unknown) => {
        pushLine(`! ${errText(e)}`);
      });
      void alt.enter(async () => {
        setProviderPageTarget(modelTarget);
        setProviderPageKey((k) => k + 1);
        setProviderPageOpen(true);
        if (presetId !== undefined) ops.startWizard(presetId);
        await waitCommit(providerCommitted, true);
      });
    },
    [busy, pending, provider, ops, pushLine, alt],
  );

  const closeProviderPage = useCallback(
    () =>
      alt.leave(async () => {
        setProviderPageOpen(false);
        await waitCommit(providerCommitted, false);
      }),
    [alt],
  );

  /** 主屏 /provider key 弹层（add 已改为服务商页内嵌） */
  const openProviderWizard = useCallback(
    (start: ProviderWizardStart): void => {
      if (provider === undefined) {
        pushLine("! 当前环境不支持 /provider 管理");
        return;
      }
      setWizardOverlay(start);
      wizard.start(start, (outcome) => {
        void (async () => {
          if (outcome.kind === "added") {
            await provider.updateProviders(await provider.reloadConfig());
            pushLine(`已保存 ${outcome.providerId}，${outcome.modelCount} 个模型`);
          } else if (outcome.kind === "key-updated") {
            await provider.updateProviders(await provider.reloadConfig());
            pushLine(`已更新 ${outcome.providerId} 的密钥`);
          } else if (outcome.kind === "logged-in") {
            await provider.updateProviders(await provider.reloadConfig());
            pushLine(`已登录 ${outcome.providerId}`);
          } else if (outcome.kind === "error") {
            pushLine(`! ${outcome.message}`);
          }
          setWizardOverlay(undefined);
        })();
      });
    },
    [provider, wizard, pushLine],
  );

  /** /provider remove 确认后执行 */
  const doRemoveProvider = useCallback(
    async (providerId: string): Promise<void> => {
      if (provider === undefined) return;
      try {
        await provider.config.removeSetupProvider(providerId);
        await provider.updateProviders(await provider.reloadConfig());
        pushLine(`已删除 ${providerId}`);
      } catch (e) {
        pushLine(`! ${errText(e)}`);
      }
    },
    [provider, pushLine],
  );

  useEffect(() => {
    if (overlay === "resume") {
      setResumeList(undefined);
      // 只列当前目录的会话（与 --continue 同口径）；其他目录用 /resume <id>
      runtime
        .listSessions({ cwd: session.state().meta.cwd })
        .then((rows) => {
          setResumeList([...rows].sort((a, b) => b.mtimeMs - a.mtimeMs));
        })
        .catch((e: unknown) => {
          pushLine(`! ${errText(e)}`);
          setOverlay(undefined);
        });
    } else if (overlay === "suite") {
      setSuiteList(undefined);
      runtime
        .listSuites()
        .then((rows) => {
          setSuiteList(rows);
          setSuiteNames((prev) => {
            const next = new Map(prev);
            for (const row of rows) next.set(row.id, row.name);
            return next;
          });
        })
        .catch((e: unknown) => {
          pushLine(`! ${errText(e)}`);
          setOverlay(undefined);
        });
    }
  }, [overlay, runtime, session, pushLine]);

  const dialogOpen =
    overlay !== undefined ||
    foreign !== undefined ||
    wizardOverlay !== undefined ||
    providerRemove !== undefined;
  const pageOpen =
    pickerOpen ||
    providerPageOpen ||
    recordOpen ||
    boardOpen ||
    suiteOverviewOpen ||
    overlay === "settings" ||
    overlay === "grants" ||
    rewindTargets !== undefined;
  const closeRecord = useCallback(
    () =>
      alt.leave(async () => {
        setSel(undefined);
        setRecordOpen(false);
        await waitCommit(recordCommitted, false);
      }),
    [alt],
  );
  const toggleReasoning = useCallback(() => {
    if (pending !== undefined || pendingQ !== undefined) return;
    if (recordOpen) {
      void closeRecord();
      return;
    }
    if (pickerOpen || providerPageOpen || rewindTargets !== undefined || dialogOpen) return;
    const source = sourceRef.current;
    if (
      source === undefined ||
      (![...source.frozen, ...source.entries].some(
        (entry) => entry.kind === "assistant" && entry.reasoning !== "",
      ) &&
        !source.live.live.assistants.some((entry) => entry.reasoning !== ""))
    ) {
      flashNote("本会话还没有思考内容");
      return;
    }
    setSel(undefined);
    if (fullscreen) {
      const cleared = new Map<string, boolean>();
      reasoningExpandedRef.current = cleared;
      setReasoningExpanded(cleared);
      if (!scroll.follow) {
        const next = transcriptBlocks({
          ...source,
          expanded: !expanded,
          reasoningExpanded: cleared,
        });
        const fromBottom = reanchorFromBottom(
          blocksRef.current.blocks,
          next,
          width,
          geomRef.current.transcriptRows,
          geomRef.current.visible.lines[0],
          lineCache.current,
        );
        setScroll((s) => ({ ...s, fromBottom, follow: fromBottom === 0 }));
      }
      laidTotal.current = undefined;
      setExpanded(!expanded);
      return;
    }
    void alt.enter(async () => {
      setRecordScroll(scrollToBottom());
      setRecordOpen(true);
      await waitCommit(recordCommitted, true);
    });
  }, [
    pending,
    recordOpen,
    closeRecord,
    pickerOpen,
    providerPageOpen,
    dialogOpen,
    flashNote,
    fullscreen,
    scroll.follow,
    expanded,
    width,
    alt,
  ]);
  const composerActive =
    !pageOpen && !dialogOpen && pending === undefined && pendingQ === undefined && !switchPending;
  const inputIdle =
    !pageOpen && !dialogOpen && pending === undefined && pendingQ === undefined && !busy;
  useEffect(() => {
    if (!composerActive) setHistorySearchOpen(false);
  }, [composerActive]);
  const imageModel = (): { supported: boolean; hint: string } => {
    const ref = session.state().config.model;
    const info = session.visionInfo();
    return {
      supported: info.imageInput || info.available,
      hint: `当前模型 ${ref.provider}/${ref.model} 未声明支持图片输入；可在 /provider → 编辑模型里开启`,
    };
  };
  const insertImage = (image: {
    data: Uint8Array;
    mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
    label: string;
  }): void => {
    const token = images.add(image);
    const v = inputRef.current;
    const c = cursorRef.current;
    updateInput(v.slice(0, c) + token + v.slice(c), c + token.length);
  };
  const onPasteImage = async (text: string): Promise<boolean> => {
    const found = await droppedImage(text, imagePlatform);
    if (found.kind === "none") return false;
    if (found.kind === "too_large") {
      pushLine("! 图片超过 50 MB / 64,000,000 像素限制");
      return false;
    }
    const model = imageModel();
    if (!model.supported) {
      pushLine(`! ${model.hint}`);
      return false;
    }
    insertImage(found.image);
    return true;
  };
  const pasteClipboardImage = (): void => {
    if (
      clipboardPlatform !== undefined ? clipboardPlatform !== "win32" : process.platform !== "win32"
    ) {
      pushLine("! 当前平台暂不支持从剪贴板粘贴图片");
      return;
    }
    const clip = clipboard ?? imagePlatform.clipboard;
    void clip
      .readFiles()
      .then(async (paths) => {
        if (paths.length > 0) {
          if (
            paths.length + images.in(inputRef.current).length + files.in(inputRef.current).length >
            10
          ) {
            pushLine("! 每条消息至多 10 个附件");
            return;
          }
          for (const path of paths) {
            const stat = await imagePlatform.fs.stat(path).catch(() => undefined);
            if (stat?.type !== "file" || stat.size > IMAGE_MAX_BYTES) {
              pushLine(`! 文件不可读取或超过 50 MB：${path}`);
              continue;
            }
            const data = await imagePlatform.fs.readFile(path).catch(() => undefined);
            if (!data) {
              pushLine(`! 文件不可读取：${path}`);
              continue;
            }
            const checked = checkImage(data);
            if (checked.kind !== "ok" && stat.size > 20 * 1024 * 1024) {
              pushLine(
                checked.kind === "too_large"
                  ? `! 图片超过 50 MB / 64,000,000 像素限制：${path}`
                  : `! 文件不可读取或超过 20 MB：${path}`,
              );
              continue;
            }
            const token =
              checked.kind === "ok" && imageModel().supported
                ? images.add({
                    data,
                    mimeType: checked.mimeType,
                    label: imagePlatform.paths.basename(path),
                  })
                : files.add({
                    data,
                    mimeType: "application/octet-stream",
                    label: imagePlatform.paths.basename(path),
                    source: "upload",
                  });
            const v = inputRef.current,
              c = cursorRef.current;
            updateInput(v.slice(0, c) + token + v.slice(c), c + token.length);
          }
          return;
        }
        const model = imageModel();
        if (!model.supported) {
          pushLine(`! ${model.hint}`);
          return;
        }
        return clip
          .readImage()
          .then((result) => {
            if (result === undefined) {
              pushLine("! 剪贴板中没有图片");
              return;
            }
            const checked = checkImage(result.data);
            if (checked.kind !== "ok") {
              pushLine("! 图片超过 50 MB / 64,000,000 像素限制");
              return;
            }
            const current = imageModel();
            if (!current.supported) {
              pushLine(`! ${current.hint}`);
              return;
            }
            insertImage({ data: result.data, mimeType: checked.mimeType, label: "剪贴板" });
          })
          .catch((e: unknown) => {
            // base64 输出超过读取缓冲（约 6 MB 原图）时 execFile 报 maxBuffer
            pushLine(
              /maxBuffer/i.test(errText(e))
                ? "! 图片超过 50 MB / 64,000,000 像素限制"
                : `! 读取剪贴板失败：${errText(e)}`,
            );
          });
      })
      .catch((e: unknown) => {
        pushLine(`! 读取剪贴板失败：${errText(e)}`);
      });
  };

  const [externalAgentCatalog, setExternalAgentCatalog] = useState<{
    session: RuntimeSession;
    description: ExternalAgentsDescription;
  }>();
  const externalCatalogActive = input.startsWith("/");
  useEffect(() => {
    let active = true;
    // 仅斜杠输入中拉取：挂载即拉会让 describe 的配置合并 fs 读与测试/真实
    // 会话的状态更新争用事件循环；setState 推到下一 tick 同理避开 microtask
    // 里同步 setState 与 ink 按键派发/帧提交的交错（fullscreen-ui 实测复现）
    if (externalCatalogActive)
      void session
        .describeExternalAgents()
        .then((description) => {
          if (active)
            setTimeout(() => {
              setExternalAgentCatalog({ session, description });
            }, 0);
        })
        .catch((error: unknown) => {
          if (active) pushLine(`! ${errText(error)}`);
        });
    return () => {
      active = false;
    };
  }, [
    session,
    view.config,
    view.lastTurn?.turnIndex,
    view.status,
    externalCatalogActive,
    pushLine,
  ]);
  const externalAgents =
    externalAgentCatalog?.session === session ? externalAgentCatalog.description.agents : [];
  const completionCtx = useMemo(
    () => ({
      effortLevels: session.reasoningEffortInfo().available,
      providerIds,
      skills: session.describeSkills().skills,
      externalAgents,
    }),
    [session, providerIds, view.revision, externalAgents],
  );
  const historyOpen = composerActive && historySearchOpen;
  const completedTurn = view.lastTurn?.turnIndex ?? 0;
  const fileCompletion = historyOpen
    ? undefined
    : completeFileRefs(
        input,
        cursor,
        indexed?.session === session && indexed.turn === completedTurn ? indexed.entries : [],
      );
  const indexing =
    !historyOpen &&
    fileCompletion !== undefined &&
    (indexed?.session !== session || indexed.turn !== completedTurn);
  const historyMatches = useMemo(
    () => (historyOpen ? searchInputHistory(inputHistory, input) : []),
    [historyOpen, inputHistory, input],
  );
  type PopupCandidate = Omit<Candidate, "group"> & {
    group?: Candidate["group"] | "history";
    ranges?: readonly MatchRange[];
  };
  const candidates: PopupCandidate[] = historyOpen
    ? historyMatches.map((item) => ({
        label: item.label,
        insert: item.text,
        group: "history",
        ranges: item.ranges,
      }))
    : (fileCompletion?.candidates ??
      (input.startsWith("/") ? completeSlash(input, completionCtx) : []));
  const completionOpen =
    historyOpen || (inputIdle && completionOn && (candidates.length > 0 || indexing));
  const activeCompletionIndex =
    candidates.length === 0 ? 0 : Math.min(completionIndex, candidates.length - 1);
  const selected = candidates[activeCompletionIndex];

  useEffect(() => {
    if (!indexing || !inputIdle) return;
    let cancelled = false;
    void session.fileIndex().then(
      (entries) => {
        if (!cancelled) setIndexed({ session, turn: completedTurn, entries });
      },
      () => {
        if (!cancelled) setIndexed({ session, turn: completedTurn, entries: [] });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [indexing, inputIdle, session, completedTurn]);

  useEffect(() => {
    if (!input.startsWith("/provider") || provider === undefined) return;
    let cancelled = false;
    void provider.config.describeProviders(provider.workspaceRoot).then(
      (rows) => {
        if (!cancelled) setProviderIds(rows.map((row) => row.id));
      },
      () => {
        if (!cancelled) setProviderIds([]);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [input.startsWith("/provider"), provider]);

  const applyCandidate = (item: PopupCandidate, execute: boolean): void => {
    if (fileCompletion !== undefined) {
      const next =
        input.slice(0, fileCompletion.start) + item.insert + input.slice(fileCompletion.end);
      updateInput(next, fileCompletion.start + item.insert.length);
      setCompletionOn(!item.insert.endsWith(" "));
      return;
    }
    updateInput(item.insert, item.insert.length);
    if (execute) {
      setCompletionOn(false);
    }
  };

  const formatHistoryValue = (raw: string): string => files.addPaste(raw) ?? pastes.add(raw) ?? raw;

  const applyHistoryMatch = (raw: string): void => {
    setHistorySearchOpen(false);
    historySearchOpenRef.current = false;
    setHistoryIndex(undefined);
    const value = formatHistoryValue(raw);
    updateInput(value, value.length);
    setCompletionOn(false);
  };

  const recallHistory = (direction: -1 | 1): void => {
    // 输入框为空且有待发输入时，↑/↓ 在待发列表里移动选中项（ADR-0070）
    const pendingCount = pendingInputsRef.current.items.length;
    if (pendingCount > 0 && inputRef.current === "" && editingPendingRef.current === undefined) {
      setPendingIndex((index) => Math.min(pendingCount - 1, Math.max(0, index + direction)));
      return;
    }
    if (inputHistory.length === 0) return;
    const next = Math.max(
      0,
      Math.min(inputHistory.length, (historyIndex ?? inputHistory.length) + direction),
    );
    if (historyIndex === undefined)
      setHistoryDraft(files.strip(images.strip(files.expandPaste(input))));
    setHistoryIndex(next === inputHistory.length ? undefined : next);
    const value =
      next === inputHistory.length ? historyDraft : formatHistoryValue(inputHistory[next] ?? "");
    updateInput(value, value.length);
  };

  // 全局键：退出、翻页、Shift+Tab、Alt+M、补全列表。弹层内的键由各自组件处理。
  useInput((ch, key) => {
    const now = Date.now();
    if (!(key.escape && ch === "" && !key.meta && !key.ctrl)) lastEscape.current = 0;
    const pendingEscape =
      escapeTimer.current !== undefined || escapeImmediate.current !== undefined;
    const splitLetter =
      ch.length === 1 &&
      /[a-zA-Z]/.test(ch) &&
      !key.meta &&
      !key.ctrl &&
      !key.escape &&
      (shouldSwallowAfterEscape(ch, key, swallowUntil.current, now) || pendingEscape);
    if (splitLetter) {
      clearEscapeTimer();
      swallowUntil.current = 0;
      swallowRef.current = true;
      return;
    }
    // 选区存在时（全屏）：Ctrl+C 复制并清除（不中断不退出）；
    // Esc 最先清选区；其他按键清高亮后继续各自路由
    if (selRef.current !== undefined) {
      if (key.ctrl && ch === "c") {
        copySelection(true);
        return;
      }
      setSel(undefined);
      dragRef.current.dragging = false;
      stopEdgeScroll();
      if (key.escape && ch === "" && !key.meta && !key.ctrl) {
        lastEscape.current = 0;
        return;
      }
    }
    if (key.ctrl && ch === "o") {
      if (boardOpen || suiteOverviewOpen) return;
      toggleReasoning();
      return;
    }
    if (key.escape && ch === "" && !key.meta && !key.ctrl) {
      clearEscapeTimer();
      swallowUntil.current = noteBareEscape(now);
      const previousEscape = lastEscape.current;
      lastEscape.current = 0;
      if (recordOpen) {
        void closeRecord();
        return;
      }
      // 编辑待发输入时 Esc 取消（ADR-0070），不中断 Turn
      if (editingPendingRef.current !== undefined) {
        editingPendingRef.current = undefined;
        setEditingPending(undefined);
        clearInput();
        return;
      }
      if (!pageOpen && !dialogOpen && pending === undefined && pendingQ === undefined) {
        if (historyOpen) {
          setHistorySearchOpen(false);
          historySearchOpenRef.current = false;
          setCompletionOn(false);
        } else if (completionOpen) {
          setCompletionOn(false);
        } else if (!busy && !submitting.current && !switching.current && inputRef.current === "") {
          if (previousEscape > 0 && now - previousEscape <= 600) openRewind();
          else lastEscape.current = now;
        } else {
          armEscapeInterrupt();
        }
        return;
      }
    }
    if (recordOpen) {
      const page = Math.max(1, rows - 4);
      if (key.pageUp || key.pageDown || key.upArrow || key.downArrow) {
        moveScroll((s) =>
          scrollPage(s, key.pageUp ? page : key.pageDown ? -page : key.upArrow ? 1 : -1),
        );
        return;
      }
      if (key.ctrl && key.home) {
        setRecordScroll(scrollToTop());
        return;
      }
      if (key.ctrl && key.end) {
        setRecordScroll(scrollToBottom());
        return;
      }
      if (!(key.ctrl && (ch === "c" || ch === "d"))) return;
    }
    if (key.tab && key.shift) {
      if (pageOpen || dialogOpen || pending !== undefined || pendingQ !== undefined) return;
      cycleEffort();
      return;
    }
    if (isAltM(ch, key)) {
      // ADR-0036 修订：忙时/等待确认时也允许循环切换权限预设
      if (pageOpen || dialogOpen) return;
      cyclePreset();
      return;
    }
    // 待发输入（ADR-0070 §6）：Alt+E 编辑选中项，Alt+X 撤回，Alt+T 切换插话/排队，
    // Alt+R 继续发送（暂停后）
    if (
      key.meta &&
      !key.ctrl &&
      !pageOpen &&
      !dialogOpen &&
      pending === undefined &&
      pendingQ === undefined
    ) {
      const queued = pendingInputsRef.current;
      const picked = queued.items[Math.min(pendingIndexRef.current, queued.items.length - 1)];
      if (ch === "e" || ch === "E") {
        if (
          picked === undefined ||
          picked.mode === "subagent" ||
          picked.mode === "shell" ||
          picked.mode === "compact"
        )
          return;
        editingPendingRef.current = picked.id;
        setEditingPending(picked.id);
        updateInput(picked.text, picked.text.length);
        return;
      }
      if (ch === "x" || ch === "X") {
        if (picked === undefined) return;
        void session.cancelInput(picked.id).catch((e: unknown) => {
          pushLine(`! ${errText(e)}`);
        });
        return;
      }
      if (ch === "t" || ch === "T") {
        if (
          picked === undefined ||
          picked.mode === "subagent" ||
          picked.mode === "shell" ||
          picked.mode === "compact"
        )
          return;
        void session
          .updateInput(picked.id, { mode: picked.mode === "steer" ? "queue" : "steer" })
          .catch((e: unknown) => {
            pushLine(`! ${errText(e)}`);
          });
        return;
      }
      if (ch === "r" || ch === "R") {
        if (!queued.paused) return;
        void session.resumeInputs().catch((e: unknown) => {
          pushLine(`! ${errText(e)}`);
        });
        return;
      }
    }
    if (key.meta && !key.ctrl && (ch === "v" || ch === "V")) {
      if (inputIdle && suiteThreadRef.current === undefined) pasteClipboardImage();
      return;
    }
    // 全屏视口翻阅（ADR-0021）：弹层/页面/权限待决时不响应
    if (fullscreen && !pageOpen && !dialogOpen && pending === undefined && pendingQ === undefined) {
      const page = Math.max(1, budget.conversation - 1);
      if (key.pageUp) {
        setScroll((s) => scrollPage(s, page));
        return;
      }
      if (key.pageDown) {
        setScroll((s) => scrollPage(s, -page));
        return;
      }
      if (key.ctrl && key.home) {
        setScroll(scrollToTop());
        return;
      }
      if (key.ctrl && key.end) {
        setScroll(scrollToBottom());
        return;
      }
    }
    if (composerActive && key.ctrl && !key.meta && !key.shift && (ch === "r" || ch === "R")) {
      if (!historyOpen) {
        setHistorySearchOpen(true);
        historySearchOpenRef.current = true;
        setCompletionOn(false);
        setCompletionIndex(0);
      } else if (candidates.length > 0) {
        setCompletionIndex((activeCompletionIndex + 1) % candidates.length);
      }
      return;
    }
    if (composerActive && historyOpen) {
      if (key.upArrow) {
        if (candidates.length > 0) {
          setCompletionIndex((i) => (i <= 0 ? candidates.length - 1 : i - 1));
        }
        return;
      }
      if (key.downArrow) {
        if (candidates.length > 0) {
          setCompletionIndex((i) => (i + 1) % candidates.length);
        }
        return;
      }
      if (key.tab && !key.shift) {
        if (selected !== undefined) applyHistoryMatch(selected.insert);
        return;
      }
      if (key.escape) {
        setHistorySearchOpen(false);
        historySearchOpenRef.current = false;
        setCompletionOn(false);
        return;
      }
      if (key.return) {
        if (selected !== undefined) applyHistoryMatch(selected.insert);
        return;
      }
    }
    if (
      !dialogOpen &&
      !pageOpen &&
      pendingQ === undefined &&
      !historyOpen &&
      completionOpen &&
      selected !== undefined
    ) {
      if (key.upArrow) {
        setCompletionIndex((i) => (i <= 0 ? candidates.length - 1 : i - 1));
        return;
      }
      if (key.downArrow) {
        setCompletionIndex((i) => (i + 1) % candidates.length);
        return;
      }
      if (key.tab && !key.shift) {
        applyCandidate(selected, false);
        return;
      }
      if (key.escape) {
        setCompletionOn(false);
        return;
      }
      // 已完整敲出的执行方式命令（如 /goal 看状态）回车直接提交，不再补空格
      const typedTaskCommand =
        selected.group === "commands" &&
        selected.insert.endsWith(" ") &&
        inputRef.current.trim().toLowerCase() === selected.insert.trim().toLowerCase();
      if (key.return && typedTaskCommand) {
        // 补全弹层打开时 Composer 不收回车（suspendNav），由这里提交
        onSubmit(inputRef.current);
        return;
      }
      if (key.return) {
        // 技能、外部 agent 与带任务的命令（ADR-0076）只补全，任务由用户接着写
        if (
          selected.group === "skills" ||
          selected.group === "agents" ||
          selected.insert.endsWith(" ")
        ) {
          applyCandidate(selected, false);
          return;
        }
        if (fileCompletion !== undefined) {
          applyCandidate(selected, false);
          return;
        }
        const text = selected.insert;
        updateInput("", 0);
        setCompletionOn(true);
        if (fullscreen && text !== "/search") setScroll(scrollToBottom());
        void runSlash(text, session, provider, { runtime, view })
          .then((r) => {
            const opens = r.kind === "overlay" || r.kind === "picker" || r.kind === "provider-page";
            if (!opens) clearInput();
            if (r.kind === "exit") requestExit();
            else if (r.kind === "new") void doNew();
            else if (r.kind === "rewind") openRewind();
            else if (r.kind === "fork")
              void doFork().catch((e: unknown) => {
                pushLine(`! ${errText(e)}`);
              });
            else if (r.kind === "overlay") {
              if (r.name === "theme") clearInput();
              if ((r.name === "resume" || r.name === "suite") && submitting.current)
                pushLine("! 会话忙（本轮进行中）；先中断再切换");
              else if (r.name === "settings" || r.name === "grants")
                void alt.enter(async () => {
                  clearInput();
                  setOverlay(r.name);
                  await waitCommit(settingsCommitted, true);
                });
              else {
                if (r.name === "search") {
                  setSearchInit((prev) => ({ key: prev.key + 1, query: r.query ?? "" }));
                }
                setOverlay(r.name);
              }
            } else if (r.kind === "picker") openPicker(r.focus);
            else if (r.kind === "provider-page") openProviderPage(r.presetId, r.modelTarget);
            else if (r.kind === "switch") void doSwitch(r.id);
            else if (r.kind === "suite-open") void doOpenSuiteByTarget(r.target);
            else if (r.kind === "suite-overview") {
              if (coordSuite === undefined || !fullscreen) pushLine("用法：/suite [<名称>]");
              else {
                setSel(undefined);
                setSuiteOverviewOpen(true);
              }
            } else if (r.kind === "provider-wizard") openProviderWizard(r.start);
            else if (r.kind === "provider-remove") setProviderRemove(r.providerId);
            else if (r.kind === "message") pushLine(r.text);
          })
          .catch((e: unknown) => {
            pushLine(`! ${errText(e)}`);
          });
        return;
      }
    }
    if (key.ctrl && ch === "c") {
      if (rewindTargets !== undefined) {
        void closeRewind();
        return;
      }
      if (recordOpen) {
        if (busy) session.interrupt();
        else void closeRecord().then(exit);
        return;
      }
      if (pickerOpen) {
        wizard.cancel();
        void closePicker().then(exit);
        return;
      }
      if (providerPageOpen) {
        ops.wizard.cancel();
        void closeProviderPage().then(exit);
        return;
      }
      if (foreign !== undefined) {
        setForeign(undefined);
        return;
      }
      if (wizardOverlay !== undefined) {
        wizard.cancel();
        return;
      }
      if (providerRemove !== undefined) {
        setProviderRemove(undefined);
        return;
      }
      if (overlay !== undefined) {
        if (overlay === "settings" || overlay === "grants") return;
        setOverlay(undefined);
        return;
      }
      if (pending !== undefined || busy) {
        session.interrupt();
        return;
      }
      exit();
      return;
    }
    if (key.ctrl && ch === "d") {
      if (rewindTargets !== undefined) {
        void closeRewind().then(requestExit);
        return;
      }
      if (recordOpen) {
        void closeRecord().then(requestExit);
        return;
      }
      if (pickerOpen) {
        wizard.cancel();
        void closePicker().then(requestExit);
        return;
      }
      if (providerPageOpen) {
        ops.wizard.cancel();
        void closeProviderPage().then(requestExit);
        return;
      }
      if (foreign !== undefined) {
        setForeign(undefined);
        return;
      }
      if (wizardOverlay !== undefined) {
        wizard.cancel();
        setWizardOverlay(undefined);
        return;
      }
      if (providerRemove !== undefined) {
        setProviderRemove(undefined);
        return;
      }
      if (overlay !== undefined) {
        if (overlay === "settings" || overlay === "grants") return;
        setOverlay(undefined);
        return;
      }
      requestExit();
    }
  });

  const clearInput = useCallback(() => {
    setHistorySearchOpen(false);
    historySearchOpenRef.current = false;
    updateInput("", 0);
  }, []);

  useEffect(() => {
    let active = true;
    setHistorySearchOpen(false);
    historySearchOpenRef.current = false;
    setHistoryIndex(undefined);
    setInputHistory([]);
    void session.readInputHistory().then((rows) => {
      // 读取期间已提交的条目排在磁盘记录之后；直接覆盖会把它们丢掉
      if (active) setInputHistory((current) => mergeInputHistory(rows, current));
    });
    return () => {
      active = false;
    };
  }, [session]);
  const onSubmit = useCallback(
    (line: string, mode: "steer" | "queue" = "steer") => {
      const text = line.trim();
      if (text === "") return;
      if (switching.current || openingRewind.current) {
        pushLine("! 正在切换会话，请稍候");
        return;
      }
      // 编辑待发输入（ADR-0070）：Enter 保存新文本，Esc 取消
      const editing = editingPendingRef.current;
      if (editing !== undefined) {
        const next = pastes.expand(text);
        clearInput();
        images.clear();
        files.clear();
        setEditingPending(undefined);
        void session.updateInput(editing, { input: { text: next } }).catch((e: unknown) => {
          pushLine(`! ${modelErrorText(e)}`);
        });
        return;
      }
      const historyText = files.strip(images.strip(files.expandPaste(pastes.expand(text))));
      if (!text.startsWith("/") && images.in(text).length > 0) {
        const model = imageModel();
        if (!model.supported) {
          pushLine(`! ${model.hint}`);
          return;
        }
      }
      if (historyText !== "") {
        setInputHistory((history) =>
          history.at(-1) === historyText ? history : [...history.slice(-999), historyText],
        );
        void session.recordInputHistory(historyText);
      }
      setHistoryIndex(undefined);
      setHistorySearchOpen(false);
      historySearchOpenRef.current = false;
      const expanded = pastes.expand(text);
      const pendingFiles = files.in(text);
      const allAttachments = [...images.in(text), ...pendingFiles];
      // 组曲线程视图（tui.md、ADR-0097）：输入框提交走指挥会话 sendToThread（非子会话 submit）；
      // 附件与执行方式不可用（空文本不提交、不提示）；斜杠命令仅允许内置命令（如 /suite overview、/resume、/new、/suite）
      const activeThread = suiteThreadRef.current;
      if (activeThread !== undefined) {
        if (expanded.startsWith("/")) {
          if (parseWorkModeSlash(expanded) !== undefined) {
            return;
          }
          clearInput();
          images.clear();
          files.clear();
          void runSlash(text, session, provider, { runtime, view })
            .then((r) => {
              if (r.kind === "exit") requestExit();
              else if (r.kind === "new") void doNew();
              else if (r.kind === "rewind") openRewind();
              else if (r.kind === "fork")
                void doFork().catch((e: unknown) => {
                  pushLine(`! ${errText(e)}`);
                });
              else if (r.kind === "overlay") {
                if (r.name === "theme") clearInput();
                if ((r.name === "resume" || r.name === "suite") && submitting.current)
                  pushLine("! 会话忙（本轮进行中）；先中断再切换");
                else if (r.name === "settings" || r.name === "grants")
                  void alt.enter(async () => {
                    clearInput();
                    setOverlay(r.name);
                    await waitCommit(settingsCommitted, true);
                  });
                else {
                  if (r.name === "search") {
                    setSearchInit((prev) => ({ key: prev.key + 1, query: r.query ?? "" }));
                  }
                  setOverlay(r.name);
                }
              } else if (r.kind === "picker") openPicker(r.focus);
              else if (r.kind === "provider-page") openProviderPage(r.presetId, r.modelTarget);
              else if (r.kind === "switch") void doSwitch(r.id);
              else if (r.kind === "suite-open") void doOpenSuiteByTarget(r.target);
              else if (r.kind === "suite-overview") {
                if (coordSuite === undefined || !fullscreen) pushLine("用法：/suite [<名称>]");
                else {
                  setSel(undefined);
                  setSuiteOverviewOpen(true);
                }
              } else if (r.kind === "provider-wizard") openProviderWizard(r.start);
              else if (r.kind === "provider-remove") setProviderRemove(r.providerId);
              else if (r.kind === "message") pushLine(r.text);
            })
            .catch((e: unknown) => {
              pushLine(`! ${errText(e)}`);
            });
          return;
        }
        const cleanText = files.strip(images.strip(expanded)).trim();
        if (cleanText === "") return;
        clearInput();
        images.clear();
        files.clear();
        if (fullscreen) setScroll(scrollToBottom());
        void maestro
          .sendToThread({ thread: activeThread.threadId, text: cleanText })
          .catch((e: unknown) => {
            pushLine(`! ${errText(e)}`);
          });
        return;
      }
      if (
        allAttachments.length > 10 ||
        allAttachments.some((item) => item.data.byteLength > 20 * 1024 * 1024)
      ) {
        pushLine("! 附件超过数量或 20 MB 单文件限制");
        return;
      }
      const holdLocal = (
        place: "turn" | "pending",
        sentMode: "steer" | "queue",
        sentText: string,
        workMode?: TuiLocal["workMode"],
      ) => {
        const savedImages = images.in(text).map((image) => ({ ...image }));
        const savedFiles = files.in(text).map((file) => ({ ...file }));
        localSeqRef.current += 1;
        const id = `tui-${localSeqRef.current}`;
        const item: TuiLocal = {
          id,
          place,
          mode: sentMode,
          text: sentText,
          workMode,
          images: savedImages,
          files: savedFiles,
          sentAt: new Date().toISOString(),
          excludeUserSeqs: view.entries.flatMap((entry) =>
            entry.kind === "user" &&
            entry.subagent === undefined &&
            entry.backgroundShell === undefined &&
            entry.ensemble === undefined &&
            entry.suiteReport === undefined
              ? [entry.seq]
              : [],
          ),
          excludePendingIds: pendingInputsRef.current.items.map((row) => row.id),
          turnCount: view.turnCount,
        };
        setLocals((list) => [...list, item]);
        const drop = () => {
          setLocals((list) => list.filter((row) => row.id !== id));
        };
        const fail = (error: unknown) => {
          drop();
          pushLine(`! ${modelErrorText(error)}`);
          if (inputRef.current !== "") return;
          let next = text;
          for (const image of savedImages) {
            next = next.replace(/\[Image #\d+\]/, images.add(image));
          }
          for (const file of savedFiles) {
            next = next.replace(/\[File #\d+ [^\]\r\n]*\]/, files.add(file));
          }
          updateInput(next, next.length);
        };
        return { id, drop, fail };
      };
      const skills = session.describeSkills().skills;
      const skill = parseSkillSlash(expanded, skills);
      const catalogReady = externalAgentCatalog?.session === session;
      const delegate = skill
        ? undefined
        : parseExternalAgentSlash(expanded, catalogReady ? externalAgents : [], skills);
      if (delegate?.task.trim() === "") {
        pushLine(`用法：/${delegate.agent} 任务`);
        return;
      }
      // ADR-0125：本机终端 Open Artifact 作品入口（/artifact list、/artifact open [url]）
      const artifactSub = /^\s*\/artifact\s+(list|open)(?:\s+(.*))?$/i.exec(expanded);
      if (artifactSub !== null) {
        clearInput();
        const sub = (artifactSub[1] ?? "").toLowerCase();
        const arg = (artifactSub[2] ?? "").trim();
        if (sub === "list") {
          const ws = view.meta?.workspaceRoot;
          void runtime
            .listPages(ws !== undefined ? { workspaceRoot: ws } : undefined)
            .then((res) => {
              const artifacts = res.items.filter((item) => item.kind === "artifact");
              if (artifacts.length === 0) {
                pushLine("当前项目还没有 Open Artifact 作品；用 /artifact <需求> 创建。");
                return;
              }
              pushLine("Open Artifact 作品：");
              for (const item of artifacts) {
                const kind = item.artifact?.type ?? "artifact";
                pushLine(`  ▣ ${item.title} [${kind}]  ${item.ref}`);
              }
              pushLine("用 /artifact open <open-artifact://...> 在本机浏览器打开。");
            })
            .catch((e: unknown) => {
              pushLine(`! ${modelErrorText(e)}`);
            });
          return;
        }
        let targetUrl = arg;
        if (targetUrl === "") {
          const events = session.durableEvents();
          for (let i = events.length - 1; i >= 0; i -= 1) {
            const ev = events[i];
            if (ev?.type === "tool.completed" && ev.payload.artifact !== undefined) {
              targetUrl = ev.payload.artifact.url;
              break;
            }
          }
        }
        if (targetUrl === "") {
          pushLine("当前会话还没有 Open Artifact 作品；用法：/artifact open <open-artifact://...>");
          return;
        }
        openArtifactUrl(targetUrl, pushLine);
        return;
      }
      // ADR-0076：执行方式命令带任务正文提交；运行中一律排队（不能作为插话）
      const work = parseWorkModeSlash(expanded);
      if (work?.kind === "usage") {
        clearInput();
        pushLine(work.hint);
        return;
      }
      if (work?.kind === "action") {
        clearInput();
        const fail = (e: unknown) => {
          pushLine(`! ${modelErrorText(e)}`);
        };
        if (work.action === "goal-status") {
          for (const line of goalStatusLines(view.goal, Date.now())) pushLine(line);
        } else if (work.action === "goal-stop") {
          const before = view.goal?.status;
          void session.stopGoal().then(() => {
            pushLine(goalStopText(before));
          }, fail);
        } else if (work.action === "goal-cancel") {
          void session.cancelGoal().then(() => {
            pushLine("目标已取消");
          }, fail);
        } else if (work.action === "plan-cancel") {
          void session.cancelPlan().catch(fail);
        } else if (work.action === "ensemble-board") {
          // 留言板只在全屏提供；本会话没有合奏或 --inline 时给出用法
          if (coordEnsemble === undefined || !fullscreen) pushLine("用法：/ensemble 任务");
          else {
            setSel(undefined);
            setBoardOpen(true);
          }
        } else if (work.action === "ensemble-end") {
          if (coordEnsemble === undefined) pushLine("用法：/ensemble 任务");
          else
            void maestro.endEnsemble().then(({ unmerged }) => {
              for (const item of unmerged) pushLine(`@${item.name} ${item.branch}`);
            }, fail);
        } else {
          // 空闲时继续目标、批准计划都会开新 Turn：与普通提交一样占住提交位
          const idle = !busy;
          if (idle && submitting.current) return;
          if (idle) {
            submitting.current = true;
            setSubmitPending(true);
          }
          void (work.action === "plan-approve" ? session.approvePlan() : session.resumeGoal())
            .catch(fail)
            .finally(() => {
              if (!idle) return;
              submitting.current = false;
              setSubmitPending(false);
            });
        }
        return;
      }
      if (work?.kind === "submit") {
        const attachments = allAttachments;
        const queued = busy || pendingInputsRef.current.paused || submitting.current;
        const held = holdLocal(queued ? "pending" : "turn", "queue", work.text, work.workMode);
        clearInput();
        images.clear();
        files.clear();
        if (fullscreen) setScroll(scrollToBottom());
        const input = {
          text: work.text,
          workMode: work.workMode,
          ...(attachments.length > 0 ? { attachments } : {}),
        };
        if (queued) {
          void session.enqueueInput("queue", input).then((result) => {
            if (!result.queued) held.drop();
            else setLocals((list) => bindLocalPending(list, held.id, result.id));
          }, held.fail);
          return;
        }
        submitting.current = true;
        setSubmitPending(true);
        void session
          .submit(input)
          .catch(held.fail)
          .finally(() => {
            held.drop();
            submitting.current = false;
            setSubmitPending(false);
          });
        return;
      }
      const dispatchSlash = (raw: string): void => {
        void runSlash(raw, session, provider, { runtime, view })
          .then((r) => {
            const opens = r.kind === "overlay" || r.kind === "picker" || r.kind === "provider-page";
            if (!opens) clearInput();
            if (r.kind === "exit") requestExit();
            else if (r.kind === "new") void doNew();
            else if (r.kind === "rewind") openRewind();
            else if (r.kind === "fork")
              void doFork().catch((e: unknown) => {
                pushLine(`! ${errText(e)}`);
              });
            else if (r.kind === "overlay") {
              if (r.name === "theme") clearInput();
              if ((r.name === "resume" || r.name === "suite") && submitting.current)
                pushLine("! 会话忙（本轮进行中）；先中断再切换");
              else if (r.name === "settings" || r.name === "grants")
                void alt.enter(async () => {
                  clearInput();
                  setOverlay(r.name);
                  await waitCommit(settingsCommitted, true);
                });
              else {
                if (r.name === "search") {
                  setSearchInit((prev) => ({ key: prev.key + 1, query: r.query ?? "" }));
                }
                setOverlay(r.name);
              }
            } else if (r.kind === "picker") openPicker(r.focus);
            else if (r.kind === "provider-page") openProviderPage(r.presetId, r.modelTarget);
            else if (r.kind === "switch") void doSwitch(r.id);
            else if (r.kind === "suite-open") void doOpenSuiteByTarget(r.target);
            else if (r.kind === "suite-overview") {
              if (coordSuite === undefined || !fullscreen) pushLine("用法：/suite [<名称>]");
              else {
                setSel(undefined);
                setSuiteOverviewOpen(true);
              }
            } else if (r.kind === "provider-wizard") openProviderWizard(r.start);
            else if (r.kind === "provider-remove") setProviderRemove(r.providerId);
            else if (r.kind === "message") pushLine(r.text);
          })
          .catch((e: unknown) => {
            pushLine(`! ${errText(e)}`);
          });
      };
      const submitExpanded = (resolved: { agent: string; task: string }): void => {
        if (submitting.current) return;
        const attachments = allAttachments;
        clearInput();
        images.clear();
        files.clear();
        if (fullscreen) setScroll(scrollToBottom());
        submitting.current = true;
        setSubmitPending(true);
        void session
          .submit({
            text: expanded,
            delegate: resolved,
            ...(attachments.length > 0 ? { attachments } : {}),
          })
          .catch((e: unknown) => {
            pushLine(`! ${modelErrorText(e)}`);
          })
          .finally(() => {
            submitting.current = false;
            setSubmitPending(false);
          });
      };
      if (text.startsWith("/") && !skill && !delegate) {
        if (!catalogReady) {
          // 目录未就绪（输入 / 后立即回车）：先拉一次再判定 agent 还是命令
          void session
            .describeExternalAgents()
            .then((description) => {
              setTimeout(() => {
                setExternalAgentCatalog((prev) =>
                  prev?.session === session ? prev : { session, description },
                );
              }, 0);
              const late = parseExternalAgentSlash(expanded, description.agents, skills);
              if (late === undefined) dispatchSlash(text);
              else if (late.task.trim() === "") pushLine(`用法：/${late.agent} 任务`);
              else submitExpanded(late);
            })
            .catch((e: unknown) => {
              pushLine(`! ${errText(e)}`);
            });
          return;
        }
        dispatchSlash(text);
        return;
      }
      // ADR-0070：运行中 Enter 插话、Tab 排队——插话在安全点并入当前 Turn，
      // 排队在 done 之后开新 Turn。斜杠命令（/preset 等）在上面已分发
      if (busy || pendingInputsRef.current.paused || submitting.current) {
        const attachments = allAttachments;
        const held = holdLocal("pending", mode, expanded);
        clearInput();
        images.clear();
        files.clear();
        void session
          .enqueueInput(mode, {
            text: expanded,
            ...(skill ? { skill } : {}),
            ...(delegate !== undefined ? { delegate } : {}),
            ...(attachments.length > 0 ? { attachments } : {}),
          })
          .then((result) => {
            if (!result.queued) held.drop();
            else setLocals((list) => bindLocalPending(list, held.id, result.id));
            if (fullscreen) setScroll(scrollToBottom());
          }, held.fail);
        return;
      }
      if (delegate !== undefined) {
        submitExpanded(delegate);
        return;
      }
      const attachments = allAttachments;
      const held = holdLocal("turn", "steer", expanded);
      clearInput();
      images.clear();
      files.clear();
      if (fullscreen) setScroll(scrollToBottom());
      // 历史存原文，发给模型的也是展开后的原文
      submitting.current = true;
      setSubmitPending(true);
      void session
        .submit({
          text: expanded,
          ...(skill ? { skill } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        })
        .catch(held.fail)
        .finally(() => {
          held.drop();
          submitting.current = false;
          setSubmitPending(false);
        });
    },
    [
      session,
      busy,
      externalAgents,
      externalAgentCatalog,
      pushLine,
      clearInput,
      requestExit,
      doSwitch,
      doNew,
      openRewind,
      doFork,
      openPicker,
      openProviderPage,
      openProviderWizard,
      maestro,
      coordSuite,
      fullscreen,
      runtime,
      view,
      alt,
      doOpenSuiteByTarget,
      provider,
      pastes,
    ],
  );

  // ADR-0036 修订：忙时（Turn 进行中）输入框保持可输入——/preset 等命令可照常发出，
  // 普通输入回车给忙时提示；等待权限确认/提问时仍由专用按键独占
  const composerDisabled =
    pending !== undefined
      ? "等待权限确认（a/s/p/d/x）"
      : pendingQ !== undefined
        ? "等待回答提问"
        : switchPending
          ? "正在切换会话，请稍候"
          : dialogOpen
            ? "弹层打开中，Esc 关闭"
            : undefined;

  const resumeItems: PickItem<string>[] = (resumeList ?? []).map((s) => ({
    label: resumeLabel(s, width - 10),
    hint: `${s.locked === true ? "locked " : ""}${s.id === session.id ? "当前" : ""}`.trim(),
    value: s.id,
  }));
  const suiteItems: PickItem<SuiteRecord>[] = (suiteList ?? []).map((s) => {
    const attention = coordSuite?.suiteId === s.id ? coordSuite.needsAttentionThreads.length : 0;
    return {
      key: s.id,
      label: s.name,
      ...(s.goal !== undefined && s.goal.trim() !== "" ? { secondary: s.goal.trim() } : {}),
      ...(attention > 0 ? { badge: { text: String(attention), tone: "warning" as const } } : {}),
      value: s,
    };
  });

  // /shell 选择页（ADR-0022 第 4 节）：auto 在前，未安装灰显不可选，
  // 当前选择高亮；被 env/config 覆盖时顶部说明。
  // shellInfo/listShells 只在弹层打开时取值，不随每帧渲染重复探测
  const shellPick =
    overlay === "shell" ? { info: session.shellInfo(), detected: session.listShells() } : undefined;
  const shellItems: PickItem<string>[] =
    shellPick === undefined
      ? []
      : [
          {
            label: "auto",
            hint:
              shellPick.info.effective !== undefined
                ? `自动（当前为 ${shellPick.info.effective.kind}）`
                : "自动选择",
            value: "auto",
          },
          ...shellPick.detected.map((d) => ({
            label: d.available ? `${d.kind}  ${d.name}` : `${d.kind}（未安装）`,
            hint: d.executable,
            value: d.kind,
            disabled: !d.available,
          })),
        ];
  const shellNote =
    shellPick?.info.overriddenBy !== undefined
      ? `当前由 ${shellPick.info.overriddenBy === "env" ? "NOCTURNE_SHELL" : "config.json"} 指定，选择写入 settings.json 但不生效`
      : undefined;

  const vision = session.visionInfo();
  const imageHint =
    rewindImageHint ??
    (!vision.imageInput && vision.available && images.in(input).length > 0
      ? `当前模型不支持图片，将由 ${vision.model} 描述后发送`
      : undefined);
  const budget = frameBudget(
    rows,
    completionOpen
      ? Math.min(
          8,
          Math.max(
            indexing || historyOpen ? 1 : 0,
            Math.max(historyOpen ? 1 : 0, candidates.length) +
              (historyOpen
                ? 1
                : new Set(candidates.map((item) => item.group).filter(Boolean)).size),
          ),
        )
      : imageHint
        ? 1
        : 0,
    input.split("\n").length,
    fullscreen && !pageOpen ? todoPanelRows(view.todos.length, view.goal) : 0,
    // 待发输入列表（ADR-0070）：全屏才画，行数随条目数（最多 3 条 + 提示）
    fullscreen ? pendingPanelRows(pendingInputs.items.length, pendingInputs.paused) : 0,
    // Ensemble / 组曲状态块（tui.md §2）：全屏与 --inline 都画，始终读指挥（两者不同时出现）
    boardOpen || suiteOverviewOpen
      ? 0
      : coordEnsemble?.status === "active"
        ? ensembleStripRows(coordEnsemble)
        : suiteStripRows(coordSuite),
  );
  const promptOverlay = pending !== undefined || pendingQ !== undefined;
  const popupHeight = Math.min(
    budget.conversation,
    pending !== undefined
      ? permissionDialogRows(pending, width, permissionExpanded, pendingSource !== undefined)
      : pendingQ !== undefined
        ? questionDialogRows(
            pendingQ,
            width,
            questionPage.index,
            questionPage.confirm,
            questionPage.answers,
          )
        : 0,
  );
  const conversationHeight = budget.conversation - popupHeight;
  const escapePrompt = (): void => {
    armEscapeInterrupt();
  };
  const g = glyphs(env);
  const editor = composerWindow(`${g.prompt} `, input, cursor, width, budget.input);

  // Static 始终保持挂载，进出备用屏幕时不会重新写入旧回滚区。
  const pageBody =
    suiteOverviewOpen && coordSuite !== undefined ? (
      <SuiteOverview
        suite={coordSuite}
        name={suiteNames.get(coordSuite.suiteId)}
        width={width}
        height={budget.frameHeight}
        active={!dialogOpen}
        onClose={() => {
          setSuiteOverviewOpen(false);
        }}
        onOpenThread={(thread) => {
          void openSuiteThread(thread).then((ok) => {
            if (ok) setSuiteOverviewOpen(false);
          });
        }}
        onOpenCoordinator={() => {
          backToCoordinator();
          setSuiteOverviewOpen(false);
        }}
        onResolveThread={async (threadId, reopen) => {
          await maestro.resolveThread({ thread: threadId, ...(reopen ? { reopen: true } : {}) });
        }}
        onMouseFrame={fullscreen ? reportDialogMouse : undefined}
      />
    ) : boardOpen && coordEnsemble !== undefined ? (
      <EnsembleBoard
        ensemble={coordEnsemble}
        width={width}
        height={budget.frameHeight}
        active={!dialogOpen}
        onClose={() => {
          setBoardOpen(false);
        }}
        onPost={async (text) => {
          await maestro.postToEnsemble({ text });
        }}
        onOpenMember={(childSessionId) => {
          void openMember(childSessionId).then((ok) => {
            if (ok) setBoardOpen(false);
          });
        }}
        onOpenMaestro={() => {
          backToMaestro();
          setBoardOpen(false);
        }}
        onMouseFrame={fullscreen ? reportDialogMouse : undefined}
      />
    ) : rewindTargets !== undefined ? (
      <RewindPage
        targets={rewindTargets}
        cwd={session.state().meta.cwd}
        width={width}
        height={budget.frameHeight}
        onClose={() => {
          void closeRewind();
        }}
        onRewind={doRewind}
        onFork={doFork}
        onMouseFrame={fullscreen ? reportDialogMouse : undefined}
      />
    ) : overlay === "grants" ? (
      <GrantsPage
        runtime={runtime}
        session={session}
        width={width}
        height={budget.frameHeight}
        onMouseFrame={fullscreen ? reportDialogMouse : undefined}
        onClose={() => {
          void alt.leave(() => {
            setOverlay(undefined);
            clearInput();
          });
        }}
      />
    ) : overlay === "settings" ? (
      <SettingsPage
        runtime={runtime}
        session={session}
        width={width}
        height={budget.frameHeight}
        onThemeChange={onThemeChange}
        onMouseFrame={fullscreen ? reportDialogMouse : undefined}
        onClose={() => {
          void alt.leave(() => {
            setOverlay(undefined);
            clearInput();
          });
        }}
      />
    ) : pickerOpen ? (
      <ModelPicker
        key={pickerKey}
        models={pickerData?.external ?? runtime.listModels()}
        selectionOnly={pickerData?.external !== undefined}
        recents={runtime.listRecentModels()}
        providers={pickerData?.providers ?? []}
        presets={pickerData?.presets ?? []}
        current={view.config.model}
        defaultModel={runtime.defaultModel()}
        currentEffort={session.reasoningEffortInfo().current}
        savedEffort={
          runtime.describeSettings().find((item) => item.key === "reasoningEffort")?.saved as
            ReasoningEffort | undefined
        }
        initialScope={picker.scope}
        initialFocus={picker.focus}
        wizard={wizard.state.running ? wizard : undefined}
        onStartWizard={startWizardInPicker}
        onPick={(ref, setDefault, effort) => {
          void (async () => {
            try {
              await closePicker();
              // 先切换本会话模型（不可用模型在此拒绝，ADR-0026 §5），
              // 成功后才落默认模型——避免把默认模型写到不可用的 ref 上
              await session.setModel(ref);
              if (setDefault) {
                await runtime.setDefaultModel(ref, effort);
                await session.setReasoningEffort(effort ?? "off");
              }
            } catch (e) {
              pushLine(`! ${errText(e)}`);
            }
          })();
        }}
        onClose={() => {
          void closePicker();
        }}
        width={width}
        height={budget.frameHeight}
        onMouseFrame={fullscreen ? reportDialogMouse : undefined}
        copySpawn={copySpawn}
        active={wizardOverlay === undefined}
      />
    ) : providerPageOpen ? (
      <ProviderPage
        key={providerPageKey}
        presets={ops.presets}
        entries={ops.entries}
        currentProviderId={view.config.model?.provider}
        wizard={ops.wizard.state.running ? ops.wizard : undefined}
        onStartWizard={(presetId) => {
          ops.startWizard(presetId);
        }}
        onOp={(id, op) => {
          ops.runOp(id, op);
        }}
        onReadonlyHint={ops.readonlyHint}
        onConfirmRemove={(id) => {
          ops.confirmRemove(id);
        }}
        onListModels={ops.listModels}
        onSaveModel={ops.saveModel}
        toggle={ops.toggle}
        initialModelTarget={providerPageTarget}
        onMouseFrame={fullscreen ? reportDialogMouse : undefined}
        onClose={() => {
          void closeProviderPage();
        }}
        notice={ops.notice}
        busyText={ops.busyText}
        width={width}
        height={budget.frameHeight}
        termRows={rows}
        copySpawn={copySpawn}
        active
      />
    ) : null;

  const bootNotes = (() => {
    const notes: string[] = [];
    const r = session.recovery;
    if (r !== undefined) {
      const parts: string[] = [];
      if (r.truncatedTail !== undefined) parts.push(`损坏尾部已截断（另存 ${r.truncatedTail}）`);
      if (r.interruptedCalls > 0) parts.push(`${r.interruptedCalls} 个未完成调用已标记为中断`);
      if (r.recoveredTurns > 0) parts.push(`${r.recoveredTurns} 个未完成的轮次已标记为进程退出`);
      if (parts.length > 0) notes.push(`会话恢复时已修复：${parts.join("；")}`);
    }
    for (const w of session.warnings) notes.push(w);
    for (const server of session.mcpServers()) {
      if (server.state === "failed" || server.state === "crashed") {
        notes.push(
          `${server.name} 连接失败${server.error !== undefined ? `: ${server.error}` : ""}`,
        );
      }
    }
    return notes;
  })();

  const hideNotice = (entry: ViewEntry): boolean => {
    if (entry.kind !== "notice" || entry.subtype !== "config") return false;
    if (hiddenNotices.current.has(entry.key)) return true;
    if (suppressConfigNotice.current) {
      hiddenNotices.current.add(entry.key);
      suppressConfigNotice.current = false;
      return true;
    }
    return false;
  };

  const modelText = view.config.model !== undefined ? view.config.model.model : "?";
  const welcomeInfo = {
    version: APP_VERSION,
    model: modelText,
    effort: effort !== undefined ? effort.current : undefined,
    cwd: view.meta?.cwd ?? "",
    ascii: env.ascii,
    width,
    theme,
  };
  const welcome = welcomeLines(welcomeInfo);
  // —— 全屏视口（ADR-0021 第 1 条）：欢迎区在块表最前随对话滚走；
  // 冻结前缀是 /resume 切换时旧会话的完结条目；live 块每次渲染重排。
  const transcriptSource: Parameters<typeof transcriptBlocks>[0] = {
    welcome,
    notices: bootNotes,
    frozen,
    entries: [
      ...view.entries,
      ...shownLocals.filter((item) => item.place === "turn").map(localUserEntry),
    ],
    hide: hideNotice,
    live: view,
    shellOutputs,
    clientLines,
    ascii: env.ascii,
    reasoning,
    now: reasoningNow,
    expanded: fullscreen ? expanded : true,
    diffExpanded,
    reasoningExpanded,
    fullscreen,
    theme,
    ensembleRecipient: memberSession !== undefined ? `@${memberSession.name}` : undefined,
    suite: coordSuite,
  };
  sourceRef.current = transcriptSource;
  const exportBlocks: LineBlock[] =
    fullscreen || recordOpen ? transcriptBlocks(transcriptSource) : [];
  const emptyWelcome =
    fullscreen &&
    !recordOpen &&
    !view.entries.some((entry) => entry.kind === "user") &&
    frozen.length === 0 &&
    clientLines.length === 0 &&
    view.entries.every(hideNotice) &&
    view.live.assistants.length === 0 &&
    view.live.tools.length === 0 &&
    !busy &&
    !submitPending;
  const blocks = emptyWelcome
    ? exportBlocks.map((block) =>
        block.key === "welcome"
          ? {
              ...block,
              revision: `empty:${theme.id}:${conversationHeight}:${modelText}:${effort?.current}:${env.ascii}:${welcomeInfo.cwd}:${bootNotes.join("\n")}`,
              layout: () =>
                emptyWelcomeLines(
                  welcomeInfo,
                  conversationHeight,
                  countLaidLines(
                    exportBlocks.filter((entry) => entry.key !== "welcome"),
                    width,
                    lineCache.current,
                  ),
                ),
            }
          : block,
      )
    : exportBlocks;
  exportBlocksRef.current = { blocks: exportBlocks, width };
  blocksRef.current = { blocks, width };
  const showBanner = fullscreen && !scroll.follow && !promptOverlay;
  const transcriptRows = recordOpen
    ? Math.max(0, budget.frameHeight - 2)
    : Math.max(0, conversationHeight - (showBanner ? 1 : 0));
  const activeScroll = recordOpen ? recordScroll : scroll;
  const activeBlocks = blocksRef.current.blocks;
  const visible: VisibleWindow =
    fullscreen || recordOpen
      ? selectVisible(
          activeBlocks,
          width,
          transcriptRows,
          promptOverlay ? 0 : activeScroll.fromBottom,
          lineCache.current,
        )
      : EMPTY_WINDOW;
  // 选区高亮需要绝对行号；未翻到顶时先用 countLaidLines 求总数换算
  const selBase =
    fullscreen && sel !== undefined
      ? visible.exhausted
        ? visible.sliceStart
        : countLaidLines(activeBlocks, width, lineCache.current) -
          visible.collectedLength +
          visible.sliceStart
      : 0;

  // —— inline（普通屏幕）：Static 回滚区记账 + 活动区行
  const header: TranscriptItem[] = [
    { kind: "header", key: `header:${session.id}`, lines: welcome },
    ...bootNotes.map((note, i): TranscriptItem => ({
      kind: "header",
      key: `boot:${session.id}:${i}`,
      lines: [{ key: `boot:${i}`, text: `! ${note}`, color: theme.warning }],
    })),
  ];
  const activityLines: LaidLine[] = [];
  if (!fullscreen) {
    // 本地提示行按推入位置进回滚区；落在未完结条目之后的先留在活动区
    const staticEntries: TranscriptItem[] = [
      ...header,
      ...interleaveClient<ViewEntry, TranscriptItem>(
        prefix,
        0,
        clientLines.filter((line) => line.after <= prefix.length),
        (entry) => (hideNotice(entry) ? [] : [entry]),
        (line) => ({
          kind: "header",
          key: `client:${line.id}`,
          lines: [{ key: `client:${line.id}`, text: line.text, dim: true }],
        }),
      ),
    ];
    const completedLive = new Map<string, string>();
    for (const assistant of view.live.assistants) {
      const step = takeMarkdownBlocks(
        assistant.text,
        staticWritten.current.get(assistant.messageId) ?? 0,
        false,
      );
      completedLive.set(assistant.messageId, step.tail);
      const attempt = staticAttempts.current.get(assistant.messageId) ?? 0;
      for (const part of step.parts) {
        const key = `a:${assistant.messageId}:try${attempt}:@${part.offset}`;
        staticEntries.push({
          kind: "header",
          key,
          lines: renderAssistant(part.text, width, key, env.ascii, theme, part.offset > 0),
        });
      }
      staticWritten.current.set(assistant.messageId, step.written);
    }
    const staticBlocks = staticEntries.flatMap<TranscriptItem>((entry) =>
      entry.kind === "assistant"
        ? assistantBlocks(
            entry,
            staticWritten.current,
            staticAttempts.current.get(entry.messageId) ?? 0,
          )
        : [entry],
    );
    for (const entry of staticBlocks) {
      const id = `${sessionEpoch.current}:${entry.key}`;
      if (staticKeys.current.has(id)) continue;
      staticKeys.current.add(id);
      staticQueue.current.push({ ...entry, key: id });
    }
    const { tail } = splitCompletedPrefix(view.entries);
    const activityView: SessionView = {
      ...view,
      live: {
        ...view.live,
        assistants: view.live.assistants.map((a) => ({
          ...a,
          text: completedLive.get(a.messageId) ?? a.text,
        })),
      },
    };
    const clientRows = (line: ClientLine): LaidLine[] => [
      { key: `client:${line.id}`, text: line.text, dim: true },
    ];
    const pendingLines = clientLines.filter((line) => line.after > prefix.length);
    activityLines.push(
      ...interleaveClient<ViewEntry, LaidLine[]>(
        tail,
        prefix.length,
        pendingLines.filter((line) => line.after < view.entries.length),
        (entry) => [
          layoutEntry(entry, width, env.ascii, reasoning, reasoningNow, false, false, theme, {
            entries: view.entries,
            backgroundShells: view.backgroundShells,
            shellOutputs,
            ensembleRecipient: memberSession !== undefined ? `@${memberSession.name}` : undefined,
            suite: coordSuite,
          }),
        ],
        clientRows,
      ).flat(),
      ...layoutLive(activityView, width, env.ascii, reasoning, reasoningNow, false, theme, {
        written: staticWritten.current,
      }),
      ...pendingLines.filter((line) => line.after >= view.entries.length).flatMap(clientRows),
      ...shownLocals
        .filter((item) => item.place === "turn")
        .flatMap((item) =>
          layoutEntry(
            localUserEntry(item),
            width,
            env.ascii,
            reasoning,
            reasoningNow,
            false,
            false,
            theme,
            {
              entries: view.entries,
              backgroundShells: view.backgroundShells,
              shellOutputs,
              ensembleRecipient: memberSession !== undefined ? `@${memberSession.name}` : undefined,
            },
          ),
        ),
    );
  }
  const shownActivity = conversationHeight > 0 ? activityLines.slice(-conversationHeight) : [];
  const activityHeight = shownActivity.length;
  const prompt = `${g.prompt} `;
  const inputY = -(budget.input + budget.completion + budget.ensemble + budget.status);

  const groupCount = historyOpen
    ? 1
    : new Set(candidates.map((item) => item.group).filter(Boolean)).size;
  const groupRows = budget.completion > groupCount ? groupCount : 0;
  const candidateRows = Math.max(1, budget.completion - groupRows);
  const candidateStart = Math.max(0, activeCompletionIndex - candidateRows + 1);
  const shownCandidates = candidates.slice(candidateStart, candidateStart + candidateRows);
  const overlayBody =
    pending !== undefined && pendingKey !== undefined ? (
      <PermissionDialog
        key={pendingKey}
        pending={pending}
        source={pendingSource}
        active={!dialogOpen}
        onReply={replyPermission}
        height={popupHeight}
        onEscape={escapePrompt}
        width={width}
        expanded={permissionExpanded}
        onToggleExpanded={() => {
          setExpandedPermission(permissionExpanded ? undefined : pendingKey);
        }}
      />
    ) : pendingQ !== undefined ? (
      <QuestionDialog
        key={pendingQ.requestId}
        pending={pendingQ}
        active={!dialogOpen}
        onReply={replyQuestion}
        height={popupHeight}
        onPageChange={(index, confirm, answers) => {
          setQuestionPage({ requestId: pendingQ.requestId, index, confirm, answers });
        }}
        onEscape={escapePrompt}
        width={width}
      />
    ) : overlay === "tasks" ? (
      <Tasks
        session={session}
        width={width}
        onClose={() => {
          setOverlay(undefined);
        }}
      />
    ) : overlay === "subagents" ? (
      <Subagents
        runtime={runtime}
        sessionId={session.id}
        width={width}
        onClose={() => {
          setOverlay(undefined);
        }}
      />
    ) : overlay === "context" ? (
      <Panel
        title="/context"
        lines={contextLines(session)}
        active
        onClose={() => {
          setOverlay(undefined);
        }}
        width={width}
      />
    ) : overlay === "help" ? (
      <Panel
        title="/help"
        lines={helpLines()}
        active
        onClose={() => {
          setOverlay(undefined);
        }}
        width={width}
      />
    ) : overlay === "theme" ? (
      <ThemePage
        width={width}
        height={budget.conversation}
        active
        onSave={async (id) => {
          await runtime.setPreference("theme", id);
          onThemeChange?.(id);
          setOverlay(undefined);
          clearInput();
        }}
        onCancel={() => {
          setOverlay(undefined);
        }}
      />
    ) : overlay === "suite" ? (
      <PickList
        title="组曲"
        items={suiteItems}
        emptyText={null}
        showFooter={false}
        active
        width={width}
        onPick={(suite) => {
          setOverlay(undefined);
          clearInput();
          void doOpenSuite(suite);
        }}
        onCancel={() => {
          setOverlay(undefined);
        }}
      />
    ) : overlay === "resume" ? (
      <PickList
        title="切换到会话（当前目录）"
        items={resumeItems}
        active
        width={width}
        onPick={(id) => {
          setOverlay(undefined);
          void doSwitch(id);
        }}
        onCancel={() => {
          setOverlay(undefined);
        }}
      />
    ) : overlay === "search" ? (
      <SessionSearch
        key={searchInit.key}
        runtime={runtime}
        currentCwd={session.state().meta.cwd}
        initialQuery={searchInit.query}
        width={width}
        maxRows={budget.conversation}
        cursorY={-budget.frameHeight + 1}
        active
        onOpen={(target) => {
          setOverlay(undefined);
          if (target.sessionId === session.id) {
            if (target.seq !== undefined) {
              jumpToCurrentSeq(target.seq, target.query);
            }
            return;
          }
          void doSwitch(target.sessionId, false, undefined, {
            seq: target.seq,
            query: target.query,
          });
        }}
        onCancel={() => {
          setOverlay(undefined);
        }}
      />
    ) : overlay === "preset" ? (
      <PickList
        title="选择权限预设"
        items={PRESET_NAMES.map((name) => ({ label: name, value: name }))}
        initialValue={view.config.permissionPreset}
        active
        width={width}
        onPick={(name) => {
          setOverlay(undefined);
          clearInput();
          void session.setPermissionPreset(name).catch((e: unknown) => {
            pushLine(`! ${errText(e)}`);
          });
        }}
        onCancel={() => {
          setOverlay(undefined);
        }}
      />
    ) : overlay === "shell" && shellPick !== undefined ? (
      <PickList
        title="选择 shell"
        note={shellNote}
        items={shellItems}
        initialValue={shellPick.info.selected}
        active
        width={width}
        onPick={(kind) => {
          setOverlay(undefined);
          clearInput();
          void session.setShell(kind).catch((e: unknown) => {
            pushLine(`! ${errText(e)}`);
          });
        }}
        onCancel={() => {
          setOverlay(undefined);
        }}
      />
    ) : overlay === "effort" ? (
      <PickList
        title="选择思考档位"
        items={["off", ...session.reasoningEffortInfo().available].map((name) => ({
          label: name,
          value: name,
        }))}
        initialValue={session.reasoningEffortInfo().current}
        active
        width={width}
        onPick={(name) => {
          setOverlay(undefined);
          clearInput();
          void session.setReasoningEffort(name).catch((e: unknown) => {
            pushLine(`! ${errText(e)}`);
          });
        }}
        onCancel={() => {
          setOverlay(undefined);
        }}
      />
    ) : wizardOverlay !== undefined ? (
      <WizardView
        title={
          wizardOverlay.kind === "add"
            ? "添加服务商"
            : `${wizardOverlay.kind === "login" ? "登录" : "更新密钥"} ${wizardOverlay.providerId}`
        }
        state={wizard.state}
        active
        width={width}
        maxRows={Math.max(4, budget.conversation - 2)}
        offsetY={-budget.frameHeight}
        onSubmit={(v) => {
          wizard.submit(v);
        }}
        onSubmitMulti={(indices) => {
          wizard.submitMulti(indices);
        }}
        onCancel={() => {
          wizard.cancel();
        }}
        copySpawn={copySpawn}
      />
    ) : providerRemove !== undefined ? (
      <ConfirmBox
        title={`删除服务商 ${providerRemove}`}
        detail="同时删除其凭据（providers.json 条目与凭据索引）"
        confirmLabel="删除"
        active
        width={width}
        onConfirm={() => {
          const id = providerRemove;
          setProviderRemove(undefined);
          void doRemoveProvider(id);
        }}
        onCancel={() => {
          setProviderRemove(undefined);
          pushLine("! 已取消删除");
        }}
      />
    ) : foreign !== undefined ? (
      <ConfirmBox
        title={`会话绑定到 ${foreign.root}`}
        detail="与当前目录不同"
        active
        width={width}
        onConfirm={() => {
          const f = foreign;
          setForeign(undefined);
          void doSwitch(f.id, true, undefined, f.jump);
        }}
        onCancel={() => {
          setForeign(undefined);
          pushLine("! 已取消切换");
        }}
      />
    ) : null;

  // 鼠标处理器读最新一帧的视口几何；页面/弹层占用对话区时整块屏蔽
  useLayoutEffect(() => {
    geomRef.current = { visible, transcriptRows, blocked: pageOpen || overlayBody !== null };
  });

  /** LaidLine → Text；selected 给本行的选区字符范围时用主题底色拆分 */
  const renderLine = (
    line: LaidLine,
    selected?: { start: number; end: number },
  ): React.JSX.Element => {
    const segments = selected === undefined ? line.segments : selSegments(line, selected, theme);
    // 空行没有可拆分的字符：空 Text 在 Ink 里高度为 0，会让下方各行整体上移。
    // 占一格空格保住行高；落在选区里用选区底色示意空行也被选中。
    if (segments?.every((seg) => seg.text === "") === true) {
      return (
        <Text
          key={line.key}
          {...((selected?.end ?? 0) > 0
            ? { color: theme.selected, backgroundColor: theme.selectionBg }
            : {})}
        >
          {" "}
        </Text>
      );
    }
    return (
      <Text
        key={line.key}
        wrap="truncate"
        {...(line.color !== undefined ? { color: line.color } : {})}
        dimColor={line.dim === true}
        bold={line.bold === true}
        italic={line.italic === true}
      >
        {segments !== undefined
          ? segments.map((seg, i) => (
              <Text
                key={i}
                {...(seg.color !== undefined ? { color: seg.color } : {})}
                {...(seg.backgroundColor !== undefined
                  ? { backgroundColor: seg.backgroundColor }
                  : {})}
                dimColor={seg.dim === true}
                bold={seg.bold === true}
                italic={seg.italic === true}
                strikethrough={seg.strikethrough === true}
              >
                {seg.text}
              </Text>
            ))
          : line.text === ""
            ? " "
            : line.text}
      </Text>
    );
  };

  const recordBody = !recordOpen ? null : (
    <Box flexDirection="column" width={width} height={budget.frameHeight}>
      <Text wrap="truncate" bold>
        完整记录
      </Text>
      <Box flexDirection="column" height={transcriptRows} overflow="hidden">
        {visible.lines.map((line) => renderLine(line))}
        <Box flexGrow={1} />
      </Box>
      <Text dimColor wrap="truncate">
        PgUp/PgDn 翻阅 · Esc 返回
      </Text>
    </Box>
  );

  // 底部固定区：清单（全屏）、输入框光标登记 + Composer + 候选 + 状态栏
  const chrome = (
    <>
      <InputCursor
        active={budget.input > 0 && !pageOpen}
        prefix={prompt}
        text={editor.cursorBefore}
        width={width}
        y={inputY + editor.cursorRow}
      />
      {fullscreen && budget.todo > 0 ? (
        <TodoPanel items={view.todos} goal={view.goal} width={width} height={budget.todo} />
      ) : null}
      {fullscreen && budget.pending > 0 ? (
        <PendingInputsPanel
          items={[...pendingInputs.items, ...localPendingItems(shownLocals)]}
          paused={pendingInputs.paused}
          selected={pendingIndex}
          editing={editingPending}
          width={width}
          height={budget.pending}
        />
      ) : null}
      {promptOverlay ? overlayBody : null}
      <Composer
        pastes={pastes}
        onPasteFile={suiteThreadSession !== undefined ? undefined : (text) => files.addPaste(text)}
        value={input}
        cursor={cursor}
        onChange={(next, nextCursor) => {
          updateInput(next, nextCursor);
          setHistoryIndex(undefined);
        }}
        onCursor={(next) => {
          cursorRef.current = next;
          setCursor(next);
        }}
        onHistory={recallHistory}
        onSubmit={onSubmit}
        onQueue={(line) => {
          if (suiteThreadRef.current !== undefined) return;
          // 运行中 Tab 排队（ADR-0070）；空闲时没有待排队的东西
          if (busy) onSubmit(line, "queue");
          else pushLine("! 排队只在运行中可用；空闲时直接 Enter 发送");
        }}
        onPasteImage={suiteThreadSession !== undefined ? undefined : onPasteImage}
        active={!dialogOpen && pending === undefined && pendingQ === undefined && !pageOpen}
        disabledReason={composerDisabled}
        width={width}
        height={budget.input}
        showRule={budget.inputRule > 0}
        title={editingPending !== undefined ? "编辑待发消息（Enter 保存，Esc 取消）" : title}
        suspendNav={completionOpen}
        swallowRef={swallowRef}
      />
      {budget.completion > 0 && indexing ? <Text dimColor>正在索引…</Text> : null}
      {budget.completion > 0 && !completionOpen && imageHint ? (
        <Text dimColor wrap="truncate">
          {imageHint}
        </Text>
      ) : null}
      {budget.completion > 0 && historyOpen && candidates.length === 0 ? (
        <>
          {groupRows > 0 ? (
            <Text key="group-history" dimColor>
              历史
            </Text>
          ) : null}
          <Text key="history-empty" dimColor wrap="truncate">
            {truncateLine("没有匹配的历史", width, g.ellipsis)}
          </Text>
        </>
      ) : null}
      {budget.completion > 0 && completionOpen && !indexing && candidates.length > 0
        ? shownCandidates.flatMap((item, i) => [
            ...(groupRows > 0 &&
            item.group &&
            (i === 0 || shownCandidates[i - 1]?.group !== item.group)
              ? [
                  <Text key={`group-${item.group}`} dimColor>
                    {item.group === "commands"
                      ? "命令"
                      : item.group === "skills"
                        ? "技能"
                        : item.group === "agents"
                          ? "外部 agent"
                          : "历史"}
                  </Text>,
                ]
              : []),
            <Text
              key={item.insert}
              wrap="truncate"
              {...(i + candidateStart === activeCompletionIndex
                ? { color: theme.selected, backgroundColor: theme.selectionBg }
                : {})}
            >
              {item.ranges !== undefined
                ? truncateHighlightSegments(
                    splitHighlightSegments(item.label, item.ranges),
                    width,
                    g.ellipsis,
                  ).map((seg, segIndex) =>
                    seg.hit && env.animated ? (
                      <Text key={segIndex} inverse>
                        {seg.text}
                      </Text>
                    ) : (
                      seg.text
                    ),
                  )
                : item.label}
            </Text>,
          ])
        : null}
      {budget.ensemble > 0 && coordEnsemble?.status === "active" ? (
        <EnsembleStrip ensemble={coordEnsemble} width={width} height={budget.ensemble} />
      ) : budget.ensemble > 0 && coordSuite !== undefined ? (
        <SuiteStrip
          suite={coordSuite}
          name={suiteNames.get(coordSuite.suiteId)}
          width={width}
          height={budget.ensemble}
        />
      ) : null}
      {budget.status > 0 ? (
        <StatusBar
          view={view}
          width={width}
          effort={effort}
          context={{ used: contextReport.estimatedTokens, limit: contextWindow }}
          models={runtime.listModels()}
          speed={speed}
          backgroundCount={backgroundCount}
          highlight={highlight}
          note={note ?? (expanded && fullscreen ? "思考已展开（Ctrl+O 收起）" : undefined)}
        />
      ) : null}
    </>
  );

  onOutputLayout?.(
    pageBody !== null || recordBody !== null || overlayBody !== null ? 0 : budget.conversation,
    rewindTargets !== undefined
      ? "rewind"
      : suiteOverviewOpen
        ? "suite-overview"
        : boardOpen
          ? "ensemble-board"
          : pickerOpen
            ? "model"
            : providerPageOpen
              ? "provider"
              : recordOpen
                ? "record"
                : overlayBody !== null
                  ? "overlay"
                  : "conversation",
  );

  return (
    <TuiEnvContext.Provider value={env}>
      {fullscreen ? null : (
        <Transcript
          backgroundShells={view.backgroundShells}
          allEntries={view.entries}
          entries={staticQueue.current}
          width={width}
          reasoning={reasoning}
          now={reasoningNow}
          ensembleRecipient={memberSession !== undefined ? `@${memberSession.name}` : undefined}
          suite={coordSuite}
        />
      )}
      {pageBody ??
        recordBody ??
        (fullscreen ? (
          // 全屏：固定帧高 rows-1，上为可滚动视口，下为输入/候选/状态栏
          <Box flexDirection="column" width={width} height={budget.frameHeight}>
            <Box flexDirection="column" height={conversationHeight} overflow="hidden">
              {(promptOverlay ? null : overlayBody) ?? (
                <>
                  {visible.lines.map((line, i) =>
                    renderLine(
                      line,
                      sel === undefined ? undefined : selRangeOnLine(sel, selBase + i),
                    ),
                  )}
                  {/* 弹窗打开时对话仍顶端对齐，不整体下移（弹窗贴在输入框上方） */}
                  <Box flexGrow={1} />
                  {showBanner ? (
                    <Text color={theme.warning} wrap="truncate">
                      {scroll.newContent ? NEW_CONTENT_HINT : SCROLLED_HINT}
                    </Text>
                  ) : null}
                </>
              )}
            </Box>
            {chrome}
          </Box>
        ) : (
          <Box flexDirection="column" width={width}>
            <Box
              flexDirection="column"
              height={promptOverlay || overlayBody === null ? activityHeight : budget.conversation}
              overflow="hidden"
            >
              {(promptOverlay ? null : overlayBody) ??
                shownActivity.map((line) => renderLine(line))}
            </Box>
            {chrome}
          </Box>
        ))}
    </TuiEnvContext.Provider>
  );
}

export type { SessionView };
