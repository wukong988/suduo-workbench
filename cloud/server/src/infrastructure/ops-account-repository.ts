import type {
  OpsAccountKind,
  OpsConnection,
  OpsEnvironment,
  OpsUsageAction,
  OpsUsageRecordDto,
  OpsUsageSession,
  OpsUsageStatus,
  RequirementsCursorPage,
  UserSummaryDto,
} from "@suduo/cloud-contracts";
import { decodeCursor } from "../application/cursor.js";
import { cursorPage, cursorTimestampColumn, type CursorRow } from "./cursor-page.js";
import type { Database, QueryExecutor } from "./database.js";

/** 运维账号一行（含密文，只在服务层里用，从不直接回给客户端）。 */
export interface OpsAccountRecord {
  id: string;
  projectId: string;
  kind: OpsAccountKind;
  name: string;
  note: string;
  environment: OpsEnvironment;
  readOnly: boolean;
  connection: OpsConnection;
  secretCiphertext: string | null;
  secretVersion: number;
  createdBy: UserSummaryDto;
  updatedBy: UserSummaryDto;
  createdAt: string;
  updatedAt: string;
}

export interface OpsAssigneeRecord {
  accountId: string;
  user: UserSummaryDto;
  assignedBy: UserSummaryDto;
  assignedAt: string;
  revealCount: number;
  lastRevealedAt: string | null;
  useCount: number;
  lastUsedAt: string | null;
}

interface AccountRow {
  id: string;
  project_id: string;
  kind: OpsAccountKind;
  name: string;
  note: string;
  environment: OpsEnvironment;
  read_only: boolean;
  connection: OpsConnection;
  secret_ciphertext: string | null;
  secret_version: number;
  created_by_user: UserSummaryDto;
  updated_by_user: UserSummaryDto;
  created_at: Date;
  updated_at: Date;
}

const ACCOUNT_SELECT = `
  SELECT
    a.id, a.project_id, a.kind, a.name, a.note, a.environment, a.read_only, a.connection, a.secret_ciphertext, a.secret_version,
    json_build_object('id', creator.id, 'displayName', creator.display_name) AS created_by_user,
    json_build_object('id', updater.id, 'displayName', updater.display_name) AS updated_by_user,
    a.created_at, a.updated_at
  FROM ops_accounts a
  JOIN users creator ON creator.id = a.created_by
  JOIN users updater ON updater.id = a.updated_by
`;

interface UsageRow extends CursorRow {
  id: string;
  project_id: string;
  account_id: string;
  account_name: string;
  account_kind: OpsAccountKind;
  account_environment: OpsEnvironment;
  account_deleted: boolean;
  user_summary: UserSummaryDto;
  action: OpsUsageAction;
  tool: string | null;
  statement: string | null;
  session: OpsUsageSession | null;
  secret_version: number | null;
  status: OpsUsageStatus;
  duration_ms: number | null;
  row_count: string | null;
  affected_rows: string | null;
  exit_code: number | null;
  error: string | null;
  created_at: Date;
  finished_at: Date | null;
}

const USAGE_SELECT = `
  SELECT
    r.id, r.project_id, r.account_id,
    a.name AS account_name, a.kind AS account_kind, a.environment AS account_environment, (a.deleted_at IS NOT NULL) AS account_deleted,
    json_build_object('id', u.id, 'displayName', u.display_name) AS user_summary,
    r.action, r.tool, r.statement, r.session, r.secret_version, r.status, r.duration_ms,
    r.row_count::text AS row_count, r.affected_rows::text AS affected_rows, r.exit_code, r.error, r.created_at, r.finished_at,
    ${cursorTimestampColumn("r.created_at")}
  FROM ops_usage_records r
  JOIN ops_accounts a ON a.id = r.account_id
  JOIN users u ON u.id = r.user_id
`;

export interface InsertOpsAccountInput {
  id: string;
  projectId: string;
  kind: OpsAccountKind;
  name: string;
  note: string;
  environment: OpsEnvironment;
  readOnly: boolean;
  connection: OpsConnection;
  secretCiphertext: string | null;
  secretVersion: number;
  actorId: string;
}

