// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider, useParams, useSearch, type AnyRouter } from "@tanstack/react-router";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalDto, LarkBoardColumnDto, LarkBoardRecordDto, LarkChangePreviewDto, LarkConnectionDto, LarkRecordDto, SessionContextDto, SessionListItemDto } from "@suduo/client-contracts";
import type { ExternalItemDto } from "@suduo/cloud-contracts";

const apiMocks = vi.hoisted(() => ({
  createLarkRecordSession: vi.fn(),
  createRequirementsSession: vi.fn(),
  createRequirementsProjectSession: vi.fn(),
  inspectLocalDir: vi.fn(),
  listRequirementsMappings: vi.fn(),
  listRequirementsSessions: vi.fn(),
  listLocalAgents: vi.fn(),
  listLocalAgentsDetected: vi.fn(),
  larkConnection: vi.fn(),
  larkRecord: vi.fn(),
  larkRecordComments: vi.fn(),
  getProjectKnowledge: vi.fn(),
  externalBoard: vi.fn(),
  externalItems: vi.fn(),
  externalItemActivity: vi.fn(),
  startLarkLogin: vi.fn(),
  larkLoginStatus: vi.fn(),
  cancelLarkLogin: vi.fn(),
  requirementsSettings: vi.fn(),
  testRequirementsSettings: vi.fn(),
}));
const launcherMock = vi.hoisted(() => ({ launch: vi.fn(), launching: false }));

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
// 外壳的开工能力：Lark 详情页的「开工」交给它（这里只看交过去的请求）。
vi.mock("../src/app/shell/SessionLauncher.js", () => ({
  useOptionalSessionLauncher: () => launcherMock,
  useSessionLauncher: () => launcherMock,
}));

const { StartSessionDialog } = await import("../src/features/requirements/components/StartSessionDialog.js");
const { ApprovalDock } = await import("../src/features/sessions/ApprovalDock.js");
const { RequirementMaterials } = await import("../src/components/RequirementMaterials.js");
const { LarkSessionBanner, larkUnavailableInEvents } = await import("../src/features/lark/LarkSessionBanner.js");
const { LarkDetailPage, validateLarkDetailSearch } = await import("../src/features/lark/board/LarkDetailPage.js");
const { LarkBoardView } = await import("../src/features/lark/board/LarkBoardViews.js");
const { sessionMarkers } = await import("../src/features/lark/board/model.js");
const { SessionList } = await import("../src/features/sessions/SessionList.js");
const { matchesSearch } = await import("../src/features/sessions/session-list.js");
const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
const { applyLocalePreference } = await import("../src/i18n/locale.js");

/**
 * 需求看板接入 Lark X4（会话）的界面：开工对话框从 Lark 的一行开（已登录 / 没登录推荐登录与「仍然开工」/ 已有会话）、
 * Lark 写入确认卡（改字段、新建、删除，英文界面）、会话右栏的 Lark 行、会话顶部的「Lark 未登录」横幅、会话列表的 LK-n、
 * Lark 行详情的右栏与开工、看板列头的颜色点与「会话进行中」。
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const CJK = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const USER = { id: "user-1", displayName: "小苏" };

function connection(kind: LarkConnectionDto["kind"]): LarkConnectionDto {
  return {
    kind,
    app: kind === "no_app" ? null : { site: "lark", appId: "cli_x", appIdMasked: "cli_x", secretSet: true, consoleUrl: "https://open.larksuite.com/app/cli_x" },
    user: kind === "signed_in" ? { name: "小苏", avatarUrl: null, openId: "ou_1", tenantKey: null } : null,
    authorizedAt: null,
    accessExpiresAt: null,
    refreshExpiresAt: null,
    grantedScopes: [],
    missingScopes: [],
    reason: null,
    reloginSince: null,
    pendingLogin: null,
    proxyNote: null,
    saveFailed: false,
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

function larkRecord(patch: Partial<LarkRecordDto> = {}): LarkRecordDto {
  return {
    recordId: "rec1",
    site: "lark",
    baseToken: "bascnBase1",
    tableId: "tblReq",
    fromCurrentTable: true,
    title: "注册流程简化",
    sharedUrl: "https://acme.larksuite.com/record/rec1",
    column: { name: "开发中", color: 5 },
    priority: { name: "P1", color: 2 },
    assignee: ["小李"],
    tags: [{ name: "账号", color: 4 }],
    sections: [{ fieldId: "fldProgress", name: "进展", text: "10/16 完成手机号登录改造" }],
    links: [],
    fields: [],
    externalItem: anchor(),
    fetchedAt: new Date().toISOString(),
    ...patch,
  };
}

const sessionDto = (id: string, title = "会话") => ({
  id,
  projectId: "local-1",
  title,
  state: "active",
  purpose: "general",
  approvalMode: "ask",
  createdAt: 1,
  updatedAt: 2,
  lastActivityAt: 3,
  version: 1,
  threads: [],
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let router: AnyRouter | null = null;

async function flush(rounds = 8) {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function render(view: ReactElement, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<QueryClientProvider client={client}><TooltipProvider>{view}</TooltipProvider></QueryClientProvider>));
  await flush();
  return host;
}

/** 要用到站内链接（Link）的组件：放进一个最小的路由里渲染。 */
async function renderRouted(view: ReactElement) {
  const rootRoute = createRootRoute({ component: () => view });
  const settings = createRoute({ getParentRoute: () => rootRoute, path: "/settings/$section", component: () => null });
  router = createRouter({ routeTree: rootRoute.addChildren([settings]), history: createMemoryHistory({ initialEntries: ["/"] }) });
  return render(<RouterProvider router={router} />);
}

const button = (name: string) => Array.from(document.body.querySelectorAll("button")).find((element) => element.textContent?.trim() === name);
const $ = (testid: string) => document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);

