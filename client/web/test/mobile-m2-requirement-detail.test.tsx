// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useParams,
} from "@tanstack/react-router";
import type { RequirementListItemDto } from "@suduo/client-contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PageChromeProvider } from "../src/app/shell/mobile/page-chrome.js";
import { LocaleBoundary } from "../src/i18n/provider.js";
import { DESKTOP_QUERY, PHONE_QUERY } from "../src/ui/layout-tier.js";

const apiMocks = vi.hoisted(() => ({
  requirementsSettings: vi.fn(),
  testRequirementsSettings: vi.fn(),
  getRequirementByNumber: vi.fn(),
  getRequirement: vi.fn(),
  updateRequirement: vi.fn(),
  listRequirementAttachments: vi.fn(),
  listArtifactVersions: vi.fn(),
  listRequirementActivity: vi.fn(),
  listRequirementsSessions: vi.fn(),
  listRequirementsMappings: vi.fn(),
  inspectLocalDir: vi.fn(),
  markRequirementRead: vi.fn(),
  listProjectMembers: vi.fn(),
  listUsers: vi.fn(),
  createRequirementComment: vi.fn(),
  getProjectKnowledge: vi.fn(),
  listSharedItems: vi.fn(),
  listAiActivity: vi.fn(),
  listLocalAgents: vi.fn(),
  commentFileUrl: (id: string) => `/api/v2/comment-files/${id}/content`,
  requirementAttachmentDownloadUrl: (id: string) => `/api/v2/attachments/${id}/content`,
  artifactVersionFileDownloadUrl: (versionId: string, fileId: string) => `/api/v2/artifact-versions/${versionId}/files/${fileId}`,
}));

const launchMock = vi.hoisted(() => vi.fn());

vi.mock("../src/api/client.js", () => ({
  api: apiMocks,
  REQUIREMENT_ATTACHMENT_MAX_BYTES: 314_572_800,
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
  useSessionLauncher: () => ({ launch: launchMock, launching: false }),
}));

vi.mock("../src/features/rooms/sections/RequirementRooms.js", () => ({
  RequirementRooms: () => <div data-testid="requirement-rooms-stub" />,
}));

