import type { SnapshotContent } from "./ai-collab.js";
import type { UserSummaryDto } from "./auth.js";
import type { ChangeProposalDto, RoomMessageSystemContent } from "./change-proposals.js";
import type { ExternalSite, ExternalSource } from "./external-boards.js";

/**
 * 项目聊天房间与共享 Agent（需求 suduo-v2-rooms-shared-agent-001）的远程契约。
 * 房间、消息、Agent、共享、任务全部存远程需求服务；Agent 在所有者本机执行。
 */

// ───────────────────────────── 房间 ─────────────────────────────

/**
 * project_default = 项目默认房间（随项目存在，名称跟随项目，不能删除）；requirement = 需求下手动建的房间；
 * external = 外部看板（Lark）一行下建的房间，挂在外部条目（锚点）上（需求看板接入 Lark X5，需求 4.7）。
 * 老客户端不认识 external：项目房间列表缺省不返回它（见 `ListProjectRoomsQuery.targets`）。
 */
export const ROOM_KINDS = ["project_default", "requirement", "external"] as const;
export type RoomKind = (typeof ROOM_KINDS)[number];

export interface RoomRequirementRefDto {
  id: string;
  number: number;
  title: string;
}

/**
 * 外部讨论所属的外部条目（锚点）：短代号、标题快照、在外部打开的链接，以及这一行在外部的位置
 * （前端据此链接到这一行的详情、读这一行；换表后旧表的行带它自己的 base / table）。
 */
export interface RoomExternalItemRefDto {
  id: string;
  /** 短代号的数字，展示用 `formatExternalItemNumber(source, number)`（LK-12）。 */
  number: number;
  /** 标题快照（可能比外部的旧；可能为空串）。 */
  title: string;
  url: string;
  source: ExternalSource;
  site: ExternalSite;
  baseToken: string;
  tableId: string;
  recordId: string;
}

/**
 * `GET /v2/projects/:id/rooms?targets=`：requirement = 项目讨论 + 需求讨论（缺省，与外部看板之前一致，老客户端照旧）；
 * external = 项目讨论 + 外部讨论；all = 全部（新客户端一律传 all，在前端按当前看板筛，侧栏未读因此两个看板都算，R14）。
 */
export const ROOM_LIST_TARGETS = ["requirement", "external", "all"] as const;
export type RoomListTarget = (typeof ROOM_LIST_TARGETS)[number];

export interface ListProjectRoomsQuery {
  targets?: RoomListTarget;
}

/** 当前用户在房间里的视角：未读、@ 我的未读。 */
export interface RoomViewerStateDto {
  /** 是否已是成员（项目默认房间对所有人恒为 true）。 */
  joined: boolean;
  lastReadSeq: number;
  unreadCount: number;
  /** 未读消息里 @ 了我（或 @ 所有人）的条数。 */
  mentionCount: number;
}

export interface RoomLastMessageDto {
  seq: number;
  /** 兜底文字（英文）：老客户端直接显示；新前端按下面的结构化字段用自己的语言渲染。 */
  authorName: string;
  /** 兜底文字（英文），同上。 */
  preview: string;
  createdAt: string;
  /**
   * 结构化的作者与预览（中英双语技术设计 §4.3）。老云端没有这些字段，前端缺省时退回上面的兜底文字。
   * authorKind 为 agent 时 agent 给所有者名、设备名与种类，前端拼成本地化的 Agent 名。
   */
  authorKind?: RoomMessageAuthorKind;
  /** kind：Agent 种类（多 Agent S6 起有；老云端没有，按 codex）。 */
  agent?: { ownerName: string; deviceName: string; kind?: AgentKind } | null;
  /** 正文压成一行、截过的预览；只有附件时为空串。 */
  text?: string;
  /** 第一个附件与附件总数（只有附件时前端据此给预览）。 */
  firstFile?: { fileName: string; kind: RoomFileKind } | null;
  fileCount?: number;
  /** 最后一条是系统消息、且类型认得时的类型 + 参数（X6 起：改动提案写入），前端据此按自己的语言显示预览；其余没有。 */
  system?: RoomMessageSystemContent | null;
}

