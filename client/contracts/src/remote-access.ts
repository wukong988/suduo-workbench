/**
 * 远程访问（P1 契约与隧道管理）：
 * 本机服务驱动用户本机已安装的 cloudflared，通过 Cloudflare 具名隧道暴露本机服务。
 * 设备、配对码、操作记录等契约由后续切片补充。
 */

export const REMOTE_ACCESS_STATUSES = [
  "not_installed",
  "signed_out",
  "no_tunnel",
  "off",
  "connecting",
  "connected",
  "error",
] as const;

export type RemoteAccessStatus = (typeof REMOTE_ACCESS_STATUSES)[number];

export interface RemoteAccessCloudflaredInfo {
  path: string;
  version: string;
}

export interface RemoteAccessLoginInfo {
  url: string;
  expiresAt: string;
}

export interface RemoteAccessErrorInfo {
  message: string;
  recentOutput: string[];
}

/** 一键安装 cloudflared 失败的原因（界面按原因写说明，detail 是原始报错）。 */
export type RemoteAccessInstallFailure =
  | "unsupported_platform"
  | "network"
  | "no_checksum"
  | "checksum_mismatch"
  | "extract_failed"
  | "verify_failed";

/** 一键安装 cloudflared 的进度：没在装、也没失败过为 null。 */
export type RemoteAccessInstallInfo =
  | { status: "installing" }
  | { status: "failed"; reason: RemoteAccessInstallFailure; detail: string };

export interface RemoteAccessState {
  status: RemoteAccessStatus;
  enabled: boolean;
  hostname: string | null;
  cloudflared: RemoteAccessCloudflaredInfo | null;
  /** 一键安装 cloudflared 的进度；旧版本服务不带这个字段。 */
  install?: RemoteAccessInstallInfo | null;
  /** 登录进行中；无进行中的登录为 null。 */
  login: RemoteAccessLoginInfo | null;
  error: RemoteAccessErrorInfo | null;
}

export interface RemoteAccessCloudflaredRequest {
  path: string | null;
}

export type RemoteAccessLoginResponse = RemoteAccessLoginInfo;

export interface RemoteAccessDnsRecord {
  type: string;
  value: string;
}

export interface RemoteAccessConflict {
  message: string;
  records: RemoteAccessDnsRecord[];
}

export interface RemoteAccessTunnelRequest {
  hostname: string;
  overwrite?: boolean;
}

export interface RemoteAccessTunnelResponse {
  state: RemoteAccessState;
  conflict: RemoteAccessConflict | null;
}

export interface RemoteAccessEnabledRequest {
  enabled: boolean;
}

export interface RemoteAccessUnbindResponse {
  state: RemoteAccessState;
  tunnelDeleted: boolean;
  dnsRecordHostname: string | null;
}

/** 远程访问接口特有的错误码。 */
export const REMOTE_ACCESS_ERROR_CODES = [
  "REMOTE_ACCESS_NOT_INSTALLED",
  "REMOTE_ACCESS_LOGIN_REQUIRED",
  "REMOTE_ACCESS_NO_TUNNEL",
  "REMOTE_ACCESS_COMMAND_FAILED",
] as const;

export type RemoteAccessErrorCode = (typeof REMOTE_ACCESS_ERROR_CODES)[number];

/** 远程访问各端点路径常量。 */
export const REMOTE_ACCESS_PATH = "/api/v1/remote-access";
export const REMOTE_ACCESS_EVENTS_PATH = "/api/v1/remote-access/events";
export const REMOTE_ACCESS_CLOUDFLARED_PATH = "/api/v1/remote-access/cloudflared";
/** 一键安装 cloudflared（从 GitHub 下载官方发布、按发布附带的 SHA256 核对后放进 SuDuo 数据目录）。 */
export const REMOTE_ACCESS_CLOUDFLARED_INSTALL_PATH = "/api/v1/remote-access/cloudflared/install";
export const REMOTE_ACCESS_CLOUDFLARE_LOGIN_PATH = "/api/v1/remote-access/cloudflare/login";
export const REMOTE_ACCESS_TUNNEL_PATH = "/api/v1/remote-access/tunnel";
export const REMOTE_ACCESS_ENABLED_PATH = "/api/v1/remote-access/enabled";
export const REMOTE_ACCESS_CLOUDFLARE_PATH = "/api/v1/remote-access/cloudflare";
