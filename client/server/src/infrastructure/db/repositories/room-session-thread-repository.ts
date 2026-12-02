import type { DatabasePort } from "../database-port.js";

/** 共享会话在某个房间话题里已经看过的最后一条消息序号（迁移 039 `room_session_threads`）。 */
export interface RoomSessionThreadRecord {
  sessionId: string;
  roomId: string;
  threadRootId: string;
  lastSeenSeq: number;
}

interface RoomSessionThreadRow {
  session_id: string;
  room_id: string;
  thread_root_id: string;
  last_seen_seq: number;
}

export class RoomSessionThreadRepository {
  constructor(private readonly database: DatabasePort) {}

  get(sessionId: string, roomId: string, threadRootId: string): RoomSessionThreadRecord | null {
    const row = this.database
      .prepare(
        "SELECT * FROM room_session_threads WHERE session_id = @sessionId AND room_id = @roomId AND thread_root_id = @threadRootId",
      )
      .get<RoomSessionThreadRow>({ sessionId, roomId, threadRootId });
    return row ? mapRow(row) : null;
  }

  /** 没看过这个话题返回 0。 */
  getLastSeenSeq(sessionId: string, roomId: string, threadRootId: string): number {
    return this.get(sessionId, roomId, threadRootId)?.lastSeenSeq ?? 0;
  }

  /** 更新会话在这个话题里看过的最大序号：只前进不后退。 */
  advance(sessionId: string, roomId: string, threadRootId: string, seq: number): RoomSessionThreadRecord {
    const normalized = Math.max(0, Math.trunc(seq));
    this.database
      .prepare(
        [
          "INSERT INTO room_session_threads (session_id, room_id, thread_root_id, last_seen_seq)",
          "VALUES (@sessionId, @roomId, @threadRootId, @seq)",
          "ON CONFLICT (session_id, room_id, thread_root_id) DO UPDATE SET",
          "last_seen_seq = MAX(room_session_threads.last_seen_seq, excluded.last_seen_seq)",
        ].join(" "),
      )
      .run({ sessionId, roomId, threadRootId, seq: normalized });
    const saved = this.get(sessionId, roomId, threadRootId);
    if (!saved) {
      throw new Error("room session thread was not persisted");
    }
    return saved;
  }
}

function mapRow(row: RoomSessionThreadRow): RoomSessionThreadRecord {
  return {
    sessionId: row.session_id,
    roomId: row.room_id,
    threadRootId: row.thread_root_id,
    lastSeenSeq: row.last_seen_seq,
  };
}
