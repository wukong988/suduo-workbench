import { createHash } from "node:crypto";
import { TLSSocket } from "node:tls";
import { createConnection, type Connection, type ConnectionOptions, type FieldPacket } from "mysql2";
import { OpsExecError, scrub, toOpsError } from "./ops-errors.js";

/**
 * MySQL 执行器（团队运维账号 4.4；技术设计 K19、K20、K23）：每次调用一条新连接，用完就断，凭据只在这一次调用的参数里。
 * - 查询：`SET SESSION MAX_EXECUTION_TIME`（不支持的服务器忽略）→ `START TRANSACTION READ ONLY` → 流式读结果，
 *   到行数 / 总长上限即停止并断开 → `ROLLBACK`；
 * - 执行：直接执行（自动提交），返回影响行数与警告；万一返回了结果集也按查询的上限读；
 * - 都关掉多语句（驱动默认）与 LOCAL INFILE（不让服务器读这台电脑上的文件）。
 * - 加密连接按官方客户端的语义：「不要求」= PREFERRED（先试 TLS、服务器不支持再退回明文）；「要求」= REQUIRED（只要求加密）。
 *   两种都不校验证书（同官方客户端这两档）。
 * - 认证加固（依据 ADR-0004「凭据泄露不可逆」，与官方客户端默认一致）：不用 `mysql_clear_password`（明文发密码）；
 *   明文连接上不向服务器取公钥来加密密码（caching_sha2_password 的完整认证、sha256_password）——冒充的服务器给一把自己的公钥
 *   就能拿到密码。服务器要完整认证而连接没加密时报「需要加密连接」（归入认证类错误）。
 * - 本机计时到点时先用另一条连接 `KILL QUERY` 那条语句（尽力而为），再断开。
 */

export interface MysqlTarget {
  host: string;
  port: number;
  username: string;
  password: string;
  database?: string;
  tls: "off" | "required";
  /** 固定的服务器证书指纹（`SHA256:…`）：设了就只走 TLS，并在发出认证数据之前核对（不符就断开）。 */
  tlsFingerprint?: string | null;
}

export interface MysqlLimits {
  /** 连接超时（毫秒），默认 10 秒。 */
  connectTimeoutMs?: number;
  /** 本机最长等多久（毫秒）：查询默认 30 秒（另有服务器端 MAX_EXECUTION_TIME），执行默认 60 秒。 */
  timeoutMs?: number;
  /** 最多读几行。 */
  maxRows?: number;
  /** 单元格最多多少字。 */
  cellMax?: number;
  /** 结果总长（按 UTF-8 字节估算）上限。 */
  totalBytes?: number;
  signal?: AbortSignal;
}

/** 渲染后的单元格：字符串、数字或 NULL。 */
export type MysqlCell = string | number | null;

export interface MysqlRows {
  columns: string[];
  rows: MysqlCell[][];
  /** 因为行数、总长上限没读完（停止读取并断开了）。 */
  truncatedRows: boolean;
  truncatedBytes: boolean;
  /** 有单元格超过了单元格上限、被截断。 */
  truncatedCells: boolean;
}

export interface MysqlQueryResult extends MysqlRows {
  durationMs: number;
  serverVersion: string | null;
}

export interface MysqlExecuteResult {
  affectedRows: number;
  changedRows: number | null;
  insertId: number | string | null;
  warningCount: number;
  warnings: Array<{ level: string; code: number | string; message: string }>;
  info: string | null;
  /** 语句返回了结果集（例如调用了返回结果的存储过程）：按查询的上限读到的部分。 */
  resultSet: MysqlRows | null;
  durationMs: number;
}

export const MYSQL_DEFAULTS = {
  connectTimeoutMs: 10_000,
  queryTimeoutMs: 30_000,
  executeTimeoutMs: 60_000,
  maxRows: 200,
  maxRowsLimit: 1_000,
  cellMax: 2_000,
  totalBytes: 64 * 1024,
} as const;

