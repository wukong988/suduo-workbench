import {
  DEFAULT_AGENT_ID,
  REASONING_EFFORTS,
  isReasoningEffort,
  type CreateSessionRequest,
  type ListSessionsQuery,
  type SessionOpeningDto,
  type Locale,
  type ReasoningEffort,
  type RuntimeApprovalMode,
  type RuntimeToolSpec,
  type SessionCapabilitiesDto,
  type SessionDto,
  type SessionLinksDto,
  type SessionStartOptions,
  type SessionPurpose,
  type UpdateSessionRequest,
} from "@suduo/client-contracts";
import type { DatabasePort } from "../infrastructure/db/database-port.js";
import type { ProjectRepository } from "../infrastructure/db/repositories/project-repository.js";
import type {
  CreateSessionInput,
  SessionGraphInput,
  SessionKind,
  SessionRecord,
  SessionRepository,
  SessionState,
} from "../infrastructure/db/repositories/session-repository.js";
import type { SessionThreadRepository } from "../infrastructure/db/repositories/session-thread-repository.js";
import type { ProjectSessionRefRepository } from "../infrastructure/db/repositories/project-session-ref-repository.js";
import type { ExternalSessionRefInput, ExternalSessionRefRepository } from "../infrastructure/db/repositories/external-session-ref-repository.js";
import type {
  RequirementAuditAnchor,
  RequirementSessionRefRepository,
} from "../infrastructure/db/repositories/requirement-session-ref-repository.js";
import {
  ApiError,
  IndeterminateOperationError,
  asJsonError,
  type ErrorText,
} from "./api-error.js";
import { messagesFor } from "../i18n/messages/index.js";
import { sessionDto, sessionLink } from "./dto.js";
import { paginate } from "./pagination.js";
import { findAgentDescriptor } from "./agents/catalog.js";
import { isModelName } from "./agents/agent-models.js";
import { effectiveApprovalMode } from "./approval-mode-cap.js";
import type { RuntimeSupervisor } from "./runtime-supervisor.js";
import { WorkspaceContextResolver } from "./workspace-context.js";

/**
 * 会话状态已持久化后的通用通知。观察者不得假定这是某一种业务会话；需求会话
 * 生命周期仅是其中一个消费者。
 */
export interface SessionStateChanged {
  previousState: SessionState;
  session: SessionRecord;
}

export interface SessionStateObserver {
  onStateChanged(change: SessionStateChanged): void;
}

/** 新建线程时的开场内容：需求卡 / 项目卡与 SuDuo 工具（ADR-0008）。 */
import { leadWorkers, withLeadBrief } from "./collab/lead-brief.js";

export interface SessionThreadSetup {
  developerInstructions?: string;
  dynamicTools?: RuntimeToolSpec[];
  /** 开场说明里注入的项目 AI 规范版本（会话记下它，界面据此提示新版本）。 */
  rulesVersion?: number;
  /** 开场说明里带了哪些项目知识（会话记下它，会话信息里显示，KV1）。 */
  opening?: SessionOpeningDto;
}

export class SessionService {
  constructor(
    private readonly database: DatabasePort,
    private readonly projects: ProjectRepository,
    private readonly sessions: SessionRepository,
    private readonly threads: SessionThreadRepository,
    private readonly supervisor: RuntimeSupervisor,
    /** 新会话默认审批模式（接运行时设置）。 */
    private readonly defaultApprovalMode: () => "ask" | "auto" | "full" = () => "ask",
    private readonly workspaces: WorkspaceContextResolver = new WorkspaceContextResolver(),
    private readonly requirementSessionRefs: RequirementSessionRefRepository | null = null,
    private readonly approvalModeEnvironment: NodeJS.ProcessEnv = process.env,
    private readonly stateObserver: SessionStateObserver | null = null,
    /** 项目会话的所属项目（迁移 018）；不传时不能建带 remoteProjectId 的会话。 */
    private readonly projectSessionRefs: ProjectSessionRefRepository | null = null,
    /** 从外部看板（Lark）的一行开的会话（迁移 028）；不传时不能建这类会话。 */
    private readonly externalSessionRefs: ExternalSessionRefRepository | null = null,
  ) {}

