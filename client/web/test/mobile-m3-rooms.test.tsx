// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChangeProposalDto, RoomShareCardSummaryDto } from "@suduo/cloud-contracts";
import { act, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agent, member, ME, message, room, run, share, shareRequest, signedInSettings, WANG, ZHANG } from "./fixtures/rooms.js";

/**
 * 手机端适配 M3 讨论（技术设计 §5、原型 19–21）：
 * 列表 / 房间按路由二选一、列表行未读与 @ 标记与最后消息、不渲染悬浮窗口与启动按钮、
 * ?thread= / ?run= 全屏覆盖与返回、消息「…」常显与长按开同一菜单、卡片按钮 ≥ 44 高与多余进「更多」、
 * 输入框贴键盘 / 回车换行按钮发送 / 附件「＋」/ @ 候选、房间头操作收进「⋯」及底部面板、电脑档不变。
 */

const apiMocks = vi.hoisted(() => ({
  addRoomMembers: vi.fn(),
  applyChangeProposal: vi.fn(),
  dismissChangeProposal: vi.fn(),
  getAgentRun: vi.fn(),
  getRoom: vi.fn(),
  getRoomShareCard: vi.fn(),
  getSelfAgent: vi.fn(),
  larkConnection: vi.fn(),
  listAgents: vi.fn(),
  listChangeProposals: vi.fn(),
  listProjectRooms: vi.fn(),
  listRequirementsMappings: vi.fn(),
  listRoomMembers: vi.fn(),
  listRoomMessages: vi.fn(),
  listRoomShares: vi.fn(),
  listShareRequests: vi.fn(),
  listUsers: vi.fn(),
  markRoomRead: vi.fn(),
  requestAgentShare: vi.fn(),
  retractRoomShareCard: vi.fn(),
  retryAgentRun: vi.fn(),
  roomFileUrl: (id: string, disposition?: string) => `/files/${id}${disposition === "inline" ? "?inline" : ""}`,
  sendRoomMessage: vi.fn(),
  stopAgentRun: vi.fn(),
  updateRoom: vi.fn(),
  uploadRoomFile: vi.fn(),
}));
const navigateMock = vi.hoisted(() => vi.fn());
const projectState = vi.hoisted(() => ({ project: { id: "p1", name: "订单中心" } as { id: string; name: string } | null }));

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

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    params,
    search: _search,
    state: _state,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    search?: unknown;
    state?: unknown;
    children?: ReactNode;
  } & Record<string, unknown>) => {
    void _search;
    void _state;
    const href = Object.entries(params ?? {}).reduce((path, [key, value]) => path.replace(`$${key}`, value), to);
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
  Navigate: (props: Record<string, unknown>) => {
    navigateMock(props);
    return null;
  },
  useNavigate: () => navigateMock,
}));

vi.mock("../src/app/project-context.js", () => ({
  useCurrentProject: () => ({ project: projectState.project, projects: [], isLoading: false }),
}));

const { TooltipProvider } = await import("@/components/ui/tooltip");
const { queryKeys } = await import("../src/app/queries.js");
const { PageChromeProvider, useCurrentPageChrome } = await import("../src/app/shell/mobile/page-chrome.js");
const { DESKTOP_QUERY, PHONE_QUERY } = await import("../src/ui/layout-tier.js");
const { RoomsPage } = await import("../src/features/rooms/RoomsPage.js");
const { RoomHeader } = await import("../src/features/rooms/components/RoomHeader.js");
const { MessageItem } = await import("../src/features/rooms/components/MessageItem.js");
const { RunStatusLine } = await import("../src/features/rooms/components/RunStatusLine.js");
const { ChangeProposalCard } = await import("../src/features/rooms/components/ChangeProposalCard.js");
const { RoomShareCard } = await import("../src/features/rooms/components/RoomShareCard.js");
const { RoomComposer } = await import("../src/features/rooms/components/RoomComposer.js");
const { MentionPicker } = await import("../src/features/rooms/components/MentionPicker.js");
const { LarkChangeTable } = await import("../src/features/sessions/ApprovalDock.js");
const { ChangeProposalsProvider } = await import("../src/features/rooms/proposals.js");
const { RoomLauncher } = await import("../src/features/rooms/window/RoomLauncher.js");
const { RoomWindow } = await import("../src/features/rooms/window/RoomWindow.js");
const windowStore = await import("../src/features/rooms/window/store.js");
const { getDraft, draftKey, resetDrafts } = await import("../src/features/rooms/drafts.js");
const { resetPendingMessages } = await import("../src/features/rooms/pending.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let client: QueryClient;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

function stubTier(tier: "phone" | "desktop"): void {
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    matches:
      tier === "phone"
        ? query === PHONE_QUERY || query.includes("max-width: 767px")
        : query === DESKTOP_QUERY || query.includes("min-width: 1280px"),
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => true,
  }));
}

