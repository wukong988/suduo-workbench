/**
 * 项目知识库（ADR-0028 及其修订注记；需求「项目记忆、知识库与工作方式」K2）：知识在项目本机目录的 Markdown 文档里，
 * SuDuo 只读地清点、归类、按需求编号关联。知识按生命周期分三类：常青知识（总览、架构、模块规格、接口、经验、决策）、
 * 需求过程文档（需求、技术设计、开发任务、计划、汇报）、工作记忆（不在这里，见项目记忆与结论笔记）。
 */

/** 文档类型（文档头部的 `doc_type`；没有时按所在目录名推断，推不出是 other，KR3）。 */
export const KNOWLEDGE_DOC_TYPES = [
  "project_overview",
  "architecture",
  "module_spec",
  "interface_doc",
  "lesson",
  "adr",
  "requirement",
  "technical_design",
  "dev_task",
  "plan",
  "report",
  "other",
] as const;

export type KnowledgeDocType = (typeof KNOWLEDGE_DOC_TYPES)[number];

export function isKnowledgeDocType(value: unknown): value is KnowledgeDocType {
  return typeof value === "string" && (KNOWLEDGE_DOC_TYPES as readonly string[]).includes(value);
}

/**
 * 生命周期（KR4）：evergreen 常青知识；process 需求过程文档；archived 归档目录下的（只是历史快照）；
 * template 模板文件（不计入）；other 认不出类型的。
 */
export type KnowledgeLifecycle = "evergreen" | "process" | "archived" | "template" | "other";

const EVERGREEN_TYPES: readonly KnowledgeDocType[] = ["project_overview", "architecture", "module_spec", "interface_doc", "lesson", "adr"];
const PROCESS_TYPES: readonly KnowledgeDocType[] = ["requirement", "technical_design", "dev_task", "plan", "report"];

/** 类型属于哪一类（不看是不是在归档目录、是不是模板——那两种由路径决定）。 */
export function knowledgeLifecycleOfType(type: KnowledgeDocType): "evergreen" | "process" | "other" {
  if (EVERGREEN_TYPES.includes(type)) return "evergreen";
  if (PROCESS_TYPES.includes(type)) return "process";
  return "other";
}

/**
 * 需求编号（KR5）：形如「字母-数字」（`LK-12`、`REQ-1`），字母归一成大写。不像编号的返回 null——不猜。
 * 会话所属需求的编号（`REQ-n` / `LK-n`）、文档关联的需求、记忆的需求标签都用它比对。
 */
export function normalizeRequirementKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^([A-Za-z]{1,8})-(\d{1,9})$/u.exec(value.trim());
  if (match === null) return null;
  return `${match[1]!.toUpperCase()}-${String(Number(match[2]))}`;
}

/**
 * 上限（KR1、KR8）：最多清点几篇、最多看多少个目录项（文件与目录都算）、几层目录；知识库位置的长度；
 * 预览单篇最多多少字；单篇超过多少字节不解析正文。
 */
export const KNOWLEDGE_LIMITS = {
  docs: 5000,
  entries: 50_000,
  depth: 8,
  docsPath: 200,
  previewChars: 400_000,
  parseBytes: 2 * 1024 * 1024,
  /** 体检（KH6）：每类最多列几条、过时的常青文档最多几篇、一篇里失效的链接最多列几处；一次最多查多少处链接。 */
  healthItems: 50,
  healthStale: 10,
  healthLinksPerDoc: 5,
  healthLinks: 20_000,
  /** 会话开场的知识库目录（KS7）：常青知识最多几篇、合计多少字；当前需求的文档最多几篇。 */
  openingDocs: 40,
  openingChars: 3000,
  openingRequirementDocs: 10,
  /** 搜索（KS5）：一次最多几条、缺省几条、一篇文档最多出几节、每条摘录多少字、关键字最多几个词。 */
  searchResults: 20,
  searchDefault: 8,
  searchPerDoc: 3,
  snippetChars: 300,
  searchTerms: 8,
  /** 按章节读（KS5）：一节最多给多少字；不给章节时多短的文档直接给全文；大纲最多列多少节。 */
  readChars: 10_000,
  wholeDocChars: 10_000,
  outlineSections: 300,
  /** 进程里最多缓存多少字的文档正文（超出的按最近使用淘汰，用到时现读）。 */
  contentCacheChars: 16_000_000,
} as const;

