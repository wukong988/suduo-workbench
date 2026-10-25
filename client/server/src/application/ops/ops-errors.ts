import type { OpsErrorKind } from "@suduo/client-contracts";
import { scrubSecrets } from "../capabilities/upstream-mcp-pool.js";

/**
 * 运维执行的出错归类与抹凭据（团队运维账号 4.6、R3；技术设计 K15、K23）：mysql2 / ssh2 / 网络的报错归成几类，
 * 工具结果、测试连接与界面用同一套说法；原文先抹掉凭据（密码、私钥、口令）再交给 Agent、界面与使用记录。
 */
export class OpsExecError extends Error {
  constructor(
    readonly kind: OpsErrorKind,
    /** 原文（已抹凭据）：服务器的报错、系统错误码等。 */
    readonly detail: string,
    readonly extra: {
      /** MySQL 错误码（1045、1064…）或系统错误码（ECONNREFUSED…）。 */
      code?: string | number;
      /** SSH 指纹不符时：登记的与实际的。 */
      expectedFingerprint?: string;
      actualFingerprint?: string;
      /** 超时：多少秒。 */
      timeoutSec?: number;
    } = {},
  ) {
    super(`ops ${kind}: ${detail}`);
    this.name = "OpsExecError";
  }
}

const UNREACHABLE_CODES = new Set(["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENOTFOUND", "ENETUNREACH", "EAI_AGAIN", "ECONNRESET", "EADDRNOTAVAIL", "EPIPE"]);
/** MySQL 的「执行时间超过 MAX_EXECUTION_TIME」。 */
const MYSQL_QUERY_TIMEOUT = 3024;
const MYSQL_ACCESS_DENIED = 1045;
/** ER_SECURE_TRANSPORT_REQUIRED：服务器要求加密连接。 */
const MYSQL_INSECURE_TRANSPORT = 3159;
/** 认证加固拒绝的原因码（OpsExecError.extra.code）。 */
export const MYSQL_NEEDS_TLS = "OPS_MYSQL_NEEDS_TLS";
export const MYSQL_CLEARTEXT_REFUSED = "OPS_MYSQL_CLEARTEXT_REFUSED";

/**
 * 把执行时的异常归类（已是 OpsExecError 的原样返回，只再抹一次凭据）。secrets：这次用到的凭据原文（密码、私钥、口令）。
 */
export function toOpsError(error: unknown, secrets: readonly string[]): OpsExecError {
  if (error instanceof OpsExecError) {
    return error.detail === scrub(error.detail, secrets) ? error : new OpsExecError(error.kind, scrub(error.detail, secrets), error.extra);
  }
  const record = (error !== null && typeof error === "object" ? error : {}) as Record<string, unknown>;
  const message = scrub(error instanceof Error ? error.message : String(error), secrets);
  const code = typeof record["code"] === "string" ? record["code"] : undefined;
  const errno = typeof record["errno"] === "number" ? record["errno"] : undefined;
  const level = typeof record["level"] === "string" ? record["level"] : undefined;
  // MySQL 认证加固拒绝的（mysql-executor 的认证插件）：归入认证类，带原因（K23）。
  // 证书指纹不符（固定了指纹的 MySQL 账号）：发出认证数据之前已断开。
  const tlsMismatch = record["suDuoOpsTls"] as { expected?: unknown; actual?: unknown } | undefined;
  if (tlsMismatch !== undefined && tlsMismatch !== null && typeof tlsMismatch.expected === "string") {
    return new OpsExecError("tls_fingerprint_mismatch", message, {
      expectedFingerprint: tlsMismatch.expected,
      ...(typeof tlsMismatch.actual === "string" ? { actualFingerprint: tlsMismatch.actual } : {}),
    });
  }
  const authRefusal = record["suDuoOpsAuth"];
  if (authRefusal === "needs_tls") return new OpsExecError("auth_failed", message, { code: MYSQL_NEEDS_TLS });
  if (authRefusal === "cleartext" || code === "MYSQL_CLEAR_PASSWORD_NOT_ENABLED") return new OpsExecError("auth_failed", message, { code: MYSQL_CLEARTEXT_REFUSED });
  // 服务器开了 require_secure_transport、而连接没加密（服务器又不支持 TLS 时才会这样）。
  if (errno === MYSQL_INSECURE_TRANSPORT) return new OpsExecError("tls", message, { code: errno });
  if (errno === MYSQL_ACCESS_DENIED || code === "ER_ACCESS_DENIED_ERROR") return new OpsExecError("auth_failed", message, { code: errno ?? code! });
  if (errno === MYSQL_QUERY_TIMEOUT) return new OpsExecError("timeout", message, { code: errno });
  if (level === "client-authentication" || /All configured authentication methods failed/iu.test(message)) return new OpsExecError("auth_failed", message);
  if (code === "ERR_SSH_PRIVATE_KEY" || /Cannot parse privateKey|Encrypted private OpenSSH key detected, but no passphrase|bad passphrase|Unsupported key format|integrity check failed/iu.test(message)) {
    return new OpsExecError("invalid_key", message);
  }
  if (code !== undefined && UNREACHABLE_CODES.has(code)) return new OpsExecError("unreachable", message, { code });
  if (code === "PROTOCOL_CONNECTION_LOST" || level === "client-timeout" || /Timed out while waiting for handshake|connect ETIMEDOUT/iu.test(message)) {
    return new OpsExecError("unreachable", message, ...(code === undefined ? [] : [{ code }]));
  }
  if (code === "HANDSHAKE_NO_SSL_SUPPORT" || /does not support secure connection|SSL|TLS|certificate/iu.test(message)) return new OpsExecError("tls", message, ...(code === undefined ? [] : [{ code }]));
  if (errno !== undefined || (code !== undefined && code.startsWith("ER_"))) return new OpsExecError("server_error", message, { code: errno ?? code! });
  return new OpsExecError("other", message, ...(code === undefined ? [] : [{ code }]));
}

/** 抹掉凭据；凭据很短（少于 4 个字符）时 scrubSecrets 不换整个值，这里另外按「整个词」换掉，免得空密码以外的短密码漏出来。 */
export function scrub(text: string, secrets: readonly string[]): string {
  let result = scrubSecrets(text, secrets);
  for (const secret of secrets) {
    if (secret.length > 0 && secret.length < 4) {
      result = result.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(secret)}(?![\\p{L}\\p{N}])`, "gu"), "••••");
    }
  }
  return result;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * 截断过的文字末尾可能停在凭据中间（截断点落在密码里）：末尾是某个凭据（或凭据里按空白分开的段）开头至少 4 个字符时换成掩码。
 * 先整段抹（scrub），再对截断处补这一步。
 */
export function scrubTruncatedTail(text: string, secrets: readonly string[]): string {
  const fragments = new Set<string>();
  for (const secret of secrets) {
    if (secret.length >= 4) fragments.add(secret);
    for (const part of secret.split(/\s+/u)) if (part.length >= 8) fragments.add(part);
  }
  let longest = 0;
  for (const fragment of fragments) {
    for (let length = Math.min(fragment.length - 1, text.length); length >= 4; length -= 1) {
      if (length > longest && text.endsWith(fragment.slice(0, length))) {
        longest = length;
        break;
      }
    }
  }
  return longest === 0 ? text : text.slice(0, text.length - longest) + "••••";
}
