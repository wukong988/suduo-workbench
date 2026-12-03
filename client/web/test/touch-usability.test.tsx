// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import path from "node:path";
import type * as DndCore from "@dnd-kit/core";
import type {
  DelegationDto,
  RequirementListItemDto,
  SessionDto,
  SessionListItemDto,
  SessionMembersDto,
} from "@suduo/client-contracts";
import type * as ProjectMemberQueries from "../src/features/project-members/queries.js";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { message, room, signedInSettings } from "./fixtures/rooms.js";

const useSensorCalls = vi.hoisted(() => [] as Array<{ sensor: unknown; options: unknown }>);

vi.mock("@dnd-kit/core", async (importOriginal) => {
  const actual = await importOriginal<typeof DndCore>();
  return {
    ...actual,
    useSensor: ((sensor: unknown, options?: unknown) => {
      useSensorCalls.push({ sensor, options });
      return actual.useSensor(sensor as never, options as never);
    }) as typeof actual.useSensor,
  };
});

const apiMocks = vi.hoisted(() => ({
  sendMessage: vi.fn(),
  uploadAttachment: vi.fn(),
  fileIndex: vi.fn(),
  sendRoomMessage: vi.fn(),
  listRoomMembers: vi.fn(),
  listRoomShares: vi.fn(),
  listShareRequests: vi.fn(),
  listAgents: vi.fn(),
  listRoomSessionShares: vi.fn(),
  listMyRoomSessions: vi.fn(),
  listRequirements: vi.fn(),
  getRequirement: vi.fn(),
  getRequirementByNumber: vi.fn(),
  listRequirementAttachments: vi.fn(),
  listRequirementComments: vi.fn(),
  listRequirementActivity: vi.fn(),
  listRequirementsSessions: vi.fn(),
  listArtifactVersions: vi.fn(),
  listRequirementsMappings: vi.fn(),
  getProjectKnowledge: vi.fn(),
  markRequirementRead: vi.fn(),
  listUsers: vi.fn(),
  listRequirementRooms: vi.fn(),
  sessionMembers: vi.fn(),
  listAllSessions: vi.fn(),
  listSessionPins: vi.fn(),
  listSessionListOrder: vi.fn(),
  listSessionMarks: vi.fn(),
  listLocalAgents: vi.fn(),
  listLocalAgentsDetected: vi.fn(),
  getSession: vi.fn(),
  getSessionContext: vi.fn(),
  externalBoard: vi.fn(),
  getSettings: vi.fn(),
  listProjects: vi.fn(),
}));

const navigateMock = vi.hoisted(() => vi.fn());

vi.mock("../src/api/client.js", () => ({
  api: apiMocks,
  getInflightCount: () => 0,
  subscribeInflight: () => () => undefined,
  ApiClientError: class ApiClientError extends Error {},
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children?: ReactNode;
  } & Record<string, unknown>) => {
    const href = Object.entries(params ?? {}).reduce((path, [key, value]) => path.replace(`$${key}`, value), to);
    return (
      <a href={href} {...(rest as object)}>
        {children}
      </a>
    );
  },
  useNavigate: () => navigateMock,
  useSearch: () => ({}),
  useRouterState: ({ select }: { select: (s: { location: { state: Record<string, unknown> } }) => unknown }) =>
    select({ location: { state: {} } }),
}));

vi.mock("../src/app/project-context.js", () => ({
  rememberProjectId: vi.fn(),
  useCurrentProject: () => ({
    project: { id: "rp-1", name: "SuDuo", isArchived: false },
    projects: [{ id: "rp-1", name: "SuDuo", isArchived: false }],
    isLoading: false,
  }),
  useRemoteProjectName: () => (_id: string | null | undefined, fallback?: string) => fallback ?? "SuDuo",
}));

vi.mock("../src/features/project-members/queries.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ProjectMemberQueries>();
  return {
    ...actual,
    useLeftProjectCheck: () => () => false,
    useLeftMember: () => false,
    useProjectPeople: () => ({ items: [], isPending: false, isError: false }),
  };
});

vi.mock("../src/app/shell/SessionLauncher.js", () => ({
  useSessionLauncher: () => ({ launch: vi.fn(), launching: false }),
}));

