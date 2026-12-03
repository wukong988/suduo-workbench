/**
 * 多 Agent 协作（ADR-0017，技术设计 7.3）：本机调度、委派等的契约。
 */
import type { SharedItemContent, SharedItemKind } from "@suduo/cloud-contracts";
import type { SessionContextUsageDto } from "./api.js";

/** 回合从哪来：主会话的用户消息、委派、房间任务、评审、试做。 */
export type SchedulerSource = "user" | "delegate" | "room" | "review" | "trial";

/** 运行面板上的一项（本机运行中或排队中的回合）。 */
export interface SchedulerItemDto {
  id: string;
  sessionId: string;
  sessionTitle: string;
  agentId: string;
  agentName: string;
  source: SchedulerSource;
  /** 会话标题、委派任务等说明。 */
  label: string;
  state: "running" | "queued";
  /** 排队中的位置（第 1 位 = 下一个）；运行中为 null。 */
  position: number | null;
  enqueuedAt: number;
  startedAt: number | null;
}

/** GET /api/v1/scheduler：本机运行中与排队中的回合（需求 4.11「运行面板」）。 */
export interface SchedulerSnapshotDto {
  running: SchedulerItemDto[];
  queued: SchedulerItemDto[];
}

/** 委派的状态（需求 4.3：排队中 / 运行中 / 已完成 / 失败 / 已取消；本机服务重启打断的为已中断）。 */
export type DelegationStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";

/** 委派交回的结果：子会话的最终回答、改动的文件与增删行数、子会话句柄（需要细节再读）。 */
export interface DelegationResultDto {
  finalMessage: string | null;
  changedFiles: Array<{ path: string; kind: "add" | "delete" | "update" }>;
  additions: number;
  deletions: number;
}

/**
 * 卡住提醒（多 Agent S12）：等你确认超过 10 分钟（approval），或回合在跑却 15 分钟没有动静（silent）。
 * since 是开始等的时间。只提醒，不自动停。
 */
export interface StallDto {
  reason: "approval" | "silent";
  since: number;
}

/** 委派的任务类型（主理与执行 4.1）：角色跟着每次委派走，不给 Agent 固定角色（R1）。 */
export type DelegationTaskType = "implement" | "investigate" | "bulk" | "review" | "ui" | "docs" | "other";
export const DELEGATION_TASK_TYPES: readonly DelegationTaskType[] = ["implement", "investigate", "bulk", "review", "ui", "docs", "other"];

/** 派工单（主理与执行 4.1）：都可以不填（R3），没填的少了对应的核对。 */
export interface DelegationBriefDto {
  taskType: DelegationTaskType;
  /** 允许改动的范围（项目内相对路径或通配，如 `server/src/export/**`）；空 = 没写范围，不查超范围。 */
  scope: string[];
  /** 不做的事。 */
  notDo: string[];
  /** 逐条验收标准。 */
  acceptance: string[];
  /** 核实命令。 */
  verify: string[];
  /** 参照文件。 */
  references: string[];
  /**
   * 这次是「试一次」（需求 4.11）：用户想让这家 Agent 在这类任务上试一次，主理 Agent 额外派出去的那一次。
   * 只用来更新画像，收不收都行；下了结论后对应条目上的「待试」清掉。
   */
  trial?: boolean;
}

/** 交回单里对一条验收标准的答复。 */
export type CriterionStatus = "done" | "partial" | "not_done";

/** 交回单（主理与执行 4.2）：子会话自己说的，界面与回包里都标「自述」。 */
export interface DelegationSubmissionDto {
  summary: string;
  /** 逐条答复；index 从 1 开始，对应派工单的验收标准。 */
  criteria: Array<{ index: number; status: CriterionStatus; evidence: string }>;
  notDone: string[];
  deviations: string[];
  assumptions: string[];
  /** 它说自己跑过的命令。 */
  commands: Array<{ command: string; passed: boolean }>;
  submittedAt: number;
}

/**
 * 核实命令看到的结果：第一步 SuDuo 不另外执行，只看子会话自己跑过没有（运行时上报的退出码）。
 * unclear = 跑过，但和别的命令连在一起（管道、`||`、`;`），退出码不一定是它的。
 */
export type VerifyCommandResult = "passed" | "failed" | "unclear" | "not_seen";

