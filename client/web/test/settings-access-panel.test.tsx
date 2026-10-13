// @vitest-environment jsdom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDto, AgentListDto, AgentSettingDto, AgentSettingsDto } from "@suduo/client-contracts";

const apiMocks = vi.hoisted(() => ({
  agentSettings: vi.fn(),
  checkAgentAccess: vi.fn(),
  codexAccount: vi.fn(),
  codexModels: vi.fn(),
  codexStatusUrl: vi.fn(),
  deleteAgentKey: vi.fn(),
  getSettings: vi.fn(),
  listLocalAgents: vi.fn(),
  listMcpServers: vi.fn(),
  listRequirementsMappingsVerified: vi.fn(),
  loginAgent: vi.fn(),
  modelProvider: vi.fn(),
  recheckAgent: vi.fn(),
  requirementsSettings: vi.fn(),
  restoreCodexLegacyProvider: vi.fn(),
  runDoctor: vi.fn(),
  setAgentKey: vi.fn(),
  testProxySettings: vi.fn(),
  updateAgentSettings: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({ toast: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() }));

vi.mock("../src/api/client.js", () => ({ api: apiMocks }));
vi.mock("sonner", () => ({
  toast: Object.assign(toastMocks.toast, { success: toastMocks.success, error: toastMocks.error, warning: toastMocks.warning }),
  Toaster: () => null,
}));

import { checkOutcome, legacyModelKeys, legacyProviderLines, normalizeKey, parseBaseUrl } from "../src/features/settings/sections/agents/AccessPanel.js";
import { messagesFor } from "../src/i18n/messages/index.js";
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

/** 设置 › AI Agent › Codex / Claude Code 的「接入」（Agent 接入整合 A2，需求 4.4 / 4.11）。 */

const KEY = "sk-test-SECRET-0123456789abcd";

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
    readOnlyCapable: true,
    homepageUrl: "https://example.com",
    termsUrl: null,
    checkedAt: 1,
    effectiveSource: "unknown",
    ...overrides,
  };
}

const CODEX = agent({ id: "codex", displayName: "Codex", vendor: "OpenAI", channel: "codex-app-server", bundled: true, effectiveSource: "subscription" });
const CLAUDE = agent({
  id: "claude-code",
  displayName: "Claude Code",
  vendor: "Anthropic",
  channel: "claude-sdk",
  status: "auth_required",
  reasonCode: "not_logged_in",
  actions: [{ kind: "open_terminal_login", command: "claude auth login" }, { kind: "recheck" }],
});

function settingsWith(patch: Record<string, Partial<AgentSettingDto>> = {}): AgentSettingsDto {
  return {
    defaultAgentId: "codex",
    globalConcurrency: 4,
    agents: ["codex", "claude-code"].map((id) => ({
      id,
      enabled: true,
      binOverride: null,
      concurrency: 2,
      access: "agent" as const,
      baseUrl: null,
      keyMasked: null,
      model: null,
      contextWindow: null,
      ...patch[id],
    })),
  };
}

let current: AgentSettingsDto = settingsWith();
let harness: SettingsHarness | null = null;

async function open(path: string): Promise<SettingsHarness> {
  harness = await renderSettings(path);
  return harness;
}

