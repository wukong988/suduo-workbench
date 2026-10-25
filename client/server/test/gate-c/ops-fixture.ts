import type { IncomingMessage, ServerResponse } from "node:http";
import {
  OPS_CREDENTIAL_PURPOSES,
  OPS_ENVIRONMENTS,
  OPS_USAGE_FINAL_STATUSES,
  OPS_USAGE_UNEXECUTED_STATUSES,
  validateOpsConnection,
  validateOpsSecret,
  type FinishOpsUsageResponse,
  type ListOpsAccountsResponse,
  type ListOpsUsageResponse,
  type OpsAccountDto,
  type OpsAccountKind,
  type OpsConnection,
  type OpsCredentialPurpose,
  type OpsCredentialResponse,
  type OpsEnvironment,
  type OpsMysqlConnection,
  type OpsMysqlSecret,
  type OpsSecret,
  type OpsSshConnection,
  type OpsSshSecret,
  type OpsTransportDto,
  type OpsUsageRecordDto,
  type OpsUsageSession,
  type OpsUsageStatus,
  type PutOpsAccountAssignmentsResponse,
  type UserSummaryDto,
} from "@suduo/cloud-contracts";
import { fixtureUuid, json, requestObject, validationError } from "./fixture-http.js";

/**
 * gate-c 假云端的团队运维账号（与云端同形，技术设计 4.5 / K13 / K14）：账号的登记、修改、删除、分配、取凭据（先记使用记录）、
 * 使用记录（游标翻页、按账号与成员筛选）、传输情况；移出成员时取消他的分配。只有一个登录用户（「我」，项目管理员），
 * 凭据只在内存里。gate-c 的「运维账号」步骤在这上面走一遍：新建 MySQL 账号 → 分配给同事 → 查看密码 → 使用记录里有「查看密码」。
 * 不连真实的库（执行类的取凭据也照样回凭据，但 gate-c 不在虚拟机里执行）。
 */

interface FixtureAccount {
  id: string;
  kind: OpsAccountKind;
  name: string;
  note: string;
  environment: OpsEnvironment;
  readOnly: boolean;
  connection: OpsConnection;
  secret: OpsSecret | null;
  secretVersion: number;
  createdAt: string;
  updatedAt: string;
  assignments: Map<string, { assignedAt: string }>;
}

interface FixtureUsage {
  record: OpsUsageRecordDto;
}

export interface OpsFixture {
  /** 认得的路径处理完返回 true；其余交回给调用方。 */
  handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean>;
  /** 成员被移出项目：他在本项目的分配一并取消（K9）。 */
  onMemberRemoved(userId: string): void;
  /** 账号数（gate-c 步骤收尾核对）。 */
  accountCount(): number;
}

