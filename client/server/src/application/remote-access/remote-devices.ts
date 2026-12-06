import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  REMOTE_DEVICE_COOKIE,
  REMOTE_DEVICE_COOKIE_MAX_AGE_SECONDS,
  REMOTE_PAIRING_CODE_TTL_MS,
  type Locale,
  type RemoteAccessAction,
  type RemoteAccessActivity,
  type RemoteDevicePairedBy,
  type RemoteDevicesResponse,
} from "@suduo/client-contracts";
import { messagesFor } from "../../i18n/messages/index.js";
import { writePrivateJson } from "../../infrastructure/requirements-v2/local-json-store.js";

/** 远程设备存储文件名（位于数据目录的 `secrets/` 下，600 权限）。 */
export const REMOTE_DEVICES_FILE = "remote-devices.json";

/** 设备 Cookie 超过 24 小时后在下次有效请求时重发续期。 */
export const REMOTE_DEVICE_COOKIE_RENEW_MS = 24 * 60 * 60_000;

/** lastUsedAt 落盘节流间隔（内存实时更新，落盘最多每分钟一次）。 */
const LAST_USED_PERSIST_INTERVAL_MS = 60_000;

/** 操作记录最多保留最近 50 条。 */
const MAX_ACTIVITY_ENTRIES = 50;

/** 自定义设备名称上限（按字符数截断）。 */
const MAX_DEVICE_NAME_LENGTH = 60;

const VALID_ACTIONS = new Set<RemoteAccessAction>([
  "pair_device",
  "remove_device",
  "enable",
  "disable",
  "login",
  "create_tunnel",
  "unbind",
  "set_cloudflared_path",
  "install_cloudflared",
  "key_login",
  "key_regenerate",
  "key_set",
  "key_enable",
  "key_disable",
  "key_unpause",
  "key_login_paused",
]);

interface StoredRemoteDevice {
  id: string;
  name: string;
  tokenHash: string;
  pairedAt: string;
  pairedBy: RemoteDevicePairedBy;
  lastUsedAt: string;
  cookieIssuedAt: string;
}

interface StoredRemoteDevicesFile {
  devices: StoredRemoteDevice[];
  activity: RemoteAccessActivity[];
}

interface PendingPairingCode {
  codeHash: Buffer;
  expiresAtMs: number;
  pairedBy: RemoteDevicePairedBy;
}

export interface RemoteDeviceIdentity {
  id: string;
  name: string;
  pairedAt: string;
  pairedBy: RemoteDevicePairedBy;
  lastUsedAt: string;
  cookieIssuedAt: string;
}

export interface VerifiedRemoteDevice extends RemoteDeviceIdentity {
  /** 距上次发 Cookie 已超过 24 小时，应在本次响应里重发同一 Cookie 续期。 */
  renewCookie: boolean;
}

export interface RemoteDeviceServiceOptions {
  filePath: string;
  now?: () => number;
  pairingCodeTtlMs?: number;
  cookieRenewMs?: number;
}

/**
 * 远程访问的设备配对、凭据校验与操作记录管理。
 *
 * - 配对码：32 字节随机数 base64url，内存里只存 sha256，5 分钟有效、一次性，生成新码即作废旧码。
 * - 设备凭据：32 字节随机数 base64url，磁盘与内存都只存 sha256，校验用常量时间比较。
 * - 持久化：`<secrets>/remote-devices.json`（writePrivateJson，目录 700 / 文件 600）；
 *   校验不读盘，`lastUsedAt` 内存实时更新、落盘最多每分钟一次。
 */
export class RemoteDeviceService {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly pairingCodeTtlMs: number;
  private readonly cookieRenewMs: number;
  private devices: StoredRemoteDevice[];
  private activity: RemoteAccessActivity[];
  private pendingPairing: PendingPairingCode | null = null;
  private lastPersistedAt: number | null = null;
  private readonly activityListeners = new Set<(activity: RemoteAccessActivity) => void>();
  /** 设备列表变了（配对、移除、清空）：设置页据此刷新列表、关掉配对二维码。 */
  private readonly deviceListeners = new Set<() => void>();
  /** 设备被撤销（remove 传设备 id，clearAll 传 null）：HTTP 层据此断开已打开的长连接。 */
  private readonly revokeListeners = new Set<(deviceId: string | null) => void>();

