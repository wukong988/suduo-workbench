// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider, useParams, useSearch, type AnyRouter } from "@tanstack/react-router";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LarkBoardDto, LarkConnectionDto, LarkInspectDto, LarkRecordDto } from "@suduo/client-contracts";
import type { ExternalItemDto, ProjectExternalBoardDto, RequirementsEventDto } from "@suduo/cloud-contracts";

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
  larkInspect: vi.fn(),
  putExternalBoard: vi.fn(),
  disconnectExternalBoard: vi.fn(),
  startLarkLogin: vi.fn(),
  larkLoginStatus: vi.fn(),
  cancelLarkLogin: vi.fn(),
  listAllSessions: vi.fn(),
}));
const toastMocks = vi.hoisted(() => ({ toast: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() }));

vi.mock("../src/api/client.js", () => {
  class ApiClientError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
      readonly details?: Record<string, unknown>,
    ) {
      super(message);
    }
  }
  return { api: apiMocks, ApiClientError };
});
vi.mock("sonner", () => ({
  toast: Object.assign(toastMocks.toast, { success: toastMocks.success, error: toastMocks.error, warning: toastMocks.warning }),
  Toaster: () => null,
}));
// SuDuo 看板本身不在这里测（它的行为不变）：换成一个带同一个切换的占位页。
vi.mock("../src/features/requirements/RequirementsPage.js", async () => {
  const { BoardSourceSwitch } = await import("../src/features/lark/board/BoardSourceSwitch.js");
  return {
    RequirementsPage: ({ projectId }: { projectId: string }) => (
      <div data-testid="suduo-page">
        <BoardSourceSwitch projectId={projectId} />
      </div>
    ),
    validateRequirementsSearch: (search: Record<string, unknown>) => (search["view"] === "list" || search["view"] === "board" ? { view: search["view"] } : {}),
  };
});

import { ApiClientError } from "../src/api/client.js";
import { parseRequirementsEvent } from "../src/components/requirements-v2/requirements-events.js";
import { ConnectLarkBoardDialog } from "../src/features/lark/board/ConnectLarkBoardDialog.js";
import { LarkBoardSetting } from "../src/features/lark/board/LarkBoardSetting.js";
import { LarkDetailPage, validateLarkDetailSearch } from "../src/features/lark/board/LarkDetailPage.js";
import { larkChipClass, larkColor } from "../src/features/lark/board/lark-colors.js";
import { assigneeKindOf, boardChoiceKey, filterRecords, formatLarkDate, LARK_PRIORITY_NONE, previewRecord, updatedLabel, validateLarkBoardSearch } from "../src/features/lark/board/model.js";
import { larkBoardKeys } from "../src/features/lark/board/queries.js";
import { RequirementsBoardRoute } from "../src/features/lark/board/RequirementsBoardRoute.js";
import { BOARD_REFRESH_DELAY_MS, invalidateForEvent } from "../src/features/requirements/realtime.js";
import { applyLocalePreference } from "../src/i18n/locale.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { messagesFor } from "../src/i18n/messages/index.js";

/**
 * Lark 看板（需求看板接入 Lark X3；需求 4.2–4.4、11.2–11.4）：看板切换的显示与记忆、Lark 看板各状态、卡片、速览与详情（含旧表的行）、
 * 接入向导（识别 → 字段对应预览 → 接入）、推送失效、英文界面。
 */

const CJK = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const USER = { id: "user-1", displayName: "小苏" };
const TABLE_URL = "https://acme.larksuite.com/base/bascnBase1?table=tblReq";

function config(patch: Partial<ProjectExternalBoardDto> = {}): ProjectExternalBoardDto {
  return {
    id: "board-1",
    projectId: "proj-1",
    source: "lark",
    site: "lark",
    baseToken: "bascnBase1",
    tableId: "tblReq",
    viewId: null,
    url: TABLE_URL,
    tableName: "需求",
    fieldMapping: { title: "fldTitle", column: "fldStatus", priority: "fldPri", assignee: "fldOwner", tags: ["fldModule"], links: ["fldDoc"], sections: ["fldProgress"] },
    createdBy: USER,
    updatedBy: USER,
    createdAt: "2026-10-17T00:00:00.000Z",
    updatedAt: "2026-10-17T00:00:00.000Z",
    ...patch,
  };
}

function connection(patch: Partial<LarkConnectionDto> = {}): LarkConnectionDto {
  return {
    kind: "signed_in",
    app: { site: "lark", appId: "cli_x", appIdMasked: "cli_x", secretSet: true, consoleUrl: "https://open.larksuite.com/app/cli_x" },
    user: { name: "Sue", avatarUrl: null, openId: "ou_1", tenantKey: null },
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
    ...patch,
  };
}

function boardData(patch: Partial<LarkBoardDto> = {}): LarkBoardDto {
  return {
    source: { site: "lark", baseToken: "bascnBase1", tableId: "tblReq", tableName: "需求", url: TABLE_URL, configuredViewId: null, viewId: null },
    mapping: config().fieldMapping,
    columns: [
      { key: "opt:待办", name: "待办", color: 0 },
      { key: "opt:开发中", name: "开发中", color: 5 },
      { key: "empty", name: null, color: null },
    ],
    fields: [
      { id: "fldPri", name: "优先级", type: 3, uiType: "SingleSelect", isPrimary: false, options: [{ id: "p0", name: "P0", color: 11 }, { id: "p1", name: "P1", color: 12 }] },
    ],
    views: [
      { id: "vewAll", name: "全部", type: "grid" },
      { id: "vewDev", name: "开发中", type: "kanban" },
    ],
    records: [
      { recordId: "rec1", title: "注册流程简化", column: "opt:开发中", priority: { name: "P0", color: 11 }, assignee: ["小李"], tags: [{ name: "账号", color: 4 }], summary: "完成手机号登录改造" },
      { recordId: "rec2", title: "订单导出", column: "opt:待办", priority: null, assignee: [], tags: [], summary: "" },
      { recordId: "rec3", title: "", column: "empty", priority: { name: "P1", color: 12 }, assignee: ["产品-小王"], tags: [{ name: "订单", color: null }], summary: "" },
    ],
    truncated: false,
    fetchedAt: new Date().toISOString(),
    mappingIssues: [],
    viewMissing: null,
    ...patch,
  };
}

function anchor(patch: Partial<ExternalItemDto> = {}): ExternalItemDto {
  return {
    id: "item-1",
    projectId: "proj-1",
    source: "lark",
    site: "lark",
    baseToken: "bascnBase1",
    tableId: "tblReq",
    recordId: "rec1",
    url: "https://acme.larksuite.com/record/rec1",
    titleSnapshot: "注册流程简化",
    number: 12,
    createdBy: USER,
    createdAt: "2026-10-17T00:00:00.000Z",
    updatedAt: "2026-10-17T00:00:00.000Z",
    ...patch,
  };
}

function record(patch: Partial<LarkRecordDto> = {}): LarkRecordDto {
  return {
    recordId: "rec1",
    site: "lark",
    baseToken: "bascnBase1",
    tableId: "tblReq",
    fromCurrentTable: true,
    title: "注册流程简化",
    sharedUrl: "https://acme.larksuite.com/record/rec1",
    column: { name: "开发中", color: 5 },
    priority: { name: "P0", color: 11 },
    assignee: ["小李"],
    tags: [{ name: "账号", color: 4 }],
    sections: [{ fieldId: "fldProgress", name: "进展", text: "10/16 完成手机号登录改造\n下一步接验证码" }],
    links: [
      { text: "需求文档", url: "https://acme.larksuite.com/docx/doxcn1", target: "lark_doc", fieldName: "需求文档" },
      { text: "设计稿", url: "https://www.figma.com/file/x", target: "web", fieldName: "设计稿" },
    ],
    fields: [],
    externalItem: null,
    fetchedAt: new Date().toISOString(),
    ...patch,
  };
}

let root: Root | null = null;
let node: HTMLDivElement | null = null;
let router: AnyRouter | null = null;
let queryClient: QueryClient | null = null;

async function flush(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** 带路由的渲染：需求页（按看板来源选页面）、Lark 行详情、设置（LarkGate 的「去设置」）。 */
async function renderApp(initial: string): Promise<HTMLDivElement> {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const requirements = createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/requirements",
    validateSearch: (search: Record<string, unknown>) => ({ ...(search["view"] === "list" ? { view: "list" as const } : {}), ...validateLarkBoardSearch(search) }),
    component: function Route() {
      const { projectId } = useParams({ strict: false }) as { projectId: string };
      return <RequirementsBoardRoute key={projectId} projectId={projectId} />;
    },
  });
  const detail = createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/requirements/lark/$recordId",
    validateSearch: validateLarkDetailSearch,
    component: function Route() {
      const { projectId, recordId } = useParams({ strict: false }) as { projectId: string; recordId: string };
      const search = useSearch({ strict: false }) as { base?: string; table?: string };
      return <LarkDetailPage projectId={projectId} recordId={recordId} search={search} />;
    },
  });
  const settings = createRoute({ getParentRoute: () => rootRoute, path: "/settings/$section", component: () => <div data-testid="settings-page" /> });
  router = createRouter({ routeTree: rootRoute.addChildren([requirements, detail, settings]), history: createMemoryHistory({ initialEntries: [initial] }) });
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <QueryClientProvider client={queryClient!}>
        <TooltipProvider>
          <RouterProvider router={router!} />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await flush();
  return node;
}