vi.mock("../src/features/lark/board/queries.js", () => ({
  useBoardSource: () => ({ available: false }),
}));

const { TouchSensor } = await import("@dnd-kit/core");
const { isTouchDevice, shouldSubmitOnEnter, TOUCH_MEDIA_QUERY, useTouchDevice } = await import("../src/app/touch.js");
const { NonTouchPointerSensor, TOUCH_SENSOR_OPTIONS } = await import("../src/lib/dnd-sensors.js");
const { queryKeys } = await import("../src/app/queries.js");
const { CommandPalette } = await import("../src/app/shell/CommandPalette.js");
const { setCommandPaletteOpen } = await import("../src/app/shell/shell-actions.js");
const { Button } = await import("@/components/ui/button");
const { Command, CommandInput } = await import("@/components/ui/command");
const { Input } = await import("@/components/ui/input");
const { Select, SelectTrigger, SelectValue } = await import("@/components/ui/select");
const { Textarea } = await import("@/components/ui/textarea");
const { TooltipProvider } = await import("@/components/ui/tooltip");
const { Composer } = await import("../src/components/Composer.js");
const { RoomComposer } = await import("../src/features/rooms/components/RoomComposer.js");
const { MessageItem } = await import("../src/features/rooms/components/MessageItem.js");
const { resetDrafts } = await import("../src/features/rooms/drafts.js");
const { resetPendingMessages } = await import("../src/features/rooms/pending.js");
const { SessionList } = await import("../src/features/sessions/SessionList.js");
const { SessionHeader } = await import("../src/features/sessions/SessionHeader.js");
const { SessionsPage } = await import("../src/features/sessions/SessionsPage.js");
const { RequirementDetailPage } = await import("../src/features/requirements/RequirementDetailPage.js");
const { ListView } = await import("../src/features/requirements/components/ListView.js");
const { BoardView } = await import("../src/features/requirements/components/BoardView.js");
const { MembersPanel, resetMembersPanelViewState } = await import("../src/features/collab/MembersPanel.js");
const { applyLocalePreference } = await import("../src/i18n/locale.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let queryClient: QueryClient;

/** 模拟 window.matchMedia，支持在触屏 / 非触屏间动态切换并广播 change 事件。 */
function installMatchMedia(initialTouch: boolean) {
  let touch = initialTouch;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const mock = vi.fn((query: string): MediaQueryList => {
    const isTouchQuery = query === TOUCH_MEDIA_QUERY;
    return {
      get matches() {
        return isTouchQuery ? touch : false;
      },
      media: query,
      onchange: null,
      addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        if (isTouchQuery && typeof listener === "function") listeners.add(listener as (e: MediaQueryListEvent) => void);
      },
      removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        if (isTouchQuery && typeof listener === "function") listeners.delete(listener as (e: MediaQueryListEvent) => void);
      },
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => true,
    } as MediaQueryList;
  });
  Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: mock });
  return {
    setTouch(next: boolean) {
      touch = next;
      const event = { matches: next, media: TOUCH_MEDIA_QUERY } as MediaQueryListEvent;
      for (const listener of listeners) listener(event);
    },
  };
}

async function render(element: ReactElement): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root?.render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>{element}</TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  return container;
}

async function settle(rounds = 4): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

function makeSessionItem(id: string, patch: Partial<SessionListItemDto> = {}): SessionListItemDto {
  const now = Date.now();
  return {
    id,
    projectId: "local-1",
    title: `会话 ${id}`,
    state: "active",
    purpose: "general",
    approvalMode: "ask",
    model: null,
    reasoningEffort: null,
    createdAt: now - 10_000,
    updatedAt: now - 5_000,
    lastActivityAt: now,
    version: 1,
    threads: [],
    project: { id: "local-1", name: "SuDuo", rootPath: "/repo", state: "active", remoteProjectId: "rp-1" },
    requirement: null,
    preview: null,
    runStatus: { running: false, pendingApprovals: 0, lastTurnOutcome: null },
    ...patch,
  } as SessionListItemDto;
}

function makeSessionDto(id = "s-1"): SessionDto {
  return {
    id,
    projectId: "local-1",
    title: "测试会话",
    state: "active",
    kind: "normal",
    purpose: "general",
    approvalMode: "auto",
    agentId: "codex",
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: null,
    version: 1,
    threads: [],
  };
}

