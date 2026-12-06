// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentDto, SessionStartOptions } from "@suduo/client-contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** 开工选项（多 Agent S5 / S7）：交给另一个 Agent 接着做时，默认尽量不选原会话的那一家。 */

const apiMocks = vi.hoisted(() => ({ listLocalAgents: vi.fn(), agentModels: vi.fn(), getSettings: vi.fn(), agentSettings: vi.fn(), agentUpdates: vi.fn() }));
vi.mock("../src/api/client.js", () => ({ api: apiMocks, ApiClientError: class ApiClientError extends Error {} }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <a {...(rest as object)}>{children}</a>,
}));

const { StartOptions } = await import("../src/features/agents/StartOptions.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const agent = (id: string, displayName: string): AgentDto => ({
  id,
  displayName,
  vendor: "v",
  channel: id === "codex" ? "codex" : "claude",
  bundled: false,
  runtimeAvailable: true,
  enabled: true,
  status: "ready",
  reasonCode: null,
  reasonDetail: null,
  version: null,
  minVersion: null,
  verifiedVersions: [],
  versionVerified: null,
  executablePath: null,
  actions: [],
  capabilities: [],
  readOnlyCapable: true,
  homepageUrl: "https://x.test",
  termsUrl: null,
  checkedAt: null,
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
async function render(node: ReactNode) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root?.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
  for (let index = 0; index < 4; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

beforeEach(() => {
  localStorage.clear();
  apiMocks.listLocalAgents.mockResolvedValue({ defaultAgentId: "codex", agents: [agent("codex", "Codex"), agent("claude-code", "Claude Code")] });
  apiMocks.agentModels.mockResolvedValue({ items: [] });
  apiMocks.getSettings.mockResolvedValue({ defaultApprovalMode: "ask", approvalModeLocked: false, maxApprovalMode: null });
  apiMocks.agentSettings.mockResolvedValue(settingsWith({}));
  apiMocks.agentUpdates.mockResolvedValue({ agents: [] });
});

/** 设置里各家的默认模型与推理强度（A4）。 */
function settingsWith(defaults: Record<string, { model: string | null; effort: string | null }>) {
  return {
    defaultAgentId: "codex",
    agents: ["codex", "claude-code", "gemini"].map((id) => ({ id, enabled: true, binOverride: null, defaults: defaults[id] ?? { model: null, effort: null } })),
  };
}

const item = (id: string, efforts: string[], isDefault = false) => ({ id, model: id, displayName: id.toUpperCase(), isDefault, supportedReasoningEfforts: efforts, defaultReasoningEffort: null });
afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.clearAllMocks();
});

describe("开工选项默认选哪家", () => {
  it("没有要避开的：上次用的 → 默认（Codex）", async () => {
    const chosen: Array<(SessionStartOptions & { agentId: string }) | null> = [];
    await render(<StartOptions onChange={(options) => chosen.push(options)} onNavigate={() => undefined} />);
    expect(chosen.at(-1)?.agentId).toBe("codex");
  });

  it("交给另一个 Agent：默认换一家能用的；只有它能用时照样选它", async () => {
    const chosen: Array<(SessionStartOptions & { agentId: string }) | null> = [];
    await render(<StartOptions onChange={(options) => chosen.push(options)} onNavigate={() => undefined} avoidAgentId="codex" />);
    expect(chosen.at(-1)?.agentId).toBe("claude-code");

    await act(async () => root?.unmount());
    container?.remove();
    apiMocks.listLocalAgents.mockResolvedValue({ defaultAgentId: "codex", agents: [agent("codex", "Codex")] });
    const only: Array<(SessionStartOptions & { agentId: string }) | null> = [];
    await render(<StartOptions onChange={(options) => only.push(options)} onNavigate={() => undefined} avoidAgentId="codex" />);
    expect(only.at(-1)?.agentId).toBe("codex");
  });
});