beforeEach(() => {
  applyLocalePreference("zh-CN");
  apiMocks.listRequirementsMappings.mockResolvedValue({ items: [{ remoteProjectId: "proj-1", localProjectId: "local-1", rootPath: "/code/shop", localProjectName: "商城", lastValidatedAt: 1 }] });
  apiMocks.inspectLocalDir.mockResolvedValue({ path: "/code/shop", exists: true, isDirectory: true, readable: true, writable: true, isGitRepo: true, branch: "main", linkedRemoteProjectIds: [] });
  apiMocks.listRequirementsSessions.mockResolvedValue({ items: [] });
  // 不给本机 Agent 列表：按默认 Agent 直接开工（同 requirements-dialogs 的测试）。
  apiMocks.createLarkRecordSession.mockResolvedValue(sessionDto("s-lark", "注册流程简化"));
  apiMocks.larkConnection.mockResolvedValue(connection("signed_in"));
  apiMocks.larkRecord.mockResolvedValue(larkRecord());
  apiMocks.larkRecordComments.mockResolvedValue({ recordId: "rec1", comments: [], truncated: false, namesAvailable: true, unattributed: 0, fetchedAt: new Date().toISOString() });
  apiMocks.externalBoard.mockResolvedValue({ board: { id: "board-1", baseToken: "bascnBase1", tableId: "tblReq" } });
  apiMocks.externalItems.mockResolvedValue({ items: [anchor()] });
  apiMocks.externalItemActivity.mockResolvedValue({ items: [], nextCursor: null });
  launcherMock.launch.mockReset();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  router = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("开工对话框：从 Lark 的一行开（需求 4.5、R27）", () => {
  const request = { kind: "external" as const, remoteProjectId: "proj-1", recordId: "recOld", baseToken: "bascnBase1", tableId: "tblOld", title: "旧表里的一行" };

  it("已登录：直接开，交给本机服务的是行 id 与旧表的 base / table", async () => {
    const onReady = vi.fn();
    await render(<StartSessionDialog request={request} subject="LK-3 旧表里的一行" onClose={() => undefined} onReady={onReady} />);
    expect(apiMocks.createLarkRecordSession).toHaveBeenCalledWith("proj-1", "recOld", {}, { baseToken: "bascnBase1", tableId: "tblOld" });
    expect(onReady).toHaveBeenCalledWith(expect.objectContaining({ id: "s-lark" }), false);
  });

  it("没登录 Lark：顶部说明「需求卡只有标题与链接」，主要按钮「用 Lark 登录（推荐）」，「仍然开工」照样开", async () => {
    apiMocks.larkConnection.mockResolvedValue(connection("signed_out"));
    const onReady = vi.fn();
    await render(<StartSessionDialog request={request} subject="LK-3" onClose={() => undefined} onReady={onReady} />);
    expect($("start-lark-gate")?.textContent).toContain("没登录 Lark，需求卡只有标题与链接");
    expect($("start-lark-login")?.textContent).toBe("用 Lark 登录（推荐）");
    expect(apiMocks.createLarkRecordSession).not.toHaveBeenCalled();
    await act(async () => button("仍然开工")?.click());
    await flush();
    expect(apiMocks.createLarkRecordSession).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledWith(expect.objectContaining({ id: "s-lark" }), false);
  });

  it("说明跟着连接状态走（X7 复核 M2）：在别处登录了（连接状态变成已登录），不再说「未登录」、不再申请授权码，直接接着开工，只开一次", async () => {
    apiMocks.larkConnection.mockResolvedValue(connection("signed_out"));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onReady = vi.fn();
    await render(<StartSessionDialog request={request} subject="LK-3" onClose={() => undefined} onReady={onReady} />, client);
    expect($("start-lark-gate")?.dataset["state"]).toBe("signed_out");
    // 另一个标签页里登录了：连接状态重取（回到窗口、提醒、定时）后是已登录。
    apiMocks.larkConnection.mockResolvedValue(connection("signed_in"));
    await act(async () => client.invalidateQueries({ queryKey: ["lark", "connection"] }));
    await flush();
    expect(apiMocks.startLarkLogin).not.toHaveBeenCalled();
    expect(apiMocks.createLarkRecordSession).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledWith(expect.objectContaining({ id: "s-lark" }), false);
    await act(async () => client.invalidateQueries({ queryKey: ["lark", "connection"] }));
    await flush();
    expect(apiMocks.createLarkRecordSession).toHaveBeenCalledTimes(1);
  });

  it("说明跟着连接状态走：打开时没登录、之后变成登录过期，说明与按钮跟着换成「重新登录」", async () => {
    apiMocks.larkConnection.mockResolvedValue(connection("signed_out"));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await render(<StartSessionDialog request={request} subject="LK-3" onClose={() => undefined} onReady={() => undefined} />, client);
    expect($("start-lark-login")?.textContent).toBe("用 Lark 登录（推荐）");
    apiMocks.larkConnection.mockResolvedValue(connection("needs_relogin"));
    await act(async () => client.invalidateQueries({ queryKey: ["lark", "connection"] }));
    await flush();
    expect($("start-lark-gate")?.dataset["state"]).toBe("needs_relogin");
    expect($("start-lark-login")?.textContent).toBe("重新登录（推荐）");
  });

  it("没设置应用：主要动作是去设置；登录过期：重新登录（推荐）", async () => {
    apiMocks.larkConnection.mockResolvedValue(connection("no_app"));
    await renderRouted(<StartSessionDialog request={request} subject="LK-3" onClose={() => undefined} onReady={() => undefined} />);
    expect($("start-lark-gate")?.dataset["state"]).toBe("no_app");
    expect($("start-lark-setup")?.textContent).toBe("去设置");
    await act(async () => root?.unmount());
    apiMocks.larkConnection.mockResolvedValue(connection("needs_relogin"));
    await render(<StartSessionDialog request={request} subject="LK-3" onClose={() => undefined} onReady={() => undefined} />);
    expect($("start-lark-gate")?.textContent).toContain("Lark 登录已过期");
    expect($("start-lark-login")?.textContent).toBe("重新登录（推荐）");
  });

  it("这一行已有本机会话：先问继续还是新开（按外部条目认，不按需求）", async () => {
    apiMocks.listRequirementsSessions.mockResolvedValue({
      items: [
        { session: sessionDto("s-old", "上次的会话"), requirement: null, externalItem: { externalItemId: "item-3", number: 3, title: "旧表里的一行", recordId: "recOld", baseToken: "bascnBase1", tableId: "tblOld" } },
        { session: sessionDto("s-other", "别的行"), requirement: null, externalItem: { externalItemId: "item-4", number: 4, title: "x", recordId: "recOther", baseToken: "bascnBase1", tableId: "tblOld" } },
      ],
    });
    const onReady = vi.fn();
    await render(<StartSessionDialog request={request} subject="LK-3" onClose={() => undefined} onReady={onReady} />);
    expect(document.body.textContent).toContain("已经有 1 个本机会话");
    await act(async () => Array.from(document.body.querySelectorAll("button")).find((element) => element.textContent?.includes("上次的会话"))?.click());
    expect(onReady).toHaveBeenCalledWith(expect.objectContaining({ id: "s-old" }), false);
    expect(apiMocks.createLarkRecordSession).not.toHaveBeenCalled();
  });
});

describe("Lark 写入确认卡（需求 11.3；技术设计 K10、K11）", () => {
  const card = (change: LarkChangePreviewDto | undefined, tool: string, withSession = true, args: Record<string, unknown> = { fields: { 状态: "测试中" } }): ApprovalDto =>
    ({
      id: "ap-lark",
      sessionId: "s1",
      threadRef: { runtimeId: "codex", runtimeKind: "codex", threadId: "t" },
      turnRef: null,
      kind: "other",
      status: "pending",
      decision: null,
      request: {
        nativeMethod: "mcpServer/elicitation/request",
        subject: "tool",
        options: [{ id: "accept", decision: "accept" }, ...(withSession ? [{ id: "acceptForSession", decision: "acceptForSession" }] : []), { id: "decline", decision: "decline" }],
        request: { tool },
        toolCall: {
          tool,
          upstreamTool: null,
          source: { kind: "suduo" },
          risk: "write",
          arguments: args,
          agentId: "codex",
          agentName: "Codex",
          channel: "agent",
          expiresAt: null,
          ...(change === undefined ? {} : { larkChange: change }),
        },
      },
      requestedAt: 1,
      decidedAt: null,
      version: 1,
    }) as unknown as ApprovalDto;
  const update: LarkChangePreviewDto = {
    operation: "update",
    record: { recordId: "rec1", title: "注册流程简化", code: "LK-12" },
    fields: [
      { name: "状态", current: "开发中", next: "测试中" },
      { name: "进展", current: "…完成手机号登录改造", next: "…完成手机号登录改造\n10/17 已接入验证码服务", appended: "10/17 已接入验证码服务" },
    ],
    identity: { name: "小苏" },
  };
  const renderReady = async (approval: ApprovalDto, onDecide = vi.fn().mockResolvedValue(undefined)) => {
    const node = await render(<ApprovalDock approvals={[approval]} onDecide={onDecide} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });
    return { node, onDecide };
  };
  const buttons = (node: HTMLElement) => [...node.querySelectorAll<HTMLButtonElement>("footer button")].map((element) => element.textContent?.trim());

  it("改字段：标题、行与以谁的身份、「字段 / 当前 / 写入后」（追加显示 + 那段）、原始参数收起；三个按钮", async () => {
    const { node, onDecide } = await renderReady(card(update, "lark_record_update"));
    expect($("approval-card")?.dataset["variant"]).toBe("lark-update");
    expect($("tool-call-title")?.textContent).toBe("Codex 想写入 Lark");
    expect($("lark-change-target")?.textContent).toBe("注册流程简化（LK-12） · 以 小苏 的 Lark 身份写入");
    const rows = [...node.querySelectorAll('[data-testid="lark-change-row"]')].map((row) => row.textContent);
    expect(rows[0]).toBe("状态开发中测试中");
    expect($("lark-change-appended")?.textContent).toBe("+ 10/17 已接入验证码服务");
    expect($("tool-call-params")).toBeNull();
    await act(async () => $("lark-change-raw-toggle")?.click());
    expect($("tool-call-params")?.textContent).toContain('"状态": "测试中"');
    expect(buttons(node)).toEqual(["拒绝", "完全同意", "同意"]);
    await act(async () => $("approval-accept")?.click());
    expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ id: "ap-lark" }), "accept", "accept");
  });

  it("新建：只列字段与值；读不到当前值时写明", async () => {
    const { node } = await renderReady(
      card({ operation: "create", record: { recordId: null, title: "", code: null }, fields: [{ name: "需求名", current: null, next: "新需求" }], identity: { name: "小苏" }, previewError: "timeout" }, "lark_record_create"),
    );
    expect($("tool-call-title")?.textContent).toBe("Codex 想在 Lark 里新建一行");
    expect($("lark-change-target")?.textContent).toBe("新的一行 · 以 小苏 的 Lark 身份写入");
    expect([...node.querySelectorAll("[data-testid='lark-change-table'] th[scope='col']")].map((cell) => cell.textContent)).toEqual(["字段", "写入后"]);
    expect($("lark-change-preview-error")?.textContent).toContain("5 秒内没读到当前值");
  });

  it("删除：危险样式与说明，只有「拒绝 / 删除这一行」（没有完全同意）", async () => {
    const { node, onDecide } = await renderReady(
      card({ operation: "delete", record: { recordId: "rec1", title: "注册流程简化", code: "LK-12" }, fields: [], identity: { name: "小苏" } }, "lark_record_delete", false),
    );
    expect($("approval-card")?.dataset["variant"]).toBe("lark-delete");
    expect($("approval-card")?.className).toContain("border-danger");
    expect($("tool-call-title")?.textContent).toBe("Codex 想删除 Lark 里的一行");
    expect($("lark-change-target")?.textContent).toBe("注册流程简化（LK-12） · 以 小苏 的 Lark 身份删除");
    expect($("lark-change-delete-warning")?.textContent).toBe("Lark 里删除后可能无法恢复。删除每次都要确认。");
    expect($("lark-change-table")).toBeNull();
    expect(buttons(node)).toEqual(["拒绝", "删除这一行"]);
    expect($("approval-accept-session")).toBeNull();
    await act(async () => $("approval-accept")?.click());
    expect(onDecide).toHaveBeenCalledWith(expect.anything(), "accept", "accept");
  });

  it("出卡前的补充失败、卡上没带预览（X4 复核）：删除卡按工具名照样是删除卡，写明行 id，没有完全同意", async () => {
    // 卡上声明的选项万一带了「完全同意」，删除卡也不给（按工具名定）。
    const { node } = await renderReady(card(undefined, "lark_record_delete", true, { record_id: "recGone" }));
    expect($("approval-card")?.dataset["variant"]).toBe("lark-delete");
    expect($("approval-card")?.className).toContain("border-danger");
    expect($("tool-call-title")?.textContent).toBe("Codex 想删除 Lark 里的一行");
    expect($("lark-change-target")?.textContent).toBe("行 recGone");
    expect($("lark-change-delete-warning")?.textContent).toBe("Lark 里删除后可能无法恢复。删除每次都要确认。");
    expect($("lark-change-preview-error")?.textContent).toBe("没拿到这一行的预览，下面按原始参数列出要写入的内容。");
    expect(buttons(node)).toEqual(["拒绝", "删除这一行"]);
  });

  it("卡上没带预览的改字段：按原始参数列出要写的字段（追加显示 + 那段），写明行 id", async () => {
    const { node } = await renderReady(card(undefined, "lark_record_update", true, { record_id: "rec7", fields: { 状态: "测试中", 进展: { append: "10/17 接入验证码" }, 工时: 3 } }));
    expect($("approval-card")?.dataset["variant"]).toBe("lark-update");
    expect($("approval-card")?.className).not.toContain("border-danger");
    expect($("lark-change-target")?.textContent).toBe("行 rec7");
    const rows = [...node.querySelectorAll('[data-testid="lark-change-row"]')].map((row) => row.textContent);
    expect(rows).toEqual(["状态（空）测试中", "进展（空）+ 10/17 接入验证码", "工时（空）3"]);
    expect(buttons(node)).toEqual(["拒绝", "完全同意", "同意"]);
  });

  it("还没有锚点代号时写行 id；值太长被截断时写明「只显示前 N 字」", async () => {
    await renderReady(
      card(
        {
          operation: "update",
          record: { recordId: "rec1", title: "注册流程简化", code: null },
          fields: [{ name: "进展", current: `${"长".repeat(2000)}…`, next: `${"长".repeat(2000)}…`, appended: "新的一段", clipped: true }],
          identity: { name: "小苏" },
        },
        "lark_record_update",
      ),
    );
    expect($("lark-change-target")?.textContent).toBe("注册流程简化（rec1） · 以 小苏 的 Lark 身份写入");
    expect($("lark-change-clipped")?.textContent).toBe("内容较长，只显示前 2000 字；写入照完整内容。");
  });

  it("英文界面：没有中文的框架文字", async () => {
    applyLocalePreference("en");
    const { node } = await renderReady(card(update, "lark_record_update"));
    expect($("tool-call-title")?.textContent).toBe("Codex wants to write to Lark");
    expect($("lark-change-target")?.textContent).toBe("注册流程简化 (LK-12) · Writes as 小苏's Lark identity");
    const framework = [...node.querySelectorAll("th[scope='col'], footer button")].map((element) => element.textContent ?? "").join(" ");
    expect(framework).toBe("Field Current After Decline Approve all Approve");
    expect(CJK.test(framework)).toBe(false);
    await act(async () => root?.unmount());
    await renderReady(card(undefined, "lark_record_delete", false, { record_id: "recGone" }));
    expect($("lark-change-target")?.textContent).toBe("Row recGone");
    expect(CJK.test($("lark-change-preview-error")?.textContent ?? "")).toBe(false);
  });
});

