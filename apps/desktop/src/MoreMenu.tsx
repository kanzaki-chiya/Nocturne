import { Fragment, useRef, useState } from "react";

import { Menu, MenuItem, MenuSeparator } from "./Menu";
import { ICON_MD, ICON_SM, Icon, IconButton } from "./ui";

export interface MoreMenuItem {
  label: string;
  onSelect: () => void;
  disabled?: boolean | undefined;
  /** 悬停提示；禁用时同时作为禁用原因 */
  title?: string | undefined;
  danger?: boolean | undefined;
}

/**
 * 「更多」图标按钮与菜单（ADR-0141）：菜单项沿用原操作名称、禁用条件与 title；
 * 危险项用危险色且前有分隔线；选择、Esc 关闭后焦点回到「更多」按钮。
 * 没有可显示的项时不渲染按钮。
 */
export function MoreMenu({
  items,
  label = "更多",
  size = "md",
  disabled = false,
}: {
  items: readonly (MoreMenuItem | false | null | undefined)[];
  label?: string;
  size?: "sm" | "md";
  disabled?: boolean;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const list = items.filter(
    (item): item is MoreMenuItem => item !== false && item !== null && item !== undefined,
  );
  if (list.length === 0) return null;
  return (
    <>
      <IconButton
        ref={anchor}
        size={size}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          setOpen((value) => !value);
        }}
      >
        <Icon name="more" size={size === "sm" ? ICON_SM : ICON_MD} />
      </IconButton>
      {open && (
        <Menu
          anchor={anchor.current}
          align="right"
          className="more-menu"
          label={label}
          onClose={() => {
            setOpen(false);
          }}
        >
          {list.map((item, index) => (
            <Fragment key={item.label}>
              {item.danger === true && index > 0 && list[index - 1]?.danger !== true && (
                <MenuSeparator />
              )}
              <MenuItem
                label={item.label}
                danger={item.danger === true}
                {...(item.disabled === true
                  ? { disabled: item.title ?? "" }
                  : item.title !== undefined
                    ? { title: item.title }
                    : {})}
                onSelect={() => {
                  setOpen(false);
                  anchor.current?.focus();
                  item.onSelect();
                }}
              />
            </Fragment>
          ))}
        </Menu>
      )}
    </>
  );
}
