import type { ImportableSession } from "../../protocol/index.js";

export interface Reader {
  list(): Promise<ImportableSession[]>;
  read(id: string): AsyncIterable<Item>;
}

export function shareList(load: Reader["list"]): Reader["list"] {
  let current: ReturnType<Reader["list"]> | undefined;
  return () =>
    (current ??= load().finally(() => {
      current = undefined;
    }));
}

export type ImportImage = string | { path: string };

export type Item =
  | { kind: "session"; session: ImportableSession; createdAt: number }
  | { kind: "skip" }
  | { kind: "start" | "end"; at: number }
  | { kind: "user"; at: number; text: string[]; images: ImportImage[] }
  | { kind: "assistant"; at: number; text: string; model: string }
  | { kind: "call"; at: number; id: string; name: string; input: unknown }
  | { kind: "result"; at: number; id: string; error: boolean; output: unknown; image?: ImportImage }
  | { kind: "summary"; at: number; text: string };

export type Row = Record<string, unknown>;
export function object(value: unknown): Row {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
}
export function str(value: unknown) {
  return typeof value === "string" ? value : "";
}
export function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.map(object) : [];
}
export function time(value: unknown, fallback: number) {
  const ms = typeof value === "number" ? value : Date.parse(str(value));
  return Number.isFinite(new Date(ms).getTime()) ? ms : fallback;
}
