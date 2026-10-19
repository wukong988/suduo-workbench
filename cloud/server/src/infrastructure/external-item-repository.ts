import { randomUUID } from "node:crypto";
import type {
  AuditResourceType,
  ChangeProposalActivityDto,
  ExternalItemActivityAction,
  ExternalItemActivityEntryDto,
  ExternalItemDto,
  ExternalSite,
  ExternalSource,
  ExternalWriteRecordDto,
  RequirementsCursorPage,
  UserSummaryDto,
} from "@suduo/cloud-contracts";
import { EXTERNAL_ITEM_ACTIVITY_ACTIONS, EXTERNAL_WRITE_OPERATIONS, EXTERNAL_WRITE_ORIGIN_KINDS } from "@suduo/cloud-contracts";
import { decodeCursor } from "../application/cursor.js";
import { notFound } from "../application/errors.js";
import { insertAuditLog } from "./audit-log.js";
import { cursorPage, cursorTimestampColumn, type CursorRow } from "./cursor-page.js";
import type { Database, QueryExecutor } from "./database.js";

interface ItemRow {
  id: string;
  project_id: string;
  source: ExternalSource;
  site: ExternalSite;
  base_token: string;
  table_id: string;
  record_id: string;
  url: string;
  title_snapshot: string;
  number: number;
  created_by_user: UserSummaryDto;
  created_at: Date;
  updated_at: Date;
}

interface ActivityRow {
  id: string;
  external_item_id: string;
  actor_user: UserSummaryDto;
  resource_type: AuditResourceType;
  resource_id: string;
  action: ExternalItemActivityAction;
  after_json: Record<string, unknown> | null;
  created_at: Date;
}

/** 外部条目的身份：（项目、来源、base、table、record）。站点随 base 定，不在身份里。 */
export interface ExternalItemIdentity {
  projectId: string;
  source: ExternalSource;
  baseToken: string;
  tableId: string;
  recordId: string;
}

const ITEM_SELECT = `
  SELECT
    i.id, i.project_id, i.source, i.site, i.base_token, i.table_id, i.record_id, i.url, i.title_snapshot, i.number,
    json_build_object('id', creator.id, 'displayName', creator.display_name) AS created_by_user,
    i.created_at, i.updated_at
  FROM external_items i
  JOIN users creator ON creator.id = i.created_by
`;

/**
 * 外部条目（迁移 018）：建立 / 合并、标题快照、写入记录与 SuDuo 动态。审计与写入同一事务。
 */
export class ExternalItemRepository {
  constructor(private readonly database: Database) {}

  /**
   * 建立或合并（R6）：按身份找已有的，有就返回它（标题不同且新标题非空时更新快照，不写审计）；
   * 没有就排队到项目行上再找一次（同时建立同一行的，后到的在这里等前一个提交，然后合并到它建的那一条），
   * 仍没有才取下一个短代号新建，审计 external_item.created。取号同需求编号：在同一事务里 UPDATE … RETURNING，
   * 事务回滚时计数一并回滚，不留空号。项目归档不挡（ADR-0004）。
   */
  async ensure(input: ExternalItemIdentity & {
    actorId: string;
    site: ExternalSite;
    url: string;
    title: string;
  }): Promise<{ item: ExternalItemDto; created: boolean; changed: boolean }> {
    return this.database.transaction(async (client) => {
      const existing = await this.findByIdentity(input, client);
      if (existing !== null) return { ...(await this.mergeTitle(existing, input.title, client)), created: false };
      const locked = await client.query("SELECT 1 FROM projects WHERE id = $1 FOR NO KEY UPDATE", [input.projectId]);
      if (locked.rowCount === 0) throw notFound("Project");
      const raced = await this.findByIdentity(input, client);
      if (raced !== null) return { ...(await this.mergeTitle(raced, input.title, client)), created: false };
      const allocation = await client.query<{ number: number }>(
        `
          UPDATE projects
          SET next_external_item_number = next_external_item_number + 1
          WHERE id = $1
          RETURNING next_external_item_number - 1 AS number
        `,
        [input.projectId],
      );
      const number = allocation.rows[0]!.number;
      const id = randomUUID();
      await client.query(
        `
          INSERT INTO external_items (
            id, project_id, source, site, base_token, table_id, record_id, url, title_snapshot, number, created_by
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        `,
        [id, input.projectId, input.source, input.site, input.baseToken, input.tableId, input.recordId, input.url, input.title, number, input.actorId],
      );
      const item = await this.requireItem(id, client);
      await insertAuditLog(client, {
        actorId: input.actorId,
        projectId: input.projectId,
        requirementId: null,
        externalItemId: id,
        resourceType: "external_item",
        resourceId: id,
        action: "external_item.created",
        before: null,
        after: {
          number,
          source: item.source,
          site: item.site,
          baseToken: item.baseToken,
          tableId: item.tableId,
          recordId: item.recordId,
          url: item.url,
          title: item.titleSnapshot,
        },
      });
      return { item, created: true, changed: true };
    });
  }