/** 核实结果（主理与执行 4.3）：SuDuo 自己量的，不问子会话。 */
export interface DelegationFactsDto {
  files: Array<{
    path: string;
    kind: "add" | "delete" | "update";
    additions: number;
    deletions: number;
    /** 派工单写了范围、这个文件不在范围里。 */
    outOfScope: boolean;
    /** 依赖清单或锁文件。 */
    dependency: boolean;
  }>;
  additions: number;
  deletions: number;
  /** 派工单写了范围（没写就没查超范围）。 */
  scopeChecked: boolean;
  outOfScope: number;
  newFiles: number;
  dependencyChanged: boolean;
  commands: Array<{ command: string; result: VerifyCommandResult; exitCode: number | null }>;
  /** 子会话调用了交回工具。 */
  structuredSubmission: boolean;
  /** 自述与看到的对不上的地方（文字，按发起会话的语言）。 */
  mismatches: string[];
  /**
   * 独立目录里不算改动、不会合回的东西（没有就不带这个字段）：
   * - ignored：被 .gitignore 忽略的文件与目录（目录收成一项）——多半是执行方装的依赖、构建产物，也可能正是它该交的东西；
   *   工作目录收起时随它删掉。
   * - nested：嵌套的 git 仓库 / 子模块，里面有只在这里才有的内容——分支存不下，有这种东西时工作目录不删。
   * - dir：它们所在的目录（主理 Agent 要留哪样时从这里搬）。
   */
  left?: { dir: string; ignored: string[]; nested: string[] };
}

/**
 * 委派在哪个目录做（主理与执行 4.5，ADR-0030）。shared = 与发起会话同一个目录；isolated = SuDuo 建的独立工作目录
 * （git worktree），做完的改动不会自己进发起会话的目录，采用了才合回。
 */
export interface DelegationWorkspaceDto {
  mode: "shared" | "isolated";
  /** 独立目录的分支（SuDuo 建的）；同目录为 null。 */
  branch: string | null;
  /** 工作目录还在不在：下了结论后改动存进分支、目录自动清掉；要它接着做时再从分支建回来。 */
  present: boolean;
  /** 要了独立目录却没建成时的说明（不是 git 仓库、建目录失败），这时按同目录做。 */
  note: string | null;
}

/**
 * 合回的情况（主理与执行 4.5）。merged = 已合进发起会话的目录；conflict = 对不上、发起会话的目录没动；
 * manual = 没自动合（询问档、只读档，或主理 Agent 说不用合）；reverted = 合回后又撤回了。
 */
export interface DelegationMergeDto {
  state: "merged" | "conflict" | "manual" | "reverted";
  at: number;
  /** 合回 / 待合回的文件数。 */
  files: number;
  /** 对不上的文件（conflict）。 */
  conflicts: string[];
  message: string | null;
  /** conflict 里的一种：检查通过了、应用到一半才失败——项目目录可能已经改了一部分（不是「没动」）。 */
  partial?: boolean;
}

/** 验收结论（主理与执行 4.4）：采用 / 返工 / 丢弃 / 接手。 */
export type DelegationVerdict = "adopt" | "rework" | "discard" | "takeover";
export const DELEGATION_VERDICTS: readonly DelegationVerdict[] = ["adopt", "rework", "discard", "takeover"];

/** 问题类别（主理与执行 4.4）。`brief_unclear`（派工单没写清）记在主理方头上，不算执行方的。 */
export type DelegationIssueCategory =
  | "out_of_scope"
  | "over_design"
  | "over_defensive"
  | "criteria_unmet"
  | "defect"
  | "ui_look"
  | "hard_to_read"
  | "project_rules"
  | "claim_mismatch"
  | "brief_unclear"
  | "other";
export const DELEGATION_ISSUE_CATEGORIES: readonly DelegationIssueCategory[] = [
  "out_of_scope",
  "over_design",
  "over_defensive",
  "criteria_unmet",
  "defect",
  "ui_look",
  "hard_to_read",
  "project_rules",
  "claim_mismatch",
  "brief_unclear",
  "other",
];

/** 下结论时列的一个问题。 */
export interface DelegationIssueDto {
  id: string;
  category: DelegationIssueCategory;
  file: string | null;
  line: string | null;
  problem: string;
  suggestion: string | null;
  /** 提出时的返工轮数（0 = 第一次交回）。 */
  round: number;
  by: "agent" | "user";
  /**
   * verdict = 下结论时列的；unresolved = 人采用时还没改的（「采用时未改」）；late = 采用之后补记的（「采用后发现」）。
   */
  phase: "verdict" | "unresolved" | "late";
  /** 随后的返工已经处理过（之后没再提就当改了）。 */
  addressed: boolean;
}

/** 下结论、补记问题时传的问题（服务端补 id、轮数等）。 */
export interface DelegationIssueInput {
  category: DelegationIssueCategory;
  file?: string | null;
  line?: string | null;
  problem: string;
  suggestion?: string | null;
}

