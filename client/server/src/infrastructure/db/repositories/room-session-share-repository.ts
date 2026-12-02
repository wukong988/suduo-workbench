import { randomUUID } from "node:crypto";
import type { DatabasePort } from "../database-port.js";

/** 本机共享会话记录（迁移 039 `room_session_shares`）：id 就是发给云端的 clientKey。 */
export interface RoomSessionShareRecord {
  id: string;
  sessionId: string;
  roomId: string;
  /** 云端建好后回填的共享 ID；还没建好时为 null。 */
  remoteShareId: string | null;
  serverOrigin: string;
  /** false = 主人自己一次性 @ 用的，不出现在别人的面板里。 */
  listed: boolean;
  createdAt: number;
  closedAt: number | null;
}

interface RoomSessionShareRow {
  id: string;
  session_id: string;
  room_id: string;
  remote_share_id: string | null;
  server_origin: string;
  listed: number;
  created_at: number;
  closed_at: number | null;
}

export class RoomSessionShareRepository {
  constructor(private readonly database: DatabasePort) {}

  getById(id: string): RoomSessionShareRecord | null {
    const row = this.database
      .prepare("SELECT * FROM room_session_shares WHERE id = @id")
      .get<RoomSessionShareRow>({ id });
    return row ? mapRow(row) : null;
  }

  getBySessionAndRoom(
    sessionId: string,
    roomId: string,
    serverOrigin: string,
  ): RoomSessionShareRecord | null {
    const row = this.database
      .prepare(
        "SELECT * FROM room_session_shares WHERE session_id = @sessionId AND room_id = @roomId AND server_origin = @serverOrigin",
      )
      .get<RoomSessionShareRow>({ sessionId, roomId, serverOrigin });
    return row ? mapRow(row) : null;
  }

  getByRemoteShareId(
    remoteShareId: string,
    serverOrigin?: string | null,
  ): RoomSessionShareRecord | null {
    const row =
      serverOrigin !== undefined && serverOrigin !== null
        ? this.database
            .prepare(
              "SELECT * FROM room_session_shares WHERE remote_share_id = @remoteShareId AND server_origin = @serverOrigin",
            )
            .get<RoomSessionShareRow>({ remoteShareId, serverOrigin })
        : this.database
            .prepare("SELECT * FROM room_session_shares WHERE remote_share_id = @remoteShareId")
            .get<RoomSessionShareRow>({ remoteShareId });
    return row ? mapRow(row) : null;
  }

  listBySession(sessionId: string, serverOrigin: string): RoomSessionShareRecord[] {
    return this.database
      .prepare(
        [
          "SELECT * FROM room_session_shares",
          "WHERE session_id = @sessionId AND server_origin = @serverOrigin",
          "ORDER BY created_at DESC, id ASC",
        ].join(" "),
      )
      .all<RoomSessionShareRow>({ sessionId, serverOrigin })
      .map(mapRow);
  }

  listOpenBySession(sessionId: string, serverOrigin: string): RoomSessionShareRecord[] {
    return this.database
      .prepare(
        [
          "SELECT * FROM room_session_shares",
          "WHERE session_id = @sessionId AND server_origin = @serverOrigin AND closed_at IS NULL",
          "ORDER BY created_at DESC, id ASC",
        ].join(" "),
      )
      .all<RoomSessionShareRow>({ sessionId, serverOrigin })
      .map(mapRow);
  }

  listByRoom(roomId: string, serverOrigin: string): RoomSessionShareRecord[] {
    return this.database
      .prepare(
        [
          "SELECT * FROM room_session_shares",
          "WHERE room_id = @roomId AND server_origin = @serverOrigin",
          "ORDER BY created_at DESC, id ASC",
        ].join(" "),
      )
      .all<RoomSessionShareRow>({ roomId, serverOrigin })
      .map(mapRow);
  }

  /** 当前服务器下有没有未关闭且列出的共享会话（用于本机服务保活）。 */
  hasOpenListedShares(serverOrigin: string): boolean {
    const row = this.database
      .prepare(
        [
          "SELECT 1 AS found FROM room_session_shares",
          "WHERE server_origin = @serverOrigin",
          "AND closed_at IS NULL",
          "AND remote_share_id IS NOT NULL",
          "AND listed = 1",
          "LIMIT 1",
        ].join(" "),
      )
      .get<{ found: number }>({ serverOrigin });
    return row !== undefined && row !== null;
  }

