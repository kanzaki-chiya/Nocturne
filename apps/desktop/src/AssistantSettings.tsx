import { useState, useRef, useEffect, type ReactNode } from "react";
import {
  describeSchedulePlan,
  PERMISSION_PRESET_NAMES,
  type AssistantOverview,
  type AssistantUpdate,
  type AssistantConfig,
  type SchedulePlan,
  type ScheduleSaveInput,
  type ScheduleTaskOverview,
  type ReasoningEffort,
  type MemoryScopeOverview,
  type MemoryEntry,
} from "@nocturne/core/protocol";
import type { RpcRuntime } from "@nocturne/rpc/client";
import { Button, Icon, IconButton, PageHeader, SettingsGroup, SettingsRow, Switch } from "./ui";
import { Menu, MenuItem } from "./Menu";
import { Dropdown } from "./Dropdown";
import { refKey, pickDefaultModel, type SessionConfigTarget } from "./session-controls";
import { MemoryEntryRow, MemoryEntryDetail, MemoryDeleteDialog } from "./MemoryPage";
import {
  assistantKindLabel,
  assistantTask,
  reminders,
  CHECK_INTERVALS,
  intervalLabel,
  DEFAULT_BRIEFING_TIME,
  DEFAULT_CHECK_MINUTES,
} from "./assistant-ui";
import { formatScheduleWhen } from "./schedule-format";
import "./assistant.css";