async function settle(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function render(element: ReactElement, options: { withChrome?: boolean } = {}): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const content = options.withChrome ? <PageChromeProvider>{element}</PageChromeProvider> : element;
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>{content}</TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
  return container;
}

const q = (node: ParentNode, id: string) => node.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (node: ParentNode, id: string) => [...node.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];

async function click(element: Element | null | undefined): Promise<void> {
  if (element === null || element === undefined) throw new Error("找不到可点击元素");
  await act(async () => (element as HTMLElement).click());
  await settle(3);
}

async function typeText(element: HTMLTextAreaElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(element, value);
    element.setSelectionRange(value.length, value.length);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const defaultRoom = room({
  id: "room-1",
  name: "订单中心",
  memberCount: 4,
  lastSeq: 3,
  viewer: { joined: true, lastReadSeq: 0, unreadCount: 3, mentionCount: 1 },
  lastMessage: {
    seq: 3,
    authorName: "陈思远",
    preview: "@小苏 财务确认 CSV 导出需要带 UTF-8 BOM 头",
    createdAt: new Date(Date.now() - 3 * 60_000).toISOString(),
  },
});

const reqRoom = room({
  id: "room-2",
  kind: "requirement",
  name: "SD-12 订单导出加 CSV",
  requirement: { id: "r12", number: 12, title: "订单导出加 CSV" },
  memberCount: 3,
  viewer: { joined: true, lastReadSeq: 1, unreadCount: 1, mentionCount: 0 },
  lastMessage: {
    seq: 2,
    authorName: "小王",
    preview: "已生成导出字段映射草案",
    createdAt: new Date(Date.now() - 12 * 60_000).toISOString(),
  },
});

const externalRoom = room({
  id: "room-ext",
  kind: "external",
  name: "订单导出提案讨论",
  externalItem: {
    id: "ext-1",
    source: "lark",
    number: 12,
    baseToken: "base-1",
    tableId: "tbl-1",
    recordId: "rec-1",
    title: "订单导出加 CSV",
    url: "https://lark.example.com/rec-1",
  },
});

function failedProposal(): ChangeProposalDto {
  return {
    id: "prop-1",
    roomId: externalRoom.id,
    runId: "run-1",
    replyMessageId: "m-2",
    operation: "update",
    recordId: "rec-1",
    title: "订单导出加 CSV",
    fields: [{ fieldId: "f1", name: "验收标准", mode: "append", value: "CSV 导出带 UTF-8 BOM 头" }],
    validated: true,
    status: "failed",
    decisions: [
      {
        id: "dec-1",
        decision: "failed",
        decidedBy: ME,
        larkUser: null,
        result: { code: "rate_limited", message: "too many requests" },
        createdAt: "2026-09-30T09:10:00.000Z",
      },
    ],
    createdAt: "2026-09-30T09:05:00.000Z",
  };
}

function shareCardSummary(): RoomShareCardSummaryDto {
  return {
    id: "card-1",
    kind: "round",
    title: "导出 CSV 方案讨论摘要",
    summary: "确认统一增加 UTF-8 BOM 头，兼容 Windows Excel。",
    agentKind: "claude",
    sessionLabel: "订单导出",
    roundFrom: 2,
    roundTo: 2,
    publishedBy: WANG,
    publishedAt: "2026-09-30T09:00:00.000Z",
    retractedAt: null,
    retractedBy: null,
  };
}

function seed() {
  client.setQueryData(queryKeys.settings, signedInSettings);
  apiMocks.listProjectRooms.mockResolvedValue({ items: [defaultRoom, reqRoom] });
  apiMocks.getRoom.mockImplementation(async (id: string) =>
    [defaultRoom, reqRoom, externalRoom].find((item) => item.id === id),
  );
  apiMocks.listRoomMessages.mockImplementation(async (_roomId: string, query: { threadRootId?: string }) =>
    query.threadRootId === undefined
      ? {
          items: [
            message({
              id: "m-1",
              seq: 1,
              author: WANG,
              body: "财务确认 CSV 导出需要带 UTF-8 BOM 头",
              thread: { replyCount: 1, lastReplyAt: "2026-09-30T09:05:00.000Z", lastRepliers: [ZHANG] },
            }),
            message({
              id: "m-2",
              seq: 2,
              author: ME,
              body: "@小王的Codex 查一下导出逻辑",
              runs: [
                run({
                  id: "run-1",
                  status: "completed",
                  summary: "已在 export.ts 找到实现",
                  startedAt: "2026-09-30T09:00:00.000Z",
                  finishedAt: "2026-09-30T09:01:30.000Z",
                }),
              ],
            }),
          ],
          hasMoreBefore: false,
          hasMoreAfter: false,
          lastSeq: 2,
        }
      : {
          items: [
            message({
              id: "m-2",
              seq: 2,
              author: ME,
              body: "@小王的Codex 查一下导出逻辑",
              runs: [
                run({
                  id: "run-1",
                  status: "completed",
                  summary: "已在 export.ts 找到实现",
                  startedAt: "2026-09-30T09:00:00.000Z",
                  finishedAt: "2026-09-30T09:01:30.000Z",
                }),
              ],
            }),
            message({
              id: "m-3",
              seq: 3,
              threadRootId: "m-2",
              authorKind: "agent",
              author: WANG,
              agent: agent(),
              body: "结论：已定位到导出入口。",
            }),
          ],
          hasMoreBefore: false,
          hasMoreAfter: false,
          lastSeq: 3,
        },
  );
  apiMocks.listRoomMembers.mockResolvedValue({ items: [member(ME), member(WANG), member(ZHANG, false)] });
  apiMocks.listAgents.mockResolvedValue({ items: [agent()] });
  apiMocks.listRoomShares.mockResolvedValue({ items: [share()] });
  apiMocks.listShareRequests.mockResolvedValue({ items: [] });
  apiMocks.getSelfAgent.mockResolvedValue({ status: "unregistered", agent: null, message: null, activeRun: null, queuedRuns: 0 });
  apiMocks.getAgentRun.mockResolvedValue({ ...run({ id: "run-1", status: "completed" }), events: [] });
  apiMocks.listRequirementsMappings.mockResolvedValue({ items: [] });
  apiMocks.listChangeProposals.mockResolvedValue({ items: [] });
  apiMocks.larkConnection.mockResolvedValue({ kind: "signed_in", user: { name: "李娜" }, missingScopes: [] });
  apiMocks.markRoomRead.mockResolvedValue(undefined);
  apiMocks.sendRoomMessage.mockImplementation(async (_roomId: string, body: { body: string }) =>
    message({ id: "m-sent", seq: 10, author: ME, body: body.body }),
  );
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  projectState.project = { id: "p1", name: "订单中心" };
  stubTier("phone");
  seed();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  await act(async () => windowStore.closeRoomWindow());
  resetDrafts();
  resetPendingMessages();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function ChromeProbe({ onValue }: { onValue(chrome: ReturnType<typeof useCurrentPageChrome>): void }) {
  onValue(useCurrentPageChrome());
  return null;
}

describe("M3 手机端 · RoomsPage 与 RoomList", () => {
  it("手机档 /p/:pid/rooms 只渲染整宽房间列表且不重定向，展示未读数、@ 我、最后消息与时间", async () => {
    let chrome: ReturnType<typeof useCurrentPageChrome> = null;
    const node = await render(
      <>
        <RoomsPage projectId="p1" roomId={null} search={{}} />
        <ChromeProbe onValue={(value) => { chrome = value; }} />
      </>,
      { withChrome: true },
    );

    expect(navigateMock).not.toHaveBeenCalled();
    expect(q(node, "room-list")).not.toBeNull();
    expect(q(node, "room-view")).toBeNull();
    expect(chrome?.title).toBe("讨论");
    expect(chrome?.back).toBe(false);

    const items = all(node, "room-list-item");
    expect(items).toHaveLength(2);
    const first = items[0]!;
    expect(first.getAttribute("data-room-id")).toBe("room-1");
    expect(first.getAttribute("data-unread")).toBe("3");
    expect(first.getAttribute("data-mention-count")).toBe("1");
    expect(first.textContent).toContain("订单中心");
    expect(first.textContent).toContain("@ 我");
    expect(first.textContent).toContain("陈思远");
    expect(first.textContent).toContain("UTF-8 BOM");
    expect(first.textContent).toContain("3");
    expect(first.querySelector("time")).not.toBeNull();
  });

  it("手机档 /p/:pid/rooms/:roomId 房间全屏，不渲染列表，并向顶栏登记房间标题与操作菜单", async () => {
    let chrome: ReturnType<typeof useCurrentPageChrome> = null;
    const node = await render(
      <>
        <RoomsPage projectId="p1" roomId="room-1" search={{}} />
        <ChromeProbe onValue={(value) => { chrome = value; }} />
      </>,
      { withChrome: true },
    );

    expect(q(node, "room-list")).toBeNull();
    expect(q(node, "room-view")).not.toBeNull();
    expect(chrome?.title).toBe("# 订单中心");
    expect(chrome?.subtitle).toContain("4 位成员");
    expect(chrome?.subtitle).toContain("1 个共享 Agent");
    expect(chrome?.back).toBe(true);
    expect(Array.isArray(chrome?.menu)).toBe(true);
  });
});

describe("M3 手机端 · 悬浮讨论窗口与启动按钮", () => {
  it("手机档不渲染悬浮按钮与悬浮窗，且打开房间入口直接跳到房间整页", async () => {
    function Opener() {
      const rw = windowStore.useRoomWindow();
      return (
        <button type="button" data-testid="test-open-room" onClick={() => rw.open("p1", "room-2")}>
          open
        </button>
      );
    }

    const node = await render(
      <>
        <RoomLauncher />
        <RoomWindow />
        <Opener />
      </>,
    );

    await act(async () => windowStore.openRoomWindow("p1", "room-1"));
    await settle();

    expect(q(document, "room-launcher")).toBeNull();
    expect(q(document, "room-window")).toBeNull();

    await click(q(node, "test-open-room"));
    expect(navigateMock).toHaveBeenCalledWith({
      to: "/p/$projectId/rooms/$roomId",
      params: { projectId: "p1", roomId: "room-2" },
    });
  });
});

describe("M3 手机端 · 话题与运行详情全屏覆盖与返回", () => {
  it("?thread= 全屏覆盖在房间上，点返回回到房间", async () => {
    const node = await render(<RoomsPage projectId="p1" roomId="room-1" search={{ thread: "m-2" }} />);
    const panel = q(node, "thread-panel");
    expect(panel).not.toBeNull();
    expect(panel?.parentElement?.getAttribute("data-mobile-fullscreen")).toBe("true");

    await click(q(node, "thread-mobile-back"));
    expect(navigateMock).toHaveBeenCalledWith({
      to: "/p/$projectId/rooms/$roomId",
      params: { projectId: "p1", roomId: "room-1" },
      search: {},
    });
  });

  it("?thread=&run= 全屏展示运行详情，点返回回到话题", async () => {
    const node = await render(<RoomsPage projectId="p1" roomId="room-1" search={{ thread: "m-2", run: "run-1" }} />);
    expect(q(node, "run-detail")).not.toBeNull();
    expect(q(node, "thread-panel")?.parentElement?.getAttribute("data-mobile-fullscreen")).toBe("true");

    await click(q(node, "thread-mobile-back"));
    expect(navigateMock).toHaveBeenCalledWith({
      to: "/p/$projectId/rooms/$roomId",
      params: { projectId: "p1", roomId: "room-1" },
      search: { thread: "m-2" },
    });
  });
});

describe("M3 手机端 · 消息「…」常显与长按开同一菜单", () => {
  it("消息右侧「…」常显，点开与长按打开同一操作菜单（回复、发到我的会话、引用、复制）", async () => {
    const onOpenThread = vi.fn();
    const onSendToSession = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText }, vibrate: vi.fn() });

    const msg = message({ id: "m-10", roomId: "room-1", author: WANG, body: "需要加 UTF-8 BOM 头" });
    const node = await render(
      <MessageItem
        message={msg}
        compact={false}
        meId={ME.id}
        variant="stream"
        onOpenThread={onOpenThread}
        onOpenRun={vi.fn()}
        onSendToSession={onSendToSession}
      />,
    );

    const trigger = q(node, "room-message-menu");
    expect(trigger).not.toBeNull();
    // 常显：不含 opacity-0
    expect(trigger?.className).not.toContain("opacity-0");
    expect(trigger?.className).toContain("size-11");

    // 1. 点击「…」打开菜单并测试「复制文字」
    await click(trigger);
    expect(q(document, "room-message-reply")).not.toBeNull();
    expect(q(document, "room-message-send-to-session")).not.toBeNull();
    expect(q(document, "room-message-quote")).not.toBeNull();
    expect(q(document, "room-message-copy")).not.toBeNull();

    await click(q(document, "room-message-copy"));
    expect(writeText).toHaveBeenCalledWith("需要加 UTF-8 BOM 头");

    // 2. 长按消息打开同一菜单并测试「引用到输入框」
    vi.useFakeTimers();
    const article = q(node, "room-message")!;
    const PointerCtor = typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
    await act(async () => {
      article.dispatchEvent(new PointerCtor("pointerdown", { bubbles: true, button: 0, clientX: 20, clientY: 20, pointerId: 1 } as PointerEventInit));
    });
    await act(async () => {
      vi.advanceTimersByTime(520);
    });
    vi.useRealTimers();
    await settle(2);

    const quoteBtn = q(document, "room-message-quote");
    expect(quoteBtn).not.toBeNull();
    await click(quoteBtn);
    expect(getDraft(draftKey("room-1", null)).text).toContain("> 小王：需要加 UTF-8 BOM 头");

    // 3. 点「…」选「回复（进入话题）」与「发到我的会话」
    await click(trigger);
    await click(q(document, "room-message-reply"));
    expect(onOpenThread).toHaveBeenCalledWith("m-10");

    await click(trigger);
    await click(q(document, "room-message-send-to-session"));
    expect(onSendToSession).toHaveBeenCalledWith(msg);
  });
});