export interface RoomDto {
  id: string;
  projectId: string;
  kind: RoomKind;
  /** 项目默认房间 = 项目名；需求房间、外部讨论 = 自定的名字。 */
  name: string;
  requirement: RoomRequirementRefDto | null;
  /** kind 为 external 时所属的外部条目（此时 requirement 为 null）；其余为 null。老云端没有这一项。 */
  externalItem?: RoomExternalItemRefDto | null;
  /** 房间内消息的最大序号（每发一条 +1）。 */
  lastSeq: number;
  archivedAt: string | null;
  createdBy: UserSummaryDto | null;
  createdAt: string;
  memberCount: number;
  viewer: RoomViewerStateDto;
  lastMessage: RoomLastMessageDto | null;
}

export interface ListRoomsResponse {
  items: RoomDto[];
}

export interface CreateRequirementRoomRequest {
  /** 缺省为英文兜底「REQ-n room」；前端总会传按界面语言生成的名字。 */
  name?: string;
  /** 额外拉进来的人；创建人、需求负责人、需求创建人总是在内。 */
  memberIds?: string[];
}

/**
 * `POST /v2/external-items/:id/rooms`：在外部条目上建讨论。初始成员 = 创建人 + memberIds（外部的负责人对不上 SuDuo 账号，
 * 不自动拉人，需求 4.7）。缺省名为英文兜底「<标题> room」（标题为空时「LK-n room」）；前端总会传按界面语言生成的名字。
 */
export interface CreateExternalItemRoomRequest {
  name?: string;
  memberIds?: string[];
}

export interface UpdateRoomRequest {
  name?: string;
  /** true 归档（只读，历史可看）；false 取消归档。 */
  archived?: boolean;
}

export interface RoomMemberDto {
  user: UserSummaryDto;
  /** 项目默认房间的成员是隐式的（全部用户），没有加入时间。 */
  joinedAt: string | null;
  /** 真人在线：打开着 SuDuo。 */
  online: boolean;
}

export interface ListRoomMembersResponse {
  items: RoomMemberDto[];
}

export interface AddRoomMembersRequest {
  /** 缺省 = 自己加入。 */
  userIds?: string[];
}

/**
 * `POST /v2/rooms/:roomId/members`：加入后的成员名单。只加项目成员（项目成员与角色 K8）：不在项目里的人跳过、不拒绝
 * （ADR-0004），列在 `skippedUserIds` 里，界面据此告知。较早的云端不返回这一项。
 */
export interface AddRoomMembersResponse extends ListRoomMembersResponse {
  skippedUserIds?: string[];
}

export interface MarkRoomReadRequest {
  /** 读到哪个序号（只会前进，回退请求按「已读位置不变」处理，不报错）。 */
  upToSeq: number;
}

// ───────────────────────────── 文件 ─────────────────────────────

export const ROOM_FILE_KINDS = ["image", "video", "file"] as const;
export type RoomFileKind = (typeof ROOM_FILE_KINDS)[number];

export interface RoomFileDto {
  id: string;
  roomId: string;
  fileName: string;
  contentType: string;
  kind: RoomFileKind;
  sizeBytes: number;
  sha256: string;
  uploadedBy: UserSummaryDto;
  createdAt: string;
}

/** 单个房间文件上限，沿用需求附件的 300MiB。 */
export const ROOM_FILE_MAX_BYTES = 314_572_800;

// ───────────────────────────── 消息 ─────────────────────────────

export const ROOM_MESSAGE_AUTHOR_KINDS = ["user", "agent", "system"] as const;
export type RoomMessageAuthorKind = (typeof ROOM_MESSAGE_AUTHOR_KINDS)[number];

/**
 * 消息里的 @：人、Agent、共享会话、所有人（@ 所有人只提醒真人，不唤起 Agent 或会话）。
 * label 是发送时的兜底文字（all 为英文 everyone，session 为英文「<owner>'s <Kind> · <name>」）；
 * 渲染与高亮按 kind，正文里 @所有人 / @everyone 都认。
 */
