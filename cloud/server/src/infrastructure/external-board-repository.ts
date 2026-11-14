import { randomUUID } from "node:crypto";
import type { ExternalFieldMapping, ExternalSite, ExternalSource, ProjectExternalBoardDto, UserSummaryDto } from "@suduo/cloud-contracts";
import { notFound } from "../application/errors.js";
import { insertAuditLog } from "./audit-log.js";
import type { Database, QueryExecutor } from "./database.js";

interface BoardRow {
  id: string;
  project_id: string;
  source: ExternalSource;
  site: ExternalSite;
  base_token: string;
  table_id: string;
  view_id: string | null;
  url: string;
  table_name: string;
  field_mapping: ExternalFieldMapping;
  created_by_user: UserSummaryDto;
  updated_by_user: UserSummaryDto;
  created_at: Date;
  updated_at: Date;
}

/** 接入或修改时写入的配置（服务层已规整）。 */
export interface ExternalBoardConfig {
  source: ExternalSource;
  site: ExternalSite;
  baseToken: string;
  tableId: string;
  viewId: string | null;
  url: string;
  tableName: string;
  fieldMapping: ExternalFieldMapping;
}

const BOARD_SELECT = `
  SELECT
    b.id, b.project_id, b.source, b.site, b.base_token, b.table_id, b.view_id, b.url, b.table_name, b.field_mapping,
    json_build_object('id', creator.id, 'displayName', creator.display_name) AS created_by_user,
    json_build_object('id', editor.id, 'displayName', editor.display_name) AS updated_by_user,
    b.created_at, b.updated_at
  FROM project_external_boards b
  JOIN users creator ON creator.id = b.created_by
  JOIN users editor ON editor.id = b.updated_by
`;

/**
 * 项目的外部看板配置（迁移 018）：一个项目一行。接入、修改、断开与审计同一事务；
 * 都先排队到项目行上（同 AI 规范的保存：只排队写，不挡别的事务插入引用这个项目的行），审计的前后值才对得上。
 */
export class ExternalBoardRepository {
  constructor(private readonly database: Database) {}

  /** 项目的外部看板；没接为 null。项目不在为 404。 */
  async get(projectId: string): Promise<ProjectExternalBoardDto | null> {
    const project = await this.database.query("SELECT 1 FROM projects WHERE id = $1", [projectId]);
    if (project.rowCount === 0) throw notFound("Project");
    return this.find(projectId, this.database);
  }

  /**
   * 接入或修改：按项目合并写，后写生效，不按版本拒绝（ADR-0004：换错了表，人自己再换回来）。
   * 没接过 → 新建，审计 external_board.connected；接过且内容有变 → 改，审计 external_board.updated；内容没变不写审计。
   * 项目归档不挡。
   */
  async put(projectId: string, actorId: string, config: ExternalBoardConfig): Promise<{ board: ProjectExternalBoardDto; changed: boolean }> {
    return this.database.transaction(async (client) => {
      await lockProject(client, projectId);
      const before = await this.find(projectId, client);
      // 这次没带「哪几列算结束」（旧客户端保存字段对应时不会带）：还是同一张表、分列字段也没换就保留团队原来指定的；
      // 换了表（哪怕分列字段的 id 恰好一样，比如复制出来的表）或换了分列字段，原来的列名就不再作数。
      if (
        config.fieldMapping.endedColumns === undefined &&
        before?.fieldMapping.endedColumns !== undefined &&
        before.fieldMapping.column === config.fieldMapping.column &&
        before.baseToken === config.baseToken &&
        before.tableId === config.tableId
      ) {
        config = { ...config, fieldMapping: { ...config.fieldMapping, endedColumns: before.fieldMapping.endedColumns } };
      }
      if (before === null) {
        const id = randomUUID();
        await client.query(
          `
            INSERT INTO project_external_boards (
              id, project_id, source, site, base_token, table_id, view_id, url, table_name, field_mapping, created_by, updated_by
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $11)
          `,
          [id, projectId, config.source, config.site, config.baseToken, config.tableId, config.viewId, config.url, config.tableName, JSON.stringify(config.fieldMapping), actorId],
        );
        const board = await this.requireBoard(projectId, client);
        await insertAuditLog(client, {
          actorId,
          projectId,
          requirementId: null,
          resourceType: "external_board",
          resourceId: board.id,
          action: "external_board.connected",
          before: null,
          after: boardAudit(board),
        });
        return { board, changed: true };
      }
      const updated = await client.query(
        `
          UPDATE project_external_boards
          SET source = $2, site = $3, base_token = $4, table_id = $5, view_id = $6, url = $7, table_name = $8,
              field_mapping = $9::jsonb, updated_by = $10, updated_at = clock_timestamp()
          WHERE project_id = $1
            AND (source, site, base_token, table_id, view_id, url, table_name, field_mapping)
              IS DISTINCT FROM ($2, $3, $4, $5, $6, $7, $8, $9::jsonb)
        `,
        [projectId, config.source, config.site, config.baseToken, config.tableId, config.viewId, config.url, config.tableName, JSON.stringify(config.fieldMapping), actorId],
      );
      if ((updated.rowCount ?? 0) === 0) return { board: before, changed: false };
      const board = await this.requireBoard(projectId, client);
      await insertAuditLog(client, {
        actorId,
        projectId,
        requirementId: null,
        resourceType: "external_board",
        resourceId: board.id,
        action: "external_board.updated",
        before: boardAudit(before),
        after: boardAudit(board),
      });
      return { board, changed: true };
    });
  }

