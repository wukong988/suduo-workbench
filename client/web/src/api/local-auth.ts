import { LOCAL_AUTH_STATUS_PATH, type LocalAuthStatusResponse } from "@suduo/client-contracts";

/**
 * 本机接口凭口令（ADR-0026）：页面经 SuDuo 启动入口打开时带着会话 Cookie；没有（书签直接打开、本机服务重启过）时
 * 接口回 401 `LOCAL_AUTH_REQUIRED`，整页切到「请从 SuDuo 启动入口打开」；经远程访问的域名打开、设备还没配对时回
 * `REMOTE_DEVICE_REQUIRED`，整页切到「这台设备还没有配对」（AppRoot 按页面地址区分）。
 *
 * - 普通请求、上传、直接 fetch 的预览收到这个 401 → `noteUnauthorized`；
 * - 实时事件（EventSource）带不出状态码：连接出错时 `probeLocalAuth` 问一次口令状态。
 */

let required = false;
const listeners = new Set<() => void>();
let probing: Promise<void> | null = null;
let lastProbeAt = 0;
/** 两次探测的最小间隔：EventSource 断线时浏览器会反复重连、反复报错。只从上一次问到结果算起（连不上不算）。 */
const PROBE_INTERVAL_MS = 5_000;

export const LOCAL_AUTH_REQUIRED_CODE = "LOCAL_AUTH_REQUIRED";
export const REMOTE_DEVICE_REQUIRED_CODE = "REMOTE_DEVICE_REQUIRED";

export function isLocalAuthRequired(): boolean {
  return required;
}

export function subscribeLocalAuth(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function markLocalAuthRequired(): void {
  if (required) return;
  required = true;
  for (const listener of listeners) listener();
}

/**
 * 接口回了 401 且错误码是 LOCAL_AUTH_REQUIRED 或 REMOTE_DEVICE_REQUIRED。别的 401（例如远程需求服务的登录过期 AUTH_INVALID）不算；
 * 读不到错误码的（直接 fetch 的文件预览）用 probeLocalAuth 问。
 */
export function noteUnauthorized(status: number, code: string | null | undefined): void {
  if (status === 401 && (code === LOCAL_AUTH_REQUIRED_CODE || code === REMOTE_DEVICE_REQUIRED_CODE)) markLocalAuthRequired();
}

/** 实时事件连不上时问一次：确实没带有效口令才切页面（网络断了、服务停了不算，交给连接横幅）。 */
export function probeLocalAuth(): Promise<void> {
  if (required || typeof fetch !== "function") return Promise.resolve();
  if (probing !== null) return probing;
  if (Date.now() - lastProbeAt < PROBE_INTERVAL_MS) return Promise.resolve();
  probing = (async () => {
    try {
      const response = await fetch(LOCAL_AUTH_STATUS_PATH, { headers: { Accept: "application/json" } });
      // 问到了才开始节流：服务停着时连不上不算，服务重启回来后（实时事件会因 401 断开、不再重连）下一次出错还会再问。
      lastProbeAt = Date.now();
      if (!response.ok) return;
      const body = (await response.json()) as Partial<LocalAuthStatusResponse>;
      if (body.authenticated === false) markLocalAuthRequired();
    } catch {
      // 连不上：不是口令的问题。
    } finally {
      probing = null;
    }
  })();
  return probing;
}

/** 仅供测试复位。 */
export function resetLocalAuthForTest(): void {
  required = false;
  probing = null;
  lastProbeAt = 0;
  for (const listener of listeners) listener();
}
