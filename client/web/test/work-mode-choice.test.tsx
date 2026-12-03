// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { act, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDto, AgentListDto, WorkModePresetDto, WorkModePresetsDto } from "@suduo/client-contracts";

const apiMocks = vi.hoisted(() => ({
  createWorkModePreset: vi.fn(),
  deleteWorkModePreset: vi.fn(),
  listLocalAgents: vi.fn(),
  setDefaultWorkMode: vi.fn(),
  setSessionWorkMode: vi.fn(),
  updateWorkModePreset: vi.fn(),
  workModePresets: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({ toast: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() }));

vi.mock("../src/api/client.js", () => ({ api: apiMocks }));
vi.mock("sonner", () => ({
  toast: Object.assign(toastMocks.toast, { success: toastMocks.success, error: toastMocks.error, warning: toastMocks.warning }),
  Toaster: () => null,
}));

import { WorkModeChoice, type WorkModeValue } from "../src/features/collab/WorkModeChoice.js";
import { applyLocalePreference } from "../src/i18n/locale.js";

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

const CLAUDE = agent({ id: "claude-code", displayName: "Claude Code", vendor: "Anthropic", channel: "claude-sdk", status: "ready" });
const CODEX = agent({ id: "codex", displayName: "Codex", vendor: "OpenAI", channel: "codex-app-server", bundled: true, status: "ready" });
const AGY = agent({ id: "agy", displayName: "Antigravity CLI", vendor: "Google", status: "ready" });
const GEMINI = agent({ id: "gemini", displayName: "Gemini CLI", vendor: "Google", status: "not_installed" });
const OPENCODE = agent({ id: "opencode", displayName: "OpenCode", vendor: "SST", enabled: false });

const AGENTS: AgentListDto = {
  defaultAgentId: "claude-code",
  agents: [CLAUDE, CODEX, AGY, GEMINI, OPENCODE],
};

const PRESET_MAIN: WorkModePresetDto = {
  id: "p-main",
  name: "主力组合",
  leadAgentId: "claude-code",
  workerAgentIds: ["codex", "agy"],
};

const PRESET_CODEX_LEAD: WorkModePresetDto = {
  id: "p-codex",
  name: "Codex 带队",
  leadAgentId: "codex",
  workerAgentIds: ["claude-code", "gemini"],
};

const PRESET_MISSING_LEAD: WorkModePresetDto = {
  id: "p-missing-lead",
  name: "没装主理",
  leadAgentId: "gemini",
  workerAgentIds: ["codex"],
};

const PRESET_NO_USABLE_WORKERS: WorkModePresetDto = {
  id: "p-empty-workers",
  name: "执行都没装",
  leadAgentId: "claude-code",
  workerAgentIds: ["gemini", "opencode"],
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let queryClient: QueryClient | null = null;

async function settle(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function renderView(element: ReactElement) {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const routeTree = rootRoute.addChildren([
    createRoute({ getParentRoute: () => rootRoute, path: "/", component: () => element }),
    createRoute({ getParentRoute: () => rootRoute, path: "/settings/$section", component: () => <div data-testid="settings-stub" /> }),
  ]);
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: ["/"] }) });
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <QueryClientProvider client={queryClient!}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  });
  await settle();
  return { node: container, router };
}

async function click(element: HTMLElement | null): Promise<void> {
  if (element === null) throw new Error("element not found");
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await settle(3);
}

async function openSelect(trigger: HTMLElement | null): Promise<void> {
  if (trigger === null) throw new Error("select trigger not found");
  Element.prototype.scrollIntoView ??= () => undefined;
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await settle(3);
}

function setInputValue(input: HTMLInputElement | null, value: string): void {
  if (input === null) throw new Error("input not found");
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

const q = (node: ParentNode, testId: string) => node.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  apiMocks.listLocalAgents.mockResolvedValue(AGENTS);
  apiMocks.workModePresets.mockResolvedValue({ presets: [], defaultPresetId: null } satisfies WorkModePresetsDto);
  apiMocks.createWorkModePreset.mockResolvedValue({ presets: [], defaultPresetId: null } satisfies WorkModePresetsDto);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  queryClient?.clear();
  root = null;
  container = null;
  queryClient = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  document.body.innerHTML = "";
  applyLocalePreference("system");
});