async function renderPlain(element: ReactNode): Promise<HTMLDivElement> {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rootRoute = createRootRoute({ component: () => <>{element}</> });
  router = createRouter({
    routeTree: rootRoute.addChildren([
      createRoute({ getParentRoute: () => rootRoute, path: "/p/$projectId/requirements", component: () => null }),
      createRoute({ getParentRoute: () => rootRoute, path: "/settings/$section", component: () => null }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () =>
    root!.render(
      <QueryClientProvider client={queryClient!}>
        <TooltipProvider>
          <RouterProvider router={router!} />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await flush();
  return node;
}

const $ = (testid: string) => {
  // 读不到时的说明块是同一个 testid，按种类区分：lark-state-permission → [data-testid="lark-state"][data-lark-state="permission"]。
  const state = /^lark-state-(.+)$/u.exec(testid);
  return document.querySelector<HTMLElement>(state === null ? `[data-testid="${testid}"]` : `[data-testid="lark-state"][data-lark-state="${state[1]!}"]`);
};
const $$ = (testid: string) => Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${testid}"]`));
const location = () => router!.state.location;

async function click(element: Element | null | undefined): Promise<void> {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
  await flush();
}

/** Radix 的切换项（ToggleGroup）与下拉触发点按的是 pointerdown / mousedown。 */
async function press(element: Element | null | undefined): Promise<void> {
  expect(element).toBeTruthy();
  await act(async () => {
    element!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    element!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    element!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "mouse" }));
    element!.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
    (element as HTMLElement).click();
  });
  await flush();
}

function typeInto(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  applyLocalePreference("zh-CN");
  localStorage.clear();
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("1440"), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  // jsdom 没有元素的滚动方法（速览切换行时回到顶部、键盘移动时滚到可见）。
  const proto = Element.prototype as { scrollTo?: () => void; scrollIntoView?: () => void };
  proto.scrollTo = () => undefined;
  proto.scrollIntoView = () => undefined;
  apiMocks.requirementsSettings.mockResolvedValue({ configured: true, baseUrl: "https://cloud.test", session: { user: { id: "user-1", displayName: "小苏" } } });
  apiMocks.testRequirementsSettings.mockResolvedValue({ ok: true, features: ["external_board_v1"] });
  apiMocks.externalBoard.mockResolvedValue({ board: config() });
  apiMocks.larkConnection.mockResolvedValue(connection());
  apiMocks.larkRecordComments.mockResolvedValue({ recordId: "rec1", comments: [], truncated: false, namesAvailable: true, unattributed: 0, fetchedAt: new Date().toISOString() });
  apiMocks.larkBoard.mockResolvedValue(boardData());
  apiMocks.externalItems.mockResolvedValue({ items: [anchor()] });
  apiMocks.larkRecord.mockResolvedValue(record());
  apiMocks.externalItemActivity.mockResolvedValue({ items: [], nextCursor: null });
  apiMocks.listAllSessions.mockResolvedValue({ items: [], nextCursor: null });
  apiMocks.startLarkLogin.mockResolvedValue({ loginId: "login-1", userCode: "KXQPM7TZM", verificationUri: "https://accounts.lark.test/verify", expiresAt: Date.now() + 600_000 });
  apiMocks.larkLoginStatus.mockResolvedValue({ loginId: "login-1", status: "pending", user: null, error: null, appErrorReason: null, detail: null, expiresAt: Date.now() + 600_000, retrying: false });
});

afterEach(async () => {
  if (root !== null) await act(async () => root!.unmount());
  node?.remove();
  root = null;
  node = null;
  router = null;
  queryClient = null;
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  applyLocalePreference("system");
});

describe("项目设置 › Lark 看板（X7 复核 L4）", () => {
  it("断开前告知会保留多少：会话逐页取全再数（每页 200），不是只数第一页", async () => {
    const session = (id: string, lark: boolean) => ({ id, externalItem: lark ? { externalItemId: "item-1", number: 12, title: "x", recordId: "rec1", baseToken: "bascnBase1", tableId: "tblReq" } : null });
    apiMocks.listAllSessions.mockImplementation(async (query: { cursor?: string }) =>
      query.cursor === undefined ? { items: [session("s1", true), session("s2", false)], nextCursor: "c2" } : { items: [session("s3", true)], nextCursor: null },
    );
    apiMocks.externalItems.mockResolvedValue({ items: [anchor({ roomCount: 2 })] });
    await renderPlain(<LarkBoardSetting projectId="proj-1" onLeave={() => undefined} />);
    await click($("lark-board-disconnect"));
    expect(document.body.textContent).toContain("已挂在 Lark 行上的 2 个讨论、2 个会话会保留");
    expect(apiMocks.listAllSessions).toHaveBeenCalledWith(expect.objectContaining({ state: "active", remoteProjectId: "proj-1", limit: 200 }), expect.anything());
    expect(apiMocks.listAllSessions).toHaveBeenCalledWith(expect.objectContaining({ cursor: "c2" }), expect.anything());
  });
});

describe("项目设置 › Lark 看板 › 哪几列算结束（K3 / KB3）", () => {
  const withColumns = () =>
    apiMocks.larkBoard.mockResolvedValue(
      boardData({
        columns: [
          { key: "opt:开发中", name: "开发中", color: 5 },
          { key: "opt:验收OK", name: "验收OK", color: 3 },
          { key: "opt:已取消", name: "已取消", color: 1 },
          { key: "empty", name: null, color: null },
        ],
      }),
    );
  const choose = async (name: string, label: string) => {
    const row = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="lark-ended-column"]')).find((item) => item.dataset["name"] === name);
    await click(Array.from(row?.querySelectorAll("button") ?? []).find((button) => button.textContent === label));
  };

  it("没指定过：写明是按列名认的；管理员逐列指定后保存到团队服务器（字段对应的其余部分原样带上）", async () => {
    withColumns();
    apiMocks.testRequirementsSettings.mockResolvedValue({ ok: true, features: ["external_board_v1", "project_playbook_v1"] });
    apiMocks.putExternalBoard.mockResolvedValue(config());
    await renderPlain(<LarkBoardSetting projectId="proj-1" onLeave={() => undefined} />);
    expect($("lark-ended-columns")?.dataset["configured"]).toBe("false");
    expect($("lark-ended-columns-summary")?.textContent).toBe("按列名认的（还没指定过）：不做了 = 已取消");

    await click($("lark-ended-columns-edit"));
    // 打开时每一列先按现在的结果选好。
    expect(Array.from(document.querySelectorAll<HTMLElement>('[data-testid="lark-ended-column"]')).map((item) => [item.dataset["name"], item.dataset["kind"]])).toEqual([
      ["开发中", "open"],
      ["验收OK", "open"],
      ["已取消", "cancelled"],
    ]);
    await choose("验收OK", "做完了");
    await click($("lark-ended-columns-save"));
    expect(apiMocks.putExternalBoard).toHaveBeenCalledWith("proj-1", {
      source: "lark",
      site: config().site,
      baseToken: config().baseToken,
      tableId: config().tableId,
      viewId: config().viewId,
      url: config().url,
      tableName: config().tableName,
      fieldMapping: { ...config().fieldMapping, endedColumns: { done: ["验收OK"], cancelled: ["已取消"] } },
    });
  });

  it("团队指定过：写明是团队指定的，只认指定的那几列", async () => {
    withColumns();
    apiMocks.testRequirementsSettings.mockResolvedValue({ ok: true, features: ["external_board_v1", "project_playbook_v1"] });
    apiMocks.externalBoard.mockResolvedValue({ board: config({ fieldMapping: { ...config().fieldMapping, endedColumns: { done: ["验收OK"], cancelled: [] } } }) });
    await renderPlain(<LarkBoardSetting projectId="proj-1" onLeave={() => undefined} />);
    expect($("lark-ended-columns")?.dataset["configured"]).toBe("true");
    expect($("lark-ended-columns-summary")?.textContent).toBe("团队指定的：做完了 = 验收OK");
  });

  it("团队指定的列在表里找不到了（多半在 Lark 里改了名）：写出来，不只显示还对得上的；全找不到时不说成「没有哪一列算结束」（第四轮复核 中 2）", async () => {
    withColumns();
    apiMocks.testRequirementsSettings.mockResolvedValue({ ok: true, features: ["external_board_v1", "project_playbook_v1"] });
    apiMocks.externalBoard.mockResolvedValue({ board: config({ fieldMapping: { ...config().fieldMapping, endedColumns: { done: ["已验收"], cancelled: ["已取消"] } } }) });
    await renderPlain(<LarkBoardSetting projectId="proj-1" onLeave={() => undefined} />);
    expect($("lark-ended-columns-summary")?.textContent).toBe("团队指定的：不做了 = 已取消");
    expect($("lark-ended-columns-missing")?.textContent).toContain("团队指定的「已验收」在表里找不到了");
    await act(async () => root!.unmount());
    root = null;

    apiMocks.externalBoard.mockResolvedValue({ board: config({ fieldMapping: { ...config().fieldMapping, endedColumns: { done: ["已验收"], cancelled: [] } } }) });
    await renderPlain(<LarkBoardSetting projectId="proj-1" onLeave={() => undefined} />);
    expect($("lark-ended-columns-summary")?.textContent).toBe("团队指定过，但指定的列现在在表里一列都找不到了。");
    expect($("lark-ended-columns-missing")?.textContent).toContain("「已验收」");
    await act(async () => root!.unmount());
    root = null;

    // 团队真的指定了一列都不算：没有找不到的名字。
    apiMocks.externalBoard.mockResolvedValue({ board: config({ fieldMapping: { ...config().fieldMapping, endedColumns: { done: [], cancelled: [] } } }) });
    await renderPlain(<LarkBoardSetting projectId="proj-1" onLeave={() => undefined} />);
    expect($("lark-ended-columns-summary")?.textContent).toBe("团队指定的：没有哪一列算结束。");
    expect($("lark-ended-columns-missing")).toBeNull();
  });

  it("保存前先取团队服务器上最新的看板配置再合并：不拿手里那份（别人改表之前的）盖回去（第四轮复核）", async () => {
    withColumns();
    apiMocks.testRequirementsSettings.mockResolvedValue({ ok: true, features: ["external_board_v1", "project_playbook_v1"] });
    apiMocks.putExternalBoard.mockResolvedValue(config());
    await renderPlain(<LarkBoardSetting projectId="proj-1" onLeave={() => undefined} />);
    await click($("lark-ended-columns-edit"));
    await choose("验收OK", "做完了");
    // 这期间同事把表名和视图改了（推送还没到这个界面）。
    const latest = config({ tableName: "Pipeline 2027", viewId: "vewNew" });
    apiMocks.externalBoard.mockResolvedValue({ board: latest });
    await click($("lark-ended-columns-save"));
    expect(apiMocks.putExternalBoard).toHaveBeenCalledWith("proj-1", expect.objectContaining({ tableName: "Pipeline 2027", viewId: "vewNew", fieldMapping: { ...latest.fieldMapping, endedColumns: { done: ["验收OK"], cancelled: ["已取消"] } } }));
  });

  it("保存时发现看板刚被别人换了表（或断开了）：手里的列名是旧表的，不存，告诉人并刷新（第五轮复核 低 5）", async () => {
    withColumns();
    apiMocks.testRequirementsSettings.mockResolvedValue({ ok: true, features: ["external_board_v1", "project_playbook_v1"] });
    await renderPlain(<LarkBoardSetting projectId="proj-1" onLeave={() => undefined} />);
    await click($("lark-ended-columns-edit"));
    await choose("验收OK", "做完了");
    apiMocks.putExternalBoard.mockClear();
    apiMocks.externalBoard.mockResolvedValue({ board: config({ tableId: "tblOther" }) });
    await click($("lark-ended-columns-save"));
    expect(apiMocks.putExternalBoard).not.toHaveBeenCalled();
    // 退回只显示结果，可以重新点「设置」（提示走全局的消息条，这里的测试环境没有挂它）。
    expect($("lark-ended-columns-save")).toBeNull();
    await act(async () => root!.unmount());
    root = null;

    // 别人把看板断开了：不能用手里的旧配置把它接回去。
    apiMocks.externalBoard.mockResolvedValue({ board: config() });
    await renderPlain(<LarkBoardSetting projectId="proj-1" onLeave={() => undefined} />);
    await click($("lark-ended-columns-edit"));
    await choose("验收OK", "做完了");
    apiMocks.putExternalBoard.mockClear();
    apiMocks.externalBoard.mockResolvedValue({ board: null });
    await click($("lark-ended-columns-save"));
    expect(apiMocks.putExternalBoard).not.toHaveBeenCalled();
  });

  it("不给改的三种情况各说各的：成员、团队服务器比较早、还没读到看板的列", async () => {
    withColumns();
    // 团队服务器比较早（没有声明支持）。
    await renderPlain(<LarkBoardSetting projectId="proj-1" onLeave={() => undefined} />);
    expect(($("lark-ended-columns-edit") as HTMLButtonElement | null)?.disabled).toBe(true);
    expect($("lark-ended-columns-blocked")?.textContent).toContain("团队服务器的版本比较早");
    await act(async () => root!.unmount());
    root = null;

    // 成员：置灰（页头已经写了只有管理员能改，这里不重复）。
    apiMocks.testRequirementsSettings.mockResolvedValue({ ok: true, features: ["external_board_v1", "project_playbook_v1"] });
    await renderPlain(<LarkBoardSetting projectId="proj-1" onLeave={() => undefined} canManage={false} />);
    expect(($("lark-ended-columns-edit") as HTMLButtonElement | null)?.disabled).toBe(true);
    expect($("lark-ended-columns-blocked")).toBeNull();
    await act(async () => root!.unmount());
    root = null;

    // 没登录 Lark：读不到看板的列。
    apiMocks.larkConnection.mockResolvedValue(connection({ kind: "signed_out" }));
    await renderPlain(<LarkBoardSetting projectId="proj-1" onLeave={() => undefined} />);
    expect(($("lark-ended-columns-edit") as HTMLButtonElement | null)?.disabled).toBe(true);
    expect($("lark-ended-columns-blocked")?.textContent).toContain("登录 Lark");
  });
});

describe("看板切换", () => {
  it("项目没接 Lark 看板、或云端不支持外部看板时不显示切换，一律是 SuDuo 看板", async () => {
    apiMocks.externalBoard.mockResolvedValue({ board: null });
    await renderApp("/p/proj-1/requirements?board=lark");
    expect($("suduo-page")).not.toBeNull();
    expect($("board-source-switch")).toBeNull();
    await act(async () => root!.unmount());
    root = null;

    apiMocks.externalBoard.mockResolvedValue({ board: config() });
    apiMocks.testRequirementsSettings.mockResolvedValue({ ok: true, features: [] });
    await renderApp("/p/proj-1/requirements?board=lark");
    expect($("suduo-page")).not.toBeNull();
    expect($("board-source-switch")).toBeNull();
    expect(apiMocks.externalBoard).toHaveBeenCalledTimes(1);
  });

  it("接了 Lark 看板：切到 Lark 看板写进地址并按项目记在本机；不带参数时用记住的；切回 SuDuo 看板去掉参数", async () => {
    await renderApp("/p/proj-1/requirements?view=list");
    expect($("suduo-page")).not.toBeNull();
    const option = (label: string) => Array.from($("board-source-switch")!.querySelectorAll("button")).find((button) => button.textContent === label);
    const lark = option("Lark 看板");
    await press(lark);
    expect(location().search).toMatchObject({ board: "lark", view: "list" });
    expect(localStorage.getItem(boardChoiceKey("proj-1"))).toBe("lark");
    expect($("lark-requirements-page")).not.toBeNull();
    expect($("lark-list")).not.toBeNull();

    // 重新打开、地址上没有参数：用记住的 Lark 看板。
    await act(async () => root!.unmount());
    root = null;
    await renderApp("/p/proj-1/requirements");
    expect($("lark-requirements-page")).not.toBeNull();
    const suduo = option("SuDuo 看板");
    await press(suduo);
    expect(location().search).not.toHaveProperty("board");
    expect(localStorage.getItem(boardChoiceKey("proj-1"))).toBe("suduo");
    expect($("suduo-page")).not.toBeNull();
    // 别的项目不受影响。
    expect(localStorage.getItem(boardChoiceKey("proj-2"))).toBeNull();
  });

  it("记住的是 Lark 看板时，带 SuDuo 看板专属参数的链接（概览的状态分布、旧地址的速览）仍开 SuDuo 看板；board=suduo 明确指定", async () => {
    localStorage.setItem(boardChoiceKey("proj-1"), "lark");
    await renderApp("/p/proj-1/requirements?status=draft");
    expect($("suduo-page")).not.toBeNull();
    await act(async () => root!.unmount());
    root = null;
    localStorage.setItem(boardChoiceKey("proj-1"), "lark");
    await renderApp("/p/proj-1/requirements?board=suduo");
    expect($("suduo-page")).not.toBeNull();
    await act(async () => root!.unmount());
    root = null;
    localStorage.setItem(boardChoiceKey("proj-1"), "lark");
    await renderApp("/p/proj-1/requirements");
    expect($("lark-requirements-page")).not.toBeNull();
  });

  it("地址上的看板与本机记住的不同时，照地址显示并记下来（X7 复核 M1）：讨论列表、会话列表、悬浮入口按记住的筛，跟页面一致", async () => {
    // 记住的是 SuDuo 看板，从 Lark 详情的面包屑 / Esc 回来（board=lark）：显示 Lark 看板，并记下 Lark。
    localStorage.setItem(boardChoiceKey("proj-1"), "suduo");
    await renderApp("/p/proj-1/requirements?board=lark");
    expect($("lark-requirements-page")).not.toBeNull();
    expect(localStorage.getItem(boardChoiceKey("proj-1"))).toBe("lark");
    await act(async () => root!.unmount());
    root = null;
    // 带 SuDuo 看板专属参数的链接：显示 SuDuo 看板，同样记下。
    await renderApp("/p/proj-1/requirements?status=draft");
    expect($("suduo-page")).not.toBeNull();
    expect(localStorage.getItem(boardChoiceKey("proj-1"))).toBe("suduo");
    await act(async () => root!.unmount());
    root = null;
    // 地址带 board=lark 时点「SuDuo 看板」：切过去并记下 SuDuo，不被地址上还没变的 lark 写回去（X7 复核 H1）。
    localStorage.setItem(boardChoiceKey("proj-1"), "lark");
    await renderApp("/p/proj-1/requirements?board=lark");
    const option = (label: string) => Array.from($("board-source-switch")!.querySelectorAll("button")).find((button) => button.textContent === label);
    await press(option("SuDuo 看板"));
    expect(location().search).not.toHaveProperty("board");
    expect(localStorage.getItem(boardChoiceKey("proj-1"))).toBe("suduo");
    expect($("suduo-page")).not.toBeNull();
    await act(async () => root!.unmount());
    root = null;
    // 别的标签页改了记住的选择：这里照地址显示，但不写回去（两个标签页不会互相改写）。
    localStorage.setItem(boardChoiceKey("proj-1"), "lark");
    await renderApp("/p/proj-1/requirements?board=lark");
    expect($("lark-requirements-page")).not.toBeNull();
    localStorage.setItem(boardChoiceKey("proj-1"), "suduo");
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: boardChoiceKey("proj-1") }));
    });
    await flush();
    expect(localStorage.getItem(boardChoiceKey("proj-1"))).toBe("suduo");
    expect($("lark-requirements-page")).not.toBeNull();
    await act(async () => root!.unmount());
    root = null;
    // 项目没接 Lark 看板：地址上的 board=lark 不算数，也不记。
    localStorage.setItem(boardChoiceKey("proj-1"), "suduo");
    apiMocks.externalBoard.mockResolvedValue({ board: null });
    await renderApp("/p/proj-1/requirements?board=lark");
    expect($("suduo-page")).not.toBeNull();
    expect(localStorage.getItem(boardChoiceKey("proj-1"))).toBe("suduo");
  });
});

