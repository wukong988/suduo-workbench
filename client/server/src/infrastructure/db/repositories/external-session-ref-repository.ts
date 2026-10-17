import type { DatabasePort } from "../database-port.js";

/**
 * 从外部看板（Lark）的一行开的会话（迁移 028，需求看板接入 Lark X4；技术设计 K9）：建会话时写入，之后不随看板配置变化。
 * 记外部条目（锚点）的 id、短代号与标题快照，以及这一行在 Lark 的位置（站点、base、table、record），换表后也按它去读。
 * 这类会话同时在 v2_project_session_refs 记所属项目；toolContext 先认这里。
 */
export interface ExternalSessionRefRecord {
  sessionId: string;
  remoteProjectId: string;
  externalItemId: string;
  /** 短代号的数字（LK-12 的 12）。 */
  externalItemNumber: number | null;
  titleSnapshot: string;
  site: "lark" | "feishu";
  baseToken: string;
  tableId: string;
  recordId: string;
  createdAt: number;
}

export type ExternalSessionRefInput = Omit<ExternalSessionRefRecord, "createdAt"> & { now?: number };

interface Row {
  session_id: string;
  remote_project_id: string;
  external_item_id: string;
  external_item_number: number | null;
  title_snapshot: string;
  site: "lark" | "feishu";
  base_token: string;
  table_id: string;
  record_id: string;
  created_at: number;
}

export class ExternalSessionRefRepository {
  constructor(private readonly database: DatabasePort) {}

  create(input: ExternalSessionRefInput): ExternalSessionRefRecord {
    const now = input.now ?? Date.now();
    const number = typeof input.externalItemNumber === "number" && Number.isSafeInteger(input.externalItemNumber) && input.externalItemNumber > 0 ? input.externalItemNumber : null;
    this.database
      .prepare(
        [
          "INSERT INTO v2_external_session_refs",
          "(session_id, remote_project_id, external_item_id, external_item_number, title_snapshot, site, base_token, table_id, record_id, created_at)",
          "VALUES (@sessionId, @remoteProjectId, @externalItemId, @number, @title, @site, @baseToken, @tableId, @recordId, @now)",
        ].join(" "),
      )
      .run({
        sessionId: input.sessionId,
        remoteProjectId: input.remoteProjectId,
        externalItemId: input.externalItemId,
        number,
        title: input.titleSnapshot.trim(),
        site: input.site,
        baseToken: input.baseToken,
        tableId: input.tableId,
        recordId: input.recordId,
        now,
      });
    const saved = this.getBySessionId(input.sessionId);
    if (saved === null) throw new Error("external session ref was not persisted");
    return saved;
  }

  getBySessionId(sessionId: string): ExternalSessionRefRecord | null {
    const row = this.database.prepare("SELECT * FROM v2_external_session_refs WHERE session_id = @sessionId").get<Row>({ sessionId });
    return row ? map(row) : null;
  }

  /** 挂在这个外部条目上的会话（不含已删除），最近的在前。 */
  listByExternalItemId(externalItemId: string): ExternalSessionRefRecord[] {
    return this.database
      .prepare(
        [
          "SELECT ref.* FROM v2_external_session_refs ref",
          "JOIN sessions session ON session.id = ref.session_id",
          "WHERE ref.external_item_id = @externalItemId AND session.state <> 'deleted'",
          "ORDER BY ref.created_at DESC, ref.session_id",
        ].join(" "),
      )
      .all<Row>({ externalItemId })
      .map(map);
  }
}

function map(row: Row): ExternalSessionRefRecord {
  return {
    sessionId: row.session_id,
    remoteProjectId: row.remote_project_id,
    externalItemId: row.external_item_id,
    externalItemNumber: row.external_item_number,
    titleSnapshot: row.title_snapshot,
    site: row.site,
    baseToken: row.base_token,
    tableId: row.table_id,
    recordId: row.record_id,
    createdAt: row.created_at,
  };
}
