/* eslint-disable no-restricted-syntax -- 这个文件里的中文是用来认用户文档的目录名、文件名与状态词的（团队的文档多半用中文），不是界面文字 */
import {
  isKnowledgeDocType,
  knowledgeLifecycleOfType,
  normalizeRequirementKey,
  type KnowledgeDocType,
  type KnowledgeLifecycle,
} from "@suduo/client-contracts";

/**
 * 从一篇 Markdown 里认出知识库清点要的东西（需求「项目记忆、知识库与工作方式」K2-1，KR3–KR6）：标题、类型、状态、
 * 关联的需求、字数。纯函数：只看路径与文字，不碰文件系统。认不出的就留空，不猜。
 *
 * 文件内容与文件名都是不可信输入（独立复核 H1）：这里的正则都是线性的，参与解析的单行有长度上限，
 * 取出的字符串都截短并复制一份（不引用整篇原文，免得清点缓存把全文留在内存里，复核 M3）。
 */
export interface DocMeta {
  title: string;
  docType: KnowledgeDocType;
  /** 类型是按目录名推断的（头部没写，或写的不认识）。 */
  typeInferred: boolean;
  lifecycle: KnowledgeLifecycle;
  status: string | null;
  requirementKey: string | null;
  /** 这是一篇需求文档，且 `requirementKey` 来自它自己的 `id`（「已结束」的继承优先看这样的文档）。 */
  ownsRequirement: boolean;
  /** 文档头部自己写的更新日期（`updated`、`updated_at`、`last_updated`、`modified`）：当天零点的时间戳；没写或认不出为 null。 */
  declaredAt: number | null;
  chars: number;
  lines: number;
  hasFrontmatter: boolean;
}

/** 参与解析的单行最长多少字（更长的行不看）；标题、状态、需求标识最长多少字。 */
const LINE_LIMIT = 2_000;
const TITLE_LIMIT = 300;
const STATUS_LIMIT = 60;
const REFERENCE_LIMIT = 120;
/** 头部最多看多少行、标题最多往下找多少行。 */
const FRONTMATTER_LINES = 200;
const HEADING_LINES = 400;

/** 文档头部里类型的别名 → 标准类型。 */
const TYPE_ALIASES: Readonly<Record<string, KnowledgeDocType>> = {
  overview: "project_overview",
  lessons: "lesson",
  lesson_learned: "lesson",
  lessons_learned: "lesson",
  spec: "module_spec",
  module: "module_spec",
  api: "interface_doc",
  interface: "interface_doc",
  decision: "adr",
  requirements: "requirement",
  tech_design: "technical_design",
  design: "technical_design",
  task: "dev_task",
};

/** 开发计划目录里按文件名再分：技术设计 / 开发任务 / 计划。 */
function planKind(fileName: string): KnowledgeDocType {
  const words = latinWords(fileName);
  if (fileName.includes("技术设计") || words.has("design") || words.has("designs")) return "technical_design";
  if (fileName.includes("任务") || words.has("task") || words.has("tasks")) return "dev_task";
  return "plan";
}

/**
 * 按目录名推断类型（KR3，中英都认）。中文按包含的词；英文按整词（`explanation` 里的 plan、`perspectives` 里的 spec 不算，复核 L1）。
 */
const DIRECTORY_RULES: ReadonlyArray<{ chinese: readonly string[]; words: readonly string[]; type(fileName: string): KnowledgeDocType }> = [
  { chinese: ["架构"], words: ["architecture", "architectures"], type: () => "architecture" },
  { chinese: ["需求"], words: ["requirement", "requirements"], type: () => "requirement" },
  { chinese: [], words: ["design", "designs"], type: () => "technical_design" },
  { chinese: ["开发计划", "计划"], words: ["plan", "plans", "planning"], type: planKind },
  { chinese: ["模块规格", "规格"], words: ["spec", "specs", "specification", "specifications"], type: () => "module_spec" },
  { chinese: ["接口"], words: ["api", "apis", "interface", "interfaces"], type: () => "interface_doc" },
  { chinese: ["经验", "踩坑"], words: ["lesson", "lessons"], type: () => "lesson" },
  { chinese: ["决策"], words: ["decision", "decisions", "adr", "adrs"], type: () => "adr" },
  { chinese: ["报表", "汇报"], words: ["report", "reports"], type: () => "report" },
];