/** 在只读事务里执行一条读语句（调用方已判定为读）。 */
export async function runMysqlQuery(target: MysqlTarget, sql: string, limits: MysqlLimits = {}): Promise<MysqlQueryResult> {
  const timeoutMs = limits.timeoutMs ?? MYSQL_DEFAULTS.queryTimeoutMs;
  return withConnection(target, limits, timeoutMs, async (connection, started) => {
    // 服务器端的执行时限（只管 SELECT）；MariaDB 等不认这个变量，忽略报错。本机另有计时。
    await run(connection, `SET SESSION MAX_EXECUTION_TIME=${String(Math.max(1, Math.round(timeoutMs)))}`).catch((error: unknown) => {
      // 只忽略服务器不认这个变量 / 这种写法的报错（MariaDB 等）；连不上、认证失败照样抛出。
      if (!isUnsupportedVariable(error)) throw error;
    });
    await run(connection, "START TRANSACTION READ ONLY");
    const rows = await streamRows(connection, sql, limits, secretsOf(target));
    if (!rows.rows.truncatedRows && !rows.rows.truncatedBytes) await run(connection, "ROLLBACK").catch(() => undefined);
    return { ...rows.rows, durationMs: Date.now() - started, serverVersion: serverVersionOf(connection) };
  });
}

/** 执行一条写语句（自动提交）。 */
export async function runMysqlExecute(target: MysqlTarget, sql: string, limits: MysqlLimits = {}): Promise<MysqlExecuteResult> {
  const timeoutMs = limits.timeoutMs ?? MYSQL_DEFAULTS.executeTimeoutMs;
  return withConnection(target, limits, timeoutMs, async (connection, started) => {
    const outcome = await streamRows(connection, sql, limits, secretsOf(target));
    const header = outcome.header;
    const warningCount = header?.warningStatus ?? 0;
    let warnings: MysqlExecuteResult["warnings"] = [];
    if (warningCount > 0 && !outcome.rows.truncatedRows && !outcome.rows.truncatedBytes) {
      warnings = await listWarnings(connection).catch(() => []);
    }
    return {
      affectedRows: header?.affectedRows ?? 0,
      changedRows: typeof header?.changedRows === "number" ? header.changedRows : null,
      insertId: header?.insertId === undefined || header.insertId === 0 ? null : header.insertId,
      warningCount,
      warnings,
      info: typeof header?.info === "string" && header.info !== "" ? header.info : null,
      resultSet: outcome.sawResultSet ? outcome.rows : null,
      durationMs: Date.now() - started,
    };
  });
}

/** 测试连接（K22）：登录并执行 `SELECT 1`，返回服务器版本与这次连上的服务器证书指纹（明文连接为 null）。 */
export async function testMysql(target: MysqlTarget, limits: MysqlLimits = {}): Promise<{ serverVersion: string | null; tlsFingerprint: string | null; durationMs: number }> {
  return withConnection(target, limits, limits.timeoutMs ?? MYSQL_DEFAULTS.connectTimeoutMs + 5_000, async (connection, started) => {
    await run(connection, "SELECT 1");
    return { serverVersion: serverVersionOf(connection), tlsFingerprint: peerCertificateFingerprint(connection), durationMs: Date.now() - started };
  });
}

/** 服务器证书指纹：叶证书 DER 的 SHA-256，`SHA256:<base64 无填充>`（与 SSH 指纹同一写法）。 */
export function certificateFingerprint(der: Buffer): string {
  return "SHA256:" + createHash("sha256").update(der).digest("base64").replace(/=+$/u, "");
}

function normalizeTlsFingerprint(value: string): string {
  return value.trim().replace(/=+$/u, "");
}

function peerCertificateFingerprint(connection: Connection): string | null {
  const stream = (connection as unknown as { stream?: unknown }).stream;
  if (!(stream instanceof TLSSocket)) return null;
  const raw = stream.getPeerCertificate(false)?.raw;
  return Buffer.isBuffer(raw) && raw.length > 0 ? certificateFingerprint(raw) : null;
}

/** 证书指纹不符（mysql2 会改写错误码，用单独的属性带出来，ops-errors 据此归类）。 */
export interface MysqlTlsMismatch {
  expected: string;
  actual: string | null;
}

