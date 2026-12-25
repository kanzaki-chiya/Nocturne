/**
 * 电脑助理面板与手机助理设置页共用的逻辑与状态管理（ADR-0147 修订第 7、8 节）：
 * 字段保存串行/排队、错误映射、输入框脏值跟踪与离开前提交、模型/档位/权限选项、
 * 形象搭配与图片裁剪上传。
 */
import { useEffect, useReducer, useRef, useState } from "react";
import {
  PERMISSION_PRESET_NAMES,
  type AssistantAvatar,
  type AssistantLookKey,
  type AssistantOverview,
  type AssistantUpdate,
  type ReasoningEffort,
  type SchedulePlan,
  type ScheduleSaveInput,
  type ScheduleTaskOverview,
} from "@nocturne/core/protocol";
import type { RpcRuntime } from "@nocturne/rpc/client";
import type { ModelInfo } from "./rpc-types";

import { figureOf, lookOf, type Look } from "./assistant-avatar";
import { squareImage } from "./assistant-image";
import {
  assistantKindLabel,
  assistantTask,
  CHECK_INTERVALS,
  DEFAULT_BRIEFING_TIME,
  DEFAULT_CHECK_MINUTES,
  intervalLabel,
} from "./assistant-ui";
import { refKey } from "./session-controls";

export type AssistantPatch = Omit<AssistantUpdate, "id">;
export type AssistantScheduleKind = "briefing" | "check";

/** 没保存成功的输入和错误。面板关掉或切走后仍然保留，再打开时接着显示。 */
export interface AssistantDrafts {
  text: Record<string, string>;
  errors: Record<string, string | undefined>;
}

export const LOOK_TABS: { value: Exclude<AssistantLookKey, "color">; label: string }[] = [
  { value: "eyes", label: "眼睛" },
  { value: "glasses", label: "眼镜" },
  { value: "acc", label: "配饰" },
  { value: "pattern", label: "花纹" },
];

export function assistantFailure(
  e: unknown,
  field = "general",
): { field: string; message: string } {
  const data = (e as { data?: { code?: string; field?: string } } | null)?.data;
  return {
    field: data?.code === "invalid_field" ? (data.field ?? field) : field,
    message:
      data?.code === "assistant_busy" ? "助理正忙" : e instanceof Error ? e.message : String(e),
  };
}