  /**
   * 项目的外部条目，按短代号升序；可按 base / table 筛。项目不在为 404。
   * `counts` 给了（看的人，可为 null）时每一条另带挂在上面的讨论数（含已归档的）与看的人在这些讨论里的未读数
   * （X5；只算没归档、已加入的，与房间列表同一口径：别人发的、序号大于已读位置的）；没给时不算（本机读一行时顺手查锚点用不到）。
   */
  async list(projectId: string, filter: { baseToken?: string; tableId?: string }, counts?: string | null): Promise<ExternalItemDto[]> {
    const project = await this.database.query("SELECT 1 FROM projects WHERE id = $1", [projectId]);
    if (project.rowCount === 0) throw notFound("Project");
    if (counts === undefined) {
      const plain = await this.database.query<ItemRow>(
        `
          ${ITEM_SELECT}
          WHERE i.project_id = $1
            AND ($2::varchar IS NULL OR i.base_token = $2)
            AND ($3::varchar IS NULL OR i.table_id = $3)
          ORDER BY i.number ASC
        `,
        [projectId, filter.baseToken ?? null, filter.tableId ?? null],
      );
      return plain.rows.map(mapItem);
    }
    const viewerId = counts;
    const result = await this.database.query<ItemRow & { room_count: number; unread_count: number }>(
      `
        SELECT listed.*, COALESCE(counts.room_count, 0) AS room_count, COALESCE(counts.unread_count, 0) AS unread_count
        FROM (
          ${ITEM_SELECT}
          WHERE i.project_id = $1
            AND ($2::varchar IS NULL OR i.base_token = $2)
            AND ($3::varchar IS NULL OR i.table_id = $3)
        ) listed
        LEFT JOIN LATERAL (
          SELECT
            count(*)::integer AS room_count,
            COALESCE(sum(unread.count) FILTER (WHERE r.archived_at IS NULL), 0)::integer AS unread_count
          FROM rooms r
          LEFT JOIN room_members me ON me.room_id = r.id AND me.user_id = $4::uuid
          LEFT JOIN LATERAL (
            SELECT count(*)::integer AS count
            FROM room_messages um
            WHERE me.user_id IS NOT NULL
              AND um.room_id = r.id
              AND um.seq > me.last_read_seq
              AND NOT (um.author_kind = 'user' AND um.author_id = me.user_id)
              AND um.author_kind <> 'system'
          ) unread ON true
          WHERE r.external_item_id = listed.id
        ) counts ON true
        ORDER BY listed.number ASC
      `,
      [projectId, filter.baseToken ?? null, filter.tableId ?? null, viewerId],
    );
    return result.rows.map((row) => ({ ...mapItem(row), roomCount: row.room_count, unreadCount: row.unread_count }));
  }

  get(id: string): Promise<ExternalItemDto> {
    return this.requireItem(id, this.database);
  }

  /** 更新标题快照：后写生效，不写审计。没变时 changed 为 false。 */
  async updateTitle(id: string, title: string): Promise<{ item: ExternalItemDto; changed: boolean }> {
    const updated = await this.database.query(
      "UPDATE external_items SET title_snapshot = $2, updated_at = clock_timestamp() WHERE id = $1 AND title_snapshot IS DISTINCT FROM $2",
      [id, title],
    );
    return { item: await this.requireItem(id, this.database), changed: (updated.rowCount ?? 0) > 0 };
  }

