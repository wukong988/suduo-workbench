import type { LarkAppErrorReason, LarkReloginReason, LarkSite } from "@suduo/client-contracts";
import type { LarkEndpoints } from "./lark-endpoints.js";
import { LARK_APP_ERROR_CODES, LARK_RELOGIN_CODES, LarkApiError } from "./lark-errors.js";
import { larkSend, LarkNetworkError, redactSecrets, type LarkFetch, type LarkHttpResponse } from "./lark-http.js";

/**
 * Lark 登录与令牌的 HTTP 调用（需求看板接入 Lark X2；技术设计 K16、K17、K18、K19、12.5）：设备授权、查一次授权结果、
 * 续期、撤销、取账号信息。都是不带状态的函数，状态（登录会话、代次、续期单飞）在 application/lark/lark-auth.ts。
 *
 * 连不上（含 Lark 5xx、回的不是 JSON）一律抛 LarkNetworkError；Lark 明确给出的结果按种类返回，由调用方决定怎么处理。
 * 报错文字都已脱敏（Basic 请求头、client_secret、device_code、令牌）。
 */

export interface LarkAppCredentials {
  site: LarkSite;
  appId: string;
  appSecret: string;
}

export interface LarkOAuthContext {
  fetch: LarkFetch;
  endpoints: LarkEndpoints;
  app: LarkAppCredentials;
  timeoutMs?: number;
}

export const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export interface LarkDeviceAuthorization {
  deviceCode: string;
  userCode: string;
  /** `verification_uri_complete`（没有时退回 `verification_uri`），原样使用、不改写。 */
  verificationUri: string;
  expiresInSec: number;
  intervalSec: number;
}

/** 应用有问题，或 Lark 给了别的明确错误（message 已脱敏）。 */
export type LarkOAuthFailure =
  | { kind: "app_error"; reason: LarkAppErrorReason; code: number | string | null; message: string }
  | { kind: "error"; code: number | string | null; message: string };

export type LarkDeviceStart = { kind: "ok"; value: LarkDeviceAuthorization } | LarkOAuthFailure;

export interface LarkTokenSet {
  accessToken: string;
  /** 续期时 Lark 每次换新（旧的立即作废）；万一没给为空字符串，由调用方沿用旧的。 */
  refreshToken: string;
  expiresInSec: number;
  refreshExpiresInSec: number | null;
  scopes: string[];
}

export type LarkDevicePoll =
  | { kind: "tokens"; tokens: LarkTokenSet }
  | { kind: "pending" }
  | { kind: "slow_down" }
  | { kind: "denied" }
  | { kind: "expired" }
  | LarkOAuthFailure;

export type LarkRefreshOutcome =
  | { kind: "tokens"; tokens: LarkTokenSet }
  | { kind: "relogin"; reason: LarkReloginReason; code: number }
  | LarkOAuthFailure;

export interface LarkUserInfo {
  name: string;
  avatarUrl: string | null;
  openId: string;
  unionId: string | null;
  tenantKey: string | null;
}

/** 申请设备授权码（K16）：Basic `app_id:app_secret`，表单 `client_id`、`scope`（空格分隔，总带 offline_access）。 */
export async function requestDeviceAuthorization(context: LarkOAuthContext, scopes: readonly string[]): Promise<LarkDeviceStart> {
  const { app } = context;
  const basic = Buffer.from(`${app.appId}:${app.appSecret}`, "utf8").toString("base64");
  const scope = [...new Set(["offline_access", ...scopes])].join(" ");
  const response = await larkSend(context.fetch, {
    method: "POST",
    url: `${context.endpoints.accounts}/oauth/v1/device_authorization`,
    headers: { Authorization: `Basic ${basic}` },
    form: { client_id: app.appId, scope },
    secrets: [app.appSecret, basic],
    ...(context.timeoutMs === undefined ? {} : { timeoutMs: context.timeoutMs }),
  });
  const secrets = [app.appSecret, basic];
  const body = requireBody(response, secrets);
  const fields = payloadOf(body);
  const deviceCode = stringField(fields, "device_code");
  const userCode = stringField(fields, "user_code");
  const verificationUri = stringField(fields, "verification_uri_complete") ?? stringField(fields, "verification_uri");
  if (deviceCode !== null && userCode !== null && verificationUri !== null) {
    return {
      kind: "ok",
      value: {
        deviceCode,
        userCode,
        verificationUri,
        expiresInSec: positiveNumber(fields["expires_in"]) ?? 600,
        intervalSec: positiveNumber(fields["interval"]) ?? 5,
      },
    };
  }
  return failureOf(response, body, [...secrets, ...(deviceCode === null ? [] : [deviceCode])]);
}

