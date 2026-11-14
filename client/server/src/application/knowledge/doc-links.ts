import { nextFence } from "./doc-sections.js";

/** 文档里的一处链接：在第几行（1 起）、指向哪（原文里写的目标）。 */
export interface DocLink {
  line: number;
  target: string;
}

export interface DocLinks {
  links: DocLink[];
  /** 没找全：链接多得到了上限，或有特别长的行没看。 */
  truncated: boolean;
}

/** 超过这个长度的行不找链接（多半是内嵌的数据，不是人写的正文）。 */
const LINE_LIMIT = 4_000;
/** 链接目标最长多少字（更长的不当链接）。 */
const TARGET_LIMIT = 500;

/**
 * 找出一篇 Markdown 里的链接（需求「项目记忆、知识库与工作方式」K2-4，KH5）：行内写法 `[文字](目标)`、图片 `![说明](目标)`、
 * 引用写法的定义行 `[名字]: 目标`。代码块里的不算（引用块里的代码块也认），行内代码（成对的反引号之间）里的不算。
 * 纯函数；文档内容是不可信输入，只用线性的字符串操作，最多找 `limit` 处。
 */
export function extractLinks(lines: readonly string[], limit = 5_000): DocLinks {
  const links: DocLink[] = [];
  let truncated = false;
  let fence: { mark: string; length: number } | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const wasFenced = fence !== null;
    fence = nextFence(unquoted(line), fence);
    if (wasFenced || fence !== null) continue;
    if (line.length > LINE_LIMIT) {
      if (line.includes("](")) truncated = true;
      continue;
    }
    const definition = definitionTarget(line);
    if (definition !== null) {
      if (links.length >= limit) return { links, truncated: true };
      links.push({ line: index + 1, target: definition });
      continue;
    }
    const spans = codeSpans(line);
    let span = 0;
    let from = 0;
    for (;;) {
      const open = line.indexOf("](", from);
      if (open === -1) break;
      const end = closingParenthesis(line, open + 2);
      if (end === -1) {
        // 这一处没有右括号（或目标太长）：跳过它，接着看这一行后面的。
        from = open + 2;
        continue;
      }
      from = end + 1;
      // 在行内代码里的不算（`open` 只增不减，区间的指针跟着往前走）。
      while (span < spans.length && spans[span]![1] <= open) span += 1;
      if (span < spans.length && spans[span]![0] < open) continue;
      const target = cleanTarget(line.slice(open + 2, end));
      if (target === "") continue;
      if (links.length >= limit) return { links, truncated: true };
      links.push({ line: index + 1, target });
    }
  }
  return { links, truncated };
}

/** 去掉行首的引用标记（`> `，可以多层）：引用块里的围栏代码块同样要认出来。没有引用标记时原样返回。 */
function unquoted(line: string): string {
  let at = 0;
  let quoted = false;
  for (;;) {
    let next = at;
    while (next < line.length && next - at < 4 && line[next] === " ") next += 1;
    if (line[next] !== ">") break;
    quoted = true;
    at = next + 1;
    if (line[at] === " ") at += 1;
  }
  return quoted ? line.slice(at) : line;
}

/**
 * 这一行里的行内代码各占哪一段（`[起, 止)`）：一串反引号开头，到下一串同样长度的反引号为止；配不上对的那一串只是普通字符。
 * 每种长度的反引号串各记一份位置表，配对时指针只往前走，整体是线性的。
 */
function codeSpans(line: string): Array<[number, number]> {
  if (!line.includes("`")) return [];
  const runs: Array<{ at: number; length: number }> = [];
  for (let at = 0; at < line.length; ) {
    if (line[at] !== "`") {
      at += 1;
      continue;
    }
    let end = at + 1;
    while (line[end] === "`") end += 1;
    runs.push({ at, length: end - at });
    at = end;
  }
  const byLength = new Map<number, number[]>();
  runs.forEach((run, index) => {
    const same = byLength.get(run.length);
    if (same === undefined) byLength.set(run.length, [index]);
    else same.push(index);
  });
  const cursors = new Map<number, number>();
  const spans: Array<[number, number]> = [];
  let index = 0;
  while (index < runs.length) {
    const run = runs[index]!;
    const same = byLength.get(run.length)!;
    let cursor = cursors.get(run.length) ?? 0;
    while (cursor < same.length && same[cursor]! <= index) cursor += 1;
    cursors.set(run.length, cursor);
    if (cursor < same.length) {
      const close = runs[same[cursor]!]!;
      spans.push([run.at, close.at + close.length]);
      index = same[cursor]! + 1;
    } else {
      index += 1;
    }
  }
  return spans;
}

/**
 * 引用写法的定义行：最多缩进 3 格的 `[名字]: 目标`，方括号里不再有 `]`。目标要像个路径或网址（有 `/`、有扩展名、
 * 或以 `.`、`#` 开头）——`[注意]: 不要改这里`、`[1]: 作者. 书名` 这类只是正文。不是返回 null。
 */
function definitionTarget(line: string): string | null {
  let start = 0;
  while (start < 3 && line[start] === " ") start += 1;
  // 脚注的定义（`[^1]: 说明`）不是链接。
  if (line[start] !== "[" || line[start + 1] === "^") return null;
  const close = line.indexOf("]", start + 1);
  if (close === -1 || close === start + 1 || line[close + 1] !== ":") return null;
  const target = cleanTarget(line.slice(close + 2));
  return looksLikeTarget(target) ? target : null;
}