const proto = Element.prototype as { scrollIntoView?: () => void };

beforeEach(() => {
  applyLocalePreference("zh-CN");
  installMatchMedia(false);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(queryKeys.settings, signedInSettings);
  useSensorCalls.length = 0;
  proto.scrollIntoView = () => undefined;
  resetDrafts();
  resetPendingMessages();
  resetMembersPanelViewState();
  apiMocks.sendMessage.mockResolvedValue({ turnId: "t-1" });
  apiMocks.sendRoomMessage.mockResolvedValue({ message: message({ id: "m-sent", seq: 9 }) });
  apiMocks.listRoomMembers.mockResolvedValue({ items: [] });
  apiMocks.listRoomShares.mockResolvedValue({ items: [] });
  apiMocks.listShareRequests.mockResolvedValue({ items: [] });
  apiMocks.listAgents.mockResolvedValue({ items: [] });
  apiMocks.listRoomSessionShares.mockResolvedValue({ items: [] });
  apiMocks.listMyRoomSessions.mockResolvedValue({ items: [] });
  apiMocks.listRequirements.mockResolvedValue({ items: [], nextCursor: null });
  apiMocks.listAllSessions.mockResolvedValue({ items: [makeSessionItem("s-1")], nextCursor: null });
  apiMocks.listSessionPins.mockResolvedValue({ items: [] });
  apiMocks.listSessionListOrder.mockResolvedValue({ items: [] });
  apiMocks.listSessionMarks.mockResolvedValue({ items: [] });
  apiMocks.listLocalAgents.mockResolvedValue({ agents: [] });
  apiMocks.listLocalAgentsDetected.mockResolvedValue({ agents: [] });
  apiMocks.listRequirementAttachments.mockResolvedValue({ items: [] });
  apiMocks.listRequirementComments.mockResolvedValue({ items: [], nextCursor: null });
  apiMocks.listRequirementActivity.mockResolvedValue({ items: [], nextCursor: null });
  apiMocks.listRequirementsSessions.mockResolvedValue({ items: [] });
  apiMocks.listArtifactVersions.mockResolvedValue({ items: [] });
  apiMocks.listRequirementsMappings.mockResolvedValue({ items: [] });
  apiMocks.getProjectKnowledge.mockResolvedValue({ configured: false });
  apiMocks.markRequirementRead.mockResolvedValue({ ok: true });
  apiMocks.listUsers.mockResolvedValue({ items: [] });
  apiMocks.listRequirementRooms.mockResolvedValue({ items: [] });
  localStorage.clear();
});

afterEach(async () => {
  setCommandPaletteOpen(false);
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  document.body.innerHTML = "";
  delete proto.scrollIntoView;
  vi.clearAllMocks();
  applyLocalePreference("zh-CN");
  localStorage.clear();
});

describe("触屏判断与样式变体", () => {
  it("isTouchDevice / useTouchDevice 按 (hover: none) and (pointer: coarse) 判断并响应变化", async () => {
    const mm = installMatchMedia(false);
    expect(isTouchDevice()).toBe(false);

    function Probe() {
      const touch = useTouchDevice();
      return <span data-testid="probe">{touch ? "touch" : "desktop"}</span>;
    }

    const node = await render(<Probe />);
    expect(node.querySelector('[data-testid="probe"]')?.textContent).toBe("desktop");

    await act(async () => mm.setTouch(true));
    expect(isTouchDevice()).toBe(true);
    expect(node.querySelector('[data-testid="probe"]')?.textContent).toBe("touch");

    await act(async () => mm.setTouch(false));
    expect(isTouchDevice()).toBe(false);
    expect(node.querySelector('[data-testid="probe"]')?.textContent).toBe("desktop");
  });

  it("tokens.css 定义了 touch 自定义变体与触屏输入框 16px 兜底规则", () => {
    const css = readFileSync(path.resolve(process.cwd(), "src/design/tokens.css"), "utf8");
    expect(css).toContain("@custom-variant touch (@media (hover: none) and (pointer: coarse));");
    expect(css).toContain("@media (hover: none) and (pointer: coarse)");
    expect(css).toContain("font-size: 16px;");
  });

  it("shouldSubmitOnEnter 在触屏上 Enter 换行、⌘/Ctrl+Enter 发送，非触屏 Enter 发送", () => {
    expect(shouldSubmitOnEnter({ key: "Enter", shiftKey: false, metaKey: false, ctrlKey: false }, false)).toBe(true);
    expect(shouldSubmitOnEnter({ key: "Enter", shiftKey: true, metaKey: false, ctrlKey: false }, false)).toBe(false);
    expect(shouldSubmitOnEnter({ key: "Enter", shiftKey: false, metaKey: true, ctrlKey: false }, false)).toBe(true);

    expect(shouldSubmitOnEnter({ key: "Enter", shiftKey: false, metaKey: false, ctrlKey: false }, true)).toBe(false);
    expect(shouldSubmitOnEnter({ key: "Enter", shiftKey: true, metaKey: false, ctrlKey: false }, true)).toBe(false);
    expect(shouldSubmitOnEnter({ key: "Enter", shiftKey: false, metaKey: true, ctrlKey: false }, true)).toBe(true);
    expect(shouldSubmitOnEnter({ key: "Enter", shiftKey: false, metaKey: false, ctrlKey: true }, true)).toBe(true);
  });
});

