import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type {
  ArtifactAnswer,
  ArtifactChoices,
  ArtifactChoicesInput,
  OpenArtifactConnector,
} from "@nocturne/core";
import {
  artifactUrl,
  wakeMessage,
  type ArtifactDetail,
  type ToolCallResult,
  type WakeDeliverParams,
} from "@openartifactsai/protocol";
import {
  cleanName,
  DATA_FILE,
  itemFile,
  MAX_FIXED_BYTES,
  MAX_JSON_BYTES,
  MAX_TOTAL_BYTES,
  SUBMISSION_FILE,
  VERSION,
} from "./choices.js";
import { readSource } from "./page-dependencies.js";

type Page = Pick<ArtifactChoices, "kind" | "title" | "groups">;
type Group = Page["groups"][number];
interface Backend {
  detail(id: string): Promise<ArtifactDetail | null>;
  owner(id: string, key: string): Promise<{ canSubmit: boolean; received: boolean }>;
  publish(args: Record<string, unknown>): Promise<ToolCallResult>;
  send(params: WakeDeliverParams, key: string): Promise<boolean>;
  closed(): boolean;
}

const mime = { html: "text/html", png: "image/png", jpg: "image/jpeg", webp: "image/webp" };
const LEASE_MS = 120_000;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const positive = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const names = (page: Page, group: Group) =>
  page.kind === "options" ? group.items.map((i) => i.name) : ["通过", "不通过"];

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error();
  return value as Record<string, unknown>;
}

function nameOf(value: unknown): string {
  if (typeof value !== "string" || !value || cleanName(value) !== value) throw Error();
  return value;
}

function decode(bytes: Buffer): Record<string, unknown> {
  return record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown);
}

async function readPage(root: string): Promise<Page> {
  const bytes = await readSource(join(root, DATA_FILE), MAX_JSON_BYTES);
  if (!bytes) throw Error();
  const { version, kind, title, groups } = decode(bytes);
  if (
    version !== VERSION ||
    (kind !== "options" && kind !== "result") ||
    !Array.isArray(groups) ||
    !groups.length
  )
    throw Error();
  const page: Page = { kind, title: nameOf(title), groups: [] };
  let fixed = groups.length - 1;
  const seen = new Set<string>();
  for (const row of groups as unknown[]) {
    const { name, width, height, items } = record(row);
    const label = nameOf(name);
    if (
      seen.has(label) ||
      !positive(width) ||
      !positive(height) ||
      !Array.isArray(items) ||
      items.length < 2 ||
      (kind === "result" && items.length !== 2)
    )
      throw Error();
    seen.add(label);
    const group: Group = { name: label, width, height, items: [] };
    const options = new Set<string>();
    let recommendedSeen = false;
    for (const raw of items as unknown[]) {
      const item = record(raw);
      const { type, recommended } = item;
      if (type !== "html" && type !== "png" && type !== "jpg" && type !== "webp") throw Error();
      if (kind === "result" && (item.name !== undefined || recommended !== undefined))
        throw Error();
      const text =
        kind === "options" ? nameOf(item.name) : group.items.length === 0 ? "选定" : "成品";
      if (
        options.has(text) ||
        (recommended !== undefined && (recommended !== true || recommendedSeen))
      )
        throw Error();
      options.add(text);
      if (recommended) recommendedSeen = true;
      group.items.push({ name: text, type, ...(recommended ? { recommended: true } : {}) });
    }
    fixed +=
      Buffer.byteLength(`${label}：。`) +
      names(page, group).reduce((n, s) => Math.max(n, Buffer.byteLength(s)), 0);
    if (kind === "options" && fixed > MAX_FIXED_BYTES) throw Error();
    page.groups.push(group);
  }
  return page;
}

