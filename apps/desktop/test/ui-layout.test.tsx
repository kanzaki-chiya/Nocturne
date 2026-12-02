import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { settingOverrideTitle } from "../src/setting-source";
import {
  DataTable,
  DetailHeader,
  EmptyState,
  Field,
  Form,
  FormFooter,
  Icon,
  ListGroup,
  ListItem,
  MasterDetail,
  PageHeader,
  SettingsGroup,
  SettingsListRow,
  SettingsOpenRow,
  SettingsRow,
  Switch,
} from "../src/ui";

afterEach(() => {
  cleanup();
});

describe("设置页骨架组件 (src/ui)", () => {
  it("PageHeader：标题为一级标题，页级操作在页头里", () => {
    render(<PageHeader title="MCP" actions={<button type="button">添加服务器</button>} />);
    const header = screen.getByRole("banner");
    expect(within(header).getByRole("heading", { level: 1, name: "MCP" })).toBeTruthy();
    expect(within(header).getByRole("button", { name: "添加服务器" })).toBeTruthy();
  });

  it("PageHeader：支持 crumb 面包屑返回按钮与 extra", () => {
    const onBack = vi.fn();
    render(
      <PageHeader
        crumb={{ parent: "子代理", onBack }}
        title="deep"
        extra={<span className="badge">只读</span>}
      />,
    );
    const header = screen.getByRole("banner");
    const back = within(header).getByRole("button", { name: "子代理" });
    expect(back.className).toBe("crumb");
    expect(header.querySelector(".sep")?.textContent).toBe("›");
    expect(header.querySelector(".cur")?.textContent).toBe("deep");
    expect(within(header).getByText("只读")).toBeTruthy();
    fireEvent.click(back);
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("SettingsListRow：点击文字或空白区打开，操作开关（含禁用）不打开", () => {
    const onOpen = vi.fn();
    const onToggle = vi.fn();
    const { container, rerender } = render(
      <SettingsListRow
        name="deep"
        mono
        badge={<span className="badge">claude-opus</span>}
        description="长任务"
        descriptionMono
        status={<span>可用</span>}
        toggle={<Switch aria-label="启用 deep" checked onChange={onToggle} />}
        onOpen={onOpen}
      />,
    );
    const row = container.querySelector(".slist-row") as HTMLElement;
    expect(row.classList.contains("off")).toBe(false);
    expect(row.querySelector(".slist-name")?.classList.contains("mono")).toBe(true);
    expect(row.querySelector(".slist-desc")?.classList.contains("mono")).toBe(true);
    // 点击文字按钮打开
    fireEvent.click(screen.getByRole("button", { name: /deep/ }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    // 点击右侧状态/空白区打开
    fireEvent.click(screen.getByText("可用"));
    expect(onOpen).toHaveBeenCalledTimes(2);
    // 点击开关只切换不打开
    const sw = screen.getByRole("switch", { name: "启用 deep" });
    fireEvent.click(sw);
    expect(onToggle).toHaveBeenCalledWith(false);
    expect(onOpen).toHaveBeenCalledTimes(2);
    // 禁用开关区域点击也不打开，disabled 时名称带 off 类
    rerender(
      <SettingsListRow
        name="deep"
        disabled
        toggle={<Switch aria-label="启用 deep" checked={false} disabled onChange={onToggle} />}
        onOpen={onOpen}
      />,
    );
    expect(container.querySelector(".slist-row")?.classList.contains("off")).toBe(true);
    fireEvent.click(container.querySelector(".slist-toggle") as HTMLElement);
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it("Icon more 与 settings-subpage-form / settings-form-wide 样式就绪", () => {
    const { container } = render(<Icon name="more" />);
    expect(container.querySelector("svg path")?.getAttribute("d")).toBeTruthy();
    const cssPath = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "ui.css");
    const css = readFileSync(cssPath, "utf8");
    expect(css).toContain(".settings-subpage-form");
    expect(css).toContain(".settings-form-wide");
    expect(css).toContain(".slist-row");
  });

  it("SettingsGroup：标题带计数与右侧操作；默认包卡片，plain 不包；无标题时不渲染标题行", () => {
    const { container, rerender } = render(
      <SettingsGroup title="已配置" count={2} action={<button type="button">全部撤销</button>}>
        <span>内容</span>
      </SettingsGroup>,
    );
    const group = screen.getByRole("region", { name: "已配置 · 2" });
    expect(within(group).getByRole("heading", { level: 2 }).textContent).toBe("已配置 · 2");
    expect(within(group).getByRole("button", { name: "全部撤销" })).toBeTruthy();
    expect(screen.getByText("内容").parentElement?.className).toBe("card");

    rerender(
      <SettingsGroup title="项目授权" plain>
        <span>内容</span>
      </SettingsGroup>,
    );
    expect(screen.getByText("内容").parentElement?.tagName).toBe("SECTION");

    rerender(
      <SettingsGroup>
        <span>内容</span>
      </SettingsGroup>,
    );
    expect(container.querySelector("h2")).toBeNull();
  });

  it("SettingsRow：标签、说明、覆盖警告、徽标与右侧控件；错误为 alert", () => {
    render(
      <SettingsRow
        label="默认权限预设"
        overrideTitle="被覆盖"
        badge={<span>只读</span>}
        desc="换位置后，旧位置的对话仍显示在「对话」里"
        error="保存失败"
      >
        <button type="button">编辑</button>
      </SettingsRow>,
    );
    expect(screen.getByText("默认权限预设")).toBeTruthy();
    expect(screen.getByRole("button", { name: "编辑" }).parentElement?.title).toBe("被覆盖");
    expect(screen.getByText("只读")).toBeTruthy();
    expect(screen.getByText("换位置后，旧位置的对话仍显示在「对话」里")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("保存失败");
    expect(screen.getByRole("button", { name: "编辑" })).toBeTruthy();
  });

  it("SettingsRow：labelFor 让输入框获得可访问名称", () => {
    render(
      <SettingsRow label="提醒触发时长" labelFor="th">
        <input id="th" className="input sm-w" />
      </SettingsRow>,
    );
    expect(screen.getByRole("textbox", { name: "提醒触发时长" })).toBeTruthy();
  });

  it("SettingsRow：无覆盖时无警告；覆盖时只在值上给 warning class 与 title", () => {
    const { container, rerender } = render(
      <SettingsRow label="模型">
        <span className="val">m1</span>
      </SettingsRow>,
    );
    expect(container.querySelector(".overridden")).toBeNull();
    expect(screen.getByText("m1").parentElement?.title).toBe("");
    rerender(
      <SettingsRow label="模型" overrideTitle="被覆盖">
        <span className="val">m1</span>
      </SettingsRow>,
    );
    const value = screen.getByText("m1").parentElement;
    expect(value?.className).toBe("ctl overridden");
    expect(value?.title).toBe("被覆盖");
    expect(screen.getByText("模型").getAttribute("title")).toBeNull();
    expect(container.textContent).not.toMatch(/\.json|被覆盖/);
  });

  it("MasterDetail：左栏为导航，分组带计数，条目选中为 aria-current，详情区有标题与操作", () => {
    const onPick = vi.fn();
    render(
      <MasterDetail
        listLabel="服务商列表"
        list={
          <ListGroup title="已配置" count={2}>
            <ListItem label="openrouter" mono dot="ok" selected meta="当前" />
            <ListItem label="lab-vllm" mono dot="" off meta="已停用" onClick={onPick} />
          </ListGroup>
        }
        listFoot={<button type="button">添加服务商</button>}
      >
        <DetailHeader title="openrouter" mono actions={<button type="button">编辑</button>} />
      </MasterDetail>,
    );
    const nav = screen.getByRole("navigation", { name: "服务商列表" });
    expect(within(nav).getByText("已配置 · 2")).toBeTruthy();
    const current = within(nav).getByRole("button", { name: /openrouter/ });
    expect(current.getAttribute("aria-current")).toBe("true");
    const other = within(nav).getByRole("button", { name: /lab-vllm/ });
    expect(other.getAttribute("aria-current")).toBeNull();
    fireEvent.click(other);
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(within(nav).getByRole("button", { name: "添加服务商" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "openrouter" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "编辑" })).toBeTruthy();
  });

  it("MasterDetail framed 变体：外包 .md-frame，主容器带 .md.framed，不改变导航与详情结构", () => {
    const { container, rerender } = render(
      <MasterDetail
        framed
        listLabel="服务商列表"
        list={
          <ListGroup title="已配置" count={1}>
            <ListItem label="openrouter" mono selected />
          </ListGroup>
        }
        listFoot={<span>目录预算</span>}
      >
        <DetailHeader title="openrouter" mono />
      </MasterDetail>,
    );
    const frame = container.querySelector(".md-frame");
    expect(frame).not.toBeNull();
    const md = frame?.querySelector(":scope > .md.framed");
    expect(md).not.toBeNull();
    expect(md?.querySelector(":scope > nav.md-list .foot")?.textContent).toBe("目录预算");
    expect(md?.querySelector(":scope > .md-detail > .inner h2")?.textContent).toBe("openrouter");

    rerender(
      <MasterDetail listLabel="任务" list={<ListItem label="daily" />}>
        <DetailHeader title="daily" />
      </MasterDetail>,
    );
    expect(container.querySelector(".md-frame")).toBeNull();
    expect(container.querySelector(".md.framed")).toBeNull();
    expect(container.querySelector(".md")).not.toBeNull();
  });

  it("ListItem：长名字单行省略并提供完整 title，名字和右侧内容允许收缩", () => {
    render(
      <ListItem
        label="enterprise-customer-portal"
        mono
        dot="warn"
        badge={<span className="badge">只读</span>}
        meta="0 项授权 · 没有项目配置 · 额外长说明文字"
      />,
    );
    const btn = screen.getByRole("button", { name: /enterprise-customer-portal/ });
    const nameEl = btn.querySelector(".name.trunc.mono");
    const badgeEl = btn.querySelector(".badge");
    const metaEl = btn.querySelector(".meta");
    expect(nameEl?.textContent).toBe("enterprise-customer-portal");
    expect(nameEl?.getAttribute("title")).toBe("enterprise-customer-portal");
    expect(badgeEl?.textContent).toBe("只读");
    expect(metaEl?.textContent).toBe("0 项授权 · 没有项目配置 · 额外长说明文字");

    const cssPath = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "ui.css");
    const css = readFileSync(cssPath, "utf8");
    const nameRule = /\.nav-item\s+\.trunc\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    const shrinkRule =
      /\.nav-item\s+\.badge,\s*\.nav-item\s+\.meta\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(nameRule).toContain("flex: 1 1 auto");
    expect(nameRule).toContain("white-space: nowrap");
    expect(nameRule).toContain("text-overflow: ellipsis");
    expect(shrinkRule).toContain("flex-shrink: 1");
    expect(shrinkRule).toContain("min-width: 0");
  });

  it("ListItem：传入 icon 时 icon 在名字左边、圆点移到最右边；不传保持圆点前置", () => {
    const { rerender } = render(
      <ListItem
        icon={<span data-testid="prov-ic" />}
        label="openrouter"
        mono
        dot="ok"
        meta="2 个模型"
      />,
    );
    const btn = screen.getByRole("button", { name: /openrouter/ });
    const children = Array.from(btn.children);
    expect(children[0]?.getAttribute("data-testid")).toBe("prov-ic");
    expect(children[1]?.classList.contains("name")).toBe(true);
    expect(children.at(-1)?.classList.contains("dot")).toBe(true);

    rerender(<ListItem label="openrouter" mono dot="ok" meta="2 个模型" />);
    const plainBtn = screen.getByRole("button", { name: /openrouter/ });
    const plainChildren = Array.from(plainBtn.children);
    expect(plainChildren[0]?.classList.contains("dot")).toBe(true);
    expect(plainChildren[1]?.classList.contains("name")).toBe(true);
    expect(plainChildren.at(-1)?.classList.contains("meta")).toBe(true);
  });

  it("ListItem：传 icon 时按钮带 has-icon 且 meta/badge 不收缩；不传 icon 的条目不受影响", () => {
    const { rerender } = render(
      <ListItem
        icon={<span data-testid="prov-ic" />}
        label="very-long-custom-gateway-provider-identifier"
        mono
        dot="warn"
        badge={<span className="badge accent">当前</span>}
        meta="已失效"
      />,
    );
    const iconBtn = screen.getByRole("button", {
      name: /very-long-custom-gateway-provider-identifier/,
    });
    expect(iconBtn.classList.contains("has-icon")).toBe(true);
    expect(iconBtn.querySelector(".meta")?.textContent).toBe("已失效");

    rerender(
      <ListItem
        label="very-long-custom-gateway-provider-identifier"
        mono
        dot="warn"
        badge={<span className="badge accent">当前</span>}
        meta="0 项授权 · 没有项目配置"
      />,
    );
    const plainBtn = screen.getByRole("button", {
      name: /very-long-custom-gateway-provider-identifier/,
    });
    expect(plainBtn.classList.contains("has-icon")).toBe(false);

    const cssPath = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "ui.css");
    const css = readFileSync(cssPath, "utf8");
    const defaultShrinkRule =
      /\.nav-item\s+\.badge,\s*\.nav-item\s+\.meta\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    const iconNoShrinkRule =
      /\.nav-item\.has-icon\s+\.badge,\s*\.nav-item\.has-icon\s+\.meta\s*\{([^}]*)\}/.exec(
        css,
      )?.[1] ?? "";
    expect(defaultShrinkRule).toContain("flex-shrink: 1");
    expect(iconNoShrinkRule).toContain("flex-shrink: 0");
  });

  it("DataTable：表头为 columnheader，数字列右对齐", () => {
    render(
      <DataTable
        aria-label="按模型用量"
        columns={[
          { key: "m", header: "模型", mono: true, render: (r: { m: string; n: number }) => r.m },
          { key: "n", header: "tokens", numeric: true, render: (r) => r.n },
        ]}
        rows={[
          { m: "a", n: 12 },
          { m: "b", n: 3 },
        ]}
        rowKey={(r) => r.m}
      />,
    );
    const table = screen.getByRole("table", { name: "按模型用量" });
    const headers = within(table).getAllByRole("columnheader");
    expect(headers.map((h) => h.textContent)).toEqual(["模型", "tokens"]);
    expect(headers[1]?.className).toBe("r");
    const cell = within(table).getByRole("cell", { name: "12" });
    expect(cell.className).toBe("r");
    expect(within(table).getAllByRole("row")).toHaveLength(3);
  });

  it("Field / Form / FormFooter：标签关联输入框，说明在下，底部状态在左、按钮在右", () => {
    const onSubmit = vi.fn((e: { preventDefault: () => void }) => {
      e.preventDefault();
    });
    render(
      <Form aria-label="添加 MCP 服务器" onSubmit={onSubmit}>
        <Field label="名称" htmlFor="m-name" desc="模型看到的工具前缀，创建后不能改">
          <input id="m-name" className="input lg mono" />
        </Field>
        <Field label="类型" error="必填">
          <span>seg</span>
        </Field>
        <FormFooter reason="测试通过">
          <button type="button">取消</button>
          <button type="submit">保存</button>
        </FormFooter>
      </Form>,
    );
    const form = screen.getByRole("form", { name: "添加 MCP 服务器" });
    expect(within(form).getByRole("textbox", { name: "名称" })).toBeTruthy();
    expect(within(form).getByText("模型看到的工具前缀，创建后不能改")).toBeTruthy();
    expect(within(form).getByRole("alert").textContent).toBe("必填");
    const foot = within(form).getByText("测试通过").parentElement;
    expect(foot?.className).toBe("form-foot");
    expect(Array.from(foot?.children ?? []).map((n) => n.textContent)).toEqual([
      "测试通过",
      "取消",
      "保存",
    ]);
    fireEvent.click(within(form).getByRole("button", { name: "保存" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("EmptyState：整页与行内两种", () => {
    const { rerender } = render(
      <EmptyState action={<button type="button">添加服务器</button>}>还没有 MCP 服务器</EmptyState>,
    );
    expect(screen.getByText("还没有 MCP 服务器").parentElement?.className).toBe("empty");
    expect(screen.getByRole("button", { name: "添加服务器" })).toBeTruthy();

    rerender(<EmptyState inline>还没有项目授权</EmptyState>);
    expect(screen.getByText("还没有项目授权").className).toBe("inline-empty");
  });

  it("SettingsOpenRow：底层为 button，名称为标签且值可供读屏读取，支持禁用与按钮外错误/警告", () => {
    const onClick = vi.fn();
    const { container, rerender } = render(
      <SettingsOpenRow
        label="安全审查"
        value="关闭"
        overrideTitle="保存的值被更高层覆盖"
        warning="需要注意"
        error="保存失败"
        onClick={onClick}
      />,
    );
    const btn = screen.getByRole("button", { name: "安全审查" });
    expect(btn.tagName).toBe("BUTTON");
    // 值通过 aria-describedby 可被读屏读到
    const describedBy = btn.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy ?? "")?.textContent).toBe("关闭");
    // 覆盖警告样式与 title
    const ctl = btn.querySelector(".ctl");
    expect(ctl?.classList.contains("overridden")).toBe(true);
    expect(ctl?.getAttribute("title")).toBe("保存的值被更高层覆盖");
    // 错误与警告在按钮外部
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe("保存失败");
    expect(btn.contains(alert)).toBe(false);
    const warn = screen.getByText("需要注意");
    expect(btn.contains(warn)).toBe(false);
    expect(container.querySelector(".sopen-row")?.classList.contains("bad")).toBe(true);
    // 点击与键盘聚焦
    btn.focus();
    expect(document.activeElement).toBe(btn);
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);

    // 禁用态不触发
    rerender(<SettingsOpenRow label="普通对话工作区" value="未就绪" disabled onClick={onClick} />);
    const disabledBtn = screen.getByRole("button", { name: "普通对话工作区" });
    expect((disabledBtn as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(disabledBtn);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe("覆盖警告规则 (setting-source)", () => {
  it("默认值不显示标记", () => {
    expect(settingOverrideTitle({ source: "default", overridden: false })).toBeUndefined();
    expect(settingOverrideTitle(undefined)).toBeUndefined();
  });

  it("来自配置文件但未被覆盖时不显示来源", () => {
    expect(settingOverrideTitle({ source: "user", overridden: false })).toBeUndefined();
    expect(settingOverrideTitle({ source: "settings", overridden: false })).toBeUndefined();
  });

  it("被更高层覆盖时为 warn，并在 title 写明覆盖它的那一层", () => {
    const title = settingOverrideTitle({ source: "magpie", overridden: true });
    expect(title).toBe("保存的值被更高层（magpie.json）覆盖，改了也不生效");
    const { container } = render(
      <SettingsRow label="压缩阈值" overrideTitle={title}>
        <span className="val">400k</span>
      </SettingsRow>,
    );
    const el = screen.getByText("400k").parentElement;
    expect(el?.className).toBe("ctl overridden");
    expect(el?.getAttribute("title")).toContain("magpie.json");
    expect(container.textContent).not.toContain(".json");
    expect(container.querySelector(".marker")).toBeNull();
  });
});
