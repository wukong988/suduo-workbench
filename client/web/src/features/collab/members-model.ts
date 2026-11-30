import type {
  DelegationDto,
  SessionContextUsageDto,
  SessionMembersDto,
  SessionMemberTaskDto,
} from "@suduo/client-contracts";
import { delegationPhase, type DelegationPhase } from "../sessions/stream/delegation-phase.js";
import type { SessionFilter } from "../sessions/session-list.js";

/** 会话页跳转时保留的列表查询参数（R5）。 */
export interface SessionRouteSearch {
  filter?: Exclude<SessionFilter, "all">;
  source?: "general" | "lark" | "suduo";
}

/** 成员栏点击后的路由目标（R5）。 */
export interface MemberNavigationTarget {
  sessionId: string;
  search: SessionRouteSearch & { member?: string };
}

export type LeadMemberStatus = "running" | "approval" | "idle";
export type WorkerMemberStatus = "running" | "awaiting" | "idle";

/** 主理状态：pendingApprovals > 0 为「等你确认」，running 为「运行中」，其余为「空闲」。 */
export function deriveLeadStatus(lead: Pick<SessionMembersDto["lead"], "running" | "pendingApprovals">): LeadMemberStatus {
  if (lead.pendingApprovals > 0) return "approval";
  if (lead.running) return "running";
  return "idle";
}

/**
 * 执行 Agent 卡片头状态：按该 worker 的全部任务综合推导：
 * 任一任务在跑（task.running 为真，或阶段是 running / queued / rework）-> 执行中；
 * 否则任一任务是 awaiting / unverdicted -> 待验收；
 * 否则 -> 空闲。
 */
export function deriveWorkerStatus(
  tasks: readonly SessionMemberTaskDto[],
  leadRunning: boolean,
): WorkerMemberStatus {
  let hasAwaiting = false;
  for (const task of tasks) {
    const phase = delegationPhase(task.delegation, leadRunning);
    if (task.running || isActiveDelegationPhase(phase)) {
      return "running";
    }
    if (phase === "awaiting" || phase === "unverdicted") {
      hasAwaiting = true;
    }
  }
  return hasAwaiting ? "awaiting" : "idle";
}

/**
 * 校验 `?member=` 是否指向组内一个「尚未接过任务」的执行 Agent（R5.6）。
 * 成员数据未读到、成员不在这一组里、或成员已经有过任务时均返回 null（当作没带 member 参数处理）。
 */
export function findEmptyMember(
  members: SessionMembersDto | null | undefined,
  selectedMember: string | null | undefined,
): SessionMembersDto["workers"][number] | null {
  if (members === null || members === undefined) return null;
  if (selectedMember === null || selectedMember === undefined || selectedMember === "") return null;
  const worker = members.workers.find((item) => item.agentId === selectedMember);
  if (worker === undefined || worker.tasks.length > 0) return null;
  return worker;
}

/** 阶段是不是进行中（在跑、排队、返工）。 */
export function isActiveDelegationPhase(phase: DelegationPhase): boolean {
  return phase === "running" || phase === "queued" || phase === "rework";
}

/**
 * 划分当前任务与历史任务（R4.3）：
 * 当前任务 = 在跑的那次，没有就最近一次；其余收进历史任务。
 */
export function splitWorkerTasks(
  tasks: readonly SessionMemberTaskDto[],
  leadRunning: boolean,
): { current: SessionMemberTaskDto | null; history: SessionMemberTaskDto[] } {
  if (tasks.length === 0) return { current: null, history: [] };
  const active = tasks.find((task) => {
    const phase = delegationPhase(task.delegation, leadRunning);
    return task.running || isActiveDelegationPhase(phase);
  });
  const current = active ?? tasks[0]!;
  return {
    current,
    history: tasks.filter((task) => task.delegation.id !== current.delegation.id),
  };
}

/** 任务标题：优先 delegation.childTitle，没有就取 task 第一行。 */
export function taskDisplayTitle(delegation: Pick<DelegationDto, "childTitle" | "task">): string {
  const title = delegation.childTitle?.trim() ?? "";
  if (title !== "") return title;
  const firstLine = delegation.task.split(/\r?\n/u).find((line) => line.trim() !== "") ?? delegation.task;
  return firstLine.trim();
}

/** 改动增删行数：照 DelegationCard 的顺序，先读 facts，没有再回退到 result；没有改动返回 null。 */
export function taskDiffStat(delegation: Pick<DelegationDto, "facts" | "result">): { additions: number; deletions: number } | null {
  const facts = delegation.facts ?? null;
  if (facts !== null && (facts.files.length > 0 || facts.additions > 0 || facts.deletions > 0)) {
    return { additions: facts.additions, deletions: facts.deletions };
  }
  const result = delegation.result ?? null;
  if (result !== null && (result.changedFiles.length > 0 || result.additions > 0 || result.deletions > 0)) {
    return { additions: result.additions, deletions: result.deletions };
  }
  return null;
}

