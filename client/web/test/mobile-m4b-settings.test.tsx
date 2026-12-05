// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useParams,
} from "@tanstack/react-router";
import type { AgentDto, AgentListDto, AgentProfileDto, AgentSettingsDto, DelegationRecordDto, McpServerDto } from "@suduo/client-contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  agentModels: vi.fn(),
  agentProfile: vi.fn(),
  agentSettings: vi.fn(),
  checkAgentAccess: vi.fn(),
  codexAccount: vi.fn(),
  codexModels: vi.fn(),
  codexStatusUrl: vi.fn(),
  getSettings: vi.fn(),
  larkConnection: vi.fn(),
  listDelegationBranches: vi.fn(),
  listDelegationRecords: vi.fn(),
  listLocalAgents: vi.fn(),
  listMcpServers: vi.fn(),
  listRequirementsMappingsVerified: vi.fn(),
  listRequirementsProjects: vi.fn(),
  listWorkModePresets: vi.fn(),
  modelProvider: vi.fn(),
  profileEntryHistory: vi.fn(),
  requirementsSettings: vi.fn(),
  runDoctor: vi.fn(),
  testRequirementsSettings: vi.fn(),
  updateDelegationRecord: vi.fn(),
  updateRequirementsSettings: vi.fn(),
}));

vi.mock("../src/api/client.js", () => ({ api: apiMocks }));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
  Toaster: () => null,
}));

import { SettingsPage } from "../src/features/settings/SettingsPage.js";
import type { SettingsSectionId } from "../src/features/settings/sections.js";
import { MobileTopBar } from "../src/app/shell/mobile/MobileTopBar.js";
import { PageChromeProvider } from "../src/app/shell/mobile/page-chrome.js";
import { applyLocalePreference } from "../src/i18n/locale.js";
import { DESKTOP_QUERY, PHONE_QUERY } from "../src/ui/layout-tier.js";
import { resetVisualViewportForTest, useVisualViewport } from "../src/ui/use-visual-viewport.js";
import { localSettings, MockEventSource, modelProviderSettings, requirementsSettings, setInputValue, settle } from "./settings-harness.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function stubViewport(width: number): void {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches:
      query === PHONE_QUERY
        ? width <= 767
        : query === DESKTOP_QUERY
          ? width >= 1280
          : false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
}

const CODEX_AGENT: AgentDto = {
  id: "codex",
  displayName: "Codex",
  vendor: "OpenAI",
  channel: "codex-app-server",
  bundled: true,
  runtimeAvailable: true,
  enabled: true,
  status: "ready",
  reasonCode: null,
  reasonDetail: null,
  version: "0.159.2",
  minVersion: "0.150.0",
  verifiedVersions: ["0.159.2"],
  versionVerified: true,
  executablePath: "/app/codex",
  actions: [{ kind: "recheck" }],
  capabilities: [],
  readOnlyCapable: true,
  homepageUrl: "https://openai.com",
  termsUrl: null,
  checkedAt: 1,
  effectiveSource: "subscription",
};

const AGENT_LIST: AgentListDto = {
  defaultAgentId: "codex",
  agents: [CODEX_AGENT],
};

const AGENT_SETTINGS: AgentSettingsDto = {
  defaultAgentId: "codex",
  agents: [
    {
      id: "codex",
      enabled: true,
      binOverride: null,
      access: "agent",
      baseUrl: null,
      keyMasked: null,
      model: null,
      contextWindow: null,
      defaults: { model: null, effort: null },
    },
  ],
};

const SAMPLE_PROFILE: AgentProfileDto = {
  agentId: "codex",
  modelKey: "gpt-5",
  currentModelKey: "gpt-5",
  models: [{ modelKey: "gpt-5", current: true }],
  inheritedFrom: null,
  stats: {
    total: 1,
    verdicts: { adopt: 1, takeover: 0, discard: 0 },
    averageRework: 0,
    byTaskType: {},
    issues: {},
  },
  tiers: {
    feature: "normal",
    bugfix: "normal",
    refactor: "normal",
    ui: "normal",
    test: "normal",
    docs: "normal",
    ops: "normal",
  },
  tierEntries: [],
  entries: [],
};

const SAMPLE_RECORD: DelegationRecordDto = {
  id: "rec-1",
  delegationId: "del-1",
  agentId: "codex",
  modelKey: "gpt-5",
  task: "实现订单导出 CSV",
  taskType: "feature",
  requirementLabel: "SD-12",
  projectName: "订单中心",
  verdict: "adopt",
  verdictBy: "user",
  reworkRounds: 0,
  issues: [],
  facts: {
    outOfScope: 0,
    dependencyChanged: false,
    commands: "passed",
    mismatch: false,
    structuredSubmission: true,
  },
  excluded: false,
  decidedAt: 1_700_000_000_000,
};

