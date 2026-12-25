/**
 * 手机与安卓端助理设置页（ADR-0147 修订第 7 节）：
 * 与桌面 AssistantPanel 共用 assistant-settings.ts 状态与保存逻辑，
 * 覆盖设置主页、选择形象、编辑形象、助理记忆列表与正文五层。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  ASSISTANT_FIGURES,
  ASSISTANT_LOOK_OPTIONS,
  describeSchedulePlan,
  type AssistantFigure as Figure,
  type AssistantLookKey,
  type AssistantOverview,
  type MemoryEntry,
  type MemoryEntryMeta,
  type ReasoningEffort,
} from "@nocturne/core/protocol";

import { assistantMood, workspaceLabels } from "../assistant-activity";
import { COLOR_VALUES, FIGURE_LABELS, glowOf, LOOK_LABELS, lookOf } from "../assistant-avatar";
import { AssistantFigure, FigureSvg } from "../AssistantFigure";
import { ASSISTANT_IMAGE_TYPES } from "../assistant-image";
import {
  assistantFailure,
  checkIntervalOptions,
  effortSelectOptions,
  LOOK_TABS,
  modelChangePatch,
  modelSelectOptions,
  permissionSelectOptions,
  useAssistantSettings,
  type AssistantDrafts,
  type AssistantScheduleKind,
} from "../assistant-settings";
import { assistantKindLabel, assistantTask, intervalLabel } from "../assistant-ui";
import { Markdown } from "../Conversation";
import { formatUpdatedAt, MEMORY_TYPE_LABEL } from "../MemoryPage";
import { projectKey } from "../session-tree";
import { Button, Icon, SegmentedControl, Switch } from "../ui";
import { IconBack, IconFolder } from "./icons";
import { Popover, PopoverOption } from "./Popover";
import { phoneProjects } from "./projects";
import { phoneStatus, type PhoneSessions } from "./sessions";

export type PhoneAssistantSettingsView = "main" | "figures" | "figure" | "memory" | "memory-detail";

export interface PhoneAssistantCommitHandle {
  commit: () => Promise<boolean>;
  hasDirty: () => boolean;
}

export interface PhoneAssistantSettingsProps {
  sessions: PhoneSessions;
  connected: boolean;
  plainWorkspace: string | undefined;
  view: PhoneAssistantSettingsView;
  memoryName?: string | undefined;
  drafts: AssistantDrafts;
  commitRef: { current: PhoneAssistantCommitHandle | null };
  openUrl: (url: string) => void;
  onBack: () => void;
  onNavigate: (next: { view: PhoneAssistantSettingsView; memoryName?: string }) => void;
}

type PickerKind = "model" | "reasoningEffort" | "permissionPreset" | "check" | "workspace";

export function PhoneAssistantSettings(props: PhoneAssistantSettingsProps) {
  const overview = props.sessions.assistant;
  if (!overview) return null;
  return <PhoneAssistantSettingsBody {...props} overview={overview} />;
}

function PhoneAssistantSettingsBody({
  sessions,
  overview,
  connected,
  plainWorkspace,
  view,
  memoryName,
  drafts,
  commitRef,
  openUrl,
  onBack,
  onNavigate,
}: PhoneAssistantSettingsProps & { overview: AssistantOverview }) {
  const api = connected ? sessions.client?.runtime : undefined;
  const offline = !connected || !api;
  const rootRef = useRef<HTMLDivElement>(null);
  const uploadRef = useRef<HTMLInputElement>(null);
  const anchors = useRef<Partial<Record<PickerKind, HTMLElement | null>>>({});
  const [picker, setPicker] = useState<PickerKind | null>(null);
  const [tab, setTab] = useState<Exclude<AssistantLookKey, "color">>("eyes");
  const [photo, setPhoto] = useState<{ name: string; url: string }>();
  const [memories, setMemories] = useState<MemoryEntryMeta[]>();
  const [detail, setDetail] = useState<MemoryEntry>();
  const [deleting, setDeleting] = useState(false);

  // 键盘弹出（visualViewport 高度缩小）时滚动正在编辑的输入框入视野
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const keepVisible = () => {
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        (active.tagName === "INPUT" || active.tagName === "TEXTAREA") &&
        rootRef.current?.contains(active)
      ) {
        active.scrollIntoView({ block: "nearest" });
      }
    };
    viewport.addEventListener("resize", keepVisible);
    return () => {
      viewport.removeEventListener("resize", keepVisible);
    };
  }, []);

  const currentEntry = overview.current
    ? sessions.opened.get(overview.current.sessionId)
    : undefined;
  const currentStatus = currentEntry ? phoneStatus(currentEntry) : "idle";
  const busy = overview.awaitingApproval || currentStatus !== "idle";

  const {
    models,
    plans,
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
  } = useAssistantSettings({
    api,
    overview,
    workspace: null,
    drafts,
    disabled: offline,
    reload: () => sessions.refreshAssistant(),
    saveTask: (kind, schedule, enabled) => {
      if (!api) return Promise.reject(new Error("电脑尚未连接"));
      return api.saveAssistantTask({ id: overview.id, kind, schedule, enabled });
    },
  });

  commitRef.current = { commit: commitAll, hasDirty };
  useEffect(
    () => () => {
      commitRef.current = null;
    },
    [commitRef],
  );

  // 断线或切换子页时自动关掉弹出的选择器
  useEffect(() => {
    if (offline) setPicker(null);
  }, [offline]);
  useEffect(() => {
    setPicker(null);
  }, [view]);

  // 头像图片缓存读取（上传新图后文件名变化自动刷新）
  const file = avatar?.figure === "image" ? avatar.image : undefined;
  const assistantId = overview.id;
  useEffect(() => {
    if (!file || !connected) return;
    let live = true;
    void sessions.avatarImage(assistantId, file).then((url) => {
      if (live && url) setPhoto({ name: file, url });
    });
    return () => {
      live = false;
    };
  }, [sessions, connected, file, assistantId]);
  const image = file && photo?.name === file ? photo.url : undefined;

  // 记忆列表与正文加载，随电脑或助理改动同步刷新
  const memoryGen = useRef(0);
  const loadMemories = useCallback(async () => {
    if (!api) return;
    const gen = ++memoryGen.current;
    try {
      const result = await api.listAssistantMemory({ id: assistantId });
      if (gen !== memoryGen.current) return;
      setMemories(result.entries);
      setErrors({ memory: undefined });
    } catch (e) {
      if (gen === memoryGen.current) setErrors({ memory: assistantFailure(e, "memory").message });
    }
  }, [api, assistantId]);

  const detailGen = useRef(0);
  const loadDetail = useCallback(
    async (name: string) => {
      if (!api) return;
      const gen = ++detailGen.current;
      try {
        const entry = await api.readAssistantMemory({ id: assistantId, name });
        if (gen !== detailGen.current) return;
        setDetail(entry);
        setErrors({ memory: undefined });
      } catch (e) {
        if (gen === detailGen.current) setErrors({ memory: assistantFailure(e, "memory").message });
      }
    },
    [api, assistantId],
  );

  useEffect(() => {
    if ((view !== "memory" && view !== "memory-detail") || !api) return;
    void loadMemories();
    const client = sessions.client;
    if (!client) return;
    const refresh = () => {
      void loadMemories();
      if (view === "memory-detail" && memoryName) void loadDetail(memoryName);
    };
    const offProviders = client.onNotification("runtime.providersChanged", refresh);
    const offAssistant = client.onNotification("assistant.changed", refresh);
    return () => {
      offProviders();
      offAssistant();
    };
  }, [view, memoryName, api, sessions.client, loadMemories, loadDetail]);

  useEffect(() => {
    if (view !== "memory-detail" || !memoryName) {
      setDetail(undefined);
      setDeleting(false);
      return;
    }
    setDetail(undefined);
    if (api) void loadDetail(memoryName);
  }, [view, memoryName, api, loadDetail]);

  const mood = assistantMood({
    now: Date.now(),
    waiting: overview.awaitingApproval || currentStatus === "pending",
    running: currentStatus === "running",
    activeAt: Date.parse(
      [...(currentEntry?.assistantTimes?.values() ?? [])].at(-1) ??
        overview.current?.createdAt ??
        "",
    ),
  });

  // 可添加的工作目录：电脑已有会话的项目，不含普通对话，不含已添加目录
  const availableProjects = useMemo(() => {
    const existingKeys = new Set(overview.workspaces.map((dir) => projectKey(dir)));
    return phoneProjects(sessions.list, plainWorkspace).filter(
      (project) => !project.plain && !existingKeys.has(project.key),
    );
  }, [sessions.list, plainWorkspace, overview.workspaces]);

  const handleBack = () => {
    if (view === "main" || view === "figures") {
      void leave(onBack);
    } else {
      onBack();
    }
  };

  const scrollInputIntoView = (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    requestAnimationFrame(() => {
      el.scrollIntoView({ block: "nearest" });
    });
  };

  const displayAvatar = avatar?.figure === "image" && !image ? undefined : avatar;
  const glow = glowOf(avatar);
  const glowStyle =
    glow === undefined || view === "memory" || view === "memory-detail"
      ? undefined
      : ({ "--assistant-glow": glow } as CSSProperties);

  const backButton = (
    <button
      type="button"
      className="phone-icon-button pas-back"
      aria-label="返回"
      onClick={handleBack}
    >
      <IconBack />
    </button>
  );

  // ── 记忆列表 ──
  if (view === "memory") {
    return (
      <div ref={rootRef} className="phone-assistant-settings pas-memory-page">
        <header className="phone-header">
          <button
            type="button"
            className="phone-icon-button"
            aria-label="返回"
            onClick={handleBack}
          >
            <IconBack />
          </button>
          <h1>助理记忆</h1>
          <span className="phone-header-side" />
        </header>
        <div className="pas-scroll">
          <div className="pas-body">
            {errors.memory && (
              <div className="pas-error" role="alert">
                {errors.memory}
              </div>
            )}
            {memories && memories.length > 0 && (
              <section className="pas-group">
                <div className="pas-card">
                  {memories.map((entry) => (
                    <button
                      key={entry.name}
                      type="button"
                      className="pas-row pas-mem-row"
                      disabled={offline}
                      onClick={() => {
                        onNavigate({ view: "memory-detail", memoryName: entry.name });
                      }}
                    >
                      <span className="pas-mem-main">
                        <span className="pas-mem-name mono">{entry.name}</span>
                        <span className="pas-mem-desc">{entry.description}</span>
                      </span>
                      <span className="pas-val">
                        <span className="pas-mem-type">{MEMORY_TYPE_LABEL[entry.type]}</span>
                        <Icon name="right_small" size={20} />
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ── 记忆正文 ──
  if (view === "memory-detail" && memoryName) {
    const meta = memories?.find((item) => item.name === memoryName);
    const typeLabel = detail?.type ?? meta?.type;
    const updatedAt = detail?.updatedAt ?? meta?.updatedAt;
    return (
      <div ref={rootRef} className="phone-assistant-settings pas-memory-page">
        <header className="phone-header">
          <button
            type="button"
            className="phone-icon-button"
            aria-label="返回"
            onClick={handleBack}
          >
            <IconBack />
          </button>
          <h1 className="mono">{memoryName}</h1>
          <button
            type="button"
            className="phone-text-button danger"
            disabled={offline || saving.includes("memory")}
            onClick={() => {
              setDeleting(true);
            }}
          >
            删除
          </button>
        </header>
        <div className="pas-scroll">
          <div className="pas-body">
            {errors.memory && (
              <div className="pas-error" role="alert">
                {errors.memory}
              </div>
            )}
            {(typeLabel !== undefined || updatedAt !== undefined) && (
              <section className="pas-group">
                <h5>概况</h5>
                <div className="pas-card">
                  {typeLabel !== undefined && (
                    <div className="pas-row">
                      <span className="pas-label">类型</span>
                      <span className="pas-val">{MEMORY_TYPE_LABEL[typeLabel]}</span>
                    </div>
                  )}
                  {updatedAt !== undefined && (
                    <div className="pas-row">
                      <span className="pas-label">更新时间</span>
                      <span className="pas-val">{formatUpdatedAt(updatedAt)}</span>
                    </div>
                  )}
                </div>
              </section>
            )}
            {detail !== undefined && (
              <div className="pas-mem-content">
                <Markdown text={detail.content} openUrl={openUrl} />
              </div>
            )}
          </div>
        </div>
        {deleting && (
          <div
            className="phone-rename-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget && !saving.includes("memory")) setDeleting(false);
            }}
          >
            <div
              className="phone-rename-dialog pas-confirm-dialog"
              role="dialog"
              aria-label={`删除 ${memoryName}？`}
            >
              <h2>
                删除 <span className="mono">{memoryName}</span>？
              </h2>
              <div className="phone-rename-actions">
                <Button
                  autoFocus
                  disabled={saving.includes("memory")}
                  onClick={() => {
                    setDeleting(false);
                  }}
                >
                  取消
                </Button>
                <Button
                  variant="danger-solid"
                  disabled={offline || saving.includes("memory")}
                  onClick={() =>
                    void save("memory", async () => {
                      if (!api) return;
                      await api.deleteAssistantMemory({ id: assistantId, name: memoryName });
                      setDeleting(false);
                      await loadMemories();
                      await sessions.refreshAssistant();
                      onBack();
                    })
                  }
                >
                  删除
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // ── 编辑形象（层 3）──
  if (view === "figure" && figure !== undefined) {
    const currentLook = lookOf(avatar, figure);
    return (
      <div ref={rootRef} className="phone-assistant-settings pas-look-page" style={glowStyle}>
        {backButton}
        <div className="pas-id pas-id-editor">
          <span className="assistant-pic">
            <AssistantFigure avatar={displayAvatar} image={image} mood="idle" size={132} />
          </span>
        </div>
        <div className="pas-seg-wrap">
          <SegmentedControl
            role="tablist"
            aria-label={FIGURE_LABELS[figure]}
            options={LOOK_TABS}
            value={tab}
            onChange={setTab}
          />
        </div>
        <div className="pas-scroll pas-tiles-scroll">
          <div className="pas-tiles">
            {ASSISTANT_LOOK_OPTIONS[tab].map((option) => (
              <button
                key={option}
                type="button"
                className="pas-tile"
                aria-label={(LOOK_LABELS[tab] as Record<string, string>)[option]}
                aria-pressed={currentLook[tab] === option}
                disabled={offline}
                onClick={() => {
                  if (currentLook[tab] !== option) setLook({ [tab]: option });
                }}
              >
                <FigureSvg figure={figure} look={{ ...currentLook, [tab]: option }} size={74} />
              </button>
            ))}
          </div>
          {errors.avatar && (
            <div className="pas-error" role="alert">
              {errors.avatar}
            </div>
          )}
        </div>
        <div className="pas-colors" role="group" aria-label="颜色">
          {ASSISTANT_LOOK_OPTIONS.color.map((color) => (
            <button
              key={color}
              type="button"
              className="pas-color-btn"
              aria-label={LOOK_LABELS.color[color]}
              aria-pressed={currentLook.color === color}
              disabled={offline}
              onClick={() => {
                if (currentLook.color !== color) setLook({ color });
              }}
            >
              <span className="pas-color-dot" style={{ background: COLOR_VALUES[color] }} />
            </button>
          ))}
        </div>
      </div>
    );
  }

  // ── 选择形象（层 2）──
  if (view === "figures" || view === "figure") {
    const nameField = registerField("name", overview.name, (name) => patch("name", { name }, true));
    return (
      <div ref={rootRef} className="phone-assistant-settings pas-look-page" style={glowStyle}>
        {backButton}
        <div className="pas-scroll pas-scroll-masked">
          <div className="pas-id pas-id-gallery">
            <span className="assistant-pic">
              <AssistantFigure avatar={displayAvatar} image={image} mood="idle" size={120} />
            </span>
            <input
              className="pas-name-input"
              aria-label="名称"
              aria-invalid={errors.name !== undefined || undefined}
              disabled={offline}
              value={nameField.shown}
              onFocus={scrollInputIntoView}
              onChange={(e) => {
                nameField.onChangeValue(e.target.value);
              }}
              onBlur={nameField.onBlurCommit}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  e.currentTarget.blur();
                }
              }}
            />
            {errors.name && (
              <div className="pas-error" role="alert">
                {errors.name}
              </div>
            )}
          </div>
          <div className="pas-tiles">
            {ASSISTANT_FIGURES.map((id: Figure) => (
              <div key={id} className="pas-tile-wrap">
                <button
                  type="button"
                  className="pas-tile"
                  aria-label={FIGURE_LABELS[id]}
                  aria-pressed={figure === id}
                  disabled={offline}
                  onClick={() => {
                    if (figure !== id) saveAvatar({ figure: id });
                  }}
                >
                  <FigureSvg figure={id} look={lookOf(avatar, id)} size={74} />
                </button>
                {figure === id && (
                  <button
                    type="button"
                    className="pas-tile-edit"
                    aria-label={"编辑" + FIGURE_LABELS[id]}
                    disabled={offline}
                    onClick={() =>
                      void leave(() => {
                        onNavigate({ view: "figure" });
                      })
                    }
                  >
                    <span className="pas-edit-circle">
                      <Icon name="edit_2" size={16} />
                    </span>
                  </button>
                )}
              </div>
            ))}
            <button
              type="button"
              className="pas-tile"
              aria-label="上传图片"
              aria-pressed={figure === undefined}
              disabled={offline || saving.includes("avatar")}
              onClick={() => {
                if (figure !== undefined && avatar?.image !== undefined) {
                  saveAvatar({ figure: "image" });
                } else {
                  uploadRef.current?.click();
                }
              }}
            >
              {image === undefined ? (
                <Icon name="pic" size={24} />
              ) : (
                <img className="assistant-photo" src={image} alt="" width={74} height={74} />
              )}
            </button>
          </div>
          <input
            ref={uploadRef}
            type="file"
            hidden
            accept={ASSISTANT_IMAGE_TYPES.join(",")}
            onChange={(e) => {
              const selectedFile = e.target.files?.[0];
              e.target.value = "";
              if (selectedFile) void uploadImage(selectedFile);
            }}
          />
          {errors.avatar && (
            <div className="pas-error" role="alert">
              {errors.avatar}
            </div>
          )}
        </div>
      </div>
    );
  }

  // ── 设置主页（层 1）──
  const mOptions = modelSelectOptions(models, overview.model);
  const eOptions = effortSelectOptions(models, overview.model);
  const pOptions = permissionSelectOptions();
  const currentModelLabel =
    mOptions.find((o) => o.value === overview.model)?.label ?? overview.model;
  const currentEffortLabel =
    eOptions.find((o) => o.value === (overview.reasoningEffort ?? ""))?.label ??
    overview.reasoningEffort ??
    "默认";

  const briefingTask = assistantTask(overview.tasks, "briefing");
  const briefingPlan = briefingTask?.schedule ?? plans.briefing;
  const briefingOn = briefingTask?.enabled ?? false;
  const briefingField =
    briefingPlan.type === "daily"
      ? registerField("briefing", briefingPlan.time, (time) =>
          changeTask("briefing", { type: "daily", time }, briefingOn, true),
        )
      : undefined;

  const checkTask = assistantTask(overview.tasks, "check");
  const checkPlan = checkTask?.schedule ?? plans.check;
  const checkOn = checkTask?.enabled ?? false;

  const instructionsField = registerField("instructions", overview.instructions, (instructions) =>
    patch("instructions", { instructions }, true),
  );

  const dirLabels = workspaceLabels(overview.workspaces);

  const renderTaskRow = (kind: AssistantScheduleKind) => {
    const title = assistantKindLabel(kind);
    const on = kind === "briefing" ? briefingOn : checkOn;
    const plan = kind === "briefing" ? briefingPlan : checkPlan;
    return (
      <div key={kind} className="pas-row-wrap">
        <div className="pas-row">
          <span className="pas-label">{title}</span>
          <span className="pas-ctl">
            {kind === "briefing" && plan.type === "daily" && briefingField ? (
              <input
                type="time"
                className="pas-time"
                aria-label="时间"
                aria-invalid={errors.briefing !== undefined || undefined}
                disabled={offline}
                value={briefingField.shown}
                onFocus={scrollInputIntoView}
                onClick={(e) => {
                  if (offline) return;
                  try {
                    e.currentTarget.showPicker();
                  } catch {
                    // 非 Chromium / 非支持环境由浏览器原生点击打开时间选择
                  }
                }}
                onChange={(e) => {
                  briefingField.onChangeValue(e.target.value);
                }}
                onBlur={briefingField.onBlurCommit}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    e.currentTarget.blur();
                  }
                }}
              />
            ) : kind === "check" && plan.type === "interval" ? (
              <button
                type="button"
                ref={(el) => {
                  anchors.current.check = el;
                }}
                className="pas-inline-pick"
                aria-label="间隔"
                disabled={offline || saving.includes("check")}
                onClick={() => {
                  setPicker((cur) => (cur === "check" ? null : "check"));
                }}
              >
                {intervalLabel(plan.minutes)}
              </button>
            ) : (
              <span className="pas-val">{describeSchedulePlan(plan)}</span>
            )}
            <Switch
              aria-label={title}
              checked={on}
              disabled={offline || saving.includes(kind)}
              onChange={(value) => void changeTask(kind, plan, value)}
            />
          </span>
        </div>
        {errors[kind] && (
          <div className="pas-error" role="alert">
            {errors[kind]}
          </div>
        )}
      </div>
    );
  };

  return (
    <div ref={rootRef} className="phone-assistant-settings" style={glowStyle}>
      {backButton}
      <div className="pas-scroll pas-scroll-masked">
        <div className="pas-id">
          <span className="assistant-pic-wrap">
            <span className="assistant-pic">
              <AssistantFigure avatar={displayAvatar} image={image} mood={mood} size={96} />
            </span>
            <button
              type="button"
              className="pas-edit"
              aria-label="编辑形象"
              disabled={offline}
              onClick={() =>
                void leave(() => {
                  onNavigate({ view: "figures" });
                })
              }
            >
              <span className="pas-edit-circle">
                <Icon name="edit_2" size={16} />
              </span>
            </button>
          </span>
          <h1 className="pas-title">{overview.name}</h1>
        </div>
        <div className="pas-body">
          <section className="pas-group">
            <div className="pas-card">
              <div className="pas-row-wrap">
                <button
                  type="button"
                  ref={(el) => {
                    anchors.current.model = el;
                  }}
                  className="pas-row pas-open"
                  aria-label="模型"
                  disabled={offline || busy || saving.includes("model")}
                  onClick={() => {
                    setPicker((cur) => (cur === "model" ? null : "model"));
                  }}
                >
                  <span className="pas-label">模型</span>
                  <span className="pas-val">
                    <span className="pas-val-text">{currentModelLabel}</span>
                    <Icon name="right_small" size={20} />
                  </span>
                </button>
                {errors.model && (
                  <div className="pas-error" role="alert">
                    {errors.model}
                  </div>
                )}
              </div>
              <div className="pas-row-wrap">
                <button
                  type="button"
                  ref={(el) => {
                    anchors.current.reasoningEffort = el;
                  }}
                  className="pas-row pas-open"
                  aria-label="思考档位"
                  disabled={offline || busy || saving.includes("reasoningEffort")}
                  onClick={() => {
                    setPicker((cur) => (cur === "reasoningEffort" ? null : "reasoningEffort"));
                  }}
                >
                  <span className="pas-label">思考档位</span>
                  <span className="pas-val">
                    <span className="pas-val-text">{currentEffortLabel}</span>
                    <Icon name="right_small" size={20} />
                  </span>
                </button>
                {errors.reasoningEffort && (
                  <div className="pas-error" role="alert">
                    {errors.reasoningEffort}
                  </div>
                )}
              </div>
              <div className="pas-row-wrap">
                <button
                  type="button"
                  ref={(el) => {
                    anchors.current.permissionPreset = el;
                  }}
                  className="pas-row pas-open"
                  aria-label="权限"
                  disabled={offline || busy || saving.includes("permissionPreset")}
                  onClick={() => {
                    setPicker((cur) => (cur === "permissionPreset" ? null : "permissionPreset"));
                  }}
                >
                  <span className="pas-label">权限</span>
                  <span className="pas-val">
                    <span className="pas-val-text">{overview.permissionPreset}</span>
                    <Icon name="right_small" size={20} />
                  </span>
                </button>
                {errors.permissionPreset && (
                  <div className="pas-error" role="alert">
                    {errors.permissionPreset}
                  </div>
                )}
              </div>
            </div>
          </section>

          <section className="pas-group">
            <h5>始终允许</h5>
            <div className="pas-card">
              {(
                [
                  ["start", "新建会话"],
                  ["send", "发送消息"],
                ] as const
              ).map(([field, label]) => (
                <div key={field} className="pas-row-wrap">
                  <div className="pas-row">
                    <span className="pas-label">{label}</span>
                    <Switch
                      aria-label={label}
                      checked={overview.alwaysAllow?.[field] === true}
                      disabled={offline || saving.includes(field)}
                      onChange={(value) => void patch(field, { alwaysAllow: { [field]: value } })}
                    />
                  </div>
                  {errors[field] && (
                    <div className="pas-error" role="alert">
                      {errors[field]}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>

          <section className="pas-group">
            <div className="pas-card">
              {renderTaskRow("briefing")}
              {renderTaskRow("check")}
            </div>
          </section>

          {(overview.workspaces.length > 0 ||
            availableProjects.length > 0 ||
            errors.workspaces !== undefined) && (
            <section className="pas-group">
              <h5>工作目录</h5>
              <div className="pas-card">
                {overview.workspaces.map((dir, index) => (
                  <div key={dir} className="pas-row pas-dir-row">
                    <span className="pas-dir" title={dir}>
                      <Icon name="folder" size={18} />
                      <span className="pas-dir-name">{dirLabels[index]}</span>
                    </span>
                    <button
                      type="button"
                      className="pas-remove"
                      aria-label={"移除 " + dir}
                      disabled={offline || saving.includes("workspaces")}
                      onClick={() => void patch("workspaces", { removeWorkspaces: [dir] })}
                    >
                      <Icon name="close" size={18} />
                    </button>
                  </div>
                ))}
                {availableProjects.length > 0 && (
                  <button
                    type="button"
                    ref={(el) => {
                      anchors.current.workspace = el;
                    }}
                    className="pas-row pas-add"
                    disabled={offline || saving.includes("workspaces")}
                    onClick={() => {
                      setPicker((cur) => (cur === "workspace" ? null : "workspace"));
                    }}
                  >
                    <Icon name="add" size={18} />
                    <span className="pas-dir-name">添加目录</span>
                  </button>
                )}
                {errors.workspaces && (
                  <div className="pas-error" role="alert">
                    {errors.workspaces}
                  </div>
                )}
              </div>
            </section>
          )}

          <section className="pas-group">
            <h5>附加指令</h5>
            <div className="pas-card">
              <textarea
                aria-label="附加指令"
                aria-invalid={errors.instructions !== undefined || undefined}
                className="pas-instructions"
                rows={3}
                disabled={offline}
                value={instructionsField.shown}
                onFocus={scrollInputIntoView}
                onChange={(e) => {
                  instructionsField.onChangeValue(e.target.value);
                }}
                onBlur={instructionsField.onBlurCommit}
              />
              {errors.instructions && (
                <div className="pas-error" role="alert">
                  {errors.instructions}
                </div>
              )}
            </div>
          </section>

          <section className="pas-group">
            <div className="pas-card">
              <div className="pas-row-wrap">
                <button
                  type="button"
                  className="pas-row pas-open"
                  disabled={offline}
                  onClick={() =>
                    void leave(() => {
                      onNavigate({ view: "memory" });
                    })
                  }
                >
                  <span className="pas-label">助理记忆</span>
                  <span className="pas-val">
                    <span className="pas-val-text">{overview.memoryCount} 条</span>
                    <Icon name="right_small" size={20} />
                  </span>
                </button>
                {errors.memory && (
                  <div className="pas-error" role="alert">
                    {errors.memory}
                  </div>
                )}
              </div>
            </div>
          </section>
        </div>
      </div>

      {picker === "model" && (
        <Popover
          anchor={anchors.current.model ?? null}
          label="模型"
          onClose={() => {
            setPicker(null);
          }}
        >
          {mOptions.map((opt) => (
            <PopoverOption
              key={opt.value}
              label={opt.label}
              checked={opt.value === overview.model}
              disabled={opt.disabled}
              onSelect={() => {
                setPicker(null);
                if (opt.value !== overview.model) {
                  void patch(
                    "model",
                    modelChangePatch(models, overview.reasoningEffort, opt.value),
                  );
                }
              }}
            />
          ))}
        </Popover>
      )}
      {picker === "reasoningEffort" && (
        <Popover
          anchor={anchors.current.reasoningEffort ?? null}
          label="思考档位"
          onClose={() => {
            setPicker(null);
          }}
        >
          {eOptions.map((opt) => (
            <PopoverOption
              key={opt.value || "default"}
              label={opt.label}
              checked={opt.value === (overview.reasoningEffort ?? "")}
              onSelect={() => {
                setPicker(null);
                if (opt.value !== (overview.reasoningEffort ?? "")) {
                  void patch("reasoningEffort", {
                    reasoningEffort: opt.value ? (opt.value as ReasoningEffort) : null,
                  });
                }
              }}
            />
          ))}
        </Popover>
      )}
      {picker === "permissionPreset" && (
        <Popover
          anchor={anchors.current.permissionPreset ?? null}
          label="权限"
          onClose={() => {
            setPicker(null);
          }}
        >
          {pOptions.map((opt) => (
            <PopoverOption
              key={opt.value}
              label={opt.label}
              risk={opt.value === "bypass"}
              checked={opt.value === overview.permissionPreset}
              onSelect={() => {
                setPicker(null);
                if (opt.value !== overview.permissionPreset) {
                  void patch("permissionPreset", { permissionPreset: opt.value });
                }
              }}
            />
          ))}
        </Popover>
      )}
      {picker === "check" && checkPlan.type === "interval" && (
        <Popover
          anchor={anchors.current.check ?? null}
          label="间隔"
          onClose={() => {
            setPicker(null);
          }}
        >
          {checkIntervalOptions(checkPlan.minutes).map((opt) => (
            <PopoverOption
              key={opt.value}
              label={opt.label}
              checked={Number(opt.value) === checkPlan.minutes}
              onSelect={() => {
                setPicker(null);
                if (Number(opt.value) !== checkPlan.minutes) {
                  void changeTask(
                    "check",
                    { type: "interval", minutes: Number(opt.value) },
                    checkOn,
                  );
                }
              }}
            />
          ))}
        </Popover>
      )}
      {picker === "workspace" && (
        <Popover
          anchor={anchors.current.workspace ?? null}
          label="添加目录"
          onClose={() => {
            setPicker(null);
          }}
        >
          {availableProjects.map((project) => (
            <PopoverOption
              key={project.key}
              icon={<IconFolder />}
              label={project.name}
              onSelect={() => {
                setPicker(null);
                void patch("workspaces", { addWorkspaces: [project.path] });
              }}
            />
          ))}
        </Popover>
      )}
    </div>
  );
}