export interface UpdateOpsAccountFields {
  name: string;
  note: string;
  environment: OpsEnvironment;
  readOnly: boolean;
  connection: OpsConnection;
  secretCiphertext: string | null;
  secretVersion: number;
  actorId: string;
}

export interface InsertOpsUsageInput {
  id: string;
  projectId: string;
  accountId: string;
  userId: string;
  action: OpsUsageAction;
  tool: string | null;
  statement: string | null;
  session: OpsUsageSession | null;
  secretVersion: number | null;
  status: OpsUsageStatus;
  durationMs: number | null;
  error: string | null;
}

export interface FinishOpsUsageFields {
  status: OpsUsageStatus;
  durationMs: number | null;
  rowCount: number | null;
  affectedRows: number | null;
  exitCode: number | null;
  error: string | null;
}

/**
 * 运维账号、分配、使用记录（迁移 022）。写操作都在调用方的事务里。
 * 列表与 DTO 从不带密文（`secretCiphertext` 只在服务层里用来判断、解密、重加密）。
 */
export class OpsAccountRepository {
  constructor(private readonly database: Database) {}

  async insertAccount(executor: QueryExecutor, input: InsertOpsAccountInput): Promise<void> {
    await executor.query(
      `
        INSERT INTO ops_accounts (
          id, project_id, kind, name, note, environment, read_only, connection, secret_ciphertext, secret_version, created_by, updated_by
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $11)
      `,
      [
        input.id,
        input.projectId,
        input.kind,
        input.name,
        input.note,
        input.environment,
        input.readOnly,
        JSON.stringify(input.connection),
        input.secretCiphertext,
        input.secretVersion,
        input.actorId,
      ],
    );
  }

  /**
   * 未删除的账号；`lock` 时锁住这一行（同一账号的改写依次进行，重加密与改密码不互相覆盖）。
   * 用 FOR NO KEY UPDATE：不挡取凭据、写分配时引用这个账号的外键锁（同 M1 锁项目行的做法）。
   */
  async findAccount(executor: QueryExecutor, accountId: string, options: { lock?: boolean } = {}): Promise<OpsAccountRecord | null> {
    const result = await executor.query<AccountRow>(
      `${ACCOUNT_SELECT} WHERE a.id = $1 AND a.deleted_at IS NULL${options.lock === true ? " FOR NO KEY UPDATE OF a" : ""}`,
      [accountId],
    );
    return result.rows[0] === undefined ? null : mapAccount(result.rows[0]);
  }

  /** 账号属于这个项目（已删除的也算）：记「没有执行」的使用记录时用。 */
  async accountBelongsTo(executor: QueryExecutor, accountId: string, projectId: string): Promise<boolean> {
    const result = await executor.query("SELECT 1 FROM ops_accounts WHERE id = $1 AND project_id = $2", [accountId, projectId]);
    return (result.rowCount ?? 0) > 0;
  }

  async updateAccount(executor: QueryExecutor, accountId: string, fields: UpdateOpsAccountFields): Promise<void> {
    await executor.query(
      `
        UPDATE ops_accounts
        SET name = $2, note = $3, environment = $4, read_only = $5, connection = $6::jsonb, secret_ciphertext = $7, secret_version = $8,
            updated_by = $9, updated_at = clock_timestamp()
        WHERE id = $1
      `,
      [
        accountId,
        fields.name,
        fields.note,
        fields.environment,
        fields.readOnly,
        JSON.stringify(fields.connection),
        fields.secretCiphertext,
        fields.secretVersion,
        fields.actorId,
      ],
    );
  }

  /** 只换密文（重加密），不算一次修改：不动修改人与修改时间。 */
  async replaceCiphertext(executor: QueryExecutor, accountId: string, ciphertext: string): Promise<void> {
    await executor.query("UPDATE ops_accounts SET secret_ciphertext = $2 WHERE id = $1", [accountId, ciphertext]);
  }

