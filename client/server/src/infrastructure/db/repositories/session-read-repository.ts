import type { SessionFinishOutcome, SessionReadStateDto } from "@suduo/client-contracts";
import type { DatabasePort } from "../database-port.js";

interface ReadRow {
  session_id: string;
  finished_at: number | null;
  finish_outcome: SessionFinishOutcome | null;
  finish_seq: number | null;
  seen_at: number | null;
  unread_forced: number;
}

/** 顺着委派 / 评审往上找最多几层（防环）。 */
const MAX_DEPTH = 32;

/**
 * 会话的未读水位（迁移 040，进行中看板与会话完成提醒）。和「需要我」（AttentionService）分开：这里只记一轮结束后看过没有。
 * 个人状态，只存本机；以最后一次写为准、不比对版本（ADR-0004：最坏是一个未读点多亮或少亮，人点一下能改回）。
 */
export class SessionReadRepository {
  constructor(private readonly database: DatabasePort) {}

  getMany(sessionIds: readonly string[]): Map<string, SessionReadStateDto> {
    const result = new Map<string, SessionReadStateDto>();
    if (sessionIds.length === 0) return result;
    const rows = this.database
      .prepare(
        "SELECT session_id, finished_at, finish_outcome, finish_seq, seen_at, unread_forced FROM session_reads WHERE session_id IN (SELECT value FROM json_each(@ids))",
      )
      .all<ReadRow>({ ids: JSON.stringify(sessionIds) });
    for (const row of rows) result.set(row.session_id, toDto(row));
    return result;
  }

  get(sessionId: string): SessionReadStateDto | null {
    return this.getMany([sessionId]).get(sessionId) ?? null;
  }

  /** 现在未读的会话。 */
  unreadIds(): string[] {
    return this.database
      .prepare(
        "SELECT session_id FROM session_reads WHERE unread_forced = 1 OR (finished_at IS NOT NULL AND (seen_at IS NULL OR finished_at > seen_at))",
      )
      .all<{ session_id: string }>()
      .map((row) => row.session_id);
  }

  /** 一轮结束（整棵树都停下）。 */
  recordFinished(sessionId: string, outcome: SessionFinishOutcome, seq: number, at: number): void {
    this.database
      .prepare(
        [
          "INSERT INTO session_reads (session_id, finished_at, finish_outcome, finish_seq, updated_at)",
          "VALUES (@sessionId, @at, @outcome, @seq, @at)",
          "ON CONFLICT (session_id) DO UPDATE SET finished_at = excluded.finished_at, finish_outcome = excluded.finish_outcome,",
          "finish_seq = excluded.finish_seq, updated_at = excluded.updated_at",
        ].join(" "),
      )
      .run({ sessionId, outcome, seq, at });
  }

  /** 窗口在前台、这个会话开着：看过了，手动未读也一并清掉。 */
  markSeen(sessionId: string, now = Date.now()): void {
    this.database
      .prepare(
        [
          "INSERT INTO session_reads (session_id, seen_at, unread_forced, updated_at) VALUES (@sessionId, @now, 0, @now)",
          "ON CONFLICT (session_id) DO UPDATE SET seen_at = excluded.seen_at, unread_forced = 0, updated_at = excluded.updated_at",
        ].join(" "),
      )
      .run({ sessionId, now });
  }

  /** 手动标为未读 / 已读；标已读等同看过。 */
  setUnread(sessionId: string, unread: boolean, now = Date.now()): void {
    if (!unread) {
      this.markSeen(sessionId, now);
      return;
    }
    this.database
      .prepare(
        [
          "INSERT INTO session_reads (session_id, unread_forced, updated_at) VALUES (@sessionId, 1, @now)",
          "ON CONFLICT (session_id) DO UPDATE SET unread_forced = 1, updated_at = excluded.updated_at",
        ].join(" "),
      )
      .run({ sessionId, now });
  }

  /** 全部标为已读：返回这次改了的会话。 */
  markAllSeen(now = Date.now()): string[] {
    return this.database.transaction(() => {
      const ids = this.unreadIds();
      for (const id of ids) this.markSeen(id, now);
      return ids;
    })();
  }

  removeForSession(sessionId: string): void {
    this.database.prepare("DELETE FROM session_reads WHERE session_id = @sessionId").run({ sessionId });
  }

  /**
   * 看板会话：顺着 parent_session_id 往上，当前会话是委派 / 评审子会话就继续，停在第一个不是的会话上
   * （与前端会话列表收拢子会话同一口径）。上级找不到（删了）时停在当前会话。
   */
  deskRootOf(sessionId: string): string {
    const rows = this.database
      .prepare(
        [
          "WITH RECURSIVE up(id, parent, relation, depth) AS (",
          "  SELECT id, parent_session_id, relation, 0 FROM sessions WHERE id = @sessionId",
          "  UNION ALL",
          "  SELECT s.id, s.parent_session_id, s.relation, up.depth + 1 FROM sessions s JOIN up ON s.id = up.parent",
          "  WHERE up.relation IN ('delegate', 'review') AND s.state != 'deleted' AND up.depth < @maxDepth",
          ") SELECT id FROM up ORDER BY depth DESC LIMIT 1",
        ].join(" "),
      )
      .all<{ id: string }>({ sessionId, maxDepth: MAX_DEPTH });
    return rows[0]?.id ?? sessionId;
  }

  /** 看板会话和收进它的全部委派 / 评审子会话（含自己）。 */
  foldedTree(rootId: string): string[] {
    return this.database
      .prepare(
        [
          "WITH RECURSIVE tree(id, depth) AS (",
          "  SELECT @rootId, 0",
          "  UNION",
          "  SELECT s.id, tree.depth + 1 FROM sessions s JOIN tree ON s.parent_session_id = tree.id",
          "  WHERE s.relation IN ('delegate', 'review') AND s.state != 'deleted' AND tree.depth < @maxDepth",
          ") SELECT DISTINCT id FROM tree",
        ].join(" "),
      )
      .all<{ id: string }>({ rootId, maxDepth: MAX_DEPTH })
      .map((row) => row.id);
  }
}

function toDto(row: ReadRow): SessionReadStateDto {
  const unread =
    row.unread_forced === 1 || (row.finished_at !== null && (row.seen_at === null || row.finished_at > row.seen_at));
  return { unread, finishedAt: row.finished_at, outcome: row.finish_outcome };
}
