import { randomUUID } from "node:crypto";
import {
  agentShareClosedFallback,
  type AgentShareDto,
  type AgentShareDuration,
  type AgentShareRequestDto,
  type CreateAgentShareRequestRequest,
  type ListAgentShareRequestsResponse,
  type ListAgentSharesResponse,
  type OpenAgentShareRequest,
  type ResolveAgentShareRequestRequest,
  type RoomMessageSystemContent,
} from "@suduo/cloud-contracts";
import { insertAuditLog } from "../../infrastructure/audit-log.js";
import type { Database, QueryExecutor } from "../../infrastructure/database.js";
import type { AgentRepository } from "../../infrastructure/rooms/agent-repository.js";
import type { MessageRepository } from "../../infrastructure/rooms/message-repository.js";
import type { RoomRef, RoomRepository } from "../../infrastructure/rooms/room-repository.js";
import type { AgentRunRepository } from "../../infrastructure/rooms/run-repository.js";
import type { AgentShareRepository } from "../../infrastructure/rooms/share-repository.js";
import { requiredRow } from "../../infrastructure/rooms/sql.js";
import { notFound } from "../errors.js";
import { RUN_REASONS, SHARE_TODAY_MAX_AHEAD_MS, SHARE_TWO_HOURS_MS } from "./constants.js";
import { roomEvent, type RoomEventDraft, type WithEvents } from "./events.js";
import type { SessionShareService } from "./session-share-service.js";

/**
 * 共享与申请共享（模块「Agent」）。
 * 只有所有者能开 / 关自己 Agent 的共享、处理申请——这是授权，不是一致性守卫；不符一律 404。
 * 开着的共享 (Agent, 房间) 只有一条：再开 = 改时长；待处理申请 (房间, Agent, 申请人) 只有一条：重复申请返回它。
 */