describe("悬停操作在触屏上常显（桌面保持不变）", () => {
  it("SessionList 会话行「…」与需求组头操作均带 touch:opacity-100 且保留桌面 hover 类", async () => {
    const reqSession = makeSessionItem("s-req", {
      requirement: { remoteRequirementId: "r-1", number: 12, title: "订单导出" },
    });
    const node = await render(
      <SessionList
        items={[reqSession]}
        loading={false}
        error={null}
        hasMore={false}
        loadingMore={false}
        activeSessionId={null}
        live={null}
        filter="all"
        keyword=""
        canCreate
        createDisabledReason=""
        onFilterChange={vi.fn()}
        onKeywordChange={vi.fn()}
        onLoadMore={vi.fn()}
        onOpen={vi.fn()}
        onCreate={vi.fn()}
        onRename={vi.fn()}
        onArchive={vi.fn()}
        onDelete={vi.fn()}
        onNewSessionInGroup={vi.fn()}
        onOpenGroup={vi.fn()}
      />,
    );

    const groupToggle = node.querySelector('[data-testid="session-group-toggle"]');
    expect(groupToggle?.className).toContain("group-hover/header:pr-14");
    expect(groupToggle?.className).toContain("touch:pr-14");

    const groupNew = node.querySelector('[data-testid="session-group-new"]');
    const groupActions = groupNew?.parentElement;
    expect(groupActions?.className).toContain("opacity-0");
    expect(groupActions?.className).toContain("group-hover/header:opacity-100");
    expect(groupActions?.className).toContain("touch:opacity-100");

    const rowMenu = node.querySelector('button[aria-label="会话「会话 s-req」的更多操作"]');
    expect(rowMenu?.className).toContain("opacity-0");
    expect(rowMenu?.className).toContain("group-hover/row:opacity-100");
    expect(rowMenu?.className).toContain("touch:opacity-100");

    const rowTime = node.querySelector('[data-testid="session-row"] time');
    expect(rowTime?.className).toContain("group-hover/row:invisible");
    expect(rowTime?.className).toContain("touch:invisible");
  });

  it("SessionHeader 改名按钮带 touch:opacity-100 且保留桌面 hover 类", async () => {
    const node = await render(
      <SessionHeader
        session={makeSessionDto()}
        status="idle"
        requirement={null}
        projectRoot="/repo"
        notices={[]}
        inspectorOpen={false}
        onRename={vi.fn()}
        onOpenRequirement={vi.fn()}
        onToggleInspector={vi.fn()}
      />,
    );
    const renameBtn = node.querySelector('[data-testid="rename-session"]');
    expect(renameBtn?.className).toContain("opacity-0");
    expect(renameBtn?.className).toContain("group-hover/title:opacity-100");
    expect(renameBtn?.className).toContain("touch:opacity-100");
  });

  it("RequirementDetailPage 标题与描述编辑按钮均带 touch:opacity-100", async () => {
    const req: RequirementListItemDto = {
      id: "r-1",
      projectId: "rp-1",
      number: 12,
      title: "支持触屏操作",
      summary: "详细描述内容",
      status: "in_development",
      priority: "high",
      assignee: null,
      createdBy: { id: "u1", displayName: "Sue" },
      updatedBy: { id: "u1", displayName: "Sue" },
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
      version: 1,
      attachmentCount: 0,
      commentCount: 0,
      localSessionCount: 0,
    } as unknown as RequirementListItemDto;
    apiMocks.getRequirement.mockResolvedValue(req);
    apiMocks.getRequirementByNumber.mockResolvedValue(req);
    apiMocks.listRequirements.mockResolvedValue({ items: [req], nextCursor: null });

    const node = await render(<RequirementDetailPage projectId="rp-1" numberRef="12" />);
    await settle();

    const titleEdit = node.querySelector('h1 button[aria-label="修改标题"]');
    expect(titleEdit?.className).toContain("opacity-0");
    expect(titleEdit?.className).toContain("group-hover/title:opacity-100");
    expect(titleEdit?.className).toContain("touch:opacity-100");

    const descEdit = [...node.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "编辑" && btn.className.includes("group-hover/desc:opacity-100"),
    );
    expect(descEdit?.className).toContain("opacity-0");
    expect(descEdit?.className).toContain("touch:opacity-100");
  });

  it("ListView 状态组头新建按钮带 touch:opacity-100", async () => {
    const node = await render(
      <ListView
        projectId="rp-1"
        filters={{}}
        statuses={["draft"]}
        selectedId={null}
        onSelect={vi.fn()}
        onOpen={vi.fn()}
        onCreateIn={vi.fn()}
      />,
    );
    await settle();

    const createBtn = node.querySelector('section[data-status-column="draft"] button[aria-label*="新建"]');
    expect(createBtn?.className).toContain("opacity-0");
    expect(createBtn?.className).toContain("group-hover/header:opacity-100");
    expect(createBtn?.className).toContain("touch:opacity-100");
  });

  it("MessageItem 回复与消息菜单容器带 touch:opacity-100", async () => {
    const node = await render(
      <MessageItem
        message={message({ id: "m-1", seq: 1, body: "hello" })}
        meId="u-me"
        compact={false}
        variant="stream"
        onOpenThread={vi.fn()}
        onOpenRun={vi.fn()}
        onSendToSession={vi.fn()}
      />,
    );
    const replyBtn = node.querySelector('button[aria-label*="回复"]');
    const actionsBar = replyBtn?.parentElement;
    expect(actionsBar?.className).toContain("opacity-0");
    expect(actionsBar?.className).toContain("group-hover/msg:opacity-100");
    expect(actionsBar?.className).toContain("touch:opacity-100");
  });

  it("MembersPanel 历史委派操作栏带 touch:opacity-100 与 touch:pointer-events-auto", async () => {
    const runningDelegation = {
      id: "d-now",
      parentSessionId: "lead-1",
      childSessionId: "child-now",
      childTitle: "当前任务",
      agentId: "codex",
      task: "正在执行",
      status: "running",
      delivered: false,
      autoHandback: true,
      brief: { taskType: "ui", scope: [], notDo: [], acceptance: [], verify: [], references: [] },
      createdAt: 10,
      updatedAt: 20,
      finishedAt: null,
      workspace: { mode: "shared", branch: null, present: true, note: null },
    } as unknown as DelegationDto;
    const historyDelegation = {
      id: "d-hist",
      parentSessionId: "lead-1",
      childSessionId: "child-hist",
      childTitle: "已完成的历史任务",
      agentId: "codex",
      task: "修触屏",
      status: "completed",
      delivered: true,
      verdict: "adopt",
      verdictBy: "agent",
      autoHandback: true,
      brief: { taskType: "ui", scope: [], notDo: [], acceptance: [], verify: [], references: [] },
      createdAt: 1,
      updatedAt: 2,
      finishedAt: 2,
      workspace: { mode: "shared", branch: null, present: true, note: null },
    } as unknown as DelegationDto;
    const data: SessionMembersDto = {
      lead: {
        sessionId: "lead-1",
        title: "主理任务",
        agentId: "claude-code",
        agentName: "Claude Code",
        model: null,
        workMode: "lead",
        running: false,
        pendingApprovals: 0,
        activity: null,
        contextUsage: null,
      },
      workers: [
        {
          agentId: "codex",
          agentName: "Codex",
          modelKey: null,
          tasks: [
            { delegation: runningDelegation, running: true, contextUsage: null },
            { delegation: historyDelegation, running: false, contextUsage: null },
          ],
        },
      ],
      delegationCount: 2,
    } as unknown as SessionMembersDto;
    apiMocks.sessionMembers.mockResolvedValue(data);

    const node = await render(<MembersPanel sessionId="lead-1" activeSessionId="lead-1" />);
    await settle();
    // 展开成员的历史任务区。
    const historyToggle = node.querySelector<HTMLButtonElement>('[data-testid="members-history-toggle"]');
    expect(historyToggle).not.toBeNull();
    await act(async () => historyToggle?.click());

    const openLink = node.querySelector('[data-testid="members-history-open"]');
    const actionsBar = openLink?.parentElement;
    expect(actionsBar?.className).toContain("pointer-events-none");
    expect(actionsBar?.className).toContain("opacity-0");
    expect(actionsBar?.className).toContain("touch:pointer-events-auto");
    expect(actionsBar?.className).toContain("touch:opacity-100");
  });
});

