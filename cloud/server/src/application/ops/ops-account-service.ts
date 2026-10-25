import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  OPS_SESSION_TITLE_MAX,
  OPS_STATEMENT_MAX,
  OPS_USAGE_ERROR_MAX,
  truncateOpsText,
  validateOpsConnection,
  validateOpsSecret,
  type CreateOpsAccountRequest,
  type FinishOpsUsageRequest,
  type FinishOpsUsageResponse,
  type ListOpsAccountsResponse,
  type ListOpsUsageQuery,
  type ListOpsUsageResponse,
  type OpsAccountAuditAction,
  type OpsAccountAuditSnapshot,
  type OpsAccountDto,
  type OpsAccountKind,
  type OpsAssignmentAuditSnapshot,
  type OpsConnection,
  type OpsCredentialRequest,
  type OpsCredentialResponse,
  type OpsMysqlConnection,
  type OpsMysqlSecret,
  type OpsSecret,
  type OpsSecretAuditSnapshot,
  type OpsSshConnection,
  type OpsSshSecret,
  type OpsUsageRecordDto,
  type OpsUsageSession,
  type OpsValidationIssue,
  type ProjectRole,
  type PutOpsAccountAssignmentsResponse,
  type RecordOpsUsageRequest,
  type UpdateOpsAccountRequest,
} from "@suduo/cloud-contracts";
import { insertAuditLog } from "../../infrastructure/audit-log.js";
import type { Database, QueryExecutor } from "../../infrastructure/database.js";
import type { OpsAccountRecord, OpsAccountRepository, OpsAssigneeRecord } from "../../infrastructure/ops-account-repository.js";
import { pageLimit } from "../cursor.js";
import { ApplicationError, notFound } from "../errors.js";
import { OpsSecretUnreadableError, type OpsSecretBox, type OpsSecretUnreadableReason } from "./secret-box.js";
import { opsInsecureTransport } from "./transport.js";

/** 请求人与他在项目里的角色（访问守卫查到的）。 */
export interface OpsViewer {
  userId: string;
  role: ProjectRole | null;
}

/** 改动的结果：`changed` 时路由在提交后推 `ops_accounts.changed { projectId }`。 */
export interface OpsChange<T> {
  value: T;
  changed: boolean;
  projectId: string;
}

/** 成员离开项目时取消他的分配（项目成员服务在移除成员的同一事务里调用，技术设计 K9）。 */
export interface OpsDepartureCascade {
  unassignDepartedMember(client: QueryExecutor, input: { actorId: string; projectId: string; userId: string }): Promise<number>;
}

export function opsAccountNotFound(): ApplicationError {
  // 与访问守卫对 opsAccount 定位方式报的一致（route-access.ts）：不存在、已删除、非成员都是这一句。
  return new ApplicationError(404, "OPS_ACCOUNT_NOT_FOUND", "Ops account not found");
}

function opsNotAssigned(): ApplicationError {
  return new ApplicationError(404, "OPS_NOT_ASSIGNED", "This ops account is not assigned to you");
}

function opsSecretUnreadable(reason: OpsSecretUnreadableReason): ApplicationError {
  return new ApplicationError(
    409,
    "OPS_SECRET_UNREADABLE",
    reason === "key_changed"
      ? "The server's encryption key has changed, so it can't read this account's stored credentials. Ask a project admin to enter them again"
      : "This account's stored credentials are damaged. Ask a project admin to enter them again",
    { reason },
  );
}

function invalid(issues: OpsValidationIssue[]): ApplicationError {
  return new ApplicationError(400, "VALIDATION_ERROR", "Invalid request parameters", { issues });
}

/**
 * 团队运维账号（需求 suduo-team-ops-accounts-001，技术设计 4.5 / K12 / K14，ADR-0025）。
 * 谁能调（成员 / 管理员、非成员 404）在路由的访问声明里；这里管：凭据加密与「只在加密链路上收发」、只能分给项目成员、
 * 取凭据之前先落使用记录、使用记录只能由主人从 started 补成终态一次。
 * 一致性（ADR-0004）：账号的修改后写生效、不做版本校验；同一账号的改写按行依次进行，只为重加密与改密码不互相覆盖。
 */
export class OpsAccountService implements OpsDepartureCascade {
  constructor(
    private readonly database: Database,
    private readonly repository: OpsAccountRepository,
    private readonly secrets: OpsSecretBox,
  ) {}