type Config = Omit<AssistantConfig, "id">;
type Patch = Omit<AssistantUpdate, "id">;
type Kind = "briefing" | "check";
function failure(e: unknown, field = "general") {
  const data = (e as { data?: { code?: string; field?: string } } | null)?.data;
  return {
    field: data?.code === "invalid_field" ? (data.field ?? field) : field,
    message:
      data?.code === "assistant_busy" ? "助理正忙" : e instanceof Error ? e.message : String(e),
  };
}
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
export function AssistantHeader({
  api,
  overview,
  busy,
  settings,
}: {
  api: RpcRuntime | undefined;
  overview: AssistantOverview;
  busy: boolean;
  settings: () => void;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  return (
    <>
      <div className="head assistant-head">
        <span className="conversation-title">{overview.name}</span>

        <IconButton
          title="更多"
          aria-label="更多"
          onClick={(e) => {
            setAnchor(anchor ? null : e.currentTarget);
          }}
        >
          <Icon name="more_1" />
        </IconButton>
        {anchor && (
          <Menu
            anchor={anchor}
            align="right"
            onClose={() => {
              setAnchor(null);
            }}
          >
            <MenuItem
              label="助理设置"
              onSelect={() => {
                setAnchor(null);
                settings();
              }}
            />
            <MenuItem
              label="开始新一段"
              {...(busy || pending || !api ? { disabled: "助理正忙" } : {})}
              onSelect={() => {
                setAnchor(null);
                setPending(true);
                setError(undefined);
                void api
                  ?.newAssistantPart(overview.id)
                  .catch((e: unknown) => {
                    setError(failure(e).message);
                  })
                  .finally(() => {
                    setPending(false);
                  });
              }}
            />
          </Menu>
        )}
      </div>
      {error && (
        <div role="alert" className="errt">
          {error}
        </div>
      )}
    </>
  );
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
interface Props {
  api: RpcRuntime;
  overview: AssistantOverview | null;
  workspace: string | null;
  busy: boolean;
  locked: boolean;
  pick: () => Promise<string | null | undefined>;
  openUrl: (url: string) => void;
  reload: () => Promise<unknown>;
  error: string | undefined;
  onBack: () => void;
  onCreated: (error?: string) => void;
  onCreating?: (active: boolean) => void;
}
const kinds: Kind[] = ["briefing", "check"];
export function AssistantSettings({
  api,
  overview,
  workspace,
  busy,
  locked,
  pick,
  openUrl,
  reload,
  error,
  onBack,
  onCreated,
  onCreating,
}: Props) {
  const [models, setModels] = useState<Awaited<ReturnType<RpcRuntime["listModels"]>>>([]);
  const [draft, setDraft] = useState<Config>({
    name: "助理",
    model: "",
    permissionPreset: "default",
    workspaces: [],
    instructions: "",
  });
  const [plans, setPlans] = useState<Record<Kind, SchedulePlan>>({
    briefing: { type: "daily", time: DEFAULT_BRIEFING_TIME },
    check: { type: "interval", minutes: DEFAULT_CHECK_MINUTES },
  });
  const [enabled, setEnabled] = useState({ briefing: !overview, check: false });
  const [text, setText] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const [saving, setSaving] = useState<string[]>([]);
  const locks = useRef(new Set<string>());
  /** 字段保存进行中又来的输入框提交：上一次结束后只提交最新的一次 */
  const queued = useRef(
    new Map<string, { action: () => Promise<void>; done: ((ok: boolean) => void)[] }>(),
  );
  /** 正在提交的输入框值：失焦和 Esc 先后提交同一个值时只发一次 */
  const submitted = useRef(new Map<string, { value: string; promise: Promise<boolean> }>());
  /** 本次渲染里有改动的输入框及其提交函数，Esc 离开前逐个提交 */
  const dirty = useRef(new Map<string, () => Promise<boolean>>());
  dirty.current = new Map();
  const [confirm, setConfirm] = useState<string>();
  const [memory, setMemory] = useState<MemoryScopeOverview>();
  const [selected, setSelected] = useState<string>();
  const [detail, setDetail] = useState<MemoryEntry>();
  const [deleting, setDeleting] = useState(false);
  const config = overview ?? draft;
  useEffect(() => {
    let alive = true;
    const scope = workspace ? { workspaceRoot: workspace } : {};
    void Promise.all([
      api.listModels(scope),
      api.listRecentModels(),
      api.defaultModel(scope),
      api.describeSettings(scope),
    ])
      .then(([list, recent, configured, settings]) => {
        if (!alive) return;
        setModels(list);
        const initial = pickDefaultModel(list, recent, configured, [], false);
        const preset = settings.find((item) => item.key === "permissions.preset")?.effective;
        setDraft((prev) => ({
          ...prev,
          model: prev.model || (initial.kind === "ordinary" ? refKey(initial.ref) : ""),
          permissionPreset: typeof preset === "string" ? preset : "default",
        }));
      })
      .catch((e: unknown) => {
        if (alive) setErrors({ general: failure(e).message });
      });
    return () => {
      alive = false;
    };
  }, [api, workspace]);
  const leaving = useRef(false);
  const back = async () => {
    if (deleting) setDeleting(false);
    else if (selected) setSelected(undefined);
    else if (memory) setMemory(undefined);
    else if (overview && !leaving.current) {
      // 先提交正在编辑的输入框；有一个失败就留在设置页显示错误，文字保留
      leaving.current = true;
      try {
        const results = await Promise.all([...dirty.current.values()].map((commit) => commit()));
        if (results.every(Boolean)) onBack();
      } finally {
        leaving.current = false;
      }
    }
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing && !deleting) {
        e.preventDefault();
        void back();
      }
    };
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
    };
  });
  /**
   * 同一字段同时只保存一次。开关、下拉在保存中再点直接忽略（连点不会建出两个任务）；
   * 输入框（queue）在保存中再提交时排队，上一次结束后提交最新的值。返回是否保存成功。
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
    setErrors((prev) => ({ ...prev, [field]: undefined, general: undefined }));
    let ok = true;
    try {
      await action();
    } catch (e) {
      ok = false;
      const problem = failure(e, field);
      setErrors((prev) => ({
        ...prev,
        [field === "briefing" || field === "check" ? field : problem.field]: problem.message,
      }));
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
        if (!overview) {
          setDraft((prev) => ({
            ...prev,
            ...change,
            reasoningEffort:
              change.reasoningEffort === null
                ? undefined
                : (change.reasoningEffort ?? prev.reasoningEffort),
          }));
          return;
        }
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
      className: "input",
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
    return multi ? <textarea {...props} rows={3} /> : <input {...props} />;
  };
  useEffect(() => {
    setText((prev) => {
      const next = { ...prev };
      if (next.name === config.name) delete next.name;
      if (next.instructions === config.instructions) delete next.instructions;
      const plan = assistantTask(overview?.tasks ?? [], "briefing")?.schedule ?? plans.briefing;
      if (plan.type === "daily" && plan.time === next.briefing) delete next.briefing;
      return next;
    });
  }, [overview, draft, plans]);
  const tasks = overview?.tasks ?? [];
  const alerts = reminders(tasks);
  const create = () =>
    save("create", async () => {
      onCreating?.(true);
      try {
        const result = await api.createAssistant({
          ...draft,
          name: text.name ?? draft.name,
          instructions: text.instructions ?? draft.instructions,
        });
        let problem: string | undefined;
        for (const kind of kinds)
          if (enabled[kind]) {
            try {
              await api.saveSchedule(taskInput(result.id, kind, plans[kind], true));
            } catch (e) {
              problem = failure(e).message;
            }
          }
        onCreated(problem);
      } finally {
        onCreating?.(false);
      }
    });
  const taskRow = (kind: Kind) => {
    const task = assistantTask(tasks, kind);
    const plan = task?.schedule ?? plans[kind];
    const on = task?.enabled ?? (!overview && enabled[kind]);
    const title = assistantKindLabel(kind);
    const pending = saving.includes(kind);
    const change = async (next: SchedulePlan, checked: boolean, queue = false) => {
      if (!overview || (!task && !checked)) {
        setPlans((prev) => ({ ...prev, [kind]: next }));
        setEnabled((prev) => ({ ...prev, [kind]: checked }));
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
    const when = [
      task?.lastRun &&
        "上次 " + formatScheduleWhen(task.lastRun.startedAt ?? task.lastRun.scheduledAt),
      task?.nextRunAt && "下次 " + formatScheduleWhen(task.nextRunAt),
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <SettingsRow key={kind} label={title} desc={when} error={errors[kind]}>
        {kind === "briefing" && plan.type === "daily" ? (
          input(kind, "时间", plan.time, (time) => change({ type: "daily", time }, on, true))
        ) : kind === "check" && plan.type === "interval" ? (
          <Dropdown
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
          <span>{describeSchedulePlan(plan)}</span>
        )}
        <Switch
          aria-label={title}
          checked={on}
          disabled={pending}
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
    if (overview) setMemory((await api.describeMemory({ assistantId: overview.id })).assistant);
  };
  const meta = memory?.entries.find((e) => e.name === selected);
  const header = (title: string) => (
    <PageHeader
      title={
        <span className="assistant-heading">
          {overview && (
            <IconButton
              aria-label="返回"
              onClick={() => {
                void back();
              }}
            >
              <Icon name="arrow_left" />
            </IconButton>
          )}
          {title}
        </span>
      }
    />
  );
  const content: ReactNode =
    memory && overview ? (
      meta ? (
        <MemoryEntryDetail
          name={meta.name}
          meta={meta}
          dir={memory.dir}
          detail={detail}
          error={errors.memory}
          crumbParent="助理记忆"
          onBack={() => {
            void back();
          }}
          onRequestDelete={() => {
            setDeleting(true);
          }}
          openUrl={openUrl}
        />
      ) : (
        <>
          {header("助理记忆")}
          <div className="sbody">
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
          </div>
        </>
      )
    ) : (
      <>
        {header(overview ? "助理设置" : "创建助理")}
        <div className="sbody">
          {locked && <div className="errt">另一个 Nocturne 正在调度，这个窗口不会触发。</div>}
          {(errors.general ?? errors.create ?? error) && (
            <div className="errt" role="alert">
              {errors.general ?? errors.create ?? error}
            </div>
          )}
          <SettingsGroup>
            <SettingsRow label="名称" error={errors.name}>
              {input("name", "名称", config.name, (name) => patch("name", { name }, true))}
            </SettingsRow>
            {choices(
              "model",
              "模型",
              config.model,
              models.map((m) => ({
                label: m.displayName ?? m.ref.model,
                value: refKey(m.ref),
                ...(m.unavailable ? { disabled: m.unavailable.reason } : {}),
              })),
              (model) => ({
                model,
                ...(config.reasoningEffort &&
                config.reasoningEffort !== "off" &&
                !levels(model).some((v) => v === config.reasoningEffort)
                  ? { reasoningEffort: null }
                  : {}),
              }),
            )}
            {choices(
              "reasoningEffort",
              "思考档位",
              config.reasoningEffort ?? "",
              [
                { label: "默认", value: "" },
                ...["off", ...levels(config.model)].map((value) => ({ value, label: value })),
              ],
              (value) => ({ reasoningEffort: value ? (value as ReasoningEffort) : null }),
            )}
            {choices(
              "permissionPreset",
              "权限",
              config.permissionPreset,
              PERMISSION_PRESET_NAMES.map((value) => ({ value, label: value })),
              (permissionPreset) => ({ permissionPreset }),
            )}
            <SettingsRow className="assistant-stack" label="工作目录" error={errors.workspaces}>
              {config.workspaces.map((path, i) => (
                <div className="assistant-path" key={path}>
                  <span className="mono">{path}</span>
                  <IconButton
                    aria-label={"移除 " + path}
                    disabled={busy || saving.includes("workspaces")}
                    onClick={() =>
                      void patch("workspaces", {
                        workspaces: config.workspaces.filter((_, index) => i !== index),
                      })
                    }
                  >
                    <Icon name="close" />
                  </IconButton>
                </div>
              ))}
              <Button
                variant="ghost"
                disabled={busy || saving.includes("workspaces")}
                onClick={() =>
                  void pick().then((path) => {
                    if (path && !config.workspaces.includes(path))
                      void patch("workspaces", { workspaces: [...config.workspaces, path] });
                  })
                }
              >
                <Icon name="add" />
                添加目录
              </Button>
            </SettingsRow>
            <SettingsRow className="assistant-stack" label="附加指令" error={errors.instructions}>
              {input(
                "instructions",
                "附加指令",
                config.instructions,
                (instructions) => patch("instructions", { instructions }, true),
                true,
              )}
            </SettingsRow>
          </SettingsGroup>
          <SettingsGroup title="检查">{kinds.map(taskRow)}</SettingsGroup>
          {!!alerts.length && (
            <SettingsGroup title="提醒">
              {alerts.map((t) => (
                <SettingsRow
                  key={t.id}
                  label={t.name}
                  desc={describeSchedulePlan(t.schedule)}
                  error={errors[t.id]}
                >
                  {confirm === t.id ? (
                    <>
                      <Button
                        onClick={() => {
                          setConfirm(undefined);
                        }}
                      >
                        取消
                      </Button>
                      <Button
                        variant="danger"
                        disabled={saving.includes(t.id)}
                        onClick={() =>
                          void save(t.id, async () => {
                            await api.deleteSchedule({ id: t.id });
                            await reload();
                            setConfirm(undefined);
                          })
                        }
                      >
                        确认删除
                      </Button>
                    </>
                  ) : (
                    <IconButton
                      aria-label={"删除 " + t.name}
                      onClick={() => {
                        setConfirm(t.id);
                      }}
                    >
                      <Icon name="close" />
                    </IconButton>
                  )}
                </SettingsRow>
              ))}
            </SettingsGroup>
          )}
          {overview ? (
            <SettingsGroup title="记忆">
              <SettingsRow
                label="助理记忆"
                desc={`${overview.memoryCount} 条`}
                error={errors.memory}
              >
                <Button variant="ghost" onClick={() => void save("memory", loadMemory)}>
                  查看
                </Button>
              </SettingsRow>
            </SettingsGroup>
          ) : (
            <div className="assistant-create">
              <Button
                variant="primary"
                disabled={saving.includes("create") || !config.model}
                onClick={() => void create()}
              >
                创建
              </Button>
            </div>
          )}
        </div>
      </>
    );
  return (
    <div className="page3 assistant-settings">
      <div className="spage">
        <div className="readable">{content}</div>
      </div>
      {deleting && overview && selected && (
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
    </div>
  );
}
