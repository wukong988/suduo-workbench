import { isRemote } from "../app/remote.js";

/**
 * 本机服务连通性与远程源站状态（手机端适配技术设计 §2.8）：
 * - 请求在网络层失败（fetch 抛出，非主动取消）→ 视为与服务断开（`offline`）；
 * - 浏览器 `navigator.onLine === false` → 顶部细条提示「网络已断开」；
 * - 远程访问下收到 Cloudflare 源站不可达（502 / 503 / 504 / 520–530，且响应不是 SuDuo 的 JSON）→
 *   判为「Mac 上的 SuDuo 连不上」，整页切换至 `RemoteHostUnavailablePage`，重试每次探测 `/healthz`；
 * - 任意一次拿到来自 SuDuo 的 HTTP 响应 → 视为已连通并清除上述状态。
 */
export type Connectivity = "online" | "offline";

let state: Connectivity = "online";
let offlineSince: number | null = null;
const listeners = new Set<() => void>();

let remoteHostUnavailable = false;
const remoteHostListeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function emitRemoteHost(): void {
  for (const listener of remoteHostListeners) listener();
}

export function markRequestReachedServer(): void {
  if (remoteHostUnavailable) {
    remoteHostUnavailable = false;
    emitRemoteHost();
  }
  if (state === "online") return;
  state = "online";
  offlineSince = null;
  emit();
}

export function markRequestNetworkFailure(error: unknown): void {
  if (error instanceof DOMException && error.name === "AbortError") return;
  if (state === "offline") return;
  state = "offline";
  offlineSince = Date.now();
  emit();
}

export function getConnectivity(): Connectivity {
  return state;
}

export function getOfflineSince(): number | null {
  return offlineSince;
}

export function subscribeConnectivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 浏览器自身是否报告网络已断开（`navigator.onLine === false`）。 */
export function isBrowserOffline(): boolean {
  if (typeof navigator === "undefined") return false;
  return navigator.onLine === false;
}

/** 订阅浏览器的 `online` / `offline` 事件。 */
export function subscribeBrowserOnline(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}

/** Cloudflare 源站不可达状态码：502 / 503 / 504 / 520–530。 */
export function isCloudflareOriginStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 530);
}

/** 是否是 SuDuo 本机服务返回的标准错误 JSON（带 `error.code` 字符串）。 */
export function isSuDuoErrorPayload(payload: unknown): boolean {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return false;
  const error = (payload as { error?: unknown }).error;
  if (error === null || typeof error !== "object" || Array.isArray(error)) return false;
  return typeof (error as { code?: unknown }).code === "string";
}

/**
 * 远程访问下，判断一个 HTTP 响应是否属于「Cloudflare 源站不可达（Mac 上的 SuDuo 连不上）」：
 * 必须处于远程访问模式、状态码为 502/503/504/520–530，且响应体不是 SuDuo 自己的 JSON。
 */
export function isRemoteHostUnavailableResponse(
  status: number,
  payload: unknown,
  remote = isRemote(),
): boolean {
  if (!remote) return false;
  if (!isCloudflareOriginStatus(status)) return false;
  return !isSuDuoErrorPayload(payload);
}

export function isRemoteHostUnavailable(): boolean {
  return remoteHostUnavailable;
}

export function markRemoteHostUnavailable(): void {
  if (remoteHostUnavailable) return;
  remoteHostUnavailable = true;
  emitRemoteHost();
}

export function clearRemoteHostUnavailable(): void {
  if (!remoteHostUnavailable) return;
  remoteHostUnavailable = false;
  emitRemoteHost();
}

export function subscribeRemoteHostUnavailable(listener: () => void): () => void {
  remoteHostListeners.add(listener);
  return () => remoteHostListeners.delete(listener);
}

/**
 * 记录一次非 2xx HTTP 响应的结果：
 * 若是远程访问下的 Cloudflare 源站不可达，切到「Mac 连不上」整页；否则视为已到达本机服务。
 */
export function noteHttpErrorResponse(status: number, payload: unknown, remote = isRemote()): void {
  if (isRemoteHostUnavailableResponse(status, payload, remote)) {
    markRemoteHostUnavailable();
    return;
  }
  markRequestReachedServer();
}

/**
 * 探测 Mac 上的本机 SuDuo 服务是否已恢复：请求 `/healthz`，返回 2xx 且能解析为 JSON 即自动恢复。
 */
export async function probeRemoteHost(fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const response = await fetchImpl("/healthz", {
      method: "GET",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return false;
    const body = (await response.json().catch(() => null)) as unknown;
    if (body === null || typeof body !== "object") return false;
    markRequestReachedServer();
    return true;
  } catch {
    return false;
  }
}

/** 仅供测试复位。 */
export function resetConnectivityForTest(): void {
  state = "online";
  offlineSince = null;
  remoteHostUnavailable = false;
  emit();
  emitRemoteHost();
}
