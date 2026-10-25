import type { OpsAccountKind, OpsConnection, OpsEnvironment, OpsSecret } from "@suduo/cloud-contracts";

/**
 * 本机服务的运维账号接口（团队运维账号，技术设计第七节「本机服务新增」；ADR-0025）。账号、分配、使用记录一比一转发到云端
 * （`/api/v2/...` → `/v2/...`），这里只放本机专有的两个：查看密码（现取、不落盘）与测试连接（在本机执行，K22）。
 */

/** 运维执行失败的归类（技术设计 K23）：工具结果、测试连接与界面用同一套说法。 */
export const OPS_ERROR_KINDS = [
  /** 这台电脑连不到主机（拒绝连接、超时、找不到主机、网络不可达）。 */
  "unreachable",
  /** 账号或密码不对（MySQL 1045、SSH 所有认证方式都失败）。 */
  "auth_failed",
  /** SSH 账号还没固定服务器指纹：不连（需求 D10、R11）。 */
  "host_key_missing",
  /** SSH 服务器指纹与登记的不符：不连。 */
  "host_key_mismatch",
  /** MySQL 服务器证书指纹与登记的不符：在发出任何认证数据之前断开。 */
  "tls_fingerprint_mismatch",
  /** 执行超时（查询 30 秒、执行 60 秒、SSH 按 timeoutSec）。 */
  "timeout",
  /** 要求加密连接但服务器不支持，或加密握手失败。 */
  "tls",
  /** 管理员还没给这个账号填密码。 */
  "secret_missing",
  /** 私钥读不出来（格式不对或口令不对）。 */
  "invalid_key",
  /** 数据库 / 服务器执行时报错（语法错误、权限不足等）。 */
  "server_error",
  "other",
] as const;

export type OpsErrorKind = (typeof OPS_ERROR_KINDS)[number];

/**
 * `POST /api/v2/ops-accounts/:accountId/reveal`（被分配的成员与本项目管理员）：现取一次凭据给人看（需求 D6）。
 * 云端为每次查看记一条记录；本机不缓存、不落盘，响应带 `Cache-Control: no-store`。界面显示 `displaySeconds` 秒后清掉。
 */
export interface OpsRevealResponseDto {
  accountId: string;
  kind: OpsAccountKind;
  name: string;
  environment: OpsEnvironment;
  /** 管理员还没填凭据时为 null。 */
  secret: OpsSecret | null;
  secretVersion: number;
  /** 云端记下的那条「查看密码」记录。 */
  usageId: string;
  displaySeconds: number;
}

/**
 * `POST /api/v2/ops-accounts/test`（技术设计 K22）：从这台电脑连一次。
 * - 表单里填了凭据（新账号、或改了密码）：用表单里的值直接测，不经云端、不记使用记录；
 * - 已保存的账号、表单里没填凭据：带 `accountId`，向云端取一次凭据（记一条「测试连接」）再测；`connection` 给了就用它
 *   （表单里改过主机、端口等还没保存），没给用云端存的。
 * SSH 没有服务器指纹时只取指纹、不登录（`outcome: "fingerprint_only"`）：界面让管理员核对后填入，再测一次才登录。
 */
export interface OpsTestConnectionRequest {
  accountId?: string;
  /** 不带 accountId 时必填。 */
  kind?: OpsAccountKind;
  connection?: OpsConnection;
  secret?: OpsSecret;
}

export interface OpsTestConnectionResultDto {
  /** connected = 登录成功（MySQL 执行了 SELECT 1，SSH 执行了一条空命令）；fingerprint_only = 只取到了服务器指纹；failed = 失败。 */
  outcome: "connected" | "fingerprint_only" | "failed";
  /** SSH：这次连上的服务器的指纹（`SHA256:…`）；MySQL 与没连上为 null。 */
  hostKeyFingerprint: string | null;
  /** SSH：与登记的指纹一致吗；没有登记的指纹或没取到为 null。 */
  fingerprintMatches: boolean | null;
  /**
   * MySQL：这次连上的服务器证书指纹（叶证书 DER 的 SHA-256，`SHA256:…`，同连接信息的 `tlsFingerprint`）；走的是明文连接、
   * SSH 账号或没连上为 null。界面据此填入「证书指纹」。
   */
  tlsFingerprint: string | null;
  /** MySQL：与登记的证书指纹一致吗；没有登记或没取到为 null。 */
  tlsFingerprintMatches: boolean | null;
  /** MySQL：服务器版本；取不到为 null。 */
  serverVersion: string | null;
  errorKind: OpsErrorKind | null;
  /** 给人看的结果说明（按请求语言；已抹掉凭据）。 */
  message: string;
  durationMs: number;
  /** 用的是表单里填的凭据，还是云端存的（后者记了一条「测试连接」）。 */
  secretSource: "form" | "saved";
}
