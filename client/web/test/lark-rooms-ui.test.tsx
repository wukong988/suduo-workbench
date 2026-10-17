// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider, useParams, useSearch, type AnyRouter } from "@tanstack/react-router";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LarkConnectionDto, LarkRecordDto, SessionListItemDto } from "@suduo/client-contracts";
import type { ExternalItemDto, RequirementsEventDto, RoomDto } from "@suduo/cloud-contracts";
import { agent, ME, room, run, WANG } from "./fixtures/rooms.js";

const apiMocks = vi.hoisted(() => ({
  createLarkRecordRoom: vi.fn(),
  externalBoard: vi.fn(),
  externalItems: vi.fn(),
  externalItemActivity: vi.fn(),
  getRoom: vi.fn(),
  larkConnection: vi.fn(),
  larkRecord: vi.fn(),
  listExternalAiActivity: vi.fn(),
  listExternalItemRooms: vi.fn(),
  listExternalSharedItems: vi.fn(),
  listLocalAgents: vi.fn(),
  listProjectRooms: vi.fn(),
  listRequirementsMappings: vi.fn(),
  listRequirementsSessions: vi.fn(),
  listRoomMembers: vi.fn(),
  listUsers: vi.fn(),
  requirementsSettings: vi.fn(),
  sendRoomMessage: vi.fn(),
  testRequirementsSettings: vi.fn(),
}));
const windowMock = vi.hoisted(() => ({ open: vi.fn() }));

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
vi.mock("../src/app/shell/SessionLauncher.js", () => ({
  useOptionalSessionLauncher: () => null,
  useSessionLauncher: () => null,
}));
vi.mock("../src/features/rooms/window/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useRoomWindow: () => windowMock,
}));

const { LarkDetailPage, validateLarkDetailSearch } = await import("../src/features/lark/board/LarkDetailPage.js");
const { LarkBoardView } = await import("../src/features/lark/board/LarkBoardViews.js");
const { discussionMarkers } = await import("../src/features/lark/board/model.js");
const { RoomList } = await import("../src/features/rooms/components/RoomList.js");
const { RoomHeader, ExternalRoomNotice } = await import("../src/features/rooms/components/RoomHeader.js");
const { RunCard, RunStatusLine } = await import("../src/features/rooms/components/RunStatusLine.js");
const { remindKind, runContextText, roomExternalCode } = await import("../src/features/rooms/model.js");
const { inBoard, resetBoardScopes, roomBoard, sessionBoard, showScopeToggle } = await import("../src/features/rooms/board-scope.js");
const { upsertRoom } = await import("../src/features/rooms/cache.js");
const { roomKeys } = await import("../src/features/rooms/keys.js");
const { invalidateForEvent } = await import("../src/features/requirements/realtime.js");
const { larkBoardKeys } = await import("../src/features/lark/board/queries.js");
const { larkAlert } = await import("../src/features/lark/connection.js");
const { claimLarkRoomTaskReminder, resetLarkReminderForTest } = await import("../src/features/lark/LarkReminder.js");
const { writeBoardChoice } = await import("../src/features/lark/board/model.js");
const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
const { applyLocalePreference } = await import("../src/i18n/locale.js");
const { messagesFor } = await import("../src/i18n/messages/index.js");

