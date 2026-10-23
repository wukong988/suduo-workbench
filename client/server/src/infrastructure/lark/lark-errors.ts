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
 * 开放接口（open-apis）的错误码归类。X3 按飞书开放平台文档逐个核对（2026-10-17）：通用错误码
 * （server-docs/api-call-guide/generic-error-code）、多维表格 app / tables / fields / views / records/search / batch_get
 * 各自的错误码表、知识库 get_node、文档 raw_content。没有用真实的表实测（需用户的测试表，见技术设计第五节「实测」）。
 * 同一个错误码在不同接口的文档里标的 HTTP 状态不一样，所以一律按错误码归类，HTTP 状态只作兜底。
 */
export const LARK_API_ERROR_CODES = {
  /**
   * 用户令牌无效 / 过期：先看本机文件里有没有更新的令牌，没有就续期一次再试（K17）。
   * 99991668 user_access_token 无效、99991677 token expire。
   */
  tokenInvalid: new Set<number>([99991668, 99991677]),
  /**
   * 没有权限：99991672 应用没开通这项权限、99991679 用户没授予这项权限（要重新授权）、99991676 token no permission；
   * 多维表格 1254302 没有这张表的权限（高级权限 / 可管理）、1254303 附件没有权限、1254304 权限不足（写接口）；
   * 知识库 131006 permission denied；文档 1770032 forbidden；评论 1069303 forbidden（Lark 行评论，按文档，未实测）。
   */
  permission: new Set<number>([99991672, 99991679, 99991676, 1254302, 1254303, 1254304, 131006, 1770032, 1069303]),
  /**
   * 不存在：多维表格 1254003 / 1254004 / 1254005 / 1254006 / 1254009 base、表、视图、行、字段 id 不对，
   * 1254040–1254045 base / 表 / 视图 / 行 / 字段 id / 字段名找不到（1254045 也可能是高级权限下没有字段权限）；
   * 知识库 131005 not found；文档 1770002 not found、1770003 已删除；评论 1069304 文件已删除、1069305 文件不存在、1069307 评论不存在。
   */
  notFound: new Set<number>([1254003, 1254004, 1254005, 1254006, 1254009, 1254040, 1254041, 1254042, 1254043, 1254044, 1254045, 131005, 1770002, 1770003, 1069304, 1069305, 1069307]),
  /**
   * 稍后再试：99991400 限频、1254290 请求过快；1254607 数据还没准备好、1254036 多维表格正在复制（文档都让稍后重试）。
   */
  rateLimited: new Set<number>([99991400, 1254290, 1254607, 1254036]),
} as const;
