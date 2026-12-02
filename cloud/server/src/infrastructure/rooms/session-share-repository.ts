import { randomUUID } from "node:crypto";
import type { SessionShareClosedReason } from "@suduo/cloud-contracts";
import type { Database, QueryExecutor } from "../database.js";
import {
  ONLINE_SINCE,
  SESSION_SHARE_COLUMNS,
  SESSION_SHARE_FROM,
  mapSessionShare,
  requiredRow,
  sessionShareLabel,
  shareActive,
  type SessionShareRecord,
  type SessionShareRow,
} from "./sql.js";

export interface SessionShareLockRow {
  id: string;
  room_id: string;
  agent_id: string;
  owner_id: string;
  client_key: string;
  name: string;
  requirement_id: string | null;
  listed: boolean;
  expires_at: Date | null;
  closed_at: Date | null;
  closed_reason: SessionShareClosedReason | null;
}

export interface UpsertSessionShareInput {
  roomId: string;
  agentId: string;
  ownerId: string;
  clientKey: string;
  name: string;
  requirementId: string | null;
  listed: boolean;
  expiresAt: Date | null;
}

export interface UpdateSessionSharePatch {
  name?: string;
  expiresAt?: Date | null;
  listed?: boolean;
}

export interface SessionShareAvailability {
  agentId: string;
  /** 共享开着、未到期，且对这次 @ 的发起人可用（listed=true 或发起人是主人）。 */
  shared: boolean;
  /** 共享上的 Agent 本机在线（90 秒内有心跳）。 */
  online: boolean;
}

/** 共享会话仓储：按 (owner_id, client_key) 合并，不拒绝（ADR-0004）。 */
export class SessionShareRepository {
  constructor(private readonly database: Database) {}