/** 查一次授权结果（K16）：pending 继续、slow_down 间隔加 5 秒、denied 拒绝、expired 失效。 */
export async function pollDeviceToken(context: LarkOAuthContext, deviceCode: string): Promise<LarkDevicePoll> {
  const { app } = context;
  const secrets = [app.appSecret, deviceCode];
  const response = await larkSend(context.fetch, {
    method: "POST",
    url: `${context.endpoints.accounts}/oauth/v3/token`,
    form: { grant_type: DEVICE_CODE_GRANT, device_code: deviceCode, client_id: app.appId, client_secret: app.appSecret },
    secrets,
    ...(context.timeoutMs === undefined ? {} : { timeoutMs: context.timeoutMs }),
  });
  const body = requireBody(response, secrets);
  const tokens = tokensOf(body);
  if (tokens !== null) return { kind: "tokens", tokens };
  switch (stringField(body, "error")) {
    case "authorization_pending":
      return { kind: "pending" };
    case "slow_down":
      return { kind: "slow_down" };
    case "access_denied":
      return { kind: "denied" };
    case "expired_token":
    case "invalid_grant":
      return { kind: "expired" };
    default:
      return failureOf(response, body, secrets);
  }
}

/**
 * 续期（K17）：JSON `{grant_type: "refresh_token", refresh_token, client_id, client_secret}`。
 * 只有 20037 / 20064 / 20073 是「需要重新登录」；20074 等是应用有问题；其余（含 invalid_grant 没带错误码）都按「别的错误」返回，
 * 调用方保留登录状态、下次再试。
 */
export async function refreshUserToken(context: LarkOAuthContext, refreshToken: string): Promise<LarkRefreshOutcome> {
  const { app } = context;
  const secrets = [app.appSecret, refreshToken];
  const response = await larkSend(context.fetch, {
    method: "POST",
    url: `${context.endpoints.accounts}/oauth/v3/token`,
    json: { grant_type: "refresh_token", refresh_token: refreshToken, client_id: app.appId, client_secret: app.appSecret },
    secrets,
    ...(context.timeoutMs === undefined ? {} : { timeoutMs: context.timeoutMs }),
  });
  const body = requireBody(response, secrets);
  const tokens = tokensOf(body);
  if (tokens !== null) return { kind: "tokens", tokens };
  const code = numericCode(body);
  if (code !== null) {
    const reason = LARK_RELOGIN_CODES[code];
    if (reason !== undefined) return { kind: "relogin", reason, code };
  }
  return failureOf(response, body, secrets);
}

/** 撤销（K18）：`token_type_hint=refresh_token`。连不上或 Lark 没确认都返回 false（调用方告知用户）。 */
export async function revokeRefreshToken(context: LarkOAuthContext, refreshToken: string): Promise<boolean> {
  const { app } = context;
  try {
    const response = await larkSend(context.fetch, {
      method: "POST",
      url: `${context.endpoints.accounts}/oauth/v1/revoke`,
      form: { client_id: app.appId, client_secret: app.appSecret, token: refreshToken, token_type_hint: "refresh_token" },
      secrets: [app.appSecret, refreshToken],
      ...(context.timeoutMs === undefined ? {} : { timeoutMs: context.timeoutMs }),
    });
    if (response.status !== 200) return false;
    const body = response.body;
    if (body === null) return true;
    const code = numericCode(body);
    return (code === null || code === 0) && stringField(body, "error") === null;
  } catch {
    return false;
  }
}

