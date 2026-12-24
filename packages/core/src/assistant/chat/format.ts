/** 聊天消息的文字处理：拆分、去 Markdown、把要批准的内容原样显示出来。 */

/**
 * 普通空格之外的空白、控制符、方向控制符和其他不可见字符，加上标记符号自己。
 * 每个都换成写明码位的标记，不同的内容一定显示成不同的样子。
 */
const HIDDEN =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u00A0\u1680\u2000-\u200A\u202F\u205F\u2800\u3000⟨⟩↵]/gu;

const codePoint = (char: string) =>
  `⟨U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}⟩`;

/** 要批准的内容：换行显示成 ↵ 再换行，看不见的字符写明码位 */
export function visibleText(value: string): string {
  return value.replace(HIDDEN, (char) => (char === "\n" ? "↵\n" : codePoint(char)));
}

/** 平台会解析的字符改成码位标记 */
export const escapeChar = codePoint;

const INTERNAL_LINK = /\[([^\]\n]*)\]\(nocturne:[^)\s]*\)/g;

/** 只有 Nocturne 能打开的链接留下标题 */
export function stripInternalLinks(markdown: string): string {
  return markdown.replace(INTERNAL_LINK, "$1");
}

/** 被引用的附件只写类型和名称 */
export function mediaLabel(kind: "image" | "video" | "voice" | "file", name?: string): string {
  const label = { image: "图片", video: "视频", voice: "语音", file: "文件" }[kind];
  return name ? `[${label} ${name}]` : `[${label}]`;
}

function plainInline(line: string): string {
  // 行内代码原样保留，其余部分去掉强调和链接语法
  return line
    .split(/(`+[^`]+`+)/)
    .map((part, index) =>
      index % 2 === 1
        ? part.replace(/^`+|`+$/g, "")
        : part
            .replace(
              /!?\[([^\]\n]*)\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g,
              (_all, label: string, url: string) =>
                label && label !== url ? `${label} ${url}` : url,
            )
            .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
            .replace(/(?<![*\w])\*(?=[^\s*])([^*\n]+?)(?<=\S)\*(?![*\w])/g, "$1")
            .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "$1"),
    )
    .join("");
}

/** 平台不显示 Markdown 时用的纯文本 */
export function plainText(markdown: string): string {
  let fence: string | undefined;
  const lines: string[] = [];
  for (const line of stripInternalLinks(markdown).split("\n")) {
    const mark = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (
      mark &&
      (fence === undefined || (mark.startsWith(fence.charAt(0)) && mark.length >= fence.length))
    ) {
      fence = fence === undefined ? mark : undefined;
      continue;
    }
    if (fence !== undefined) {
      lines.push(line);
      continue;
    }
    // 表格的分隔行没有内容
    if (/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line)) continue;
    lines.push(plainInline(line.replace(/^\s{0,3}#{1,6}\s+/, "").replace(/^\s{0,3}>\s?/, "")));
  }
  return lines.join("\n").trim();
}

const FENCE_TAIL = 8;

/** 按段落、行、字符的顺序找断点。代码块被拆开时，两边各自补齐围栏。 */
export function splitText(source: string, max: number, markdown = false): string[] {
  const parts: string[] = [];
  let rest = source.trim();
  let open = "";
  while (rest.length > 0) {
    const head = open ? `${open}\n` : "";
    if (head.length + rest.length <= max) {
      parts.push(head + rest);
      break;
    }
    const room = max - head.length - (markdown ? FENCE_TAIL : 0);
    const window = rest.slice(0, room + 1);
    let cut = window.lastIndexOf("\n\n");
    if (cut < room / 2) cut = window.lastIndexOf("\n");
    if (cut < room / 2) cut = room;
    // 不拆开代理对
    if (/[\uD800-\uDBFF]/.test(rest[cut - 1] ?? "")) cut -= 1;
    let part = head + rest.slice(0, cut).trimEnd();
    rest = rest.slice(cut).replace(/^\n+/, "");
    if (markdown) {
      open = "";
      for (const line of part.split("\n"))
        if (/^\s{0,3}`{3}/.test(line)) open = open ? "" : line.trim();
      if (open) part += "\n```";
    }
    parts.push(part);
  }
  return parts;
}
