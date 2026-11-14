import { parseFrontmatter } from "./doc-meta.js";

/**
 * 把一篇 Markdown 按标题切成节（需求「项目记忆、知识库与工作方式」K2-2）：看大纲、按章节读、按章节搜都用它。
 * 纯函数。文档内容是不可信输入：只用线性的字符串操作（上级标题用栈维护，不回扫），特别长的行不当标题，节数有上限。
 */
export interface DocSection {
  /** 大纲里的序号，从 1 起（按出现的先后）。 */
  index: number;
  /** 标题层级 1–6；0 = 第一个标题之前的那一段（没有标题）。 */
  level: number;
  /** 标题文字；开头那一段为空串。 */
  title: string;
  /** 上面各级标题（从外到里，不含自己）。 */
  trail: string[];
  /** 这一节从第几行开始（1 起，标题那一行）。 */
  startLine: number;
  /** 自己的内容到第几行为止（不含；下一个标题之前）。 */
  endLine: number;
  /** 连同子节到第几行为止（不含；下一个同级或更高级的标题之前）。 */
  subtreeEnd: number;
  /** 自己的字数（含标题行）。 */
  chars: number;
  /** 连同子节的字数。 */
  subtreeChars: number;
}

export interface SectionedDoc {
  /** 全文按行（不含行尾的换行；`\r` 与开头的 BOM 已去掉）。 */
  lines: string[];
  sections: DocSection[];
}

/** 超过这个长度的行不当标题（同 doc-meta 的做法）。 */
const LINE_LIMIT = 2_000;
const TITLE_LIMIT = 300;
/** 一篇最多切多少节：再多的标题当正文（并在最后一节里）。正常文档到不了；防的是全是标题的病态文件。 */
const SECTION_LIMIT = 20_000;

/** 按位置截取，但不把一个字（代理对）切成两半——切点落在一对中间时往里收一位。 */
export function sliceWhole(text: string, start: number, end: number = text.length): string {
  let from = Math.max(0, start);
  let to = Math.min(text.length, end);
  const high = (at: number) => (text.charCodeAt(at) & 0xfc00) === 0xd800;
  const low = (at: number) => (text.charCodeAt(at) & 0xfc00) === 0xdc00;
  if (from > 0 && from < text.length && low(from) && high(from - 1)) from += 1;
  if (to > 0 && to < text.length && high(to - 1) && low(to)) to -= 1;
  return from >= to ? "" : text.slice(from, to);
}

/** 这一行是不是标题：最多缩进 3 格，`#` 到 `######` 后面跟空白。返回层级与标题文字；不是返回 null。 */
function headingOf(line: string): { level: number; title: string } | null {
  if (line.length > LINE_LIMIT) return null;
  let start = 0;
  while (start < 3 && line[start] === " ") start += 1;
  if (line[start] !== "#") return null;
  let end = start + 1;
  while (end - start < 7 && line[end] === "#") end += 1;
  const level = end - start;
  if (level > 6 || (line[end] !== " " && line[end] !== "\t")) return null;
  let title = line.slice(end).trim();
  // 行尾的闭合井号去掉（前面要有空白，`C#` 不动）。
  let tail = title.length;
  while (tail > 0 && title[tail - 1] === "#") tail -= 1;
  if (tail < title.length && (tail === 0 || title[tail - 1] === " " || title[tail - 1] === "\t")) title = title.slice(0, tail).trim();
  return { level, title: title.length > TITLE_LIMIT ? sliceWhole(title, 0, TITLE_LIMIT) : title };
}

/** 围栏的开关：返回这一行之后的围栏状态。 */
export function nextFence(line: string, fence: { mark: string; length: number } | null): { mark: string; length: number } | null {
  const trimmed = line.trimStart();
  const mark = trimmed[0];
  if (mark !== "`" && mark !== "~") return fence;
  let run = 1;
  while (trimmed[run] === mark) run += 1;
  if (run < 3) return fence;
  if (fence === null) {
    // 反引号围栏的开头那一行后面不能再有反引号：```` ```npm install``` ```` 是一行里的代码，不是围栏。
    return mark === "`" && trimmed.includes("`", run) ? null : { mark, length: run };
  }
  return fence.mark === mark && run >= fence.length && trimmed.slice(run).trim() === "" ? null : fence;
}