const q = (node: ParentNode, testId: string) => node.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const row = (node: ParentNode, anchor: string) => node.querySelector<HTMLElement>(`[data-setting-row="${anchor}"]`);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  current = settingsWith();
  apiMocks.agentSettings.mockImplementation(async () => current);
  // 服务端按请求改设置并回整张表；这里照着改 current。
  apiMocks.updateAgentSettings.mockImplementation(async (body: { agents?: Array<Partial<AgentSettingDto> & { id: string }> }) => {
    current = {
      ...current,
      agents: current.agents.map((item) => {
        const change = body.agents?.find((entry) => entry.id === item.id);
        return change === undefined ? item : { ...item, ...change };
      }),
    };
    return current;
  });
  apiMocks.setAgentKey.mockImplementation(async (id: string, key: string) => {
    current = { ...current, agents: current.agents.map((item) => (item.id === id ? { ...item, keyMasked: `••••${key.slice(-4)}` } : item)) };
    return current;
  });
  apiMocks.deleteAgentKey.mockImplementation(async (id: string) => {
    current = { ...current, agents: current.agents.map((item) => (item.id === id ? { ...item, keyMasked: null } : item)) };
    return current;
  });
  apiMocks.codexAccount.mockResolvedValue({ mode: "chatgpt", email: "me@example.com", plan: "plus", requiresOpenaiAuth: true });
  apiMocks.checkAgentAccess.mockResolvedValue({ access: "suduo_key", result: "ok", statusCode: 200, targetOrigin: "https://llm.example.com", usingProxy: false, networkCode: null, agent: CODEX });
  apiMocks.codexModels.mockResolvedValue({ models: ["gpt-5"], items: [] });
  apiMocks.codexStatusUrl.mockReturnValue("/api/v1/codex/status");
  apiMocks.getSettings.mockResolvedValue(localSettings());
  apiMocks.listLocalAgents.mockResolvedValue({ defaultAgentId: "codex", agents: [CODEX, CLAUDE] } satisfies AgentListDto);
  apiMocks.listMcpServers.mockResolvedValue({ items: [], statusAvailable: true });
  apiMocks.listRequirementsMappingsVerified.mockResolvedValue({ items: [] });
  apiMocks.loginAgent.mockResolvedValue({ opened: true, command: "claude auth login" });
  apiMocks.modelProvider.mockResolvedValue(modelProviderSettings());
  apiMocks.recheckAgent.mockImplementation(async (id: string) => (id === "codex" ? CODEX : CLAUDE));
  apiMocks.requirementsSettings.mockResolvedValue(requirementsSettings());
  apiMocks.runDoctor.mockResolvedValue({ status: "PASS", checks: [] });
  apiMocks.testProxySettings.mockResolvedValue({ reachable: true, targetOrigin: "https://llm.example.com", usingProxy: false, message: "ok" });
  MockEventSource.instances = [];
  vi.stubGlobal("EventSource", MockEventSource);
});

afterEach(async () => {
  await harness?.unmount();
  harness = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  document.body.innerHTML = "";
});