/** 一次委派（发起会话里的委派卡片、运行面板、委派工具的回包都用它）。 */
export interface DelegationDto {
  id: string;
  parentSessionId: string;
  /** 子会话；被删了为 null（委派记录与结果照留）。 */
  childSessionId: string | null;
  childTitle: string | null;
  agentId: string;
  agentName: string;
  task: string;
  origin: "agent" | "user";
  status: DelegationStatus;
  autoHandback: boolean;
  /** 结果已经交给发起会话（等待工具拿到，或交回消息已发出）。 */
  delivered: boolean;
  /** 子会话里等你确认的操作数（卡片显示「等审批」）。 */
  pendingApprovals: number;
  /** 卡住提醒；没卡住为 null。 */
  stalled: StallDto | null;
  result: DelegationResultDto | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  /** 派工单（主理与执行 4.1）；老委派为 null。 */
  brief: DelegationBriefDto | null;
  /** 派工时附带的派工须知（当时的快照）。 */
  notice: string[];
  /** 派工那一刻解析出来的模型；拿不到时是 `cli:<版本>` 或 `unknown`；老委派为 null。 */
  modelKey: string | null;
  submission: DelegationSubmissionDto | null;
  facts: DelegationFactsDto | null;
  verdict: DelegationVerdict | null;
  verdictBy: "agent" | "user" | null;
  verdictAt: number | null;
  verdictNote: string | null;
  issues: DelegationIssueDto[];
  reworkRounds: number;
  /** 重派自哪一次委派。 */
  redoOf: string | null;
  /** 在哪个目录做；这个功能之前的委派为 null（同目录）。 */
  workspace?: DelegationWorkspaceDto | null;
  /** 合回的情况；没合回过为 null。 */
  merge?: DelegationMergeDto | null;
  /** 指向这次委派的评审（需求 4.14），旧的在前；没有就不带。 */
  reviews?: DelegationReviewDto[];
}

/** 委派卡上的一行评审状态。 */
export interface DelegationReviewDto {
  id: string;
  agentName: string;
  status: ReviewStatus;
  /** 意见条数。 */
  findings: number;
  /** 最高的严重程度；没有意见为 null。 */
  highest: ReviewSeverity | null;
}

/** POST /api/v1/sessions/:id/delegations（用户在输入框 @ Agent 委派）。 */
export interface StartDelegationRequest {
  agentId: string;
  task: string;
  autoHandback?: boolean;
}

/** GET /api/v1/sessions/:id/delegated-by（子会话顶部条，主理与执行 4.15）：这个子会话是哪次委派、谁派的；不是委派的子会话为 null。 */
export interface DelegatedByDto {
  delegation: DelegationDto;
  /** 发起会话；已删除为 null。 */
  parent: { id: string; title: string; agentName: string } | null;
}

/**
 * SuDuo 代发的消息是哪一种（代发消息的展示 R1）。记在 `message.submitted.payload.notice` 上；人自己打的消息没有这个字段。
 * - 系统自动发的：delegation_result（委派结果交回发起会话）、verdict_reminder（请发起 Agent 下验收结论）、
 *   review_result（评审意见自动交回）。界面显示成一行事件，不用用户气泡。
 * - 人点按钮发起的：review_apply（把选中的评审意见交回 Agent）、rules_apply（应用项目 AI 规范）。仍是用户气泡，长了折叠。
 * - 发给子会话的：delegation_message（发起方发给委派子会话的话，first 为派工单）、review_brief（发给评审会话的评审说明）。
 */
export type MessageNoticeKind =
  | "delegation_result"
  | "verdict_reminder"
  | "review_result"
  | "review_apply"
  | "rules_apply"
  | "delegation_message"
  | "review_brief";

export const MESSAGE_NOTICE_KINDS: readonly MessageNoticeKind[] = [
  "delegation_result",
  "verdict_reminder",
  "review_result",
  "review_apply",
  "rules_apply",
  "delegation_message",
  "review_brief",
];

export interface MessageNoticeDto {
  kind: MessageNoticeKind;
  /** 关于哪次委派（delegation_result、verdict_reminder、delegation_message）。 */
  delegationId?: string;
  /** 关于哪次评审（review_result、review_apply、review_brief）。 */
  reviewId?: string;
  /** delegation_message：是不是这次委派的第一条（派工单）。 */
  first?: boolean;
  /** 一行说明（任务标题、规范版本等），折叠时显示。 */
  label?: string;
}

/**
 * 讨论里真人发进共享会话的消息来源（记在 `message.submitted.payload.source` 上）。
 * 它和 `notice` 不同：`notice` 标的是 SuDuo 代发的消息，这个标的是讨论里真人说的话。
 */
export interface MessageRoomSourceDto {
  kind: "room";
  roomId: string;
  roomName: string;
  threadRootId: string;
  messageId: string;
  runId: string;
  author: { id: string; displayName: string };
  byOwner: boolean;
  /**
   * 触发消息的正文（讨论里那个人说的话，截到 4000 字）：消息正文是交给模型的整段文字（来源说明、话题上下文、触发消息），
   * 界面只突出这一段，其余折叠。老消息没有这一项。
   */
  request?: string;
}