  /** 管理员：全部（带分配与查看统计）；成员：只含分配给自己的，不带分配。 */
  async list(projectId: string, viewer: OpsViewer): Promise<ListOpsAccountsResponse> {
    if (viewer.role !== "admin") {
      return { items: (await this.repository.listAccounts(projectId, viewer.userId)).map((record) => this.toDto(record)) };
    }
    const records = await this.repository.listAccounts(projectId, null);
    const assignees = await this.repository.listAssignees(this.database, records.map((record) => record.id));
    return { items: records.map((record) => this.toDto(record, assignees.filter((assignee) => assignee.accountId === record.id))) };
  }

  async create(
    actorId: string,
    projectId: string,
    request: CreateOpsAccountRequest,
    transportAllowed: boolean,
  ): Promise<OpsChange<OpsAccountDto>> {
    if (request.secret !== undefined && !transportAllowed) throw opsInsecureTransport();
    const issues: OpsValidationIssue[] = [];
    const name = trimmedName(request.name, issues);
    const readOnly = request.readOnly ?? false;
    checkReadOnly(request.kind, readOnly, issues);
    const connection = collect(validateOpsConnection(request.kind, request.connection), issues);
    const secret = request.secret === undefined || connection === null ? null : collect(validateOpsSecret(request.kind, connection, request.secret), issues);
    if (issues.length > 0 || connection === null) throw invalid(issues);
    const id = randomUUID();
    const ciphertext = secret === null ? null : this.secrets.encrypt(secret, id);
    return this.database.transaction(async (client) => {
      await this.repository.insertAccount(client, {
        id,
        projectId,
        kind: request.kind,
        name,
        note: withoutNul(request.note ?? ""),
        environment: request.environment,
        readOnly,
        connection,
        secretCiphertext: ciphertext,
        secretVersion: ciphertext === null ? 0 : 1,
        actorId,
      });
      const record = await this.requireAccount(client, id);
      await this.audit(client, actorId, projectId, id, "ops_account.created", null, accountSnapshot(record));
      return { value: this.toDto(record, []), changed: true, projectId };
    });
  }

  /**
   * 修改。`secret` 与现有凭据完全相同（读得出来时）不算改密码：不升版本、不清零查看统计（同一个密码之前被看过的仍然算数）。
   * 没给 `secret`、而现有密文不是用当前加密密钥加密的（之后才配上专用密钥）：顺手用当前密钥重加密，不算一次修改。
   */
  async update(
    actorId: string,
    accountId: string,
    request: UpdateOpsAccountRequest,
    transportAllowed: boolean,
  ): Promise<OpsChange<OpsAccountDto>> {
    if (request.secret !== undefined && !transportAllowed) throw opsInsecureTransport();
    return this.database.transaction(async (client) => {
      const existing = await this.repository.findAccount(client, accountId, { lock: true });
      if (existing === null) throw opsAccountNotFound();
      const issues: OpsValidationIssue[] = [];
      const name = request.name === undefined ? existing.name : trimmedName(request.name, issues);
      const readOnly = request.readOnly ?? existing.readOnly;
      checkReadOnly(existing.kind, readOnly, issues);
      const connection =
        request.connection === undefined ? existing.connection : collect(validateOpsConnection(existing.kind, request.connection), issues);
      // 换认证方式时旧凭据对不上新方式：已有凭据的账号必须同时给新的；还没填凭据的照常改。
      if (
        connection !== null &&
        existing.kind === "ssh" &&
        existing.secretCiphertext !== null &&
        (connection as OpsSshConnection).auth !== (existing.connection as OpsSshConnection).auth &&
        request.secret === undefined
      ) {
        issues.push({ path: "secret", message: "changing the SSH auth method needs new credentials" });
      }
      const secret =
        request.secret === undefined || connection === null ? null : collect(validateOpsSecret(existing.kind, connection, request.secret), issues);
      if (issues.length > 0 || connection === null) throw invalid(issues);

      let ciphertext = existing.secretCiphertext;
      let secretVersion = existing.secretVersion;
      let secretChanged = false;
      if (secret !== null) {
        const current = this.readIfPossible(existing);
        if (current === null || !isDeepStrictEqual(current, secret)) {
          secretChanged = true;
          secretVersion = existing.secretVersion + 1;
          ciphertext = this.secrets.encrypt(secret, existing.id);
        } else if (ciphertext !== null && this.secrets.needsReencryption(ciphertext)) {
          ciphertext = this.secrets.encrypt(secret, existing.id);
        }
      } else if (ciphertext !== null && this.secrets.needsReencryption(ciphertext)) {
        const current = this.readIfPossible(existing);
        if (current !== null) ciphertext = this.secrets.encrypt(current, existing.id);
      }

      const next: OpsAccountRecord = {
        ...existing,
        name,
        note: request.note === undefined ? existing.note : withoutNul(request.note),
        environment: request.environment ?? existing.environment,
        readOnly,
        connection,
        secretCiphertext: ciphertext,
        secretVersion,
      };
      const before = accountSnapshot(existing);
      const after = accountSnapshot(next);
      const metadataChanged = !isDeepStrictEqual({ ...before, secretSet: false }, { ...after, secretSet: false });
      if (!metadataChanged && !secretChanged) {
        if (ciphertext !== existing.secretCiphertext && ciphertext !== null) await this.repository.replaceCiphertext(client, existing.id, ciphertext);
        return { value: this.toDto(next, await this.repository.listAssignees(client, [existing.id])), changed: false, projectId: existing.projectId };
      }
      await this.repository.updateAccount(client, existing.id, {
        name: next.name,
        note: next.note,
        environment: next.environment,
        readOnly: next.readOnly,
        connection: next.connection,
        secretCiphertext: next.secretCiphertext,
        secretVersion: next.secretVersion,
        actorId,
      });
      if (metadataChanged) await this.audit(client, actorId, existing.projectId, existing.id, "ops_account.updated", before, after);
      if (secretChanged) {
        await this.audit(
          client,
          actorId,
          existing.projectId,
          existing.id,
          "ops_account.secret_changed",
          secretSnapshot(existing.id, name, existing.secretVersion),
          secretSnapshot(existing.id, name, secretVersion),
        );
      }
      const record = await this.requireAccount(client, existing.id);
      return { value: this.toDto(record, await this.repository.listAssignees(client, [existing.id])), changed: true, projectId: existing.projectId };
    });
  }