const SAMPLE_MCP: McpServerDto = {
  name: "github",
  transport: "http",
  enabled: true,
  url: "https://mcp.github.example/sse",
  command: null,
  args: [],
  envVars: [],
  bearerTokenEnvVar: null,
  status: {
    startupState: "failed",
    authenticationStatus: "notLoggedIn",
    toolCount: 0,
    startupFailureReason: "连接超时",
  },
};

function MobileFrameWrapper({ withTopBar }: { withTopBar: boolean }) {
  useVisualViewport();
  return (
    <PageChromeProvider>
      {withTopBar ? <MobileTopBar onOpenDrawer={() => undefined} onScrollToTop={() => undefined} /> : null}
      <Outlet />
    </PageChromeProvider>
  );
}

async function mountSettings(path: string, withTopBar = false) {
  function SectionRoute() {
    const { section } = useParams({ strict: false }) as { section: string };
    return <SettingsPage section={section as SettingsSectionId} />;
  }
  function AgentRoute() {
    const { agentId } = useParams({ strict: false }) as { agentId: string };
    return <SettingsPage section="agents" agentId={agentId} />;
  }

  const rootRoute = createRootRoute({ component: () => <MobileFrameWrapper withTopBar={withTopBar} /> });
  const routeTree = rootRoute.addChildren([
    createRoute({ getParentRoute: () => rootRoute, path: "/settings", component: () => <div data-testid="settings-list-stub" /> }),
    createRoute({ getParentRoute: () => rootRoute, path: "/settings/$section", component: SectionRoute }),
    createRoute({ getParentRoute: () => rootRoute, path: "/settings/agents/$agentId", component: AgentRoute }),
    createRoute({ getParentRoute: () => rootRoute, path: "/login", component: () => <div data-testid="login-stub" /> }),
    createRoute({ getParentRoute: () => rootRoute, path: "/my", component: () => <div data-testid="my-stub" /> }),
  ]);
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [path] }) });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root: Root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  });
  await settle();
  return {
    container,
    router,
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
      queryClient.clear();
    },
  };
}