describe("开工选项的模型（A4：列表来自 Agent，按这家的默认预选）", () => {
  const latest = (chosen: Array<(SessionStartOptions & { agentId: string }) | null>) => chosen.at(-1);

  it("Claude：按设置里的默认模型与推理强度预选；兜底列表标「兜底」", async () => {
    apiMocks.listLocalAgents.mockResolvedValue({ defaultAgentId: "claude-code", agents: [agent("codex", "Codex"), agent("claude-code", "Claude Code")] });
    apiMocks.agentSettings.mockResolvedValue(settingsWith({ "claude-code": { model: "sonnet", effort: "high" }, codex: { model: "gpt-x", effort: "low" } }));
    apiMocks.agentModels.mockImplementation(async (id: string) =>
      id === "claude-code"
        ? { models: ["opus", "sonnet"], items: [item("opus", ["low", "high"]), item("sonnet", ["low", "high"])], source: "fallback", updatedAt: null }
        : { models: ["gpt-x"], items: [item("gpt-x", ["low"], true)], source: "agent", updatedAt: null },
    );
    const chosen: Array<(SessionStartOptions & { agentId: string }) | null> = [];
    await render(<StartOptions onChange={(options) => chosen.push(options)} onNavigate={() => undefined} />);
    expect(latest(chosen)).toMatchObject({ agentId: "claude-code", model: "sonnet", reasoningEffort: "high" });
    expect(container?.querySelector('[data-testid="start-model"]')?.textContent).toBe("SONNET");
    expect(container?.querySelector('[data-testid="start-model-fallback"]')?.textContent).toBe("兜底");
  });

  it("Codex 的默认不用这里（在它自己的接入里）：设了也不预选", async () => {
    apiMocks.agentSettings.mockResolvedValue(settingsWith({ codex: { model: "gpt-x", effort: "low" } }));
    apiMocks.agentModels.mockResolvedValue({ models: ["gpt-x"], items: [item("gpt-x", ["low"], true)], source: "agent", updatedAt: null });
    const chosen: Array<(SessionStartOptions & { agentId: string }) | null> = [];
    await render(<StartOptions onChange={(options) => chosen.push(options)} onNavigate={() => undefined} />);
    expect(latest(chosen)).toMatchObject({ agentId: "codex", model: null, reasoningEffort: null });
    expect(container?.querySelector('[data-testid="start-model-fallback"]')).toBeNull();
  });

  it("设置里的默认模型不在这次的列表里：照样预选（以 Agent 认不认为准）；它不支持的推理强度不带", async () => {
    apiMocks.listLocalAgents.mockResolvedValue({ defaultAgentId: "claude-code", agents: [agent("codex", "Codex"), agent("claude-code", "Claude Code")] });
    apiMocks.agentSettings.mockResolvedValue(settingsWith({ "claude-code": { model: "opus[1m]", effort: "max" } }));
    apiMocks.agentModels.mockResolvedValue({ models: ["opus"], items: [item("opus", ["low", "high"], true)], source: "cached", updatedAt: 1 });
    const chosen: Array<(SessionStartOptions & { agentId: string }) | null> = [];
    await render(<StartOptions onChange={(options) => chosen.push(options)} onNavigate={() => undefined} />);
    expect(latest(chosen)).toMatchObject({ agentId: "claude-code", model: "opus[1m]", reasoningEffort: null });
    expect(container?.querySelector('[data-testid="start-model"]')?.textContent).toBe("opus[1m]");
  });

  it("ACP 还不知道模型：写「开工后可选」，不带预选值", async () => {
    apiMocks.listLocalAgents.mockResolvedValue({ defaultAgentId: "gemini", agents: [agent("codex", "Codex"), agent("gemini", "Gemini CLI")] });
    apiMocks.agentSettings.mockResolvedValue(settingsWith({ gemini: { model: "gemini-pro", effort: null } }));
    apiMocks.agentModels.mockResolvedValue({ models: [], items: [], source: "none", updatedAt: null });
    const chosen: Array<(SessionStartOptions & { agentId: string }) | null> = [];
    await render(<StartOptions onChange={(options) => chosen.push(options)} onNavigate={() => undefined} />);
    expect(latest(chosen)).toMatchObject({ agentId: "gemini", model: null, reasoningEffort: null });
    expect(container?.querySelector('[data-testid="start-model-later"]')?.textContent).toBe("模型：开工后可选");
    expect(container?.querySelector('[data-testid="start-model"]')).toBeNull();
  });
});