/** 归档目录：去掉开头的序号后，目录名就是这些词之一（`LK-20-邮件归档功能` 这种不算，复核 L1）。 */
const ARCHIVE_NAMES = new Set(["归档", "存档", "archive", "archives", "archived"]);
const TEMPLATE_FILE = /^_(模板|template)_/iu;

/** 已结束的状态（KR6）：已交付、已取消这一类；ADR 的被取代、已废弃也算。英文看第一个词，中文看开头。 */
const ENDED_WORDS = new Set(["delivered", "cancelled", "canceled", "done", "closed", "completed", "complete", "released", "shipped", "superseded", "deprecated"]);
const ENDED_CHINESE = ["已交付", "已取消", "已完成", "已关闭", "已发布", "已废弃", "已被取代", "已取代"];
/** 只有两个字的「完成」「取消」：后面不能紧跟别的字（「完成度 80%」「取消中」不是已结束）。 */
const ENDED_SHORT = /^(完成|取消)(?![\p{L}\p{N}])/u;

export function isEndedStatus(status: string | null): boolean {
  if (status === null) return false;
  const text = status.trim().toLowerCase();
  const word = /^[a-z]+/u.exec(text)?.[0];
  return word !== undefined ? ENDED_WORDS.has(word) : ENDED_CHINESE.some((prefix) => text.startsWith(prefix)) || ENDED_SHORT.test(text);
}

/** 名字里的英文整词（小写）：按非字母断开。 */
function latinWords(name: string): Set<string> {
  return new Set(
    name
      .toLowerCase()
      .split(/[^a-z]+/u)
      .filter((word) => word !== ""),
  );
}

/** 复制一份并截短：不让返回的字符串引用整篇原文。 */
function detach(value: string, limit: number): string {
  return Buffer.from(value.length > limit ? value.slice(0, limit) : value, "utf8").toString("utf8");
}

/**
 * 文档头部（frontmatter）：只认开头 `---` 到下一个 `---` 之间、顶格写的 `键: 值`。值去掉引号与行尾的 `# 注释`；
 * 嵌套、列表不解析，多行值（`>`、`|`）当空（清点用不到）。开头 `---` 后面第一行不是 `键:` 的不算头部
 * （那是一条分隔线）。没有头部返回 null。
 */
export function parseFrontmatter(text: string): { fields: Record<string, string>; bodyStart: number } | null {
  const offset = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const firstBreak = text.indexOf("\n", offset);
  if (firstBreak === -1 || text.slice(offset, firstBreak).trim() !== "---") return null;
  const fields: Record<string, string> = {};
  let position = firstBreak + 1;
  let first = true;
  for (let count = 0; count < FRONTMATTER_LINES && position <= text.length; count += 1) {
    const lineBreak = text.indexOf("\n", position);
    const end = lineBreak === -1 ? text.length : lineBreak;
    const next = lineBreak === -1 ? text.length + 1 : lineBreak + 1;
    const length = end - position;
    const line = length > LINE_LIMIT ? "" : text.slice(position, end).replace(/\r$/u, "");
    if (line.trim() === "---") return { fields, bodyStart: Math.min(next, text.length) };
    const colon = line.indexOf(":");
    const key = colon > 0 ? line.slice(0, colon) : "";
    const isField = /^[A-Za-z_][\w-]*$/u.test(key);
    if (first && line.trim() !== "" && !isField) return null;
    if (line.trim() !== "") first = false;
    if (isField) {
      const name = key.toLowerCase();
      if (!(name in fields)) fields[name] = cleanValue(line.slice(colon + 1));
    }
    position = next;
  }
  return null;
}

/** 头部里写的日期（`2026-11-13` 开头，分隔符也认 `/`、`.`）→ 本机时区当天零点；认不出为 null。 */
export function declaredDate(value: string | undefined): number | null {
  if (value === undefined || value.length < 8 || value.length > 40) return null;
  const match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/u.exec(value.trim());
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1990 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(year, month - 1, day);
  // 这个月没有这一天（2 月 31 日）：不认。
  return date.getMonth() === month - 1 ? date.getTime() : null;
}

