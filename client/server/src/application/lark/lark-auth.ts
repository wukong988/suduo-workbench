import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  LARK_APP_ERROR_REASONS,
  LARK_RELOGIN_REASONS,
  LARK_SCOPES,
  LARK_SITES,
  OPTIONAL_LARK_SCOPES,
  REQUIRED_LARK_SCOPES,
  type LarkAppErrorReason,
  type LarkConnectionDto,
  type LarkRoomTaskNoticeDto,
  type LarkLoginError,
  type LarkLoginStatusDto,
  type LarkLogoutResponse,
  type LarkPendingLoginDto,
  type LarkReloginReason,
  type LarkScope,
  type LarkSite,
  type LarkUserDto,
  type StartLarkLoginResponse,
} from "@suduo/client-contracts";
import { larkConsoleUrl, larkEndpoints, type LarkEndpoints } from "../../infrastructure/lark/lark-endpoints.js";
import { LarkApiError } from "../../infrastructure/lark/lark-errors.js";
import { larkFetchImageDataUrl, LarkNetworkError, type LarkFetch } from "../../infrastructure/lark/lark-http.js";
import {
  fetchUserInfo,
  pollDeviceToken,
  refreshUserToken,
  requestDeviceAuthorization,
  revokeRefreshToken,
  type LarkAppCredentials,
  type LarkDevicePoll,
  type LarkDeviceStart,
  type LarkOAuthContext,
  type LarkRefreshOutcome,
  type LarkTokenSet,
} from "../../infrastructure/lark/lark-oauth.js";
import { ApiError } from "../api-error.js";
import { removeSecretFile, writeSecretFile, type LocalSecretStore } from "../secrets/local-secret-store.js";
import type { LarkAppSettings, SettingsService } from "../settings-service.js";

/** App Secret 在本机密钥文件里的 ref（技术设计 6.3）。 */
export const LARK_APP_SECRET_REF = "lark:app_secret";

/** access token 剩不到这么久就先续期（K17）。 */
const ACCESS_REFRESH_MARGIN_MS = 5 * 60_000;
/** 续期没成功时，旧令牌还剩这么久就先用着。 */
const ACCESS_STILL_USABLE_MS = 30_000;
/** refresh token 剩不到这么久就主动续（K17）。 */
const PROACTIVE_WINDOW_MS = 48 * 3_600_000;
/** 主动续期的检查间隔（K17）。 */
const CHECK_EVERY_MS = 6 * 3_600_000;
/** 内部定时器的步长：每步看一次是否到了 6 小时、或定时器明显迟到（电脑刚从睡眠唤醒）。 */
const TICK_MS = 15 * 60_000;
const LATE_TICK_MS = 5 * 60_000;
/** Lark 没给 refresh token 有效期时，按文档的约 7 天估算主动续期的时机（只用于时机，不用于判定过期）。 */
const DEFAULT_REFRESH_LIFETIME_MS = 7 * 24 * 3_600_000;
/** 登录结束后结果再留这么久，前端轮询还能取到（技术设计 6.3）。 */
const FINISHED_KEEP_MS = 10 * 60_000;
/** 续期因网络、应用问题或未知错误没成功：后台主动续期这么久内不再打 Lark（保留状态、下次再试）；用户操作触发的续期不受它限制。 */
const FAILURE_BACKOFF_MS = 60_000;
/** 登录信息写盘失败后的重试间隔（K17）。 */
const SAVE_RETRY_MS = 30_000;
/** 账号信息没取到时，补取的最短间隔。 */
const USER_REFILL_BACKOFF_MS = 60_000;
/** 头像存成 data: 地址的上限。 */
const AVATAR_MAX_BYTES = 96 * 1024;

interface StoredUser {
  name: string;
  avatarUrl: string | null;
  openId: string;
  tenantKey: string | null;
}

/**
 * `secrets/lark-session.json`（K20）：令牌、到期时间、授予的权限、授权时间、账号、需要重新登录 / 应用有问题的原因。
 * LarkAuth 独占读写，整体原子写（与密钥文件同目录、同权限）；时间都是本机毫秒时间戳，按收到响应的时刻算。
 */
interface LarkSessionFile {
  schemaVersion: 1;
  /** 这份登录属于哪个应用：设置里的应用对不上时不用它。 */
  site: LarkSite;
  appId: string;
  accessToken: string;
  accessExpiresAt: number;
  /** 空字符串：Lark 没给 refresh token（没授予「保持登录」），access token 过期就要重新登录。 */
  refreshToken: string;
  refreshExpiresAt: number | null;
  scopes: string[];
  authorizedAt: number;
  /** 最近一次拿到令牌（登录或续期）的时刻。 */
  refreshedAt: number;
  user: StoredUser | null;
  needsRelogin: { reason: LarkReloginReason; since: number } | null;
  appError: { reason: LarkAppErrorReason; since: number } | null;
}

interface LoginEntry {
  loginId: string;
  /** 开始登录时的应用设置：授权码属于它（改应用时取消这次登录，K18）。 */
  app: LarkAppCredentials;
  generation: number;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresAt: number;
  intervalMs: number;
  status: LarkLoginStatusDto["status"];
  error: LarkLoginError | null;
  appErrorReason: LarkAppErrorReason | null;
  detail: string | null;
  user: LarkUserDto | null;
  retrying: boolean;
  finishedAt: number | null;
  timer: NodeJS.Timeout | null;
}

export interface LarkAuthDependencies {
  settings: Pick<SettingsService, "larkApp" | "setLarkApp">;
  secrets: Pick<LocalSecretStore, "get" | "set" | "delete">;
  /** `secrets/lark-session.json`。 */
  sessionFile: string;
  /** 带代理 dispatcher 的 undici fetch（proxy-dispatcher.ts）；测试里指向本地假服务。 */
  fetch: LarkFetch;
  /** 测试里换成本地假服务的地址。 */
  endpoints?: (site: LarkSite) => LarkEndpoints;
  /** 出网代理只配了 SOCKS、Lark 请求只好直连（设置页说明）。 */
  socksUnsupported?: (url: string) => boolean;
  now?: () => number;
  /** 设备授权里「1 秒」的长度（interval、slow_down 的加 5 秒按它算）；测试里调小。 */
  pollUnitMs?: number;
  /** 续期收到 20073 后隔多久再读一次登录会话文件（等另一个进程写完）。 */
  rereadDelayMs?: number;
  /** 内部定时器步长（主动续期检查）；测试里调小。 */
  tickMs?: number;
  /** 只记事件与结论，从不记令牌、Secret、授权码（K16）。 */
  log?: (line: Record<string, unknown>) => void;
  /**
   * 登录换了人或没了（新登录成功、退出）：本机按 Lark 身份缓存的看板与工具的看板配置据此丢掉，免得还显示上一个账号读到的内容（X7 复核 M3）。
   */
  onSessionChanged?: () => void;
}

