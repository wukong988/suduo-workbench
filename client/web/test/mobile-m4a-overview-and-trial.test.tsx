// @vitest-environment jsdom
import type { TrialDto, TrialEntryDto } from "@suduo/client-contracts";
import type { ProjectStatsResponse } from "@suduo/cloud-contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api/client.js";
import { AppRoot } from "../src/app/AppRoot.js";
import { DESKTOP_QUERY, PHONE_QUERY } from "../src/ui/layout-tier.js";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
  Toaster: () => null,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

const user = { id: "u1", loginName: "sue", displayName: "小苏", createdAt: "2026-08-25T00:00:00.000Z" };
const project = {
  id: "p1",
  name: "订单中心",
  isArchived: false,
  createdBy: { id: user.id, displayName: user.displayName },
  updatedBy: { id: user.id, displayName: user.displayName },
  createdAt: "2026-08-25T00:00:00.000Z",
  updatedAt: "2026-08-25T00:00:00.000Z",
  version: 1,
};

class SilentEventSource {
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  close = vi.fn();
}

function stubViewportWidth(width: number): void {
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    matches: query === PHONE_QUERY ? width <= 767 : query === DESKTOP_QUERY ? width >= 1280 : false,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => true,
  }));
}

function stubShell() {
  vi.stubGlobal("EventSource", SilentEventSource);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    if (input === "/api/v2/requirements/settings") {
      return new Response(
        JSON.stringify({
          configured: true,
          baseUrl: "http://requirements.test",
          session: { user, expiresAt: "2099-01-01T00:00:00.000Z" },
          mappingCount: 1,
        }),
      );
    }
    if (input === "/api/v2/projects?includeArchived=true") {
      return new Response(JSON.stringify({ items: [project], nextCursor: null }));
    }
    if (input.startsWith("/api/v2/projects/p1/requirements?")) {
      return new Response(JSON.stringify({ items: [], nextCursor: null }));
    }
    return new Response(JSON.stringify({ code: "NOT_FOUND", message: "unexpected" }), { status: 404 });
  }));
  vi.spyOn(api, "attention").mockResolvedValue({ items: [], count: 0 });
  vi.spyOn(api, "listAllSessions").mockResolvedValue({ items: [], nextCursor: null });
}

function sampleStats(): ProjectStatsResponse {
  return {
    statusCounts: {
      draft: 2,
      in_refinement: 1,
      ready_for_development: 3,
      in_development: 4,
      in_testing: 2,
      completed: 6,
      on_hold: 1,
    },
    staleRequirements: [
      {
        id: "stale-1",
        number: 12,
        title: "订单导出加 CSV",
        status: "in_development",
        staleDays: 5,
        level: "warning",
        lastUpdatedBy: { id: "u2", displayName: "陈思远" },
        updatedAt: "2026-11-28T10:00:00.000Z",
      },
    ],
    staleTotal: 1,
    transitions: [
      { date: "2026-12-01", count: 2, byStatus: { in_development: 2 } },
      { date: "2026-12-02", count: 4, byStatus: { in_testing: 2, completed: 2 } },
      { date: "2026-12-03", count: 3, byStatus: { completed: 3 } },
    ],
  };
}

function sampleEntry(patch: Partial<TrialEntryDto> = {}): TrialEntryDto {
  return {
    id: "e1",
    agentId: "codex",
    agentName: "Codex",
    sessionId: "s1",
    path: "/data/worktrees/p1/trial-1/codex",
    branch: "suduo/REQ-12-codex",
    state: "completed",
    setupLog: null,
    error: null,
    finalMessage: "已完成 CSV 导出并补齐单测。",
    changedFiles: [{ path: "src/export.ts", kind: "update", additions: 42, deletions: 6 }],
    additions: 42,
    deletions: 6,
    tests: [{ command: "pnpm test", exitCode: 0 }],
    durationMs: 75_000,
    branchRemoved: false,
    pendingApprovals: 0,
    busy: false,
    adoptMode: null,
    adoptResult: null,
    cleanup: { worktree: true, branch: "delete-unmerged", gitSaid: null },
    ...patch,
  };
}

