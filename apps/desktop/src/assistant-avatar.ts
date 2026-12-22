/**
 * 助理形象的图形（ADR-0147 修订第 8 节）。图形和配色是插画，深浅主题共用，不走 token（DESIGN.md 第 9 节）。
 * 返回 100×100 画布内的 SVG 片段；入参都是 protocol 里的标识，不含外部文字。
 */
import {
  ASSISTANT_DEFAULT_FIGURE,
  type ASSISTANT_LOOK_OPTIONS,
  type AssistantAvatar,
  type AssistantFigure,
  type AssistantLookKey,
} from "@nocturne/core/protocol";

export type AssistantMood = "idle" | "busy" | "wait" | "sleep";
export type Look = { [K in AssistantLookKey]: (typeof ASSISTANT_LOOK_OPTIONS)[K][number] };

interface Shape {
  color: Look["color"];
  eyes: Look["eyes"];
  face: { x: number; y: number; gap: number; s: number; disc?: 1; mouth?: 0 | 1; iris?: string };
  top: { x: number; y: number; r: number; s: number };
  blush?: 1;
  skin?: (c: string) => string;
  body: string;
  paint: (c: string) => string;
  back?: (c: string) => string;
  mid?: (c: string) => string;
  over?: (c: string) => string;
}

export const COLOR_VALUES: Record<Look["color"], string> = {
  sky: "#dfe9f8",
  yellow: "#f6d776",
  orange: "#f7a06a",
  pink: "#f08c9b",
  purple: "#a78be0",
  blue: "#7ea6ec",
  teal: "#66c2bd",
  green: "#93c46f",
  brown: "#8a6f5c",
  ink: "#3a3650",
};

/** 默认颜色下的柔光；换过颜色的用所选颜色 */
const GLOW: Record<AssistantFigure, string> = {
  moon: "#f3cf63",
  owl: "#b98f6d",
  cat: "#e0b34c",
  cloud: "#c3a6e8",
  bat: "#a78be0",
};

