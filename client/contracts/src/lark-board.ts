import type { ChangeProposalDto, ExternalFieldMapping, ExternalItemDto } from "@suduo/cloud-contracts";
import type { LarkSite } from "./lark.js";
import type { SessionStartOptions } from "./api.js";
import type { LarkChangePreviewDto } from "./session-tools.js";

/**
 * Lark 看板（需求看板接入 Lark 多维表格 X3；需求 4.2–4.4、4.11、11.2–11.3；技术设计 4.1、七）：
 * 本机以登录者本人的身份读 Lark 多维表格，交给前端的只是整理好的可读内容，SuDuo 不存行的内容（R3、R5）。
 * - `POST /api/v2/lark/inspect`：识别粘贴的链接（多维表格 / 知识库里的多维表格），读表、字段、视图，猜字段对应，前 3 行预览；
 * - `GET /api/v2/projects/:projectId/lark/board`：看板（按字段对应整理好的行、分列、字段与视图）；
 * - `GET /api/v2/projects/:projectId/lark/records/:recordId`：一行的详情（含换表后旧表的行）。
 */

/** 链接的种类：多维表格、知识库节点（可能是多维表格）、文档、认不出。 */
export type LarkLinkKind = "base" | "wiki" | "docx" | "unknown";

/** 看板最多读这么多行（技术设计 4.4「读取上限」）；超出时界面提示「只显示前 5000 行」。 */
export const LARK_BOARD_MAX_RECORDS = 5000;

/** 单选 / 多选字段的一个选项。`color` 是 Lark 的颜色序号 0–54（界面按序号映射到与 Lark 一致的颜色令牌）。 */
export interface LarkOptionDto {
  id: string;
  name: string;
  color: number | null;
}

/** 表里的一个字段（Lark 的 `type` 数字与 `ui_type`）。 */
export interface LarkFieldDto {
  id: string;
  name: string;
  type: number;
  uiType: string | null;
  isPrimary: boolean;
  /** 单选、多选的选项，按 Lark 里的顺序；其他类型为空数组。 */
  options: LarkOptionDto[];
  /** 日期类字段在 Lark 里设的显示格式（`property.date_formatter`，如 `yyyy/MM/dd`、`yyyy-MM-dd HH:mm`）；没设或不是日期字段时不给。 */
  dateFormat?: string;
}

export interface LarkViewDto {
  id: string;
  name: string;
  /** grid / kanban / gallery / gantt / form 等；Lark 没给为 null。 */
  type: string | null;
}

export interface LarkTableDto {
  id: string;
  name: string;
}

/** 单元格的可读形态。 */
export type LarkCellKind = "text" | "number" | "select" | "date" | "checkbox" | "people" | "url" | "files" | "other";

export interface LarkOptionValueDto {
  name: string;
  color: number | null;
}

export interface LarkLinkValueDto {
  text: string;
  url: string;
}

/**
 * 一个单元格转成的可读内容（读取侧的取值转换，技术设计 4.4「取值展示（读）」）：`text` 总是给出（搜索、原样显示用），
 * 其余按种类补充：单选 / 多选给 options，超链接给 links，人员与附件给 names，日期给 iso（Lark 里设了显示格式时另给 format），复选框给 checked。
 */
export interface LarkCellDto {
  kind: LarkCellKind;
  text: string;
  options?: LarkOptionValueDto[];
  links?: LarkLinkValueDto[];
  names?: string[];
  iso?: string;
  /** 日期在 Lark 里的显示格式（LarkFieldDto.dateFormat）。 */
  format?: string;
  checked?: boolean;
}

/** 一行的单元格，按字段 id；空的单元格不出现。 */
export type LarkRecordCells = Record<string, LarkCellDto>;

/** POST /api/v2/lark/inspect。`tableId`：链接没指明表时，人在界面上选好表再识别一次。 */
export interface InspectLarkLinkRequest {
  url: string;
  tableId?: string;
}