  /** 当前服务器下某一种类还有没有未关闭且列出的共享会话在使用（用于校验删除与回收心跳）。 */
  hasOpenListedSharesForKind(serverOrigin: string, kind: string): boolean {
    const row = this.database
      .prepare(
        [
          "SELECT 1 AS found FROM room_session_shares r",
          "JOIN sessions s ON s.id = r.session_id",
          "WHERE r.server_origin = @serverOrigin",
          "AND r.closed_at IS NULL",
          "AND r.remote_share_id IS NOT NULL",
          "AND r.listed = 1",
          "AND COALESCE(s.agent_id, 'codex') = @kind",
          "LIMIT 1",
        ].join(" "),
      )
      .get<{ found: number }>({ serverOrigin, kind });
    return row !== undefined && row !== null;
  }

  /** 会话已归档或删除、但云端共享还没关掉（上次关闭失败）的记录：下次 sync 时补关。 */
  listPendingCloseForInactiveSessions(serverOrigin: string): RoomSessionShareRecord[] {
    return this.database
      .prepare(
        [
          "SELECT r.* FROM room_session_shares r",
          "JOIN sessions s ON s.id = r.session_id",
          "WHERE r.server_origin = @serverOrigin",
          "AND r.closed_at IS NULL",
          "AND r.remote_share_id IS NOT NULL",
          "AND s.state IN ('archived', 'deleted')",
          "ORDER BY r.created_at ASC, r.id ASC",
        ].join(" "),
      )
      .all<RoomSessionShareRow>({ serverOrigin })
      .map(mapRow);
  }

  /** 按 (session_id, room_id, server_origin) 复用已有记录的 id 作为 clientKey；没有就新建。 */
  ensureRecord(input: {
    sessionId: string;
    roomId: string;
    serverOrigin: string;
    listed: boolean;
    now?: number;
  }): RoomSessionShareRecord {
    const existing = this.getBySessionAndRoom(input.sessionId, input.roomId, input.serverOrigin);
    if (existing !== null) {
      return existing;
    }
    const id = randomUUID();
    const now = input.now ?? Date.now();
    this.database
      .prepare(
        [
          "INSERT INTO room_session_shares",
          "(id, session_id, room_id, remote_share_id, server_origin, listed, created_at, closed_at)",
          "VALUES (@id, @sessionId, @roomId, NULL, @serverOrigin, @listed, @now, NULL)",
        ].join(" "),
      )
      .run({
        id,
        sessionId: input.sessionId,
        roomId: input.roomId,
        serverOrigin: input.serverOrigin,
        listed: input.listed ? 1 : 0,
        now,
      });
    const saved = this.getById(id);
    if (!saved) {
      throw new Error("room session share was not persisted");
    }
    return saved;
  }

  /** 云端开启 / 重开成功后回填 remote_share_id 与 listed，并清掉 closed_at。 */
  markOpened(id: string, input: { remoteShareId: string; listed: boolean }): RoomSessionShareRecord {
    this.database
      .prepare(
        [
          "UPDATE room_session_shares SET",
          "remote_share_id = @remoteShareId, listed = @listed, closed_at = NULL",
          "WHERE id = @id",
        ].join(" "),
      )
      .run({ id, remoteShareId: input.remoteShareId, listed: input.listed ? 1 : 0 });
    const saved = this.getById(id);
    if (!saved) {
      throw new Error("room session share not found: " + id);
    }
    return saved;
  }

  updateListed(id: string, listed: boolean): RoomSessionShareRecord | null {
    this.database
      .prepare("UPDATE room_session_shares SET listed = @listed WHERE id = @id")
      .run({ id, listed: listed ? 1 : 0 });
    return this.getById(id);
  }

  markClosed(id: string, closedAt = Date.now()): RoomSessionShareRecord | null {
    this.database
      .prepare("UPDATE room_session_shares SET closed_at = @closedAt WHERE id = @id")
      .run({ id, closedAt });
    return this.getById(id);
  }
}

function mapRow(row: RoomSessionShareRow): RoomSessionShareRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    roomId: row.room_id,
    remoteShareId: row.remote_share_id,
    serverOrigin: row.server_origin,
    listed: row.listed === 1,
    createdAt: row.created_at,
    closedAt: row.closed_at,
  };
}