/** 账号信息（K19）：名字、头像、open_id、tenant_key，不需要额外权限。 */
export async function fetchUserInfo(context: Omit<LarkOAuthContext, "app">, accessToken: string): Promise<LarkUserInfo> {
  const secrets = [accessToken];
  const response = await larkSend(context.fetch, {
    method: "GET",
    url: `${context.endpoints.open}/open-apis/authen/v1/user_info`,
    headers: { Authorization: `Bearer ${accessToken}` },
    secrets,
    ...(context.timeoutMs === undefined ? {} : { timeoutMs: context.timeoutMs }),
  });
  const body = requireBody(response, secrets);
  const code = numericCode(body);
  const data = body["data"];
  if (response.status !== 200 || (code !== null && code !== 0) || data === null || typeof data !== "object") {
    throw new LarkApiError("other", redactSecrets(describe(response, body), secrets), { code, httpStatus: response.status });
  }
  const fields = data as Record<string, unknown>;
  const openId = stringField(fields, "open_id");
  if (openId === null) throw new LarkApiError("other", "user_info without open_id", { httpStatus: response.status });
  return {
    name: stringField(fields, "name") ?? stringField(fields, "en_name") ?? openId,
    avatarUrl: stringField(fields, "avatar_thumb") ?? stringField(fields, "avatar_url"),
    openId,
    unionId: stringField(fields, "union_id"),
    tenantKey: stringField(fields, "tenant_key"),
  };
}

/** 回的不是 JSON 对象、或 Lark 5xx：当成连不上（轮询继续、续期保留状态）。 */
function requireBody(response: LarkHttpResponse, secrets: readonly string[]): Record<string, unknown> {
  if (response.status >= 500 || response.body === null) {
    throw new LarkNetworkError(redactSecrets(`HTTP ${String(response.status)}`, secrets), null);
  }
  return response.body;
}

/** 令牌在顶层（v3 令牌端点），个别情况包在 data 里：两处都认。 */
function tokensOf(body: Record<string, unknown>): LarkTokenSet | null {
  const fields = payloadOf(body);
  const accessToken = stringField(fields, "access_token");
  if (accessToken === null) return null;
  const code = numericCode(body);
  if (code !== null && code !== 0) return null;
  const scope = fields["scope"];
  return {
    accessToken,
    refreshToken: stringField(fields, "refresh_token") ?? "",
    expiresInSec: positiveNumber(fields["expires_in"]) ?? 7_200,
    refreshExpiresInSec: positiveNumber(fields["refresh_token_expires_in"]) ?? positiveNumber(fields["refresh_expires_in"]),
    scopes: typeof scope === "string" ? scope.split(/\s+/u).filter((item) => item !== "") : [],
  };
}

function failureOf(response: LarkHttpResponse, body: Record<string, unknown>, secrets: readonly string[]): LarkOAuthFailure {
  const code = numericCode(body);
  const error = stringField(body, "error");
  const message = redactSecrets(describe(response, body), secrets);
  if (code !== null) {
    const reason = LARK_APP_ERROR_CODES[code];
    if (reason !== undefined) return { kind: "app_error", reason, code, message };
  }
  // 标准 OAuth 的 invalid_client：App ID 或 App Secret 不对（Lark 是否另给错误码，实测后补）。
  if (error === "invalid_client") return { kind: "app_error", reason: "invalid_secret", code: code ?? error, message };
  return { kind: "error", code: code ?? error, message };
}

function describe(response: LarkHttpResponse, body: Record<string, unknown>): string {
  const parts = [
    stringField(body, "error_description"),
    stringField(body, "msg"),
    stringField(body, "message"),
    stringField(body, "error"),
  ].filter((part): part is string => part !== null);
  const code = numericCode(body);
  const head = code === null ? `HTTP ${String(response.status)}` : `${String(code)}`;
  return parts.length === 0 ? head : `${head} ${parts[0]!}`;
}

function payloadOf(body: Record<string, unknown>): Record<string, unknown> {
  const data = body["data"];
  if (stringField(body, "access_token") === null && stringField(body, "device_code") === null && data !== null && typeof data === "object" && !Array.isArray(data)) {
    return data as Record<string, unknown>;
  }
  return body;
}

function numericCode(body: Record<string, unknown>): number | null {
  const code = body["code"];
  if (typeof code === "number" && Number.isFinite(code)) return code;
  if (typeof code === "string" && /^\d+$/u.test(code)) return Number(code);
  return null;
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value !== "" ? value : null;
}

function positiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}
