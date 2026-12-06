// @vitest-environment jsdom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentProfileDto, AgentProfileEntryDto, DelegationRecordDto } from "@suduo/client-contracts";
import type { AgentDto, AgentListDto, AgentUpdateDto, AgentUpgradeJobDto, AgentModelDefaultsDto, AgentModelsResponse, AgentSettingDto, AgentSettingsDto, CodexModelOptionDto } from "@suduo/client-contracts";

const apiMocks = vi.hoisted(() => ({
  agentModels: vi.fn(),
  agentUpdates: vi.fn(),
  upgradeAgent: vi.fn(),
  agentUpgradeStatus: vi.fn(),
  agentProfile: vi.fn(),
  profileEntryHistory: vi.fn(),
  restoreProfileEntry: vi.fn(),
  setProfileEntryTrial: vi.fn(),
  decideProfileSuggestion: vi.fn(),
  createProfileEntry: vi.fn(),
  listDelegationRecords: vi.fn(),
  listDelegationBranches: vi.fn(),
  deleteDelegationBranches: vi.fn(),
  setProfileTier: vi.fn(),
  updateDelegationRecord: vi.fn(),
  agentSettings: vi.fn(),
  checkAgentAccess: vi.fn(),
  codexAccount: vi.fn(),
  codexModels: vi.fn(),
  codexStatusUrl: vi.fn(),
  getSettings: vi.fn(),
  listLocalAgents: vi.fn(),
  listMcpServers: vi.fn(),
  listRequirementsMappingsVerified: vi.fn(),
  loginAgent: vi.fn(),
  modelProvider: vi.fn(),
  openCodexConfigFile: vi.fn(),
  recheckAgent: vi.fn(),
  requirementsSettings: vi.fn(),
  restoreCodexLegacyProvider: vi.fn(),
  runDoctor: vi.fn(),
  deleteAgentKey: vi.fn(),
  setAgentKey: vi.fn(),
  startCodexLogin: vi.fn(),
  testProxySettings: vi.fn(),
  updateAgentSettings: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({ toast: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() }));

vi.mock("../src/api/client.js", () => ({ api: apiMocks }));
vi.mock("sonner", () => ({
  toast: Object.assign(toastMocks.toast, { success: toastMocks.success, error: toastMocks.error, warning: toastMocks.warning }),
  Toaster: () => null,
}));

import { settingAnchorId } from "../src/features/settings/sections.js";
import { applyLocalePreference } from "../src/i18n/locale.js";
import {
  buttonByText,
  click,
  localSettings,
  MockEventSource,
  modelProviderSettings,
  renderSettings,
  requirementsSettings,
  setInputValue,
  settle,
  type SettingsHarness,
} from "./settings-harness.js";

/** 设置 › AI Agent 总览与各家详情页（Agent 接入整合 A1）。 */

function agent(overrides: Partial<AgentDto> & Pick<AgentDto, "id" | "displayName">): AgentDto {
  return {
    vendor: "Vendor",
    channel: "acp",
    bundled: false,
    runtimeAvailable: true,
    enabled: true,
    status: "installed",
    reasonCode: null,
    reasonDetail: null,
    version: "1.0.0",
    minVersion: null,
    verifiedVersions: [],
    versionVerified: null,
    executablePath: `/usr/local/bin/${overrides.id}`,
    actions: [{ kind: "recheck" }, { kind: "open_homepage", url: "https://example.com" }],
    capabilities: [],
    readOnlyCapable: false,
    homepageUrl: "https://example.com",
    termsUrl: null,
    checkedAt: 1,
    effectiveSource: "unknown",
    ...overrides,
  };
}

const CODEX = agent({ id: "codex", displayName: "Codex", vendor: "OpenAI", channel: "codex-app-server", bundled: true, status: "ready", version: "0.159.2", executablePath: "/app/codex", readOnlyCapable: true });
const CLAUDE = agent({
  id: "claude-code",
  displayName: "Claude Code",
  vendor: "Anthropic",
  channel: "claude-sdk",
  status: "auth_required",
  reasonCode: "not_logged_in",
  version: "2.1.284",
  verifiedVersions: ["2.1.284"],
  versionVerified: true,
  executablePath: "/Users/me/.local/bin/claude",
  actions: [{ kind: "open_terminal_login", command: "claude auth login" }, { kind: "recheck" }, { kind: "open_homepage", url: "https://claude.com" }],
  termsUrl: "https://www.anthropic.com/legal",
});
const OPENCODE = agent({ id: "opencode", displayName: "OpenCode", vendor: "SST", enabled: false });
const GEMINI = agent({
  id: "gemini",
  displayName: "Gemini CLI",
  vendor: "Google",
  status: "not_installed",
  reasonCode: "binary_not_found",
  version: null,
  executablePath: null,
  actions: [{ kind: "copy_install_command", command: "npm install -g @google/gemini-cli" }, { kind: "recheck" }, { kind: "open_homepage", url: "https://g.dev" }],
});

function agentList(agents: AgentDto[] = [CODEX, CLAUDE, OPENCODE, GEMINI], defaultAgentId = "codex"): AgentListDto {
  return { defaultAgentId, agents };
}

function agentSettings(
  binOverrides: Record<string, string> = {},
  access: Record<string, Partial<AgentSettingDto>> = {},
  defaults: Record<string, AgentModelDefaultsDto> = {},
): AgentSettingsDto {
  return {
    defaultAgentId: "codex",
    agents: ["codex", "claude-code", "opencode", "gemini"].map((id) => ({
      id,
      enabled: id !== "opencode",
      binOverride: binOverrides[id] ?? null,
      access: "agent" as const,
      baseUrl: null,
      keyMasked: null,
      model: null,
      contextWindow: null,
      defaults: defaults[id] ?? { model: null, effort: null },
      ...access[id],
    })),
  };
}

/** Codex 用 SuDuo 保管的 Key（且 Key 在）。 */
const CODEX_SUDUO_KEY = { codex: { access: "suduo_key" as const, keyMasked: "••••3f9a", baseUrl: "https://llm.example.com/v1" } };

const modelOption = (id: string, displayName: string, efforts: string[], isDefault = false): CodexModelOptionDto => ({
  id,
  model: id,
  displayName,
  isDefault,
  supportedReasoningEfforts: efforts,
  defaultReasoningEffort: null,
});

/** Claude 没报过时的兜底别名（与服务端 CLAUDE_FALLBACK_MODELS 同形）。 */
const CLAUDE_FALLBACK: AgentModelsResponse = {
  models: ["opus", "sonnet", "haiku"],
  items: [modelOption("opus", "Opus", ["low", "medium", "high", "xhigh", "max"]), modelOption("sonnet", "Sonnet", ["low", "medium", "high", "xhigh", "max"]), modelOption("haiku", "Haiku", [])],
  source: "fallback",
  updatedAt: null,
};

let harness: SettingsHarness | null = null;

/** 等查询与弹层渲染完。 */
async function flush(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve();
  });
}

async function open(path: string): Promise<SettingsHarness> {
  harness = await renderSettings(path);
  return harness;
}

const q = (node: ParentNode, testId: string) => node.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

/** 用键盘打开 Radix 的下拉（jsdom 里没有指针事件的定位）。 */
async function openSelect(trigger: HTMLElement | null): Promise<void> {
  if (trigger === null) throw new Error("select trigger not found");
  // Radix 打开时把选中项滚进视野：jsdom 没有 scrollIntoView。
  Element.prototype.scrollIntoView ??= () => undefined;
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await settle(2);
}

async function closeSelect(): Promise<void> {
  const content = document.querySelector<HTMLElement>('[role="listbox"]');
  await act(async () => content?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await settle(2);
}

async function chooseOption(trigger: HTMLElement | null, label: string): Promise<void> {
  await openSelect(trigger);
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) => entry.textContent === label);
  if (option === undefined) throw new Error(`option not found: ${label}`);
  await click(option);
}

