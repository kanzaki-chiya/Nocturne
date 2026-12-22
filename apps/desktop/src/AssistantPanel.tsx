/**
 * 助理面板（ADR-0147 修订第 7、8 节、docs/apps/desktop.md「助理」）：活动、设置、助理记忆、
 * 选形象和编辑形象。外壳的动画和窄窗口规则与右侧面板一致。
 */
import {
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  ASSISTANT_FIGURES,
  ASSISTANT_LOOK_OPTIONS,
  describeSchedulePlan,
  PERMISSION_PRESET_NAMES,
  type AssistantAvatar,
  type AssistantFigure as Figure,
  type AssistantLookKey,
  type AssistantOverview,
  type AssistantUpdate,
  type MemoryEntry,
  type MemoryScopeOverview,
  type ReasoningEffort,
  type SchedulePlan,
  type ScheduleSaveInput,
  type ScheduleTaskOverview,
} from "@nocturne/core/protocol";
import type { RpcRuntime } from "@nocturne/rpc/client";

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
  figureOf,
  glowOf,
  LOOK_LABELS,
  lookOf,
  type AssistantMood,
  type Look,
} from "./assistant-avatar";
import { AssistantFigure, FigureSvg } from "./AssistantFigure";
import { ASSISTANT_IMAGE_TYPES, squareImage } from "./assistant-image";
import { StateDot } from "./AssistantSessionRow";
import {
  assistantKindLabel,
  assistantTask,
  CHECK_INTERVALS,
  DEFAULT_BRIEFING_TIME,
  DEFAULT_CHECK_MINUTES,
  intervalLabel,
} from "./assistant-ui";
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

type Patch = Omit<AssistantUpdate, "id">;
type Kind = "briefing" | "check";
type View = "activity" | "settings" | "figures" | "figure" | "memory";

function failure(e: unknown, field = "general") {
  const data = (e as { data?: { code?: string; field?: string } } | null)?.data;
  return {
    field: data?.code === "invalid_field" ? (data.field ?? field) : field,
    message:
      data?.code === "assistant_busy" ? "助理正忙" : e instanceof Error ? e.message : String(e),
  };
}