  constructor(options: RemoteDeviceServiceOptions) {
    this.filePath = options.filePath;
    this.now = options.now ?? Date.now;
    this.pairingCodeTtlMs = options.pairingCodeTtlMs ?? REMOTE_PAIRING_CODE_TTL_MS;
    this.cookieRenewMs = options.cookieRenewMs ?? REMOTE_DEVICE_COOKIE_RENEW_MS;
    const loaded = loadStoredFile(this.filePath);
    this.devices = loaded.devices;
    this.activity = loaded.activity;
  }

  /** 生成一次性配对码（5 分钟有效）；生成新码后旧码自动作废。 */
  mintPairingCode(pairedBy: RemoteDevicePairedBy): { code: string; expiresAt: string } {
    const code = randomBytes(32).toString("base64url");
    const expiresAtMs = this.now() + this.pairingCodeTtlMs;
    this.pendingPairing = {
      codeHash: sha256Buffer(code),
      expiresAtMs,
      pairedBy: clonePairedBy(pairedBy),
    };
    return {
      code,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  /** 只检查配对码当前是否有效，不消耗；码为空、未生成、已过期或不匹配均返回 "invalid"。 */
  peekPairingCode(code: string): "valid" | "invalid" {
    if (code === "" || this.pendingPairing === null) {
      return "invalid";
    }
    if (this.pendingPairing.expiresAtMs <= this.now()) {
      this.pendingPairing = null;
      return "invalid";
    }
    return timingSafeEqual(sha256Buffer(code), this.pendingPairing.codeHash) ? "valid" : "invalid";
  }

  /** 用配对码换新设备凭据；码错、过期或已用过返回 null。发起方为远程设备时记 pair_device 操作记录。 */
  exchange(
    code: string,
    userAgent?: string,
    locale: Locale = "zh-CN",
    deviceName?: string,
  ): { token: string; device: RemoteDeviceIdentity } | null {
    if (code === "" || this.pendingPairing === null) {
      return null;
    }
    const nowMs = this.now();
    if (this.pendingPairing.expiresAtMs <= nowMs) {
      this.pendingPairing = null;
      return null;
    }
    if (!timingSafeEqual(sha256Buffer(code), this.pendingPairing.codeHash)) {
      return null;
    }
    const pending = this.pendingPairing;
    this.pendingPairing = null;

    const token = randomBytes(32).toString("base64url");
    const nowIso = new Date(nowMs).toISOString();
    const record: StoredRemoteDevice = {
      id: randomUUID(),
      name: normalizeDeviceName(deviceName) ?? deviceNameFromUserAgent(userAgent, locale),
      tokenHash: sha256Hex(token),
      pairedAt: nowIso,
      pairedBy: clonePairedBy(pending.pairedBy),
      lastUsedAt: nowIso,
      cookieIssuedAt: nowIso,
    };
    this.devices.push(record);
    this.notifyDevicesChanged();
    if (pending.pairedBy.kind === "device") {
      this.recordActivity(
        { id: pending.pairedBy.deviceId, name: pending.pairedBy.name },
        "pair_device",
        record.name,
      );
    } else {
      this.persist(nowMs);
    }
    return { token, device: toIdentity(record) };
  }

  /** 用访问密钥登录创建新设备并记 key_login 操作记录（detail 为设备名）。 */
  loginWithKey(
    userAgent?: string,
    locale: Locale = "zh-CN",
    deviceName?: string,
  ): { token: string; device: RemoteDeviceIdentity } {
    const nowMs = this.now();
    const token = randomBytes(32).toString("base64url");
    const nowIso = new Date(nowMs).toISOString();
    const record: StoredRemoteDevice = {
      id: randomUUID(),
      name: normalizeDeviceName(deviceName) ?? deviceNameFromUserAgent(userAgent, locale),
      tokenHash: sha256Hex(token),
      pairedAt: nowIso,
      pairedBy: { kind: "key" },
      lastUsedAt: nowIso,
      cookieIssuedAt: nowIso,
    };
    this.devices.push(record);
    this.notifyDevicesChanged();
    this.recordActivity({ id: record.id, name: record.name }, "key_login", record.name);
    return { token, device: toIdentity(record) };
  }

  /** 校验设备凭据（常量时间比对 sha256）；通过后实时更新 lastUsedAt（落盘最多每分钟一次）。 */
  verify(token: string): VerifiedRemoteDevice | null {
    if (token === "") {
      return null;
    }
    const candidate = sha256Buffer(token);
    let matched: StoredRemoteDevice | null = null;
    for (const device of this.devices) {
      if (digestMatchesHex(candidate, device.tokenHash)) {
        matched = device;
      }
    }
    if (matched === null) {
      return null;
    }
    const nowMs = this.now();
    matched.lastUsedAt = new Date(nowMs).toISOString();
    if (this.lastPersistedAt === null || nowMs - this.lastPersistedAt >= LAST_USED_PERSIST_INTERVAL_MS) {
      this.persist(nowMs);
    }
    const issuedAtMs = Date.parse(matched.cookieIssuedAt);
    const renewCookie = Number.isNaN(issuedAtMs) || nowMs - issuedAtMs > this.cookieRenewMs;
    return {
      ...toIdentity(matched),
      renewCookie,
    };
  }

  /** 记录已重发续期 Cookie 的时间并落盘。 */
  markCookieIssued(deviceId: string): void {
    const device = this.devices.find((item) => item.id === deviceId);
    if (device === undefined) {
      return;
    }
    const nowMs = this.now();
    device.cookieIssuedAt = new Date(nowMs).toISOString();
    this.persist(nowMs);
  }

  /** 列出所有已配对设备与最近远程操作记录；current 标出发起请求的设备。 */
  list(currentDeviceId: string | null): RemoteDevicesResponse {
    return {
      devices: this.devices.map((device) => ({
        id: device.id,
        name: device.name,
        pairedAt: device.pairedAt,
        pairedBy: clonePairedBy(device.pairedBy),
        lastUsedAt: device.lastUsedAt,
        current: currentDeviceId !== null && device.id === currentDeviceId,
      })),
      activity: this.activity.map((entry) => ({ ...entry })),
      currentDeviceId,
    };
  }

  /** 移除指定设备；发起方为远程设备时记 remove_device 操作记录。 */
  remove(id: string, actor: RemoteDevicePairedBy): boolean {
    const index = this.devices.findIndex((item) => item.id === id);
    if (index < 0) {
      return false;
    }
    const [removed] = this.devices.splice(index, 1);
    this.notifyRevoked(id);
    this.notifyDevicesChanged();
    if (actor.kind === "device") {
      this.recordActivity(
        { id: actor.deviceId, name: actor.name },
        "remove_device",
        removed!.name,
      );
    } else {
      this.persist(this.now());
    }
    return true;
  }

  /** 清空所有已配对设备并作废当前配对码（隧道关闭、解绑、改域名时调用）。 */
  clearAll(): void {
    this.devices = [];
    this.pendingPairing = null;
    this.persist(this.now());
    this.notifyRevoked(null);
    this.notifyDevicesChanged();
  }

  /** 记一条远程操作记录（只留最近 50 条）并通知订阅者。 */
  recordActivity(
    device: { id: string; name: string },
    action: RemoteAccessAction,
    detail: string | null = null,
  ): RemoteAccessActivity {
    const nowMs = this.now();
    const entry: RemoteAccessActivity = {
      at: new Date(nowMs).toISOString(),
      deviceId: device.id,
      deviceName: device.name,
      action,
      detail,
    };
    this.activity.unshift(entry);
    if (this.activity.length > MAX_ACTIVITY_ENTRIES) {
      this.activity.length = MAX_ACTIVITY_ENTRIES;
    }
    this.persist(nowMs);
    for (const listener of this.activityListeners) {
      try {
        listener({ ...entry });
      } catch {
        // 单个监听者出错不影响落盘和其余监听者。
      }
    }
    return { ...entry };
  }

  /** 订阅设备列表变化；返回取消订阅函数。 */
  subscribeDevices(listener: () => void): () => void {
    this.deviceListeners.add(listener);
    return () => {
      this.deviceListeners.delete(listener);
    };
  }

  /** 订阅设备撤销通知（移除单台传设备 id，清空全部传 null）；返回取消订阅函数。 */
  subscribeRevoked(listener: (deviceId: string | null) => void): () => void {
    this.revokeListeners.add(listener);
    return () => {
      this.revokeListeners.delete(listener);
    };
  }

  private notifyDevicesChanged(): void {
    for (const listener of this.deviceListeners) {
      try {
        listener();
      } catch {
        // 单个监听者出错不影响其余监听者。
      }
    }
  }

  private notifyRevoked(deviceId: string | null): void {
    for (const listener of [...this.revokeListeners]) {
      try {
        listener(deviceId);
      } catch {
        // 单个监听者出错不影响其余监听者。
      }
    }
  }

  /** 订阅新的远程操作记录；返回取消订阅函数。 */
  subscribeActivity(listener: (activity: RemoteAccessActivity) => void): () => void {
    this.activityListeners.add(listener);
    return () => {
      this.activityListeners.delete(listener);
    };
  }

  private persist(nowMs: number): void {
    writePrivateJson(this.filePath, {
      devices: this.devices,
      activity: this.activity,
    } satisfies StoredRemoteDevicesFile);
    this.lastPersistedAt = nowMs;
  }
}

/** 设备凭据 Cookie 的 Set-Cookie 值：HttpOnly、Secure、SameSite=Strict、Path=/、Max-Age=34560000。 */
export function remoteDeviceSetCookie(token: string): string {
  return `${REMOTE_DEVICE_COOKIE}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${String(REMOTE_DEVICE_COOKIE_MAX_AGE_SECONDS)}`;
}

/**
 * 从 User-Agent 推导设备名：「设备 · 浏览器」（如 `iPad · Safari`）；认不出时返回本地化的「未知设备」。
 * iPadOS Safari 默认报 Macintosh，带 `Mobile/` 或触屏特征时按 iPad 处理。
 */
export function deviceNameFromUserAgent(userAgent: string | undefined, locale: Locale = "zh-CN"): string {
  const ua = userAgent?.trim() ?? "";
  if (ua === "") {
    return messagesFor(locale).http.remoteUnknownDevice;
  }
  const platform = detectPlatform(ua);
  const browser = detectBrowser(ua);
  if (platform !== null && browser !== null) {
    return `${platform} · ${browser}`;
  }
  if (platform !== null) {
    return platform;
  }
  if (browser !== null) {
    return browser;
  }
  return messagesFor(locale).http.remoteUnknownDevice;
}

function detectPlatform(ua: string): string | null {
  if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && (/Mobile\//i.test(ua) || /Touch/i.test(ua)))) {
    return "iPad";
  }
  if (/iPhone/i.test(ua)) {
    return "iPhone";
  }
  if (/Android/i.test(ua)) {
    return "Android";
  }
  if (/Windows/i.test(ua)) {
    return "Windows";
  }
  if (/Macintosh|Mac OS X|MacIntel/i.test(ua)) {
    return "Mac";
  }
  if (/Linux|X11/i.test(ua)) {
    return "Linux";
  }
  return null;
}

function detectBrowser(ua: string): string | null {
  if (/Edg\/|EdgA\/|EdgiOS\/|Edge\//i.test(ua)) {
    return "Edge";
  }
  if (/Firefox\/|FxiOS\//i.test(ua)) {
    return "Firefox";
  }
  if (/Chrome\/|CriOS\/|Chromium\//i.test(ua)) {
    return "Chrome";
  }
  if (/Safari\//i.test(ua)) {
    return "Safari";
  }
  return null;
}

function normalizeDeviceName(raw: string | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return null;
  }
  return Array.from(trimmed).slice(0, MAX_DEVICE_NAME_LENGTH).join("");
}

function toIdentity(device: StoredRemoteDevice): RemoteDeviceIdentity {
  return {
    id: device.id,
    name: device.name,
    pairedAt: device.pairedAt,
    pairedBy: clonePairedBy(device.pairedBy),
    lastUsedAt: device.lastUsedAt,
    cookieIssuedAt: device.cookieIssuedAt,
  };
}

function clonePairedBy(pairedBy: RemoteDevicePairedBy): RemoteDevicePairedBy {
  if (pairedBy.kind === "local") {
    return { kind: "local" };
  }
  if (pairedBy.kind === "key") {
    return { kind: "key" };
  }
  return { kind: "device", deviceId: pairedBy.deviceId, name: pairedBy.name };
}

function sha256Buffer(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function digestMatchesHex(candidate: Buffer, hex: string): boolean {
  if (hex.length !== 64 || !/^[0-9a-f]{64}$/i.test(hex)) {
    return false;
  }
  const stored = Buffer.from(hex, "hex");
  return stored.length === candidate.length && timingSafeEqual(candidate, stored);
}

function loadStoredFile(filePath: string): StoredRemoteDevicesFile {
  if (!existsSync(filePath)) {
    return { devices: [], activity: [] };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return { devices: [], activity: [] };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { devices: [], activity: [] };
  }
  const record = raw as Record<string, unknown>;
  const devices = Array.isArray(record["devices"])
    ? record["devices"].map(normalizeDevice).filter((item): item is StoredRemoteDevice => item !== null)
    : [];
  const activity = Array.isArray(record["activity"])
    ? record["activity"]
        .map(normalizeActivity)
        .filter((item): item is RemoteAccessActivity => item !== null)
        .slice(0, MAX_ACTIVITY_ENTRIES)
    : [];
  return { devices, activity };
}

function normalizeDevice(value: unknown): StoredRemoteDevice | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const item = value as Record<string, unknown>;
  const pairedBy = normalizePairedBy(item["pairedBy"]);
  if (
    typeof item["id"] !== "string" ||
    typeof item["name"] !== "string" ||
    typeof item["tokenHash"] !== "string" ||
    typeof item["pairedAt"] !== "string" ||
    typeof item["lastUsedAt"] !== "string" ||
    typeof item["cookieIssuedAt"] !== "string" ||
    pairedBy === null
  ) {
    return null;
  }
  return {
    id: item["id"],
    name: item["name"],
    tokenHash: item["tokenHash"],
    pairedAt: item["pairedAt"],
    pairedBy,
    lastUsedAt: item["lastUsedAt"],
    cookieIssuedAt: item["cookieIssuedAt"],
  };
}

function normalizePairedBy(value: unknown): RemoteDevicePairedBy | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const item = value as Record<string, unknown>;
  if (item["kind"] === "local") {
    return { kind: "local" };
  }
  if (item["kind"] === "key") {
    return { kind: "key" };
  }
  if (
    item["kind"] === "device" &&
    typeof item["deviceId"] === "string" &&
    typeof item["name"] === "string"
  ) {
    return { kind: "device", deviceId: item["deviceId"], name: item["name"] };
  }
  return null;
}

function normalizeActivity(value: unknown): RemoteAccessActivity | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const item = value as Record<string, unknown>;
  if (
    typeof item["at"] !== "string" ||
    typeof item["deviceId"] !== "string" ||
    typeof item["deviceName"] !== "string" ||
    typeof item["action"] !== "string" ||
    !VALID_ACTIONS.has(item["action"] as RemoteAccessAction) ||
    (item["detail"] !== null && typeof item["detail"] !== "string")
  ) {
    return null;
  }
  return {
    at: item["at"],
    deviceId: item["deviceId"],
    deviceName: item["deviceName"],
    action: item["action"] as RemoteAccessAction,
    detail: item["detail"],
  };
}
