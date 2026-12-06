import type {
  AttentionItemDto,
  SessionListItemDto,
  RequirementListItemDto,
  WorkbenchActionDto,
  WorkbenchRequirementDto,
} from "@suduo/client-contracts";
import type { RequirementStatus, UserSummaryDto } from "@suduo/cloud-contracts";
import { REQUIREMENT_STATUSES, staleLevel } from "@suduo/cloud-contracts";
import { rowStatus, lastActivity } from "../sessions/session-list.js";
import type { SessionUiStatus } from "../../ui/session-status.js";

/**
 * 我的工作（需求 §4.3，手机端适配 §7.1 / §7.3）的数据整理：
 * - 需要你处理：待批准 > 失败 > 评审 / 委派待验收 > @ 我 / 改动提案 > 新评论 > 需求变化 > 停滞 > 目录失效；
 *   前 6 类来自服务端 `/api/v1/attention` 汇总，后 4 类来自前端与 workbench 的 `invalid_mapping`；
 * - 我的需求：我负责的 + 我有会话在做的 + 我提的、还没人负责的，按状态分组；
 * - 最近动态：这些需求里别人最近的改动。
 */
export type AttentionItem =
  | { kind: "approval"; key: string; item: AttentionItemDto }
  | { kind: "failed_turn"; key: string; item: AttentionItemDto }
  | { kind: "review"; key: string; item: AttentionItemDto }
  | { kind: "delegation_verdict"; key: string; item: AttentionItemDto }
  | { kind: "room_mention"; key: string; item: AttentionItemDto }
  | { kind: "change_proposal"; key: string; item: AttentionItemDto }
  | { kind: "new_comments"; key: string; requirement: MyRequirement; count: number }
  | { kind: "drift"; key: string; requirement: WorkbenchRequirementDto }
  | { kind: "stale"; key: string; requirement: MyRequirement; days: number }
  | { kind: "invalid_mapping"; key: string; action: Extract<WorkbenchActionDto, { kind: "invalid_mapping" }> };

const URGENCY: Record<AttentionItem["kind"], number> = {
  approval: 0,
  failed_turn: 1,
  review: 2,
  delegation_verdict: 2,
  room_mention: 3,
  change_proposal: 3,
  new_comments: 4,
  drift: 5,
  stale: 6,
  invalid_mapping: 7,
};

const DAY_MS = 24 * 60 * 60 * 1000;

export function daysSince(ts: number | null, now = Date.now()): number | null {
  return ts === null ? null : Math.max(0, Math.floor((now - ts) / DAY_MS));
}

export function attentionItems(
  serverAttention: readonly AttentionItemDto[] | null,
  actions: readonly WorkbenchActionDto[] | null,
  requirements: readonly WorkbenchRequirementDto[] | null,
  mine: readonly MyRequirement[] = [],
  now = Date.now(),
): AttentionItem[] {
  const items: AttentionItem[] = [];
  const seenServerIds = new Set<string>();
  for (const entry of serverAttention ?? []) {
    if (seenServerIds.has(entry.id)) continue;
    seenServerIds.add(entry.id);
    items.push({ kind: entry.kind, key: `attention:${entry.id}`, item: entry });
  }
  // workbench actions 里的 pending_approval / failed_turn / pending_review 已由 /api/v1/attention 统一提供，只保留目录失效。
  for (const action of actions ?? []) {
    if (action.kind === "invalid_mapping") {
      items.push({ kind: action.kind, key: `mapping:${action.remoteProjectId}`, action });
    }
  }
  for (const requirement of requirements ?? []) {
    if (requirement.drift && requirement.availability === "available") {
      items.push({ kind: "drift", key: `drift:${requirement.requirementId}`, requirement });
    }
  }
  // 只看我负责的：别人发了新评论（等我回），或按节奏已经停滞较久（该我推一把）。
  for (const requirement of mine) {
    if (!requirement.assignedToMe) continue;
    if (requirement.unreadComments > 0) {
      items.push({ kind: "new_comments", key: `comments:${requirement.id}`, requirement, count: requirement.unreadComments });
    }
    const days = daysSince(requirement.updatedAt, now);
    if (requirement.status !== null && days !== null && staleLevel(requirement.status, days) === "warning") {
      items.push({ kind: "stale", key: `stale:${requirement.id}`, requirement, days });
    }
  }
  return items.sort((left, right) => URGENCY[left.kind] - URGENCY[right.kind] || recency(right) - recency(left));
}

function recency(item: AttentionItem): number {
  switch (item.kind) {
    case "approval":
    case "failed_turn":
    case "review":
    case "delegation_verdict":
    case "room_mention":
    case "change_proposal":
      return item.item.createdAt;
    case "invalid_mapping":
      return 0;
    case "drift":
      return item.requirement.lastActivityAt ?? 0;
    case "new_comments":
      return item.requirement.updatedAt ?? 0;
    // 停滞：越久越靠前。
    case "stale":
      return item.days;
  }
}