describe("M3 手机端 · 卡片按钮加大到 ≥ 44 高，多余进「更多」", () => {
  it("ChangeProposalCard 失败态（3 个操作）保留 2 个主按钮 ≥ 44 高，复制内容收进「更多」", async () => {
    const proposal = failedProposal();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });

    const node = await render(<ChangeProposalCard proposal={proposal} room={externalRoom} />);

    const dismiss = q(node, "proposal-dismiss");
    const apply = q(node, "proposal-apply");
    const more = q(node, "room-card-more");
    expect(dismiss?.className).toContain("min-h-11");
    expect(apply?.className).toContain("min-h-11");
    expect(more?.className).toContain("min-h-11");
    // 复制内容不再直接铺在卡片上，而是收进「更多」
    expect(q(node, "proposal-copy")).toBeNull();

    await click(more);
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const copyItem = items.find((item) => item.textContent?.includes("复制内容"));
    expect(copyItem).toBeDefined();
    await click(copyItem);
    expect(writeText).toHaveBeenCalled();
  });

  it("RunStatusLine 多于 2 个操作（提案 + 重试 + 提醒）保留 2 个主按钮 ≥ 44 高，其余收进「更多」", async () => {
    const failedRun = run({
      id: "run-1",
      roomId: externalRoom.id,
      status: "failed",
      triggeredBy: ME,
      agent: agent({ owner: WANG }),
      contextCode: "owner_lark_signed_out",
      contextParams: { owner: "小王" },
      createdAt: new Date().toISOString(),
    });
    apiMocks.listChangeProposals.mockResolvedValue({ items: [failedProposal()] });

    const node = await render(
      <ChangeProposalsProvider room={externalRoom}>
        <RunStatusLine run={failedRun} meId={ME.id} onOpen={vi.fn()} />
      </ChangeProposalsProvider>,
    );

    expect(q(node, "run-proposals-chip")?.className).toContain("min-h-11");
    expect(q(node, "run-retry")?.className).toContain("min-h-11");
    // 第 3 个操作（提醒所有者）收进「更多」
    expect(q(node, "run-remind-owner")).toBeNull();
    const more = q(node, "room-card-more");
    expect(more).not.toBeNull();
    await click(more);
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.some((item) => item.textContent?.includes("提醒 小王 登录"))).toBe(true);
  });

  it("RoomShareCard 展开与撤回按钮在手机档 ≥ 44 高", async () => {
    const node = await render(<RoomShareCard card={shareCardSummary()} roomId="room-1" messageId="m-1" />);
    expect(q(node, "room-share-card-toggle")?.className).toContain("min-h-11");
    expect(q(node, "room-share-card-retract")?.className).toContain("min-h-11");
  });
});

