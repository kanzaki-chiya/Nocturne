import type { ReactNode } from "react";
import type { PermissionAction } from "@nocturne/core/protocol";
import { Dropdown } from "./Dropdown";
import { MoreMenu } from "./MoreMenu";
import { SettingsRow } from "./ui";

export const PERMISSION_ACTIONS = [
  { value: "allow", label: "允许" },
  { value: "ask", label: "询问" },
  { value: "deny", label: "拒绝" },
] as const;

const BADGE_COLORS = ["#3b78c4", "#1f7a46", "#d9a227", "#c8509a", "#2f80c9", "#2aae67"];

export function badgeColorOf(identity: string): string {
  let hash = 0;
  for (let i = 0; i < identity.length; i += 1) hash += identity.charCodeAt(i);
  return BADGE_COLORS[hash % BADGE_COLORS.length] ?? "#3b78c4";
}

export function EntityBadge({
  iconSrc,
  name,
  seed,
  fallback = "A",
  extra,
}: {
  iconSrc?: string | undefined;
  name: string;
  seed?: string | undefined;
  fallback?: string | undefined;
  extra?: ReactNode;
}) {
  return (
    <span className="computer-app">
      <span
        className="app-ic"
        style={{ background: iconSrc ? "transparent" : badgeColorOf(seed ?? name) }}
      >
        {iconSrc ? <img src={iconSrc} alt="" /> : (name[0] ?? fallback).toUpperCase()}
      </span>
      <span className="app-name" title={name}>
        {name}
      </span>
      {extra}
    </span>
  );
}

export function PermissionRuleRow({
  iconSrc,
  name,
  seed,
  fallback,
  extra,
  action,
  dimmed,
  disabled,
  removeDisabled,
  error,
  onChangeAction,
  onRemove,
}: {
  iconSrc?: string | undefined;
  name: string;
  seed?: string | undefined;
  fallback?: string | undefined;
  extra?: ReactNode;
  action: PermissionAction;
  dimmed?: boolean | undefined;
  disabled?: string | undefined;
  removeDisabled?: boolean | undefined;
  error?: string | undefined;
  onChangeAction: (action: PermissionAction) => void;
  onRemove: () => void;
}) {
  return (
    <SettingsRow
      dimmed={dimmed}
      error={error}
      label={
        <EntityBadge iconSrc={iconSrc} name={name} seed={seed} fallback={fallback} extra={extra} />
      }
    >
      <Dropdown
        label={name}
        value={action}
        options={PERMISSION_ACTIONS}
        disabled={disabled}
        onChange={(value) => {
          onChangeAction(value as PermissionAction);
        }}
      />
      <MoreMenu
        items={[
          {
            label: `移除 ${name}`,
            danger: true,
            disabled: removeDisabled,
            onSelect: onRemove,
          },
        ]}
      />
    </SettingsRow>
  );
}
