import type { FastifyRequest } from "fastify";
import { ApiError } from "../../application/api-error.js";
import type { RemoteDeviceIdentity } from "../../application/remote-access/remote-devices.js";

declare module "fastify" {
  interface FastifyRequest {
    /** 是否经远程访问隧道域名进入的请求（与本机 loopback 请求区分）。 */
    remote: boolean;
    /** 经远程请求通过设备凭据校验后挂上的设备；本机请求或未通过校验时为 null。 */
    remoteDevice: RemoteDeviceIdentity | null;
    /** 路由返回 2xx 但未发生实际变更（如建隧道命中 DNS 冲突），跳过远程操作记录。 */
    skipRemoteActivity: boolean;
  }
}

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
/** 严格的 Host 形态：只允许 `主机名(:端口)?` 或 `[IPv6](:端口)?`，禁止 `@`、路径、查询串、空白等。 */
const STRICT_HOST_PATTERN = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::[0-9]{1,5})?$/;

export interface LoopbackGuardOptions {
  /** 远程访问开启且连接中/已连接时返回隧道域名（如 `su.suduo.dev`），否则返回 null。 */
  remoteHost?: () => string | null;
}

/** 默认只接受 loopback Host；远程访问开启时额外放行配置的隧道域名，并校验同源 Origin。 */
export class LoopbackGuard {
  private readonly remoteHost: () => string | null;

  constructor(options: LoopbackGuardOptions = {}) {
    this.remoteHost = options.remoteHost ?? (() => null);
  }

  guard(request: FastifyRequest): void {
    const host = request.headers.host;
    if (!host) {
      throw new ApiError(403, "ORIGIN_REJECTED", (t) => t.http.hostMissing);
    }
    const hostname = parseHostHostname(host);
    if (isLoopback(hostname)) {
      request.remote = false;
      if (WRITE_METHODS.has(request.method)) {
        assertSameLoopbackOrigin(request.headers.origin, host);
      }
      return;
    }
    const allowedRemote = normalizeRemoteHost(this.remoteHost());
    if (allowedRemote !== null && matchesRemoteHost(host, allowedRemote)) {
      request.remote = true;
      if (WRITE_METHODS.has(request.method)) {
        assertExactRemoteOrigin(request.headers.origin, allowedRemote);
      }
      return;
    }
    throw new ApiError(403, "ORIGIN_REJECTED", (t) => t.http.hostNotLoopback);
  }
}

/** 规范化隧道域名（去首尾空白、转小写）；含路径、端口、空白或为空时视作不可用。 */
export function normalizeRemoteHost(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "" || trimmed.includes("/") || trimmed.includes(":") || /\s/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/** 严格校验并解析 Host 请求头里的主机名；不符合 `主机名(:端口)?` 或 `[IPv6](:端口)?` 一律返回 null。 */
export function parseStrictHostHostname(host: string): string | null {
  if (!STRICT_HOST_PATTERN.test(host)) {
    return null;
  }
  try {
    return new URL("http://" + host).hostname;
  } catch {
    return null;
  }
}

function parseHostHostname(host: string): string {
  const hostname = parseStrictHostHostname(host);
  if (hostname === null) {
    throw new ApiError(403, "ORIGIN_REJECTED", (t) => t.http.hostInvalid);
  }
  return hostname;
}

function matchesRemoteHost(host: string, allowedRemote: string): boolean {
  const lower = host.toLowerCase();
  return lower === allowedRemote || lower === `${allowedRemote}:443`;
}

function assertSameLoopbackOrigin(
  origin: string | undefined,
  host: string | undefined,
): void {
  if (!origin || origin === "null" || !host) {
    throw new ApiError(403, "ORIGIN_REJECTED", (t) => t.http.originRequired);
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch (error) {
    throw new ApiError(403, "ORIGIN_REJECTED", (t) => t.http.originInvalid, undefined, {
      cause: error,
    });
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    !isLoopback(url.hostname) ||
    url.host !== host
  ) {
    throw new ApiError(403, "ORIGIN_REJECTED", (t) => t.http.originMismatch);
  }
}

function assertExactRemoteOrigin(origin: string | undefined, remoteHost: string): void {
  if (!origin || origin === "null") {
    throw new ApiError(403, "ORIGIN_REJECTED", (t) => t.http.originRequired);
  }
  try {
    new URL(origin);
  } catch (error) {
    throw new ApiError(403, "ORIGIN_REJECTED", (t) => t.http.originInvalid, undefined, {
      cause: error,
    });
  }
  if (origin !== `https://${remoteHost}`) {
    throw new ApiError(403, "ORIGIN_REJECTED", (t) => t.http.originMismatch);
  }
}

function isLoopback(hostname: string): boolean {
  return (
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "[::1]" ||
    hostname === "::1"
  );
}