/**
 * Lark 账号（需求看板接入 Lark X2；需求 4.1；技术设计 K15–K20、4.0；ADR-0023）：应用设置、设备授权码登录、令牌存取、
 * 单飞续期、主动续期、退出与撤销、连接状态推导。所有访问 Lark 的代码只依赖 `accessToken()`（K15），以后加应用身份只换令牌来源。
 *
 * 一致性（ADR-0004）：这里没有拒绝人的守卫。代次号只用来丢弃过期的内部结果（退出、换应用、新登录成功之后才回来的续期 /
 * 登录结果），丢弃时尽力撤销拿到的新令牌，人的任何操作都照常执行。
 */
export class LarkAuth {
  /** 代次（K18）：退出、换应用、新登录成功时加 1；续期或登录的结果写盘前比对，不一致就丢弃。 */
  private generation = 0;
  /** 进行中的续期（单飞：同一时间只有一个续期请求，其他调用等它）。 */
  private refreshing: Promise<LarkSessionFile> | null = null;
  private readonly logins = new Map<string, LoginEntry>();
  private currentLogin: LoginEntry | null = null;
  /** 没有登录时，最近一次开始登录因应用有问题而失败（改应用或登录成功后清掉）。 */
  private loginAppError: { reason: LarkAppErrorReason; since: number } | null = null;
  /** 写盘失败时留在内存里的登录会话（K17）：读的时候优先用它，定时重试写盘。 */
  private unsaved: LarkSessionFile | null = null;
  private saveRetry: NodeJS.Timeout | null = null;
  /** 续期最近一次没成功（且保留了状态）：退避期内直接报同一个原因，不反复打 Lark。 */
  private refreshFailure: { error: LarkApiError; until: number } | null = null;
  private userRefill: Promise<void> | null = null;
  private userRefillAfter = 0;
  private tickTimer: NodeJS.Timeout | null = null;
  private lastTickAt = 0;
  private lastCheckAt = 0;
  private disposed = false;

  constructor(private readonly deps: LarkAuthDependencies) {}

  // ── 连接状态 ──────────────────────────────────────────────────────────────

  /**
   * 讨论任务读不到 Lark 的提醒（X5，需求 11.2）：房间任务在这台电脑上执行时，读外部讨论所属那一行的结果。
   * 只在内存里；读到了就清掉，同一种情况再出现不改 since（前端按 since 只提醒一次）。
   */
  private roomTaskNotice: LarkRoomTaskNoticeDto | null = null;

  noteRoomTaskRead(outcome: { reason: LarkRoomTaskNoticeDto["reason"]; roomName: string | null; url: string | null } | null): void {
    if (outcome === null) {
      this.roomTaskNotice = null;
      return;
    }
    const current = this.roomTaskNotice;
    this.roomTaskNotice =
      current !== null && current.reason === outcome.reason
        ? { ...current, roomName: outcome.roomName, url: outcome.url }
        : { reason: outcome.reason, since: this.now(), roomName: outcome.roomName, url: outcome.url };
  }

  /** 连接状态（技术设计 4.0 的状态表）；以登录会话文件为准推导（K20）。 */
  connection(): LarkConnectionDto {
    const state = this.connectionState();
    // 「未登录」那一种提醒在登录后就过时了（下次讨论任务会读到）；「打不开这一行」要等再读到才清。
    const notice = this.roomTaskNotice;
    return { ...state, roomTaskNotice: notice === null || (notice.reason === "signed_out" && state.kind === "signed_in") ? null : { ...notice } };
  }

  private connectionState(): LarkConnectionDto {
    const app = this.deps.settings.larkApp();
    const secretSet = this.deps.secrets.get(LARK_APP_SECRET_REF) !== null;
    const base: LarkConnectionDto = {
      kind: "no_app",
      app: app === null ? null : appDto(app, secretSet),
      user: null,
      authorizedAt: null,
      accessExpiresAt: null,
      refreshExpiresAt: null,
      grantedScopes: [],
      missingScopes: [],
      reason: null,
      reloginSince: null,
      pendingLogin: this.pendingLoginDto(),
      proxyNote: this.deps.socksUnsupported?.(this.endpoints(app?.site ?? "lark").accounts) === true ? "socks_unsupported" : null,
      saveFailed: this.unsaved !== null,
    };
    if (app === null || !secretSet) return base;
    const session = this.sessionFor(app);
    if (session === null) {
      return this.loginAppError === null
        ? { ...base, kind: "signed_out" }
        : { ...base, kind: "app_error", reason: this.loginAppError.reason };
    }
    const details = {
      user: session.user === null ? null : { ...session.user },
      authorizedAt: session.authorizedAt,
      accessExpiresAt: session.accessExpiresAt,
      refreshExpiresAt: session.refreshExpiresAt,
      grantedScopes: [...session.scopes],
      missingScopes: missingScopes(session),
    };
    if (session.needsRelogin !== null) {
      return { ...base, ...details, kind: "needs_relogin", reason: session.needsRelogin.reason, reloginSince: session.needsRelogin.since };
    }
    // 没有 refresh token（没授予「保持登录」）且 access token 已过期：只能重新登录。原因照实说（约 2 小时就过期，不是「太久没用」，X7 复核 L2）。
    if (session.refreshToken === "" && session.accessExpiresAt <= this.now()) {
      return { ...base, ...details, kind: "needs_relogin", reason: "no_offline_access", reloginSince: session.accessExpiresAt };
    }
    if (session.appError !== null) return { ...base, ...details, kind: "app_error", reason: session.appError.reason };
    if (session.user === null) void this.refillUser();
    return { ...base, ...details, kind: "signed_in" };
  }

  /** 当前登录的账号（以谁的身份读写 Lark，R26）；没登录为 null。 */
  currentUser(): LarkUserDto | null {
    const app = this.deps.settings.larkApp();
    const user = app === null ? null : (this.sessionFor(app)?.user ?? null);
    return user === null ? null : { ...user };
  }

  /** 开放接口的地址（按应用的站点）；没设置应用时抛 not_configured。 */
  openBaseUrl(): string {
    const app = this.deps.settings.larkApp();
    if (app === null) throw notConfigured();
    return this.endpoints(app.site).open;
  }

  // ── 应用设置 ──────────────────────────────────────────────────────────────

