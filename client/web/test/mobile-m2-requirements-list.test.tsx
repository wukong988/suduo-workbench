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
import type { RequirementListItemDto } from "@suduo/client-contracts";
import type { RequirementStatus } from "@suduo/cloud-contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PageChromeProvider, useCurrentPageChrome } from "../src/app/shell/mobile/page-chrome.js";
import { LocaleBoundary } from "../src/i18n/provider.js";
import { DESKTOP_QUERY, PHONE_QUERY } from "../src/ui/layout-tier.js";

const apiMocks = vi.hoisted(() => ({
  requirementsSettings: vi.fn(),
  testRequirementsSettings: vi.fn(),
  listRequirementsProjects: vi.fn(),
  listRequirements: vi.fn(),
  getRequirement: vi.fn(),
  getRequirementByNumber: vi.fn(),
  updateRequirement: vi.fn(),
  createRequirement: vi.fn(),
  listProjectMembers: vi.fn(),
  listUsers: vi.fn(),
  externalBoard: vi.fn(),
}));

const launchMock = vi.hoisted(() => vi.fn());

vi.mock("../src/api/client.js", () => ({
  api: apiMocks,
  REQUIREMENT_ATTACHMENT_MAX_BYTES: 314_572_800,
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

vi.mock("../src/app/shell/SessionLauncher.js", () => ({
  useSessionLauncher: () => ({ launch: launchMock, launching: false }),
}));

const { RequirementsPage, validateRequirementsSearch } = await import(
  "../src/features/requirements/RequirementsPage.js"
);
const { CreateRequirementDialog } = await import(
  "../src/features/requirements/components/CreateRequirementDialog.js"
);

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

function stubViewport(width: number, touch = width <= 767) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    matches:
      query === PHONE_QUERY
        ? width <= 767
        : query === DESKTOP_QUERY
          ? width >= 1280
          : query === "(hover: none) and (pointer: coarse)"
            ? touch
            : false,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => true,
  }));
}

const ME = { id: "u-me", displayName: "小苏" };
const ALICE = { id: "u-alice", displayName: "陈思远" };

function makeReq(patch: Partial<RequirementListItemDto> & { id: string; number: number; title: string; status: RequirementStatus }): RequirementListItemDto {
  return {
    projectId: "proj-1",
    summary: "",
    priority: "high",
    assignee: ALICE,
    commentCount: 1,
    attachmentCount: 0,
    localSessionCount: 2,
    createdBy: ALICE,
    updatedBy: ALICE,
    createdAt: "2026-12-01T08:00:00.000Z",
    updatedAt: "2026-12-03T08:00:00.000Z",
    version: 1,
    ...patch,
  };
}

const REQ_DEV_1 = makeReq({ id: "req-12", number: 12, title: "订单导出加 CSV", status: "in_development", priority: "high", assignee: ALICE, localSessionCount: 2 });
const REQ_DEV_2 = makeReq({ id: "req-11", number: 11, title: "退款单批量对账汇总", status: "in_development", priority: "medium", assignee: ME, localSessionCount: 1 });
const REQ_TODO_1 = makeReq({ id: "req-15", number: 15, title: "消息中心未读角标", status: "ready_for_development", priority: "low", assignee: ME, localSessionCount: 0 });

