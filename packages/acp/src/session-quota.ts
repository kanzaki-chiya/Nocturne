import os from "node:os";
import type { ExternalAgentConfig, PipeProcess, Platform } from "@nocturne/core";
import type { ExternalSessionQuota, ExternalSessionQuotaSpec } from "@nocturne/core/protocol";
import { externalSessionEnv } from "./session-env.js";

const QUOTA_TIMEOUT_MS = 30_000;
const MAX_STDOUT_BYTES = 1024 * 1024;
const MODELS_PREFIX = "Models within this group:";
const GROUP_NAMES = new Map([
  ["Gemini Models", "Gemini"],
  ["Claude and GPT models", "Claude 和 GPT"],
]);

function resetTime(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const date = new Date(value);
  return date.getUTCFullYear() > 1970 ? date.toISOString() : undefined;
}

function quotaModels(description: unknown): string[] | undefined {
  if (typeof description !== "string" || !description.startsWith(MODELS_PREFIX)) return undefined;
  const models = description
    .slice(MODELS_PREFIX.length)
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
  return models.length > 0 ? models : undefined;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function parseUsageCommandJson(output: string): ExternalSessionQuota | null {
  let result: Record<string, unknown> | undefined;
  try {
    result = object(JSON.parse(output));
  } catch {
    return null;
  }
  const command = object(result?.command);
  if (
    result?.status !== "SUCCESS" ||
    result.conversation_id !== "" ||
    result.num_turns !== 0 ||
    object(result.usage)?.total_tokens !== 0 ||
    command?.name !== "usage"
  )
    return null;
  const rawGroups = object(command.data)?.groups;
  if (!Array.isArray(rawGroups)) return null;

  const groups: ExternalSessionQuota["groups"] = [];
  for (const rawGroup of rawGroups) {
    const group = object(rawGroup);
    if (typeof group?.name !== "string" || !group.name.trim() || !Array.isArray(group.buckets))
      continue;
    const windows: ExternalSessionQuota["groups"][number]["windows"] = [];
    for (const rawBucket of group.buckets) {
      const bucket = object(rawBucket);
      const fraction = bucket?.remaining_fraction;
      if (
        typeof fraction !== "number" ||
        !Number.isFinite(fraction) ||
        fraction < 0 ||
        fraction > 1
      )
        continue;
      const label =
        bucket?.window === "weekly" ? "每周" : bucket?.window === "5h" ? "5 小时" : bucket?.name;
      if (typeof label !== "string" || !label.trim()) continue;
      const resetsAt = resetTime(bucket?.reset_time);
      windows.push({ label, remainingPercent: fraction * 100, ...(resetsAt && { resetsAt }) });
    }
    if (windows.length === 0) continue;
    const models = quotaModels(group.description);
    groups.push({
      name: GROUP_NAMES.get(group.name) ?? group.name,
      windows,
      ...(models && { models }),
    });
  }
  return groups.length > 0 ? { groups } : null;
}

async function collectOutput(proc: PipeProcess): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of proc.stdoutRaw) {
    size += chunk.length;
    if (size > MAX_STDOUT_BYTES) throw new Error("Quota output too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

export async function readExternalSessionQuota(
  platform: Platform,
  config: ExternalAgentConfig,
  spec: ExternalSessionQuotaSpec,
  signal: AbortSignal,
  timeoutMs = QUOTA_TIMEOUT_MS,
): Promise<ExternalSessionQuota | null> {
  // The managed preparer already discovers the native executable. Requiring its absolute
  // path keeps spawnPipe from resolving a Windows batch shim in PATH.
  if (
    signal.aborted ||
    !platform.paths.isAbsolute(config.command) ||
    (process.platform === "win32" && !/\.(exe|com)$/i.test(config.command))
  )
    return null;
  let cwd: string | undefined;
  let proc: PipeProcess | undefined;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  let abort: (() => void) | undefined;
  const formats = { usage_command_json: parseUsageCommandJson };
  try {
    cwd = await platform.fs.mkdtemp(platform.paths.join(os.tmpdir(), "nctrn-quota-"));
    if (deadline.aborted) return null;
    const child = platform.process.spawnPipe(config.command, [...spec.args], {
      cwd,
      envMode: "minimal",
      env: externalSessionEnv(platform, config),
    });
    proc = child;
    child.stdin.end();
    const drained = (async () => {
      for await (const _chunk of child.stderr) {
        /* Never log raw output. */
      }
    })();
    const stopped = new Promise<null>((resolve) => {
      abort = () => {
        resolve(null);
      };
      deadline.addEventListener("abort", abort, { once: true });
      if (deadline.aborted) abort();
    });
    const result = Promise.all([child.wait(), collectOutput(child), drained])
      .then(([exit, output]) => {
        proc = undefined;
        if (exit.code !== 0 || deadline.aborted) return null;
        return formats[spec.format](output);
      })
      .catch(() => null);
    return await Promise.race([result, stopped]);
  } catch {
    return null;
  } finally {
    if (abort !== undefined) deadline.removeEventListener("abort", abort);
    const childToStop = proc;
    try {
      if (childToStop !== undefined) {
        await childToStop.kill().catch(() => undefined);
        childToStop.detachOutput();
      }
    } catch {
      /* Output cleanup must not override the result or skip directory removal. */
    } finally {
      if (cwd !== undefined)
        await platform.fs.rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