describe("会话里的 Lark（需求 4.5、4.6、11.2）", () => {
  const external: SessionContextDto = {
    sessionId: "s1",
    kind: "external",
    contextMode: "tools",
    remoteProjectId: "proj-1",
    requirement: null,
    externalItem: { externalItemId: "item-1", number: 12, title: "注册流程简化", site: "lark", baseToken: "bascnBase1", tableId: "tblReq", recordId: "rec1" },
  };

  /** 一条没解决的 Lark 评论（第一条回复就是正文）。 */
  const comment = (id: string, text: string) => ({
    id,
    author: { openId: "ou_pm", name: "产品", isMe: false },
    solved: false,
    createdAt: new Date().toISOString(),
    replies: [{ id: `${id}-r0`, author: { openId: "ou_pm", name: "产品", isMe: false }, createdAt: new Date().toISOString(), segments: [{ type: "text" as const, text }], hasImages: false }],
  });
  const longText = Array.from({ length: 12 }, (_, index) => `第 ${String(index + 1)} 行说明`).join("\n");

  it("这一行所在的列按列名算结束、它的文档还没标结束：提示交付收尾；没结束的列、读不到这一行时不提示（K4，KB3）", async () => {
    const knowledge = {
      settings: { enabled: true, docsPath: "docs" },
      location: { state: "ready", projectRoot: "/code/shop", versionControlled: true },
      truncated: false,
      docs: [
        {
          path: "docs/02_需求设计/LK-12-注册流程.md",
          title: "注册流程简化",
          docType: "requirement",
          typeInferred: false,
          lifecycle: "process",
          status: "delivering",
          ended: false,
          requirementKey: "LK-12",
          chars: 1200,
          lines: 30,
          modifiedAt: Date.now(),
          hasFrontmatter: true,
        },
      ],
    };
    apiMocks.getProjectKnowledge.mockResolvedValue(knowledge);
    const unmount = async () => {
      await act(async () => root?.unmount());
      host?.remove();
      root = null;
      host = null;
    };
    const view = () => <RequirementMaterials context={{ status: "ready", value: external }} onRetryContext={() => undefined} onNavigate={() => undefined} onWrapUp={() => undefined} />;
    apiMocks.larkRecord.mockResolvedValue(larkRecord({ column: { name: "9. 已上线 ✅", color: 3 } }));
    await render(view());
    expect($("requirement-wrap-up")).not.toBeNull();
    expect($("requirement-wrap-up-pending")).not.toBeNull();
    await unmount();

    // 列名不算结束（「开发完成」只是过程中的一步）：入口在，不提示。
    apiMocks.larkRecord.mockResolvedValue(larkRecord({ column: { name: "开发完成", color: 5 } }));
    await render(view());
    expect($("requirement-wrap-up")).not.toBeNull();
    expect($("requirement-wrap-up-pending")).toBeNull();
    await unmount();

    // 走到「已取消」这类的列：不是做完了，不提示「需求做完了，去收尾」。
    apiMocks.larkRecord.mockResolvedValue(larkRecord({ column: { name: "已取消", color: 1 } }));
    await render(view());
    expect($("requirement-wrap-up")).not.toBeNull();
    expect($("requirement-wrap-up-pending")).toBeNull();
    await unmount();

    // 团队在外部看板设置里指定过哪几列算结束：按指定的算——「开发完成」被指定成做完了就提示，名字像结束而没被指定的不提示。
    apiMocks.externalBoard.mockResolvedValue({ board: { id: "board-1", baseToken: "bascnBase1", tableId: "tblReq", fieldMapping: { endedColumns: { done: ["开发完成"], cancelled: [] } } } });
    apiMocks.larkRecord.mockResolvedValue(larkRecord({ column: { name: "开发完成", color: 5 } }));
    await render(view());
    expect($("requirement-wrap-up-pending")).not.toBeNull();
    await unmount();
    apiMocks.larkRecord.mockResolvedValue(larkRecord({ column: { name: "已上线", color: 3 } }));
    await render(view());
    expect($("requirement-wrap-up-pending")).toBeNull();
    await unmount();
    apiMocks.externalBoard.mockResolvedValue({ board: { id: "board-1", baseToken: "bascnBase1", tableId: "tblReq" } });

    // 读不到这一行（Lark 报错）：不知道在哪一列，不提示。
    apiMocks.larkRecord.mockRejectedValue(new Error("boom"));
    await render(view());
    expect($("requirement-wrap-up")).not.toBeNull();
    expect($("requirement-wrap-up-pending")).toBeNull();
  });

  it("右栏「需求」标签：头部 LK-n、Lark 标记、分列，↻ / 打开这一行 / 在 Lark 打开；正文是这一行的完整内容（会话右栏需求完整内容 4.2）", async () => {
    apiMocks.larkRecord.mockResolvedValue(
      larkRecord({
        sections: [{ fieldId: "fldProgress", name: "待你拍板", text: longText }],
        links: [{ fieldName: "PRD", text: "个人主页简历卡 PRD", url: "https://acme.larksuite.com/docx/doc1", target: "lark_doc" }],
      }),
    );
    apiMocks.larkRecordComments.mockResolvedValue({
      recordId: "rec1",
      comments: [comment("c1", "第一条"), comment("c2", "第二条"), comment("c3", "第三条"), comment("c4", "第四条"), comment("c5", "第五条")],
      truncated: false,
      namesAvailable: true,
      unattributed: 0,
      fetchedAt: new Date().toISOString(),
    });
    const onNavigate = vi.fn();
    await render(<RequirementMaterials context={{ status: "ready", value: external }} onRetryContext={() => undefined} onNavigate={onNavigate} />);
    expect(apiMocks.larkRecord).toHaveBeenCalledWith("proj-1", "rec1", { baseToken: "bascnBase1", tableId: "tblReq" });
    expect($("requirement-materials")?.dataset["source"]).toBe("lark");
    expect($("lark-material-code")?.textContent).toBe("LK-12");
    expect($("lark-material-mark")?.textContent).toBe("Lark");
    expect($("requirement-materials")?.textContent).toContain("开发中");
    expect($("lark-record-title")?.textContent).toBe("注册流程简化");
    // 对应字段、分段全文（太长先收起、可展开）、链接都在。
    expect($("lark-mapped-fields")?.textContent).toContain("小李");
    const section = $("lark-section")!;
    expect(section.textContent).toContain("第 12 行说明");
    expect(section.querySelector("p")?.className).toContain("line-clamp-6");
    await act(async () => button("展开")?.click());
    expect(section.querySelector("p")?.className).not.toContain("line-clamp-6");
    expect($("lark-links")?.querySelector("a")?.getAttribute("href")).toBe("https://acme.larksuite.com/docx/doc1");
    // 评论全部显示（速览只显示最近 3 条），没有「查看全部」。
    expect(document.querySelectorAll("[data-testid='lark-comment']")).toHaveLength(5);
    expect($("lark-comments")?.textContent).not.toContain("查看全部");
    expect($("lark-activity-empty")).toBeNull();
    expect($("lark-material-open-in-lark")?.getAttribute("href")).toBe("https://acme.larksuite.com/record/rec1");
    expect($("requirement-material-open")?.getAttribute("aria-label")).toBe("打开这一行");
    await act(async () => $("requirement-material-open")?.click());
    expect(onNavigate).toHaveBeenCalledWith("/p/proj-1/requirements/lark/rec1?base=bascnBase1&table=tblReq");
  });

  it("↻ 重读这一行、看板配置与 SuDuo 动态，评论跳过本机缓存重读", async () => {
    await render(<RequirementMaterials context={{ status: "ready", value: external }} onRetryContext={() => undefined} onNavigate={() => undefined} />);
    expect(apiMocks.larkRecord).toHaveBeenCalledTimes(1);
    const boardCalls = apiMocks.externalBoard.mock.calls.length;
    const activityCalls = apiMocks.externalItemActivity.mock.calls.length;
    apiMocks.larkRecord.mockResolvedValue(larkRecord({ title: "注册流程简化（Lark 里改过）" }));
    await act(async () => $("requirement-panel-refresh")?.click());
    await flush();
    expect(apiMocks.larkRecord).toHaveBeenCalledTimes(2);
    expect(apiMocks.externalBoard.mock.calls.length).toBeGreaterThan(boardCalls);
    expect(apiMocks.externalItemActivity.mock.calls.length).toBeGreaterThan(activityCalls);
    expect(apiMocks.larkRecordComments).toHaveBeenLastCalledWith("proj-1", "rec1", { baseToken: "bascnBase1", tableId: "tblReq", refresh: true });
    expect($("lark-record-title")?.textContent).toBe("注册流程简化（Lark 里改过）");
  });

  it("读到过、↻ 重读失败：照旧显示上次读到的，并说「重新读取失败」（独立复核 M1）", async () => {
    await render(<RequirementMaterials context={{ status: "ready", value: external }} onRetryContext={() => undefined} onNavigate={() => undefined} />);
    apiMocks.larkRecord.mockRejectedValue(new Error("Lark 连不上"));
    await act(async () => $("requirement-panel-refresh")?.click());
    await flush();
    expect($("lark-record-title")?.textContent).toBe("注册流程简化");
    expect(document.querySelector("[data-part='lark-record']")?.textContent).toContain("重新读取失败，显示的是上次读到的内容：Lark 连不上");
  });

  it("读到过、后来 Lark 登录失效：不再显示缓存的内容，换成登录说明（同行详情，独立复核 L1）", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["lark", "project", "proj-1", "record", "rec1", "bascnBase1", "tblReq"], larkRecord());
    apiMocks.larkConnection.mockResolvedValue(connection("needs_relogin"));
    const rootRoute = createRootRoute({ component: () => <RequirementMaterials context={{ status: "ready", value: external }} onRetryContext={() => undefined} onNavigate={() => undefined} /> });
    const settings = createRoute({ getParentRoute: () => rootRoute, path: "/settings/$section", component: () => null });
    router = createRouter({ routeTree: rootRoute.addChildren([settings]), history: createMemoryHistory({ initialEntries: ["/"] }) });
    await render(<RouterProvider router={router} />, client);
    expect($("lark-record-title")).toBeNull();
    expect($("requirement-material-title")?.textContent).toBe("注册流程简化");
    expect(button("重新登录")).toBeDefined();
    expect(apiMocks.larkRecord).not.toHaveBeenCalled();
  });

  it("项目已断开 Lark 看板：注明「这个项目已不再接 Lark 看板」（没登录 Lark 也照样说明）；换表后旧表的行注明来自之前接的表（需求 4.11；X7 复核 M5）", async () => {
    apiMocks.externalBoard.mockResolvedValue({ board: null });
    apiMocks.larkConnection.mockResolvedValue(connection("signed_out"));
    await renderRouted(<RequirementMaterials context={{ status: "ready", value: external }} onRetryContext={() => undefined} onNavigate={() => undefined} />);
    expect($("lark-board-disconnected")).not.toBeNull();
    expect($("requirement-material-title")?.textContent).toBe("注册流程简化");
    await act(async () => root?.unmount());
    apiMocks.larkConnection.mockResolvedValue(connection("signed_in"));
    apiMocks.externalBoard.mockResolvedValue({ board: { id: "board-2", baseToken: "bascnBase1", tableId: "tblNew" } });
    apiMocks.larkRecord.mockResolvedValue(larkRecord({ fromCurrentTable: false }));
    await render(<RequirementMaterials context={{ status: "ready", value: external }} onRetryContext={() => undefined} onNavigate={() => undefined} />);
    expect($("lark-old-table")).not.toBeNull();
    await act(async () => root?.unmount());
    // 还接着这张表：不说明。
    apiMocks.externalBoard.mockResolvedValue({ board: { id: "board-1", baseToken: "bascnBase1", tableId: "tblReq" } });
    apiMocks.larkRecord.mockResolvedValue(larkRecord());
    await render(<RequirementMaterials context={{ status: "ready", value: external }} onRetryContext={() => undefined} onNavigate={() => undefined} />);
    expect($("lark-old-table")).toBeNull();
    expect($("lark-board-disconnected")).toBeNull();
  });

  it("没登录 Lark：显示开会话时记下的标题与登录说明，不去读这一行", async () => {
    apiMocks.larkConnection.mockResolvedValue(connection("signed_out"));
    await renderRouted(<RequirementMaterials context={{ status: "ready", value: external }} onRetryContext={() => undefined} onNavigate={() => undefined} />);
    expect($("requirement-material-title")?.textContent).toBe("注册流程简化");
    expect($("requirement-materials")?.textContent).toContain("SuDuo 记下的标题");
    expect(apiMocks.larkRecord).not.toHaveBeenCalled();
    expect(button("用 Lark 登录")).toBeDefined();
  });

  it("读不到这一行：说明原因、可重试，仍显示开会话时记下的标题", async () => {
    apiMocks.larkRecord.mockRejectedValue(new Error("Lark 连不上"));
    await render(<RequirementMaterials context={{ status: "ready", value: external }} onRetryContext={() => undefined} onNavigate={() => undefined} />);
    expect($("requirement-material-title")?.textContent).toBe("注册流程简化");
    expect($("requirement-materials")?.textContent).toContain("Lark 连不上");
    apiMocks.larkRecord.mockResolvedValue(larkRecord());
    await act(async () => button("重试")?.click());
    await flush();
    expect($("lark-record-title")?.textContent).toBe("注册流程简化");
  });

  it("横幅（从 Lark 行开的会话）：没登录时「Lark 未登录」+ 登录；登录过期时重新登录；没设置去设置；已登录不显示", async () => {
    apiMocks.larkConnection.mockResolvedValue(connection("signed_out"));
    const onNavigate = vi.fn();
    await render(<LarkSessionBanner external toolUnavailable={false} onNavigate={onNavigate} />);
    expect($("lark-session-banner")?.textContent).toContain("Lark 未登录");
    expect($("lark-session-banner-login")?.textContent).toBe("登录");
    await act(async () => root?.unmount());
    apiMocks.larkConnection.mockResolvedValue(connection("needs_relogin"));
    await render(<LarkSessionBanner external toolUnavailable={false} onNavigate={onNavigate} />);
    expect($("lark-session-banner-login")?.textContent).toBe("重新登录");
    await act(async () => root?.unmount());
    apiMocks.larkConnection.mockResolvedValue(connection("no_app"));
    await render(<LarkSessionBanner external toolUnavailable={false} onNavigate={onNavigate} />);
    await act(async () => $("lark-session-banner-setup")?.click());
    expect(onNavigate).toHaveBeenCalledWith("/settings/lark");
    await act(async () => root?.unmount());
    apiMocks.larkConnection.mockResolvedValue(connection("signed_in"));
    await render(<LarkSessionBanner external toolUnavailable={false} onNavigate={onNavigate} />);
    expect($("lark-session-banner")).toBeNull();
  });

  it("横幅只在这个会话真用到 Lark 时出现（X7 复核 M6）：项目会话、需求会话没调过 Lark 工具不提示；Lark 工具返回「需要登录」后才提示", async () => {
    apiMocks.larkConnection.mockResolvedValue(connection("signed_out"));
    await render(<LarkSessionBanner external={false} toolUnavailable={false} onNavigate={() => undefined} />);
    expect($("lark-session-banner")).toBeNull();
    // 没打算用 Lark 的人：连连接状态都不用查。
    expect(apiMocks.larkConnection).not.toHaveBeenCalled();
    await act(async () => root?.unmount());
    await render(<LarkSessionBanner external={false} toolUnavailable onNavigate={() => undefined} />);
    expect($("lark-session-banner")?.textContent).toContain("Lark 未登录");
  });

  it("工具条目上的 larkUnavailable（本机服务入账时记）才算「Lark 工具返回了需要登录」：别的失败、别的工具不算", () => {
    const completed = (item: Record<string, unknown>) => ({ seq: 1, type: "item.completed", payload: { item } }) as unknown as Parameters<typeof larkUnavailableInEvents>[0][number];
    expect(larkUnavailableInEvents([])).toBe(false);
    expect(larkUnavailableInEvents([completed({ type: "dynamicToolCall", tool: "suduo_lark_record_get", success: false })])).toBe(false);
    expect(larkUnavailableInEvents([completed({ type: "commandExecution", larkUnavailable: "signed_out" })])).toBe(false);
    expect(larkUnavailableInEvents([completed({ type: "dynamicToolCall", tool: "suduo_lark_record_get", success: false, larkUnavailable: "signed_out" })])).toBe(true);
  });

  it("横幅显示着时回到窗口就重取连接状态：在别处登录了，横幅消失", async () => {
    apiMocks.larkConnection.mockResolvedValue(connection("signed_out"));
    await render(<LarkSessionBanner external={false} toolUnavailable onNavigate={() => undefined} />);
    expect($("lark-session-banner")).not.toBeNull();
    apiMocks.larkConnection.mockResolvedValue(connection("signed_in"));
    // 刚取过（30 秒内）也照样重取。
    await act(async () => {
      window.dispatchEvent(new Event("visibilitychange"));
    });
    await flush();
    expect($("lark-session-banner")).toBeNull();
  });

  it("会话列表：Lark 行的会话归到这一行的组，组头写 LK-n 与行标题，也能按 LK-n 搜到", async () => {
    const item = {
      id: "s-lark",
      projectId: "local-1",
      title: "注册流程简化",
      state: "active",
      purpose: "general",
      approvalMode: "ask",
      model: null,
      reasoningEffort: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastActivityAt: Date.now(),
      version: 1,
      threads: [],
      agentId: "codex",
      project: { id: "local-1", name: "商城", rootPath: "/code/shop", state: "active", remoteProjectId: "proj-1" },
      requirement: null,
      externalItem: { externalItemId: "item-1", number: 12, title: "注册流程简化", recordId: "rec1", baseToken: "bascnBase1", tableId: "tblReq" },
      kind: "normal",
      roomTask: null,
      preview: null,
      runStatus: { running: false, pendingApprovals: 0, lastTurnOutcome: null },
    } as unknown as SessionListItemDto;
    const noop = () => undefined;
    await render(
      <SessionList
        items={[item]}
        filter="all"
        loading={false}
        error={null}
        hasMore={false}
        loadingMore={false}
        activeSessionId={null}
        live={null}
        keyword=""
        canCreate
        createDisabledReason=""
        onFilterChange={noop}
        onKeywordChange={noop}
        onLoadMore={noop}
        onOpen={noop}
        onCreate={noop}
        onRename={noop}
        onArchive={noop}
        onDelete={noop}
      />,
    );
    // 来源交给组头（会话列表按来源分组与置顶 4.3、4.4）：行上不再有 LK-n 标签。
    expect($("session-group")?.getAttribute("data-group-key")).toBe("external_item:item-1");
    expect($("session-group-number")?.textContent).toBe("LK-12");
    expect($("session-group-toggle")?.textContent).toContain("注册流程简化");
    expect($("session-row-lark")).toBeNull();
    expect(matchesSearch(item, "lk-12")).toBe(true);
    expect(matchesSearch(item, "REQ-12")).toBe(false);
  });
});