export function createOpsFixture(options: {
  projectId: string;
  me: UserSummaryDto;
  /** 这个人现在是项目成员吗。 */
  isMember(userId: string): boolean;
  /** 我是不是项目管理员。 */
  meIsAdmin(): boolean;
  userOf(userId: string): UserSummaryDto | null;
  emitChanged(): void;
}): OpsFixture {
  const accounts = new Map<string, FixtureAccount>();
  const usage: FixtureUsage[] = [];
  const deletedNames = new Map<string, { name: string; kind: OpsAccountKind; environment: OpsEnvironment }>();
  let sequence = 0;
  const nextId = () => fixtureUuid(5_000 + ++sequence);
  const now = () => new Date().toISOString();
  const me = options.me;

  const notFound = (response: ServerResponse) =>
    json(response, 404, { error: { code: "OPS_ACCOUNT_NOT_FOUND", message: "Gate C fixture: ops account not found" } });
  const adminRequired = (response: ServerResponse) =>
    json(response, 403, { error: { code: "PROJECT_ADMIN_REQUIRED", message: "Gate C fixture: only project admins can do this" } });

  const statsOf = (account: FixtureAccount, userId: string) => {
    const records = usage
      .map((entry) => entry.record)
      .filter((record) => record.account.id === account.id && record.user.id === userId && record.secretVersion !== null && record.secretVersion === account.secretVersion);
    const reveals = records.filter((record) => record.action === "reveal");
    const uses = records.filter((record) => record.action !== "reveal");
    return {
      revealCount: reveals.length,
      lastRevealedAt: reveals[0]?.createdAt ?? null,
      useCount: uses.length,
      lastUsedAt: uses[0]?.createdAt ?? null,
    };
  };

  const dto = (account: FixtureAccount, admin: boolean): OpsAccountDto => {
    const fields = {
      id: account.id,
      projectId: options.projectId,
      name: account.name,
      note: account.note,
      environment: account.environment,
      readOnly: account.readOnly,
      secretSet: account.secret !== null,
      secretUnreadable: false,
      secretVersion: account.secretVersion,
      createdBy: me,
      updatedBy: me,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
      ...(admin
        ? {
            assignees: [...account.assignments.entries()].map(([userId, assignment]) => ({
              user: options.userOf(userId) ?? { id: userId, displayName: userId },
              assignedBy: me,
              assignedAt: assignment.assignedAt,
              ...statsOf(account, userId),
            })),
          }
        : {}),
    };
    return account.kind === "mysql"
      ? { ...fields, kind: "mysql", connection: account.connection as OpsMysqlConnection }
      : { ...fields, kind: "ssh", connection: account.connection as OpsSshConnection };
  };

  const record = (
    account: { id: string; name: string; kind: OpsAccountKind; environment: OpsEnvironment },
    fields: { action: OpsCredentialPurpose; status: OpsUsageStatus; tool?: string; statement?: string; session?: OpsUsageSession; secretVersion: number | null; error?: string; durationMs?: number },
  ): OpsUsageRecordDto => {
    const at = now();
    const entry: OpsUsageRecordDto = {
      id: nextId(),
      projectId: options.projectId,
      account: { ...account, deleted: !accounts.has(account.id) },
      user: me,
      action: fields.action,
      tool: fields.tool ?? null,
      statement: fields.statement ?? null,
      session: fields.session ?? null,
      status: fields.status,
      secretVersion: fields.secretVersion,
      durationMs: fields.durationMs ?? null,
      rowCount: null,
      affectedRows: null,
      exitCode: null,
      error: fields.error ?? null,
      createdAt: at,
      finishedAt: fields.status === "started" ? null : at,
    };
    usage.unshift({ record: entry });
    return entry;
  };

  const parseAccountFields = (body: Record<string, unknown>, kind: OpsAccountKind, current: FixtureAccount | null) => {
    const name = body["name"] === undefined ? current?.name : body["name"];
    const environment = body["environment"] === undefined ? current?.environment : body["environment"];
    if (typeof name !== "string" || name.trim() === "" || !OPS_ENVIRONMENTS.includes(environment as OpsEnvironment)) return null;
    const note = body["note"] === undefined ? (current?.note ?? "") : body["note"];
    const readOnly = body["readOnly"] === undefined ? (current?.readOnly ?? false) : body["readOnly"];
    if (typeof note !== "string" || typeof readOnly !== "boolean" || (kind === "ssh" && readOnly)) return null;
    const connection = body["connection"] === undefined ? current?.connection : validateOpsConnection(kind, body["connection"]);
    if (connection === undefined || ("ok" in connection && !connection.ok)) return null;
    const value = "ok" in connection ? connection.value : connection;
    let secret: OpsSecret | null | undefined;
    if (body["secret"] !== undefined) {
      const checked = validateOpsSecret(kind, value, body["secret"]);
      if (!checked.ok) return null;
      secret = checked.value;
    }
    return { name: name.trim(), note: note.trim(), environment: environment as OpsEnvironment, readOnly, connection: value, secret };
  };

  /** 回过了：handle 的返回值（这条路径由这里处理）。 */
  const replied = (send: () => void): true => {
    send();
    return true;
  };
  const accountMatch = (pathname: string, suffix = "") => new RegExp(`^/v2/ops-accounts/([^/]+)${suffix}$`, "u").exec(pathname)?.[1];

  return {
    accountCount: () => accounts.size,
    onMemberRemoved(userId) {
      let changed = false;
      for (const account of accounts.values()) changed = account.assignments.delete(userId) || changed;
      if (changed) options.emitChanged();
    },
    async handle(request, response, url) {
      const { pathname } = url;
      const method = request.method ?? "GET";
      if (pathname === "/v2/ops/transport" && method === "GET") {
        // 与部署在 HTTPS 后面的云端一样：gate-c 不验证明文链路的警示（组件测试覆盖）。
        json<OpsTransportDto>(response, 200, { secure: true, allowHttp: false });
        return true;
      }
      const projectAccounts = `/v2/projects/${options.projectId}/ops-accounts`;
      if (pathname === projectAccounts) {
        if (method === "GET") {
          const admin = options.meIsAdmin();
          const items = [...accounts.values()]
            .filter((account) => admin || account.assignments.has(me.id))
            .toSorted((left, right) => left.name.localeCompare(right.name))
            .map((account) => dto(account, admin));
          json<ListOpsAccountsResponse>(response, 200, { items });
          return true;
        }
        if (method === "POST") {
          if (!options.meIsAdmin()) return replied(() => adminRequired(response));
          const body = await requestObject(request);
          const kind = body["kind"];
          if (kind !== "mysql" && kind !== "ssh") return replied(() => validationError(response));
          const fields = parseAccountFields(body, kind, null);
          if (fields === null) return replied(() => validationError(response));
          const at = now();
          const account: FixtureAccount = {
            id: nextId(),
            kind,
            ...fields,
            secret: fields.secret ?? null,
            secretVersion: fields.secret === undefined ? 0 : 1,
            createdAt: at,
            updatedAt: at,
            assignments: new Map(),
          };
          accounts.set(account.id, account);
          options.emitChanged();
          json<OpsAccountDto>(response, 201, dto(account, true));
          return true;
        }
      }
      const accountId = accountMatch(pathname);
      if (accountId !== undefined && (method === "PATCH" || method === "DELETE")) {
        const account = accounts.get(decodeURIComponent(accountId));
        if (account === undefined) return replied(() => notFound(response));
        if (!options.meIsAdmin()) return replied(() => adminRequired(response));
        if (method === "DELETE") {
          accounts.delete(account.id);
          deletedNames.set(account.id, { name: account.name, kind: account.kind, environment: account.environment });
          options.emitChanged();
          response.statusCode = 204;
          response.end();
          return true;
        }
        const body = await requestObject(request);
        const fields = parseAccountFields(body, account.kind, account);
        if (fields === null) return replied(() => validationError(response));
        // 与云端一致：已有凭据的 SSH 账号换认证方式必须同时给新凭据。
        if (
          account.kind === "ssh" &&
          account.secret !== null &&
          (fields.connection as OpsSshConnection).auth !== (account.connection as OpsSshConnection).auth &&
          fields.secret === undefined
        ) {
          return replied(() => validationError(response));
        }
        const before = JSON.stringify({ name: account.name, note: account.note, environment: account.environment, readOnly: account.readOnly, connection: account.connection });
        const after = JSON.stringify({ name: fields.name, note: fields.note, environment: fields.environment, readOnly: fields.readOnly, connection: fields.connection });
        // 填回同一个凭据不算改：不升版本（查看统计不清零）。
        const secretChanged = fields.secret !== undefined && JSON.stringify(fields.secret) !== JSON.stringify(account.secret);
        if (before === after && !secretChanged) {
          json<OpsAccountDto>(response, 200, dto(account, true));
          return true;
        }
        Object.assign(account, { name: fields.name, note: fields.note, environment: fields.environment, readOnly: fields.readOnly, connection: fields.connection, updatedAt: now() });
        if (secretChanged) {
          account.secret = fields.secret ?? null;
          account.secretVersion += 1;
        }
        // 没有变化的修改不推事件（与云端一致）。
        options.emitChanged();
        json<OpsAccountDto>(response, 200, dto(account, true));
        return true;
      }
      const assignId = accountMatch(pathname, "/assignments");
      if (assignId !== undefined && method === "PUT") {
        const account = accounts.get(decodeURIComponent(assignId));
        if (account === undefined) return replied(() => notFound(response));
        if (!options.meIsAdmin()) return replied(() => adminRequired(response));
        const body = await requestObject(request);
        const userIds = body["userIds"];
        if (!Array.isArray(userIds) || userIds.some((id) => typeof id !== "string")) return replied(() => validationError(response));
        const wanted = [...new Set((userIds as string[]).map((id) => id.toLowerCase()))];
        const skippedUserIds = wanted.filter((id) => !options.isMember(id));
        const kept = wanted.filter((id) => options.isMember(id));
        const before = account.assignments;
        account.assignments = new Map(kept.map((id) => [id, before.get(id) ?? { assignedAt: now() }]));
        options.emitChanged();
        json<PutOpsAccountAssignmentsResponse>(response, 200, { ...dto(account, true), skippedUserIds });
        return true;
      }
      const credentialId = accountMatch(pathname, "/credential");
      if (credentialId !== undefined && method === "POST") {
        const account = accounts.get(decodeURIComponent(credentialId));
        if (account === undefined) return replied(() => notFound(response));
        if (!options.meIsAdmin() && !account.assignments.has(me.id)) {
          json(response, 404, { error: { code: "OPS_NOT_ASSIGNED", message: "Gate C fixture: this ops account isn't assigned to you" } });
          return true;
        }
        const body = await requestObject(request);
        const purpose = body["purpose"];
        if (!OPS_CREDENTIAL_PURPOSES.includes(purpose as OpsCredentialPurpose)) return replied(() => validationError(response));
        const entry = record(account, {
          action: purpose as OpsCredentialPurpose,
          status: purpose === "execute" ? "started" : "succeeded",
          ...(typeof body["tool"] === "string" ? { tool: body["tool"] } : {}),
          ...(typeof body["statement"] === "string" ? { statement: body["statement"] } : {}),
          ...(typeof body["session"] === "object" && body["session"] !== null ? { session: body["session"] as OpsUsageSession } : {}),
          secretVersion: account.secret === null ? null : account.secretVersion,
        });
        const fields = { usageId: entry.id, accountId: account.id, name: account.name, environment: account.environment, readOnly: account.readOnly, secretVersion: account.secretVersion };
        response.setHeader("Cache-Control", "no-store");
        json<OpsCredentialResponse>(
          response,
          200,
          account.kind === "mysql"
            ? { ...fields, kind: "mysql", connection: account.connection as OpsMysqlConnection, secret: account.secret as OpsMysqlSecret | null }
            : { ...fields, kind: "ssh", connection: account.connection as OpsSshConnection, secret: account.secret as OpsSshSecret | null },
        );
        return true;
      }
      const projectUsage = `/v2/projects/${options.projectId}/ops-usage`;
      if (pathname === projectUsage && method === "GET") {
        const accountFilter = url.searchParams.get("accountId");
        const userFilter = url.searchParams.get("userId");
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? "50") || 50));
        const offset = Number(url.searchParams.get("cursor") ?? "0") || 0;
        const all = usage
          .map((entry) => entry.record)
          .filter((entry) => (accountFilter === null || entry.account.id === accountFilter) && (userFilter === null || entry.user.id === userFilter))
          // 成员只看自己的（假云端只有「我」一个人在用）。
          .filter((entry) => options.meIsAdmin() || entry.user.id === me.id)
          .map((entry) => ({ ...entry, account: { ...entry.account, deleted: !accounts.has(entry.account.id) } }));
        const items = all.slice(offset, offset + limit);
        json<ListOpsUsageResponse>(response, 200, { items, nextCursor: offset + limit < all.length ? String(offset + limit) : null });
        return true;
      }
      if (pathname === projectUsage && method === "POST") {
        const body = await requestObject(request);
        const target = typeof body["accountId"] === "string" ? (accounts.get(body["accountId"]) ?? null) : null;
        const known = target ?? (typeof body["accountId"] === "string" ? deletedNames.get(body["accountId"]) : undefined);
        const status = body["status"];
        if (known === undefined || known === null || !OPS_USAGE_UNEXECUTED_STATUSES.includes(status as never) || typeof body["tool"] !== "string") {
          return replied(() => validationError(response));
        }
        const entry = record(
          { id: body["accountId"] as string, name: known.name, kind: known.kind, environment: known.environment },
          {
            action: "execute",
            status: status as OpsUsageStatus,
            tool: body["tool"],
            ...(typeof body["statement"] === "string" ? { statement: body["statement"] } : {}),
            ...(typeof body["error"] === "string" ? { error: body["error"] } : {}),
            secretVersion: null,
          },
        );
        json<OpsUsageRecordDto>(response, 201, entry);
        return true;
      }
      const finishId = /^\/v2\/ops-usage\/([^/]+)$/u.exec(pathname)?.[1];
      if (finishId !== undefined && method === "PATCH") {
        const found = usage.find((entry) => entry.record.id === decodeURIComponent(finishId));
        if (found === undefined) {
          json(response, 404, { error: { code: "NOT_FOUND", message: "Gate C fixture: usage record not found" } });
          return true;
        }
        const body = await requestObject(request);
        if (!OPS_USAGE_FINAL_STATUSES.includes(body["status"] as never)) return replied(() => validationError(response));
        const alreadyFinished = found.record.status !== "started";
        if (!alreadyFinished) {
          found.record = {
            ...found.record,
            status: body["status"] as OpsUsageStatus,
            durationMs: typeof body["durationMs"] === "number" ? body["durationMs"] : null,
            rowCount: typeof body["rowCount"] === "number" ? body["rowCount"] : null,
            affectedRows: typeof body["affectedRows"] === "number" ? body["affectedRows"] : null,
            exitCode: typeof body["exitCode"] === "number" ? body["exitCode"] : null,
            error: typeof body["error"] === "string" ? body["error"] : null,
            finishedAt: now(),
          };
        }
        json<FinishOpsUsageResponse>(response, 200, { ...found.record, alreadyFinished });
        return true;
      }
      return false;
    },
  };
}
