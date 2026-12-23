/**
 * 方案页与核对页（ADR-0151）：两种页面共用一套代码，作为 index.html 随作品写入。
 * 数据在旁边的 choices.json，方案在 options/，提交记录在 submission.json。
 * 颜色、字号和圆角取自 apps/desktop/src/tokens.css；作品要能脱离 Nocturne 打开，所以写成字面值。
 */

const STYLE = String.raw`
:root {
  color-scheme: light;
  --a-bg: #ffffff;
  --a-panel: #ffffff;
  --a-raised: #f4f4f5;
  --a-text: #0d0d10;
  --a-secondary: #55555c;
  --a-muted: #75757d;
  --a-faint: #a6a6ad;
  --a-accent: #416195;
  --a-on-accent: #ffffff;
  --a-accent-subtle: #eceff4;
  --a-focus-ring: rgba(65, 97, 149, 0.28);
  --a-error: #b02f3c;
  --a-border: #ececef;
  --a-border-strong: #dcdce0;
  --a-ctl-border: #e4e4e8;
  --a-seg-on: #ffffff;
  --a-btn-hover: #2a2a2d;
  --a-overlay: rgba(24, 22, 40, 0.28);
  --shadow-popover: 0 8px 24px rgba(28, 24, 52, 0.12), 0 1px 2px rgba(28, 24, 52, 0.06);
  --shadow-dialog: 0 20px 48px rgba(28, 24, 52, 0.18);
  --shadow-seg: 0 1px 2px rgba(20, 20, 24, 0.1);
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --a-bg: #0b0b0d;
    --a-panel: #141417;
    --a-raised: #1a1a1f;
    --a-text: #ededef;
    --a-secondary: #a0a0a8;
    --a-muted: #7a7a83;
    --a-faint: #55555d;
    --a-accent: #96b5da;
    --a-on-accent: #101826;
    --a-accent-subtle: #232830;
    --a-focus-ring: rgba(150, 181, 218, 0.32);
    --a-error: #e8919a;
    --a-border: #1f1f24;
    --a-border-strong: #2c2c33;
    --a-ctl-border: #27272d;
    --a-seg-on: #34343b;
    --a-btn-hover: #d2d2d4;
    --a-overlay: rgba(4, 4, 10, 0.56);
    --shadow-popover: 0 10px 28px rgba(0, 0, 0, 0.42);
    --shadow-dialog: 0 24px 64px rgba(0, 0, 0, 0.55);
    --shadow-seg: 0 1px 2px rgba(0, 0, 0, 0.35);
  }
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body { height: 100%; }
body {
  margin: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  font: 13px/1.5 "Inter Variable", "Noto Sans SC", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif;
  color: var(--a-text);
  background: var(--a-bg);
}
button, input, textarea { font: inherit; color: inherit; }
button { padding: 0; border: 0; background: none; cursor: pointer; }
button:disabled, input:disabled { cursor: default; }
:focus-visible { outline: 3px solid var(--a-focus-ring); outline-offset: 1px; }
main {
  flex: 1;
  min-height: 0;
  overflow: hidden auto;
  padding: 26px 28px;
  display: flex;
  flex-direction: column;
  gap: 32px;
}
main > section { flex: none; min-width: 0; }
h2 { margin: 0 0 12px; font-size: 16px; font-weight: 600; line-height: 1.3; overflow-wrap: anywhere; }
.items { display: grid; gap: 16px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr)); }
.pair .items { gap: 18px; }
.item { min-width: 0; }
.done .options .item:not(.on) { opacity: 0.42; }
.side { margin: 0 0 8px; font-size: 12px; color: var(--a-muted); }
.pv {
  position: relative;
  max-width: 100%;
  border-radius: 12px;
  overflow: hidden;
  background: #ffffff;
  box-shadow: 0 0 0 1px var(--a-border-strong);
}
.on > .pv { box-shadow: 0 0 0 2px var(--a-accent); }
.pv iframe { position: absolute; top: 0; left: 0; border: 0; transform-origin: 0 0; color-scheme: light; }
.pv img { display: block; width: 100%; height: 100%; object-fit: contain; object-position: top; }
.pv [inert] { position: absolute; inset: 0; pointer-events: none; }
.open { position: absolute; inset: 0; width: 100%; height: 100%; border-radius: 12px; cursor: zoom-in; }
.open:focus-visible { outline-offset: -3px; outline-color: var(--a-accent); }
.cap { display: flex; align-items: center; gap: 8px; padding: 10px 2px 0; font-size: 14px; }
.cap > span:first-of-type { min-width: 0; overflow-wrap: anywhere; }
.rd {
  appearance: none;
  flex: none;
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  margin: 0;
  border-radius: 50%;
  box-shadow: inset 0 0 0 1.5px var(--a-border-strong);
}
.rd:checked { background: var(--a-accent); box-shadow: none; }
.rd:checked::before {
  content: "";
  width: 12px;
  height: 12px;
  background: var(--a-on-accent);
  clip-path: path("M10.6 2.73a.5.5 0 0 1 0 .71L4.98 9.06a.55.55 0 0 1-.78 0L1.4 6.27a.5.5 0 1 1 .71-.71l2.48 2.48 5.3-5.3a.5.5 0 0 1 .71 0Z");
}
.rec {
  flex: none;
  font-size: 12px;
  line-height: 18px;
  padding: 0 7px;
  border-radius: 9px;
  background: var(--a-accent-subtle);
  color: var(--a-accent);
}
textarea {
  display: block;
  width: 100%;
  min-height: 36px;
  margin-top: 14px;
  padding: 8px 11px;
  border: 1px solid var(--a-ctl-border);
  border-radius: 8px;
  line-height: 18px;
  background: var(--a-panel);
  resize: none;
  overflow: hidden;
}
textarea::placeholder { color: var(--a-faint); opacity: 1; }
textarea:disabled { opacity: 1; -webkit-text-fill-color: currentColor; }
textarea:disabled::placeholder { -webkit-text-fill-color: var(--a-faint); }
.seg {
  display: inline-grid;
  grid-template-columns: 1fr 1fr;
  gap: 2px;
  margin-top: 14px;
  padding: 2px;
  border-radius: 8px;
  background: var(--a-raised);
}
.seg label {
  position: relative;
  height: 28px;
  min-width: 84px;
  border-radius: 6px;
  display: grid;
  place-items: center;
  color: var(--a-secondary);
}
.seg label:has(:checked) { background: var(--a-seg-on); color: var(--a-text); box-shadow: var(--shadow-seg); }
.seg label:has(:focus-visible) { outline: 3px solid var(--a-focus-ring); }
.seg input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; }
footer {
  flex: none;
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 12px;
  padding: 14px 28px;
  border-top: 1px solid var(--a-border);
}
footer span { color: var(--a-error); }
#submit { height: 32px; padding: 0 18px; border-radius: 8px; background: var(--a-text); color: var(--a-bg); font-weight: 500; }
#submit:hover { background: var(--a-btn-hover); }
#submit:disabled { background: var(--a-raised); color: var(--a-muted); }
dialog {
  width: 100%;
  height: 100%;
  max-width: none;
  max-height: none;
  margin: 0;
  padding: 24px 0;
  border: 0;
  color: inherit;
  background: var(--a-overlay);
  overflow: hidden;
}
dialog::backdrop { background: none; }
dialog[open] {
  display: grid;
  grid-template: minmax(0, 1fr) / 64px minmax(0, 1fr) 64px;
  align-items: center;
  justify-items: center;
}
.stage {
  place-self: stretch;
  min-width: 0;
  min-height: 0;
  display: grid;
  grid-template: minmax(0, 1fr) / minmax(0, 1fr);
  place-items: center;
}
.card {
  display: flex;
  flex-direction: column;
  max-width: 100%;
  max-height: 100%;
  padding: 14px;
  border-radius: 14px;
  background: var(--a-panel);
  box-shadow: var(--shadow-dialog);
}
.view { min-height: 0; overflow: hidden auto; padding: 1px; }
.view .pv { margin: 0 auto; }
.card .cap { flex: none; }
.rb {
  width: 36px;
  height: 36px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background: var(--a-panel);
  color: var(--a-secondary);
  box-shadow: var(--shadow-popover);
}
#close { position: absolute; top: 14px; right: 14px; }
@media (max-width: 560px) {
  main { padding: 20px 16px; }
  footer { padding: 12px 16px; }
  dialog { padding: 62px 12px 14px; }
  dialog[open] { grid-template: minmax(0, 1fr) 36px / 1fr 1fr; gap: 12px; }
  .stage { grid-area: 1 / 1 / 2 / 3; }
  #prev { grid-area: 2 / 1; justify-self: end; }
  #next { grid-area: 2 / 2; justify-self: start; }
}
`;

