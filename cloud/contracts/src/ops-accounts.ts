import type { UserSummaryDto } from "./auth.js";
import type { AuditEntryDto } from "./collaboration.js";
import type { RequirementsCursorPage, RequirementsCursorQuery } from "./pagination.js";

/**
 * 团队运维账号（需求 suduo-team-ops-accounts-001，技术设计 4.5 / 6.2 / K12–K14，ADR-0025）。
 *
 * 项目管理员登记 MySQL / SSH 账号、分配给成员；被分配的成员（与本项目管理员）在执行或查看时向云端取凭据，取之前云端先落一条使用记录。
 * 凭据在云端加密存放，列表、活动、事件、报错里都不出现；只有取凭据接口（`POST /v2/ops-accounts/:accountId/credential`）回明文，
 * 而且只在 HTTPS 下提供（部署方显式放开 HTTP 除外，见 `OpsTransportDto`）。
 */

/** 账号类型：一期 MySQL 与 SSH，其他中间件逐步补充。 */
export const OPS_ACCOUNT_KINDS = ["mysql", "ssh"] as const;
export type OpsAccountKind = (typeof OPS_ACCOUNT_KINDS)[number];

/** 环境：决定确认方式（需求 D4），界面与确认卡上醒目显示。 */
export const OPS_ENVIRONMENTS = ["dev", "test", "prod"] as const;
export type OpsEnvironment = (typeof OPS_ENVIRONMENTS)[number];

/** MySQL 的加密连接：不要求 / 要求。 */
export const OPS_MYSQL_TLS_MODES = ["off", "required"] as const;
export type OpsMysqlTlsMode = (typeof OPS_MYSQL_TLS_MODES)[number];

/** SSH 认证方式：密码 / 私钥（可带口令）。 */
export const OPS_SSH_AUTH_METHODS = ["password", "privateKey"] as const;
export type OpsSshAuthMethod = (typeof OPS_SSH_AUTH_METHODS)[number];

/** 取凭据的用途：执行（工具调用）/ 查看（成员点「查看密码」）/ 测试连接。 */
export const OPS_CREDENTIAL_PURPOSES = ["execute", "reveal", "test"] as const;
export type OpsCredentialPurpose = (typeof OPS_CREDENTIAL_PURPOSES)[number];

/** 使用记录的动作，与取凭据的用途一致（没取凭据就被拒、没同意的执行也记为 execute）。 */
export const OPS_USAGE_ACTIONS = OPS_CREDENTIAL_PURPOSES;
export type OpsUsageAction = OpsCredentialPurpose;

/**
 * 使用记录的状态：`started` 已取凭据、还没补结果；`succeeded` 成功；`failed` 失败；`rejected` SuDuo 按规则拒绝（不在分配里、
 * 只读账号拒写、读语句判定不通过等）；`declined` 人没有同意。
 */
export const OPS_USAGE_STATUSES = ["started", "succeeded", "failed", "rejected", "declined"] as const;
export type OpsUsageStatus = (typeof OPS_USAGE_STATUSES)[number];

/** 执行结束后补上的终态（`PATCH /v2/ops-usage/:usageId`）。 */
export const OPS_USAGE_FINAL_STATUSES = ["succeeded", "failed", "rejected", "declined"] as const;
export type OpsUsageFinalStatus = (typeof OPS_USAGE_FINAL_STATUSES)[number];

/** 没有执行就结束的记录（`POST /v2/projects/:projectId/ops-usage`）：被拒、没同意、取凭据之前就失败了。 */
export const OPS_USAGE_UNEXECUTED_STATUSES = ["failed", "rejected", "declined"] as const;
export type OpsUsageUnexecutedStatus = (typeof OPS_USAGE_UNEXECUTED_STATUSES)[number];

