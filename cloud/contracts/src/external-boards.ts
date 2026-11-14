import type { UserSummaryDto } from "./auth.js";
import type { ChangeProposalActivityDto } from "./change-proposals.js";
import type { AuditResourceType, RecordedAuditAction } from "./collaboration.js";
import type { RequirementsCursorPage, RequirementsCursorQuery } from "./pagination.js";

/**
 * 需求看板接入外部来源（需求「需求看板接入 Lark 多维表格」，技术设计 6.1 / 七，ADR-0021）：
 * 项目的外部看板配置（一个项目一张表）与外部条目（需求文档里的「锚点」）。外部看板的内容不进 SuDuo，
 * 每次由本机服务用成员本人的 Lark 登录实时读；云端只存表地址、字段对应、外部条目的身份、链接、标题快照与短代号。
 * 合并不拒绝（ADR-0004）：看板配置按项目合并写，外部条目按（项目、来源、base、table、record）合并。
 */

/** 外部看板的来源。以后加 jira 等。 */
export const EXTERNAL_SOURCES = ["lark"] as const;
export type ExternalSource = (typeof EXTERNAL_SOURCES)[number];

/** Lark 的站点：国际版（larksuite.com）或飞书（feishu.cn），决定接口域名。 */
export const EXTERNAL_SITES = ["lark", "feishu"] as const;
export type ExternalSite = (typeof EXTERNAL_SITES)[number];

/** 外部条目短代号的前缀（按来源）：Lark 的第 12 条展示为 `LK-12`。不占 SuDuo 需求的 `REQ-` 编号（R8）。 */
export const EXTERNAL_ITEM_NUMBER_PREFIXES: Readonly<Record<ExternalSource, string>> = {
  lark: "LK-",
};

export function formatExternalItemNumber(source: ExternalSource, number: number): string {
  return `${EXTERNAL_ITEM_NUMBER_PREFIXES[source]}${String(number)}`;
}

/** 外部系统的标识（base token、table / view / record id、字段 id）的格式：只挡明显不对的。 */
export const EXTERNAL_TOKEN_PATTERN = "^[A-Za-z0-9_-]{1,128}$";

/** 表与行的链接上限（字符）。 */
export const EXTERNAL_URL_MAX = 2048;

/** 表名上限（字符）。 */
export const EXTERNAL_TABLE_NAME_MAX = 200;

/** 外部条目标题快照上限（字符）：超出的由云端截断（加「…」），不拒绝。 */
export const EXTERNAL_ITEM_TITLE_MAX = 200;

/** 标题请求体的上限（字符）：只挡明显不对的，正常的超长标题由云端截到 `EXTERNAL_ITEM_TITLE_MAX`。 */
export const EXTERNAL_ITEM_TITLE_INPUT_MAX = 10_000;

/** 字段对应里每个列表（标签、链接、分段文字）最多几个字段。 */
export const EXTERNAL_FIELD_MAPPING_LIST_MAX = 50;

/**
 * 字段对应：看板上的每个位置取 Lark 的哪个字段，存字段 id（不存字段名：字段改名后对应关系不坏，技术设计 K5）。
 * 读取时发现字段 id 不存在了，由本机在设置里标出来让人重选（检测并告知）。
 */
/** 分列的一个选项名最长这么多字符（结束列的清单里存的是选项名）。 */
export const EXTERNAL_COLUMN_NAME_MAX = 200;

/**
 * 哪几列算结束（需求「项目记忆、知识库与工作方式」K3 / KB3）：分列是团队自己起的名字，由项目管理员在外部看板设置里指定。
 * done 做完了（已上线、Done……）；cancelled 不做了（已取消、归档……）。存的是选项名（看板的列按名字认）。
 */
export interface ExternalEndedColumns {
  done: string[];
  cancelled: string[];
}

export interface ExternalFieldMapping {
  /** 标题（通常是主字段）。 */
  title: string;
  /** 看板分列（单选：阶段 / 状态）。 */
  column: string;
  priority: string | null;
  assignee: string | null;
  /** 模块 / 标签（单选、多选）。 */
  tags: string[];
  /** 链接（超链接字段）。 */
  links: string[];
  /** 分段文字（多行文本）。 */
  sections: string[];
  /**
   * 哪几列算结束。没指定过时没有这一项——客户端按列名认。保存时不带这一项：分列字段没换就保留原来的，换了就清掉
   *（旧客户端保存字段对应时不会带它，不能因此把团队指定的清掉；选项名属于原来的分列字段，换了字段就不再作数）。
   */
  endedColumns?: ExternalEndedColumns;
}

