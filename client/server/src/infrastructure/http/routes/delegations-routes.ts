import type { FastifyInstance } from "fastify";
import type {
  AgentProfileDto,
  AgentProfileEntryDto,
  CreateProfileEntryRequest,
  ProfileEntryHistoryDto,
  ProfileTrialRequest,
  DelegatedByDto,
  DelegationBranchListDto,
  DelegationChangesDto,
  DeleteDelegationBranchesRequest,
  DelegationDto,
  DelegationRecordDto,
  DelegationRecordListDto,
  DelegationVerdictRequest,
  ProjectWorkModeDto,
  RedoDelegationRequest,
  SessionDto,
  SessionMembersDto,
  SetProfileTierRequest,
  SetSessionWorkModeRequest,
  UpdateDelegationRecordRequest,
  UpdateProfileEntryRequest,
} from "@suduo/client-contracts";
import type { AgentProfileService } from "../../../application/collab/agent-profile-service.js";
import type { DelegationService } from "../../../application/collab/delegation-service.js";
import type { SessionMembersService } from "../../../application/collab/session-members-service.js";
import { requestLocaleOf } from "../../../i18n/locale.js";
import { ApiError } from "../../../application/api-error.js";
import { afterUserActivity, type SessionMarkActivity } from "../../db/repositories/session-mark-repository.js";

export interface DelegationsRouteDependencies {
  /** 委派（多 Agent 协作 S8）；optional 保持旧 HTTP 测试工厂兼容。 */
  delegations?: DelegationService;
  /** 主理会话成员栏聚合（主理会话成员栏 R4）；optional 保持旧 HTTP 测试工厂兼容。 */
  sessionMembers?: SessionMembersService;
  /** 你点的委派、你回给子会话的话：所在需求的「已完成」取消（会话列表标记与备注卡片 4.7）。 */
  sessionMarks?: SessionMarkActivity;
  /** Agent 画像与委派记录（主理与执行，ADR-0029）；optional 保持旧 HTTP 测试工厂兼容。 */
  agentProfiles?: AgentProfileService;
  /** 会话的分工（主理与执行 4.12）。 */
  sessions?: { setWorkMode(sessionId: string, input: { workMode?: unknown; workerAgentIds?: unknown }): SessionDto };
  settings?: Parameters<typeof requestLocaleOf>[1];
}

/**
 * 委派（需求 4.3）：用户在输入框 @ Agent 发起、发起会话里的委派卡片（停止、让原 Agent 继续、补充消息），
 * 以及停止级联（停止发起回合时一并取消它的委派）。
 */