describe("Codex 的接入", () => {
  it("改用 SuDuo 保管的 Key：即点即存；没有 Key 时直接展开填写；Key 不对不提交，填对后只显示掩码，可删除", async () => {
    const { node } = await open("/settings/agents/codex");
    const access = q(node, "codex-access")!;
    expect(q(access, "access-mode")?.dataset["access"]).toBe("agent");
    expect(row(access, "model-chatgpt")).not.toBeNull();

    await click(q(access, "access-mode-suduo-key"));
    expect(apiMocks.updateAgentSettings).toHaveBeenCalledWith({ agents: [{ id: "codex", access: "suduo_key" }] });
    await settle();
    expect(q(access, "access-mode")?.dataset["access"]).toBe("suduo_key");
    // 自己的登录那几行收起；Key、地址、模型名、上下文上限出现。
    expect(row(access, "model-chatgpt")).toBeNull();
    expect(row(access, "access-mode")?.getAttribute("data-setting-aliases")).toBe("model-chatgpt agent-login");
    const input = node.querySelector<HTMLInputElement>('[data-testid="access-key-input"]');
    expect(input).not.toBeNull();
    // 不让浏览器把登录密码填进来、也不提示保存（C1-4 复核）：jsdom 没有 -webkit-text-security，退回 new-password 密码框。
    expect(input?.type).toBe("password");
    expect(input?.getAttribute("autocomplete")).toBe("new-password");
    expect(input?.dataset["secretMask"]).toBe("password");
    expect(input?.hasAttribute("data-1p-ignore")).toBe(true);
    expect(input?.getAttribute("data-lpignore")).toBe("true");

    await act(async () => setInputValue(input, "short"));
    await click(q(access, "access-key-save"));
    expect(apiMocks.setAgentKey).not.toHaveBeenCalled();
    expect(access.textContent).toContain("Key 看起来不完整");

    await act(async () => setInputValue(node.querySelector<HTMLInputElement>('[data-testid="access-key-input"]'), `  ${KEY} `));
    await click(q(access, "access-key-save"));
    expect(apiMocks.setAgentKey).toHaveBeenCalledWith("codex", KEY);
    await settle();
    expect(q(access, "access-key-masked")?.textContent).toBe("••••abcd");
    expect(node.textContent).not.toContain(KEY);
    expect(q(access, "access-key-missing")).toBeNull();

    await click(q(access, "access-key-remove"));
    expect(apiMocks.deleteAgentKey).toHaveBeenCalledWith("codex");
    await settle();
    expect(q(access, "access-key-masked")?.textContent).toContain("还没填");
    expect(q(access, "access-key-missing")?.textContent).toContain("仍用 Codex 自己的登录或配置");
  });

  it("地址、模型名、上下文上限走保存条；格式不对标红不提交，改对后一次保存三项", async () => {
    current = settingsWith({ codex: { access: "suduo_key", keyMasked: "••••3f9a" } });
    const { node } = await open("/settings/agents/codex");
    await act(async () => setInputValue(node.querySelector<HTMLInputElement>("#access-base-url"), "ftp://llm"));
    await act(async () => setInputValue(node.querySelector<HTMLInputElement>("#access-context"), "20万"));
    expect(node.querySelector("#access-base-url")?.getAttribute("aria-invalid")).toBe("true");
    expect(node.textContent).toContain("请输入整数");
    // 有未保存的更改时不能检测。
    expect(row(node, "model-test")?.querySelector("button")?.disabled).toBe(true);
    await click(document.querySelector('[data-testid="settings-save"]'));
    expect(apiMocks.updateAgentSettings).not.toHaveBeenCalled();

    await act(async () => setInputValue(node.querySelector<HTMLInputElement>("#access-base-url"), " https://llm.example.com/v1 "));
    await act(async () => setInputValue(node.querySelector<HTMLInputElement>("#access-model"), "gpt-5.5"));
    await act(async () => setInputValue(node.querySelector<HTMLInputElement>("#access-context"), "200,000"));
    await click(document.querySelector('[data-testid="settings-save"]'));
    expect(apiMocks.updateAgentSettings).toHaveBeenCalledWith({
      agents: [{ id: "codex", baseUrl: "https://llm.example.com/v1", model: "gpt-5.5", contextWindow: 200000 }],
    });
    await settle();
    expect(document.querySelector('[data-testid="settings-dirty-bar"]')).toBeNull();
  });

  it("用 SuDuo 保管的 Key 时，块标题旁的状态按「检测」的结果（不看 Codex 自己的模型清单）；手动检测后跟着变", async () => {
    current = settingsWith({ codex: { access: "suduo_key", keyMasked: "••••3f9a" } });
    apiMocks.codexModels.mockRejectedValue(new Error("model/list failed"));
    const { node } = await open("/settings/agents/codex");
    const header = () => q(node, "codex-access")?.querySelector("header")?.textContent ?? "";
    await vi.waitFor(() => expect(header()).toContain("可用"));
    expect(apiMocks.checkAgentAccess).toHaveBeenCalledWith("codex");
    apiMocks.checkAgentAccess.mockResolvedValue({ access: "suduo_key", result: "unauthorized", statusCode: 401, targetOrigin: "https://llm.example.com", usingProxy: false, networkCode: null, agent: CODEX });
    await click(row(node, "model-test")?.querySelector("button"));
    await settle();
    expect(header()).toContain("Key 不被接受");
  });

  it("用 Codex 自己的登录时，当前生效按刚读到的登录方式（API Key 登录 = Codex 自己的 Key）", async () => {
    apiMocks.codexAccount.mockResolvedValue({ mode: "apiKey", email: null, plan: null, requiresOpenaiAuth: false });
    const { node } = await open("/settings/agents/codex");
    await vi.waitFor(() => expect(q(node, "access-source")?.dataset["source"]).toBe("agent_key"));
    expect(q(node, "access-source")?.textContent).toBe("Codex 自己配置的 Key 或网关");
  });

  it("当前生效：随这家 Agent 的检测显示；用 SuDuo 保管的 Key 时写明", async () => {
    apiMocks.listLocalAgents.mockResolvedValue({ defaultAgentId: "codex", agents: [{ ...CODEX, effectiveSource: "suduo_key" }, CLAUDE] });
    current = settingsWith({ codex: { access: "suduo_key", keyMasked: "••••3f9a" } });
    const { node } = await open("/settings/agents/codex");
    expect(q(node, "access-source")?.dataset["source"]).toBe("suduo_key");
    expect(q(node, "access-source")?.textContent).toBe("SuDuo 保管的 Key");
  });
});