  /** 软删除：账号与凭据不再可取，分配一并取消；使用记录保留。 */
  async delete(actorId: string, accountId: string): Promise<OpsChange<null>> {
    return this.database.transaction(async (client) => {
      const existing = await this.repository.findAccount(client, accountId, { lock: true });
      if (existing === null) throw opsAccountNotFound();
      await this.repository.softDeleteAccount(client, existing.id, actorId);
      await this.audit(client, actorId, existing.projectId, existing.id, "ops_account.deleted", accountSnapshot(existing), null);
      return { value: null, changed: true, projectId: existing.projectId };
    });
  }

  /**
   * 整份替换分配给谁；只分给项目成员（含管理员自己）：不在项目里的人跳过、不拒绝（ADR-0004，同拉人进讨论 K8），
   * 列在 `skippedUserIds` 里由界面告知。
   */
  async putAssignments(actorId: string, accountId: string, userIds: readonly string[]): Promise<OpsChange<PutOpsAccountAssignmentsResponse>> {
    const requested = [...new Set(userIds.map((id) => id.toLowerCase()))].sort();
    return this.database.transaction(async (client) => {
      const existing = await this.repository.findAccount(client, accountId, { lock: true });
      if (existing === null) throw opsAccountNotFound();
      // 被分配者当下是不是项目成员，并把他们的成员行锁到事务结束（FOR SHARE）：与「移除成员」并发时，要么移除等这里提交后
      // 把新分配一并删掉，要么这里等移除提交后发现他已不是成员而跳过（不留非成员的分配，技术设计 K9）。
      const members = await this.repository.lockProjectMembers(client, existing.projectId, requested);
      const memberIds = new Set(members.map((user) => user.id));
      const skippedUserIds = requested.filter((id) => !memberIds.has(id));
      const current = await this.repository.assignedUsers(client, existing.id);
      const currentIds = new Set(current.map((user) => user.id));
      const removed = current.filter((user) => !memberIds.has(user.id)).sort((left, right) => left.id.localeCompare(right.id));
      const added = members.filter((user) => !currentIds.has(user.id)).sort((left, right) => left.id.localeCompare(right.id));
      for (const user of removed) {
        await this.repository.deleteAssignment(client, existing.id, user.id);
        await this.audit(client, actorId, existing.projectId, existing.id, "ops_account.unassigned", assignmentSnapshot(existing, user.id, user.displayName), null);
      }
      for (const user of added) {
        await this.repository.insertAssignment(client, existing.id, user.id, actorId);
        await this.audit(client, actorId, existing.projectId, existing.id, "ops_account.assigned", null, assignmentSnapshot(existing, user.id, user.displayName));
      }
      return {
        value: { ...this.toDto(existing, await this.repository.listAssignees(client, [existing.id])), skippedUserIds },
        changed: removed.length > 0 || added.length > 0,
        projectId: existing.projectId,
      };
    });
  }

