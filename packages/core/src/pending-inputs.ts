/**
 * 待发输入（ADR-0070）：运行中插话与排队。
 *
 * 待发输入是 Runtime 内存中的会话状态，**不写日志**——它在被消费前不属于
 * 对话事实。每次变化由调用方把完整快照发成临时事件 `input.pending`。
 * 消费（取出插话、取队首排队）是同步的：取出即从列表移除，此后编辑与撤回
 * 返回 `input_consumed`，保证"要么改成功且发出的是新内容，要么改不动"。
 */
import { randomUUID } from "node:crypto";

import type {
  ContentBlock,
  PendingInputItem,
  PendingInputMode,
  PendingInputsSnapshot,
  PreparedInput,
} from "./protocol/index.js";

interface Entry {
  id: string;
  mode: PendingInputMode;
  /**
   * 压缩条目（ADR-0123 修订，mode === "compact"）没有输入内容：它不是用户消息，
   * 被消费时执行压缩而不是开新 Turn。其余条目不省略。
   */
  input?: PreparedInput | undefined;
  paused: boolean;
  createdAt: string;
}

/** 编辑待发输入：只替换文本，附件、`@` 引用与技能快照随原提交保留 */
export interface PendingInputPatch {
  mode?: PendingInputMode | undefined;
  input?: { text?: string | undefined } | undefined;
}

export type PendingInputOutcome = "ok" | "consumed" | "readonly" | "work_mode" | "empty_task";

/** 取出的队首条目：普通输入（开新 Turn）或压缩条目（执行压缩，ADR-0123 修订） */
export type PendingQueueHead = { input: PreparedInput; restore(): void } | { compact: true };

export type QueuedInput = Extract<PendingQueueHead, { input: PreparedInput }>;

const STEER_MODES: readonly PendingInputMode[] = [
  "steer",
  "subagent",
  "shell",
  "ensemble",
  "suite",
  "session",
];

export interface ReservedSteer {
  input: PreparedInput;
  restore(): void;
}

export class PendingInputs {
  private readonly entries: Entry[] = [];
  private paused = false;
  /** 助理段：队首启动不了时已放回原位，等用户的新消息或设置变化再发（ADR-0147） */
  private held = false;
  // 送达前保持气泡。已取走的条目不能再撤回，也不参与调度。
  private readonly delivering = new Map<string, Entry>();

  delivered(id: string): void {
    if (this.delivering.delete(id)) this.publish();
  }

  private deliveringEntry(entry: Entry): void {
    if (
      this.assistantSource &&
      entry.input &&
      (entry.mode === "steer" || entry.mode === "queue") &&
      !entry.input.schedule
    ) {
      entry.input.pendingMessageId = entry.id;
      this.delivering.set(entry.id, entry);
    }
  }

  constructor(
    private readonly emit: (snapshot: PendingInputsSnapshot) => void,
    private readonly newId: () => string = () => randomUUID(),
    private readonly assistantSource?: (
      input: PreparedInput,
    ) => Pick<PreparedInput, "origin" | "channel">,
  ) {}

  get size(): number {
    return this.entries.length;
  }

  /** 列表不会自己往下发：整体暂停，或助理段的队首启动不了 */
  stalled(): boolean {
    return this.held || this.snapshot().paused;
  }

  /** Runtime 派发管理器读取来源元数据；不向客户端暴露内部输入。 */
  dispatches(): { source: NonNullable<PreparedInput["dispatch"]>; paused: boolean }[] {
    return this.entries.flatMap((entry) =>
      entry.input?.dispatch ? [{ source: entry.input.dispatch, paused: entry.paused }] : [],
    );
  }

  dispatchFor(id: string): PreparedInput["dispatch"] {
    return this.entries.find((entry) => entry.id === id)?.input?.dispatch;
  }