describe("M4b 手机端设置分组页与 Agent 详情页", () => {
  beforeEach(() => {
    applyLocalePreference("zh-CN");
    vi.stubGlobal("EventSource", MockEventSource);
    apiMocks.getSettings.mockResolvedValue(localSettings());
    apiMocks.requirementsSettings.mockResolvedValue(requirementsSettings(true));
    apiMocks.listRequirementsMappingsVerified.mockResolvedValue({ items: [] });
    apiMocks.listRequirementsProjects.mockResolvedValue({ items: [] });
    apiMocks.listLocalAgents.mockResolvedValue(AGENT_LIST);
    apiMocks.agentSettings.mockResolvedValue(AGENT_SETTINGS);
    apiMocks.agentModels.mockResolvedValue({ items: [], source: "agent" });
    apiMocks.agentProfile.mockResolvedValue(SAMPLE_PROFILE);
    apiMocks.listDelegationRecords.mockResolvedValue({ items: [SAMPLE_RECORD] });
    apiMocks.listDelegationBranches.mockResolvedValue({ items: [] });
    apiMocks.listWorkModePresets.mockResolvedValue({ presets: [], defaultPresetId: null });
    apiMocks.codexAccount.mockResolvedValue({ mode: "chatgpt", email: "sue@suduo.dev", planType: "plus" });
    apiMocks.codexModels.mockResolvedValue({ models: [] });
    apiMocks.codexStatusUrl.mockReturnValue("/api/v1/codex/status");
    apiMocks.modelProvider.mockResolvedValue(modelProviderSettings());
    apiMocks.listMcpServers.mockResolvedValue({ items: [SAMPLE_MCP], statusAvailable: true });
    apiMocks.larkConnection.mockResolvedValue({ kind: "no_app", app: null, user: null, authorizedAt: null, missingScopes: [], reason: null, pendingLogin: null, proxyNote: null, saveFailed: false });
    apiMocks.runDoctor.mockResolvedValue({ checks: [] });
  });

  afterEach(() => {
    resetVisualViewportForTest();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    document.body.innerHTML = "";
  });

  it("手机档设置分组页隐藏左侧导航、采用上下布局，未保存更改固定在底部且返回弹出确认", async () => {
    stubViewport(393);
    const app = await mountSettings("/settings/service", true);
    try {
      // 手机档不渲染左侧分组导航
      expect(app.container.querySelector("nav[aria-label]")).toBeNull();
      // SettingsRow 采用单列上下布局与白底圆角卡片样式
      const row = app.container.querySelector('[data-setting-row="service-url"]');
      expect(row).not.toBeNull();
      expect(row?.className).toContain("max-md:grid-cols-1");
      expect(row?.className).toContain("max-md:bg-card");

      // 修改需求服务地址：底部保存条出现并固定底部
      const input = app.container.querySelector<HTMLInputElement>('[data-testid="settings-base-url"]');
      await act(async () => {
        setInputValue(input, "https://next.example.com");
      });
      await settle(4);

      const host = app.container.querySelector('[data-testid="settings-save-bar-host"]');
      expect(host?.className).toContain("max-md:fixed");
      expect(host?.className).toContain("max-md:bottom-[var(--keyboard-inset,0px)]");
      expect(app.container.querySelector('[data-testid="settings-dirty-bar"]')).not.toBeNull();

      // 点击手机顶栏「‹ 返回」时触发未保存确认面板
      const backBtn = app.container.querySelector<HTMLButtonElement>('[data-testid="mobile-topbar-back"]');
      expect(backBtn).not.toBeNull();
      await act(async () => {
        backBtn?.click();
      });
      await settle(6);

      const dialog = document.querySelector('[data-testid="settings-unsaved-dialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.getAttribute("data-slot")).toBe("bottom-sheet-content");

      // 点「放弃更改」离开设置分组页回到设置列表
      const discardBtn = [...(dialog?.querySelectorAll("button") ?? [])].find((b) => b.textContent?.includes("放弃"));
      expect(discardBtn).not.toBeUndefined();
      await act(async () => {
        discardBtn?.click();
      });
      await settle(6);
      expect(app.router.state.location.pathname).toBe("/settings");
    } finally {
      await app.unmount();
    }
  });

  it("手机档执行与安全权限表改单列卡片，MCP 行操作收进「…」底部面板", async () => {
    stubViewport(393);
    const execApp = await mountSettings("/settings/execution");
    try {
      const matrix = execApp.container.querySelector('[data-testid="execution-permission-matrix"]');
      expect(matrix).not.toBeNull();
      // 手机档不渲染横向表格，改为单列卡片列表
      expect(matrix?.querySelector("table")).toBeNull();
      expect(matrix?.querySelectorAll("ul > li").length).toBeGreaterThanOrEqual(4);
    } finally {
      await execApp.unmount();
    }

    const mcpApp = await mountSettings("/settings/mcp");
    try {
      const row = mcpApp.container.querySelector('[data-testid="mcp-server-row"]');
      expect(row).not.toBeNull();
      // 手机档行内不再平铺诊断与登录按钮，而是收进「…」菜单
      expect(row?.querySelector('[data-testid="mcp-diagnose"]')).toBeNull();
      expect(row?.querySelector('[data-testid="mcp-login"]')).toBeNull();
      const moreBtn = row?.querySelector<HTMLButtonElement>('button[aria-label*="更多操作"]');
      expect(moreBtn).not.toBeNull();
      await act(async () => {
        moreBtn?.click();
      });
      await settle(4);
      // 弹出底部操作面板，包含诊断与登录
      expect(document.querySelector('[data-slot="adaptive-menu-sheet"]')).not.toBeNull();
      expect(document.querySelector('[data-testid="mcp-diagnose"]')).not.toBeNull();
      expect(document.querySelector('[data-testid="mcp-login"]')).not.toBeNull();
    } finally {
      await mcpApp.unmount();
    }
  });

  it("手机档 Agent 详情页顶部显示横向可滑动子页签，切换页签展示对应内容且表格改卡片", async () => {
    stubViewport(393);
    const app = await mountSettings("/settings/agents/codex", true);
    try {
      // 顶栏已有返回按钮，正文不再重复渲染面包屑
      expect(app.container.querySelector('[data-testid="agent-detail-back"]')).toBeNull();

      const tabList = app.container.querySelector('[data-testid="agent-detail-tabs"]');
      expect(tabList).not.toBeNull();
      const tabs = [...(tabList?.querySelectorAll<HTMLButtonElement>('[data-testid="agent-detail-tab"]') ?? [])];
      expect(tabs.map((el) => el.dataset["tab"])).toEqual(["state", "access", "model", "permissions", "profile", "diagnostics", "advanced"]);

      // 默认停在「状态」，权限面板隐藏
      expect(app.container.querySelector('[data-tab-panel="state"]')?.className).not.toContain("hidden");
      expect(app.container.querySelector('[data-tab-panel="permissions"]')?.className).toContain("hidden");

      // 切到「权限」子页签：权限表为卡片而非 <table>
      const permTab = tabs.find((el) => el.dataset["tab"] === "permissions");
      await act(async () => {
        permTab?.click();
      });
      await settle(2);
      expect(app.container.querySelector('[data-tab-panel="permissions"]')?.className).not.toContain("hidden");
      expect(app.container.querySelector('[data-testid="agent-permission-table"] table')).toBeNull();

      // 切到「画像」子页签：委派记录为卡片，行操作收进「…」
      const profileTab = tabs.find((el) => el.dataset["tab"] === "profile");
      await act(async () => {
        profileTab?.click();
      });
      await settle(4);
      const records = app.container.querySelector('[data-testid="profile-records"]');
      expect(records?.querySelector("table")).toBeNull();
      const recordCard = records?.querySelector('[data-testid="profile-record"]');
      expect(recordCard).not.toBeNull();
      const moreBtn = recordCard?.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]');
      expect(moreBtn).not.toBeNull();
      await act(async () => {
        moreBtn?.click();
      });
      await settle(4);
      expect(document.querySelector('[data-testid="profile-record-add-issue"]')).not.toBeNull();
      expect(document.querySelector('[data-testid="profile-record-exclude"]')).not.toBeNull();
    } finally {
      await app.unmount();
    }
  });

  it("手机端对等修复 F6：画像条目的钉住 / 编辑 / 停用收进「⋯」，历史从底部面板弹出；委派记录卡列出问题描述", async () => {
    stubViewport(393);
    apiMocks.agentProfile.mockResolvedValue({
      ...SAMPLE_PROFILE,
      entries: [
        {
          id: "entry-1",
          kind: "notice",
          taskType: null,
          tier: null,
          content: "改样式前先读 tokens.css",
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
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
        },
      ],
    });
    apiMocks.listDelegationRecords.mockResolvedValue({
      items: [
        {
          ...SAMPLE_RECORD,
          issues: [{ id: "issue-1", category: "out_of_scope", file: null, line: null, problem: "顺手改了无关的 README", suggestion: null }],
        },
      ],
    });
    apiMocks.profileEntryHistory.mockResolvedValue({ items: [] });
    const app = await mountSettings("/settings/agents/codex", true);
    try {
      const profileTab = [...app.container.querySelectorAll<HTMLButtonElement>('[data-testid="agent-detail-tab"]')].find((el) => el.dataset["tab"] === "profile");
      await act(async () => {
        profileTab?.click();
      });
      await settle(4);
      const entry = app.container.querySelector('[data-testid="profile-entry"]');
      expect(entry).not.toBeNull();
      // 行内不再平铺停用按钮，收进「⋯」
      expect(entry?.querySelector('[data-testid="profile-entry-retire"]')).toBeNull();
      await act(async () => {
        entry?.querySelector<HTMLButtonElement>('[data-testid="profile-entry-more"]')?.click();
      });
      await settle(4);
      expect(document.querySelector('[data-testid="profile-entry-retire"]')).not.toBeNull();
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      await settle(4);

      const history = entry?.querySelector<HTMLButtonElement>('[data-testid="profile-entry-history"]');
      expect(history?.className).toContain("max-md:size-11");
      await act(async () => {
        history?.click();
      });
      await settle(4);
      expect(apiMocks.profileEntryHistory).toHaveBeenCalledWith("entry-1");
      expect(document.querySelector('[data-testid="profile-entry-history-list"]')).not.toBeNull();

      const issues = app.container.querySelector('[data-testid="profile-record-issues"]');
      expect(issues?.textContent).toContain("顺手改了无关的 README");
    } finally {
      await app.unmount();
    }
  });

  it("电脑档保持原布局：左侧导航、表格、Agent 详情面包屑与无子页签不变", async () => {
    stubViewport(1440);
    const execApp = await mountSettings("/settings/execution");
    try {
      expect(execApp.container.querySelector("nav[aria-label]")).not.toBeNull();
      expect(execApp.container.querySelector('[data-testid="execution-permission-matrix"] table')).not.toBeNull();
    } finally {
      await execApp.unmount();
    }

    const detailApp = await mountSettings("/settings/agents/codex");
    try {
      expect(detailApp.container.querySelector('[data-testid="agent-detail-back"]')).not.toBeNull();
      expect(detailApp.container.querySelector('[data-testid="agent-detail-tabs"]')).toBeNull();
      expect(detailApp.container.querySelector('[data-testid="agent-permission-table"] table')).not.toBeNull();
      expect(detailApp.container.querySelector('[data-testid="profile-records"] table')).not.toBeNull();
    } finally {
      await detailApp.unmount();
    }
  });
});
