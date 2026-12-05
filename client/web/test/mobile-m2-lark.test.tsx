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
  useSearch,
} from "@tanstack/react-router";
import type { LarkBoardDto, LarkConnectionDto, LarkRecordDto } from "@suduo/client-contracts";
import type { ProjectExternalBoardDto } from "@suduo/cloud-contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PageChromeProvider } from "../src/app/shell/mobile/page-chrome.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { LocaleBoundary } from "../src/i18n/provider.js";
import { DESKTOP_QUERY, PHONE_QUERY } from "../src/ui/layout-tier.js";

const apiMocks = vi.hoisted(() => ({
  requirementsSettings: vi.fn(),
  testRequirementsSettings: vi.fn(),
  externalBoard: vi.fn(),
  larkConnection: vi.fn(),
  larkBoard: vi.fn(),
  externalItems: vi.fn(),
  larkRecord: vi.fn(),
  larkRecordComments: vi.fn(),
  externalItemActivity: vi.fn(),
  listAllSessions: vi.fn(),
  listProjectRooms: vi.fn(),
  listRequirementsMappings: vi.fn(),
  listRequirementsSessions: vi.fn(),
  inspectLocalDir: vi.fn(),
  getProjectKnowledge: vi.fn(),
  listExternalSharedItems: vi.fn(),
  listExternalAiActivity: vi.fn(),
  listLocalAgents: vi.fn(),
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

vi.mock("../src/features/rooms/sections/LarkRooms.js", () => ({
  LarkRoomButton: () => null,
  LarkRooms: () => <div data-testid="lark-rooms-stub" />,
}));

const { LarkRequirementsPage } = await import("../src/features/lark/board/LarkRequirementsPage.js");
const { LarkDetailPage, validateLarkDetailSearch } = await import("../src/features/lark/board/LarkDetailPage.js");
const { validateLarkBoardSearch } = await import("../src/features/lark/board/model.js");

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

const USER = { id: "u-1", displayName: "小苏" };
const TABLE_URL = "https://acme.larksuite.com/base/bascnBase1?table=tblReq";

const CONFIG: ProjectExternalBoardDto = {
  id: "board-1",
  projectId: "proj-1",
  source: "lark",
  site: "lark",
  baseToken: "bascnBase1",
  tableId: "tblReq",
  viewId: null,
  url: TABLE_URL,
  tableName: "迭代需求表",
  fieldMapping: {
    title: "fldTitle",
    column: "fldStatus",
    priority: "fldPri",
    assignee: "fldOwner",
    tags: ["fldModule"],
    links: ["fldDoc"],
    sections: ["fldProgress"],
  },
  createdBy: USER,
  updatedBy: USER,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

const CONNECTION: LarkConnectionDto = {
  kind: "signed_in",
  app: { site: "lark", appId: "cli_x", appIdMasked: "cli_x", secretSet: true, consoleUrl: "https://open.larksuite.com" },
  user: { name: "小苏", avatarUrl: null, openId: "ou_1", tenantKey: null },
  authorizedAt: 1,
  accessExpiresAt: 2,
  refreshExpiresAt: 3,
  grantedScopes: [],
  missingScopes: [],
  reason: null,
  reloginSince: null,
  pendingLogin: null,
  proxyNote: null,
  saveFailed: false,
};

const BOARD: LarkBoardDto = {
  source: { site: "lark", baseToken: "bascnBase1", tableId: "tblReq", tableName: "迭代需求表", url: TABLE_URL, configuredViewId: null, viewId: null },
  mapping: CONFIG.fieldMapping,
  columns: [
    { key: "opt:开发中", name: "开发中", color: 5 },
    { key: "opt:测试中", name: "测试中", color: 3 },
  ],
  fields: [
    { id: "fldPri", name: "优先级", type: 3, options: [{ name: "P0", color: 0 }, { name: "P1", color: 1 }] },
  ],
  views: [{ id: "vewAll", name: "默认视图", type: "grid" }],
  assigneeKind: "people",
  records: [
    {
      recordId: "rec-1",
      title: "支付对账自动化",
      column: "opt:开发中",
      priority: { name: "P0", color: 0 },
      assignee: ["陈思远"],
      tags: [{ name: "结算", color: 2 }],
    },
    {
      recordId: "rec-2",
      title: "退款消息通知",
      column: "opt:测试中",
      priority: { name: "P1", color: 1 },
      assignee: ["小苏"],
      tags: [],
    },
  ],
  fetchedAt: Date.now(),
  truncated: false,
  mappingIssues: [],
  viewMissing: null,
};

const RECORD_DETAIL: LarkRecordDto = {
  recordId: "rec-1",
  baseToken: "bascnBase1",
  tableId: "tblReq",
  fromCurrentTable: true,
  title: "支付对账自动化",
  column: { name: "开发中", color: 5 },
  priority: { name: "P0", color: 0 },
  assignee: ["陈思远"],
  assigneeKind: "people",
  tags: [{ name: "结算", color: 2 }],
  links: [],
  sections: [{ fieldId: "fldProgress", name: "进展", text: "已完成对账脚本开发" }],
  fields: [],
  sharedUrl: `${TABLE_URL}&record=rec-1`,
  externalItem: null,
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function renderLark(initialUrl: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rootRoute = createRootRoute({
    component: () => (
      <TooltipProvider>
        <PageChromeProvider>
          <Outlet />
        </PageChromeProvider>
      </TooltipProvider>
    ),
  });
  const boardRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/requirements",
    validateSearch: validateLarkBoardSearch,
    component: function BoardRoute() {
      const { projectId } = useParams({ strict: false }) as { projectId: string };
      return <LarkRequirementsPage projectId={projectId} config={CONFIG} />;
    },
  });
  const detailRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/requirements/lark/$recordId",
    validateSearch: validateLarkDetailSearch,
    component: function DetailRoute() {
      const { projectId, recordId } = useParams({ strict: false }) as { projectId: string; recordId: string };
      const search = useSearch({ strict: false });
      return <LarkDetailPage projectId={projectId} recordId={recordId} search={search} />;
    },
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([boardRoute, detailRoute]),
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
  return { router };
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
  apiMocks.requirementsSettings.mockResolvedValue({ configured: true, baseUrl: "http://cloud.test", session: { user: USER } });
  apiMocks.testRequirementsSettings.mockResolvedValue({ baseUrl: "http://cloud.test", reachable: true, message: "", version: "0.18.0", features: ["external_board_v1"] });
  apiMocks.externalBoard.mockResolvedValue({ board: CONFIG });
  apiMocks.larkConnection.mockResolvedValue(CONNECTION);
  apiMocks.larkBoard.mockResolvedValue(BOARD);
  apiMocks.externalItems.mockResolvedValue({ items: [] });
  apiMocks.larkRecord.mockResolvedValue(RECORD_DETAIL);
  apiMocks.larkRecordComments.mockResolvedValue({ items: [], truncated: false, unattributedCount: 0, namesAvailable: true });
  apiMocks.externalItemActivity.mockResolvedValue({ items: [], nextCursor: null });
  apiMocks.listAllSessions.mockResolvedValue({ items: [], nextCursor: null });
  apiMocks.listProjectRooms.mockResolvedValue({ items: [] });
  apiMocks.listRequirementsMappings.mockResolvedValue({ items: [] });
  apiMocks.listRequirementsSessions.mockResolvedValue({ items: [] });
  apiMocks.getProjectKnowledge.mockResolvedValue({ docs: [] });
  apiMocks.listExternalSharedItems.mockResolvedValue({ items: [] });
  apiMocks.listExternalAiActivity.mockResolvedValue({ items: [] });
  apiMocks.listLocalAgents.mockResolvedValue({ agents: [], defaultAgentId: null });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("M2 Lark 看板与详情（手机档只读）", () => {
  it("Lark 看板手机档强制列表视图、不改存储偏好、无编辑入口、点行进单栏详情且不出速览", async () => {
    window.localStorage.setItem("suduo.requirements.view", "board");
    stubViewport(393);

    const { router } = await renderLark("/p/proj-1/requirements?board=lark");

    expect(document.querySelector('[data-testid="lark-list"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="lark-board"]')).toBeNull();
    expect(document.querySelector('[data-testid="lark-view-switch"]')).toBeNull();
    expect(window.localStorage.getItem("suduo.requirements.view")).toBe("board");

    // 只读：没有新建、编辑或行操作菜单入口
    expect(document.querySelector('[data-testid="lark-create"]')).toBeNull();
    expect(document.querySelector('[data-testid="requirement-row-more"]')).toBeNull();

    // 分列标签可切换
    const colTabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="lark-column-tab"]'));
    expect(colTabs.find((tab) => tab.dataset["column"] === "all")?.textContent).toContain("2");
    const devTab = colTabs.find((tab) => tab.dataset["column"] === "opt:开发中")!;
    await act(async () => devTab.click());
    await settle();
    expect(document.querySelectorAll('[data-testid="lark-row"]')).toHaveLength(1);

    // 点行直接进 Lark 详情，不出速览
    const row = document.querySelector<HTMLButtonElement>('[data-lark-record-id="rec-1"]')!;
    await act(async () => row.click());
    await settle();

    expect(router.state.location.pathname).toBe("/p/proj-1/requirements/lark/rec-1");
    expect(document.querySelector('[data-testid="lark-peek"]')).toBeNull();
    expect(document.querySelector('[data-testid="lark-detail"]')).not.toBeNull();
  });

  it("Lark 详情手机档单栏只读，不出现任何编辑或评论输入入口", async () => {
    stubViewport(393);
    await renderLark("/p/proj-1/requirements/lark/rec-1");

    expect(document.querySelector('[data-testid="lark-detail"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="lark-record-title"]')?.textContent).toBe("支付对账自动化");
    expect(document.querySelector('[data-testid="lark-detail-rail"]')).toBeNull();

    // 严格只读：不出现任何编辑或写评论入口
    expect(document.querySelector('[data-testid="mobile-edit-title"]')).toBeNull();
    expect(document.querySelector('[data-testid="mobile-edit-description"]')).toBeNull();
    expect(document.querySelector('[data-testid="mobile-properties-summary"]')).toBeNull();
    expect(document.querySelector('[data-testid="mobile-write-comment"]')).toBeNull();
    expect(document.querySelector("#comment-composer")).toBeNull();
  });

  it("电脑档 Lark 看板保持原看板视图与切换控件不变", async () => {
    window.localStorage.setItem("suduo.requirements.view", "board");
    stubViewport(1440, false);

    await renderLark("/p/proj-1/requirements?board=lark");

    expect(document.querySelector('[data-testid="lark-board"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="lark-view-switch"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="lark-mobile-column-tabs"]')).toBeNull();
  });
});

describe("手机端对等修复 F4：Lark 看板", () => {
  it("手机上能搜索 Lark 记录，按标题过滤", async () => {
    stubViewport(393);
    await renderLark("/p/proj-1/requirements?board=lark");
    const input = document.querySelector<HTMLInputElement>('[data-testid="lark-mobile-search"]');
    expect(input).not.toBeNull();
    expect(document.querySelectorAll('[data-testid="lark-row"]')).toHaveLength(2);
    const keyword = "退款";
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, keyword);
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
    const rows = Array.from(document.querySelectorAll('[data-testid="lark-row"]'));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("退款消息通知");
  });

  it("带 ?lark= 的分享链接在手机上直接换成 Lark 详情", async () => {
    stubViewport(393);
    const { router } = await renderLark("/p/proj-1/requirements?board=lark&lark=rec-1");
    await settle();
    expect(router.state.location.pathname).toBe("/p/proj-1/requirements/lark/rec-1");
  });
});

