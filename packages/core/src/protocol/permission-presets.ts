import { PERMISSION_PRESET_NAMES, type PermissionPresetName } from "./types.js";

/** 权限预设顺序由公共枚举定义；保留 RPC 既有的未知值回退语义。 */
export function presetRank(preset: PermissionPresetName): number {
  const index = PERMISSION_PRESET_NAMES.indexOf(preset);
  return index >= 0 ? index : 1;
}

export function isHighestPermissionPreset(preset: PermissionPresetName): boolean {
  return presetRank(preset) >= presetRank("bypass");
}

export function lowerPermissionPreset(
  a: PermissionPresetName,
  b: PermissionPresetName,
): PermissionPresetName {
  return presetRank(a) <= presetRank(b) ? a : b;
}
