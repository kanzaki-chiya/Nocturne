/**
 * 只存在这台手机上的偏好与诊断（localStorage）。读写都可能因隐私模式或
 * 清除网站数据而失败，失败时退回默认值，不影响连接与会话。
 */

import { applyThemePreset, resolvedTheme } from "../appearance";
import { parseCustomTheme, PRESETS, themePresetId, type CustomTheme } from "../theme-presets";

export type PhoneTheme = "system" | "light" | "dark";

const THEME_KEY = "nocturne.phone.theme";
const THEME_PRESETS_KEY = "nocturne.phone.themePresets";
const THEME_HOST_KEY = "nocturne.phone.themeHost";
const TODOS_KEY = "nocturne.phone.todosCollapsed";
const TODOS_SESSIONS_KEY = "nocturne.phone.todosCollapsedSessions";
export const PHONE_TODOS_SESSIONS_LIMIT = 200;
const DIAGNOSTICS_KEY = "nocturne.phone.diagnostics";
const DIAGNOSTICS_LIMIT = 8;

export interface DisconnectRecord {
  at: number;
  /** 电脑名称（多台电脑时区分） */
  host: string;
  reason: string;
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    // 存不下只影响下次打开的默认值
    return false;
  }
}

export function loadTheme(): PhoneTheme {
  const value = read(THEME_KEY);
  return value === "light" || value === "dark" ? value : "system";
}

