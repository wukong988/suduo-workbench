import {
  BellIcon,
  BlocksIcon,
  BotIcon,
  FeatherIcon,
  FolderGit2Icon,
  GlobeIcon,
  InfoIcon,
  MonitorIcon,
  PaletteIcon,
  PlugIcon,
  PuzzleIcon,
  RadioTowerIcon,
  ServerIcon,
  ShieldCheckIcon,
  StethoscopeIcon,
  UserRoundIcon,
  type LucideIcon,
} from "lucide-react";
import { LOCALES } from "@suduo/client-contracts";
import { desktopBridge } from "../../desktop/bridge.js";
import { KNOWN_AGENTS, knownAgentName } from "../agents/known-agents.js";
import { currentLocale } from "../../i18n/locale.js";
import { messagesFor, type Messages } from "../../i18n/messages/index.js";

/**
 * 设置分组（需求 §4.7；Agent 接入整合 A1，需求 4.1）。分组即路由：`/settings/$section`；
 * 每家 Agent 的详情页是 `/settings/agents/$agentId`（导航上仍落在「AI Agent」）。
 * 分段：通用（本机与团队，含 AI Agent、对所有 Agent 生效的执行与安全、网络代理）→ 能力 → 其他（排障与版本）。
 * 原「Codex」一段拆掉：「模型服务」并入 AI Agent › Codex（旧地址 `/settings/model` 跳过去）。
 * 能力（能力层一期 C1-4，需求 4.1 / D10）：「我的能力」（SuDuo 托管，所有 Agent 自动挂上）排第一，其后是 Lark 账号（需求看板接入 Lark X2）；
 * 0.11.0 的 Skills、MCP 两页保留原功能与地址，作为「Codex 自带」（写入 Codex 的配置，只对 Codex 生效）。
 */
export const SETTINGS_SECTION_IDS = [
  "appearance",
  "notifications",
  "account",
  "service",
  "workspace",
  "agents",
  "execution",
  "proxy",
  "remote-access",
  "capabilities",
  "lark",
  "skills",
  "mcp",
  "desktop",
  "diagnostics",
  "about",
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTION_IDS)[number];

export type SettingsBand = keyof Messages["settings"]["bands"];

export interface SettingsSectionMeta {
  id: SettingsSectionId;
  title: string;
  icon: LucideIcon;
  /** 分组导航里的分段（文字见字典 settings.bands）。 */
  band: SettingsBand;
}

const SECTION_LAYOUT: readonly Omit<SettingsSectionMeta, "title">[] = [
  { id: "appearance", icon: PaletteIcon, band: "general" },
  { id: "notifications", icon: BellIcon, band: "general" },
  { id: "account", icon: UserRoundIcon, band: "general" },
  { id: "service", icon: ServerIcon, band: "general" },
  { id: "workspace", icon: FolderGit2Icon, band: "general" },
  { id: "agents", icon: BotIcon, band: "general" },
  { id: "execution", icon: ShieldCheckIcon, band: "general" },
  { id: "proxy", icon: GlobeIcon, band: "general" },
  { id: "remote-access", icon: RadioTowerIcon, band: "general" },
  { id: "capabilities", icon: BlocksIcon, band: "capabilities" },
  // Lark 账号（需求看板接入 Lark X2，需求 11.1）：成员本人的 Lark 登录，在「能力」分组里排在「我的能力」之后。
  { id: "lark", icon: FeatherIcon, band: "capabilities" },
  { id: "skills", icon: PuzzleIcon, band: "capabilities" },
  { id: "mcp", icon: PlugIcon, band: "capabilities" },
  { id: "desktop", icon: MonitorIcon, band: "other" },
  { id: "diagnostics", icon: StethoscopeIcon, band: "other" },
  { id: "about", icon: InfoIcon, band: "other" },
];

/**
 * 分组清单；分组名按调用时的界面语言取，组件里可以传入 useT() 拿到的字典。
 * 「桌面应用」只在安装版里列出（浏览器里打开没有外壳的桥）。
 */
export function settingsSections(t: Messages = messagesFor(currentLocale()), desktop = desktopBridge() !== null): SettingsSectionMeta[] {
  return SECTION_LAYOUT.filter((section) => desktop || section.id !== "desktop").map((section) => ({ ...section, title: t.settings.sections[section.id] }));
}

