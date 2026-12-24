import { useState } from "react";
import { createPortal } from "react-dom";

import {
  isPullRequestOpen,
  type PullRequestChecks,
  type PullRequestState,
  type SessionPullRequest,
} from "@nocturne/core/protocol";

import { Menu, MenuItem, MenuSeparator } from "./Menu";
import { ICON_MD, ICON_SM, Icon, type IconName } from "./ui";
import "./pull-requests.css";

/** 概览里的 PR 行（ADR-0154）；没有 PR 时不渲染任何内容 */
export interface OverviewPullRequests {
  sessionId: string;
  items: readonly SessionPullRequest[];
  /** 会话不能归档时缺省，菜单里不出现这一项 */
  autoArchive?: boolean | undefined;
  onOpen: (url: string) => void;
  onCopy: (url: string) => void;
  onAutoArchive: (enabled: boolean) => void;
  onRemove: (url: string) => void;
}

const STATES: Record<PullRequestState, { icon: IconName; label: string }> = {
  draft: { icon: "git_pull_request", label: "草稿" },
  open: { icon: "git_pull_request", label: "未合并" },
  merged: { icon: "git_merge", label: "已合并" },
  closed: { icon: "git_pull_request_close", label: "已关闭" },
};

const CHECKS: Record<PullRequestChecks, { className: string; label: string }> = {
  pending: { className: "sp-spinner", label: "检查进行中" },
  passed: { className: "dot ok", label: "检查通过" },
  failed: { className: "dot err", label: "检查失败" },
};

/** 移除后这一行会消失：焦点交给相邻的一行，没有别的 PR 时交给「变更」 */
function focusNeighbor(anchor: HTMLElement): void {
  const row = anchor.closest(".ovpop-pr");
  const next =
    (row?.nextElementSibling ?? row?.previousElementSibling)?.querySelector("button") ??
    row?.parentElement?.previousElementSibling;
  if (next instanceof HTMLElement) next.focus();
}

export function PullRequestRows({
  items,
  autoArchive,
  onOpen,
  onCopy,
  onAutoArchive,
  onRemove,
}: Omit<OverviewPullRequests, "sessionId">) {
  /** 菜单挂在列表上而不是行里，刷新和重新排序都不会关掉它；anchor 也是关闭后焦点的去处 */
  const [menu, setMenu] = useState<{ url: string; anchor: HTMLElement }>();
  const target = menu && items.find((item) => item.url === menu.url);
  // 这个 PR 已经不在列表里：不留着状态，免得它再出现时菜单自己弹开
  if (menu && !target) setMenu(undefined);
  if (items.length === 0) return null;
  const close = () => {
    setMenu(undefined);
  };
  const choose = (action: () => void) => () => {
    close();
    menu?.anchor.focus();
    action();
  };
  return (
    <div className="ovpop-prs thin-scroll">
      {items.map((item) => {
        const state = STATES[item.state];
        const checks = item.checks && CHECKS[item.checks];
        const open = target?.url === item.url;
        return (
          <div key={item.url} className={`ovpop-pr${open ? " menu-open" : ""}`}>
            <button
              type="button"
              className="ovpop-pr-open"
              onClick={() => {
                close();
                onOpen(item.url);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                setMenu({ url: item.url, anchor: event.currentTarget });
              }}
            >
              <Icon
                name={state.icon}
                size={ICON_SM}
                className={`sp-glyph ovpop-pr-icon ${item.state}`}
                aria-label={state.label}
              />
              <span className="ovpop-pr-title" title={item.title}>
                {item.title}
              </span>
              <span className="ovpop-n ovpop-pr-n">
                <span>#{item.number}</span>
                <span className="ovpop-pr-ci">
                  {checks && (
                    <span className={checks.className} role="img" aria-label={checks.label} />
                  )}
                </span>
              </span>
            </button>
            <button
              type="button"
              className="ovpop-pr-more"
              aria-label={`${item.title} #${item.number}`}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={(event) => {
                if (open) close();
                else setMenu({ url: item.url, anchor: event.currentTarget });
              }}
            >
              <Icon name="more" size={ICON_MD} />
            </button>
          </div>
        );
      })}
      {menu &&
        target &&
        createPortal(
          <Menu anchor={menu.anchor} align="right" label={target.title} onClose={close}>
            <MenuItem
              label="在 GitHub 上打开"
              onSelect={choose(() => {
                onOpen(target.url);
              })}
            />
            <MenuItem
              label="复制链接"
              onSelect={choose(() => {
                onCopy(target.url);
              })}
            />
            <MenuSeparator />
            {autoArchive !== undefined && items.some(isPullRequestOpen) && (
              <>
                {/* icon 传 null：没有图标，但勾放在行尾 */}
                <MenuItem
                  toggle
                  checked={autoArchive}
                  icon={null}
                  label="合并或关闭时自动归档"
                  onSelect={choose(() => {
                    onAutoArchive(!autoArchive);
                  })}
                />
                <MenuSeparator />
              </>
            )}
            <MenuItem
              label="移除"
              onSelect={choose(() => {
                focusNeighbor(menu.anchor);
                onRemove(target.url);
              })}
            />
          </Menu>,
          document.body,
        )}
    </div>
  );
}
