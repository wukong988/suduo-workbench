// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query";
import type { AttentionItemDto, MyWorkbenchResponse } from "@suduo/client-contracts";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiClientError } from "../src/api/client.js";
import { AppRoot } from "../src/app/AppRoot.js";
import { DESKTOP_QUERY, PHONE_QUERY } from "../src/ui/layout-tier.js";

const toastMock = vi.hoisted(() => ({
  fn: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
}));

vi.mock("sonner", () => ({
  toast: toastMock.fn,
  Toaster: () => null,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

const user = { id: "u1", loginName: "sue", displayName: "小苏", createdAt: "2026-08-25T00:00:00.000Z" };
const project = {
  id: "p1",
  name: "订单中心",
  isArchived: false,
  createdBy: { id: user.id, displayName: user.displayName },
  updatedBy: { id: user.id, displayName: user.displayName },
  createdAt: "2026-08-25T00:00:00.000Z",
  updatedAt: "2026-08-25T00:00:00.000Z",
  version: 1,
};

class SilentEventSource {
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  close = vi.fn();
}

function stubViewportWidth(width: number): void {
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    matches: query === PHONE_QUERY ? width <= 767 : query === DESKTOP_QUERY ? width >= 1280 : false,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => true,
  }));
}

function stubShell(items: AttentionItemDto[], workbenchPatch: Partial<MyWorkbenchResponse> = {}) {
  vi.stubGlobal("EventSource", SilentEventSource);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    if (input === "/api/v2/requirements/settings") {
      return new Response(
        JSON.stringify({
          configured: true,
          baseUrl: "http://requirements.test",
          session: { user, expiresAt: "2099-01-01T00:00:00.000Z" },
          mappingCount: 1,
        }),
      );
    }
    if (input === "/api/v2/projects?includeArchived=true") {
      return new Response(JSON.stringify({ items: [project], nextCursor: null }));
    }
    return new Response(JSON.stringify({ code: "NOT_FOUND", message: "unexpected" }), { status: 404 });
  }));
  const attentionSpy = vi.spyOn(api, "attention").mockResolvedValue({
    items,
    count: items.length,
  });
  const workbenchSpy = vi.spyOn(api, "getMyWorkbench").mockResolvedValue({
    actions: { status: "ready", data: [] },
    requirements: { status: "ready", data: [] },
    sessions: { status: "ready", data: [] },
    ...workbenchPatch,
  });
  vi.spyOn(api, "listRequirements").mockResolvedValue({ items: [], nextCursor: null });
  const sessionsSpy = vi.spyOn(api, "listAllSessions").mockResolvedValue({ items: [], nextCursor: null });
  vi.spyOn(api, "listProjectRooms").mockResolvedValue({ items: [] });
  return { attentionSpy, workbenchSpy, sessionsSpy };
}

async function settle(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function renderApp(path: string): Promise<HTMLDivElement> {
  window.history.replaceState({}, "", path);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<AppRoot />);
  });
  await settle();
  return container;
}

function makeTouchEvent(type: string, clientY: number, clientX = 120): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", {
    value: type === "touchend" || type === "touchcancel" ? [] : [{ clientX, clientY }],
    configurable: true,
  });
  return event;
}

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  toastMock.fn.mockClear();
  toastMock.fn.success.mockClear();
  toastMock.fn.error.mockClear();
  toastMock.fn.warning.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
  localStorage.clear();
});

const directApprovalItem: AttentionItemDto = {
  id: "approval:a1",
  kind: "approval",
  title: "Codex 想运行命令",
  summary: "pnpm test --filter order-export",
  url: "/sessions/s1",
  createdAt: Date.now() - 120_000,
  sessionId: "s1",
  approvalId: "a1",
  directAction: "approve",
};

const highRiskApprovalItem: AttentionItemDto = {
  id: "approval:a2",
  kind: "approval",
  title: "Claude Code 想发布需求评论（写工具）",
  summary: "对外写操作需进入会话核对全文后确认",
  url: "/sessions/s2",
  createdAt: Date.now() - 60_000,
  sessionId: "s2",
  approvalId: "a2",
  directAction: null,
};

const missingIdApprovalItem: AttentionItemDto = {
  id: "approval:a3",
  kind: "approval",
  title: "缺少 approvalId 的审批项",
  summary: "不会显示直接处理按钮",
  url: "/sessions/s3",
  createdAt: Date.now() - 90_000,
  sessionId: "s3",
  directAction: "approve",
};

const delegationItem: AttentionItemDto = {
  id: "delegation:d1",
  kind: "delegation_verdict",
  title: "Antigravity 做完了，等你验收",
  summary: "补全 CSV 字段转义单测",
  url: "/sessions/s4",
  createdAt: Date.now() - 300_000,
  sessionId: "s4",
  directAction: null,
};

