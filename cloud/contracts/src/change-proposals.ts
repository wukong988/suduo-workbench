import type { UserSummaryDto } from "./auth.js";
import type { ExternalUserDto, ExternalWriteOperation } from "./external-boards.js";
import { agentKindName, type AgentSummaryDto } from "./rooms.js";

/**
 * 讨论里的改动提案（需求看板接入 Lark X6；需求 4.8、R11、R12、R18；技术设计 4.4、6.1、K7、K21；ADR-0022）：
 * 外部讨论里被 @ 的 Agent（所有者本机、只读档）给出「改哪一行、哪个字段、改成什么」，存在团队服务器上；讨论里任何人点
 * 「确认写入」，由点按者本机以点按者本人的 Lark 身份执行。提案本体创建后不改；每次决定（确认写入 / 不用了 / 写入失败）
 * 一律追加一条记录，显示状态由记录推出（K7）：有一次「已写入」就是已写入，否则取最新一条，没有记录是待确认。
 * 一致性（ADR-0004）：不加锁、不按当前状态拒绝任何决定；已写入之后的「不用了」只记下、不改显示，界面告知。
 */

/** 改哪种：改字段、新建一行、删除一行（同写入记录）。 */
export const CHANGE_PROPOSAL_OPERATIONS = ["update", "create", "delete"] as const satisfies readonly ExternalWriteOperation[];
export type ChangeProposalOperation = (typeof CHANGE_PROPOSAL_OPERATIONS)[number];

/** 决定：确认写入（写成了）、不用了、写入失败。 */
export const CHANGE_PROPOSAL_DECISIONS = ["applied", "dismissed", "failed"] as const;
export type ChangeProposalDecision = (typeof CHANGE_PROPOSAL_DECISIONS)[number];

/** 显示状态（由决定记录推出）：待确认、已写入、不用了、写入失败。 */
export const CHANGE_PROPOSAL_STATUSES = ["pending", "applied", "dismissed", "failed"] as const;
export type ChangeProposalStatus = (typeof CHANGE_PROPOSAL_STATUSES)[number];

/** 一条提案的内容（payload）序列化后的上限：32KB（字节）。超出由云端按参数错说明（输入校验，不是守卫）。 */
export const CHANGE_PROPOSAL_PAYLOAD_MAX_BYTES = 32 * 1024;

/** 一条提案最多改几个字段（与写入记录的上限一致）。 */
export const CHANGE_PROPOSAL_MAX_FIELDS = 50;

/** 提案里给人看的文字（每个字段的取值）最多多少字符；超出的由提的一方截断（写入照原值）。 */
export const CHANGE_PROPOSAL_TEXT_MAX = 4_000;

/**
 * 写入失败的原因（点按者本机按 Lark 的回包归类，云端照收、只限长度）：没权限、这一行找不到了（可能已删除）、字段改名 / 删了、
 * 取值写不进去（字段类型可能变了）、Lark 登录过期、结果未确认（请在 Lark 里核对）、请求过快、不在本项目接入的表里、其他。
 * 类型放宽为 string：以后加的原因老前端显示 message 原文。
 */
export const CHANGE_PROPOSAL_FAILURE_CODES = [
  "permission",
  "record_not_found",
  "field_changed",
  "invalid_value",
  "login_expired",
  "unconfirmed",
  "rate_limited",
  "out_of_scope",
  "other",
] as const;
export type ChangeProposalFailureCode = (typeof CHANGE_PROPOSAL_FAILURE_CODES)[number];

/**
 * 提案里的一个字段。`fieldId`：所有者读到了字段时记下 Lark 的字段 id（字段改名后执行时照样认得）；读不到字段时为 null，
 * 只按字段名（`name`）收下、提案标为未校验（K21）。`mode`：set 直接设值；append 文字追加（写入时接在当前内容后面另起一行）。
 * `value`：set 时是 Agent 给的取值原样（写入时再按字段类型转换），append 时是追加的那段文字。`text`：给人看的文字。
 */
export interface ChangeProposalFieldDto {
  fieldId: string | null;
  name: string;
  mode: "set" | "append";
  value: unknown;
  text: string;
}

/** 执行结果（决定记录里的 result）：失败的原因 code、说明（点按者的语言）、哪个字段；写成了时写的是哪一行（新建时是新行）。 */
export interface ChangeProposalResultDto {
  code?: string;
  message?: string;
  field?: string;
  recordId?: string;
}

/** 一条决定（只追加）。 */
export interface ChangeProposalDecisionDto {
  id: string;
  proposalId: string;
  decision: ChangeProposalDecision;
  decidedBy: UserSummaryDto;
  /** 执行时用的 Lark 账号（R26）；不用了的没有。 */
  larkUser: ExternalUserDto | null;
  result: ChangeProposalResultDto | null;
  createdAt: string;
}

export interface ChangeProposalDto {
  id: string;
  roomId: string;
  /** 提出这条提案的那次 Agent 任务。 */
  runId: string;
  /**
   * 那次任务的回答消息（任务完成后才有）：提案卡挂在回答下面，回答出来之前挂在任务卡上。列表取的时候的值；
   * 之后任务完成，前端按任务推送（room.run）补上。
   */
  replyMessageId: string | null;
  /** 讨论所属的外部条目（Lark 的一行）：提案改的是这张表（update / delete 缺省就是这一行）。 */
  externalItemId: string;
  /** 提出提案的 Agent（谁的、哪一家、哪台设备）。 */
  agent: AgentSummaryDto;
  operation: ChangeProposalOperation;
  /** 改 / 删哪一行；新建为 null。 */
  recordId: string | null;
  /** 提案时这一行的标题（新建时是新行的标题；读不到为空串）。 */
  title: string;
  fields: ChangeProposalFieldDto[];
  /** 所有者读到了字段、校验过（字段存在、类型支持、取值能转换）；false = 未校验（K21），点按者预览时再核对。 */
  validated: boolean;
  createdAt: string;
  status: ChangeProposalStatus;
  /** 决定记录，按时间先后。 */
  decisions: ChangeProposalDecisionDto[];
}