/** 提示条的文字（showMessage 把文字包在一个元素里交给 sonner）。 */
function toasted(mock: ReturnType<typeof vi.fn>): string[] {
  return mock.mock.calls.map((call) => String((call[0] as { props?: { children?: unknown } }).props?.children ?? ""));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  apiMocks.agentSettings.mockResolvedValue(agentSettings());
  apiMocks.agentProfile.mockImplementation(async (agentId: string) => agentProfile(agentId));
  apiMocks.listDelegationRecords.mockResolvedValue({ items: [] });
  apiMocks.listDelegationBranches.mockResolvedValue({ items: [] });
  apiMocks.agentModels.mockImplementation(async (id: string) => (id === "claude-code" ? CLAUDE_FALLBACK : { models: [], items: [], source: "none", updatedAt: null }));
  apiMocks.codexAccount.mockResolvedValue({ mode: "none", email: null, plan: null, requiresOpenaiAuth: true });
  apiMocks.codexModels.mockResolvedValue({ models: ["gpt-5"], items: [] });
  apiMocks.codexStatusUrl.mockReturnValue("/api/v1/codex/status");
  apiMocks.getSettings.mockResolvedValue(localSettings());
  apiMocks.listLocalAgents.mockResolvedValue(agentList());
  apiMocks.agentUpdates.mockResolvedValue({ agents: [] });
  apiMocks.listMcpServers.mockResolvedValue({ items: [], statusAvailable: true });
  apiMocks.listRequirementsMappingsVerified.mockResolvedValue({ items: [] });
  apiMocks.loginAgent.mockResolvedValue({ opened: true, command: "claude auth login" });
  apiMocks.modelProvider.mockResolvedValue(modelProviderSettings());
  apiMocks.openCodexConfigFile.mockResolvedValue({ path: "/Users/me/.codex/config.toml" });
  apiMocks.recheckAgent.mockImplementation(async (id: string) => agentList().agents.find((item) => item.id === id));
  apiMocks.requirementsSettings.mockResolvedValue(requirementsSettings());
  apiMocks.runDoctor.mockResolvedValue({
    status: "WARN",
    checks: [
      { id: "suduo.codex-cli", name: "Codex CLI", status: "pass", message: "codex-cli 0.159.2", version: "0.159.2", agentId: "codex" },
      { id: "suduo.agent", name: "Claude Code", status: "warn", message: "需要登录：2.1.284", agentId: "claude-code" },
    ],
  });
  apiMocks.testProxySettings.mockResolvedValue({ reachable: true, targetOrigin: "https://llm.example.com", usingProxy: false, message: "ok" });
  apiMocks.updateAgentSettings.mockImplementation(async () => agentSettings());
  MockEventSource.instances = [];
  vi.stubGlobal("EventSource", MockEventSource);
});

afterEach(async () => {
  await harness?.unmount();
  harness = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  delete (navigator as { clipboard?: unknown }).clipboard;
  document.body.innerHTML = "";
  applyLocalePreference("system");
});

/** 画像（主理与执行 4.7）：没有记录、没有条目、各类任务都是常规。 */
function agentProfile(agentId: string, patch: Partial<AgentProfileDto> = {}): AgentProfileDto {
  return {
    agentId,
    agentName: agentId,
    modelKey: "model-b",
    currentModelKey: "model-b",
    models: [{ modelKey: "model-b", total: 0, current: true }],
    tiers: { implement: "normal", investigate: "normal", bulk: "normal", review: "normal", ui: "normal", docs: "normal", other: "normal" },
    tierEntries: [],
    entries: [],
    stats: { total: 0, verdicts: { adopt: 0, rework: 0, discard: 0, takeover: 0 }, averageRework: 0, issues: {}, byTaskType: {}, lastAt: null },
    inheritedFrom: null,
    ...patch,
  };
}