export class AgentShareService {
  constructor(
    private readonly database: Database,
    private readonly rooms: RoomRepository,
    private readonly agents: AgentRepository,
    private readonly shares: AgentShareRepository,
    private readonly runs: AgentRunRepository,
    private readonly messages: MessageRepository,
    private readonly sessionShares: SessionShareService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async list(roomId: string): Promise<ListAgentSharesResponse> {
    await this.rooms.requireRef(roomId);
    return { items: (await this.shares.listOpen(roomId)).map((record) => record.share) };
  }

  async open(actorId: string, roomId: string, request: OpenAgentShareRequest): Promise<WithEvents<AgentShareDto>> {
    const expiresAt = shareExpiry(request.duration, request.expiresAt, this.now());
    const opened = await this.database.transaction(async (client) => {
      const room = await this.rooms.requireRef(roomId, client);
      await this.requireOwnAgent(client, actorId, request.agentId);
      // 访问守卫已判断过是成员；这里在事务里再确认并锁住成员行，免得与移除成员并发时留下开着的共享（R9）。
      if (!(await this.shares.lockOwnerMembership(client, room.projectId, actorId))) throw notFound("Room");
      return this.openWithin(client, actorId, room, request.agentId, expiresAt);
    });
    return this.openedOutcome(opened);
  }

  /** 关闭：已关闭的原样返回（合并）。排队中的任务停掉，执行中的请求停止。 */
  async close(actorId: string, shareId: string): Promise<WithEvents<AgentShareDto>> {
    const closed = await this.database.transaction(async (client) => {
      const share = await this.shares.lock(client, shareId);
      if (share === null) throw notFound("Share");
      const agent = await this.agents.find(share.agent_id, client);
      if (agent === null || agent.ownerId !== actorId) throw notFound("Share");
      if (share.closed_at !== null) return { changed: false, runIds: [] as string[] };
      const room = await this.rooms.requireRef(share.room_id, client);
      await this.shares.close(client, shareId, "closed");
      const runIds = await this.runs.stopForShare(client, share.agent_id, share.room_id, RUN_REASONS.shareClosed);
      await insertAuditLog(client, {
        actorId,
        projectId: room.projectId,
        requirementId: room.requirementId,
        externalItemId: room.externalItemId,
        resourceType: "agent_share",
        resourceId: shareId,
        action: "agent_share.closed",
        before: shareAudit(share.agent_id, share.room_id, share.expires_at),
        after: { ...shareAudit(share.agent_id, share.room_id, share.expires_at), closedReason: "closed" },
      });
      return { changed: true, runIds };
    });
    const record = requiredRow((await this.shares.find(shareId)) ?? undefined);
    if (!closed.changed) return { value: record.share, events: [] };
    const events: RoomEventDraft[] = [roomEvent.shares(record.projectId, record.share)];
    for (const run of await this.runs.findMany(closed.runIds)) events.push(roomEvent.run(run.projectId, run.summary));
    return { value: record.share, events };
  }

  /** 扫描：到期的共享关闭（closed_reason=expired），像手动关闭一样停掉相关任务。到期没有操作人，不写审计。 */
  async expireDue(): Promise<RoomEventDraft[]> {
    const expired = await this.database.transaction(async (client) => {
      const closed = await this.shares.closeExpired(client);
      const runIds: string[] = [];
      for (const share of closed) {
        runIds.push(...(await this.runs.stopForShare(client, share.agent_id, share.room_id, RUN_REASONS.shareExpired)));
      }
      return { shareIds: closed.map((share) => share.id), runIds };
    });
    const events: RoomEventDraft[] = [];
    for (const shareId of expired.shareIds) {
      const record = await this.shares.find(shareId);
      if (record !== null) events.push(roomEvent.shares(record.projectId, record.share));
    }
    for (const run of await this.runs.findMany(expired.runIds)) events.push(roomEvent.run(run.projectId, run.summary));
    return events;
  }

  /**
   * 成员离开项目的级联（项目成员与角色 4.6、R9，技术设计 K9），在移除成员的同一个事务里调用：
   * 他的 Agent 与共享会话在这个项目各讨论里开着的共享一律关闭（像手动关闭一样：排队中的任务停止、执行中的请求停止），
   * 共享 Agent 在所在讨论里留一条系统消息并写 `agent_share.closed` 审计，共享会话写 `session_share.closed` 审计（不发系统消息），
   * 操作人 = 移除他的人，退出时是他自己；与他有关的未处理共享申请（他发起的、或申请的是他的 Agent）一律忽略。
   * 事件在提交后由 `departureEvents` 生成。
   */
  async closeForDepartedMember(
    client: QueryExecutor,
    input: { actorId: string; projectId: string; userId: string },
  ): Promise<DepartureOutcome> {
    const closed = await client.query<{ id: string; agent_id: string; room_id: string; expires_at: Date | null }>(
      `
        UPDATE agent_shares s
        SET closed_at = now(), closed_reason = 'closed'
        FROM rooms r, agents a
        WHERE r.id = s.room_id AND a.id = s.agent_id
          AND r.project_id = $1 AND a.owner_id = $2 AND s.closed_at IS NULL
        RETURNING s.id, s.agent_id, s.room_id, s.expires_at
      `,
      [input.projectId, input.userId],
    );
    const shares = [...closed.rows].sort((left, right) => left.room_id.localeCompare(right.room_id) || left.id.localeCompare(right.id));
    const runIds: string[] = [];
    const messageIds: string[] = [];
    for (const share of shares) {
      runIds.push(...(await this.runs.stopForShare(client, share.agent_id, share.room_id, RUN_REASONS.shareClosed)));
      const room = await this.rooms.lock(client, share.room_id);
      const agent = await this.agents.find(share.agent_id, client);
      await insertAuditLog(client, {
        actorId: input.actorId,
        projectId: room.projectId,
        requirementId: room.requirementId,
        externalItemId: room.externalItemId,
        resourceType: "agent_share",
        resourceId: share.id,
        action: "agent_share.closed",
        before: shareAudit(share.agent_id, share.room_id, share.expires_at),
        after: { ...shareAudit(share.agent_id, share.room_id, share.expires_at), closedReason: "owner_left_project" },
      });
      if (agent === null) continue;
      const system: RoomMessageSystemContent = {
        kind: "agent_share_closed",
        params: {
          agentId: agent.agent.id,
          ownerName: agent.agent.owner.displayName,
          deviceName: agent.agent.deviceName,
          agentKind: agent.agent.kind,
          reason: "owner_left_project",
        },
      };
      const messageId = randomUUID();
      await this.messages.insert(client, {
        id: messageId,
        roomId: room.id,
        seq: await this.rooms.allocateSeq(client, room.id),
        clientId: null,
        // 作者记为操作的人（同改动提案写入的系统消息），类型为系统。
        authorKind: "system",
        authorId: input.actorId,
        agentId: null,
        body: agentShareClosedFallback(system.params),
        mentions: [],
        threadRootId: null,
        system,
      });
      messageIds.push(messageId);
    }
    const ignored = await client.query<{ id: string }>(
      `
        UPDATE agent_share_requests sr
        SET status = 'ignored', resolved_at = now()
        FROM rooms r, agents a
        WHERE r.id = sr.room_id AND a.id = sr.agent_id
          AND r.project_id = $1 AND sr.status = 'pending'
          AND (sr.requester_id = $2 OR a.owner_id = $2)
        RETURNING sr.id
      `,
      [input.projectId, input.userId],
    );
    const sessionDeparture = await this.sessionShares.closeForDepartedMember(client, input);
    return {
      shareIds: shares.map((share) => share.id),
      sessionShareIds: sessionDeparture.sessionShareIds,
      runIds: [...runIds, ...sessionDeparture.runIds],
      messageIds,
      requestIds: ignored.rows.map((row) => row.id),
    };
  }

  /** 级联提交后要推的房间事件：系统消息、共享关闭、共享会话关闭、任务变化、申请被忽略。 */
  async departureEvents(outcome: DepartureOutcome): Promise<RoomEventDraft[]> {
    const events: RoomEventDraft[] = [];
    for (const messageId of outcome.messageIds) {
      const message = await this.messages.getById(messageId);
      if (message === null) continue;
      const room = await this.rooms.findRef(message.roomId);
      if (room !== null) events.push(roomEvent.message(room.projectId, message));
    }
    for (const shareId of outcome.shareIds) {
      const record = await this.shares.find(shareId);
      if (record !== null) events.push(roomEvent.shares(record.projectId, record.share));
    }
    events.push(...(await this.sessionShares.departureEvents(outcome.sessionShareIds)));
    for (const run of await this.runs.findMany(outcome.runIds)) events.push(roomEvent.run(run.projectId, run.summary));
    for (const requestId of outcome.requestIds) {
      const request = await this.shares.findRequest(requestId);
      if (request !== null) events.push(roomEvent.shareRequest(request.projectId, request.request));
    }
    return events;
  }

  // ───────────────────────────── 申请共享 ─────────────────────────────

  async listRequests(roomId: string): Promise<ListAgentShareRequestsResponse> {
    await this.rooms.requireRef(roomId);
    return { items: (await this.shares.listPendingRequests(roomId)).map((record) => record.request) };
  }

  /** 申请共享：重复申请合并为同一条待处理（返回 created=false）。 */
  async createRequest(
    actorId: string,
    roomId: string,
    request: CreateAgentShareRequestRequest,
  ): Promise<WithEvents<{ request: AgentShareRequestDto; created: boolean }>> {
    const { id, created } = await this.database.transaction(async (client) => {
      await this.rooms.requireRef(roomId, client);
      if ((await this.agents.find(request.agentId, client)) === null) throw notFound("Agent");
      return this.shares.createRequest(client, { roomId, agentId: request.agentId, requesterId: actorId });
    });
    const record = requiredRow((await this.shares.findRequest(id)) ?? undefined);
    return {
      value: { request: record.request, created },
      events: created ? [roomEvent.shareRequest(record.projectId, record.request)] : [],
    };
  }

  /** 所有者处理申请：accept = 开启共享（时长缺省「今天」），ignore = 忽略。已处理过的原样返回。 */
  async resolveRequest(
    actorId: string,
    requestId: string,
    request: ResolveAgentShareRequestRequest,
  ): Promise<WithEvents<AgentShareRequestDto>> {
    const expiresAt = shareExpiry(request.duration ?? "today", request.expiresAt, this.now());
    const resolved = await this.database.transaction(async (client) => {
      const locked = await this.shares.lockRequest(client, requestId);
      const record = locked === null ? null : await this.shares.findRequest(requestId, client);
      if (record === null || record.ownerId !== actorId) throw notFound("Share request");
      if (record.request.status !== "pending") return { opened: null, ignored: false, projectId: record.projectId };
      if (request.action === "ignore") {
        await this.shares.ignoreRequest(client, requestId);
        return { opened: null, ignored: true, projectId: record.projectId };
      }
      const room = await this.rooms.requireRef(record.request.roomId, client);
      // 同开共享：所有者仍是项目成员才开（事务里锁住成员行，R9）。
      if (!(await this.shares.lockOwnerMembership(client, room.projectId, actorId))) throw notFound("Share request");
      const opened = await this.openWithin(client, actorId, room, record.agentId, expiresAt);
      return { opened, ignored: false, projectId: record.projectId };
    });
    const current = requiredRow((await this.shares.findRequest(requestId)) ?? undefined).request;
    if (resolved.opened !== null) {
      const outcome = await this.openedOutcome(resolved.opened);
      return { value: current, events: outcome.events };
    }
    return {
      value: current,
      events: resolved.ignored ? [roomEvent.shareRequest(resolved.projectId, current)] : [],
    };
  }

  /** 开共享（事务内）：已有开着的就改到期时间；有变化才写审计；这个 Agent 在该房间的待处理申请都算已开启。 */
  private async openWithin(
    client: QueryExecutor,
    actorId: string,
    room: RoomRef,
    agentId: string,
    expiresAt: Date | null,
  ): Promise<{ shareId: string; changed: boolean; acceptedRequestIds: string[] }> {
    const existing = await this.shares.lockOpen(client, agentId, room.id);
    const shareId = await this.shares.upsertOpen(client, agentId, room.id, expiresAt);
    const changed = existing === null || (existing.expires_at?.getTime() ?? null) !== (expiresAt?.getTime() ?? null);
    if (changed) {
      await insertAuditLog(client, {
        actorId,
        projectId: room.projectId,
        requirementId: room.requirementId,
        externalItemId: room.externalItemId,
        resourceType: "agent_share",
        resourceId: shareId,
        action: "agent_share.opened",
        before: existing === null ? null : shareAudit(agentId, room.id, existing.expires_at),
        after: shareAudit(agentId, room.id, expiresAt),
      });
    }
    const acceptedRequestIds = await this.shares.acceptPending(client, room.id, agentId);
    return { shareId, changed, acceptedRequestIds };
  }

  private async openedOutcome(opened: {
    shareId: string;
    changed: boolean;
    acceptedRequestIds: string[];
  }): Promise<WithEvents<AgentShareDto>> {
    const record = requiredRow((await this.shares.find(opened.shareId)) ?? undefined);
    const events: RoomEventDraft[] = opened.changed ? [roomEvent.shares(record.projectId, record.share)] : [];
    for (const requestId of opened.acceptedRequestIds) {
      const request = await this.shares.findRequest(requestId);
      if (request !== null) events.push(roomEvent.shareRequest(request.projectId, request.request));
    }
    return { value: record.share, events };
  }

  private async requireOwnAgent(client: QueryExecutor, actorId: string, agentId: string): Promise<void> {
    const agent = await this.agents.find(agentId, client);
    if (agent === null || agent.ownerId !== actorId) throw notFound("Agent");
  }
}

/** 成员离开项目时级联改动的对象（提交后据此推事件）。 */
export interface DepartureOutcome {
  shareIds: string[];
  sessionShareIds: string[];
  runIds: string[];
  messageIds: string[];
  requestIds: string[];
}

/**
 * 到期时间：两小时 = 现在 + 2h；今天 = 浏览器给的本地当天结束（只接受未来 24 小时内），
 * 否则服务端时区的当天结束；直到我关闭 = null。
 */
export function shareExpiry(duration: AgentShareDuration, requested: string | undefined, now: Date): Date | null {
  if (duration === "until_closed") return null;
  if (duration === "two_hours") return new Date(now.getTime() + SHARE_TWO_HOURS_MS);
  if (requested !== undefined) {
    const value = Date.parse(requested);
    if (Number.isFinite(value) && value > now.getTime() && value <= now.getTime() + SHARE_TODAY_MAX_AHEAD_MS) {
      return new Date(value);
    }
  }
  const endOfDay = new Date(now.getTime());
  endOfDay.setHours(23, 59, 59, 999);
  return endOfDay;
}

function shareAudit(agentId: string, roomId: string, expiresAt: Date | null): Record<string, unknown> {
  return { agentId, roomId, expiresAt: expiresAt?.toISOString() ?? null };
}