describe("Lark 行详情与看板（X4）", () => {
  async function renderDetail(initial: string) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const rootRoute = createRootRoute({ component: () => <Outlet /> });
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
    const requirements = createRoute({ getParentRoute: () => rootRoute, path: "/p/$projectId/requirements", component: () => null });
    const settings = createRoute({ getParentRoute: () => rootRoute, path: "/settings/$section", component: () => null });
    const sessions = createRoute({ getParentRoute: () => rootRoute, path: "/sessions/$sessionId", component: () => null });
    router = createRouter({ routeTree: rootRoute.addChildren([detail, requirements, settings, sessions]), history: createMemoryHistory({ initialEntries: [initial] }) });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () =>
      root!.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <RouterProvider router={router!} />
          </TooltipProvider>
        </QueryClientProvider>,
      ),
    );
    await flush(12);
  }

  it("右栏：分列（Lark 颜色的徽标）、优先级、负责人、标签、短代号，本机会话；头部「开工」交给外壳（带旧表的 base / table）", async () => {
    apiMocks.listRequirementsSessions.mockResolvedValue({
      items: [{ session: sessionDto("s-1", "改注册流程"), requirement: null, externalItem: { externalItemId: "item-1", number: 12, title: "注册流程简化", recordId: "rec1", baseToken: "bascnBase1", tableId: "tblReq" } }],
    });
    await renderDetail("/p/proj-1/requirements/lark/rec1?base=bascnBase1&table=tblReq");
    const rail = $("lark-detail-rail")!;
    expect(rail.querySelector('[data-testid="lark-rail-column"]')?.textContent).toBe("开发中");
    expect(rail.querySelector('[data-testid="lark-rail-column"] [data-lark-color="5"]')).not.toBeNull();
    expect(rail.querySelector('[data-testid="lark-rail-code"]')?.textContent).toBe("LK-12");
    expect(rail.textContent).toContain("小李");
    expect(rail.textContent).toContain("账号");
    expect(rail.textContent).toContain("改注册流程");
    await act(async () => $("lark-detail-start")?.click());
    expect(launcherMock.launch).toHaveBeenCalledWith({
      kind: "external",
      remoteProjectId: "proj-1",
      recordId: "rec1",
      baseToken: "bascnBase1",
      tableId: "tblReq",
      title: "注册流程简化",
      subject: "LK-12 注册流程简化",
    });
  });

  it("项目已断开 Lark 看板：详情注明「这个项目已不再接 Lark 看板」，不说「来自之前接的表」；没登录 Lark 也照样说明（需求 4.11；X7 复核 M5）", async () => {
    apiMocks.externalBoard.mockResolvedValue({ board: null });
    apiMocks.larkRecord.mockResolvedValue(larkRecord({ fromCurrentTable: false, fields: [{ id: "fldTitle", name: "需求名", cell: { kind: "text", text: "注册流程简化" } }] }));
    await renderDetail("/p/proj-1/requirements/lark/rec1?base=bascnBase1&table=tblReq");
    expect($("lark-record-title")?.textContent).toBe("注册流程简化");
    expect($("lark-board-disconnected")?.textContent).toContain("这个项目已不再接 Lark 看板");
    expect($("lark-old-table")).toBeNull();
    await act(async () => root?.unmount());
    apiMocks.larkConnection.mockResolvedValue(connection("signed_out"));
    await renderDetail("/p/proj-1/requirements/lark/rec1?base=bascnBase1&table=tblReq");
    expect($("lark-board-disconnected")?.textContent).toContain("这个项目已不再接 Lark 看板");
    expect($("lark-anchor-fallback")?.textContent).toContain("注册流程简化");
  });

  it("已断开、又没带这一行所在的表时读不到（LARK_BOARD_NOT_CONFIGURED）：只说明「不再接 Lark 看板」，不再另说一遍没接", async () => {
    apiMocks.externalBoard.mockResolvedValue({ board: null });
    const { ApiClientError } = await import("../src/api/client.js");
    apiMocks.larkRecord.mockRejectedValue(new ApiClientError(409, "LARK_BOARD_NOT_CONFIGURED", "这个项目没有接 Lark 看板"));
    await renderDetail("/p/proj-1/requirements/lark/rec1");
    expect($("lark-board-disconnected")?.textContent).toContain("这个项目已不再接 Lark 看板");
    expect(document.querySelector('[data-testid="lark-state"]')).toBeNull();
    expect(document.querySelector('[data-testid="region-error"]')).toBeNull();
  });

  it("看板列头前有 Lark 选项颜色的点（映射到语义令牌，没颜色不显示）；有会话在跑的卡片带标记", async () => {
    const columns: LarkBoardColumnDto[] = [
      { key: "opt:开发中", name: "开发中", color: 5 },
      { key: "empty", name: null, color: null },
    ];
    const records: LarkBoardRecordDto[] = [{ recordId: "rec1", title: "注册流程简化", column: "opt:开发中", priority: null, assignee: [], tags: [], summary: "" }];
    const items = [
      { externalItem: { recordId: "rec1", tableId: "tblReq" }, runStatus: { running: true } },
      { externalItem: { recordId: "rec1", tableId: "tblReq" }, runStatus: { running: false } },
      { externalItem: { recordId: "rec2", tableId: "tblOld" }, runStatus: { running: true } },
      { externalItem: null, runStatus: { running: true } },
    ] as unknown as SessionListItemDto[];
    const markers = sessionMarkers(items, "tblReq");
    expect([...markers.entries()]).toEqual([["rec1", { count: 2, running: true }]]);
    await render(
      <LarkBoardView
        columns={columns}
        groups={new Map([["opt:开发中", records], ["empty", []]])}
        anchors={new Map()}
        markers={markers}
        selectedId={null}
        filtered={false}
        onSelect={() => undefined}
        onOpen={() => undefined}
      />,
    );
    const chips = document.querySelectorAll('[data-testid="lark-column-chip"]');
    expect(chips).toHaveLength(1);
    expect(chips[0]?.getAttribute("data-lark-color")).toBe("5");
    expect($("lark-card-running")?.textContent).toBe("会话进行中");
    expect($("lark-card-running")?.title).toBe("本机有 2 个会话");
  });
});