  /**
   * 取凭据时顺带重加密：只在密文还是读到的那一份时替换（同时有人改了密码就什么都不做，不覆盖新密码）。
   * 不锁账号行：取凭据不必等别的改写。
   */
  async replaceCiphertextIfUnchanged(executor: QueryExecutor, accountId: string, expected: string, ciphertext: string): Promise<void> {
    await executor.query("UPDATE ops_accounts SET secret_ciphertext = $3 WHERE id = $1 AND secret_ciphertext = $2", [accountId, expected, ciphertext]);
  }

  /** 未删除账号的密文按密钥指纹分组计数（启动时报告还有多少账号用旧密钥加密）。 */
  async countCiphertextsByFingerprint(): Promise<Array<{ fingerprint: string; count: number }>> {
    const result = await this.database.query<{ fingerprint: string; count: number }>(
      `
        SELECT split_part(secret_ciphertext, '.', 2) AS fingerprint, count(*)::integer AS count
        FROM ops_accounts
        WHERE secret_ciphertext IS NOT NULL AND deleted_at IS NULL
        GROUP BY 1
      `,
    );
    return result.rows;
  }

  /** 软删除：抹掉凭据、删掉分配；账号行保留给使用记录显示账号名。 */
  async softDeleteAccount(executor: QueryExecutor, accountId: string, actorId: string): Promise<void> {
    await executor.query("DELETE FROM ops_account_assignments WHERE account_id = $1", [accountId]);
    await executor.query(
      `
        UPDATE ops_accounts
        SET deleted_at = clock_timestamp(), deleted_by = $2, secret_ciphertext = NULL, updated_by = $2, updated_at = clock_timestamp()
        WHERE id = $1
      `,
      [accountId, actorId],
    );
  }

  /** 项目里未删除的账号；`assignedTo` 给出时只含分配给这个人的。按名称排序。 */
  async listAccounts(projectId: string, assignedTo: string | null): Promise<OpsAccountRecord[]> {
    const result = await this.database.query<AccountRow>(
      `
        ${ACCOUNT_SELECT}
        WHERE a.project_id = $1 AND a.deleted_at IS NULL
          AND ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM ops_account_assignments asg WHERE asg.account_id = a.id AND asg.user_id = $2))
        ORDER BY a.name, a.created_at, a.id
      `,
      [projectId, assignedTo],
    );
    return result.rows.map(mapAccount);
  }

  /**
   * 各账号的被分配者与当前这版凭据到过他们电脑上的统计：查看（reveal）与取用（execute / test）分开计，
   * 只算当前 secret_version 的（没给出凭据的记录 secret_version 为空，不算）。
   */
  async listAssignees(executor: QueryExecutor, accountIds: readonly string[]): Promise<OpsAssigneeRecord[]> {
    if (accountIds.length === 0) return [];
    const result = await executor.query<{
      account_id: string;
      user_summary: UserSummaryDto;
      assigned_by_user: UserSummaryDto;
      created_at: Date;
      reveal_count: number;
      last_revealed_at: Date | null;
      use_count: number;
      last_used_at: Date | null;
    }>(
      `
        SELECT
          asg.account_id,
          json_build_object('id', u.id, 'displayName', u.display_name) AS user_summary,
          json_build_object('id', assigner.id, 'displayName', assigner.display_name) AS assigned_by_user,
          asg.created_at,
          coalesce(stats.reveal_count, 0)::integer AS reveal_count,
          stats.last_revealed_at,
          coalesce(stats.use_count, 0)::integer AS use_count,
          stats.last_used_at
        FROM ops_account_assignments asg
        JOIN ops_accounts a ON a.id = asg.account_id
        JOIN users u ON u.id = asg.user_id
        JOIN users assigner ON assigner.id = asg.assigned_by
        LEFT JOIN LATERAL (
          SELECT
            count(*) FILTER (WHERE r.action = 'reveal') AS reveal_count,
            max(r.created_at) FILTER (WHERE r.action = 'reveal') AS last_revealed_at,
            count(*) FILTER (WHERE r.action <> 'reveal') AS use_count,
            max(r.created_at) FILTER (WHERE r.action <> 'reveal') AS last_used_at
          FROM ops_usage_records r
          WHERE r.account_id = asg.account_id AND r.user_id = asg.user_id AND r.secret_version = a.secret_version
        ) stats ON true
        WHERE asg.account_id = ANY($1::uuid[])
        ORDER BY asg.created_at, u.display_name, asg.user_id
      `,
      [[...accountIds]],
    );
    return result.rows.map((row) => ({
      accountId: row.account_id,
      user: row.user_summary,
      assignedBy: row.assigned_by_user,
      assignedAt: row.created_at.toISOString(),
      revealCount: row.reveal_count,
      lastRevealedAt: row.last_revealed_at?.toISOString() ?? null,
      useCount: row.use_count,
      lastUsedAt: row.last_used_at?.toISOString() ?? null,
    }));
  }