  /** 记一条写入记录（审计 external_item.written，属于这个外部条目），返回对应的动态条目。 */
  async recordWrite(input: { actorId: string; externalItemId: string; record: ExternalWriteRecordDto }): Promise<{ entry: ExternalItemActivityEntryDto; projectId: string }> {
    return this.database.transaction(async (client) => {
      const item = await this.requireItem(input.externalItemId, client);
      const auditId = await insertAuditLog(client, {
        actorId: input.actorId,
        projectId: item.projectId,
        requirementId: null,
        externalItemId: item.id,
        resourceType: "external_item",
        resourceId: item.id,
        action: "external_item.written",
        before: null,
        after: { ...input.record },
      });
      const entry = await this.activityEntry(auditId, client);
      return { entry, projectId: item.projectId };
    });
  }

  /** SuDuo 动态：按 audit_logs.external_item_id 走索引，最新在前，游标分页。外部条目不在为 404。 */
  async listActivity(input: { externalItemId: string; cursor?: string; limit: number }): Promise<RequirementsCursorPage<ExternalItemActivityEntryDto>> {
    await this.requireItem(input.externalItemId, this.database);
    const cursor = decodeCursor(input.cursor);
    const values: unknown[] = [input.externalItemId, [...EXTERNAL_ITEM_ACTIVITY_ACTIONS], input.limit + 1];
    const cursorClause = cursor === null ? "" : "AND (a.created_at, a.id) < ($4::timestamptz, $5::uuid)";
    if (cursor !== null) values.push(cursor.timestamp, cursor.id);
    const result = await this.database.query<ActivityRow & CursorRow>(
      `
        ${ACTIVITY_SELECT}
        WHERE a.external_item_id = $1
          AND a.action = ANY($2::varchar[])
          ${cursorClause}
        ORDER BY a.created_at DESC, a.id DESC
        LIMIT $3
      `,
      values,
    );
    return cursorPage(result.rows, input.limit, mapActivity);
  }

  private async activityEntry(auditId: string, executor: QueryExecutor): Promise<ExternalItemActivityEntryDto> {
    const result = await executor.query<ActivityRow & CursorRow>(`${ACTIVITY_SELECT} WHERE a.id = $1`, [auditId]);
    return mapActivity(result.rows[0]!);
  }

  private async findByIdentity(identity: ExternalItemIdentity, executor: QueryExecutor): Promise<ExternalItemDto | null> {
    const result = await executor.query<ItemRow>(
      `${ITEM_SELECT} WHERE i.project_id = $1 AND i.source = $2 AND i.base_token = $3 AND i.table_id = $4 AND i.record_id = $5`,
      [identity.projectId, identity.source, identity.baseToken, identity.tableId, identity.recordId],
    );
    const row = result.rows[0];
    return row === undefined ? null : mapItem(row);
  }

  /** 合并时顺手更新标题快照；新标题为空（调用方读不到这一行）时保留已有的。 */
  private async mergeTitle(item: ExternalItemDto, title: string, executor: QueryExecutor): Promise<{ item: ExternalItemDto; changed: boolean }> {
    if (title === "" || title === item.titleSnapshot) return { item, changed: false };
    await executor.query("UPDATE external_items SET title_snapshot = $2, updated_at = clock_timestamp() WHERE id = $1", [item.id, title]);
    return { item: await this.requireItem(item.id, executor), changed: true };
  }

  private async requireItem(id: string, executor: QueryExecutor): Promise<ExternalItemDto> {
    const result = await executor.query<ItemRow>(`${ITEM_SELECT} WHERE i.id = $1`, [id]);
    const row = result.rows[0];
    if (row === undefined) throw notFound("External item");
    return mapItem(row);
  }
}