describe("M3 手机端 · RoomComposer 输入框", () => {
  it("贴着键盘（--keyboard-inset）、回车换行不发送、点发送按钮发送、附件「＋」含拍照/相册/文件、@ 候选全宽", async () => {
    const node = await render(<RoomComposer room={defaultRoom} threadRootId={null} placeholder="发消息" />);
    const composer = q(node, "room-composer")!;
    expect(composer.style.marginBottom).toBe("var(--keyboard-inset)");

    const textarea = q(node, "room-composer-input") as HTMLTextAreaElement;
    expect(textarea.className).toContain("text-[16px]");

    // 输入文字后按 Enter：手机档不发送
    await typeText(textarea, "第一行");
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await settle(2);
    expect(apiMocks.sendRoomMessage).not.toHaveBeenCalled();

    // 点发送按钮才发送
    await click(q(node, "room-send"));
    expect(apiMocks.sendRoomMessage).toHaveBeenCalledTimes(1);

    // 「＋」菜单包含拍照 / 相册 / 文件，对应隐藏 input 带 capture / accept
    expect(q(node, "room-composer-camera-input")?.getAttribute("capture")).toBe("environment");
    // 相册能选图片也能选视频（讨论消息支持视频；手机端对等修复 F5）。
    expect(q(node, "room-composer-album-input")?.getAttribute("accept")).toBe("image/*,video/*");
    await click(q(node, "room-composer-plus"));
    const menuItems = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((el) => el.textContent ?? "");
    expect(menuItems.some((text) => text.includes("拍照"))).toBe(true);
    expect(menuItems.some((text) => text.includes("相册"))).toBe(true);
    expect(menuItems.some((text) => text.includes("文件"))).toBe(true);
    // 点「@ 提及」弹全宽候选
    const mentionItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes("@ 提及"));
    await click(mentionItem);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(textarea.value).toBe("@");
    const picker = q(node, "mention-picker");
    expect(picker).not.toBeNull();
    expect(picker?.className).toContain("max-md:left-0");
    expect(picker?.className).toContain("max-md:right-0");
  });
});