/** 会话区块：运行中 / 等你确认 / 出了问题的在前，再按最近活动补齐，最多 limit 个（进行中的不截断）。 */
export function sessionsToShow(
  sessions: readonly SessionListItemDto[],
  limit = 6,
  /** 行的状态；缺省看会话自己。收起了子会话时由调用方把子会话的状态算进上级（成员栏二期 R7.5）。 */
  statusOf: (session: SessionListItemDto) => SessionUiStatus = (session) => rowStatus(session, null),
): { session: SessionListItemDto; status: SessionUiStatus }[] {
  const rows = sessions.map((session) => ({ session, status: statusOf(session) }));
  const active = (row: (typeof rows)[number]) => row.status === "running" || row.status === "approval" || row.status === "error";
  const byActivity = (left: (typeof rows)[number], right: (typeof rows)[number]) => lastActivity(right.session) - lastActivity(left.session);
  const inProgress = rows.filter(active).sort(byActivity);
  const rest = rows.filter((row) => !active(row)).sort(byActivity);
  return [...inProgress, ...rest].slice(0, Math.max(limit, inProgress.length));
}

export interface MyRequirement {
  id: string;
  remoteProjectId: string;
  projectName: string | null;
  number: number | null;
  title: string | null;
  status: RequirementStatus | null;
  /** 负责人是我。 */
  assignedToMe: boolean;
  /** 我提的、还没人负责（提醒我去找人或自己接）。 */
  createdUnassigned: boolean;
  /** 别人发的、我还没看过的评论数。 */
  unreadComments: number;
  /** 我有会话在做它（来自工作台聚合）。 */
  working: WorkbenchRequirementDto | null;
  updatedAt: number | null;
  updatedBy: UserSummaryDto | null;
}

/** 合并「我负责的」「我提的、还没人负责的」（已完成的不算）与「我在做的」，同一需求只出现一次。 */
export function mergeMyRequirements(
  assigned: readonly (RequirementListItemDto & { projectName: string | null })[],
  working: readonly WorkbenchRequirementDto[],
  createdUnassigned: readonly (RequirementListItemDto & { projectName: string | null })[] = [],
): MyRequirement[] {
  const merged = new Map<string, MyRequirement>();
  const fromList = (item: RequirementListItemDto & { projectName: string | null }, mine: "assigned" | "created"): MyRequirement => ({
    id: item.id,
    remoteProjectId: item.projectId,
    projectName: item.projectName,
    number: item.number ?? null,
    title: item.title,
    status: item.status,
    assignedToMe: mine === "assigned",
    createdUnassigned: mine === "created",
    unreadComments: mine === "assigned" ? (item.unreadCommentCount ?? 0) : 0,
    working: null,
    updatedAt: Date.parse(item.updatedAt),
    updatedBy: item.updatedBy,
  });
  for (const item of assigned) merged.set(item.id, fromList(item, "assigned"));
  for (const item of createdUnassigned) {
    if (item.status === "completed" || merged.has(item.id)) continue;
    merged.set(item.id, fromList(item, "created"));
  }
  for (const item of working) {
    const existing = merged.get(item.requirementId);
    if (existing !== undefined) {
      existing.working = item;
      continue;
    }
    merged.set(item.requirementId, {
      id: item.requirementId,
      remoteProjectId: item.remoteProjectId,
      projectName: item.projectName,
      number: null,
      title: item.title,
      status: item.status,
      assignedToMe: false,
      createdUnassigned: false,
      unreadComments: 0,
      working: item,
      updatedAt: item.lastActivityAt,
      updatedBy: null,
    });
  }
  return [...merged.values()];
}

export interface StatusGroup {
  status: RequirementStatus | null;
  items: MyRequirement[];
}

/** 按流程顺序分组（已完成放最后，取不到状态的另起一组）；组内最近更新在前。 */
export function groupByStatus(items: readonly MyRequirement[]): StatusGroup[] {
  const order: (RequirementStatus | null)[] = [
    ...REQUIREMENT_STATUSES.filter((status) => status !== "completed" && status !== "on_hold"),
    "on_hold",
    "completed",
    null,
  ];
  return order
    .map((status) => ({
      status,
      items: items.filter((item) => item.status === status).sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0)),
    }))
    .filter((group) => group.items.length > 0);
}

/** 最近动态：这些需求里别人最近的改动（自己改的不算），最多 limit 条。 */
export function recentChanges(items: readonly MyRequirement[], meId: string | null, limit = 8): MyRequirement[] {
  return items
    .filter((item) => item.updatedAt !== null && item.updatedBy !== null && item.updatedBy.id !== meId)
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
    .slice(0, limit);
}