const SCRIPT = String.raw`
const MAX_BYTES = 4096;
const LEASE_MS = 120000;
const FILE = "submission.json";
const main = document.querySelector("main");
const footer = document.querySelector("footer");
const button = document.getElementById("submit");
const failure = document.getElementById("failed");
const dialog = document.querySelector("dialog");
const stage = document.querySelector(".stage");
const encoder = new TextEncoder();
const size = (text) => encoder.encode(text).length;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const me = crypto.randomUUID();

let data;
let options = true;
let room = null;
let self = null;
let live = false;
let busy = false;
let sent = false;
let failed = false;
let draftKey = "";
/** 每组一项：选中的下标、评论，以及对应的控件 */
let groups = [];

function make(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const choicesOf = (group) => (options ? group.items.map((item) => item.name) : ["通过", "不通过"]);
const itemName = (index, group) => (options ? group.items[index].name : ["选定", "成品"][index]);

const fit = new ResizeObserver((entries) => {
  for (const { target, contentRect } of entries) {
    if (target.tagName === "TEXTAREA") {
      if (target.dataset.width !== String(contentRect.width)) {
        target.dataset.width = String(contentRect.width);
        grow(target);
      }
      continue;
    }
    const frame = target.querySelector("iframe");
    if (frame) frame.style.transform = "scale(" + contentRect.width / Number(frame.width) + ")";
  }
});

/** 预览按声明的宽高排版，再缩到格子宽度；不超过原尺寸 */
function preview(at, index, interactive) {
  const group = data.groups[at];
  const item = group.items[index];
  const src = "options/g" + (at + 1) + "-" + (index + 1) + "." + item.type;
  const label = group.name + "：" + itemName(index, group);
  const box = make("div", { className: "pv" });
  box.style.width = group.width + "px";
  box.style.aspectRatio = group.width + " / " + group.height;
  let content;
  if (item.type === "html") {
    content = make("iframe", { title: label, width: group.width, height: group.height });
    if (!interactive) content.loading = "lazy";
    content.setAttribute("sandbox", "allow-scripts");
    content.src = src;
  } else {
    content = make("img", { src, alt: interactive ? label : "", draggable: false });
  }
  if (interactive) box.append(content);
  else {
    const open = make("button", { type: "button", className: "open", ariaLabel: label });
    open.addEventListener("click", () => zoom(at, index));
    box.append(make("div", { inert: true }, content), open);
  }
  fit.observe(box);
  return box;
}

function radio(at, index, name, value) {
  const input = make("input", { type: "radio", name, value: String(index) });
  input.ariaLabel = data.groups[at].name + "：" + value;
  input.addEventListener("change", () => choose(at, index));
  return input;
}

function caption(at, index, name) {
  const item = data.groups[at].items[index];
  const input = radio(at, index, name, item.name);
  input.className = "rd";
  const label = make("label", { className: "cap" }, input, make("span", { textContent: item.name }));
  if (item.recommended) label.append(make("span", { className: "rec", textContent: "推荐" }));
  return { label, input };
}

function build() {
  groups = data.groups.map((group, at) => {
    const state = { choice: null, comment: "", inputs: [], cards: [], note: null };
    const title = make("h2", { id: "g" + at, textContent: group.name });
    const items = make("div", { className: "items" });
    const section = make("section", { className: options ? "options" : "pair" }, title, items);
    group.items.forEach((item, index) => {
      const card = make("div", { className: "item" });
      const box = preview(at, index, false);
      if (options) {
        const { label, input } = caption(at, index, "group" + at);
        card.append(box, label);
        state.inputs.push(input);
      } else card.append(make("p", { className: "side", textContent: itemName(index, group) }), box);
      state.cards.push(card);
      items.append(card);
    });
    let radios = items;
    if (!options) {
      radios = make("div", { className: "seg" });
      choicesOf(group).forEach((text, index) => {
        const input = radio(at, index, "group" + at, text);
        radios.append(make("label", {}, input, text));
        state.inputs.push(input);
      });
      section.append(radios);
      state.seg = radios;
    }
    radios.setAttribute("role", "radiogroup");
    radios.setAttribute("aria-labelledby", title.id);
    const note = make("textarea", { id: "c" + at, rows: 1, placeholder: "评论" });
    note.ariaLabel = group.name + "：评论";
    note.addEventListener("input", (event) => {
      if (!event.isComposing) write(at);
    });
    note.addEventListener("compositionend", () => write(at));
    state.note = note;
    fit.observe(note);
    section.append(note);
    main.append(section);
    return state;
  });
}

function grow(note) {
  note.style.height = "auto";
  if (note.scrollHeight) note.style.height = note.scrollHeight + 2 + "px";
}

function comment(text) {
  const said = text.replace(/\r\n?|[\n\u2028\u2029]/g, " ").trim();
  return said && !/[。！？!?.…]["'”’」』）)\]】]*$/.test(said) ? said + "。" : said;
}

function line(state, at, withComment = true) {
  const group = data.groups[at];
  const names = choicesOf(group);
  const choice = names[state.choice] ?? names.reduce((a, b) => size(a) >= size(b) ? a : b);
  return group.name + "：" + choice + "。" + (withComment && (options || state.choice === 1) ? comment(state.comment) : "");
}

function write(at) {
  const state = groups[at];
  const note = state.note;
  const fixed = groups.map((row, i) => line(row, i, i !== at)).join("\n");
  const limit = MAX_BYTES - size(fixed);
  if (size(comment(note.value)) > limit) {
    const tail = note.value.slice(note.selectionStart);
    const head = note.value.slice(0, note.selectionStart);
    let keep = 0;
    for (const { segment, index } of new Intl.Segmenter().segment(head)) {
      const end = index + segment.length;
      if (size(comment(head.slice(0, end) + tail)) > limit) break;
      keep = end;
    }
    note.value = head.slice(0, keep) + tail;
    note.setSelectionRange(keep, keep);
  }
  state.comment = note.value;
  grow(note);
  save();
}

function choose(at, index) {
  if (busy || sent) return;
  groups[at].choice = index;
  save();
  render();
  if (!groups[at].note.hidden) write(at);
}

function render() {
  const locked = !live || busy || sent;
  document.body.classList.toggle("done", sent);
  groups.forEach((state) => {
    state.inputs.forEach((input, index) => {
      input.checked = state.choice === index;
      input.disabled = locked;
      input.hidden = !live;
    });
    if (options) state.cards.forEach((card, index) => card.classList.toggle("on", state.choice === index));
    else state.seg.hidden = !live;
    state.note.disabled = locked;
    state.note.hidden = !live || (!options && state.choice !== 1);
  });
  footer.hidden = !live;
  button.textContent = sent ? "已提交" : "提交";
  button.disabled = locked || groups.some((state) => state.choice === null);
  failure.textContent = failed ? "提交失败" : "";
  renderZoom();
}

/* 放大 */
let zoomed = null;
let zoomInput = null;

function zoom(at, index) {
  zoomed = { at, index };
  const group = data.groups[at];
  const box = preview(at, index, true);
  const card = dialog.querySelector(".card");
  const previous = card.querySelector(".pv");
  if (previous) fit.unobserve(previous);
  const view = make("div", { className: "view" }, box);
  zoomInput = null;
  if (options) {
    const { label, input } = caption(at, index, "zoom");
    zoomInput = input;
    card.replaceChildren(view, label);
  } else card.replaceChildren(view, make("div", { className: "cap" }, make("span", { textContent: itemName(index, group) })));
  dialog.ariaLabel = group.name;
  renderZoom();
  if (!dialog.open) dialog.showModal();
  box.querySelector("img")?.addEventListener("load", fitZoom);
  fitZoom();
}

/** 放大到面板放得下，最多 2 倍，图片不超过自身像素。只改样式，框里的内容不重新加载 */
function fitZoom() {
  if (!dialog.open) return;
  const { width, height } = data.groups[zoomed.at];
  const card = dialog.querySelector(".card");
  const view = card.querySelector(".view");
  const box = view.querySelector(".pv");
  const img = box.querySelector("img");
  const most = img?.naturalWidth
    ? Math.min(2, Math.max(img.naturalWidth / width, img.naturalHeight / height))
    : 2;
  const px = (node, name) => parseFloat(getComputedStyle(node)[name]);
  const edge = 2 * (px(card, "paddingTop") + px(view, "paddingTop"));
  // 名称可能折行，行数又随卡片宽度变化，所以多量几次
  for (let pass = 0, last; pass < 4; pass++) {
    const room = stage.clientHeight - edge - view.nextElementSibling.offsetHeight;
    // 高度放不下时不为它缩小，在卡片里纵向滚动
    const scale = Math.min(most, (stage.clientWidth - edge) / width, Math.max(1, room / height));
    const next = Math.floor(width * scale);
    if (next === last) break;
    last = next;
    box.style.width = next + "px";
  }
}
new ResizeObserver(fitZoom).observe(stage);

function renderZoom() {
  if (!zoomInput) return;
  zoomInput.checked = groups[zoomed.at].choice === zoomed.index;
  zoomInput.disabled = !live || busy || sent;
  zoomInput.hidden = !live;
}

function step(by) {
  const count = data.groups[zoomed.at].items.length;
  zoom(zoomed.at, (zoomed.index + by + count) % count);
}

document.getElementById("prev").addEventListener("click", () => step(-1));
document.getElementById("next").addEventListener("click", () => step(1));
document.getElementById("close").addEventListener("click", () => dialog.close());
dialog.addEventListener("click", (event) => {
  if (event.target === dialog || event.target === stage) dialog.close();
});
dialog.addEventListener("close", () => {
  const previous = dialog.querySelector(".pv");
  if (previous) fit.unobserve(previous);
  dialog.querySelector(".card").replaceChildren();
  zoomInput = null;
});
dialog.addEventListener("keydown", (event) => {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  step(event.key === "ArrowLeft" ? -1 : 1);
});

/* 草稿与提交 */
const answers = () =>
  groups.map((state, at) => ({
    name: data.groups[at].name,
    choice: state.choice === null ? null : choicesOf(data.groups[at])[state.choice],
    comment: state.comment,
  }));

function save() {
  try {
    localStorage.setItem(draftKey, JSON.stringify(answers()));
  } catch {}
}

function restore(list) {
  if (!Array.isArray(list)) return;
  groups.forEach((state, at) => {
    const group = data.groups[at];
    const answer = list.find((entry) => entry?.name === group.name);
    if (!answer) return;
    const choice = choicesOf(group).indexOf(answer.choice);
    state.choice = choice < 0 ? null : choice;
    state.comment = state.note.value = typeof answer.comment === "string" ? answer.comment : "";
  });
}

function message() {
  return groups.map((state, at) => line(state, at)).join("\n");
}

/** 相对地址停在本页载入时的版本，这里换成当前版本 */
async function readSubmission() {
  const { version, files } = await self.sync();
  const entry = files[FILE];
  if (!entry) return { sha: null, doc: null };
  const base = location.pathname.replace(/^\/_f\/[^/]+\//, "/_f/" + encodeURIComponent(version) + "/");
  const response = await fetch(new URL(FILE, new URL(base, location.href)), { cache: "no-store" });
  const doc = response.ok ? await response.json().catch(() => null) : null;
  return { sha: entry.sha256, doc: doc?.version === 1 ? doc : null };
}

function markSent(doc) {
  sent = true;
  failed = false;
  if (doc) restore(doc.groups);
  try {
    localStorage.removeItem(draftKey);
  } catch {}
  render();
  groups.forEach((state) => grow(state.note));
}

async function put(state, by, ifMatch) {
  const doc = { version: 1, state, by, groups: answers() };
  const files = { [FILE]: JSON.stringify(doc, null, 2) };
  const done = await self.publish(files, ifMatch === undefined ? undefined : { ifMatch: { [FILE]: ifMatch } });
  return done.shas[FILE];
}

/** 先占住 submission.json 再发送。另一个视图占着时等它的结果；它没了消息就接手 */
async function claim() {
  let seen;
  let since = 0;
  for (;;) {
    const { sha, doc } = await readSubmission();
    if (doc?.state === "sent") return { doc };
    if (sha !== seen) {
      seen = sha;
      since = Date.now();
    }
    if (doc?.by && Date.now() - since < LEASE_MS) await wait(400);
    else {
      try {
        return { sha: await put("pending", me, sha) };
      } catch (error) {
        if (error?.code !== "conflict") throw error;
      }
    }
  }
}

async function submit() {
  if (!live || busy || sent || groups.some((state) => state.choice === null)) return;
  busy = true;
  failed = false;
  render();
  try {
    const claimed = await claim();
    if (claimed.doc) return markSent(claimed.doc);
    try {
      await room.sendToAgentSession(message());
    } catch (error) {
      await put("pending", null, claimed.sha).catch(() => {});
      throw error;
    }
    // 发送已确认，写回失败只重试写回，不能再发一次消息。
    for (;;) {
      try {
        await put("sent", me, claimed.sha);
        markSent();
        break;
      } catch {
        const current = await readSubmission().catch(() => null);
        if (current?.doc?.state === "sent") return markSent(current.doc);
        if (current && current.sha !== claimed.sha) throw Error();
        failed = true;
        render();
        await wait(1500);
      }
    }
  } catch {
    failed = true;
  } finally {
    busy = false;
    render();
  }
}
button.addEventListener("click", submit);

async function canSend() {
  for (let tries = 0; tries < 5; tries++) {
    try {
      return await room.canSendToAgentSession();
    } catch {
      await wait(1000);
    }
  }
  return false;
}

async function start(handed) {
  data = await (await fetch("choices.json")).json();
  options = data.kind === "options";
  build();
  render();
  const api = window.openArtifacts;
  [room, self] = await Promise.all([api?.use("room"), api?.use("artifact")]);
  if (!room || !self || !(await canSend())) return;
  draftKey = "nocturne-choices:" + self.id;
  const { doc } = await readSubmission();
  live = true;
  if (doc?.state === "sent") return markSent(doc);
  let draft = handed?.groups;
  try {
    draft ??= JSON.parse(localStorage.getItem(draftKey));
  } catch {}
  restore(draft ?? doc?.groups);
  render();
  groups.forEach((state) => grow(state.note));
}

const hot = window.openArtifacts?.hot;
hot?.snapshot(() => (live && !sent ? { groups: answers() } : {}));
hot?.accept(async (update) => {
  if (!update.changed?.length || update.changed.some((path) => path !== FILE)) return update.restart();
  update.adopt();
  if (!live || busy || sent) return;
  const { doc } = await readSubmission();
  if (doc?.state === "sent" && !busy) markSent(doc);
});
if (hot) hot.ready(start);
else start();
`;