export type RoomMentionDto =
  | { kind: "user"; id: string; label: string }
  | { kind: "agent"; id: string; label: string }
  | { kind: "session"; id: string; label: string }
  | { kind: "all"; id: null; label: string };

export type RoomMentionInput =
  | { kind: "user"; id: string }
  | { kind: "agent"; id: string }
  | { kind: "session"; id: string }
  | { kind: "all" };

export interface RoomThreadSummaryDto {
  replyCount: number;
  lastReplyAt: string | null;
  /** 最近回复的人（最多 3 个，去重）。 */
  lastRepliers: UserSummaryDto[];
}

export interface RoomMessageDto {
  id: string;
  roomId: string;
  seq: number;
  /** 发送端生成的 ID：网络重试时服务端按它合并，返回已有那条（ADR-0004 合并，不拒绝）。 */
  clientId: string | null;
  authorKind: RoomMessageAuthorKind;
  /** 真人作者；Agent 消息为所有者（以其名义展示「<所有者> 的 Codex」）。 */
  author: UserSummaryDto | null;
  agent: AgentSummaryDto | null;
  /** 共享会话回复的 Agent 消息带出所属共享会话；其余为 null。老云端没有这一项。 */
  sessionShare?: SessionShareRefDto | null;
  /** 讨论里的会话分享卡片摘要；普通消息为 null。老云端没有这一项。 */
  shareCard?: RoomShareCardSummaryDto | null;
  body: string;
  mentions: RoomMentionDto[];
  /** 话题根消息 ID；本身是根或普通消息时为 null。 */
  threadRootId: string | null;
  files: RoomFileDto[];
  /** 只在有回复的根消息上给出。 */
  thread: RoomThreadSummaryDto | null;
  /** 这条消息唤起的 Agent 任务（消息下的状态行）。 */
  runs: AgentRunSummaryDto[];
  /**
   * 系统消息的类型 + 参数（X6 起：改动提案写入后的「X 确认写入了 Lark · 字段」）：新前端按它用自己的语言渲染，
   * body 是英文兜底。认不出的类型（更新的云端写入的）不带，前端显示 body。老云端没有这一项。
   */
  system?: RoomMessageSystemContent;
  createdAt: string;
}

export interface SendRoomMessageRequest {
  clientId: string;
  body: string;
  mentions?: RoomMentionInput[];
  threadRootId?: string | null;
  fileIds?: string[];
}

export interface ListRoomMessagesQuery {
  /** 取序号大于它的消息（断线补拉）。 */
  after?: number;
  /** 取序号小于它的消息（向上翻历史）。 */
  before?: number;
  /** 只取某个话题（根 + 回复）。 */
  threadRootId?: string;
  limit?: number;
}

export interface ListRoomMessagesResponse {
  items: RoomMessageDto[];
  /** 还有更早的消息。 */
  hasMoreBefore: boolean;
  /** 还有更新的消息（按 after 补拉时没取完）。 */
  hasMoreAfter: boolean;
  lastSeq: number;
}

/** `GET /v2/rooms/:roomId/messages/search`：正文包含关键词（不分大小写）的消息，最新的在后。 */
export interface SearchRoomMessagesQuery {
  q: string;
  /** 缺省 20，最多 50。 */
  limit?: number;
  /** 只找序号小于它的（继续往前翻）。 */
  before?: number;
}

/** 与按序号分页同形：hasMoreBefore = 更早还有匹配；hasMoreAfter 恒为 false。 */
export type SearchRoomMessagesResponse = ListRoomMessagesResponse;

// ───────────────────────────── Agent 与共享 ─────────────────────────────

/**
 * 可共享的 Agent 种类（多 Agent，ADR-0014）：已知的几家有显示名；新客户端可能带来不认识的种类（格式对就收），
 * 显示时用原文。`agent_kinds_v2` 之前的云端只认 codex。
 */