  /**
   * 断开：删掉这一行，审计 external_board.disconnected。没接过照样成功（disconnected 为 false，不写审计）。
   * 外部条目以及挂在上面的东西都不删（R15）。项目归档不挡。
   */
  async disconnect(projectId: string, actorId: string): Promise<{ disconnected: boolean }> {
    return this.database.transaction(async (client) => {
      await lockProject(client, projectId);
      const before = await this.find(projectId, client);
      if (before === null) return { disconnected: false };
      await client.query("DELETE FROM project_external_boards WHERE id = $1", [before.id]);
      await insertAuditLog(client, {
        actorId,
        projectId,
        requirementId: null,
        resourceType: "external_board",
        resourceId: before.id,
        action: "external_board.disconnected",
        before: boardAudit(before),
        after: null,
      });
      return { disconnected: true };
    });
  }

  /**
   * 这个项目接过的表（现在的与换表前的）：从外部看板的审计推出（接入、修改、断开的前后配置），去重。
   * 讨论里的 Agent 读一行前据此核对范围（ADR-0022，X5）。
   */
  async knownTables(projectId: string): Promise<Array<{ baseToken: string; tableId: string }>> {
    const result = await this.database.query<{ base_token: string; table_id: string }>(
      `
        SELECT DISTINCT known.base_token, known.table_id
        FROM (
          SELECT a.after_json->>'baseToken' AS base_token, a.after_json->>'tableId' AS table_id
          FROM audit_logs a
          WHERE a.project_id = $1 AND a.resource_type = 'external_board' AND a.after_json IS NOT NULL
          UNION
          SELECT a.before_json->>'baseToken', a.before_json->>'tableId'
          FROM audit_logs a
          WHERE a.project_id = $1 AND a.resource_type = 'external_board' AND a.before_json IS NOT NULL
          UNION
          SELECT b.base_token, b.table_id FROM project_external_boards b WHERE b.project_id = $1
        ) known
        WHERE known.base_token IS NOT NULL AND known.table_id IS NOT NULL
        ORDER BY known.base_token, known.table_id
      `,
      [projectId],
    );
    return result.rows.map((row) => ({ baseToken: row.base_token, tableId: row.table_id }));
  }

  private async find(projectId: string, executor: QueryExecutor): Promise<ProjectExternalBoardDto | null> {
    const result = await executor.query<BoardRow>(`${BOARD_SELECT} WHERE b.project_id = $1`, [projectId]);
    const row = result.rows[0];
    return row === undefined ? null : mapBoard(row);
  }

  private async requireBoard(projectId: string, executor: QueryExecutor): Promise<ProjectExternalBoardDto> {
    const board = await this.find(projectId, executor);
    if (board === null) throw notFound("External board");
    return board;
  }
}

/** 排队到项目行上；项目不在为 404。 */
async function lockProject(executor: QueryExecutor, projectId: string): Promise<void> {
  const locked = await executor.query("SELECT 1 FROM projects WHERE id = $1 FOR NO KEY UPDATE", [projectId]);
  if (locked.rowCount === 0) throw notFound("Project");
}

/** 审计里记看板的配置（不含操作人与时间：审计行自己有）。 */
function boardAudit(board: ProjectExternalBoardDto): Record<string, unknown> {
  return {
    source: board.source,
    site: board.site,
    baseToken: board.baseToken,
    tableId: board.tableId,
    viewId: board.viewId,
    url: board.url,
    tableName: board.tableName,
    fieldMapping: board.fieldMapping,
  };
}

function mapBoard(row: BoardRow): ProjectExternalBoardDto {
  return {
    id: row.id,
    projectId: row.project_id,
    source: row.source,
    site: row.site,
    baseToken: row.base_token,
    tableId: row.table_id,
    viewId: row.view_id,
    url: row.url,
    tableName: row.table_name,
    fieldMapping: row.field_mapping,
    createdBy: row.created_by_user,
    updatedBy: row.updated_by_user,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}