describe("0.11.0 写进 ~/.codex 的遗留", () => {
  const legacy = modelProviderSettings({
    legacyProviderPresent: true,
    baseUrl: "https://relay.example.com/v1",
    model: "gpt-6-sol",
    reasoningEffort: "high",
    contextWindow: 400000,
    userLayer: { modelProvider: "suduo", model: "gpt-6-sol", reasoningEffort: "high", contextWindow: 400000 },
    legacyProviderTable: { name: "SuDuo 模型服务", base_url: "https://relay.example.com/v1", wire_api: "responses" },
  });

  it("没有遗留时不提示", async () => {
    const { node } = await open("/settings/agents/codex");
    expect(q(node, "codex-legacy-notice")).toBeNull();
  });

  it("重新填到 SuDuo：切到 SuDuo 保管的 Key，带入地址、模型名与上下文上限（没保存），Key 要重填", async () => {
    apiMocks.modelProvider.mockResolvedValue(legacy);
    const { node } = await open("/settings/agents/codex");
    expect(q(node, "codex-legacy-notice")?.textContent).toContain("https://relay.example.com/v1");
    await click(q(node, "codex-legacy-refill"));
    await settle();
    expect(apiMocks.updateAgentSettings).toHaveBeenCalledWith({ agents: [{ id: "codex", access: "suduo_key" }] });
    expect(node.querySelector<HTMLInputElement>("#access-base-url")?.value).toBe("https://relay.example.com/v1");
    expect(node.querySelector<HTMLInputElement>("#access-model")?.value).toBe("gpt-6-sol");
    expect(node.querySelector<HTMLInputElement>("#access-context")?.value).toBe("400000");
    expect(q(node, "access-key-input")).not.toBeNull();
    expect(document.querySelector('[data-testid="settings-dirty-bar"]')).not.toBeNull();
  });

  it("还原：确认框列出要删的全部项（服务商整张表）与可选的模型项、说明要重新做 ChatGPT 登录；勾上才一并删模型项", async () => {
    apiMocks.modelProvider.mockResolvedValue(legacy);
    apiMocks.restoreCodexLegacyProvider.mockResolvedValue({
      removed: ["model_provider", "model_providers.suduo", "model", "model_reasoning_effort", "model_context_window"],
      settings: modelProviderSettings(),
    });
    const { node } = await open("/settings/agents/codex");
    await click(q(node, "codex-legacy-restore"));
    const dialog = document.querySelector<HTMLElement>('[data-testid="confirm-dialog"]')!;
    expect([...dialog.querySelectorAll('[data-testid="codex-legacy-lines"] span')].map((line) => line.textContent)).toEqual([
      'model_provider = "suduo"',
      "[model_providers.suduo]",
      'name = "SuDuo 模型服务"',
      'base_url = "https://relay.example.com/v1"',
      'wire_api = "responses"',
    ]);
    expect(dialog.textContent).toContain('model = "gpt-6-sol"');
    expect(dialog.textContent).toContain("model_context_window = 400000");
    expect(dialog.textContent).toContain("重新登录");
    await click(dialog.querySelector('[data-testid="codex-legacy-model-keys"]'));
    await click([...dialog.querySelectorAll("button")].find((button) => button.textContent === "还原"));
    expect(apiMocks.restoreCodexLegacyProvider).toHaveBeenCalledWith({ removeModelKeys: true });
    await settle();
    expect(q(node, "codex-legacy-notice")).toBeNull();
    expect(String((toastMocks.success.mock.calls.at(-1)?.[0] as { props?: { children?: unknown } }).props?.children)).toContain("model_providers.suduo");
  });

  it("不处理：收起，这台电脑上下次也不再提示", async () => {
    apiMocks.modelProvider.mockResolvedValue(legacy);
    let h = await open("/settings/agents/codex");
    await click(q(h.node, "codex-legacy-dismiss"));
    expect(q(h.node, "codex-legacy-notice")).toBeNull();
    expect(apiMocks.restoreCodexLegacyProvider).not.toHaveBeenCalled();
    await h.unmount();
    h = harness = await renderSettings("/settings/agents/codex");
    expect(q(h.node, "codex-legacy-notice")).toBeNull();
  });
});