export const AGENT_KINDS = ["codex", "claude-code", "copilot", "gemini", "agy", "cursor", "opencode", "qwen-code", "kimi-code"] as const;
export type KnownAgentKind = (typeof AGENT_KINDS)[number];
export type AgentKind = string;
export const AGENT_KIND_PATTERN = "^[a-z][a-z0-9-]{0,31}$";

const AGENT_KIND_NAMES: Record<KnownAgentKind, string> = {
  codex: "Codex",
  "claude-code": "Claude Code",
  copilot: "GitHub Copilot CLI",
  gemini: "Gemini CLI",
  agy: "Antigravity CLI",
  cursor: "Cursor CLI",
  opencode: "OpenCode",
  "qwen-code": "Qwen Code",
  "kimi-code": "Kimi Code",
};

/** Agent 种类的显示名（产品名，不随语言变）；不认识的种类原样显示。 */
export function agentKindName(kind: string): string {
  return (AGENT_KIND_NAMES as Record<string, string>)[kind] ?? kind;
}

/** 列表、@ 选择框、消息作者等处用的 Agent 摘要。 */
export interface AgentSummaryDto {
  id: string;
  kind: AgentKind;
  owner: UserSummaryDto;
  deviceName: string;
  /**
   * 英文兜底「陈思远's Codex · MacBook Pro」（种类换成对应的显示名），老客户端直接显示；新前端按所有者名、种类与设备名用自己的语言拼。
   */
  label: string;
}

export interface AgentDto extends AgentSummaryDto {
  /** 所有者本机 SuDuo 在线（心跳未过期）且已登录。 */
  online: boolean;
  lastSeenAt: string | null;
  /** 开着的共享数（本机据此在共享期间保持常驻）。 */
  activeShareCount: number;
}

export interface RegisterAgentRequest {
  /** 本机安装的稳定标识（本机数据目录里生成一次）。同一所有者 + 设备重复登记返回同一个 Agent。 */
  deviceKey: string;
  deviceName: string;
  kind?: AgentKind;
}

export interface AgentHeartbeatRequest {
  /** 本机有没有打开着的 SuDuo 页面（真人在线）。 */
  browserActive: boolean;
}

export const AGENT_SHARE_DURATIONS = ["until_closed", "two_hours", "today"] as const;
export type AgentShareDuration = (typeof AGENT_SHARE_DURATIONS)[number];

export interface AgentShareDto {
  id: string;
  roomId: string;
  agent: AgentDto;
  startedAt: string;
  /** 到期时间；「直到我关闭」为 null。 */
  expiresAt: string | null;
  closedAt: string | null;
  /** 开着且未到期。 */
  active: boolean;
}

export interface ListAgentSharesResponse {
  items: AgentShareDto[];
}

export interface OpenAgentShareRequest {
  agentId: string;
  duration: AgentShareDuration;
  /** duration=today 时由浏览器给出本地当天结束时刻；服务端只接受未来 24 小时内的值，否则按服务端时区算。 */
  expiresAt?: string;
}

export const AGENT_SHARE_REQUEST_STATUSES = ["pending", "accepted", "ignored"] as const;
export type AgentShareRequestStatus = (typeof AGENT_SHARE_REQUEST_STATUSES)[number];

export interface AgentShareRequestDto {
  id: string;
  roomId: string;
  agent: AgentSummaryDto;
  requester: UserSummaryDto;
  status: AgentShareRequestStatus;
  createdAt: string;
}

export interface CreateAgentShareRequestRequest {
  agentId: string;
}

/** `GET /v2/rooms/:roomId/share-requests`：房间里待处理的申请。 */
export interface ListAgentShareRequestsResponse {
  items: AgentShareRequestDto[];
}

export interface ResolveAgentShareRequestRequest {
  /** accept = 一键开启共享（时长同 duration，缺省「今天」）；ignore = 忽略。 */
  action: "accept" | "ignore";
  duration?: AgentShareDuration;
  expiresAt?: string;
}

export interface ListAgentsResponse {
  items: AgentDto[];
}

