/**
 * 对 Lark 的一次 HTTP 请求（需求看板接入 Lark X2）：超时用 AbortSignal.timeout（同 RequirementsRemoteClient），
 * 不跟随跳转（`redirect: "error"`），响应按 JSON 解析（不是 JSON 时 body 为 null，由调用方按状态码判断）。
 *
 * 脱敏（技术设计 K16）：凡是要进报错文字或日志的内容，一律先遮掉 Basic 请求头、`client_secret`、`device_code`、
 * access / refresh token。调用方把这次请求里出现的密钥放进 `secrets`，再加上按形状认出的几类兜底。
 */

export interface LarkFetchInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  redirect: "error";
  signal: AbortSignal;
}

/** fetch 的响应里用得到的部分（undici 的 Response 与 Node 内置的都满足）。 */
export interface LarkResponseLike {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** 发请求的函数：生产里是带代理 dispatcher 的 undici fetch（proxy-dispatcher.ts），测试里指向本地假服务。 */
export type LarkFetch = (url: string, init: LarkFetchInit) => Promise<LarkResponseLike>;

/** 连不上（DNS、拒绝连接、超时、代理不通）：说明文字已脱敏。 */
export class LarkNetworkError extends Error {
  constructor(
    message: string,
    /** 网络错误码（ECONNREFUSED、TimeoutError 等），没有为 null。 */
    readonly networkCode: string | null,
  ) {
    super(message);
    this.name = "LarkNetworkError";
  }
}

export interface LarkHttpRequest {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
  headers?: Record<string, string>;
  /** application/x-www-form-urlencoded 请求体（OAuth 端点）。 */
  form?: Record<string, string>;
  /** JSON 请求体（续期端点与开放接口）。 */
  json?: unknown;
  timeoutMs?: number;
  /** 这次请求里出现的密钥：报错文字里一律遮掉。 */
  secrets: readonly string[];
}

export interface LarkHttpResponse {
  status: number;
  /** JSON 对象；不是 JSON 或不是对象时为 null。 */
  body: Record<string, unknown> | null;
}

export const LARK_REQUEST_TIMEOUT_MS = 15_000;

export async function larkSend(fetch: LarkFetch, request: LarkHttpRequest): Promise<LarkHttpResponse> {
  const headers: Record<string, string> = { Accept: "application/json", ...request.headers };
  let body: string | undefined;
  if (request.form !== undefined) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(request.form).toString();
  } else if (request.json !== undefined) {
    headers["Content-Type"] = "application/json; charset=utf-8";
    body = JSON.stringify(request.json);
  }
  let text: string;
  let status: number;
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers,
      ...(body === undefined ? {} : { body }),
      redirect: "error",
      signal: AbortSignal.timeout(request.timeoutMs ?? LARK_REQUEST_TIMEOUT_MS),
    });
    status = response.status;
    text = await response.text();
  } catch (error) {
    throw new LarkNetworkError(redactSecrets(describeNetworkError(error), request.secrets), networkErrorCode(error));
  }
  return { status, body: parseObject(text) };
}

/** 取一张小图（头像）：只认 image/*、不超过 maxBytes，转成 data: 地址；拿不到返回 null。 */
export async function larkFetchImageDataUrl(fetch: LarkFetch, url: string, maxBytes: number, timeoutMs = 5_000): Promise<string | null> {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return null;
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "image/*" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status !== 200) return null;
    const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!/^image\/(png|jpeg|gif|webp)$/u.test(type)) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0 || bytes.length > maxBytes) return null;
    return `data:${type};base64,${bytes.toString("base64")}`;
  } catch {
    return null;
  }
}

const REDACTED = "[redacted]";

/**
 * 遮掉文字里的密钥：先按值遮（这次请求里出现的 App Secret、令牌、device_code），再按形状兜底
 * （Basic / Bearer 请求头、表单与 JSON 里的敏感字段、Lark 用户令牌 `u-…` / `ur-…`）。
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret.length < 4) continue;
    result = result.split(secret).join(REDACTED);
  }
  return result
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/giu, `$1 ${REDACTED}`)
    .replace(/\b((?:client_secret|device_code|refresh_token|access_token|token)=)[^&\s"']+/giu, `$1${REDACTED}`)
    .replace(/("(?:client_secret|device_code|refresh_token|access_token|token)"\s*:\s*")[^"]*"/giu, `$1${REDACTED}"`)
    .replace(/\b(?:u|ur|t)-[A-Za-z0-9._-]{16,}/gu, REDACTED);
}

function parseObject(text: string): Record<string, unknown> | null {
  if (text.trim() === "") return null;
  try {
    const value = JSON.parse(text) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function describeNetworkError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  const causeText = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  return causeText !== "" && causeText !== error.message ? `${error.message}: ${causeText}` : error.message;
}

function networkErrorCode(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const cause = (error as { cause?: unknown }).cause as { code?: unknown } | undefined;
  if (cause !== undefined && cause !== null && typeof cause.code === "string") return cause.code;
  const own = (error as { code?: unknown }).code;
  if (typeof own === "string") return own;
  return error.name === "TimeoutError" || error.name === "AbortError" ? error.name : null;
}