export const OPS_ACCOUNT_NAME_MAX = 100;
export const OPS_ACCOUNT_NOTE_MAX = 2_000;
export const OPS_HOST_MAX = 255;
export const OPS_USERNAME_MAX = 255;
export const OPS_DATABASE_NAME_MAX = 64;
/** 密码、私钥口令的长度上限。 */
export const OPS_SECRET_TEXT_MAX = 1_024;
/** 私钥（PEM / OpenSSH / PuTTY 格式的全文）的长度上限。 */
export const OPS_PRIVATE_KEY_MAX = 16_384;
/** 使用记录里的语句或命令：超出的部分截掉（不拒绝）。 */
export const OPS_STATEMENT_MAX = 4_000;
/** 使用记录里的会话标题：超出的部分截掉。 */
export const OPS_SESSION_TITLE_MAX = 80;
/** 使用记录里的报错说明：超出的部分截掉。 */
export const OPS_USAGE_ERROR_MAX = 2_000;
/** 一个账号最多分配给几个人（一次 PUT 的人数上限）。 */
export const OPS_ASSIGNEES_MAX = 500;
/** 工具名（本机的会话工具，例如 `suduo_mysql_query`）。 */
export const OPS_TOOL_PATTERN = "^[a-z][a-z0-9_]{0,63}$";
/** SSH 服务器指纹：OpenSSH 的 `SHA256:<base64 无填充>`（32 字节摘要 = 43 个字符）。 */
export const OPS_HOST_KEY_FINGERPRINT_PATTERN = "^SHA256:[A-Za-z0-9+/]{43}$";
/** MySQL 服务器证书指纹：叶证书 DER 的 SHA-256，写法同 SSH 指纹（`SHA256:<base64 无填充>`）。 */
export const OPS_TLS_FINGERPRINT_PATTERN = OPS_HOST_KEY_FINGERPRINT_PATTERN;

// ───────────────────────────── 连接信息与凭据 ─────────────────────────────

/** MySQL 连接信息（不含凭据）。 */
export interface OpsMysqlConnection {
  host: string;
  port: number;
  username: string;
  /** 默认库；不设时不选库。 */
  database?: string;
  /** 加密连接：off = 不要求（官方客户端的 PREFERRED：先试 TLS，服务器不支持再用明文）；required = 要求（只加密）。两种都不校验证书链。 */
  tls: OpsMysqlTlsMode;
  /**
   * 固定的服务器证书指纹（可选；需求 D10 延伸到 MySQL）：服务器叶证书 DER 的 SHA-256，`SHA256:<base64 无填充>`。
   * 设了就核对：不符时在发出任何认证数据之前断开；设了也就只走加密连接（服务器不提供 TLS 时不连，不退回明文）。
   * 管理员「测试连接」时取得（测试结果的 `tlsFingerprint`），也可以手动填。没开 TLS 的库没有证书可固定，留空。
   */
  tlsFingerprint?: string;
}

/** SSH 连接信息（不含凭据）。没有服务器指纹时本机不连（需求 D10、R11）。 */
export interface OpsSshConnection {
  host: string;
  port: number;
  username: string;
  auth: OpsSshAuthMethod;
  /** `SHA256:<base64 无填充>`；管理员「测试连接」时取得，也可以手动粘贴。 */
  hostKeyFingerprint?: string;
}

export type OpsConnection = OpsMysqlConnection | OpsSshConnection;

/** MySQL 凭据。 */
export interface OpsMysqlSecret {
  password: string;
}

/** SSH 凭据：认证方式为 password 时给密码，为 privateKey 时给私钥（可带口令）。 */
export type OpsSshSecret = { password: string } | { privateKey: string; passphrase?: string };

export type OpsSecret = OpsMysqlSecret | OpsSshSecret;

// ───────────────────────────── 账号 ─────────────────────────────

/**
 * 一位被分配者与当前这版凭据到过他电脑上的统计（只有管理员看得到，需求 4.2「收回告知」）。
 * 只算真的给出了凭据的（账号还没填凭据时的查看不算）；改过密码后从 0 算起（之前拿到的旧密码已经没用了）。
 */