export const DEFAULT_SETTINGS_SECTION: SettingsSectionId = "appearance";

export function isSettingsSection(value: unknown): value is SettingsSectionId {
  return typeof value === "string" && (SETTINGS_SECTION_IDS as readonly string[]).includes(value);
}

export function sectionMeta(id: SettingsSectionId, t: Messages = messagesFor(currentLocale())): SettingsSectionMeta {
  const layout = SECTION_LAYOUT.find((section) => section.id === id) ?? SECTION_LAYOUT[0]!;
  return { ...layout, title: t.settings.sections[layout.id] };
}

/** 设置里的一个位置：一个分组，或 AI Agent 下某家的详情页；可以落到页上的某一行（块）。 */
export interface SettingsTarget {
  section: SettingsSectionId;
  /** 只在 section 为 agents 时有：某家 Agent 的详情页。 */
  agentId?: string;
  /** 落到的行或块的锚点（不带 #，DOM 里是 settingAnchorId(anchor)）。 */
  anchor?: string;
}

/**
 * 原「模型服务」（A1，需求 4.11）：现在是 Codex 详情页的「接入」一块（ModelSection 的块锚点就用这里的 anchor）。
 * 旧地址 `/settings/model`（没带行锚点时）、`/settings#model`、本机记下的上次分组 `model`、诊断的修复入口、
 * 会话模型菜单的设置入口都落到这一块。
 */
export const MODEL_SERVICE_TARGET: Required<SettingsTarget> = { section: "agents", agentId: "codex", anchor: "codex-access" };

/** 位置的应用内地址（不经路由组件跳转时用，如会话区的 navigateInApp）。 */
export function settingsHref(target: SettingsTarget): string {
  const path = target.agentId === undefined ? `/settings/${target.section}` : `/settings/agents/${encodeURIComponent(target.agentId)}`;
  return target.anchor === undefined ? path : `${path}#${target.anchor}`;
}

/** 某家 Agent 的设置：Codex 落到「接入」一块（全局默认模型、推理强度与模型服务都在那里），其他家落到详情页顶部。 */
export function agentSettingsTarget(agentId: string): SettingsTarget {
  return agentId === MODEL_SERVICE_TARGET.agentId ? MODEL_SERVICE_TARGET : { section: "agents", agentId };
}

/**
 * 某家 Agent 详情页的「接入」块（A3：提示卡的「使用 SuDuo 保管的 Key」、时间线认证失败的「去接入」）。
 * Codex 的接入块锚点沿用原模型服务的 codex-access（A1），其他家是 agent-access（AccessPanel / AccessBlock）。
 */
export function agentAccessTarget(agentId: string): SettingsTarget {
  return agentId === MODEL_SERVICE_TARGET.agentId ? MODEL_SERVICE_TARGET : { section: "agents", agentId, anchor: "agent-access" };
}

/** 旧版 `/settings#组` 的锚点 → 新位置。 */
const LEGACY_HASH: Readonly<Record<string, SettingsTarget>> = {
  account: { section: "account" },
  workspace: { section: "workspace" },
  model: MODEL_SERVICE_TARGET,
  capability: { section: "skills" },
  security: { section: "execution" },
  diagnostics: { section: "diagnostics" },
  proxy: { section: "proxy" },
};