function looksLikeTarget(target: string): boolean {
  if (target === "" || target.length > TARGET_LIMIT) return false;
  if (target.includes("/") || target[0] === "." || target[0] === "#") return true;
  // 有扩展名：最后一个点后面是 1–8 个字母数字（后面可以跟锚点、查询、行号）。
  let end = target.length;
  for (const mark of ["#", "?"]) {
    const at = target.indexOf(mark);
    if (at !== -1 && at < end) end = at;
  }
  const dot = target.lastIndexOf(".", end - 1);
  if (dot <= 0) return false;
  let at = dot + 1;
  while (at < end && at - dot <= 8 && /[A-Za-z0-9]/u.test(target[at]!)) at += 1;
  return at > dot + 1 && (at === end || target[at] === ":");
}

/** 从 `from` 起找这个链接的右括号（目标里成对的括号算在目标里）；这一行里没有返回 -1。 */
function closingParenthesis(line: string, from: number): number {
  let depth = 0;
  const stop = Math.min(line.length, from + TARGET_LIMIT);
  for (let at = from; at < stop; at += 1) {
    const character = line[at];
    if (character === "(") depth += 1;
    else if (character === ")") {
      if (depth === 0) return at;
      depth -= 1;
    }
  }
  return -1;
}

/**
 * 括号里的内容 → 目标：去首尾空白、去掉尖括号；后面跟着标题（空白之后以引号或左括号开头）的去掉标题。
 * 空白后面不是标题的（`my file.md`），整段当目标。
 */
function cleanTarget(raw: string): string {
  const target = raw.trim();
  if (target.startsWith("<")) {
    const close = target.indexOf(">");
    return close === -1 ? "" : target.slice(1, close).trim();
  }
  for (let at = 0; at < target.length; at += 1) {
    if (target[at] !== " " && target[at] !== "\t") continue;
    const rest = target.slice(at).trimStart();
    return rest[0] === '"' || rest[0] === "'" || rest[0] === "(" ? target.slice(0, at) : target;
  }
  return target;
}

/** 常见的网址协议之外，`名字:` 后面跟 `//` 的也算网址；`文件.md:12` 这样后面只有行号的不算。 */
const KNOWN_SCHEMES = new Set(["http", "https", "mailto", "tel", "ftp", "file", "data", "javascript", "vscode", "obsidian", "slack", "lark", "feishu", "ssh", "git"]);
const NUL = String.fromCharCode(0);

/**
 * 链接目标里指向项目里文件的那一段路径（KH5）。返回 null 的：网址、页内锚点、明摆着在项目之外的（`~/…`、Windows 的盘符路径）、
 * `localhost:8080` 这样的主机与端口。其余的去掉 `#锚点`、`?查询`、结尾的行号（`:12`、`:12-20`、`:12:5`），百分号转义还原，
 * 反斜杠当成路径分隔符。返回的路径可能是相对的，也可能以 `/` 开头（按相对项目目录看）。
 */
export function localLinkPath(target: string): string | null {
  if (target === "" || target[0] === "#" || target[0] === "~" || target.startsWith("//")) return null;
  const colon = target.indexOf(":");
  if (colon > 0) {
    const scheme = target.slice(0, colon).toLowerCase();
    const schemeLike = /^[a-z][a-z0-9+.-]*$/u.test(scheme);
    if (schemeLike && (KNOWN_SCHEMES.has(scheme) || target.startsWith("//", colon + 1))) return null;
    // `C:\…`、`D:/…`：别的盘上的路径，不在项目里。
    if (colon === 1 && (target[2] === "\\" || target[2] === "/")) return null;
  }
  let path = target;
  const hash = path.indexOf("#");
  if (hash !== -1) path = path.slice(0, hash);
  const query = path.indexOf("?");
  if (query !== -1) path = path.slice(0, query);
  // 结尾的行号（也可能还带列号）：最后一个冒号后面只有数字（或 `数字-数字`），最多去两段。
  let lineReference = false;
  for (let round = 0; round < 2; round += 1) {
    const last = path.lastIndexOf(":");
    if (last <= 0 || !isLineReference(path.slice(last + 1))) break;
    path = path.slice(0, last);
    lineReference = true;
  }
  // 「名字:数字」而名字里没有点也没有分隔符：多半是主机与端口，不是文件。
  if (lineReference && !path.includes("/") && !path.includes("\\") && !path.includes(".")) return null;
  if (path.includes("%")) {
    try {
      path = decodeURIComponent(path);
    } catch {
      // 转义写错了：按原样查。
    }
  }
  path = path.replaceAll("\\", "/");
  return path === "" || path.includes(NUL) ? null : path;
}

function isLineReference(value: string): boolean {
  if (value === "" || value.length > 20) return false;
  let dashes = 0;
  for (let at = 0; at < value.length; at += 1) {
    const character = value[at]!;
    if (character === "-") dashes += 1;
    else if (character < "0" || character > "9") return false;
  }
  return dashes <= 1 && value[0] !== "-" && value.at(-1) !== "-";
}
