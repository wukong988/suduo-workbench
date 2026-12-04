// @vitest-environment jsdom
import type { AttentionItemDto, MyWorkbenchResponse } from "@suduo/client-contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api/client.js";
import { AppRoot } from "../src/app/AppRoot.js";
import { backTargetOf } from "../src/app/mobile-nav.js";
import { defaultTitleForPath } from "../src/app/shell/mobile/page-chrome.js";
import { messagesFor } from "../src/i18n/messages/index.js";
import { DESKTOP_QUERY, PHONE_QUERY } from "../src/ui/layout-tier.js";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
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

function stubShell(attentionItemsList: AttentionItemDto[], workbenchPatch: Partial<MyWorkbenchResponse> = {}) {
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
  vi.spyOn(api, "attention").mockResolvedValue({
    items: attentionItemsList,
    count: attentionItemsList.length,
  });
  vi.spyOn(api, "getMyWorkbench").mockResolvedValue({
    actions: { status: "ready", data: [] },
    requirements: { status: "ready", data: [] },
    sessions: { status: "ready", data: [] },
    ...workbenchPatch,
  });
  vi.spyOn(api, "listRequirements").mockResolvedValue({ items: [], nextCursor: null });
  vi.spyOn(api, "listAllSessions").mockResolvedValue({ items: [], nextCursor: null });
  vi.spyOn(api, "listProjectRooms").mockResolvedValue({ items: [] });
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

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
  localStorage.clear();
});

const sampleItems: AttentionItemDto[] = [
  {
    id: "approval:a1",
    kind: "approval",
    title: "Codex 想运行命令",
    summary: "pnpm test · 订单导出加 CSV",
    url: "/sessions/s1",
    createdAt: Date.now() - 120_000,
    sessionId: "s1",
    approvalId: "a1",
    directAction: "approve",
  },
  {
    id: "delegation:d1",
    kind: "delegation_verdict",
    title: "Antigravity 做完了，等你验收",
    summary: "补全 CSV 字段转义单测",
    url: "/sessions/s2",
    createdAt: Date.now() - 300_000,
    sessionId: "s2",
    directAction: null,
  },
  {
    id: "room_mention:r1:m9",
    kind: "room_mention",
    title: "陈思远在「订单中心」@ 了你",
    summary: "财务确认 CSV 需要带 UTF-8 BOM 头",
    url: "/p/p1/rooms/r1?message=m9",
    createdAt: Date.now() - 600_000,
    roomId: "r1",
    directAction: null,
  },
  {
    id: "change_proposal:cp1",
    kind: "change_proposal",
    title: "有一份改动等你确认",
    summary: "订单中心讨论",
    url: "/p/p1/rooms/r1?message=m10",
    createdAt: Date.now() - 900_000,
    roomId: "r1",
    directAction: null,
  },
];