/** 上下文用量百分比与告警等级（与 Composer 的 ContextRing 算法一致）。 */
export function computeContextUsage(
  usage: SessionContextUsageDto | null | undefined,
): { percent: number; ratio: number; tone: "normal" | "warning" | "danger"; usedTokens: number; contextWindow: number } | null {
  if (usage === null || usage === undefined || usage.contextWindow === null || usage.contextWindow <= 0) {
    return null;
  }
  const ratio = Math.min(1, Math.max(0, usage.usedTokens / usage.contextWindow));
  const percent = Math.round(ratio * 100);
  const tone = ratio >= 0.9 ? "danger" : ratio >= 0.8 ? "warning" : "normal";
  return { percent, ratio, tone, usedTokens: usage.usedTokens, contextWindow: usage.contextWindow };
}

/** 格式化 token 数（与 Composer 的 ContextRing 一致）。 */
export function formatTokenCount(value: number): string {
  return value >= 1000 ? `${String(Math.round(value / 1000))}k` : String(value);
}

/** 是否有委派在跑或排队（决定 5 秒 / 30 秒轮询间隔）。 */
export function hasRunningDelegation(data: SessionMembersDto | undefined): boolean {
  if (data === undefined) return false;
  if (data.lead.running) return true;
  return data.workers.some((worker) =>
    worker.tasks.some(
      (task) => task.running || task.delegation.status === "running" || task.delegation.status === "queued",
    ),
  );
}

/**
 * 计算执行 Agent 卡片头的跳转目标（R5.2 / R5.6）：
 * - 从未接过任务（tasks 为空）：去上级会话并带 member 参数（展示空状态）；
 * - 有任务：优先去当前任务的子会话；当前任务子会话被删时，去该 worker 最近一次子会话还在的任务；
 *   所有子会话都被删时，回到总对话（不带 member，绝不显示「还没接过任务」）。
 */
export function workerHeaderTarget(
  leadSessionId: string,
  worker: SessionMembersDto["workers"][number],
  leadRunning: boolean,
  baseSearch: SessionRouteSearch,
): MemberNavigationTarget {
  if (worker.tasks.length === 0) {
    return { sessionId: leadSessionId, search: { ...baseSearch, member: worker.agentId } };
  }
  const { current } = splitWorkerTasks(worker.tasks, leadRunning);
  if (current !== null && current.delegation.childSessionId !== null) {
    return { sessionId: current.delegation.childSessionId, search: { ...baseSearch } };
  }
  const latestAlive = worker.tasks.find((task) => task.delegation.childSessionId !== null);
  if (latestAlive !== undefined && latestAlive.delegation.childSessionId !== null) {
    return { sessionId: latestAlive.delegation.childSessionId, search: { ...baseSearch } };
  }
  return { sessionId: leadSessionId, search: { ...baseSearch } };
}

/** 历史任务折叠栏摘要统计（按阶段归类计数）。 */
export function summarizeHistoryTasks(
  history: readonly SessionMemberTaskDto[],
  leadRunning: boolean,
): { awaiting: number; adopted: number; discarded: number; stopped: number } {
  const counts = { awaiting: 0, adopted: 0, discarded: 0, stopped: 0 };
  for (const task of history) {
    const phase = delegationPhase(task.delegation, leadRunning);
    if (phase === "awaiting" || phase === "unverdicted") counts.awaiting += 1;
    else if (phase === "adopt" || phase === "takeover" || phase === "done") counts.adopted += 1;
    else if (phase === "discard") counts.discarded += 1;
    else if (phase === "failed" || phase === "cancelled" || phase === "interrupted") counts.stopped += 1;
  }
  return counts;
}

/** 模型名展示（过滤掉未知占位值 `unknown`）。 */
export function displayModelName(model: string | null | undefined): string | null {
  if (model === null || model === undefined) return null;
  const trimmed = model.trim();
  if (trimmed === "" || trimmed === "unknown") return null;
  return trimmed;
}

/** Agent 头像字母与语义令牌色（亮暗主题统一走设计令牌，不写色值）。 */
export function agentAvatarAppearance(agentId: string, agentName: string): { letter: string; className: string } {
  if (agentId === "claude-code") {
    return { letter: "C", className: "bg-warning-soft text-warning" };
  }
  if (agentId === "agy") {
    return { letter: "A", className: "bg-primary-soft text-primary-text" };
  }
  if (agentId === "codex") {
    return { letter: "X", className: "bg-success-soft text-success" };
  }
  const letter = (agentName.trim()[0] ?? agentId[0] ?? "?").toUpperCase();
  let hash = 0;
  for (let index = 0; index < agentId.length; index += 1) {
    hash = (hash * 31 + agentId.charCodeAt(index)) >>> 0;
  }
  const tones = [
    "bg-primary-soft text-primary-text",
    "bg-warning-soft text-warning",
    "bg-success-soft text-success",
    "bg-muted text-muted-foreground",
  ] as const;
  return { letter, className: tones[hash % tones.length]! };
}

/** 简称标签：当 agentId 很短且与全名不同时展示（如 Antigravity CLI 旁的 agy）。 */
export function agentAliasBadge(agentId: string, agentName: string): string | null {
  if (agentId === "" || agentId.length > 6) return null;
  if (agentName.trim().toLowerCase() === agentId.toLowerCase()) return null;
  return agentId;
}