/** 知识库位置的缺省值（相对项目的本机目录）。 */
export const DEFAULT_KNOWLEDGE_DOCS_PATH = "docs";

export interface KnowledgeDocDto {
  /** 相对项目本机目录的路径，用 `/` 分隔。 */
  path: string;
  /** 头部的 title；没有取第一个一级标题；再没有取文件名。 */
  title: string;
  docType: KnowledgeDocType;
  /** 类型是按目录名推断的（头部没写 `doc_type`，或写的不认识）。 */
  typeInferred: boolean;
  lifecycle: KnowledgeLifecycle;
  /** 头部写的状态，原样；没有为 null。 */
  status: string | null;
  /** 已结束（KR6）：自己的状态，或它关联的需求文档的状态，是已交付 / 已取消这一类。 */
  ended: boolean;
  /**
   * 关联的需求（KR5）：编号（`LK-12`、`REQ-1`，能和会话所属的需求对上），或文档头部写的别的标识（原样，只用来把同一条需求的
   * 文档归到一起）；没有为 null。
   */
  requirementKey: string | null;
  chars: number;
  lines: number;
  modifiedAt: number;
  hasFrontmatter: boolean;
}

/** 知识库的设置（KR1）：只存本机。 */
export interface ProjectKnowledgeSettingsDto {
  /** 在这个项目的会话里使用知识库（K2-2 起生效：开场带目录、挂检索工具）。 */
  enabled: boolean;
  /** 知识库位置：相对项目的本机目录。 */
  docsPath: string;
}

export type UpdateProjectKnowledgeSettingsRequest = Partial<ProjectKnowledgeSettingsDto>;

/**
 * 知识库目录的情况：unmapped 项目没有关联本机目录；missing 本机目录里没有这个位置（或它不是目录、指到了目录之外）；
 * ready 找到了。
 */
export type KnowledgeLocationState = "unmapped" | "missing" | "ready";

export interface ProjectKnowledgeResponse {
  settings: ProjectKnowledgeSettingsDto;
  location: {
    state: KnowledgeLocationState;
    /** 项目的本机目录（绝对路径）；没关联为 null。 */
    projectRoot: string | null;
    /** 知识库目录在不在某个 git 仓库里（KR7：不在只提醒）；没找到目录时为 null。 */
    versionControlled: boolean | null;
  };
  /** 清点到的文档（含归档与模板，由界面分开显示），按路径排。 */
  docs: KnowledgeDocDto[];
  /** 超过上限、没清点完（KR8）。 */
  truncated: boolean;
}

export interface KnowledgeDocContentResponse {
  path: string;
  content: string;
  /** 太长，只给了前一部分。 */
  truncated: boolean;
}

/**
 * 会话里的知识库工具（需求「项目记忆、知识库与工作方式」K2-2，KS1–KS9）：搜知识库、看文档大纲、按章节读。
 * 项目有知识库且「使用知识库」开着时，需求会话、项目会话、从 Lark 行开的会话（及它们的委派子会话、评审会话、并行试做的版本）
 * 挂上；三个都只读、直接执行。讨论里的任务不挂。名字不在 SuDuoToolName 里（同 Lark、记忆工具）。
 */
export const SUDUO_DOCS_TOOL_NAMES = ["suduo_docs_search", "suduo_docs_outline", "suduo_docs_read", "suduo_docs_check"] as const;

export type SuDuoDocsToolName = (typeof SUDUO_DOCS_TOOL_NAMES)[number];

export function isSuDuoDocsToolName(value: string): value is SuDuoDocsToolName {
  return (SUDUO_DOCS_TOOL_NAMES as readonly string[]).includes(value);
}

