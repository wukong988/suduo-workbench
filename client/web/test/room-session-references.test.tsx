// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AgentDto as LocalAgentDto,
  EventEnvelope,
  JsonValue,
  MyRoomSessionDto,
  SessionDto,
} from "@suduo/client-contracts";
import type { RoomDto, RoomMessageDto } from "@suduo/cloud-contracts";
import { act, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ME, message, room, signedInSettings, WANG } from "./fixtures/rooms.js";

/**
 * 讨论与会话互通 S2b 前端：
 * 1. 会话输入框 @ 面板的「讨论」组（出现条件、排序、上限、30 秒缓存、过滤、插入句柄）
 * 2. 消息里的讨论标签渲染与跳转
 * 3. 时间线 suduo_room_read 步骤的显示文字
 * 4. A2 讨论消息「发到我的会话…」：已有会话、已归档置灰、新建会话、追加到已有草稿
 * 5. A3 讨论消息选中文字「引用到会话」：引用块格式、跨消息提示
 */

const navigateMock = vi.hoisted(() => vi.fn());
const apiMocks = vi.hoisted(() => ({
  createRequirementsProjectSession: vi.fn(),
  createRequirementsSession: vi.fn(),
  fileIndex: vi.fn(),
  getRoom: vi.fn(),
  getRoomMessage: vi.fn(),
  getSession: vi.fn(),
  listAllSessions: vi.fn(),
  listChangeProposals: vi.fn(),
  listLocalAgents: vi.fn(),
  listMyRoomSessions: vi.fn(),
  listProjectRooms: vi.fn(),
  listRequirementRooms: vi.fn(),
  listRoomMessages: vi.fn(),
  markRoomRead: vi.fn(),
  requirementsSettings: vi.fn(),
  sendMessage: vi.fn(),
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

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    params,
    search,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    children?: ReactNode;
  } & Record<string, unknown>) => {
    const path = Object.entries(params ?? {}).reduce((acc, [key, value]) => acc.replace(`$${key}`, value), to);
    const query = search === undefined ? "" : `?${new URLSearchParams(search).toString()}`;
    return (
      <a href={`${path}${query}`} {...rest}>
        {children}
      </a>
    );
  },
  useNavigate: () => navigateMock,
}));

const { roomReadRef, roomReadTitle, roomReadViewLabel } = await import("../src/event-projection/suduo-tools.js");
const { buildTimeline } = await import("../src/event-projection/timeline.js");
const { messagesFor } = await import("../src/i18n/messages/index.js");
const { formatClock } = await import("../src/ui/format.js");
const { Composer } = await import("../src/components/Composer.js");
const {
  appendDraftText,
  queuePendingDraft,
  roomLinkText,
  RoomReadTitle,
  takePendingDraft,
  TextWithSessionLinks,
} = await import("../src/features/sessions/session-links.js");
const { resetComposerDrafts, saveComposerDraft } = await import("../src/session/composer-drafts.js");
const { RoomBody } = await import("../src/features/rooms/components/RoomBody.js");
const {
  quoteToSessionPrefill,
  SendToSessionDialog,
  sendToSessionPrefill,
} = await import("../src/features/rooms/components/SendToSessionDialog.js");
const { queryKeys } = await import("../src/app/queries.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof Range !== "undefined" && typeof Range.prototype.getBoundingClientRect !== "function") {
  Range.prototype.getBoundingClientRect = () =>
    ({ top: 120, bottom: 140, left: 100, right: 200, width: 100, height: 20, x: 100, y: 120, toJSON: () => ({}) }) as DOMRect;
}

const zh = messagesFor("zh-CN");
const en = messagesFor("en");

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let client: QueryClient | null = null;

async function flush(rounds = 4): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function render(node: ReactElement): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queryKeys.settings, signedInSettings);
  await act(async () => root?.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
  await flush();
  return container;
}

async function typeComposer(node: HTMLElement, value: string): Promise<void> {
  const textarea = node.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]');
  if (textarea === null) throw new Error("message-input not rendered");
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush();
}

function textareaOf(node: HTMLElement): HTMLTextAreaElement {
  const textarea = node.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]');
  if (textarea === null) throw new Error("message-input not rendered");
  return textarea;
}

