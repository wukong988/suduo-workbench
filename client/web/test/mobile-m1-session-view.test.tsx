// @vitest-environment jsdom

import type * as ApiClientModule from "../src/api/client.js";
import type { ApprovalDto, DelegationDto, ReviewDto, SessionDto } from "@suduo/client-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getSessionContext: vi.fn(),
  fileIndex: vi.fn(),
  listAllSessions: vi.fn(),
  sendMessage: vi.fn(),
  updateSession: vi.fn(),
  agentModels: vi.fn(),
  codexModels: vi.fn(),
  agentSettings: vi.fn(),
}));

vi.mock("../src/api/client.js", async () => {
  const actual = await vi.importActual<typeof ApiClientModule>("../src/api/client.js");
  return { ...actual, api: { ...actual.api, ...apiMocks } };
});

import { Composer } from "../src/components/Composer.js";
import { SelectionToolbar } from "../src/components/SelectionToolbar.js";
import type { TimelineEntry, TurnTimeline } from "../src/event-projection/timeline.js";
import { ApprovalDock } from "../src/features/sessions/ApprovalDock.js";
import { MobileSessionHeader } from "../src/features/sessions/MobileSessionHeader.js";
import { MobileSessionSettingsSheet } from "../src/features/sessions/MobileSessionSettingsSheet.js";
import { ConversationStream } from "../src/features/sessions/stream/ConversationStream.js";
import { DelegationCard } from "../src/features/sessions/stream/DelegationCard.js";
import { ReviewCard } from "../src/features/sessions/stream/ReviewCard.js";
import { TurnView } from "../src/features/sessions/stream/TurnView.js";
import { LocaleBoundary } from "../src/i18n/provider.js";
import { loadComposerDraft } from "../src/session/composer-drafts.js";
import { DESKTOP_QUERY, PHONE_QUERY } from "../src/ui/layout-tier.js";
import { resetVisualViewportForTest } from "../src/ui/use-visual-viewport.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function stubViewport(width: number, touch = width <= 767): void {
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

function stubVisualViewport(height: number): { setHeight(next: number): void } {
  const listeners = new Set<() => void>();
  let currentHeight = height;
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 852 });
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: {
      get height() {
        return currentHeight;
      },
      offsetTop: 0,
      addEventListener: (_type: string, cb: () => void) => listeners.add(cb),
      removeEventListener: (_type: string, cb: () => void) => listeners.delete(cb),
    },
  });
  return {
    setHeight(next: number) {
      currentHeight = next;
      for (const cb of listeners) cb();
    },
  };
}

function makeSession(extra: Partial<SessionDto> = {}): SessionDto {
  return {
    id: "sess-1",
    projectId: "p-1",
    kind: "normal",
    title: "订单导出加 CSV",
    state: "active",
    agentId: "claude-code",
    agent: { id: "claude-code", displayName: "Claude Code", capabilities: ["model_switch"], readOnlyCapable: true },
    approvalMode: "ask",
    model: null,
    reasoningEffort: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...extra,
  };
}

function makeApproval(id: string, command: string, extra: Partial<ApprovalDto> = {}): ApprovalDto {
  return {
    id,
    sessionId: "sess-1",
    turnId: "t-1",
    itemId: "i-1",
    kind: "command",
    status: "pending",
    requestedAt: 1_700_000_000_000,
    request: {
      request: { command, reason: "安装 CSV 解析库" },
      options: [
        { id: "accept", decision: "accept" },
        { id: "acceptForSession", decision: "acceptForSession" },
        { id: "decline", decision: "decline" },
        { id: "cancel", decision: "cancel" },
      ],
    },
    ...extra,
  };
}