describe("R12 卡片直接处理审批（我的工作与 /attention）", () => {
  for (const route of ["/my", "/attention"] as const) {
    it(`${route}：只对 directAction === "approve" 且带 approvalId 显示按钮；批准调 accept、处理中防重复、成功后乐观移除并重取`, async () => {
      stubViewportWidth(393);
      const { attentionSpy } = stubShell([directApprovalItem, highRiskApprovalItem, missingIdApprovalItem, delegationItem]);
      let resolveDecide: () => void = () => undefined;
      const decideSpy = vi.spyOn(api, "decideApproval").mockImplementation(
        () => new Promise((resolve) => {
          resolveDecide = () => resolve({} as never);
        }),
      );

      const node = await renderApp(route);

      // 只有 directApprovalItem 显示拒绝 / 批准按钮
      const approveButtons = node.querySelectorAll<HTMLButtonElement>('[data-testid="attention-direct-approve"]');
      const declineButtons = node.querySelectorAll<HTMLButtonElement>('[data-testid="attention-direct-decline"]');
      expect(approveButtons).toHaveLength(1);
      expect(declineButtons).toHaveLength(1);
      expect(approveButtons[0]?.getAttribute("data-approval-id")).toBe("a1");
      expect(approveButtons[0]?.className).toContain("min-h-11");
      expect(declineButtons[0]?.className).toContain("min-h-11");

      // 连续点击批准与拒绝，处理中转圈并阻止重复调用
      const initialAttentionCalls = attentionSpy.mock.calls.length;
      attentionSpy.mockResolvedValue({
        items: [highRiskApprovalItem, missingIdApprovalItem, delegationItem],
        count: 3,
      });

      await act(async () => {
        approveButtons[0]!.click();
        approveButtons[0]!.click();
        declineButtons[0]!.click();
      });

      expect(decideSpy).toHaveBeenCalledTimes(1);
      expect(decideSpy).toHaveBeenCalledWith("a1", "accept");
      expect(approveButtons[0]?.getAttribute("data-loading")).toBe("true");
      expect(approveButtons[0]?.disabled).toBe(true);
      expect(declineButtons[0]?.disabled).toBe(true);

      // 成功后乐观移除该卡并重取 attention
      await act(async () => {
        resolveDecide();
      });
      await settle();

      expect(node.querySelector('[data-testid="attention-direct-approve"]')).toBeNull();
      expect(node.textContent).not.toContain("Codex 想运行命令");
      expect(attentionSpy.mock.calls.length).toBeGreaterThan(initialAttentionCalls);
    });

    it(`${route}：点击拒绝调用 decline；失败时给 toast 提示并重取，不弹错误页`, async () => {
      stubViewportWidth(393);
      const { attentionSpy } = stubShell([directApprovalItem]);
      const decideSpy = vi
        .spyOn(api, "decideApproval")
        .mockRejectedValue(new ApiClientError(409, "CONFLICT", "审批已被其他设备处理"));

      const node = await renderApp(route);
      const callsBefore = attentionSpy.mock.calls.length;

      await act(async () => {
        node.querySelector<HTMLButtonElement>('[data-testid="attention-direct-decline"]')?.click();
      });
      await settle();

      expect(decideSpy).toHaveBeenCalledWith("a1", "decline");
      expect(toastMock.fn.error).toHaveBeenCalledTimes(1);
      expect(node.querySelector('[data-testid="attention-error"]')).toBeNull();
      expect(attentionSpy.mock.calls.length).toBeGreaterThan(callsBefore);
    });
  }

  for (const alreadyCode of ["APPROVAL_ALREADY_DECIDED", "APPROVAL_NOT_PENDING"] as const) {
    it(`审批返回 ${alreadyCode} 时显示中性提示「这条已经在别处处理了」、移除卡片并重取，不报错误 toast`, async () => {
      stubViewportWidth(393);
      const { attentionSpy } = stubShell([directApprovalItem, highRiskApprovalItem]);
      vi.spyOn(api, "decideApproval").mockRejectedValue(
        new ApiClientError(409, alreadyCode, "approval is no longer pending"),
      );

      const node = await renderApp("/attention");
      const callsBefore = attentionSpy.mock.calls.length;
      attentionSpy.mockResolvedValue({ items: [highRiskApprovalItem], count: 1 });

      await act(async () => {
        node.querySelector<HTMLButtonElement>('[data-testid="attention-direct-approve"]')?.click();
      });
      await settle();

      expect(toastMock.fn.error).not.toHaveBeenCalled();
      expect(toastMock.fn).toHaveBeenCalledTimes(1);
      const renderedToast = toastMock.fn.mock.calls[0]?.[0] as ReactElement<{ children?: string }>;
      expect(renderedToast.props.children).toBe("这条已经在别处处理了");
      expect(node.querySelector('[data-testid="attention-direct-approve"]')).toBeNull();
      expect(node.textContent).not.toContain("Codex 想运行命令");
      expect(attentionSpy.mock.calls.length).toBeGreaterThan(callsBefore);
    });
  }

  it("乐观移除卡片前先 cancelQueries，避免在途 attention 查询覆盖缓存", async () => {
    stubViewportWidth(393);
    const { attentionSpy } = stubShell([directApprovalItem, highRiskApprovalItem]);
    const callOrder: string[] = [];
    const origCancel = QueryClient.prototype.cancelQueries;
    const origSet = QueryClient.prototype.setQueryData;
    vi.spyOn(QueryClient.prototype, "cancelQueries").mockImplementation(async function (this: QueryClient, ...args) {
      callOrder.push("cancelQueries");
      return origCancel.apply(this, args);
    });
    vi.spyOn(QueryClient.prototype, "setQueryData").mockImplementation(function (this: QueryClient, ...args) {
      callOrder.push("setQueryData");
      return origSet.apply(this, args);
    });
    vi.spyOn(api, "decideApproval").mockResolvedValue({} as never);

    const node = await renderApp("/attention");
    attentionSpy.mockResolvedValue({ items: [highRiskApprovalItem], count: 1 });

    await act(async () => {
      node.querySelector<HTMLButtonElement>('[data-testid="attention-direct-approve"]')?.click();
    });
    await settle();

    const cancelIdx = callOrder.indexOf("cancelQueries");
    const setIdx = callOrder.indexOf("setQueryData");
    expect(cancelIdx).toBeGreaterThanOrEqual(0);
    expect(setIdx).toBeGreaterThan(cancelIdx);
    expect(node.querySelector('[data-testid="attention-direct-approve"]')).toBeNull();
  });

  it("长摘要默认折叠，点击「展开 / 收起」可查看全文", async () => {
    stubViewportWidth(393);
    const longCommand = `pnpm --filter @suduo/client-server exec vitest run ${"test/very-long-spec-file-name.test.ts ".repeat(6)}`;
    stubShell([{ ...directApprovalItem, summary: longCommand }]);

    const node = await renderApp("/attention");
    const toggle = node.querySelector<HTMLButtonElement>('[data-testid="attention-summary-toggle"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(node.querySelector('[data-testid="attention-card-summary"]')?.className).toContain("line-clamp-3");

    await act(async () => {
      toggle!.click();
    });
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(node.querySelector('[data-testid="attention-card-summary"]')?.className).not.toContain("line-clamp-3");
  });
});

describe("我的工作：手机档形态与下拉刷新", () => {
  it("手机档：单列卡片、次要区块默认收起且点标题展开", async () => {
    stubViewportWidth(393);
    stubShell([directApprovalItem, delegationItem]);

    const node = await renderApp("/my");

    const toggles = [...node.querySelectorAll<HTMLButtonElement>('[data-testid="my-work-section-toggle"]')];
    expect(toggles.map((button) => button.getAttribute("data-section"))).toEqual([
      "requirements",
      "sessions",
      "activity",
    ]);
    for (const toggle of toggles) {
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
    }
    expect(node.querySelectorAll('[data-testid="my-work-section-body"]')).toHaveLength(0);

    // 点开「会话」区块
    await act(async () => {
      toggles[1]!.click();
    });
    expect(toggles[1]?.getAttribute("aria-expanded")).toBe("true");
    expect(node.querySelector('[data-testid="workbench-sessions"] [data-testid="my-work-section-body"]')).not.toBeNull();
  });

  it("手机档：顶部下拉过阈值松手触发重取，未过阈值不触发；不在顶部时不触发", async () => {
    stubViewportWidth(393);
    const { attentionSpy, workbenchSpy, sessionsSpy } = stubShell([directApprovalItem]);

    const node = await renderApp("/my");
    const scroller = node.querySelector<HTMLDivElement>('[data-testid="my-work-scroll"]')!;
    Object.defineProperty(scroller, "scrollTop", { value: 0, writable: true, configurable: true });

    const attentionBefore = attentionSpy.mock.calls.length;
    const workbenchBefore = workbenchSpy.mock.calls.length;
    const sessionsBefore = sessionsSpy.mock.calls.length;

    // 1) 未拉过阈值：显示「下拉刷新」，松手不触发刷新
    await act(async () => {
      scroller.dispatchEvent(makeTouchEvent("touchstart", 100));
      scroller.dispatchEvent(makeTouchEvent("touchmove", 140));
    });
    expect(node.querySelector('[data-testid="my-work-pull-refresh"]')?.getAttribute("data-state")).toBe("pulling");
    expect(node.querySelector('[data-testid="my-work-pull-refresh"]')?.textContent).toContain("下拉刷新");

    await act(async () => {
      scroller.dispatchEvent(makeTouchEvent("touchend", 140));
    });
    expect(node.querySelector('[data-testid="my-work-pull-refresh"]')).toBeNull();
    expect(attentionSpy.mock.calls.length).toBe(attentionBefore);

    // 2) 纵向滚离顶部（scrollTop > 0）：不触发下拉刷新
    scroller.scrollTop = 120;
    await act(async () => {
      scroller.dispatchEvent(makeTouchEvent("touchstart", 100));
      scroller.dispatchEvent(makeTouchEvent("touchmove", 260));
    });
    expect(node.querySelector('[data-testid="my-work-pull-refresh"]')).toBeNull();
    await act(async () => {
      scroller.dispatchEvent(makeTouchEvent("touchend", 260));
    });
    expect(attentionSpy.mock.calls.length).toBe(attentionBefore);

    // 3) 回到顶部并拉过阈值：显示「松开刷新」，松手后刷新中并重取我的工作与 attention
    scroller.scrollTop = 0;
    let releaseAttention: () => void = () => undefined;
    attentionSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseAttention = () => resolve({ items: [directApprovalItem], count: 1 });
        }),
    );

    await act(async () => {
      scroller.dispatchEvent(makeTouchEvent("touchstart", 100));
      scroller.dispatchEvent(makeTouchEvent("touchmove", 220));
    });
    expect(node.querySelector('[data-testid="my-work-pull-refresh"]')?.getAttribute("data-state")).toBe("ready");
    expect(node.querySelector('[data-testid="my-work-pull-refresh"]')?.textContent).toContain("松开刷新");

    await act(async () => {
      scroller.dispatchEvent(makeTouchEvent("touchend", 220));
    });
    expect(node.querySelector('[data-testid="my-work-pull-refresh"]')?.getAttribute("data-state")).toBe("refreshing");
    expect(node.querySelector('[data-testid="my-work-pull-refresh"]')?.textContent).toContain("刷新中");

    await act(async () => {
      releaseAttention();
    });
    await settle();

    expect(node.querySelector('[data-testid="my-work-pull-refresh"]')).toBeNull();
    expect(attentionSpy.mock.calls.length).toBeGreaterThan(attentionBefore);
    expect(workbenchSpy.mock.calls.length).toBeGreaterThan(workbenchBefore);
    expect(sessionsSpy.mock.calls.length).toBeGreaterThan(sessionsBefore);
  });

  it("手机端对等修复 F6：顶栏右上角有「刷新」（下拉刷新之外的入口）；跨项目看需求时行里写项目名", async () => {
    stubViewportWidth(393);
    const { attentionSpy } = stubShell([], {
      requirements: {
        status: "ready",
        data: [
          {
            requirementId: "r1", remoteProjectId: "p1", title: "订单导出", projectName: "订单中心", status: "in_development",
            availability: "available", sessionIds: ["s1"], sessionCount: 1, running: false, pendingApprovals: 0,
            lastActivityAt: 1, drift: false, snapshotStatus: "available",
          },
        ],
      } as MyWorkbenchResponse["requirements"],
    });
    const node = await renderApp("/my");

    const refresh = node.querySelector<HTMLButtonElement>('[data-testid="mobile-topbar-primary-action"]');
    expect(refresh).not.toBeNull();
    const before = attentionSpy.mock.calls.length;
    await act(async () => {
      refresh?.click();
    });
    await settle();
    expect(attentionSpy.mock.calls.length).toBeGreaterThan(before);

    const toggle = [...node.querySelectorAll<HTMLButtonElement>('[data-testid="my-work-section-toggle"]')].find((button) => button.dataset["section"] === "requirements");
    await act(async () => {
      toggle?.click();
    });
    await settle(2);
    expect(node.querySelector('[data-testid="my-requirement-project"]')?.textContent).toBe("订单中心");
  });

  it("电脑档：直接处理按钮照常显示，其余区块保持展开不变", async () => {
    stubViewportWidth(1440);
    stubShell([directApprovalItem, highRiskApprovalItem]);

    const node = await renderApp("/my");

    expect(node.querySelector('[data-testid="workbench-refresh"]')).not.toBeNull();
    expect(node.querySelector('[data-testid="my-work-section-toggle"]')).toBeNull();
    expect(node.querySelector('[data-testid="workbench-requirements"]')).not.toBeNull();
    expect(node.querySelector('[data-testid="workbench-sessions"]')).not.toBeNull();
    expect(node.querySelector('[data-testid="workbench-activity"]')).not.toBeNull();

    // 只有 directAction === "approve" 的项有直接处理按钮
    expect(node.querySelectorAll('[data-testid="attention-direct-approve"]')).toHaveLength(1);
    expect(node.querySelectorAll('[data-testid="attention-direct-decline"]')).toHaveLength(1);
  });
});