  snapshot(): PendingInputsSnapshot {
    const items: PendingInputItem[] = [...this.delivering.values(), ...this.entries].map(
      (entry) => {
        // 压缩条目没有输入内容：展示文本固定为 /compact（ADR-0123 修订）
        if (entry.input === undefined) {
          return {
            id: entry.id,
            mode: entry.mode,
            text: "/compact",
            attachments: 0,
            createdAt: entry.createdAt,
            paused: entry.paused,
          };
        }
        return {
          id: entry.id,
          mode: entry.mode,
          ...(entry.input.origin ? { origin: entry.input.origin } : {}),
          ...(entry.input.channel ? { channel: entry.input.channel } : {}),
          ...(entry.input.schedule ? { schedule: entry.input.schedule } : {}),
          ...(entry.input.backgroundShell?.name !== undefined
            ? { shellName: entry.input.backgroundShell.name }
            : {}),
          text: entry.input.content
            .filter(
              (block): block is Extract<ContentBlock, { type: "text" }> => block.type === "text",
            )
            .map((block) => block.text)
            .join("\n"),
          attachments: (entry.input.attachments?.length ?? 0) + (entry.input.files?.length ?? 0),
          ...(entry.input.files?.length
            ? { files: entry.input.files.map(({ label, bytes }) => ({ label, bytes })) }
            : {}),
          createdAt: entry.createdAt,
          paused: entry.paused,
          ...(entry.input.workMode !== undefined ? { workMode: entry.input.workMode.name } : {}),
          ...(entry.input.pageComments !== undefined
            ? {
                pageComments: {
                  page: entry.input.pageComments.page,
                  version: entry.input.pageComments.version,
                  title: entry.input.pageComments.title,
                  count: entry.input.pageComments.comments.length,
                  items: entry.input.pageComments.comments,
                },
              }
            : {}),
          ...(entry.input.openArtifactWake !== undefined
            ? { openArtifactWake: entry.input.openArtifactWake }
            : {}),
          ...(entry.input.quotes?.length ? { quotes: entry.input.quotes } : {}),
        };
      },
    );
    return { items, paused: items.length > 0 && items.every((item) => item.paused) };
  }

  /** 追加一条到队尾；调用方决定空闲时是否改走普通提交 */
  add(mode: PendingInputMode, input: PreparedInput, forcePaused = false): string {
    if (this.assistantSource && !input.origin) Object.assign(input, this.assistantSource(input));
    const automatic = this.automatic(input);
    const entry: Entry = {
      id: this.newId(),
      mode,
      input,
      paused:
        !automatic &&
        (forcePaused ||
          ((mode === "subagent" ||
            mode === "shell" ||
            mode === "ensemble" ||
            mode === "suite" ||
            mode === "session") &&
            this.paused)),
      createdAt: new Date().toISOString(),
    };
    if (forcePaused && !automatic) this.paused = true;
    this.entries.push(entry);
    this.publish();
    return entry.id;
  }

  /** 放到最前面，不改动其余条目的顺序与暂停状态（换模型后接着做，ADR-0147） */
  addFirst(input: PreparedInput): void {
    this.entries.unshift({
      id: this.newId(),
      mode: "queue",
      input,
      paused: false,
      createdAt: new Date().toISOString(),
    });
    this.publish();
  }

  /**
   * 追加一条排队压缩（ADR-0123 修订）：压缩是用户意图，不继承列表暂停——
   * 暂停中提交由调用方追加后恢复（ADR-0070 §4 同款语义）。
   */
  addCompact(): string {
    const entry: Entry = {
      id: this.newId(),
      mode: "compact",
      paused: false,
      createdAt: new Date().toISOString(),
    };
    this.entries.push(entry);
    this.publish();
    return entry.id;
  }

  /** 待发列表里是否已有待执行的压缩条目（含暂停的） */
  hasCompact(): boolean {
    return this.entries.some((entry) => entry.mode === "compact");
  }

  /** 生成一个不与列表条目关联的 id（空闲时直接开始 Turn 的返回值用） */
  nextId(): string {
    return this.newId();
  }