function makeRunningTurn(): TurnTimeline {
  return {
    id: "turn-1",
    turnId: "t-1",
    status: "running",
    trigger: "user",
    truncatedHead: false,
    startedTs: 1_700_000_000_000,
    endedTs: null,
    plan: null,
    error: null,
    summary: { filesChanged: 0, commands: 1, durationMs: null },
    blocks: [
      {
        id: "b-1",
        kind: "steps",
        steps: [
          {
            id: "step-1",
            kind: "command",
            title: "运行 pnpm test",
            detail: "pnpm test --filter order-export",
            output: "PASS tests/export.test.ts",
            status: "running",
            progress: null,
            exitCode: null,
            startedTs: 1_700_000_000_000,
            endedTs: null,
            durationMs: null,
            background: false,
          },
        ],
      },
    ],
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let queryClient: QueryClient | null = null;

function mount(node: React.ReactElement): HTMLDivElement {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => {
    root?.render(
      <QueryClientProvider client={queryClient!}>
        <LocaleBoundary>{node}</LocaleBoundary>
      </QueryClientProvider>,
    );
  });
  return container;
}

async function mountWithRouter(node: React.ReactElement): Promise<HTMLDivElement> {
  const rootRoute = createRootRoute({ component: () => node });
  const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory({ initialEntries: ["/"] }) });
  const host = mount(<RouterProvider router={router} />);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return host;
}

beforeEach(() => {
  window.localStorage.clear();
  apiMocks.getSession.mockResolvedValue(makeSession());
  apiMocks.getSessionContext.mockResolvedValue({ sessionId: "sess-1", kind: "none", contextMode: "tools", remoteProjectId: "rp-1", requirement: null });
  apiMocks.fileIndex.mockResolvedValue({ items: ["src/export.ts", "src/order.ts"], truncated: false });
  apiMocks.listAllSessions.mockResolvedValue({ items: [], nextCursor: null });
  apiMocks.sendMessage.mockResolvedValue({ clientTurnId: "c-1" });
  apiMocks.updateSession.mockImplementation(async (_id: string, patch: Record<string, unknown>) =>
    makeSession(patch as Partial<SessionDto>),
  );
  apiMocks.agentModels.mockResolvedValue({
    items: [
      { id: "sonnet", model: "claude-sonnet-4", displayName: "Claude Sonnet 4", isDefault: true, supportedReasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "medium" },
      { id: "opus", model: "claude-opus-4", displayName: "Claude Opus 4", isDefault: false, supportedReasoningEfforts: ["medium", "high"], defaultReasoningEffort: "high" },
    ],
    models: ["claude-sonnet-4", "claude-opus-4"],
    source: "agent",
  });
  apiMocks.codexModels.mockResolvedValue({ items: [], models: [], source: "agent" });
  apiMocks.agentSettings.mockResolvedValue({ agents: [] });
});