/**
 * 需求看板接入 Lark X5（讨论与协作）的界面：Lark 行详情的「讨论」区块与按钮、新建对话框（缺省「<标题> 讨论」、只有自己在里面）、
 * AI 协作区挂这一行；讨论列表的 Lark 标记与跟着当前看板（「全部」）；外部讨论的头部（所属、在 Lark 打开、行没了的提示）；
 * 任务卡上「需求内容来自 X 的 Lark 权限」与「提醒 X 登录」；卡片上的讨论未读；推送失效；提醒点与一次性提醒；英文界面。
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

function connection(kind: LarkConnectionDto["kind"], patch: Partial<LarkConnectionDto> = {}): LarkConnectionDto {
  return {
    kind,
    app: kind === "no_app" ? null : { site: "lark", appId: "cli_x", appIdMasked: "cli_x", secretSet: true, consoleUrl: "https://open.larksuite.com/app/cli_x" },
    user: kind === "signed_in" ? { name: "李娜", avatarUrl: null, openId: "ou_1", tenantKey: null } : null,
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
    createdBy: ME,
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
    priority: null,
    assignee: [],
    tags: [],
    sections: [],
    links: [],
    fields: [],
    externalItem: anchor(),
    fetchedAt: new Date().toISOString(),
    ...patch,
  };
}

function externalRoom(patch: Partial<RoomDto> = {}): RoomDto {
  return room({
    id: "room-x",
    projectId: "proj-1",
    kind: "external",
    name: "注册流程简化 讨论",
    requirement: null,
    externalItem: {
      id: "item-1",
      number: 12,
      title: "注册流程简化",
      url: "https://acme.larksuite.com/record/rec1",
      source: "lark",
      site: "lark",
      baseToken: "bascnBase1",
      tableId: "tblReq",
      recordId: "rec1",
    },
    ...patch,
  });
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let router: AnyRouter | null = null;
let client: QueryClient;

async function flush(rounds = 10) {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** 放进一个最小的路由里渲染（组件里有站内链接）。 */
async function renderRouted(view: () => ReactElement, initial = "/") {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const home = createRoute({ getParentRoute: () => rootRoute, path: "/", component: view });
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
  const rooms = createRoute({ getParentRoute: () => rootRoute, path: "/p/$projectId/rooms/$roomId", component: () => null });
  const requirements = createRoute({ getParentRoute: () => rootRoute, path: "/p/$projectId/requirements", component: () => null });
  const settings = createRoute({ getParentRoute: () => rootRoute, path: "/settings/$section", component: () => null });
  const sessions = createRoute({ getParentRoute: () => rootRoute, path: "/sessions/$sessionId", component: () => null });
  router = createRouter({
    routeTree: rootRoute.addChildren([home, detail, rooms, requirements, settings, sessions]),
    history: createMemoryHistory({ initialEntries: [initial] }),
  });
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
  await flush(14);
  return host;
}

const $ = (testid: string) => document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
const $$ = (testid: string) => Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${testid}"]`));
const button = (name: string) => Array.from(document.body.querySelectorAll("button")).find((element) => element.textContent?.trim() === name);