const ACTIVITY_SELECT = `
  SELECT
    a.id, a.external_item_id, a.resource_type, a.resource_id, a.action, a.after_json, a.created_at,
    json_build_object('id', actor.id, 'displayName', actor.display_name) AS actor_user,
    ${cursorTimestampColumn("a.created_at")}
  FROM audit_logs a
  JOIN users actor ON actor.id = a.actor_id
`;

function mapItem(row: ItemRow): ExternalItemDto {
  return {
    id: row.id,
    projectId: row.project_id,
    source: row.source,
    site: row.site,
    baseToken: row.base_token,
    tableId: row.table_id,
    recordId: row.record_id,
    url: row.url,
    titleSnapshot: row.title_snapshot,
    number: row.number,
    createdBy: row.created_by_user,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function mapActivity(row: ActivityRow): ExternalItemActivityEntryDto {
  return {
    id: row.id,
    externalItemId: row.external_item_id,
    actor: row.actor_user,
    action: row.action,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    createdAt: row.created_at.toISOString(),
    write: row.action === "external_item.written" ? writeRecord(row.after_json) : null,
    proposal: row.action.startsWith("change_proposal.") ? proposalActivity(row.after_json) : null,
  };
}

/**
 * 改动提案那几条（X6）：从审计的 after_json 整理出提的 Agent、字段名、Lark 账号与失败原因。字段缺了按空值兜底
 * （审计只追加，不因为格式读不出来就丢条目）。
 */
function proposalActivity(after: Record<string, unknown> | null): ChangeProposalActivityDto {
  const value = after ?? {};
  const operation = (EXTERNAL_WRITE_OPERATIONS as readonly unknown[]).includes(value["operation"])
    ? (value["operation"] as ChangeProposalActivityDto["operation"])
    : "update";
  const agent = value["agent"] === undefined || value["agent"] === null ? null : objectOf(value["agent"]);
  const larkUser = value["larkUser"] === undefined || value["larkUser"] === null ? null : objectOf(value["larkUser"]);
  const result = objectOf(value["result"]);
  return {
    proposalId: stringOf(value["proposalId"]),
    roomId: stringOf(value["roomId"]),
    operation,
    title: stringOf(value["title"]),
    fields: Array.isArray(value["fields"]) ? value["fields"].filter((field): field is string => typeof field === "string") : [],
    agent: agent === null ? null : { kind: stringOf(agent["kind"]) || "codex", ownerName: stringOf(agent["ownerName"]), deviceName: stringOf(agent["deviceName"]) },
    larkUser: larkUser === null ? null : { openId: stringOf(larkUser["openId"]), name: stringOf(larkUser["name"]) },
    code: typeof result["code"] === "string" ? result["code"] : null,
    message: typeof result["message"] === "string" ? result["message"] : null,
    validated: typeof value["validated"] === "boolean" ? value["validated"] : null,
  };
}

/** 从审计的 after_json 还原写入记录；字段缺了就按空值兜底（审计只追加，不因为旧格式读不出来就丢条目）。 */
function writeRecord(after: Record<string, unknown> | null): ExternalWriteRecordDto {
  const value = after ?? {};
  const operation = (EXTERNAL_WRITE_OPERATIONS as readonly unknown[]).includes(value["operation"])
    ? (value["operation"] as ExternalWriteRecordDto["operation"])
    : "update";
  const fields = Array.isArray(value["fields"]) ? value["fields"] : [];
  const larkUser = objectOf(value["larkUser"]);
  const origin = objectOf(value["origin"]);
  return {
    operation,
    recordId: stringOf(value["recordId"]),
    fields: fields.map((entry) => {
      const field = objectOf(entry);
      return { name: stringOf(field["name"]), value: stringOf(field["value"]), ...(field["truncated"] === true ? { truncated: true as const } : {}) };
    }),
    larkUser: { openId: stringOf(larkUser["openId"]), name: stringOf(larkUser["name"]) },
    origin: {
      kind: (EXTERNAL_WRITE_ORIGIN_KINDS as readonly unknown[]).includes(origin["kind"]) ? (origin["kind"] as ExternalWriteRecordDto["origin"]["kind"]) : "session",
      ref: typeof origin["ref"] === "string" ? origin["ref"] : null,
    },
  };
}

function objectOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}
