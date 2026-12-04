import type { PushSubscriptionKeys } from "@suduo/client-contracts";
import { isRemote } from "./remote.js";

/** Service Worker 通知点击后发给页面的站内跳转消息类型。 */
export const SW_NAVIGATE_MESSAGE_TYPE = "suduo:navigate";

export type PushCapability = "local" | "ios_need_install" | "unsupported" | "supported";

export interface PushEnv {
  remote: boolean;
  protocol: string;
  userAgent: string;
  maxTouchPoints: number;
  navigatorStandalone: boolean;
  displayModeStandalone: boolean;
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  hasNotification: boolean;
}

/** 是否为 iPhone / iPad / iPod（含桌面 UA 的 iPadOS）。 */
export function isIosDevice(userAgent: string, maxTouchPoints = 0): boolean {
  return (
    /\b(iPhone|iPad|iPod)\b/i.test(userAgent) ||
    (/\bMacintosh\b/i.test(userAgent) && maxTouchPoints > 1)
  );
}

/** 是否从主屏幕以 standalone 模式打开。 */
export function isStandaloneDisplayMode(): boolean {
  const navigatorStandalone =
    typeof navigator !== "undefined" &&
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  const displayModeStandalone =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(display-mode: standalone)").matches;
  return navigatorStandalone || displayModeStandalone;
}

export function readPushEnv(): PushEnv {
  const hasWindow = typeof window !== "undefined";
  const hasNavigator = typeof navigator !== "undefined";
  const protocol = hasWindow && typeof window.location !== "undefined" ? window.location.protocol : "";
  const userAgent = hasNavigator ? navigator.userAgent : "";
  const maxTouchPoints = hasNavigator ? (navigator.maxTouchPoints ?? 0) : 0;
  const navigatorStandalone =
    hasNavigator && (navigator as Navigator & { standalone?: boolean }).standalone === true;
  const displayModeStandalone =
    hasWindow &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(display-mode: standalone)").matches;
  return {
    remote: isRemote(),
    protocol,
    userAgent,
    maxTouchPoints,
    navigatorStandalone,
    displayModeStandalone,
    hasServiceWorker: hasNavigator && "serviceWorker" in navigator,
    hasPushManager: hasWindow && "PushManager" in window,
    hasNotification: hasWindow && "Notification" in window,
  };
}

/** 判断当前设备与浏览器的推送能力状态。 */
export function detectPushCapability(env: PushEnv = readPushEnv()): PushCapability {
  if (!env.remote) return "local";
  const standalone = env.navigatorStandalone || env.displayModeStandalone;
  // iOS 在普通 Safari 标签页里不暴露 PushManager / Notification，必须先于能力检测给出「添加到主屏幕」引导。
  if (isIosDevice(env.userAgent, env.maxTouchPoints) && !standalone) {
    return "ios_need_install";
  }
  if (env.protocol === "https:" && env.hasServiceWorker && env.hasPushManager && env.hasNotification) {
    return "supported";
  }
  return "unsupported";
}

/** 只在远程 HTTPS 且支持 Service Worker 时注册 `/sw.js`，本机访问不注册。 */
export function shouldRegisterServiceWorker(
  env: Pick<PushEnv, "remote" | "protocol" | "hasServiceWorker"> = readPushEnv(),
): boolean {
  return env.remote && env.protocol === "https:" && env.hasServiceWorker;
}

/** 在远程 HTTPS 环境下注册 `/sw.js`；不满足条件或注册失败时返回 null，不抛错。 */
export async function registerPushServiceWorker(
  env: Pick<PushEnv, "remote" | "protocol" | "hasServiceWorker"> = readPushEnv(),
): Promise<ServiceWorkerRegistration | null> {
  if (!shouldRegisterServiceWorker(env)) return null;
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  if (typeof navigator.serviceWorker.register !== "function") return null;
  try {
    return await navigator.serviceWorker.register("/sw.js");
  } catch {
    return null;
  }
}