  /**
   * 取凭据（技术设计 K14）：加密链路 → 被分配者或本项目管理员 → 先写一条使用记录（execute 记 started；reveal、test 直接记成功）
   * → 解密 → 回本机。记录与解密在同一事务里：解不开时记录随之撤销（凭据没有给出去），提交之后才回凭据。
   */
  async credential(
    viewer: OpsViewer,
    accountId: string,
    request: OpsCredentialRequest,
    transportAllowed: boolean,
  ): Promise<OpsCredentialResponse> {
    if (!transportAllowed) throw opsInsecureTransport();
    if (request.purpose === "execute") {
      const issues: OpsValidationIssue[] = [];
      if (request.tool === undefined) issues.push({ path: "tool", message: "is required when executing" });
      if (request.statement === undefined || request.statement.trim() === "") issues.push({ path: "statement", message: "is required when executing" });
      if (issues.length > 0) throw invalid(issues);
    }
    return this.database.transaction(async (client) => {
      const account = await this.repository.findAccount(client, accountId);
      if (account === null) throw opsAccountNotFound();
      if (viewer.role !== "admin" && !(await this.repository.isAssigned(client, account.id, viewer.userId))) throw opsNotAssigned();
      if (account.secretCiphertext !== null && !this.secrets.canRead(account.secretCiphertext)) throw opsSecretUnreadable("key_changed");
      const usageId = randomUUID();
      await this.repository.insertUsage(client, {
        id: usageId,
        projectId: account.projectId,
        accountId: account.id,
        userId: viewer.userId,
        action: request.purpose,
        tool: request.tool ?? null,
        statement: request.statement === undefined ? null : truncateOpsText(withoutNul(request.statement), OPS_STATEMENT_MAX),
        session: normalizeSession(request.session),
        // 记下给出的是第几版凭据；还没填凭据时什么都没给出去，为空（不计入查看 / 取用统计）。
        secretVersion: account.secretCiphertext === null ? null : account.secretVersion,
        status: request.purpose === "execute" ? "started" : "succeeded",
        durationMs: null,
        error: null,
      });
      let secret: OpsSecret | null = null;
      if (account.secretCiphertext !== null) {
        try {
          secret = this.secrets.decrypt(account.secretCiphertext, account.id);
        } catch (error) {
          if (error instanceof OpsSecretUnreadableError) throw opsSecretUnreadable(error.reason);
          throw error;
        }
        // 还是旧密钥加密的：顺带用当前密钥重加密（同一事务；期间有人改了密码就不动）。
        if (this.secrets.needsReencryption(account.secretCiphertext)) {
          await this.repository.replaceCiphertextIfUnchanged(client, account.id, account.secretCiphertext, this.secrets.encrypt(secret, account.id));
        }
      }
      const base = {
        usageId,
        accountId: account.id,
        name: account.name,
        environment: account.environment,
        readOnly: account.readOnly,
        secretVersion: account.secretVersion,
      };
      return account.kind === "mysql"
        ? { ...base, kind: "mysql", connection: account.connection as OpsMysqlConnection, secret: secret as OpsMysqlSecret | null }
        : { ...base, kind: "ssh", connection: account.connection as OpsSshConnection, secret: secret as OpsSshSecret | null };
    });
  }

  /** 记一条请求人自己的、没有执行的使用记录；账号要属于这个项目（已删除的也行）。 */
  async recordUsage(actorId: string, projectId: string, request: RecordOpsUsageRequest): Promise<OpsUsageRecordDto> {
    return this.database.transaction(async (client) => {
      if (!(await this.repository.accountBelongsTo(client, request.accountId, projectId))) throw opsAccountNotFound();
      const id = randomUUID();
      await this.repository.insertUsage(client, {
        id,
        projectId,
        accountId: request.accountId,
        userId: actorId,
        action: "execute",
        tool: request.tool,
        statement: request.statement === undefined ? null : truncateOpsText(withoutNul(request.statement), OPS_STATEMENT_MAX),
        session: normalizeSession(request.session),
        secretVersion: null,
        status: request.status,
        durationMs: request.durationMs ?? null,
        error: request.error === undefined ? null : truncateOpsText(withoutNul(request.error), OPS_USAGE_ERROR_MAX),
      });
      return this.requireUsage(client, id);
    });
  }