  async create(
    projectId: string,
    input: CreateSessionRequest,
    setup: SessionThreadSetup = {},
    /**
     * kind：room_task = 房间共享 Agent 的隐藏任务会话（只读 + 联网 + 不审批，不进普通列表）。
     * locale：没给标题时默认名用的语言（创建请求的语言）。
     * remoteProjectId：项目会话的所属项目，与会话行同一事务写入，之后不随目录关联变化。
     */
    options: {
      kind?: SessionKind;
      locale: Locale;
      remoteProjectId?: string;
      /** 与另一个会话的关系（接着做等，多 Agent 协作 S7）。 */
      graph?: SessionGraphInput;
      /** 会话实际干活的目录（并行试做的 worktree，S10）。 */
      workspacePath?: string;
      /**
       * 从外部看板（Lark）的一行开的会话（需求看板接入 Lark X4，技术设计 K9）：与所属项目同一事务写入 v2_external_session_refs。
       * 需要同时给 remoteProjectId（项目会话的那些路径照常认得它）。
       */
      externalItem?: Omit<ExternalSessionRefInput, "sessionId" | "remoteProjectId">;
    },
  ): Promise<SessionDto> {
    const project = this.projects.getById(projectId);
    if (!project || project.state !== "active") {
      throw new ApiError(404, "NOT_FOUND", (t) => t.session.activeProjectNotFound);
    }
    if (options.externalItem !== undefined && (options.remoteProjectId === undefined || this.externalSessionRefs === null)) {
      throw new Error("external session refs need remoteProjectId and the external ref store");
    }
    if (input.title !== undefined && typeof input.title !== "string") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.titleNotString);
    }
    if (input.runtimeId !== undefined && typeof input.runtimeId !== "string") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.runtimeIdNotString);
    }
    if (input.agentId !== undefined && typeof input.agentId !== "string") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.agentIdNotString);
    }
    const purpose = validatePurpose(input.purpose ?? "general");
    if (input.runtimeId !== undefined && input.runtimeId !== "codex-local") {
      throw new ApiError(
        400,
        "VALIDATION_ERROR",
        (t) => t.session.runtimeUnsupported,
      );
    }
    const agentId = input.agentId ?? DEFAULT_AGENT_ID;
    const runtimeId = this.supervisor.runtimeIdForAgent(agentId);
    const start = this.startOptions(agentId, input);
    // 分工（主理与执行 4.12）：只有主线会话能当主理（委派、评审、试做出来的会话不能再派工，R14）。
    const workers = options.kind === "room_task" || isSubordinate(options.graph) ? [] : leadWorkers(input, agentId);
    const projectSessionRefs = this.projectSessionRefs;
    const remoteProjectId = options.remoteProjectId;
    if (remoteProjectId !== undefined && projectSessionRefs === null) {
      throw new Error("project session ref store is not configured");
    }
    // 所属项目必须在建线程之前写好：线程一建好，SuDuo 工具就可能按它取上下文。
    const session = this.database.transaction(() => {
      const created = this.sessions.create({
        projectId,
        title: normalizeTitle(input.title ?? messagesFor(options.locale).session.defaultTitle),
        // 没给标题：记为默认名，第一条消息与 Agent 起的名字会把它换掉（需求「会话自动命名」）。
        titleSource: input.title === undefined ? "default" : "given",
        purpose,
        ...start,
        ...(options.kind === undefined ? {} : { kind: options.kind }),
        locale: options.locale,
        agentId,
        ...(options.graph === undefined ? {} : { graph: options.graph }),
        ...(options.workspacePath === undefined ? {} : { workspacePath: options.workspacePath }),
      });
      if (remoteProjectId !== undefined) {
        projectSessionRefs?.create({ sessionId: created.id, remoteProjectId });
        if (options.externalItem !== undefined) {
          this.externalSessionRefs?.create({ ...options.externalItem, sessionId: created.id, remoteProjectId });
        }
      }
      // 开场说明里注入了哪一版项目 AI 规范（S11）：界面据此提示有新版本。
      if (setup.rulesVersion !== undefined) this.sessions.setRulesVersion(created.id, setup.rulesVersion);
      if (setup.opening !== undefined) this.sessions.setOpeningSummary(created.id, JSON.stringify(setup.opening));
      if (workers.length > 0) this.sessions.setWorkMode(created.id, "lead", workers);
      return created;
    })();
    let started;
    try {
      started = await this.supervisor.createPrimaryThread({
        runtimeId,
        session,
        workspace: this.workspaces.forSession(project, session.id),
        ...withLeadBrief(setup, options.locale, workers),
      });
    } catch (error) {
      // Agent 没装或没登录：会话根本没开始，不留一条出错的会话（用户修好后重开即可）。
      this.transitionState(session, isAgentNotReady(error) ? "deleted" : "error", {
        error: asJsonError(error),
      });
      throw error;
    }
    try {
      this.database.transaction(() => {
        for (const [ordinal, runtimeThread] of started.threads.entries()) {
          this.threads.attach({
            sessionId: session.id,
            threadRef: runtimeThread.threadRef,
            role: runtimeThread.role,
            ordinal,
            primary:
              runtimeThread.threadRef.runtimeId ===
                started.primaryThread.threadRef.runtimeId &&
              runtimeThread.threadRef.threadId ===
                started.primaryThread.threadRef.threadId,
            metadata: runtimeThread.metadata,
          });
        }
        if (!this.sessions.updateState(session.id, session.version, "active")) {
          throw new Error("Session activation CAS failed");
        }
      })();
    } catch (error) {
      this.transitionState(session, "error", {
        error: asJsonError(error),
      });
      throw new IndeterminateOperationError(
        (t) => t.session.threadMappingWriteFailed,
        { cause: error },
      );
    }
    this.supervisor.markReady(started);
    this.notifyStateChanged("starting", session.id);
    return this.get(session.id);
  }

  /** 为远程 V2 需求创建本机会话：线程带需求卡与工具，成功后登记开工版本与水位线。 */
  async createFromRequirement(
    projectId: string,
    input: {
      /** 会话的语言（创建请求的语言）：需求卡与工具说明已按它生成，存下来供工具回包与重建线程用。 */
      locale: Locale;
      title: string;
      remoteProjectId: string;
      remoteRequirementId: string;
      requirementVersion: number;
      auditAnchor?: RequirementAuditAnchor;
      /** 远程需求编号（项目内递增）；与 title 一起快照进本机，供会话列表展示。 */
      requirementNumber?: number | null;
      /** 需求卡与工具。 */
      setup: SessionThreadSetup;
      /** 开会话时的选择（Agent、审批档、模型、推理强度）。 */
      start?: SessionStartOptions;
      /** 与另一个会话的关系（接着做等，多 Agent 协作 S7）。 */
      graph?: SessionGraphInput;
      /** 会话实际干活的目录（并行试做的 worktree，S10）。 */
      workspacePath?: string;
    },
  ): Promise<SessionDto> {
    const project = this.projects.getById(projectId);
    if (!project || project.state !== "active") {
      throw new ApiError(404, "NOT_FOUND", (t) => t.session.activeLocalProjectNotFound);
    }
    const requirementSessionRefs = this.requirementSessionRefs;
    if (!requirementSessionRefs) {
      throw new ApiError(503, "DEPENDENCY_UNAVAILABLE", (t) => t.session.requirementRefStoreUnavailable);
    }
    if (input.start?.agentId !== undefined && typeof input.start.agentId !== "string") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.agentIdNotString);
    }
    const agentId = input.start?.agentId ?? DEFAULT_AGENT_ID;
    const runtimeId = this.supervisor.runtimeIdForAgent(agentId);
    const start = this.startOptions(agentId, input.start ?? {});
    const workers = isSubordinate(input.graph) ? [] : leadWorkers(input.start ?? {}, agentId);
    const session = this.sessions.create({
      projectId,
      title: normalizeTitle(input.title),
      locale: input.locale,
      agentId,
      purpose: "general",
      ...start,
      ...(input.graph === undefined ? {} : { graph: input.graph }),
      ...(input.workspacePath === undefined ? {} : { workspacePath: input.workspacePath }),
    });
    if (input.setup.rulesVersion !== undefined) this.sessions.setRulesVersion(session.id, input.setup.rulesVersion);
    if (input.setup.opening !== undefined) this.sessions.setOpeningSummary(session.id, JSON.stringify(input.setup.opening));
    if (workers.length > 0) this.sessions.setWorkMode(session.id, "lead", workers);
    const reference = {
      sessionId: session.id,
      remoteProjectId: input.remoteProjectId,
      remoteRequirementId: input.remoteRequirementId,
      requirementVersion: input.requirementVersion,
      auditAnchor: input.auditAnchor ?? { state: "unknown" as const, createdAt: null, id: null },
      contextMode: "tools" as const,
    };
    let started;
    try {
      started = await this.supervisor.createPrimaryThread({
        runtimeId,
        session,
        workspace: this.workspaces.forSession(project, session.id),
        ...withLeadBrief(input.setup, input.locale, workers),
      });
    } catch (error) {
      // Agent 没装或没登录：会话根本没开始，不留一条出错的会话（用户修好后重开即可）。
      this.transitionState(session, isAgentNotReady(error) ? "deleted" : "error", {
        error: asJsonError(error),
      });
      throw error;
    }
    try {
      this.database.transaction(() => {
        for (const [ordinal, runtimeThread] of started.threads.entries()) {
          this.threads.attach({
            sessionId: session.id,
            threadRef: runtimeThread.threadRef,
            role: runtimeThread.role,
            ordinal,
            primary:
              runtimeThread.threadRef.runtimeId === started.primaryThread.threadRef.runtimeId &&
              runtimeThread.threadRef.threadId === started.primaryThread.threadRef.threadId,
            metadata: runtimeThread.metadata,
          });
        }
        if (!this.sessions.updateState(session.id, session.version, "active")) {
          throw new Error("Requirement session activation CAS failed");
        }
        requirementSessionRefs.create({
          ...reference,
          // 需求编号与标题快照，跨项目会话列表直接读本机，不逐条请求远程。
          requirementNumber: input.requirementNumber ?? null,
          requirementTitle: input.title,
        });
      })();
    } catch (error) {
      this.transitionState(session, "error", {
        error: asJsonError(error),
      });
      throw new IndeterminateOperationError(
        (t) => t.session.requirementRefWriteFailed,
        { cause: error },
      );
    }
    this.supervisor.markReady(started);
    // ref 与 active 状态在同一事务内提交；只能在事务成功后通知，避免注册表
    // 看到没有需求引用的半成品会话。
    this.notifyStateChanged("starting", session.id);
    return this.get(session.id);
  }

  list(projectId: string, query: ListSessionsQuery) {
    if (!this.projects.getById(projectId)) {
      throw new ApiError(404, "NOT_FOUND", (t) => t.session.projectNotFound);
    }
    const view = query.state ?? "active";
    const sessions = this.sessions
      .listByProject(projectId)
      // 房间任务会话是隐藏的：按项目的会话列表不显示（会话页「房间任务」筛选另走 /api/v1/sessions?kind=room_task）。
      .filter((session) => session.kind !== "room_task" && matchesView(session.state, view))
      .map((session) => sessionDto(session, this.threads.listBySession(session.id)));
    return paginate(sessions, query.cursor, query.limit);
  }

  /**
   * 归属这个远程项目的会话（项目会话 + 需求会话），不限本机目录；房间任务会话不列。
   * 与 list() 同样按视图过滤、分页。
   */
  listForRemoteProject(remoteProjectId: string, query: ListSessionsQuery) {
    const view = query.state ?? "active";
    const sessions = this.sessions
      .listByRemoteProject(remoteProjectId)
      .filter((session) => matchesView(session.state, view))
      .map((session) => sessionDto(session, this.threads.listBySession(session.id)));
    return paginate(sessions, query.cursor, query.limit);
  }

  get(id: string): SessionDto {
    const session = this.requireSession(id);
    const capabilities = this.capabilities?.(session);
    const opening = parseOpening(this.sessions.openingSummary(id));
    return {
      ...sessionDto(session, this.threads.listBySession(id)),
      links: this.links(session),
      ...(capabilities === undefined ? {} : { capabilities }),
      ...(opening === null ? {} : { opening }),
    };
  }

  /** 会话里挂了哪些能力（能力层一期，需求 4.4）：只有单个会话的详情带；没接时不带。 */
  private capabilities: ((session: SessionRecord) => SessionCapabilitiesDto) | null = null;
  /** 子会话这会儿还在干活（委派没结束或有回合在跑）：归档上级时不带它（成员栏二期 R7.2）。 */
  private childBusy: ((sessionId: string) => boolean) | null = null;

  setChildBusy(check: (sessionId: string) => boolean): void {
    this.childBusy = check;
  }

  setCapabilities(provider: (session: SessionRecord) => SessionCapabilitiesDto): void {
    this.capabilities = provider;
  }

  /** 会话记录（不转 DTO）；不存在报 404。 */
  record(id: string): SessionRecord {
    return this.requireSession(id);
  }

  /** 接续自哪个会话、被哪些会话接着做（需求 4.2）。 */
  private links(session: SessionRecord): SessionLinksDto {
    const parent =
      session.relation === "continue" && session.parentSessionId
        ? this.sessions.getById(session.parentSessionId)
        : null;
    const children = this.sessions.listChildren(session.id);
    return {
      continuedFrom: parent === null ? null : sessionLink(parent),
      continuedBy: children.filter((child) => child.relation === "continue").map(sessionLink),
      descendantCount: this.sessions.listDescendantIds(session.id).length,
      delegateCount: children.filter((child) => child.relation === "delegate").length,
    };
  }

  /**
   * 路由层固定传 null：后写生效，不做版本比对（ADR-0004）。保留参数只为内部调用方显式比对的可能。
   */
  /**
   * 中途改分工（主理与执行 4.12，R26）：从下一轮生效——下一条消息后面附上主理说明，或一句「已改为单独做」。
   * 进行中的委派不受影响。后写生效（ADR-0004）。
   */
  setWorkMode(id: string, input: { workMode?: unknown; workerAgentIds?: unknown }): SessionDto {
    const session = this.requireSession(id);
    const workers = session.kind !== "normal" || isSubordinate({ relation: session.relation ?? null }) ? [] : leadWorkers(input, session.agentId);
    const was = session.workMode === "lead";
    const now = workers.length > 0;
    // 开着改执行 Agent 的名单也重新附一次说明（名单在说明里）；本来就关着又关一次不用附。
    this.sessions.setWorkMode(id, now ? "lead" : "solo", workers, now ? "pending_on" : was ? "pending_off" : null);
    return sessionDto(this.requireSession(id), this.threads.listBySession(id));
  }

  async update(
    id: string,
    expectedVersion: number | null,
    input: UpdateSessionRequest,
  ): Promise<SessionDto> {
    const session = this.requireSession(id);
    if (input.title !== undefined && typeof input.title !== "string") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.titleNotString);
    }
    const model =
      input.model === undefined ? undefined : normalizeSessionModel(input.model);
    const reasoningEffort =
      input.reasoningEffort === undefined
        ? undefined
        : normalizeSessionReasoningEffort(input.reasoningEffort);
    if (
      input.state !== undefined &&
      input.state !== "active" &&
      input.state !== "archived"
    ) {
      throw new ApiError(
        400,
        "VALIDATION_ERROR",
        (t) => t.session.stateInvalid,
      );
    }
    if (input.approvalMode !== undefined) {
      this.validateApprovalMode(session.agentId, input.approvalMode);
    }
    if (input.purpose !== undefined) {
      validatePurpose(input.purpose);
    }
    if (
      input.approvalMode !== undefined &&
      effectiveApprovalMode(
        { approvalMode: input.approvalMode },
        this.approvalModeEnvironment,
      ) !== input.approvalMode
    ) {
      throw new ApiError(
        409,
        "VERSION_CONFLICT",
        (t) => t.session.approvalModeLocked,
      );
    }
    if (
      input.title === undefined &&
      input.state === undefined &&
      input.approvalMode === undefined &&
      input.purpose === undefined &&
      model === undefined &&
      reasoningEffort === undefined
    ) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.patchEmpty);
    }
    if (session.state === "deleted") {
      throw new ApiError(409, "VERSION_CONFLICT", (t) => t.session.deletedNotUpdatable);
    }
    if (input.state === "active" && session.state !== "active") {
      const project = requireRecord(this.projects.getById(session.projectId), (t) => t.session.projectNotFound);
      const binding = this.requirePrimary(id);
      await this.supervisor.ensureReady({
        session,
        workspace: this.workspaces.forSession(project, id),
        binding,
      });
    }
    if (
      !this.sessions.update(id, expectedVersion, {
        ...(input.title === undefined
          ? {}
          : { title: normalizeTitle(input.title) }),
        ...(input.state === undefined ? {} : { state: input.state }),
        ...(input.approvalMode === undefined
          ? {}
          : { approvalMode: input.approvalMode }),
        ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
        ...(model === undefined ? {} : { model }),
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      })
    ) {
      if (expectedVersion === null) {
        // 后写生效路径不比对版本：写不进只可能是会话在这期间被删除（沿用「已删除不能更新」的既有语义）或已不存在。
        if (this.sessions.getById(id)?.state === "deleted") {
          throw new ApiError(409, "VERSION_CONFLICT", (t) => t.session.deletedNotUpdatable);
        }
        throw new ApiError(404, "NOT_FOUND", (t) => t.session.notFound);
      }
      throw new ApiError(409, "VERSION_CONFLICT", (t) => t.session.versionConflict, {
        actualVersion: session.version,
      });
    }
    if (input.approvalMode !== undefined) {
      const updated = this.sessions.getById(id);
      const primary =
        this.threads
          .listBySession(id)
          .find((binding) => binding.primary && binding.state === "attached") ?? null;
      if (updated !== null) {
        void this.supervisor.syncApprovalMode?.(updated, primary);
      }
    }
    if (input.state !== undefined) {
      this.notifyStateChanged(session.state, id);
      if (input.state !== session.state) await this.cascadeState(id, session.state, input.state, session.archivedAt);
    }
    return this.get(id);
  }

  /**
   * 归档 / 取消归档时带上它派出去的委派与评审子会话（成员栏二期 R7.2）：子会话收在上级那一行里，
   * 上级归档了它们就该跟着离开列表，恢复时一起回来。只动和上级原来同一状态的子会话；取消归档时只带回
   * 和上级一起归档的（归档时间不早于上级的），人之前单独归档的留着。
   * 某个子会话恢复不了（比如独立目录已清理）就留在原状态，不影响上级，人可以单独处理。
   */
  private async cascadeState(parentId: string, from: SessionRecord["state"], to: "active" | "archived", parentArchivedAt: number | null): Promise<void> {
    for (const child of this.sessions.listChildren(parentId)) {
      if ((child.relation !== "delegate" && child.relation !== "review") || child.state !== from) continue;
      if (to === "active" && (parentArchivedAt === null || child.archivedAt === null || child.archivedAt < parentArchivedAt)) continue;
      // 还在干活的不跟着归档：归档会撤掉它排着的回合，委派就断了。它会照旧单独显示，干完后人再归档。
      if (to === "archived" && this.childBusy?.(child.id) === true) continue;
      try {
        await this.update(child.id, null, { state: to });
      } catch {
        // 见上：留在原状态。
      }
    }
  }

  /** 要删的会话：它自己，连带时再加上往下的全部会话（多 Agent 协作 S8，需求 R11：会话是软删除，询问只为方便）。 */
  removalTargets(id: string, withChildren: boolean): string[] {
    this.requireSession(id);
    return withChildren ? [id, ...this.sessions.listDescendantIds(id)] : [id];
  }

  remove(id: string): void {
    const session = this.requireSession(id);
    if (session.state === "deleted") {
      return;
    }
    if (!this.sessions.updateState(id, session.version, "deleted")) {
      throw new ApiError(409, "VERSION_CONFLICT", (t) => t.session.versionConflict);
    }
    this.notifyStateChanged(session.state, id);
  }

  requireSession(id: string) {
    const session = this.sessions.getById(id);
    if (!session) {
      throw new ApiError(404, "NOT_FOUND", (t) => t.session.notFound);
    }
    return session;
  }

  requirePrimary(sessionId: string) {
    const primaries = this.threads
      .listBySession(sessionId)
      .filter((binding) => binding.primary && binding.state === "attached");
    if (primaries.length === 0) {
      throw new ApiError(
        409,
        "SESSION_HAS_NO_PRIMARY_THREAD",
        (t) => t.session.noPrimaryThread,
      );
    }
    if (primaries.length !== 1) {
      throw new ApiError(
        409,
        "SESSION_PRIMARY_THREAD_AMBIGUOUS",
        (t) => t.session.primaryThreadAmbiguous,
      );
    }
    return primaries[0] as (typeof primaries)[number];
  }

  /** 开会话前先校验选择（Agent 能用、审批档、模型、推理强度），免得做完远程准备才报错。没有副作用。 */
  checkStartOptions(start: SessionStartOptions): void {
    if (start.agentId !== undefined && typeof start.agentId !== "string") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.agentIdNotString);
    }
    const agentId = start.agentId ?? DEFAULT_AGENT_ID;
    this.supervisor.runtimeIdForAgent(agentId);
    this.startOptions(agentId, start);
  }

  /**
   * 开会话时的审批档、模型、推理强度（需求 4.2）。不传的审批档用设置里的默认档；
   * 只读要这家 Agent 做得到；受部署上限约束（超了报 409，同改档）。
   */
  private startOptions(agentId: string, input: SessionStartOptions): Pick<CreateSessionInput, "approvalMode" | "model" | "reasoningEffort"> {
    const requested = input.approvalMode;
    if (requested !== undefined) {
      this.validateApprovalMode(agentId, requested);
      if (effectiveApprovalMode({ approvalMode: requested }, this.approvalModeEnvironment) !== requested) {
        throw new ApiError(409, "VERSION_CONFLICT", (t) => t.session.approvalModeLocked);
      }
    }
    const model = input.model === undefined ? null : normalizeSessionModel(input.model);
    const reasoningEffort = input.reasoningEffort === undefined ? null : normalizeSessionReasoningEffort(input.reasoningEffort);
    return {
      approvalMode: requested ?? effectiveApprovalMode({ approvalMode: this.defaultApprovalMode() }, this.approvalModeEnvironment),
      ...(model === null ? {} : { model }),
      ...(reasoningEffort === null ? {} : { reasoningEffort }),
    };
  }

  /** 审批档的取值；只读要这家 Agent 做得到（配置表 readOnlyCapable，需求 4.3 / R8）。 */
  private validateApprovalMode(agentId: string, mode: unknown): asserts mode is RuntimeApprovalMode {
    if (mode !== "readonly" && mode !== "ask" && mode !== "auto" && mode !== "full") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.approvalModeInvalid);
    }
    if (mode === "readonly") {
      const agent = findAgentDescriptor(agentId);
      if (agent !== undefined && !agent.readOnlyCapable) {
        throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.agentReadOnlyUnsupported(agent.displayName), { agentId });
      }
    }
  }

  private transitionState(
    session: SessionRecord,
    state: SessionState,
    options: { error?: ReturnType<typeof asJsonError> } = {},
  ): void {
    if (this.sessions.updateState(session.id, session.version, state, options)) {
      this.notifyStateChanged(session.state, session.id);
    }
  }

  private notifyStateChanged(previousState: SessionState, sessionId: string): void {
    if (this.stateObserver === null) return;
    const session = this.sessions.getById(sessionId);
    if (!session || session.state === previousState) return;
    try {
      this.stateObserver.onStateChanged({ previousState, session });
    } catch (error) {
      console.warn(JSON.stringify({
        event: "session.state_observer_failed",
        sessionId,
        previousState,
        state: session.state,
        message: error instanceof Error ? error.message : String(error),
      }));
    }
  }
}

