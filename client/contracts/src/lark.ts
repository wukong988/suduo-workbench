/**
 * Lark 账号（需求看板接入 Lark 多维表格 X2；需求 4.1、11.2；技术设计 K14–K22、4.0；ADR-0023）：
 * 每个成员用自己的 Lark 账号以设备授权码登录，SuDuo 在本机保存令牌并自动续期；Lark 的一切请求都以登录者本人身份发出。
 * 应用（站点、App ID）存本机设置文件，App Secret 存本机密钥文件，登录会话存 `secrets/lark-session.json`，都不上传团队服务器。
 */

/** 站点：Lark 国际版（larksuite.com）或飞书（feishu.cn）。一个应用只属于一个站点，站点随应用设置（K14）。 */
export const LARK_SITES = ["lark", "feishu"] as const;
export type LarkSite = (typeof LARK_SITES)[number];

/**
 * SuDuo 需要的用户身份权限（K19）：保持登录、多维表格读写、文档读取、知识库读取。
 * 最小的细分集合（`base:record:*` 等）以后实测再定，只改这一处。
 */
export const REQUIRED_LARK_SCOPES = ["offline_access", "bitable:app", "docx:document:readonly", "wiki:wiki:readonly"] as const;

/**
 * 可选的用户身份权限（Lark 行评论需求 D5）：查看评论、添加评论、评论人的名字。登录时和必需的一起申请；
 * Lark 不认这次申请时（如应用在开发者后台没开通），改为只申请必需的再试一次。缺了只告知、不阻止（R24）。
 */
export const OPTIONAL_LARK_SCOPES = ["docs:document.comment:read", "docs:document.comment:create", "contact:user.basic_profile:readonly"] as const;

/** SuDuo 会用到的全部用户身份权限：设置里按它列出缺哪些。 */
export const LARK_SCOPES = [...REQUIRED_LARK_SCOPES, ...OPTIONAL_LARK_SCOPES] as const;
export type LarkScope = (typeof LARK_SCOPES)[number];

/** 本机连接状态（技术设计 4.0 的状态表）。登录进行中不是单独的状态，见 `pendingLogin`。 */
export type LarkConnectionKind = "no_app" | "signed_out" | "signed_in" | "needs_relogin" | "app_error";

/**
 * 需要重新登录的原因：只认续期端点的 20037（过期）、20064（撤销）、20073（已用过）（K17）；
 * no_offline_access = 登录时没授予「保持登录」（Lark 没给续期用的凭据），登录在 Lark 给的有效期（约 2 小时）到了就失效（X7 复核 L2）。
 */
export const LARK_RELOGIN_REASONS = ["expired", "revoked", "reused", "no_offline_access"] as const;
export type LarkReloginReason = (typeof LARK_RELOGIN_REASONS)[number];

/**
 * 应用有问题的原因：20002 Secret 不对、20048 应用不存在、20069 应用已停用、20010 不在应用可用范围、20074 应用没开启刷新。
 */
export const LARK_APP_ERROR_REASONS = ["invalid_secret", "app_not_found", "app_disabled", "not_available", "refresh_disabled"] as const;
export type LarkAppErrorReason = (typeof LARK_APP_ERROR_REASONS)[number];

/** 本机的 Lark 接口特有的错误码（与 ErrorCode 并列，见 server 的 BffErrorCode）。 */
export const LARK_ERROR_CODES = [
  /** 还没设置应用（站点、App ID、App Secret）。 */
  "LARK_NOT_CONFIGURED",
  /** 应用有问题；details.reason 是 LarkAppErrorReason。 */
  "LARK_APP_ERROR",
  // ── 以下由 X3（接入与只读看板）起使用：本机读 Lark 表失败时，界面按它决定怎么说明、给什么下一步（需求 11.2）。
  /** 应用设置好了，但还没登录。 */
  "LARK_NOT_LOGGED_IN",
  /** Lark 明确告知登录失效；details.reason 是 LarkReloginReason。 */
  "LARK_NEEDS_RELOGIN",
  /** 你在 Lark 里没有这张表 / 这一行的权限，或没授予所需权限（以本人身份读，权限以 Lark 为准）。 */
  "LARK_PERMISSION",
  /** 表、视图、行、知识库节点不存在（可能已删除）。 */
  "LARK_NOT_FOUND",
  /** 链接或看板所在的站点与你设置的 Lark 应用不同；details.linkSite / details.appSite。 */
  "LARK_SITE_MISMATCH",
  /** Lark 限流（稍后再试）。 */
  "LARK_RATE_LIMITED",
  /** 连不上 Lark（网络、代理、Lark 暂时不可用）。 */
  "LARK_UNREACHABLE",
  /** Lark 回了别的错误：说明里是 Lark 的原话。 */
  "LARK_REQUEST_FAILED",
  /** 这个项目没有接 Lark 看板。 */
  "LARK_BOARD_NOT_CONFIGURED",
  /** 链接认不出，或不是多维表格；details.kind 是 LarkLinkKind。 */
  "LARK_LINK_INVALID",
] as const;
export type LarkErrorCode = (typeof LARK_ERROR_CODES)[number];

/** 本机设置的应用。 */
export interface LarkAppDto {
  site: LarkSite;
  /** App ID 不是密钥（技术设计 6.3）：编辑表单回填用；界面上显示 appIdMasked。 */
  appId: string;
  appIdMasked: string;
  /** App Secret 是否已保存（只写不回显，ADR-0018）。 */
  secretSet: boolean;
  /** 开发者后台里这个应用的页面（开通权限、发布版本、开启刷新）。 */
  consoleUrl: string;
}

