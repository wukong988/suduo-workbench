import {
  SUDUO_DOCTOR_CHECK_IDS,
  type AgentSettingDto,
  type AgentSettingsDto,
  type CodexAccountDto,
  type CodexModelsResponse,
  type McpServerDto,
} from "@suduo/client-contracts";
import type { RequirementsSettingsDto, RequirementsWorkspaceMappingDto, WorkspaceMappingVerification } from "../../api/client.js";
import { summarizeDoctor, type DoctorCheck } from "../../app/pages/doctor-summary.js";
import { classifyFailure } from "../../feedback/classify.js";
import { currentLocale } from "../../i18n/locale.js";
import { messagesFor, type Messages } from "../../i18n/messages/index.js";
import { formatDay } from "./format.js";
import { MODEL_SERVICE_TARGET, type SettingsSectionId } from "./sections.js";

/**
 * 诊断页的健康检查（需求 §4.7）：把各处的状态汇总成「每项一句结论 + 修复入口」。
 * 每项独立加载、独立失败；查不到的项如实写「没能完成检查」，不当成正常。
 * 文字按调用时的界面语言取；组件里可以把 useT() 拿到的字典作为最后一个参数传入。
 */
export type HealthStatus = "ok" | "warn" | "fail" | "checking" | "unknown";

/** 修复入口：去某个分组、去某家 Agent 的详情页（可落到页上某一块，如 Codex 详情页的「接入」），或去登录。 */
export type HealthFix =
  | { label: string; section: SettingsSectionId }
  | { label: string; agentId: string; anchor?: string }
  | { label: string; login: true };

/** 「Codex 接入」的修复入口：Codex 详情页的「接入」一块。 */
const CODEX_FIX = { agentId: MODEL_SERVICE_TARGET.agentId, anchor: MODEL_SERVICE_TARGET.anchor };

export interface HealthItem {
  /** 各家 Agent 一项（多 Agent S12）：`agent:<id>`。 */
  key: "service" | "login" | "codex" | "model" | "network" | "mcp" | "workspace" | "runtime" | `agent:${string}`;
  title: string;
  status: HealthStatus;
  detail: string;
  fix?: HealthFix;
}

/** 查询状态的最小形态，便于单测直接构造。 */
export interface Probe<T> {
  data?: T | undefined;
  error?: unknown;
  pending: boolean;
}