/**
 * 固定证书指纹（需求 D10 延伸到 MySQL）：在 mysql2 升级到 TLS 之后、发出认证数据（握手应答）之前核对服务器叶证书的指纹，
 * 不符就断开并报错。mysql2 的 TLS 不校验证书链（rejectUnauthorized: false 时 Node 也不调 checkServerIdentity），
 * 所以接在它的 `startTLS` 完成回调上：回调里 mysql2 才发握手应答。mysql2 版本锁定（3.24.6），测试覆盖这条路径。
 */
function pinCertificate(connection: Connection, expected: string): void {
  const target = connection as unknown as { startTLS?: (onSecure: (error?: Error) => void) => void; stream?: unknown };
  const original = target.startTLS;
  if (typeof original !== "function") throw new Error("mysql2 startTLS is unavailable; refusing to connect without the certificate check");
  target.startTLS = function (this: typeof target, onSecure: (error?: Error) => void) {
    original.call(this, (error?: Error) => {
      if (error) {
        onSecure(error);
        return;
      }
      const stream = this.stream;
      const raw = stream instanceof TLSSocket ? stream.getPeerCertificate(false)?.raw : undefined;
      const actual = Buffer.isBuffer(raw) && raw.length > 0 ? certificateFingerprint(raw) : null;
      if (actual !== expected) {
        const mismatch = new Error(`server certificate fingerprint ${actual ?? "(none)"} does not match ${expected}`);
        (mismatch as Error & { suDuoOpsTls?: MysqlTlsMismatch }).suDuoOpsTls = { expected, actual };
        if (stream instanceof TLSSocket) stream.destroy();
        onSecure(mismatch);
        return;
      }
      onSecure();
    });
  };
}

/** 认证插件拒绝时带的原因（mysql2 会改写错误码，用单独的属性带出来，ops-errors 据此归类）。 */
export type MysqlAuthRefusal = "needs_tls" | "cleartext";

function refusal(reason: MysqlAuthRefusal): Error {
  const error = new Error(reason === "needs_tls" ? "the server wants the password sent in full over an unencrypted connection" : "the server asked for mysql_clear_password");
  (error as Error & { suDuoOpsAuth?: MysqlAuthRefusal }).suDuoOpsAuth = reason;
  return error;
}

function encrypted(connection: Connection): boolean {
  const stream = (connection as unknown as { stream?: unknown }).stream;
  return stream instanceof TLSSocket && stream.encrypted === true;
}

function sha256(data: Buffer): Buffer {
  return createHash("sha256").update(data).digest();
}

/** caching_sha2_password 的快速认证令牌：SHA256(pw) XOR SHA256(SHA256(SHA256(pw)) + scramble)。 */
function cachingSha2Token(password: string, scramble: Buffer): Buffer {
  if (password === "") return Buffer.alloc(0);
  const stage1 = sha256(Buffer.from(password, "utf8"));
  const stage3 = sha256(Buffer.concat([sha256(stage1), scramble]));
  return Buffer.from(stage1.map((byte, index) => byte ^ stage3[index]!));
}

/**
 * 自己的认证插件（覆盖 mysql2 自带的）：
 * - caching_sha2_password：快速认证照常；服务器要完整认证时，连接已加密就发密码，没加密就拒绝（不去要服务器公钥）；
 * - sha256_password：连接已加密才发密码，否则拒绝（同样不去要公钥）；
 * - mysql_clear_password：一律拒绝。
 * mysql_native_password 用 mysql2 自带的（挑战应答，不发密码原文）。
 */