const { RequirementDetailPage } = await import("../src/features/requirements/RequirementDetailPage.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

function stubViewport(width: number, touch = width <= 767) {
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

const ME = { id: "u-me", displayName: "小苏" };
const ALICE = { id: "u-alice", displayName: "陈思远" };

const REQUIREMENT: RequirementListItemDto = {
  id: "0f6b1b3e-0a6d-4c3e-9c2e-3a1c2b4d5e6f",
  projectId: "proj-1",
  number: 12,
  title: "订单导出加 CSV",
  summary: "订单导出新增 CSV（UTF-8 BOM）选项。",
  status: "in_development",
  priority: "high",
  assignee: ALICE,
  commentCount: 1,
  attachmentCount: 1,
  localSessionCount: 1,
  createdBy: ALICE,
  updatedBy: ALICE,
  createdAt: "2026-12-01T08:00:00.000Z",
  updatedAt: "2026-12-03T08:00:00.000Z",
  version: 2,
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function typeInto(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function renderDetail(initialUrl = "/p/proj-1/requirements/12") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rootRoute = createRootRoute({
    component: () => (
      <PageChromeProvider>
        <Outlet />
      </PageChromeProvider>
    ),
  });
  const detailRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/requirements/$number",
    component: function DetailRoute() {
      const { projectId, number } = useParams({ strict: false }) as { projectId: string; number: string };
      return <RequirementDetailPage projectId={projectId} numberRef={number} />;
    },
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([detailRoute]),
    history: createMemoryHistory({ initialEntries: [initialUrl] }),
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <LocaleBoundary>
          <RouterProvider router={router} />
        </LocaleBoundary>
      </QueryClientProvider>,
    );
  });
  await settle();
  return { router, queryClient };
}

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  apiMocks.requirementsSettings.mockResolvedValue({
    configured: true,
    baseUrl: "http://cloud.test",
    session: { user: ME },
  });
  apiMocks.testRequirementsSettings.mockResolvedValue({
    baseUrl: "http://cloud.test",
    reachable: true,
    message: "",
    version: "0.18.0",
    features: ["requirement_priority", "comment_files"],
  });
  apiMocks.getRequirementByNumber.mockResolvedValue(REQUIREMENT);
  apiMocks.getRequirement.mockResolvedValue(REQUIREMENT);
  apiMocks.updateRequirement.mockImplementation((_id: string, patch: Partial<RequirementListItemDto>) =>
    Promise.resolve({ ...REQUIREMENT, ...patch, version: REQUIREMENT.version + 1 }),
  );
  apiMocks.listRequirementAttachments.mockResolvedValue({ items: [] });
  apiMocks.listArtifactVersions.mockResolvedValue({ items: [] });
  apiMocks.listRequirementActivity.mockResolvedValue({ items: [], nextCursor: null });
  apiMocks.listRequirementsSessions.mockResolvedValue({ items: [] });
  apiMocks.listRequirementsMappings.mockResolvedValue({ items: [] });
  apiMocks.markRequirementRead.mockResolvedValue({});
  apiMocks.listProjectMembers.mockResolvedValue({
    items: [
      { userId: ME.id, displayName: ME.displayName, loginName: "sue", role: "admin" },
      { userId: ALICE.id, displayName: ALICE.displayName, loginName: "alice", role: "member" },
    ],
  });
  apiMocks.listUsers.mockResolvedValue({ items: [ME, ALICE] });
  apiMocks.createRequirementComment.mockResolvedValue({ id: "c-1", body: "已确认", files: [] });
  apiMocks.getProjectKnowledge.mockResolvedValue({ docs: [] });
  apiMocks.listSharedItems.mockResolvedValue({ items: [] });
  apiMocks.listAiActivity.mockResolvedValue({ items: [] });
  apiMocks.listLocalAgents.mockResolvedValue({ agents: [], defaultAgentId: null });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("M2 需求详情（手机档）", () => {
  it("属性摘要行点开底部属性面板并可修改状态与优先级", async () => {
    stubViewport(393);
    await renderDetail();

    const summary = document.querySelector<HTMLButtonElement>('[data-testid="mobile-properties-summary"]')!;
    expect(summary).not.toBeNull();
    expect(summary.textContent).toContain("开发中");
    expect(summary.textContent).toContain("陈思远");

    await act(async () => summary.click());
    await settle();

    expect(document.querySelector('[data-testid="mobile-properties-sheet"]')).not.toBeNull();

    // 打开状态选择并改为测试中
    const statusTrigger = document.querySelector<HTMLButtonElement>('[data-testid="mobile-prop-status"]')!;
    await act(async () => statusTrigger.click());
    await settle();

    const testingOption = document.querySelector<HTMLElement>('[data-status-option="in_testing"]')!;
    await act(async () => testingOption.click());
    await settle();
    expect(apiMocks.updateRequirement).toHaveBeenCalledWith(REQUIREMENT.id, { status: "in_testing" });

    // 打开优先级选择并改为紧急
    const priorityTrigger = document.querySelector<HTMLButtonElement>('[data-testid="mobile-prop-priority"]')!;
    await act(async () => priorityTrigger.click());
    await settle();

    const urgentOption = document.querySelector<HTMLElement>('[data-priority-option="urgent"]')!;
    await act(async () => urgentOption.click());
    await settle();
    expect(apiMocks.updateRequirement).toHaveBeenCalledWith(REQUIREMENT.id, { priority: "urgent" });
  });

  it("点编辑描述进入 ?edit=description 全屏编辑：可保存；未保存返回弹放弃确认", async () => {
    stubViewport(393);
    const { router } = await renderDetail();

    const editBtn = document.querySelector<HTMLButtonElement>('[data-testid="mobile-edit-description"]')!;
    await act(async () => editBtn.click());
    await settle();

    expect((router.state.location.search as Record<string, unknown>)["edit"]).toBe("description");
    expect(document.querySelector('[data-testid="mobile-description-edit-page"]')).not.toBeNull();

    // 修改草稿后点返回 → 弹放弃确认
    const textarea = document.querySelector<HTMLTextAreaElement>("#requirement-summary")!;
    expect(textarea.className).toContain("text-[16px]");
    await act(async () => typeInto(textarea, "修改后的描述内容"));

    const backBtn = document.querySelector<HTMLButtonElement>('[data-testid="mobile-desc-edit-back"]')!;
    await act(async () => backBtn.click());
    await settle();

    expect(document.body.textContent).toContain("放弃修改？");

    // 点确认放弃 → 退出编辑页，不发更新请求
    const discardBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "放弃修改",
    )!;
    await act(async () => discardBtn.click());
    await settle();
    expect(apiMocks.updateRequirement).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="mobile-description-edit-page"]')).toBeNull();

    // 再次进入编辑页并保存
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="mobile-edit-description"]')?.click());
    await settle();
    const textarea2 = document.querySelector<HTMLTextAreaElement>("#requirement-summary")!;
    await act(async () => typeInto(textarea2, "新保存的验收标准"));
    const saveBtn = document.querySelector<HTMLButtonElement>('[data-testid="mobile-desc-edit-save"]')!;
    await act(async () => saveBtn.click());
    await settle();

    expect(apiMocks.updateRequirement).toHaveBeenCalledWith(REQUIREMENT.id, { summary: "新保存的验收标准" });
    expect(document.querySelector('[data-testid="mobile-description-edit-page"]')).toBeNull();
  });

  it("附件区「＋」弹出拍照 / 相册 / 文件三个选项，对应 input 的 accept 与 capture 属性正确", async () => {
    stubViewport(393);
    await renderDetail();

    const addBtn = document.querySelector<HTMLButtonElement>('[data-testid="mobile-attachment-add"]')!;
    expect(addBtn).not.toBeNull();
    await act(async () => addBtn.click());
    await settle();

    expect(document.querySelector('[data-testid="attachment-option-camera"]')?.textContent).toContain("拍照");
    expect(document.querySelector('[data-testid="attachment-option-gallery"]')?.textContent).toContain("相册");
    expect(document.querySelector('[data-testid="attachment-option-file"]')?.textContent).toContain("文件");

    const cameraInput = document.querySelector<HTMLInputElement>('[data-testid="attachment-input-camera"]')!;
    const galleryInput = document.querySelector<HTMLInputElement>('[data-testid="attachment-input-gallery"]')!;
    const fileInput = document.querySelector<HTMLInputElement>('[data-testid="attachment-input-file"]')!;

    expect(cameraInput.getAttribute("accept")).toBe("image/*");
    expect(cameraInput.getAttribute("capture")).toBe("environment");
    expect(galleryInput.getAttribute("accept")).toBe("image/*");
    expect(galleryInput.getAttribute("capture")).toBeNull();
    expect(fileInput.getAttribute("accept")).toBeNull();
    expect(fileInput.getAttribute("capture")).toBeNull();
  });

  it("底部固定操作栏「写评论」展开带 @ 与附件的输入框，贴着 --keyboard-inset", async () => {
    stubViewport(393);
    await renderDetail();

    const actionBar = document.querySelector<HTMLElement>('[data-testid="mobile-detail-action-bar"]')!;
    expect(actionBar.style.bottom).toBe("var(--keyboard-inset)");
    expect(document.querySelector('[data-testid="mobile-comment-composer"]')).toBeNull();

    // 展开评论框
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="mobile-write-comment"]')?.click());
    await settle();

    expect(document.querySelector('[data-testid="mobile-comment-composer"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="mobile-comment-attach"]')).not.toBeNull();
    const input = document.querySelector<HTMLTextAreaElement>("#comment-composer")!;
    expect(input.className).toContain("text-[16px]");

    // 点 @ 弹出成员列表并插入 @陈思远
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="mobile-comment-mention"]')?.click());
    await settle();
    const mentionList = document.querySelector('[data-testid="mobile-comment-mention-list"]')!;
    const aliceBtn = Array.from(mentionList.querySelectorAll<HTMLButtonElement>("button")).find((btn) =>
      btn.textContent?.includes("陈思远"),
    )!;
    await act(async () => aliceBtn.click());
    await settle();
    expect(input.value).toContain("@陈思远 ");
  });

  it("UI 走查：发表评论后把时间线末尾滚到眼前（新评论在页面下方）", async () => {
    stubViewport(393);
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { value: scrollIntoView, configurable: true, writable: true });
    try {
      await renderDetail();
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="mobile-write-comment"]')?.click());
      await settle();
      const input = document.querySelector<HTMLTextAreaElement>("#comment-composer")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(input, "手机上发的评论");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="mobile-comment-send"]')?.click());
      await settle(10);
      // 等时间线重取完、下一帧再滚。
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(apiMocks.createRequirementComment).toHaveBeenCalledWith(REQUIREMENT.id, { body: "手机上发的评论" });
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "end", behavior: "smooth" });
    } finally {
      delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it("电脑档保持原两栏详情布局，不渲染手机底部栏与属性摘要卡", async () => {
    stubViewport(1440, false);
    await renderDetail();

    expect(document.querySelector('[data-testid="mobile-properties-summary"]')).toBeNull();
    expect(document.querySelector('[data-testid="mobile-detail-action-bar"]')).toBeNull();
    expect(document.querySelector('[data-testid="mobile-attachment-add"]')).toBeNull();
    expect(document.querySelector('[data-testid="start-session"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="comment-composer"]')).not.toBeNull();
  });
});