/** 体检：需求文档写的状态和看板上的对不上（KH3）。 */
export interface KnowledgeHealthStatusMismatch {
  path: string;
  title: string;
  /** `REQ-12`。 */
  requirementKey: string;
  /** 文档头部写的状态，原样；没写为 null。 */
  docStatus: string | null;
  /** 看板上的状态：SuDuo 需求是状态的取值（如 `completed`、`in_development`）；Lark 行是它所在的列名（没有分列值为空串）。 */
  boardStatus: string;
  /** 这条需求由哪边管（K4，KB1）：缺省是 SuDuo 看板；`lark` 是 Lark 表里的一行。 */
  managedBy?: "lark";
  /** board_completed 看板上已结束、文档没写成已结束；doc_ended 文档写着已结束、看板上还没结束。 */
  kind: "board_completed" | "doc_ended";
}

/** 体检：常青文档可能过时（KH4）。 */
export interface KnowledgeHealthStaleDoc {
  path: string;
  title: string;
  docType: KnowledgeDocType;
  /** 上次更新的时间。 */
  updatedAt: number;
  /** `updatedAt` 是文档头部自己写的日期（否则是文件的修改时间）。 */
  declared: boolean;
  /** 这之后结束了几条需求；其中几条的文档引用过它。 */
  endedAfter: number;
  referencedBy: number;
}

/** 体检：失效的相对链接（KH5）。 */
export interface KnowledgeHealthBrokenLink {
  path: string;
  title: string;
  /** 第几行（1 起）。 */
  line: number;
  /** 原文里写的目标（截短）。 */
  target: string;
}

/**
 * 知识库体检的结果（K2-4，KH1–KH6）。只读、有人要才算。`board`：checked 看板状态读到了；partial 需求太多没读全；
 * unavailable 读不到（没连上、没登录）——这时「状态对不上」是没查，不是没问题。
 */
export interface KnowledgeHealthResponse {
  state: KnowledgeLocationState;
  checkedAt: number;
  /** 查了多少篇（不含模板与归档）。 */
  docs: number;
  board: "checked" | "partial" | "unavailable";
  statusMismatches: KnowledgeHealthStatusMismatch[];
  /** 没列出的还有几条。 */
  statusMismatchMore: number;
  /** 和看板比了几条需求（看板上有、不是暂缓的）。 */
  statusCompared: number;
  /** Lark 行的需求文档有几篇没比：原因看 `lark`（unavailable、unrecognized 时是全部；checked、partial 时是读到的看板里没有这一行的）。 */
  larkSkipped: number;
  /**
   * Lark 行的状态比了没有（K4，KB3、KB4）：none 没有 Lark 行的需求文档；checked 比了；partial 行太多没读全；
   * unavailable 读不到 Lark 表（没登录、没接表、读取失败）；unrecognized 读到了但从列名认不出哪一列算结束——后两种是没比。
   */
  lark?: "none" | "checked" | "partial" | "unavailable" | "unrecognized";
  /** 算结束的列：团队指定的，或按列名认出来的（给人核对）。 */
  larkEndedColumns?: string[];
  /** 这些列是团队在外部看板设置里指定的（否则是按列名认的）。 */
  larkEndedConfigured?: boolean;
  /**
   * 团队指定的结束列里，表里现在找不到的名字（多半是在 Lark 里改了名或删了）：原来在这些列的行现在按没结束算，要告诉人去重新指定。
   * 有找不到的时候「文档标了结束而表里没结束」这一向不比——改了名的那一列里已交付的需求会全被误报。没指定过、读不到 Lark 表时为空。
   */
  larkEndedMissing?: string[];
  /** 和 Lark 表比了几条。 */
  larkCompared?: number;
  /**
   * 认出了表示「做完了」的列没有（只认出取消、归档这类时为 false）：没认出时「文档标了结束而 Lark 表里没结束」这一向不比
   * ——不然真正的完成列没被认出，所有已交付的文档都会被列出来（KB3）。
   */
  larkDoneRecognized?: boolean;
  /** 认不出 SuDuo 需求编号（头部的 id、文件名开头都不是 `REQ-12` 这样的）所以没比的需求文档有几篇。 */
  statusUncomparable: number;
  stale: KnowledgeHealthStaleDoc[];
  staleMore: number;
  /** 有几条已结束的需求因为自己的文档没写更新日期，没算进「之后结束」（和写了日期的常青文档没法比）。 */
  staleUndated: number;
  brokenLinks: KnowledgeHealthBrokenLink[];
  /** 失效的链接一共多少处、在几篇里（`brokenLinks` 可能只是一部分）。 */
  brokenLinkTotal: number;
  brokenLinkDocs: number;
  /** 查了多少处指向项目目录之内的链接；没查全（链接太多、某一篇链接太多或特别大、有特别长的行没看）时 `linksTruncated` 为真。 */
  linksChecked: number;
  linksTruncated: boolean;
  /** 知识库太大没清点完；有几篇读不了（都没查到）。 */
  scanTruncated: boolean;
  unreadable: number;
}