describe("禁用按钮在触屏上点一下显示原因，点别处关闭", () => {
  it("触屏点按禁用按钮打开禁用原因，点别处关闭；非触屏不走点击弹层", async () => {
    const mm = installMatchMedia(true);
    const node = await render(
      <div>
        <Button disabled disabledReason="项目已归档，不能新建">
          新建
        </Button>
        <button type="button" data-testid="outside">
          别处
        </button>
      </div>,
    );

    const wrapper = node.querySelector("span");
    const button = wrapper?.querySelector("button");
    expect(button?.disabled).toBe(true);
    expect(button?.className).toContain("touch:disabled:pointer-events-none");
    expect(document.body.textContent).not.toContain("项目已归档，不能新建");

    // 触屏点按打开原因提示。
    await act(async () => wrapper?.click());
    expect(document.body.textContent).toContain("项目已归档，不能新建");

    // 点别处关闭。
    await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="outside"]')?.click());
    expect(document.body.textContent).not.toContain("项目已归档，不能新建");

    // 再次点按打开，再点自身收起。
    await act(async () => wrapper?.click());
    expect(document.body.textContent).toContain("项目已归档，不能新建");
    await act(async () => wrapper?.click());
    expect(document.body.textContent).not.toContain("项目已归档，不能新建");

    // 切回非触屏（桌面）：点按包装元素不打开 Popover 提示。
    await act(async () => mm.setTouch(false));
    await act(async () => wrapper?.click());
    expect(document.body.textContent).not.toContain("项目已归档，不能新建");
  });
});