/** 画像条目（第三步的字段都带上）。 */
function profileEntry(patch: Partial<AgentProfileEntryDto> = {}): AgentProfileEntryDto {
  return {
    id: "e1",
    kind: "notice",
    taskType: null,
    tier: null,
    content: "只在系统边界校验输入。",
    projectId: null,
    projectName: null,
    source: "user",
    status: "active",
    pinned: false,
    evidence: [],
    owner: "user",
    categories: [],
    trialAt: null,
    suggestions: [],
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

describe("AI Agent 总览", () => {
  it("每家一行：名称、版本、状态与原因、启用开关、默认标记；点一行进详情", async () => {
    const h = await open("/settings/agents");
    const rows = [...h.node.querySelectorAll<HTMLElement>('[data-testid="agent-overview-row"]')];
    expect(rows.map((row) => row.dataset["agentId"])).toEqual(["codex", "claude-code", "opencode", "gemini"]);
    const [codex, claude, opencode, gemini] = rows;
    expect(codex?.textContent).toContain("Codex");
    expect(codex?.textContent).toContain("就绪");
    expect(codex?.textContent).toContain("默认");
    expect(codex?.textContent).toContain("版本 0.159.2");
    expect(claude?.textContent).toContain("需要登录");
    expect(claude?.textContent).toContain("还没登录");
    expect(claude?.textContent).not.toContain("默认");
    expect(opencode?.textContent).toContain("已停用");
    expect(gemini?.textContent).toContain("未安装");
    expect(gemini?.textContent).toContain("这台电脑上没有找到它");
    // 操作按钮挪到了详情页：总览只留启用开关。
    expect(claude?.querySelector("button:not([role=switch])")).toBeNull();
    const switches = rows.map((row) => q(row, "agent-enabled-switch"));
    expect(switches.map((item) => item?.getAttribute("aria-checked"))).toEqual(["true", "true", "false", "true"]);
    expect(switches[1]?.getAttribute("aria-label")).toBe("启用 Claude Code");
    // 默认照旧在顶部；「同时运行」上限已去掉（2026-10-23）。
    expect(q(h.node, "agents-default")).not.toBeNull();
    expect(q(h.node, "agents-concurrency")).toBeNull();

    const link = q(claude!, "agent-overview-link");
    expect(link?.getAttribute("aria-label")).toBe("Claude Code 的详情");
    await click(link);
    expect(h.pathname()).toBe("/settings/agents/claude-code");
    expect(q(h.node, "settings-agent-detail")?.dataset["agentId"]).toBe("claude-code");
  });

  it("启用开关：先改界面，经 PUT /api/v1/settings/agents 的 agents[{id, enabled}] 保存；失败回滚", async () => {
    const h = await open("/settings/agents");
    const opencode = h.node.querySelector<HTMLElement>('[data-testid="agent-overview-row"][data-agent-id="opencode"]');
    await click(q(opencode!, "agent-enabled-switch"));
    expect(apiMocks.updateAgentSettings).toHaveBeenCalledWith({ agents: [{ id: "opencode", enabled: true }] });
    // 点开关不跳转。
    expect(h.pathname()).toBe("/settings/agents");

    apiMocks.updateAgentSettings.mockRejectedValueOnce(new Error("disk full"));
    const claude = h.node.querySelector<HTMLElement>('[data-testid="agent-overview-row"][data-agent-id="claude-code"]');
    await click(q(claude!, "agent-enabled-switch"));
    expect(apiMocks.updateAgentSettings).toHaveBeenLastCalledWith({ agents: [{ id: "claude-code", enabled: false }] });
    await settle();
    expect(q(claude!, "agent-enabled-switch")?.getAttribute("aria-checked")).toBe("true");
  });

  it("连续切两家时，前一家保存失败只回退它自己，不把后一家也改回去", async () => {
    const h = await open("/settings/agents");
    let rejectFirst: (cause: Error) => void = () => undefined;
    apiMocks.updateAgentSettings
      .mockImplementationOnce(() => new Promise((_, reject) => (rejectFirst = reject)))
      .mockImplementationOnce(() => new Promise(() => undefined));
    // 之后的重新读取停在半路：界面上只剩先改界面与回退这两步。
    apiMocks.listLocalAgents.mockImplementation(() => new Promise(() => undefined));
    const toggle = (id: string) => q(h.node.querySelector(`[data-testid="agent-overview-row"][data-agent-id="${id}"]`)!, "agent-enabled-switch");
    await click(toggle("opencode"));
    await click(toggle("claude-code"));
    expect([toggle("opencode")?.getAttribute("aria-checked"), toggle("claude-code")?.getAttribute("aria-checked")]).toEqual(["true", "false"]);

    await act(async () => rejectFirst(new Error("disk full")));
    await settle();
    expect([toggle("opencode")?.getAttribute("aria-checked"), toggle("claude-code")?.getAttribute("aria-checked")]).toEqual(["false", "false"]);
  });

  it("Codex 一行的「接入」提示与「AI Agent」导航提示点同一判定；点它到 Codex 详情页的接入块", async () => {
    // 用 SuDuo 保管的 Key、模型清单也读到了：没有提示。
    apiMocks.agentSettings.mockResolvedValue(agentSettings({}, CODEX_SUDUO_KEY));
    let h = await open("/settings/agents");
    const codexRow = () => h.node.querySelector<HTMLElement>('[data-testid="agent-overview-row"][data-agent-id="codex"]')!;
    expect(q(codexRow(), "agent-access-alert")).toBeNull();
    expect(q(h.node, "settings-nav-agents")?.querySelector("[data-alert]")).toBeNull();
    await h.unmount();

    // 没有 SuDuo 保管的 Key（选了也没填）、Codex 也没登录，默认 Agent 是 Codex：危险色「接入未配置」。
    apiMocks.agentSettings.mockResolvedValue(agentSettings({}, { codex: { access: "suduo_key", baseUrl: "https://llm.example.com/v1" } }));
    h = harness = await renderSettings("/settings/agents");
    await vi.waitFor(() => expect(q(codexRow(), "agent-access-alert")).not.toBeNull());
    const pill = q(codexRow(), "agent-access-alert");
    expect(pill?.textContent).toBe("接入未配置");
    expect(pill?.dataset["reason"]).toBe("missing");
    expect(pill?.querySelector("[data-tone]")?.getAttribute("data-tone")).toBe("danger");
    expect(pill?.getAttribute("aria-label")).toBe("接入未配置：去 Codex 的「接入」处理");
    expect(q(h.node, "settings-nav-agents")?.querySelector("[data-alert]")?.getAttribute("data-alert")).toBe("danger");
    // 只有 Codex 一行有。
    expect(h.node.querySelectorAll('[data-testid="agent-access-alert"]')).toHaveLength(1);
    await click(pill);
    expect(h.pathname()).toBe("/settings/agents/codex#codex-access");
    await h.unmount();

    // Codex 自己登录了（如 0.11.0 留下的 API Key 登录）但读不到模型清单：危险色。
    apiMocks.agentSettings.mockResolvedValue(agentSettings());
    apiMocks.codexAccount.mockResolvedValue({ mode: "apiKey", email: null, plan: null, requiresOpenaiAuth: false });
    apiMocks.codexModels.mockRejectedValue(new Error("401"));
    h = harness = await renderSettings("/settings/agents");
    await vi.waitFor(() => expect(q(codexRow(), "agent-access-alert")?.dataset["reason"]).toBe("modelsFailed"));
    expect(q(codexRow(), "agent-access-alert")?.querySelector("[data-tone]")?.getAttribute("data-tone")).toBe("danger");
    expect(q(h.node, "settings-nav-agents")?.querySelector("[data-alert]")?.getAttribute("data-alert")).toBe("danger");
    await h.unmount();

    // Codex 对配置有提醒：警告色。
    apiMocks.codexModels.mockResolvedValue({ models: ["gpt-5"], items: [] });
    h = harness = await renderSettings("/settings/agents");
    await act(async () =>
      MockEventSource.instances.at(-1)?.emit("status", {
        entries: [{ nativeType: "configWarning", payload: { summary: "未知的 service_tier", details: null }, receivedAt: 1 }],
      }),
    );
    expect(q(codexRow(), "agent-access-alert")?.textContent).toBe("接入有提醒");
    expect(q(codexRow(), "agent-access-alert")?.querySelector("[data-tone]")?.getAttribute("data-tone")).toBe("warning");
    expect(q(h.node, "settings-nav-agents")?.querySelector("[data-alert]")?.getAttribute("data-alert")).toBe("warning");
  });
});

describe("Agent 详情页", () => {
  it("Codex：接入二选一（自己的登录下是 ChatGPT 账号）、随 SuDuo 捆绑不设路径、Codex 的权限表与「直接编辑配置文件」", async () => {
    // 当前生效：Codex 用自己的登录时按刚读到的登录方式（ChatGPT = 订阅）。
    apiMocks.codexAccount.mockResolvedValue({ mode: "chatgpt", email: "me@example.com", plan: "plus", requiresOpenaiAuth: true });
    const { node } = await open("/settings/agents/codex");
    const group = q(node, "settings-group-agents");
    expect(group?.querySelector("h2")?.textContent).toBe("Codex");
    expect(q(node, "agent-detail-back")?.textContent).toBe("AI Agent");
    // 返回链接不把详情页标成「AI Agent」总览本身（前缀匹配会标 aria-current）。
    expect(q(node, "agent-detail-back")?.getAttribute("aria-current")).toBeNull();
    expect(q(node, "agent-detail-back")?.getAttribute("href")).toBe("/settings/agents");
    expect(group?.querySelector("header")?.textContent).toContain("OpenAI · SuDuo 自带");
    // 「接入」：块锚点 #codex-access 落在这一块上；默认用 Codex 自己的登录，下面是 ChatGPT 账号；没有 Key 的几行。
    const access = q(node, "codex-access");
    expect(document.getElementById(settingAnchorId("codex-access"))).toBe(access);
    expect(access?.querySelector("h3")?.textContent).toBe("接入");
    expect(q(access!, "access-mode")?.dataset["access"]).toBe("agent");
    expect(q(access!, "access-mode-agent")?.textContent).toContain("用 Codex 自己的登录或配置");
    expect(q(access!, "access-mode-suduo-key")?.textContent).toContain("使用 SuDuo 保管的 Key");
    expect(access?.querySelector('[data-setting-row="model-chatgpt"]')).not.toBeNull();
    expect(q(access!, "access-key-masked")).toBeNull();
    expect(access?.querySelector('[data-setting-row="model-test"]')).not.toBeNull();
    expect(q(access!, "access-source")?.dataset["source"]).toBe("subscription");
    expect(q(access!, "access-source")?.textContent).toBe("订阅登录");
    expect(q(access!, "access-notes")?.textContent).toContain("只在 SuDuo 启动的会话里使用，不改你终端里的配置。");
    expect(q(access!, "access-notes")?.textContent).toContain("用量与使用方式适用你与 OpenAI 之间的条款");
    expect(access?.textContent).not.toContain("中转站");
    // 随 SuDuo 捆绑：没有路径输入框，只显示用的是哪个文件。
    expect(q(node, "agent-path-input")).toBeNull();
    expect(node.querySelector('[data-setting-row="agent-path"]')?.textContent).toContain("/app/codex");
    // 其他 Agent 的「在终端中登录」不出现在 Codex 上。
    expect(q(node, "agent-login")).toBeNull();
    const table = q(node, "agent-permission-table");
    expect(table?.dataset["profile"]).toBe("codex");
    expect(table?.querySelector("table")?.getAttribute("aria-label")).toBe("四种方式在 Codex 上的实际效果");
    expect(table?.textContent).toContain("代码目录内可写");

    await click(q(node, "settings-open-config-file"));
    expect(apiMocks.openCodexConfigFile).toHaveBeenCalledTimes(1);
    expect(toasted(toastMocks.success)).toContain("已用系统编辑器打开：/Users/me/.codex/config.toml");

    // 诊断：Codex 命令行与 Codex 接入两项。
    const health = [...node.querySelectorAll<HTMLElement>('[data-testid="agent-health-item"]')].map((item) => item.dataset["key"]);
    expect(health).toEqual(["codex", "model"]);
  });

  it("Claude Code：状态与原因、登录与重新检测、Claude 的权限表、这家的诊断项", async () => {
    const { node } = await open("/settings/agents/claude-code");
    expect(q(node, "agent-detail-status")?.dataset["status"]).toBe("auth_required");
    expect(q(node, "agent-detail-status")?.textContent).toContain("还没登录");
    expect(q(node, "agent-version")?.textContent).toContain("2.1.284");
    expect(q(node, "agent-version")?.textContent).toContain("SuDuo 验证过这个版本");
    expect(q(node, "agent-login-command")?.textContent).toBe("claude auth login");
    expect(q(node, "codex-access")).toBeNull();
    expect(q(node, "settings-open-config-file")).toBeNull();

    await click(q(node, "agent-login"));
    expect(apiMocks.loginAgent).toHaveBeenCalledWith("claude-code");
    expect(toasted(toastMocks.success)).toContain("已打开终端，按提示登录完成后点「重新检测」。");
    await click(q(node, "agent-recheck"));
    expect(apiMocks.recheckAgent).toHaveBeenCalledWith("claude-code");

    const table = q(node, "agent-permission-table");
    expect(table?.dataset["profile"]).toBe("claude");
    const rows = [...(table?.querySelectorAll("tbody tr") ?? [])].map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent));
    expect(rows.map((row) => row[0])).toEqual(["只读", "每步确认", "越界时确认", "完全访问"]);
    expect(rows[2]).toEqual(["越界时确认", "项目目录内直接改，目录外问你", "在沙箱里运行不问你（只能写项目目录内），要出沙箱时问你", "沙箱内按地址问你"]);
    expect(rows[0]?.[2]).toBe("不运行");

    const health = [...node.querySelectorAll<HTMLElement>('[data-testid="agent-health-item"]')];
    expect(health.map((item) => item.dataset["key"])).toEqual(["agent:claude-code"]);
    expect(health[0]?.textContent).toContain("需要登录：2.1.284");
  });

  it("模型块（A4）：Claude 没报过时列兜底别名并标「兜底」，按设置里的默认显示；改默认模型经 PUT 的 defaults 保存，新模型不支持已设的推理强度时一起清掉", async () => {
    apiMocks.agentSettings.mockResolvedValue(agentSettings({}, {}, { "claude-code": { model: "opus", effort: "high" } }));
    apiMocks.updateAgentSettings.mockResolvedValue(agentSettings({}, {}, { "claude-code": { model: "sonnet", effort: "high" } }));
    const { node } = await open("/settings/agents/claude-code");
    await vi.waitFor(() => expect(q(node, "agent-default-model")).not.toBeNull());
    const block = q(node, "agent-model-block");
    expect(block?.dataset["source"]).toBe("fallback");
    expect(block?.querySelector("h3")?.parentElement?.textContent).toContain("兜底");
    expect(q(node, "agent-model-source")?.textContent).toContain("Claude Code 还没报告过可用模型");
    expect(q(node, "agent-default-model")?.textContent).toBe("Opus");
    expect(q(node, "agent-default-effort")?.textContent).toBe("深入");

    await chooseOption(q(node, "agent-default-model"), "Sonnet");
    expect(apiMocks.updateAgentSettings).toHaveBeenLastCalledWith({ agents: [{ id: "claude-code", defaults: { model: "sonnet" } }] });
    await chooseOption(q(node, "agent-default-model"), "Haiku");
    expect(apiMocks.updateAgentSettings).toHaveBeenLastCalledWith({ agents: [{ id: "claude-code", defaults: { model: "haiku", effort: null } }] });
    expect(toasted(toastMocks.success)).toContain("已保存，下次开工时预选。");
  });

  it("模型块：推理强度只列所选模型支持的档位；跟随默认时用 Agent 报的默认模型的档位；Haiku 这类没有档位的说明没有", async () => {
    apiMocks.agentModels.mockResolvedValue({
      models: ["opus", "haiku"],
      items: [modelOption("opus", "Opus", ["low", "high"], true), modelOption("haiku", "Haiku", [])],
      source: "cached",
      updatedAt: 5,
    } satisfies AgentModelsResponse);
    const { node } = await open("/settings/agents/claude-code");
    await vi.waitFor(() => expect(q(node, "agent-default-effort")).not.toBeNull());
    expect(q(node, "agent-model-source")?.textContent).toContain("上一次报告的");
    expect(q(node, "agent-default-model")?.textContent).toBe("跟随 Claude Code 默认");
    await openSelect(q(node, "agent-default-effort"));
    expect([...document.querySelectorAll('[role="option"]')].map((option) => option.textContent)).toEqual(["跟随模型", "快速", "深入"]);
    await closeSelect();

    apiMocks.agentSettings.mockResolvedValue(agentSettings({}, {}, { "claude-code": { model: "haiku", effort: null } }));
    await harness?.unmount();
    const again = await open("/settings/agents/claude-code");
    await vi.waitFor(() => expect(q(again.node, "agent-default-effort-none")).not.toBeNull());
  });

  it("模型块：ACP 还不知道时写「开工后可选」；报过「没有模型可选」时说明用它自己的设置；Codex 也有这一块（需求 4.3）", async () => {
    const later = await open("/settings/agents/gemini");
    await vi.waitFor(() => expect(q(later.node, "agent-model-empty")).not.toBeNull());
    expect(q(later.node, "agent-model-block")?.dataset["source"]).toBe("none");
    expect(q(later.node, "agent-model-empty")?.textContent).toContain("开工后可在会话的模型菜单里选");
    await harness?.unmount();

    apiMocks.agentModels.mockResolvedValue({ models: [], items: [], source: "cached", updatedAt: 1 });
    const empty = await open("/settings/agents/gemini");
    await vi.waitFor(() => expect(q(empty.node, "agent-model-empty")).not.toBeNull());
    expect(q(empty.node, "agent-model-empty")?.textContent).toBe("Gemini CLI 没有提供模型选择，用它自己的设置。");
    await harness?.unmount();

    apiMocks.agentModels.mockResolvedValue({ models: ["gpt-5"], items: [], source: "agent", updatedAt: null });
    const codex = await open("/settings/agents/codex");
    await vi.waitFor(() => expect(q(codex.node, "agent-model-block")).not.toBeNull());
  });

  it("可执行文件路径：填了走保存条保存到 binOverride，可恢复自动查找；填的路径找不到时说清楚", async () => {
    const { node } = await open("/settings/agents/claude-code");
    const input = node.querySelector<HTMLInputElement>('[data-testid="agent-path-input"]');
    expect(input?.placeholder).toBe("/Users/me/.local/bin/claude");
    expect(node.querySelector('[data-setting-row="agent-path"]')?.textContent).toContain("当前用的是 /Users/me/.local/bin/claude");
    // Windows「复制为路径」带的成对引号与首尾空白在保存前去掉。
    await act(async () => setInputValue(input, '  "/opt/claude/bin/claude" '));
    expect(document.querySelector('[data-testid="settings-dirty-bar"]')).not.toBeNull();

    apiMocks.updateAgentSettings.mockResolvedValueOnce(agentSettings({ "claude-code": "/opt/claude/bin/claude" }));
    apiMocks.listLocalAgents.mockResolvedValue(
      agentList([CODEX, { ...CLAUDE, status: "not_installed", reasonCode: "binary_not_found", executablePath: null }, OPENCODE, GEMINI]),
    );
    await click(document.querySelector('[data-testid="settings-save"]'));
    expect(apiMocks.updateAgentSettings).toHaveBeenCalledWith({ agents: [{ id: "claude-code", binOverride: "/opt/claude/bin/claude" }] });
    await settle();
    expect(document.querySelector('[data-testid="settings-dirty-bar"]')).toBeNull();
    expect(q(node, "agent-detail-status")?.textContent).toContain("按你填的路径没有找到可执行文件");

    apiMocks.updateAgentSettings.mockResolvedValueOnce(agentSettings());
    await click(q(node, "agent-path-reset"));
    expect(apiMocks.updateAgentSettings).toHaveBeenLastCalledWith({ agents: [{ id: "claude-code", binOverride: null }] });
  });

  it("启用开关在详情页同样可用；停用默认 Agent 时提示开工会换一家", async () => {
    apiMocks.listLocalAgents.mockResolvedValue(agentList([CODEX, CLAUDE, OPENCODE, GEMINI], "claude-code"));
    const { node } = await open("/settings/agents/claude-code");
    expect(node.querySelector('[data-setting-row="agent-enabled"]')?.textContent).not.toContain("停用后开工时会选第一家能用的");
    apiMocks.listLocalAgents.mockResolvedValue(agentList([CODEX, { ...CLAUDE, enabled: false }, OPENCODE, GEMINI], "claude-code"));
    await click(q(node, "agent-enabled"));
    expect(apiMocks.updateAgentSettings).toHaveBeenCalledWith({ agents: [{ id: "claude-code", enabled: false }] });
    expect(node.querySelector('[data-setting-row="agent-enabled"]')?.textContent).toContain("停用后开工时会选第一家能用的");
  });

  it("没装：给官方安装命令（复制），登录等装好再说；其他 ACP Agent 的权限写通用说明", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { node } = await open("/settings/agents/gemini");
    expect(q(node, "agent-install-command")?.textContent).toBe("npm install -g @google/gemini-cli");
    await click(buttonByText(node.querySelector('[data-setting-row="agent-install"]')!, "复制安装命令"));
    expect(writeText).toHaveBeenCalledWith("npm install -g @google/gemini-cli");
    expect(q(node, "agent-login")).toBeNull();
    expect(node.querySelector('[data-setting-row="agent-login"]')?.textContent).toContain("先按上面的安装命令装好，再登录。");
    const table = q(node, "agent-permission-table");
    expect(table?.dataset["profile"]).toBe("acp");
    expect(table?.textContent).toContain("它的不询问模式（如 yolo）");
    // 没装且不是默认：诊断里没有它。
    expect(q(node, "agent-health-none")).not.toBeNull();
  });

  it("OpenCode 与 Antigravity CLI 的权限按各自与 SuDuo 配合的规则写", async () => {
    const openView = await open("/settings/agents/opencode");
    const table = q(openView.node, "agent-permission-table");
    expect(table?.dataset["profile"]).toBe("opencode");
    const auto = [...(table?.querySelectorAll("tbody tr") ?? [])][2];
    expect([...(auto?.querySelectorAll("td") ?? [])].map((cell) => cell.textContent)).toEqual(["越界时确认", "直接改", "运行命令前问你", "允许"]);
    await openView.unmount();

    apiMocks.listLocalAgents.mockResolvedValue(
      agentList([CODEX, CLAUDE, OPENCODE, GEMINI, agent({ id: "agy", displayName: "Antigravity CLI", vendor: "Google", status: "ready", readOnlyCapable: true })]),
    );
    const agyView = await open("/settings/agents/agy");
    const agyTable = q(agyView.node, "agent-permission-table");
    expect(agyTable?.dataset["profile"]).toBe("agy");
    const agyRows = [...(agyTable?.querySelectorAll("tbody tr") ?? [])];
    expect([...(agyRows[0]?.querySelectorAll("td") ?? [])].map((cell) => cell.textContent)).toEqual(["只读", "只读", "不运行", "允许（搜索、读网页）"]);
    expect([...(agyRows[1]?.querySelectorAll("td") ?? [])].map((cell) => cell.textContent)).toEqual([
      "每步确认",
      "改文件前问你",
      "运行命令前问你（沙箱内只能写工作目录）",
      "沙箱内不可联网，越界前问你",
    ]);
    expect([...(agyRows[2]?.querySelectorAll("td") ?? [])].map((cell) => cell.textContent)).toEqual([
      "越界时确认",
      "工作目录内直接改，目录外问你",
      "在沙箱里运行不问你（只能写工作目录内），要出沙箱时问你",
      "沙箱内不可联网，要出沙箱时问你",
    ]);
    expect(agyView.node.textContent).toContain("SuDuo 带 --sandbox 启动 Antigravity CLI");
    expect(agyView.node.textContent).toContain("「完全访问」不挂沙箱且不再询问");
  });

  it("执行与安全：分列表的列头来自 known-agents；「只读」一行注明用在哪里；「越界时确认」的说明不偏向某一家", async () => {
    const { node } = await open("/settings/execution");
    const matrix = q(node, "execution-permission-matrix");
    expect([...(matrix?.querySelectorAll("thead th[data-profile]") ?? [])].map((cell) => cell.textContent)).toEqual(["Codex", "Claude Code", "Antigravity CLI", "OpenCode"]);
    const readonly = matrix?.querySelector("tbody tr");
    expect(readonly?.querySelector("td")?.textContent).toBe("只读用于讨论与房间任务（会话内也可单独选）；新会话默认不能选");
    expect(q(node, "permission-readonly-note")?.textContent).toBe("用于讨论与房间任务（会话内也可单独选）；新会话默认不能选");
    expect(q(node, "settings-approval-auto")?.textContent).toContain("按各家 Agent 的方式放行项目内的常规操作，越界才问你；具体见下表。");
  });

  it("不认识的 Agent 回到总览", async () => {
    const h = await open("/settings/agents/nope");
    await settle();
    expect(h.pathname()).toBe("/settings/agents");
  });

  it("英文界面：详情页各块的文字都走字典", async () => {
    applyLocalePreference("en");
    // 诊断项的说明由本机服务按请求语言生成。
    apiMocks.runDoctor.mockResolvedValue({
      status: "WARN",
      checks: [{ id: "suduo.agent", name: "Claude Code", status: "warn", message: "Sign-in needed: 2.1.284", agentId: "claude-code" }],
    });
    const { node } = await open("/settings/agents/claude-code");
    const detail = q(node, "settings-agent-detail");
    expect([...(detail?.querySelectorAll("h3") ?? [])].map((heading) => heading.textContent)).toEqual([
      "Status and installation",
      "Access",
      "Model",
      "Permissions",
      "Profile",
      "Diagnostics",
    ]);
    expect(detail?.textContent).not.toMatch(/[㐀-鿿]/);
  });
});