const hex = (c: string): number[] => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
const out = (a: number[]): string =>
  "#" +
  a
    .map((v) =>
      Math.round(Math.max(0, Math.min(255, v)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("");
const mix = (a: string, b: string, t: number): string => {
  const y = hex(b);
  return out(hex(a).map((v, i) => v + ((y[i] ?? 0) - v) * t));
};
const deep = (c: string, t = 0.6): string => mix(c, out(hex(c).map((v) => (v * v) / 255)), t);
const lum = (c: string): number => {
  const [r = 0, g = 0, b = 0] = hex(c);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
};
const clip = (id: string, shape: string, inner: string): string =>
  `<clipPath id="${id}">${shape}</clipPath><g clip-path="url(#${id})">${inner}</g>`;
const all = (c: string): string => `<path d="M0 0H100V100H0z" fill="${c}"/>`;
const star = (x: number, y: number, r: number, c: string, k = 0.46): string => {
  let d = "";
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5,
      q = i % 2 ? r * k : r;
    d +=
      (i ? "L" : "M") + (x + q * Math.cos(a)).toFixed(1) + " " + (y + q * Math.sin(a)).toFixed(1);
  }
  return `<path d="${d}z" fill="${c}" stroke="${c}" stroke-width="${r * 0.22}" stroke-linejoin="round"/>`;
};
const heart = (x: number, y: number, r: number, c: string): string =>
  `<path d="M${x} ${y + r}C${x - r * 1.7} ${y - r * 0.1} ${x - r * 0.9} ${y - r * 1.25} ${x} ${y - r * 0.35}C${x + r * 0.9} ${y - r * 1.25} ${x + r * 1.7} ${y - r * 0.1} ${x} ${y + r}z" fill="${c}"/>`;

// 每个形象：外形、默认颜色与眼睛、五官位置、头顶位置
const WHO: Record<AssistantFigure, Shape> = {
  moon: {
    color: "yellow",
    eyes: "round",
    face: { x: 38, y: 60, gap: 11, s: 1 },
    top: { x: 31, y: 21, r: -30, s: 0.82 },
    blush: 1,
    skin: (c) => mix(c, "#ffffff", 0.34),
    body: `<path d="M59 9.500A41 41 0 1 0 90.800 57 27 27 0 0 1 59 9.500z"/>`,
    paint: (c) =>
      `${all(c)}<circle cx="62" cy="38" r="48" fill="${mix(c, "#ffffff", 0.34)}"/><g fill="${deep(c, 0.7)}"><circle cx="22" cy="40" r="5"/><circle cx="66" cy="84" r="4.500"/></g>`,
  },
  owl: {
    color: "brown",
    eyes: "round",
    face: { x: 50, y: 48, gap: 16, s: 1.35, disc: 1, mouth: 0 },
    top: { x: 50, y: 24, r: 0, s: 0.95 },
    body: `<path d="M18 14c8 1 14 4 18 8q14-4 28 0c4-4 10-7 18-8 0 9-1 14-3 19 5 7 7 14 7 23 0 23-15 36-36 36S14 79 14 56c0-9 2-16 7-23-2-5-3-10-3-19z"/>`,
    paint: (c) =>
      `${all(c)}<ellipse cx="50" cy="88" rx="24" ry="24" fill="${mix(c, "#fff3df", 0.76)}"/><path d="M8 48c12 6 16 24 10 44H0V48zM92 48c-12 6-16 24-10 44h18V48z" fill="${deep(c, 0.5)}"/><g stroke="${mix(c, "#f0dcc0", 0.5)}" stroke-width="2.400" fill="none" stroke-linecap="round"><path d="M42 78q3 3 6 0M52 78q3 3 6 0M47 85q3 3 6 0"/></g>`,
    mid: (c) =>
      `<circle cx="34" cy="48" r="16.500" fill="${mix(c, "#fffaf0", 0.88)}"/><circle cx="66" cy="48" r="16.500" fill="${mix(c, "#fffaf0", 0.88)}"/>`,
    over: () =>
      `<path d="M45.500 57h9q1.500 0 .7 1.600L51.300 65q-1.300 2-2.600 0l-3.900-6.400q-.8-1.600.7-1.600z" fill="#efa63c"/>`,
  },
  cat: {
    color: "ink",
    eyes: "slit",
    face: { x: 50, y: 56, gap: 18, s: 1.35, iris: "#f3d56b", mouth: 0 },
    top: { x: 50, y: 27, r: 0, s: 0.9 },
    body: `<path d="M17 17c1-5 5-6 9-3l14 11q10-2 20 0l14-11c4-3 8-2 9 3l3 27c2 5 3 9 3 14 0 20-17 31-39 31S11 78 11 58c0-5 1-9 3-14z"/>`,
    paint: (c) =>
      `${all(c)}<path d="M22 21l13 10-14 11zM78 21L65 31l14 11z" fill="#e59aa6"/><ellipse cx="50" cy="97" rx="40" ry="18" fill="${deep(c, 0.35)}"/>`,
    over: (c) =>
      `<path d="M47 68h6l-3 3.500z" fill="#e59aa6" stroke="#e59aa6" stroke-width="1.500" stroke-linejoin="round"/><path d="M44 75q3 3 6-1 3 4 6 1" fill="none" stroke="${lum(c) < 0.45 ? mix(c, "#ffffff", 0.5) : deep(c, 1)}" stroke-width="2" stroke-linecap="round"/>`,
  },
  cloud: {
    color: "sky",
    eyes: "round",
    face: { x: 50, y: 54, gap: 14, s: 1 },
    top: { x: 49, y: 19, r: 0, s: 0.95 },
    blush: 1,
    body: `<path d="M27 84C13 84 5 75 5 64c0-10 7-18 16-19.500C22 28 34 17 49 17c13 0 23 7 27.500 18.500C88 36 96 46 96 59c0 14-10 25-24 25z"/>`,
    paint: (c) =>
      `${all(deep(c, 1))}<path d="M27 76C13 76 5 70 5 60c0-10 7-18 16-19.500C22 28 34 14 49 14c13 0 23 7 27.500 18.500C88 33 96 40 96 53c0 14-10 23-24 23z" fill="${c}"/>`,
  },
  bat: {
    color: "purple",
    eyes: "round",
    face: { x: 50, y: 52, gap: 11, s: 1 },
    top: { x: 50, y: 28, r: 0, s: 0.72 },
    blush: 1,
    back: (c) =>
      `<path d="M27 45C18 33 8 34 1 41c5 1 6 5 5 10 5-1 8 1 9 6 4-2 9-1 12 3zM73 45c9-12 19-11 26-4-5 1-6 5-5 10-5-1-8 1-9 6-4-2-9-1-12 3z" fill="${deep(c, 0.95)}" stroke="${deep(c, 0.95)}" stroke-width="2" stroke-linejoin="round"/>`,
    body: `<path d="M31 24c0-5 4-6 7-3l6 6q6-1 12 0l6-6c3-3 7-2 7 3l1 14c4 5 6 11 6 18 0 17-11 29-26 29S24 73 24 56c0-7 2-13 6-18z"/>`,
    paint: (c) =>
      `${all(c)}<path d="M34 25l7 7-7 7zM66 25l-7 7 7 7z" fill="#f0b3cb"/><ellipse cx="50" cy="83" rx="18" ry="16" fill="${mix(c, "#ffffff", 0.38)}"/>`,
    over: () =>
      `<path d="M45 62.500l1.600 4 1.600-3.200zM55 62.500l-1.600 4-1.600-3.200z" fill="#fff"/>`,
  },
};
const eye = (
  type: Look["eyes"],
  x: number,
  y: number,
  st: AssistantMood,
  s: number,
  ink: string,
  hi: string,
  iris: string | undefined,
): string => {
  if (st === "sleep")
    return `<path d="M${x - 5 * s} ${y}q${5 * s} ${5 * s} ${10 * s} 0" fill="none" stroke="${iris ?? ink}" stroke-width="${2.6 * s}" stroke-linecap="round"/>`;
  if (type === "curved")
    return `<path d="M${x - 5.4 * s} ${y + 2.4 * s}q${5.4 * s} ${(st === "wait" ? -10 : -7.5) * s} ${10.8 * s} 0" fill="none" stroke="${iris ?? ink}" stroke-width="${3 * s}" stroke-linecap="round"/>`;
  const k = st === "wait" ? 1.24 : 1,
    base = iris
      ? `<ellipse cx="${x}" cy="${y}" rx="${7.8 * s}" ry="${8.1 * s}" fill="${iris}"/>`
      : "";
  if (iris) {
    ink = "#1c1b2e";
    hi = "#fff";
  }
  if (st === "busy") {
    x += 1.7 * s;
    y -= 2.3 * s;
  }
  const spark = (r = 1.6) =>
    `<circle cx="${x + 1.6 * s}" cy="${y - 2.4 * s}" r="${r * s * k}" fill="${hi}"/>`;
  const el = (rx: number, ry: number) =>
    `<ellipse cx="${x}" cy="${y}" rx="${rx * s * k}" ry="${ry * s * k}" fill="${ink}"/>`;
  return (
    base +
    {
      round: () => el(4.7, 5.6) + spark(),
      bean: () => el(3, 3.2),
      slit: () => (iris ? el(st === "wait" ? 4 : 2.5, 6) : el(3, 6.4)) + spark(1.3),
      watery: () =>
        el(5.8, 6.4) +
        spark(2.2) +
        `<circle cx="${x - 2.2 * s}" cy="${y + 2.8 * s}" r="${1.3 * s * k}" fill="${hi}"/>`,
      star: () =>
        star(x, y, 6 * s * k, ink, 0.5) +
        `<circle cx="${x + 1.2 * s}" cy="${y - 1.4 * s}" r="${1.1 * s}" fill="${hi}"/>`,
    }[type]()
  );
};
const glasses = (type: Look["glasses"], { x, y, gap, s }: Shape["face"], c: string): string => {
  if (type === "none") return "";
  const r = Math.min(gap - 1.2, 10 * s),
    L = x - gap,
    R = x + gap,
    line = lum(c) < 0.45 ? "#efeaf8" : "#2a2536";
  const bridge = `<path d="M${L + r} ${y - 1}q${gap - r} -3 ${2 * (gap - r)} 0" fill="none" stroke="${line}" stroke-width="3"/>`;
  const two = (f: (q: number) => string) => f(L) + f(R);
  return {
    round: () =>
      two(
        (q) =>
          `<circle cx="${q}" cy="${y}" r="${r}" fill="#fff" fill-opacity=".22" stroke="${line}" stroke-width="3"/>`,
      ) + bridge,
    square: () =>
      two(
        (q) =>
          `<rect x="${q - r}" y="${y - r * 0.8}" width="${2 * r}" height="${1.7 * r}" rx="3.500" fill="#fff" fill-opacity=".22" stroke="${line}" stroke-width="3"/>`,
      ) + bridge,
    shades: () =>
      (lum(c) < 0.45
        ? two(
            (q) =>
              `<path d="M${q - r - 0.5} ${y - r * 0.6}h${2 * r + 1}v${r * 0.55}a${r + 0.5} ${r * 0.95} 0 0 1 ${-2 * r - 1} 0z" stroke="#cfc8e6" stroke-width="5" stroke-linejoin="round"/>`,
          )
        : "") +
      two(
        (q) =>
          `<path d="M${q - r - 0.5} ${y - r * 0.6}h${2 * r + 1}v${r * 0.55}a${r + 0.5} ${r * 0.95} 0 0 1 ${-2 * r - 1} 0z" fill="#23202f" stroke="#23202f" stroke-width="2.500" stroke-linejoin="round"/><path d="M${q - r * 0.5} ${y - r * 0.25}l${r * 0.45} 0" stroke="#fff" stroke-opacity=".5" stroke-width="2" stroke-linecap="round"/>`,
      ) +
      `<path d="M${L} ${y - r * 0.6}H${R}" stroke="#23202f" stroke-width="3.500"/>`,
    monocle: () =>
      `<circle cx="${R}" cy="${y}" r="${r}" fill="#fff" fill-opacity=".25" stroke="#d9a53a" stroke-width="3"/><path d="M${R + r * 0.7} ${y + r * 0.8}q5 9 1 18" fill="none" stroke="#d9a53a" stroke-width="1.800" stroke-linecap="round"/>`,
    heart: () =>
      two((q) => heart(q, y, r * 0.98, "#ef6f86") + heart(q, y, r * 0.66, "#ffd3da")) +
      `<path d="M${L + r} ${y - 2}H${R - r}" stroke="#ef6f86" stroke-width="3"/>`,
  }[type]();
};
const ACC: Record<Exclude<Look["acc"], "none">, string> = {
  // 以头顶为原点画，向上为负
  nightcap: `<path d="M-21 3C-19-12-8-23 6-22c13 1 20 9 23 21-5-5-9-7-12-6 1 4 1 7 0 10z" fill="#6d7fd6"/><path d="M-8-17q10 6 9 20M5-22q12 8 10 24" stroke="#97a5ec" stroke-width="3" fill="none"/><rect x="-24" y="-1" width="45" height="9" rx="4.500" fill="#f4f1fb"/><circle cx="29" cy="2" r="5.500" fill="#f4f1fb"/>`,
  wizard: `<path d="M-17 3C-13-12-8-24 2-34c3 5 9 6 12 4-3 5-2 9-1 13 2 7 3 13 4 20z" fill="#51458f"/><ellipse cx="0" cy="4" rx="28" ry="6" fill="#43397a"/><path d="M-15.500-2Q0 4 16-2l1 5Q0 9-17 3z" fill="#f0b84a"/>${star(-1, -14, 4, "#f8d873")}`,
  crown: `<path d="M-17 5l-3-19 10 7L0-20l10 13 10-7-3 19z" fill="#f6c445" stroke="#f6c445" stroke-width="2.500" stroke-linejoin="round"/><path d="M-16.500 1h33l-.6 4.500h-31.800z" fill="#e3a52c"/><circle cx="0" cy="-6" r="2.800" fill="#ef6f86"/><circle cx="-10" cy="-3" r="1.900" fill="#7ea6ec"/><circle cx="10" cy="-3" r="1.900" fill="#7ea6ec"/>`,
  bow: `<g transform="translate(17 1) rotate(18)"><path d="M0 0C-6-11-17-12-17-6v12c0 6 11 5 17-6zM0 0C6-11 17-12 17-6v12c0 6-11 5-17-6z" fill="#f07f93"/><path d="M-4-3l-7-2M-4 3l-7 2M4-3l7-2M4 3l7 2" stroke="#d65f77" stroke-width="1.800" stroke-linecap="round"/><circle r="4.500" fill="#d65f77"/></g>`,
  sprout: `<path d="M0 5V-9" stroke="#5f9e4c" stroke-width="3.500" stroke-linecap="round"/><path d="M0-8C-3-19-13-21-19-18-17-9-9-5 0-8z" fill="#7cc161"/><path d="M0-9C2-21 12-25 20-21 18-11 10-6 0-9z" fill="#95d477"/>`,
  flower: `<g transform="translate(16 2)"><g fill="#fff" stroke="#efdfe8" stroke-width=".8">${[0, 72, 144, 216, 288].map((a) => `<ellipse cx="0" cy="-7.500" rx="5" ry="6.500" transform="rotate(${a})"/>`).join("")}</g><circle r="4.500" fill="#f5be45"/></g>`,
  stars: `<path d="M-9 4Q-7-6-9-13M9 4Q7-6 9-13" stroke="#6b6480" stroke-width="2.600" fill="none" stroke-linecap="round"/>${star(-10, -17, 6.5, "#f8cf56")}${star(10, -17, 6.5, "#f8cf56")}`,
  halo: `<ellipse cx="0" cy="-9" rx="19" ry="6" fill="none" stroke="#f8d25f" stroke-width="4.500"/><path d="M-12-13q12-3 24 0" stroke="#fdeeb0" stroke-width="1.800" fill="none" stroke-linecap="round"/>`,
};
const pattern = (type: Look["pattern"], c: string): string => {
  if (type === "none") return "";
  const p = lum(c) > 0.62 ? deep(c, 0.85) : mix(c, "#ffffff", 0.32);
  const pts: [number, number][] = [
    [16, 30],
    [37, 20],
    [60, 26],
    [84, 36],
    [12, 56],
    [88, 62],
    [24, 78],
    [46, 88],
    [70, 82],
    [50, 38],
    [30, 44],
    [72, 48],
  ];
  return `<g opacity=".75">${{
    spots: () =>
      pts
        .map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="${i % 3 ? 3.6 : 5.2}" fill="${p}"/>`)
        .join(""),
    stripes: () =>
      [14, 30, 46, 62, 78, 94]
        .map(
          (y) => `<path d="M-5 ${y}q27 -9 55 0t55 0" fill="none" stroke="${p}" stroke-width="5"/>`,
        )
        .join(""),
    stars: () => pts.map(([x, y], i) => star(x, y, i % 3 ? 3.4 : 5, p)).join(""),
    hearts: () => pts.map(([x, y], i) => heart(x, y, i % 3 ? 3.2 : 4.6, p)).join(""),
    grid: () =>
      [10, 28, 46, 64, 82]
        .map(
          (v) =>
            `<path d="M${v} 0V100M0 ${v + 4}H100" stroke="${p}" stroke-width="4" opacity=".7"/>`,
        )
        .join(""),
  }[type]()}</g>`;
};
export function drawFigure(
  figure: AssistantFigure,
  look: Look,
  st: AssistantMood,
  id: string,
): string {
  const w = WHO[figure],
    c = COLOR_VALUES[look.color],
    f: Shape["face"] = { mouth: 1, ...w.face },
    { x, y, gap, s } = f;
  const dark = lum(w.skin?.(c) ?? c) < 0.42,
    ink = f.disc ? "#1c1b2e" : dark ? "#f4ecd2" : "#2b2840",
    hi = f.disc || !dark ? "#fff" : c,
    iris = f.iris === undefined ? undefined : lum(c) < 0.55 ? f.iris : "#fff6d6";
  const my = y + 9,
    mouth = !f.mouth
      ? ""
      : st === "wait"
        ? `<ellipse cx="${x}" cy="${my + 1}" rx="2.200" ry="2.800" fill="${ink}"/>`
        : st === "busy"
          ? `<path d="M${x + 0.5} ${my + 1.5}q2.600 1.200 4.600-1" fill="none" stroke="${ink}" stroke-width="2.200" stroke-linecap="round"/>`
          : `<path d="M${x - 3.2} ${my}q3.200 3.400 6.400 0" fill="none" stroke="${ink}" stroke-width="2.200" stroke-linecap="round"/>`;
  const blush = w.blush
    ? [-1, 1]
        .map(
          (d) =>
            `<ellipse cx="${x + d * (gap + 7)}" cy="${y + 7}" rx="4.600" ry="2.800" fill="#f28fa0" opacity=".6"/>`,
        )
        .join("")
    : "";
  const t = w.top;
  return `${w.back?.(c) ?? ""}${clip(id, w.body, w.paint(c) + pattern(look.pattern, c))}${w.mid?.(c) ?? ""}${blush}${eye(look.eyes, x - gap, y, st, s, ink, hi, iris)}${eye(look.eyes, x + gap, y, st, s, ink, hi, iris)}${mouth}${w.over?.(c) ?? ""}${glasses(look.glasses, f, c)}${look.acc === "none" ? "" : `<g transform="translate(${t.x} ${t.y}) rotate(${t.r}) scale(${t.s})">${ACC[look.acc]}</g>`}`;
}

/** 某个形象当前的样子：保存过的选项优先，其余用该形象的默认值 */
export function lookOf(avatar: AssistantAvatar | undefined, figure: AssistantFigure): Look {
  const { color, eyes } = WHO[figure];
  const saved = Object.fromEntries(
    Object.entries(avatar?.looks?.[figure] ?? {}).filter(([, value]) => value !== undefined),
  ) as Partial<Look>;
  return { color, eyes, glasses: "none", acc: "none", pattern: "none", ...saved };
}

/** 正在使用的自带形象；用上传图片时为 undefined */
export function figureOf(avatar: AssistantAvatar | undefined): AssistantFigure | undefined {
  if (avatar?.figure === "image" && avatar.image !== undefined) return undefined;
  return avatar?.figure === undefined || avatar.figure === "image"
    ? ASSISTANT_DEFAULT_FIGURE
    : avatar.figure;
}

/** 面板顶部的柔光颜色 */
export function glowOf(avatar: AssistantAvatar | undefined): string | undefined {
  const figure = figureOf(avatar);
  if (figure === undefined) return undefined;
  const { color } = lookOf(avatar, figure);
  return color === WHO[figure].color ? GLOW[figure] : COLOR_VALUES[color];
}

export const FIGURE_LABELS: Record<AssistantFigure, string> = {
  moon: "月亮",
  owl: "猫头鹰",
  cat: "黑猫",
  cloud: "云朵",
  bat: "蝙蝠",
};

export const LOOK_LABELS: { [K in AssistantLookKey]: Record<Look[K], string> } = {
  color: {
    sky: "浅蓝",
    yellow: "黄色",
    orange: "橙色",
    pink: "粉色",
    purple: "紫色",
    blue: "蓝色",
    teal: "青色",
    green: "绿色",
    brown: "棕色",
    ink: "墨色",
  },
  eyes: {
    round: "圆眼",
    bean: "豆豆眼",
    slit: "竖瞳",
    watery: "水汪汪",
    curved: "弯弯眼",
    star: "星星眼",
  },
  glasses: {
    none: "无",
    round: "圆框",
    square: "方框",
    shades: "墨镜",
    monocle: "单片镜",
    heart: "爱心",
  },
  acc: {
    none: "无",
    nightcap: "睡帽",
    wizard: "巫师帽",
    crown: "皇冠",
    bow: "蝴蝶结",
    sprout: "嫩芽",
    flower: "小花",
    stars: "星星",
    halo: "光环",
  },
  pattern: {
    none: "无",
    spots: "斑点",
    stripes: "条纹",
    stars: "星星",
    hearts: "爱心",
    grid: "格子",
  },
};