  /**
   * 保存应用（K18）：App ID 或站点变了算换应用，先用旧设置退出再保存；只改 App Secret 保留登录，用新 Secret 重试续期；
   * 都会取消进行中的登录（那个授权码属于旧设置）。
   */
  async putApp(input: unknown): Promise<LarkConnectionDto> {
    const request = parsePutApp(input);
    this.cancelPendingLogins();
    const current = this.deps.settings.larkApp();
    if (request.appSecret === null && this.deps.secrets.get(LARK_APP_SECRET_REF) === null) {
      throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.appSecretRequired);
    }
    const changed = current === null || current.appId !== request.appId || current.site !== request.site;
    if (changed) {
      if (current !== null) await this.signOut();
      else this.generation += 1;
    }
    if (!changed && request.appSecret !== null) {
      // 只改 Secret：用旧 Secret 进行中的续期先结束，免得它的结果盖掉下面的清理（K18）。
      while (this.refreshing !== null) await this.refreshing.catch(() => undefined);
    }
    if (request.appSecret !== null) this.deps.secrets.set(LARK_APP_SECRET_REF, request.appSecret);
    this.deps.settings.setLarkApp({ site: request.site, appId: request.appId });
    if (changed) this.afterAppChanged();
    this.loginAppError = null;
    this.refreshFailure = null;
    if (!changed && request.appSecret !== null) {
      const session = this.sessionFor({ site: request.site, appId: request.appId });
      if (session !== null && session.appError !== null) {
        this.patchSession(session, { appError: null });
        void this.refreshSession().catch(() => undefined);
      }
    }
    this.log({ event: "suduo.lark.app_saved", changed, secretChanged: request.appSecret !== null });
    return this.connection();
  }

  /** 删除应用设置：一并退出（撤销 + 删本机登录），再删站点、App ID 与 App Secret（K18、R25）。 */
  async deleteApp(): Promise<LarkLogoutResponse> {
    const result = await this.signOut();
    this.deps.settings.setLarkApp(null);
    this.deps.secrets.delete(LARK_APP_SECRET_REF);
    this.afterAppChanged();
    this.loginAppError = null;
    this.log({ event: "suduo.lark.app_deleted", revoked: result.revoked });
    return result;
  }

  /**
   * 应用设置刚换过（或删了）：退出撤销的那段时间里别的标签页可能用旧设置开了登录，再取消一次；
   * 代次再加 1，还在申请授权码的那一次回来时按新设置重来（K18）。
   */
  private afterAppChanged(): void {
    this.cancelPendingLogins();
    this.generation += 1;
  }

  // ── 登录（设备授权码，K16） ─────────────────────────────────────────────────

  /** 开始登录；已有进行中的登录就返回它（两个标签页用同一次登录），`restart: true` 才重开。 */
  async startLogin(input: unknown): Promise<StartLarkLoginResponse> {
    const restart = parseRestart(input);
    const basicOnly = parseBasicOnly(input);
    this.prune();
    const active = this.activeLogin();
    if (active !== null && !restart) return pendingDto(active);
    if (active !== null) this.finish(active, "cancelled");
    const app = this.appCredentials();
    if (app === null) throw new ApiError(409, "LARK_NOT_CONFIGURED", (t) => t.lark.notConfigured);
    const generation = this.generation;
    let started: LarkDeviceStart;
    try {
      // basicOnly：登录弹窗里「只申请基础权限」（授权页说应用没开通评论权限时）。
      started = await requestDeviceAuthorization(this.context(app), basicOnly ? REQUIRED_LARK_SCOPES : [...REQUIRED_LARK_SCOPES, ...OPTIONAL_LARK_SCOPES]);
      // Lark 不认这次申请（如可选的评论权限在开发者后台没开通）：只申请必需的再试一次（Lark 行评论需求 D5）。
      // 应用本身有问题（app_error）不重试：换了权限也一样。缺的权限登录后在设置里列出。
      if (started.kind === "error" && !basicOnly) {
        this.log({ event: "suduo.lark.login_scope_fallback", code: started.code });
        started = await requestDeviceAuthorization(this.context(app), REQUIRED_LARK_SCOPES);
      }
    } catch (error) {
      throw unreachable(error);
    }
    if (started.kind === "app_error") {
      const reason = started.reason;
      this.loginAppError = { reason, since: this.now() };
      this.log({ event: "suduo.lark.login_start_failed", reason, code: started.code });
      throw new ApiError(400, "LARK_APP_ERROR", (t) => t.lark.appError[reason], { reason });
    }
    if (started.kind === "error") {
      const detail = started.message;
      this.log({ event: "suduo.lark.login_start_failed", code: started.code });
      throw new ApiError(502, "DEPENDENCY_UNAVAILABLE", (t) => t.lark.unexpected(detail));
    }
    if (!isHttpsUrl(started.value.verificationUri)) {
      throw new ApiError(502, "DEPENDENCY_UNAVAILABLE", (t) => t.lark.invalidVerificationUri);
    }
    // 申请的这段时间里，另一个标签页已经开好了登录：用那一个（这个授权码不用，到时自己失效）。
    const raced = this.activeLogin();
    if (raced !== null && !restart) return pendingDto(raced);
    if (raced !== null) this.finish(raced, "cancelled");
    // 申请期间退出了、或改了应用：这个授权码属于旧设置，按现在的设置重来一次。
    if (generation !== this.generation || !sameCredentials(app, this.appCredentials())) return await this.startLogin({ basicOnly });
    this.loginAppError = null;
    const now = this.now();
    const unit = this.pollUnit();
    const entry: LoginEntry = {
      loginId: randomUUID(),
      app,
      generation,
      deviceCode: started.value.deviceCode,
      userCode: started.value.userCode,
      verificationUri: started.value.verificationUri,
      expiresAt: now + started.value.expiresInSec * unit,
      intervalMs: started.value.intervalSec * unit,
      status: "pending",
      error: null,
      appErrorReason: null,
      detail: null,
      user: null,
      retrying: false,
      finishedAt: null,
      timer: null,
    };
    this.logins.set(entry.loginId, entry);
    this.currentLogin = entry;
    this.schedulePoll(entry, entry.intervalMs);
    this.log({ event: "suduo.lark.login_started" });
    return pendingDto(entry);
  }

  /** 登录进度；结束 10 分钟后、或本机服务重启过就 404（前端显示「登录中断，请重新登录」）。 */
  loginStatus(loginId: string): LarkLoginStatusDto {
    this.prune();
    const entry = this.logins.get(loginId);
    if (entry === undefined) throw new ApiError(404, "NOT_FOUND", (t) => t.lark.loginNotFound);
    if (entry.status === "pending" && this.now() >= entry.expiresAt) this.finish(entry, "failed", { error: "expired" });
    return statusDto(entry);
  }

  /** 取消登录（停止轮询）；已经结束的照原样返回。 */
  cancelLogin(loginId: string): LarkLoginStatusDto {
    const entry = this.logins.get(loginId);
    if (entry === undefined) throw new ApiError(404, "NOT_FOUND", (t) => t.lark.loginNotFound);
    if (entry.status === "pending") this.finish(entry, "cancelled");
    return statusDto(entry);
  }

  /** 退出（K18、R25）：等进行中的续期结束 → 删本机登录会话 → 撤销最新的 refresh token；撤销失败也照样退出，revoked 告知结果。 */
  async logout(): Promise<LarkLogoutResponse> {
    return await this.signOut();
  }

  // ── 令牌（K15、K17） ───────────────────────────────────────────────────────

  /**
   * 当前登录者的 access token；剩不到 5 分钟就先续期（单飞）。续期因网络、应用问题等没成功、但旧令牌还没过期时先用旧的。
   * 失败抛 LarkApiError：not_configured / not_logged_in / needs_relogin / app_error / network / other。
   */
  async accessToken(): Promise<string> {
    const session = this.usableSession();
    if (session.accessExpiresAt - this.now() > ACCESS_REFRESH_MARGIN_MS) return session.accessToken;
    // 没有 refresh token（没授予「保持登录」）：续不了，没过期就用到最后（过期由 usableSession 报需要重新登录）。
    if (session.refreshToken === "") return session.accessToken;
    // 刚续期失败、旧令牌还能用：先用着，不反复打 Lark；旧令牌也快不能用了就照样立即再试（用户的操作不被退避挡住）。
    const failure = this.refreshFailure;
    if (failure !== null && failure.until > this.now() && session.accessExpiresAt - this.now() > ACCESS_STILL_USABLE_MS) {
      return session.accessToken;
    }
    try {
      return (await this.refreshSession()).accessToken;
    } catch (error) {
      if (error instanceof LarkApiError && (error.kind === "network" || error.kind === "other" || error.kind === "app_error")) {
        const current = this.usableSessionOrNull();
        if (current !== null && current.accessExpiresAt - this.now() > ACCESS_STILL_USABLE_MS) return current.accessToken;
      }
      throw error;
    }
  }

  /**
   * 业务接口说令牌失效之后（K17）：先看文件里是否已有更新的令牌（另一个进程续过、或刚续完），有就直接用；
   * 没有就续期一次。续期成功后业务接口仍失败由调用方按原文说明，不改登录状态。
   */
  async recoverAccessToken(rejected: string): Promise<string> {
    const session = this.usableSession();
    if (session.accessToken !== rejected && session.accessExpiresAt - this.now() > ACCESS_STILL_USABLE_MS) return session.accessToken;
    const inFlight = this.refreshing;
    if (inFlight !== null) {
      const result = await inFlight.catch(() => null);
      if (result !== null && result.accessToken !== rejected) return result.accessToken;
    }
    return (await this.refreshSession()).accessToken;
  }

  // ── 主动续期（K17） ────────────────────────────────────────────────────────

  /** 启动时检查一次，之后每 6 小时、以及定时器明显迟到（电脑刚从睡眠唤醒）时检查。 */
  start(): void {
    if (this.tickTimer !== null || this.disposed) return;
    const now = this.now();
    this.lastTickAt = now;
    this.lastCheckAt = now;
    void this.proactiveCheck();
    this.scheduleTick();
  }

  /** refresh token 剩不到 48 小时就续一次，让登录随使用一直滚动；账号信息缺了顺手补。 */
  async proactiveCheck(): Promise<void> {
    const app = this.appCredentials();
    if (app === null) return;
    const session = this.sessionFor(app);
    if (session === null || session.needsRelogin !== null || session.refreshToken === "") return;
    if (session.user === null) await this.refillUser();
    const refreshExpiresAt = session.refreshExpiresAt ?? session.refreshedAt + DEFAULT_REFRESH_LIFETIME_MS;
    if (refreshExpiresAt - this.now() > PROACTIVE_WINDOW_MS) return;
    try {
      await this.refreshSession({ background: true });
      this.log({ event: "suduo.lark.proactive_refreshed" });
    } catch (error) {
      this.log({ event: "suduo.lark.proactive_refresh_failed", kind: error instanceof LarkApiError ? error.kind : "unknown" });
    }
  }

  /** 本机服务退出：停定时器、取消进行中的登录；没写进磁盘的登录再试写一次。 */
  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.tickTimer !== null) clearTimeout(this.tickTimer);
    this.tickTimer = null;
    if (this.saveRetry !== null) clearTimeout(this.saveRetry);
    this.saveRetry = null;
    this.cancelPendingLogins();
    // 进行中的续期等它一会儿：Lark 已换发新令牌、还没写盘就退出，下次续期会得到 20073（K17）。最多等 5 秒，不拖住退出。
    const inFlight = this.refreshing;
    if (inFlight !== null) {
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 5_000);
        timer.unref?.();
      });
      await Promise.race([inFlight.catch(() => undefined), limit]);
      clearTimeout(timer);
    }
    const pending = this.unsaved;
    if (pending !== null) this.persist(pending);
  }

  // ── 内部：登录轮询 ─────────────────────────────────────────────────────────

  private schedulePoll(entry: LoginEntry, delayMs: number): void {
    if (entry.status !== "pending" || this.disposed) return;
    const wait = Math.max(0, Math.min(delayMs, entry.expiresAt - this.now()));
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void this.poll(entry);
    }, wait);
    entry.timer.unref?.();
  }

  private async poll(entry: LoginEntry): Promise<void> {
    if (entry.status !== "pending") return;
    if (this.now() >= entry.expiresAt) {
      this.finish(entry, "failed", { error: "expired" });
      return;
    }
    let result: LarkDevicePoll;
    try {
      result = await pollDeviceToken(this.context(entry.app), entry.deviceCode);
    } catch (error) {
      // 连不上（含 Lark 5xx）：继续轮询直到授权码失效（K16）。
      entry.retrying = true;
      this.log({ event: "suduo.lark.login_poll_unreachable", code: error instanceof LarkNetworkError ? error.networkCode : null });
      this.schedulePoll(entry, entry.intervalMs);
      return;
    }
    entry.retrying = false;
    if (result.kind === "tokens") {
      await this.completeLogin(entry, result.tokens);
      return;
    }
    if (entry.status !== "pending") return;
    switch (result.kind) {
      case "pending":
        this.schedulePoll(entry, entry.intervalMs);
        return;
      case "slow_down":
        entry.intervalMs += 5 * this.pollUnit();
        this.schedulePoll(entry, entry.intervalMs);
        return;
      case "denied":
        this.finish(entry, "failed", { error: "denied" });
        return;
      case "expired":
        this.finish(entry, "failed", { error: "expired" });
        return;
      case "app_error":
        this.loginAppError = { reason: result.reason, since: this.now() };
        this.finish(entry, "failed", { error: "app_error", appErrorReason: result.reason });
        return;
      case "error":
        this.finish(entry, "failed", { error: "unknown", detail: result.message });
        return;
    }
  }

  /**
   * 拿到令牌（技术设计 4.0）：比对代次 → user_info → 整体写入登录会话（先写盘）→ 代次 +1 → 成功；
   * 换账号时最后撤销旧的 refresh token。取消、退出或换应用之后才回来的结果丢弃，并尽力撤销新令牌。
   */
  private async completeLogin(entry: LoginEntry, tokens: LarkTokenSet): Promise<void> {
    const discard = () => void this.revokeQuietly(entry.app, tokens.refreshToken);
    if (entry.status !== "pending" || entry.generation !== this.generation) {
      discard();
      if (entry.status === "pending") this.finish(entry, "cancelled");
      return;
    }
    let user: StoredUser | null = null;
    try {
      user = await this.loadUser(entry.app.site, tokens.accessToken);
    } catch (error) {
      // 账号信息取不到不影响登录：先存下令牌，之后补取。
      this.log({ event: "suduo.lark.user_info_failed", kind: error instanceof LarkApiError ? error.kind : "network" });
    }
    if (entry.status !== "pending" || entry.generation !== this.generation) {
      discard();
      if (entry.status === "pending") this.finish(entry, "cancelled");
      return;
    }
    const now = this.now();
    const previous = this.sessionFor(entry.app);
    const session: LarkSessionFile = {
      schemaVersion: 1,
      site: entry.app.site,
      appId: entry.app.appId,
      accessToken: tokens.accessToken,
      accessExpiresAt: now + tokens.expiresInSec * 1_000,
      refreshToken: tokens.refreshToken,
      refreshExpiresAt: tokens.refreshExpiresInSec === null ? null : now + tokens.refreshExpiresInSec * 1_000,
      scopes: tokens.scopes,
      authorizedAt: now,
      refreshedAt: now,
      user,
      needsRelogin: null,
      appError: null,
    };
    // 旧登录进行中的续期结果从这里起作废（K18）。
    this.generation += 1;
    this.persist(session);
    this.loginAppError = null;
    this.refreshFailure = null;
    this.userRefillAfter = 0;
    this.finish(entry, "succeeded", { user: user === null ? null : { ...user } });
    this.deps.onSessionChanged?.();
    // 换账号才撤销旧的（技术设计 4.0）。同一账号重新登录（如管理员开通权限后）不撤销：Lark 的撤销若按「账号 + 应用」作废整份授权，
    // 会连刚拿到的新令牌一起作废（未实测）；账号不确定时同样不撤销，旧授权可在 Lark 的账号设置里移除。
    const accountChanged = previous?.user != null && user !== null && previous.user.openId !== user.openId;
    if (previous !== null && accountChanged && previous.refreshToken !== "" && previous.refreshToken !== session.refreshToken) {
      void this.revokeQuietly(entry.app, previous.refreshToken);
    }
  }

  private finish(
    entry: LoginEntry,
    status: Exclude<LarkLoginStatusDto["status"], "pending">,
    extra: Partial<Pick<LoginEntry, "error" | "appErrorReason" | "detail" | "user">> = {},
  ): void {
    if (entry.status !== "pending") return;
    entry.status = status;
    entry.error = extra.error ?? null;
    entry.appErrorReason = extra.appErrorReason ?? null;
    entry.detail = extra.detail ?? null;
    entry.user = extra.user ?? null;
    entry.retrying = false;
    entry.finishedAt = this.now();
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = null;
    this.log({ event: "suduo.lark.login_finished", status, error: entry.error });
  }

  private cancelPendingLogins(): void {
    for (const entry of this.logins.values()) {
      if (entry.status === "pending") this.finish(entry, "cancelled");
    }
  }

  private activeLogin(): LoginEntry | null {
    const entry = this.currentLogin;
    if (entry === null || entry.status !== "pending") return null;
    if (this.now() >= entry.expiresAt) {
      this.finish(entry, "failed", { error: "expired" });
      return null;
    }
    return entry;
  }

  private pendingLoginDto(): LarkPendingLoginDto | null {
    const entry = this.currentLogin;
    if (entry === null || entry.status !== "pending" || this.now() >= entry.expiresAt) return null;
    return pendingDto(entry);
  }

  private prune(): void {
    const now = this.now();
    for (const [loginId, entry] of this.logins) {
      if (entry.finishedAt !== null && now - entry.finishedAt > FINISHED_KEEP_MS) {
        this.logins.delete(loginId);
        if (this.currentLogin === entry) this.currentLogin = null;
      }
    }
  }

  // ── 内部：续期 ────────────────────────────────────────────────────────────

  /** 单飞续期。background = 后台主动续期：失败后的退避只约束它，用户操作（看板、工具、提案）总会真的再试一次。 */
  private refreshSession(options: { background?: boolean } = {}): Promise<LarkSessionFile> {
    if (this.refreshing !== null) return this.refreshing;
    const run: Promise<LarkSessionFile> = this.runRefresh(options.background === true).finally(() => {
      if (this.refreshing === run) this.refreshing = null;
    });
    this.refreshing = run;
    return run;
  }

  private async runRefresh(background: boolean): Promise<LarkSessionFile> {
    const app = this.appCredentials();
    if (app === null) throw notConfigured();
    const session = this.sessionFor(app);
    if (session === null) throw notLoggedIn();
    if (session.needsRelogin !== null) throw needsRelogin(session.needsRelogin.reason);
    if (session.refreshToken === "") throw needsRelogin("no_offline_access");
    const failure = this.refreshFailure;
    if (background && failure !== null && failure.until > this.now()) throw failure.error;
    return await this.refreshWith(app, session, true);
  }

  private async refreshWith(app: LarkAppCredentials, session: LarkSessionFile, allowReread: boolean): Promise<LarkSessionFile> {
    const generation = this.generation;
    let outcome: LarkRefreshOutcome;
    try {
      outcome = await refreshUserToken(this.context(app), session.refreshToken);
    } catch (error) {
      const network = error instanceof LarkNetworkError ? error : null;
      throw this.keepState(new LarkApiError("network", network?.message ?? "network error", { code: network?.networkCode ?? null }));
    }
    if (generation !== this.generation) {
      // 续期期间退出、换了应用或换了账号：这次的结果作废（K18），拿到的新令牌尽力撤销。
      if (outcome.kind === "tokens") void this.revokeQuietly(app, outcome.tokens.refreshToken);
      return this.freshSessionAfterChange();
    }
    const now = this.now();
    switch (outcome.kind) {
      case "tokens": {
        const tokens = outcome.tokens;
        // 以文件里现在的会话为底（续期期间补取的账号信息不被旧快照盖掉）；refresh token 已被别人换过时仍以这次的快照为底。
        const latest = this.readSession();
        const base = latest !== null && latest.refreshToken === session.refreshToken && latest.appId === session.appId ? latest : session;
        const next: LarkSessionFile = {
          ...base,
          accessToken: tokens.accessToken,
          accessExpiresAt: now + tokens.expiresInSec * 1_000,
          refreshToken: tokens.refreshToken === "" ? session.refreshToken : tokens.refreshToken,
          refreshExpiresAt: tokens.refreshExpiresInSec === null ? session.refreshExpiresAt : now + tokens.refreshExpiresInSec * 1_000,
          scopes: tokens.scopes.length > 0 ? tokens.scopes : session.scopes,
          refreshedAt: now,
          appError: null,
        };
        // 先把新的 refresh token 写盘，再交出新的 access token（旧的 refresh token 已作废，K17）。
        this.persist(next);
        this.refreshFailure = null;
        this.log({ event: "suduo.lark.refreshed" });
        return next;
      }
      case "relogin": {
        if (outcome.reason === "reused" && allowReread) {
          // 多个本机服务共用数据目录：另一个进程刚续过，文件里已是新的 refresh token（K17）。
          const newer = await this.newerSessionAfterReuse(session);
          if (generation !== this.generation) return this.freshSessionAfterChange();
          if (newer !== null) {
            if (newer.accessExpiresAt - this.now() > ACCESS_REFRESH_MARGIN_MS) return newer;
            return await this.refreshWith(app, newer, false);
          }
        }
        if (generation !== this.generation) return this.freshSessionAfterChange();
        this.patchSession(session, { needsRelogin: { reason: outcome.reason, since: this.now() } });
        this.log({ event: "suduo.lark.needs_relogin", reason: outcome.reason, code: outcome.code });
        throw needsRelogin(outcome.reason);
      }
      case "app_error": {
        const reason = outcome.reason;
        if (this.deps.secrets.get(LARK_APP_SECRET_REF) !== app.appSecret) {
          // 续期期间 App Secret 已改：这是旧 Secret 的结果，不记应用有问题、不退避，下次用新 Secret 再试。
          throw new LarkApiError("app_error", outcome.message, { code: outcome.code, reason });
        }
        const current = this.readSession();
        const appError = current?.appError?.reason === reason ? current.appError : { reason, since: now };
        this.patchSession(session, { appError });
        this.log({ event: "suduo.lark.refresh_app_error", reason, code: outcome.code });
        throw this.keepState(new LarkApiError("app_error", outcome.message, { code: outcome.code, reason }));
      }
      case "error":
        // 未知错误：保留登录状态，下次再试（K17）。
        this.log({ event: "suduo.lark.refresh_failed", code: outcome.code });
        throw this.keepState(new LarkApiError("other", outcome.message, { code: outcome.code }));
    }
  }

  /** 收到 20073 后重读登录会话文件（另一个进程可能还没写完，隔一会儿再读一次）。 */
  private async newerSessionAfterReuse(used: LarkSessionFile): Promise<LarkSessionFile | null> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await sleep(this.deps.rereadDelayMs ?? 1_000);
      const latest = this.readSession();
      if (
        latest !== null &&
        latest.site === used.site &&
        latest.appId === used.appId &&
        latest.refreshToken !== used.refreshToken &&
        latest.refreshToken !== "" &&
        latest.needsRelogin === null
      ) {
        return latest;
      }
    }
    return null;
  }

  /** 内部结果作废后：新登录还能用就用新的，否则按现在的状态报。 */
  private freshSessionAfterChange(): LarkSessionFile {
    const session = this.usableSession();
    if (session.accessExpiresAt - this.now() > ACCESS_STILL_USABLE_MS) return session;
    throw notLoggedIn();
  }

  private keepState(error: LarkApiError): LarkApiError {
    this.refreshFailure = { error, until: this.now() + FAILURE_BACKOFF_MS };
    return error;
  }

  // ── 内部：退出 ────────────────────────────────────────────────────────────

  private async signOut(): Promise<LarkLogoutResponse> {
    this.cancelPendingLogins();
    // 等进行中的续期结束：要撤销的是最新的 refresh token（K18）。
    while (this.refreshing !== null) await this.refreshing.catch(() => undefined);
    this.generation += 1;
    this.refreshFailure = null;
    // 换账号时新账号登录失败（如不在应用可用范围）记下的「应用有问题」只关那一次登录：退出后是「未登录」，下次登录再看（X7 复核 L2）。
    this.loginAppError = null;
    const session = this.readSession();
    try {
      this.deleteSession();
    } catch (error) {
      const detail = error instanceof Error && "code" in error ? String((error as NodeJS.ErrnoException).code) : "unknown";
      throw new ApiError(500, "RUNTIME_REQUEST_FAILED", (t) => t.lark.sessionRemoveFailed(detail));
    }
    this.deps.onSessionChanged?.();
    if (session === null) return { revoked: true };
    const app = this.appCredentials();
    if (app === null || app.site !== session.site || app.appId !== session.appId || session.refreshToken === "") {
      this.log({ event: "suduo.lark.logout", revoked: false });
      return { revoked: false };
    }
    const revoked = await revokeRefreshToken(this.context(app), session.refreshToken);
    this.log({ event: "suduo.lark.logout", revoked });
    return { revoked };
  }

  private async revokeQuietly(app: LarkAppCredentials, refreshToken: string): Promise<void> {
    if (refreshToken === "") return;
    const revoked = await revokeRefreshToken(this.context(app), refreshToken).catch(() => false);
    this.log({ event: "suduo.lark.discarded_token_revoked", revoked });
  }

  // ── 内部：账号信息 ─────────────────────────────────────────────────────────

  private async loadUser(site: LarkSite, accessToken: string): Promise<StoredUser> {
    const info = await fetchUserInfo({ fetch: this.deps.fetch, endpoints: this.endpoints(site) }, accessToken);
    const avatarUrl = info.avatarUrl === null ? null : await larkFetchImageDataUrl(this.deps.fetch, info.avatarUrl, AVATAR_MAX_BYTES);
    return { name: info.name, avatarUrl, openId: info.openId, tenantKey: info.tenantKey };
  }

  /** 登录时没取到账号信息：之后补取（单飞，失败隔一分钟再试）。 */
  private refillUser(): Promise<void> {
    if (this.userRefill !== null) return this.userRefill;
    if (this.now() < this.userRefillAfter) return Promise.resolve();
    this.userRefillAfter = this.now() + USER_REFILL_BACKOFF_MS;
    const run = (async () => {
      try {
        const token = await this.accessToken();
        const app = this.appCredentials();
        if (app === null) return;
        const user = await this.loadUser(app.site, token);
        const current = this.sessionFor(app);
        if (current !== null && current.user === null && current.accessToken === token) this.persist({ ...current, user });
      } catch (error) {
        this.log({ event: "suduo.lark.user_info_failed", kind: error instanceof LarkApiError ? error.kind : "network" });
      }
    })().finally(() => {
      this.userRefill = null;
    });
    this.userRefill = run;
    return run;
  }

  // ── 内部：登录会话文件（K20） ──────────────────────────────────────────────

  private readSession(): LarkSessionFile | null {
    if (this.unsaved !== null) return this.unsaved;
    let raw: unknown;
    try {
      if (!existsSync(this.deps.sessionFile)) return null;
      raw = JSON.parse(readFileSync(this.deps.sessionFile, "utf8")) as unknown;
    } catch {
      this.log({ event: "suduo.lark.session_unreadable" });
      return null;
    }
    return normalizeSession(raw);
  }

  /** 属于这个应用的登录会话（站点、App ID 对得上）。 */
  private sessionFor(app: Pick<LarkAppSettings, "site" | "appId">): LarkSessionFile | null {
    const session = this.readSession();
    return session !== null && session.site === app.site && session.appId === app.appId ? session : null;
  }

  private usableSessionOrNull(): LarkSessionFile | null {
    try {
      return this.usableSession();
    } catch {
      return null;
    }
  }

  private usableSession(): LarkSessionFile {
    const app = this.appCredentials();
    if (app === null) throw notConfigured();
    const session = this.sessionFor(app);
    if (session === null) throw notLoggedIn();
    if (session.needsRelogin !== null) throw needsRelogin(session.needsRelogin.reason);
    if (session.refreshToken === "" && session.accessExpiresAt <= this.now()) throw needsRelogin("no_offline_access");
    return session;
  }

  /** 改登录会话里的状态：文件里的已被别人换过（refresh token 不同）就不动。 */
  private patchSession(base: LarkSessionFile, patch: Partial<Pick<LarkSessionFile, "needsRelogin" | "appError">>): void {
    const current = this.readSession();
    if (current === null || current.refreshToken !== base.refreshToken || current.appId !== base.appId) return;
    this.persist({ ...current, ...patch });
  }

  /** 整体原子写（临时文件 + fsync + 改名，600 / Windows ACL）；写不进去先留在内存，定时重试（K17）。 */
  private persist(session: LarkSessionFile): void {
    try {
      writeSecretFile(this.deps.sessionFile, session);
      this.unsaved = null;
      if (this.saveRetry !== null) clearTimeout(this.saveRetry);
      this.saveRetry = null;
    } catch (error) {
      this.unsaved = session;
      this.log({ event: "suduo.lark.session_save_failed", code: error instanceof Error && "code" in error ? (error as NodeJS.ErrnoException).code : null });
      this.scheduleSaveRetry();
    }
  }

  private scheduleSaveRetry(): void {
    if (this.saveRetry !== null || this.disposed) return;
    this.saveRetry = setTimeout(() => {
      this.saveRetry = null;
      const pending = this.unsaved;
      if (pending !== null) this.persist(pending);
    }, SAVE_RETRY_MS);
    this.saveRetry.unref?.();
  }

  /** 删登录会话：文件删掉之后才清内存里没写进去的那份（删不掉时它还在，不丢最新的令牌）。 */
  private deleteSession(): void {
    removeSecretFile(this.deps.sessionFile);
    this.unsaved = null;
    if (this.saveRetry !== null) clearTimeout(this.saveRetry);
    this.saveRetry = null;
  }

  // ── 内部：杂项 ────────────────────────────────────────────────────────────

  private scheduleTick(): void {
    if (this.disposed) return;
    this.tickTimer = setTimeout(() => this.tick(), this.tickMs());
    this.tickTimer.unref?.();
  }

  private tick(): void {
    this.tickTimer = null;
    if (this.disposed) return;
    const now = this.now();
    // 定时器明显迟到：电脑刚从睡眠唤醒，马上检查（K17）。
    const late = now - (this.lastTickAt + this.tickMs()) > LATE_TICK_MS;
    this.lastTickAt = now;
    if (late || now - this.lastCheckAt >= CHECK_EVERY_MS) {
      this.lastCheckAt = now;
      void this.proactiveCheck();
    }
    this.scheduleTick();
  }

  private appCredentials(): LarkAppCredentials | null {
    const app = this.deps.settings.larkApp();
    if (app === null) return null;
    const appSecret = this.deps.secrets.get(LARK_APP_SECRET_REF);
    if (appSecret === null) return null;
    return { site: app.site, appId: app.appId, appSecret };
  }

  private context(app: LarkAppCredentials): LarkOAuthContext {
    return { fetch: this.deps.fetch, endpoints: this.endpoints(app.site), app };
  }

  private endpoints(site: LarkSite): LarkEndpoints {
    return (this.deps.endpoints ?? larkEndpoints)(site);
  }

  private pollUnit(): number {
    return this.deps.pollUnitMs ?? 1_000;
  }

  private tickMs(): number {
    return this.deps.tickMs ?? TICK_MS;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private log(line: Record<string, unknown>): void {
    (this.deps.log ?? ((value) => console.warn(JSON.stringify(value))))(line);
  }
}