  /**
   * 安全点取出全部插话（按提交顺序）：同步移除并发布快照，调用方随后写
   * `message.user(steer)`。没有插话时返回空数组，不发布快照。
   */
  takeSteers(modes?: readonly PendingInputMode[]): PreparedInput[];
  takeSteers(modes: readonly PendingInputMode[], reserve: true): ReservedSteer | undefined;
  takeSteers(
    modes: readonly PendingInputMode[] = STEER_MODES,
    reserve = false,
  ): PreparedInput[] | ReservedSteer | undefined {
    const eligible = (entry: Entry) =>
      entry.input !== undefined && modes.includes(entry.mode) && !entry.paused;
    if (reserve) return this.reserveSteer(this.entries.findIndex(eligible));
    const taken = this.entries.filter(eligible);
    if (taken.length === 0) return [];
    for (const entry of taken) {
      this.deliveringEntry(entry);
      this.remove(entry);
    }
    this.publish();
    return taken.flatMap((entry) => (entry.input === undefined ? [] : [entry.input]));
  }

  private reserveSteer(index: number): ReservedSteer | undefined {
    const entry = this.entries[index];
    if (entry?.input === undefined) return undefined;
    const predecessors = new Set(this.entries.slice(0, index));
    this.deliveringEntry(entry);
    this.entries.splice(index, 1);
    this.publish();
    return {
      input: entry.input,
      restore: () => {
        this.delivering.delete(entry.id);
        if (this.entries.includes(entry)) return;
        if (this.paused && !this.automatic(entry.input)) {
          entry.paused = true;
          if (entry.mode === "steer") entry.mode = "queue";
        }
        const lastPredecessor = this.entries.findLastIndex((item) => predecessors.has(item));
        this.entries.splice(lastPredecessor + 1, 0, entry);
        this.publish();
      },
    };
  }

  /**
   * 没有 Turn 可接收插话时，按提交顺序取出队首的未暂停条目：
   * 普通输入作为新 Turn 发出；压缩条目（ADR-0123 修订）交给调用方执行压缩。
   */
  takeQueueHead(): PendingQueueHead | undefined {
    if (this.held) return undefined;
    const head = this.entries.find((entry) => !entry.paused);
    if (head === undefined) return undefined;
    // 已错过当前 Turn 的插话全部转排队，避免被接续 Turn 的安全点抢先消费。
    // 压缩条目不转换：它不是输入，没有插话可言。
    for (const entry of this.entries) {
      if (
        !entry.paused &&
        entry.mode !== "subagent" &&
        entry.mode !== "shell" &&
        entry.mode !== "ensemble" &&
        entry.mode !== "suite" &&
        entry.mode !== "session" &&
        entry.mode !== "compact"
      )
        entry.mode = "queue";
    }
    this.deliveringEntry(head);
    this.remove(head);
    this.publish();
    if (head.input === undefined) return { compact: true };
    return {
      input: head.input,
      restore: () => {
        this.delivering.delete(head.id);
        this.entries.unshift(head);
        this.publish();
      },
    };
  }

  /** 这一轮启动不了：剩下的留在原位，直到 `resume()`。列表空了就不再保留 */
  hold(): void {
    this.held = this.entries.length > 0;
  }

  update(id: string, patch: PendingInputPatch): PendingInputOutcome {
    const entry = this.entries.find((candidate) => candidate.id === id);
    if (entry === undefined) return "consumed";
    if (entry.input === undefined || entry.input.schedule) return "readonly";
    const input = entry.input;
    if (
      entry.mode === "subagent" ||
      entry.mode === "shell" ||
      entry.mode === "ensemble" ||
      entry.mode === "suite" ||
      entry.mode === "session"
    )
      return "readonly";
    // ADR-0076 §1：带执行方式的条目只能排队，不能转成插话
    if (patch.mode === "steer" && input.workMode !== undefined) return "work_mode";
    if (input.workMode !== undefined && patch.input?.text?.trim() === "") return "empty_task";
    if (patch.mode !== undefined) entry.mode = patch.mode;
    if (patch.input?.text !== undefined) {
      const text = { type: "text" as const, text: patch.input.text };
      const firstText = input.content.findIndex((block) => block.type === "text");
      const content: ContentBlock[] = input.content.filter((block) => block.type !== "text");
      content.splice(firstText < 0 ? 0 : firstText, 0, text);
      input.content = content;
    }
    this.publish();
    return "ok";
  }