export interface OpsAccountAssigneeDto {
  user: UserSummaryDto;
  assignedBy: UserSummaryDto;
  assignedAt: string;
  /** 他点「查看密码」的次数。 */
  revealCount: number;
  lastRevealedAt: string | null;
  /** 他取凭据执行或测试连接的次数（凭据同样到过他的电脑，只是没显示出来）。 */
  useCount: number;
  lastUsedAt: string | null;
}

interface OpsAccountFields {
  id: string;
  projectId: string;
  name: string;
  note: string;
  environment: OpsEnvironment;
  /** 只对 MySQL 有意义：勾选后只能用查询工具（需求 D5）。SSH 恒为 false。 */
  readOnly: boolean;
  /** 填过凭据（凭据本身从不返回）。 */
  secretSet: boolean;
  /**
   * 填过凭据，但服务器现在的密钥解不开（更换过 `REQUIREMENTS_AUTH_SECRET` 且没配专用密钥等）：管理员需要重新填写密码。
   * 只看密文里的密钥指纹、不解密（列表不为每个账号解一次）；密文损坏这类要解密才知道的，取凭据时才发现。
   * 取凭据时为 409 `OPS_SECRET_UNREADABLE`（`details.reason` 区分 `key_changed` / `corrupted`）。
   */
  secretUnreadable: boolean;
  /** 凭据第几版：每改一次 +1，没填过为 0。 */
  secretVersion: number;
  createdBy: UserSummaryDto;
  updatedBy: UserSummaryDto;
  createdAt: string;
  updatedAt: string;
  /** 分配给谁（含查看统计）。只有管理员的列表带；成员的列表只含分配给自己的账号、不带这一项。 */
  assignees?: OpsAccountAssigneeDto[];
}

export type OpsAccountDto =
  | (OpsAccountFields & { kind: "mysql"; connection: OpsMysqlConnection })
  | (OpsAccountFields & { kind: "ssh"; connection: OpsSshConnection });

/** `GET /v2/projects/:projectId/ops-accounts`：管理员看全部（带分配与查看统计），成员只看分配给自己的；按名称排序。 */
export interface ListOpsAccountsResponse {
  items: OpsAccountDto[];
}

interface CreateOpsAccountFields {
  name: string;
  note?: string;
  environment: OpsEnvironment;
  /** 只对 MySQL 有意义；SSH 传 true 是参数错误。缺省 false。 */
  readOnly?: boolean;
}

/**
 * `POST /v2/projects/:projectId/ops-accounts`（管理员）→ 201 `OpsAccountDto`（管理员视角）。
 * 带 `secret` 时要 HTTPS（403 `OPS_INSECURE_TRANSPORT`）；可以先不带凭据登记，之后再补。
 */
export type CreateOpsAccountRequest =
  | (CreateOpsAccountFields & { kind: "mysql"; connection: OpsMysqlConnection; secret?: OpsMysqlSecret })
  | (CreateOpsAccountFields & { kind: "ssh"; connection: OpsSshConnection; secret?: OpsSshSecret });

/**
 * `PATCH /v2/ops-accounts/:accountId`（管理员）→ `OpsAccountDto`。至少一项；类型不能改（换类型请新建）。
 * `connection` 整份替换、按类型校验；`secret` 不给表示不改，给了要 HTTPS。SSH 换认证方式时必须同时给新的凭据。
 * 并发时后写生效，不做版本校验（ADR-0004）。
 */
export interface UpdateOpsAccountRequest {
  name?: string;
  note?: string;
  environment?: OpsEnvironment;
  readOnly?: boolean;
  connection?: OpsConnection;
  secret?: OpsSecret;
}

/*
 * `DELETE /v2/ops-accounts/:accountId`（管理员）→ 204。软删除：账号不再出现、不能再取凭据（404 `OPS_ACCOUNT_NOT_FOUND`），
 * 云端存的凭据随即抹掉，分配一并取消；使用记录保留（还能显示账号名）。
 */

