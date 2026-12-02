import type {
  CloseLocalSessionShareRequest,
  ListLocalSessionSharesResponse,
  ListMyRoomSessionsResponse,
  LocalSessionShareDto,
  MentionSessionTargetResponse,
  MyRoomSessionDto,
  ShareSessionToRoomRequest,
  UpdateLocalSessionShareRequest,
} from "@suduo/client-contracts";
import {
  AGENT_SHARE_DURATIONS,
  type AgentDto,
  type AgentShareDuration,
  type CloseSessionShareRequest,
  type ListSessionSharesResponse,
  type OpenSessionShareRequest,
  type RoomDto,
  type SessionShareDto,
  type UpdateSessionShareRequest,
} from "@suduo/cloud-contracts";
import type { ProjectSessionRefRepository } from "../../infrastructure/db/repositories/project-session-ref-repository.js";
import type { RequirementSessionRefRepository } from "../../infrastructure/db/repositories/requirement-session-ref-repository.js";
import type {
  RoomSessionShareRecord,
  RoomSessionShareRepository,
} from "../../infrastructure/db/repositories/room-session-share-repository.js";
import type { SessionRecord, SessionRepository } from "../../infrastructure/db/repositories/session-repository.js";
import { messagesFor } from "../../i18n/messages/index.js";
import { ApiError, errorTextOf } from "../api-error.js";

const VALID_DURATIONS = new Set<string>(AGENT_SHARE_DURATIONS);
const SHARE_NAME_MAX = 120;

export interface SessionShareRemote {
  getRoom(roomId: string): Promise<RoomDto>;
  listSessionShares(roomId: string): Promise<ListSessionSharesResponse>;
  openSessionShare(roomId: string, input: OpenSessionShareRequest): Promise<SessionShareDto>;
  updateSessionShare(shareId: string, input: UpdateSessionShareRequest): Promise<SessionShareDto>;
  closeSessionShare(shareId: string, input?: CloseSessionShareRequest): Promise<SessionShareDto>;
}

export interface SessionShareServiceDependencies {
  shares: Pick<
    RoomSessionShareRepository,
    | "getById"
    | "getBySessionAndRoom"
    | "getByRemoteShareId"
    | "listBySession"
    | "listOpenBySession"
    | "listByRoom"
    | "listPendingCloseForInactiveSessions"
    | "ensureRecord"
    | "markOpened"
    | "updateListed"
    | "markClosed"
  >;
  sessions: Pick<SessionRepository, "getById" | "listByRemoteProject">;
  requirementRefs: Pick<RequirementSessionRefRepository, "getBySessionId">;
  projectRefs: Pick<ProjectSessionRefRepository, "getBySessionId">;
  remote: SessionShareRemote;
  presence: {
    ensureKind(kind: string): Promise<AgentDto>;
    releaseSessionKind?(kind: string): void;
    refreshRetention?(): void;
  };
  /** 当前连着的远程需求服务地址（与目录关联的 server_origin 同口径）。 */
  serverOrigin(): string | null;
  now?(): number;
  log?(line: Record<string, unknown>): void;
}

/**
 * 共享会话本机服务（讨论与会话互通 S1b，技术设计 4.2）：
 * - 校验前置条件（必须是主会话、未归档 / 删除、属于讨论所在项目，ADR-0004）；
 * - 先 ensureKind 确保对应 Agent 种类已在线登记（不做只读检查，ADR-0033）；
 * - 按 (session_id, room_id, server_origin) 复用本机记录 ID 作为云端 clientKey；
 * - 会话归档或删除时自动关掉全部共享（reason=session_gone），失败记日志并在下次 sync 补关。
 */
export class SessionShareService {
  private readonly now: () => number;

  constructor(private readonly deps: SessionShareServiceDependencies) {
    this.now = deps.now ?? Date.now;
  }