  async isAssigned(executor: QueryExecutor, accountId: string, userId: string): Promise<boolean> {
    const result = await executor.query("SELECT 1 FROM ops_account_assignments WHERE account_id = $1 AND user_id = $2", [accountId, userId]);
    return (result.rowCount ?? 0) > 0;
  }

  async assignedUsers(executor: QueryExecutor, accountId: string): Promise<UserSummaryDto[]> {
    const result = await executor.query<{ id: string; display_name: string }>(
      `
        SELECT u.id, u.display_name
        FROM ops_account_assignments asg
        JOIN users u ON u.id = asg.user_id
        WHERE asg.account_id = $1
        ORDER BY asg.created_at, u.id
      `,
      [accountId],
    );
    return result.rows.map((row) => ({ id: row.id, displayName: row.display_name }));
  }

  /**
   * 给出的人里哪些是这个项目的成员（含显示名），并把这些成员行锁到事务结束（FOR SHARE，同开共享锁所有者的成员行）：
   * 与移除成员（删成员行）互斥，与别的读、别的设置分配不互斥。
   */
  async lockProjectMembers(executor: QueryExecutor, projectId: string, userIds: readonly string[]): Promise<UserSummaryDto[]> {
    if (userIds.length === 0) return [];
    const result = await executor.query<{ id: string; display_name: string }>(
      `
        SELECT u.id, u.display_name
        FROM project_members pm
        JOIN users u ON u.id = pm.user_id
        WHERE pm.project_id = $1 AND pm.user_id = ANY($2::uuid[])
        ORDER BY pm.user_id
        FOR SHARE OF pm
      `,
      [projectId, [...userIds]],
    );
    return result.rows.map((row) => ({ id: row.id, displayName: row.display_name }));
  }

  async insertAssignment(executor: QueryExecutor, accountId: string, userId: string, assignedBy: string): Promise<void> {
    await executor.query(
      "INSERT INTO ops_account_assignments (account_id, user_id, assigned_by) VALUES ($1, $2, $3) ON CONFLICT (account_id, user_id) DO NOTHING",
      [accountId, userId, assignedBy],
    );
  }

  async deleteAssignment(executor: QueryExecutor, accountId: string, userId: string): Promise<void> {
    await executor.query("DELETE FROM ops_account_assignments WHERE account_id = $1 AND user_id = $2", [accountId, userId]);
  }

  /** 删掉这个人在这个项目所有运维账号上的分配，返回被删的（账号 id、账号名、他的显示名）。 */
  async deleteAssignmentsForMember(
    executor: QueryExecutor,
    projectId: string,
    userId: string,
  ): Promise<Array<{ accountId: string; accountName: string; displayName: string }>> {
    const result = await executor.query<{ account_id: string; account_name: string; display_name: string }>(
      `
        WITH removed AS (
          DELETE FROM ops_account_assignments asg
          USING ops_accounts a
          WHERE a.id = asg.account_id AND a.project_id = $1 AND asg.user_id = $2
          RETURNING asg.account_id, a.name AS account_name
        )
        SELECT removed.account_id, removed.account_name, u.display_name
        FROM removed
        JOIN users u ON u.id = $2
        ORDER BY removed.account_name, removed.account_id
      `,
      [projectId, userId],
    );
    return result.rows.map((row) => ({ accountId: row.account_id, accountName: row.account_name, displayName: row.display_name }));
  }

