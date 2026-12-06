import type {
  DelegationDto,
  Locale,
  SessionMembersDto,
  SessionMemberTaskDto,
} from "@suduo/client-contracts";
import type { ApprovalRepository } from "../../infrastructure/db/repositories/approval-repository.js";
import type { EventRepository } from "../../infrastructure/db/repositories/event-repository.js";
import type { SessionRepository } from "../../infrastructure/db/repositories/session-repository.js";
import { messagesFor } from "../../i18n/messages/index.js";
import { findAgentDescriptor } from "../agents/catalog.js";
import { ApiError } from "../api-error.js";
import { describeActivity } from "../session-activity.js";
import { reduceSessionRunStatuses } from "../session-run-status-reducer.js";

export interface SessionMembersDependencies {
  sessions: Pick<SessionRepository, "getById">;
  delegations: { listByParent(parentSessionId: string): DelegationDto[] };
  events: Pick<EventRepository, "listRunStatusEventsForSessions" | "latestStep" | "latestUsage">;
  approvals: Pick<ApprovalRepository, "countPendingBySession">;
  agentName(agentId: string): string;
  /** 没派过任务的执行 Agent 兜底取当前在用的模型（与委派派工同一套解析）。 */
  profiles?: {
    modelKey(agentId: string): { modelKey: string; effort: string | null; version: string | null };
  };
}

/**
 * GET /api/v1/sessions/:sessionId/members（主理会话成员栏 R4）：只读聚合一组的主理与各执行 Agent 及其任务。
 * 传委派子会话的 id 时，自动归到它的上级会话那一组；会话不存在返回 404，没委派也没分工时照常返回（workers 为空）。
 */
export class SessionMembersService {
  constructor(private readonly deps: SessionMembersDependencies) {}

  get(sessionId: string, locale: Locale): SessionMembersDto {
    let leadSession = this.deps.sessions.getById(sessionId);
    if (leadSession === null || leadSession.state === "deleted") {
      throw new ApiError(404, "NOT_FOUND", (t) => t.session.notFound);
    }
    // 委派子会话归到上级会话那一组；上级会话被单独删掉了（删除可以不连带子会话），就以这个子会话自己为入口，
    // 不给指向已删除会话的链接。
    if (leadSession.relation === "delegate" && leadSession.parentSessionId) {
      const parent = this.deps.sessions.getById(leadSession.parentSessionId);
      if (parent !== null && parent.state !== "deleted") leadSession = parent;
    }

    const delegations = this.deps.delegations.listByParent(leadSession.id);
    const sessionIds = [
      leadSession.id,
      ...delegations
        .map((delegation) => delegation.childSessionId)
        .filter((id): id is string => id !== null),
    ];
    const runStatuses = reduceSessionRunStatuses(
      sessionIds,
      this.deps.events.listRunStatusEventsForSessions(sessionIds),
    );
    const usages = this.deps.events.latestUsage(sessionIds);

    const t = messagesFor(locale);
    const leadRun = runStatuses.get(leadSession.id);
    const activity =
      leadRun?.running === true && leadRun.runningFromSeq !== null
        ? describeActivity(this.deps.events.latestStep(leadSession.id, leadRun.runningFromSeq), t)
        : leadRun !== undefined && leadRun.backgroundTaskCount > 0
          ? leadRun.backgroundTaskCount > 1
            ? t.activity.step.backgroundMany(leadRun.backgroundTaskCount, leadRun.backgroundTitle)
            : t.activity.step.backgroundSingle(leadRun.backgroundTitle)
          : null;

    // 先排会话设置里的 workerAgentIds，再排派过任务但不在设置里的，按第一次委派的先后。
    const workerOrder: string[] = [];
    const seen = new Set<string>();
    const addWorker = (agentId: string) => {
      if (seen.has(agentId)) return;
      seen.add(agentId);
      workerOrder.push(agentId);
    };
    if (leadSession.workMode === "lead") {
      // 分工里勾过、但这家 Agent 后来被拿掉了（如 Gemini CLI）：没派过任务就不占卡片（成员栏二期）。
      for (const agentId of leadSession.workerAgentIds ?? []) if (findAgentDescriptor(agentId) !== undefined) addWorker(agentId);
    }
    const tasksByAgent = new Map<string, SessionMemberTaskDto[]>();
    for (const delegation of delegations) {
      addWorker(delegation.agentId);
      const task: SessionMemberTaskDto = {
        delegation,
        running:
          delegation.childSessionId !== null &&
          (runStatuses.get(delegation.childSessionId)?.running ?? false),
        contextUsage:
          delegation.childSessionId === null ? null : (usages.get(delegation.childSessionId) ?? null),
      };
      const list = tasksByAgent.get(delegation.agentId);
      if (list === undefined) tasksByAgent.set(delegation.agentId, [task]);
      else list.push(task);
    }

    const fallbackModelKey = (agentId: string): string | null => {
      const resolved = this.deps.profiles?.modelKey(agentId)?.modelKey?.trim() ?? "";
      if (resolved === "" || resolved === "unknown" || resolved.startsWith("cli:")) return null;
      return resolved;
    };

    const workers = workerOrder.map((agentId) => {
      // listByParent 按创建时间升序，成员栏里每个 Agent 的任务按新的在前。
      const tasks = (tasksByAgent.get(agentId) ?? []).reverse();
      return {
        agentId,
        agentName: this.deps.agentName(agentId),
        modelKey: tasks[0]?.delegation.modelKey ?? fallbackModelKey(agentId),
        tasks,
      };
    });

    return {
      lead: {
        sessionId: leadSession.id,
        title: leadSession.title,
        agentId: leadSession.agentId,
        agentName: this.deps.agentName(leadSession.agentId),
        model: leadSession.model,
        workMode: leadSession.workMode === "lead" ? "lead" : "solo",
        running: leadRun?.running ?? false,
        pendingApprovals: this.deps.approvals.countPendingBySession(leadSession.id),
        activity,
        contextUsage: usages.get(leadSession.id) ?? null,
      },
      workers,
      delegationCount: delegations.length,
    };
  }
}