  /**
   * 把 started 的记录补成终态，只改结果字段。只认记录的主人、不要求仍是项目成员（取了凭据之后被移出的人也能补上结果）；
   * 不是自己的记录按不存在回应（成员本来就只看得到自己的）。
   * 已经补过的不改写：使用记录是给管理员看的凭证（ADR-0025 决策 8），结果补上之后保持原样——同审计记录只追加、不覆盖；
   * 但不拒绝（ADR-0004），照常回原记录并标 `alreadyFinished`，本机重试补结果也不会出错。
   */
  async finishUsage(actorId: string, usageId: string, request: FinishOpsUsageRequest): Promise<FinishOpsUsageResponse> {
    return this.database.transaction(async (client) => {
      const usage = await this.repository.lockUsage(client, usageId);
      if (usage === null || usage.userId !== actorId.toLowerCase()) throw notFound("Ops usage record");
      if (usage.status !== "started") return { ...(await this.requireUsage(client, usageId)), alreadyFinished: true };
      await this.repository.finishUsage(client, usageId, {
        status: request.status,
        durationMs: request.durationMs ?? null,
        rowCount: request.rowCount ?? null,
        affectedRows: request.affectedRows ?? null,
        exitCode: request.exitCode ?? null,
        error: request.error === undefined ? null : truncateOpsText(withoutNul(request.error), OPS_USAGE_ERROR_MAX),
      });
      return { ...(await this.requireUsage(client, usageId)), alreadyFinished: false };
    });
  }

  /** 管理员看本项目全部（可按账号、成员筛）；成员只看自己的（筛别人时为空页）。 */
  async listUsage(viewer: OpsViewer, projectId: string, query: ListOpsUsageQuery): Promise<ListOpsUsageResponse> {
    const admin = viewer.role === "admin";
    if (!admin && query.userId !== undefined && query.userId.toLowerCase() !== viewer.userId.toLowerCase()) {
      return { items: [], nextCursor: null };
    }
    return this.repository.listUsage({
      projectId,
      userId: admin ? (query.userId ?? null) : viewer.userId,
      accountId: query.accountId ?? null,
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      limit: pageLimit(query.limit),
    });
  }

  /**
   * 启动时报告（K12）：还有多少账号用旧密钥加密（读得出，下次修改或取用时换成当前密钥），多少账号的密钥服务器已不认得
   * （读不出，要管理员重新填写）。只计数，不解密。
   */
  async encryptionReport(): Promise<{ legacy: number; unreadable: number }> {
    let legacy = 0;
    let unreadable = 0;
    for (const row of await this.repository.countCiphertextsByFingerprint()) {
      const state = this.secrets.fingerprintState(row.fingerprint);
      if (state === "legacy") legacy += row.count;
      if (state === "unknown") unreadable += row.count;
    }
    return { legacy, unreadable };
  }

  /** 成员离开项目（技术设计 K9）：删掉他在本项目所有运维账号上的分配，每个写一条 unassigned（原因 member_left_project）。 */
  async unassignDepartedMember(client: QueryExecutor, input: { actorId: string; projectId: string; userId: string }): Promise<number> {
    const removed = await this.repository.deleteAssignmentsForMember(client, input.projectId, input.userId);
    for (const row of removed) {
      const snapshot: OpsAssignmentAuditSnapshot = {
        accountId: row.accountId,
        accountName: row.accountName,
        userId: input.userId,
        displayName: row.displayName,
        reason: "member_left_project",
      };
      await this.audit(client, input.actorId, input.projectId, row.accountId, "ops_account.unassigned", snapshot, null);
    }
    return removed.length;
  }

  private readIfPossible(record: OpsAccountRecord): OpsSecret | null {
    if (record.secretCiphertext === null || !this.secrets.canRead(record.secretCiphertext)) return null;
    try {
      return this.secrets.decrypt(record.secretCiphertext, record.id);
    } catch (error) {
      if (error instanceof OpsSecretUnreadableError) return null;
      throw error;
    }
  }