function validatePurpose(value: unknown): SessionPurpose {
  if (
    value !== "general" &&
    value !== "pm_requirement" &&
    value !== "backend" &&
    value !== "fe_ui" &&
    value !== "fe_connect" &&
    value !== "test"
  ) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.purposeInvalid);
  }
  return value;
}

/** 会话级模型：null = 跟随全局默认；否则为 1–128 位的模型名（字符规则见 isModelName，A4 起收 Claude 的 `sonnet[1m]` 写法）。 */
function normalizeSessionModel(value: unknown): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.modelNotString);
  }
  const model = value.trim();
  if (!isModelName(model)) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      (t) => t.session.modelInvalid,
    );
  }
  return model;
}

/** 会话级推理强度：null = 跟随全局默认；否则格式合法即可（模型支持哪几档以 model/list 为准）。 */
function normalizeSessionReasoningEffort(value: unknown): ReasoningEffort | null {
  if (value === null) {
    return null;
  }
  if (!isReasoningEffort(value)) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      (t) => t.session.reasoningEffortInvalid(REASONING_EFFORTS.slice(2, 5).join(" / ")),
    );
  }
  return value;
}

function normalizeTitle(value: string): string {
  const title = value.trim();
  if (title.length === 0 || title.length > 300) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.session.titleLength);
  }
  return title;
}

