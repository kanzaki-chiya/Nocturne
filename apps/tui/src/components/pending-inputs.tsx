/**
 * 待发输入（ADR-0070 §6）：输入框上方逐条显示还没发出的插话与排队输入。
 * ↑/↓ 选中（输入框为空时），Alt+E 编辑、Alt+X 撤回、Alt+T 切换、Alt+R 继续发送。
 */
import { Box, Text } from "ink";
import stringWidth from "string-width";

import { truncateLine } from "../format.js";
import { workModeDisplayText, type PendingInputItem } from "@nocturne/core/protocol";
import { useTheme } from "../theme.js";

const MAX_ITEMS = 3;
/** 作品发来的消息每组一行（ADR-0151），最多显示的行数 */
const MAX_WAKE_LINES = 4;

/** 首条之外多占的行数：只有作品发来的消息保留换行 */
export function pendingExtraRows(items: readonly PendingInputItem[]): number {
  return items
    .slice(0, MAX_ITEMS)
    .reduce((sum, item) => sum + (wakeLines(item)?.length ?? 1) - 1, 0);
}

function wakeLines(item: PendingInputItem): string[] | undefined {
  if (item.openArtifactWake === undefined) return undefined;
  const lines = item.text.split(/\r?\n/u);
  return lines.length > MAX_WAKE_LINES
    ? [...lines.slice(0, MAX_WAKE_LINES - 1), `${lines[MAX_WAKE_LINES - 1] ?? ""} …`]
    : lines;
}

export function pendingPanelRows(items: number, paused: boolean, extra = 0): number {
  if (items === 0) return 0;
  // 标题/提示占一行，条目最多 3 条，超出的折成「还有 N 条」
  return (paused ? 1 : 0) + Math.min(items, MAX_ITEMS) + extra + 1;
}

export function PendingInputsPanel({
  items,
  paused,
  selected,
  editing,
  width,
  height,
}: {
  items: readonly PendingInputItem[];
  paused: boolean;
  /** 选中下标（Alt+E/X/T 作用于它） */
  selected: number;
  /** 正在编辑的条目 id */
  editing?: string | undefined;
  width: number;
  height: number;
}): React.JSX.Element {
  const theme = useTheme();
  const rows: React.JSX.Element[] = [];
  let used = 0;
  if (paused && used < height) {
    rows.push(
      <Text key="paused" color={theme.warning} wrap="truncate">
        {"已暂停  Alt+R 继续发送"}
      </Text>,
    );
    used += 1;
  }
  const show = Math.min(items.length, MAX_ITEMS, Math.max(0, height - used - 1));
  let spare = Math.max(0, height - used - 1 - show);
  for (let i = 0; i < show; i += 1) {
    const item = items[i];
    if (item === undefined) continue;
    const active = i === selected;
    const label =
      item.mode === "shell"
        ? `后台任务 · ${truncateLine(item.shellName ?? "", Math.max(1, width - 30), "…")} · 等待送达`
        : item.mode === "subagent"
          ? "子代理结果 · 等待送达"
          : item.mode === "compact"
            ? "压缩"
            : item.mode === "steer"
              ? "插话"
              : "排队";
    const attachments = item.attachments > 0 ? `  ${item.attachments} 张图` : "";
    const hint = active ? `  ${item.id === editing ? "编辑中" : ""}` : "";
    const prefix = `${active ? "›" : " "} ${i + 1} ${label} `;
    const tail = `${attachments}${hint}`;
    const lines = wakeLines(item);
    const more = lines?.slice(1, 1 + spare) ?? [];
    spare -= more.length;
    const text = truncateLine(
      item.mode === "subagent" || item.mode === "shell"
        ? ""
        : (lines?.[0] ??
            workModeDisplayText(
              item.text,
              item.workMode ? { name: item.workMode } : undefined,
            ).replace(/\n/gu, " ")),
      Math.max(4, width - prefix.length - tail.length - 1),
      "…",
    );
    rows.push(
      <Text key={item.id} {...(active ? { color: theme.accent } : {})} wrap="truncate">
        {prefix}
        {text}
        {tail}
      </Text>,
      ...more.map((line, index) => (
        <Text
          key={`${item.id}:${index}`}
          {...(active ? { color: theme.accent } : {})}
          wrap="truncate"
        >
          {" ".repeat(stringWidth(prefix))}
          {truncateLine(line, Math.max(4, width - stringWidth(prefix) - 1), "…")}
        </Text>
      )),
    );
    used += 1 + more.length;
  }
  if (items.length > show && used < height) {
    rows.push(
      <Text key="more" dimColor wrap="truncate">
        {`… 还有 ${items.length - show} 条`}
      </Text>,
    );
    used += 1;
  }
  if (used < height) {
    rows.push(
      <Text key="keys" dimColor wrap="truncate">
        {/* 子代理结果与压缩只能撤回（ADR-0073 §3、ADR-0123 修订） */}
        {items[selected]?.mode === "subagent" ||
        items[selected]?.mode === "shell" ||
        items[selected]?.mode === "compact"
          ? "Alt+X 撤回"
          : "Alt+E 编辑  Alt+X 撤回  Alt+T 切换插话/排队"}
      </Text>,
    );
  }
  return (
    <Box flexDirection="column" height={height}>
      {rows}
    </Box>
  );
}