export function registerDelegationsRoutes(server: FastifyInstance, dependencies: DelegationsRouteDependencies): void {
  const sessionMembers = dependencies.sessionMembers;
  if (sessionMembers) {
    server.get<{ Params: { sessionId: string } }>("/api/v1/sessions/:sessionId/members", async (request): Promise<SessionMembersDto> =>
      sessionMembers.get(request.params.sessionId, requestLocaleOf(request, dependencies.settings ?? { locale: () => null })),
    );
  }
  const delegations = dependencies.delegations;
  if (!delegations) {
    return;
  }
  server.get<{ Params: { sessionId: string } }>("/api/v1/sessions/:sessionId/delegations", async (request) => ({
    items: delegations.listByParent(request.params.sessionId),
  }));
  server.post<{ Params: { sessionId: string }; Body: { agentId?: unknown; task?: unknown; autoHandback?: unknown } }>(
    "/api/v1/sessions/:sessionId/delegations",
    async (request, reply): Promise<DelegationDto> => {
      const body = request.body ?? {};
      if (typeof body.agentId !== "string" || body.agentId.trim() === "") {
        throw new ApiError(400, "VALIDATION_ERROR", (t) => t.delegation.reply.agentIdMissing);
      }
      if (typeof body.task !== "string" || body.task.trim() === "") {
        throw new ApiError(400, "VALIDATION_ERROR", (t) => t.delegation.reply.taskMissing);
      }
      const delegation = await delegations.start({
        parentSessionId: request.params.sessionId,
        agentId: body.agentId.trim(),
        task: body.task,
        // 没说就按会话的分工：主理 + 执行的会话默认自动交回（需求 4.4）。
        ...(typeof body.autoHandback === "boolean" ? { autoHandback: body.autoHandback } : {}),
        origin: "user",
      });
      // 子会话跟父会话在同一条需求下。
      afterUserActivity(dependencies.sessionMarks, (marks) => marks.afterUserStartedSession(request.params.sessionId));
      return reply.code(201).send(delegation);
    },
  );
  server.post<{ Params: { sessionId: string } }>("/api/v1/sessions/:sessionId/delegations/cancel-all", async (request) => ({
    items: await delegations.cancelAllForParent(request.params.sessionId),
  }));
  server.post<{ Params: { delegationId: string } }>("/api/v1/delegations/:delegationId/cancel", async (request) =>
    delegations.cancel(request.params.delegationId),
  );
  server.post<{ Params: { delegationId: string } }>("/api/v1/delegations/:delegationId/handback", async (request) =>
    delegations.handback(request.params.delegationId),
  );
  server.post<{ Params: { delegationId: string }; Body: { message?: unknown } }>("/api/v1/delegations/:delegationId/messages", async (request) => {
    const message = request.body?.message;
    if (typeof message !== "string" || message.trim() === "") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.delegation.reply.messageMissing);
    }
    const delegation = await delegations.send(request.params.delegationId, message.trim());
    const child = delegation.childSessionId;
    if (child !== null) afterUserActivity(dependencies.sessionMarks, (marks) => marks.afterUserMessage(child));
    return delegation;
  });

  // 以下为主理与执行（ADR-0029）：人下结论、重新派、让它补交回单 / 接着做、验收面板的改动。后写生效，不比版本（ADR-0004）。
  server.post<{ Params: { delegationId: string }; Body: DelegationVerdictRequest }>(
    "/api/v1/delegations/:delegationId/verdict",
    async (request): Promise<DelegationDto> => {
      const body = request.body ?? ({} as DelegationVerdictRequest);
      const delegation = await delegations.verdict(request.params.delegationId, {
        verdict: body.verdict,
        issues: Array.isArray(body.issues) ? body.issues : [],
        note: typeof body.note === "string" ? body.note : null,
        by: "user",
        ...(body.merge === false ? { merge: false } : {}),
      });
      afterUserActivity(dependencies.sessionMarks, (marks) => marks.afterUserMessage(delegation.parentSessionId));
      return delegation;
    },
  );
  server.post<{ Params: { delegationId: string }; Body: RedoDelegationRequest }>(
    "/api/v1/delegations/:delegationId/redo",
    async (request, reply): Promise<DelegationDto> => {
      const body = request.body ?? {};
      const delegation = await delegations.redo(request.params.delegationId, {
        ...(typeof body.agentId === "string" && body.agentId.trim() !== "" ? { agentId: body.agentId.trim() } : {}),
        reuseBrief: body.reuseBrief !== false,
        attachIssues: body.attachIssues !== false,
        note: typeof body.note === "string" ? body.note : null,
      });
      afterUserActivity(dependencies.sessionMarks, (marks) => marks.afterUserStartedSession(delegation.parentSessionId));
      return reply.code(201).send(delegation);
    },
  );
  server.post<{ Params: { delegationId: string }; Body: { kind?: unknown } }>("/api/v1/delegations/:delegationId/nudge", async (request) =>
    delegations.nudge(request.params.delegationId, request.body?.kind === "continue" ? "continue" : "submit"),
  );
  // 独立工作目录（ADR-0030）：撤回一次合回；SuDuo 为委派建的分支的清单与清理（清理会丢没合回的改动，界面先确认，R7）。
  server.post<{ Params: { delegationId: string } }>("/api/v1/delegations/:delegationId/revert-merge", async (request): Promise<DelegationDto> =>
    delegations.revertMerge(request.params.delegationId),
  );
  server.get("/api/v1/delegation-branches", async (): Promise<DelegationBranchListDto> => ({ items: delegations.branches() }));
  server.post<{ Body: DeleteDelegationBranchesRequest }>("/api/v1/delegation-branches/delete", async (request): Promise<DelegationBranchListDto> => {
    const ids = Array.isArray(request.body?.ids) ? request.body.ids.filter((id): id is string => typeof id === "string") : [];
    return { items: await delegations.deleteBranches(ids) };
  });
  server.get<{ Params: { sessionId: string } }>("/api/v1/sessions/:sessionId/delegated-by", async (request): Promise<{ item: DelegatedByDto | null }> => ({
    item: delegations.delegatedBy(request.params.sessionId),
  }));
  server.get<{ Params: { delegationId: string } }>("/api/v1/delegations/:delegationId/changes", async (request): Promise<DelegationChangesDto> =>
    delegations.changes(request.params.delegationId),
  );

  const sessions = dependencies.sessions;
  if (sessions) {
    server.put<{ Params: { sessionId: string }; Body: SetSessionWorkModeRequest }>("/api/v1/sessions/:sessionId/work-mode", async (request): Promise<SessionDto> =>
      sessions.setWorkMode(request.params.sessionId, request.body ?? {}),
    );
  }

  const profiles = dependencies.agentProfiles;
  if (!profiles) {
    return;
  }
  server.get<{ Querystring: { agentId?: string; model?: string; taskType?: string; verdict?: string; limit?: string } }>(
    "/api/v1/delegation-records",
    async (request): Promise<DelegationRecordListDto> => {
      const query = request.query;
      const limit = Number(query.limit);
      return {
        items: profiles.records({
          ...(query.agentId ? { agentId: query.agentId } : {}),
          ...(query.model ? { modelKey: query.model } : {}),
          ...(query.taskType ? { taskType: query.taskType } : {}),
          ...(query.verdict ? { verdict: query.verdict } : {}),
          ...(Number.isInteger(limit) && limit > 0 ? { limit } : {}),
        }),
      };
    },
  );
  server.patch<{ Params: { recordId: string }; Body: UpdateDelegationRecordRequest }>(
    "/api/v1/delegation-records/:recordId",
    async (request): Promise<DelegationRecordDto> => profiles.updateRecord(request.params.recordId, request.body ?? {}),
  );
  server.get<{ Params: { agentId: string }; Querystring: { model?: string } }>("/api/v1/agents/:agentId/profile", async (request): Promise<AgentProfileDto> =>
    profiles.profile(request.params.agentId, request.query.model),
  );
  server.put<{ Params: { agentId: string }; Body: SetProfileTierRequest }>("/api/v1/agents/:agentId/profile/tiers", async (request): Promise<AgentProfileDto> =>
    profiles.setTier(request.params.agentId, request.body ?? ({} as SetProfileTierRequest)),
  );
  server.post<{ Params: { agentId: string }; Body: CreateProfileEntryRequest }>(
    "/api/v1/agents/:agentId/profile/entries",
    async (request, reply): Promise<AgentProfileEntryDto> =>
      reply.code(201).send(profiles.createEntry(request.params.agentId, request.body ?? ({} as CreateProfileEntryRequest))),
  );
  server.patch<{ Params: { entryId: string }; Body: UpdateProfileEntryRequest }>(
    "/api/v1/agent-profile-entries/:entryId",
    async (request): Promise<AgentProfileEntryDto> => profiles.updateEntry(request.params.entryId, request.body ?? {}),
  );
  // 第三步（需求 4.9、4.11）：条目的历史与恢复、主理 Agent 留的修改建议、让它试一次。
  server.get<{ Params: { entryId: string } }>("/api/v1/agent-profile-entries/:entryId/history", async (request): Promise<{ items: ProfileEntryHistoryDto[] }> => ({
    items: profiles.entryHistory(request.params.entryId),
  }));
  server.post<{ Params: { entryId: string }; Body: { historyId?: string } }>(
    "/api/v1/agent-profile-entries/:entryId/restore",
    async (request): Promise<AgentProfileEntryDto> => profiles.restoreEntry(request.params.entryId, typeof request.body?.historyId === "string" ? request.body.historyId : ""),
  );
  server.put<{ Params: { entryId: string }; Body: ProfileTrialRequest }>(
    "/api/v1/agent-profile-entries/:entryId/trial",
    async (request): Promise<AgentProfileEntryDto> => profiles.setTrial(request.params.entryId, request.body?.on === true),
  );
  server.post<{ Params: { suggestionId: string } }>(
    "/api/v1/agent-profile-suggestions/:suggestionId/accept",
    async (request): Promise<AgentProfileEntryDto> => profiles.decideSuggestion(request.params.suggestionId, true),
  );
  server.post<{ Params: { suggestionId: string } }>(
    "/api/v1/agent-profile-suggestions/:suggestionId/ignore",
    async (request): Promise<AgentProfileEntryDto> => profiles.decideSuggestion(request.params.suggestionId, false),
  );
  // 导出 Markdown（需求 4.7）：按界面的语言。
  server.get<{ Params: { agentId: string }; Querystring: { model?: string } }>("/api/v1/agents/:agentId/profile/export", async (request): Promise<{ markdown: string }> => ({
    markdown: profiles.fullText(request.params.agentId, requestLocaleOf(request, dependencies.settings ?? { locale: () => null }), request.query.model ? { modelKey: request.query.model } : {}),
  }));
  // 本机项目的默认分工（需求 4.12，只存本机）。
  server.get<{ Params: { projectId: string } }>("/api/v1/projects/:projectId/work-mode", async (request): Promise<ProjectWorkModeDto> =>
    profiles.projectWorkMode(request.params.projectId),
  );
  server.put<{ Params: { projectId: string }; Body: ProjectWorkModeDto }>("/api/v1/projects/:projectId/work-mode", async (request): Promise<ProjectWorkModeDto> =>
    profiles.setProjectWorkMode(request.params.projectId, request.body ?? { workMode: "solo", workerAgentIds: [] }),
  );
}
