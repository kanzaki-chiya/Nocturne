import { useId, type AriaAttributes, type ReactNode, type Ref } from "react";
import { ICON_SM, Icon } from "./Icon";

export interface SettingsOpenRowProps {
  label: ReactNode;
  /** 右侧当前值（可选） */
  value?: ReactNode;
  /** 当前值使用等宽字体并单行省略 */
  mono?: boolean | undefined;
  /** 值的悬停提示（如完整路径）；存在 overrideTitle 时优先显示 overrideTitle */
  valueTitle?: string | undefined;
  /** 保存值被更高层覆盖时，值以警告色显示，悬停说明覆盖层 */
  overrideTitle?: string | undefined;
  /** 标签旁的徽标 */
  badge?: ReactNode;
  /** 行下方的说明 */
  desc?: ReactNode;
  /** 行下方的错误（红字，role=alert；位于按钮外部） */
  error?: ReactNode;
  /** 行下方的警告（警告色；位于按钮外部） */
  warning?: ReactNode;
  /** 整行变淡 */
  dimmed?: boolean | undefined;
  /** 禁用点击与键盘激活 */
  disabled?: boolean | undefined;
  /** 底层按钮 ref（例如用于锚定弹出菜单） */
  buttonRef?: Ref<HTMLButtonElement> | undefined;
  ariaHasPopup?: AriaAttributes["aria-haspopup"];
  ariaExpanded?: boolean | undefined;
  className?: string | undefined;
  onClick: () => void;
}

const show = (node: ReactNode) =>
  node !== undefined && node !== null && node !== false && node !== "";

/** 可整行点击打开详情/弹窗/目录的设置行（`.sopen-row`） */
export function SettingsOpenRow({
  label,
  value,
  mono = false,
  valueTitle,
  overrideTitle,
  badge,
  desc,
  error,
  warning,
  dimmed = false,
  disabled = false,
  buttonRef,
  ariaHasPopup,
  ariaExpanded,
  className,
  onClick,
}: SettingsOpenRowProps) {
  const labelId = useId();
  const valueId = useId();
  const hasValue = show(value);
  const hasNotes = show(desc) || show(warning) || show(error);
  const classes = [
    "sopen-row",
    dimmed ? "dimmed" : "",
    show(error) ? "bad" : "",
    disabled ? "disabled" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={classes}>
      <button
        ref={buttonRef}
        type="button"
        className="sopen-btn"
        disabled={disabled}
        aria-labelledby={labelId}
        aria-describedby={hasValue ? valueId : undefined}
        aria-haspopup={ariaHasPopup}
        aria-expanded={ariaExpanded}
        onClick={onClick}
      >
        <span className="lab-line">
          <span id={labelId} className="lab-text">
            {label}
          </span>
          {badge}
        </span>
        <span
          className={`ctl${overrideTitle ? " overridden" : ""}`}
          title={overrideTitle ?? valueTitle}
        >
          {hasValue && (
            <span id={valueId} className={mono ? "val mono ellip" : "val"}>
              {value}
            </span>
          )}
          <Icon name="right_small" size={ICON_SM} className="sopen-chev" />
        </span>
      </button>
      {hasNotes && (
        <div className="sopen-notes">
          {show(desc) && <div className="desc">{desc}</div>}
          {show(warning) && <div className="desc warn">{warning}</div>}
          {show(error) && (
            <div className="desc err" role="alert">
              {error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