/**
 * `PUT /v2/ops-accounts/:accountId/assignments`（管理员）→ `PutOpsAccountAssignmentsResponse`。整份替换分配给谁；
 * 只分给项目成员（含管理员自己）：不在项目里的人跳过、不拒绝（ADR-0004，同拉人进讨论），列在 `skippedUserIds` 里，界面据此告知。
 */
export interface PutOpsAccountAssignmentsRequest {
  userIds: string[];
}

export type PutOpsAccountAssignmentsResponse = OpsAccountDto & {
  /** 不是这个项目成员、因而没有分配的人（按请求里的写法去重、规整成小写）。 */
  skippedUserIds: string[];
};

// ───────────────────────────── 取凭据与使用记录 ─────────────────────────────

/** 使用记录里的会话（标题截 80 字）。 */
export interface OpsUsageSession {
  localSessionId: string;
  title: string;
  /** Agent 种类，例如 `codex`、`claude-code`。 */
  agent: string;
  requirementNumber?: number;
  externalItemId?: string;
}

/**
 * `POST /v2/ops-accounts/:accountId/credential`（被分配者或本项目管理员，HTTPS）→ `OpsCredentialResponse`。
 * 云端先写一条使用记录再解密返回（技术设计 K14）：`execute` 记 `started`（执行后由本机 `PATCH /v2/ops-usage/:usageId` 补结果），
 * `reveal`、`test` 直接记成功。`execute` 必须带 `tool` 与 `statement`（语句或命令，超过 4000 字截断后记录）。
 * 不是 HTTPS 403 `OPS_INSECURE_TRANSPORT`；没分配给请求人 404 `OPS_NOT_ASSIGNED`；服务器密钥解不开 409 `OPS_SECRET_UNREADABLE`。
 */
export interface OpsCredentialRequest {
  purpose: OpsCredentialPurpose;
  tool?: string;
  statement?: string;
  session?: OpsUsageSession;
}

interface OpsCredentialFields {
  usageId: string;
  accountId: string;
  name: string;
  environment: OpsEnvironment;
  readOnly: boolean;
  secretVersion: number;
}

/** 凭据明文：只在内存里用，用完即丢（R4）。账号还没填凭据时 `secret` 为 null。 */
export type OpsCredentialResponse =
  | (OpsCredentialFields & { kind: "mysql"; connection: OpsMysqlConnection; secret: OpsMysqlSecret | null })
  | (OpsCredentialFields & { kind: "ssh"; connection: OpsSshConnection; secret: OpsSshSecret | null });

export interface OpsUsageAccountSummary {
  id: string;
  name: string;
  kind: OpsAccountKind;
  environment: OpsEnvironment;
  /** 账号已删除（使用记录保留）。 */
  deleted: boolean;
}

/** 一条使用记录（不含查询结果与命令输出，需求 D7）。 */
export interface OpsUsageRecordDto {
  id: string;
  projectId: string;
  account: OpsUsageAccountSummary;
  user: UserSummaryDto;
  action: OpsUsageAction;
  tool: string | null;
  statement: string | null;
  session: OpsUsageSession | null;
  status: OpsUsageStatus;
  /** 取凭据时给出的是第几版凭据；没取凭据（被拒、未同意）或账号还没填凭据的记录为 null。 */
  secretVersion: number | null;
  durationMs: number | null;
  rowCount: number | null;
  affectedRows: number | null;
  exitCode: number | null;
  error: string | null;
  createdAt: string;
  /** `started` 时为 null。 */
  finishedAt: string | null;
}

/**
 * `GET /v2/projects/:projectId/ops-usage`（成员）：管理员看本项目全部，可按账号、成员筛选；成员只看自己的。
 * 新的在前，游标分页（同其他列表的 `cursor` / `nextCursor`）。
 */
export interface ListOpsUsageQuery extends RequirementsCursorQuery {
  accountId?: string;
  userId?: string;
}