/** 与已经写进桌面作品的 line/comment 保持一致。 */
export function choiceMessage(page: Page, answers: ArtifactAnswer[]): string {
  if (!Array.isArray(answers) || answers.length !== page.groups.length) throw Error();
  const text = page.groups
    .map((group, i) => {
      const answer = answers[i];
      if (!answer || !Number.isSafeInteger(answer.choice) || typeof answer.comment !== "string")
        throw Error();
      const choice = names(page, group)[answer.choice];
      if (choice === undefined) throw Error();
      const comment =
        page.kind === "options" || answer.choice === 1
          ? answer.comment.replace(/\r\n?|[\n\u2028\u2029]/g, " ").trim()
          : "";
      const stop = comment && !/[。！？!?.…]["'”’」』）)\]】]*$/.test(comment) ? "。" : "";
      return `${group.name}：${choice}。${comment}${stop}`;
    })
    .join("\n");
  if (Buffer.byteLength(text) > 4096) throw Error();
  return text;
}

async function submission(root: string, page: Page) {
  const file = join(root, SUBMISSION_FILE);
  try {
    if (!(await lstat(file)).isFile()) throw Error();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const bytes = await readSource(file, MAX_JSON_BYTES);
  if (!bytes) throw Error();
  const { version, state, by, groups } = decode(bytes);
  if (
    version !== VERSION ||
    (state !== "pending" && state !== "sent") ||
    (by !== null && (typeof by !== "string" || !by)) ||
    !Array.isArray(groups) ||
    groups.length !== page.groups.length
  )
    throw Error();
  const answers = page.groups.map((group, i) => {
    const row = record(groups[i]);
    if (
      row.name !== group.name ||
      typeof row.choice !== "string" ||
      typeof row.comment !== "string"
    )
      throw Error();
    return { choice: names(page, group).indexOf(row.choice), comment: row.comment };
  });
  choiceMessage(page, answers);
  return { sha: hash(bytes), sent: state === "sent", by, answers };
}

function encode(
  page: Page,
  answers: ArtifactAnswer[],
  state: "sent" | "pending",
  by: string | null,
) {
  const groups = page.groups.map((group, i) => {
    const answer = answers[i];
    if (!answer) throw Error();
    return { name: group.name, choice: names(page, group)[answer.choice], comment: answer.comment };
  });
  const json = JSON.stringify({ version: VERSION, state, by, groups }, null, 2);
  if (Buffer.byteLength(json) > MAX_JSON_BYTES) throw Error();
  return json;
}

export function createChoiceAccess(
  backend: Backend,
): NonNullable<OpenArtifactConnector["choices"]> {
  const load = async ({ sessionId, artifactId }: ArtifactChoicesInput) => {
    const detail = await backend.detail(artifactId);
    if (!detail || !isAbsolute(detail.root)) throw Error();
    const root = await realpath(detail.root);
    const page = await readPage(root);
    const key = hash(`nocturne:choices:${artifactId}`);
    const owner = detail.owner?.harness === "nocturne" ? detail.owner.session : null;
    const status = owner ? await backend.owner(owner, key) : { canSubmit: false, received: false };
    const data: ArtifactChoices = {
      ...page,
      canSubmit: status.canSubmit,
      ownerHere: owner === sessionId,
    };
    return { root, data, detail, key, owner, received: status.received };
  };

  return {
    async read(input) {
      const { root, data } = await load(input);
      const current = await submission(root, data);
      if (current?.sent) data.submission = current.answers;
      return data;
    },
    async readItem(input) {
      const { group, item } = input;
      if (!Number.isSafeInteger(group) || !Number.isSafeInteger(item)) throw Error();
      const { root, data } = await load(input);
      const option = data.groups[group]?.items[item];
      if (!option) throw Error();
      const bytes = await readSource(
        join(root, itemFile(group, item, option.type)),
        MAX_TOTAL_BYTES,
      );
      if (!bytes) throw Error();
      return { data: bytes, mimeType: mime[option.type], bytes: bytes.length };
    },
    async submit(input) {
      const { data, root, key, owner } = await load(input);
      const text = choiceMessage(data, input.answers);
      const url = artifactUrl(input.artifactId);
      const me = `nocturne:${randomUUID()}`;
      const put = async (json: string, sha: string | null) => {
        const result = await backend.publish({
          action: "publish",
          url,
          open: "never",
          files: { [SUBMISSION_FILE]: json },
          if_match: { [SUBMISSION_FILE]: sha },
        });
        if (result.error) {
          if (record(result.error).code === "conflict") return false;
          throw Error();
        }
        return true;
      };
      const finish = async (answers: ArtifactAnswer[], sha: string) => {
        const json = encode(data, answers, "sent", me);
        while (!backend.closed()) {
          if (await put(json, sha).catch(() => false)) return { ...data, submission: answers };
          const current = await submission(root, data).catch(() => undefined);
          if (current?.sent) return { ...data, submission: current.answers };
          if (current && current.sha !== sha) break;
          // 删除作品后目录仍可能在，只有库确认作品消失才停止重试。
          const detail = await backend.detail(input.artifactId).catch(() => undefined);
          if (detail === null) break;
          await wait(1500);
        }
        throw Error();
      };
      let seen: string | undefined;
      let since = 0;
      while (!backend.closed()) {
        const current = await submission(root, data);
        if (current?.sent) return { ...data, submission: current.answers };
        if (!owner || !data.canSubmit) throw Error();
        if (seen !== current?.sha) {
          seen = current?.sha;
          since = Date.now();
        }
        if (current?.by && Date.now() - since < LEASE_MS) {
          await wait(400);
          continue;
        }
        const latest = await load(input);
        if (
          latest.owner !== owner ||
          latest.root !== root ||
          !latest.data.canSubmit ||
          JSON.stringify(latest.data) !== JSON.stringify(data)
        )
          throw Error();
        // 只有 Runtime 的占位使用固定去重键。接手时不能把新答案写在旧消息上。
        if (current?.by?.startsWith("nocturne:") && latest.received)
          return finish(current.answers, current.sha);
        const pending = encode(data, input.answers, "pending", me);
        if (!(await put(pending, current?.sha ?? null))) continue;
        const sha = hash(pending);
        try {
          const { detail } = latest;
          const message = wakeMessage(detail, [], [{ id: randomUUID(), label: "page", text }], {
            viewUrl: detail.view_url,
          });
          if (
            !(await backend.send(
              {
                ...message,
                artifact: url,
                artifactId: detail.id,
                session: owner,
                workspace: detail.owner?.workspace ?? null,
              },
              key,
            ))
          )
            throw Error();
        } catch {
          await put(encode(data, input.answers, "pending", null), sha).catch(() => false);
          throw Error();
        }
        return finish(input.answers, sha);
      }
      throw Error();
    },
  };
}