function sampleTrial(patch: Partial<TrialDto> = {}): TrialDto {
  return {
    id: "t1",
    projectId: "l1",
    remoteProjectId: "p1",
    remoteRequirementId: "req-12",
    requirementLabel: "REQ-12 订单导出",
    task: "实现订单导出 CSV 并补充单元测试",
    baseCommit: "abcdef1234567890",
    baseBranch: "main",
    setupCommand: "pnpm install",
    status: "active",
    adoptedEntryId: null,
    adoptMode: null,
    adoptResult: null,
    entries: [
      sampleEntry(),
      sampleEntry({
        id: "e2",
        agentId: "claude-code",
        agentName: "Claude Code",
        sessionId: "s2",
        branch: "suduo/REQ-12-claude",
        state: "running",
        finalMessage: null,
        changedFiles: [],
        additions: 0,
        deletions: 0,
        tests: [],
        durationMs: null,
      }),
    ],
    createdAt: Date.now() - 120_000,
    updatedAt: Date.now() - 10_000,
    ...patch,
  };
}

async function settle(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function renderApp(path: string): Promise<HTMLDivElement> {
  window.history.replaceState({}, "", path);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<AppRoot />);
  });
  await settle();
  return container;
}

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
  localStorage.clear();
});

describe("概览：手机档单栏卡片与顶部范围切换", () => {
  it("手机档：范围切换在顶部，切换 30 天重取统计并更新地址；图表容器防横向溢出", async () => {
    stubViewportWidth(393);
    stubShell();
    const statsSpy = vi.spyOn(api, "getProjectStats").mockResolvedValue(sampleStats());
    vi.spyOn(api, "listRequirementsAudit").mockResolvedValue({ items: [], nextCursor: null });

    const node = await renderApp("/p/p1/overview");

    // 范围切换在页面顶部，不在流转趋势区块内
    const mobileRange = node.querySelector('[data-testid="overview-mobile-range"]');
    const statusFunnel = node.querySelector('[data-testid="overview-status-funnel"]');
    expect(mobileRange).not.toBeNull();
    expect(statusFunnel).not.toBeNull();
    expect(Boolean(mobileRange!.compareDocumentPosition(statusFunnel!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    const tabs = [...node.querySelectorAll<HTMLButtonElement>('[data-testid="overview-range-tab"]')];
    expect(tabs.map((tab) => tab.textContent)).toEqual(["7 天", "30 天"]);
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    expect(tabs[0]?.className).toContain("min-h-11");

    // 图表容器防横向溢出
    const chartBox = node.querySelector('[data-testid="overview-transition-chart"]');
    expect(chartBox?.className).toContain("overflow-hidden");

    // 点击切换到 30 天
    await act(async () => {
      tabs[1]!.click();
    });
    await settle();

    expect(window.location.search).toBe("?range=30d");
    expect(statsSpy).toHaveBeenCalledWith("p1", expect.objectContaining({ window: "30d" }));
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
  });

  it("电脑档：不渲染顶部手机范围条，保留原标题与趋势区内的范围切换", async () => {
    stubViewportWidth(1440);
    stubShell();
    vi.spyOn(api, "getProjectStats").mockResolvedValue(sampleStats());
    vi.spyOn(api, "listRequirementsAudit").mockResolvedValue({ items: [], nextCursor: null });

    const node = await renderApp("/p/p1/overview");

    expect(node.querySelector('[data-testid="overview-mobile-range"]')).toBeNull();
    expect(node.querySelector("h1")?.textContent).toBe("概览");
    const trendSection = node.querySelector('section[aria-label="流转趋势"]');
    expect(trendSection?.querySelector('[aria-label="时间范围"]')).not.toBeNull();
  });
});

describe("试做：手机档顶部标签切换版本、底部「采用这一版」与「⋯」菜单", () => {
  it("手机档：顶部标签一次只看一个版本，底部固定栏显示「采用这一版」，其余操作收进顶栏「⋯」", async () => {
    stubViewportWidth(393);
    stubShell();
    vi.spyOn(api, "getTrial").mockResolvedValue(sampleTrial());
    vi.spyOn(api, "trialRepo").mockResolvedValue({ isGitRepo: true, dirty: false, branch: "main" });

    const node = await renderApp("/trials/t1");

    // 顶部版本切换标签
    const tabs = [...node.querySelectorAll<HTMLButtonElement>('[data-testid="trial-version-tab"]')];
    expect(tabs).toHaveLength(2);
    expect(tabs[0]?.textContent).toContain("版本 1 · Codex");
    expect(tabs[1]?.textContent).toContain("版本 2 · Claude Code");
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");

    // 一次只渲染当前选中的 1 个版本
    const entries = node.querySelectorAll('[data-testid="trial-entry"]');
    expect(entries).toHaveLength(1);
    expect(entries[0]?.getAttribute("data-agent-id")).toBe("codex");

    // 「采用这一版」在底部固定操作栏（不在版本卡片内部）
    const mobileBar = node.querySelector('[data-testid="trial-mobile-bar"]');
    expect(mobileBar).not.toBeNull();
    const adoptButton = mobileBar?.querySelector<HTMLButtonElement>('[data-testid="trial-adopt"]');
    expect(adoptButton).not.toBeNull();
    expect(adoptButton?.className).toContain("min-h-11");
    expect(entries[0]?.querySelector('[data-testid="trial-adopt"]')).toBeNull();
    expect(entries[0]?.querySelector('[data-testid="trial-open"]')).toBeNull();
    expect(node.querySelector('[data-testid="trial-cleanup"]')).toBeNull();

    // 顶栏「⋯」菜单收起「打开会话」「清理工作目录」
    const moreBtn = node.querySelector<HTMLButtonElement>('[data-testid="mobile-topbar-more"]');
    expect(moreBtn).not.toBeNull();

    // 点「采用这一版」打开采用弹窗
    await act(async () => {
      adoptButton!.click();
    });
    await settle();
    expect(document.querySelector('[data-testid="trial-adopt-dialog"]')).not.toBeNull();
    // 关掉弹窗
    const cancelBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="trial-adopt-dialog"] button')].find(
      (btn) => btn.textContent?.trim() === "取消",
    );
    await act(async () => {
      cancelBtn?.click();
    });
    await settle();

    // 切换到运行中的版本 2：只看版本 2，底部采用栏隐藏
    await act(async () => {
      tabs[1]!.click();
    });
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
    const afterSwitch = node.querySelectorAll('[data-testid="trial-entry"]');
    expect(afterSwitch).toHaveLength(1);
    expect(afterSwitch[0]?.getAttribute("data-agent-id")).toBe("claude-code");
    expect(node.querySelector('[data-testid="trial-mobile-bar"]')).toBeNull();
  });

  it("电脑档：各版本并排渲染，无顶部标签与底部固定栏，清理与采用按钮保持原位", async () => {
    stubViewportWidth(1440);
    stubShell();
    vi.spyOn(api, "getTrial").mockResolvedValue(sampleTrial());

    const node = await renderApp("/trials/t1");

    expect(node.querySelector('[data-testid="trial-version-tabs"]')).toBeNull();
    expect(node.querySelector('[data-testid="trial-mobile-bar"]')).toBeNull();
    expect(node.querySelectorAll('[data-testid="trial-entry"]')).toHaveLength(2);
    expect(node.querySelector('[data-testid="trial-cleanup"]')).not.toBeNull();
    expect(node.querySelectorAll('[data-testid="trial-adopt"]')).toHaveLength(1);
  });
});