describe("输入控件在触屏上字号不小于 16px", () => {
  it("Input / Textarea / SelectTrigger / CommandInput / Composer / RoomComposer 都带 touch:text-[16px]", async () => {
    const node = await render(
      <div>
        <Input data-testid="t-input" />
        <Textarea data-testid="t-textarea" />
        <Select>
          <SelectTrigger data-testid="t-select">
            <SelectValue placeholder="选一个" />
          </SelectTrigger>
        </Select>
        <Command>
          <CommandInput data-testid="t-cmd" placeholder="搜命令" />
        </Command>
        <Composer
          disabled={false}
          projectId="p1"
          projectRoot="/repo"
          sessionId="s-font"
          skills={[]}
          skillPath=""
          onSkillPath={vi.fn()}
          onError={vi.fn()}
        />
        <RoomComposer room={room()} threadRootId={null} placeholder="发消息" />
      </div>,
    );

    expect(node.querySelector('[data-testid="t-input"]')?.className).toContain("text-small");
    expect(node.querySelector('[data-testid="t-input"]')?.className).toContain("touch:text-[16px]");
    expect(node.querySelector('[data-testid="t-textarea"]')?.className).toContain("text-body");
    expect(node.querySelector('[data-testid="t-textarea"]')?.className).toContain("touch:text-[16px]");
    expect(node.querySelector('[data-testid="t-select"]')?.className).toContain("text-small");
    expect(node.querySelector('[data-testid="t-select"]')?.className).toContain("touch:text-[16px]");
    expect(node.querySelector('[data-testid="t-cmd"]')?.className).toContain("text-body");
    expect(node.querySelector('[data-testid="t-cmd"]')?.className).toContain("touch:text-[16px]");
    expect(node.querySelector('[data-testid="message-input"]')?.className).toContain("text-body");
    expect(node.querySelector('[data-testid="message-input"]')?.className).toContain("touch:text-[16px]");
    expect(node.querySelector('[data-testid="room-composer-input"]')?.className).toContain("text-body");
    expect(node.querySelector('[data-testid="room-composer-input"]')?.className).toContain("touch:text-[16px]");
  });
});