export type ListOpsUsageResponse = RequirementsCursorPage<OpsUsageRecordDto>;

/**
 * `POST /v2/projects/:projectId/ops-usage`（成员）→ 201 `OpsUsageRecordDto`：记一条请求人自己的、没有执行的记录
 * （未同意、被拒、只读账号拒写、读语句判定不通过、取凭据之前就失败）。账号要属于这个项目（已删除的也行）。
 */
export interface RecordOpsUsageRequest {
  accountId: string;
  tool: string;
  statement?: string;
  session?: OpsUsageSession;
  status: OpsUsageUnexecutedStatus;
  durationMs?: number;
  error?: string;
}

/**
 * `PATCH /v2/ops-usage/:usageId`（记录的主人）→ `FinishOpsUsageResponse`：把 `started` 的记录补成终态，只改结果字段。
 * 只认记录的主人、不要求仍是项目成员（取了凭据之后被移出项目的人也能把执行结果补上）；不是自己的记录 404（与不存在相同）。已经是终态的记录不改写（记录是给管理员看的凭证，补过就不再改），
 * 照常 200 回原记录并带 `alreadyFinished: true`（ADR-0004：告知代替拒绝；本机重试补结果也不会报错）。
 */
export interface FinishOpsUsageRequest {
  status: OpsUsageFinalStatus;
  durationMs?: number;
  rowCount?: number;
  affectedRows?: number;
  exitCode?: number;
  error?: string;
}

export type FinishOpsUsageResponse = OpsUsageRecordDto & {
  /** 这条记录之前已经补过结果：这次的请求没有改动它，回的是原记录。 */
  alreadyFinished: boolean;
};

/**
 * `GET /v2/ops/transport`（登录即可）：云端看到的这条连接是不是加密链路，以及部署方是否显式放开了明文 HTTP。
 * 涉及凭据的接口在 `secure || allowHttp` 时才可用；`!secure && allowHttp` 时界面要持续警示「运维账号经明文 HTTP 传输」。
 * 判定：连接本身是 TLS；或 `X-Forwarded-Proto`（或 `Forwarded` 的 proto）首个值为 https。本机直连 127.0.0.1 不算
 * （同机的明文中转看起来一样），本地开发与测试由 `REQUIREMENTS_OPS_ALLOW_HTTP=true` 显式放开。
 */
export interface OpsTransportDto {
  secure: boolean;
  allowHttp: boolean;
}

// ───────────────────────────── 活动 ─────────────────────────────

/**
 * 运维账号的审计动作（resource_type = ops_account，resource_id = 账号 id）。快照里从不含凭据。
 * 同成员变动，暂不并入 `AUDIT_ACTIONS`（前端穷举文案表）：`GET /v2/audit` 默认不返回它们，带 `resourceType=ops_account` 时
 * 只返回它们，而且只给这个项目的管理员（成员看不到没分配给自己的账号）。
 */
export const OPS_ACCOUNT_AUDIT_ACTIONS = [
  "ops_account.created",
  "ops_account.updated",
  "ops_account.secret_changed",
  "ops_account.deleted",
  "ops_account.assigned",
  "ops_account.unassigned",
] as const;

export type OpsAccountAuditAction = (typeof OPS_ACCOUNT_AUDIT_ACTIONS)[number];

/** created（after）/ updated（before、after）/ deleted（before）的快照。 */
export interface OpsAccountAuditSnapshot {
  accountId: string;
  kind: OpsAccountKind;
  name: string;
  note: string;
  environment: OpsEnvironment;
  readOnly: boolean;
  connection: OpsConnection;
  secretSet: boolean;
}

/** secret_changed 的前后：只有版本号。 */
export interface OpsSecretAuditSnapshot {
  accountId: string;
  accountName: string;
  secretVersion: number;
}

/**
 * assigned（after）/ unassigned（before）的快照。成员离开项目时自动取消的分配，`reason` 为 `member_left_project`
 * （操作人是移除他的人，退出时是他自己）。
 */