const ALL_REQS = [REQ_DEV_1, REQ_DEV_2, REQ_TODO_1];

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function typeInto(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function ChromeProbe() {
  const chrome = useCurrentPageChrome();
  const action =
    chrome?.primaryAction !== undefined &&
    chrome.primaryAction !== null &&
    typeof chrome.primaryAction === "object" &&
    "onClick" in chrome.primaryAction
      ? chrome.primaryAction
      : null;
  return (
    <div data-testid="chrome-probe" data-title={chrome?.title ?? ""}>
      {action === null ? null : (
        <button type="button" data-testid="chrome-primary-action" aria-label={action.label} onClick={action.onClick}>
          {action.label}
        </button>
      )}
    </div>
  );
}

async function renderRequirements(initialUrl = "/p/proj-1/requirements") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rootRoute = createRootRoute({
    component: () => (
      <PageChromeProvider>
        <ChromeProbe />
        <Outlet />
      </PageChromeProvider>
    ),
  });
  const listRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/requirements",
    validateSearch: validateRequirementsSearch,
    component: function ListRoute() {
      const { projectId } = useParams({ strict: false }) as { projectId: string };
      return <RequirementsPage projectId={projectId} />;
    },
  });
  const detailRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/requirements/$number",
    component: function DetailStub() {
      const { number } = useParams({ strict: false }) as { number: string };
      return <div data-testid="detail-route-stub">REQ-{number}</div>;
    },
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([listRoute, detailRoute]),
    history: createMemoryHistory({ initialEntries: [initialUrl] }),
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <LocaleBoundary>
          <RouterProvider router={router} />
        </LocaleBoundary>
      </QueryClientProvider>,
    );
  });
  await settle();
  return { router, queryClient };
}

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  window.localStorage.clear();
  apiMocks.requirementsSettings.mockResolvedValue({
    configured: true,
    baseUrl: "http://cloud.test",
    session: { user: ME },
  });
  apiMocks.testRequirementsSettings.mockResolvedValue({
    baseUrl: "http://cloud.test",
    reachable: true,
    message: "",
    version: "0.18.0",
    features: ["requirement_priority", "comment_files"],
  });
  apiMocks.listRequirementsProjects.mockResolvedValue({
    items: [{ id: "proj-1", name: "订单中心" }],
    nextCursor: null,
  });
  apiMocks.externalBoard.mockResolvedValue({ board: null });
  apiMocks.listProjectMembers.mockResolvedValue({
    items: [
      { userId: ME.id, displayName: ME.displayName, loginName: "sue", role: "admin" },
      { userId: ALICE.id, displayName: ALICE.displayName, loginName: "alice", role: "member" },
    ],
  });
  apiMocks.listUsers.mockResolvedValue({ items: [ME, ALICE] });
  apiMocks.listRequirements.mockImplementation((_projectId: string, params: { status?: RequirementStatus; assignee?: string; priority?: string }) => {
    const items = ALL_REQS.filter((item) => {
      if (params.status !== undefined && item.status !== params.status) return false;
      if (params.assignee === "me" && item.assignee?.id !== ME.id) return false;
      if (params.assignee === "none" && item.assignee !== null) return false;
      if (params.priority !== undefined) {
        const set = params.priority.split(",");
        if (!set.includes(item.priority ?? "none")) return false;
      }
      return true;
    });
    return Promise.resolve({ items, nextCursor: null });
  });
  apiMocks.updateRequirement.mockImplementation((id: string, patch: Partial<RequirementListItemDto>) => {
    const existing = ALL_REQS.find((item) => item.id === id) ?? REQ_DEV_1;
    return Promise.resolve({ ...existing, ...patch, version: existing.version + 1 });
  });
  apiMocks.createRequirement.mockResolvedValue(
    makeReq({ id: "req-99", number: 99, title: "手机新建需求", status: "in_development", priority: "high", assignee: ME }),
  );
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("M2 需求列表与新建（手机档）", () => {
  it("手机档强制列表视图且不改存储的视图偏好，不显示看板切换，顶栏登记「＋」新建", async () => {
    window.localStorage.setItem("suduo.requirements.view", "board");
    stubViewport(393);

    await renderRequirements();

    expect(document.querySelector('[data-testid="requirements-list"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="requirements-board"]')).toBeNull();
    expect(document.querySelector('[data-testid="requirements-view-switch"]')).toBeNull();
    // 电脑端存下的 board 视图偏好原样保留
    expect(window.localStorage.getItem("suduo.requirements.view")).toBe("board");
    // 顶栏登记了「＋」主操作
    expect(document.querySelector('[data-testid="chrome-primary-action"]')).not.toBeNull();
  });

  it("顶部状态标签带数量并可切换筛选", async () => {
    stubViewport(393);
    await renderRequirements();

    const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="requirements-status-tab"]'));
    const allTab = tabs.find((tab) => tab.dataset["status"] === "all")!;
    const devTab = tabs.find((tab) => tab.dataset["status"] === "in_development")!;
    const todoTab = tabs.find((tab) => tab.dataset["status"] === "ready_for_development")!;

    expect(allTab.textContent).toContain("全部");
    expect(allTab.textContent).toContain("3");
    expect(devTab.textContent).toContain("开发中");
    expect(devTab.textContent).toContain("2");
    expect(todoTab.textContent).toContain("待开发");
    expect(todoTab.textContent).toContain("1");

    // 切到「开发中」只显示开发中的 2 条
    await act(async () => devTab.click());
    await settle();
    const visibleRows = Array.from(document.querySelectorAll('[data-testid="requirement-row"]'));
    expect(visibleRows).toHaveLength(2);
    expect(visibleRows.map((row) => row.getAttribute("data-requirement-id"))).toEqual(["req-12", "req-11"]);
  });

  it("筛选行点击弹出底部面板并应用筛选", async () => {
    stubViewport(393);
    await renderRequirements();

    const assigneeChip = document.querySelector<HTMLButtonElement>('[data-testid="requirements-mobile-assignee-filter"]')!;
    await act(async () => assigneeChip.click());
    await settle();

    const sheet = document.querySelector('[data-slot="adaptive-menu-sheet"]');
    expect(sheet).not.toBeNull();
    const mineItem = Array.from(sheet!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((el) =>
      el.textContent?.includes("我负责的"),
    )!;
    await act(async () => mineItem.click());
    await settle();

    // 选「我负责的」后列表过滤为 ME 负责的 2 条（按状态顺序：待开发在前，开发中在后）
    const rows = Array.from(document.querySelectorAll('[data-testid="requirement-row"]'));
    expect(rows.map((row) => row.getAttribute("data-requirement-id"))).toEqual(["req-15", "req-11"]);
  });

  it("点行直接进详情，不显示速览（RequirementPeek）", async () => {
    stubViewport(393);
    const { router } = await renderRequirements();

    const row = document.querySelector<HTMLButtonElement>('[data-requirement-id="req-12"]')!;
    await act(async () => row.click());
    await settle();

    expect(router.state.location.pathname).toBe("/p/proj-1/requirements/12");
    expect(document.querySelector('[data-testid="detail-route-stub"]')?.textContent).toBe("REQ-12");
    expect(document.querySelector('[data-testid="requirement-peek"]')).toBeNull();
  });

  it("行尾「…」与长按 500ms 打开同一操作面板，状态下一级面板可修改状态", async () => {
    stubViewport(393, true);
    await renderRequirements();

    // 1. 先点行尾「…」打开菜单并进入状态下一级面板改状态
    const moreBtn = document.querySelector<HTMLButtonElement>('[data-requirement-id="req-12"]')!
      .parentElement!.querySelector<HTMLButtonElement>('[data-testid="requirement-row-more"]')!;
    await act(async () => moreBtn.click());
    await settle();
    expect(document.querySelector('[data-slot="adaptive-menu-sheet"]')).not.toBeNull();

    const statusSubTrigger = document.querySelector<HTMLButtonElement>('[data-testid="requirement-action-status"]')!;
    await act(async () => statusSubTrigger.click());
    await settle();
    expect(document.querySelector('[data-testid="adaptive-menu-sub-back"]')).not.toBeNull();

    const testingItem = document.querySelector<HTMLElement>('[data-status-option="in_testing"]')!;
    await act(async () => testingItem.click());
    await settle();
    expect(apiMocks.updateRequirement).toHaveBeenCalledWith("req-12", { status: "in_testing" });

    // 2. 长按同一行 500ms 打开同一菜单（不跳详情）
    vi.useFakeTimers();
    const row = document.querySelector<HTMLButtonElement>('[data-requirement-id="req-12"]')!;
    await act(async () => {
      row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 10, clientY: 10, pointerId: 1 }));
      vi.advanceTimersByTime(500);
    });
    expect(document.querySelector('[data-slot="adaptive-menu-sheet"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="requirement-action-status"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="requirement-action-start-session"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="requirement-action-copy-code"]')).not.toBeNull();
  });

  it("CreateRequirementDialog 手机档渲染全屏底部面板、输入框 16px 并提交创建", async () => {
    stubViewport(393);
    const onOpenChange = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <QueryClientProvider client={client}>
          <LocaleBoundary>
            <CreateRequirementDialog
              open
              onOpenChange={onOpenChange}
              projectId="proj-1"
              projectName="订单中心"
              initialStatus="in_development"
              currentUser={ME}
              onView={() => undefined}
            />
          </LocaleBoundary>
        </QueryClientProvider>,
      );
    });
    await settle();

    const sheet = document.querySelector('[data-slot="bottom-sheet-content"]');
    expect(sheet).not.toBeNull();
    expect(sheet?.getAttribute("data-sheet-size")).toBe("full");

    const summaryInput = document.querySelector<HTMLTextAreaElement>("#new-requirement-summary")!;
    expect(summaryInput.className).toContain("text-[16px]");

    const titleInput = document.querySelector<HTMLInputElement>("#new-requirement-title")!;
    await act(async () => {
      typeInto(titleInput, "手机新建需求");
      typeInto(summaryInput, "补充移动端验收标准");
    });

    const submitBtn = document.querySelector<HTMLButtonElement>('[data-testid="mobile-create-requirement-submit"]')!;
    await act(async () => submitBtn.click());
    await settle();

    expect(apiMocks.createRequirement).toHaveBeenCalledWith("proj-1", {
      title: "手机新建需求",
      summary: "补充移动端验收标准",
      status: "in_development",
      assigneeId: ME.id,
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("电脑档保持原看板视图、视图切换与对话框渲染不变", async () => {
    window.localStorage.setItem("suduo.requirements.view", "board");
    stubViewport(1440, false);

    await renderRequirements();

    expect(document.querySelector('[data-testid="requirements-view-switch"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="create-requirement"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="requirements-mobile-status-tabs"]')).toBeNull();
  });
});