describe("会话列表收起 / 展开按钮、命令面板命令与空状态文案", () => {
  it("按钮能收起并展开列表，空状态文案在触屏不提 ⌘B，命令面板有收起 / 展开命令", async () => {
    const mm = installMatchMedia(false);
    const node = await render(
      <>
        <SessionsPage session={null} />
        <CommandPalette onToggleSidebar={vi.fn()} />
      </>,
    );
    await settle();

    // 桌面空状态同时提到按钮与 ⌘B。
    expect(node.textContent).toContain("点列表右上角按钮或按 ⌘B 收起或展开列表");

    // 列表头部有收起按钮，收起后主区左上角出现展开按钮，点展开后再收起展开按钮。
    const collapseBtn = node.querySelector<HTMLButtonElement>('[data-testid="session-list-collapse"]');
    expect(collapseBtn).not.toBeNull();
    expect(node.querySelector('[data-testid="session-list-expand"]')).toBeNull();

    await act(async () => collapseBtn?.click());
    const expandBtn = node.querySelector<HTMLButtonElement>('[data-testid="session-list-expand"]');
    expect(expandBtn).not.toBeNull();

    await act(async () => expandBtn?.click());
    expect(node.querySelector('[data-testid="session-list-expand"]')).toBeNull();

    // 命令面板里有「收起 / 展开会话列表」且执行后会切换。
    await act(async () => setCommandPaletteOpen(true));
    await settle(2);
    const toggleCmd = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((item) =>
      item.textContent?.includes("收起 / 展开会话列表"),
    );
    expect(toggleCmd).not.toBeUndefined();
    await act(async () => toggleCmd?.click());
    expect(node.querySelector('[data-testid="session-list-expand"]')).not.toBeNull();

    // 触屏空状态不提 ⌘B。
    await act(async () => mm.setTouch(true));
    expect(node.textContent).toContain("点列表右上角按钮收起或展开列表");
    expect(node.textContent).not.toContain("⌘B");
  });
});

