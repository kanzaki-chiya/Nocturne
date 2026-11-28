export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean | undefined;
  /** 忙碌态（如异步启停进行中）：置 aria-busy 并加 busy 类，视觉样式由使用方 CSS 定义 */
  busy?: boolean | undefined;
  id?: string | undefined;
  title?: string | undefined;
  className?: string | undefined;
  "aria-label"?: string | undefined;
  "aria-labelledby"?: string | undefined;
  "aria-describedby"?: string | undefined;
}

export function Switch({
  checked,
  onChange,
  disabled,
  busy,
  id,
  title,
  className,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledby,
  "aria-describedby": ariaDescribedby,
}: SwitchProps) {
  const classes = ["switch", busy === true ? "busy" : undefined, className]
    .filter(Boolean)
    .join(" ");
  return (
    <button
      type="button"
      role="switch"
      id={id}
      className={classes}
      aria-checked={checked}
      aria-busy={busy === true ? true : undefined}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledby}
      aria-describedby={ariaDescribedby}
      disabled={disabled}
      title={title}
      onClick={() => {
        if (disabled) return;
        onChange(!checked);
      }}
    />
  );
}