// ── 纯函数 ────────────────────────────────────────────────────────────────

function notConfigured(): LarkApiError {
  return new LarkApiError("not_configured", "Lark app is not set up");
}

function notLoggedIn(): LarkApiError {
  return new LarkApiError("not_logged_in", "not signed in to Lark");
}

function needsRelogin(reason: LarkReloginReason): LarkApiError {
  return new LarkApiError("needs_relogin", `Lark sign-in needs to be renewed (${reason})`, { reason });
}

function unreachable(error: unknown): ApiError {
  const detail = error instanceof LarkNetworkError ? (error.networkCode ?? error.message) : error instanceof Error ? error.name : "network";
  return new ApiError(503, "DEPENDENCY_UNAVAILABLE", (t) => t.lark.unreachable(detail));
}

/** App ID 掩码：保留前缀（如 `cli_`）与后 4 位（线框「cli_••••1234」）。 */
export function maskAppId(appId: string): string {
  const prefix = /^[A-Za-z]+_/u.exec(appId)?.[0] ?? "";
  return appId.length <= prefix.length + 6 ? appId : `${prefix}••••${appId.slice(-4)}`;
}

/**
 * LARK_SCOPES（必需的与可选的评论权限）里没授予的；拿到了 refresh token 就算授予了「保持登录」（Lark 不一定在 scope 里回显它）。
 * 用宽一级的权限也算授予（Lark 行评论需求 D5：列评论 `drive:drive` 也行，名字查询没有更宽的）。
 */
