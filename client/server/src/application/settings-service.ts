import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { LARK_SITES, type LarkSite, type Locale, type SettingsDto, type UpdateSettingsRequest } from "@suduo/client-contracts";
import { UiLocaleStore, uiLocalePathFor } from "../i18n/ui-locale-store.js";
import { maxApprovalMode } from "./approval-mode-cap.js";
import { ApiError } from "./api-error.js";
import {
  EMPTY_PROXY_SETTINGS,
  resolveProxySettings,
  type ProxySettings,
} from "./proxy-settings.js";

interface SettingsFile {
  schemaVersion: 1;
  globalSkills: boolean;
  gitAutoCheckpointDefault: boolean;
  defaultApprovalMode: "ask" | "auto" | "full";
  httpProxy: string;
  httpsProxy: string;
  allProxy: string;
  noProxy: string;
  /** Lark 应用（站点、App ID；需求看板接入 Lark X2，技术设计 6.3）。App Secret 不在这里，在本机密钥文件。 */
  lark: LarkAppSettings | null;
  /** 远程访问（非密钥部分：开关、域名、隧道 ID、cloudflared 手动路径）。隧道凭据与证书在 secrets/cloudflared/。 */
  remoteAccess: RemoteAccessSettings | null;
}

/** 本机设置的 Lark 应用（非密钥部分）。 */
export interface LarkAppSettings {
  site: LarkSite;
  appId: string;
}

/** 本机设置的远程访问（非密钥部分）。 */
export interface RemoteAccessSettings {
  enabled: boolean;
  hostname: string | null;
  tunnelId: string | null;
  cloudflaredPath: string | null;
}

const DEFAULTS: SettingsFile = {
  schemaVersion: 1,
  globalSkills: true,
  gitAutoCheckpointDefault: true,
  defaultApprovalMode: "ask",
  ...EMPTY_PROXY_SETTINGS,
  lark: null,
  remoteAccess: null,
};

/**
 * 运行时设置：data/settings.json 持久化。
 * 环境变量优先级高于设置文件（部署强制口子）：
 * SUDUO_GLOBAL_SKILLS=0/1 存在时锁定 globalSkills，界面开关禁用。
 */
export class SettingsService {
  private state: SettingsFile;
  /** 界面语言单独存（见 UiLocaleStore），请求路径上的写入不碰 settings.json。 */
  private readonly uiLocale: UiLocaleStore;
  private onProxySettingsChanged: (() => Promise<void>) | null = null;

  constructor(
    private readonly filePath: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.state = this.load();
    this.uiLocale = new UiLocaleStore(uiLocalePathFor(filePath));
  }

  get(): SettingsDto {
    const globalSkillsLock = this.globalSkillsEnvOverride();
    const approvalModeCap = maxApprovalMode(this.env);
    return {
      globalSkills: globalSkillsLock ?? this.state.globalSkills,
      gitAutoCheckpointDefault: this.state.gitAutoCheckpointDefault,
      globalSkillsLocked: globalSkillsLock !== null,
      defaultApprovalMode: this.state.defaultApprovalMode,
      ...(approvalModeCap === null ? {} : { maxApprovalMode: approvalModeCap }),
      approvalModeLocked: approvalModeCap !== null,
      ...this.proxySettings(),
      locale: this.uiLocale.locale(),
    };
  }

  async update(input: UpdateSettingsRequest): Promise<SettingsDto> {
    if (input.globalSkills !== undefined) {
      if (typeof input.globalSkills !== "boolean") {
        throw new ApiError(400, "VALIDATION_ERROR", (t) => t.config.settings.mustBeBoolean("globalSkills"));
      }
      if (this.globalSkillsEnvOverride() !== null) {
        throw new ApiError(
          409,
          "VERSION_CONFLICT",
          (t) => t.config.settings.globalSkillsLocked,
        );
      }
      this.state.globalSkills = input.globalSkills;
    }
    if (input.gitAutoCheckpointDefault !== undefined) {
      if (typeof input.gitAutoCheckpointDefault !== "boolean") {
        throw new ApiError(
          400,
          "VALIDATION_ERROR",
          (t) => t.config.settings.mustBeBoolean("gitAutoCheckpointDefault"),
        );
      }
      this.state.gitAutoCheckpointDefault = input.gitAutoCheckpointDefault;
    }
    if (input.defaultApprovalMode !== undefined) {
      if (
        input.defaultApprovalMode !== "ask" &&
        input.defaultApprovalMode !== "auto" &&
        input.defaultApprovalMode !== "full"
      ) {
        throw new ApiError(
          400,
          "VALIDATION_ERROR",
          (t) => t.config.settings.approvalModeInvalid,
        );
      }
      this.state.defaultApprovalMode = input.defaultApprovalMode;
    }
    const previousProxySettings = this.proxySettings();
    const nextProxySettings = resolveProxySettings(
      input as Record<string, unknown>,
      previousProxySettings,
    );
    Object.assign(this.state, nextProxySettings);
    this.save();
    if (!sameProxySettings(previousProxySettings, nextProxySettings)) {
      await this.onProxySettingsChanged?.();
    }
    return this.get();
  }

  /** 注册代理实际变更后的热生效钩子；仅应用层装配 runtime。 */
  setProxySettingsChangedHandler(handler: () => Promise<void>): void {
    this.onProxySettingsChanged = handler;
  }

  proxySettings(input: Record<string, unknown> = {}): ProxySettings {
    return resolveProxySettings(input, {
      httpProxy: this.state.httpProxy,
      httpsProxy: this.state.httpsProxy,
      allProxy: this.state.allProxy,
      noProxy: this.state.noProxy,
    });
  }

