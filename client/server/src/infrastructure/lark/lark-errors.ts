import type { LarkAppErrorReason, LarkReloginReason } from "@suduo/client-contracts";

/**
 * 访问 Lark 失败的归类（技术设计 4.0「Lark 业务接口的错误归类」）：调用方（看板、需求卡、Lark 工具、改动提案）
 * 只看 kind 决定怎么说明、给什么下一步；message 是给人看的原话（已脱敏），code 是 Lark 的错误码（有的话）。
 *
 * - not_configured：没设置应用；not_logged_in：没登录；needs_relogin：续期端点明确告知要重新登录（reason）；
 * - app_error：应用有问题（reason）；permission：缺权限或对这张表 / 这一行没有权限；not_found：表、行、文档不存在；
 * - rate_limited：限流；network：连不上；other：其余（按原文说明，不改登录状态）。
 */
export type LarkApiErrorKind =
  | "not_configured"
  | "not_logged_in"
  | "needs_relogin"
  | "app_error"
  | "permission"
  | "not_found"
  | "rate_limited"
  | "network"
  | "other";

export class LarkApiError extends Error {
  readonly kind: LarkApiErrorKind;
  readonly code: number | string | null;
  readonly reason: LarkReloginReason | LarkAppErrorReason | null;
  readonly httpStatus: number | null;

  constructor(
    kind: LarkApiErrorKind,
    message: string,
    options: { code?: number | string | null; reason?: LarkReloginReason | LarkAppErrorReason | null; httpStatus?: number | null } = {},
  ) {
    super(message);
    this.name = "LarkApiError";
    this.kind = kind;
    this.code = options.code ?? null;
    this.reason = options.reason ?? null;
    this.httpStatus = options.httpStatus ?? null;
  }
}

/**
 * 续期端点的错误码（飞书开放平台文档，2026-10-17 核对；技术设计 K17）：只有这三个转「需要重新登录」。
 * 「授权满一年」若 Lark 另给错误码，实测后补进来。
 */
export const LARK_RELOGIN_CODES: Readonly<Record<number, LarkReloginReason>> = {
  20037: "expired",
  20064: "revoked",
  20073: "reused",
};

/** 应用有问题的错误码（技术设计 4.0 状态表）。 */
export const LARK_APP_ERROR_CODES: Readonly<Record<number, LarkAppErrorReason>> = {
  20002: "invalid_secret",
  20048: "app_not_found",
  20069: "app_disabled",
  20010: "not_available",
  20074: "refresh_disabled",
};

/**
 * 开放接口（open-apis）的错误码归类。**未经实测**：按 Lark 开放平台通用错误码与多维表格 / 文档 / 知识库的错误码文档整理，
 * X3 接看板时用真实的表逐个核对、补齐（技术设计 12.5「未核实」）。
 */
export const LARK_API_ERROR_CODES = {
  /** 用户令牌无效 / 过期：先看本机文件里有没有更新的令牌，没有就续期一次再试（K17）。 */
  tokenInvalid: new Set<number>([99991668, 99991677]),
  /** 应用没开通权限、用户没授予权限、对这张表 / 这一行 / 这篇文档没有权限。 */
  permission: new Set<number>([99991672, 99991679, 1254302, 1254304, 131006, 1770032, 91403]),
  /** 表、视图、行、字段、文档不存在。 */
  notFound: new Set<number>([1254003, 1254004, 1254005, 1254006, 1254040, 1254041, 1254043, 1254044, 131005, 1770002]),
  /** 限流。 */
  rateLimited: new Set<number>([99991400, 1254290]),
} as const;