beforeEach(() => {
  applyLocalePreference("zh-CN");
  resetBoardScopes();
  resetLarkReminderForTest();
  window.localStorage.clear();
  apiMocks.requirementsSettings.mockResolvedValue({ configured: true, baseUrl: "https://requirements.fixture", session: { user: { ...ME, loginName: "lina" } } });
  apiMocks.testRequirementsSettings.mockResolvedValue({ ok: true, features: ["ai_collab_v1", "external_board_v1"] });
  apiMocks.larkConnection.mockResolvedValue(connection("signed_in"));
  apiMocks.larkRecord.mockResolvedValue(larkRecord());
  apiMocks.externalBoard.mockResolvedValue({ board: { id: "board-1", baseToken: "bascnBase1", tableId: "tblReq", url: "https://acme.larksuite.com/base/bascnBase1" } });
  apiMocks.externalItems.mockResolvedValue({ items: [anchor()] });
  apiMocks.externalItemActivity.mockResolvedValue({ items: [], nextCursor: null });
  apiMocks.listExternalItemRooms.mockResolvedValue({ items: [] });
  apiMocks.listExternalSharedItems.mockResolvedValue({ items: [] });
  apiMocks.listExternalAiActivity.mockResolvedValue({ items: [] });
  apiMocks.listRequirementsMappings.mockResolvedValue({ items: [] });
  apiMocks.listRequirementsSessions.mockResolvedValue({ items: [] });
  apiMocks.listLocalAgents.mockResolvedValue({ agents: [] });
  apiMocks.listUsers.mockResolvedValue({ items: [ME, WANG] });
  apiMocks.listRoomMembers.mockResolvedValue({ items: [] });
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

describe("Lark 行详情：讨论与 AI 协作（需求 4.7、4.9）", () => {
  it("还没有讨论：头部「创建讨论」→ 对话框（缺省「<标题> 讨论」，说明只有自己在里面，可拉别人）→ 经本机 Lark 行端点新建，在悬浮窗口打开", async () => {
    apiMocks.createLarkRecordRoom.mockResolvedValue(externalRoom());
    await renderRouted(() => <div />, "/p/proj-1/requirements/lark/rec1?base=bascnBase1&table=tblReq");
    expect($("lark-rooms")?.textContent).toContain("还没有讨论");
    const trigger = $("lark-room-button")!;
    expect(trigger.dataset["mode"]).toBe("create");
    await act(async () => trigger.click());
    await flush();
    const input = document.querySelector<HTMLInputElement>('input[id^="new-lark-room-name-"]')!;
    expect(input.value).toBe("注册流程简化 讨论");
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("LK-12「注册流程简化」");
    expect(dialog.textContent).toContain("只有你会自动在里面");
    // 可拉的人里没有自己。
    expect(dialog.textContent).toContain("小王");
    expect(Array.from(dialog.querySelectorAll("label")).some((label) => label.textContent?.trim() === ME.displayName)).toBe(false);
    await act(async () => $("create-lark-room")?.click());
    await flush();
    expect(apiMocks.createLarkRecordRoom).toHaveBeenCalledWith("proj-1", "rec1", { name: "注册流程简化 讨论", baseToken: "bascnBase1", tableId: "tblReq" });
    expect(windowMock.open).toHaveBeenCalledWith("proj-1", "room-x");
  });

  it("已有讨论：区块列出（未读、最后一条），头部「进入讨论」带未读；右栏 AI 协作列出这一行的共享对象与协作记录", async () => {
    apiMocks.listExternalItemRooms.mockResolvedValue({ items: [externalRoom({ viewer: { joined: true, lastReadSeq: 1, unreadCount: 2, mentionCount: 0 } })] });
    apiMocks.listExternalSharedItems.mockResolvedValue({
      items: [
        {
          id: "si-1",
          externalItemId: "item-1",
          kind: "handoff",
          title: "交接：注册流程",
          source: { agentId: "codex", sessionRef: "s-1" },
          publishedBy: WANG,
          publishedAt: "2026-10-17T01:00:00.000Z",
          sizeBytes: 10,
          retractedAt: null,
          retractedBy: null,
          readCount: 0,
        },
      ],
    });
    apiMocks.listExternalAiActivity.mockResolvedValue({
      items: [{ id: "a-1", externalItemId: "item-1", member: WANG, agentId: "codex", kind: "session", status: "opened", branch: null, occurredAt: "2026-10-17T01:00:00.000Z", createdAt: "x", updatedAt: "x" }],
    });
    await renderRouted(() => <div />, "/p/proj-1/requirements/lark/rec1");
    expect($$("lark-room-link")).toHaveLength(1);
    expect($("lark-room-button")?.dataset["mode"]).toBe("enter");
    expect($("lark-room-button")?.textContent).toContain("2");
    expect(apiMocks.listExternalItemRooms).toHaveBeenCalledWith("item-1", expect.anything());
    const section = $("ai-collab-section")!;
    expect(section.textContent).toContain("交接：注册流程");
    expect(section.textContent).toContain("小王");
    expect(apiMocks.listExternalSharedItems).toHaveBeenCalledWith("item-1");
  });
});

describe("讨论列表与头部（需求 4.7、4.10、R14、R15）", () => {
  const rooms = () => ({
    isPending: false,
    isError: false,
    isSuccess: true,
    isFetching: false,
    data: {
      items: [
        room({ id: "room-p", projectId: "proj-1", name: "商城" }),
        room({ id: "room-r", projectId: "proj-1", kind: "requirement", name: "REQ-1 讨论", requirement: { id: "req-1", number: 1, title: "技术需求" } }),
        externalRoom({ viewer: { joined: true, lastReadSeq: 0, unreadCount: 3, mentionCount: 0 } }),
      ],
    },
    refetch: vi.fn(),
  });

  it("项目接了 Lark 看板：默认跟着当前看板（SuDuo 看板只列项目讨论与需求讨论）；切「全部」；切到 Lark 看板只列项目讨论与外部讨论（带 Lark 标记与 LK-n）", async () => {
    apiMocks.externalBoard.mockResolvedValue({ board: { id: "board-1", baseToken: "bascnBase1", tableId: "tblReq" } });
    const list = rooms();
    await renderRouted(() => <RoomList projectId="proj-1" rooms={list as never} activeRoomId="room-p" />);
    const ids = () => $$("room-list-item").map((item) => item.dataset["roomId"]);
    expect($("room-list-scope")).not.toBeNull();
    expect(ids()).toEqual(["room-p", "room-r"]);
    await act(async () => button("全部")?.click());
    expect(ids().sort()).toEqual(["room-p", "room-r", "room-x"]);
    const lark = $$("room-list-item").find((item) => item.dataset["roomId"] === "room-x")!;
    expect(lark.querySelector('[data-testid="room-lark-mark"]')?.textContent).toBe("LK-12Lark");
    expect(lark.getAttribute("aria-label")).toContain("Lark 需求讨论");
    await act(async () => button("SuDuo 看板")?.click());
    await act(async () => writeBoardChoice("proj-1", "lark"));
    await flush();
    expect(ids()).toEqual(["room-p", "room-x"]);
  });

  it("外部讨论的头部：「所属 [Lark] 标题 ›」进这一行的详情（带表），「在 Lark 打开」；Lark 里找不到这一行时只提示，不挡什么", async () => {
    const { ApiClientError } = await import("../src/api/client.js");
    apiMocks.larkRecord.mockRejectedValue(new ApiClientError(404, "LARK_NOT_FOUND", "找不到"));
    const target = externalRoom();
    await renderRouted(() => (
      <>
        <RoomHeader room={target} meId={ME.id} />
        <ExternalRoomNotice room={target} />
      </>
    ));
    const link = $("room-header-lark-row") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("/p/proj-1/requirements/lark/rec1?base=bascnBase1&table=tblReq");
    expect(link.textContent).toContain("注册流程简化");
    expect(($("room-header-open-lark") as HTMLAnchorElement).href).toBe("https://acme.larksuite.com/record/rec1");
    expect($("room-lark-missing")?.textContent).toBe("Lark 里找不到这一行（可能已删除，或你没有权限）");
    expect(apiMocks.larkRecord).toHaveBeenCalledWith("proj-1", "rec1", { baseToken: "bascnBase1", tableId: "tblReq" });
  });

  it("换表前旧表的行：提示「这一行来自之前接的表」；项目断开了 Lark 看板：提示「这个项目已不再接 Lark 看板」，也不再去读这一行", async () => {
    apiMocks.externalBoard.mockResolvedValue({ board: { id: "board-1", baseToken: "bascnBase1", tableId: "tblNew" } });
    await renderRouted(() => <ExternalRoomNotice room={externalRoom()} />);
    expect($("room-lark-old-table")?.textContent).toBe("这一行来自之前接的表");
    await act(async () => root?.unmount());
    host?.remove();
    apiMocks.larkRecord.mockClear();
    apiMocks.externalBoard.mockResolvedValue({ board: null, knownTables: [] });
    await renderRouted(() => <ExternalRoomNotice room={externalRoom()} />);
    expect($("room-lark-board-disconnected")?.textContent).toBe("这个项目已不再接 Lark 看板");
    expect(apiMocks.larkRecord).not.toHaveBeenCalled();
  });

  it("没登录 Lark 时不读这一行、不提示", async () => {
    apiMocks.larkConnection.mockResolvedValue(connection("signed_out"));
    await renderRouted(() => <ExternalRoomNotice room={externalRoom()} />);
    expect(apiMocks.larkRecord).not.toHaveBeenCalled();
    expect($("room-lark-missing")).toBeNull();
  });
});

describe("任务卡：读取说明与提醒所有者（需求 11.2「讨论任务里 Agent 所有者的状态」，R26）", () => {
  it("读到了：状态行与任务卡写「需求内容来自 X 的 Lark 权限」，没有提醒按钮", async () => {
    const task = run({ status: "completed", summary: "建议先不强制。", contextCode: "owner_lark_read", contextParams: { owner: "小王" } });
    await renderRouted(() => (
      <>
        <RunStatusLine run={task} meId={ME.id} onOpen={() => undefined} />
        <RunCard run={task} meId={ME.id} onViewDetail={() => undefined} />
      </>
    ));
    expect($("run-status")?.textContent).toContain("已完成 · 建议先不强制。 · 需求内容来自 小王 的 Lark 权限");
    expect($("run-context")?.textContent).toBe("需求内容来自 小王 的 Lark 权限");
    expect($("run-remind-owner")).toBeNull();
  });

  it("所有者没登录：写「X 的 Lark 未登录，只读到标题」；别人点「提醒 X 登录」在话题里 @ X 发一条普通消息；所有者自己看不到这个按钮", async () => {
    const task = run({ status: "completed", agent: agent(), finishedAt: new Date().toISOString(), contextCode: "owner_lark_signed_out", contextParams: { owner: "小王" } });
    apiMocks.sendRoomMessage.mockImplementation(async (roomId: string, body: { clientId: string; body: string }) => ({
      id: "m-9",
      roomId,
      seq: 9,
      clientId: body.clientId,
      authorKind: "user",
      author: ME,
      agent: null,
      body: body.body,
      mentions: [{ kind: "user", id: WANG.id, label: WANG.displayName }],
      threadRootId: task.threadRootId,
      files: [],
      thread: null,
      runs: [],
      createdAt: new Date().toISOString(),
    }));
    await renderRouted(() => <RunCard run={task} meId={ME.id} onViewDetail={() => undefined} />);
    expect($("run-context")?.textContent).toBe("小王 的 Lark 未登录，只读到标题");
    await act(async () => $("run-remind-owner")?.click());
    await flush();
    expect(apiMocks.sendRoomMessage).toHaveBeenCalledWith(
      task.roomId,
      expect.objectContaining({
        body: expect.stringContaining("@小王 你的 SuDuo 里 Lark 还没登录"),
        mentions: [{ kind: "user", id: WANG.id }],
        threadRootId: task.threadRootId,
      }),
    );
    // 提醒过的变成「已提醒」，不再重复发。
    expect($("run-remind-owner")?.textContent).toBe("已提醒");
    expect(($("run-remind-owner") as HTMLButtonElement).disabled).toBe(true);
    expect(remindKind(task, WANG.id)).toBeNull();
    // 只在近 24 小时的任务卡上给。
    expect(remindKind(task, ME.id, Date.parse(task.finishedAt!) + 25 * 60 * 60_000)).toBeNull();
    expect(remindKind({ ...task, contextCode: "owner_lark_no_access" }, ME.id)).toBe("no_access");
    expect(remindKind({ ...task, contextCode: "owner_lark_read" }, ME.id)).toBeNull();
    // 老云端没有这一项、认不出的 code：都不显示。
    expect(runContextText({ contextCode: undefined, contextParams: undefined })).toBeNull();
    expect(runContextText({ contextCode: "future_code", contextParams: { owner: "x" } })).toBeNull();
  });
});

describe("看板卡片、列表口径、推送与提醒（纯逻辑）", () => {
  it("卡片上的讨论未读：按这张表的行合计没归档的；讨论列表还没取到时用锚点列表的未读；有未读的卡片带标记", async () => {
    const anchors = new Map([["rec1", anchor({ unreadCount: 5 })]]);
    const location = { baseToken: "bascnBase1", tableId: "tblReq" };
    expect([...discussionMarkers(undefined, anchors, location)]).toEqual([["rec1", { unread: 5, mentioned: false }]]);
    const markers = discussionMarkers(
      [
        externalRoom({ viewer: { joined: true, lastReadSeq: 0, unreadCount: 2, mentionCount: 1 } }),
        externalRoom({ id: "room-y", viewer: { joined: true, lastReadSeq: 0, unreadCount: 1, mentionCount: 0 } }),
        externalRoom({ id: "room-z", archivedAt: "2026-10-17T00:00:00.000Z", viewer: { joined: true, lastReadSeq: 0, unreadCount: 9, mentionCount: 0 } }),
        room({ id: "room-p", viewer: { joined: true, lastReadSeq: 0, unreadCount: 7, mentionCount: 0 } }),
      ],
      anchors,
      location,
    );
    expect([...markers]).toEqual([["rec1", { unread: 3, mentioned: true }]]);
    await renderRouted(() => (
      <LarkBoardView
        columns={[{ key: "opt:开发中", name: "开发中", color: 5 }]}
        groups={new Map([["opt:开发中", [{ recordId: "rec1", title: "注册流程简化", column: "opt:开发中", priority: null, assignee: [], tags: [], summary: "" }]]])}
        anchors={anchors}
        discussions={markers}
        selectedId={null}
        filtered={false}
        onSelect={() => undefined}
        onOpen={() => undefined}
      />
    ));
    expect($("lark-card-discussions")?.textContent).toContain("@3");
  });

  it("列表口径：项目讨论、没挂需求的会话两边都在；断开后有 Lark 行的讨论 / 会话时仍给「全部」", () => {
    expect(roomBoard(room())).toBe("both");
    expect(roomBoard(externalRoom())).toBe("lark");
    expect(roomBoard(room({ kind: "requirement" }))).toBe("suduo");
    const session = (patch: Partial<SessionListItemDto>) => ({ requirement: null, externalItem: null, ...patch }) as SessionListItemDto;
    expect(sessionBoard(session({}))).toBe("both");
    expect(sessionBoard(session({ externalItem: { externalItemId: "item-1", number: 12, title: null, recordId: "rec1" } as never }))).toBe("lark");
    expect(sessionBoard(session({ requirement: { remoteRequirementId: "req-1" } as never }))).toBe("suduo");
    expect(inBoard("both", "lark")).toBe(true);
    expect(inBoard("suduo", "lark")).toBe(false);
    expect(showScopeToggle({ larkAvailable: false }, ["both", "suduo"])).toBe(false);
    expect(showScopeToggle({ larkAvailable: false }, ["both", "lark"])).toBe(true);
    expect(roomExternalCode(externalRoom())).toBe("LK-12");
  });

  it("推送：external_item.changed 按 what 只失效那一块；新建的外部讨论写进这一行与项目的讨论列表", () => {
    const queryClient = new QueryClient();
    const spy = vi.spyOn(queryClient, "invalidateQueries");
    const event = (what: RequirementsEventDto["what"]): RequirementsEventDto => ({ id: "e", type: "external_item.changed", projectId: "proj-1", externalItemId: "item-1", what, occurredAt: "x" });
    invalidateForEvent(queryClient, event("rooms"));
    invalidateForEvent(queryClient, event("shared_items"));
    invalidateForEvent(queryClient, event("ai_activity"));
    const keys = spy.mock.calls.map(([filters]) => JSON.stringify((filters as { queryKey: unknown }).queryKey));
    expect(keys).toContain(JSON.stringify(roomKeys.externalItemRooms("item-1")));
    expect(keys).toContain(JSON.stringify(larkBoardKeys.sharedItems("item-1")));
    expect(keys).toContain(JSON.stringify(larkBoardKeys.aiActivity("item-1")));
    expect(keys).toContain(JSON.stringify(larkBoardKeys.items("proj-1")));

    queryClient.setQueryData(roomKeys.externalItemRooms("item-1"), { items: [] });
    queryClient.setQueryData(roomKeys.projectRooms("proj-1"), { items: [] });
    queryClient.setQueryData(roomKeys.requirementRooms("req-1"), { items: [] });
    upsertRoom(queryClient, externalRoom());
    expect(queryClient.getQueryData<{ items: RoomDto[] }>(roomKeys.externalItemRooms("item-1"))?.items.map((item) => item.id)).toEqual(["room-x"]);
    expect(queryClient.getQueryData<{ items: RoomDto[] }>(roomKeys.projectRooms("proj-1"))?.items.map((item) => item.id)).toEqual(["room-x"]);
    expect(queryClient.getQueryData<{ items: RoomDto[] }>(roomKeys.requirementRooms("req-1"))?.items).toEqual([]);
  });

  it("所有者那边：讨论任务读不到时设置 › Lark 带提醒点；同一次只提醒一回（换了原因或时刻再提醒）", () => {
    expect(larkAlert(connection("signed_in"))).toBeNull();
    expect(larkAlert(connection("signed_in", { roomTaskNotice: { reason: "no_access", since: 1, roomName: "x", url: null } }))).toBe("warning");
    expect(larkAlert(connection("no_app", { roomTaskNotice: { reason: "signed_out", since: 1, roomName: null, url: null } }))).toBe("warning");
    expect(larkAlert(connection("no_app"))).toBeNull();
    expect(claimLarkRoomTaskReminder("signed_out", 1)).toBe(true);
    expect(claimLarkRoomTaskReminder("signed_out", 1)).toBe(false);
    expect(claimLarkRoomTaskReminder("no_access", 1)).toBe(true);
  });
});

describe("英文界面", () => {
  it("讨论头部、任务卡、新建对话框的说明、列表口径没有中文的框架文字", async () => {
    applyLocalePreference("en");
    const t = messagesFor("en");
    for (const text of [
      t.rooms.kind.external,
      t.rooms.header.rowMissing,
      t.rooms.header.openInLark,
      t.rooms.run.context.owner_lark_read("Wang"),
      t.rooms.run.context.owner_lark_signed_out("Wang"),
      t.rooms.run.context.owner_lark_no_access("Wang"),
      t.rooms.run.remind("Wang"),
      t.rooms.run.remindSignedOutBody("@Wang"),
      t.rooms.larkRooms.description("LK-12", "Sign-up"),
      t.rooms.larkRooms.defaultName("Sign-up"),
      t.larkBoard.scope.all,
      t.larkBoard.card.discussions(2, true),
      t.larkBoard.settings.disconnectConfirm.description(2, 3),
      t.larkBoard.settings.changeTableConfirm.description(null, null),
      t.lark.reminder.roomTaskSignedOut,
      t.lark.reminder.roomTaskNoAccess,
    ]) {
      expect(text).not.toMatch(CJK);
    }
    const task = run({
      id: "run-en",
      status: "completed",
      agent: agent({ owner: { id: "u-wang", displayName: "Wang" } }),
      finishedAt: new Date().toISOString(),
      contextCode: "owner_lark_signed_out",
      contextParams: { owner: "Wang" },
    });
    await renderRouted(() => <RunCard run={task} meId={ME.id} onViewDetail={() => undefined} />);
    expect($("run-context")?.textContent).toBe("Wang isn't signed in to Lark; only the title was read");
    expect($("run-remind-owner")?.textContent).toBe("Remind Wang to sign in");
  });
});
