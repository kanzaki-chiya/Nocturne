import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import {
  WORK_MODE_COMMANDS,
  type WorkModeName,
  type ExternalAgentOverview,
  type ExternalAvailableCommand,
  type PendingInputsSnapshot,
  type SkillOverview,
} from "@nocturne/core/protocol";

import {
  completeExternalSlash,
  completeSlash,
  externalSessionSkills,
  parseExternalSlash,
  parseSlash,
  type ParsedSlash,
} from "../commands";
import type { ChoiceControl, ComposerControls, ComposerSubmit, FileRefSource } from "../Composer";
import { PendingInputs } from "../PendingInputs";
import {
  completeFileRefs,
  fileRefDeleteRange,
  fileRefToken,
  type FileIndexEntry,
} from "../file-refs";
import {
  IconAt,
  IconCamera,
  IconImage,
  IconPaperclip,
  IconSend,
  IconShield,
  IconStop,
} from "./icons";
import {
  checkSubmitSize,
  formatBytes,
  preparePhoneImage,
  submitOversizeMessage,
  type PhoneImage,
} from "./phone-images";
import { BrandIcon } from "../BrandIcon";
import { Popover, PopoverOption } from "./Popover";
import { ImageViewerBoundary, useImageViewer, type ViewerImageItem } from "../ImageViewer";
import { Icon } from "../ui";
import { InputLabel, InputLabelIcon, useDraftSkillAnchor, useSkillBackspace } from "../InputLabel";
import {
  draftLabel,
  insertSkillCommand,
  invocableSkills,
  PLUGIN_ICON,
  SKILL_ICON,
  skillLabel,
  WORK_MODE_ITEMS,
} from "../input-labels";

/** 桌面提示里指向左栏、设置页的命令，在手机上换成手机的去处 */
const PHONE_HINTS: Record<string, string> = {
  "/new": "回到项目页，直接在底部输入框输入即新建会话",
  "/clear": "回到项目页，直接在底部输入框输入即新建会话",
  "/resume": "在项目页选择要继续的会话",
  "/help": "输入 / 查看可用命令；模型、思考档位和权限预设在输入框下方切换",
  "/model": "在输入框下方切换模型",
  "/effort": "在输入框下方切换思考档位",
  "/preset": "在输入框下方切换权限预设",
  "/shell": "Shell 只能在电脑上切换",
  "/context": "在侧边栏打开上下文",
  "/provider": "服务商只能在电脑上管理",
  "/agents": "子代理只能在电脑上管理",
  "/skills": "技能只能在电脑上管理",
  "/settings": "设置只能在电脑上修改；主题在手机的「设置」里切换",
  "/theme": "在手机的「设置」里切换主题",
  "/exit": "返回或关闭网页即可",
  "/quit": "返回或关闭网页即可",
};

export function phoneSlashHint(parsed: ParsedSlash | null): string | undefined {
  if (parsed?.kind === "redirect") return PHONE_HINTS[parsed.name.toLowerCase()] ?? parsed.hint;
  if (parsed?.kind === "unknown") return parsed.hint;
  return undefined;
}

export interface PhoneComposerProps {
  assistantDraft?: { current: ComposerSubmit } | undefined;
  variant: "draft" | "session";
  controls: ComposerControls | undefined;
  running: boolean;
  /** 不能发送的原因（未连接等） */
  disabled?: string | undefined;
  placeholder?: string;
  skills?: readonly SkillOverview[];
  externalAgents?: readonly ExternalAgentOverview[];
  externalCommands?: readonly ExternalAvailableCommand[] | undefined;
  /** 外部 agent 会话里可用的执行方式（ADR-0138 2026-12-22 修订 §3）；普通会话忽略 */
  externalWorkModes?: readonly WorkModeName[] | undefined;
  externalEnsembleActive?: boolean;
  /**
   * 发送（ADR-0070 修订 2026-11-01）：Turn 运行中第二参数传 queue（排队），
   * 空闲时不传；待发列表的「立即发送」通过 onUpdatePending 转为 steer（插话）。
   */
  onSubmit: (input: ComposerSubmit, mode?: "steer" | "queue") => Promise<boolean>;
  onInterrupt: () => void;
  /** 待发输入快照（ADR-0070）；缺省不显示待发列表 */
  pendingInputs?: PendingInputsSnapshot | undefined;
  onUpdatePending?:
    ((id: string, patch: { mode?: "steer" | "queue"; text?: string }) => Promise<void>) | undefined;
  onCancelPending?: ((id: string) => Promise<void>) | undefined;
  onResumePending?: (() => Promise<void>) | undefined;
  /** /compact、/mcp：返回字符串时在浮层里显示（/mcp 状态） */
  onSlash: (line: string) => Promise<string | boolean>;
  grantsFooter?: ReactNode;
  /** null：本目录没有项目文件索引（普通对话、草稿），@ 引用不可用 */
  fileRefs?: FileRefSource | null;
  /** 从会话菜单「输入历史」选中的一条：seq 变化时填回输入框 */
  fill?:
    | { append?: boolean; attachments?: ComposerSubmit["attachments"]; text: string; seq: number }
    | undefined;
  inputHistory?: (() => string[]) | undefined;
  /** 首张图片加入时读一次，模型不支持图片时给出提示（与桌面相同） */
  getVisionHint?: (() => Promise<string | undefined>) | undefined;
  /** 测试注入：图片处理 */
  prepareImage?: (file: File) => Promise<PhoneImage>;
  /** 挂载时放回的草稿（新会话被拒） */
  initialDraft?: string | undefined;
  initialAttachments?: ComposerSubmit["attachments"] | undefined;
  initialError?: string | undefined;
  onInitialUsed?: (() => void) | undefined;
  /** 关闭附件按钮与粘贴 / 拖入文件（如组曲线程页只支持纯文本）；默认开启 */
  allowAttachments?: boolean | undefined;
  /** 关闭执行方式切换（斜杠补全与解析）；默认开启 */
  allowWorkMode?: boolean | undefined;
}