/**
 * `POST /v2/agent-runs/:runId/change-proposals`：房间任务里的 Agent 提出提案（所有者本机调用；只有这次任务的 Agent 所有者能调，
 * 不符为 404，同任务回写）。任务不在外部讨论里为 400。提案挂在任务所在的讨论与它所属的外部条目上。
 */
export interface CreateChangeProposalRequest {
  operation: ChangeProposalOperation;
  /** 改 / 删哪一行（新建不给）。 */
  recordId?: string | null;
  title?: string;
  fields: ChangeProposalFieldDto[];
  validated: boolean;
}

/** `GET /v2/rooms/:roomId/change-proposals`：讨论里的提案，按提出的先后（最近 500 条）。 */
export interface ListChangeProposalsResponse {
  items: ChangeProposalDto[];
}

/**
 * `POST /v2/change-proposals/:id/decisions`：追加一条决定。从不按当前状态拒绝（K7）；回包是追加后的提案（含推出的状态）。
 * applied：讨论里另发一条系统消息「X 确认写入了 Lark · 字段」（每条 applied 一条）。
 */
export interface DecideChangeProposalRequest {
  decision: ChangeProposalDecision;
  larkUser?: ExternalUserDto;
  result?: ChangeProposalResultDto;
}

/** 提案的显示状态（K7）：有一次 applied → 已写入；否则取最新一条；没有记录 → 待确认。 */
export function changeProposalStatus(decisions: ReadonlyArray<Pick<ChangeProposalDecisionDto, "decision">>): ChangeProposalStatus {
  if (decisions.some((entry) => entry.decision === "applied")) return "applied";
  const latest = decisions.at(-1);
  return latest === undefined ? "pending" : latest.decision;
}

/** 讨论里的系统消息「X 确认写入了 Lark · 字段」的参数（存类型 + 参数，各人前端按自己的语言渲染）。 */
export interface ChangeProposalAppliedMessageParams {
  proposalId: string;
  /** 点「确认写入」的人（显示名的快照）。 */
  actorName: string;
  /** 写入时用的 Lark 账号名字。 */
  larkUserName: string;
  operation: ChangeProposalOperation;
  /** 写了哪些字段（字段名；删除时为空）。 */
  fields: string[];
}

/**
 * 房间里的系统消息的类型 + 参数（中英双语技术设计 §4.3 的做法）：前端按它用自己的语言渲染，正文 body 只作英文兜底，
 * 给还不认识类型的旧客户端看。以后加类型就往这个联合里加。
 */
export type RoomMessageSystemContent =
  | { kind: "change_proposal_applied"; params: ChangeProposalAppliedMessageParams }
  | { kind: "agent_share_closed"; params: AgentShareClosedMessageParams };

/**
 * 讨论里的系统消息「X 的 Agent 已停止共享」的参数（项目成员与角色 4.6、R9）：Agent 的所有者被移出项目或自己退出时，
 * 他共享在这个项目各个讨论里的 Agent 自动停止共享，每个讨论留一条。`reason` 以后可以加别的取值，前端不认识时显示正文。
 */
export interface AgentShareClosedMessageParams {
  agentId: string;
  /** 所有者显示名的快照。 */
  ownerName: string;
  deviceName: string;
  /** Agent 类型（codex、claude-code 等）。 */
  agentKind: string;
  /** owner_left_project = 所有者已不在这个项目里（被移除或自己退出）。 */
  reason: "owner_left_project";
}

/** 「Agent 已停止共享」的英文兜底正文（旧客户端直接显示）。 */
export function agentShareClosedFallback(params: AgentShareClosedMessageParams): string {
  return `${params.ownerName}'s ${agentKindName(params.agentKind)} · ${params.deviceName} is no longer shared here: ${params.ownerName} is no longer a member of this project`;
}

/** 系统消息的英文兜底正文（旧客户端直接显示）。 */
export function changeProposalAppliedFallback(params: ChangeProposalAppliedMessageParams): string {
  const fields = params.fields.length === 0 ? "" : ` · ${params.fields.join(", ")}`;
  switch (params.operation) {
    case "create":
      return `${params.actorName} created a row in Lark${fields}`;
    case "delete":
      return `${params.actorName} deleted a row in Lark`;
    case "update":
      return `${params.actorName} wrote to Lark${fields}`;
  }
}

/**
 * 外部条目 SuDuo 动态里改动提案那几条的内容（审计 change_proposal.* 的 after_json 整理出来的）：
 * 提的是哪个 Agent、改哪些字段、点按者用的 Lark 账号、失败原因。
 */
export interface ChangeProposalActivityDto {
  proposalId: string;
  roomId: string;
  operation: ChangeProposalOperation;
  /** 提案时那一行的标题（新建时是新行的标题；读不到、或较早的记录为空串）。 */
  title: string;
  /** 字段名。 */
  fields: string[];
  /** 提出提案的 Agent（created 有；其余为 null）。 */
  agent: { kind: string; ownerName: string; deviceName: string } | null;
  /** 执行时用的 Lark 账号（applied / failed 有）。 */
  larkUser: ExternalUserDto | null;
  /** failed 的原因 code 与说明。 */
  code: string | null;
  message: string | null;
  validated: boolean | null;
}
