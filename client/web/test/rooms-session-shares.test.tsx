// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AgentDto as LocalAgentDto,
  LocalSessionShareDto,
  MyRoomSessionDto,
} from "@suduo/client-contracts";
import type {
  AgentRunDetailDto,
  RoomEventDto,
  SessionShareDto,
} from "@suduo/cloud-contracts";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agent, member, ME, message, room, run, share, signedInSettings, WANG, ZHANG } from "./fixtures/rooms.js";

const apiMocks = vi.hoisted(() => ({
  addAgentKind: vi.fn(),
  closeAgentShare: vi.fn(),
  closeSessionRoomShare: vi.fn(),
  createRequirementsProjectSession: vi.fn(),
  createRequirementsSession: vi.fn(),
  getAgentRun: vi.fn(),
  getSelfAgent: vi.fn(),
  listAgents: vi.fn(),
  listLocalAgents: vi.fn(),
  listMyRoomSessions: vi.fn(),
  listRequirementsMappings: vi.fn(),
  listRoomMembers: vi.fn(),
  listRoomMessages: vi.fn(),
  listRoomSessionShares: vi.fn(),
  listRoomShares: vi.fn(),
  listShareRequests: vi.fn(),
  mentionSessionTarget: vi.fn(),
  openAgentShare: vi.fn(),
  removeAgentKind: vi.fn(),
  requestAgentShare: vi.fn(),
  requirementsSettings: vi.fn(),
  resolveShareRequest: vi.fn(),
  retryAgentRun: vi.fn(),
  sendRoomMessage: vi.fn(),
  shareSessionToRoom: vi.fn(),
  stopAgentRun: vi.fn(),
  testRequirementsSettings: vi.fn(),
  updateSessionRoomShare: vi.fn(),
}));

const reportFailureMock = vi.hoisted(() => vi.fn());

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

vi.mock("../src/feedback/report.js", () => ({
  reportFailure: reportFailureMock,
}));