function matchesView(
  state: string,
  view: "active" | "archived" | "deleted" | "all",
): boolean {
  if (view === "all") {
    return true;
  }
  if (view === "active") {
    return state === "starting" || state === "active" || state === "error";
  }
  return state === view;
}

function requireRecord<T>(record: T | null, message: ErrorText): T {
  if (!record) {
    throw new ApiError(404, "NOT_FOUND", message);
  }
  return record;
}

function isAgentNotReady(error: unknown): boolean {
  return error instanceof ApiError && error.code === "AGENT_NOT_READY";
}

/** 存下的开场清单（JSON）：读不出来、样子不对的按没有记录算（那是「不知道」，不能显示成没带）。 */
export function parseOpening(raw: string | null): SessionOpeningDto | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown> | null;
    if (value === null || typeof value !== "object" || typeof value["recordedAt"] !== "number") return null;
    if (!("knowledge" in value) || !("memory" in value)) return null;
    const strings = (list: unknown): list is string[] => Array.isArray(list) && list.every((item) => typeof item === "string");
    const knowledge = value["knowledge"] as Record<string, unknown> | null;
    if (
      knowledge !== null &&
      (typeof knowledge !== "object" ||
        typeof knowledge["docsPath"] !== "string" ||
        !(knowledge["entry"] === null || typeof knowledge["entry"] === "string") ||
        !strings(knowledge["evergreen"]) ||
        !strings(knowledge["requirement"]) ||
        typeof knowledge["evergreenMore"] !== "number" ||
        typeof knowledge["requirementMore"] !== "number" ||
        typeof knowledge["total"] !== "number")
    ) {
      return null;
    }
    const memory = value["memory"] as Record<string, unknown> | null;
    if (memory !== null && (typeof memory !== "object" || !strings(memory["names"]) || typeof memory["total"] !== "number")) return null;
    const playbook = value["playbook"];
    return {
      knowledge: knowledge as SessionOpeningDto["knowledge"],
      memory: memory as SessionOpeningDto["memory"],
      // 档位：这个功能之前的记录里没有这一项；取值不认识的也当没有。
      ...(playbook === null || playbook === "light" || playbook === "docs" ? { playbook } : {}),
      ...(value["playbookCarried"] === true ? { playbookCarried: true } : {}),
      recordedAt: value["recordedAt"],
    };
  } catch {
    return null;
  }
}

/** 委派、评审、试做出来的会话：不能当主理（R14）。 */
function isSubordinate(graph: { relation?: string | null } | undefined): boolean {
  return graph?.relation === "delegate" || graph?.relation === "review" || graph?.relation === "trial";
}
