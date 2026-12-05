// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  agentModels: vi.fn(),
  attention: vi.fn(),
  getSettings: vi.fn(),
  listLocalAgents: vi.fn(),
  listLocalAgentsDetected: vi.fn(),
  listAllSessions: vi.fn(),
  listProjectRooms: vi.fn(),
  listRequirements: vi.fn(),
  listRequirementsMappings: vi.fn(),
  listRequirementsMappingsVerified: vi.fn(),
  listRequirementsProjects: vi.fn(),
  listMcpServers: vi.fn(),
  larkConnection: vi.fn(),
  getMyWorkbench: vi.fn(),
  requirementsSettings: vi.fn(),
  schedulerStatus: vi.fn(),
}));

vi.mock("../src/api/client.js", () => ({
  api: apiMocks,
  ApiClientError: class ApiClientError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  },
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
  Toaster: () => null,
}));

import { AppRoot } from "../src/app/AppRoot.js";
import { backTargetOf, navigateMobileBack } from "../src/app/mobile-nav.js";
import { createQueryClient } from "../src/app/queries.js";
import { settingsSections } from "../src/features/settings/sections.js";
import { DESKTOP_QUERY, PHONE_QUERY } from "../src/ui/layout-tier.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

let root: Root | null = null;
let container: HTMLDivElement | null = null;

const user = { id: "u1", loginName: "sue", displayName: "小苏", createdAt: "2026-08-25T00:00:00.000Z" };
const project = {
  id: "p1",
  name: "订单中心",
  isArchived: false,
  createdBy: "u1",
  createdAt: "2026-08-25T00:00:00.000Z",
  updatedAt: "2026-08-25T00:00:00.000Z",
};