  /** 把一个本机主会话共享到指定讨论（或重新打开 / 更新同一讨论的已有共享）。 */
  async share(sessionId: string, input: ShareSessionToRoomRequest): Promise<LocalSessionShareDto> {
    const serverOrigin = this.requireServerOrigin();
    const roomId = requireRoomId(input.roomId);
    const duration = validateDuration(input.duration);
    const expiresAt = validateExpiresAt(input.expiresAt);
    const listed = validateListed(input.listed ?? true);

    const { session, requirementId, room } = await this.validateSessionForRoom(sessionId, roomId);
    const name = normalizeShareName(input.name ?? defaultShareName(session.title));

    // 只为在线登记，不做只读检查（ADR-0033：共享会话按会话原来的权限执行）。
    const agent = await this.deps.presence.ensureKind(session.agentId);
    const record = this.deps.shares.ensureRecord({
      sessionId,
      roomId,
      serverOrigin,
      listed,
      now: this.now(),
    });
    const remoteShare = await this.deps.remote.openSessionShare(roomId, {
      agentId: agent.id,
      clientKey: record.id,
      name,
      ...(requirementId === null ? {} : { requirementId }),
      listed,
      duration,
      ...(expiresAt === undefined ? {} : { expiresAt }),
    });
    const saved = this.deps.shares.markOpened(record.id, {
      remoteShareId: remoteShare.id,
      listed: remoteShare.listed,
    });
    this.deps.presence.refreshRetention?.();
    return this.toDto(saved, remoteShare, room.name);
  }