/** GET /api/v1/sessions/:sessionId/members（主理会话成员栏 R4）：一组的主理与各执行 Agent 及其任务。 */
export interface SessionMembersDto {
  /** 这一组的上级会话（总对话）。 */
  lead: {
    sessionId: string;
    title: string;
    agentId: string;
    agentName: string;
    model: string | null;
    workMode: "solo" | "lead";
    running: boolean;
    pendingApprovals: number;
    activity: string | null;
    contextUsage: SessionContextUsageDto | null;
  };
  /** 执行 Agent：先是会话设置里的 workerAgentIds，再是派过任务但不在里面的，按第一次委派的先后。 */
  workers: Array<{
    agentId: string;
    agentName: string;
    /** 最近一次委派记下的模型；没派过为 null。 */
    modelKey: string | null;
    /** 新的在前。 */
    tasks: SessionMemberTaskDto[];
  }>;
  delegationCount: number;
}

/** 成员栏里执行 Agent 的一次任务（附子会话的运行态与上下文用量）。 */
export interface SessionMemberTaskDto {
  delegation: DelegationDto;
  /** 子会话这会儿有没有回合在跑；子会话没了为 false。 */
  running: boolean;
  contextUsage: SessionContextUsageDto | null;
}

/** POST /api/v1/delegations/:id/verdict（人下结论，盖过主理 Agent 的，R6）。 */
export interface DelegationVerdictRequest {
  verdict: DelegationVerdict;
  issues?: DelegationIssueInput[];
  note?: string | null;
  /** 采用、接手时不合回（独立目录的委派；默认合回）。 */
  merge?: boolean;
}