describe("触屏 Enter 换行不发送、⌘/Ctrl+Enter 发送；非触屏 Enter 发送不变", () => {
  it("Composer 触屏 Enter 不发送、⌘/Ctrl+Enter 发送、占位与按钮提示不含 Enter；非触屏 Enter 发送", async () => {
    const mm = installMatchMedia(true);
    const node = await render(
      <Composer
        disabled={false}
        projectId="p1"
        projectRoot="/repo"
        sessionId="s-enter"
        skills={[]}
        skillPath=""
        onSkillPath={vi.fn()}
        onError={vi.fn()}
        runState={{
          status: "running",
          stepText: "工作中",
          elapsedMs: 1000,
          pendingApprovals: 0,
          stopping: false,
          onStop: vi.fn(),
          onJumpToApproval: vi.fn(),
        }}
        queue={{
          items: [],
          pausedReason: null,
          onEnqueue: vi.fn(),
          onUpdate: vi.fn(),
          onRemove: vi.fn(),
          onResume: vi.fn(),
        }}
      />,
    );

    const textarea = node.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]')!;
    const sendBtn = node.querySelector<HTMLButtonElement>('[data-testid="send-message"]')!;
    expect(textarea.placeholder).not.toContain("Enter");
    expect(sendBtn.title).not.toContain("Enter");

    // 触屏单独 Enter：不拦截、不发送（用于换行）。
    await act(async () => setTextareaValue(textarea, "第一行"));
    let plainEnter!: KeyboardEvent;
    await act(async () => {
      plainEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      textarea.dispatchEvent(plainEnter);
    });
    expect(plainEnter.defaultPrevented).toBe(false);
    expect(apiMocks.sendMessage).not.toHaveBeenCalled();

    // 触屏 ⌘+Enter：发送。
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true }));
    });
    expect(apiMocks.sendMessage).toHaveBeenCalledTimes(1);

    // 触屏 Ctrl+Enter：发送。
    await act(async () => setTextareaValue(textarea, "第二条"));
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(apiMocks.sendMessage).toHaveBeenCalledTimes(2);

    // 切回非触屏：占位恢复，单独 Enter 照常发送。
    await act(async () => mm.setTouch(false));
    expect(textarea.placeholder).toContain("Enter");
    await act(async () => setTextareaValue(textarea, "桌面消息"));
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(apiMocks.sendMessage).toHaveBeenCalledTimes(3);
  });

  it("RoomComposer 触屏 Enter 不发送、⌘+Enter 发送且提示不含「Enter 发送」；非触屏 Enter 发送", async () => {
    const mm = installMatchMedia(true);
    const node = await render(<RoomComposer room={room()} threadRootId={null} placeholder="说点什么" />);
    const textarea = node.querySelector<HTMLTextAreaElement>('[data-testid="room-composer-input"]')!;
    const sendBtn = node.querySelector<HTMLButtonElement>('[data-testid="room-send"]')!;

    expect(node.textContent).not.toContain("Enter 发送");
    expect(sendBtn.title).not.toContain("Enter");

    await act(async () => setTextareaValue(textarea, "讨论第一行"));
    let plainEnter!: KeyboardEvent;
    await act(async () => {
      plainEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      textarea.dispatchEvent(plainEnter);
    });
    expect(plainEnter.defaultPrevented).toBe(false);
    expect(apiMocks.sendRoomMessage).not.toHaveBeenCalled();

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true }));
    });
    expect(apiMocks.sendRoomMessage).toHaveBeenCalledTimes(1);

    // 切回非触屏：提示显示「Enter 发送」，单独 Enter 发送。
    await act(async () => mm.setTouch(false));
    expect(node.textContent).toContain("Enter 发送");
    await act(async () => setTextareaValue(textarea, "讨论第二条"));
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(apiMocks.sendRoomMessage).toHaveBeenCalledTimes(2);
  });
});

describe("看板与会话列表注册 TouchSensor（按住 250ms 再拖）", () => {
  it("BoardView 注册了 TouchSensor（delay 250, tolerance 5）", async () => {
    useSensorCalls.length = 0;
    await render(
      <BoardView
        projectId="rp-1"
        filters={{}}
        statuses={["draft"]}
        selectedId={null}
        onSelect={vi.fn()}
        onOpen={vi.fn()}
        onCreateIn={vi.fn()}
        onMove={vi.fn()}
      />,
    );
    expect(useSensorCalls).toContainEqual({ sensor: TouchSensor, options: TOUCH_SENSOR_OPTIONS });
    expect(TOUCH_SENSOR_OPTIONS).toEqual({ activationConstraint: { delay: 250, tolerance: 5 } });
  });

  it("SessionList 注册了 TouchSensor（delay 250, tolerance 5）", async () => {
    useSensorCalls.length = 0;
    await render(
      <SessionList
        items={[makeSessionItem("s-drag")]}
        loading={false}
        error={null}
        hasMore={false}
        loadingMore={false}
        activeSessionId={null}
        live={null}
        filter="all"
        keyword=""
        canCreate
        createDisabledReason=""
        onFilterChange={vi.fn()}
        onKeywordChange={vi.fn()}
        onLoadMore={vi.fn()}
        onOpen={vi.fn()}
        onCreate={vi.fn()}
        onRename={vi.fn()}
        onArchive={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    expect(useSensorCalls).toContainEqual({ sensor: TouchSensor, options: TOUCH_SENSOR_OPTIONS });
  });

  it("NonTouchPointerSensor 忽略 touch 指针、照常放行鼠标指针", () => {
    const handler = NonTouchPointerSensor.activators[0]!.handler;
    expect(
      handler(
        { nativeEvent: { isPrimary: true, button: 0, pointerType: "touch" } as PointerEvent },
        {},
      ),
    ).toBe(false);
    expect(
      handler(
        { nativeEvent: { isPrimary: true, button: 0, pointerType: "mouse" } as PointerEvent },
        {},
      ),
    ).toBe(true);
  });
});