/** 项目的外部看板（一个项目一张表）。 */
export interface ProjectExternalBoardDto {
  id: string;
  projectId: string;
  source: ExternalSource;
  site: ExternalSite;
  baseToken: string;
  tableId: string;
  /** 接入时选的视图；没选为 null。 */
  viewId: string | null;
  /** 接入时粘贴的表链接。 */
  url: string;
  tableName: string;
  fieldMapping: ExternalFieldMapping;
  /** 最早接入的人（换表、改对应不变；断开后重新接入算新的）。 */
  createdBy: UserSummaryDto;
  updatedBy: UserSummaryDto;
  createdAt: string;
  updatedAt: string;
}

/** 一张外部表（base + table）。 */
export interface ExternalTableRefDto {
  baseToken: string;
  tableId: string;
}

/** GET /v2/projects/:id/external-board：没接外部看板时 `board` 为 null。 */
export interface GetProjectExternalBoardResponse {
  board: ProjectExternalBoardDto | null;
  /**
   * 这个项目接过的全部表（现在的与换表前的，按审计推出；X5 起有，老云端没有这一项）。讨论里的 Agent 在所有者本机读一行前，
   * 据此确认这一行属于本项目接过的表（ADR-0022 读的有限例外只到「这一行」，不让任何人借所有者的身份读别的表）。
   */
  knownTables?: ExternalTableRefDto[];
}

/**
 * PUT /v2/projects/:id/external-board：接入或修改（换表、改字段对应）。按项目合并写，后写生效，不拒绝（ADR-0004）；
 * 内容没变时不写审计、不推送。回包是合并后的看板。
 */
export interface PutProjectExternalBoardRequest {
  source: ExternalSource;
  site: ExternalSite;
  baseToken: string;
  tableId: string;
  viewId?: string | null;
  url: string;
  tableName: string;
  fieldMapping: ExternalFieldMapping;
}

/**
 * DELETE /v2/projects/:id/external-board：断开。没接过也照样成功（`disconnected` 为 false）。
 * 外部条目以及挂在上面的讨论、会话、协作记录都不删（R15、需求 4.11）。
 */
export interface DisconnectProjectExternalBoardResponse {
  disconnected: boolean;
}

/** 外部条目：外部看板上的一行在 SuDuo 的锚点（R5）。 */
export interface ExternalItemDto {
  id: string;
  projectId: string;
  source: ExternalSource;
  site: ExternalSite;
  baseToken: string;
  tableId: string;
  recordId: string;
  /** 这一行的链接（在外部系统里打开）。 */
  url: string;
  /** 标题快照：本机读到这一行时更新，可能比外部的旧；可能为空串（这一行没有标题）。 */
  titleSnapshot: string;
  /** 项目内的短代号，展示用 `formatExternalItemNumber`。 */
  number: number;
  createdBy: UserSummaryDto;
  createdAt: string;
  updatedAt: string;
  /**
   * 只在带 `counts=1` 的列表（`GET /v2/projects/:id/external-items?counts=1`）里有（X5 起；老云端没有）：挂在这一行上的讨论数（含已归档的），
   * 与看的人在这些讨论里的未读数（只算没归档、已加入的，同房间列表的未读口径）。卡片上的讨论未读、换表 / 断开时的
   * 「已挂在 Lark 行上的 N 个讨论」用它。
   */
  roomCount?: number;
  unreadCount?: number;
}

/** GET /v2/projects/:id/external-items：可按表筛（换表后旧表的条目仍在，按 base / table 区分）。 */
export interface ListExternalItemsQuery {
  baseToken?: string;
  tableId?: string;
  /** `1` 时每一条另带讨论数与看的人的未读（`roomCount`、`unreadCount`，X5）；缺省不算（本机读一行时顺手查锚点不需要）。 */
  counts?: "1";
}

/** 按短代号升序，不分页（外部条目只在用到时才建，R7）。 */
export interface ListExternalItemsResponse {
  items: ExternalItemDto[];
}

/**
 * POST /v2/projects/:id/external-items：建立或合并外部条目（R6）。按（项目、来源、base、table、record）找已有的：
 * 有就返回它（200），标题不同就更新标题快照；没有就新建并取下一个短代号（201）。
 * `title` 是调用方当前看到的标题：超长截断、换行并成空格；为空串时不覆盖已有的标题快照（比如没登录、读不到这一行时）。
 */
export interface EnsureExternalItemRequest {
  source: ExternalSource;
  site: ExternalSite;
  baseToken: string;
  tableId: string;
  recordId: string;
  url: string;
  title: string;
}

/** PATCH /v2/external-items/:id：更新标题快照。后写生效，不写审计（避免噪音）；没变时不推送。 */
export interface UpdateExternalItemRequest {
  title: string;
}