  shellResult(id: string) {
    return this.entries.find((entry) => entry.id === id)?.input?.backgroundShell;
  }

  cancel(id: string): PendingInputOutcome {
    const entry = this.entries.find((candidate) => candidate.id === id);
    if (entry === undefined) return "consumed";
    this.remove(entry);
    this.publish();
    return "ok";
  }

  /** 条目还在列表中时返回它的 mode；不在（已消费或撤回）返回 undefined */
  modeOf(id: string): PendingInputMode | undefined {
    return this.entries.find((candidate) => candidate.id === id)?.mode;
  }

  /** 不受暂停影响：助理段的全部条目（ADR-0147「发出的消息不暂停」），以及计划触发与聊天来信 */
  private automatic(input: PreparedInput | undefined): boolean {
    return !!this.assistantSource || !!input?.schedule || !!input?.channel?.input;
  }

  /** 非 done 结束时暂停剩余条目。助理段从不暂停；自动继续的条目不暂停，压缩保留原模式。 */
  pauseAll(): void {
    if (this.assistantSource) return;
    this.paused = true;
    if (this.entries.length === 0) return;
    for (const entry of this.entries) {
      if (this.automatic(entry.input)) continue;
      if (
        entry.mode !== "subagent" &&
        entry.mode !== "shell" &&
        entry.mode !== "ensemble" &&
        entry.mode !== "suite" &&
        entry.mode !== "session" &&
        entry.mode !== "compact"
      )
        entry.mode = "queue";
      entry.paused = true;
    }
    this.publish();
  }

  /** 清空指定模式的条目（例如停止 Ensemble 时移除未送达帖子） */
  dropMode(mode: PendingInputMode): void {
    const dropped = this.entries.filter((entry) => entry.mode === mode);
    if (dropped.length === 0) return;
    for (const entry of dropped) this.remove(entry);
    this.publish();
  }

  /** 回退时移除派发已经作废、尚未写入消息日志的回报。 */
  dropSessionReports(keepDispatchIds: ReadonlySet<string>): void {
    const dropped = this.entries.filter(
      (entry) =>
        entry.input?.sessionReport !== undefined &&
        !keepDispatchIds.has(entry.input.sessionReport.dispatchId),
    );
    if (dropped.length === 0) return;
    for (const entry of dropped) this.remove(entry);
    this.publish();
  }

  /** 回退（ADR-0073 §4）：丢弃启动调用不在 keep 里的子代理结果 */
  dropSubagents(keep: ReadonlySet<string>): void {
    const dropped = this.entries.filter(
      (entry) =>
        entry.input !== undefined &&
        ((entry.mode === "subagent" &&
          entry.input.subagent !== undefined &&
          !keep.has(entry.input.subagent.callId)) ||
          (entry.mode === "shell" &&
            entry.input.backgroundShell !== undefined &&
            !keep.has(entry.input.backgroundShell.callId))),
    );
    if (dropped.length === 0) return;
    for (const entry of dropped) this.remove(entry);
    this.publish();
  }

  /** 开始新一轮：若列表中没有暂停条目，清除上一轮残留的 paused 标记（ADR-0070 §4、ADR-0073 §3） */
  turnStarted(): void {
    if (!this.entries.some((entry) => entry.paused)) {
      this.paused = false;
    }
  }

  /** Turn 以 done 结束：之后收束的子代理结果不再按暂停追加（ADR-0073 §3） */
  turnDone(): void {
    this.paused = false;
  }

  /** 解除暂停（ADR-0070 §4）与启动失败后的保留 */
  resume(): void {
    this.held = false;
    this.paused = false;
    if (!this.entries.some((entry) => entry.paused)) return;
    for (const entry of this.entries) entry.paused = false;
    this.publish();
  }

  private remove(entry: Entry): void {
    const index = this.entries.indexOf(entry);
    if (index >= 0) this.entries.splice(index, 1);
    if (this.entries.length === 0) this.held = false;
  }

  private publish(): void {
    this.emit(this.snapshot());
  }
}