/** 对话页里 /model 等斜杠命令改的是助理配置，不是当前段 */
export function assistantTarget(
  api: RpcRuntime,
  overview: AssistantOverview,
  busy: boolean,
): SessionConfigTarget {
  const update = async (patch: Patch) => {
    try {
      await api.updateAssistant({ id: overview.id, ...patch });
    } catch (e) {
      throw new Error(failure(e).message);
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

export function taskInput(
  id: string,
  kind: Kind,
  schedule: SchedulePlan,
  enabled: boolean,
  task?: ScheduleTaskOverview,
): ScheduleSaveInput {
  return {
    target: { assistantId: id },
    kind,
    schedule,
    enabled,
    name: task?.name ?? assistantKindLabel(kind),
    prompt: task?.prompt ?? "",
    ...(task
      ? {
          id: task.id,
          workspace: task.workspace,
          model: task.model,
          permissionPreset: task.permissionPreset,
          reasoningEffort: task.reasoningEffort,
          maxDurationMinutes: task.maxDurationMinutes,
        }
      : {}),
  };
}

/** 没保存成功的输入和错误。面板关掉或切走后仍然保留，再打开时接着显示。 */
export interface AssistantDrafts {
  text: Record<string, string>;
  errors: Record<string, string | undefined>;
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

const LOOK_TABS: { value: Exclude<AssistantLookKey, "color">; label: string }[] = [
  { value: "eyes", label: "眼睛" },
  { value: "glasses", label: "眼镜" },
  { value: "acc", label: "配饰" },
  { value: "pattern", label: "花纹" },
];

export function AssistantPanel({
  api,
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
  const [models, setModels] = useState<Awaited<ReturnType<RpcRuntime["listModels"]>>>([]);
  /** 还没建任务时控件里的计划；建好之后以任务为准 */
  const [plans, setPlans] = useState<Record<Kind, SchedulePlan>>({
    briefing: { type: "daily", time: DEFAULT_BRIEFING_TIME },
    check: { type: "interval", minutes: DEFAULT_CHECK_MINUTES },
  });
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const setText = (update: (text: Record<string, string>) => Record<string, string>) => {
    drafts.text = update(drafts.text);
    redraw();
  };
  const setErrors = (errors: Record<string, string | undefined>) => {
    drafts.errors = { ...drafts.errors, ...errors };
    redraw();
  };
  const { text, errors } = drafts;
  const [saving, setSaving] = useState<string[]>([]);
  const locks = useRef(new Set<string>());
  /** 字段保存进行中又来的提交：上一次结束后只提交最新的一次 */
  const queued = useRef(
    new Map<string, { action: () => Promise<void>; done: ((ok: boolean) => void)[] }>(),
  );
  /** 正在提交的输入框值：失焦和 Esc 先后提交同一个值时只发一次 */
  const submitted = useRef(new Map<string, { value: string; promise: Promise<boolean> }>());
  /** 本次渲染里有改动的输入框及其提交函数，离开前逐个提交 */
  const dirty = useRef(new Map<string, () => Promise<boolean>>());
  dirty.current = new Map();
  const [chosen, setChosen] = useState<AssistantAvatar>();
  const [memory, setMemory] = useState<MemoryScopeOverview>();
  const [selected, setSelected] = useState<string>();
  const [detail, setDetail] = useState<MemoryEntry>();
  const [deleting, setDeleting] = useState(false);
  const avatar = chosen ?? overview.avatar;
  const figure = figureOf(avatar);

  useEffect(() => {
    let alive = true;
    api
      .listModels(workspace ? { workspaceRoot: workspace } : {})
      .then((list) => {
        if (alive) setModels(list);
      })
      .catch((e: unknown) => {
        if (alive) setErrors({ model: failure(e).message });
      });
    return () => {
      alive = false;
    };
  }, [api, workspace]);

  const commitAll = async () =>
    (await Promise.all([...dirty.current.values()].map((commit) => commit()))).every(Boolean);
  const leaving = useRef(false);
  /** 先提交正在编辑的输入框；有一个失败就留在原地显示错误，文字保留 */
  const leave = async (then: () => void) => {
    if (leaving.current) return;
    leaving.current = true;
    try {
      if (await commitAll()) then();
    } finally {
      leaving.current = false;
    }
  };
  // 切到别的页面时面板直接卸载，没失焦的输入框在这里提交
  useEffect(
    () => () => {
      for (const commit of dirty.current.values()) void commit();
    },
    [],
  );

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

  /**
   * 同一字段同时只保存一次。开关、下拉在保存中再点直接忽略（连点不会建出两个任务）；
   * 输入框和形象（queue）在保存中再提交时排队，上一次结束后提交最新的值。返回是否保存成功。
   */
  async function save(field: string, action: () => Promise<void>, queue = false): Promise<boolean> {
    if (locks.current.has(field)) {
      if (!queue) return false;
      const waiting = queued.current.get(field);
      return new Promise<boolean>((resolve) => {
        queued.current.set(field, { action, done: [...(waiting?.done ?? []), resolve] });
      });
    }
    locks.current.add(field);
    setSaving([...locks.current]);
    setErrors({ [field]: undefined });
    let ok = true;
    try {
      await action();
    } catch (e) {
      ok = false;
      const problem = failure(e, field);
      setErrors({
        [field === "briefing" || field === "check" ? field : problem.field]: problem.message,
      });
    } finally {
      locks.current.delete(field);
      setSaving([...locks.current]);
    }
    const next = queued.current.get(field);
    if (next !== undefined) {
      queued.current.delete(field);
      const result = await save(field, next.action, true);
      for (const done of next.done) done(result);
    }
    return ok;
  }
  const patch = (field: string, change: Patch, queue = false) =>
    save(
      field,
      async () => {
        await api.updateAssistant({ id: overview.id, ...change });
        await reload();
      },
      queue,
    );
  const input = (
    field: string,
    label: string,
    value: string,
    commit: (value: string) => Promise<boolean | undefined>,
    multi = false,
  ) => {
    const shown = text[field] ?? value;
    const submit = () => {
      const running = submitted.current.get(field);
      if (running?.value === shown) return running.promise;
      const promise = commit(shown).then((ok) => ok !== false);
      submitted.current.set(field, { value: shown, promise });
      void promise.finally(() => {
        if (submitted.current.get(field)?.promise === promise) submitted.current.delete(field);
      });
      return promise;
    };
    if (shown !== value) dirty.current.set(field, submit);
    const props = {
      "aria-label": label,
      "aria-invalid": errors[field] !== undefined || undefined,
      value: shown,
      onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        const next = e.target.value;
        setText((prev) => ({ ...prev, [field]: next }));
      },
      onBlur: () => {
        if (shown !== value) void submit();
      },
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
  useEffect(() => {
    setText((prev) => {
      const next = { ...prev };
      if (next.name === overview.name) delete next.name;
      if (next.instructions === overview.instructions) delete next.instructions;
      const plan = assistantTask(overview.tasks, "briefing")?.schedule ?? plans.briefing;
      if (plan.type === "daily" && plan.time === next.briefing) delete next.briefing;
      return next;
    });
  }, [overview, plans]);

  // ── 形象 ──
  const pickedAvatar = useRef<AssistantAvatar | undefined>(undefined);
  const saveAvatar = (change: AssistantAvatar) => {
    const base = pickedAvatar.current ?? overview.avatar;
    const next: AssistantAvatar = {
      ...base,
      ...change,
      looks: { ...base?.looks, ...change.looks },
    };
    pickedAvatar.current = next;
    setChosen(next);
    void save(
      "avatar",
      async () => {
        await api.updateAssistant({
          id: overview.id,
          avatar: { figure: next.figure, looks: next.looks },
        });
        await reload();
      },
      true,
    ).finally(() => {
      // 之后又点过别的就继续显示那一次的选择
      if (pickedAvatar.current !== next) return;
      pickedAvatar.current = undefined;
      setChosen(undefined);
    });
  };
  const setLook = (change: Partial<Look>) => {
    if (figure === undefined) return;
    saveAvatar({ figure, looks: { [figure]: { ...lookOf(avatar, figure), ...change } } });
  };
  const uploadImage = (file: File) =>
    save("avatar", async () => {
      await api.setAssistantImage({ id: overview.id, data: await squareImage(file) });
      await reload();
    });

  // ── 任务 ──
  const taskRow = (kind: Kind) => {
    const task = assistantTask(overview.tasks, kind);
    const plan = task?.schedule ?? plans[kind];
    const on = task?.enabled ?? false;
    const title = assistantKindLabel(kind);
    const change = async (next: SchedulePlan, checked: boolean, queue = false) => {
      if (!task && !checked) {
        setPlans((prev) => ({ ...prev, [kind]: next }));
        return true;
      }
      return save(
        kind,
        async () => {
          await api.saveSchedule(taskInput(overview.id, kind, next, checked, task));
          setPlans((prev) => ({ ...prev, [kind]: next }));
          await reload();
        },
        queue,
      );
    };
    return (
      <SettingsRow key={kind} label={title} error={errors[kind]}>
        {kind === "briefing" && plan.type === "daily" ? (
          input(kind, "时间", plan.time, (time) => change({ type: "daily", time }, on, true))
        ) : kind === "check" && plan.type === "interval" ? (
          <Dropdown
            appearance="flat"
            label="间隔"
            value={String(plan.minutes)}
            options={[
              ...(CHECK_INTERVALS.some((i) => i.minutes === plan.minutes)
                ? []
                : [{ minutes: plan.minutes, label: intervalLabel(plan.minutes) }]),
              ...CHECK_INTERVALS,
            ].map((i) => ({ value: String(i.minutes), label: i.label }))}
            onChange={(value) => {
              if (+value !== plan.minutes) void change({ type: "interval", minutes: +value }, on);
            }}
          />
        ) : (
          <span className="val">{describeSchedulePlan(plan)}</span>
        )}
        <Switch
          aria-label={title}
          checked={on}
          disabled={saving.includes(kind)}
          onChange={(value) => void change(plan, value)}
        />
      </SettingsRow>
    );
  };

  const choices = (
    field: string,
    label: string,
    value: string,
    options: { label: string; value: string; disabled?: string }[],
    change: (value: string) => Patch,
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
  const levels = (model: string) =>
    models.find((m) => refKey(m.ref) === model)?.capabilities.reasoningEffort ?? [];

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
          [
            // 清单里没有当前模型（服务商停用、还没读到）时照实显示标识
            ...(models.some((m) => refKey(m.ref) === overview.model)
              ? []
              : [{ label: overview.model, value: overview.model }]),
            ...models.map((m) => ({
              label: m.displayName ?? m.ref.model,
              value: refKey(m.ref),
              ...(m.unavailable ? { disabled: m.unavailable.reason } : {}),
            })),
          ],
          (model) => ({
            model,
            ...(overview.reasoningEffort &&
            overview.reasoningEffort !== "off" &&
            !levels(model).some((v) => v === overview.reasoningEffort)
              ? { reasoningEffort: null }
              : {}),
          }),
        )}
        {choices(
          "reasoningEffort",
          "思考档位",
          overview.reasoningEffort ?? "",
          [
            { label: "默认", value: "" },
            ...["off", ...levels(overview.model)].map((value) => ({ value, label: value })),
          ],
          (value) => ({ reasoningEffort: value ? (value as ReasoningEffort) : null }),
        )}
        {choices(
          "permissionPreset",
          "权限",
          overview.permissionPreset,
          PERMISSION_PRESET_NAMES.map((value) => ({ value, label: value })),
          (permissionPreset) => ({ permissionPreset }),
        )}
      </SettingsGroup>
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
      <SettingsGroup>
        {taskRow("briefing")}
        {taskRow("check")}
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
        glow === undefined || view === "memory"
          ? undefined
          : ({ "--assistant-glow": glow } as CSSProperties)
      }
    >
      <div className="settings-deck">
        {view === "memory"
          ? memoryBody
          : view === "figures" || (view === "figure" && !editor)
            ? figures
            : view === "figure"
              ? editor
              : main}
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
