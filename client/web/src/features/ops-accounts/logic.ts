import {
  OPS_ACCOUNT_NAME_MAX,
  OPS_ACCOUNT_NOTE_MAX,
  validateOpsConnection,
  validateOpsSecret,
  type CreateOpsAccountRequest,
  type OpsAccountAssigneeDto,
  type OpsAccountDto,
  type OpsAccountKind,
  type OpsConnection,
  type OpsEnvironment,
  type OpsMysqlConnection,
  type OpsMysqlSecret,
  type OpsMysqlTlsMode,
  type OpsSecret,
  type OpsSshAuthMethod,
  type OpsSshConnection,
  type OpsSshSecret,
  type OpsTransportDto,
  type OpsValidationIssue,
  type UpdateOpsAccountRequest,
} from "@suduo/cloud-contracts";
import type { Messages } from "../../i18n/messages/index.js";

/**
 * 运维账号界面的纯逻辑（团队运维账号 4.1–4.5；技术设计 4.5、6.2、K13）：表单草稿、按类型的校验（复用契约里的
 * `validateOpsConnection` / `validateOpsSecret`，与云端同一套规则）、新建与修改的请求体（密码留空 = 不改）、目标的写法、
 * 收回告知、传输三态、确认卡上被省略的长语句。
 */

export const OPS_DEFAULT_PORTS: Readonly<Record<OpsAccountKind, number>> = { mysql: 3306, ssh: 22 };

/** 表单草稿：所有字段都是界面上的原样文字；凭据字段在修改时为空 = 不改。 */
export interface OpsDraft {
  kind: OpsAccountKind;
  name: string;
  note: string;
  /** 新建时不预选（环境决定确认方式，要管理员自己选）。 */
  environment: OpsEnvironment | "";
  host: string;
  port: string;
  username: string;
  database: string;
  tls: OpsMysqlTlsMode;
  readOnly: boolean;
  auth: OpsSshAuthMethod;
  fingerprint: string;
  password: string;
  privateKey: string;
  passphrase: string;
}

export type OpsDraftField =
  | "name"
  | "note"
  | "environment"
  | "host"
  | "port"
  | "username"
  | "database"
  | "fingerprint"
  | "password"
  | "privateKey"
  | "passphrase";

export type OpsDraftErrors = Partial<Record<OpsDraftField, string>>;

type FormText = Messages["opsAccounts"]["form"];

export function emptyOpsDraft(kind: OpsAccountKind = "mysql"): OpsDraft {
  return {
    kind,
    name: "",
    note: "",
    environment: "",
    host: "",
    port: String(OPS_DEFAULT_PORTS[kind]),
    username: "",
    database: "",
    tls: "off",
    readOnly: false,
    auth: "password",
    fingerprint: "",
    password: "",
    privateKey: "",
    passphrase: "",
  };
}

/** 修改时的初始草稿：连接信息照账号填，凭据一律空（留空表示不改）。 */
export function opsDraftFrom(account: OpsAccountDto): OpsDraft {
  const base = emptyOpsDraft(account.kind);
  const connection = account.connection;
  const common = {
    ...base,
    name: account.name,
    note: account.note,
    environment: account.environment,
    host: connection.host,
    port: String(connection.port),
    username: connection.username,
  };
  if (account.kind === "mysql") {
    return { ...common, database: account.connection.database ?? "", tls: account.connection.tls, readOnly: account.readOnly };
  }
  return { ...common, auth: account.connection.auth, fingerprint: account.connection.hostKeyFingerprint ?? "" };
}

/** 新建时换类型：端口还是上一种的默认值（或空）就换成新类型的默认值；SSH 没有「只读」。 */
export function switchOpsKind(draft: OpsDraft, kind: OpsAccountKind): OpsDraft {
  if (draft.kind === kind) return draft;
  const port = draft.port.trim() === "" || draft.port.trim() === String(OPS_DEFAULT_PORTS[draft.kind]) ? String(OPS_DEFAULT_PORTS[kind]) : draft.port;
  return { ...draft, kind, port, readOnly: kind === "mysql" ? draft.readOnly : false };
}

export function opsDraftsEqual(left: OpsDraft, right: OpsDraft): boolean {
  return (Object.keys(left) as Array<keyof OpsDraft>).every((key) => left[key] === right[key]);
}

/** 草稿里的连接信息（还没校验）：端口转成数字，可选项为空时去掉。 */
function rawConnection(draft: OpsDraft): Record<string, unknown> {
  const port = draft.port.trim() === "" ? Number.NaN : Number(draft.port.trim());
  const common = { host: draft.host.trim(), port, username: draft.username.trim() };
  if (draft.kind === "mysql") {
    return { ...common, ...(draft.database.trim() === "" ? {} : { database: draft.database.trim() }), tls: draft.tls };
  }
  return { ...common, auth: draft.auth, ...(draft.fingerprint.trim() === "" ? {} : { hostKeyFingerprint: draft.fingerprint.trim() }) };
}