function hardenedAuthPlugins(password: string): NonNullable<ConnectionOptions["authPlugins"]> {
  return {
    mysql_clear_password: () => () => {
      throw refusal("cleartext");
    },
    sha256_password:
      ({ connection }) =>
      () => {
        if (encrypted(connection)) return Buffer.from(`${password}\0`, "utf8");
        throw refusal("needs_tls");
      },
    caching_sha2_password: ({ connection }) => {
      let state: "initial" | "token_sent" | "done" = "initial";
      return (data: Buffer) => {
        if (state === "initial") {
          state = "token_sent";
          return cachingSha2Token(password, data.subarray(0, 20));
        }
        if (state === "token_sent" && data.length === 1 && data[0] === 0x03) {
          // 快速认证成功（服务器缓存了这个账号的散列）。
          state = "done";
          return null;
        }
        if (state === "token_sent" && data.length === 1 && data[0] === 0x04) {
          state = "done";
          if (encrypted(connection)) return Buffer.from(`${password}\0`, "utf8");
          throw refusal("needs_tls");
        }
        throw new Error("unexpected caching_sha2_password data from the server");
      };
    },
  };
}

function connectionOptions(target: MysqlTarget, limits: MysqlLimits, tls: boolean): ConnectionOptions {
  return {
    host: target.host,
    port: target.port,
    user: target.username,
    password: target.password,
    ...(target.database === undefined || target.database === "" ? {} : { database: target.database }),
    connectTimeout: limits.connectTimeoutMs ?? MYSQL_DEFAULTS.connectTimeoutMs,
    multipleStatements: false,
    // 不让服务器经 LOAD DATA LOCAL INFILE 读这台电脑上的文件。
    flags: ["-LOCAL_FILES"],
    rowsAsArray: true,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    charset: "utf8mb4",
    enableCleartextPlugin: false,
    authPlugins: hardenedAuthPlugins(target.password),
    ...(tls ? { ssl: { rejectUnauthorized: false, minVersion: "TLSv1.2" } } : {}),
  };
}

/**
 * 建连接并登录：「要求」只走 TLS；「不要求」先试 TLS，服务器不支持 TLS（HANDSHAKE_NO_SSL_SUPPORT）再退回明文。
 * 返回连接与实际是否加密（KILL QUERY 的第二条连接照同样的方式连）。
 */
async function openConnection(target: MysqlTarget, limits: MysqlLimits): Promise<{ connection: Connection; tls: boolean }> {
  const pinned = target.tlsFingerprint === undefined || target.tlsFingerprint === null || target.tlsFingerprint.trim() === "" ? null : normalizeTlsFingerprint(target.tlsFingerprint);
  const attempt = (tls: boolean) =>
    new Promise<{ connection: Connection; tls: boolean }>((resolve, reject) => {
      const connection = createConnection(connectionOptions(target, limits, tls));
      if (tls && pinned !== null) pinCertificate(connection, pinned);
      // 连接层的错误（断线等）在没有进行中的查询时也会抛到连接上：接住，免得成为未处理的 error 事件。
      connection.on("error", () => undefined);
      connection.connect((error) => {
        if (error) {
          connection.destroy();
          reject(error);
          return;
        }
        resolve({ connection, tls });
      });
    });
  // 「要求」，或固定了证书指纹（不能退回明文，否则冒充方声称不支持 TLS 就绕过了核对）：只走 TLS。
  if (target.tls === "required" || pinned !== null) return attempt(true);
  try {
    return await attempt(true);
  } catch (error) {
    if ((error as { code?: unknown }).code === "HANDSHAKE_NO_SSL_SUPPORT") return attempt(false);
    throw error;
  }
}

/**
 * 建连接、跑 operation、断开。本机计时到点（或 signal 中止）时：先尽力 KILL QUERY，再断开，报超时 / 中止。
 * 抛出的错误都已归类（OpsExecError）、抹过密码。
 */