function missingScopes(session: Pick<LarkSessionFile, "scopes" | "refreshToken">): LarkScope[] {
  const granted = new Set(session.scopes);
  if (session.refreshToken !== "") granted.add("offline_access");
  if (granted.has("drive:drive") || granted.has("drive:drive:readonly")) granted.add("docs:document.comment:read");
  if (granted.has("docs:document.comment:write_only")) granted.add("docs:document.comment:create");
  return LARK_SCOPES.filter((scope) => !granted.has(scope));
}

function appDto(app: LarkAppSettings, secretSet: boolean): NonNullable<LarkConnectionDto["app"]> {
  return { site: app.site, appId: app.appId, appIdMasked: maskAppId(app.appId), secretSet, consoleUrl: larkConsoleUrl(app.site, app.appId) };
}

function pendingDto(entry: LoginEntry): LarkPendingLoginDto {
  return { loginId: entry.loginId, userCode: entry.userCode, verificationUri: entry.verificationUri, expiresAt: entry.expiresAt };
}

function statusDto(entry: LoginEntry): LarkLoginStatusDto {
  return {
    loginId: entry.loginId,
    status: entry.status,
    error: entry.error,
    appErrorReason: entry.appErrorReason,
    detail: entry.detail,
    user: entry.user,
    expiresAt: entry.expiresAt,
    retrying: entry.retrying,
  };
}