describe("WorkModeChoice · 分工组合", () => {
  it("当前主理与勾选正好等于某组时下拉显示那组；改勾选后显示「自定义」并展开复选框，且已无项目默认复选框", async () => {
    apiMocks.workModePresets.mockResolvedValue({
      presets: [PRESET_MAIN],
      defaultPresetId: null,
    } satisfies WorkModePresetsDto);

    function Harness() {
      const [value, setValue] = useState<WorkModeValue>({ workMode: "lead", workerAgentIds: ["agy", "codex"] });
      return (
        <WorkModeChoice
          leadAgentId="claude-code"
          leadName="Claude Code"
          value={value}
          onChange={setValue}
          onLeadChange={() => undefined}
        />
      );
    }

    const { node } = await renderView(<Harness />);
    expect(q(node, "work-mode-default")).toBeNull();
    expect(q(node, "work-mode-preset-select")?.textContent).toBe("主力组合");
    expect(node.querySelectorAll('[data-testid="work-mode-worker"]')).toHaveLength(0);
    expect(q(node, "work-mode-preset-save-current")).toBeNull();

    // 切到「自定义」展开复选框；此时仍匹配「主力组合」，不显示「存为组合」
    await openSelect(q(node, "work-mode-preset-select"));
    await click(document.querySelector<HTMLElement>('[data-testid="work-mode-preset-custom"]'));
    expect(q(node, "work-mode-preset-select")?.textContent).toBe("自定义");
    expect(node.querySelectorAll('[data-testid="work-mode-worker"]')).toHaveLength(2);
    expect(q(node, "work-mode-preset-save-current")).toBeNull();

    // 取消勾 Antigravity CLI：不再匹配已有组合，显示「自定义」且出现「存为组合」
    await click(node.querySelector<HTMLElement>('[data-testid="work-mode-worker"][data-agent-id="agy"]'));
    expect(q(node, "work-mode-preset-select")?.textContent).toBe("自定义");
    expect(node.querySelectorAll('[data-testid="work-mode-worker"]')).toHaveLength(2);
    expect(q(node, "work-mode-preset-save-current")).not.toBeNull();
  });

  it("选主理不同的组合时调 onLeadChange 和 onChange，跳过没装的执行并显示提示；执行全用不了时回到单独做并提示", async () => {
    apiMocks.workModePresets.mockResolvedValue({
      presets: [PRESET_MAIN, PRESET_CODEX_LEAD, PRESET_NO_USABLE_WORKERS],
      defaultPresetId: null,
    } satisfies WorkModePresetsDto);

    const onLeadChange = vi.fn();
    const onChange = vi.fn();

    function Harness() {
      const [lead, setLead] = useState("claude-code");
      const [value, setValue] = useState<WorkModeValue>({ workMode: "lead", workerAgentIds: ["codex", "agy"] });
      return (
        <WorkModeChoice
          leadAgentId={lead}
          leadName={lead === "codex" ? "Codex" : "Claude Code"}
          value={value}
          onLeadChange={(next) => {
            onLeadChange(next);
            setLead(next);
          }}
          onChange={(next) => {
            onChange(next);
            setValue(next);
          }}
        />
      );
    }

    const { node } = await renderView(<Harness />);
    await openSelect(q(node, "work-mode-preset-select"));
    const codexOption = document.querySelector<HTMLElement>('[role="option"][data-preset-id="p-codex"]');
    expect(codexOption?.textContent).toContain("Codex 带队");
    expect(codexOption?.textContent).toContain("主理：Codex");

    await click(codexOption);
    expect(onLeadChange).toHaveBeenCalledWith("codex");
    expect(onChange).toHaveBeenLastCalledWith({ workMode: "lead", workerAgentIds: ["claude-code"] });
    expect(node.textContent).toContain("已跳过：Gemini CLI（用不了）");

    // 选执行全用不了的组合：切回单独做并提示
    await openSelect(q(node, "work-mode-preset-select"));
    await click(document.querySelector<HTMLElement>('[role="option"][data-preset-id="p-empty-workers"]'));
    expect(onChange).toHaveBeenLastCalledWith({ workMode: "solo", workerAgentIds: [] });
    expect(node.textContent).toContain("组合「执行都没装」的执行 Agent 现在都用不了，先按单独做");
  });

  it("不传 onLeadChange（会话头部场景）时只列主理相同的组合，点「管理组合」触发 onNavigate", async () => {
    apiMocks.workModePresets.mockResolvedValue({
      presets: [PRESET_MAIN, PRESET_CODEX_LEAD],
      defaultPresetId: null,
    } satisfies WorkModePresetsDto);
    const onNavigate = vi.fn();

    const { node } = await renderView(
      <WorkModeChoice
        leadAgentId="claude-code"
        leadName="Claude Code"
        value={{ workMode: "lead", workerAgentIds: ["codex", "agy"] }}
        onChange={() => undefined}
        onNavigate={onNavigate}
      />,
    );

    await openSelect(q(node, "work-mode-preset-select"));
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(options.map((item) => item.dataset["presetId"] ?? item.dataset["testid"])).toEqual(["p-main", "work-mode-preset-custom"]);

    // 关掉下拉再点「管理组合」
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settle(2);
    const manage = q(node, "work-mode-preset-manage") as HTMLAnchorElement;
    expect(manage.getAttribute("href")).toBe("/settings/agents#work-mode-presets");
    await click(manage);
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it("「存为组合」调 createWorkModePreset 且 body 正确，保存后下拉显示新组；已有 matchPreset 时不显示按钮", async () => {
    apiMocks.workModePresets.mockResolvedValue({
      presets: [PRESET_MAIN],
      defaultPresetId: null,
    } satisfies WorkModePresetsDto);
    apiMocks.createWorkModePreset.mockImplementation(
      async (body: { name?: string; leadAgentId: string; workerAgentIds: string[] }) => ({
        presets: [
          PRESET_MAIN,
          { id: "p-saved", name: body.name ?? "", leadAgentId: body.leadAgentId, workerAgentIds: body.workerAgentIds },
        ],
        defaultPresetId: null,
      }),
    );

    function Harness() {
      const [value, setValue] = useState<WorkModeValue>({ workMode: "lead", workerAgentIds: ["codex"] });
      return (
        <WorkModeChoice
          leadAgentId="claude-code"
          leadName="Claude Code"
          value={value}
          onChange={setValue}
          onLeadChange={() => undefined}
        />
      );
    }

    const { node } = await renderView(<Harness />);
    // 当前只勾了 codex，不匹配 PRESET_MAIN（codex + agy），显示「自定义」和「存为组合」
    expect(q(node, "work-mode-preset-select")?.textContent).toBe("自定义");
    const saveCurrentBtn = q(node, "work-mode-preset-save-current");
    expect(saveCurrentBtn).not.toBeNull();

    await click(saveCurrentBtn);
    const input = node.querySelector<HTMLInputElement>('input[aria-label="名字"]');
    expect(input).not.toBeNull();
    expect(input?.placeholder).toBe("Claude Code + Codex");
    expect(input?.maxLength).toBe(60);

    await act(async () => setInputValue(input, "轻量双人"));
    const saveBtn = [...node.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === "保存") ?? null;
    await click(saveBtn);

    expect(apiMocks.createWorkModePreset).toHaveBeenCalledWith({
      name: "轻量双人",
      leadAgentId: "claude-code",
      workerAgentIds: ["codex"],
    });
    expect(q(node, "work-mode-preset-select")?.textContent).toBe("轻量双人");
    expect(q(node, "work-mode-preset-save-current")).toBeNull();
  });

  it("主理没装的组合在下拉里 disabled 并补写原因", async () => {
    apiMocks.workModePresets.mockResolvedValue({
      presets: [PRESET_MAIN, PRESET_MISSING_LEAD],
      defaultPresetId: null,
    } satisfies WorkModePresetsDto);

    const { node } = await renderView(
      <WorkModeChoice
        leadAgentId="claude-code"
        leadName="Claude Code"
        value={{ workMode: "lead", workerAgentIds: ["codex", "agy"] }}
        onChange={() => undefined}
        onLeadChange={() => undefined}
      />,
    );

    await openSelect(q(node, "work-mode-preset-select"));
    const disabledOption = document.querySelector<HTMLElement>('[role="option"][data-preset-id="p-missing-lead"]');
    expect(disabledOption).not.toBeNull();
    expect(disabledOption?.getAttribute("aria-disabled")).toBe("true");
    expect(disabledOption?.hasAttribute("data-disabled")).toBe(true);
    expect(disabledOption?.textContent).toContain("Gemini CLI 没装");
  });
});