function localAgent(patch: Partial<LocalAgentDto> = {}): LocalAgentDto {
  return {
    id: "claude-code",
    displayName: "Claude Code",
    enabled: true,
    status: "ready",
    runtimeAvailable: true,
    readOnlyCapable: true,
    capabilities: [],
    ...patch,
  } as LocalAgentDto;
}

function mySession(patch: Partial<MyRoomSessionDto> = {}): MyRoomSessionDto {
  return {
    sessionId: "sess-1",
    title: "导出接口优化",
    agentId: "claude-code",
    state: "active",
    archived: false,
    lastActivityAt: 1000,
    requirement: { id: "req-1", number: 88, title: "订单导出" },
    share: null,
    ...patch,
  };
}

function sessionFixture(patch: Partial<SessionDto> = {}): SessionDto {
  return {
    id: "sess-new",
    projectId: "local-p1",
    title: "新会话",
    state: "active",
    purpose: "general",
    approvalMode: "ask",
    model: null,
    reasoningEffort: null,
    kind: "normal",
    agentId: "claude-code",
    agent: { displayName: "Claude Code", readOnlyCapable: true, capabilities: [] },
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1,
    version: 1,
    threads: [],
    ...patch,
  };
}

beforeEach(() => {
  resetComposerDrafts();
  apiMocks.fileIndex.mockResolvedValue({ items: ["src/export.ts"], truncated: false });
  apiMocks.listAllSessions.mockResolvedValue({ items: [], nextCursor: null });
  apiMocks.listProjectRooms.mockResolvedValue({ items: [] });
  apiMocks.listRequirementRooms.mockResolvedValue({ items: [] });
  apiMocks.listRoomMessages.mockResolvedValue({ items: [], hasMoreBefore: false, hasMoreAfter: false, lastSeq: 0 });
  apiMocks.listChangeProposals.mockResolvedValue({ items: [] });
  apiMocks.listMyRoomSessions.mockResolvedValue({ items: [] });
  apiMocks.listLocalAgents.mockResolvedValue({ defaultAgentId: "claude-code", agents: [localAgent()] });
  apiMocks.markRoomRead.mockResolvedValue(undefined);
  apiMocks.requirementsSettings.mockResolvedValue(signedInSettings);
});

afterEach(async () => {
  window.getSelection()?.removeAllRanges();
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  client = null;
  vi.clearAllMocks();
});