export function applyTheme(theme: PhoneTheme): void {
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

export function saveTheme(theme: PhoneTheme): void {
  write(THEME_KEY, theme);
  applyTheme(theme);
}

function cachedThemePresets(): Record<string, unknown> {
  try {
    const value = JSON.parse(read(THEME_PRESETS_KEY) ?? "{}") as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export interface CachedPhoneTheme {
  id: string;
  customTheme?: CustomTheme | undefined;
}

export function loadThemeHost(): string | undefined {
  const hostId = read(THEME_HOST_KEY);
  return hostId === "" ? undefined : (hostId ?? undefined);
}

function resolveCachedEntry(entry: unknown): CachedPhoneTheme {
  if (typeof entry === "string") {
    return { id: themePresetId(entry) };
  }
  const custom = parseCustomTheme(entry, { allowEmptyName: true });
  if (!custom) return { id: "workbench" };
  if (themePresetId(custom.id) === custom.id) {
    return { id: custom.id };
  }
  return { id: custom.id, customTheme: custom };
}

/** 不传 hostId 时读上次打开的电脑，用于数据库与网络就绪前的首帧。 */
export function loadCachedTheme(hostId = loadThemeHost() ?? ""): CachedPhoneTheme {
  const presets = cachedThemePresets();
  return resolveCachedEntry(Object.hasOwn(presets, hostId) ? presets[hostId] : undefined);
}

/** 不传 hostId 时读上次打开的电脑，用于数据库与网络就绪前的首帧。 */
export function loadThemePreset(hostId = loadThemeHost() ?? ""): string {
  return loadCachedTheme(hostId).id;
}

export function selectThemeHost(hostId: string | undefined): void {
  write(THEME_HOST_KEY, hostId ?? "");
}

export function saveThemePreset(
  hostId: string,
  preset: string | CustomTheme,
  customThemes?: readonly CustomTheme[],
): void {
  let stored: string | CustomTheme = "workbench";
  if (typeof preset === "string") {
    if (PRESETS.some((entry) => entry.id === preset)) {
      stored = preset;
    } else {
      const custom = customThemes?.find((entry) => entry.id === preset);
      if (custom) {
        stored = {
          id: custom.id,
          name: custom.name,
          bg: custom.bg,
          text: custom.text,
          accent: custom.accent,
        };
      }
    }
  } else if (PRESETS.some((entry) => entry.id === preset.id)) {
    stored = preset.id;
  } else {
    const custom = parseCustomTheme(preset, { allowEmptyName: true });
    if (custom) {
      stored = {
        id: custom.id,
        name: custom.name,
        bg: custom.bg,
        text: custom.text,
        accent: custom.accent,
      };
    }
  }
  write(THEME_PRESETS_KEY, JSON.stringify({ ...cachedThemePresets(), [hostId]: stored }));
}

export function applyStoredPhoneAppearance(root: HTMLElement): void {
  const theme = loadTheme();
  if (theme === "system") delete root.dataset.theme;
  else root.dataset.theme = theme;
  const cached = loadCachedTheme();
  applyThemePreset(
    root,
    cached.id,
    resolvedTheme(theme),
    cached.customTheme ? [cached.customTheme] : undefined,
  );
}

interface PhoneTodosMemory {
  last?: boolean;
  sessions?: Map<string, boolean>;
}

/** 写不进 localStorage 时在本次运行内保持内存副本，按 PhoneSessions 实例隔离避免跨次运行串扰。 */
const phoneTodosFallback = new WeakMap<object, PhoneTodosMemory>();

function fallbackFor(scope: object | undefined): PhoneTodosMemory | undefined {
  if (scope === undefined) return undefined;
  let mem = phoneTodosFallback.get(scope);
  if (mem === undefined) {
    mem = {};
    phoneTodosFallback.set(scope, mem);
  }
  return mem;
}

function trimSessionMap(map: Map<string, boolean>): Map<string, boolean> {
  while (map.size > PHONE_TODOS_SESSIONS_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  return map;
}

function readStoredTodoSessions(): Map<string, boolean> {
  const map = new Map<string, boolean>();
  const raw = read(TODOS_SESSIONS_KEY);
  if (raw === null) return map;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return map;
    for (const item of parsed) {
      if (
        Array.isArray(item) &&
        item.length === 2 &&
        typeof item[0] === "string" &&
        item[0] !== "" &&
        typeof item[1] === "boolean"
      ) {
        map.delete(item[0]);
        map.set(item[0], item[1]);
      }
    }
  } catch {
    return new Map<string, boolean>();
  }
  return trimSessionMap(map);
}

function readTodoSessions(scope?: object): Map<string, boolean> {
  const mem = scope !== undefined ? phoneTodosFallback.get(scope) : undefined;
  if (mem?.sessions !== undefined) return new Map(mem.sessions);
  return readStoredTodoSessions();
}

function writeTodoSessions(map: Map<string, boolean>, scope?: object): void {
  trimSessionMap(map);
  const ok = write(TODOS_SESSIONS_KEY, JSON.stringify([...map.entries()]));
  if (ok) {
    const mem = scope !== undefined ? phoneTodosFallback.get(scope) : undefined;
    if (mem !== undefined) delete mem.sessions;
  } else {
    const mem = fallbackFor(scope);
    if (mem !== undefined) mem.sessions = new Map(map);
  }
}

/** 会话页任务清单最近一次点击的选择（默认收起）；手机自己的状态，不读写桌面 prefs 的 todosCollapsed。 */
export function loadTodosCollapsed(scope?: object): boolean {
  const mem = scope !== undefined ? phoneTodosFallback.get(scope) : undefined;
  if (mem?.last !== undefined) return mem.last;
  return read(TODOS_KEY) !== "false";
}

export function saveTodosCollapsed(collapsed: boolean, scope?: object): void {
  const ok = write(TODOS_KEY, collapsed ? "true" : "false");
  if (ok) {
    const mem = scope !== undefined ? phoneTodosFallback.get(scope) : undefined;
    if (mem !== undefined) delete mem.last;
  } else {
    const mem = fallbackFor(scope);
    if (mem !== undefined) mem.last = collapsed;
  }
}

/** 读取某个会话的任务清单折叠状态；没记过则采用这台设备上最近一次点击的选择（默认收起）。 */
export function loadSessionTodosCollapsed(sessionId: string, scope?: object): boolean {
  const sessions = readTodoSessions(scope);
  const recorded = sessions.get(sessionId);
  if (recorded !== undefined) return recorded;
  return loadTodosCollapsed(scope);
}

/** 首次显示清单时按当前解析值记下该会话，已记过则保持原值并刷新最近使用顺序；只留最近 200 个会话。 */
export function recordSessionTodosCollapsed(
  sessionId: string,
  collapsed: boolean,
  scope?: object,
): void {
  const sessions = readTodoSessions(scope);
  const existing = sessions.get(sessionId);
  const value = existing ?? collapsed;
  sessions.delete(sessionId);
  sessions.set(sessionId, value);
  writeTodoSessions(sessions, scope);
}

/** 用户在某个会话里点任务清单开关：同时更新这个会话的记录和最近一次选择。 */
export function saveSessionTodosCollapsed(
  sessionId: string,
  collapsed: boolean,
  scope?: object,
): void {
  saveTodosCollapsed(collapsed, scope);
  const sessions = readTodoSessions(scope);
  sessions.delete(sessionId);
  sessions.set(sessionId, collapsed);
  writeTodoSessions(sessions, scope);
}

export function loadDisconnects(): DisconnectRecord[] {
  try {
    const parsed = JSON.parse(read(DIAGNOSTICS_KEY) ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is DisconnectRecord =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as DisconnectRecord).at === "number" &&
        typeof (item as DisconnectRecord).reason === "string" &&
        typeof (item as DisconnectRecord).host === "string",
    );
  } catch {
    return [];
  }
}

/** 记一次断线（只含时间、电脑名与原因，不含会话内容） */
export function recordDisconnect(host: string, reason: string, now = Date.now()): void {
  const list = [{ at: now, host, reason }, ...loadDisconnects()].slice(0, DIAGNOSTICS_LIMIT);
  write(DIAGNOSTICS_KEY, JSON.stringify(list));
}

export function clearDisconnects(): void {
  write(DIAGNOSTICS_KEY, "[]");
}

/** 中继关闭码 → 断线原因 */
export function closeReason(code: number | undefined): string {
  switch (code) {
    case undefined:
      return "加密连接中断";
    case 4000:
      return "协议错误";
    case 4001:
      return "连接被新的连接取代";
    case 4002:
      return "电脑离线";
    case 4003:
    case 4004:
      return "这台手机已被移除或吊销";
    case 4005:
      return "连接过于频繁，被中继限流";
    case 4006:
      return "这台电脑的手机连接数已满";
    case 4007:
      return "网络太慢，中继断开了连接";
    case 1006:
      return "网络中断";
    default:
      return `中继关闭连接（${code}）`;
  }
}