export interface LarkInspectDto {
  site: LarkSite;
  linkKind: "base" | "wiki";
  baseToken: string;
  baseName: string;
  /** 粘贴的链接去掉查询串（`https://x.larksuite.com/base/<token>`）；表链接用 `larkTableUrl` 拼。 */
  linkBase: string;
  tables: LarkTableDto[];
  /** 链接里（或请求里选的）表在这个多维表格里找不到（可能已删除，或你没有权限）：此时 table 为 null，界面让人重新选。 */
  missingTableId: string | null;
  /** 链接指明的（或请求里选的）表；没指明且不止一张表时为 null，界面让人选。只有一张表时就是它。 */
  table: LarkTableDto | null;
  /** 链接里带的视图（在 views 里才算）。 */
  viewId: string | null;
  views: LarkViewDto[];
  fields: LarkFieldDto[];
  /** 按字段名与类型猜的对应（技术设计 4.1）；还没选表时为 null。猜不出的标题 / 分列为空串，界面让人选。 */
  guessedMapping: ExternalFieldMapping | null;
  /** 前 3 行（按链接里的视图），全部字段的可读内容：界面按当前的对应即时渲染预览卡片。 */
  preview: Array<{ recordId: string; cells: LarkRecordCells }>;
}

/** 看板的一列：分列字段的一个选项；`name` 为 null 是「没有分列值」的那一列（只在有这样的行时出现）。 */
export interface LarkBoardColumnDto {
  key: string;
  name: string | null;
  color: number | null;
}

/** 看板上的一行（卡片）。 */
export interface LarkBoardRecordDto {
  recordId: string;
  title: string;
  /** 所在列的 key（LarkBoardColumnDto.key）。 */
  column: string;
  priority: LarkOptionValueDto | null;
  /** 负责人：人员字段是名字，文本字段是原文（一项）。 */
  assignee: string[];
  /** 模块 / 标签：单选、多选的选项（带颜色序号），文本为一项。 */
  tags: LarkOptionValueDto[];
  /** 第一段有内容的分段文字的开头（卡片上一行）。 */
  summary: string;
}

/** 字段对应里可以选字段的位置。`endedColumns`（哪几列算结束）不是「选一个字段」，不算在内。 */
export type LarkMappingSlot = Exclude<keyof ExternalFieldMapping, "endedColumns">;

/** 负责人字段是人员字段（人员、创建人、修改人：显示头像与名字）还是文本等其他字段（原样显示文字）。 */
export type LarkAssigneeKind = "people" | "text";

/** 字段对应对不上（技术设计 K5：读取时检测，在设置里标出来让人重选）：字段被删了，或类型变了（分列不再是单选）。 */
export interface LarkMappingIssueDto {
  slot: LarkMappingSlot;
  fieldId: string;
  problem: "missing" | "wrong_type";
}

export interface LarkBoardSourceDto {
  site: LarkSite;
  baseToken: string;
  tableId: string;
  tableName: string;
  /** 接入时的表链接（「在 Lark 打开」「在 Lark 里新建」）。 */
  url: string;
  /** 接入时选的视图。 */
  configuredViewId: string | null;
  /** 这次读用的视图（`?view=` 覆盖接入时的；空串表示不按视图）。 */
  viewId: string | null;
}

/** GET /api/v2/projects/:projectId/lark/board?refresh=1&view=。 */
export interface LarkBoardDto {
  source: LarkBoardSourceDto;
  mapping: ExternalFieldMapping;
  /** 负责人对应的字段是哪一类；缺省按人员。 */
  assigneeKind?: LarkAssigneeKind;
  /** 分列字段的选项（Lark 里的顺序），有没有分列值的行时末尾多一列。 */
  columns: LarkBoardColumnDto[];
  /** 字段对应用到的字段（筛选菜单、卡片用）。 */
  fields: LarkFieldDto[];
  views: LarkViewDto[];
  records: LarkBoardRecordDto[];
  /** 超过 LARK_BOARD_MAX_RECORDS 行，只读了前面这些。 */
  truncated: boolean;
  /** 从 Lark 读到的时刻（ISO）；本机缓存 30 秒。 */
  fetchedAt: string;
  mappingIssues: LarkMappingIssueDto[];
  /** 要按的视图（接入时选的，或 `?view=`）在 Lark 里找不到了：这次没按视图读（全部行），界面说明并引导重选；正常为 null。 */
  viewMissing: string | null;
}