const { TooltipProvider } = await import("@/components/ui/tooltip");
const { queryKeys } = await import("../src/app/queries.js");
const { applyLocalePreference } = await import("../src/i18n/locale.js");
const { messagesFor } = await import("../src/i18n/messages/index.js");
const { collectMentions, resetDrafts } = await import("../src/features/rooms/drafts.js");
const { roomKeys } = await import("../src/features/rooms/keys.js");
const {
  agentTargetName,
  buildMentionCandidates,
  mentionHighlights,
  messageAuthorName,
  sessionShareDisplayName,
} = await import("../src/features/rooms/model.js");
const { resetPendingMessages } = await import("../src/features/rooms/pending.js");
const { applyRoomEvent } = await import("../src/features/rooms/realtime.js");
const { AgentRunDetail } = await import("../src/features/rooms/components/AgentRunDetail.js");
const { candidateSelectable, MentionPicker } = await import("../src/features/rooms/components/MentionPicker.js");
const { MessageItem } = await import("../src/features/rooms/components/MessageItem.js");
const { RoomComposer } = await import("../src/features/rooms/components/RoomComposer.js");
const { RunCard, RunStatusLine } = await import("../src/features/rooms/components/RunStatusLine.js");
const { ShareAgentPanel } = await import("../src/features/rooms/components/ShareAgentPanel.js");
const { ThreadPanel } = await import("../src/features/rooms/components/ThreadPanel.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const zh = messagesFor("zh-CN");
const en = messagesFor("en");

const claudeWang = agent({
  id: "agent-wang-claude",
  kind: "claude-code",
  owner: WANG,
  deviceName: "MacBook Pro",
  label: "小王's Claude Code · MacBook Pro",
  online: true,
});
const claudeMe = agent({
  id: "agent-me-claude",
  kind: "claude-code",
  owner: ME,
  deviceName: "MacBook Air",
  label: "李娜's Claude Code · MacBook Air",
  online: true,
});
const offlineZhang = agent({
  id: "agent-zhang-codex",
  kind: "codex",
  owner: ZHANG,
  deviceName: "ThinkPad",
  label: "小张's Codex · ThinkPad",
  online: false,
});

function sessionShare(patch: Partial<SessionShareDto> = {}): SessionShareDto {
  return {
    id: "ss-1",
    roomId: "room-1",
    owner: WANG,
    agent: claudeWang,
    name: "导出接口",
    requirement: { id: "req-88", number: 88 },
    listed: true,
    startedAt: "2026-12-01T08:00:00.000Z",
    expiresAt: null,
    closedAt: null,
    closedReason: null,
    ...patch,
  };
}

function localSessionShare(patch: Partial<LocalSessionShareDto> = {}): LocalSessionShareDto {
  return {
    id: "lss-1",
    sessionId: "sess-1",
    roomId: "room-1",
    roomName: "订单中心",
    remoteShareId: "ss-me-1",
    listed: true,
    active: true,
    createdAt: 1_700_000_000_000,
    closedAt: null,
    remote: sessionShare({ id: "ss-me-1", owner: ME, agent: claudeMe, name: "订单排查", requirement: null }),
    ...patch,
  };
}

function myRoomSession(patch: Partial<MyRoomSessionDto> = {}): MyRoomSessionDto {
  return {
    sessionId: "sess-1",
    title: "导出性能排查",
    agentId: "codex",
    state: "idle",
    archived: false,
    lastActivityAt: 1_700_000_000_000,
    requirement: null,
    share: null,
    ...patch,
  };
}

function localAgent(id: string, displayName: string, patch: Partial<LocalAgentDto> = {}): LocalAgentDto {
  return {
    id,
    displayName,
    vendor: "v",
    channel: "codex",
    bundled: false,
    runtimeAvailable: true,
    enabled: true,
    status: "ready",
    reasonCode: null,
    reasonDetail: null,
    version: null,
    minVersion: null,
    verifiedVersions: [],
    versionVerified: null,
    executablePath: null,
    actions: [],
    capabilities: [],
    readOnlyCapable: true,
    homepageUrl: "https://x.test",
    termsUrl: null,
    checkedAt: null,
    ...patch,
  };
}

let client: QueryClient;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function settle(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function render(element: ReactElement): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>{element}</TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
  return container;
}

function enableSessionSharesFeature(enabled = true): void {
  client.setQueryData(queryKeys.settings, signedInSettings);
  apiMocks.requirementsSettings.mockResolvedValue(signedInSettings);
  apiMocks.testRequirementsSettings.mockResolvedValue({
    baseUrl: signedInSettings.baseUrl,
    reachable: true,
    message: "",
    version: "0.18.0",
    features: enabled ? ["session_shares_v1", "agent_kinds_v2"] : ["agent_kinds_v2"],
  });
}

function setInputValue(element: HTMLTextAreaElement | HTMLInputElement, value: string): void {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

const q = (node: ParentNode, id: string) => node.querySelector<HTMLElement>(`[data-testid="${id}"]`);

beforeEach(() => {
  localStorage.clear();
  applyLocalePreference("zh-CN");
  resetDrafts();
  resetPendingMessages();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  apiMocks.listRoomMembers.mockResolvedValue({ items: [member(ME), member(WANG)] });
  apiMocks.listAgents.mockResolvedValue({ items: [claudeWang, claudeMe, offlineZhang] });
  apiMocks.listRoomShares.mockResolvedValue({ items: [share({ agent: claudeWang })] });
  apiMocks.listShareRequests.mockResolvedValue({ items: [] });
  apiMocks.listRoomSessionShares.mockResolvedValue({ items: [sessionShare()] });
  apiMocks.listMyRoomSessions.mockResolvedValue({
    items: [
      myRoomSession({ sessionId: "sess-1", title: "导出性能排查", agentId: "codex" }),
      myRoomSession({
        sessionId: "sess-2",
        title: "需求 #88 排查",
        agentId: "claude-code",
        requirement: { id: "req-88", number: 88, title: "订单导出" },
      }),
      myRoomSession({ sessionId: "sess-arch", title: "旧排查", agentId: "codex", archived: true }),
    ],
  });
  apiMocks.getSelfAgent.mockResolvedValue({
    status: "ready",
    agent: claudeMe,
    agents: [claudeMe],
    message: null,
    activeRun: null,
    queuedRuns: 0,
  });
  apiMocks.listRequirementsMappings.mockResolvedValue({
    items: [{ remoteProjectId: "p1", localProjectId: "l1", rootPath: "/code/p1", localProjectName: "p1", lastValidatedAt: 0 }],
  });
  apiMocks.listLocalAgents.mockResolvedValue({
    defaultAgentId: "codex",
    agents: [
      localAgent("codex", "Codex", { channel: "codex" }),
      localAgent("claude-code", "Claude Code", { channel: "claude" }),
      localAgent("gemini", "Gemini CLI", { status: "not_installed" }),
    ],
  });
  apiMocks.sendRoomMessage.mockImplementation(async (_roomId: string, body: { clientId: string; body: string; mentions?: unknown[] }) =>
    message({ id: "m-sent", seq: 10, clientId: body.clientId, author: ME, body: body.body }),
  );
  enableSessionSharesFeature(true);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  resetDrafts();
  resetPendingMessages();
  applyLocalePreference("system");
  localStorage.clear();
  vi.clearAllMocks();
});

describe("@ 候选构建与 MentionPicker 四组分组", () => {
  it("功能标志开启时分人 / Agent / 会话 / 我的会话四组；可见性、离线、已归档置灰规则正确", async () => {
    const listedOther = sessionShare({ id: "ss-wang", owner: WANG, agent: claudeWang, name: "导出接口", listed: true });
    const unlistedOther = sessionShare({ id: "ss-other-unlisted", owner: ZHANG, agent: offlineZhang, name: "小张私用", listed: false });
    const unlistedMine = sessionShare({ id: "ss-me-unlisted", owner: ME, agent: claudeMe, name: "我的私用会话", listed: false, requirement: null });
    const offlineListed = sessionShare({ id: "ss-off", owner: ZHANG, agent: offlineZhang, name: "离线会话", listed: true, requirement: null });
    const closedShare = sessionShare({ id: "ss-closed", closedAt: "2026-12-01T09:00:00.000Z", name: "已关闭" });

    const alreadyListedSession = myRoomSession({
      sessionId: "sess-listed",
      title: "已列出共享",
      share: localSessionShare({ sessionId: "sess-listed", active: true, listed: true }),
    });
    const unsharedMine = myRoomSession({ sessionId: "sess-unshared", title: "导出性能排查", agentId: "codex" });
    const archivedMine = myRoomSession({ sessionId: "sess-archived", title: "已归档会话", agentId: "claude-code", archived: true });

    const candidates = buildMentionCandidates(
      {
        members: [member(ME), member(WANG)],
        agents: [claudeWang, claudeMe, offlineZhang],
        shares: [share({ agent: claudeWang })],
        requestedAgentIds: new Set(),
        meId: ME.id,
        query: "",
        sessionSharesEnabled: true,
        sessionShares: [listedOther, unlistedOther, unlistedMine, offlineListed, closedShare],
        mySessions: [alreadyListedSession, unsharedMine, archivedMine],
      },
      zh,
    );

    // 「会话」组只列列出的共享（自己一次性 @ 用的不列出共享也不在这里，留在「我的会话」）；已关闭的不出现；离线排在在线后面。
    const sessionCandidates = candidates.filter((item) => item.kind === "session");
    expect(sessionCandidates.map((item) => [item.id, item.availability])).toEqual([
      ["ss-wang", "available"],
      ["ss-off", "offline"],
    ]);
    // 离线的共享会话照样可选（规则同 Agent）。
    const offCandidate = sessionCandidates.find((item) => item.id === "ss-off");
    expect(offCandidate && candidateSelectable(offCandidate)).toBe(true);

    // 「我的会话」排除已开着列出共享的；已归档的不能选且排在后面。
    const mySessionCandidates = candidates.filter((item) => item.kind === "my_session");
    expect(mySessionCandidates.map((item) => [item.id, item.archived])).toEqual([
      ["sess-unshared", false],
      ["sess-archived", true],
    ]);
    expect(mySessionCandidates[0] && candidateSelectable(mySessionCandidates[0])).toBe(true);
    expect(mySessionCandidates[1] && candidateSelectable(mySessionCandidates[1])).toBe(false);

    // 末尾带「＋ 新会话…」。
    expect(candidates.at(-1)).toMatchObject({ kind: "new_session", text: "＋ 新会话…" });

    // MentionPicker 渲染四组且组名与显示文案符合要求。
    const node = await render(
      <MentionPicker
        id="picker-1"
        candidates={candidates}
        activeIndex={candidates.findIndex((item) => item.id === "ss-off")}
        loading={false}
        onPick={vi.fn()}
        onHover={vi.fn()}
      />,
    );
    const groups = [...node.querySelectorAll<HTMLElement>('[data-testid="mention-group"]')];
    expect(groups.map((item) => [item.getAttribute("data-group"), item.getAttribute("aria-label")])).toEqual([
      ["people", "成员"],
      ["agents", "Agent"],
      ["sessions", "会话"],
      ["my_sessions", "我的会话（只有你看得到）"],
    ]);
    const wangOption = node.querySelector<HTMLElement>('[data-kind="session"][data-availability="available"]');
    expect(wangOption?.textContent).toContain("小王的 Claude Code ·「导出接口」");
    expect(wangOption?.textContent).toContain("需求 #88 · 可用");
    const unsharedOption = node.querySelector<HTMLElement>('[data-kind="my_session"][data-availability="available"]');
    expect(unsharedOption?.textContent).toContain("Codex · 导出性能排查");
    expect(unsharedOption?.textContent).toContain("项目 · 未共享");
    const archivedOption = node.querySelector<HTMLElement>('[data-kind="my_session"][data-availability="archived"]');
    expect(archivedOption?.getAttribute("aria-disabled")).toBe("true");
    expect(archivedOption?.textContent).toContain("项目 · 已归档");
    // 选中离线会话时底部显示离线提示。
    expect(node.textContent).toContain("离线时 @ 不会执行");
  });

  it("功能标志关着时不出现 session / my_session / new_session", async () => {
    const candidates = buildMentionCandidates(
      {
        members: [member(WANG)],
        agents: [claudeWang],
        shares: [share({ agent: claudeWang })],
        requestedAgentIds: new Set(),
        meId: ME.id,
        query: "",
        sessionSharesEnabled: false,
        sessionShares: [sessionShare()],
        mySessions: [myRoomSession()],
      },
      zh,
    );
    expect(candidates.some((item) => item.kind === "session" || item.kind === "my_session" || item.kind === "new_session")).toBe(false);

    const node = await render(
      <MentionPicker id="picker-off" candidates={candidates} activeIndex={0} loading={false} onPick={vi.fn()} onHover={vi.fn()} />,
    );
    const groups = [...node.querySelectorAll<HTMLElement>('[data-testid="mention-group"]')].map((item) => item.getAttribute("data-group"));
    expect(groups).toEqual(["people", "agents"]);
  });
});

describe("collectMentions、显示名 helper 与消息高亮", () => {
  it("collectMentions 支持 session 并输出 { kind: 'session', id }", () => {
    const picked = [
      { kind: "session" as const, id: "ss-1", text: "导出接口" },
      { kind: "session" as const, id: "ss-1", text: "导出接口" },
      { kind: "session" as const, id: "ss-2", text: "已被删掉" },
      { kind: "user" as const, id: WANG.id, text: "小王" },
    ];
    expect(collectMentions("@导出接口 请改成游标分页 @小王", picked)).toEqual([
      { kind: "session", id: "ss-1" },
      { kind: "user", id: WANG.id },
    ]);
  });

  it("显示名 helper：带 sessionShare 时显示「<主人>的 <Agent> ·「名字」」（中英文），不带时与现在一致", () => {
    expect(sessionShareDisplayName(claudeWang, "导出接口", zh)).toBe("小王的 Claude Code ·「导出接口」");
    expect(sessionShareDisplayName(claudeWang, "Export API", en)).toBe("小王's Claude Code · “Export API”");

    const sessionRun = run({ agent: claudeWang, sessionShare: { id: "ss-1", name: "导出接口" } });
    expect(agentTargetName(sessionRun, zh)).toBe("小王的 Claude Code ·「导出接口」");
    expect(agentTargetName(sessionRun, en)).toBe("小王's Claude Code · “导出接口”");

    const plainRun = run({ agent: claudeWang, sessionShare: null });
    expect(agentTargetName(plainRun, zh)).toBe("小王 的 Claude Code");
    expect(agentTargetName(plainRun, en)).toBe("小王's Claude Code");

    const reply = message({
      authorKind: "agent",
      author: WANG,
      agent: claudeWang,
      sessionShare: { id: "ss-1", name: "导出接口" },
    });
    expect(messageAuthorName(reply, zh)).toBe("小王的 Claude Code ·「导出接口」");
    expect(messageAuthorName(reply, en)).toBe("小王's Claude Code · “导出接口”");
  });

  it("状态行、卡片、消息（含 @ 会话高亮）、详情与话题面板全部使用共享会话显示名", async () => {
    const sessionRun = run({
      id: "run-ss-1",
      agent: claudeWang,
      sessionShare: { id: "ss-1", name: "导出接口" },
      status: "running",
      progress: "查看了 2 个文件",
    });
    const detail: AgentRunDetailDto = { ...sessionRun, events: [] };
    apiMocks.getAgentRun.mockResolvedValue(detail);

    const rootMsg = message({
      id: "m-root",
      seq: 1,
      author: ME,
      body: "@导出接口 改成游标分页",
      mentions: [{ kind: "session", id: "ss-1", label: "小王's Claude Code · 导出接口" }],
      runs: [sessionRun],
    });
    const replyMsg = message({
      id: "m-reply",
      seq: 2,
      threadRootId: "m-root",
      authorKind: "agent",
      author: WANG,
      agent: claudeWang,
      sessionShare: { id: "ss-1", name: "导出接口" },
      body: "已改为游标分页。",
    });
    apiMocks.listRoomMessages.mockResolvedValue({
      items: [rootMsg, replyMsg],
      hasMoreBefore: false,
      hasMoreAfter: false,
      lastSeq: 2,
    });

    // mentionHighlights 既认共享列表的名字，也认服务端兜底 label。
    expect(mentionHighlights([{ kind: "session", id: "ss-1", label: "小王's Claude Code · 导出接口" }], [], [sessionShare()])).toEqual(
      expect.arrayContaining(["导出接口", "小王's Claude Code · 导出接口"]),
    );

    const node = await render(
      <div>
        <RunStatusLine run={sessionRun} meId={ME.id} onOpen={vi.fn()} />
        <RunCard run={sessionRun} meId={ME.id} onViewDetail={vi.fn()} />
        <MessageItem message={rootMsg} compact={false} meId={ME.id} variant="stream" onOpenThread={vi.fn()} onOpenRun={vi.fn()} />
        <AgentRunDetail runId="run-ss-1" onBack={vi.fn()} />
        <ThreadPanel room={room()} rootId="m-root" runId={null} meId={ME.id} onClose={vi.fn()} onOpenRun={vi.fn()} onCloseRun={vi.fn()} />
      </div>,
    );

    const expected = "小王的 Claude Code ·「导出接口」";
    expect(q(node, "run-status")?.textContent).toContain(expected);
    expect(q(node, "run-card")?.textContent).toContain(expected);
    expect(q(node, "run-detail")?.textContent).toContain(expected);
    const thread = q(node, "thread-panel");
    expect(thread?.textContent).toContain(expected);
    expect(thread?.querySelector('[data-message-id="m-reply"]')?.textContent).toContain(expected);
    const highlighted = [...node.querySelectorAll('[data-mention="true"]')].map((item) => item.textContent);
    expect(highlighted).toContain("@导出接口");
  });
});

describe("RoomComposer：选中 session / my_session / ＋ 新会话…", () => {
  it("选中 session 插入 @名字，发送时带 { kind: 'session', id }", async () => {
    const node = await render(<RoomComposer room={room()} threadRootId={null} placeholder="发消息" />);
    const textarea = q(node, "room-composer-input") as HTMLTextAreaElement;
    await act(async () => {
      setInputValue(textarea, "@");
      textarea.setSelectionRange(1, 1);
      textarea.dispatchEvent(new Event("select", { bubbles: true }));
    });
    await settle(2);
    const sessionOpt = node.querySelector<HTMLElement>('[data-testid="mention-option"][data-kind="session"]');
    expect(sessionOpt).not.toBeNull();
    await act(async () => {
      sessionOpt?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    expect(textarea.value).toBe("@导出接口 ");

    await act(async () => {
      setInputValue(textarea, "@导出接口 帮忙看下");
    });
    await act(async () => {
      q(node, "room-send")?.click();
    });
    await settle(2);
    expect(apiMocks.sendRoomMessage).toHaveBeenCalledWith(
      "room-1",
      expect.objectContaining({
        body: "@导出接口 帮忙看下",
        mentions: [{ kind: "session", id: "ss-1" }],
      }),
    );
  });

  it("选中 my_session 先调 mentionSessionTarget 再插入；失败时用 reportFailure 提示", async () => {
    apiMocks.mentionSessionTarget.mockResolvedValueOnce({
      shareId: "ss-unlisted-9",
      share: sessionShare({ id: "ss-unlisted-9", owner: ME, agent: claudeMe, name: "导出性能排查", listed: false }),
      created: true,
    });

    const node = await render(<RoomComposer room={room()} threadRootId={null} placeholder="发消息" />);
    const textarea = q(node, "room-composer-input") as HTMLTextAreaElement;
    await act(async () => {
      setInputValue(textarea, "@");
      textarea.setSelectionRange(1, 1);
    });
    await settle(2);

    const mySessionOpt = node.querySelector<HTMLElement>('[data-testid="mention-option"][data-kind="my_session"][data-availability="available"]');
    expect(mySessionOpt).not.toBeNull();
    await act(async () => {
      mySessionOpt?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    await settle(3);

    expect(apiMocks.mentionSessionTarget).toHaveBeenCalledWith("room-1", "sess-1");
    expect(textarea.value).toBe("@导出性能排查 ");

    await act(async () => {
      q(node, "room-send")?.click();
    });
    await settle(2);
    expect(apiMocks.sendRoomMessage).toHaveBeenCalledWith(
      "room-1",
      expect.objectContaining({ mentions: [{ kind: "session", id: "ss-unlisted-9" }] }),
    );

    // 失败场景：reportFailure 被调用且不插入。
    apiMocks.mentionSessionTarget.mockRejectedValueOnce(new Error("boom"));
    await act(async () => {
      setInputValue(textarea, "@");
      textarea.setSelectionRange(1, 1);
    });
    await settle(2);
    const retryOpt = node.querySelector<HTMLElement>('[data-testid="mention-option"][data-kind="my_session"][data-availability="available"]');
    await act(async () => {
      retryOpt?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    await settle(3);
    expect(reportFailureMock).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ surface: "action" }));
    expect(textarea.value).toBe("@");
  });

  it("选中「＋ 新会话…」：需求讨论建需求会话、项目讨论建项目会话，再调 mentionSessionTarget 插入", async () => {
    const reqRoom = room({
      id: "room-req-1",
      kind: "requirement",
      name: "REQ-88 讨论",
      requirement: { id: "req-88", number: 88, title: "订单导出" },
    });
    apiMocks.createRequirementsSession.mockResolvedValueOnce({ id: "new-req-sess", title: "新需求会话" });
    apiMocks.mentionSessionTarget.mockResolvedValueOnce({
      shareId: "ss-new-1",
      share: sessionShare({ id: "ss-new-1", owner: ME, agent: claudeMe, name: "新需求会话", listed: false }),
      created: true,
    });

    const node = await render(<RoomComposer room={reqRoom} threadRootId={null} placeholder="发消息" />);
    const textarea = q(node, "room-composer-input") as HTMLTextAreaElement;
    await act(async () => {
      setInputValue(textarea, "@");
      textarea.setSelectionRange(1, 1);
    });
    await settle(2);
    const newOpt = node.querySelector<HTMLElement>('[data-testid="mention-option"][data-kind="new_session"]');
    expect(newOpt).not.toBeNull();
    await act(async () => {
      newOpt?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    await settle(3);

    const dialog = q(document, "new-session-mention-dialog");
    expect(dialog).not.toBeNull();
    // 选 Claude Code 并提交。
    const claudeBtn = dialog?.querySelector<HTMLButtonElement>('[data-testid="new-session-agent-option"][data-agent-id="claude-code"]');
    await act(async () => claudeBtn?.click());
    await act(async () => q(document, "new-session-mention-submit")?.click());
    await settle(3);

    expect(apiMocks.createRequirementsSession).toHaveBeenCalledWith("req-88", { agentId: "claude-code" });
    expect(apiMocks.mentionSessionTarget).toHaveBeenCalledWith("room-req-1", "new-req-sess");
    expect(textarea.value).toBe("@新需求会话 ");

    // 项目讨论里建项目会话。
    await act(async () => root?.unmount());
    container?.remove();
    resetDrafts();
    apiMocks.createRequirementsProjectSession.mockResolvedValueOnce({ id: "new-proj-sess", title: "新项目会话" });
    apiMocks.mentionSessionTarget.mockResolvedValueOnce({
      shareId: "ss-new-2",
      share: sessionShare({ id: "ss-new-2", owner: ME, agent: claudeMe, name: "新项目会话", listed: false }),
      created: true,
    });

    const projNode = await render(<RoomComposer room={room()} threadRootId={null} placeholder="发消息" />);
    const projInput = q(projNode, "room-composer-input") as HTMLTextAreaElement;
    await act(async () => {
      setInputValue(projInput, "@");
      projInput.setSelectionRange(1, 1);
    });
    await settle(2);
    await act(async () => {
      projNode
        .querySelector<HTMLElement>('[data-testid="mention-option"][data-kind="new_session"]')
        ?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    await settle(3);
    await act(async () => q(document, "new-session-mention-submit")?.click());
    await settle(3);

    expect(apiMocks.createRequirementsProjectSession).toHaveBeenCalledWith("p1", { agentId: "codex" });
    expect(apiMocks.mentionSessionTarget).toHaveBeenCalledWith("room-1", "new-proj-sess");
    expect(projInput.value).toBe("@新项目会话 ");
  });
});

describe("共享面板「我的会话」与实时刷新", () => {
  it("功能标志关着时不显示「我的会话」一节", async () => {
    enableSessionSharesFeature(false);
    const node = await render(<ShareAgentPanel room={room()} meId={ME.id} />);
    expect(q(node, "my-sessions-section")).toBeNull();
    expect(apiMocks.listMyRoomSessions).not.toHaveBeenCalled();
  });

  it("开关打开前弹含四条说明的确认框，确认后调 shareSessionToRoom（不传 name）；关闭调 closeSessionRoomShare；改名失焦调 updateSessionRoomShare", async () => {
    const sharedSession = myRoomSession({
      sessionId: "sess-shared",
      title: "原会话标题",
      agentId: "claude-code",
      requirement: { id: "req-88", number: 88, title: "订单导出" },
      share: localSessionShare({
        id: "lss-shared",
        sessionId: "sess-shared",
        active: true,
        listed: true,
        remote: sessionShare({ id: "ss-shared", owner: ME, agent: claudeMe, name: "导出接口", expiresAt: null }),
      }),
    });
    const unsharedSession = myRoomSession({
      sessionId: "sess-open",
      title: "待共享排查",
      agentId: "codex",
      share: null,
    });
    const archivedSession = myRoomSession({
      sessionId: "sess-arch",
      title: "已归档不显示",
      archived: true,
    });
    apiMocks.listMyRoomSessions.mockResolvedValue({ items: [unsharedSession, sharedSession, archivedSession] });
    apiMocks.shareSessionToRoom.mockResolvedValue(localSessionShare({ sessionId: "sess-open" }));
    apiMocks.closeSessionRoomShare.mockResolvedValue(localSessionShare({ id: "lss-shared", active: false }));
    apiMocks.updateSessionRoomShare.mockResolvedValue(localSessionShare({ id: "lss-shared" }));

    const node = await render(<ShareAgentPanel room={room()} meId={ME.id} />);
    const section = q(node, "my-sessions-section");
    expect(section).not.toBeNull();
    const rows = [...(section?.querySelectorAll<HTMLElement>('[data-testid="my-session-row"]') ?? [])];
    // 不列出已归档会话。
    expect(rows.map((item) => item.getAttribute("data-session-id"))).toEqual(["sess-open", "sess-shared"]);
    expect(rows[0]?.textContent).toContain("Codex");
    expect(rows[0]?.textContent).toContain("待共享排查");
    expect(rows[1]?.textContent).toContain("Claude Code");
    expect(rows[1]?.textContent).toContain("REQ-88");

    // 打开未共享会话开关 -> 先弹确认框，尚未调用 shareSessionToRoom。
    const openSwitch = rows[0]?.querySelector<HTMLElement>('[data-testid="my-session-switch"]');
    await act(async () => openSwitch?.click());
    await settle(2);
    expect(apiMocks.shareSessionToRoom).not.toHaveBeenCalled();

    const dialog = q(document, "share-session-confirm-dialog");
    expect(dialog).not.toBeNull();
    const dialogText = dialog?.textContent ?? "";
    expect(dialogText).toContain("讨论里的人能 @ 它做任何事，权限和工具和你自己用时一样");
    expect(dialogText).toContain("它过去的对话可能随回答出现在讨论里");
    expect(dialogText).toContain("回答和执行过程会存到团队服务器");
    expect(dialogText).toContain("用的是你的 Codex 账号和额度");

    // 点取消不调用接口。
    await act(async () => q(document, "share-session-confirm-cancel")?.click());
    await settle(2);
    expect(apiMocks.shareSessionToRoom).not.toHaveBeenCalled();

    // 再点开关并确认 -> 调 shareSessionToRoom，不传 name，带 listed: true 和当前时长。
    await act(async () => openSwitch?.click());
    await settle(2);
    await act(async () => q(document, "share-session-confirm-submit")?.click());
    await settle(3);
    expect(apiMocks.shareSessionToRoom).toHaveBeenCalledWith(
      "sess-open",
      expect.objectContaining({ roomId: "room-1", duration: "until_closed", listed: true }),
    );
    const openBody = apiMocks.shareSessionToRoom.mock.calls[0]?.[1] as Record<string, unknown>;
    expect("name" in openBody).toBe(false);

    // 行内改名并失焦 -> 调 updateSessionRoomShare。
    const nameInput = rows[1]?.querySelector<HTMLInputElement>('[data-testid="my-session-name-input"]');
    expect(nameInput?.value).toBe("导出接口");
    await act(async () => {
      if (nameInput !== null && nameInput !== undefined) {
        nameInput.focus();
        setInputValue(nameInput, "新导出接口");
        nameInput.blur();
      }
    });
    await settle(2);
    expect(apiMocks.updateSessionRoomShare).toHaveBeenCalledWith("lss-shared", { name: "新导出接口" });

    // 切换时长 -> 更新已开启共享的时长。
    const twoHours = [...(q(node, "my-sessions-duration")?.querySelectorAll("button") ?? [])].find(
      (btn) => btn.textContent?.trim() === "2 小时",
    );
    await act(async () => twoHours?.click());
    await settle(2);
    expect(apiMocks.updateSessionRoomShare).toHaveBeenCalledWith("lss-shared", { duration: "two_hours" });

    // 关掉开关 -> 调 closeSessionRoomShare。
    const closeSwitch = rows[1]?.querySelector<HTMLElement>('[data-testid="my-session-switch"]');
    await act(async () => closeSwitch?.click());
    await settle(2);
    expect(apiMocks.closeSessionRoomShare).toHaveBeenCalledWith("lss-shared");
  });

  it("收到 room.session_shares 事件时让该房间的 sessionShares 与 mySessions 查询失效", () => {
    client.setQueryData(roomKeys.sessionShares("room-1"), { items: [] });
    client.setQueryData(roomKeys.mySessions("room-1"), { items: [] });
    const event: RoomEventDto = {
      id: 99,
      type: "room.session_shares",
      projectId: "p1",
      roomId: "room-1",
      sessionShare: sessionShare(),
      occurredAt: "2026-12-01T10:00:00.000Z",
    };
    applyRoomEvent(client, event);
    expect(client.getQueryState(roomKeys.sessionShares("room-1"))?.isInvalidated).toBe(true);
    expect(client.getQueryState(roomKeys.mySessions("room-1"))?.isInvalidated).toBe(true);
  });

  it("英文界面：@ 面板四组与共享面板「My sessions」确认框无中文残留", async () => {
    applyLocalePreference("en");
    const sam = { id: "u-sam", displayName: "Sam" };
    const samClaude = agent({ id: "agent-sam-claude", kind: "claude-code", owner: sam, deviceName: "Mac", label: "Sam's Claude Code · Mac" });
    const enShare = sessionShare({ id: "ss-en", owner: sam, agent: samClaude, name: "Export API", requirement: { id: "req-88", number: 88 } });
    const enSession = myRoomSession({ sessionId: "sess-en", title: "Export perf", agentId: "codex" });
    apiMocks.listMyRoomSessions.mockResolvedValue({ items: [enSession] });

    const candidates = buildMentionCandidates(
      {
        members: [member(sam)],
        agents: [samClaude],
        shares: [share({ agent: samClaude })],
        requestedAgentIds: new Set(),
        meId: ME.id,
        query: "",
        sessionSharesEnabled: true,
        sessionShares: [enShare],
        mySessions: [enSession],
      },
      en,
    );
    const pickerNode = await render(
      <MentionPicker id="picker-en" candidates={candidates} activeIndex={0} loading={false} onPick={vi.fn()} onHover={vi.fn()} />,
    );
    expect(pickerNode.textContent).toContain("My sessions (only visible to you)");
    expect(pickerNode.textContent).toContain("Sam's Claude Code · “Export API”");
    expect(pickerNode.textContent).toContain("+ New session…");
    expect(pickerNode.textContent).not.toMatch(/[\u4e00-\u9fff]/);

    await act(async () => root?.unmount());
    container?.remove();
    const panelNode = await render(<ShareAgentPanel room={room({ name: "Orders" })} meId={ME.id} />);
    const section = q(panelNode, "my-sessions-section");
    expect(section?.querySelector("h3")?.textContent).toBe("My sessions");
    await act(async () => section?.querySelector<HTMLElement>('[data-testid="my-session-switch"]')?.click());
    await settle(2);
    const dialog = q(document, "share-session-confirm-dialog");
    expect(dialog?.textContent).toContain("Once shared:");
    expect(dialog?.textContent).toContain("It uses your Codex account and usage quota");
    expect(dialog?.textContent).not.toMatch(/[\u4e00-\u9fff]/);
  });
});