describe("Lark 看板", () => {
  it("按列显示卡片（列顺序与 Lark 一致、没分列值的在末尾）：列名、优先级、标签按 Lark 的颜色，负责人、锚点短代号；来源行与刷新", async () => {
    await renderApp("/p/proj-1/requirements?board=lark");
    const page = $("lark-requirements-page")!;
    const columns = Array.from(page.querySelectorAll("[data-lark-column]")).map((column) => column.getAttribute("aria-label"));
    expect(columns).toEqual(["待办", "开发中", "未分列"]);
    const cards = $$("lark-card");
    expect(cards.map((card) => card.getAttribute("aria-label"))).toEqual(["订单导出", "LK-12 注册流程简化", "（无标题）"]);
    const first = cards[1]!;
    expect(first.querySelector('[data-testid="lark-priority"]')?.textContent).toBe("P0");
    expect(first.querySelector('[data-testid="lark-priority"]')?.classList.contains("bg-lark-red")).toBe(true);
    expect(cards[2]!.querySelector('[data-testid="lark-priority"]')?.classList.contains("bg-lark-orange")).toBe(true);
    // 列名是 Lark 选项的徽标（颜色序号 0 = 最浅的蓝）；「未分列」是普通文字。
    const columnChips = Array.from(page.querySelectorAll<HTMLElement>('[data-testid="lark-column-chip"]'));
    expect(columnChips.map((chip) => chip.textContent)).toEqual(["待办", "开发中"]);
    expect(columnChips[0]?.classList.contains("bg-lark-blue-soft")).toBe(true);
    // 单选标签带 Lark 的颜色，文本标签（没有颜色）用描边徽标。
    expect(first.querySelector('[data-lark-color="4"]')?.textContent).toBe("账号");
    const textTag = Array.from(cards[2]!.querySelectorAll<HTMLElement>('[data-slot="badge"]')).find((badge) => badge.textContent === "订单");
    expect(textTag?.className).toContain("border-border");
    // 负责人是人员字段：首字头像。
    expect(first.querySelector('[data-slot="avatar"]')).not.toBeNull();
    expect(first.querySelector('[data-testid="lark-card-assignee"]')).toBeNull();
    expect(first.querySelector('[data-testid="lark-card-code"]')?.textContent).toBe("LK-12");
    expect(first.textContent).toContain("账号");
    expect(first.textContent).toContain("完成手机号登录改造");
    expect(document.getElementById(first.getAttribute("aria-describedby")!)?.textContent).toBe("分列：开发中，优先级：P0，负责人：小李");
    expect($("lark-source-line")?.textContent).toBe("来自 Lark「需求」 · 刚刚更新");
    expect($("lark-open-table")?.getAttribute("href")).toBe(TABLE_URL);
    expect($("lark-create")?.getAttribute("href")).toBe(TABLE_URL);
    // 只读：没有拖动、没有新建按钮（「在 Lark 里新建」打开表）。
    expect(page.querySelector('[data-testid="create-requirement"]')).toBeNull();
    expect(apiMocks.larkBoard).toHaveBeenCalledWith("proj-1", {});
    await click($("lark-refresh"));
    expect(apiMocks.larkBoard).toHaveBeenLastCalledWith("proj-1", { refresh: true });
  });

  it("负责人对应的是文本字段：卡片右上角与列表行直接显示原文，不画首字头像", async () => {
    apiMocks.larkBoard.mockResolvedValue(boardData({ assigneeKind: "text" }));
    await renderApp("/p/proj-1/requirements?board=lark");
    const card = $$("lark-card")[1]!;
    expect(card.querySelector('[data-testid="lark-card-assignee"]')?.textContent).toBe("小李");
    expect(card.querySelector('[data-slot="avatar"]')).toBeNull();
    expect(document.getElementById(card.getAttribute("aria-describedby")!)?.textContent).toBe("分列：开发中，优先级：P0，负责人：小李");
  });

  it("本机筛选（地址上的分列、优先级、标签）与搜索；点卡片打开速览（?lark=），Esc 关闭", async () => {
    await renderApp(`/p/proj-1/requirements?board=lark&pri=${encodeURIComponent(JSON.stringify(["P0", LARK_PRIORITY_NONE]))}`);
    expect($$("lark-card").map((card) => card.getAttribute("aria-label"))).toEqual(["订单导出", "LK-12 注册流程简化"]);
    expect($("lark-filter-priority")?.textContent).toBe("优先级：P0、无优先级");
    await click($$("lark-card")[1]);
    expect(location().search).toMatchObject({ lark: "rec1" });
    const peek = $("lark-peek")!;
    expect(apiMocks.larkRecord).toHaveBeenCalledWith("proj-1", "rec1", {});
    expect(peek.querySelector('[data-testid="lark-record-title"]')?.textContent).toBe("注册流程简化");
    expect($("lark-peek-column")?.textContent).toBe("开发中");
    expect(peek.querySelector('[data-testid="lark-open"]')?.getAttribute("href")).toBe("https://acme.larksuite.com/record/rec1");
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    await flush();
    expect(location().search).not.toHaveProperty("lark");
    expect($("lark-peek")).toBeNull();
  });

  it("连接状态各有空态与一个主要动作（未设置 / 未登录 / 登录过期 / 应用有问题）", async () => {
    const cases: Array<[Partial<LarkConnectionDto>, string, string]> = [
      [{ kind: "no_app", app: null, user: null }, "setup", "设置 Lark 后显示这张表"],
      [{ kind: "signed_out", user: null }, "login", "用 Lark 登录后显示这张表"],
      [{ kind: "needs_relogin", reason: "expired" }, "relogin", "Lark 登录已过期"],
      [{ kind: "app_error", reason: "app_disabled" }, "app_error", "这个应用在 Lark 里已停用"],
    ];
    for (const [patch, state, title] of cases) {
      apiMocks.larkConnection.mockResolvedValue(connection(patch));
      await renderApp("/p/proj-1/requirements?board=lark");
      const gate = $("lark-gate")!;
      expect(gate.dataset["state"]).toBe(state);
      expect(gate.textContent).toContain(title);
      expect(gate.querySelectorAll('[data-testid="lark-gate-action"]')).toHaveLength(1);
      // 没登录时不读 Lark。
      expect(apiMocks.larkBoard).not.toHaveBeenCalled();
      await act(async () => root!.unmount());
      root = null;
      node?.remove();
    }
  });

  it("没有这张表的权限 →「在 Lark 打开」；站点不同 →「去设置」；连不上 → 原因 + 重试；连接状态类错误重取连接状态", async () => {
    apiMocks.larkBoard.mockRejectedValue(new ApiClientError(403, "LARK_PERMISSION", "no access"));
    await renderApp("/p/proj-1/requirements?board=lark");
    const permission = $("lark-state-permission")!;
    expect(permission.textContent).toContain("你在 Lark 里没有这张表的权限");
    expect(permission.querySelector('[data-testid="lark-open"]')?.getAttribute("href")).toBe(TABLE_URL);
    await act(async () => root!.unmount());
    root = null;

    apiMocks.larkBoard.mockRejectedValue(new ApiClientError(409, "LARK_SITE_MISMATCH", "site", { linkSite: "feishu", appSite: "lark" }));
    await renderApp("/p/proj-1/requirements?board=lark");
    expect($("lark-state-site")?.textContent).toContain("这张表在 飞书，你设置的 Lark 应用属于 Lark 国际版");
    await act(async () => root!.unmount());
    root = null;

    apiMocks.larkBoard.mockRejectedValue(new ApiClientError(502, "LARK_UNREACHABLE", "连不上 Lark（ECONNREFUSED）"));
    await renderApp("/p/proj-1/requirements?board=lark");
    expect($("region-error")?.textContent).toContain("没能读取 Lark 看板：连不上 Lark（ECONNREFUSED）");
    apiMocks.larkBoard.mockResolvedValue(boardData());
    await click($("region-error")!.querySelector("button"));
    expect($$("lark-card")).toHaveLength(3);
    await act(async () => root!.unmount());
    root = null;

    apiMocks.larkBoard.mockRejectedValue(new ApiClientError(409, "LARK_NEEDS_RELOGIN", "expired", { reason: "expired" }));
    await renderApp("/p/proj-1/requirements?board=lark");
    expect(apiMocks.larkConnection.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("刷新失败：保留上次读到的内容，横幅说明原因并可重试（告知，不清空）", async () => {
    await renderApp("/p/proj-1/requirements?board=lark");
    apiMocks.larkBoard.mockRejectedValueOnce(new ApiClientError(403, "LARK_PERMISSION", "你在 Lark 里没有这张表的权限"));
    await click($("lark-refresh"));
    expect($$("lark-card")).toHaveLength(3);
    expect($("lark-refresh-failed")?.textContent).toContain("没能从 Lark 刷新，下面是上次读到的内容：你在 Lark 里没有这张表的权限");
    await click($("lark-refresh-failed")!.querySelector("button"));
    expect($("lark-refresh-failed")).toBeNull();
  });

  it("表是空的（含高级权限的说明）；超过 5000 行的横幅；字段对不上的横幅「去项目设置重选」", async () => {
    apiMocks.larkBoard.mockResolvedValue(boardData({ records: [] }));
    await renderApp("/p/proj-1/requirements?board=lark");
    expect($("lark-state-empty")?.textContent).toContain("按你在 Lark 里的权限看不到任何行");
    expect($("lark-state-empty")?.querySelector('[data-testid="lark-open"]')).not.toBeNull();
    await act(async () => root!.unmount());
    root = null;

    apiMocks.larkBoard.mockResolvedValue(boardData({ truncated: true, mappingIssues: [{ slot: "priority", fieldId: "fldGone", problem: "missing" }] }));
    await renderApp("/p/proj-1/requirements?board=lark");
    expect($("lark-truncated")?.textContent).toContain("只显示前 5000 行");
    expect($("lark-mapping-issues")?.textContent).toContain("有 1 个字段对不上");
    expect($("lark-mapping-issues")?.textContent).toContain("去项目设置重选");
  });

  it("视图在 Lark 里找不到了：显示全部行并说明；接入时选的给「去项目设置重选」，地址带的给「看全部行」", async () => {
    apiMocks.larkBoard.mockResolvedValue(boardData({ viewMissing: "vewGone", source: { ...boardData().source, configuredViewId: "vewGone", viewId: null } }));
    await renderApp("/p/proj-1/requirements?board=lark");
    expect($("lark-view-missing")?.textContent).toContain("选的视图在 Lark 里找不到了");
    expect($("lark-view-missing")?.textContent).toContain("去项目设置重选");
    expect($$("lark-card")).toHaveLength(3);
    await act(async () => root!.unmount());
    root = null;
    apiMocks.larkBoard.mockResolvedValue(boardData({ viewMissing: "vewOld" }));
    await renderApp("/p/proj-1/requirements?board=lark&lview=vewOld");
    await click(Array.from($("lark-view-missing")!.querySelectorAll("button")).find((button) => button.textContent === "看全部行"));
    expect(location().search).toMatchObject({ lview: "" });
  });

  it("应用缺权限（没开通 / 没授予）与对这张表没有权限分开说：主要动作是打开开发者后台", async () => {
    apiMocks.larkBoard.mockRejectedValue(new ApiClientError(403, "LARK_PERMISSION", "缺少 Lark 权限：请管理员开通", { reason: "scope", larkCode: 99991679 }));
    await renderApp("/p/proj-1/requirements?board=lark");
    const state = $("lark-state-scope")!;
    expect(state.textContent).toContain("缺少 Lark 权限");
    expect(state.querySelector("a")?.getAttribute("href")).toBe("https://open.larksuite.com/app/cli_x");
    expect($("lark-state-permission")).toBeNull();
    // 管理员开通后用同一个账号「重新登录」就拿到新权限（X7 复核 M4）：就地弹「重新登录 Lark」。
    await click(state.querySelector('[data-testid="lark-relogin-scopes"]'));
    expect($("lark-login-dialog")?.textContent).toContain("重新登录 Lark");
  });

  it("按 Lark 的视图读（lview 进请求）；列表视图按列分组", async () => {
    apiMocks.larkBoard.mockResolvedValue(boardData({ source: { ...boardData().source, viewId: "vewDev" } }));
    await renderApp("/p/proj-1/requirements?board=lark&lview=vewDev&view=list");
    expect(apiMocks.larkBoard).toHaveBeenCalledWith("proj-1", { view: "vewDev" });
    expect($("lark-view-menu")?.textContent).toBe("视图「开发中」");
    expect($$("lark-row").map((row) => row.getAttribute("aria-label"))).toEqual(["订单导出", "LK-12 注册流程简化", "（无标题）"]);
  });
});

/** 评论（Lark 行评论需求 4.3）：第一条回复是正文。 */
function larkComment(id: string, minutesAgo: number, author: { openId: string; name: string | null; isMe?: boolean }, body: string, extra: { solved?: boolean; replies?: Array<{ author: { openId: string; name: string | null; isMe?: boolean }; text: string }> } = {}) {
  const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const reply = (who: { openId: string; name: string | null; isMe?: boolean }, text: string, index: number) => ({
    id: `${id}-r${String(index)}`,
    author: { openId: who.openId, name: who.name, isMe: who.isMe ?? false },
    createdAt: at,
    segments: [{ type: "text" as const, text }],
    hasImages: false,
  });
  return {
    id,
    author: { openId: author.openId, name: author.name, isMe: author.isMe ?? false },
    solved: extra.solved ?? false,
    createdAt: at,
    replies: [reply(author, body, 0), ...(extra.replies ?? []).map((item, index) => reply(item.author, item.text, index + 1))],
  };
}

describe("Lark 行评论（Lark 行评论需求 4.3）", () => {
  it("详情页：未解决的按时间先后、回复缩进、自己写的标「你」、@ 的人显示名字；已解决的折叠，点开看；「在 Lark 里评论」打开这一行", async () => {
    apiMocks.larkRecord.mockResolvedValue(record({ externalItem: anchor() }));
    apiMocks.externalItemActivity.mockResolvedValue({ items: [], nextCursor: null });
    apiMocks.larkRecordComments.mockResolvedValue({
      recordId: "rec1",
      comments: [
        larkComment("c1", 120, { openId: "ou_pm", name: "产品" }, "旧接口保留到 0.15"),
        {
          ...larkComment("c2", 60, { openId: "ou_qa", name: "测试" }, "", { replies: [{ author: { openId: "ou_me", name: "小苏", isMe: true }, text: "在改" }] }),
          replies: [
            {
              id: "c2-r0",
              author: { openId: "ou_qa", name: "测试", isMe: false },
              createdAt: new Date().toISOString(),
              segments: [{ type: "text" as const, text: "导出超时，" }, { type: "mention" as const, openId: "ou_pm", name: "产品" }],
              hasImages: true,
            },
            { id: "c2-r1", author: { openId: "ou_me", name: "小苏", isMe: true }, createdAt: new Date().toISOString(), segments: [{ type: "text" as const, text: "在改" }], hasImages: false },
          ],
        },
        larkComment("c0", 600, { openId: "ou_pm", name: "产品" }, "早先的问题", { solved: true }),
      ],
      truncated: false,
      namesAvailable: true,
      unattributed: 0,
      fetchedAt: new Date().toISOString(),
    });
    await renderApp("/p/proj-1/requirements/lark/rec1");
    expect(apiMocks.larkRecordComments).toHaveBeenCalledWith("proj-1", "rec1", { baseToken: "bascnBase1", tableId: "tblReq" });
    const section = $("lark-comments")!;
    expect(section.querySelector("h3")?.textContent).toBe("Lark 评论3 条");
    expect($$("lark-comment").map((item) => item.dataset["commentId"])).toEqual(["c1", "c2"]);
    expect($$("lark-comment")[1]!.textContent).toContain("导出超时，@产品");
    expect($$("lark-comment")[1]!.textContent).toContain("[图片]");
    expect($$("lark-comment")[1]!.textContent).toContain("小苏（你）");
    expect($("lark-comments-open")?.getAttribute("href")).toBe("https://acme.larksuite.com/record/rec1");
    expect($("lark-comment-solved-list")).toBeNull();
    await click($("lark-comments-solved-toggle"));
    expect($("lark-comment-solved-list")?.textContent).toContain("早先的问题");
    // 评论区只看：没有发评论的输入框。
    expect(section.querySelector("textarea, input")).toBeNull();
  });

  it("速览：只显示最近 3 条未解决的，「查看全部 N 条」进详情页", async () => {
    apiMocks.larkRecordComments.mockResolvedValue({
      recordId: "rec1",
      comments: [1, 2, 3, 4].map((index) => larkComment(`c${String(index)}`, 100 - index, { openId: "ou_pm", name: "产品" }, `第 ${String(index)} 条`)),
      truncated: false,
      namesAvailable: true,
      unattributed: 0,
      fetchedAt: new Date().toISOString(),
    });
    await renderApp("/p/proj-1/requirements?board=lark&lark=rec1");
    const peek = $("lark-peek")!;
    expect([...peek.querySelectorAll<HTMLElement>('[data-testid="lark-comment"]')].map((item) => item.dataset["commentId"])).toEqual(["c2", "c3", "c4"]);
    await click(peek.querySelector('[data-testid="lark-comments-show-all"]'));
    expect(location().pathname).toBe("/p/proj-1/requirements/lark/rec1");
  });

  it("没评论；缺「查看评论」权限：说明怎么开通 + 重新登录；缺名字权限时说明", async () => {
    apiMocks.larkRecord.mockResolvedValue(record());
    await renderApp("/p/proj-1/requirements/lark/rec1");
    expect($("lark-comments-empty")?.textContent).toBe("这一行还没有评论");
    await act(async () => root!.unmount());
    root = null;
    apiMocks.larkRecordComments.mockRejectedValue(new ApiClientError(403, "LARK_PERMISSION", "缺少 Lark 权限", { reason: "scope" }));
    await renderApp("/p/proj-1/requirements/lark/rec1");
    expect($("lark-comments-scope")?.textContent).toContain("读评论需要 Lark 的「查看评论」权限");
    expect($("lark-comments-scope")?.querySelector('[data-testid="lark-relogin-scopes"]')).not.toBeNull();
    // 这一行的其他内容照常显示。
    expect($("lark-record-title")?.textContent).toBe("注册流程简化");
    await act(async () => root!.unmount());
    root = null;
    apiMocks.larkRecordComments.mockResolvedValue({
      recordId: "rec1",
      comments: [larkComment("c1", 5, { openId: "ou_pm", name: null }, "没名字")],
      truncated: true,
      namesAvailable: false,
      unattributed: 2,
      fetchedAt: new Date().toISOString(),
    });
    await renderApp("/p/proj-1/requirements/lark/rec1");
    expect($("lark-comment")?.textContent).toContain("Lark 用户");
    expect($("lark-comments")?.textContent).toContain("缺「获取用户基本信息」权限");
    expect($("lark-comments")?.textContent).toContain("只读了最近的一部分");
    expect($("lark-comments-unattributed")?.textContent).toBe("这张表另有 2 条评论认不出属于哪一行，没有列出");
  });

  it("这一行的评论全都认不出属于哪一行：不说「还没有评论」，说明去 Lark 里看；读不到后不再定时重读", async () => {
    apiMocks.larkRecord.mockResolvedValue(record());
    apiMocks.larkRecordComments.mockResolvedValue({ recordId: "rec1", comments: [], truncated: false, namesAvailable: true, unattributed: 3, fetchedAt: new Date().toISOString() });
    await renderApp("/p/proj-1/requirements/lark/rec1");
    expect($("lark-comments-empty")).toBeNull();
    expect($("lark-comments-unattributed")?.textContent).toContain("3 条评论各挂在哪一行");
    const query = queryClient!.getQueryCache().find({ queryKey: larkBoardKeys.comments("proj-1", "rec1", "bascnBase1", "tblReq") })!;
    const interval = query.options.refetchInterval as (q: typeof query) => number | false;
    expect(interval(query)).toBe(60_000);
    query.setState({ status: "error" });
    expect(interval(query)).toBe(false);
  });
});

describe("Lark 行详情", () => {
  it("现在的表：优先级、负责人、标签、分段文字、链接分类；有锚点时显示短代号与 SuDuo 动态", async () => {
    apiMocks.larkRecord.mockResolvedValue(record({ externalItem: anchor() }));
    apiMocks.externalItemActivity.mockResolvedValue({
      items: [
        {
          id: "a1",
          externalItemId: "item-1",
          actor: USER,
          action: "external_item.written",
          resourceType: "external_item",
          resourceId: "item-1",
          createdAt: new Date().toISOString(),
          write: { operation: "update", recordId: "rec1", fields: [{ name: "待决策", value: "x" }], larkUser: { openId: "ou_1", name: "小苏" }, origin: { kind: "proposal", ref: null } },
        },
      ],
      nextCursor: null,
    });
    await renderApp("/p/proj-1/requirements/lark/rec1");
    const page = $("lark-detail")!;
    expect(page.querySelector("h1")?.textContent).toBe("注册流程简化");
    expect(page.querySelector('nav [aria-current="page"]')?.textContent).toBe("LK-12");
    expect($("lark-mapped-fields")?.textContent).toContain("小李");
    expect($("lark-section")?.textContent).toContain("下一步接验证码");
    expect(Array.from($("lark-links")!.querySelectorAll("a")).map((a) => a.dataset["linkTarget"])).toEqual(["lark_doc", "web"]);
    expect($("lark-links")!.querySelector("a")?.getAttribute("target")).toBe("_blank");
    expect($("lark-activity")?.textContent).toContain("小苏 写入了 Lark · 待决策");
    expect($("lark-activity")?.textContent).toContain("以 小苏 的 Lark 身份");
    expect($("lark-old-table")).toBeNull();
  });

  it("旧表的行（地址带 base / table）：注明「这一行来自之前接的表」，按 Lark 原字段名逐个显示；没锚点时说明还没在 SuDuo 里用过", async () => {
    apiMocks.larkRecord.mockResolvedValue(
      record({
        fromCurrentTable: false,
        baseToken: "bascnOld",
        tableId: "tblOld",
        title: "旧的一行",
        column: null,
        priority: null,
        assignee: [],
        tags: [],
        sections: [],
        links: [],
        fields: [
          { id: "fA", name: "名称", cell: { kind: "text", text: "旧的一行" } },
          { id: "fB", name: "截止", cell: { kind: "date", text: "2026-10-01T00:00:00.000Z", iso: "2026-10-01T00:00:00.000Z" } },
          { id: "fC", name: "完成", cell: { kind: "checkbox", text: "true", checked: true } },
        ],
      }),
    );
    await renderApp("/p/proj-1/requirements/lark/recOld?base=bascnOld&table=tblOld");
    expect(apiMocks.larkRecord).toHaveBeenCalledWith("proj-1", "recOld", { baseToken: "bascnOld", tableId: "tblOld" });
    expect($("lark-old-table")?.textContent).toContain("这一行来自之前接的表");
    const raw = $("lark-raw-fields")!;
    expect(Array.from(raw.querySelectorAll("dt")).map((dt) => dt.textContent)).toEqual(["名称", "截止", "完成"]);
    expect(raw.textContent).toContain("是");
    expect($("lark-activity-empty")?.textContent).toBe("这一行还没在 SuDuo 里用过。");
  });

  it("这一行读不到：找不到 / 没有权限各有说明；没登录时显示登录空态", async () => {
    apiMocks.larkRecord.mockRejectedValue(new ApiClientError(404, "LARK_NOT_FOUND", "gone"));
    await renderApp("/p/proj-1/requirements/lark/recGone");
    expect($("lark-state-not-found")?.textContent).toContain("Lark 里找不到这一行");
    await act(async () => root!.unmount());
    root = null;
    apiMocks.larkConnection.mockResolvedValue(connection({ kind: "signed_out", user: null }));
    apiMocks.larkRecord.mockClear();
    await renderApp("/p/proj-1/requirements/lark/rec1");
    expect($("lark-gate")?.textContent).toContain("用 Lark 登录后显示这一行");
    // 读不到时显示锚点的标题快照（锚点在云端，不用 Lark 登录）。
    expect($("lark-anchor-fallback")?.textContent).toContain("注册流程简化");
    expect($("lark-anchor-fallback")?.textContent).toContain("LK-12");
    expect(apiMocks.larkRecord).not.toHaveBeenCalled();
  });
});

describe("接入向导", () => {
  const inspectResult = (patch: Partial<LarkInspectDto> = {}): LarkInspectDto => ({
    site: "lark",
    linkKind: "base",
    baseToken: "bascnBase1",
    baseName: "迭代计划",
    linkBase: "https://acme.larksuite.com/base/bascnBase1",
    tables: [{ id: "tblReq", name: "需求" }],
    missingTableId: null,
    table: { id: "tblReq", name: "需求" },
    viewId: "vewDev",
    views: [
      { id: "vewAll", name: "全部", type: "grid" },
      { id: "vewDev", name: "开发中", type: "kanban" },
    ],
    fields: [
      { id: "fldTitle", name: "需求名", type: 1, uiType: "Text", isPrimary: true, options: [] },
      { id: "fldStatus", name: "状态", type: 3, uiType: "SingleSelect", isPrimary: false, options: [{ id: "o1", name: "开发中", color: 5 }] },
      { id: "fldPri", name: "优先级", type: 3, uiType: "SingleSelect", isPrimary: false, options: [{ id: "p0", name: "P0", color: 11 }] },
      { id: "fldProgress", name: "进展", type: 1, uiType: "Text", isPrimary: false, options: [] },
    ],
    guessedMapping: { title: "fldTitle", column: "fldStatus", priority: "fldPri", assignee: null, tags: [], links: [], sections: ["fldProgress"] },
    preview: [
      {
        recordId: "rec1",
        cells: {
          fldTitle: { kind: "text", text: "注册流程简化" },
          fldStatus: { kind: "select", text: "开发中", options: [{ name: "开发中", color: 5 }] },
          fldPri: { kind: "select", text: "P0", options: [{ name: "P0", color: 11 }] },
          fldProgress: { kind: "text", text: "完成手机号登录改造" },
        },
      },
    ],
    ...patch,
  });

  it("粘贴链接 → 识别 → 猜的对应与前几行的卡片预览 → 接入（写进项目配置，表链接带表与视图）", async () => {
    apiMocks.larkInspect.mockResolvedValue(inspectResult());
    apiMocks.putExternalBoard.mockResolvedValue(config());
    const onOpenChange = vi.fn();
    const onSaved = vi.fn();
    await renderPlain(<ConnectLarkBoardDialog open onOpenChange={onOpenChange} projectId="proj-1" mode="connect" current={null} onSaved={onSaved} />);
    expect($("lark-connect-save")?.hasAttribute("disabled")).toBe(true);
    const input = $("lark-connect-url") as HTMLInputElement;
    await act(async () => typeInto(input, "https://acme.larksuite.com/base/bascnBase1?table=tblReq&view=vewDev"));
    await click($("lark-connect-inspect"));
    expect(apiMocks.larkInspect).toHaveBeenCalledWith({ url: "https://acme.larksuite.com/base/bascnBase1?table=tblReq&view=vewDev" });
    expect($("lark-connect-recognized")?.textContent).toBe("多维表格「迭代计划」 · 表「需求」 · 视图「开发中」");
    const selects = $$("lark-map-select").map((select) => [select.dataset["larkSlot"], select.textContent]);
    expect(selects).toEqual([
      ["title", "需求名"],
      ["column", "状态"],
      ["priority", "优先级"],
      ["assignee", "不对应"],
    ]);
    const preview = $("lark-connect-preview")!;
    expect(preview.textContent).toContain("开发中");
    expect(preview.querySelector('[data-testid="lark-card"]')?.textContent).toContain("注册流程简化");
    expect(preview.querySelector('[data-testid="lark-priority"]')?.textContent).toBe("P0");
    await click($("lark-connect-save"));
    expect(apiMocks.putExternalBoard).toHaveBeenCalledWith("proj-1", {
      source: "lark",
      site: "lark",
      baseToken: "bascnBase1",
      tableId: "tblReq",
      viewId: "vewDev",
      url: "https://acme.larksuite.com/base/bascnBase1?table=tblReq&view=vewDev",
      tableName: "需求",
      fieldMapping: inspectResult().guessedMapping,
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onSaved).toHaveBeenCalledWith("connect");
  });

  it("没登录 Lark：顶部就地登录，「识别」不可用；链接没指明表时让人选表", async () => {
    apiMocks.larkConnection.mockResolvedValue(connection({ kind: "signed_out", user: null }));
    await renderPlain(<ConnectLarkBoardDialog open onOpenChange={() => undefined} projectId="proj-1" mode="connect" current={null} onSaved={() => undefined} />);
    expect($("lark-gate")?.dataset["state"]).toBe("login");
    expect($("lark-gate")?.textContent).toContain("用 Lark 登录后接入");
    expect($("lark-connect-inspect")?.hasAttribute("disabled")).toBe(true);
    await act(async () => root!.unmount());
    root = null;

    apiMocks.larkConnection.mockResolvedValue(connection());
    apiMocks.larkInspect.mockResolvedValue(inspectResult({ table: null, tables: [{ id: "tblReq", name: "需求" }, { id: "tblBug", name: "缺陷" }], fields: [], guessedMapping: null, preview: [], viewId: null }));
    await renderPlain(<ConnectLarkBoardDialog open onOpenChange={() => undefined} projectId="proj-1" mode="connect" current={null} onSaved={() => undefined} />);
    await act(async () => typeInto($("lark-connect-url") as HTMLInputElement, "https://acme.larksuite.com/wiki/wikcn1"));
    await click($("lark-connect-inspect"));
    expect($("lark-connect-table")).not.toBeNull();
    expect(document.body.textContent).toContain("这个多维表格里有几张表，请选一张。");
    expect($("lark-connect-mapping")).toBeNull();
  });

  it("链接里的表找不到：说明并让人重新选表", async () => {
    apiMocks.larkInspect.mockResolvedValue(
      inspectResult({ table: null, missingTableId: "tblGone", tables: [{ id: "tblReq", name: "需求" }, { id: "tblBug", name: "缺陷" }], fields: [], guessedMapping: null, preview: [], viewId: null }),
    );
    await renderPlain(<ConnectLarkBoardDialog open onOpenChange={() => undefined} projectId="proj-1" mode="connect" current={null} onSaved={() => undefined} />);
    await act(async () => typeInto($("lark-connect-url") as HTMLInputElement, "https://acme.larksuite.com/base/bascnBase1?table=tblGone"));
    await click($("lark-connect-inspect"));
    expect($("lark-connect-missing-table")?.textContent).toContain("链接里的表在这个多维表格里找不到了");
    expect($("lark-connect-table")).not.toBeNull();
  });

  it("改字段对应：云端交回的字段对应键顺序不同、内容没变，不算有未保存的修改（Esc 直接关）", async () => {
    apiMocks.larkInspect.mockResolvedValue(inspectResult());
    const mapping = inspectResult().guessedMapping!;
    // jsonb 交回的键顺序与本地不同。
    const reordered = { tags: mapping.tags, links: mapping.links, title: mapping.title, column: mapping.column, assignee: mapping.assignee, priority: mapping.priority, sections: mapping.sections };
    const onOpenChange = vi.fn();
    await renderPlain(
      <ConnectLarkBoardDialog open onOpenChange={onOpenChange} projectId="proj-1" mode="edit" current={config({ fieldMapping: reordered, viewId: "vewDev" })} onSaved={() => undefined} />,
    );
    expect($("lark-connect-mapping")).not.toBeNull();
    await act(async () => {
      document.querySelector('[data-testid="form-dialog"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await flush();
    expect($("form-dialog-discard")).toBeNull();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("识别失败按原因说明（站点不同）", async () => {
    apiMocks.larkInspect.mockRejectedValue(new ApiClientError(409, "LARK_SITE_MISMATCH", "这张表在 飞书，而你设置的 Lark 应用属于 Lark 国际版"));
    await renderPlain(<ConnectLarkBoardDialog open onOpenChange={() => undefined} projectId="proj-1" mode="connect" current={null} onSaved={() => undefined} />);
    await act(async () => typeInto($("lark-connect-url") as HTMLInputElement, "https://acme.feishu.cn/base/x"));
    await click($("lark-connect-inspect"));
    expect($("inline-error")?.textContent).toContain("没能识别：这张表在 飞书");
  });

  it("改字段对应：用已接的表自动识别一次，保留现有对应（去掉已被删的字段），按钮是「保存」", async () => {
    apiMocks.larkInspect.mockResolvedValue(inspectResult());
    const current = config({ fieldMapping: { ...config().fieldMapping, priority: "fldGone", sections: ["fldProgress", "fldGone2"] } });
    await renderPlain(<ConnectLarkBoardDialog open onOpenChange={() => undefined} projectId="proj-1" mode="edit" current={current} onSaved={() => undefined} />);
    expect(apiMocks.larkInspect).toHaveBeenCalledWith({ url: TABLE_URL, tableId: "tblReq" });
    const priority = $$("lark-map-select").find((select) => select.dataset["larkSlot"] === "priority");
    expect(priority?.textContent).toBe("不对应");
    const sections = $$("lark-map-multi").find((select) => select.dataset["larkSlot"] === "sections");
    expect(sections?.textContent).toBe("进展");
    expect($("lark-connect-save")?.textContent).toBe("保存");
  });
});

describe("纯逻辑", () => {
  it("Lark 选项颜色：序号到色相与深浅（对过的序号）、超出范围与没有颜色", () => {
    expect(larkColor(0)).toEqual({ hue: "blue", shade: "soft" });
    expect(larkColor(10)).toEqual({ hue: "neutral", shade: "soft" });
    expect(larkColor(11)).toEqual({ hue: "red", shade: "base" });
    expect(larkColor(12)).toEqual({ hue: "orange", shade: "base" });
    expect(larkColor(13)).toEqual({ hue: "yellow", shade: "base" });
    expect(larkColor(15)).toEqual({ hue: "green", shade: "base" });
    expect(larkColor(17)).toEqual({ hue: "wathet", shade: "base" });
    expect(larkColor(18)).toEqual({ hue: "blue", shade: "base" });
    expect(larkColor(20)).toEqual({ hue: "purple", shade: "base" });
    expect(larkColor(32)).toEqual({ hue: "neutral", shade: "strong" });
    expect(larkColor(54)).toEqual({ hue: "neutral", shade: "strong" });
    expect(larkColor(55)).toBeNull();
    expect(larkColor(-1)).toBeNull();
    expect(larkColor(1.5)).toBeNull();
    expect(larkChipClass(11)).toBe("bg-lark-red text-foreground");
    expect(larkChipClass(32)).toBe("bg-lark-neutral-strong text-white");
    expect(larkChipClass(null)).toBeNull();
  });

  it("日期按 Lark 字段的显示格式（本机时区）；没给格式或认不出时用 SuDuo 的格式", () => {
    const iso = "2026-10-16T12:34:56.000Z";
    const local = new Date(iso);
    const pad = (value: number) => String(value).padStart(2, "0");
    const ymd = [String(local.getFullYear()), pad(local.getMonth() + 1), pad(local.getDate())];
    const fallback = (value: string) => `fallback:${value}`;
    expect(formatLarkDate(iso, "yyyy/MM/dd", fallback)).toBe(ymd.join("/"));
    expect(formatLarkDate(iso, "yyyy-MM-dd HH:mm", fallback)).toBe(`${ymd.join("-")} ${pad(local.getHours())}:${pad(local.getMinutes())}`);
    expect(formatLarkDate(iso, "MM/dd/yyyy", fallback)).toBe(`${ymd[1]!}/${ymd[2]!}/${ymd[0]!}`);
    expect(formatLarkDate(iso, undefined, fallback)).toBe(`fallback:${iso}`);
    expect(formatLarkDate(iso, "EEE, yyyy", fallback)).toBe(`fallback:${iso}`);
    expect(formatLarkDate("not-a-date", "yyyy/MM/dd", fallback)).toBe("not-a-date");
  });

  it("负责人字段的类别：人员类显示头像，文本等其他字段原样显示", () => {
    const mapping = config().fieldMapping;
    const field = (type: number) => [{ id: mapping.assignee!, name: "负责人", type, uiType: null, isPrimary: false, options: [] }];
    expect(assigneeKindOf(field(11), mapping)).toBe("people");
    expect(assigneeKindOf(field(1003), mapping)).toBe("people");
    expect(assigneeKindOf(field(1), mapping)).toBe("text");
    expect(assigneeKindOf([], mapping)).toBe("text");
  });

  it("筛选、更新时间、地址参数、预览卡片", () => {
    const records = boardData().records;
    expect(filterRecords(records, { query: "小王" }).map((item) => item.recordId)).toEqual(["rec3"]);
    expect(filterRecords(records, { query: "账号" }).map((item) => item.recordId)).toEqual(["rec1"]);
    expect(filterRecords(records, { tags: ["订单"] }).map((item) => item.recordId)).toEqual(["rec3"]);
    expect(filterRecords(records, { column: "opt:待办" }).map((item) => item.recordId)).toEqual(["rec2"]);
    const t = messagesFor("zh-CN");
    const now = Date.parse("2026-10-17T10:30:00.000Z");
    expect(updatedLabel("2026-10-17T10:30:00.000Z", now, t)).toBe("刚刚更新");
    expect(updatedLabel("2026-10-17T10:25:00.000Z", now, t)).toBe("5 分钟前更新");
    expect(validateLarkBoardSearch({ board: "lark", pri: ["P0", ""], tag: "账号", lview: "", lark: "rec 1", col: "opt:x" })).toEqual({
      board: "lark",
      pri: ["P0"],
      tag: ["账号"],
      lview: "",
      col: "opt:x",
    });
    expect(previewRecord({ recordId: "r", cells: { a: { kind: "text", text: "标题" } } }, { title: "a", column: "b", priority: null, assignee: null, tags: [], links: [], sections: [] })).toMatchObject({
      title: "标题",
      column: "empty",
      columnName: null,
    });
  });

  it("推送：白名单收下外部看板的两种事件；外部看板变了整组失效、锚点的动态只失效那一个", async () => {
    const base = { id: "e1", projectId: "proj-1", occurredAt: "2026-10-17T00:00:00.000Z" };
    expect(parseRequirementsEvent(JSON.stringify({ ...base, type: "external_board.changed" }))).toMatchObject({ type: "external_board.changed" });
    expect(parseRequirementsEvent(JSON.stringify({ ...base, type: "external_item.changed", externalItemId: "item-1", what: "activity" }))).toMatchObject({
      externalItemId: "item-1",
    });
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    invalidateForEvent(client, { ...base, type: "external_board.changed" } as RequirementsEventDto);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: larkBoardKeys.project("proj-1") });
    invalidate.mockClear();
    // 写入记录：有人写了 Lark，这个项目的行详情、锚点马上重读，看板先标过期、合并一会儿后重读（X7 复核 M3），这一行的动态也重读。
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const refetch = vi.spyOn(client, "refetchQueries");
    invalidateForEvent(client, { ...base, type: "external_item.changed", externalItemId: "item-1", what: "activity" } as RequirementsEventDto);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: larkBoardKeys.records("proj-1") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: larkBoardKeys.items("proj-1") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: larkBoardKeys.boards("proj-1"), refetchType: "none" });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: larkBoardKeys.activity("item-1") });
    // 连续写入：看板只重读一次。
    vi.advanceTimersByTime(1_000);
    invalidateForEvent(client, { ...base, type: "external_item.changed", externalItemId: "item-2", what: "activity" } as RequirementsEventDto);
    // 失效本身也会经 refetchQueries 重取（行详情、锚点）；合并后的看板重读是带 predicate 的那一次。
    const boardRefetches = () => refetch.mock.calls.filter(([filters]) => (filters as { predicate?: unknown } | undefined)?.predicate !== undefined);
    try {
      vi.advanceTimersByTime(BOARD_REFRESH_DELAY_MS - 1);
      expect(boardRefetches()).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(boardRefetches()).toHaveLength(1);
      expect(boardRefetches()[0]![0]).toMatchObject({ queryKey: larkBoardKeys.boards("proj-1"), type: "active" });
    } finally {
      vi.useRealTimers();
    }
    invalidate.mockClear();
    // 提案的新建 / 不用了不改 Lark：只重取锚点与这一行的动态，不重读整张表。
    invalidateForEvent(client, { ...base, type: "external_item.changed", externalItemId: "item-1", what: "proposals" } as RequirementsEventDto);
    expect(invalidate).not.toHaveBeenCalledWith(expect.objectContaining({ queryKey: larkBoardKeys.boards("proj-1") }));
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: larkBoardKeys.records("proj-1") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: larkBoardKeys.activity("item-1") });
    invalidate.mockClear();
    // 只是锚点本身变了（标题快照）：只重取锚点列表。
    invalidateForEvent(client, { ...base, type: "external_item.changed", externalItemId: "item-1", what: "item" } as RequirementsEventDto);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: larkBoardKeys.items("proj-1") });
  });
});