async function withConnection<T>(
  target: MysqlTarget,
  limits: MysqlLimits,
  timeoutMs: number,
  operation: (connection: Connection, started: number) => Promise<T>,
): Promise<T> {
  const secrets = secretsOf(target);
  const started = Date.now();
  let opened: { connection: Connection; tls: boolean } | null = null;
  let finished = false;
  let timer: NodeJS.Timeout | null = null;
  const stop = new Promise<never>((_, reject) => {
    const fail = (error: OpsExecError) => {
      if (finished) return;
      finished = true;
      const current = opened;
      if (current !== null) void killQuery(target, limits, current.connection, current.tls).finally(() => current.connection.destroy());
      reject(error);
    };
    timer = setTimeout(() => fail(new OpsExecError("timeout", `timed out after ${String(Math.round(timeoutMs / 1000))}s`, { timeoutSec: Math.round(timeoutMs / 1000) })), timeoutMs + 1_000);
    timer.unref?.();
    if (limits.signal !== undefined) {
      if (limits.signal.aborted) fail(new OpsExecError("other", "aborted"));
      else limits.signal.addEventListener("abort", () => fail(new OpsExecError("other", "aborted")), { once: true });
    }
  });
  stop.catch(() => undefined);
  try {
    const result = await Promise.race([
      openConnection(target, limits).then((value) => {
        opened = value;
        // 计时已到（或已中止）：刚连上的连接直接断开。
        if (finished) value.connection.destroy();
        return operation(value.connection, started);
      }),
      stop,
    ]);
    finished = true;
    if (opened !== null) closeQuietly((opened as { connection: Connection }).connection);
    return result;
  } catch (error) {
    finished = true;
    if (opened !== null) (opened as { connection: Connection }).connection.destroy();
    throw toOpsError(error, secrets);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function secretsOf(target: MysqlTarget): string[] {
  return target.password === "" ? [] : [target.password];
}

/** 正常结束：发 QUIT 再断开；连接已经断了（读到上限时断开过）就直接断。 */
function closeQuietly(connection: Connection): void {
  try {
    connection.end(() => connection.destroy());
  } catch {
    connection.destroy();
  }
}

/** 本机计时到点：用另一条连接停掉那条语句（服务器上可能还在跑）。尽力而为，2 秒为限。 */
async function killQuery(target: MysqlTarget, limits: MysqlLimits, connection: Connection, tls: boolean): Promise<void> {
  const threadId = connection.threadId;
  if (typeof threadId !== "number" || threadId <= 0) return;
  const killer = createConnection({ ...connectionOptions(target, limits, tls), connectTimeout: 2_000 });
  killer.on("error", () => undefined);
  await Promise.race([
    run(killer, `KILL QUERY ${String(threadId)}`).catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, 2_000).unref?.()),
  ]);
  killer.destroy();
}

/** 服务器不认这个系统变量（1193）或这种写法（1064）：连接仍可用。 */
function isUnsupportedVariable(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const record = error as { errno?: unknown; fatal?: unknown };
  return record.fatal !== true && (record.errno === 1193 || record.errno === 1064);
}

function run(connection: Connection, sql: string): Promise<void> {
  return new Promise((resolve, reject) => {
    connection.query(sql, (error) => (error ? reject(error) : resolve()));
  });
}

async function listWarnings(connection: Connection): Promise<MysqlExecuteResult["warnings"]> {
  const rows = await new Promise<unknown[]>((resolve, reject) => {
    connection.query({ sql: "SHOW WARNINGS LIMIT 20", rowsAsArray: true }, (error, result) => (error ? reject(error) : resolve(Array.isArray(result) ? (result as unknown[]) : [])));
  });
  return rows.flatMap((row) => {
    if (!Array.isArray(row)) return [];
    const [level, code, message] = row as unknown[];
    return [{ level: String(level ?? ""), code: typeof code === "number" ? code : String(code ?? ""), message: String(message ?? "") }];
  });
}

interface ResultHeader {
  affectedRows?: number;
  changedRows?: number;
  insertId?: number | string;
  warningStatus?: number;
  info?: string;
}

/**
 * 流式读一条语句的结果：结果集按上限读（到上限停止读取并断开连接），OK 包取影响行数。
 * 只读第一个结果集；断开后服务器上的事务随之回滚（查询本来就在只读事务里）。
 */