export function targetFromLegacyHash(hash: string): SettingsTarget | null {
  const raw = hash.replace(/^#/, "");
  if (raw === "") return null;
  return LEGACY_HASH[raw] ?? (isSettingsSection(raw) ? { section: raw } : null);
}

const LAST_SECTION_KEY = "suduo.settings.section";

/** 从侧栏回到设置时落在上次看的分组（0.11 记下的「模型服务」落到 Codex 详情页的「接入」一块）。 */
export function readLastTarget(): SettingsTarget | null {
  try {
    const raw = window.localStorage.getItem(LAST_SECTION_KEY);
    if (raw === "model") return MODEL_SERVICE_TARGET;
    return isSettingsSection(raw) ? { section: raw } : null;
  } catch {
    return null;
  }
}

export function rememberSection(section: SettingsSectionId): void {
  try {
    window.localStorage.setItem(LAST_SECTION_KEY, section);
  } catch {
    // 存储不可用时只是不记忆。
  }
}

/**
 * 设置搜索的索引：每一项对应页面上的一行（`anchor` 即行的锚点，`key` 是字典 settings.search 里的标题与关键词）。
 * 关键词写用户会搜的说法，也收常见英文与旧叫法。
 */
export type SettingsSearchKey = keyof Messages["settings"]["search"];

export interface SettingsSearchEntry {
  section: SettingsSectionId;
  /** 这一行在某家 Agent 的详情页上（如 Codex 的模型服务各行）。 */
  agentId?: string;
  anchor: string;
  key: SettingsSearchKey;
}

export interface SettingsSearchItem {
  section: SettingsSectionId;
  agentId?: string;
  anchor: string;
  title: string;
  /** 所在位置的名字：分组名，详情页上的行是「AI Agent › 某家」。 */
  where: string;
}

/** 详情页最上面一行（状态）的锚点：搜 Agent 名字落在这里。 */
const AGENT_DETAIL_ANCHOR = "agent-status";

const codex = MODEL_SERVICE_TARGET.agentId;
const CLAUDE_CODE = "claude-code";

export const SETTINGS_SEARCH_INDEX: readonly SettingsSearchEntry[] = [
  { section: "appearance", anchor: "theme", key: "theme" },
  { section: "appearance", anchor: "density", key: "density" },
  { section: "appearance", anchor: "locale", key: "locale" },
  { section: "notifications", anchor: "system-notify", key: "systemNotify" },
  { section: "account", anchor: "current-user", key: "currentUser" },
  { section: "account", anchor: "logout", key: "logout" },
  { section: "service", anchor: "service-url", key: "serviceUrl" },
  { section: "workspace", anchor: "mappings", key: "mappings" },
  // Codex、Claude Code 的「接入」各行（A2）：没选到的那种方式下的行不显示，搜到时落到「接入方式」一行（见 ACCESS_ROW_ALIASES）。
  ...[codex, CLAUDE_CODE].flatMap((agentId): SettingsSearchEntry[] => [
    { section: "agents", agentId, anchor: "access-mode", key: "accessMode" },
    { section: "agents", agentId, anchor: "api-key", key: "apiKey" },
    { section: "agents", agentId, anchor: "model-url", key: "modelUrl" },
    { section: "agents", agentId, anchor: "model-test", key: "modelTest" },
  ]),
  { section: "agents", agentId: codex, anchor: "model-chatgpt", key: "chatgptAccount" },
  { section: "agents", agentId: codex, anchor: "model-name", key: "modelName" },
  { section: "agents", agentId: codex, anchor: "context-window", key: "contextWindow" },
  { section: "execution", anchor: "approval", key: "approval" },
  { section: "execution", anchor: "full-access", key: "fullAccess" },
  { section: "execution", anchor: "checkpoint", key: "checkpoint" },
  // 我的能力（C1-4）：整页一条；MCP、Skills 两个视图各一条（落到对应视图的列表，页面按锚点切换视图）。
  { section: "capabilities", anchor: "my-capabilities", key: "myCapabilities" },
  { section: "capabilities", anchor: "capability-mcp", key: "capabilityMcp" },
  { section: "capabilities", anchor: "capability-skills", key: "capabilitySkills" },
  // Lark 账号（X2）：没设置应用时「账号」一行还没有，搜到它落在应用表单上（LarkSection 的 aliases）。
  { section: "lark", anchor: "lark-account", key: "larkAccount" },
  { section: "lark", anchor: "lark-app", key: "larkApp" },
  { section: "lark", anchor: "lark-permissions", key: "larkPermissions" },
  { section: "skills", anchor: "global-skills", key: "globalSkills" },
  { section: "skills", anchor: "install-skill", key: "installSkill" },
  { section: "skills", anchor: "skill-list", key: "skillList" },
  { section: "mcp", anchor: "mcp-servers", key: "mcpServers" },
  { section: "proxy", anchor: "proxy-http", key: "proxyHttp" },
  { section: "proxy", anchor: "proxy-https", key: "proxyHttps" },
  { section: "proxy", anchor: "proxy-all", key: "proxyAll" },
  { section: "proxy", anchor: "no-proxy", key: "noProxy" },
  { section: "proxy", anchor: "proxy-test", key: "proxyTest" },
  { section: "remote-access", anchor: "remote-access-status", key: "remoteAccess" },
  { section: "remote-access", anchor: "remote-access-devices", key: "remoteAccessDevices" },
  { section: "agents", anchor: "agents-default", key: "agentsDefault" },
  { section: "agents", anchor: "work-mode-default", key: "workModeDefault" },
  { section: "agents", anchor: "work-mode-presets", key: "workModePresets" },
  { section: "agents", anchor: "agents-list", key: "agentsList" },
  { section: "desktop", anchor: "desktop-open-at-login", key: "desktopOpenAtLogin" },
  { section: "desktop", anchor: "desktop-updates", key: "desktopUpdates" },
  { section: "diagnostics", anchor: "health", key: "health" },
  { section: "diagnostics", anchor: "all-checks", key: "allChecks" },
  { section: "about", anchor: "version", key: "version" },
  { section: "about", anchor: "license", key: "license" },
  // 从「关于」挪到 Codex 详情页的「高级」（A1）。
  { section: "agents", agentId: codex, anchor: "config-file", key: "configFile" },
  // 各家 Agent 的详情页：标题是 Agent 的名字，关键词共用一条。
  ...KNOWN_AGENTS.map((agent): SettingsSearchEntry => ({ section: "agents", agentId: agent.id, anchor: AGENT_DETAIL_ANCHOR, key: "agentDetail" })),
];

/** 搜索结果与索引项的唯一键（同一锚点可以出现在不同 Agent 的详情页上）。 */
export function searchEntryKey(entry: { section: SettingsSectionId; agentId?: string; anchor: string }): string {
  return `${entry.agentId === undefined ? entry.section : `${entry.section}/${entry.agentId}`}#${entry.anchor}`;
}

function agentName(agentId: string): string {
  return knownAgentName(agentId) ?? agentId;
}

/** 位置的名字：分组名；详情页上的行是「AI Agent › 某家」（详情页本身那一条标题已是 Agent 名，只写分组名）。 */
function whereOf(entry: SettingsSearchEntry, t: Messages): string {
  const section = t.settings.sections[entry.section];
  return entry.agentId === undefined || entry.key === "agentDetail" ? section : `${section} › ${agentName(entry.agentId)}`;
}

/** 显示的标题：详情页那一条用 Agent 的名字（字典里这一条只有关键词）。 */
function titleOf(entry: SettingsSearchEntry, t: Messages): string {
  if (entry.key === "agentDetail") return agentName(entry.agentId ?? "");
  return t.settings.search[entry.key].title;
}

/**
 * 一项的搜索文本：所有语言的标题、分组名与关键词拼在一起，中文、英文都能搜到同一行；
 * 显示仍用当前语言（中英双语技术设计 §4.3）。
 */
function searchText(entry: SettingsSearchEntry): string {
  return LOCALES.map((locale) => {
    const t = messagesFor(locale);
    const item = t.settings.search[entry.key];
    return `${titleOf(entry, t)} ${whereOf(entry, t)} ${item.keywords}`;
  })
    .join(" ")
    .toLowerCase();
}

/** 搜索设置；结果的标题按调用时的界面语言取，组件里可以传入 useT() 拿到的字典。「桌面应用」只在安装版里搜得到。 */
export function searchSettings(
  query: string,
  t: Messages = messagesFor(currentLocale()),
  desktop = desktopBridge() !== null,
): SettingsSearchItem[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter((term) => term !== "");
  if (terms.length === 0) return [];
  return SETTINGS_SEARCH_INDEX.filter((entry) => {
    if (!desktop && entry.section === "desktop") return false;
    const haystack = searchText(entry);
    if (!terms.every((term) => haystack.includes(term))) return false;
    // 各家详情页那一条要搜到 Agent 的名字才出现：只搜「登录」「路径」时不把八家都列出来（去总览挑）。
    if (entry.key === "agentDetail" && entry.agentId !== undefined) {
      const name = agentName(entry.agentId).toLowerCase();
      return terms.some((term) => name.includes(term));
    }
    return true;
  }).map((entry) => ({
    section: entry.section,
    ...(entry.agentId === undefined ? {} : { agentId: entry.agentId }),
    anchor: entry.anchor,
    title: titleOf(entry, t),
    where: whereOf(entry, t),
  }));
}

/** 行锚点在 DOM 里的 id。 */
export function settingAnchorId(anchor: string): string {
  return `setting-${anchor}`;
}