afterEach(async () => {
  Object.defineProperty(window, "visualViewport", { configurable: true, value: undefined });
  resetVisualViewportForTest();
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  queryClient?.clear();
  queryClient = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("M1a 会话头、时间线、审批坞与输入框", () => {
  it("MobileSessionHeader 支持返回、点击标题弹会话信息、「⋯」菜单、检查面板按钮改 URL", () => {
    stubViewport(393, true);
    const onNavigate = vi.fn();
    const onOpenInspector = vi.fn();
    const onReview = vi.fn();
    const onContinue = vi.fn();
    window.history.replaceState({}, "", "/sessions/sess-1");

    const host = mount(
      <MobileSessionHeader
        session={makeSession()}
        status="approval"
        requirement={{ title: "SD-12" }}
        projectRoot="/repo/order-center"
        notices={[]}
        onRename={vi.fn()}
        onOpenRequirement={vi.fn()}
        onOpenInspector={onOpenInspector}
        onNavigate={onNavigate}
        onReview={onReview}
        onContinue={onContinue}
      />,
    );

    expect(host.querySelector('[data-testid="session-title"]')?.textContent).toBe("订单导出加 CSV");
    expect(host.querySelector('[data-testid="mobile-session-subtitle"]')?.textContent).toContain("Claude Code");
    expect(host.querySelector('[data-testid="mobile-session-subtitle"]')?.textContent).toContain("SD-12");

    // 点返回兜底回到 /sessions
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="mobile-session-back"]')!.click());
    expect(onNavigate).toHaveBeenCalledWith("/sessions");

    // 点检查面板按钮
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="mobile-session-inspector"]')!.click());
    expect(onOpenInspector).toHaveBeenCalledTimes(1);

    // 点标题打开会话信息底部面板
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="mobile-session-title-trigger"]')!.click());
    expect(document.body.querySelector('[data-testid="mobile-session-info-sheet"]')).not.toBeNull();

    // 点「⋯」打开操作菜单
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="mobile-session-more"]')!.click());
    expect(document.body.querySelector('[data-testid="review-session"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="continue-session"]')).not.toBeNull();
  });

  it("步骤组在手机档默认收起、点开可展开；电脑档运行中保持默认展开", () => {
    const turn = makeRunningTurn();

    stubViewport(393, true);
    const phoneHost = mount(<TurnView turn={turn} now={1_700_000_005_000} actions={{}} />);
    const phoneToggle = phoneHost.querySelector<HTMLButtonElement>('[data-testid="turn-card"] button')!;
    expect(phoneToggle.getAttribute("aria-expanded")).toBe("false");
    act(() => phoneToggle.click());
    expect(phoneToggle.getAttribute("aria-expanded")).toBe("true");
    // 展开具体步骤行后显示复制按钮
    const stepButton = phoneHost.querySelector<HTMLButtonElement>('[data-testid="tool-card"] button')!;
    act(() => stepButton.click());
    expect(phoneHost.querySelector('[data-testid="step-copy-output"]')).not.toBeNull();

    act(() => root?.unmount());
    phoneHost.remove();

    stubViewport(1440, false);
    const desktopHost = mount(<TurnView turn={turn} now={1_700_000_005_000} actions={{}} />);
    const desktopToggle = desktopHost.querySelector<HTMLButtonElement>('[data-testid="turn-card"] button')!;
    expect(desktopToggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("ConversationStream 手机档不在底部时显示「↓ 回到最新」，点击回到最新并隐藏", () => {
    stubViewport(393, true);
    const timeline: TimelineEntry[] = [{ id: "e-1", kind: "turn", turn: makeRunningTurn() }];
    const host = mount(
      <ConversationStream timeline={timeline} historyLoading={false} now={1_700_000_005_000} actions={{}} empty={null} />,
    );
    const scroller = host.querySelector<HTMLDivElement>('[data-testid="conversation-stream"]')!;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1200 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 });
    scroller.scrollTop = 100;

    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    const pill = host.querySelector<HTMLButtonElement>('[data-testid="scroll-to-latest"]');
    expect(pill).not.toBeNull();
    expect(pill?.textContent).toContain("回到最新");

    act(() => pill!.click());
    expect(scroller.scrollTop).toBe(1200);
    expect(host.querySelector('[data-testid="scroll-to-latest"]')).toBeNull();
  });

  it("SelectionToolbar 手机档选中文字后底部浮出，DelegationCard/ReviewCard 最多显示 2 个主按钮其余进更多", async () => {
    stubViewport(393, true);
    const textHost = document.createElement("div");
    textHost.textContent = "这段选中文字";
    document.body.append(textHost);
    const ref = { current: textHost };
    const onQuote = vi.fn();
    mount(
      <SelectionToolbar
        containerRef={ref}
        ariaLabel="选中文字操作"
        actions={[
          { id: "quote-to-input", label: "引用到输入框", onSelect: onQuote },
          { id: "share-to-room", label: "分享到讨论", onSelect: vi.fn() },
        ]}
      />,
    );

    const range = document.createRange();
    range.selectNodeContents(textHost.firstChild!);
    range.getBoundingClientRect = () => new DOMRect(40, 200, 120, 24);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    act(() => {
      document.dispatchEvent(new Event("selectionchange"));
    });
    const toolbar = document.body.querySelector('[data-testid="selection-toolbar"]');
    expect(toolbar).not.toBeNull();
    expect(toolbar?.getAttribute("data-placement")).toBe("bottom");
    selection?.removeAllRanges();
    textHost.remove();

    act(() => root?.unmount());
    container?.remove();

    const delegation: DelegationDto = {
      id: "del-1",
      parentSessionId: "sess-1",
      childSessionId: "child-1",
      agentId: "agy",
      agentName: "Antigravity",
      modelKey: "gemini-2.5-pro",
      task: "补全 CSV 字段转义单测",
      status: "completed",
      origin: "user",
      autoHandback: false,
      delivered: false,
      pendingApprovals: 0,
      reworkRounds: 0,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      finishedAt: 1_700_000_001_000,
      error: null,
      result: { finalMessage: "完成", changedFiles: [], additions: 10, deletions: 2 },
      brief: { taskType: "code", scope: ["src/"], notDo: [], acceptance: ["测试通过"], verify: [], references: [] },
      facts: {
        files: [{ path: "src/csv.ts", additions: 10, deletions: 2, outOfScope: false, dependency: false }],
        additions: 10,
        deletions: 2,
        newFiles: 0,
        scopeChecked: true,
        commands: [],
        mismatches: [],
        structuredSubmission: true,
      },
    };
    const delHost = await mountWithRouter(<DelegationCard delegation={delegation} />);
    const delToggle = delHost.querySelector<HTMLButtonElement>('[data-testid="delegation-toggle"]')!;
    if (delToggle.getAttribute("aria-expanded") !== "true") {
      act(() => delToggle.click());
    }
    const delButtons = delHost.querySelectorAll('[data-testid="delegation-mobile-actions"] > button, [data-testid="delegation-mobile-actions"] > a');
    expect(delButtons.length).toBeLessThanOrEqual(3); // 2 主按钮 + 1 「更多」
    expect(delHost.querySelector('[data-testid="delegation-more-actions"]')).not.toBeNull();

    act(() => root?.unmount());
    delHost.remove();

    const review: ReviewDto = {
      id: "rev-1",
      sessionId: "sess-1",
      reviewerSessionId: "rev-sess-1",
      reviewerDeleted: false,
      agentId: "codex",
      agentName: "Codex",
      origin: "user",
      focus: ["correctness"],
      note: null,
      status: "running",
      summary: "发现 1 个问题",
      findings: [
        { id: "f-1", severity: "high", file: "src/a.ts", line: 10, title: "边界遗漏", detail: "空值未处理", suggestion: null },
      ],
      appliedFindingIds: [],
      finalMessage: null,
      error: null,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      finishedAt: null,
    };
    const revHost = await mountWithRouter(<ReviewCard review={review} />);
    expect(revHost.querySelector('[data-testid="review-mobile-actions"]')).not.toBeNull();
    expect(revHost.querySelector('[data-testid="review-more-actions"]')).not.toBeNull();
  });

  it("审批坞 1/N 显示、危险操作（完全访问）二次确认、键盘弹起缩成一行并可点开", async () => {
    stubViewport(393, true);
    const vv = stubVisualViewport(852);
    const onDecide = vi.fn().mockResolvedValue(undefined);
    const approvals = [
      makeApproval("ap-1", "pnpm add papaparse", { requestedAt: 100 }),
      makeApproval("ap-2", "pnpm test", { requestedAt: 200 }),
    ];

    const host = mount(
      <ApprovalDock
        approvals={approvals}
        agentName="Claude Code"
        sessionApprovalMode="full"
        onDecide={onDecide}
      />,
    );

    // 1/2 计数显示
    expect(host.querySelector('[data-testid="approval-position"]')?.textContent).toBe("1/2");
    expect(host.querySelector('[data-testid="approval-card"]')?.getAttribute("data-dangerous")).toBe("true");

    // 危险操作点击批准先弹二次确认，未直接提交
    const acceptBtn = host.querySelector<HTMLButtonElement>('[data-testid="approval-accept"]')!;
    act(() => acceptBtn.click());
    expect(onDecide).not.toHaveBeenCalled();
    const confirmDialog = document.body.querySelector('[data-testid="confirm-dialog"]');
    expect(confirmDialog).not.toBeNull();
    const confirmButtons = confirmDialog!.querySelectorAll<HTMLButtonElement>("button");
    const confirmAction = confirmButtons[confirmButtons.length - 1]!;
    await act(async () => confirmAction.click());
    expect(onDecide).toHaveBeenCalledWith(approvals[0], "accept", "accept");

    // 键盘弹起（可视高度缩为 500 -> inset=352 >= 120）缩成一行
    const dummyInput = document.createElement("input");
    document.body.append(dummyInput);
    dummyInput.focus();
    const blurSpy = vi.spyOn(dummyInput, "blur");

    act(() => {
      vv.setHeight(500);
    });
    const collapsed = host.querySelector<HTMLButtonElement>('[data-testid="approval-collapsed-bar"]');
    expect(collapsed).not.toBeNull();
    expect(collapsed?.textContent).toContain("2");

    // 点击一行条收起键盘并回到完整审批卡片
    act(() => collapsed!.click());
    expect(blurSpy).toHaveBeenCalled();
    expect(host.querySelector('[data-testid="approval-card"]')).not.toBeNull();
    dummyInput.remove();
  });

  it("输入框手机档一行布局、「＋」面板 5 项（拍照/相册/文件/@//）、设置面板与草稿按会话保存", async () => {
    stubViewport(393, true);
    const onOpenSettings = vi.fn();
    const host = mount(
      <Composer
        disabled={false}
        projectId="p-1"
        projectRoot="/repo"
        sessionId="draft-sess-a"
        skills={[{ name: "tdd", path: "/repo/.skills/tdd/SKILL.md", description: "测试驱动" }]}
        skillPath=""
        usage={{ usedTokens: 76_000, contextWindow: 200_000 }}
        mobileSettings={{ summary: "Claude Sonnet 4 · 每步确认", onOpen: onOpenSettings }}
        onSkillPath={vi.fn()}
        onError={vi.fn()}
      />,
    );

    // 一行输入栏与底部模型/档位/上下文行
    expect(host.querySelector('[data-testid="mobile-composer-row"]')).not.toBeNull();
    const settingsBar = host.querySelector<HTMLButtonElement>('[data-testid="mobile-composer-settings-bar"]')!;
    expect(settingsBar.textContent).toContain("Claude Sonnet 4 · 每步确认");
    expect(settingsBar.textContent).toContain("38%");
    act(() => settingsBar.click());
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    // 隐藏文件输入属性验证：拍照 capture="environment"、相册 accept="image/*"
    const cameraInput = host.querySelector<HTMLInputElement>('[data-testid="mobile-camera-input"]')!;
    expect(cameraInput.getAttribute("accept")).toBe("image/*");
    expect(cameraInput.getAttribute("capture")).toBe("environment");
    const galleryInput = host.querySelector<HTMLInputElement>('[data-testid="mobile-gallery-input"]')!;
    expect(galleryInput.getAttribute("accept")).toBe("image/*");

    // 点「＋」打开底部面板，验证 5 项齐全
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="mobile-composer-plus"]')!.click());
    expect(document.body.querySelector('[data-testid="mobile-plus-sheet"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="mobile-plus-camera"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="mobile-plus-gallery"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="mobile-plus-file"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="mobile-plus-mention"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="mobile-plus-skills"]')).not.toBeNull();

    // 点「/ Skills」插入 `/` 并全宽展开技能候选
    act(() => document.body.querySelector<HTMLButtonElement>('[data-testid="mobile-plus-skills"]')!.click());
    const palette = host.querySelector('[data-testid="mobile-composer-palette"]');
    expect(palette).not.toBeNull();
    expect(palette?.textContent).toContain("tdd");

    // 输入草稿并验证按会话存入 localStorage
    const textarea = host.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "导出时表头用中文还是英文？");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(loadComposerDraft("draft-sess-a")?.text).toBe("导出时表头用中文还是英文？");
    expect(loadComposerDraft("draft-sess-b")).toBeNull();

    // 验证 MobileSessionSettingsSheet 渲染模型、推理强度、权限档位（含完全访问二次确认）与上下文用量
    act(() => root?.unmount());
    host.remove();
    const onSessionChange = vi.fn();
    mount(
      <MobileSessionSettingsSheet
        open
        onOpenChange={vi.fn()}
        session={makeSession()}
        provider={null}
        canSwitchModel
        usage={{ usedTokens: 76_000, contextWindow: 200_000 }}
        onSessionChange={onSessionChange}
        onError={vi.fn()}
      />,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(document.body.querySelector('[data-testid="mobile-session-settings-sheet"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="mobile-settings-context"]')?.textContent).toContain("38%");
    const fullOption = document.body.querySelector<HTMLButtonElement>('[data-testid="mobile-permission-option"][data-mode="full"]')!;
    act(() => fullOption.click());
    // 切换完全访问必须弹出二次确认，不直接调 API
    expect(apiMocks.updateSession).not.toHaveBeenCalled();
    expect(document.body.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();
  });

  it("电脑档审批坞与输入框保持桌面形态不变", () => {
    stubViewport(1440, false);
    const vv = stubVisualViewport(500);
    vv.setHeight(500);
    const host = mount(
      <div>
        <ApprovalDock
          approvals={[makeApproval("ap-desktop", "pnpm test")]}
          agentName="Claude Code"
          sessionApprovalMode="ask"
          onDecide={vi.fn().mockResolvedValue(undefined)}
        />
        <Composer
          disabled={false}
          projectId="p-1"
          projectRoot="/repo"
          sessionId="desktop-sess"
          skills={[]}
          skillPath=""
          onSkillPath={vi.fn()}
          onError={vi.fn()}
        />
      </div>,
    );

    expect(host.querySelector('[data-testid="approval-card"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="approval-collapsed-bar"]')).toBeNull();
    expect(host.querySelector('[data-testid="mobile-composer-row"]')).toBeNull();
    expect(host.querySelector('[data-testid="message-input"]')).not.toBeNull();
  });
});