export interface OpsAssignmentAuditSnapshot {
  accountId: string;
  accountName: string;
  userId: string;
  displayName: string;
  reason?: "member_left_project";
}

/** `GET /v2/audit?resourceType=ops_account` 返回的条目。 */
export interface OpsAccountAuditEntryDto extends Omit<AuditEntryDto, "action" | "resourceType"> {
  resourceType: "ops_account";
  action: OpsAccountAuditAction;
}

// ───────────────────────────── 校验（云端与界面共用） ─────────────────────────────

export interface OpsValidationIssue {
  /** 出问题的字段，例如 `connection.port`、`secret.privateKey`。说明里从不带凭据的值。 */
  path: string;
  message: string;
}

export type OpsValidation<T> = { ok: true; value: T } | { ok: false; issues: OpsValidationIssue[] };

const HOST_PATTERN = /^[A-Za-z0-9._:%[\]-]+$/u;
const FINGERPRINT_PATTERN = new RegExp(OPS_HOST_KEY_FINGERPRINT_PATTERN, "u");
// 控制字符（含换行）不能出现在用户名、库名里。
// eslint-disable-next-line no-control-regex -- 就是要匹配控制字符
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;
const PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|^PuTTY-User-Key-File-/mu;

/**
 * 按类型校验连接信息，返回规整后的值（只含这个类型认得的字段、可选项为空时去掉、指纹去掉末尾的 `=`）。
 * 不认得的字段一律报错：免得把密码之类误放进连接信息里明文存下。
 */
export function validateOpsConnection(kind: OpsAccountKind, value: unknown): OpsValidation<OpsConnection> {
  const issues: OpsValidationIssue[] = [];
  if (!isPlainObject(value)) return { ok: false, issues: [{ path: "connection", message: "must be an object" }] };
  const allowed = kind === "mysql" ? ["host", "port", "username", "database", "tls", "tlsFingerprint"] : ["host", "port", "username", "auth", "hostKeyFingerprint"];
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) issues.push({ path: `connection.${key}`, message: `is not a ${kind} connection field` });
  }
  const host = value["host"];
  if (typeof host !== "string" || host.length === 0 || host.length > OPS_HOST_MAX || !HOST_PATTERN.test(host)) {
    issues.push({ path: "connection.host", message: "must be a host name or IP address" });
  }
  const port = value["port"];
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) {
    issues.push({ path: "connection.port", message: "must be an integer between 1 and 65535" });
  }
  const username = value["username"];
  if (typeof username !== "string" || username.length === 0 || username.length > OPS_USERNAME_MAX || CONTROL_CHARACTERS.test(username)) {
    issues.push({ path: "connection.username", message: `must be 1 to ${String(OPS_USERNAME_MAX)} characters without control characters` });
  }
  if (kind === "mysql") {
    const database = optionalText(value["database"]);
    if (database !== undefined && (typeof database !== "string" || database.length > OPS_DATABASE_NAME_MAX || CONTROL_CHARACTERS.test(database))) {
      issues.push({ path: "connection.database", message: `must be at most ${String(OPS_DATABASE_NAME_MAX)} characters without control characters` });
    }
    const tls = value["tls"];
    if (!OPS_MYSQL_TLS_MODES.includes(tls as OpsMysqlTlsMode)) issues.push({ path: "connection.tls", message: "must be off or required" });
    const rawTlsFingerprint = optionalText(value["tlsFingerprint"]);
    const tlsFingerprint = typeof rawTlsFingerprint === "string" ? rawTlsFingerprint.trim().replace(/=+$/u, "") : rawTlsFingerprint;
    if (tlsFingerprint !== undefined && (typeof tlsFingerprint !== "string" || !FINGERPRINT_PATTERN.test(tlsFingerprint))) {
      issues.push({ path: "connection.tlsFingerprint", message: "must look like SHA256:<base64> (SHA-256 of the server certificate)" });
    }
    if (issues.length > 0) return { ok: false, issues };
    return {
      ok: true,
      value: {
        host: host as string,
        port: port as number,
        username: username as string,
        ...(typeof database === "string" ? { database } : {}),
        tls: tls as OpsMysqlTlsMode,
        ...(typeof tlsFingerprint === "string" ? { tlsFingerprint } : {}),
      },
    };
  }
  const auth = value["auth"];
  if (!OPS_SSH_AUTH_METHODS.includes(auth as OpsSshAuthMethod)) issues.push({ path: "connection.auth", message: "must be password or privateKey" });
  const rawFingerprint = optionalText(value["hostKeyFingerprint"]);
  const fingerprint = typeof rawFingerprint === "string" ? rawFingerprint.replace(/=+$/u, "") : rawFingerprint;
  if (fingerprint !== undefined && (typeof fingerprint !== "string" || !FINGERPRINT_PATTERN.test(fingerprint))) {
    issues.push({ path: "connection.hostKeyFingerprint", message: "must look like SHA256:<base64> as printed by OpenSSH" });
  }
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    value: {
      host: host as string,
      port: port as number,
      username: username as string,
      auth: auth as OpsSshAuthMethod,
      ...(typeof fingerprint === "string" ? { hostKeyFingerprint: fingerprint } : {}),
    },
  };
}

