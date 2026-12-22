/**
 * 对话页上的形象和名称按钮（ADR-0147 修订第 6 节）：平时浮在顶部正中，消息从下面滚过；
 * 用户还没发过消息时放大排在最前面。点它打开右侧面板。
 */
import type { AssistantAvatar } from "@nocturne/core/protocol";

import type { AssistantMood } from "./assistant-avatar";
import { AssistantFigure } from "./AssistantFigure";
import { Icon, ICON_SM } from "./ui";
import "./assistant-page.css";

export function AssistantFace({
  avatar,
  image,
  name,
  mood,
  large = false,
  onOpen,
}: {
  avatar: AssistantAvatar | undefined;
  image: string | undefined;
  name: string;
  mood: AssistantMood;
  large?: boolean;
  /** 助理还没建好时没有面板可开 */
  onOpen: (() => void) | undefined;
}) {
  return (
    <div className={`assistant-face${large ? " large" : ""}`}>
      <span className="assistant-face-pic" onClick={onOpen}>
        <AssistantFigure avatar={avatar} image={image} mood={mood} size={large ? 104 : 56} />
      </span>
      <button
        type="button"
        className="assistant-name"
        title={name}
        disabled={onOpen === undefined}
        onClick={onOpen}
      >
        <span>{name}</span>
        <Icon name="right_small" size={ICON_SM} />
      </button>
    </div>
  );
}