describe("诊断的修复入口", () => {
  it("Codex 没接入时「去配置」落到 Codex 详情页的接入块；各家 Agent 没通过时去它自己的详情页", async () => {
    apiMocks.agentSettings.mockResolvedValue(agentSettings());
    const h = await open("/settings/diagnostics");
    await vi.waitFor(() => expect(h.node.querySelector('[data-testid="health-item"][data-key="model"]')?.getAttribute("data-status")).toBe("warn"));
    // jsdom 没有 scrollIntoView：记下滚到了哪个元素、怎么滚的。
    const proto = Element.prototype as { scrollIntoView?: (options?: ScrollIntoViewOptions) => void };
    const scrolled: { element: Element; options: ScrollIntoViewOptions | undefined }[] = [];
    proto.scrollIntoView = function (this: Element, options?: ScrollIntoViewOptions) {
      scrolled.push({ element: this, options });
    };
    try {
      await click(buttonByText(h.node.querySelector('[data-testid="health-item"][data-key="model"]')!, "去配置"));
      expect(h.pathname()).toBe("/settings/agents/codex#codex-access");
      // 落到「接入」这一块，从块标题开始显示。
      await vi.waitFor(() => expect(scrolled.map((item) => item.element)).toContain(q(h.node, "codex-access")));
      expect(scrolled.find((item) => item.element === q(h.node, "codex-access"))?.options).toEqual({ block: "start" });
    } finally {
      delete proto.scrollIntoView;
    }

    await act(async () => void h.router.navigate({ to: "/settings/diagnostics" }));
    await settle();
    await click(buttonByText(h.node.querySelector('[data-testid="health-item"][data-key="agent:claude-code"]')!, "查看"));
    expect(h.pathname()).toBe("/settings/agents/claude-code");
  });
});