/** 按类型与认证方式校验凭据，返回规整后的值（空口令去掉）。说明里不带凭据的值。 */
export function validateOpsSecret(kind: OpsAccountKind, connection: OpsConnection, value: unknown): OpsValidation<OpsSecret> {
  if (!isPlainObject(value)) return { ok: false, issues: [{ path: "secret", message: "must be an object" }] };
  const issues: OpsValidationIssue[] = [];
  const usesPrivateKey = kind === "ssh" && (connection as OpsSshConnection).auth === "privateKey";
  const allowed = usesPrivateKey ? ["privateKey", "passphrase"] : ["password"];
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      issues.push({ path: `secret.${key}`, message: usesPrivateKey ? "private key accounts take privateKey and passphrase" : "this account takes a password" });
    }
  }
  if (!usesPrivateKey) {
    const password = value["password"];
    // MySQL 允许空密码；SSH 密码登录要有密码。
    const minimum = kind === "mysql" ? 0 : 1;
    if (typeof password !== "string" || password.length < minimum || password.length > OPS_SECRET_TEXT_MAX) {
      issues.push({ path: "secret.password", message: `must be ${String(minimum)} to ${String(OPS_SECRET_TEXT_MAX)} characters` });
    }
    return issues.length > 0 ? { ok: false, issues } : { ok: true, value: { password: password as string } };
  }
  const privateKey = value["privateKey"];
  if (typeof privateKey !== "string" || privateKey.length === 0 || privateKey.length > OPS_PRIVATE_KEY_MAX || !PRIVATE_KEY_PATTERN.test(privateKey)) {
    issues.push({ path: "secret.privateKey", message: "must be a private key (PEM, OpenSSH or PuTTY format), not a public key" });
  }
  const passphrase = optionalText(value["passphrase"]);
  if (passphrase !== undefined && (typeof passphrase !== "string" || passphrase.length > OPS_SECRET_TEXT_MAX)) {
    issues.push({ path: "secret.passphrase", message: `must be at most ${String(OPS_SECRET_TEXT_MAX)} characters` });
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: { privateKey: privateKey as string, ...(typeof passphrase === "string" ? { passphrase } : {}) } };
}

/** 截到 `maximum` 个字符（按码点，不把一个字拆成两半）。 */
export function truncateOpsText(text: string, maximum: number): string {
  if (text.length <= maximum) return text;
  return Array.from(text).slice(0, maximum).join("");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 可选文字：没给、null、空串都当作没有。 */
function optionalText(value: unknown): unknown {
  return value === undefined || value === null || value === "" ? undefined : value;
}