describe("默认 Agent 规则与提示卡（A3，R10 / 需求 4.5）", () => {
  it("默认选设置里的默认，不看本机记的「上次用的」", async () => {
    localStorage.setItem("suduo.lastAgentId", "claude-code");
    const chosen: Array<(SessionStartOptions & { agentId: string }) | null> = [];
    await render(<StartOptions onChange={(options) => chosen.push(options)} onNavigate={() => undefined} />);
    expect(chosen.at(-1)?.agentId).toBe("codex");
  });

  it("默认的那家没装：选第一家就绪的", async () => {
    apiMocks.listLocalAgents.mockResolvedValue({
      defaultAgentId: "claude-code",
      agents: [{ ...agent("claude-code", "Claude Code"), status: "not_installed" }, agent("codex", "Codex")],
    });
    const chosen: Array<(SessionStartOptions & { agentId: string }) | null> = [];
    await render(<StartOptions onChange={(options) => chosen.push(options)} onNavigate={() => undefined} />);
    expect(chosen.at(-1)?.agentId).toBe("codex");
  });

  it("默认的那家需要登录：照样选它，出提示卡，不回报选项；「仍然开工」带着选项开工", async () => {
    apiMocks.listLocalAgents.mockResolvedValue({
      defaultAgentId: "claude-code",
      agents: [agent("codex", "Codex"), { ...agent("claude-code", "Claude Code"), status: "auth_required", reasonCode: "not_logged_in" }],
    });
    const chosen: Array<(SessionStartOptions & { agentId: string }) | null> = [];
    const anyway: Array<SessionStartOptions & { agentId: string }> = [];
    await render(<StartOptions onChange={(options) => chosen.push(options)} onNavigate={() => undefined} onStartAnyway={(options) => anyway.push(options)} />);
    expect(chosen.at(-1) ?? null).toBeNull();
    const card = container?.querySelector('[data-testid="readiness-card"]');
    expect(card?.getAttribute("data-agent-id")).toBe("claude-code");
    await act(async () => container?.querySelector<HTMLButtonElement>('[data-testid="readiness-proceed"]')?.click());
    expect(anyway).toEqual([{ agentId: "claude-code", model: null, reasoningEffort: null }]);
  });
});

describe("开工选项里的新版本提示（Agent 版本检查与一键升级 R3）", () => {
  it("选中的 Agent 有新版本：一行提示带「去升级」，不挡开工；没有新版本不提示", async () => {
    apiMocks.listLocalAgents.mockResolvedValue({ defaultAgentId: "claude-code", agents: [agent("codex", "Codex"), agent("claude-code", "Claude Code")] });
    apiMocks.agentUpdates.mockResolvedValue({
      agents: [
        {
          agentId: "claude-code",
          currentVersion: "2.1.284",
          latestVersion: "2.1.337",
          latestCheckedAt: 1,
          updateAvailable: true,
          latestKnownSource: true,
          command: "claude update",
          autoUpgrade: false,
          job: null,
          lastUpgradedAt: null,
        },
      ],
    });
    const chosen: Array<SessionStartOptions & { agentId: string }> = [];
    await render(<StartOptions onChange={(options) => (options === null ? undefined : chosen.push(options))} onNavigate={() => undefined} />);
    const hint = container?.querySelector('[data-testid="start-agent-update-hint"]');
    expect(hint?.textContent).toBe("Claude Code 有新版本 2.1.337去升级");
    expect(chosen.at(-1)?.agentId).toBe("claude-code");

    apiMocks.agentUpdates.mockResolvedValue({ agents: [] });
    root?.unmount();
    container?.remove();
    await render(<StartOptions onChange={() => undefined} onNavigate={() => undefined} />);
    expect(container?.querySelector('[data-testid="start-agent-update-hint"]')).toBeNull();
  });
});