describe("手机端对等修复 F4：需求列表", () => {
  it("手机上有页内搜索，输入后写进 ?q= 并按关键词查", async () => {
    stubViewport(393);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { router } = await renderRequirements();
    const input = document.querySelector<HTMLInputElement>('[data-testid="requirements-mobile-search"]');
    expect(input).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "导出");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    await settle();
    expect((router.state.location.search as { q?: string }).q).toBe("导出");
    expect(apiMocks.listRequirements.mock.calls.some((call) => JSON.stringify(call[1]).includes("导出"))).toBe(true);
  });

  it("UI 走查：更新时间写在第二行右侧；没有附件和评论的行不再多占一行", async () => {
    stubViewport(393);
    apiMocks.listRequirements.mockImplementation((_projectId: string, params: { status?: RequirementStatus }) =>
      Promise.resolve({
        items: [
          makeReq({ id: "req-a", number: 21, title: "有评论的需求", status: "draft", commentCount: 2, attachmentCount: 1 }),
          makeReq({ id: "req-b", number: 22, title: "没有评论的需求", status: "draft", commentCount: 0, attachmentCount: 0 }),
        ].filter((item) => params.status === undefined || item.status === params.status),
        nextCursor: null,
      }),
    );
    await renderRequirements();
    await settle();
    const row = (id: string) => document.querySelector<HTMLElement>(`[data-testid="requirement-row"][data-requirement-id="${id}"]`)!;
    expect(row("req-a").querySelector('[data-testid="requirement-row-updated"]')).not.toBeNull();
    expect(row("req-a").querySelector('[data-testid="requirement-row-counts"]')?.textContent).toBe("12");
    expect(row("req-b").querySelector('[data-testid="requirement-row-updated"]')).not.toBeNull();
    expect(row("req-b").querySelector('[data-testid="requirement-row-counts"]')).toBeNull();
  });

  it("带 ?peek= 的分享链接在手机上直接换成详情页", async () => {
    stubViewport(393);
    const { router } = await renderRequirements("/p/proj-1/requirements?peek=12");
    await settle();
    expect(router.state.location.pathname).toBe("/p/proj-1/requirements/12");
    expect(document.querySelector('[data-testid="requirement-peek"]')).toBeNull();
  });
});