  /** 修改已共享会话的名字、时长或 listed；支持按本机记录 ID 或云端共享 ID 查找。 */
  async update(id: string, patch: UpdateLocalSessionShareRequest): Promise<LocalSessionShareDto> {
    const record = this.requireRecord(id);
    if (record.remoteShareId === null) {
      throw new ApiError(404, "NOT_FOUND", (t) => t.roomSession.errors.shareNotFound);
    }
    const name = patch.name === undefined ? undefined : normalizeShareName(patch.name);
    const duration = patch.duration === undefined ? undefined : validateDuration(patch.duration);
    const expiresAt = validateExpiresAt(patch.expiresAt);
    const listed = patch.listed === undefined ? undefined : validateListed(patch.listed);
    if (name === undefined && duration === undefined && listed === undefined) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomSession.errors.patchEmpty);
    }
    const remoteShare = await this.deps.remote.updateSessionShare(record.remoteShareId, {
      ...(name === undefined ? {} : { name }),
      ...(duration === undefined ? {} : { duration }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
      ...(listed === undefined ? {} : { listed }),
    });
    const saved = this.deps.shares.updateListed(record.id, remoteShare.listed) ?? record;
    if (!remoteShare.listed) {
      this.releaseKindForSession(record.sessionId);
    } else {
      this.deps.presence.refreshRetention?.();
    }
    const roomName = await this.deps.remote.getRoom(record.roomId).then((room) => room.name, () => null);
    return this.toDto(saved, remoteShare, roomName);
  }

  /** 关闭一条共享会话记录；支持按本机记录 ID 或云端共享 ID 查找。 */
  async close(id: string, request: CloseLocalSessionShareRequest = {}): Promise<LocalSessionShareDto> {
    const reason = validateCloseReason(request.reason);
    const record = this.requireRecord(id);
    let remoteShare: SessionShareDto | null = null;
    if (record.remoteShareId !== null) {
      remoteShare = await this.deps.remote.closeSessionShare(
        record.remoteShareId,
        reason === undefined ? undefined : { reason },
      );
    }
    const saved = this.deps.shares.markClosed(record.id, this.now()) ?? record;
    this.releaseKindForSession(record.sessionId);
    const roomName = await this.deps.remote.getRoom(record.roomId).then((room) => room.name, () => null);
    return this.toDto(saved, remoteShare, roomName);
  }

  /** 列出一个会话在当前服务器上的全部共享记录（本机记录 + 云端最新状态）。 */
  async listForSession(sessionId: string): Promise<ListLocalSessionSharesResponse> {
    const session = this.deps.sessions.getById(sessionId);
    if (session === null) {
      throw new ApiError(404, "NOT_FOUND", (t) => t.session.notFound);
    }
    const serverOrigin = this.deps.serverOrigin();
    if (serverOrigin === null) {
      return { items: [] };
    }
    const records = this.deps.shares.listBySession(sessionId, serverOrigin);
    if (records.length === 0) {
      return { items: [] };
    }
    const roomIds = [...new Set(records.map((record) => record.roomId))];
    const remoteByRoom = new Map<string, SessionShareDto[]>();
    const roomNames = new Map<string, string | null>();
    await Promise.all(
      roomIds.map(async (roomId) => {
        const [shares, room] = await Promise.all([
          this.deps.remote.listSessionShares(roomId).then((res) => res.items, () => [] as SessionShareDto[]),
          this.deps.remote.getRoom(roomId).then((res) => res.name, () => null),
        ]);
        remoteByRoom.set(roomId, shares);
        roomNames.set(roomId, room);
      }),
    );
    return {
      items: records.map((record) => {
        const remote =
          record.remoteShareId === null
            ? null
            : (remoteByRoom.get(record.roomId)?.find((candidate) => candidate.id === record.remoteShareId) ?? null);
        return this.toDto(record, remote, roomNames.get(record.roomId) ?? null);
      }),
    };
  }

  /**
   * 讨论里的「我的会话」列表：这台电脑上、房间所在项目里、没删除的主会话（含已归档并标出来），
   * 每个带上它在这个讨论里正在生效的共享状态。
   */
  async mySessions(roomId: string): Promise<ListMyRoomSessionsResponse> {
    const room = await this.deps.remote.getRoom(requireRoomId(roomId));
    const serverOrigin = this.deps.serverOrigin();
    const candidates = this.deps.sessions
      .listByRemoteProject(room.projectId)
      .filter((session) => session.state !== "deleted" && isMainSession(session));

    const localBySession = new Map<string, RoomSessionShareRecord>();
    if (serverOrigin !== null) {
      for (const record of this.deps.shares.listByRoom(room.id, serverOrigin)) {
        localBySession.set(record.sessionId, record);
      }
    }
    const remoteShares = await this.deps.remote.listSessionShares(room.id).then((res) => res.items, () => [] as SessionShareDto[]);
    const remoteById = new Map(remoteShares.map((share) => [share.id, share]));

    const items: MyRoomSessionDto[] = candidates.map((session) => {
      const reqRef = this.deps.requirementRefs.getBySessionId(session.id);
      const local = localBySession.get(session.id) ?? null;
      const remote = local !== null && local.remoteShareId !== null ? (remoteById.get(local.remoteShareId) ?? null) : null;
      const shareDto = local !== null && remote !== null && this.isShareActive(local, remote)
        ? this.toDto(local, remote, room.name)
        : null;
      return {
        sessionId: session.id,
        title: session.title,
        agentId: session.agentId,
        state: session.state,
        archived: session.state === "archived",
        lastActivityAt: session.lastActivityAt,
        requirement:
          reqRef === null
            ? null
            : { id: reqRef.remoteRequirementId, number: reqRef.requirementNumber, title: reqRef.requirementTitle },
        share: shareDto,
      };
    });
    return { items };
  }

  /**
   * 主人在讨论里 @ 自己的会话时拿云端共享 ID：
   * 已经 listed 共享在这个讨论里的直接复用；没共享的建一个 listed=false 的共享再返回。
   */
  async mentionTarget(roomId: string, sessionId: string): Promise<MentionSessionTargetResponse> {
    const serverOrigin = this.requireServerOrigin();
    const normalizedRoomId = requireRoomId(roomId);
    const { session } = await this.validateSessionForRoom(sessionId, normalizedRoomId);

    const existingLocal = this.deps.shares.getBySessionAndRoom(sessionId, normalizedRoomId, serverOrigin);
    if (
      existingLocal !== null &&
      existingLocal.closedAt === null &&
      existingLocal.remoteShareId !== null &&
      existingLocal.listed
    ) {
      // 本机记录还开着且为列出的共享：远程列表取失败时直接抛错，不静默降级为 listed=false 覆盖原有共享。
      const remoteShares = (await this.deps.remote.listSessionShares(normalizedRoomId)).items;
      const matched = remoteShares.find((candidate) => candidate.id === existingLocal.remoteShareId) ?? null;
      if (matched !== null && matched.listed && this.isShareActive(existingLocal, matched)) {
        await this.deps.presence.ensureKind(session.agentId);
        return { shareId: matched.id, share: matched, created: false };
      }
    }

    const opened = await this.share(sessionId, {
      roomId: normalizedRoomId,
      name: defaultShareName(session.title),
      duration: "until_closed",
      listed: false,
    });
    if (opened.remoteShareId === null || opened.remote === null) {
      throw new ApiError(503, "DEPENDENCY_UNAVAILABLE", (t) => t.remote.unavailable);
    }
    return { shareId: opened.remoteShareId, share: opened.remote, created: true };
  }

  /**
   * 会话归档或删除时调用：把它在当前服务器上的全部打开共享关掉（reason=session_gone）。
   * 失败时只记日志、保留 closed_at 为空，下一次执行器 sync() 会由 reconcileClosedSessions() 补关。
   */
  async closeForSessionGone(sessionId: string): Promise<void> {
    const serverOrigin = this.deps.serverOrigin();
    if (serverOrigin === null) return;
    const open = this.deps.shares.listOpenBySession(sessionId, serverOrigin);
    for (const record of open) {
      await this.closeOneGone(record);
    }
  }

  /** 补关之前关闭失败的已归档 / 已删除会话的共享（由 RoomAgentRunner.sync 调用）。 */
  async reconcileClosedSessions(): Promise<void> {
    const serverOrigin = this.deps.serverOrigin();
    if (serverOrigin === null) return;
    const pending = this.deps.shares.listPendingCloseForInactiveSessions(serverOrigin);
    for (const record of pending) {
      await this.closeOneGone(record);
    }
  }

  private async closeOneGone(record: RoomSessionShareRecord): Promise<void> {
    if (record.remoteShareId === null) {
      this.deps.shares.markClosed(record.id, this.now());
      this.releaseKindForSession(record.sessionId);
      return;
    }
    try {
      await this.deps.remote.closeSessionShare(record.remoteShareId, { reason: "session_gone" });
      this.deps.shares.markClosed(record.id, this.now());
      this.releaseKindForSession(record.sessionId);
    } catch (error) {
      // 云端已经没有这条共享（404）：本机也记为已关闭，不再反复补关。
      if (error instanceof ApiError && error.statusCode === 404) {
        this.deps.shares.markClosed(record.id, this.now());
        this.releaseKindForSession(record.sessionId);
        return;
      }
      this.log({
        event: "suduo.session_share.close_failed",
        sessionId: record.sessionId,
        shareId: record.id,
        remoteShareId: record.remoteShareId,
        message: errorTextOf(error)(messagesFor("en")),
      });
    }
  }

  private releaseKindForSession(sessionId: string): void {
    const session = this.deps.sessions.getById(sessionId);
    if (session !== null && this.deps.presence.releaseSessionKind !== undefined) {
      this.deps.presence.releaseSessionKind(session.agentId);
      return;
    }
    this.deps.presence.refreshRetention?.();
  }

  private async validateSessionForRoom(
    sessionId: string,
    roomId: string,
  ): Promise<{ session: SessionRecord; requirementId: string | null; room: RoomDto }> {
    const session = this.deps.sessions.getById(sessionId);
    if (session === null) {
      throw new ApiError(404, "NOT_FOUND", (t) => t.session.notFound);
    }
    if (!isMainSession(session)) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomSession.errors.notMainSession);
    }
    if (session.state === "archived" || session.state === "deleted") {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomSession.errors.sessionNotActive);
    }
    const reqRef = this.deps.requirementRefs.getBySessionId(sessionId);
    const projRef = reqRef === null ? this.deps.projectRefs.getBySessionId(sessionId) : null;
    const remoteProjectId = reqRef?.remoteProjectId ?? projRef?.remoteProjectId ?? null;
    const room = await this.deps.remote.getRoom(roomId);
    if (remoteProjectId === null || remoteProjectId !== room.projectId) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomSession.errors.projectMismatch);
    }
    return { session, requirementId: reqRef?.remoteRequirementId ?? null, room };
  }

  private requireServerOrigin(): string {
    const origin = this.deps.serverOrigin();
    if (origin === null || origin.trim() === "") {
      throw new ApiError(409, "REMOTE_SERVICE_NOT_CONFIGURED", (t) => t.roomSession.errors.serverNotConfigured);
    }
    return origin;
  }

  private requireRecord(id: string): RoomSessionShareRecord {
    const byId = this.deps.shares.getById(id);
    if (byId !== null) return byId;
    const byRemote = this.deps.shares.getByRemoteShareId(id, this.deps.serverOrigin());
    if (byRemote !== null) return byRemote;
    throw new ApiError(404, "NOT_FOUND", (t) => t.roomSession.errors.shareNotFound);
  }

  private isShareActive(record: RoomSessionShareRecord, remote: SessionShareDto | null): boolean {
    if (record.closedAt !== null || remote === null || remote.closedAt !== null) return false;
    if (remote.expiresAt === null) return true;
    const expiresAt = Date.parse(remote.expiresAt);
    return !Number.isFinite(expiresAt) || expiresAt > this.now();
  }

  private toDto(
    record: RoomSessionShareRecord,
    remote: SessionShareDto | null,
    roomName: string | null,
  ): LocalSessionShareDto {
    return {
      id: record.id,
      sessionId: record.sessionId,
      roomId: record.roomId,
      roomName,
      remoteShareId: record.remoteShareId,
      listed: record.listed,
      active: this.isShareActive(record, remote),
      createdAt: record.createdAt,
      closedAt: record.closedAt,
      remote,
    };
  }

  private log(line: Record<string, unknown>): void {
    (this.deps.log ?? ((value) => console.warn(JSON.stringify(value))))(line);
  }
}