// ───────────────────────────── 共享会话 ─────────────────────────────

export const SESSION_SHARE_CLOSED_REASONS = ["closed", "expired", "session_gone"] as const;
export type SessionShareClosedReason = (typeof SESSION_SHARE_CLOSED_REASONS)[number];

/** 任务与消息回复上引用的共享会话摘要。 */
export interface SessionShareRefDto {
  id: string;
  name: string;
}

/** 共享会话所属的需求简引用（项目会话为 null）。 */
export interface SessionShareRequirementRefDto {
  id: string;
  number: number;
}

/** 共享进讨论的本机会话（云端不存本机会话 ID，只记共享 ID、名字、Agent 与状态）。 */
export interface SessionShareDto {
  id: string;
  roomId: string;
  owner: UserSummaryDto;
  agent: AgentSummaryDto;
  name: string;
  requirement: SessionShareRequirementRefDto | null;
  /** false = 主人自己一次性 @ 用的，不出现在别人的面板里。 */
  listed: boolean;
  startedAt: string;
  expiresAt: string | null;
  closedAt: string | null;
  closedReason: SessionShareClosedReason | null;
}

export interface ListSessionSharesResponse {
  items: SessionShareDto[];
}

export interface OpenSessionShareRequest {
  agentId: string;
  /** 本机生成的稳定合并键（同一主人 + clientKey 再次提交合并更新并重新打开）。 */
  clientKey: string;
  name: string;
  requirementId?: string | null;
  listed: boolean;
  duration: AgentShareDuration;
  expiresAt?: string;
}

export interface UpdateSessionShareRequest {
  name?: string;
  duration?: AgentShareDuration;
  expiresAt?: string;
  listed?: boolean;
}

export interface CloseSessionShareRequest {
  reason?: "closed" | "session_gone";
}

// ───────────────────────────── 分享卡片 ─────────────────────────────

/** 讨论里的会话分享卡片种类：若干回合（或单条回答所在回合）或选中的一段文字。 */
export const ROOM_SHARE_CARD_KINDS = ["rounds", "excerpt"] as const;
export type RoomShareCardKind = (typeof ROOM_SHARE_CARD_KINDS)[number];

/** 摘录片段的来源角色。 */
export const ROOM_SHARE_CARD_EXCERPT_ROLES = ["user", "agent"] as const;
export type RoomShareCardExcerptRole = (typeof ROOM_SHARE_CARD_EXCERPT_ROLES)[number];

/** 分享卡片：会话名上限（字符）。 */
export const ROOM_SHARE_CARD_SESSION_LABEL_MAX = 200;

/** 分享卡片：服务端摘要上限（字符）。 */
export const ROOM_SHARE_CARD_SUMMARY_MAX = 500;

/** 分享卡片内容（rounds）：复用会话快照的回合结构。 */
export type RoomShareCardRoundsContent = SnapshotContent;

/** 分享卡片内容（excerpt）：单条消息里选中的一段原文。 */
export interface RoomShareCardExcerptContent {
  text: string;
  /** 所在回合（从 1 开始）。 */
  roundIndex: number;
  role: RoomShareCardExcerptRole;
}

/** 讨论里会话分享卡片的正文（字段上限与总大小复用 `SHARED_ITEM_FIELD_LIMITS` 与 `SHARED_ITEM_MAX_BYTES.snapshot`）。 */
export type RoomShareCardContent = RoomShareCardRoundsContent | RoomShareCardExcerptContent;

/** 挂在讨论消息上的分享卡片摘要（列表 / 话题 / 单条消息 / 搜索不带全文）。 */
export interface RoomShareCardSummaryDto {
  id: string;
  kind: RoomShareCardKind;
  title: string;
  sessionLabel: string;
  agentKind: AgentKind;
  roundFrom: number;
  roundTo: number;
  /** 服务端生成的摘要：rounds 取第一轮问题加回答开头，excerpt 取 text 开头，约 500 字；撤回后为空串。 */
  summary: string;
  publishedBy: UserSummaryDto;
  retractedAt: string | null;
  retractedBy: UserSummaryDto | null;
}