  private toDto(record: OpsAccountRecord, assignees?: readonly OpsAssigneeRecord[]): OpsAccountDto {
    const base = {
      id: record.id,
      projectId: record.projectId,
      name: record.name,
      note: record.note,
      environment: record.environment,
      readOnly: record.readOnly,
      secretSet: record.secretCiphertext !== null,
      secretUnreadable: record.secretCiphertext !== null && !this.secrets.canRead(record.secretCiphertext),
      secretVersion: record.secretVersion,
      createdBy: record.createdBy,
      updatedBy: record.updatedBy,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      ...(assignees === undefined
        ? {}
        : {
            assignees: assignees.map((assignee) => ({
              user: assignee.user,
              assignedBy: assignee.assignedBy,
              assignedAt: assignee.assignedAt,
              revealCount: assignee.revealCount,
              lastRevealedAt: assignee.lastRevealedAt,
              useCount: assignee.useCount,
              lastUsedAt: assignee.lastUsedAt,
            })),
          }),
    };
    return record.kind === "mysql"
      ? { ...base, kind: "mysql", connection: record.connection as OpsMysqlConnection }
      : { ...base, kind: "ssh", connection: record.connection as OpsSshConnection };
  }

  private async requireAccount(client: QueryExecutor, accountId: string): Promise<OpsAccountRecord> {
    const record = await this.repository.findAccount(client, accountId);
    if (record === null) throw opsAccountNotFound();
    return record;
  }

  private async requireUsage(client: QueryExecutor, usageId: string): Promise<OpsUsageRecordDto> {
    const usage = await this.repository.getUsage(client, usageId);
    if (usage === null) throw notFound("Ops usage record");
    return usage;
  }

  private async audit(
    client: QueryExecutor,
    actorId: string,
    projectId: string,
    accountId: string,
    action: OpsAccountAuditAction,
    before: OpsAccountAuditSnapshot | OpsSecretAuditSnapshot | OpsAssignmentAuditSnapshot | null,
    after: OpsAccountAuditSnapshot | OpsSecretAuditSnapshot | OpsAssignmentAuditSnapshot | null,
  ): Promise<void> {
    await insertAuditLog(client, {
      actorId,
      projectId,
      requirementId: null,
      externalItemId: null,
      resourceType: "ops_account",
      resourceId: accountId,
      action,
      before: before === null ? null : { ...before },
      after: after === null ? null : { ...after },
    });
  }
}

/** PostgreSQL 的文本存不了 NUL（`\u0000`）：入库前去掉，免得整个请求变成 500。 */
function withoutNul(text: string): string {
  return text.includes("\u0000") ? text.replaceAll("\u0000", "") : text;
}

function trimmedName(raw: string, issues: OpsValidationIssue[]): string {
  const name = withoutNul(raw).trim();
  if (name === "") issues.push({ path: "name", message: "must not be empty" });
  return name;
}

/** 「只读」只对数据库类账号有意义：SSH 命令无法判断读写（需求 D5），传 true 是参数错误。 */
function checkReadOnly(kind: OpsAccountKind, readOnly: boolean, issues: OpsValidationIssue[]): void {
  if (kind === "ssh" && readOnly) issues.push({ path: "readOnly", message: "only applies to database accounts" });
}

function collect<T>(result: { ok: true; value: T } | { ok: false; issues: OpsValidationIssue[] }, issues: OpsValidationIssue[]): T | null {
  if (result.ok) return result.value;
  issues.push(...result.issues);
  return null;
}

function normalizeSession(session: OpsUsageSession | undefined): OpsUsageSession | null {
  if (session === undefined) return null;
  return {
    localSessionId: withoutNul(session.localSessionId),
    title: truncateOpsText(withoutNul(session.title), OPS_SESSION_TITLE_MAX),
    agent: session.agent,
    ...(session.requirementNumber === undefined ? {} : { requirementNumber: session.requirementNumber }),
    ...(session.externalItemId === undefined ? {} : { externalItemId: session.externalItemId }),
  };
}

function accountSnapshot(record: OpsAccountRecord): OpsAccountAuditSnapshot {
  return {
    accountId: record.id,
    kind: record.kind,
    name: record.name,
    note: record.note,
    environment: record.environment,
    readOnly: record.readOnly,
    connection: record.connection as OpsConnection,
    secretSet: record.secretCiphertext !== null,
  };
}

function secretSnapshot(accountId: string, accountName: string, secretVersion: number): OpsSecretAuditSnapshot {
  return { accountId, accountName, secretVersion };
}

function assignmentSnapshot(account: OpsAccountRecord, userId: string, displayName: string): OpsAssignmentAuditSnapshot {
  return { accountId: account.id, accountName: account.name, userId, displayName };
}