/** 写入的种类：改一行、新建一行、删一行。 */
export const EXTERNAL_WRITE_OPERATIONS = ["update", "create", "delete"] as const;
export type ExternalWriteOperation = (typeof EXTERNAL_WRITE_OPERATIONS)[number];

/** 写入来自哪里：会话里的工具调用，或讨论里被确认的改动提案。 */
export const EXTERNAL_WRITE_ORIGIN_KINDS = ["session", "proposal"] as const;
export type ExternalWriteOriginKind = (typeof EXTERNAL_WRITE_ORIGIN_KINDS)[number];

/** 一条写入记录最多记几个字段。 */
export const EXTERNAL_WRITE_MAX_FIELDS = 50;

/** 写入记录里每个字段的新值最多记多少字符（超出由云端截断并标出）。 */
export const EXTERNAL_WRITE_VALUE_MAX = 1000;

/** 字段名上限（字符）。 */
export const EXTERNAL_WRITE_FIELD_NAME_MAX = 200;

/** 执行写入的 Lark 账号（成员本人登录，ADR-0023）。 */
export interface ExternalUserDto {
  openId: string;
  name: string;
}

/**
 * POST /v2/external-items/:id/writes：记一条写入记录（R16：谁、用哪个 Lark 账号、在哪个会话或讨论、对哪一行做了什么）。
 * 只是记录，不是对外部的写入本身（写入由本机服务做完后再记）。每个字段的新值截到 `EXTERNAL_WRITE_VALUE_MAX` 字符。
 */
export interface RecordExternalWriteRequest {
  operation: ExternalWriteOperation;
  /** 写的是哪一行（新建时为新行的 id）。 */
  recordId: string;
  /** 字段名与新值的可读文字（删除时为空数组），至多 `EXTERNAL_WRITE_MAX_FIELDS` 个。 */
  fields: Array<{ name: string; value: string }>;
  larkUser: ExternalUserDto;
  /** `ref`：会话（本机不透明句柄）或改动提案的 id。 */
  origin: { kind: ExternalWriteOriginKind; ref?: string };
}

/** 记下来的写入（活动条目里展示）。 */
export interface ExternalWriteRecordDto {
  operation: ExternalWriteOperation;
  recordId: string;
  /** `truncated` 只在新值被截断时出现。 */
  fields: Array<{ name: string; value: string; truncated?: true }>;
  larkUser: ExternalUserDto;
  origin: { kind: ExternalWriteOriginKind; ref: string | null };
}

/**
 * `external_item.changed` 推送里的 `what`：这个外部条目哪一块变了，前端据此只重取那一块。
 * item = 外部条目本身（新建、标题快照）；activity = SuDuo 动态（写入记录）；rooms / shared_items / ai_activity 随挂载目标泛化（X5）；
 * proposals = 挂在这一行讨论里的改动提案新建或有了新决定（X6；SuDuo 动态也随之多一条）。
 */
export const EXTERNAL_ITEM_CHANGED_PARTS = ["item", "rooms", "shared_items", "ai_activity", "activity", "proposals"] as const;
export type ExternalItemChangedPart = (typeof EXTERNAL_ITEM_CHANGED_PARTS)[number];

/** 外部条目的 SuDuo 动态收录的审计动作：建立、写入记录，讨论里的改动提案（X6：谁通过哪个 Agent 提出、谁确认写入 / 不用了、写入失败）。 */
export const EXTERNAL_ITEM_ACTIVITY_ACTIONS = [
  "external_item.created",
  "external_item.written",
  "change_proposal.created",
  "change_proposal.applied",
  "change_proposal.dismissed",
  "change_proposal.failed",
] as const satisfies readonly RecordedAuditAction[];

export type ExternalItemActivityAction = (typeof EXTERNAL_ITEM_ACTIVITY_ACTIONS)[number];

/** 外部条目的一条 SuDuo 动态（与需求活动时间线同一形状：审计 id、谁、做了什么、何时，加上按动作展开的内容）。 */
export interface ExternalItemActivityEntryDto {
  /** 审计记录 id，可作为条目的稳定 key。 */
  id: string;
  externalItemId: string;
  actor: UserSummaryDto;
  action: ExternalItemActivityAction;
  resourceType: AuditResourceType;
  resourceId: string;
  createdAt: string;
  /** `external_item.written` 时为写入记录；其余为 null。 */
  write: ExternalWriteRecordDto | null;
  /** `change_proposal.*` 时为改动提案的内容（X6 起；老云端没有这一项）；其余为 null。 */
  proposal?: ChangeProposalActivityDto | null;
}

/** GET /v2/external-items/:id/activity：游标分页，最新在前。 */
export type ListExternalItemActivityQuery = RequirementsCursorQuery;

export type ListExternalItemActivityResponse = RequirementsCursorPage<ExternalItemActivityEntryDto>;