const CONNECTION_FIELDS: Readonly<Record<string, OpsDraftField>> = {
  "connection.host": "host",
  "connection.port": "port",
  "connection.username": "username",
  "connection.database": "database",
  "connection.hostKeyFingerprint": "fingerprint",
};

function connectionErrors(issues: readonly OpsValidationIssue[], text: FormText): OpsDraftErrors {
  const errors: OpsDraftErrors = {};
  for (const issue of issues) {
    const field = CONNECTION_FIELDS[issue.path];
    if (field === undefined || errors[field] !== undefined) continue;
    errors[field] = field === "fingerprint" ? text.errors.fingerprint : text.errors[field as "host" | "port" | "username" | "database"];
  }
  return errors;
}

/** 按类型校验并规整草稿里的连接信息（与云端同一个校验函数）。 */
export function opsDraftConnection(draft: OpsDraft, text: FormText): { ok: true; value: OpsConnection } | { ok: false; errors: OpsDraftErrors } {
  const result = validateOpsConnection(draft.kind, rawConnection(draft));
  if (result.ok) return { ok: true, value: result.value };
  return { ok: false, errors: connectionErrors(result.issues, text) };
}

/** 草稿里填了凭据吗（修改时没填 = 不改）。 */
export function opsDraftHasSecret(draft: OpsDraft): boolean {
  if (draft.kind === "ssh" && draft.auth === "privateKey") return draft.privateKey !== "" || draft.passphrase !== "";
  return draft.password !== "";
}

/** 草稿里的凭据：没填为 undefined；填了就按类型与认证方式校验（凭据的值不做任何修剪）。 */
export function opsDraftSecret(
  draft: OpsDraft,
  connection: OpsConnection,
  text: FormText,
): { ok: true; value: OpsSecret | undefined } | { ok: false; errors: OpsDraftErrors } {
  if (!opsDraftHasSecret(draft)) return { ok: true, value: undefined };
  const usesKey = draft.kind === "ssh" && draft.auth === "privateKey";
  // 换口令也得一起给私钥：凭据整份替换。
  if (usesKey && draft.privateKey === "") return { ok: false, errors: { privateKey: text.errors.privateKey } };
  const raw = usesKey ? { privateKey: draft.privateKey, ...(draft.passphrase === "" ? {} : { passphrase: draft.passphrase }) } : { password: draft.password };
  const result = validateOpsSecret(draft.kind, connection, raw);
  if (result.ok) return { ok: true, value: result.value };
  const errors: OpsDraftErrors = {};
  for (const issue of result.issues) {
    if (issue.path === "secret.privateKey") errors.privateKey = text.errors.privateKey;
    else if (issue.path === "secret.passphrase") errors.passphrase = text.tooLong(1_024);
    else if (issue.path === "secret.password") errors.password = draft.password.length > 1_024 ? text.tooLong(1_024) : text.errors.password;
    else errors[usesKey ? "privateKey" : "password"] = text.errors.secret;
  }
  return { ok: false, errors };
}

function commonErrors(draft: OpsDraft, text: FormText): OpsDraftErrors {
  const errors: OpsDraftErrors = {};
  const name = draft.name.trim();
  if (name === "") errors.name = text.nameRequired;
  else if (Array.from(name).length > OPS_ACCOUNT_NAME_MAX) errors.name = text.tooLong(OPS_ACCOUNT_NAME_MAX);
  if (Array.from(draft.note.trim()).length > OPS_ACCOUNT_NOTE_MAX) errors.note = text.tooLong(OPS_ACCOUNT_NOTE_MAX);
  if (draft.environment === "") errors.environment = text.environmentRequired;
  return errors;
}

export type OpsSavePlan =
  | { kind: "invalid"; errors: OpsDraftErrors }
  | { kind: "create"; body: CreateOpsAccountRequest }
  | { kind: "update"; body: UpdateOpsAccountRequest }
  | { kind: "unchanged" };