describe("设置搜索落到 Agent 详情页", () => {
  it("搜 Agent 名字进它的详情；搜原「模型服务」的行落到 Codex 详情页那一行", async () => {
    const h = await open("/settings/appearance");
    const search = h.node.querySelector<HTMLInputElement>('input[aria-label="搜索设置"]');
    await act(async () => setInputValue(search, "Qwen"));
    const nav = h.node.querySelector('nav[aria-label="设置分组"]');
    const result = [...(nav?.querySelectorAll<HTMLAnchorElement>("a[data-settings-nav]") ?? [])].find((link) => link.textContent === "Qwen CodeAI Agent");
    expect(result?.getAttribute("href")).toBe("/settings/agents/qwen-code#agent-status");

    // 原「模型服务地址」现在是「自定义 API 地址」（Codex 与 Claude Code 各一条）；Codex 在前。
    await act(async () => setInputValue(search, "模型服务地址"));
    const hits = [...(nav?.querySelectorAll<HTMLAnchorElement>("a[data-settings-nav]") ?? [])].map((link) => link.getAttribute("href"));
    expect(hits).toEqual(["/settings/agents/codex#model-url", "/settings/agents/claude-code#model-url"]);
    await act(async () => search?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await settle();
    expect(h.pathname()).toBe("/settings/agents/codex#model-url");
    // 用的是 Codex 自己的登录，这一行不显示：落到「接入方式」一行（它替没选到的那种方式下的行）。
    await vi.waitFor(() => expect(h.node.querySelector<HTMLElement>('[data-setting-row="access-mode"]')?.dataset["flash"]).toBe("true"));
    expect(h.node.querySelector('[data-setting-row="access-mode"]')?.getAttribute("data-setting-aliases")).toContain("model-url");
  });
});

/** 主理与执行（ADR-0029）：Agent 详情页的「画像」块。 */
describe("Agent 详情页 · 画像", () => {
  const record = (patch: Partial<DelegationRecordDto> = {}): DelegationRecordDto => ({
    id: "d1",
    agentId: "codex",
    agentName: "Codex",
    modelKey: "model-b",
    reasoningEffort: null,
    agentVersion: null,
    projectId: "p1",
    projectName: "订单中心",
    requirementLabel: "REQ-120 导出对账单",
    sessionTitle: "导出对账单",
    task: "实现导出接口",
    taskType: "implement",
    dirMode: "shared",
    verdict: "takeover",
    verdictBy: "agent",
    reworkRounds: 1,
    issues: [{ id: "i1", category: "over_defensive", file: null, line: null, problem: "多余的校验", suggestion: null, round: 0, by: "agent", phase: "verdict", addressed: true }],
    facts: { outOfScope: 1, dependencyChanged: false, commands: "passed", structuredSubmission: true, mismatch: false },
    durationMs: 1000,
    additions: 10,
    deletions: 2,
    excluded: false,
    redoOf: null,
    createdAt: 1,
    decidedAt: 2,
    ...patch,
  });

  it("没有记录时：各类任务都是常规，条目为空；改档位、写派工须知立即保存", async () => {
    apiMocks.setProfileTier.mockResolvedValue(agentProfile("codex"));
    apiMocks.createProfileEntry.mockResolvedValue({});
    const { node } = await open("/settings/agents/codex");
    const block = q(node, "agent-profile");
    expect(block?.textContent).toContain("画像");
    expect(q(node, "profile-stats")?.textContent).toBe("还没有委派记录。");
    expect(node.querySelectorAll('[data-testid="profile-tier"]')).toHaveLength(7);
    const ui = node.querySelector<HTMLElement>('[data-testid="profile-tier"][data-task-type="ui"]');
    await act(async () => [...(ui?.querySelectorAll("button") ?? [])].find((button) => button.textContent === "不派")?.click());
    expect(apiMocks.setProfileTier).toHaveBeenCalledWith("codex", { modelKey: "model-b", taskType: "ui", tier: "none" });
    const input = node.querySelector<HTMLInputElement>('[data-testid="profile-entry-input"][data-kind="notice"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "不加没要求的兜底。");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => node.querySelector<HTMLElement>('[data-testid="profile-entry-add"][data-kind="notice"]')?.click());
    expect(apiMocks.createProfileEntry).toHaveBeenCalledWith("codex", { modelKey: "model-b", kind: "notice", content: "不加没要求的兜底。" });
  });

  it("有记录时：数字、问题类别、委派记录；可以标「不计入画像」", async () => {
    apiMocks.agentProfile.mockResolvedValue(
      agentProfile("codex", {
        tiers: { implement: "normal", investigate: "normal", bulk: "free", review: "normal", ui: "none", docs: "none", other: "normal" },
        entries: [profileEntry()],
        stats: { total: 23, verdicts: { adopt: 18, rework: 0, discard: 2, takeover: 3 }, averageRework: 0.6, issues: { over_defensive: 6, brief_unclear: 2 }, byTaskType: { implement: { total: 15, adopted: 12 } }, lastAt: 2 },
      }),
    );
    apiMocks.listDelegationRecords.mockResolvedValue({ items: [record()] });
    apiMocks.updateDelegationRecord.mockResolvedValue(record({ excluded: true }));
    const { node } = await open("/settings/agents/codex");
    expect(q(node, "profile-stats")?.textContent).toBe("23 次委派 · 采用 18 · 接手 3 · 丢弃 2 · 平均返工 0.6 轮");
    expect(q(node, "profile-tiers")?.textContent).toContain("15 次，采用 12");
    expect(q(node, "profile-entry")?.textContent).toContain("只在系统边界校验输入。");
    expect(q(node, "profile-issues")?.textContent).toContain("过度防御 6");
    expect(q(node, "profile-issues")?.textContent).toContain("另有 2 条「派工单没写清」，算主理方的。");
    const row = q(node, "profile-record");
    expect(row?.textContent).toContain("实现导出接口");
    expect(row?.textContent).toContain("REQ-120 导出对账单 · 订单中心");
    expect(row?.textContent).toContain("已接手");
    expect(row?.textContent).toContain("超范围 1");
    await act(async () => q(node, "profile-record-exclude")?.click());
    expect(apiMocks.updateDelegationRecord).toHaveBeenCalledWith("d1", { excluded: true });
  });
});

/** 主理与执行第三步（技术设计 8b）：画像页上的状态标记、主理 Agent 的修改建议、历史与恢复、让它试一次。 */
describe("AI Agent 详情 · 画像自己跟上", () => {
  it("带过来的条目标「未验证」并说明从哪个模型来；可能已不成立的有标记；依据次数；主理 Agent 写的标来源", async () => {
    apiMocks.agentProfile.mockResolvedValue(
      agentProfile("codex", {
        inheritedFrom: "model-a",
        tiers: { implement: "normal", investigate: "normal", bulk: "normal", review: "normal", ui: "none", docs: "normal", other: "normal" },
        tierEntries: [profileEntry({ id: "t1", kind: "tier", taskType: "ui", tier: "none", content: "", source: "inherited", status: "unverified", owner: "lead", evidence: ["d1"] })],
        entries: [
          profileEntry({ id: "e1", source: "inherited", status: "unverified" }),
          profileEntry({ id: "e2", content: "不要过度设计", source: "lead", owner: "lead", status: "stale", evidence: ["d1", "d2"] }),
        ],
      }),
    );
    const { node } = await open("/settings/agents/codex");
    expect(q(node, "profile-inherited")?.textContent).toBe("这个模型下的条目是从 model-a 带过来的；标着「未验证」的还没在这个模型上验证过。");
    const tier = node.querySelector<HTMLElement>('[data-testid="profile-tier-row"][data-task-type="ui"]')!;
    expect(tier.textContent).toContain("带过来的");
    expect(tier.querySelector('[data-testid="profile-entry-status"]')?.textContent).toBe("未验证");
    expect(tier.textContent).toContain("依据 1 次委派");
    const rows = [...node.querySelectorAll<HTMLElement>('[data-testid="profile-entry"]')];
    expect(rows[0]?.textContent).toContain("从上一个模型带过来的");
    expect(rows[0]?.querySelector('[data-testid="profile-entry-status"]')?.getAttribute("data-status")).toBe("unverified");
    expect(rows[1]?.textContent).toContain("主理 Agent 总结的");
    expect(rows[1]?.querySelector('[data-testid="profile-entry-status"]')?.textContent).toBe("可能已不成立");
    expect(rows[1]?.textContent).toContain("依据 2 次委派");
    // 没设过档位的那几行没有这些标记。
    expect(node.querySelector('[data-testid="profile-tier-row"][data-task-type="docs"] [data-testid="profile-entry-status"]')).toBeNull();
  });

  it("主理 Agent 的修改建议显示在那一条下面：接受、忽略各调一次接口；没有建议的不显示", async () => {
    apiMocks.agentProfile.mockResolvedValue(
      agentProfile("codex", {
        tiers: { implement: "normal", investigate: "normal", bulk: "normal", review: "normal", ui: "strict", docs: "normal", other: "normal" },
        tierEntries: [
          profileEntry({ id: "t1", kind: "tier", taskType: "ui", tier: "strict", content: "", suggestions: [{ id: "s2", entryId: "t1", action: "update", content: null, tier: "free", reason: "连续 6 次干净", evidence: ["d1"], createdAt: 2 }] }),
        ],
        entries: [
          profileEntry({ suggestions: [{ id: "s1", entryId: "e1", action: "update", content: "只在入口处校验，内部不重复校验。", tier: null, reason: "原来的说法太宽", evidence: ["d1", "d2"], createdAt: 2 }] }),
          profileEntry({ id: "e2", content: "没有建议的" }),
        ],
      }),
    );
    apiMocks.decideProfileSuggestion.mockResolvedValue(profileEntry());
    const { node } = await open("/settings/agents/codex");
    const boxes = [...node.querySelectorAll<HTMLElement>('[data-testid="profile-suggestion"]')];
    expect(boxes).toHaveLength(2);
    expect(boxes[0]?.textContent).toContain("主理 Agent 建议改为「放手」");
    expect(boxes[0]?.textContent).toContain("理由：连续 6 次干净 · 依据 1 次委派");
    expect(boxes[1]?.textContent).toContain("主理 Agent 建议改成：只在入口处校验，内部不重复校验。");
    await act(async () => boxes[1]?.querySelector<HTMLElement>('[data-testid="profile-suggestion-accept"]')?.click());
    expect(apiMocks.decideProfileSuggestion).toHaveBeenCalledWith("s1", true);
    await act(async () => boxes[0]?.querySelector<HTMLElement>('[data-testid="profile-suggestion-ignore"]')?.click());
    expect(apiMocks.decideProfileSuggestion).toHaveBeenCalledWith("s2", false);
  });

  it("让它试一次：只在「不派」的档位、未验证的条目上出现；点了之后显示在等、可以取消", async () => {
    apiMocks.agentProfile.mockResolvedValue(
      agentProfile("codex", {
        tiers: { implement: "normal", investigate: "normal", bulk: "normal", review: "normal", ui: "none", docs: "strict", other: "normal" },
        tierEntries: [
          profileEntry({ id: "t1", kind: "tier", taskType: "ui", tier: "none", content: "" }),
          profileEntry({ id: "t2", kind: "tier", taskType: "docs", tier: "strict", content: "", trialAt: null }),
        ],
        entries: [profileEntry({ id: "e1" }), profileEntry({ id: "e2", content: "带过来的", source: "inherited", status: "unverified", trialAt: 5 })],
      }),
    );
    apiMocks.setProfileEntryTrial.mockResolvedValue(profileEntry());
    const { node } = await open("/settings/agents/codex");
    const ui = node.querySelector<HTMLElement>('[data-testid="profile-tier-row"][data-task-type="ui"]')!;
    const docs = node.querySelector<HTMLElement>('[data-testid="profile-tier-row"][data-task-type="docs"]')!;
    expect(docs.querySelector('[data-testid="profile-entry-trial"]')).toBeNull();
    await act(async () => ui.querySelector<HTMLElement>('[data-testid="profile-entry-trial"]')?.click());
    expect(apiMocks.setProfileEntryTrial).toHaveBeenCalledWith("t1", true);
    const rows = [...node.querySelectorAll<HTMLElement>('[data-testid="profile-entry"]')];
    expect(rows[0]?.querySelector('[data-testid="profile-entry-trial"]')).toBeNull();
    expect(rows[1]?.querySelector('[data-testid="profile-entry-trial-pending"]')?.textContent).toBe("等主理 Agent 试");
    await act(async () => rows[1]?.querySelector<HTMLElement>('[data-testid="profile-entry-trial-cancel"]')?.click());
    expect(apiMocks.setProfileEntryTrial).toHaveBeenCalledWith("e2", false);
  });

  it("历史：点开才读；列出谁在什么时候改成了什么；可以恢复到之前的一版", async () => {
    apiMocks.agentProfile.mockResolvedValue(agentProfile("codex", { entries: [profileEntry({ content: "第二版", source: "lead", owner: "lead" })] }));
    const version = (content: string) => ({ content, tier: null, status: "active", source: "lead", pinned: false, projectId: null, evidence: [] });
    apiMocks.profileEntryHistory.mockResolvedValue({
      items: [
        { id: "h2", action: "update", actor: "lead", before: version("第一版"), after: version("第二版"), note: "说得更具体", createdAt: 20 },
        { id: "h1", action: "create", actor: "lead", before: null, after: version("第一版"), note: null, createdAt: 10 },
      ],
    });
    apiMocks.restoreProfileEntry.mockResolvedValue(profileEntry());
    const { node } = await open("/settings/agents/codex");
    expect(apiMocks.profileEntryHistory).not.toHaveBeenCalled();
    await act(async () => q(node, "profile-entry")?.querySelector<HTMLElement>('[data-testid="profile-entry-history"]')?.click());
    await flush();
    expect(apiMocks.profileEntryHistory).toHaveBeenCalledWith("e1");
    const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="profile-entry-history-row"]')];
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("主理 Agent · 修改");
    expect(rows[0]?.textContent).toContain("第二版");
    expect(rows[0]?.textContent).toContain("说得更具体");
    expect(rows[0]?.querySelector('[data-testid="profile-entry-restore"]')).toBeNull();
    expect(rows[1]?.textContent).toContain("主理 Agent · 新增");
    await act(async () => rows[1]?.querySelector<HTMLElement>('[data-testid="profile-entry-restore"]')?.click());
    expect(apiMocks.restoreProfileEntry).toHaveBeenCalledWith("e1", "h1");
  });
});

/** 主理与执行第二步（ADR-0030）：AI Agent 总览里的「委派留下的分支」。 */
describe("AI Agent 总览 · 委派留下的分支", () => {
  const branch = (patch: Record<string, unknown> = {}) => ({
    id: "d1",
    projectId: "p1",
    projectName: "订单中心",
    branch: "suduo/REQ-120-codex",
    agentId: "codex",
    agentName: "Codex",
    task: "实现导出接口",
    merged: false,
    active: false,
    createdAt: 1,
    updatedAt: 2,
    ...patch,
  });

  it("一条都没有时不显示这一块", async () => {
    const { node } = await open("/settings/agents");
    expect(q(node, "delegation-branches")).toBeNull();
  });

  it("列出分支；还在用的不能选；删没合回的要确认并说明会丢", async () => {
    apiMocks.listDelegationBranches.mockResolvedValue({
      items: [branch(), branch({ id: "d2", branch: "suduo/REQ-121-codex", merged: true }), branch({ id: "d3", branch: "suduo/REQ-122-codex", active: true })],
    });
    apiMocks.deleteDelegationBranches.mockResolvedValue({ items: [branch({ id: "d3", branch: "suduo/REQ-122-codex", active: true })] });
    const { node } = await open("/settings/agents");
    const rows = [...node.querySelectorAll<HTMLElement>('[data-testid="delegation-branch"]')];
    expect(rows.map((row) => row.getAttribute("data-branch"))).toEqual(["suduo/REQ-120-codex", "suduo/REQ-121-codex", "suduo/REQ-122-codex"]);
    expect(rows[0]!.textContent).toContain("没合回");
    expect(rows[1]!.textContent).toContain("已合回");
    expect(rows[2]!.textContent).toContain("还在用");
    expect(rows[2]!.querySelector("button")?.hasAttribute("disabled")).toBe(true);
    expect(q(node, "delegation-branches-delete")?.hasAttribute("disabled")).toBe(true);
    await act(async () => rows[0]!.querySelector<HTMLElement>("button")?.click());
    await act(async () => rows[1]!.querySelector<HTMLElement>("button")?.click());
    await act(async () => q(node, "delegation-branches-delete")?.click());
    expect(document.body.textContent).toContain("删除 2 个分支？");
    expect(document.body.textContent).toContain("其中 1 个的改动没有合回，删除后找不回来。");
    const confirm = [...document.querySelectorAll<HTMLElement>('[role="alertdialog"] button, [role="dialog"] button')].find((button) => button.textContent === "删除");
    await act(async () => confirm?.click());
    expect(apiMocks.deleteDelegationBranches).toHaveBeenCalledWith(["d1", "d2"]);
  });
});

describe("远程访问：隐藏本机打开配置文件入口", () => {
  it("远程域名下 Codex 详情页不显示「打开配置文件」；本机正常显示", async () => {
    const local = await open("/settings/agents/codex");
    expect(q(local.node, "settings-open-config-file")).not.toBeNull();
    await local.unmount();

    const originalLocation = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        ...originalLocation,
        hostname: "su.suduo.dev",
        href: "https://su.suduo.dev/settings/agents/codex",
        origin: "https://su.suduo.dev",
      },
    });
    try {
      const remote = await open("/settings/agents/codex");
      expect(q(remote.node, "settings-open-config-file")).toBeNull();
      await remote.unmount();
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
    }
  });
});

