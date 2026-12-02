import type {
  CloseSessionShareRequest,
  ListSessionSharesResponse,
  OpenSessionShareRequest,
  SessionShareDto,
  UpdateSessionShareRequest,
} from "@suduo/cloud-contracts";
import { insertAuditLog } from "../../infrastructure/audit-log.js";
import type { Database, QueryExecutor } from "../../infrastructure/database.js";
import type { AgentRepository } from "../../infrastructure/rooms/agent-repository.js";
import type { RoomRepository } from "../../infrastructure/rooms/room-repository.js";
import type { AgentRunRepository } from "../../infrastructure/rooms/run-repository.js";
import type { SessionShareLockRow, SessionShareRepository } from "../../infrastructure/rooms/session-share-repository.js";
import { requiredRow, stripNul } from "../../infrastructure/rooms/sql.js";
import { ApplicationError, notFound } from "../errors.js";
import { RUN_REASONS } from "./constants.js";
import { roomEvent, type RoomEventDraft, type WithEvents } from "./events.js";
import { shareExpiry } from "./share-service.js";

export interface OpenSessionShareResult {
  share: SessionShareDto;
  /** true = 新建（201），false = 按 (owner_id, client_key) 合并更新（200）。 */
  created: boolean;
}

/**
 * 共享会话（讨论与会话互通 S1a，技术设计 3.3）。
 * 只有主人能开 / 改 / 关自己的共享会话（授权不符一律 404）；
 * 合并只按 (owner_id, client_key)，不加锁 / 版本校验 / 409（ADR-0004）。
 */
