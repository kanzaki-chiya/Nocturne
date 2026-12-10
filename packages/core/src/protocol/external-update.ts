export function normalizeExternalPath(path: string): string {
  return path.replace(/^\/(?=[A-Za-z]:[\\/])/, "");
}

export function externalRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function externalSessionTitle(update: Record<string, unknown>): string | undefined {
  if (update.sessionUpdate !== "session_info_update" || typeof update.title !== "string")
    return undefined;
  return update.title.trim() || undefined;
}