describe("英文界面", () => {
  it("Lark 看板、速览、空态与接入向导都是英文（表里的数据原样）", async () => {
    applyLocalePreference("en");
    apiMocks.larkBoard.mockResolvedValue(
      boardData({
        source: { ...boardData().source, tableName: "Requirements" },
        columns: [{ key: "opt:Todo", name: "Todo", color: 0 }, { key: "empty", name: null, color: null }],
        records: [
          { recordId: "rec1", title: "Sign-up", column: "opt:Todo", priority: { name: "P0", color: 11 }, assignee: ["Li"], tags: [{ name: "Account", color: null }], summary: "" },
          { recordId: "rec2", title: "", column: "empty", priority: null, assignee: [], tags: [], summary: "" },
        ],
        truncated: true,
        mappingIssues: [{ slot: "tags", fieldId: "x", problem: "missing" }],
      }),
    );
    apiMocks.larkRecord.mockResolvedValue(record({ title: "Sign-up", column: { name: "Todo", color: 0 }, priority: null, assignee: [], tags: [], sections: [], links: [] }));
    apiMocks.externalBoard.mockResolvedValue({ board: config({ tableName: "Requirements" }) });
    await renderApp("/p/proj-1/requirements?board=lark&lark=rec1");
    const page = $("lark-requirements-page")!;
    expect(page.textContent).toContain("From Lark “Requirements”");
    expect(page.textContent).toContain("No column");
    expect(page.textContent).toContain("(Untitled)");
    expect(page.textContent).toContain("only the first 5,000 are shown");
    expect(page.textContent).toContain("Fix in Project settings");
    expect(page.textContent).toContain("Lark board");
    expect(page.textContent).not.toMatch(CJK);
    expect($("lark-peek")?.textContent).toContain("This row hasn't been used in SuDuo yet.");
  });
});
