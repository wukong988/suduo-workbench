import type { SessionPinDto, SessionPinKind } from "@suduo/client-contracts";
import type { DatabasePort } from "../database-port.js";

interface PinRow {
  kind: SessionPinKind;
  target_id: string;
  pinned_at: number;
}

/** 会话列表的置顶（迁移 030）：普通会话按会话、需求会话按整条需求置顶；以最后一次操作为准（ADR-0004）。 */
export class SessionPinRepository {
  constructor(private readonly database: DatabasePort) {}

  /** 全部置顶，后置顶的在前；同刻按类型与对象排，顺序稳定。 */
  list(): SessionPinDto[] {
    return this.database
      .prepare("SELECT kind, target_id, pinned_at FROM session_list_pins ORDER BY pinned_at DESC, kind ASC, target_id ASC")
      .all<PinRow>()
      .map(toDto);
  }

  /** 置顶；已经置顶的保持原来的时间（不在置顶区里跳动）。 */
  pin(kind: SessionPinKind, targetId: string, now = Date.now()): SessionPinDto {
    this.database
      .prepare(
        "INSERT INTO session_list_pins (kind, target_id, pinned_at) VALUES (@kind, @targetId, @now) " +
          "ON CONFLICT (kind, target_id) DO NOTHING",
      )
      .run({ kind, targetId, now });
    const row = this.database
      .prepare("SELECT kind, target_id, pinned_at FROM session_list_pins WHERE kind = @kind AND target_id = @targetId")
      .get<PinRow>({ kind, targetId });
    return row === undefined ? { kind, targetId, pinnedAt: now } : toDto(row);
  }

  /** 取消置顶；本来就没置顶时什么也不做。 */
  unpin(kind: SessionPinKind, targetId: string): void {
    this.database
      .prepare("DELETE FROM session_list_pins WHERE kind = @kind AND target_id = @targetId")
      .run({ kind, targetId });
  }

  /**
   * 会话归档或删除后（R10）：取消这个会话自己的置顶；它挂着的需求（SuDuo 需求 / Lark 行）下已经没有别的
   * 普通会话还在用（没归档、没删除）时，这条需求的置顶也一起取消——不留界面上看不见、也取消不了的置顶。
   */
  unpinAfterSessionRemoved(sessionId: string): void {
    this.unpin("session", sessionId);
    this.database
      .prepare(
        [
          "DELETE FROM session_list_pins WHERE kind = 'requirement'",
          "AND target_id IN (SELECT remote_requirement_id FROM v2_requirement_session_refs WHERE session_id = @sessionId)",
          "AND NOT EXISTS (",
          "  SELECT 1 FROM v2_requirement_session_refs r JOIN sessions s ON s.id = r.session_id",
          "  WHERE r.remote_requirement_id = session_list_pins.target_id",
          "  AND s.kind = 'normal' AND s.state NOT IN ('archived', 'deleted'))",
        ].join(" "),
      )
      .run({ sessionId });
    this.database
      .prepare(
        [
          "DELETE FROM session_list_pins WHERE kind = 'external_item'",
          "AND target_id IN (SELECT external_item_id FROM v2_external_session_refs WHERE session_id = @sessionId)",
          "AND NOT EXISTS (",
          "  SELECT 1 FROM v2_external_session_refs x JOIN sessions s ON s.id = x.session_id",
          "  WHERE x.external_item_id = session_list_pins.target_id",
          "  AND s.kind = 'normal' AND s.state NOT IN ('archived', 'deleted'))",
        ].join(" "),
      )
      .run({ sessionId });
  }
}

function toDto(row: PinRow): SessionPinDto {
  return { kind: row.kind, targetId: row.target_id, pinnedAt: row.pinned_at };
}