/** 主会话判定：普通会话（非 room_task），且没有从属关系（relation 为空或是 continue）。 */
export function isMainSession(session: Pick<SessionRecord, "kind" | "relation">): boolean {
  return session.kind === "normal" && (session.relation === null || session.relation === undefined || session.relation === "continue");
}

function defaultShareName(title: string): string {
  const trimmed = title.trim();
  const clipped = Array.from(trimmed).slice(0, SHARE_NAME_MAX).join("");
  return clipped === "" ? "Session" : clipped;
}

function requireRoomId(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomSession.errors.roomIdRequired);
  }
  return value.trim();
}

function normalizeShareName(value: unknown): string {
  if (typeof value !== "string") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomSession.errors.nameInvalid);
  }
  const trimmed = value.trim();
  if (trimmed === "" || Array.from(trimmed).length > SHARE_NAME_MAX) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomSession.errors.nameInvalid);
  }
  return trimmed;
}

function validateDuration(value: unknown): AgentShareDuration {
  if (typeof value !== "string" || !VALID_DURATIONS.has(value)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomSession.errors.durationInvalid);
  }
  return value as AgentShareDuration;
}

function validateExpiresAt(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomSession.errors.expiresAtInvalid);
  }
  return value;
}

function validateListed(value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomSession.errors.listedInvalid);
  }
  return value;
}

function validateCloseReason(value: unknown): "closed" | "session_gone" | undefined {
  if (value === undefined) return undefined;
  if (value !== "closed" && value !== "session_gone") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.roomSession.errors.closeReasonInvalid);
  }
  return value;
}