  /** 开共享的人当下是不是项目成员，并把成员行锁到事务结束（同 AgentShareRepository）。 */
  async lockOwnerMembership(executor: QueryExecutor, projectId: string, userId: string): Promise<boolean> {
    const result = await executor.query(
      "SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2 FOR SHARE",
      [projectId, userId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /** 需求是否存在且属于同一个项目。 */
  async requirementInProject(executor: QueryExecutor, requirementId: string, projectId: string): Promise<boolean> {
    const result = await executor.query(
      "SELECT 1 FROM requirements WHERE id = $1 AND project_id = $2",
      [requirementId, projectId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /** 房间里开着且未过期的共享会话：别人只看 listed=true，主人还能看自己 listed=false 的。 */
  async listOpenVisible(roomId: string, viewerId: string): Promise<SessionShareRecord[]> {
    const result = await this.database.query<SessionShareRow>(
      `
        SELECT ${SESSION_SHARE_COLUMNS}
        ${SESSION_SHARE_FROM}
        WHERE ss.room_id = $1
          AND ${shareActive("ss")}
          AND (ss.listed = true OR ss.owner_id = $2)
        ORDER BY ss.started_at, ss.id
      `,
      [roomId, viewerId],
    );
    return result.rows.map(mapSessionShare);
  }

  async find(shareId: string, executor: QueryExecutor = this.database): Promise<SessionShareRecord | null> {
    const result = await executor.query<SessionShareRow>(
      `SELECT ${SESSION_SHARE_COLUMNS} ${SESSION_SHARE_FROM} WHERE ss.id = $1`,
      [shareId],
    );
    return result.rows[0] === undefined ? null : mapSessionShare(result.rows[0]);
  }

  async lock(executor: QueryExecutor, shareId: string): Promise<SessionShareLockRow | null> {
    const result = await executor.query<SessionShareLockRow>(
      `
        SELECT id, room_id, agent_id, owner_id, client_key, name, requirement_id, listed,
               expires_at, closed_at, closed_reason
        FROM session_shares
        WHERE id = $1
        FOR UPDATE
      `,
      [shareId],
    );
    return result.rows[0] ?? null;
  }

  async lockByClientKey(executor: QueryExecutor, ownerId: string, clientKey: string): Promise<SessionShareLockRow | null> {
    const result = await executor.query<SessionShareLockRow>(
      `
        SELECT id, room_id, agent_id, owner_id, client_key, name, requirement_id, listed,
               expires_at, closed_at, closed_reason
        FROM session_shares
        WHERE owner_id = $1 AND client_key = $2
        FOR UPDATE
      `,
      [ownerId, clientKey],
    );
    return result.rows[0] ?? null;
  }

  /** 按 (owner_id, client_key) 合并：已有就更新名字、时长、listed、需求并重新打开；新建返回 created=true。 */
  async upsert(executor: QueryExecutor, input: UpsertSessionShareInput): Promise<{ id: string; created: boolean }> {
    const result = await executor.query<{ id: string; created: boolean }>(
      `
        INSERT INTO session_shares (
          id, room_id, agent_id, owner_id, client_key, name, requirement_id, listed, expires_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (owner_id, client_key)
        DO UPDATE SET
          room_id = EXCLUDED.room_id,
          agent_id = EXCLUDED.agent_id,
          name = EXCLUDED.name,
          requirement_id = EXCLUDED.requirement_id,
          listed = EXCLUDED.listed,
          expires_at = EXCLUDED.expires_at,
          started_at = CASE WHEN session_shares.closed_at IS NOT NULL THEN clock_timestamp() ELSE session_shares.started_at END,
          closed_at = NULL,
          closed_reason = NULL
        RETURNING id, (xmax = 0) AS created
      `,
      [
        randomUUID(),
        input.roomId,
        input.agentId,
        input.ownerId,
        input.clientKey,
        input.name,
        input.requirementId,
        input.listed,
        input.expiresAt,
      ],
    );
    const row = requiredRow(result.rows[0]);
    return { id: row.id, created: row.created };
  }

  async update(executor: QueryExecutor, shareId: string, patch: UpdateSessionSharePatch): Promise<void> {
    const sets: string[] = [];
    const values: unknown[] = [shareId];
    if (patch.name !== undefined) {
      values.push(patch.name);
      sets.push(`name = $${values.length}`);
    }
    if (patch.expiresAt !== undefined) {
      values.push(patch.expiresAt);
      sets.push(`expires_at = $${values.length}`);
    }
    if (patch.listed !== undefined) {
      values.push(patch.listed);
      sets.push(`listed = $${values.length}`);
    }
    if (sets.length === 0) return;
    await executor.query(`UPDATE session_shares SET ${sets.join(", ")} WHERE id = $1`, values);
  }

  async close(executor: QueryExecutor, shareId: string, reason: "closed" | "session_gone" | "expired"): Promise<void> {
    await executor.query(
      "UPDATE session_shares SET closed_at = now(), closed_reason = $2 WHERE id = $1 AND closed_at IS NULL",
      [shareId, reason],
    );
  }

  /** 到期的共享会话一次性关闭（closed_reason=expired），返回关掉的那些。 */
  async closeExpired(executor: QueryExecutor): Promise<Array<{ id: string; room_id: string }>> {
    const result = await executor.query<{ id: string; room_id: string }>(
      `
        UPDATE session_shares
        SET closed_at = now(), closed_reason = 'expired'
        WHERE closed_at IS NULL AND expires_at IS NOT NULL AND expires_at <= now()
        RETURNING id, room_id
      `,
    );
    return result.rows;
  }

  /** 成员离开项目时，把他在这个项目各讨论里开着的共享会话一次性关闭（closed_reason=closed）。 */
  async closeForOwnerInProject(
    executor: QueryExecutor,
    projectId: string,
    ownerId: string,
  ): Promise<SessionShareLockRow[]> {
    const result = await executor.query<SessionShareLockRow>(
      `
        UPDATE session_shares ss
        SET closed_at = now(), closed_reason = 'closed'
        FROM rooms r
        WHERE r.id = ss.room_id
          AND r.project_id = $1
          AND ss.owner_id = $2
          AND ss.closed_at IS NULL
        RETURNING ss.id, ss.room_id, ss.agent_id, ss.owner_id, ss.client_key,
                  ss.name, ss.requirement_id, ss.listed, ss.expires_at,
                  ss.closed_at, ss.closed_reason
      `,
      [projectId, ownerId],
    );
    return result.rows;
  }

  /** @ 里引用的共享会话（必须属于这个房间）：ID → 英文兜底标签「<owner>'s <Kind> · <name>」。 */
  async labelsInRoom(executor: QueryExecutor, roomId: string, shareIds: readonly string[]): Promise<Map<string, string>> {
    if (shareIds.length === 0) return new Map();
    const result = await executor.query<{ id: string; owner_name: string; agent_kind: string; name: string }>(
      `
        SELECT ss.id, u.display_name AS owner_name, a.kind AS agent_kind, ss.name
        FROM session_shares ss
        JOIN users u ON u.id = ss.owner_id
        JOIN agents a ON a.id = ss.agent_id
        WHERE ss.room_id = $1 AND ss.id = ANY($2::uuid[])
      `,
      [roomId, [...new Set(shareIds)]],
    );
    return new Map(result.rows.map((row) => [row.id, sessionShareLabel(row.owner_name, row.name, row.agent_kind)]));
  }

  /**
   * @ 一个共享会话（或重试 / start 复查）时它能不能执行：
   * 共享开着、未到期，listed=true 或发起人是主人，且挂着的 Agent 本机在线（90 秒内有心跳）。
   */
  async availability(
    executor: QueryExecutor,
    shareId: string,
    roomId: string,
    actorId: string,
  ): Promise<SessionShareAvailability | null> {
    const result = await executor.query<{
      agent_id: string;
      shared: boolean;
      online: boolean;
    }>(
      `
        SELECT
          ss.agent_id,
          (${shareActive("ss")} AND (ss.listed = true OR ss.owner_id = $3)) AS shared,
          COALESCE(a.last_seen_at > ${ONLINE_SINCE}, false) AS online
        FROM session_shares ss
        JOIN agents a ON a.id = ss.agent_id
        WHERE ss.id = $1 AND ss.room_id = $2
      `,
      [shareId, roomId, actorId],
    );
    const row = result.rows[0];
    return row === undefined ? null : { agentId: row.agent_id, shared: row.shared, online: row.online };
  }
}
