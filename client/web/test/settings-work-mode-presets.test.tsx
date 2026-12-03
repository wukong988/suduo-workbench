// @vitest-environment jsdom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDto, AgentListDto, AgentSettingsDto, WorkModePresetDto, WorkModePresetsDto } from "@suduo/client-contracts";

const apiMocks = vi.hoisted(() => ({
  agentSettings: vi.fn(),
  codexAccount: vi.fn(),
  codexModels: vi.fn(),
  codexStatusUrl: vi.fn(),
  createWorkModePreset: vi.fn(),
  deleteWorkModePreset: vi.fn(),
  getSettings: vi.fn(),
  listDelegationBranches: vi.fn(),
  listLocalAgents: vi.fn(),
  listMcpServers: vi.fn(),
  listRequirementsMappingsVerified: vi.fn(),
  modelProvider: vi.fn(),
  recheckAgent: vi.fn(),
  requirementsSettings: vi.fn(),
  runDoctor: vi.fn(),
  setDefaultWorkMode: vi.fn(),
  testProxySettings: vi.fn(),
  updateAgentSettings: vi.fn(),
  updateWorkModePreset: vi.fn(),
  workModePresets: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({ toast: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() }));

vi.mock("../src/api/client.js", () => ({ api: apiMocks }));
vi.mock("sonner", () => ({
  toast: Object.assign(toastMocks.toast, { success: toastMocks.success, error: toastMocks.error, warning: toastMocks.warning }),
  Toaster: () => null,
}));

import { applyLocalePreference } from "../src/i18n/locale.js";
import {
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

function agent(overrides: Partial<AgentDto> & Pick<AgentDto, "id" | "displayName">): AgentDto {
  return {
    vendor: "Vendor",
    channel: "acp",
    bundled: false,
    runtimeAvailable: true,
    enabled: true,
    status: "ready",
    reasonCode: null,
    reasonDetail: null,
    version: "1.0.0",
    minVersion: null,
    verifiedVersions: [],
    versionVerified: null,
    executablePath: `/usr/local/bin/${overrides.id}`,
    actions: [{ kind: "recheck" }],
    capabilities: [],
    readOnlyCapable: false,
    homepageUrl: "https://example.com",
    termsUrl: null,
    checkedAt: 1,
    effectiveSource: "unknown",
    ...overrides,
  };
}

const CODEX = agent({ id: "codex", displayName: "Codex", vendor: "OpenAI", channel: "codex-app-server", bundled: true, status: "ready" });
const CLAUDE = agent({ id: "claude-code", displayName: "Claude Code", vendor: "Anthropic", channel: "claude-sdk", status: "ready" });
const AGY = agent({ id: "agy", displayName: "Antigravity CLI", vendor: "Google", status: "version_unsupported", minVersion: "2.0.0" });
const OPENCODE = agent({ id: "opencode", displayName: "OpenCode", vendor: "SST", enabled: false });
const GEMINI = agent({ id: "gemini", displayName: "Gemini CLI", vendor: "Google", status: "not_installed" });

function agentList(agents: AgentDto[] = [CLAUDE, CODEX, AGY, OPENCODE, GEMINI], defaultAgentId = "claude-code"): AgentListDto {
  return { defaultAgentId, agents };
}

function agentSettings(): AgentSettingsDto {
  return {
    defaultAgentId: "claude-code",
    agents: [CLAUDE, CODEX, AGY, OPENCODE, GEMINI].map((item) => ({
      id: item.id,
      enabled: item.enabled,
      binOverride: null,
      access: "agent" as const,
      baseUrl: null,
      keyMasked: null,
      model: null,
      contextWindow: null,
      defaults: { model: null, effort: null },
    })),
  };
}

const PRESET_NAMED: WorkModePresetDto = {
  id: "p-main",
  name: "主力组合",
  leadAgentId: "claude-code",
  workerAgentIds: ["agy", "codex"],
};

const PRESET_AUTO: WorkModePresetDto = {
  id: "p-auto",
  name: "",
  leadAgentId: "codex",
  workerAgentIds: ["claude-code"],
};

const PRESET_BROKEN: WorkModePresetDto = {
  id: "p-broken",
  name: "有问题的组合",
  leadAgentId: "opencode",
  workerAgentIds: ["gemini", "codex"],
};

let harness: SettingsHarness | null = null;

async function open(): Promise<SettingsHarness> {
  harness = await renderSettings("/settings/agents");
  return harness;
}

const q = (node: ParentNode, testId: string) => node.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

async function openSelect(trigger: HTMLElement | null): Promise<void> {
  if (trigger === null) throw new Error("select trigger not found");
  Element.prototype.scrollIntoView ??= () => undefined;
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await settle(2);
}

async function chooseOption(trigger: HTMLElement | null, label: string): Promise<void> {
  await openSelect(trigger);
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) => entry.textContent === label);
  if (option === undefined) throw new Error(`option not found: ${label}`);
  await click(option);
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  apiMocks.agentSettings.mockResolvedValue(agentSettings());
  apiMocks.codexAccount.mockResolvedValue({ mode: "chatgpt", email: "me@example.com", plan: "plus", requiresOpenaiAuth: true });
  apiMocks.codexModels.mockResolvedValue({ models: ["gpt-5"], items: [] });
  apiMocks.codexStatusUrl.mockReturnValue("/api/v1/codex/status");
  apiMocks.getSettings.mockResolvedValue(localSettings());
  apiMocks.listDelegationBranches.mockResolvedValue({ items: [] });
  apiMocks.listLocalAgents.mockResolvedValue(agentList());
  apiMocks.listMcpServers.mockResolvedValue({ items: [], statusAvailable: true });
  apiMocks.listRequirementsMappingsVerified.mockResolvedValue({ items: [] });
  apiMocks.modelProvider.mockResolvedValue(modelProviderSettings());
  apiMocks.recheckAgent.mockImplementation(async (id: string) => agentList().agents.find((item) => item.id === id));
  apiMocks.requirementsSettings.mockResolvedValue(requirementsSettings());
  apiMocks.runDoctor.mockResolvedValue({ status: "PASS", checks: [] });
  apiMocks.testProxySettings.mockResolvedValue({ reachable: true, targetOrigin: "https://llm.example.com", usingProxy: false, message: "ok" });
  apiMocks.updateAgentSettings.mockResolvedValue(agentSettings());
  apiMocks.workModePresets.mockResolvedValue({ presets: [], defaultPresetId: null } satisfies WorkModePresetsDto);
  apiMocks.createWorkModePreset.mockResolvedValue({ presets: [], defaultPresetId: null } satisfies WorkModePresetsDto);
  apiMocks.updateWorkModePreset.mockResolvedValue({ presets: [], defaultPresetId: null } satisfies WorkModePresetsDto);
  apiMocks.deleteWorkModePreset.mockResolvedValue({ presets: [], defaultPresetId: null } satisfies WorkModePresetsDto);
  apiMocks.setDefaultWorkMode.mockResolvedValue({ presets: [], defaultPresetId: null } satisfies WorkModePresetsDto);
  MockEventSource.instances = [];
  vi.stubGlobal("EventSource", MockEventSource);
});