const icon = (d: string) =>
  `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="${d}"/></svg>`;
const LEFT = icon(
  "M8.293 12.707a1 1 0 0 1 0-1.414l5.657-5.657a1 1 0 1 1 1.414 1.414L10.414 12l4.95 4.95a1 1 0 0 1-1.414 1.414l-5.657-5.657Z",
);
const RIGHT = icon(
  "M15.707 11.293a1 1 0 0 1 0 1.414l-5.657 5.657a1 1 0 1 1-1.414-1.414l4.95-4.95-4.95-4.95a1 1 0 0 1 1.414-1.414l5.657 5.657Z",
);
const CLOSE = icon(
  "m12 13.414 5.657 5.657a1 1 0 0 0 1.414-1.414L13.414 12l5.657-5.657a1 1 0 0 0-1.414-1.414L12 10.586 6.343 4.929A1 1 0 0 0 4.93 6.343L10.586 12l-5.657 5.657a1 1 0 1 0 1.414 1.414z",
);

const ENTITIES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };

export function choicesPage(title: string): string {
  const safeTitle = title.replace(/[&<>]/g, (char) => ENTITIES[char] ?? char);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>${STYLE}</style>
</head>
<body>
<main id="main"></main>
<footer hidden><span id="failed" role="status"></span><button id="submit" type="button" disabled>提交</button></footer>
<dialog>
<button id="prev" class="rb" type="button" aria-label="上一个">${LEFT}</button>
<div class="stage"><div class="card"></div></div>
<button id="next" class="rb" type="button" aria-label="下一个">${RIGHT}</button>
<button id="close" class="rb" type="button" aria-label="关闭">${CLOSE}</button>
</dialog>
<script type="module">${SCRIPT}</script>
</body>
</html>
`;
}