describe("Composer @ 面板「讨论」组（A4）", () => {
  const baseProps = {
    disabled: false,
    projectId: "local-p1",
    projectRoot: "/code/order",
    sessionId: "s-main",
    skills: [],
    skillPath: "",
    onSkillPath: vi.fn(),
    onError: vi.fn(),
  };

  it("未传入 roomReferences（无远程项目或功能标志未开）时不出现讨论组、不请求讨论列表", async () => {
    const node = await render(<Composer {...baseProps} />);
    await typeComposer(node, "@");
    expect(apiMocks.listProjectRooms).not.toHaveBeenCalled();
    expect(node.querySelector('[data-testid="palette-room"]')).toBeNull();
    expect(node.querySelector('[data-testid="palette-room-topic"]')).toBeNull();
  });

  it("当前需求讨论排最前（最多 5 个）、列出最近话题（最多 5 条）、30 秒内缓存复用", async () => {
    const projectDefault = room({
      id: "r-default",
      projectId: "rp1",
      kind: "project_default",
      name: "订单中心",
      createdAt: "2026-12-01T08:00:00Z",
    });
    const reqRoom = room({
      id: "r-req",
      projectId: "rp1",
      kind: "requirement",
      name: "REQ-88 [导出]讨论",
      requirement: { id: "req-88", number: 88, title: "订单导出" },
      createdAt: "2026-12-01T09:00:00Z",
    });
    const others: RoomDto[] = [1, 2, 3, 4].map((index) =>
      room({
        id: `r-other-${String(index)}`,
        projectId: "rp1",
        kind: "requirement",
        name: `其他讨论 ${String(index)}`,
        createdAt: `2026-12-01T0${String(index)}:00:00Z`,
      }),
    );

    apiMocks.listProjectRooms.mockResolvedValue({ items: [...others, projectDefault, reqRoom] });
    apiMocks.listRequirementRooms.mockResolvedValue({ items: [reqRoom] });
    apiMocks.listRoomMessages.mockImplementation((roomId: string) => {
      if (roomId === "r-req") {
        return Promise.resolve({
          items: [
            message({ id: "m-sys", roomId, seq: 1, authorKind: "system", body: "系统消息", createdAt: "2026-12-02T09:00:00Z" }),
            message({ id: "m-reply", roomId, seq: 2, threadRootId: "m-1", body: "这是回复", createdAt: "2026-12-02T09:05:00Z" }),
            message({ id: "m-1", roomId, seq: 3, body: "导出接口为什么这么慢\n补充说明", createdAt: "2026-12-02T09:10:00Z" }),
            message({ id: "m-2", roomId, seq: 4, body: "游标分页字段命名", createdAt: "2026-12-02T09:20:00Z" }),
            message({ id: "m-3", roomId, seq: 5, body: "超时时间调整到 30s", createdAt: "2026-12-02T09:30:00Z" }),
          ],
          hasMoreBefore: false,
          hasMoreAfter: false,
          lastSeq: 5,
        });
      }
      if (roomId === "r-default") {
        return Promise.resolve({
          items: [
            message({ id: "m-4", roomId, seq: 10, body: "本周发布窗口确认", createdAt: "2026-12-02T09:15:00Z" }),
            message({ id: "m-5", roomId, seq: 11, body: "测试环境数据库升级", createdAt: "2026-12-02T09:25:00Z" }),
            message({ id: "m-6", roomId, seq: 12, body: "监控告警阈值排查", createdAt: "2026-12-02T09:35:00Z" }),
          ],
          hasMoreBefore: false,
          hasMoreAfter: false,
          lastSeq: 12,
        });
      }
      return Promise.resolve({ items: [], hasMoreBefore: false, hasMoreAfter: false, lastSeq: 0 });
    });

    const node = await render(
      <Composer
        {...baseProps}
        roomReferences={{ remoteProjectId: "rp1", requirementId: "req-88" }}
      />,
    );
    await typeComposer(node, "@");

    const groups = [...node.querySelectorAll('[data-testid="palette-group"]')].map((el) => el.textContent);
    expect(groups).toContain("讨论");

    const roomLabels = [...node.querySelectorAll('[data-testid="palette-room"]')].map((el) => el.textContent);
    expect(roomLabels).toHaveLength(5);
    expect(roomLabels[0]).toBe("REQ-88 [导出]讨论");
    expect(roomLabels[1]).toBe("订单中心");

    const topicLabels = [...node.querySelectorAll('[data-testid="palette-room-topic"]')].map((el) => el.textContent);
    expect(topicLabels).toEqual([
      "监控告警阈值排查",
      "超时时间调整到 30s",
      "测试环境数据库升级",
      "游标分页字段命名",
      "本周发布窗口确认",
    ]);

    // 按房间名过滤，并选中插入房间句柄（方括号被去掉）
    await typeComposer(node, "@导出");
    expect(apiMocks.listProjectRooms).toHaveBeenCalledTimes(1); // 30 秒内走缓存，不再重取
    const filteredRooms = [...node.querySelectorAll('[data-testid="palette-room"]')];
    expect(filteredRooms.map((el) => el.textContent)).toEqual(["REQ-88 [导出]讨论"]);
    const filteredTopics = [...node.querySelectorAll('[data-testid="palette-room-topic"]')];
    expect(filteredTopics.map((el) => el.textContent)).toContain("导出接口为什么这么慢");

    const roomButton = filteredRooms[0]?.closest<HTMLButtonElement>('[data-testid="palette-item"]');
    await act(async () => roomButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(textareaOf(node).value).toBe("[讨论 · REQ-88 导出 讨论](suduo://room/r-req) ");

    // 按话题开头过滤，选中插入话题句柄
    await typeComposer(node, "@游标分页");
    const topicButton = node.querySelector('[data-testid="palette-room-topic"]')?.closest<HTMLButtonElement>('[data-testid="palette-item"]');
    await act(async () => topicButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(textareaOf(node).value).toBe("[讨论 · REQ-88 导出 讨论 · 游标分页字段命名](suduo://room/r-req/thread/m-2) ");
  });
});

describe("消息里的讨论标签与 suduo_room_read 步骤", () => {
  it("讨论句柄渲染为标签（文字直接用链接文字），点开跳到讨论或对应话题", async () => {
    expect(
      roomLinkText({ roomId: "r-1", roomName: "订单[中心]", topic: "导出[慢]\n第二行", threadRootId: "m-1" }, zh),
    ).toBe("[讨论 · 订单 中心 · 导出 慢](suduo://room/r-1/thread/m-1)");

    const node = await render(
      <TextWithSessionLinks
        remoteProjectId="rp1"
        text="请看 [讨论 · 订单中心](suduo://room/r-1) 和 [讨论 · 订单中心 · 导出慢](suduo://room/r-1/thread/m-9) 以及 [原消息](suduo://room/r-1/message/m-10)"
      />,
    );
    const chips = [...node.querySelectorAll<HTMLAnchorElement>('[data-testid="room-chip"]')];
    expect(chips).toHaveLength(3);
    expect(chips[0]?.textContent).toBe("讨论 · 订单中心");
    expect(chips[0]?.getAttribute("href")).toBe("/p/rp1/rooms/r-1");
    expect(chips[1]?.textContent).toBe("讨论 · 订单中心 · 导出慢");
    expect(chips[1]?.getAttribute("href")).toBe("/p/rp1/rooms/r-1?thread=m-9");
    expect(chips[2]?.textContent).toBe("原消息");
    expect(chips[2]?.getAttribute("href")).toBe("/p/rp1/rooms/r-1");
  });

  it("未传 remoteProjectId 时按房间 ID 补全跳转地址", async () => {
    apiMocks.getRoom.mockResolvedValue(room({ id: "r-9", projectId: "rp-remote", name: "支付讨论" }));
    const node = await render(<TextWithSessionLinks text="[讨论 · 支付讨论](suduo://room/r-9/thread/m-3)" />);
    const chip = node.querySelector<HTMLAnchorElement>('[data-testid="room-chip"]');
    expect(chip?.getAttribute("href")).toBe("/p/rp-remote/rooms/r-9?thread=m-3");
  });

  it("suduo_room_read 参数解析、时间线投影与 RoomReadTitle（带/不带房间名与话题开头）", async () => {
    const recentRef = roomReadRef("suduo_room_read", { handle: "suduo://room/r-1" })!;
    expect(recentRef).toEqual({
      handle: "suduo://room/r-1",
      roomId: "r-1",
      targetKind: "room",
      targetId: null,
      view: "recent",
    });
    expect(roomReadViewLabel(recentRef, zh)).toBe("最近消息");
    expect(roomReadViewLabel(recentRef, en)).toBe("recent messages");
    expect(roomReadTitle(recentRef, {}, zh)).toBe("读取了讨论 · 最近消息");
    expect(roomReadTitle(recentRef, { roomName: "订单中心" }, zh)).toBe("读取了讨论 · 订单中心 · 最近消息");

    const threadRef = roomReadRef("suduo_room_read", JSON.stringify({ handle: "suduo://room/r-1/thread/m-2" }))!;
    expect(threadRef.view).toBe("thread");
    expect(roomReadTitle(threadRef, { roomName: "订单中心", topic: "导出慢" }, zh)).toBe("读取了讨论 · 订单中心 · 导出慢");
    expect(roomReadTitle(threadRef, { roomName: "Orders", topic: "Slow export" }, en)).toBe("Read discussion · Orders · Slow export");

    expect(roomReadRef("suduo_room_read", { handle: "https://example.com" })).toBeNull();

    const events: Array<EventEnvelope<string, JsonValue>> = [
      { seq: 1, eventId: "e1", sessionId: "s", source: "runtime", type: "turn.started", payload: { turn: { id: "t1" } }, threadRef: null, turnRef: { threadId: "th", turnId: "t1" }, ts: 1 },
      {
        seq: 2,
        eventId: "e2",
        sessionId: "s",
        source: "runtime",
        type: "item.completed",
        payload: {
          item: {
            id: "x",
            type: "dynamicToolCall",
            tool: "suduo_room_read",
            arguments: { handle: "suduo://room/r-1/thread/m-2" },
            success: true,
            contentItems: [],
          },
        },
        threadRef: null,
        turnRef: { threadId: "th", turnId: "t1" },
        ts: 2,
      },
    ];
    const { timeline } = buildTimeline(events, [], new Map(), zh);
    const turn = timeline.find((entry) => entry.kind === "turn");
    const steps = turn?.kind === "turn" ? turn.turn.blocks.flatMap((block) => (block.kind === "steps" ? block.steps : [])) : [];
    expect(steps[0]).toMatchObject({
      title: "读取了讨论 · 话题",
      roomRead: { roomId: "r-1", targetKind: "thread", targetId: "m-2", view: "thread" },
    });

    // 能认出房间名和话题开头时带上房间名与话题开头
    apiMocks.getRoomMessage.mockResolvedValue(message({ id: "m-2", roomId: "r-1", body: "导出接口为什么这么慢" }));
    const withRoom = await render(<RoomReadTitle read={threadRef} roomNames={new Map([["r-1", "订单中心"]])} />);
    expect(withRoom.querySelector('[data-testid="room-read-title"]')?.textContent).toBe("读取了讨论 · 订单中心 · 导出接口为什么这么慢");

    // 认不出房间名时不带房间名
    apiMocks.getRoom.mockRejectedValue(new Error("404"));
    const unknownRoom = await render(<RoomReadTitle read={recentRef} />);
    expect(unknownRoom.querySelector('[data-testid="room-read-title"]')?.textContent).toBe("读取了讨论 · 最近消息");
  });
});

describe("A2 讨论消息「发到我的会话…」", () => {
  it("话题根消息填话题句柄、普通消息填消息句柄；已归档会话置灰；选中写入预填并跳转", async () => {
    const currentRoom = room({ id: "r-1", projectId: "rp1", name: "订单中心" });
    const rootMsg = message({
      id: "m-root",
      roomId: "r-1",
      body: "导出慢怎么排查",
      thread: { replyCount: 2, lastReplyAt: "2026-12-02T09:10:00Z", lastRepliers: [WANG] },
    });
    const plainMsg = message({ id: "m-plain", roomId: "r-1", body: "日志在这里" });

    expect(sendToSessionPrefill(currentRoom, rootMsg, zh)).toBe("[讨论 · 订单中心 · 导出慢怎么排查](suduo://room/r-1/thread/m-root) ");
    expect(sendToSessionPrefill(currentRoom, plainMsg, zh)).toBe("[讨论 · 订单中心 · 日志在这里](suduo://room/r-1/message/m-plain) ");

    apiMocks.listMyRoomSessions.mockResolvedValue({
      items: [
        mySession({ sessionId: "sess-active", title: "导出性能排查", archived: false }),
        mySession({ sessionId: "sess-old", title: "旧会话", archived: true, state: "archived" }),
      ],
    });
    const onClose = vi.fn();
    await render(
      <SendToSessionDialog
        room={currentRoom}
        mode="send"
        prefill={sendToSessionPrefill(currentRoom, rootMsg, zh)}
        onClose={onClose}
      />,
    );

    const options = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="send-to-session-option"]')];
    expect(options).toHaveLength(2);
    expect(options[0]?.disabled).toBe(false);
    expect(options[1]?.disabled).toBe(true);
    expect(options[1]?.getAttribute("data-archived")).toBe("true");

    await act(async () => options[0]?.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(navigateMock).toHaveBeenCalledWith({ to: "/sessions/$sessionId", params: { sessionId: "sess-active" } });
    expect(takePendingDraft("sess-active")).toBe("[讨论 · 订单中心 · 导出慢怎么排查](suduo://room/r-1/thread/m-root) ");
  });

  it("最后一项「＋ 新会话…」复用新建对话框，建好后写入预填并跳转", async () => {
    const currentRoom = room({ id: "r-1", projectId: "rp1", name: "订单中心" });
    apiMocks.listMyRoomSessions.mockResolvedValue({ items: [] });
    apiMocks.createRequirementsProjectSession.mockResolvedValue(sessionFixture({ id: "sess-created" }));

    const onClose = vi.fn();
    await render(
      <SendToSessionDialog
        room={currentRoom}
        mode="send"
        prefill="[讨论 · 订单中心 · 日志在这里](suduo://room/r-1/message/m-plain) "
        onClose={onClose}
      />,
    );

    const newBtn = document.querySelector<HTMLButtonElement>('[data-testid="send-to-session-new"]');
    await act(async () => newBtn?.click());
    await flush();

    const submit = document.querySelector<HTMLButtonElement>('[data-testid="new-session-mention-submit"]');
    expect(submit?.disabled).toBe(false);
    await act(async () => submit?.click());
    await flush();

    expect(apiMocks.createRequirementsProjectSession).toHaveBeenCalledWith("rp1", { agentId: "claude-code" });
    expect(navigateMock).toHaveBeenCalledWith({ to: "/sessions/$sessionId", params: { sessionId: "sess-created" } });
    expect(takePendingDraft("sess-created")).toBe("[讨论 · 订单中心 · 日志在这里](suduo://room/r-1/message/m-plain) ");
  });

  it("目标会话已有草稿时接在后面，不覆盖", async () => {
    expect(appendDraftText("先帮我看一下", "[讨论 · 订单中心 · 导出慢](suduo://room/r-1/thread/m-1) ")).toBe(
      "先帮我看一下 [讨论 · 订单中心 · 导出慢](suduo://room/r-1/thread/m-1) ",
    );
    queuePendingDraft("s-existing", "[讨论 · 订单中心 · 第一条](suduo://room/r-1/message/m-1) ");
    queuePendingDraft("s-existing", "[讨论 · 订单中心 · 第二条](suduo://room/r-1/message/m-2) ");
    const queued = takePendingDraft("s-existing");
    expect(queued).toBe(
      "[讨论 · 订单中心 · 第一条](suduo://room/r-1/message/m-1) [讨论 · 订单中心 · 第二条](suduo://room/r-1/message/m-2) ",
    );

    // Composer 已有持久草稿时，draftMode="append" 接在后面不覆盖
    saveComposerDraft("s-draft", { text: "已有草稿", attachments: [], skillPath: "" });
    const node = await render(
      <Composer
        disabled={false}
        projectId="local-p1"
        projectRoot="/code/order"
        sessionId="s-draft"
        skills={[]}
        skillPath=""
        initialDraft="[讨论 · 订单中心 · 导出慢](suduo://room/r-1/thread/m-1) "
        draftKey={1}
        draftMode="append"
        onSkillPath={vi.fn()}
        onError={vi.fn()}
      />,
    );
    expect(textareaOf(node).value).toBe("已有草稿 [讨论 · 订单中心 · 导出慢](suduo://room/r-1/thread/m-1) ");
  });

  it("在讨论消息菜单里点「发到我的会话…」打开会话选择框并写入消息句柄", async () => {
    const currentRoom = room({ id: "r-1", projectId: "rp1", name: "订单中心" });
    const msg = message({ id: "m-menu", roomId: "r-1", seq: 1, author: WANG, body: "排查一下游标分页" });
    apiMocks.listRoomMessages.mockResolvedValue({
      items: [msg],
      hasMoreBefore: false,
      hasMoreAfter: false,
      lastSeq: 1,
    });
    apiMocks.listMyRoomSessions.mockResolvedValue({
      items: [mySession({ sessionId: "sess-menu", title: "分页改造" })],
    });

    const node = await render(
      <RoomBody room={currentRoom} panel={{ thread: null, run: null }} onPanelChange={vi.fn()} />,
    );
    const trigger = node.querySelector<HTMLButtonElement>('[data-testid="room-message-menu"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger?.focus();
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flush();

    const menuItem = document.querySelector<HTMLElement>('[data-testid="room-message-send-to-session"]');
    expect(menuItem?.textContent).toContain("发到我的会话");
    await act(async () => menuItem?.click());
    await flush();

    const option = document.querySelector<HTMLButtonElement>('[data-testid="send-to-session-option"][data-session-id="sess-menu"]');
    await act(async () => option?.click());
    expect(navigateMock).toHaveBeenCalledWith({ to: "/sessions/$sessionId", params: { sessionId: "sess-menu" } });
    expect(takePendingDraft("sess-menu")).toBe("[讨论 · 订单中心 · 排查一下游标分页](suduo://room/r-1/message/m-menu) ");
  });
});

describe("A3 讨论消息选中文字「引用到会话」", () => {
  it("引用块格式符合约定（每行加 > ，最后一行写来源与原消息句柄，后面空一行）", () => {
    const currentRoom = room({ id: "r-1", projectId: "rp1", name: "订单中心" });
    const msg = message({
      id: "m-2",
      roomId: "r-1",
      author: WANG,
      body: "导出慢在逐行查明细\n改成批量查询",
      createdAt: "2026-12-02T10:32:00Z",
    });
    const time = formatClock(msg.createdAt);
    expect(quoteToSessionPrefill(currentRoom, msg, "导出慢在逐行查明细\n改成批量查询", zh)).toBe(
      `> 导出慢在逐行查明细\n> 改成批量查询\n> —— ${WANG.displayName} · 讨论「订单中心」· ${time} [原消息](suduo://room/r-1/message/m-2)\n\n`,
    );
    expect(quoteToSessionPrefill(currentRoom, msg, "Slow query", en)).toBe(
      `> Slow query\n> — ${WANG.displayName} · Room “订单中心” · ${time} [Original message](suduo://room/r-1/message/m-2)\n\n`,
    );
    expect(appendDraftText("请处理这段：", "> 原文\n> —— 来源\n\n")).toBe("请处理这段：\n> 原文\n> —— 来源\n\n");
  });

  it("在讨论消息正文选中浮出「引用到会话」，选会话后写入引用块并跳转；跨多条消息显示提示", async () => {
    const currentRoom = room({ id: "r-1", projectId: "rp1", name: "订单中心" });
    const msg1: RoomMessageDto = message({
      id: "m-1",
      roomId: "r-1",
      seq: 1,
      author: WANG,
      body: "导出慢在逐行查询订单明细",
      createdAt: "2026-12-02T10:32:00Z",
    });
    const msg2: RoomMessageDto = message({
      id: "m-2",
      roomId: "r-1",
      seq: 2,
      author: ME,
      body: "好的我改成批量查询",
      createdAt: "2026-12-02T10:35:00Z",
    });

    apiMocks.listRoomMessages.mockResolvedValue({
      items: [msg1, msg2],
      hasMoreBefore: false,
      hasMoreAfter: false,
      lastSeq: 2,
    });
    apiMocks.listMyRoomSessions.mockResolvedValue({
      items: [mySession({ sessionId: "sess-target", title: "性能优化" })],
    });

    const node = await render(
      <RoomBody room={currentRoom} panel={{ thread: null, run: null }} onPanelChange={vi.fn()} />,
    );
    const bodies = [...node.querySelectorAll<HTMLElement>("[data-room-message-body]")];
    expect(bodies).toHaveLength(2);

    const firstTextNode = firstTextIn(bodies[0]!);
    const secondTextNode = firstTextIn(bodies[1]!);

    // 跨两条消息选中：不出按钮，显示「只能在一条消息里选」
    await selectRange(firstTextNode, 0, secondTextNode, 4);
    expect(document.querySelector('[data-testid="selection-toolbar-action"]')).toBeNull();
    expect(document.querySelector('[data-testid="selection-toolbar-notice"]')?.textContent).toBe("只能在一条消息里选");

    // 改为单条消息内选中：浮出「引用到会话」
    await selectRange(firstTextNode, 0, firstTextNode, 6);
    const quoteBtn = document.querySelector<HTMLButtonElement>('[data-testid="selection-toolbar-action"][data-action-id="quote-to-session"]');
    expect(quoteBtn?.textContent).toBe("引用到会话");

    await act(async () => quoteBtn?.click());
    await flush();

    // 弹出选会话对话框，点选会话后写入引用块并跳转
    const dialog = document.querySelector('[data-testid="send-to-session-dialog"]');
    expect(dialog?.getAttribute("data-mode")).toBe("quote");
    const option = document.querySelector<HTMLButtonElement>('[data-testid="send-to-session-option"][data-session-id="sess-target"]');
    await act(async () => option?.click());

    expect(navigateMock).toHaveBeenCalledWith({ to: "/sessions/$sessionId", params: { sessionId: "sess-target" } });
    const draft = takePendingDraft("sess-target");
    expect(draft).toContain("> 导出慢在逐行");
    expect(draft).toContain(`[原消息](suduo://room/r-1/message/m-1)`);
    expect(draft?.endsWith("\n\n")).toBe(true);
  });
});

function firstTextIn(element: HTMLElement): Text {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();
  while (current !== null) {
    if ((current.textContent ?? "").trim() !== "") return current as Text;
    current = walker.nextNode();
  }
  throw new Error("no text node found");
}

async function selectRange(startNode: Node, startOffset: number, endNode: Node, endOffset: number): Promise<void> {
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  const selection = window.getSelection();
  if (selection === null) throw new Error("selection unavailable");
  selection.removeAllRanges();
  selection.addRange(range);
  await act(async () => {
    document.dispatchEvent(new Event("selectionchange"));
  });
}