/** 链接指向哪里：Lark 文档、知识库、多维表格、其他 Lark 页面，或普通网页。 */
export type LarkLinkTarget = "lark_doc" | "lark_wiki" | "lark_base" | "lark_other" | "web";

export interface LarkRecordLinkDto {
  text: string;
  url: string;
  target: LarkLinkTarget;
  /** 来自哪个字段（字段名）。 */
  fieldName: string;
}

export interface LarkRecordSectionDto {
  fieldId: string;
  name: string;
  text: string;
}

export interface LarkRecordFieldDto {
  id: string;
  name: string;
  cell: LarkCellDto;
}

/**
 * GET /api/v2/projects/:projectId/lark/records/:recordId?baseToken=&tableId=：一行的详情。
 * 换表后旧表的行（`fromCurrentTable` 为 false）不套用现在的字段对应：标题取主字段，其余按 Lark 原字段名逐个显示（需求 4.4、4.11）。
 */
export interface LarkRecordDto {
  recordId: string;
  site: LarkSite;
  baseToken: string;
  tableId: string;
  fromCurrentTable: boolean;
  title: string;
  /** 在 Lark 里打开这一行的链接（batch_get 的 shared_url）；Lark 没给为 null。 */
  sharedUrl: string | null;
  column: LarkOptionValueDto | null;
  priority: LarkOptionValueDto | null;
  assignee: string[];
  /** 负责人对应的字段是哪一类；缺省按人员。 */
  assigneeKind?: LarkAssigneeKind;
  tags: LarkOptionValueDto[];
  sections: LarkRecordSectionDto[];
  links: LarkRecordLinkDto[];
  /** 这一行所有有值的字段（Lark 里的顺序），旧表的行按它显示。 */
  fields: LarkRecordFieldDto[];
  /** 这一行在 SuDuo 的锚点（外部条目）；还没建过为 null（R7：只浏览不建）。 */
  externalItem: ExternalItemDto | null;
  fetchedAt: string;
}

/** 表链接：粘贴的链接去掉查询串后，带上表与视图（`?table=…&view=…`）。 */
export function larkTableUrl(linkBase: string, tableId: string, viewId: string | null): string {
  const parameters = new URLSearchParams({ table: tableId });
  if (viewId !== null && viewId !== "") parameters.set("view", viewId);
  return `${linkBase}?${parameters.toString()}`;
}

/**
 * POST /api/v2/projects/:projectId/lark/records/:recordId/sessions：从 Lark 的一行开会话（需求看板接入 Lark X4；需求 4.5）。
 * 开工选项与从需求开会话相同；换表后旧表的行另带它自己的 base / table。没登录 Lark 也能开（R27：需求卡只有标题与链接）。
 */
export interface StartLarkRecordSessionRequest extends SessionStartOptions {
  baseToken?: string;
  tableId?: string;
}

/**
 * 讨论里的改动提案（需求看板接入 Lark X6；需求 4.8、R12、R26；技术设计 4.4、K21；ADR-0022）：提案存在云端，执行在点按者本机、
 * 以点按者本人的 Lark 身份。
 * - `GET /api/v2/change-proposals/:id/preview`：以看的人本人的身份读这一行的当前内容，整理成「字段 / 当前 / 写入后」；
 *   对不上的地方（未校验的提案、提案之后表结构变了）在 `problems` 里说明，不挡确认（ADR-0004：告知不拒绝）；
 * - `POST /api/v2/change-proposals/:id/apply`：以看的人本人的身份执行，结果作为一条决定记到云端（写成了另记写入记录）。
 *   看的人的 Lark 现在用不了（没设置、没登录、要重新登录、应用有问题）时报对应的错误码（`LARK_NOT_LOGGED_IN` 等），不记决定，界面引导登录。
 */