/**
 * 获取当前 `/sw.js` 的 ServiceWorkerRegistration：
 * 读取已有订阅时优先用 `getRegistration()`，避免在尚未注册时 `navigator.serviceWorker.ready` 永久挂起；
 * 开启推送时传入 `registerIfMissing = true`，先校验 `shouldRegisterServiceWorker()` 再注册，
 * 并在返回前等待 `navigator.serviceWorker.ready` 确保 SW 已激活。
 */
export async function resolveServiceWorkerRegistration(
  registerIfMissing = false,
  env: Pick<PushEnv, "remote" | "protocol" | "hasServiceWorker"> = readPushEnv(),
): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  const sw = navigator.serviceWorker;
  if (typeof sw.getRegistration === "function") {
    const existing = await sw.getRegistration();
    if (existing !== undefined) {
      return sw.ready !== undefined ? await sw.ready : existing;
    }
    if (!registerIfMissing) return null;
    if (!shouldRegisterServiceWorker(env)) return null;
    if (typeof sw.register !== "function") return null;
    const registered = await sw.register("/sw.js");
    return sw.ready !== undefined ? await sw.ready : registered;
  }
  if (sw.ready !== undefined) {
    return await sw.ready;
  }
  return null;
}

/** base64url 字符串转 `Uint8Array<ArrayBuffer>`（用于 `pushManager.subscribe({ applicationServerKey })`）。 */
export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const normalized = base64Url.replace(/-/g, "+").replace(/_/g, "/");
  const padding = "=".repeat((4 - (normalized.length % 4)) % 4);
  const raw = atob(normalized + padding);
  const buffer = new ArrayBuffer(raw.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

/** `ArrayBuffer` 转 base64url（无尾部 `=`）。 */
export function arrayBufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function normalizeBase64Url(value: string): string {
  return value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** 从浏览器的 `PushSubscription` 提取服务端 `PUT /api/v1/push/subscription` 所需的 endpoint 与 keys。 */
export function extractPushSubscriptionPayload(subscription: PushSubscription): {
  endpoint: string;
  keys: PushSubscriptionKeys;
} {
  const json = typeof subscription.toJSON === "function" ? subscription.toJSON() : null;
  const jsonKeys = json?.keys;
  if (
    jsonKeys !== undefined &&
    typeof jsonKeys["p256dh"] === "string" &&
    jsonKeys["p256dh"] !== "" &&
    typeof jsonKeys["auth"] === "string" &&
    jsonKeys["auth"] !== ""
  ) {
    return {
      endpoint: subscription.endpoint,
      keys: {
        p256dh: normalizeBase64Url(jsonKeys["p256dh"]),
        auth: normalizeBase64Url(jsonKeys["auth"]),
      },
    };
  }
  const p256dhBuf = typeof subscription.getKey === "function" ? subscription.getKey("p256dh") : null;
  const authBuf = typeof subscription.getKey === "function" ? subscription.getKey("auth") : null;
  if (p256dhBuf === null || authBuf === null) {
    throw new Error("PushSubscription missing p256dh or auth keys");
  }
  return {
    endpoint: subscription.endpoint,
    keys: {
      p256dh: arrayBufferToBase64Url(p256dhBuf),
      auth: arrayBufferToBase64Url(authBuf),
    },
  };
}

/** 前台同步 App 图标角标：count > 0 设角标，count <= 0 清角标；不支持的平台静默跳过。 */
export function syncAppBadge(count: number): void {
  if (typeof navigator === "undefined") return;
  const nav = navigator as Navigator & {
    setAppBadge?: (contents?: number) => Promise<void> | void;
    clearAppBadge?: () => Promise<void> | void;
  };
  try {
    if (count > 0) {
      if (typeof nav.setAppBadge === "function") {
        void Promise.resolve(nav.setAppBadge(count)).catch(() => undefined);
      }
      return;
    }
    if (typeof nav.clearAppBadge === "function") {
      void Promise.resolve(nav.clearAppBadge()).catch(() => undefined);
    } else if (typeof nav.setAppBadge === "function") {
      void Promise.resolve(nav.setAppBadge(0)).catch(() => undefined);
    }
  } catch {
    // 忽略平台权限或不支持引发的异常。
  }
}

// ---------- Service Worker 跳转消息桥接 ----------

type NavigateHandler = (url: string) => void;

let activeNavigateHandler: NavigateHandler | null = null;
let pendingNavigationUrl: string | null = null;
let swMessageBound = false;

export const FALLBACK_INTERNAL_URL = "/attention";

function hasUnsafeUrlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) {
      return true;
    }
  }
  return false;
}