type PopoverKind =
  "plus" | "skills" | "plugins" | "attach" | "preset" | "model" | "effort" | "output";

function phoneAttachment(attachment: ComposerSubmit["attachments"][number]): PhoneAttachment {
  return {
    name: attachment.label,
    data: attachment.data,
    mimeType: attachment.mimeType,
    source: attachment.source ?? "upload",
    url: URL.createObjectURL(
      new Blob([attachment.data as BlobPart], { type: attachment.mimeType }),
    ),
  };
}

interface PhoneAttachment {
  name: string;
  data: Uint8Array;
  mimeType: string;
  source: "paste" | "upload";
  url: string;
}

const WORK_MODE_NAMES = new Set<string>(WORK_MODE_COMMANDS.map((command) => command.name));

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function PhoneComposer({
  variant,
  controls,
  running,
  disabled,
  placeholder,
  skills: allSkills = [],
  externalAgents = [],
  externalCommands,
  externalWorkModes,
  externalEnsembleActive = false,
  onSubmit,
  onInterrupt,
  pendingInputs,
  onUpdatePending,
  onCancelPending,
  onResumePending,
  onSlash,
  grantsFooter,
  fileRefs = null,
  fill,
  inputHistory,
  getVisionHint,
  prepareImage: _prepareImage = preparePhoneImage,
  assistantDraft,
  initialDraft = assistantDraft?.current.text,
  initialAttachments = assistantDraft?.current.attachments,
  initialError,
  onInitialUsed,
  allowAttachments = true,
  allowWorkMode = true,
}: PhoneComposerProps) {
  const [draft, setDraft] = useState(initialDraft ?? "");
  const [showTypedWorkMode, setShowTypedWorkMode] = useState(false);
  const draftRef = useRef(initialDraft ?? "");
  const [workMode, setWorkMode] = useState<WorkModeName | undefined>(undefined);
  const workModeRef = useRef<WorkModeName | undefined>(workMode);
  const [skillQuery, setSkillQuery] = useState("");
  const [composing, setComposing] = useState(false);
  const composingRef = useRef(false);
  const [open, setOpen] = useState<PopoverKind | null>(null);
  const [output, setOutput] = useState<{ title: string; text: string }>();
  const [error, setError] = useState<string | undefined>(initialError);
  const [hint, setHint] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const external = externalCommands !== undefined;
  // ADR-0138 2026-12-22 修订 §2：同名只列 agent 的命令
  const skills = useMemo(
    () =>
      externalCommands === undefined
        ? allSkills
        : externalSessionSkills(allSkills, externalCommands),
    [allSkills, externalCommands],
  );
  const externalModes = useMemo(() => externalWorkModes ?? [], [externalWorkModes]);
  const allowedModes = external ? externalModes : undefined;
  const presentation = draftLabel(draft, skills, allowWorkMode && showTypedWorkMode, allowedModes);
  const lastPresentation = useRef(presentation);
  if (!composing) lastPresentation.current = presentation;
  const {
    prefix,
    skill: draftSkill,
    workMode: typedMode,
  } = composing ? lastPresentation.current : presentation;
  const offset = prefix.length;
  const visibleDraft = draft.slice(offset);
  const skillAnchor = useDraftSkillAnchor(field, draftSkill);
  const pendingCaret = useRef<number | undefined>(undefined);
  const historyIndex = useRef<number | undefined>(undefined);
  const historyDraft = useRef("");
  const triggers = useRef<Partial<Record<PopoverKind, HTMLButtonElement | null>>>({});
  const mounted = useRef(true);
  const [attachments, setAttachments] = useState<PhoneAttachment[]>(() =>
    (initialAttachments ?? []).map(phoneAttachment),
  );
  const attachmentsRef = useRef<PhoneAttachment[]>([]);
  attachmentsRef.current = attachments;
  useLayoutEffect(() => {
    if (assistantDraft)
      assistantDraft.current = {
        text: draft,
        ...(workMode ? { workMode } : {}),
        attachments: attachments.map(({ data, mimeType, name, source }) => ({
          data,
          mimeType,
          label: name,
          source,
        })),
      };
  }, [assistantDraft, draft, workMode, attachments]);
  const [processing, setProcessing] = useState(0);
  const [vision, setVision] = useState<string>();
  const camera = useRef<HTMLInputElement>(null);
  const gallery = useRef<HTMLInputElement>(null);
  const [caret, setCaret] = useState(0);
  const [refsDismissed, setRefsDismissed] = useState(false);
  const [index, setIndex] = useState<{
    key: string | number;
    entries: FileIndexEntry[];
    failed?: boolean;
  }>();
  const indexLoading = useRef<string | number | null>(null);
  useEffect(
    () => () => {
      mounted.current = false;
      for (const attachment of attachmentsRef.current) URL.revokeObjectURL(attachment.url);
    },
    [],
  );
  useEffect(() => {
    onInitialUsed?.();
  }, [onInitialUsed]);

  // 首张图片加入时问一次视觉能力（模型不支持图片时提示）
  useEffect(() => {
    if (attachments.length === 0) {
      setVision(undefined);
      return;
    }
    if (vision !== undefined || getVisionHint === undefined) return;
    let cancelled = false;
    void getVisionHint().then(
      (text) => {
        if (!cancelled) setVision(text);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [attachments.length, getVisionHint, vision]);

  // @ 引用：首次用到时拉取文件索引，fileRefs.key 变化时重新拉
  const indexKey = index?.key;
  const ensureIndex = useCallback(() => {
    if (fileRefs === null) return;
    const key = fileRefs.key;
    if (indexKey === key || indexLoading.current === key) return;
    indexLoading.current = key;
    void fileRefs
      .load()
      .then(
        (entries) => {
          if (mounted.current) setIndex({ key, entries });
        },
        () => {
          if (mounted.current) setIndex({ key, entries: [], failed: true });
        },
      )
      .finally(() => {
        if (indexLoading.current === key) indexLoading.current = null;
      });
  }, [fileRefs, indexKey]);
  const refToken =
    fileRefs !== null && !refsDismissed && !composing ? fileRefToken(draft, caret) : undefined;
  const refActive = refToken !== undefined;
  useEffect(() => {
    if (refActive) ensureIndex();
  }, [refActive, ensureIndex]);
  const refCompletion = refActive
    ? completeFileRefs(draft, caret, index?.entries ?? [])
    : undefined;
  const indexReady = fileRefs !== null && index?.key === fileRefs.key;

  const MAX_COMPOSER_HEIGHT = 160;

  const syncMirror = () => {
    if (mirror.current && field.current) mirror.current.scrollTop = field.current.scrollTop;
  };
  useEffect(() => {
    const node = field.current;
    if (node === null) return;
    node.style.overflowY = "hidden";
    node.style.height = "auto";
    const baseHeight = node.clientHeight;
    const contentHeight = node.scrollHeight;
    // scrollHeight 是四舍五入的整数，多行小数行高（如 23.2px × 2 + 20px = 66.4px）可能少算最多 0.5px；
    // 超过单行基线时向上留 1px，避免未达上限时出现假滚动条或亚像素溢出。
    const targetHeight = contentHeight > baseHeight ? contentHeight + 1 : contentHeight;
    const overflowing = targetHeight > MAX_COMPOSER_HEIGHT;
    node.style.height = `${Math.min(targetHeight, MAX_COMPOSER_HEIGHT)}px`;
    node.style.overflowY = overflowing ? "auto" : "hidden";
    syncMirror();
  }, [visibleDraft, draftSkill?.label]);

  const slashGroups = useMemo(() => {
    if (dismissed || composing) return [];
    if (assistantDraft) return completeExternalSlash(draft, [], skills);
    if (externalCommands !== undefined)
      return completeExternalSlash(draft, externalCommands, skills);
    const groups = completeSlash(draft, skills, externalAgents);
    if (allowWorkMode) return groups;
    return groups.flatMap((group) => {
      if (group.id !== "commands") return [group];
      const items = group.items.filter((item) => !WORK_MODE_NAMES.has(item.label));
      return items.length > 0 ? [{ ...group, items }] : [];
    });
  }, [
    draft,
    assistantDraft,
    dismissed,
    composing,
    skills,
    externalAgents,
    allowWorkMode,
    externalCommands,
  ]);
  const parsed = useMemo(() => {
    if (assistantDraft) return parseExternalSlash(draft, skills, []);
    const result = external
      ? parseExternalSlash(
          draft,
          skills,
          allowWorkMode ? externalModes : [],
          externalEnsembleActive,
        )
      : parseSlash(draft, variant, skills, externalAgents);
    if (!allowWorkMode && result?.kind === "work") return null;
    if (!allowWorkMode && result?.kind === "command" && WORK_MODE_NAMES.has(result.name)) {
      return null;
    }
    return result;
  }, [
    draft,
    assistantDraft,
    variant,
    skills,
    externalAgents,
    allowWorkMode,
    external,
    externalModes,
    externalEnsembleActive,
  ]);
  const slashHint = (value: ParsedSlash) =>
    assistantDraft && value.kind === "redirect" ? undefined : phoneSlashHint(value);
  const redirect = parsed?.kind === "redirect" ? slashHint(parsed) : undefined;

  const revision = useRef(0);
  const updateMode = (mode: WorkModeName | undefined) => {
    revision.current += 1;
    workModeRef.current = mode;
    setWorkMode(mode);
    setHint(undefined);
    setError(undefined);
  };
  const update = (text: string, nextCaret = text.length) => {
    revision.current += 1;
    draftRef.current = text;
    setDraft(text);
    setCaret(nextCaret);
    setDismissed(false);
    setRefsDismissed(false);
    setHint(undefined);
    setError(undefined);
  };
  const placeCaret = (position: number) => {
    pendingCaret.current = position;
    field.current?.focus();
  };
  useLayoutEffect(() => {
    const position = pendingCaret.current;
    if (position === undefined) return;
    pendingCaret.current = undefined;
    field.current?.setSelectionRange(position - offset, position - offset);
  }, [draft, offset]);
  const removeSkill = () => {
    placeCaret(0);
    update(draft.slice(offset), 0);
  };
  useSkillBackspace(field, draftSkill !== undefined, (event) => {
    if (composingRef.current) return;
    event.preventDefault();
    removeSkill();
  });
  // 只在会话菜单选中新的一条输入历史时填回（update/placeCaret 每次渲染重建，不作依赖）
  const fillSeq = fill?.seq;
  useEffect(() => {
    if (fill === undefined) return;
    setShowTypedWorkMode(false);
    const text = fill.append ? [draftRef.current, fill.text].filter(Boolean).join("\n") : fill.text;
    const restored = fill.attachments?.map(phoneAttachment) ?? [];
    if (restored.length > 0) setAttachments((current) => [...current, ...restored]);
    update(text);
    placeCaret(text.length);
  }, [fillSeq]);
  const insertRef = () => {
    setOpen(null);
    const node = field.current;
    const at = node ? node.selectionStart + offset : draft.length;
    const before = draft.slice(0, at);
    const after = draft.slice(node ? node.selectionEnd + offset : at);
    const prefix = before === "" || /\s$/.test(before) ? "" : " ";
    const position = before.length + prefix.length + 1;
    update(`${before}${prefix}@${after}`, position);
    placeCaret(position);
    ensureIndex();
  };
  const chooseRef = (insert: string, directory: boolean) => {
    if (refCompletion === undefined) return;
    const next = draft.slice(0, refCompletion.start) + insert + draft.slice(refCompletion.end);
    const position = refCompletion.start + insert.length;
    update(next, position);
    if (!directory) setRefsDismissed(true);
    placeCaret(position);
  };

  const literalPaste = useRef(false);
  const pasteNumber = useRef(1);
  const addFiles = async (files: File[], source: "paste" | "upload" = "upload") => {
    setOpen(null);
    if (files.length === 0) return;
    setProcessing((n) => n + files.length);
    setError(undefined);
    for (const file of files) {
      try {
        const image = {
          name: file.name,
          data: new Uint8Array(await file.arrayBuffer()),
          mimeType: file.type || "application/octet-stream",
        };
        if (!mounted.current) return;
        const url = URL.createObjectURL(new Blob([image.data], { type: image.mimeType }));
        setAttachments((current) => [...current, { ...image, source, url }]);
      } catch (reason) {
        if (mounted.current) setError(errorText(reason));
      } finally {
        if (mounted.current) setProcessing((n) => n - 1);
      }
    }
  };
  const removeAttachment = (at: number) => {
    setAttachments((current) => {
      const removed = current[at];
      if (removed !== undefined) URL.revokeObjectURL(removed.url);
      return current.filter((_, i) => i !== at);
    });
    setError(undefined);
  };
  const { tooLarge, messageBytes } = checkSubmitSize(
    draft,
    attachments.map((attachment) => ({ data: attachment.data, label: attachment.name })),
  );

  const toggle = (kind: PopoverKind) => {
    setOpen((current) => (current === kind ? null : kind));
    setError(undefined);
  };
  const close = () => {
    setOpen(null);
  };

  const submit = async () => {
    const text = draftRef.current;
    if (disabled !== undefined || submitting || processing > 0 || composingRef.current) return;
    const selectedMode =
      external && workModeRef.current && !externalModes.includes(workModeRef.current)
        ? undefined
        : workModeRef.current;
    if (selectedMode && text.trim() === "") return;
    if (text.trim() === "" && attachmentsRef.current.length === 0) return;
    if (tooLarge) return;
    const rawSlash = assistantDraft
      ? parseExternalSlash(text, skills, [])
      : external
        ? parseExternalSlash(text, skills, externalModes, externalEnsembleActive)
        : parseSlash(text, variant, skills, externalAgents);
    const slash =
      !allowWorkMode &&
      (rawSlash?.kind === "work" ||
        (rawSlash?.kind === "command" && WORK_MODE_NAMES.has(rawSlash.name)))
        ? null
        : rawSlash;
    if (slash?.kind === "redirect" || slash?.kind === "unknown") {
      setHint(slashHint(slash));
      return;
    }
    setSubmitting(true);
    setError(undefined);
    try {
      if (slash?.kind === "command") {
        const result = await onSlash(text);
        if (result === false) return;
        if (typeof result === "string") {
          setOutput({ title: slash.name === "/mcp" ? "MCP 状态" : slash.name, text: result });
          setOpen("output");
        }
        if (mounted.current) update("");
        return;
      }
      const modeFromMenu = slash === null ? selectedMode : undefined;
      const effectiveMode = slash?.kind === "work" ? slash.workMode : modeFromMenu;
      const task = slash?.kind === "work" ? slash.text : text;
      const snapshot = attachmentsRef.current.slice();
      const payload = {
        text: task,
        ...(task !== text ? { draftText: text } : {}),
        ...(effectiveMode ? { workMode: effectiveMode } : {}),
        ...(slash?.kind === "skill" ? { skill: slash.invocation } : {}),
        ...(slash?.kind === "agent" ? { delegate: slash.delegate } : {}),
        attachments: snapshot.map((attachment) => ({
          data: attachment.data,
          mimeType: attachment.mimeType,
          label: attachment.name,
          source: attachment.source,
        })),
      };
      update("");
      if (modeFromMenu) updateMode(undefined);
      attachmentsRef.current = [];
      setAttachments([]);
      const mark = revision.current;
      setSubmitting(false);
      const dropSnapshot = () => {
        for (const attachment of snapshot) URL.revokeObjectURL(attachment.url);
      };
      const restore = () => {
        if (!mounted.current || revision.current !== mark || attachmentsRef.current.length > 0) {
          dropSnapshot();
          return;
        }
        attachmentsRef.current = snapshot;
        setAttachments(snapshot);
        update(text);
        if (modeFromMenu) updateMode(modeFromMenu);
      };
      try {
        const accepted = running ? await onSubmit(payload, "queue") : await onSubmit(payload);
        if (!accepted) {
          restore();
          return;
        }
        dropSnapshot();
      } catch (reason) {
        restore();
        if (mounted.current) setError(errorText(reason));
      }
      return;
    } catch (reason) {
      if (mounted.current) setError(errorText(reason));
    } finally {
      if (mounted.current) setSubmitting(false);
    }
  };

  const select = (control: ChoiceControl, value: string) => {
    close();
    setError(undefined);
    void Promise.resolve(control.onSelect(value)).catch((reason: unknown) => {
      if (mounted.current) setError(errorText(reason));
    });
  };

  const tool = (
    kind: PopoverKind,
    label: string,
    content: ReactNode,
    options: { disabled?: string | undefined; className?: string } = {},
  ) => (
    <button
      type="button"
      ref={(node) => {
        triggers.current[kind] = node;
      }}
      className={`phone-tool${open === kind ? " on" : ""}${options.className ? ` ${options.className}` : ""}`}
      aria-label={label}
      aria-haspopup="dialog"
      aria-expanded={open === kind}
      disabled={options.disabled !== undefined}
      title={options.disabled ?? label}
      onClick={() => {
        toggle(kind);
      }}
    >
      {content}
    </button>
  );

  const choicePopover = (kind: "preset" | "model" | "effort", control: ChoiceControl) => (
    <Popover
      anchor={triggers.current[kind] ?? null}
      label={
        control.heading ?? (kind === "model" ? "模型" : kind === "effort" ? "思考档位" : "权限")
      }
      onClose={close}
    >
      <div className="phone-popover-h">
        {control.heading ?? (kind === "model" ? "模型" : kind === "effort" ? "思考档位" : "权限")}
      </div>
      {control.groups.map((group, index) => (
        <Fragment key={group.label ?? index}>
          {group.label !== undefined && <div className="phone-popover-group">{group.label}</div>}
          {group.options.map((option) => (
            <PopoverOption
              key={option.value}
              {...(kind === "preset"
                ? { icon: <IconShield risk={option.risk === true} /> }
                : kind === "model" && option.icon !== undefined
                  ? { icon: <BrandIcon iconKey={option.icon} size="sm" /> }
                  : {})}
              label={
                kind === "model" ? (
                  option.label
                ) : (
                  <>
                    {option.tag ?? option.label}
                    {option.tag !== undefined && (
                      <span className="phone-option-code">{option.label}</span>
                    )}
                  </>
                )
              }
              detail={kind === "model" ? undefined : option.detail}
              checked={option.value === control.value}
              disabled={option.disabled}
              risk={option.risk === true}
              onSelect={() => {
                select(control, option.value);
              }}
            />
          ))}
        </Fragment>
      ))}
      {control.note !== undefined && <p className="phone-popover-note">{control.note}</p>}
      {kind === "preset" && grantsFooter}
    </Popover>
  );

  const busyDisabled = (control: ChoiceControl | undefined) =>
    control === undefined ? "正在读取…" : control.disabled;
  const canSend =
    disabled === undefined &&
    !(assistantDraft && parsed?.kind === "redirect") &&
    (draft.trim() !== "" || (!workMode && attachments.length > 0)) &&
    !composing &&
    !submitting &&
    processing === 0 &&
    !tooLarge;

  const selectedWorkMode = WORK_MODE_ITEMS.find((item) => item.name === (typedMode ?? workMode));
  const menuSkills = invocableSkills(skills).filter((skill) =>
    open === "plugins"
      ? skill.source === "plugin"
      : skill.source !== "plugin" &&
        (skill.name.toLowerCase().includes(skillQuery.trim().toLowerCase()) ||
          skill.description.toLowerCase().includes(skillQuery.trim().toLowerCase())),
  );

  const inlineTools = assistantDraft && !selectedWorkMode;
  const toolbar = (
    <div className="phone-tools" role="toolbar" aria-label="会话控件">
      {!assistantDraft &&
        (allowWorkMode || skills.length > 0) &&
        tool("plus", "添加", <Icon name="add" />)}
      {allowAttachments && tool("attach", "添加文件", <IconPaperclip />)}
      {!assistantDraft &&
        !controls?.preset.hidden &&
        tool("preset", "切换权限预设", <IconShield risk={controls?.preset.value === "bypass"} />, {
          disabled: busyDisabled(controls?.preset),
        })}
      {selectedWorkMode && (
        <button
          type="button"
          className="work-mode-tag"
          aria-label={`取消${selectedWorkMode.label}`}
          onClick={() => {
            if (typedMode) update(visibleDraft);
            updateMode(undefined);
            field.current?.focus();
          }}
        >
          <InputLabel data={selectedWorkMode} dismissible />
        </button>
      )}
      {!assistantDraft && (
        <>
          <span className="phone-tools-sep" aria-hidden="true" />
          {tool(
            "model",
            "切换模型",
            <span className="phone-tool-model">{controls?.model.label ?? "模型 —"}</span>,
            {
              disabled: busyDisabled(controls?.model),
              className: "grow",
            },
          )}
          {!controls?.effort.hidden && (
            <>
              <span className="phone-tools-sep" aria-hidden="true" />
              {tool(
                "effort",
                "切换思考档位",
                <span className="phone-tool-text">
                  {controls?.effort.groups
                    .flatMap((group) => group.options)
                    .find((option) => option.value === controls.effort.value)?.tag ??
                    controls?.effort.label ??
                    "—"}
                </span>,
                { disabled: busyDisabled(controls?.effort) },
              )}
            </>
          )}
        </>
      )}
    </div>
  );
  return (
    <div className="phone-composer">
      {!assistantDraft && pendingInputs !== undefined && pendingInputs.items.length > 0 && (
        <PendingInputs
          snapshot={pendingInputs}
          running={running}
          disabled={disabled !== undefined}
          onUpdate={onUpdatePending ?? (() => Promise.resolve())}
          onCancel={onCancelPending ?? (() => Promise.resolve())}
          onResume={onResumePending ?? (() => Promise.resolve())}
        />
      )}
      {(hint ?? redirect) !== undefined && (
        <div className="phone-composer-hint" role="status">
          {hint ?? redirect}
        </div>
      )}
      {tooLarge && (
        <div className="phone-composer-error" role="alert">
          {submitOversizeMessage(messageBytes)}
        </div>
      )}
      {!tooLarge && vision !== undefined && (
        <div className="phone-composer-hint" role="status">
          {vision}
        </div>
      )}
      {refActive && (
        <div className="phone-slash" role="listbox" aria-label="文件引用补全">
          <div className="phone-popover-group">引用文件</div>
          {!indexReady ? (
            <p className="phone-popover-note">正在读取文件索引…</p>
          ) : index.failed ? (
            <p className="phone-popover-note">读取文件索引失败</p>
          ) : refCompletion === undefined || refCompletion.candidates.length === 0 ? (
            <p className="phone-popover-note">没有匹配的文件</p>
          ) : (
            refCompletion.candidates.slice(0, 50).map((candidate) => (
              <button
                type="button"
                role="option"
                aria-selected={false}
                key={candidate.path}
                className="phone-slash-row ref"
                onClick={() => {
                  chooseRef(candidate.insert, candidate.directory);
                }}
              >
                <b>{candidate.label}</b>
              </button>
            ))
          )}
        </div>
      )}
      {!refActive && slashGroups.length > 0 && (
        <div className="phone-slash" role="listbox" aria-label="斜杠命令补全">
          {slashGroups.map((group) => (
            <Fragment key={group.id}>
              {group.label !== "" && <div className="phone-popover-group">{group.label}</div>}
              {group.items.map((item) => (
                <button
                  type="button"
                  role="option"
                  aria-selected={false}
                  key={`${group.id}:${item.insert}`}
                  className="phone-slash-row"
                  onClick={() => {
                    placeCaret(item.insert.length);
                    update(item.insert);
                    setDismissed(true);
                    field.current?.focus();
                  }}
                >
                  <b>
                    <span className="slash-item-icon">
                      {item.decoration && <InputLabelIcon {...item.decoration} />}
                    </span>
                    {item.label}
                    {item.argumentHint && <em>{item.argumentHint}</em>}
                    {group.id !== "plugins" && item.source && <small>{item.source}</small>}
                  </b>
                  <span>{item.summary}</span>
                </button>
              ))}
            </Fragment>
          ))}
        </div>
      )}
      <div
        className="phone-card"
        ref={card}
        onDragOver={
          allowAttachments
            ? (event) => {
                event.preventDefault();
              }
            : undefined
        }
        onDrop={
          allowAttachments
            ? (event) => {
                event.preventDefault();
                void addFiles(Array.from(event.dataTransfer.files));
              }
            : undefined
        }
      >
        {(attachments.length > 0 || processing > 0) && (
          <ImageViewerBoundary>
            <PhoneAttachments
              attachments={attachments}
              processing={processing}
              onRemove={removeAttachment}
            />
          </ImageViewerBoundary>
        )}
        {inlineTools && toolbar}
        <div className={`phone-input${draftSkill ? " has-skill" : ""}`}>
          {draftSkill && (
            <div className="phone-input-mirror draft-skill" aria-hidden="true" ref={mirror}>
              <InputLabel data={draftSkill} anchor={skillAnchor} />
              {visibleDraft}
              {"​"}
            </div>
          )}
          <textarea
            ref={field}
            aria-label="消息"
            rows={1}
            value={visibleDraft}
            data-composer-input=""
            data-composer-has-text={draft.length > 0 ? "true" : undefined}
            data-composing={composing ? "true" : undefined}
            placeholder={draftSkill ? undefined : (placeholder ?? "输入消息")}
            onChange={(event) => {
              historyIndex.current = undefined;
              setShowTypedWorkMode(true);
              const next = prefix + event.target.value;
              const position = event.target.selectionStart + offset;
              if (draftLabel(next, skills, allowWorkMode, allowedModes).prefix !== prefix)
                pendingCaret.current = position;
              update(next, position);
            }}
            onSelect={(event) => {
              setCaret(event.currentTarget.selectionStart + offset);
            }}
            onScroll={syncMirror}
            onCompositionStart={() => {
              composingRef.current = true;
              setComposing(true);
            }}
            onCompositionEnd={(event) => {
              // 同桌面输入框：只在标签随组字结束出现或消失时摆光标
              if (presentation.prefix !== prefix) {
                pendingCaret.current = event.currentTarget.selectionStart + offset;
              }
              composingRef.current = false;
              setComposing(false);
            }}
            onPaste={(event) => {
              if (!allowAttachments) return;
              const files = Array.from(event.clipboardData.files);
              if (files.length) {
                event.preventDefault();
                void addFiles(files);
                return;
              }
              const text = event.clipboardData.getData("text/plain");
              if (!literalPaste.current && new TextEncoder().encode(text).byteLength >= 32768) {
                event.preventDefault();
                void addFiles(
                  [new File([text], `pasted-${pasteNumber.current++}.txt`, { type: "text/plain" })],
                  "paste",
                );
              }
              literalPaste.current = false;
            }}
            onKeyDown={(event) => {
              literalPaste.current =
                (event.ctrlKey || event.metaKey) &&
                event.shiftKey &&
                event.key.toLowerCase() === "v";
              if (
                event.nativeEvent.isComposing ||
                composingRef.current ||
                // eslint-disable-next-line @typescript-eslint/no-deprecated -- 旧 IME 用 keyCode 229 标记组合中
                event.nativeEvent.keyCode === 229
              )
                return;
              if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
              const node = event.currentTarget;
              if (node.selectionStart !== node.selectionEnd) return;
              if (
                !refActive &&
                slashGroups.length === 0 &&
                (event.key === "ArrowUp" || event.key === "ArrowDown")
              ) {
                const history = inputHistory?.() ?? [];
                const previous = historyIndex.current;
                const position = node.selectionStart;
                const up = event.key === "ArrowUp";
                if (
                  history.length === 0 ||
                  (up ? visibleDraft.slice(0, position) : visibleDraft.slice(position)).includes(
                    "\n",
                  ) ||
                  (!up && previous === undefined)
                )
                  return;
                if (previous === undefined) historyDraft.current = draft;
                const next = up
                  ? Math.max(0, (previous ?? history.length) - 1)
                  : (previous ?? 0) + 1;
                historyIndex.current = next < history.length ? next : undefined;
                const text = history[next] ?? historyDraft.current;
                event.preventDefault();
                setShowTypedWorkMode(false);
                placeCaret(text.length);
                update(text);
                return;
              }
              if (event.key !== "Backspace" && event.key !== "Delete") return;
              if (draftSkill && event.key === "Backspace" && node.selectionStart === 0) {
                event.preventDefault();
                removeSkill();
                return;
              }
              const range = fileRefDeleteRange(
                draft,
                node.selectionStart + offset,
                event.key === "Backspace" ? "backward" : "forward",
              );
              if (range === undefined) return;
              event.preventDefault();
              update(draft.slice(0, range.start) + draft.slice(range.end), range.start);
              placeCaret(range.start);
            }}
          />
        </div>
        {running && (!assistantDraft || !canSend) ? (
          <>
            <button
              type="button"
              className="phone-send stop"
              aria-label="中断"
              disabled={disabled !== undefined}
              onClick={onInterrupt}
            >
              <IconStop />
            </button>
            {canSend && (
              <button
                type="button"
                className="phone-send"
                aria-label="发送"
                title="发送"
                disabled={!canSend}
                onClick={() => {
                  void submit();
                }}
              >
                <IconSend />
              </button>
            )}
          </>
        ) : (
          <button
            type="button"
            className={`phone-send${canSend ? "" : " off"}`}
            aria-label="发送"
            disabled={!canSend}
            onClick={() => {
              void submit();
            }}
          >
            <IconSend />
          </button>
        )}
      </div>
      {!inlineTools && toolbar}
      {(error ?? controls?.error) !== undefined && (
        <div className="phone-composer-error" role="alert">
          {error ?? controls?.error}
        </div>
      )}
      {allowAttachments && (
        <>
          <input
            ref={camera}
            type="file"
            accept="image/*"
            capture="environment"
            hidden
            aria-label="拍照"
            onChange={(event) => {
              void addFiles([...(event.target.files ?? [])]);
              event.target.value = "";
            }}
          />
          <input
            ref={gallery}
            type="file"
            multiple
            hidden
            aria-label="选择图片"
            onChange={(event) => {
              void addFiles([...(event.target.files ?? [])]);
              event.target.value = "";
            }}
          />
        </>
      )}
      {(open === "plus" || open === "skills" || open === "plugins") && (
        <Popover
          anchor={triggers.current.plus ?? null}
          label={open === "plus" ? "添加" : open === "skills" ? "技能" : "插件"}
          onClose={close}
        >
          {open === "plus" ? (
            <>
              {allowWorkMode &&
                WORK_MODE_ITEMS.filter(
                  (item) => allowedModes === undefined || allowedModes.includes(item.name),
                ).map((item) => (
                  <PopoverOption
                    key={item.name}
                    label={item.label}
                    icon={<InputLabelIcon {...item} />}
                    onSelect={() => {
                      close();
                      if (typedMode) update(visibleDraft);
                      updateMode(item.name);
                      field.current?.focus();
                    }}
                  />
                ))}
              <PopoverOption
                label="技能"
                icon={<Icon name={SKILL_ICON} />}
                onSelect={() => {
                  setSkillQuery("");
                  setOpen("skills");
                }}
              />
              <PopoverOption
                label="插件"
                icon={<Icon name={PLUGIN_ICON} />}
                onSelect={() => {
                  setOpen("plugins");
                }}
              />
            </>
          ) : (
            <>
              <PopoverOption
                label="返回"
                icon={<Icon name="arrow_left" />}
                onSelect={() => {
                  setOpen("plus");
                }}
              />
              {open === "skills" && (
                <input
                  type="search"
                  className="phone-skill-search"
                  aria-label="搜索技能"
                  value={skillQuery}
                  onChange={(event) => {
                    setSkillQuery(event.target.value);
                  }}
                />
              )}
              {menuSkills.map((skill) => {
                const label = skillLabel(skill.name, skill);
                return (
                  <PopoverOption
                    key={skill.name}
                    label={label.label}
                    icon={<InputLabelIcon {...label} />}
                    onSelect={() => {
                      close();
                      const next = insertSkillCommand(draft, skill.name, skills);
                      placeCaret(skill.name.length + 2);
                      update(next, skill.name.length + 2);
                    }}
                  />
                );
              })}
            </>
          )}
        </Popover>
      )}
      {allowAttachments && open === "attach" && (
        <Popover anchor={triggers.current.attach ?? null} label="添加" onClose={close}>
          <div className="phone-popover-h">添加</div>
          <PopoverOption
            icon={<IconCamera />}
            label="拍照"
            onSelect={() => {
              camera.current?.click();
            }}
          />
          <PopoverOption
            icon={<IconImage />}
            label="选择图片"
            onSelect={() => {
              gallery.current?.click();
            }}
          />
          <PopoverOption
            icon={<IconAt />}
            label="引用文件"
            disabled={fileRefs === null ? "普通对话与新会话没有项目文件索引" : undefined}
            onSelect={insertRef}
          />
        </Popover>
      )}
      {open === "preset" && controls !== undefined && choicePopover("preset", controls.preset)}
      {open === "model" && controls !== undefined && choicePopover("model", controls.model)}
      {open === "effort" && controls !== undefined && choicePopover("effort", controls.effort)}
      {open === "output" && output !== undefined && (
        <Popover anchor={card.current} label={output.title} onClose={close} wide>
          <div className="phone-popover-h">{output.title}</div>
          <pre className="phone-output">{output.text}</pre>
        </Popover>
      )}
    </div>
  );
}

function PhoneAttachments({
  attachments,
  processing,
  onRemove,
}: {
  attachments: readonly PhoneAttachment[];
  processing: number;
  onRemove: (index: number) => void;
}) {
  const openViewer = useImageViewer();
  const [brokenUrls, setBrokenUrls] = useState<Set<string>>(() => new Set());
  const openAt = (targetUrl: string, opener: HTMLElement) => {
    const items: ViewerImageItem[] = [];
    let initialIndex = 0;
    for (const att of attachments) {
      if (!att.mimeType.startsWith("image/") || brokenUrls.has(att.url)) continue;
      if (att.url === targetUrl) initialIndex = items.length;
      items.push({
        src: att.url,
        filename: att.name,
        alt: att.name,
        blob: new Blob([att.data as BlobPart], { type: att.mimeType }),
      });
    }
    openViewer(items, initialIndex, opener);
  };
  return (
    <div className="phone-attachments" aria-label="图片附件">
      {attachments.map((attachment, at) => {
        const isImg = attachment.mimeType.startsWith("image/");
        const broken = brokenUrls.has(attachment.url);
        return (
          <span className="phone-attachment" key={attachment.url}>
            {isImg ? (
              broken ? (
                <img src={attachment.url} alt={attachment.name} />
              ) : (
                <button
                  type="button"
                  className="phone-attachment-open"
                  aria-label={attachment.name}
                  onClick={(event) => {
                    openAt(attachment.url, event.currentTarget);
                  }}
                >
                  <img
                    src={attachment.url}
                    alt={attachment.name}
                    onError={() => {
                      setBrokenUrls((prev) => {
                        const next = new Set(prev);
                        next.add(attachment.url);
                        return next;
                      });
                    }}
                  />
                </button>
              )
            ) : (
              <span>▤ {attachment.name}</span>
            )}
            <button
              type="button"
              className="phone-attachment-remove"
              aria-label={`移除 ${attachment.name}`}
              onClick={() => {
                onRemove(at);
              }}
            >
              <Icon name="close" size={14} />
            </button>
            <small>{formatBytes(attachment.data.length)}</small>
          </span>
        );
      })}
      {processing > 0 && (
        <span className="phone-attachment busy" role="status" aria-label="正在处理图片">
          …
        </span>
      )}
    </div>
  );
}