describe("Claude Code 的接入", () => {
  it("自己的登录：终端登录与重新检测；改用 SuDuo 保管的 Key：只有 Key 与地址（没有模型名、上下文上限）", async () => {
    const { node } = await open("/settings/agents/claude-code");
    const access = q(node, "agent-access-panel")!;
    expect(access.dataset["agentId"]).toBe("claude-code");
    expect(q(access, "agent-login-command")?.textContent).toBe("claude auth login");
    expect(q(access, "access-mode-agent")?.textContent).toContain("用 Claude Code 自己的登录或配置");

    await click(q(access, "access-mode-suduo-key"));
    await settle();
    expect(q(access, "agent-login")).toBeNull();
    expect(row(access, "api-key")).not.toBeNull();
    expect(row(access, "model-url")?.textContent).toContain("兼容 Anthropic 接口");
    expect(row(access, "model-name")).toBeNull();
    expect(row(access, "context-window")).toBeNull();
    expect(q(access, "access-notes")?.textContent).toContain("你与 Anthropic 之间的条款");

    // 没有 Key：选了就直接展开填写。
    expect(q(access, "access-key-input")).not.toBeNull();
    await act(async () => setInputValue(node.querySelector<HTMLInputElement>("#access-base-url"), "https://gw.example.com"));
    await click(document.querySelector('[data-testid="settings-save"]'));
    expect(apiMocks.updateAgentSettings).toHaveBeenLastCalledWith({ agents: [{ id: "claude-code", baseUrl: "https://gw.example.com" }] });
  });

  it("检测：用自己的登录时就是重新检测，结论按这家的状态说", async () => {
    apiMocks.checkAgentAccess.mockResolvedValue({ access: "agent", result: null, statusCode: null, targetOrigin: null, usingProxy: false, networkCode: null, agent: CLAUDE });
    const { node } = await open("/settings/agents/claude-code");
    await click(row(node, "model-test")?.querySelector("button"));
    await settle();
    expect(apiMocks.checkAgentAccess).toHaveBeenCalledWith("claude-code");
    const result = node.querySelector('[data-testid="settings-test-result"]');
    expect(result?.getAttribute("data-result")).toBe("failure");
    expect(result?.textContent).toContain("现在的状态：需要登录");
  });
});

describe("接入的小工具", () => {
  const t = messagesFor("zh-CN");
  const ready = agent({ id: "codex", displayName: "Codex" });

  it("Key 与地址的整理", () => {
    expect(normalizeKey(`  ${KEY}\n`)).toBe(KEY);
    expect(normalizeKey("short")).toBeNull();
    expect(normalizeKey("has space in key")).toBeNull();
    expect(parseBaseUrl("")).toEqual({ ok: true, value: null });
    expect(parseBaseUrl(" https://x.example/v1 ")).toEqual({ ok: true, value: "https://x.example/v1" });
    expect(parseBaseUrl("ftp://x").ok).toBe(false);
  });

  it("检测结论 → 统一的测试结果", () => {
    const base = { access: "suduo_key" as const, statusCode: null, targetOrigin: "https://llm.example.com", usingProxy: false, networkCode: null, agent: ready };
    expect(checkOutcome({ ...base, result: "ok", statusCode: 200 }, t, () => undefined)).toEqual({ ok: true, text: "能用 · https://llm.example.com 接受了这个 Key" });
    expect(checkOutcome({ ...base, result: "error", statusCode: 404 }, t, () => undefined)).toMatchObject({ ok: false, reason: "地址有回应，但没能列出模型（HTTP 404）" });
    expect(checkOutcome({ ...base, result: "no_key" }, t, () => undefined)).toMatchObject({ ok: false, reason: "还没填 Key" });
    expect(checkOutcome({ ...base, access: "agent", result: null }, t, () => undefined)).toEqual({ ok: true, text: "就绪 · 以它自己的检测为准" });
  });

  it("还原时列的项按 config.toml 的写法；模型项只列用户层里有的（生效值来自别的层时不列）", () => {
    const dto = modelProviderSettings({
      model: "from-project",
      userLayer: { modelProvider: "suduo", model: "gpt-x", reasoningEffort: null, contextWindow: 200000 },
      legacyProviderTable: { base_url: "https://r/v1", auth: { command: "x" } },
    }) as never;
    expect(legacyModelKeys(dto)).toEqual(['model = "gpt-x"', "model_context_window = 200000"]);
    expect(legacyProviderLines(dto)).toEqual(['model_provider = "suduo"', "[model_providers.suduo]", 'base_url = "https://r/v1"', 'auth = {"command":"x"}']);
  });
});