export interface ChangeProposalPreviewDto {
  /** 读到的当前内容与写入后（以看的人的身份，R26）；读不到时只列要写的内容，`previewError` 写明原因。 */
  preview: LarkChangePreviewDto;
  /** 对不上的地方，每条一句（按请求语言）：字段不在了、取值写不进去、这一行找不到了、不在本项目接入的表里等。 */
  problems: string[];
  /** 提案时的字段名与现在不同（字段改了名，按字段 id 认出来的）。 */
  renamed: Array<{ from: string; to: string }>;
}

export interface ApplyChangeProposalResponse {
  /** applied = 写成了；failed = Lark 那边没写成（原因已作为一条「写入失败」记下）。 */
  outcome: "applied" | "failed";
  /** 追加了这条决定之后的提案；没记到云端时为 null。 */
  proposal: ChangeProposalDto | null;
  /** 决定记到云端了吗：写成了却没记上时界面说明「已写入 Lark，SuDuo 里没记上」，不要再点一次。 */
  recorded: boolean;
  /** 失败的说明（按请求语言）。 */
  message?: string;
}

// ── Lark 行评论（Lark 行评论需求 4.1、4.3） ───────────────────────────────────

/** 评论正文的一段：文字、Lark 文档链接、@ 的人（名字取不到为 null）。 */
export type LarkCommentSegmentDto =
  | { type: "text"; text: string }
  | { type: "link"; url: string }
  | { type: "mention"; openId: string; name: string | null };

/** 评论人：名字取不到为 null（缺「获取用户基本信息」权限时，界面写「Lark 用户」）；isMe = 当前登录的 Lark 账号。 */
export interface LarkCommentAuthorDto {
  openId: string | null;
  name: string | null;
  isMe: boolean;
}

/** 一条回复；评论的第一条回复就是评论正文。 */
export interface LarkCommentReplyDto {
  id: string;
  author: LarkCommentAuthorDto;
  /** ISO 时间；Lark 没给为 null。 */
  createdAt: string | null;
  segments: LarkCommentSegmentDto[];
  /** 带图片（Lark 不提供下载，界面写「[图片]」）。 */
  hasImages: boolean;
}

/** 一条评论（Lark 里的一张评论卡片）。 */
export interface LarkCommentDto {
  id: string;
  /** 发评论的人（Lark 给的评论作者；没给时取第一条回复的作者）。 */
  author: LarkCommentAuthorDto;
  solved: boolean;
  createdAt: string | null;
  /** 第一条是评论正文，其余是回复，按时间先后。 */
  replies: LarkCommentReplyDto[];
}

/**
 * GET /api/v2/projects/:projectId/lark/records/:recordId/comments：这一行的评论，以登录者本人身份读（需求 4.3）。
 * 未解决的在前、各按时间先后；已解决的在后。`truncated` = 整个多维表格的评论太多，只读了最近的一部分。
 */
export interface LarkRecordCommentsDto {
  recordId: string;
  comments: LarkCommentDto[];
  truncated: boolean;
  /** 评论人的名字取到了吗（缺「获取用户基本信息」权限时为 false）。 */
  namesAvailable: boolean;
  /**
   * 这个多维表格里认不出属于哪一行的评论有几条（Lark 没告诉 SuDuo 评论挂在哪一行时）：它们没列在任何一行下面，
   * 界面与工具要说明，不能说成「没有评论」（独立复核中-2）。
   */
  unattributed: number;
  fetchedAt: string;
}