/** SuDuo 为委派建的分支（设置里统一看、统一清，R22）。 */
export interface DelegationBranchDto {
  /** 委派 ID。 */
  id: string;
  projectId: string;
  projectName: string | null;
  branch: string;
  agentId: string;
  agentName: string;
  task: string;
  /** 改动合没合回过发起会话的目录。 */
  merged: boolean;
  /** 工作目录还在不在（还在用的不能在这里删）。 */
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

/** GET /api/v1/delegation-branches。 */
export interface DelegationBranchListDto {
  items: DelegationBranchDto[];
}

/** POST /api/v1/delegation-branches/delete：删掉勾选的分支（没合回的改动会丢，界面先确认，R7）。 */
export interface DeleteDelegationBranchesRequest {
  ids: string[];
}

/** POST /api/v1/delegations/:id/redo（重新派，主理与执行 4.17）。 */
export interface RedoDelegationRequest {
  /** 换一家 Agent；不传 = 原来那家。 */
  agentId?: string;
  /** 沿用原派工单（默认是）。 */
  reuseBrief?: boolean;
  /** 把上次的问题附上（默认是）。 */
  attachIssues?: boolean;
  note?: string | null;
}

/** GET /api/v1/delegations/:id/changes（验收面板）：逐文件的 diff 与标记。 */
export interface DelegationChangesDto {
  files: Array<DelegationFactsDto["files"][number] & { diff: string; issues: DelegationIssueDto[] }>;
}

/** 监督档位（主理与执行 4.8）：按任务类型定。none = 不派，strict = 严管，normal = 常规，free = 放手。 */
export type SupervisionTier = "none" | "strict" | "normal" | "free";
export const SUPERVISION_TIERS: readonly SupervisionTier[] = ["none", "strict", "normal", "free"];

/** 委派记录的核实摘要。 */
export interface DelegationRecordFactsDto {
  outOfScope: number;
  dependencyChanged: boolean;
  /** passed = 核实命令都看到通过；failed = 有没过的；not_seen = 没看到跑；none = 派工单没写命令。 */
  commands: "passed" | "failed" | "not_seen" | "none";
  structuredSubmission: boolean;
  mismatch: boolean;
}

/** 委派记录（主理与执行 4.6）：每次下结论时 SuDuo 直接写，不经 AI（R9）；不随会话删除。 */
export interface DelegationRecordDto {
  id: string;
  agentId: string;
  agentName: string;
  modelKey: string;
  reasoningEffort: string | null;
  agentVersion: string | null;
  projectId: string | null;
  projectName: string | null;
  requirementLabel: string | null;
  sessionTitle: string | null;
  task: string;
  taskType: DelegationTaskType;
  dirMode: "shared" | "worktree";
  verdict: DelegationVerdict;
  verdictBy: "agent" | "user";
  reworkRounds: number;
  issues: DelegationIssueDto[];
  facts: DelegationRecordFactsDto | null;
  durationMs: number | null;
  additions: number;
  deletions: number;
  /** 不计入画像（R24）。 */
  excluded: boolean;
  redoOf: string | null;
  createdAt: number;
  decidedAt: number;
}

/** GET /api/v1/delegation-records。 */
export interface DelegationRecordListDto {
  items: DelegationRecordDto[];
}

/** PATCH /api/v1/delegation-records/:id：标「不计入画像」、补记问题（「采用后发现」）。 */
export interface UpdateDelegationRecordRequest {
  excluded?: boolean;
  addIssue?: DelegationIssueInput;
}

export type ProfileEntryKind = "tier" | "notice" | "observation";
export type ProfileEntrySource = "user" | "lead" | "inherited";
export type ProfileEntryStatus = "active" | "unverified" | "stale" | "retired";

/** 画像条目（主理与执行 4.7）。 */
export interface AgentProfileEntryDto {
  id: string;
  kind: ProfileEntryKind;
  /** 监督档位用。 */
  taskType: DelegationTaskType | null;
  tier: SupervisionTier | null;
  content: string;
  /** 只在这个本机项目里适用；null = 所有项目。 */
  projectId: string | null;
  projectName: string | null;
  source: ProfileEntrySource;
  status: ProfileEntryStatus;
  pinned: boolean;
  /** 依据的委派记录。 */
  evidence: string[];
  /** 内容是谁写的：`user` 的条目（以及钉住的）主理 Agent 只能提建议（R11 / R25）。 */
  owner: "user" | "lead";
  /** 这条针对哪几类问题。 */
  categories: DelegationIssueCategory[];
  /** 人点了「让它试一次」的时间；没点为 null。 */
  trialAt: number | null;
  /** 主理 Agent 对这条留的、还没处理的修改建议。 */
  suggestions: ProfileSuggestionDto[];
  createdAt: number;
  updatedAt: number;
}

/** 主理 Agent 对人写的、钉住的条目留的修改建议（人点「接受」才生效）。 */
export interface ProfileSuggestionDto {
  id: string;
  entryId: string;
  /** update = 改内容或档位；retire = 撤掉。 */
  action: "update" | "retire";
  content: string | null;
  tier: SupervisionTier | null;
  reason: string;
  evidence: string[];
  createdAt: number;
}

/** 条目在某一刻的样子（历史里记的）。 */
export interface ProfileEntrySnapshotDto {
  content: string;
  tier: SupervisionTier | null;
  status: ProfileEntryStatus;
  source: ProfileEntrySource;
  pinned: boolean;
  projectId: string | null;
  evidence: string[];
}

/** 条目历史的一行：before 为 null 表示这次是新建。 */
export interface ProfileEntryHistoryDto {
  id: string;
  action: "create" | "update" | "retire" | "restore" | "status" | "inherit";
  /** 谁改的：我 / 主理 Agent / SuDuo（按委派记录自动改的状态、模型更替时带过来）。 */
  actor: "user" | "lead" | "system";
  before: ProfileEntrySnapshotDto | null;
  after: ProfileEntrySnapshotDto;
  note: string | null;
  createdAt: number;
}

/** PUT /api/v1/agent-profile-entries/:id/trial：让它试一次 / 取消。 */
export interface ProfileTrialRequest {
  on: boolean;
}

/** 画像上的数字：从委派记录现算（不计入画像的不算）。 */
export interface AgentProfileStatsDto {
  total: number;
  verdicts: Record<DelegationVerdict, number>;
  /** 平均返工轮数（一位小数）。 */
  averageRework: number;
  /** 各问题类别的条数（含 brief_unclear，界面单列）。 */
  issues: Partial<Record<DelegationIssueCategory, number>>;
  byTaskType: Partial<Record<DelegationTaskType, { total: number; adopted: number }>>;
  lastAt: number | null;
}

/** GET /api/v1/agents/:agentId/profile?model=：某个模型的画像。 */
export interface AgentProfileDto {
  agentId: string;
  agentName: string;
  modelKey: string;
  /** 这家 Agent 现在派工会用的模型。 */
  currentModelKey: string;
  /** 有记录或有条目的模型（含当前的）。 */
  models: Array<{ modelKey: string; total: number; current: boolean }>;
  /** 每类任务的档位；没设的是 normal。 */
  tiers: Record<DelegationTaskType, SupervisionTier>;
  /** 档位背后的条目（设过的才有）：来源、状态、待试、修改建议都在上面。 */
  tierEntries: AgentProfileEntryDto[];
  entries: AgentProfileEntryDto[];
  stats: AgentProfileStatsDto;
  /** 这份画像的条目是从哪个模型带过来的（模型更替）；不是带过来的为 null。 */
  inheritedFrom: string | null;
}

/** PUT /api/v1/agents/:agentId/profile/tiers。 */
export interface SetProfileTierRequest {
  modelKey: string;
  taskType: DelegationTaskType;
  tier: SupervisionTier;
}

/** POST /api/v1/agents/:agentId/profile/entries。 */
export interface CreateProfileEntryRequest {
  modelKey: string;
  kind: "notice" | "observation";
  content: string;
  projectId?: string | null;
}

/** PATCH /api/v1/agent-profile-entries/:id。 */
export interface UpdateProfileEntryRequest {
  content?: string;
  projectId?: string | null;
  pinned?: boolean;
  /** retired = 撤掉；active = 恢复。 */
  status?: "active" | "retired";
}

/** 分工（主理与执行 4.12）：solo = 单独做；lead = 主理 + 执行。并行试做是另一个入口，不存在会话上。 */
export type WorkMode = "solo" | "lead";

/** GET / PUT /api/v1/projects/:projectId/work-mode：项目的默认分工（按 SuDuo 项目记，只存本机）。 */
export interface ProjectWorkModeDto {
  workMode: WorkMode;
  workerAgentIds: string[];
}

/** 分工组合（分工组合需求 R1）：一组「主理 + 执行」，只存本机。 */
export interface WorkModePresetDto {
  id: string;
  /** 人起的名字；空串 = 没起（界面按主理与执行拼一个）。 */
  name: string;
  leadAgentId: string;
  /** 至少一个；不含主理自己。 */
  workerAgentIds: string[];
}

/** GET /api/v1/settings/work-mode-presets，以及下面几个写接口的返回：全部组合 + 默认分工。 */
export interface WorkModePresetsDto {
  presets: WorkModePresetDto[];
  /** 默认分工：某一组的 id；null = 单独做。 */
  defaultPresetId: string | null;
}

/** POST /api/v1/settings/work-mode-presets（新建）、PUT /api/v1/settings/work-mode-presets/:presetId（改）。 */
export interface SaveWorkModePresetRequest {
  name?: string;
  leadAgentId: string;
  workerAgentIds: string[];
}

/** PUT /api/v1/settings/work-mode-default。 */
export interface SetDefaultWorkModeRequest {
  presetId: string | null;
}

/** 评审的关注点（需求 4.4）：正确性 / 安全 / 测试 / 是否满足需求。 */
export type ReviewFocus = "correctness" | "security" | "tests" | "requirement";
export const REVIEW_FOCUSES: readonly ReviewFocus[] = ["correctness", "security", "tests", "requirement"];

export type ReviewSeverity = "high" | "medium" | "low" | "info";
export const REVIEW_SEVERITIES: readonly ReviewSeverity[] = ["high", "medium", "low", "info"];

/**
 * 评审状态：排队中 / 评审中 / 已提交（拿到结构化意见）/ 没拿到结构化意见（评审 Agent 没调用提交工具就结束，
 * 显示它的最终回答，R13）/ 失败 / 已取消 / 已中断（本机服务重启）。
 */
export type ReviewStatus = "queued" | "running" | "submitted" | "unstructured" | "failed" | "cancelled" | "interrupted";

/** 一条评审意见（评审 Agent 用「提交评审意见」工具交回）。 */
export interface ReviewFindingDto {
  /** 报告内的编号（f1、f2……），交回修改时按它选。 */
  id: string;
  severity: ReviewSeverity;
  file: string | null;
  line: number | null;
  title: string;
  detail: string;
  suggestion: string | null;
}

/** 一次交叉评审（被评会话里的评审卡片 / 面板、评审工具的回包都用它，多 Agent 协作 S9）。 */
export interface ReviewDto {
  id: string;
  /** 被评审的会话。 */
  targetSessionId: string;
  /** 只读评审会话；还没建好或被删了为 null（报告照留）。 */
  reviewerSessionId: string | null;
  /** 评审会话被删了（区别于还没建好）。 */
  reviewerDeleted: boolean;
  agentId: string;
  agentName: string;
  origin: "agent" | "user";
  focus: ReviewFocus[];
  /** 发起时补充的说明（可空）。 */
  note: string | null;
  status: ReviewStatus;
  findings: ReviewFindingDto[];
  summary: string | null;
  /** 没拿到结构化意见时，评审 Agent 的最终回答原文。 */
  finalMessage: string | null;
  /** 已经交回原 Agent 修改的意见编号。 */
  appliedFindingIds: string[];
  error: string | null;
  /** 卡住提醒（评审会话只读，实际只会是很久没动静）；没卡住为 null。 */
  stalled: StallDto | null;
  /** 这次评审指向哪次委派（需求 4.14）；评整个会话的为 null。 */
  delegationId: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

/** POST /api/v1/sessions/:id/reviews：请另一个 Agent 评审这个会话的改动。 */
export interface StartReviewRequest {
  agentId: string;
  focus?: ReviewFocus[];
  note?: string;
}

/** POST /api/v1/reviews/:id/apply：把选中的意见交给原 Agent 修改。 */
export interface ApplyReviewRequest {
  findingIds: string[];
}

/**
 * 并行试做（多 Agent 协作 S10，需求 4.5）一版的状态：准备中（建工作目录、跑准备命令）/ 准备失败 / 开会话失败 /
 * 排队中 / 运行中 / 做完 / 回合失败 / 已中断 / 工作目录已删除。
 */
export type TrialEntryState = "preparing" | "setup_failed" | "failed" | "queued" | "running" | "completed" | "turn_failed" | "interrupted" | "removed";

export interface TrialChangedFileDto {
  path: string;
  kind: "add" | "delete" | "update";
  /** 二进制文件为 null。 */
  additions: number | null;
  deletions: number | null;
}

/** 一版试做（比较视图的一列）。 */
export interface TrialEntryDto {
  id: string;
  agentId: string;
  agentName: string;
  /** 这一版的试做会话；还没建好或建失败为 null。 */
  sessionId: string | null;
  /** worktree 路径与分支。 */
  path: string;
  branch: string;
  state: TrialEntryState;
  /** 准备命令的输出末尾（准备失败时看它）。 */
  setupLog: string | null;
  error: string | null;
  /** 最终回答。 */
  finalMessage: string | null;
  changedFiles: TrialChangedFileDto[];
  additions: number;
  deletions: number;
  /** 测试类命令与退出码（从这一版执行过的命令里挑）。 */
  tests: Array<{ command: string; exitCode: number | null }>;
  /** 从开始到最后一轮结束的时长；还没开始为 null。 */
  durationMs: number | null;
  /** 删除工作目录时分支也删了（采用为保留分支的那一版只删工作目录）。 */
  branchRemoved: boolean;
  /** 这一版的会话里等你确认的操作数。 */
  pendingApprovals: number;
  /** 这一版的目录还在被用：还在准备，或这一版的会话 / 从它开的评审、接着做有回合在排队或运行（清理不动它）。 */
  busy: boolean;
  /** 这一版的采用方式与结果；没采用为 null。 */
  adoptMode: "merge" | "keep-branch" | null;
  adoptResult: TrialAdoptResultDto | null;
  /** 清理这一版会做什么（确认对话框照它列出）；没有可清理的为 null。 */
  cleanup: TrialCleanupPlanDto | null;
}

/**
 * 清理一版会做什么：删不删工作目录；分支 delete-merged = `git branch -d`（提交都已在当前分支里）、
 * delete-unmerged = `-D`（没合并的提交会丢；只有确认对话框写明了、用户勾上了才执行）、keep = 保留（采用为保留分支）、
 * none = 没有分支可删（分支不是这一版建的——同名分支可能是别人的——或已经不在）。
 */
export interface TrialCleanupPlanDto {
  worktree: boolean;
  branch: "delete-merged" | "delete-unmerged" | "keep" | "none";
  /** 上次 `git branch -d` 被拒时 git 的原话（这次按没合并处理）。 */
  gitSaid: string | null;
}

/** 采用的结果：合并成功 / 有冲突（停在冲突状态由人处理）/ git 拒绝合并 / 保留分支。 */
export type TrialAdoptResultDto =
  | { kind: "merged"; commit: string }
  | { kind: "conflict"; files: string[]; message: string }
  | { kind: "refused"; message: string }
  | { kind: "kept"; branch: string };

export interface TrialDto {
  id: string;
  projectId: string;
  remoteProjectId: string | null;
  remoteRequirementId: string | null;
  /** 从外部看板（Lark）的一行发起时的外部条目；其余为 null。 */
  externalItemId: string | null;
  /** 「REQ-12 标题」或「LK-3 标题」；项目会话发起为 null。 */
  requirementLabel: string | null;
  task: string;
  /** 各版都基于这次提交。 */
  baseCommit: string;
  baseBranch: string | null;
  setupCommand: string | null;
  status: "active" | "adopted" | "closed";
  /** 最近一次采用的版本与它的方式、结果（结果横幅用；各版自己的在 entries 里）。 */
  adoptedEntryId: string | null;
  adoptMode: "merge" | "keep-branch" | null;
  adoptResult: TrialAdoptResultDto | null;
  entries: TrialEntryDto[];
  createdAt: number;
  updatedAt: number;
}

/** 发起前 / 采用前看一眼：是不是 git 仓库、有没有未提交的改动（试做版本基于最近一次提交，不含它们）、记下的准备命令。 */
export interface TrialPrecheckDto {
  isGitRepo: boolean;
  dirty: boolean;
  head: string | null;
  branch: string | null;
  setupCommand: string | null;
  localProjectId: string;
}

/**
 * 试做的目标：SuDuo 需求、项目，或外部看板（Lark）的一行（需求看板接入 Lark X4：`larkRecordId` 必填，
 * 换表后旧表的行另带 `baseToken` / `tableId`）。
 */
export type TrialTarget =
  | { remoteRequirementId: string }
  | { remoteProjectId: string }
  | { remoteProjectId: string; larkRecordId: string; baseToken?: string; tableId?: string };

/** POST /api/v1/trials：同一任务交给两三家 Agent 各做一版。 */
export interface StartTrialRequest {
  target: TrialTarget;
  agents: Array<{ agentId: string; approvalMode?: "ask" | "auto" | "full"; model?: string; reasoningEffort?: string }>;
  task: string;
  /** 工作目录准备命令（如 pnpm install）；给了就按项目记住，空字符串表示不跑。不给用记下的。 */
  setupCommand?: string | null;
}

/** POST /api/v1/trials/:id/adopt：采用一版——合并到原分支，或保留分支稍后提 PR。 */
export interface AdoptTrialRequest {
  entryId: string;
  mode: "merge" | "keep-branch";
}

/** POST /api/v1/trials/:id/cleanup：删除这几版的工作目录与分支（界面先列出路径与分支请用户确认，R11）。 */
export interface CleanupTrialRequest {
  entryIds: string[];
  /**
   * 用户在确认对话框里看到「分支有没合并的提交，会丢」并勾上的版本：只有它们的分支会用 `-D` 删。
   * 执行时分支的状态变成要 `-D`、但不在这里的，分支留着并说明（再确认一次）。
   */
  forceBranches?: string[];
}

/** GET /api/v1/trials/:id/repo：试做所在的原工作目录现在的状态（采用前看：合并到哪个分支、有没有未提交的改动）。 */
export interface TrialRepoStateDto {
  isGitRepo: boolean;
  branch: string | null;
  dirty: boolean;
}

/**
 * 共享对象草稿（多 Agent 协作 S11，需求 4.7 / 4.13）：交接包（Agent 用 handoff_submit 起草）、评审报告（从评审卡生成）、
 * 会话快照（选定若干回合）。本人编辑、预览后发布到需求；发布前本机扫一遍疑似密钥，标出位置，由人决定（不拦截）。
 */
export type SharedDraftStatus = "draft" | "published" | "discarded";

/** 疑似密钥：在哪个字段（如 `summary`、`todo[1]`、`rounds[2].answer`）、像什么、遮住中间的片段。 */
export interface SecretHitDto {
  field: string;
  kind: string;
  excerpt: string;
}

export interface SharedDraftDto {
  id: string;
  kind: SharedItemKind;
  /** 起草它的会话（会话删了为 null）。 */
  sessionId: string | null;
  /** 从哪次评审生成（评审报告）。 */
  reviewId: string | null;
  /** 挂在哪条 SuDuo 需求上；挂外部条目（X5 起）时为 null，`externalItemId` 非空。 */
  remoteRequirementId: string | null;
  externalItemId: string | null;
  agentId: string | null;
  title: string;
  content: SharedItemContent;
  status: SharedDraftStatus;
  /** 发布到需求后云端的编号。 */
  publishedItemId: string | null;
  secretHits: SecretHitDto[];
  createdAt: number;
  updatedAt: number;
}

/**
 * 时间线上的草稿卡（`shared_draft.updated` 的载荷）：只带卡片要的字段，全文由发布对话框按编号去取（不把几 MB 的快照
 * 一遍遍写进账本）。
 */
export interface SharedDraftSummaryDto {
  id: string;
  kind: SharedItemKind;
  sessionId: string | null;
  title: string;
  status: SharedDraftStatus;
  publishedItemId: string | null;
  secretHitCount: number;
  updatedAt: number;
}

/**
 * PUT /api/v1/shared-drafts/:id：改标题与内容；回包重新扫过疑似密钥。`expectedUpdatedAt` 是打开对话框时看到的版本：
 * 期间 Agent 又交了一版时回 409 并带上最新的，由人决定载入它还是用自己的覆盖（不带就直接覆盖）。
 */
export interface UpdateSharedDraftRequest {
  title?: string;
  content?: SharedItemContent;
  expectedUpdatedAt?: number;
}

/**
 * POST /api/v1/shared-drafts/:id/publish：`expectedUpdatedAt` 是用户预览时的版本。发布到团队是不可逆的对外副作用
 * （ADR-0004 红线），预览之后内容变了就不发，回 409 带上最新的请人再看一遍。
 */
export interface PublishSharedDraftRequest {
  expectedUpdatedAt?: number;
}

/**
 * GET /api/v1/sessions/:id/ai-rules：会话开工 / 重建线程时注入的项目 AI 规范版本（used，没注入为 null）与项目当前版本
 * （current，没写过或读不到为 null）。current 比 used 新时界面提示，可以一键应用（多 Agent 协作 S11）。
 */
export interface SessionAiRulesDto {
  used: number | null;
  /** 项目当前的版本；带上内容，应用前给用户看（第二轮复核：不把没看过的规范发给 Agent）。 */
  current: { version: number; content: string; updatedBy: string | null; updatedAt: string | null } | null;
}

/** POST /api/v1/sessions/:id/ai-rules/apply：发用户看过的那一版（期间又有新版本时，提示照旧留着）。 */
export interface ApplySessionAiRulesRequest {
  version: number;
}

/** GET /api/v1/sessions/:id/rounds：会话快照选回合用的摘要（序号与快照一致）。 */
export interface SessionRoundSummaryDto {
  index: number;
  /** 运行时的回合 ID（讨论与会话互通 S3：界面按它把时间线上的回合对上序号）；老版本本机服务没有。 */
  turnId?: string | null;
  /** 提问的开头。 */
  userText: string;
  status: "running" | "completed" | "failed" | "interrupted";
  startedAt: number;
}

/** POST /api/v1/sessions/:id/snapshot：选这些回合（从 1 开始的回合序号）生成会话快照草稿。 */
export interface CreateSnapshotDraftRequest {
  rounds: number[];
}
