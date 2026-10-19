import { LARK_API_ERROR_CODES, LarkApiError, type LarkApiErrorKind } from "./lark-errors.js";
import { larkSend, LarkNetworkError, redactSecrets, type LarkFetch, type LarkHttpResponse } from "./lark-http.js";

/**
 * 令牌来源（K15）：LarkAuth 实现它。以后加应用身份（tenant_access_token）只换这一层。
 * 失败一律抛 LarkApiError（not_configured / not_logged_in / needs_relogin / app_error / network / other）。
 */
export interface LarkTokenSource {
  accessToken(): Promise<string>;
  /** 业务接口说令牌失效之后：文件里有更新的就用它，没有就续期一次（K17）。 */
  recoverAccessToken(rejected: string): Promise<string>;
  /** 开放接口地址（按应用的站点）。 */
  openBaseUrl(): string;
}

export interface LarkRequest {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** `/open-apis/...`。 */
  path: string;
  query?: Readonly<Record<string, string | number | boolean | undefined>>;
  body?: unknown;
  timeoutMs?: number;
  /** false：限流时不在这里等一下再试（写入由 LarkChangeExecutor 统一重试，免得两层重试叠在一起，X4 复核）。 */
  retryRateLimit?: boolean;
}

/** 限流后等这么久重试一次（技术设计 4.0「限流 → 等待后重试」）。 */
const RATE_LIMIT_RETRY_MS = 1_000;

/**
 * Lark 开放接口的客户端基础（需求看板接入 Lark X2；技术设计 4.0、K15、K17）：以登录者本人的令牌请求 `{open}`，
 * 回 `{code: 0, data}` 时交出 data；令牌失效（HTTP 401 或令牌失效错误码）先看文件里有没有更新的令牌、没有就续期一次再试，
 * 续期后仍失败按原文说明、不改登录状态；其余错误归类成 LarkApiError。业务接口（看板、行、文档）由 X3 起在它上面加。
 */
export class LarkClient {
  constructor(
    private readonly deps: {
      tokens: LarkTokenSource;
      fetch: LarkFetch;
      sleep?: (ms: number) => Promise<void>;
    },
  ) {}

  async request<T = unknown>(request: LarkRequest): Promise<T> {
    const baseUrl = this.deps.tokens.openBaseUrl();
    let token = await this.deps.tokens.accessToken();
    let response = await this.send(baseUrl, request, token);
    if (isTokenInvalid(response)) {
      token = await this.deps.tokens.recoverAccessToken(token);
      response = await this.send(baseUrl, request, token);
      if (isTokenInvalid(response)) {
        // 续期成功后仍说令牌失效：按原文说明，不改登录状态（K17）。
        throw toError(response, [token], "other");
      }
    }
    if (classify(response) === "rate_limited" && request.retryRateLimit !== false) {
      await (this.deps.sleep ?? defaultSleep)(RATE_LIMIT_RETRY_MS);
      response = await this.send(baseUrl, request, token);
    }
    const kind = classify(response);
    if (kind !== null) throw toError(response, [token], kind);
    const body = response.body!;
    return (body["data"] ?? null) as T;
  }

  private async send(baseUrl: string, request: LarkRequest, token: string): Promise<LarkHttpResponse> {
    try {
      return await larkSend(this.deps.fetch, {
        method: request.method,
        url: `${baseUrl}${request.path}${queryString(request.query)}`,
        headers: { Authorization: `Bearer ${token}` },
        ...(request.body === undefined ? {} : { json: request.body }),
        ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
        secrets: [token],
      });
    } catch (error) {
      if (error instanceof LarkNetworkError) throw new LarkApiError("network", error.message, { code: error.networkCode });
      throw error;
    }
  }
}

/** 一次响应是不是「令牌失效」。错误码见 LARK_API_ERROR_CODES.tokenInvalid（X3 已按文档核对）。 */
export function isTokenInvalid(response: LarkHttpResponse): boolean {
  if (response.status === 401) return true;
  const code = codeOf(response);
  return code !== null && LARK_API_ERROR_CODES.tokenInvalid.has(code);
}

/** 归类一次响应；成功（`code` 为 0 或没有、HTTP 2xx、是 JSON）返回 null。 */
export function classify(response: LarkHttpResponse): Exclude<LarkApiErrorKind, "not_configured" | "not_logged_in" | "needs_relogin" | "app_error"> | null {
  const code = codeOf(response);
  if (response.status >= 200 && response.status < 300 && response.body !== null && (code === null || code === 0)) return null;
  if (code !== null) {
    if (LARK_API_ERROR_CODES.rateLimited.has(code)) return "rate_limited";
    if (LARK_API_ERROR_CODES.permission.has(code)) return "permission";
    if (LARK_API_ERROR_CODES.notFound.has(code)) return "not_found";
  }
  if (response.status === 429) return "rate_limited";
  if (response.status === 403) return "permission";
  if (response.status === 404) return "not_found";
  if (response.status >= 500) return "network";
  return "other";
}

function toError(response: LarkHttpResponse, secrets: readonly string[], kind: LarkApiErrorKind): LarkApiError {
  const body = response.body;
  const message = body === null ? "" : typeof body["msg"] === "string" ? body["msg"] : typeof body["message"] === "string" ? body["message"] : "";
  const code = codeOf(response);
  const text = message === "" ? `HTTP ${String(response.status)}` : message;
  return new LarkApiError(kind, redactSecrets(text, secrets), { code, httpStatus: response.status });
}

function codeOf(response: LarkHttpResponse): number | null {
  const code = response.body?.["code"];
  return typeof code === "number" && Number.isFinite(code) ? code : null;
}

function queryString(query: LarkRequest["query"]): string {
  if (query === undefined) return "";
  const parameters = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) parameters.set(key, String(value));
  }
  const rendered = parameters.toString();
  return rendered === "" ? "" : `?${rendered}`;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