export function assistantTaskInput(
  id: string,
  kind: AssistantScheduleKind,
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

export function modelReasoningLevels(
  models: readonly ModelInfo[],
  model: string,
): ReasoningEffort[] {
  return models.find((m) => refKey(m.ref) === model)?.capabilities.reasoningEffort ?? [];
}

export function modelSelectOptions(
  models: readonly ModelInfo[],
  currentModel: string,
): { label: string; value: string; disabled?: string }[] {
  return [
    // 清单里没有当前模型（服务商停用、还没读到）时照实显示标识
    ...(models.some((m) => refKey(m.ref) === currentModel)
      ? []
      : [{ label: currentModel, value: currentModel }]),
    ...models.map((m) => ({
      label: m.displayName ?? m.ref.model,
      value: refKey(m.ref),
      ...(m.unavailable ? { disabled: m.unavailable.reason } : {}),
    })),
  ];
}

export function effortSelectOptions(
  models: readonly ModelInfo[],
  currentModel: string,
): { label: string; value: string }[] {
  return [
    { label: "默认", value: "" },
    ...["off", ...modelReasoningLevels(models, currentModel)].map((value) => ({
      value,
      label: value,
    })),
  ];
}

export function permissionSelectOptions(): { label: string; value: string }[] {
  return PERMISSION_PRESET_NAMES.map((value) => ({ value, label: value }));
}

export function checkIntervalOptions(minutes: number): { label: string; value: string }[] {
  return [
    ...(CHECK_INTERVALS.some((i) => i.minutes === minutes)
      ? []
      : [{ minutes, label: intervalLabel(minutes) }]),
    ...CHECK_INTERVALS,
  ].map((i) => ({ value: String(i.minutes), label: i.label }));
}

/** 换模型后原来的思考档位不适用时自动清除 */
export function modelChangePatch(
  models: readonly ModelInfo[],
  currentEffort: ReasoningEffort | undefined,
  nextModel: string,
): AssistantPatch {
  return {
    model: nextModel,
    ...(currentEffort &&
    currentEffort !== "off" &&
    !modelReasoningLevels(models, nextModel).some((v) => v === currentEffort)
      ? { reasoningEffort: null }
      : {}),
  };
}

export interface UseAssistantSettingsOptions {
  api: RpcRuntime | undefined;
  overview: AssistantOverview;
  workspace: string | null;
  drafts: AssistantDrafts;
  /** 断线等只读状态：不发写请求 */
  disabled?: boolean | undefined;
  reload: () => Promise<unknown>;
  /** 保存简报/检查任务：桌面走 saveSchedule，手机走窄方法 saveAssistantTask */
  saveTask: (
    kind: AssistantScheduleKind,
    schedule: SchedulePlan,
    enabled: boolean,
    task: ScheduleTaskOverview | undefined,
  ) => Promise<unknown>;
}

export function useAssistantSettings({
  api,
  overview,
  workspace,
  drafts,
  disabled = false,
  reload,
  saveTask,
}: UseAssistantSettingsOptions) {
  const [models, setModels] = useState<ModelInfo[]>([]);
  /** 还没建任务时控件里的计划；建好之后以任务为准 */
  const [plans, setPlans] = useState<Record<AssistantScheduleKind, SchedulePlan>>({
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
  /** 正在提交的输入框值：失焦和离开先后提交同一个值时只发一次 */
  const submitted = useRef(new Map<string, { value: string; promise: Promise<boolean> }>());
  /** 本次渲染里有改动的输入框及其提交函数，离开前逐个提交 */
  const dirty = useRef(new Map<string, () => Promise<boolean>>());
  dirty.current = new Map();
  const [chosen, setChosen] = useState<AssistantAvatar>();
  const avatar = chosen ?? overview.avatar;
  const figure = figureOf(avatar);

  useEffect(() => {
    if (!api || disabled) return;
    let alive = true;
    api
      .listModels(workspace ? { workspaceRoot: workspace } : {})
      .then((list) => {
        if (alive) setModels(list);
      })
      .catch((e: unknown) => {
        if (alive) setErrors({ model: assistantFailure(e).message });
      });
    return () => {
      alive = false;
    };
  }, [api, workspace, disabled]);

  const hasDirty = () => dirty.current.size > 0;
  const commitAll = async (): Promise<boolean> => {
    if (disabledRef.current || !api) return true;
    return (await Promise.all([...dirty.current.values()].map((commit) => commit()))).every(
      Boolean,
    );
  };
  const leaving = useRef(false);
  /** 先提交正在编辑的输入框；有一个失败就留在原地显示错误，文字保留 */
  const leave = async (then: () => void): Promise<boolean> => {
    if (leaving.current) return false;
    leaving.current = true;
    try {
      if (await commitAll()) {
        then();
        return true;
      }
      return false;
    } finally {
      leaving.current = false;
    }
  };
  // 卸载时把没失焦的输入框提交掉（断线时不发）
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  useEffect(
    () => () => {
      if (disabledRef.current) return;
      for (const commit of dirty.current.values()) void commit();
    },
    [],
  );

  /**
   * 同一字段同时只保存一次。开关、下拉在保存中再点直接忽略（连点不会建出两个任务）；
   * 输入框和形象（queue）在保存中再提交时排队，上一次结束后提交最新的值。返回是否保存成功。
   */
  async function save(field: string, action: () => Promise<void>, queue = false): Promise<boolean> {
    if (disabledRef.current || !api) return false;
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
      const problem = assistantFailure(e, field);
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

  const patch = (field: string, change: AssistantPatch, queue = false) =>
    save(
      field,
      async () => {
        if (!api) return;
        await api.updateAssistant({ id: overview.id, ...change });
        await reload();
      },
      queue,
    );

  const registerField = (
    field: string,
    value: string,
    commit: (next: string) => Promise<boolean | undefined>,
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
    return {
      shown,
      submit,
      onChangeValue: (next: string) => {
        setText((prev) => ({ ...prev, [field]: next }));
      },
      onBlurCommit: () => {
        if (shown !== value) void submit();
      },
    };
  };

  useEffect(() => {
    setText((prev) => {
      let changed = false;
      const next = { ...prev };
      if (next.name === overview.name) {
        delete next.name;
        changed = true;
      }
      if (next.instructions === overview.instructions) {
        delete next.instructions;
        changed = true;
      }
      const plan = assistantTask(overview.tasks, "briefing")?.schedule ?? plans.briefing;
      if (plan.type === "daily" && plan.time === next.briefing) {
        delete next.briefing;
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [overview, plans]);

  // ── 形象 ──
  const pickedAvatar = useRef<AssistantAvatar | undefined>(undefined);
  const saveAvatar = (change: AssistantAvatar) => {
    if (disabledRef.current || !api) return;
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
      if (!api) return;
      await api.setAssistantImage({ id: overview.id, data: await squareImage(file) });
      await reload();
    });

  // ── 任务 ──
  const changeTask = async (
    kind: AssistantScheduleKind,
    next: SchedulePlan,
    checked: boolean,
    queue = false,
  ): Promise<boolean> => {
    const task = assistantTask(overview.tasks, kind);
    if (!task && !checked) {
      setPlans((prev) => ({ ...prev, [kind]: next }));
      return true;
    }
    return save(
      kind,
      async () => {
        await saveTask(kind, next, checked, task);
        setPlans((prev) => ({ ...prev, [kind]: next }));
        await reload();
      },
      queue,
    );
  };

  return {
    models,
    plans,
    text,
    errors,
    saving,
    avatar,
    figure,
    setErrors,
    save,
    patch,
    registerField,
    hasDirty,
    commitAll,
    leave,
    saveAvatar,
    setLook,
    uploadImage,
    changeTask,
  };
}