function sameCredentials(left: LarkAppCredentials, right: LarkAppCredentials | null): boolean {
  return right !== null && left.site === right.site && left.appId === right.appId && left.appSecret === right.appSecret;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface PutAppInput {
  site: LarkSite;
  appId: string;
  /** null：不改。 */
  appSecret: string | null;
}

function parsePutApp(input: unknown): PutAppInput {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.bodyInvalid);
  }
  const body = input as Record<string, unknown>;
  const site = body["site"];
  if (typeof site !== "string" || !(LARK_SITES as readonly string[]).includes(site)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.siteInvalid);
  }
  const appId = typeof body["appId"] === "string" ? body["appId"].trim() : "";
  if (appId === "") throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.appIdRequired);
  if (/\s/u.test(appId) || appId.length > 128) throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.appIdInvalid);
  const rawSecret = body["appSecret"];
  if (rawSecret !== undefined && rawSecret !== null && typeof rawSecret !== "string") {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.appSecretInvalid);
  }
  const appSecret = typeof rawSecret === "string" ? rawSecret.trim() : "";
  if (appSecret !== "" && (/\s/u.test(appSecret) || appSecret.length > 256)) {
    throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.appSecretInvalid);
  }
  return { site: site as LarkSite, appId, appSecret: appSecret === "" ? null : appSecret };
}

