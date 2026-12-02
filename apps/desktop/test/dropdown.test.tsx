/**
 * 自绘下拉：ARIA 关系、键盘导航（跳过不可选项）、选择即触发保存、Esc 与点外部关闭。
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Dropdown, type DropdownOption } from "../src/Dropdown";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const OPTIONS: DropdownOption[] = [
  { value: "bypass", label: "bypass", tag: "全部放行", risk: true },
  { value: "read-only", label: "read-only", tag: "只读", description: "不改文件" },
  { value: "default", label: "default", tag: "默认", description: "改文件要确认" },
  { value: "guarded", label: "guarded", disabled: "当前会话不可用" },
  { value: "smart", label: "smart", tag: "智能" },
];

function Harness({ onChange }: { onChange: (v: string) => void }) {
  const [value, setValue] = useState("default");
  return (
    <>
      <Dropdown
        label="默认权限预设"
        value={value}
        options={OPTIONS}
        onChange={(v) => {
          setValue(v);
          onChange(v);
        }}
      />
      <button type="button">外部</button>
    </>
  );
}

function activeOption(trigger: HTMLElement): HTMLElement | null {
  const id = trigger.getAttribute("aria-activedescendant");
  return id === null ? null : document.getElementById(id);
}

describe("Dropdown", () => {
  it("Tab 聚焦任意页脚的首个可聚焦按钮，Esc 返回触发器", () => {
    render(
      <Dropdown
        label="权限"
        value="default"
        options={OPTIONS}
        onChange={vi.fn()}
        footer={
          <section>
            <button disabled>不可用</button>
            <button tabIndex={-1}>跳过</button>
            <button>页脚操作</button>
          </section>
        }
      />,
    );
    const trigger = screen.getByRole("combobox");
    fireEvent.click(trigger);
    fireEvent.keyDown(trigger, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "页脚操作" }));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
  it("可搜索列表内部滚动不重新定位；页面滚动更新位置且始终限高", () => {
    render(
      <Dropdown label="模型" value="default" options={OPTIONS} onChange={vi.fn()} searchable />,
    );
    const trigger = screen.getByRole("combobox");
    let top = 100;
    const bounds = vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => ({
      top,
      bottom: top + 30,
      left: 50,
      right: 350,
      width: 300,
      height: 30,
      x: 50,
      y: top,
      toJSON: () => ({}),
    }));
    fireEvent.click(trigger);
    const list = screen.getByRole("listbox").parentElement;
    if (!list) throw new Error("缺少列表滚动容器");
    expect(list.style.maxHeight).toBe("420px");
    expect(list.style.top).toBe("136px");
    Object.defineProperty(list, "offsetHeight", { value: 420 });
    bounds.mockClear();
    fireEvent.scroll(list);
    fireEvent.scroll(screen.getAllByRole("option")[0] as HTMLElement);
    expect(bounds).not.toHaveBeenCalled();
    expect(list.style.maxHeight).toBe("420px");
    top = 80;
    fireEvent.scroll(window);
    expect(bounds).toHaveBeenCalledOnce();
    expect(list.style.top).toBe("116px");
    expect(list.style.maxHeight).toBe("420px");
  });

  it("触发器只显示当前值（说明只在列表里）；打开后 listbox/option 关系完整，危险项排在最后", () => {
    render(<Harness onChange={vi.fn()} />);
    const trigger = screen.getByRole("combobox", { name: "默认权限预设" });
    expect(trigger.textContent).toContain("default");
    expect(trigger.textContent).not.toContain("改文件要确认");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);
    expect(screen.getAllByRole("option")[1]?.textContent).toContain("改文件要确认");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const list = screen.getByRole("listbox", { name: "默认权限预设" });
    expect(trigger.getAttribute("aria-controls")).toBe(list.id);
    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.querySelector("b")?.textContent)).toEqual([
      "read-only",
      "default",
      "guarded",
      "smart",
      "bypass",
    ]);
    expect(options[4]?.className).toContain("risk");
    expect(options[4]?.className).toContain("sep");
    expect(options[1]?.getAttribute("aria-selected")).toBe("true");
    expect(options[2]?.getAttribute("aria-disabled")).toBe("true");
    // 打开时活动项是当前值
    expect(activeOption(trigger)).toBe(options[1]);
  });

  it("键盘：↓ 打开，↑↓ 移动并跳过不可选项，Home/End，Enter 选择后触发保存并收起", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "默认权限预设" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(activeOption(trigger)?.textContent).toContain("default");

    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    // guarded 不可选，被跳过
    expect(activeOption(trigger)?.textContent).toContain("smart");
    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    expect(activeOption(trigger)?.textContent).toContain("default");
    fireEvent.keyDown(trigger, { key: "End" });
    expect(activeOption(trigger)?.textContent).toContain("bypass");
    fireEvent.keyDown(trigger, { key: "Home" });
    expect(activeOption(trigger)?.textContent).toContain("read-only");

    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("read-only");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.textContent).toContain("read-only");
  });

  it("点选项触发保存；选当前值或不可选项不触发", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "默认权限预设" });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: /^guarded/ }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: /^default/ }));
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: /^smart/ }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith("smart");
  });

  it("Esc 只关下拉、焦点回到触发器，并且不再冒泡给外层", () => {
    const outer = vi.fn();
    window.addEventListener("keydown", outer);
    render(<Harness onChange={vi.fn()} />);
    const trigger = screen.getByRole("combobox", { name: "默认权限预设" });
    fireEvent.click(trigger);
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
    expect(outer).not.toHaveBeenCalled();
    window.removeEventListener("keydown", outer);
  });

  it("点外部关闭，不选择任何项", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "默认权限预设" });
    fireEvent.click(trigger);
    fireEvent.pointerDown(screen.getByRole("listbox"));
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.pointerDown(screen.getByRole("button", { name: "外部" }));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("多选：aria-multiselectable、触发器以顿号连接与空选显示「无」、选择后保持打开且键盘一致", () => {
    const onChange = vi.fn();
    const multiOptions: DropdownOption[] = [
      { value: "attention", label: "需要确认（权限、提问）", triggerLabel: "需要确认" },
      { value: "error", label: "出错停止" },
      { value: "done", label: "完成" },
    ];
    function MultiHarness() {
      const [values, setValues] = useState<string[]>(["attention", "done"]);
      return (
        <>
          <Dropdown
            label="通知内容"
            values={values}
            options={multiOptions}
            onChange={(next) => {
              setValues(next);
              onChange(next);
            }}
          />
          <button type="button">外部</button>
        </>
      );
    }
    render(<MultiHarness />);
    const trigger = screen.getByRole("combobox", { name: "通知内容" });
    expect(trigger.textContent).toBe("需要确认、完成");

    // 键盘 ↓ 打开，列表带 aria-multiselectable，选项显示完整文案
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const list = screen.getByRole("listbox", { name: "通知内容" });
    expect(list.getAttribute("aria-multiselectable")).toBe("true");
    const opts = screen.getAllByRole("option");
    expect(opts.map((o) => o.querySelector("b")?.textContent)).toEqual([
      "需要确认（权限、提问）",
      "出错停止",
      "完成",
    ]);
    expect(opts[0]?.getAttribute("aria-selected")).toBe("true");
    expect(opts[1]?.getAttribute("aria-selected")).toBe("false");
    expect(opts[2]?.getAttribute("aria-selected")).toBe("true");
    expect(activeOption(trigger)).toBe(opts[0]);

    // 空格取消第一项：列表不关闭，触发器更新
    fireEvent.keyDown(trigger, { key: " " });
    expect(onChange).toHaveBeenLastCalledWith(["done"]);
    expect(screen.getByRole("listbox")).toBeTruthy();
    expect(trigger.textContent).toBe("完成");

    // ↓ 移到「出错停止」回车勾选：列表仍不关闭
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(activeOption(trigger)).toBe(opts[1]);
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith(["error", "done"]);
    expect(screen.getByRole("listbox")).toBeTruthy();
    expect(trigger.textContent).toBe("出错停止、完成");

    // 鼠标依次取消其余两项：都未选时显示「无」，列表仍打开
    fireEvent.click(screen.getByRole("option", { name: /出错停止/ }));
    fireEvent.click(screen.getByRole("option", { name: /完成/ }));
    expect(onChange).toHaveBeenLastCalledWith([]);
    expect(trigger.textContent).toBe("无");
    expect(screen.getByRole("listbox")).toBeTruthy();

    // Esc 关闭并焦点回到触发器
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("打开列表的初始高亮：单选保留选中项（即便禁用），多选跳过禁用项", () => {
    const opts: DropdownOption[] = [
      { value: "a", label: "选项 A", disabled: "不可用" },
      { value: "b", label: "选项 B" },
    ];
    const single = render(<Dropdown label="单选" value="a" options={opts} onChange={vi.fn()} />);
    const singleTrigger = screen.getByRole("combobox", { name: "单选" });
    fireEvent.click(singleTrigger);
    expect(activeOption(singleTrigger)).toBe(screen.getAllByRole("option")[0]);
    single.unmount();

    render(<Dropdown label="多选" values={["a"]} options={opts} onChange={vi.fn()} />);
    const multiTrigger = screen.getByRole("combobox", { name: "多选" });
    fireEvent.click(multiTrigger);
    expect(activeOption(multiTrigger)).toBe(screen.getAllByRole("option")[1]);
  });
});