export function splitSections(input: string): SectionedDoc {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const lines = text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  // 文档头部不算正文：从它后面那一行开始切。
  const frontmatter = parseFrontmatter(text);
  let first = 0;
  if (frontmatter !== null) {
    // 头部占了几行 = 它结束位置之前有几个换行；整篇只有头部（结尾没有换行）时没有正文。
    for (let at = text.indexOf("\n"); at !== -1 && at < frontmatter.bodyStart; at = text.indexOf("\n", at + 1)) first += 1;
    if (frontmatter.bodyStart >= text.length && !text.endsWith("\n")) first = lines.length;
  }
  // 最后一行是空行（文件以换行结尾）时不算进最后一节。
  const lastLine = lines.length > 0 && lines.at(-1) === "" ? lines.length : lines.length + 1;
  const sections: DocSection[] = [];
  // 还没结束的各级标题（从外到里）：新标题进来时，层级不小于它的都结束了，剩下的就是它的上级。
  const ancestors: DocSection[] = [];
  const open = (level: number, title: string, startLine: number): void => {
    while (ancestors.length > 0 && ancestors.at(-1)!.level >= level) ancestors.pop()!.subtreeEnd = startLine;
    const section: DocSection = { index: sections.length + 1, level, title, trail: ancestors.map((ancestor) => ancestor.title), startLine, endLine: lastLine, subtreeEnd: lastLine, chars: 0, subtreeChars: 0 };
    sections.push(section);
    if (level > 0) ancestors.push(section);
  };
  let fence: { mark: string; length: number } | null = null;
  for (let index = first; index < lines.length; index += 1) {
    const line = lines[index]!;
    const wasFenced = fence !== null;
    fence = nextFence(line, fence);
    const heading = wasFenced || fence !== null || sections.length >= SECTION_LIMIT ? null : headingOf(line);
    if (heading !== null) {
      const current = sections.at(-1);
      if (current !== undefined) current.endLine = index + 1;
      open(heading.level, heading.title, index + 1);
    } else if (sections.length === 0 && line.trim() !== "") {
      // 第一个标题之前有内容：单独算一段。
      open(0, "", index + 1);
    }
  }
  // 整篇只有一个一级标题时它就是文档的标题：不放进各节的上级标题里（结果里已经有路径，重复一遍只占字数）。
  const topLevel = sections.filter((section) => section.level === 1);
  if (topLevel.length === 1) {
    const title = topLevel[0]!.title;
    for (const section of sections) {
      if (section.trail[0] === title) section.trail = section.trail.slice(1);
    }
  }
  const charsBefore: number[] = new Array<number>(lines.length + 2).fill(0);
  for (let index = 0; index < lines.length; index += 1) charsBefore[index + 2] = charsBefore[index + 1]! + lines[index]!.length + 1;
  const charsIn = (from: number, to: number): number => Math.max(0, charsBefore[Math.min(to, lines.length + 1)]! - charsBefore[from]!);
  for (const section of sections) {
    // 开头那一段没有子节。
    if (section.level === 0) section.subtreeEnd = section.endLine;
    section.chars = charsIn(section.startLine, section.endLine);
    section.subtreeChars = charsIn(section.startLine, section.subtreeEnd);
  }
  return { lines, sections };
}

/** 一节的文字：`subtree` 为真时连同子节。 */
export function sectionText(doc: SectionedDoc, section: DocSection, subtree: boolean): string {
  return doc.lines.slice(section.startLine - 1, (subtree ? section.subtreeEnd : section.endLine) - 1).join("\n");
}

/**
 * 这一节的直接子节：它里面不被别的子节包着的那些。层级可以不连续也可以不齐——`## A` 下面先 `#### a1` 再 `### a2`，
 * 两个都是 A 的直接子节。
 */
export function childSections(doc: SectionedDoc, section: DocSection): DocSection[] {
  if (section.level === 0) return [];
  const children: DocSection[] = [];
  let covered = 0;
  // `index` 从 1 起，所以 `sections[section.index]` 正是它后面那一节。
  for (let at = section.index; at < doc.sections.length; at += 1) {
    const candidate = doc.sections[at]!;
    if (candidate.startLine >= section.subtreeEnd) break;
    if (candidate.startLine < covered) continue;
    children.push(candidate);
    covered = candidate.subtreeEnd;
  }
  return children;
}

