// ADR-0155 §6：在假的页面上执行外壳传给 Runtime.callFunctionOn 的同一段函数。
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const source = readFileSync(
  new URL("../../apps/desktop/src-tauri/src/agent_browser/user.rs", import.meta.url),
  "utf8",
);
const classify = runInNewContext(
  "(" + source.match(/const CLASSIFY: &str = r#"([\s\S]*?)"#;/)[1] + ")",
);

function page(base, cross = false) {
  const ShadowRoot = function () {
    return undefined;
  };
  const MouseEvent = function () {
    return undefined;
  };
  const KeyboardEvent = function () {
    return undefined;
  };
  const w = {
    ShadowRoot,
    MouseEvent,
    KeyboardEvent,
    location: { origin: "https://a.test" },
  };
  w.top = cross ? { location: { origin: "https://b.test" } } : w;
  const doc = {
    defaultView: w,
    URL: "https://a.test/",
    querySelector: () => (base ? node("base", { target: base }) : null),
  };
  function node(localName, attrs = {}, parentElement = null) {
    return {
      localName,
      nodeType: 1,
      ownerDocument: doc,
      parentElement,
      hasAttribute: (k) => Object.hasOwn(attrs, k),
      getAttribute: (k) => attrs[k] ?? null,
      ...attrs,
    };
  }
  return { node, w };
}

it.each([undefined, "", "_self", "_parent", "_top", "frame", "_blank", "_BLANK"])(
  "链接和表单的目标 %s",
  (target) => {
    const { node } = page();
    const attrs = target === undefined ? {} : { target };
    const form = node("form", attrs);
    const expected = target?.toLowerCase() === "_blank" ? "ctrl" : "plain";
    for (const mode of ["click", "enter"]) {
      for (const element of [
        node("a", { href: "/b", ...attrs }),
        node("button", { form }),
        node("input", { form, type: "submit" }),
      ]) {
        expect(classify.call(element, mode, false).kind).toBe(expected);
      }
    }
    expect(classify.call(node("input", { form, type: "password" }), "enter", false).kind).toBe(
      expected,
    );
  },
);

it("目标按元素、表单和 base 的顺序取，穿过开放的 Shadow DOM 和 label", () => {
  const { node, w } = page("_blank");
  const form = node("form", { target: "named" });
  const submit = node("button", { form });
  const child = node("span");
  child.parentNode = Object.assign(new w.ShadowRoot(), { host: submit });
  const click = (e) => classify.call(e, "click", false).kind;
  expect(click(child)).toBe("plain");
  expect(click(node("span", {}, node("label", { control: submit })))).toBe("plain");
  expect(click(node("button", { form, formtarget: "_blank" }))).toBe("ctrl");
  expect(click(node("a", { href: "/b" }))).toBe("ctrl");
  expect(click(node("a", { href: "/b", target: "" }))).toBe("plain");
  expect(click(node("iframe"))).toBe("plain");
  expect(click(page(null, true).node("button"))).toBe("plain");
  expect(click(node("div"))).toBe("ctrl");
  expect(click({ ownerDocument: child.ownerDocument })).toBe("plain");
  for (const [el, kind] of [
    [node("input", { type: "text" }), "ctrl"],
    [node("textarea"), "plain"],
    [node("div"), "plain"],
    [node("button", { type: "button" }), "ctrl"],
  ])
    expect(classify.call(el, "enter", false).kind).toBe(kind);
});

it("只在最小化时为普通新标签链接申请代开", () => {
  const { node } = page();
  const link = (attrs) =>
    node("a", { href: "https://a.test/b", target: "_blank", protocol: "https:", ...attrs });
  expect(classify.call(link(), "click", false).kind).toBe("ctrl");
  expect(classify.call(link(), "click", true).kind).toBe("own");
  for (const attrs of [
    { ping: "/p" },
    { download: "" },
    { rel: "opener" },
    { protocol: "mailto:" },
  ])
    expect(classify.call(link(attrs), "click", true).kind).toBe("ctrl");
});
