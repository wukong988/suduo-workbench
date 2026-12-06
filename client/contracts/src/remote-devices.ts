/**
 * 远程访问的设备配对、访问密钥与凭据契约（仅经隧道域名进入的请求使用）。
 */

export const REMOTE_DEVICE_COOKIE = "suduo_device";
export const REMOTE_PAIR_PATH = "/auth/pair";
export const REMOTE_KEY_LOGIN_PATH = "/auth/key";
export const REMOTE_ACCESS_KEY_PATH = "/api/v1/remote-access/key";
export const REMOTE_PAIRING_CODE_TTL_MS = 5 * 60_000;
export const REMOTE_DEVICE_COOKIE_MAX_AGE_SECONDS = 34_560_000; // 400 天
export const REMOTE_ACCESS_KEY_MIN_LENGTH = 6;
export const REMOTE_ACCESS_KEY_MAX_LENGTH = 64;

export type RemoteDevicePairedBy =
  | { kind: "local" }
  | { kind: "key" }
  | { kind: "device"; deviceId: string; name: string };

export interface RemoteDeviceView {
  id: string;
  name: string;
  pairedAt: string;
  pairedBy: RemoteDevicePairedBy;
  lastUsedAt: string;
  current: boolean;
}

export type RemoteAccessAction =
  | "pair_device"
  | "remove_device"
  | "enable"
  | "disable"
  | "login"
  | "create_tunnel"
  | "unbind"
  | "set_cloudflared_path"
  | "install_cloudflared"
  | "key_login"
  | "key_regenerate"
  | "key_set"
  | "key_enable"
  | "key_disable"
  | "key_unpause"
  | "key_login_paused";

export interface RemoteAccessActivity {
  at: string;
  deviceId: string;
  deviceName: string;
  action: RemoteAccessAction;
  detail: string | null;
}

export interface RemotePairingCodeResponse {
  url: string;
  expiresAt: string;
}

export interface RemoteDevicesResponse {
  devices: RemoteDeviceView[];
  activity: RemoteAccessActivity[];
  currentDeviceId: string | null;
}

export interface RemoteAccessKeyPauseInfo {
  until: string;
}

export interface RemoteAccessKeyState {
  key: string;
  custom: boolean;
  enabled: boolean;
  paused: RemoteAccessKeyPauseInfo | null;
}

export type RemoteAccessKeyActionRequest =
  | { action: "regenerate" }
  | { action: "set"; key: string }
  | { action: "enable" }
  | { action: "disable" }
  | { action: "unpause" };

export type RemoteAccessKeyValidationError =
  | "too_short"
  | "too_long"
  | "need_letter_and_digit";

export type RemoteAccessKeyValidationResult =
  | { ok: true; key: string }
  | { ok: false; reason: RemoteAccessKeyValidationError };

/** 规整访问密钥：去掉所有空白并转为大写（用于存储与大小写不敏感比较）。 */
export function normalizeRemoteAccessKey(raw: string): string {
  return raw.replace(/\s+/g, "").toUpperCase();
}

/** 校验自设访问密钥：规整后 6–64 位，且同时包含英文字母与数字。 */
export function validateRemoteAccessKey(raw: string): RemoteAccessKeyValidationResult {
  const normalized = normalizeRemoteAccessKey(raw);
  if (normalized.length < REMOTE_ACCESS_KEY_MIN_LENGTH) {
    return { ok: false, reason: "too_short" };
  }
  if (normalized.length > REMOTE_ACCESS_KEY_MAX_LENGTH) {
    return { ok: false, reason: "too_long" };
  }
  if (!/[A-Z]/.test(normalized) || !/[0-9]/.test(normalized)) {
    return { ok: false, reason: "need_letter_and_digit" };
  }
  return { ok: true, key: normalized };
}