describe("M3 手机端 · RoomHeader 操作收进「⋯」与底部面板", () => {
  it("成员、共享 Agent、改名、归档收进「⋯」，点成员与共享 Agent 打开底部面板", async () => {
    const node = await render(<RoomHeader room={reqRoom} meId={ME.id} />);
    // 手机档不再平铺桌面成员按钮与共享按钮
    expect(q(node, "room-members-button")).toBeNull();
    expect(q(node, "share-agent-button")).toBeNull();

    const more = q(node, "room-header-more");
    expect(more).not.toBeNull();
    await click(more);

    const menuLabels = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((el) => el.textContent ?? "");
    expect(menuLabels.some((text) => text.includes("成员"))).toBe(true);
    expect(menuLabels.some((text) => text.includes("共享 Agent"))).toBe(true);
    expect(menuLabels.some((text) => text.includes("改名"))).toBe(true);
    expect(menuLabels.some((text) => text.includes("归档"))).toBe(true);

    // 点「成员」弹出底部面板
    const membersItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes("成员"));
    await click(membersItem);
    expect(q(document, "room-header-members-sheet")).not.toBeNull();

    // 关闭后点「共享 Agent」弹出全屏底部面板
    const closeBtn = q(document, "room-header-members-sheet")?.querySelector<HTMLButtonElement>("button[aria-label='关闭']");
    if (closeBtn) await click(closeBtn);
    await click(more);
    const shareItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes("共享 Agent"));
    await click(shareItem);
    const shareSheet = q(document, "room-header-share-sheet");
    expect(shareSheet).not.toBeNull();
    expect(shareSheet?.getAttribute("data-sheet-size")).toBe("full");
    expect(q(document, "share-agent-panel")).not.toBeNull();
  });
});