function parseRestart(input: unknown): boolean {
  if (input === undefined || input === null) return false;
  if (typeof input !== "object" || Array.isArray(input)) throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.bodyInvalid);
  const restart = (input as Record<string, unknown>)["restart"];
  if (restart === undefined) return false;
  if (typeof restart !== "boolean") throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.restartInvalid);
  return restart;
}

function parseBasicOnly(input: unknown): boolean {
  if (input === undefined || input === null || typeof input !== "object" || Array.isArray(input)) return false;
  const basicOnly = (input as Record<string, unknown>)["basicOnly"];
  if (basicOnly === undefined) return false;
  if (typeof basicOnly !== "boolean") throw new ApiError(400, "VALIDATION_ERROR", (t) => t.lark.basicOnlyInvalid);
  return basicOnly;
}

function normalizeSession(raw: unknown): LarkSessionFile | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const site = value["site"];
  const appId = value["appId"];
  const accessToken = value["accessToken"];
  const refreshToken = value["refreshToken"];
  if (typeof site !== "string" || !(LARK_SITES as readonly string[]).includes(site)) return null;
  if (typeof appId !== "string" || appId === "" || typeof accessToken !== "string" || accessToken === "" || typeof refreshToken !== "string") return null;
  const accessExpiresAt = finiteNumber(value["accessExpiresAt"]);
  const authorizedAt = finiteNumber(value["authorizedAt"]);
  if (accessExpiresAt === null || authorizedAt === null) return null;
  const scopes = Array.isArray(value["scopes"]) ? value["scopes"].filter((item): item is string => typeof item === "string") : [];
  return {
    schemaVersion: 1,
    site: site as LarkSite,
    appId,
    accessToken,
    accessExpiresAt,
    refreshToken,
    refreshExpiresAt: finiteNumber(value["refreshExpiresAt"]),
    scopes,
    authorizedAt,
    refreshedAt: finiteNumber(value["refreshedAt"]) ?? authorizedAt,
    user: normalizeUser(value["user"]),
    needsRelogin: normalizeMark(value["needsRelogin"], LARK_RELOGIN_REASONS) as LarkSessionFile["needsRelogin"],
    appError: normalizeMark(value["appError"], LARK_APP_ERROR_REASONS) as LarkSessionFile["appError"],
  };
}

function normalizeUser(raw: unknown): StoredUser | null {
  if (raw === null || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value["openId"] !== "string" || value["openId"] === "") return null;
  return {
    name: typeof value["name"] === "string" && value["name"] !== "" ? value["name"] : value["openId"],
    avatarUrl: typeof value["avatarUrl"] === "string" && value["avatarUrl"].startsWith("data:image/") ? value["avatarUrl"] : null,
    openId: value["openId"],
    tenantKey: typeof value["tenantKey"] === "string" ? value["tenantKey"] : null,
  };
}

function normalizeMark(raw: unknown, reasons: readonly string[]): { reason: string; since: number } | null {
  if (raw === null || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const reason = value["reason"];
  const since = finiteNumber(value["since"]);
  return typeof reason === "string" && reasons.includes(reason) && since !== null ? { reason, since } : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