  async insertUsage(executor: QueryExecutor, input: InsertOpsUsageInput): Promise<void> {
    await executor.query(
      `
        INSERT INTO ops_usage_records (
          id, project_id, account_id, user_id, action, tool, statement, session, secret_version, status, duration_ms, error, finished_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::varchar, $11, $12,
          CASE WHEN $10::varchar = 'started' THEN NULL ELSE clock_timestamp() END
        )
      `,
      [
        input.id,
        input.projectId,
        input.accountId,
        input.userId,
        input.action,
        input.tool,
        input.statement,
        input.session === null ? null : JSON.stringify(input.session),
        input.secretVersion,
        input.status,
        input.durationMs,
        input.error,
      ],
    );
  }

  /** 使用记录的主人与状态（锁住这一行：补结果依次进行）。 */
  async lockUsage(executor: QueryExecutor, usageId: string): Promise<{ userId: string; status: OpsUsageStatus } | null> {
    const result = await executor.query<{ user_id: string; status: OpsUsageStatus }>(
      "SELECT user_id, status FROM ops_usage_records WHERE id = $1 FOR UPDATE",
      [usageId],
    );
    const row = result.rows[0];
    return row === undefined ? null : { userId: row.user_id, status: row.status };
  }

  async finishUsage(executor: QueryExecutor, usageId: string, fields: FinishOpsUsageFields): Promise<void> {
    await executor.query(
      `
        UPDATE ops_usage_records
        SET status = $2, duration_ms = $3, row_count = $4, affected_rows = $5, exit_code = $6, error = $7, finished_at = clock_timestamp()
        WHERE id = $1
      `,
      [usageId, fields.status, fields.durationMs, fields.rowCount, fields.affectedRows, fields.exitCode, fields.error],
    );
  }

  async getUsage(executor: QueryExecutor, usageId: string): Promise<OpsUsageRecordDto | null> {
    const result = await executor.query<UsageRow>(`${USAGE_SELECT} WHERE r.id = $1`, [usageId]);
    return result.rows[0] === undefined ? null : mapUsage(result.rows[0]);
  }

  /** 新的在前；`userId` / `accountId` 为空表示不按它筛。 */
  async listUsage(input: {
    projectId: string;
    userId: string | null;
    accountId: string | null;
    cursor?: string;
    limit: number;
  }): Promise<RequirementsCursorPage<OpsUsageRecordDto>> {
    const cursor = decodeCursor(input.cursor);
    const values: unknown[] = [input.projectId, input.userId, input.accountId, input.limit + 1];
    const cursorClause = cursor === null ? "" : "AND (r.created_at, r.id) < ($5::timestamptz, $6::uuid)";
    if (cursor !== null) values.push(cursor.timestamp, cursor.id);
    const result = await this.database.query<UsageRow>(
      `
        ${USAGE_SELECT}
        WHERE r.project_id = $1
          AND ($2::uuid IS NULL OR r.user_id = $2)
          AND ($3::uuid IS NULL OR r.account_id = $3)
          ${cursorClause}
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT $4
      `,
      values,
    );
    return cursorPage(result.rows, input.limit, mapUsage);
  }
}

function mapAccount(row: AccountRow): OpsAccountRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    name: row.name,
    note: row.note,
    environment: row.environment,
    readOnly: row.read_only,
    connection: row.connection,
    secretCiphertext: row.secret_ciphertext,
    secretVersion: row.secret_version,
    createdBy: row.created_by_user,
    updatedBy: row.updated_by_user,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function mapUsage(row: UsageRow): OpsUsageRecordDto {
  return {
    id: row.id,
    projectId: row.project_id,
    account: {
      id: row.account_id,
      name: row.account_name,
      kind: row.account_kind,
      environment: row.account_environment,
      deleted: row.account_deleted,
    },
    user: row.user_summary,
    action: row.action,
    tool: row.tool,
    statement: row.statement,
    session: row.session,
    status: row.status,
    secretVersion: row.secret_version,
    durationMs: row.duration_ms,
    rowCount: row.row_count === null ? null : Number(row.row_count),
    affectedRows: row.affected_rows === null ? null : Number(row.affected_rows),
    exitCode: row.exit_code,
    error: row.error,
    createdAt: row.created_at.toISOString(),
    finishedAt: row.finished_at?.toISOString() ?? null,
  };
}