/** 规整账号现有的连接信息（比较有没有改时用；旧数据里多余的空字段不算改动）。 */
function normalizedConnection(account: OpsAccountDto): OpsConnection {
  const result = validateOpsConnection(account.kind, account.connection);
  return result.ok ? result.value : account.connection;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * 保存：新建给完整的请求体（凭据可以不填，之后再补）；修改只给改了的项——连接信息整份替换、凭据留空不改。
 * SSH 已有凭据时换认证方式要同时给新凭据（云端同样要求，这里先说清楚，免得保存后才报错）。
 */
export function planOpsSave(draft: OpsDraft, existing: OpsAccountDto | null, text: FormText): OpsSavePlan {
  const errors: OpsDraftErrors = commonErrors(draft, text);
  const connection = opsDraftConnection(draft, text);
  if (!connection.ok) Object.assign(errors, connection.errors);
  const secret = connection.ok ? opsDraftSecret(draft, connection.value, text) : null;
  if (secret !== null && !secret.ok) Object.assign(errors, secret.errors);
  if (
    existing !== null &&
    existing.kind === "ssh" &&
    draft.kind === "ssh" &&
    existing.secretSet &&
    existing.connection.auth !== draft.auth &&
    !opsDraftHasSecret(draft)
  ) {
    errors[draft.auth === "privateKey" ? "privateKey" : "password"] = text.authChangeNeedsSecret;
  }
  if (Object.keys(errors).length > 0 || !connection.ok || secret === null || !secret.ok) return { kind: "invalid", errors };
  const environment = draft.environment as OpsEnvironment;
  const name = draft.name.trim();
  const note = draft.note.trim();
  if (existing === null) {
    const common = { name, ...(note === "" ? {} : { note }), environment };
    const body: CreateOpsAccountRequest =
      draft.kind === "mysql"
        ? {
            ...common,
            kind: "mysql",
            readOnly: draft.readOnly,
            connection: connection.value as OpsMysqlConnection,
            ...(secret.value === undefined ? {} : { secret: secret.value as OpsMysqlSecret }),
          }
        : {
            ...common,
            kind: "ssh",
            connection: connection.value as OpsSshConnection,
            ...(secret.value === undefined ? {} : { secret: secret.value as OpsSshSecret }),
          };
    return { kind: "create", body };
  }
  const body: UpdateOpsAccountRequest = {};
  if (name !== existing.name) body.name = name;
  if (note !== existing.note) body.note = note;
  if (environment !== existing.environment) body.environment = environment;
  if (existing.kind === "mysql" && draft.readOnly !== existing.readOnly) body.readOnly = draft.readOnly;
  if (!sameJson(connection.value, normalizedConnection(existing))) body.connection = connection.value;
  if (secret.value !== undefined) body.secret = secret.value;
  return Object.keys(body).length === 0 ? { kind: "unchanged" } : { kind: "update", body };
}

/**
 * 账号的目标写法：MySQL `用户@主机[:端口][/库]`，SSH `用户@主机[:端口]`；默认端口不写（与需求草图「10.0.1.20/order」一致）。
 */
export function opsTargetLabel(kind: OpsAccountKind, target: { host: string; port: number; username: string; database?: string | null }): string {
  const host = target.host.includes(":") && !target.host.startsWith("[") ? `[${target.host}]` : target.host;
  const port = target.port === OPS_DEFAULT_PORTS[kind] ? "" : `:${String(target.port)}`;
  const database = kind === "mysql" && target.database !== undefined && target.database !== null && target.database !== "" ? `/${target.database}` : "";
  return `${target.username}@${host}${port}${database}`;
}

/** 这个人最近一次拿到当前这版密码（查看或取用）的时间；从没拿到过为 null。 */
export function lastTouchedAt(assignee: Pick<OpsAccountAssigneeDto, "lastRevealedAt" | "lastUsedAt">): string | null {
  const times = [assignee.lastRevealedAt, assignee.lastUsedAt].filter((value): value is string => value !== null);
  if (times.length === 0) return null;
  return times.reduce((latest, value) => (Date.parse(value) > Date.parse(latest) ? value : latest));
}

/** 当前这版密码到过他电脑上吗（查看或取用过；需求 4.2「收回告知」）。 */
export function touchedSecret(assignee: Pick<OpsAccountAssigneeDto, "revealCount" | "useCount">): boolean {
  return assignee.revealCount > 0 || assignee.useCount > 0;
}

/** 取消分配：原来有、现在没勾的人里，密码到过他电脑上的。 */
export function unassignNotices(account: OpsAccountDto, selected: ReadonlySet<string>): OpsAccountAssigneeDto[] {
  return (account.assignees ?? []).filter((assignee) => !selected.has(assignee.user.id) && touchedSecret(assignee));
}

/** 移出成员：他在哪些账号上拿到过当前这版密码。 */
export function memberSecretExposure(accounts: readonly OpsAccountDto[], userId: string): Array<{ account: OpsAccountDto; assignee: OpsAccountAssigneeDto }> {
  return accounts.flatMap((account) => {
    const assignee = account.assignees?.find((item) => item.user.id === userId);
    return assignee !== undefined && touchedSecret(assignee) ? [{ account, assignee }] : [];
  });
}

/**
 * 传输三态（技术设计 K13）：secure = 加密链路；http = 明文但部署方显式放开（持续警示）；blocked = 明文且没放开
 * （涉及凭据的字段与查看密码置灰）；unknown = 还没取到或取不到（不置灰，以云端的实际回应为准）。
 */
export type OpsTransportState = "secure" | "http" | "blocked" | "unknown";

export function opsTransportState(transport: OpsTransportDto | null | undefined): OpsTransportState {
  if (transport === null || transport === undefined) return "unknown";
  if (transport.secure) return "secure";
  return transport.allowHttp ? "http" : "blocked";
}

/**
 * 确认卡上太长的语句只有开头与结尾（本机服务在中间放 `\n…[省略字数]…\n`，见 client/server 的 cardStatement）：拆回三段。
 * 没有标记（或没标 statementClipped）为 null。
 */
export function splitClippedStatement(statement: string): { head: string; tail: string; omitted: number } | null {
  const match = /\n…\[(\d+)\]…\n/u.exec(statement);
  if (match === null) return null;
  return { head: statement.slice(0, match.index), tail: statement.slice(match.index + match[0].length), omitted: Number(match[1]) };
}