afterEach(async () => {
  await harness?.unmount();
  harness = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  document.body.innerHTML = "";
  applyLocalePreference("system");
});

describe("设置 › AI Agent · 分工组合", () => {
  it("空状态显示引导文案，默认分工在「默认 Agent」后面、「本机的 Agent」前面", async () => {
    const { node } = await open();
    const rowAnchors = [...node.querySelectorAll<HTMLElement>("[data-setting-row]")].map((row) => row.dataset["settingRow"]);
    expect(rowAnchors).toEqual(["agents-default", "work-mode-default", "work-mode-presets", "agents-list"]);
    expect(q(node, "work-mode-default-select")?.textContent).toBe("单独做");
    expect(q(node, "work-mode-preset-empty")?.textContent).toContain("还没有组合");
    expect(q(node, "work-mode-preset-new")).not.toBeNull();
  });

  it("列表显示名字/自动名、主理 → 执行、默认胶囊与不可用警示胶囊；切默认调用 setDefaultWorkMode", async () => {
    const initial: WorkModePresetsDto = {
      presets: [PRESET_NAMED, PRESET_AUTO, PRESET_BROKEN],
      defaultPresetId: PRESET_NAMED.id,
    };
    apiMocks.workModePresets.mockResolvedValue(initial);
    apiMocks.setDefaultWorkMode.mockImplementation(async ({ presetId }: { presetId: string | null }) => ({
      ...initial,
      defaultPresetId: presetId,
    }));

    const { node } = await open();
    const rows = [...node.querySelectorAll<HTMLElement>('[data-testid="work-mode-preset-row"]')];
    expect(rows.map((row) => row.dataset["presetId"])).toEqual(["p-main", "p-auto", "p-broken"]);

    // 命名组合 + 默认标记 + 主理 → 执行
    expect(rows[0]?.textContent).toContain("主力组合");
    expect(rows[0]?.textContent).toContain("默认");
    expect(rows[0]?.textContent).toContain("Claude Code → Antigravity CLI、Codex");
    expect(rows[0]?.querySelector('[data-tone="warning"]')).toBeNull();

    // 未命名组合显示自动名
    expect(rows[1]?.textContent).toContain("Codex + Claude Code");
    expect(rows[1]?.textContent).toContain("Codex → Claude Code");

    // 不可用组合显示 warning 胶囊（主理停用 + 执行没装）
    const warning = rows[2]?.querySelector<HTMLElement>('[data-tone="warning"]');
    expect(warning?.textContent).toContain("OpenCode 已停用");
    expect(warning?.textContent).toContain("Gemini CLI 没装");

    // 切换默认分工到自动名组合，再切回单独做
    expect(q(node, "work-mode-default-select")?.textContent).toBe("主力组合");
    await chooseOption(q(node, "work-mode-default-select"), "Codex + Claude Code");
    expect(apiMocks.setDefaultWorkMode).toHaveBeenLastCalledWith({ presetId: "p-auto" });
    expect(q(node, "work-mode-default-select")?.textContent).toBe("Codex + Claude Code");

    await chooseOption(q(node, "work-mode-default-select"), "单独做");
    expect(apiMocks.setDefaultWorkMode).toHaveBeenLastCalledWith({ presetId: null });
    expect(q(node, "work-mode-default-select")?.textContent).toBe("单独做");
  });

  it("新建对话框：没勾执行不能保存、装了没就绪标出、换主理勾掉同名执行、名字可空且占位显示自动名", async () => {
    apiMocks.createWorkModePreset.mockImplementation(async (body: { name?: string; leadAgentId: string; workerAgentIds: string[] }) => ({
      presets: [{ id: "p-new", name: body.name ?? "", leadAgentId: body.leadAgentId, workerAgentIds: body.workerAgentIds }],
      defaultPresetId: null,
    }));

    const { node } = await open();
    await click(q(node, "work-mode-preset-new"));

    const dialog = document.querySelector<HTMLElement>('[data-testid="form-dialog"]')!;
    expect(dialog).not.toBeNull();
    // 没勾执行时保存按钮不可点，且有提示
    const save = q(dialog, "work-mode-preset-save") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(dialog.textContent).toContain("至少选一个执行 Agent");

    // 默认主理是 Claude Code，候选执行有 Codex 与 Antigravity CLI（装了没就绪标「没就绪」）
    const workers = [...dialog.querySelectorAll<HTMLElement>('[data-testid="work-mode-preset-worker"]')];
    expect(workers.map((item) => item.dataset["agentId"])).toEqual(["codex", "agy"]);
    expect(dialog.textContent).toContain("没就绪");

    // 勾上 Codex 和 Antigravity CLI：占位显示自动名，保存按钮变为可点
    await click(dialog.querySelector('[data-testid="work-mode-preset-worker"][data-agent-id="codex"]'));
    await click(dialog.querySelector('[data-testid="work-mode-preset-worker"][data-agent-id="agy"]'));
    const nameInput = dialog.querySelector<HTMLInputElement>('[data-testid="work-mode-preset-name"]')!;
    expect(nameInput.placeholder).toBe("Claude Code + Codex + Antigravity CLI");
    expect(save.disabled).toBe(false);

    // 换主理为 Codex：原先勾上的 Codex 自动勾掉，只剩 Antigravity CLI，占位同步更新
    await chooseOption(q(dialog, "work-mode-preset-lead"), "Codex");
    const afterSwitch = [...dialog.querySelectorAll<HTMLElement>('[data-testid="work-mode-preset-worker"]')];
    expect(afterSwitch.map((item) => item.dataset["agentId"])).toEqual(["claude-code", "agy"]);
    expect(dialog.querySelector('[data-testid="work-mode-preset-worker"][data-agent-id="agy"]')?.getAttribute("aria-checked")).toBe("true");
    expect(dialog.querySelector('[data-testid="work-mode-preset-worker"][data-agent-id="claude-code"]')?.getAttribute("aria-checked")).toBe("false");
    expect(nameInput.placeholder).toBe("Codex + Antigravity CLI");

    // 留空名字直接保存
    await click(save);
    expect(apiMocks.createWorkModePreset).toHaveBeenCalledWith({
      name: "",
      leadAgentId: "codex",
      workerAgentIds: ["agy"],
    });
    expect(document.querySelector('[data-testid="form-dialog"]')).toBeNull();
    expect(node.querySelectorAll('[data-testid="work-mode-preset-row"]')).toHaveLength(1);
    expect(q(node, "work-mode-preset-row")?.textContent).toContain("Codex + Antigravity CLI");
  });

  it("编辑对话框：原主理停用时仍能显示；没装的执行 Agent 留在勾选里写明原因，改名保存不丢它", async () => {
    apiMocks.workModePresets.mockResolvedValue({ presets: [PRESET_BROKEN], defaultPresetId: null });
    apiMocks.updateWorkModePreset.mockImplementation(async (presetId: string, body: { name?: string; leadAgentId: string; workerAgentIds: string[] }) => ({
      presets: [{ id: presetId, name: body.name ?? "", leadAgentId: body.leadAgentId, workerAgentIds: body.workerAgentIds }],
      defaultPresetId: null,
    }));

    const { node } = await open();
    await click(node.querySelector('[data-testid="work-mode-preset-edit"][data-preset-id="p-broken"]'));
    const dialog = document.querySelector<HTMLElement>('[data-testid="form-dialog"]')!;
    expect(q(dialog, "work-mode-preset-lead")?.textContent).toBe("OpenCode");
    const gemini = dialog.querySelector<HTMLElement>('[data-testid="work-mode-preset-worker"][data-agent-id="gemini"]');
    expect(gemini?.getAttribute("data-state")).toBe("checked");
    expect(gemini?.parentElement?.textContent).toContain("Gemini CLI 没装");
    const nameInput = dialog.querySelector<HTMLInputElement>('[data-testid="work-mode-preset-name"]')!;
    await act(async () => setInputValue(nameInput, "改过的名字"));
    await click(q(dialog, "work-mode-preset-save"));
    expect(apiMocks.updateWorkModePreset).toHaveBeenCalledWith("p-broken", {
      name: "改过的名字",
      leadAgentId: "opencode",
      workerAgentIds: ["gemini", "codex"],
    });
    expect(q(node, "work-mode-preset-row")?.textContent).toContain("改过的名字");
  });

  it("删除走确认对话框，确认后调用 deleteWorkModePreset 且默认回到单独做", async () => {
    apiMocks.workModePresets.mockResolvedValue({ presets: [PRESET_NAMED], defaultPresetId: PRESET_NAMED.id });
    apiMocks.deleteWorkModePreset.mockResolvedValue({ presets: [], defaultPresetId: null });

    const { node } = await open();
    await click(node.querySelector('[data-testid="work-mode-preset-delete"][data-preset-id="p-main"]'));

    const confirm = document.querySelector<HTMLElement>('[data-testid="confirm-dialog"]')!;
    expect(confirm).not.toBeNull();
    expect(confirm.textContent).toContain("主力组合");
    expect(confirm.textContent).toContain("删掉后开工时不再列出；是默认组合的话默认回到单独做。");

    // 点取消不删除
    const buttons = [...confirm.querySelectorAll<HTMLButtonElement>("button")];
    await click(buttons.find((button) => button.textContent === "取消"));
    expect(apiMocks.deleteWorkModePreset).not.toHaveBeenCalled();

    // 再点删除并确认
    await click(node.querySelector('[data-testid="work-mode-preset-delete"][data-preset-id="p-main"]'));
    const confirmAgain = document.querySelector<HTMLElement>('[data-testid="confirm-dialog"]')!;
    const confirmBtn = [...confirmAgain.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "删除");
    await click(confirmBtn);
    expect(apiMocks.deleteWorkModePreset).toHaveBeenCalledWith("p-main");
    expect(q(node, "work-mode-preset-empty")).not.toBeNull();
    expect(q(node, "work-mode-default-select")?.textContent).toBe("单独做");
  });

  it("英文界面：默认分工与分工组合全部走字典，不含中文", async () => {
    applyLocalePreference("en");
    const brokenEn: WorkModePresetDto = { ...PRESET_BROKEN, name: "Broken preset" };
    apiMocks.workModePresets.mockResolvedValue({ presets: [brokenEn], defaultPresetId: brokenEn.id });
    const { node } = await open();
    const defaultRow = node.querySelector('[data-setting-row="work-mode-default"]')!;
    const presetsRow = node.querySelector('[data-setting-row="work-mode-presets"]')!;
    expect(defaultRow.textContent).toContain("Default roles");
    expect(presetsRow.textContent).toContain("Role presets");
    expect(presetsRow.textContent).toContain("OpenCode disabled");
    expect(presetsRow.textContent).toContain("Gemini CLI not installed");
    expect(defaultRow.textContent).not.toMatch(/[㐀-鿿]/);
    expect(presetsRow.textContent).not.toMatch(/[㐀-鿿]/);
  });
});