  /** 全局 skills 当前是否生效（env 优先）。 */
  globalSkillsEnabled(): boolean {
    return this.get().globalSkills;
  }

  gitAutoCheckpointDefault(): boolean {
    return this.state.gitAutoCheckpointDefault;
  }

  defaultApprovalMode(): "ask" | "auto" | "full" {
    return this.state.defaultApprovalMode;
  }

  /** 本机设置的 Lark 应用；没设置为 null。 */
  larkApp(): LarkAppSettings | null {
    return this.state.lark === null ? null : { ...this.state.lark };
  }

  /** 保存或清除 Lark 应用（站点、App ID）；由 LarkAuth 调用，它负责先退出、取消登录等（K18）。 */
  setLarkApp(value: LarkAppSettings | null): void {
    this.state.lark = value === null ? null : { site: value.site, appId: value.appId };
    this.save();
  }

  /** 本机设置的远程访问（非密钥部分）；没设置为 null。 */
  remoteAccess(): RemoteAccessSettings | null {
    return this.state.remoteAccess === null ? null : { ...this.state.remoteAccess };
  }

  /** 保存或清除远程访问设置；由 RemoteAccessService 调用。 */
  setRemoteAccess(value: RemoteAccessSettings | null): void {
    this.state.remoteAccess =
      value === null
        ? null
        : {
            enabled: Boolean(value.enabled),
            hostname: value.hostname,
            tunnelId: value.tunnelId,
            cloudflaredPath: value.cloudflaredPath,
          };
    this.save();
  }

  /** 前端最近一次使用的界面语言；还没收到过为 null。 */
  locale(): Locale | null {
    return this.uiLocale.locale();
  }

  /** 记下前端当前的界面语言（由请求头带来）；没变化时不写文件，写失败只记日志。 */
  rememberLocale(locale: Locale): void {
    this.uiLocale.rememberLocale(locale);
  }

  private globalSkillsEnvOverride(): boolean | null {
    const raw = this.env["SUDUO_GLOBAL_SKILLS"];
    if (raw === undefined || raw === "") {
      return null;
    }
    return raw !== "0";
  }

  private load(): SettingsFile {
    try {
      const parsed = JSON.parse(
        readFileSync(this.filePath, "utf8"),
      ) as Partial<SettingsFile>;
      return {
        schemaVersion: 1,
        globalSkills:
          typeof parsed.globalSkills === "boolean"
            ? parsed.globalSkills
            : DEFAULTS.globalSkills,
        gitAutoCheckpointDefault:
          typeof parsed.gitAutoCheckpointDefault === "boolean"
            ? parsed.gitAutoCheckpointDefault
            : DEFAULTS.gitAutoCheckpointDefault,
        defaultApprovalMode:
          parsed.defaultApprovalMode === "auto" ||
          parsed.defaultApprovalMode === "full"
            ? parsed.defaultApprovalMode
            : DEFAULTS.defaultApprovalMode,
        httpProxy: readStoredProxy(parsed.httpProxy),
        httpsProxy: readStoredProxy(parsed.httpsProxy),
        allProxy: readStoredProxy(parsed.allProxy),
        noProxy: readStoredNoProxy(parsed.noProxy),
        lark: readStoredLarkApp(parsed.lark),
        remoteAccess: readStoredRemoteAccess(parsed.remoteAccess),
      };
    } catch {
      return { ...DEFAULTS };
    }
  }

  private save(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(this.state, null, 2), {
      mode: 0o600,
    });
  }
}

function sameProxySettings(left: ProxySettings, right: ProxySettings): boolean {
  return (
    left.httpProxy === right.httpProxy &&
    left.httpsProxy === right.httpsProxy &&
    left.allProxy === right.allProxy &&
    left.noProxy === right.noProxy
  );
}

function readStoredProxy(value: unknown): string {
  try {
    return value === undefined
      ? ""
      : resolveProxySettings({ httpProxy: value }, EMPTY_PROXY_SETTINGS).httpProxy;
  } catch {
    return "";
  }
}

function readStoredLarkApp(value: unknown): LarkAppSettings | null {
  if (value === null || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const site = record["site"];
  const appId = record["appId"];
  if (typeof site !== "string" || !(LARK_SITES as readonly string[]).includes(site)) return null;
  if (typeof appId !== "string" || appId.trim() === "") return null;
  return { site: site as LarkSite, appId: appId.trim() };
}

function readStoredRemoteAccess(value: unknown): RemoteAccessSettings | null {
  if (value === null || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const enabled = typeof record["enabled"] === "boolean" ? record["enabled"] : false;
  const hostname =
    typeof record["hostname"] === "string" && record["hostname"].trim() !== ""
      ? record["hostname"].trim().toLowerCase()
      : null;
  const tunnelId =
    typeof record["tunnelId"] === "string" && record["tunnelId"].trim() !== ""
      ? record["tunnelId"].trim()
      : null;
  const cloudflaredPath =
    typeof record["cloudflaredPath"] === "string" && record["cloudflaredPath"].trim() !== ""
      ? record["cloudflaredPath"].trim()
      : null;
  return { enabled, hostname, tunnelId, cloudflaredPath };
}

function readStoredNoProxy(value: unknown): string {
  try {
    return value === undefined
      ? ""
      : resolveProxySettings({ noProxy: value }, EMPTY_PROXY_SETTINGS).noProxy;
  } catch {
    return "";
  }
}