/**
 * 知识库和远端差多少（需求「项目记忆、知识库与工作方式」K2-5 同步状态，KG1–KG6）。
 * - not_ready 没有可用的知识库目录；no_git 这台机器没有 git；untracked 不在任何 git 仓库里；
 *   ignored 在仓库里但目录被忽略了（等于没进版本管理）；unknown 在仓库里但读不了它的状态；ready 读到了。
 */
export type KnowledgeSyncState = "not_ready" | "no_git" | "untracked" | "ignored" | "unknown" | "ready";

/** 上次和远端核对超过这么多天：「落后 0」不再当真，界面与体检回包都要说一句（KG3、KG6）。 */
export const KNOWLEDGE_SYNC_STALE_DAYS = 7;

/** 数字都只算改到知识库目录的（KG2）；比不了、数不出来的为 null，不是 0（KG3）。 */
export interface KnowledgeSyncDto {
  state: KnowledgeSyncState;
  /** 当前分支；没在分支上为 null。 */
  branch: string | null;
  /** 对应的远端分支（`origin/main`）；没有为 null——落后与没推送都比不了。跟踪的是本机另一条分支不算。 */
  upstream: string | null;
  /** 知识库目录里改了没提交的文件数（含新文件）。 */
  uncommitted: number | null;
  /** 知识库目录里被仓库忽略（.gitignore）的文档有几处（一篇 Markdown 或一个目录算一处）：它们不会进版本管理。 */
  ignoredDocs: number | null;
  /** 本地有、远端没有的提交里改到知识库的。 */
  unpushed: number | null;
  /** 远端有、本地没有的提交里改到知识库的——按上次核对时远端的样子算。 */
  behind: number | null;
  /** 上次与远端核对成功的时间；不知道为 null（核对失败不算）。 */
  checkedAt: string | null;
}

/** 核对远端没成的原因：timeout 超过时限；no_remote 这个仓库没有远端；failed 其他（没网、要输密码等）。 */
export type KnowledgeSyncFetchFailure = "timeout" | "no_remote" | "failed";

/** 核对远端（KG4）：没核对上不是错误，`failure` 给原因，`sync` 照常是本机当前的情况。 */
export interface KnowledgeSyncFetchResponse {
  sync: KnowledgeSyncDto;
  failure: KnowledgeSyncFetchFailure | null;
  /** git 的原话（截短、去掉网址里的凭据）；没有为 null。 */
  detail: string | null;
}

/**
 * 该收尾的需求（需求「项目记忆、知识库与工作方式」4.5，KV3）：看板上已结束、而它的需求文档还没标结束的那些（SuDuo 需求与 Lark 行都算）。
 * 概览页的知识库卡片用；只读、不读文档正文。读不到看板或 Lark 表时 `incomplete` 为真——这时「0 条」不能当真。
 */
export interface KnowledgePendingWrapUpResponse {
  state: KnowledgeLocationState;
  /** 需求编号（`REQ-12`、`LK-3`），按编号排，最多 `KNOWLEDGE_LIMITS.healthItems` 个。 */
  keys: string[];
  /** 没列出的还有几条。 */
  more: number;
  /**
   * 没查全：清点没清完；SuDuo 看板没读到或没读全；Lark 表读不到、认不出结束列（或只认出取消、归档这类）、没读全、有行读不到。
   */
  incomplete: boolean;
  /** 还没标结束、又认不出需求编号的需求文档有几篇：它们没法和看板比——这时「0 条」只代表认得出编号的那些。 */
  uncomparable: number;
}