/** 登录的 Lark 账号（`authen/v1/user_info`，不需要额外权限）。 */
export interface LarkUserDto {
  name: string;
  /** 头像：登录时取一次存成 data: 地址（本机页面不加载外部图片）；取不到为 null，界面显示名字首字。 */
  avatarUrl: string | null;
  openId: string;
  tenantKey: string | null;
}

/** 进行中的登录（设备授权码）。 */
export interface LarkPendingLoginDto {
  loginId: string;
  /** 授权页上要核对的授权码。 */
  userCode: string;
  /** 授权页链接：Lark 给的 `verification_uri_complete`，原样使用、不改写（K16）。 */
  verificationUri: string;
  /** 授权码失效的时刻（毫秒时间戳，按本机收到响应的时刻算）。 */
  expiresAt: number;
}

/** GET /api/v1/lark/connection。 */
export interface LarkConnectionDto {
  kind: LarkConnectionKind;
  /** 设置了应用时有（no_app 时也可能有：应用填了、App Secret 没保存）。 */
  app: LarkAppDto | null;
  /** signed_in / app_error 时是当前账号；needs_relogin 时是上次的账号（账号信息暂时取不到时为 null）。 */
  user: LarkUserDto | null;
  /** 授权时间、令牌到期时间（毫秒时间戳；只用于提示）。 */
  authorizedAt: number | null;
  accessExpiresAt: number | null;
  refreshExpiresAt: number | null;
  /** 令牌返回的已授予权限。 */
  grantedScopes: string[];
  /** LARK_SCOPES 里没授予的（只告知，不阻止，R24；可选的评论权限也在内）。 */
  missingScopes: LarkScope[];
  /** needs_relogin 时是 LarkReloginReason，app_error 时是 LarkAppErrorReason，其余为 null。 */
  reason: LarkReloginReason | LarkAppErrorReason | null;
  /** 变成「需要重新登录」的时刻：前端据此只提醒一次（需求 11.2 提醒规则）。 */
  reloginSince: number | null;
  /** 有登录在进行；不改变上面的登录态（换账号时旧登录照常可用）。 */
  pendingLogin: LarkPendingLoginDto | null;
  /** 出网代理只配了 SOCKS：Lark 请求不走代理（一期只支持 http / https 代理）。 */
  proxyNote: "socks_unsupported" | null;
  /** 登录信息没能写进本机磁盘（如磁盘满）：先留在内存里继续用，SuDuo 在重试（K17）。 */
  saveFailed: boolean;
  /**
   * 讨论里有人 @ 了你的 Agent，但这台电脑读不到那一行（需求看板接入 Lark X5，需求 11.2「讨论任务里 Agent 所有者的状态」与提醒规则）。
   * 侧栏「设置 › Lark」带提醒点，并在右下角提醒一次（按 since 区分，多个标签页、重启后都不重复）。之后再读到这一行，或登录后
   * （未登录那一种）就没有了。只在本机内存里：本机服务重启后没有。老版本本机服务没有这一项。
   */
  roomTaskNotice?: LarkRoomTaskNoticeDto | null;
}

/** 讨论任务读不到 Lark 的提醒：signed_out = 没设置 / 没登录 / 需要重新登录；no_access = 在 Lark 里打不开那一行。 */
export interface LarkRoomTaskNoticeDto {
  reason: "signed_out" | "no_access";
  /** 第一次出现这种情况的时刻（毫秒时间戳）；同一种情况再出现不变。 */
  since: number;
  /** 哪个讨论（显示用；没有为 null）。 */
  roomName: string | null;
  /** 那一行在 Lark 里的链接（no_access 时给「在 Lark 打开」去申请权限）。 */
  url: string | null;
}

/** PUT /api/v1/lark/app：App Secret 留空表示不改；App ID 或站点变了先退出；都会取消进行中的登录（K18）。 */
export interface PutLarkAppRequest {
  site: LarkSite;
  appId: string;
  appSecret?: string;
}

/**
 * POST /api/v1/lark/login：已有进行中的登录就返回它，`restart: true` 才重开。
 * `basicOnly: true`：只申请必需的权限（不申请可选的评论权限）——授权页说应用没开通评论权限时，登录弹窗据此重开（Lark 行评论 D5）。
 */
export interface StartLarkLoginRequest {
  restart?: boolean;
  basicOnly?: boolean;
}

export type StartLarkLoginResponse = LarkPendingLoginDto;

/** 登录失败的原因：在授权页拒绝、授权码失效、应用有问题（见 appErrorReason）、其他（见 detail）。 */
export type LarkLoginError = "denied" | "expired" | "app_error" | "unknown";

/** GET /api/v1/lark/login/:loginId、POST …/cancel。登录结束后保留 10 分钟；本机服务重启后 404。 */
export interface LarkLoginStatusDto {
  loginId: string;
  status: "pending" | "succeeded" | "failed" | "cancelled";
  error: LarkLoginError | null;
  appErrorReason: LarkAppErrorReason | null;
  /** error 为 unknown 时 Lark 的原话（已去掉敏感内容）。 */
  detail: string | null;
  /** 成功时登录的账号。 */
  user: LarkUserDto | null;
  expiresAt: number;
  /** 还在等授权，但最近一次向 Lark 查询没连上（会一直重试到授权码失效）。 */
  retrying: boolean;
}

/** POST /api/v1/lark/logout、DELETE /api/v1/lark/app：本机登录一律删除；revoked 为 false 时 Lark 那边的授权没能撤销。 */
export interface LarkLogoutResponse {
  revoked: boolean;
}