export class SessionShareService {
  constructor(
    private readonly database: Database,
    private readonly rooms: RoomRepository,
    private readonly agents: AgentRepository,
    private readonly sessionShares: SessionShareRepository,
    private readonly runs: AgentRunRepository,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** 列出开着且未过期的共享会话：别人只看到 listed=true，主人还能看到自己 listed=false 的。 */
  async list(viewerId: string, roomId: string): Promise<ListSessionSharesResponse> {
    await this.rooms.requireRef(roomId);
    const items = (await this.sessionShares.listOpenVisible(roomId, viewerId)).map((record) => record.share);
    return { items };
  }

  /** 开启共享会话（按 (owner_id, client_key) 合并，已有就更新并重新打开）。 */
  async open(
    actorId: string,
    roomId: string,
    raw: OpenSessionShareRequest,
  ): Promise<WithEvents<OpenSessionShareResult>> {
    const clientKey = stripNul(raw.clientKey).trim();
    const name = stripNul(raw.name).trim();
    if (clientKey === "") {
      throw new ApplicationError(400, "VALIDATION_ERROR", "Client key must not be empty", { field: "clientKey" });
    }
    if (name === "") {
      throw new ApplicationError(400, "VALIDATION_ERROR", "Session share name must not be empty", { field: "name" });
    }
    const requirementId = raw.requirementId ?? null;
    const expiresAt = shareExpiry(raw.duration, raw.expiresAt, this.now());
    const outcome = await this.database.transaction(async (client) => {
      const room = await this.rooms.requireRef(roomId, client);
      await this.requireOwnAgent(client, actorId, raw.agentId);
      if (!(await this.sessionShares.lockOwnerMembership(client, room.projectId, actorId))) throw notFound("Room");
      if (requirementId !== null && !(await this.sessionShares.requirementInProject(client, requirementId, room.projectId))) {
        throw new ApplicationError(400, "VALIDATION_ERROR", "Requirement does not belong to this project", {
          field: "requirementId",
        });
      }
      const existing = await this.sessionShares.lockByClientKey(client, actorId, clientKey);
      const upserted = await this.sessionShares.upsert(client, {
        roomId,
        agentId: raw.agentId,
        ownerId: actorId,
        clientKey,
        name,
        requirementId,
        listed: raw.listed,
        expiresAt,
      });
      const id = upserted.id;
      const created = existing === null && upserted.created;
      const changed =
        existing === null ||
        existing.closed_at !== null ||
        existing.room_id !== roomId ||
        existing.agent_id !== raw.agentId ||
        existing.name !== name ||
        existing.requirement_id !== requirementId ||
        existing.listed !== raw.listed ||
        (existing.expires_at?.getTime() ?? null) !== (expiresAt?.getTime() ?? null);
      if (changed) {
        await insertAuditLog(client, {
          actorId,
          projectId: room.projectId,
          requirementId: room.requirementId,
          externalItemId: room.externalItemId,
          resourceType: "session_share",
          resourceId: id,
          action: "session_share.opened",
          before: existing === null ? null : sessionShareAudit(existing),
          after: {
            agentId: raw.agentId,
            roomId,
            name,
            requirementId,
            listed: raw.listed,
            expiresAt: expiresAt?.toISOString() ?? null,
          },
        });
      }
      return {
        id,
        created,
        changed,
        notifyUnlisted: existing !== null && existing.closed_at === null && existing.listed && !raw.listed,
      };
    });
    const record = requiredRow((await this.sessionShares.find(outcome.id)) ?? undefined);
    return {
      value: { share: record.share, created: outcome.created },
      events: outcome.changed
        ? [roomEvent.sessionShares(record.projectId, record.share, { notifyUnlisted: outcome.notifyUnlisted })]
        : [],
    };
  }

  /** 修改名字、时长、listed（只限主人，别人 404）。 */
  async update(
    actorId: string,
    shareId: string,
    raw: UpdateSessionShareRequest,
  ): Promise<WithEvents<SessionShareDto>> {
    const nextName = raw.name === undefined ? undefined : stripNul(raw.name).trim();
    if (nextName === "") {
      throw new ApplicationError(400, "VALIDATION_ERROR", "Session share name must not be empty", { field: "name" });
    }
    const nextExpiresAt =
      raw.duration === undefined ? undefined : shareExpiry(raw.duration, raw.expiresAt, this.now());
    const outcome = await this.database.transaction(async (client) => {
      const share = await this.sessionShares.lock(client, shareId);
      if (share === null || share.owner_id !== actorId) throw notFound("Session share");
      const nameChanged = nextName !== undefined && nextName !== share.name;
      const expiryChanged =
        nextExpiresAt !== undefined && (nextExpiresAt?.getTime() ?? null) !== (share.expires_at?.getTime() ?? null);
      const listedChanged = raw.listed !== undefined && raw.listed !== share.listed;
      if (!nameChanged && !expiryChanged && !listedChanged) return { changed: false, notifyUnlisted: false };
      await this.sessionShares.update(client, shareId, {
        ...(nextName === undefined ? {} : { name: nextName }),
        ...(nextExpiresAt === undefined ? {} : { expiresAt: nextExpiresAt }),
        ...(raw.listed === undefined ? {} : { listed: raw.listed }),
      });
      return {
        changed: true,
        notifyUnlisted: share.closed_at === null && share.listed && raw.listed === false,
      };
    });
    const record = requiredRow((await this.sessionShares.find(shareId)) ?? undefined);
    return {
      value: record.share,
      events: outcome.changed
        ? [roomEvent.sessionShares(record.projectId, record.share, { notifyUnlisted: outcome.notifyUnlisted })]
        : [],
    };
  }

  /** 关闭（只限主人，别人 404；已关闭的原样返回）。排队中的任务停掉，执行中的置 stop_requested，原因 share_closed。 */
  async close(
    actorId: string,
    shareId: string,
    request: CloseSessionShareRequest = {},
  ): Promise<WithEvents<SessionShareDto>> {
    const reason = request.reason ?? "closed";
    const closed = await this.database.transaction(async (client) => {
      const share = await this.sessionShares.lock(client, shareId);
      if (share === null || share.owner_id !== actorId) throw notFound("Session share");
      if (share.closed_at !== null) return { changed: false, runIds: [] as string[] };
      const room = await this.rooms.requireRef(share.room_id, client);
      await this.sessionShares.close(client, shareId, reason);
      const runIds = await this.runs.stopForSessionShare(client, shareId, RUN_REASONS.shareClosed);
      await insertAuditLog(client, {
        actorId,
        projectId: room.projectId,
        requirementId: room.requirementId,
        externalItemId: room.externalItemId,
        resourceType: "session_share",
        resourceId: shareId,
        action: "session_share.closed",
        before: sessionShareAudit(share),
        after: { ...sessionShareAudit(share), closedReason: reason },
      });
      return { changed: true, runIds };
    });
    const record = requiredRow((await this.sessionShares.find(shareId)) ?? undefined);
    if (!closed.changed) return { value: record.share, events: [] };
    const events: RoomEventDraft[] = [roomEvent.sessionShares(record.projectId, record.share)];
    for (const run of await this.runs.findMany(closed.runIds)) events.push(roomEvent.run(run.projectId, run.summary));
    return { value: record.share, events };
  }

  /** 扫描：到期的共享会话关闭（closed_reason=expired），并停掉它们的任务。到期没有操作人，不写审计。 */
  async expireDue(): Promise<RoomEventDraft[]> {
    const expired = await this.database.transaction(async (client) => {
      const closed = await this.sessionShares.closeExpired(client);
      const runIds: string[] = [];
      for (const share of closed) {
        runIds.push(...(await this.runs.stopForSessionShare(client, share.id, RUN_REASONS.shareExpired)));
      }
      return { shareIds: closed.map((share) => share.id), runIds };
    });
    const events: RoomEventDraft[] = [];
    for (const shareId of expired.shareIds) {
      const record = await this.sessionShares.find(shareId);
      if (record !== null) events.push(roomEvent.sessionShares(record.projectId, record.share));
    }
    for (const run of await this.runs.findMany(expired.runIds)) events.push(roomEvent.run(run.projectId, run.summary));
    return events;
  }

  /**
   * 成员离开项目的级联（在移除成员的同一个事务里由 `AgentShareService.closeForDepartedMember` 调用）：
   * 把他在这个项目各讨论里开着的共享会话全部关闭（closed_reason=closed），停掉对应任务，
   * 每条写 `session_share.closed` 审计（closedReason=owner_left_project）；不发系统消息。
   */
  async closeForDepartedMember(
    client: QueryExecutor,
    input: { actorId: string; projectId: string; userId: string },
  ): Promise<{ sessionShareIds: string[]; runIds: string[] }> {
    const closed = await this.sessionShares.closeForOwnerInProject(client, input.projectId, input.userId);
    const shares = [...closed].sort((left, right) => left.room_id.localeCompare(right.room_id) || left.id.localeCompare(right.id));
    const runIds: string[] = [];
    for (const share of shares) {
      runIds.push(...(await this.runs.stopForSessionShare(client, share.id, RUN_REASONS.shareClosed)));
      const room = await this.rooms.requireRef(share.room_id, client);
      await insertAuditLog(client, {
        actorId: input.actorId,
        projectId: room.projectId,
        requirementId: room.requirementId,
        externalItemId: room.externalItemId,
        resourceType: "session_share",
        resourceId: share.id,
        action: "session_share.closed",
        before: sessionShareAudit(share),
        after: { ...sessionShareAudit(share), closedReason: "owner_left_project" },
      });
    }
    return {
      sessionShareIds: shares.map((share) => share.id),
      runIds,
    };
  }

  /** 离项级联提交后要推的共享会话关闭事件。 */
  async departureEvents(sessionShareIds: readonly string[]): Promise<RoomEventDraft[]> {
    const events: RoomEventDraft[] = [];
    for (const shareId of sessionShareIds) {
      const record = await this.sessionShares.find(shareId);
      if (record !== null) events.push(roomEvent.sessionShares(record.projectId, record.share));
    }
    return events;
  }

  private async requireOwnAgent(client: QueryExecutor, actorId: string, agentId: string): Promise<void> {
    const agent = await this.agents.find(agentId, client);
    if (agent === null || agent.ownerId !== actorId) throw notFound("Agent");
  }
}

function sessionShareAudit(share: SessionShareLockRow): Record<string, unknown> {
  return {
    agentId: share.agent_id,
    roomId: share.room_id,
    name: share.name,
    requirementId: share.requirement_id,
    listed: share.listed,
    expiresAt: share.expires_at?.toISOString() ?? null,
  };
}