beforeEach(() => {
  window.localStorage.clear();
  if (typeof Element.prototype.scrollIntoView !== "function") {
    Element.prototype.scrollIntoView = () => undefined;
  }
  apiMocks.requirementsSettings.mockResolvedValue({
    configured: true,
    baseUrl: "http://127.0.0.1:4100",
    session: { user, expiresAt: "2099-01-01T00:00:00.000Z" },
    mappingCount: 1,
  });
  apiMocks.listRequirementsProjects.mockResolvedValue({ items: [project], nextCursor: null });
  apiMocks.listRequirementsMappings.mockResolvedValue({ items: [] });
  apiMocks.listRequirementsMappingsVerified.mockResolvedValue({ items: [] });
  apiMocks.listRequirements.mockResolvedValue({
    items: [
      {
        id: "r1",
        projectId: "p1",
        number: 12,
        title: "订单导出加 CSV",
        status: "in_development",
        priority: "high",
        assigneeId: "u1",
        assigneeName: "小苏",
        createdBy: { id: "u1", displayName: "小苏" },
        updatedBy: { id: "u1", displayName: "小苏" },
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-03T00:00:00.000Z",
        commentCount: 0,
        attachmentCount: 0,
        sessionCount: 1,
        unreadCommentCount: 0,
      },
    ],
    nextCursor: null,
  });
  apiMocks.listAllSessions.mockResolvedValue({
    items: [
      {
        id: "s1",
        projectId: "lp1",
        title: "订单导出加 CSV",
        state: "active",
        approvalMode: "ask",
        createdAt: 1,
        updatedAt: 2,
        lastActiveAt: 2,
        project: { id: "lp1", name: "订单中心", rootPath: "/tmp/p1", remoteProjectId: "p1" },
        requirement: { remoteRequirementId: "r1", number: 12, title: "订单导出加 CSV" },
        externalItem: null,
        kind: "normal",
        roomTask: null,
        preview: null,
        runStatus: { running: false, backgroundTaskCount: 0, pendingApprovals: 0, lastTurnOutcome: null },
      },
    ],
    nextCursor: null,
  });
  apiMocks.listProjectRooms.mockResolvedValue({
    items: [
      {
        id: "room-1",
        projectId: "p1",
        name: "订单中心讨论",
        kind: "project_default",
        archivedAt: null,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-03T00:00:00.000Z",
        lastMessageAt: "2026-12-03T00:00:00.000Z",
        lastMessagePreview: "CSV 需要 BOM 头",
        viewer: { unreadCount: 3, mentionCount: 1, lastReadAt: null },
      },
    ],
  });
  apiMocks.attention.mockResolvedValue({ items: [], count: 0 });
  apiMocks.getMyWorkbench.mockResolvedValue({
    actions: { status: "ok", items: [] },
    requirements: { status: "ok", items: [] },
  });
  apiMocks.listMcpServers.mockResolvedValue({ items: [] });
  apiMocks.larkConnection.mockResolvedValue({ kind: "unconfigured" });
  apiMocks.getSettings.mockResolvedValue({
    approvalMode: "ask",
    approvalModeLocked: false,
    maxApprovalMode: "full",
    codex: { configured: true },
  });
  apiMocks.listLocalAgents.mockResolvedValue({ items: [], defaultAgentId: "codex" });
  apiMocks.listLocalAgentsDetected.mockResolvedValue({ items: [], defaultAgentId: "codex" });
  apiMocks.agentModels.mockResolvedValue({ items: [], defaultModel: null });
  apiMocks.schedulerStatus.mockResolvedValue({ running: [], queued: [] });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

async function flush(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

describe("backTargetOf 与 navigateMobileBack", () => {
  it("覆盖全部一级与二级路由的上一级计算", () => {
    // 一级页面返回 null
    expect(backTargetOf({ pathname: "/my" })).toBeNull();
    expect(backTargetOf({ pathname: "/sessions" })).toBeNull();
    expect(backTargetOf({ pathname: "/p/p1/requirements" })).toBeNull();
    expect(backTargetOf({ pathname: "/p/p1/rooms" })).toBeNull();
    expect(backTargetOf({ pathname: "/p/p1/overview" })).toBeNull();
    expect(backTargetOf({ pathname: "/settings" })).toBeNull();

    // 会话、检查面板、文件查看器
    expect(backTargetOf({ pathname: "/sessions/s1" })).toBe("/sessions");
    expect(backTargetOf({ pathname: "/sessions/s1", search: { panel: "changes" } })).toBe("/sessions/s1");
    expect(
      backTargetOf({ pathname: "/sessions/s1", search: { panel: "changes", file: "src/app.ts", view: "diff" } }),
    ).toBe("/sessions/s1?panel=changes");
    expect(backTargetOf({ pathname: "/sessions/s1", searchStr: "?panel=files&file=README.md" })).toBe(
      "/sessions/s1?panel=files",
    );

    // 需求详情、描述编辑、Lark 详情
    expect(backTargetOf({ pathname: "/p/p1/requirements/12" })).toBe("/p/p1/requirements");
    expect(backTargetOf({ pathname: "/p/p1/requirements/12", search: { edit: "description" } })).toBe(
      "/p/p1/requirements/12",
    );
    expect(backTargetOf({ pathname: "/p/p1/requirements/lark/rec1" })).toBe("/p/p1/requirements?board=lark");

    // 房间、话题、运行详情
    expect(backTargetOf({ pathname: "/p/p1/rooms/r1" })).toBe("/p/p1/rooms");
    expect(backTargetOf({ pathname: "/p/p1/rooms/r1", search: { thread: "m1" } })).toBe("/p/p1/rooms/r1");
    // 运行详情回到它所在的话题（深链直接打开时也一样；手机端对等修复 F5）。
    expect(backTargetOf({ pathname: "/p/p1/rooms/r1", search: { thread: "m1", run: "run1" } })).toBe("/p/p1/rooms/r1?thread=m1");
    expect(backTargetOf({ pathname: "/p/p1/rooms/r1", search: { run: "run1" } })).toBe("/p/p1/rooms/r1");

    // 设置分组与 Agent 详情
    expect(backTargetOf({ pathname: "/settings/appearance" })).toBe("/settings");
    expect(backTargetOf({ pathname: "/settings/agents/codex" })).toBe("/settings/agents");

    // 试做与搜索
    expect(backTargetOf({ pathname: "/trials/t1" })).toBe("/sessions");
    expect(backTargetOf({ pathname: "/search" })).toBe("/my");
  });

  it("应用内有上一页时优先 history.back()，直达二级页时回退到上一级路径", () => {
    const goBack = vi.fn();
    const navigateTo = vi.fn();

    navigateMobileBack({
      location: { pathname: "/sessions/s1" },
      canGoBack: true,
      goBack,
      navigateTo,
    });
    expect(goBack).toHaveBeenCalledTimes(1);
    expect(navigateTo).not.toHaveBeenCalled();

    goBack.mockClear();
    navigateMobileBack({
      location: { pathname: "/sessions/s1" },
      canGoBack: false,
      goBack,
      navigateTo,
    });
    expect(goBack).not.toHaveBeenCalled();
    expect(navigateTo).toHaveBeenCalledWith("/sessions");
  });
});

describe("手机外壳、抽屉、/settings 列表页与 /search 全屏搜索页", () => {
  it("手机档渲染 MobileShell 与顶栏而不渲染侧栏图标栏，点 ☰ 打开导航抽屉", async () => {
    stubViewportWidth(393);
    window.history.replaceState(null, "", "/my");
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<AppRoot queryClient={createQueryClient()} />);
    });
    await flush();

    expect(document.querySelector('[data-testid="mobile-shell"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="mobile-topbar"]')).not.toBeNull();
    // 抽屉未打开时不渲染侧栏
    expect(document.querySelector('[data-testid="app-nav"]')).toBeNull();
    expect(document.querySelector('[data-testid="mobile-topbar-title"]')?.textContent).toContain("我的工作");

    // 点击 ☰ 打开抽屉，渲染复用展开形态的 Sidebar
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="mobile-topbar-menu"]')?.click();
    });
    await flush(2);
    expect(document.querySelector('[data-testid="mobile-nav-drawer"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="app-nav"]')).not.toBeNull();
  });

  it("点顶栏标题滚回顶部：盖着全屏覆层时跳过底层 inert 的列表，滚前景那一层（手机端对等修复 F5）", async () => {
    stubViewportWidth(393);
    window.history.replaceState(null, "", "/my");
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<AppRoot queryClient={createQueryClient()} />);
    });
    await flush();

    const main = document.getElementById("main-content")!;
    const layer = document.createElement("div");
    const below = document.createElement("div");
    below.setAttribute("inert", "");
    below.innerHTML = '<div class="overflow-y-auto" data-probe="below"></div>';
    const front = document.createElement("div");
    front.innerHTML = '<div class="overflow-y-auto" data-probe="front"></div>';
    layer.append(below, front);
    main.prepend(layer);
    const belowScroll = vi.fn();
    const frontScroll = vi.fn();
    main.querySelector<HTMLElement>('[data-probe="below"]')!.scrollTo = belowScroll;
    main.querySelector<HTMLElement>('[data-probe="front"]')!.scrollTo = frontScroll;

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="mobile-topbar-title"]')?.click();
    });
    expect(belowScroll).not.toHaveBeenCalled();
    expect(frontScroll).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
    layer.remove();
  });

  it("电脑档照旧渲染侧栏而不渲染 MobileShell", async () => {
    stubViewportWidth(1440);
    window.history.replaceState(null, "", "/my");
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<AppRoot queryClient={createQueryClient()} />);
    });
    await flush();

    expect(document.querySelector('[data-testid="mobile-shell"]')).toBeNull();
    expect(document.querySelector('[data-testid="app-nav"]')).not.toBeNull();
  });

  it("手机档 /settings 显示分组列表页，分组与电脑顺序一致；点一项进入对应分组页", async () => {
    stubViewportWidth(393);
    window.history.replaceState(null, "", "/settings");
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<AppRoot queryClient={createQueryClient()} />);
    });
    await flush();

    const list = document.querySelector('[data-testid="settings-mobile-list"]');
    expect(list).not.toBeNull();

    const expectedIds = settingsSections().map((s) => s.id);
    const renderedIds = [...document.querySelectorAll('[data-testid="settings-mobile-item"]')].map((node) =>
      node.getAttribute("data-section"),
    );
    expect(renderedIds).toEqual(expectedIds);

    // 点「外观」进入 /settings/appearance，顶栏出现返回按钮
    await act(async () => {
      document
        .querySelector<HTMLAnchorElement>('[data-testid="settings-mobile-item"][data-section="appearance"]')
        ?.click();
    });
    await flush();
    expect(window.location.pathname).toBe("/settings/appearance");
    expect(document.querySelector('[data-testid="mobile-topbar-back"]')).not.toBeNull();
  });

  it("手机档 /search 渲染全屏搜索页并展示会话、讨论、跳转与命令分组", async () => {
    stubViewportWidth(393);
    window.history.replaceState(null, "", "/search");
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<AppRoot queryClient={createQueryClient()} />);
    });
    await flush();

    expect(document.querySelector('[data-testid="mobile-search-page"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="mobile-search-input"]')).not.toBeNull();
    // 顶栏由搜索页自身接管
    expect(document.querySelector('[data-testid="mobile-topbar"]')).toBeNull();
    const pageText = document.querySelector('[data-testid="mobile-search-page"]')?.textContent ?? "";
    expect(pageText).toContain("订单导出加 CSV");
    expect(pageText).toContain("订单中心讨论");
    expect(pageText).toContain("跳转");
    expect(pageText).toContain("命令");
  });

  it("手机端对等修复 F6：/search 的讨论按 @ 我 > 未读排序并标 @；换主题这类原地命令执行完离开搜索页", async () => {
    stubViewportWidth(393);
    apiMocks.listProjectRooms.mockResolvedValue({
      items: [
        {
          id: "room-quiet",
          projectId: "p1",
          name: "安静的房间",
          kind: "requirement",
          archivedAt: null,
          createdAt: "2026-12-04T00:00:00.000Z",
          lastMessage: null,
          viewer: { unreadCount: 0, mentionCount: 0, lastReadAt: null },
        },
        {
          id: "room-1",
          projectId: "p1",
          name: "订单中心讨论",
          kind: "project_default",
          archivedAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
          lastMessage: null,
          viewer: { unreadCount: 3, mentionCount: 1, lastReadAt: null },
        },
      ],
    });
    window.history.replaceState(null, "", "/search");
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<AppRoot queryClient={createQueryClient()} />);
    });
    await flush();

    const page = document.querySelector('[data-testid="mobile-search-page"]')!;
    const text = page.textContent ?? "";
    expect(text.indexOf("订单中心讨论")).toBeLessThan(text.indexOf("安静的房间"));
    expect(page.querySelectorAll('[data-testid="search-room-mention"]')).toHaveLength(1);

    const light = [...page.querySelectorAll<HTMLElement>("[cmdk-item]")].find((item) => item.textContent?.includes("浅色"));
    expect(light).not.toBeUndefined();
    await act(async () => {
      light?.click();
    });
    await flush();
    expect(window.location.pathname).not.toBe("/search");
  });
});