describe("Agent 版本检查与升级（ADR-0035）", () => {
  function update(overrides: Partial<AgentUpdateDto> & Pick<AgentUpdateDto, "agentId">): AgentUpdateDto {
    return {
      currentVersion: "2.1.284",
      latestVersion: "2.1.337",
      latestCheckedAt: 1,
      updateAvailable: true,
      latestKnownSource: true,
      command: "claude update",
      autoUpgrade: false,
      job: null,
      lastUpgradedAt: null,
      ...overrides,
    };
  }
  function job(overrides: Partial<AgentUpgradeJobDto>): AgentUpgradeJobDto {
    return {
      id: "job-1",
      origin: "user",
      state: "running",
      startedAt: 1,
      finishedAt: null,
      fromVersion: "2.1.284",
      toVersion: null,
      output: "$ claude update\n",
      reasonCode: null,
      staleProcesses: 0,
      manualCommand: null,
      ...overrides,
    };
  }

  it("总览标「有新版本」；打开时让本机服务重查最新版本", async () => {
    apiMocks.agentUpdates.mockResolvedValue({ agents: [update({ agentId: "claude-code" })] });
    const { node } = await open("/settings/agents");
    await settle(3);
    expect(apiMocks.agentUpdates).toHaveBeenCalledWith(true);
    const row = node.querySelector<HTMLElement>('[data-testid="agent-overview-row"][data-agent-id="claude-code"]');
    expect(q(row!, "agent-update-badge")?.textContent).toBe("有新版本 2.1.337");
    expect(node.querySelector('[data-testid="agent-overview-row"][data-agent-id="opencode"] [data-testid="agent-update-badge"]')).toBeNull();
  });

  it("详情页点「升级」：显示输出，结束后显示结果、还在用旧版本的会话数，并重取 Agent 列表与模型列表", async () => {
    apiMocks.agentUpdates.mockResolvedValue({ agents: [update({ agentId: "claude-code" })] });
    const { node } = await open("/settings/agents/claude-code");
    await settle(3);
    expect(q(node, "agent-upgrade-latest")?.textContent).toBe("最新版本 2.1.337");
    const running = update({ agentId: "claude-code", job: job({ output: "$ claude update\nChecking for updates\n" }) });
    apiMocks.upgradeAgent.mockResolvedValue(running);
    apiMocks.agentUpdates.mockResolvedValue({ agents: [running] });
    await click(q(node, "agent-upgrade-button"));
    await settle(3);
    expect(apiMocks.upgradeAgent).toHaveBeenCalledWith("claude-code");
    expect(q(node, "agent-upgrade-output")?.textContent).toContain("Checking for updates");
    expect(q(node, "agent-upgrade-button")?.hasAttribute("disabled")).toBe(true);

    const listCalls = apiMocks.listLocalAgents.mock.calls.length;
    const modelCalls = apiMocks.agentModels.mock.calls.length;
    apiMocks.agentUpdates.mockResolvedValue({
      agents: [
        update({
          agentId: "claude-code",
          currentVersion: "2.1.337",
          updateAvailable: false,
          lastUpgradedAt: 5,
          job: job({ state: "succeeded", finishedAt: 5, toVersion: "2.1.337", staleProcesses: 2, output: "$ claude update\nSuccessfully updated\n" }),
        }),
      ],
    });
    await act(async () => {
      await harness!.queryClient.invalidateQueries({ queryKey: ["agent-updates"] });
    });
    await settle(4);
    const result = q(node, "agent-upgrade-result");
    expect(result?.dataset["state"]).toBe("succeeded");
    expect(result?.textContent).toContain("已升级到 2.1.337");
    expect(result?.textContent).toContain("还有 2 个会话在用旧版本的进程");
    expect(q(node, "agent-upgrade-button")).toBeNull();
    expect(apiMocks.listLocalAgents.mock.calls.length).toBeGreaterThan(listCalls);
    expect(apiMocks.agentModels.mock.calls.length).toBeGreaterThan(modelCalls);
    expect(toasted(toastMocks.success)).toContain("Claude Code 已升级到 2.1.337");
  });

  it("要提权时：说明原因、给可复制的命令；查不到最新版本的只给「检查并升级」、没有自动升级开关", async () => {
    apiMocks.agentUpdates.mockResolvedValue({
      agents: [
        update({
          agentId: "claude-code",
          job: job({ state: "failed", finishedAt: 5, reasonCode: "needs_elevation", output: "", manualCommand: "npm install -g @anthropic-ai/claude-code@latest" }),
        }),
        update({ agentId: "opencode", latestKnownSource: false, latestVersion: null, latestCheckedAt: null, updateAvailable: null, command: "opencode upgrade" }),
      ],
    });
    const claude = await open("/settings/agents/claude-code");
    await settle(3);
    expect(q(claude.node, "agent-upgrade-result")?.textContent).toContain("升级要管理员权限，SuDuo 不替你提权");
    expect(q(claude.node, "agent-upgrade-manual-command")?.textContent).toBe("npm install -g @anthropic-ai/claude-code@latest");
    expect(q(claude.node, "agent-auto-upgrade-toggle")).not.toBeNull();
    await harness?.unmount();

    const opencode = await open("/settings/agents/opencode");
    await settle(3);
    expect(q(opencode.node, "agent-upgrade-button")?.textContent).toBe("检查并升级");
    expect(q(opencode.node, "agent-update-badge")).toBeNull();
    expect(q(opencode.node, "agent-auto-upgrade-toggle")).toBeNull();
  });

  it("自动升级开关：存进设置", async () => {
    apiMocks.agentUpdates.mockResolvedValue({ agents: [update({ agentId: "claude-code" })] });
    const { node } = await open("/settings/agents/claude-code");
    await settle(3);
    await click(q(node, "agent-auto-upgrade-toggle"));
    await settle(2);
    expect(apiMocks.updateAgentSettings).toHaveBeenCalledWith({ agents: [{ id: "claude-code", autoUpgrade: true }] });
  });
});