/** 讨论里的会话分享卡片全文（`GET /v2/room-share-cards/:id` 与撤回回包）。 */
export interface RoomShareCardDto extends RoomShareCardSummaryDto {
  roomId: string;
  messageId: string;
  /** 内容的字节数（撤回后仍保留发布时的大小）。 */
  sizeBytes: number;
  publishedAt: string;
  /** 已撤回为 null。 */
  content: RoomShareCardContent | null;
}

/** 发布分享卡片请求里的卡片部分。 */
export interface PublishRoomShareCardInput {
  kind: RoomShareCardKind;
  title: string;
  content: RoomShareCardContent;
  sessionLabel: string;
  agentKind: AgentKind;
  roundFrom: number;
  roundTo: number;
}

/** `POST /v2/rooms/:roomId/share-cards`：在一个事务里建一条讨论消息（正文 = 附言，可空）与一张分享卡片。 */
export interface PublishRoomShareCardRequest {
  clientId: string;
  body: string;
  /** 附言里的 @：规则同发消息（@ Agent / 共享会话会唤起任务，@ 所有人只提醒真人）。老云端没有这一项。 */
  mentions?: RoomMentionInput[];
  threadRootId?: string | null;
  card: PublishRoomShareCardInput;
}

/** `POST /v2/rooms/:roomId/share-cards` 回包：新建（201）或按 `(room_id, client_id)` 合并（200）。 */
export interface PublishRoomShareCardResponse {
  message: RoomMessageDto;
  card: RoomShareCardDto;
  /** 只在新建且超出字段上限被截断时列出（如 `title`、`content.rounds[0].userText`）。 */
  truncatedFields?: string[];
}

// ───────────────────────────── Agent 任务 ─────────────────────────────

/** 任务进度、原因的参数：只放字符串与数字（各端按 code 取用，多出来的忽略）。 */
export type AgentRunTextParams = Record<string, string | number>;

export const AGENT_RUN_STATUSES = ["queued", "running", "completed", "failed", "stopped", "offline"] as const;
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];