describe("铃铛、/attention 页、返回路由与 App 角标", () => {
  it("backTargetOf('/attention') 返回 '/my'，默认标题为「需要我」", () => {
    expect(backTargetOf({ pathname: "/attention" })).toBe("/my");
    expect(defaultTitleForPath("/attention", messagesFor("zh-CN"))).toBe("需要我");
    expect(defaultTitleForPath("/attention", messagesFor("en"))).toBe("Needs attention");
  });

  it("手机顶栏铃铛显示汇总数字、同步 App 角标，点击铃铛进入 /attention 并支持点击条目直达", async () => {
    stubViewportWidth(393);
    const setAppBadge = vi.fn().mockResolvedValue(undefined);
    const clearAppBadge = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "setAppBadge", { value: setAppBadge, configurable: true });
    Object.defineProperty(navigator, "clearAppBadge", { value: clearAppBadge, configurable: true });

    stubShell(sampleItems);
    const node = await renderApp("/my");

    // 顶栏铃铛角标与 App 图标角标同步为 4
    expect(node.querySelector('[data-testid="mobile-topbar-attention-count"]')?.textContent).toBe("4");
    expect(setAppBadge).toHaveBeenCalledWith(4);

    // 点击铃铛进入 /attention
    await act(async () => {
      node.querySelector<HTMLButtonElement>('[data-testid="mobile-topbar-attention"]')?.click();
    });
    await settle();

    expect(window.location.pathname).toBe("/attention");
    expect(node.querySelector('[data-testid="mobile-topbar-back"]')).not.toBeNull();
    const cards = node.querySelectorAll('[data-testid="attention-item"]');
    expect(cards).toHaveLength(4);
    expect(cards[0]?.textContent).toContain("Codex 想运行命令");
    expect(cards[1]?.textContent).toContain("Antigravity 做完了，等你验收");
    expect(cards[2]?.textContent).toContain("陈思远在「订单中心」@ 了你");
    expect(cards[3]?.textContent).toContain("有一份改动等你确认");

    // 点开讨论 @ 我卡片，跳到对应深链
    const pushState = vi.spyOn(window.history, "pushState");
    await act(async () => {
      (cards[2] as HTMLButtonElement).click();
    });
    await settle();
    expect(
      pushState.mock.calls.some((call) => String(call[2]).includes("/p/p1/rooms/r1?message=m9")) ||
        `${window.location.pathname}${window.location.search}` === "/p/p1/rooms/r1?message=m9",
    ).toBe(true);
  });

  it("/attention 空状态显示「现在没有需要你处理的事」，且 App 角标清零", async () => {
    stubViewportWidth(393);
    const setAppBadge = vi.fn().mockResolvedValue(undefined);
    const clearAppBadge = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "setAppBadge", { value: setAppBadge, configurable: true });
    Object.defineProperty(navigator, "clearAppBadge", { value: clearAppBadge, configurable: true });

    stubShell([]);
    const node = await renderApp("/attention");

    expect(node.querySelector('[data-testid="mobile-topbar-attention-count"]')).toBeNull();
    expect(clearAppBadge).toHaveBeenCalledOnce();
    expect(node.querySelector('[data-testid="attention-empty"]')?.textContent).toContain("现在没有需要你处理的事");
  });

  it("电脑上访问 /attention 正常显示且不加入侧栏；我的工作渲染新种类卡片并点击跳 url", async () => {
    stubViewportWidth(1440);
    localStorage.setItem("suduo.sidebar.collapsed", "false");
    stubShell(sampleItems, {
      actions: {
        status: "ready",
        data: [
          // 应被去重忽略的旧 workbench action
          { kind: "pending_approval", sessionId: "s1", sessionTitle: "旧重复项", localProjectId: "l1", projectName: "订单中心", pendingApprovals: 1, lastActivityAt: 1 },
          { kind: "invalid_mapping", remoteProjectId: "p1", localProjectId: null, projectName: "订单中心", message: "目录失效" },
        ],
      },
    });

    const node = await renderApp("/my");

    // 电脑侧栏不包含 /attention 入口
    expect(node.querySelector('[data-testid="app-nav"] a[href="/attention"]')).toBeNull();

    // 我的工作「需要你处理」包含 4 条汇总项 + 1 条目录失效，不含旧重复项
    const actionsSection = node.querySelector('[data-testid="workbench-actions"]')!;
    expect(actionsSection.textContent).not.toContain("旧重复项");
    const cards = [...actionsSection.querySelectorAll<HTMLElement>('[data-testid^="workbench-action-"]')];
    expect(cards).toHaveLength(5);
    expect(cards.map((card) => card.getAttribute("data-testid"))).toEqual([
      "workbench-action-approval-approval:a1",
      "workbench-action-delegation_verdict-delegation:d1",
      "workbench-action-room_mention-room_mention:r1:m9",
      "workbench-action-change_proposal-change_proposal:cp1",
      "workbench-action-invalid_mapping-p1",
    ]);

    // 点击委派待验收卡片，跳到 item.url
    const pushState = vi.spyOn(window.history, "pushState");
    await act(async () => {
      cards[1]!.click();
    });
    await settle();
    expect(
      pushState.mock.calls.some((call) => String(call[2]).endsWith("/sessions/s2")) ||
        window.location.pathname === "/sessions/s2",
    ).toBe(true);
  });

  it("电脑上直接访问 /attention 也能正常渲染列表", async () => {
    stubViewportWidth(1440);
    localStorage.setItem("suduo.sidebar.collapsed", "false");
    stubShell(sampleItems);

    const node = await renderApp("/attention");

    expect(node.querySelector('[data-testid="attention-page"]')).not.toBeNull();
    expect(node.querySelector('[data-testid="attention-page"] h1')?.textContent).toBe("需要我 (4)");
    expect(node.querySelectorAll('[data-testid="attention-item"]')).toHaveLength(4);
    expect(node.querySelector('[data-testid="app-nav"] a[href="/attention"]')).toBeNull();
  });
});