/**
 * 与 `public/sw.js` 的 `safeUrlPath` 共用同一规则：
 * 去首尾空白后拒绝控制字符 `[\u0000-\u001f\u007f]` 与反斜杠 `\`，再用 `new URL(value, origin)` 严格核对同源，
 * 通过时返回规范化后的 `pathname + search + hash`，否则返回 null。
 */
export function parseSafeInternalUrl(raw: unknown, origin?: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "" || hasUnsafeUrlChar(trimmed)) return null;
  const baseOrigin =
    origin ?? (typeof window !== "undefined" && typeof window.location !== "undefined" ? window.location.origin : "");
  if (baseOrigin === "" || baseOrigin === "null") return null;
  try {
    const parsed = new URL(trimmed, baseOrigin);
    if (parsed.origin !== baseOrigin) return null;
    const normalized = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    if (!normalized.startsWith("/") || normalized.startsWith("//")) {
      return null;
    }
    return normalized;
  } catch {
    return null;
  }
}

/** 将站内地址规范化为安全的相对路径；非法或跨源时回退到 `/attention`。 */
export function safeInternalUrl(raw: unknown, origin?: string): string {
  return parseSafeInternalUrl(raw, origin) ?? FALLBACK_INTERNAL_URL;
}

function handleServiceWorkerMessage(event: MessageEvent): void {
  if (
    typeof event.origin === "string" &&
    event.origin !== "" &&
    typeof window !== "undefined" &&
    event.origin !== window.location.origin
  ) {
    return;
  }
  const data = event.data as { type?: unknown; url?: unknown } | null;
  if (data === null || typeof data !== "object") return;
  if (data.type !== SW_NAVIGATE_MESSAGE_TYPE) return;
  const safeUrl = parseSafeInternalUrl(data.url);
  if (safeUrl === null) return;
  if (activeNavigateHandler !== null) {
    activeNavigateHandler(safeUrl);
  } else {
    pendingNavigationUrl = safeUrl;
  }
}

/** 挂载 `navigator.serviceWorker` 的 message 监听（幂等，页面启动时调用）。 */
export function initServiceWorkerNavigationListener(): void {
  if (swMessageBound) return;
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  if (typeof navigator.serviceWorker.addEventListener !== "function") return;
  navigator.serviceWorker.addEventListener("message", handleServiceWorkerMessage);
  swMessageBound = true;
}

/**
 * 路由挂载后登记站内跳转处理器；同时确保消息监听已就绪，并冲刷挂载前到达的待跳转地址。
 */
export function bindServiceWorkerNavigation(handler: NavigateHandler): () => void {
  initServiceWorkerNavigationListener();
  activeNavigateHandler = handler;
  if (pendingNavigationUrl !== null) {
    const target = pendingNavigationUrl;
    pendingNavigationUrl = null;
    handler(target);
  }
  return () => {
    if (activeNavigateHandler === handler) {
      activeNavigateHandler = null;
    }
  };
}

/** 仅供单测重置模块内桥接状态。 */
export function resetPushNavigationForTest(): void {
  if (
    swMessageBound &&
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    typeof navigator.serviceWorker.removeEventListener === "function"
  ) {
    navigator.serviceWorker.removeEventListener("message", handleServiceWorkerMessage);
  }
  activeNavigateHandler = null;
  pendingNavigationUrl = null;
  swMessageBound = false;
}