/** 头部里的值：去引号、去行尾注释（空白后面的 `#` 起）。逐步用字符串操作，不用会回溯的正则。 */
function cleanValue(raw: string): string {
  const value = raw.trim();
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const close = value.indexOf(quote, 1);
    if (close !== -1) {
      const rest = value.slice(close + 1).trim();
      if (rest === "" || rest.startsWith("#")) return value.slice(1, close).trim();
    }
  }
  // YAML 的多行值标记：值在后面几行里，不解析。
  if (/^[>|][+-]?$/u.test(value)) return "";
  let cut = value.length;
  for (let index = 1; index < value.length; index += 1) {
    if (value[index] === "#" && (value[index - 1] === " " || value[index - 1] === "\t")) {
      cut = index;
      break;
    }
  }
  return value.slice(0, cut).trim();
}

/** 第一个一级标题（跳过代码块里的）；只看正文前面一段、不看特别长的行。 */
function firstHeading(text: string, start: number): string | null {
  let fence: { mark: string; length: number } | null = null;
  // 文件开头的 BOM 不算第一行的内容（不然第一行的标题认不出来）。
  let position = start === 0 && text.charCodeAt(0) === 0xfeff ? 1 : start;
  for (let count = 0; count < HEADING_LINES && position < text.length; count += 1) {
    const lineBreak = text.indexOf("\n", position);
    const end = lineBreak === -1 ? text.length : lineBreak;
    const tooLong = end - position > LINE_LIMIT;
    const line = tooLong ? "" : text.slice(position, end);
    position = end + 1;
    const trimmed = line.trimStart();
    const mark = trimmed[0];
    if (mark === "`" || mark === "~") {
      let run = 1;
      while (trimmed[run] === mark) run += 1;
      if (run >= 3) {
        // 围栏：同一种字符、不比开头短的才关上（四个反引号里的三个反引号不算）。
        if (fence === null) fence = { mark, length: run };
        else if (fence.mark === mark && run >= fence.length && trimmed.slice(run).trim() === "") fence = null;
        continue;
      }
    }
    if (fence !== null || tooLong) continue;
    if (line[0] !== "#" || (line[1] !== " " && line[1] !== "\t")) continue;
    let title = line.slice(1).trim();
    // 行尾的 `#`（闭合写法）与它前面的空白去掉。
    let tail = title.length;
    while (tail > 0 && title[tail - 1] === "#") tail -= 1;
    if (tail < title.length && (tail === 0 || title[tail - 1] === " " || title[tail - 1] === "\t")) title = title.slice(0, tail).trim();
    if (title !== "") return title;
  }
  return null;
}

function typeFromFrontmatter(value: string | undefined): KnowledgeDocType | null {
  if (value === undefined || value === "") return null;
  const key = value.toLowerCase().replace(/[-\s]+/gu, "_");
  if (isKnowledgeDocType(key) && key !== "other") return key;
  return TYPE_ALIASES[key] ?? null;
}

/**
 * 按目录名推断类型：从离文件最近的目录往上找第一个对得上的；直接放在知识库根下的，名字像总览 / README 的是项目总览，
 * 其余是 other。`directories` 是知识库目录之内的各级目录名（不含知识库目录本身）。
 */
export function inferDocType(directories: readonly string[], fileName: string): KnowledgeDocType {
  for (let index = directories.length - 1; index >= 0; index -= 1) {
    const directory = directories[index]!;
    const words = latinWords(directory);
    const rule = DIRECTORY_RULES.find((entry) => entry.chinese.some((term) => directory.includes(term)) || entry.words.some((word) => words.has(word)));
    if (rule !== undefined) return rule.type(fileName);
  }
  if (directories.length > 0) return "other";
  const words = latinWords(fileName);
  return fileName.includes("总览") || words.has("overview") || /^readme(\.|$)/iu.test(fileName) ? "project_overview" : "other";
}

/** 目录是不是归档目录：去掉开头的序号与分隔符后，名字就是「归档」「archive」之类。 */
export function isArchiveDirectory(directory: string): boolean {
  return ARCHIVE_NAMES.has(directory.replace(/^\d+[-_.\s]*/u, "").toLowerCase());
}

