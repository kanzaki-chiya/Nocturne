import { Fragment, useRef, useState } from "react";

import { Menu, MenuItem, MenuSeparator } from "./Menu";
import { ICON_MD, ICON_SM, Icon, IconButton } from "./ui";
import "./pages.css";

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
 * 菜单里的操作仍在进行时传 busy（原按钮的进行中文字）：图标换成转圈，aria-busy，title 为该文字；
 * 刚完成且原按钮有完成文字时传 done：图标换成勾，title 为该文字。两种状态下按钮都不禁用，aria-label 不变。
 */
export function MoreMenu({
  items,
  label = "更多",
  size = "md",
  disabled = false,
  busy,
  done,
}: {
  items: readonly (MoreMenuItem | false | null | undefined)[];
  label?: string;
  size?: "sm" | "md";
  disabled?: boolean;
  busy?: string | undefined;
  done?: string | undefined;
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
        aria-busy={busy !== undefined ? true : undefined}
        title={busy ?? done}
        disabled={disabled}
        onClick={() => {
          setOpen((value) => !value);
        }}
      >
        {busy !== undefined ? (
          <span className="spin" aria-hidden="true" />
        ) : (
          <Icon
            name={done !== undefined ? "check" : "more"}
            size={size === "sm" ? ICON_SM : ICON_MD}
          />
        )}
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
