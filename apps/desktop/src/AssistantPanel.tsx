/**
 * 助理面板（ADR-0147 修订第 7、8 节、docs/apps/desktop.md「助理」）：活动、设置、助理记忆、
 * 选形象和编辑形象。外壳的动画和窄窗口规则与右侧面板一致。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  ASSISTANT_FIGURES,
  ASSISTANT_LOOK_OPTIONS,
  describeSchedulePlan,
  type AssistantChatPlatform,
  type AssistantFigure as Figure,
  type AssistantLookKey,
  type AssistantOverview,
  type MemoryEntry,
  type MemoryScopeOverview,
  type ReasoningEffort,
} from "@nocturne/core/protocol";
import type { RpcClient, RpcRuntime } from "@nocturne/rpc/client";

import {
  formatDayClock,
  upcomingTasks,
  workspaceLabels,
  type AssistantActivity,
  type AssistantSessionRow,
} from "./assistant-activity";
import {
  COLOR_VALUES,
  FIGURE_LABELS,
  glowOf,
  LOOK_LABELS,
  lookOf,
  type AssistantMood,
} from "./assistant-avatar";
import { AssistantChatSubpage, chatStatusDisplay } from "./AssistantChatPanel";
import { AssistantFigure, FigureSvg } from "./AssistantFigure";
import { ASSISTANT_IMAGE_TYPES } from "./assistant-image";
import { StateDot } from "./AssistantSessionRow";
import { BrandIcon } from "./BrandIcon";
import { chatPlatformIcon } from "./brand-icons";
import {
  assistantFailure,
  assistantTaskInput,
  checkIntervalOptions,
  effortSelectOptions,
  LOOK_TABS,
  modelChangePatch,
  modelSelectOptions,
  permissionSelectOptions,
  useAssistantSettings,
  type AssistantDrafts,
  type AssistantPatch,
  type AssistantScheduleKind,
} from "./assistant-settings";
import { assistantKindLabel, assistantTask } from "./assistant-ui";
import { Dropdown } from "./Dropdown";
import { MemoryDeleteDialog, MemoryEntryDetail, MemoryEntryRow } from "./MemoryPage";
import { motionAllowed, subscribeMotionChange } from "./motion";
import { refKey, type SessionConfigTarget } from "./session-controls";
import { panelOverlays } from "./side-panel";
import {
  Icon,
  IconButton,
  ICON_SM,
  SegmentedControl,
  SettingsGroup,
  SettingsOpenRow,
  SettingsRow,
  Switch,
} from "./ui";
import "./assistant-page.css";

export const ASSISTANT_PANEL_WIDTH = 340;
export type { AssistantDrafts };
export const taskInput = assistantTaskInput;

type View = "activity" | "settings" | "figures" | "figure" | "memory" | "chat";

/** 对话页里 /model 等斜杠命令改的是助理配置，不是当前段 */
export function assistantTarget(
  api: RpcRuntime,
  overview: AssistantOverview,
  busy: boolean,
): SessionConfigTarget {
  const update = async (patch: AssistantPatch) => {
    try {
      await api.updateAssistant({ id: overview.id, ...patch });
    } catch (e) {
      throw new Error(assistantFailure(e).message);
    }
  };
  return {
    busy,
    setModel: (ref, clear) =>
      update({ model: refKey(ref), ...(clear ? { reasoningEffort: null } : {}) }),
    setReasoningEffort: (value) => update({ reasoningEffort: value as ReasoningEffort }),
    setPermissionPreset: (value) => update({ permissionPreset: value }),
  };
}

/**
 * 面板外壳：开合动画与右侧面板相同，放不下时盖在对话区上。
 * suspended 为真时（不在助理页、右侧面板正在显示）直接隐藏，不播动画。
 */