describe("手机端对等修复 F5（讨论）", () => {
  it("长按消息正文不弹菜单（留给系统选字、引用选中的一段），长按消息其他地方照常弹", async () => {
    const msg = message({ id: "m-11", roomId: "room-1", author: WANG, body: "选中这一段引用" });
    const node = await render(
      <MessageItem message={msg} compact={false} meId={ME.id} variant="stream" onOpenThread={vi.fn()} onOpenRun={vi.fn()} onSendToSession={vi.fn()} />,
    );
    const body = node.querySelector<HTMLElement>("[data-room-message-body]")!;
    const PointerCtor = typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
    const longPress = async (target: HTMLElement) => {
      vi.useFakeTimers();
      await act(async () => {
        target.dispatchEvent(new PointerCtor("pointerdown", { bubbles: true, button: 0, clientX: 20, clientY: 20, pointerId: 1 } as PointerEventInit));
      });
      await act(async () => {
        vi.advanceTimersByTime(520);
      });
      vi.useRealTimers();
      await settle(2);
    };
    await longPress(body);
    expect(q(document, "room-message-quote")).toBeNull();
    await longPress(q(node, "room-message")!);
    expect(q(document, "room-message-quote")).not.toBeNull();
  });

  it("@ 候选在手机上有关闭键；点（不是按下）候选项才选中", async () => {
    const onPick = vi.fn();
    const onClose = vi.fn();
    const candidates = [{ kind: "user" as const, id: WANG.id, text: WANG.displayName, user: WANG, online: true }];
    const node = await render(
      <MentionPicker id="picker-phone" candidates={candidates} activeIndex={0} loading={false} onPick={onPick} onHover={vi.fn()} onClose={onClose} />,
    );
    await click(q(node, "mention-picker-close"));
    expect(onClose).toHaveBeenCalledTimes(1);
    const option = node.querySelector<HTMLElement>("[role='option']")!;
    await act(async () => {
      option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    expect(onPick).not.toHaveBeenCalled();
    await click(option);
    expect(onPick).toHaveBeenCalledWith(candidates[0]);
  });

  it("别人申请用我的 Agent：手机房间副标题与「⋯」里的共享 Agent 项写出待处理条数", async () => {
    const mine = agent({ id: "agent-me", owner: ME });
    apiMocks.listShareRequests.mockResolvedValue({
      items: [
        shareRequest({ id: "req-in", agent: mine, requester: WANG }),
        shareRequest({ id: "req-out", agent: agent(), requester: ME }),
        shareRequest({ id: "req-done", agent: mine, requester: ZHANG, status: "accepted" }),
      ],
    });
    let chrome: ReturnType<typeof useCurrentPageChrome> = null;
    await render(
      <>
        <RoomHeader room={reqRoom} meId={ME.id} />
        <ChromeProbe onValue={(value) => (chrome = value)} />
      </>,
      { withChrome: true },
    );
    const current = chrome as ReturnType<typeof useCurrentPageChrome>;
    expect(current?.subtitle).toContain("1 条共享申请待处理");
    const shareItem = current?.menu?.find((item) => item.id === "share-agent");
    expect(shareItem?.label).toContain("1 条共享申请待处理");
  });

  it("运行详情在手机上不再叠一行「返回话题」，返回只留一处", async () => {
    const node = await render(<RoomsPage projectId="p1" roomId="room-1" search={{ thread: "m-2", run: "run-1" }} />);
    const detail = q(node, "run-detail")!;
    expect([...detail.querySelectorAll("button")].some((item) => item.textContent?.includes("返回话题"))).toBe(false);
    expect(all(node, "thread-mobile-back")).toHaveLength(1);
  });

  it("Lark 改动对比在手机上每个字段一块、「当前」「写入后」上下排；电脑仍是三列表格", async () => {
    const change = {
      operation: "update" as const,
      record: { recordId: "rec-1", title: "订单导出加 CSV", code: "LK-12" },
      fields: [{ name: "验收标准", current: "导出 CSV", next: "导出 CSV\n带 BOM 头", appended: "带 BOM 头" }],
      identity: { name: "李娜" },
    };
    const node = await render(<LarkChangeTable change={change} creating={false} />);
    const table = q(node, "lark-change-table")!;
    expect(table.getAttribute("data-layout")).toBe("stacked");
    expect(table.tagName).toBe("DL");
    expect(table.textContent).toContain("验收标准");
    expect(q(node, "lark-change-appended")?.textContent).toContain("带 BOM 头");

    await act(async () => root?.unmount());
    container?.remove();
    stubTier("desktop");
    const desktop = await render(<LarkChangeTable change={change} creating={false} />);
    expect(q(desktop, "lark-change-table")?.tagName).toBe("TABLE");
  });
});

describe("M3 电脑档回归 · 渲染与行为不变", () => {
  beforeEach(() => {
    stubTier("desktop");
  });

  it("电脑档 RoomsPage 并排显示列表与房间、悬浮入口与窗口正常渲染、输入框回车发送、提案卡不折叠按钮", async () => {
    const node = await render(
      <>
        <RoomsPage projectId="p1" roomId="room-1" search={{}} />
        <RoomLauncher />
        <RoomWindow />
      </>,
    );

    expect(q(node, "room-list")).not.toBeNull();
    expect(q(node, "room-view")).not.toBeNull();
    expect(q(node, "room-members-button")).not.toBeNull();
    expect(q(node, "share-agent-button")).not.toBeNull();
    expect(q(document, "room-launcher")).not.toBeNull();

    await act(async () => windowStore.openRoomWindow("p1", "room-1"));
    await settle();
    expect(q(document, "room-window")).not.toBeNull();

    // 电脑档输入框按 Enter 直接发送
    const textarea = q(node, "room-composer-input") as HTMLTextAreaElement;
    await typeText(textarea, "电脑端回车发送");
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await settle(2);
    expect(apiMocks.sendRoomMessage).toHaveBeenCalledTimes(1);

    // 电脑档失败提案卡保留 3 个按钮，不出现「更多」
    const cardNode = await render(<ChangeProposalCard proposal={failedProposal()} room={externalRoom} />);
    expect(q(cardNode, "proposal-dismiss")).not.toBeNull();
    expect(q(cardNode, "proposal-copy")).not.toBeNull();
    expect(q(cardNode, "proposal-apply")).not.toBeNull();
    expect(q(cardNode, "room-card-more")).toBeNull();
  });
});
