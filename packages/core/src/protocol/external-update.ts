export function normalizeExternalPath(path: string): string {
  return path.replace(/^\/(?=[A-Za-z]:[\\/])/, "");
}

export function externalRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