function host(url: string | null | undefined): string {
  if (url === null || url === undefined || url === "") return "";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function unknownItem(key: HealthItem["key"], title: string, error: unknown, t: Messages): HealthItem {
  return { key, title, status: "unknown", detail: t.settings.health.unknown(classifyFailure(error).message) };
}

export function serviceHealth(
  settings: RequirementsSettingsDto | undefined,
  probe: Probe<unknown>,
  t: Messages = messagesFor(currentLocale()),
): HealthItem {
  const text = t.settings.health;
  const title = text.titles.service;
  if (settings === undefined) return { key: "service", title, status: "checking", detail: text.checking };
  if (!settings.configured || settings.baseUrl === null) {
    return { key: "service", title, status: "fail", detail: text.service.notConfigured, fix: { label: text.fix.setUp, section: "service" } };
  }
  const where = host(settings.baseUrl);
  if (probe.pending) return { key: "service", title, status: "checking", detail: text.service.connecting(where) };
  if (probe.error !== undefined && probe.error !== null) {
    return { key: "service", title, status: "fail", detail: text.service.unreachable(where), fix: { label: text.fix.checkAddress, section: "service" } };
  }
  return { key: "service", title, status: "ok", detail: text.service.ok(where) };
}

export function loginHealth(settings: RequirementsSettingsDto | undefined, t: Messages = messagesFor(currentLocale())): HealthItem {
  const text = t.settings.health;
  const title = text.titles.login;
  if (settings === undefined) return { key: "login", title, status: "checking", detail: text.checking };
  if (settings.session === null) {
    return { key: "login", title, status: "fail", detail: text.login.signedOut, fix: { label: text.fix.signIn, login: true } };
  }
  return {
    key: "login",
    title,
    status: "ok",
    detail: text.login.signedIn(settings.session.user.displayName, formatDay(settings.session.expiresAt)),
  };
}

export function doctorHealth(
  probe: Probe<{ checks: DoctorCheck[] }>,
  key: "codex" | "runtime",
  t: Messages = messagesFor(currentLocale()),
): HealthItem {
  const text = t.settings.health;
  const title = text.titles[key];
  if (probe.pending) return { key, title, status: "checking", detail: text.checking };
  if (probe.data === undefined) return unknownItem(key, title, probe.error, t);
  const item = summarizeDoctor(probe.data.checks, t).find((entry) => entry.key === key);
  if (item === undefined) return { key, title, status: "unknown", detail: text.noResult };
  return { key, title, status: item.status, detail: item.detail };
}

/**
 * 各家 Agent（多 Agent S12）：自检里 Codex 以外的每家一项（启用了、装了的，没装的只在它是默认 Agent 时出现），
 * 结论与说明都来自服务端（命令行 doctor 同一份）。没通过的给这家 Agent 详情页的入口（A1）；自检还没出来时不占位。
 */
export function agentHealthItems(probe: Probe<{ checks: DoctorCheck[] }>, t: Messages = messagesFor(currentLocale())): HealthItem[] {
  return (probe.data?.checks ?? [])
    .filter((check) => check.id === SUDUO_DOCTOR_CHECK_IDS.agent && check.agentId !== undefined)
    .map((check) => ({
      key: `agent:${check.agentId ?? ""}` as const,
      title: check.name,
      status: check.status === "pass" ? "ok" : check.status,
      detail: check.message,
      ...(check.status === "pass" ? {} : { fix: { label: t.settings.health.fix.view, agentId: check.agentId ?? "" } }),
    }));
}

/** 「Codex 接入」只管 Codex：Codex 自己的登录状态与它是不是默认 Agent，决定没有 SuDuo 保管的 Key 时算不算问题。 */
export interface CodexAccessContext {
  account: Probe<CodexAccountDto>;
  /** 默认 Agent 是 Codex；不是时没配好只是提示（用到 Codex 时再配）。 */
  isDefault: boolean;
}

/** 各家设置里 Codex 那一项。 */
export function codexSetting(settings: AgentSettingsDto | undefined): AgentSettingDto | undefined {
  return settings?.agents.find((agent) => agent.id === "codex");
}

/**
 * Codex 用 SuDuo 保管的 Key（Agent 接入整合 A2）：选了「使用 SuDuo 保管的 Key」且 Key 在，就不用再看 Codex 自己的登录。
 * 选了却没填 Key 时会话用 Codex 自己的登录（与服务端 launch-access.ts 同一判定）。
 */
export function codexSuDuoKeyReady(setting: AgentSettingDto | undefined): boolean {
  return setting !== undefined && setting.access === "suduo_key" && setting.keyMasked !== null;
}

/** Codex 自己已登录（ChatGPT、API Key 或其他方式，包括 0.11.0 用 API Key 登录留下的）。读不到时按没登录算。 */
export function codexSignedIn(account: CodexAccountDto | undefined): boolean {
  return account !== undefined && account.mode !== "none";
}

/**
 * 「Codex 接入」的判定，导航提示点、总览胶囊、诊断、Codex 详情页的接入块几处共用：
 * ready = 用 SuDuo 保管的 Key（且 Key 在）或 Codex 自己已登录（接着看模型清单）；checking = 正在读 Codex 的登录；
 * missing = 都没有且默认 Agent 是 Codex（要提醒）；notNeeded = 都没有但默认 Agent 不是 Codex（只说明，不标红）。
 */
export type CodexAccessState = "ready" | "checking" | "missing" | "notNeeded";

export function codexAccessState(
  setting: AgentSettingDto | undefined,
  account: Probe<CodexAccountDto>,
  isDefault: boolean,
): CodexAccessState {
  if (codexSuDuoKeyReady(setting)) return "ready";
  if (account.pending) return "checking";
  if (codexSignedIn(account.data)) return "ready";
  return isDefault ? "missing" : "notNeeded";
}

/** 「Codex 接入」要提醒时的程度与原因：设置导航「AI Agent」上的提示点与总览里 Codex 一行的提示共用这一个判定。 */
export interface CodexAccessAlert {
  tone: "danger" | "warning";
  /** unreadable：读不到接入设置；missing：没接入且默认 Agent 是 Codex；modelsFailed：接入了但读不到模型清单；configWarning：Codex 对配置有提醒。 */
  reason: "unreadable" | "missing" | "modelsFailed" | "configWarning";
}

function failed(probe: Probe<unknown>): boolean {
  return probe.error !== undefined && probe.error !== null;
}

/** 与诊断、Codex 详情页同一判定（codexAccessState）；没问题、还在检查或用不到 Codex 时为 null。 */
export function codexAccessAlert(
  settings: Probe<AgentSettingsDto>,
  models: Probe<CodexModelsResponse>,
  warning: { summary: string | null } | null,
  codex: CodexAccessContext,
): CodexAccessAlert | null {
  if (failed(settings)) return { tone: "danger", reason: "unreadable" };
  if (settings.data === undefined) return null;
  const access = codexAccessState(codexSetting(settings.data), codex.account, codex.isDefault);
  if (access === "missing") return { tone: "danger", reason: "missing" };
  if (access !== "ready") return null;
  if (failed(models)) return { tone: "danger", reason: "modelsFailed" };
  return warning === null ? null : { tone: "warning", reason: "configWarning" };
}

export function modelHealth(
  settings: Probe<AgentSettingsDto>,
  models: Probe<CodexModelsResponse>,
  warning: { summary: string | null } | null,
  codex: CodexAccessContext = { account: { pending: false }, isDefault: true },
  t: Messages = messagesFor(currentLocale()),
): HealthItem {
  const text = t.settings.health;
  const title = text.titles.model;
  if (settings.pending) return { key: "model", title, status: "checking", detail: text.checking };
  if (settings.data === undefined) {
    return { key: "model", title, status: "fail", detail: text.model.unreadable(classifyFailure(settings.error).message), fix: { label: text.fix.view, ...CODEX_FIX } };
  }
  // 没有 SuDuo 保管的 Key 时：用 ChatGPT 等方式登录了 Codex 也能用，接着看模型清单。
  const access = codexAccessState(codexSetting(settings.data), codex.account, codex.isDefault);
  if (access === "checking") return { key: "model", title, status: "checking", detail: text.checking };
  if (access === "missing") {
    return { key: "model", title, status: "warn", detail: text.model.notConfigured, fix: { label: text.fix.configure, ...CODEX_FIX } };
  }
  if (access === "notNeeded") return { key: "model", title, status: "ok", detail: text.model.notNeeded };
  if (models.pending) return { key: "model", title, status: "checking", detail: text.model.verifying };
  if (models.data === undefined) {
    return {
      key: "model",
      title,
      status: "fail",
      detail: text.model.listFailed(classifyFailure(models.error).message),
      fix: { label: text.fix.check, ...CODEX_FIX },
    };
  }
  if (warning !== null) {
    return {
      key: "model",
      title,
      status: "warn",
      detail: text.model.configWarning(warning.summary),
      fix: { label: text.fix.view, ...CODEX_FIX },
    };
  }
  return { key: "model", title, status: "ok", detail: text.model.ok(models.data.models.length) };
}

export function networkHealth(
  probe: Probe<{ reachable: boolean; usingProxy: boolean; message: string }>,
  t: Messages = messagesFor(currentLocale()),
): HealthItem {
  const text = t.settings.health;
  const title = text.titles.network;
  if (probe.pending) return { key: "network", title, status: "checking", detail: text.network.checking };
  if (probe.data === undefined) return unknownItem("network", title, probe.error, t);
  const route = probe.data.usingProxy ? text.network.viaProxy : text.network.direct;
  if (probe.data.reachable) return { key: "network", title, status: "ok", detail: text.network.reachable(route) };
  return {
    key: "network",
    title,
    status: "fail",
    detail: text.network.unreachable(route),
    fix: { label: text.fix.setProxy, section: "proxy" },
  };
}

export function mcpHealth(
  probe: Probe<{ items: McpServerDto[]; statusAvailable: boolean }>,
  t: Messages = messagesFor(currentLocale()),
): HealthItem {
  const text = t.settings.health;
  const title = text.titles.mcp;
  if (probe.pending) return { key: "mcp", title, status: "checking", detail: text.checking };
  if (probe.data === undefined) return unknownItem("mcp", title, probe.error, t);
  const enabled = probe.data.items.filter((item) => item.enabled);
  if (probe.data.items.length === 0) return { key: "mcp", title, status: "ok", detail: text.mcp.none };
  if (!probe.data.statusAvailable) {
    return { key: "mcp", title, status: "warn", detail: text.mcp.statusUnavailable, fix: { label: text.fix.view, section: "mcp" } };
  }
  const troubled = enabled.filter((item) => item.status.startupState === "failed" || item.status.startupState === "unknown");
  if (troubled.length > 0) {
    return {
      key: "mcp",
      title,
      status: "warn",
      detail: text.mcp.notConnected(troubled.map((item) => item.name)),
      fix: { label: text.fix.repair, section: "mcp" },
    };
  }
  return { key: "mcp", title, status: "ok", detail: enabled.length === 0 ? text.mcp.allDisabled : text.mcp.allConnected(enabled.length) };
}

export function workspaceHealth(
  probe: Probe<(RequirementsWorkspaceMappingDto & { verification?: WorkspaceMappingVerification })[]>,
  projectName: (mapping: RequirementsWorkspaceMappingDto) => string,
  t: Messages = messagesFor(currentLocale()),
): HealthItem {
  const text = t.settings.health;
  const title = text.titles.workspace;
  if (probe.pending) return { key: "workspace", title, status: "checking", detail: text.checking };
  if (probe.data === undefined) return unknownItem("workspace", title, probe.error, t);
  if (probe.data.length === 0) {
    return { key: "workspace", title, status: "warn", detail: text.workspace.none, fix: { label: text.fix.link, section: "workspace" } };
  }
  const broken = probe.data.filter((item) => item.verification !== undefined && !item.verification.available);
  if (broken.length > 0) {
    const first = broken[0]!;
    const reason = first.verification?.exists === false ? text.workspace.missing : text.workspace.noAccess;
    return {
      key: "workspace",
      title,
      status: "fail",
      detail: text.workspace.broken(projectName(first), reason, broken.length - 1),
      fix: { label: text.fix.reselect, section: "workspace" },
    };
  }
  return { key: "workspace", title, status: "ok", detail: text.workspace.ok(probe.data.length) };
}