/**
 * 按列名认 Lark 看板的这一列算不算「结束」（需求「项目记忆、知识库与工作方式」K4，KB3）：分列是团队自己起的名字，
 * 先按名字认、宁可少认。两类：done 做完了（已上线、已完成、Done……），cancelled 不做了（已取消、归档、Won't do……）。
 *
 * 规则：去掉前后的序号、符号、表情之后，整个名字是词表里的词；或以「已完成」这类开头，后面不再有中文字、
 * 英文词也都是结束的词（「已完成 (Done)」算，「已完成设计」「已上线（待验证）」「已上线-灰度」不算）。
 * 名字里带进度（`50%`、`3/5`）、问号、没做成或还在等的记号（❌、⏳……）的一律不认。
 * 认错的最坏结果是多一条或少一条提示；认出了哪几列，界面与回包都写明。
 */
export type LarkColumnEndKind = "done" | "cancelled";

/* eslint-disable no-restricted-syntax -- 这里的中文是用来认团队在 Lark 里起的列名的（团队的列名多半是中文），不是界面文字 */
const DONE_COLUMN_NAMES = new Set(["完成", "上线", "结束", "关闭", "验收通过", "done", "completed", "complete", "closed", "released", "shipped", "launched", "delivered", "resolved", "fixed", "finished"]);
const CANCELLED_COLUMN_NAMES = new Set(["取消", "归档", "废弃", "不做", "cancelled", "canceled", "archived", "rejected", "wontfix", "won't do", "wont do"]);
/* eslint-enable no-restricted-syntax */
const DONE_COLUMN_PREFIX = /^(已完成|已上线|已上線|已发布|已發布|已發佈|已交付|已结束|已結束|已关闭|已關閉|已验收|已驗收|已解决|已解決|已修复|已修復|已结项|已結項)/u;
const CANCELLED_COLUMN_PREFIX = /^(已取消|已归档|已歸檔|已废弃|已廢棄|已下线|已下線|已拒绝|已拒絕)/u;
const NOT_ENDED_MARK = /[%/?❌🚫⏳⌛×✗✘⛔🚧🔜]/u;
const EAST_ASIAN_LETTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export function larkColumnEndKind(
  name: string | null | undefined,
  /** 团队在外部看板设置里指定的（K3）：给了就只认指定的，不再按列名认；没指定过不传。 */
  configured?: { readonly done: readonly string[]; readonly cancelled: readonly string[] } | null,
): LarkColumnEndKind | null {
  if (name === null || name === undefined) return null;
  if (configured !== undefined && configured !== null) {
    const exact = name.trim();
    return configured.done.includes(exact) ? "done" : configured.cancelled.includes(exact) ? "cancelled" : null;
  }
  // 全角的 ％、？、（ 等先变成半角。
  const text = name.normalize("NFKC").toLowerCase();
  if (NOT_ENDED_MARK.test(text)) return null;
  const core = text.replace(/^[^\p{L}]+/u, "").replace(/[^\p{L}]+$/u, "");
  if (core === "") return null;
  if (DONE_COLUMN_NAMES.has(core)) return "done";
  if (CANCELLED_COLUMN_NAMES.has(core)) return "cancelled";
  const done = DONE_COLUMN_PREFIX.exec(core);
  const prefix = done ?? CANCELLED_COLUMN_PREFIX.exec(core);
  if (prefix === null) return null;
  const tail = core.slice(prefix[0].length);
  if (EAST_ASIAN_LETTER.test(tail)) return null;
  const words = tail.split(/[^a-z']+/u).filter((word) => word !== "");
  if (!words.every((word) => DONE_COLUMN_NAMES.has(word) || CANCELLED_COLUMN_NAMES.has(word))) return null;
  return done === null ? "cancelled" : "done";
}

export function larkColumnLooksEnded(name: string | null | undefined, configured?: { readonly done: readonly string[]; readonly cancelled: readonly string[] } | null): boolean {
  return larkColumnEndKind(name, configured) !== null;
}
