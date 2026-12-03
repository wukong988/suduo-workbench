/**
 * 远程访问的设备配对与凭据契约（仅经隧道域名进入的请求使用）。
 */

export const REMOTE_DEVICE_COOKIE = "suduo_device";
export const REMOTE_PAIR_PATH = "/auth/pair";
export const REMOTE_PAIRING_CODE_TTL_MS = 5 * 60_000;
export const REMOTE_DEVICE_COOKIE_MAX_AGE_SECONDS = 34_560_000; // 400 天

export type RemoteDevicePairedBy =
  | { kind: "local" }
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
  | "set_cloudflared_path";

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