function streamRows(connection: Connection, sql: string, limits: MysqlLimits, secrets: readonly string[] = []): Promise<{ rows: MysqlRows; header: ResultHeader | null; sawResultSet: boolean }> {
  const maxRows = limits.maxRows ?? MYSQL_DEFAULTS.maxRows;
  const cellMax = limits.cellMax ?? MYSQL_DEFAULTS.cellMax;
  const totalBytes = limits.totalBytes ?? MYSQL_DEFAULTS.totalBytes;
  return new Promise((resolve, reject) => {
    const rows: MysqlRows = { columns: [], rows: [], truncatedRows: false, truncatedBytes: false, truncatedCells: false };
    let header: ResultHeader | null = null;
    let sawResultSet = false;
    let resultSets = 0;
    let bytes = 0;
    let settled = false;
    const settle = (outcome: { error?: unknown }) => {
      if (settled) return;
      settled = true;
      if (outcome.error !== undefined) reject(outcome.error);
      else resolve({ rows, header, sawResultSet });
    };
    const query = connection.query({ sql, rowsAsArray: true });
    query.on("fields", (fields: FieldPacket[] | undefined) => {
      // OK 包（写语句）也会发一次 fields（为 undefined）：不是结果集。
      if (!Array.isArray(fields)) return;
      resultSets += 1;
      if (resultSets > 1) return;
      sawResultSet = true;
      rows.columns = fields.map((field) => field.name);
      bytes += rows.columns.reduce((sum, name) => sum + Buffer.byteLength(name) + 4, 0);
    });
    query.on("result", (result: unknown) => {
      if (settled) return;
      if (!Array.isArray(result)) {
        // OK 包（写语句的结果、或结果集之后的状态）。
        if (header === null && result !== null && typeof result === "object") header = result as ResultHeader;
        return;
      }
      if (resultSets > 1) return;
      if (rows.rows.length >= maxRows) {
        rows.truncatedRows = true;
        stopReading(connection);
        settle({});
        return;
      }
      const rendered = (result as unknown[]).map((value) => {
        // 先抹凭据再截单元格（截断点不会停在密码中间）。
        const cell = renderCell(typeof value === "string" && secrets.length > 0 ? scrub(value, secrets) : value, cellMax);
        if (cell.clipped) rows.truncatedCells = true;
        return cell.value;
      });
      const size = rendered.reduce<number>((sum, cell) => sum + (cell === null ? 4 : Buffer.byteLength(String(cell))) + 4, 2);
      if (bytes + size > totalBytes) {
        rows.truncatedBytes = true;
        stopReading(connection);
        settle({});
        return;
      }
      bytes += size;
      rows.rows.push(rendered);
    });
    query.on("error", (error: unknown) => settle({ error }));
    query.on("end", () => settle({}));
  });
}

/** 到上限：停止读取并断开（不再把剩下的结果拉到本机）。 */
function stopReading(connection: Connection): void {
  connection.pause();
  connection.destroy();
}

/** 单元格渲染：NULL、数字原样；字符串截到 cellMax 字；二进制写成 0x 十六进制；JSON 等对象写成 JSON 文本。 */
export function renderCell(value: unknown, cellMax: number = MYSQL_DEFAULTS.cellMax): { value: MysqlCell; clipped: boolean } {
  if (value === null || value === undefined) return { value: null, clipped: false };
  if (typeof value === "number") return { value: Number.isFinite(value) ? value : String(value), clipped: false };
  if (typeof value === "bigint") return { value: value.toString(), clipped: false };
  if (typeof value === "boolean") return { value: value ? 1 : 0, clipped: false };
  let text: string;
  if (Buffer.isBuffer(value)) {
    // 十六进制一个字节两个字：最多给 cellMax/2 个字节。
    const limit = Math.max(1, Math.floor((cellMax - 2) / 2));
    const clipped = value.length > limit;
    return { value: "0x" + value.subarray(0, limit).toString("hex") + (clipped ? "…" : ""), clipped };
  }
  if (value instanceof Date) text = Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  else if (typeof value === "string") text = value;
  else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  if (text.length <= cellMax) return { value: text, clipped: false };
  return { value: Array.from(text).slice(0, cellMax).join("") + "…", clipped: true };
}

function serverVersionOf(connection: Connection): string | null {
  const handshake = (connection as unknown as { _handshakePacket?: { serverVersion?: unknown } | null })._handshakePacket;
  return typeof handshake?.serverVersion === "string" ? handshake.serverVersion : null;
}