export interface SectionMatch {
  /** 命中了几个不同的词（内容里的，加上只在标题路径 / 文档标题里的）。 */
  matched: number;
  /** 其中出现在这一节自己内容里的有几个。 */
  bodyMatched: number;
  /** 一共命中多少次（每个词最多算 5 次）。 */
  hits: number;
  /** 有几个词出现在标题或上级标题里。 */
  titleHits: number;
  /** 命中的几行（原文，已截短）。 */
  snippet: string[];
}

/**
 * 词在这一行原文里的位置（摘录以它为中心）。比对时去掉了空白（文档写「5 万行」，搜「5万」也算命中），
 * 所以原文里直接找不到时，逐字对回去掉空白之前的位置。对不上（大小写转换改了字数的少数文字）返回 0。
 */
function positionOf(original: string, term: string): number {
  const direct = original.toLowerCase().indexOf(term);
  if (direct !== -1) return direct;
  const positions: number[] = [];
  let stripped = "";
  for (let index = 0; index < original.length; index += 1) {
    const character = original[index]!;
    if (character.trim() === "") continue;
    const lower = character.toLowerCase();
    stripped += lower;
    for (let count = 0; count < lower.length; count += 1) positions.push(index);
  }
  const at = stripped.indexOf(term);
  return at === -1 ? 0 : (positions[at] ?? 0);
}

/**
 * 在一节里找这些词（都已小写、不含空白；`lowerLines` 是全文按行的小写、去掉了空白，见 knowledge-content 的 searchable）。词出现在这一节自己的内容里算命中；没在内容里、但在它的
 * 标题路径或文档标题（`context`，已小写）里的也算——搜「导出 队列」能找到《订单导出 技术设计》里讲队列的那一节。
 * 但至少要有一个词出现在这一节自己的内容里（否则标题里带这个词的文档每一节都会命中）。一个都没有返回 null。
 * 摘录最多 `snippetLines` 行、合计不超过 `snippetChars` 字，每行以第一处命中为中心截短。
 */
export function matchSection(
  doc: SectionedDoc,
  lowerLines: readonly string[],
  section: DocSection,
  terms: readonly string[],
  options: { snippetLines: number; snippetChars: number; context?: string },
): SectionMatch | null {
  const heading = `${[...section.trail, section.title].join(" ")} ${options.context ?? ""}`.toLowerCase().replace(/\s+/gu, "");
  let matched = 0;
  let inBody = 0;
  let hits = 0;
  let titleHits = 0;
  const snippet: string[] = [];
  let snippetLeft = options.snippetChars;
  const seen = new Set<number>();
  for (const term of terms) {
    let count = 0;
    if (heading.includes(term)) titleHits += 1;
    for (let line = section.startLine - 1; line < section.endLine - 1 && count < 5; line += 1) {
      const lower = lowerLines[line];
      if (lower === undefined) break;
      let from = lower.indexOf(term);
      if (from === -1) continue;
      while (from !== -1 && count < 5) {
        count += 1;
        from = lower.indexOf(term, from + term.length);
      }
      // 标题行不放进摘录（结果里已经有章节路径）。
      if (line === section.startLine - 1 && section.level > 0) continue;
      if (seen.has(line) || snippet.length >= options.snippetLines || snippetLeft <= 0) continue;
      seen.add(line);
      const original = doc.lines[line]!.trim();
      const at = positionOf(original, term);
      const width = Math.min(140, snippetLeft);
      const start = Math.max(0, Math.min(at - Math.floor(width / 3), original.length - width));
      const cut = sliceWhole(original, start, start + width);
      const piece = (start > 0 ? "…" : "") + cut + (start + width < original.length ? "…" : "");
      snippet.push(piece);
      snippetLeft -= piece.length;
    }
    if (count > 0) {
      matched += 1;
      inBody += 1;
      hits += count;
    } else if (heading.includes(term)) {
      matched += 1;
    }
  }
  return inBody === 0 ? null : { matched, bodyMatched: inBody, hits, titleHits, snippet };
}