export interface AgentRunSummaryDto {
  id: string;
  roomId: string;
  agent: AgentSummaryDto;
  /** 目标是共享会话时带出共享 ID 与名字；共享 Agent 任务为 null。老云端没有这一项。 */
  sessionShare?: SessionShareRefDto | null;
  triggerMessageId: string;
  /** 回答挂在哪个话题下（触发消息本身或它所在话题的根）。 */
  threadRootId: string;
  triggeredBy: UserSummaryDto;
  status: AgentRunStatus;
  /** 排队时前面还有几个；其他状态为 null。 */
  queuePosition: number | null;
  /** 执行中的进度一句话（兜底文字，英文；新前端按 progressCode 渲染）。 */
  progress: string | null;
  /**
   * 结构化的进度与原因（中英双语技术设计 §4.3）：各人前端按自己的语言渲染，认不出的 code 退回文字。
   * 取值见 `AGENT_RUN_PROGRESS_CODES` / `AGENT_RUN_REASON_CODES`，类型故意放宽为 string：
   * 新版本加的 code 老版本照样能存、能转发。老云端没有这些字段，旧任务为 null。
   */
  progressCode?: string | null;
  progressParams?: AgentRunTextParams | null;
  /**
   * 这次任务读到的需求内容来自哪里（外部讨论，需求 4.7 / 11.2「讨论任务里 Agent 所有者的状态」，技术设计 K21）：
   * code + 参数，前端按自己的语言渲染（如「需求内容来自 X 的 Lark 权限」「X 的 Lark 未登录，只读到标题」），取值见
   * `AGENT_RUN_CONTEXT_CODES`，类型放宽为 string。只有所有者本机报了才有；老云端没有这一项，其余任务为 null。
   */
  contextCode?: string | null;
  contextParams?: AgentRunTextParams | null;
  /** 完成后的一句话摘要。 */
  summary: string | null;
  replyMessageId: string | null;
  /** 失败 / 停止 / 离线的原因（兜底文字，英文；新前端按 reasonCode 渲染）。 */
  reason: string | null;
  reasonCode?: string | null;
  reasonParams?: AgentRunTextParams | null;
  stopRequested: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** 运行详情：完整执行过程（本机会话事件账本里这一回合的事件，已截断大输出）。 */
export interface AgentRunDetailDto extends AgentRunSummaryDto {
  /** `EventEnvelope[]`，前端用会话时间线同一套投影渲染。 */
  events: unknown[];
}

/** 所有者本机回写：开始执行（只有排队中的任务会被开始；已不是排队中时返回当前状态，调用方据此跳过）。 */
export interface StartAgentRunResponse {
  run: AgentRunSummaryDto;
  started: boolean;
}

/**
 * 读取说明（见 `AgentRunSummaryDto.contextCode`）：所有者本机在进度、完成、收尾时都可以带上；带了就整体替换，不带不改。
 * 只在外部讨论的任务上带（老云端不认识这两项会拒收请求，本机只对外部讨论——只有新云端才有——才带）。
 */
export interface AgentRunContextFields {
  contextCode?: string;
  contextParams?: AgentRunTextParams;
}

export interface AgentRunProgressRequest extends AgentRunContextFields {
  /** 兜底文字（英文）。 */
  progress: string;
  progressCode?: string;
  progressParams?: AgentRunTextParams;
  /** 截至目前的执行过程（可选；完成时一定会给）。 */
  events?: unknown[];
}

export interface CompleteAgentRunRequest extends AgentRunContextFields {
  /** 完整回答（Markdown），作为话题回复发出。 */
  replyBody: string;
  summary: string;
  events: unknown[];
}

export interface FinishAgentRunRequest extends AgentRunContextFields {
  status: "failed" | "stopped";
  /** 兜底文字（英文）。 */
  reason: string;
  reasonCode?: string;
  reasonParams?: AgentRunTextParams;
  events?: unknown[];
}

export interface ListAgentRunsQuery {
  agentId?: string;
  status?: AgentRunStatus;
}

export interface ListAgentRunsResponse {
  items: AgentRunSummaryDto[];
}

// ───────────────────────────── 实时 ─────────────────────────────

/**
 * 房间事件走同一条 `/v2/events`，SSE 事件名为 `room`（与需求事件的默认 message 分开，
 * 旧客户端不受影响）。事件带内容；`id` 是服务进程内单调递增的序号，断线重连时用
 * `Last-Event-ID` 补发最近一段，超出窗口时客户端按房间序号 `after` 补拉。
 */
export const ROOM_EVENT_TYPES = [
  "room.changed",
  "room.message",
  "room.run",
  "room.members",
  "room.shares",
  /** 讨论里的共享会话开启、修改、关闭或到期。较早的客户端不认识，直接忽略。 */
  "room.session_shares",
  "room.share_request",
  /** 讨论里的改动提案新建或有了新决定（X6，带 proposal）。较早的客户端不认识，直接忽略。 */
  "room.change_proposal",
  "agent.presence",
  "user.presence",
] as const;
export type RoomEventType = (typeof ROOM_EVENT_TYPES)[number];

export interface RoomEventDto {
  id: number;
  type: RoomEventType;
  projectId: string | null;
  roomId: string | null;
  room?: RoomDto;
  message?: RoomMessageDto;
  run?: AgentRunSummaryDto;
  share?: AgentShareDto;
  /** `room.session_shares`：发生变化的共享会话。 */
  sessionShare?: SessionShareDto;
  shareRequest?: AgentShareRequestDto;
  /** `room.change_proposal`：提案的最新样子（含决定记录与推出的状态）。 */
  proposal?: ChangeProposalDto;
  agent?: AgentDto;
  user?: { id: string; online: boolean };
  occurredAt: string;
}

/** SSE 事件名。 */
export const ROOM_SSE_EVENT_NAME = "room";