function typeInto(textarea: HTMLTextAreaElement, value: string): void {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("手机端对等修复 F2（会话一）", () => {
  const runState = (onStop = vi.fn()) => ({
    status: "running" as const,
    stepText: null,
    elapsedMs: null,
    pendingApprovals: 0,
    stopping: false,
    onStop,
    onJumpToApproval: vi.fn(),
  });

  it("运行中：停止常在；有草稿时发送立即发出（同电脑），另有「排队」", async () => {
    stubViewport(393, true);
    const onEnqueue = vi.fn();
    const host = mount(
      <Composer
        disabled={false}
        projectId="p-1"
        projectRoot="/repo"
        sessionId="run-sess"
        skills={[]}
        skillPath=""
        onSkillPath={vi.fn()}
        onError={vi.fn()}
        runState={runState()}
        queue={{ items: [], status: "idle", pausedReason: null, onEnqueue, onRemove: vi.fn(), onUpdate: vi.fn(), onTake: vi.fn(() => null), onResume: vi.fn() }}
      />,
    );
    expect(host.querySelector('[data-testid="interrupt-turn"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="send-message"]')).toBeNull();

    const input = host.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]')!;
    typeInto(input, "补一句");
    expect(host.querySelector('[data-testid="interrupt-turn"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="send-message"]')).not.toBeNull();
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="mobile-composer-enqueue"]')!.click());
    expect(onEnqueue).toHaveBeenCalledWith(expect.objectContaining({ text: "补一句" }));
    expect(apiMocks.sendMessage).not.toHaveBeenCalled();

    typeInto(input, "现在就说");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="send-message"]')!.click());
    expect(apiMocks.sendMessage).toHaveBeenCalledWith("run-sess", expect.objectContaining({ content: [{ type: "text", text: "现在就说" }] }));
  });

  it("空输入框时「＋」面板里能取回上一条消息", () => {
    stubViewport(393, true);
    const host = mount(
      <Composer
        disabled={false}
        projectId="p-1"
        projectRoot="/repo"
        sessionId="recall-sess"
        skills={[]}
        skillPath=""
        lastUserText="上次发的那句"
        onSkillPath={vi.fn()}
        onError={vi.fn()}
      />,
    );
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="mobile-composer-plus"]')!.click());
    const recall = document.body.querySelector<HTMLButtonElement>('[data-testid="mobile-plus-recall"]');
    expect(recall).not.toBeNull();
    act(() => recall!.click());
    expect(host.querySelector<HTMLTextAreaElement>('[data-testid="message-input"]')!.value).toBe("上次发的那句");
  });

  it("会话设置面板：模型读不到时有提示，底部能去这家 Agent 的设置", async () => {
    stubViewport(393, true);
    apiMocks.agentModels.mockResolvedValueOnce({ items: [], models: [], source: "agent" });
    const onOpenSettings = vi.fn();
    mount(
      <MobileSessionSettingsSheet
        open
        onOpenChange={vi.fn()}
        session={makeSession()}
        provider={null}
        canSwitchModel
        onSessionChange={vi.fn()}
        onError={vi.fn()}
        onOpenSettings={onOpenSettings}
      />,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(document.body.querySelector('[data-testid="mobile-model-load-failed"]')).not.toBeNull();
    act(() => document.body.querySelector<HTMLButtonElement>('[data-testid="mobile-settings-open-agent"]')!.click());
    expect(onOpenSettings).toHaveBeenCalledWith(makeSession().agentId);
  });
});