/**
 * 值里的第一个需求编号（「LK-12」「LK-12, LK-13」「见 REQ-003 与 LK-9」都取第一个）。编号两侧不能紧挨字母、数字、
 * `-`、`_`：`suduo-lark-comments-001` 这样的标识串不是编号，不从里面抠一段出来（复核 M1）。
 */
function keyIn(value: string | undefined): string | null {
  if (value === undefined) return null;
  const match = /(?<![A-Za-z0-9_-])[A-Za-z]{1,8}-\d{1,9}(?![A-Za-z0-9_-])/u.exec(value);
  return match === null ? null : normalizeRequirementKey(match[0]);
}

/**
 * 头部里写的需求标识：里面有编号就取编号；没有编号、但写了别的（需求文档的 id 是一段名字时，技术设计里引用的也是它）
 * 就原样用——它不会和看板条目对上，只用来把同一条需求的几篇文档归到一起、跟着需求文档的状态算「已结束」。
 */
function referenceIn(value: string | undefined): string | null {
  if (value === undefined) return null;
  const text = value.trim();
  const key = keyIn(text);
  if (key !== null) return key;
  // 空的、太长的、模板里没填的占位（`<绑定的需求 id>`）不算。
  if (text === "" || text.length > REFERENCE_LIMIT || (text.startsWith("<") && text.endsWith(">"))) return null;
  return detach(text, REFERENCE_LIMIT);
}

/**
 * 认出一篇文档的清点信息。`pathInDocs` 是相对知识库目录的路径（用 `/` 分隔）。
 * 关联的需求（KR5）：需求文档先看它自己的 `id`（它就是这条需求）；其余依次看头部的 `requirement_id`、`related_requirement`、
 * `requirement`、`requirement_key`；最后，不是常青知识的文档看文件名开头的编号（`LK-12-….md`）——常青文档的文件名不看
 * （`ADR-0028-….md` 不是需求编号）。
 */
export function parseDocMeta(pathInDocs: string, text: string): DocMeta {
  const segments = pathInDocs.split("/").filter((segment) => segment !== "");
  const fileName = segments.at(-1) ?? pathInDocs;
  const directories = segments.slice(0, -1);
  const baseName = fileName.replace(/\.[^.]+$/u, "");
  const frontmatter = parseFrontmatter(text);
  const fields = frontmatter?.fields ?? {};

  const declared = typeFromFrontmatter(fields["doc_type"]);
  const docType = declared ?? inferDocType(directories, fileName);
  const template = TEMPLATE_FILE.test(fileName);
  const archived = directories.some((directory) => isArchiveDirectory(directory));
  const byType = knowledgeLifecycleOfType(docType);
  const lifecycle: KnowledgeLifecycle = template ? "template" : archived ? "archived" : byType;

  const status = fields["status"] === undefined || fields["status"] === "" ? null : detach(fields["status"], STATUS_LIMIT);
  const ownKey = docType === "requirement" ? referenceIn(fields["id"]) : null;
  const requirementKey =
    ownKey ??
    referenceIn(fields["requirement_id"]) ??
    referenceIn(fields["related_requirement"]) ??
    referenceIn(fields["requirement"]) ??
    referenceIn(fields["requirement_key"]) ??
    (byType === "evergreen" ? null : keyIn(/^[A-Za-z]{1,8}-\d{1,9}(?=[-_.\s]|$)/u.exec(baseName)?.[0]));

  const heading = (fields["title"] ?? "") !== "" ? fields["title"]! : (firstHeading(text, frontmatter?.bodyStart ?? 0) ?? baseName);
  return {
    title: detach(heading, TITLE_LIMIT),
    docType,
    typeInferred: declared === null,
    lifecycle,
    status,
    requirementKey,
    ownsRequirement: ownKey !== null,
    declaredAt: declaredDate(["updated", "updated_at", "last_updated", "modified", "last_modified"].map((key) => fields[key]).find((value) => value !== undefined && value !== "")),
    chars: text.length,
    lines: text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0),
    hasFrontmatter: frontmatter !== null,
  };
}