export function AssistantRail({
  body,
  open,
  suspended,
  children,
}: {
  body: HTMLElement | null;
  open: boolean;
  suspended: boolean;
  children: ReactNode;
}) {
  const previous = useRef({ open, suspended });
  const [motion, setMotion] = useState<"opening" | "closing">();
  const changing =
    previous.current.open !== open && !previous.current.suspended && !suspended && motionAllowed();
  const current = suspended ? undefined : changing ? (open ? "opening" : "closing") : motion;
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { open, suspended };
    if (suspended || before.suspended) setMotion(undefined);
    else if (before.open !== open)
      setMotion(motionAllowed() ? (open ? "opening" : "closing") : undefined);
  }, [open, suspended]);
  useEffect(
    () =>
      subscribeMotionChange(() => {
        setMotion(undefined);
      }),
    [],
  );
  const closing = !open && current === "closing";
  const visible = !suspended && (open || closing);
  const [overlay, setOverlay] = useState(false);
  useLayoutEffect(() => {
    if (body === null || !visible) return;
    const sidebar = body.firstElementChild;
    const measure = () => {
      const width = body.getBoundingClientRect().width;
      setOverlay(
        width > 0 &&
          panelOverlays(width, sidebar?.getBoundingClientRect().width ?? 0, ASSISTANT_PANEL_WIDTH),
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    if (sidebar !== null) observer.observe(sidebar);
    return () => {
      observer.disconnect();
    };
  }, [body, visible]);
  useLayoutEffect(() => {
    if (!visible || overlay) return;
    const root = document.documentElement;
    root.style.setProperty("--panel-dock", `${ASSISTANT_PANEL_WIDTH}px`);
    return () => {
      root.style.removeProperty("--panel-dock");
    };
  }, [visible, overlay]);
  if (!visible) return null;
  return (
    <div
      className={`sp-rail${overlay ? " overlay" : ""}${current ? ` sp-${current}` : ""}`}
      style={{ width: ASSISTANT_PANEL_WIDTH }}
      onAnimationEnd={(event) => {
        if (event.target === event.currentTarget) setMotion(undefined);
      }}
    >
      <div
        className="assistant-panel-slot"
        style={{ width: ASSISTANT_PANEL_WIDTH }}
        inert={closing}
        aria-hidden={closing || undefined}
      >
        {children}
      </div>
    </div>
  );
}

export interface AssistantPanelProps {
  api: RpcRuntime;
  client?: RpcClient | undefined;
  /** 面板是否打开（关闭动画期间为 false，便于立即取消进行中的聊天配对） */
  open?: boolean | undefined;
  overview: AssistantOverview;
  /** 上传图片的 data URL */
  image: string | undefined;
  mood: AssistantMood;
  activity: AssistantActivity;
  now: number;
  /** 模型、思考档位、权限在助理忙时不能改 */
  busy: boolean;
  workspace: string | null;
  drafts: AssistantDrafts;
  /** 由名称按钮打开时把焦点移进面板 */
  autoFocus?: boolean | undefined;
  pick: () => Promise<string | null | undefined>;
  openUrl: (url: string) => void;
  reload: () => Promise<unknown>;
  onOpenSession: (id: string) => void;
  onOpenTask: (id: string) => void;
  onClose: () => void;
}

export function AssistantPanel({
  api,
  client,
  open = true,
  overview,
  image,
  mood,
  activity,
  now,
  busy,
  workspace,
  drafts,
  autoFocus,
  pick,
  openUrl,
  reload,
  onOpenSession,
  onOpenTask,
  onClose,
}: AssistantPanelProps) {
  const root = useRef<HTMLElement>(null);
  const upload = useRef<HTMLInputElement>(null);
  const [view, setView] = useState<View>("activity");
  const [tab, setTab] = useState<Exclude<AssistantLookKey, "color">>("eyes");
  const [memory, setMemory] = useState<MemoryScopeOverview>();
  const [selected, setSelected] = useState<string>();
  const [detail, setDetail] = useState<MemoryEntry>();
  const [deleting, setDeleting] = useState(false);
  const [chats, setChats] = useState<AssistantChatPlatform[]>([]);
  const [chatPlatform, setChatPlatform] = useState<string>();

  const loadChats = useCallback(() => {
    if (typeof api.listAssistantChats !== "function") return;
    void api
      .listAssistantChats()
      .then((list) => {
        setChats(list);
      })
      .catch(() => undefined);
  }, [api]);

  useEffect(() => {
    loadChats();
    const off = client?.onNotification("assistant.chatsChanged", ({ platforms }) => {
      setChats(platforms);
    });
    return () => {
      off?.();
    };
  }, [client, loadChats, overview.id]);

  const {
    models,
    plans,
    errors,
    saving,
    avatar,
    figure,
    save,
    patch,
    registerField,
    leave,
    saveAvatar,
    setLook,
    uploadImage,
    changeTask,
  } = useAssistantSettings({
    api,
    overview,
    workspace,
    drafts,
    reload,
    saveTask: (kind, schedule, enabled, task) =>
      api.saveSchedule(assistantTaskInput(overview.id, kind, schedule, enabled, task)),
  });

  const show = (next: View) => {
    setView(next);
    root.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (autoFocus) root.current?.focus({ preventScroll: true });
  }, [autoFocus]);
  const back = () => {
    if (view === "figure") show("figures");
    else if (view === "figures")
      void leave(() => {
        show("settings");
      });
    else if (view === "memory") {
      if (selected === undefined) show("settings");
      else {
        setSelected(undefined);
        root.current?.focus({ preventScroll: true });
      }
    } else if (view === "chat") {
      setChatPlatform(undefined);
      show("settings");
    }
  };
  useEffect(() => {
    if (view === "activity" || view === "settings") return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || deleting) return;
      if (root.current?.closest("[inert]") || document.querySelector('[role="dialog"]')) return;
      const focus = document.activeElement;
      if (focus !== document.body && !root.current?.contains(focus)) return;
      e.preventDefault();
      back();
    };
    // 捕获阶段先处理，输入框的「Esc 中断」不再响应
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("keydown", key, true);
    };
  });

  const input = (
    field: string,
    label: string,
    value: string,
    commit: (value: string) => Promise<boolean | undefined>,
    multi = false,
  ) => {
    const binding = registerField(field, value, commit);
    const props = {
      "aria-label": label,
      "aria-invalid": errors[field] !== undefined || undefined,
      value: binding.shown,
      onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        binding.onChangeValue(e.target.value);
      },
      onBlur: binding.onBlurCommit,
      onKeyDown: (e: React.KeyboardEvent) => {
        if (!multi && e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          (e.currentTarget as HTMLInputElement).blur();
        }
      },
    };
    return multi ? (
      <textarea {...props} className="assistant-instructions" rows={3} />
    ) : (
      <input {...props} className="input" />
    );
  };

  // ── 任务 ──
  const taskRow = (kind: AssistantScheduleKind) => {
    const task = assistantTask(overview.tasks, kind);
    const plan = task?.schedule ?? plans[kind];
    const on = task?.enabled ?? false;
    const title = assistantKindLabel(kind);
    return (
      <SettingsRow key={kind} label={title} error={errors[kind]}>
        {kind === "briefing" && plan.type === "daily" ? (
          input(kind, "时间", plan.time, (time) =>
            changeTask(kind, { type: "daily", time }, on, true),
          )
        ) : kind === "check" && plan.type === "interval" ? (
          <Dropdown
            appearance="flat"
            label="间隔"
            value={String(plan.minutes)}
            options={checkIntervalOptions(plan.minutes)}
            onChange={(value) => {
              if (+value !== plan.minutes)
                void changeTask(kind, { type: "interval", minutes: +value }, on);
            }}
          />
        ) : (
          <span className="val">{describeSchedulePlan(plan)}</span>
        )}
        <Switch
          aria-label={title}
          checked={on}
          disabled={saving.includes(kind)}
          onChange={(value) => void changeTask(kind, plan, value)}
        />
      </SettingsRow>
    );
  };

  const choices = (
    field: string,
    label: string,
    value: string,
    options: { label: string; value: string; disabled?: string }[],
    change: (value: string) => AssistantPatch,
  ) => (
    <SettingsRow label={label} error={errors[field]}>
      <Dropdown
        appearance="flat"
        label={label}
        value={value}
        options={options}
        disabled={busy || saving.includes(field) ? "助理正忙" : undefined}
        onChange={(next) => {
          if (next !== value) void patch(field, change(next));
        }}
      />
    </SettingsRow>
  );

  const loadMemory = async () => {
    setMemory((await api.describeMemory({ assistantId: overview.id })).assistant);
  };
  const meta = memory?.entries.find((e) => e.name === selected);

  const sessionRow = (row: AssistantSessionRow) => (
    <button
      key={row.id}
      type="button"
      className="assistant-row"
      title={row.cwd}
      onClick={() => {
        onOpenSession(row.id);
      }}
    >
      <StateDot tone={row.tone} />
      <span className="assistant-row-name">{row.title}</span>
      <span className={row.tone === "warn" ? "assistant-row-when need" : "assistant-row-when"}>
        {row.when}
      </span>
    </button>
  );
  const upcoming = upcomingTasks(overview.tasks);
  const activityBody = (
    <>
      {activity.pending.length > 0 && (
        <SettingsGroup title="待处理">{activity.pending.map(sessionRow)}</SettingsGroup>
      )}
      {activity.sessions.length > 0 && (
        <SettingsGroup title="会话">{activity.sessions.map(sessionRow)}</SettingsGroup>
      )}
      {upcoming.length > 0 && (
        <SettingsGroup title="接下来">
          {upcoming.map((task) => (
            <button
              key={task.id}
              type="button"
              className="assistant-row"
              onClick={() => {
                onOpenTask(task.id);
              }}
            >
              <Icon
                name={(task.kind ?? "reminder") === "reminder" ? "notification" : "time"}
                size={ICON_SM}
              />
              <span className="assistant-row-name">{task.name}</span>
              <span className="assistant-row-when">
                {formatDayClock(Date.parse(task.nextRunAt), now)}
              </span>
            </button>
          ))}
        </SettingsGroup>
      )}
    </>
  );

  const labels = workspaceLabels(overview.workspaces);
  const settingsBody = (
    <>
      <SettingsGroup>
        {choices(
          "model",
          "模型",
          overview.model,
          modelSelectOptions(models, overview.model),
          (model) => modelChangePatch(models, overview.reasoningEffort, model),
        )}
        {choices(
          "reasoningEffort",
          "思考档位",
          overview.reasoningEffort ?? "",
          effortSelectOptions(models, overview.model),
          (value) => ({ reasoningEffort: value ? (value as ReasoningEffort) : null }),
        )}
        {choices(
          "permissionPreset",
          "权限",
          overview.permissionPreset,
          permissionSelectOptions(),
          (permissionPreset) => ({ permissionPreset }),
        )}
      </SettingsGroup>
      <SettingsGroup>
        {taskRow("briefing")}
        {taskRow("check")}
      </SettingsGroup>
      {chats.length > 0 && (
        <SettingsGroup title="连接">
          {chats.map((chat) => {
            const status = chatStatusDisplay(chat.status);
            const icon = chatPlatformIcon(chat.platform);
            return (
              <SettingsOpenRow
                key={chat.platform}
                className={
                  status?.bad ? "assistant-chat-row assistant-chat-row-bad" : "assistant-chat-row"
                }
                label={
                  <span className="assistant-chat-label">
                    {icon !== undefined && <BrandIcon icon={icon} size="lg" />}
                    <span className="assistant-row-name">{chat.name}</span>
                  </span>
                }
                value={status?.text}
                onClick={() =>
                  void leave(() => {
                    setChatPlatform(chat.platform);
                    show("chat");
                  })
                }
              />
            );
          })}
        </SettingsGroup>
      )}
      <SettingsGroup title="始终允许">
        {(
          [
            ["start", "新建会话"],
            ["send", "发送消息"],
          ] as const
        ).map(([field, label]) => (
          <SettingsRow key={field} label={label} error={errors[field]}>
            <Switch
              aria-label={label}
              checked={overview.alwaysAllow?.[field] === true}
              disabled={saving.includes(field)}
              onChange={(value) => void patch(field, { alwaysAllow: { [field]: value } })}
            />
          </SettingsRow>
        ))}
      </SettingsGroup>
      <SettingsGroup title="工作目录">
        {overview.workspaces.map((path, index) => (
          <SettingsRow
            key={path}
            label={
              <span className="assistant-dir" title={path}>
                <Icon name="folder" size={ICON_SM} />
                <span className="assistant-row-name">{labels[index]}</span>
              </span>
            }
          >
            <IconButton
              size="sm"
              aria-label={"移除 " + path}
              disabled={saving.includes("workspaces")}
              onClick={() => void patch("workspaces", { removeWorkspaces: [path] })}
            >
              <Icon name="close" size={ICON_SM} />
            </IconButton>
          </SettingsRow>
        ))}
        <button
          type="button"
          className="assistant-row add"
          disabled={saving.includes("workspaces")}
          onClick={() =>
            void pick().then((path) => {
              if (path && !overview.workspaces.includes(path))
                void patch("workspaces", { addWorkspaces: [path] });
            })
          }
        >
          <Icon name="add" size={ICON_SM} />
          <span className="assistant-row-name">添加目录</span>
        </button>
        {errors.workspaces && (
          <div className="assistant-error" role="alert">
            {errors.workspaces}
          </div>
        )}
      </SettingsGroup>
      <SettingsGroup title="附加指令">
        {input(
          "instructions",
          "附加指令",
          overview.instructions,
          (instructions) => patch("instructions", { instructions }, true),
          true,
        )}
        {errors.instructions && (
          <div className="assistant-error" role="alert">
            {errors.instructions}
          </div>
        )}
      </SettingsGroup>
      <SettingsGroup>
        <SettingsOpenRow
          label="助理记忆"
          value={`${overview.memoryCount} 条`}
          error={errors.memory}
          onClick={() =>
            void leave(() => {
              void save("memory", async () => {
                await loadMemory();
                show("memory");
              });
            })
          }
        />
      </SettingsGroup>
    </>
  );

  const avatarError = errors.avatar && (
    <div className="assistant-error" role="alert">
      {errors.avatar}
    </div>
  );
  const backButton = (
    <IconButton className="assistant-back" aria-label="返回" onClick={back}>
      <Icon name="arrow_left" />
    </IconButton>
  );
  const hero = (size: number, state: AssistantMood = "idle") => (
    <span className="assistant-pic">
      <AssistantFigure avatar={avatar} image={image} mood={state} size={size} />
    </span>
  );

  const figures = (
    <>
      {backButton}
      <div className="assistant-id">
        {hero(116)}
        <div className="assistant-name-field">
          {input("name", "名称", overview.name, (name) => patch("name", { name }, true))}
        </div>
        {errors.name && (
          <div className="assistant-error" role="alert">
            {errors.name}
          </div>
        )}
      </div>
      <div className="assistant-tiles">
        {ASSISTANT_FIGURES.map((id: Figure) => (
          <div key={id} className="assistant-tile-wrap">
            <button
              type="button"
              className="assistant-tile"
              aria-label={FIGURE_LABELS[id]}
              aria-pressed={figure === id}
              onClick={() => {
                if (figure !== id) saveAvatar({ figure: id });
              }}
            >
              <FigureSvg figure={id} look={lookOf(avatar, id)} size={64} />
            </button>
            {figure === id && (
              <button
                type="button"
                className="assistant-edit"
                aria-label={"编辑" + FIGURE_LABELS[id]}
                onClick={() => {
                  show("figure");
                }}
              >
                <Icon name="edit_2" size={ICON_SM} />
              </button>
            )}
          </div>
        ))}
        <button
          type="button"
          className="assistant-tile"
          aria-label="上传图片"
          aria-pressed={figure === undefined}
          disabled={saving.includes("avatar")}
          onClick={() => {
            // 已有图片时先切回它，正在用着再点就换一张
            if (figure !== undefined && avatar?.image !== undefined)
              saveAvatar({ figure: "image" });
            else upload.current?.click();
          }}
        >
          {image === undefined ? (
            <Icon name="pic" size={20} />
          ) : (
            <img className="assistant-photo" src={image} alt="" width={64} height={64} />
          )}
        </button>
      </div>
      <input
        ref={upload}
        type="file"
        hidden
        accept={ASSISTANT_IMAGE_TYPES.join(",")}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void uploadImage(file);
        }}
      />
      {avatarError}
    </>
  );

  const editor = figure !== undefined && (
    <>
      {backButton}
      <div className="assistant-id">{hero(132)}</div>
      <SegmentedControl
        role="tablist"
        aria-label={FIGURE_LABELS[figure]}
        options={LOOK_TABS}
        value={tab}
        onChange={setTab}
      />
      <div className="assistant-tiles">
        {ASSISTANT_LOOK_OPTIONS[tab].map((option) => {
          const look = lookOf(avatar, figure);
          return (
            <button
              key={option}
              type="button"
              className="assistant-tile"
              aria-label={(LOOK_LABELS[tab] as Record<string, string>)[option]}
              aria-pressed={look[tab] === option}
              onClick={() => {
                if (look[tab] !== option) setLook({ [tab]: option });
              }}
            >
              <FigureSvg figure={figure} look={{ ...look, [tab]: option }} size={64} />
            </button>
          );
        })}
      </div>
      {avatarError}
      <div className="assistant-colors" role="group" aria-label="颜色">
        {ASSISTANT_LOOK_OPTIONS.color.map((color) => (
          <button
            key={color}
            type="button"
            className="assistant-color"
            style={{ background: COLOR_VALUES[color] }}
            aria-label={LOOK_LABELS.color[color]}
            aria-pressed={lookOf(avatar, figure).color === color}
            onClick={() => {
              if (lookOf(avatar, figure).color !== color) setLook({ color });
            }}
          />
        ))}
      </div>
    </>
  );

  const memoryBody = memory && (
    <div className="assistant-memory">
      {meta ? (
        <MemoryEntryDetail
          name={meta.name}
          meta={meta}
          dir={memory.dir}
          detail={detail}
          error={errors.memory}
          crumbParent="助理记忆"
          onBack={back}
          onRequestDelete={() => {
            setDeleting(true);
          }}
          openUrl={openUrl}
        />
      ) : (
        <>
          <div className="assistant-memory-head">
            <IconButton aria-label="返回" onClick={back}>
              <Icon name="arrow_left" />
            </IconButton>
            <h2>助理记忆</h2>
          </div>
          {errors.memory && (
            <div className="assistant-error" role="alert">
              {errors.memory}
            </div>
          )}
          {memory.entries.length > 0 && (
            <SettingsGroup>
              {memory.entries.map((entry) => (
                <MemoryEntryRow
                  key={entry.name}
                  entry={entry}
                  onOpen={() =>
                    void save("memory", async () => {
                      setDetail(undefined);
                      setSelected(entry.name);
                      setDetail(
                        await api.readMemory({
                          scope: "assistant",
                          key: overview.id,
                          name: entry.name,
                        }),
                      );
                    })
                  }
                />
              ))}
            </SettingsGroup>
          )}
        </>
      )}
    </div>
  );

  const activeChat =
    chatPlatform !== undefined ? chats.find((item) => item.platform === chatPlatform) : undefined;
  const glow = glowOf(avatar);
  const editing = view === "figures" || view === "figure";
  const main = (
    <>
      <IconButton
        className="assistant-close"
        aria-label="右侧面板"
        aria-pressed
        onClick={() => void leave(onClose)}
      >
        <Icon name="layout_right" />
      </IconButton>
      <div className="assistant-id">
        <span className="assistant-pic-wrap">
          {hero(92, mood)}
          {view === "settings" && (
            <button
              type="button"
              className="assistant-edit"
              aria-label="编辑形象"
              onClick={() =>
                void leave(() => {
                  show("figures");
                })
              }
            >
              <Icon name="edit_2" size={ICON_SM} />
            </button>
          )}
        </span>
        <h2 className="assistant-title">{overview.name}</h2>
      </div>
      <SegmentedControl
        role="tablist"
        aria-label={overview.name}
        options={[
          { value: "activity", label: "活动" },
          { value: "settings", label: "设置" },
        ]}
        value={view}
        onChange={(next: View) =>
          void leave(() => {
            setView(next);
          })
        }
      />
      <div className="assistant-panel-body">
        {view === "settings" ? settingsBody : activityBody}
      </div>
    </>
  );
  return (
    <aside
      ref={root}
      className={`assistant-panel thin-scroll${editing ? " editing" : ""}`}
      aria-label={overview.name}
      tabIndex={-1}
      style={
        glow === undefined || view === "memory" || view === "chat"
          ? undefined
          : ({ "--assistant-glow": glow } as CSSProperties)
      }
    >
      <div className="settings-deck">
        {view === "memory" ? (
          memoryBody
        ) : view === "chat" && activeChat !== undefined ? (
          <AssistantChatSubpage
            api={api}
            client={client}
            platform={activeChat}
            active={open}
            onBack={back}
            onRefreshChats={loadChats}
          />
        ) : view === "figures" || (view === "figure" && !editor) ? (
          figures
        ) : view === "figure" ? (
          editor
        ) : (
          main
        )}
      </div>
      {deleting && selected !== undefined && (
        <MemoryDeleteDialog
          name={selected}
          busy={saving.includes("memory")}
          onClose={() => {
            setDeleting(false);
          }}
          onConfirm={() =>
            void save("memory", async () => {
              await api.deleteMemory({ scope: "assistant", key: overview.id, name: selected });
              setDeleting(false);
              setSelected(undefined);
              await loadMemory();
              await reload();
            })
          }
        />
      )}
    </aside>
  );
}
