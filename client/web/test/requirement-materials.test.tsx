// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SessionContextDto } from "@suduo/client-contracts";
import type { RequirementActivityEntryDto } from "@suduo/cloud-contracts";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  getRequirement: vi.fn(),
  listRequirementAttachments: vi.fn(),
  listRequirementActivity: vi.fn(),
  markRequirementRead: vi.fn(),
  updateRequirement: vi.fn(),
  requirementAttachmentDownloadUrl: (id: string) => `/api/v2/attachments/${id}/content`,
  commentFileUrl: (id: string) => `/api/v2/comment-files/${id}/content`,
}));

vi.mock("../src/api/client.js", () => ({ api: apiMocks }));

import { RequirementMaterials, hasLinkedItem, requirementPageHref, type SessionContextState } from "../src/components/RequirementMaterials.js";
import { shownSidePanelTab } from "../src/components/ChangesPanel.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function settle(): Promise<void> {
  for (let index = 0; index < 6; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** 会话页在应用里有查询上下文；`withQuery: false` 模拟不包 QueryClientProvider 的外壳与测试。 */
async function render(element: ReactElement, { withQuery = true }: { withQuery?: boolean } = {}): Promise<HTMLDivElement> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root?.render(withQuery ? <QueryClientProvider client={client}>{element}</QueryClientProvider> : element));
  await settle();
  return container;
}

const UUID = "0f6b1b3e-0a6d-4c3e-9c2e-3a1c2b4d5e6f";
const LI_NA = { id: "u2", displayName: "李娜" };
const XIAO_SU = { id: "u1", displayName: "小苏" };

const requirementContext = (overrides: Partial<SessionContextDto> = {}): SessionContextDto => ({
  sessionId: "s1",
  kind: "requirement",
  contextMode: "tools",
  remoteProjectId: "proj-1",
  requirement: { remoteRequirementId: UUID, number: 7, title: "订单详情优化", startVersion: 2, startedAt: 1 },
  ...overrides,
});

const ready = (value: SessionContextDto): SessionContextState => ({ status: "ready", value });

const detail = (patch: Record<string, unknown> = {}) => ({
  id: UUID,
  projectId: "proj-1",
  number: 7,
  title: "订单详情优化（改）",
  summary: "## 目标\n\n订单详情页加上**物流进度**。",
  status: "in_development",
  assignee: XIAO_SU,
  priority: null,
  commentCount: 2,
  attachmentCount: 2,
  createdBy: LI_NA,
  updatedBy: XIAO_SU,
  createdAt: "2026-09-27T01:00:00Z",
  updatedAt: "2026-09-30T01:00:00Z",
  version: 4,
  ...patch,
});

function activity(patch: Partial<RequirementActivityEntryDto> & Pick<RequirementActivityEntryDto, "id" | "action" | "createdAt">): RequirementActivityEntryDto {
  return { requirementId: UUID, actor: LI_NA, resourceType: "requirement", resourceId: UUID, changes: [], comment: null, attachment: null, artifactVersion: null, ...patch };
}

beforeEach(() => {
  apiMocks.getRequirement.mockResolvedValue(detail());
  apiMocks.listRequirementAttachments.mockResolvedValue({
    items: [
      { id: "a2", requirementId: UUID, fileName: "原型.sketch", contentType: "application/octet-stream", sizeBytes: 2048, sha256: "y", uploadedBy: LI_NA, createdAt: "2026-09-29T01:00:00Z" },
      { id: "a1", requirementId: UUID, fileName: "需求问题截图.png", contentType: "image/png", sizeBytes: 921_600, sha256: "x", uploadedBy: LI_NA, createdAt: "2026-09-30T01:00:00Z" },
    ],
    requirementVersion: 4,
  });
  // 最新在前（与接口一致）。
  apiMocks.listRequirementActivity.mockResolvedValue({
    items: [
      activity({ id: "e3", action: "requirement.status_changed", createdAt: "2026-09-30T02:00:00Z", changes: [{ field: "status", from: "ready_for_development", to: "in_development" }] }),
      activity({ id: "e2", action: "comment.created", resourceType: "comment", resourceId: "c2", createdAt: "2026-09-30T01:00:00Z", comment: { id: "c2", body: "第二条评论：删除后要补位" } }),
      activity({ id: "e1", action: "comment.created", resourceType: "comment", resourceId: "c1", createdAt: "2026-09-29T01:00:00Z", comment: { id: "c1", body: "第一条评论" } }),
    ],
    nextCursor: null,
  });
  apiMocks.markRequirementRead.mockResolvedValue(undefined);
  apiMocks.updateRequirement.mockImplementation((_id: string, patch: Record<string, unknown>) => Promise.resolve(detail({ ...patch, version: 5 })));
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

const q = (node: ParentNode, testId: string) => node.querySelector<HTMLElement>(`[data-testid='${testId}']`);
const qa = (node: ParentNode, testId: string) => [...node.querySelectorAll<HTMLElement>(`[data-testid='${testId}']`)];

describe("会话右栏「需求」标签：SuDuo 需求的完整内容（会话右栏需求完整内容 4.1）", () => {
  it("头部编号、状态、↻、在需求页打开；标题、版本、负责人、描述全文、附件；不出现「拉取」「已观测」", async () => {
    const onNavigate = vi.fn();
    const node = await render(<RequirementMaterials context={ready(requirementContext())} onRetryContext={vi.fn()} onNavigate={onNavigate} />);
    expect(apiMocks.getRequirement).toHaveBeenCalledWith(UUID, expect.anything());
    expect(apiMocks.listRequirementAttachments).toHaveBeenCalledWith(UUID);
    expect(q(node, "requirement-materials")?.dataset["source"]).toBe("suduo");
    expect(node.textContent).toContain("REQ-7");
    expect(q(node, "requirement-material-title")?.textContent).toBe("订单详情优化（改）");
    expect(q(node, "requirement-material-status")?.textContent).toBe("开发中");
    expect(q(node, "requirement-material-version")?.textContent).toContain("开工时第 2 版，现在第 4 版");
    expect(q(node, "requirement-material-version")?.textContent).toContain("开工后需求改过");
    expect(q(node, "requirement-material-properties")?.textContent).toContain("小苏");
    expect(q(node, "requirement-material-properties")?.textContent).toContain("李娜");
    // 描述按 Markdown 显示全文。
    const description = q(node, "requirement-material-description");
    expect(description?.querySelector("h2")?.textContent).toBe("目标");
    expect(description?.querySelector("strong")?.textContent).toBe("物流进度");
    const rows = qa(node, "requirement-material-attachment");
    expect(rows).toHaveLength(2);
    // 最新在前（需求服务给的是升序）。图片可在线看：点名字在新标签页打开 inline 地址；其它类型点名字下载。
    const image = rows[0]?.querySelector("a");
    expect(image?.getAttribute("href")).toBe("/api/v2/attachments/a1/content?disposition=inline");
    expect(image?.getAttribute("target")).toBe("_blank");
    const other = rows[1]?.querySelector("a");
    expect(other?.getAttribute("href")).toBe("/api/v2/attachments/a2/content");
    expect(other?.hasAttribute("download")).toBe(true);
    expect(rows[0]?.textContent).toContain("900 KB");
    expect(node.textContent).not.toMatch(/拉取|已观测|UUID/);
    expect(node.textContent).not.toContain(UUID);

    const open = q(node, "requirement-material-open") as HTMLAnchorElement | null;
    expect(open?.getAttribute("href")).toBe("/p/proj-1/requirements/7");
    expect(open?.getAttribute("aria-label")).toBe("在需求页打开");
    await act(async () => open?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })));
    expect(onNavigate).toHaveBeenCalledWith("/p/proj-1/requirements/7");
  });

  it("活动：同需求页的时间线，从早到晚，评论全文；可只看评论；显示出来的最新评论记为已读；没有评论框", async () => {
    const node = await render(<RequirementMaterials context={ready(requirementContext())} onRetryContext={vi.fn()} onNavigate={vi.fn()} />);
    const comments = qa(node, "activity-comment");
    expect(comments.map((item) => item.textContent?.includes("第一条评论"))).toEqual([true, false]);
    expect(comments[1]?.textContent).toContain("第二条评论：删除后要补位");
    expect(node.textContent).toContain("评论 2");
    expect(apiMocks.markRequirementRead).toHaveBeenCalledWith(UUID, { upTo: "2026-09-30T01:00:00Z" });
    expect(node.querySelector("textarea")).toBeNull();
    const onlyComments = [...node.querySelectorAll<HTMLElement>("[role='radio']")].find((item) => item.textContent === "评论 2");
    expect(onlyComments).toBeDefined();
    await act(async () => onlyComments?.click());
    expect(qa(node, "activity-comment")).toHaveLength(2);
  });

  it("右栏只看：评论里的文件不给「存为附件」", async () => {
    apiMocks.listRequirementActivity.mockResolvedValue({
      items: [
        activity({
          id: "e9",
          action: "comment.created",
          resourceType: "comment",
          resourceId: "c9",
          createdAt: "2026-09-30T03:00:00Z",
          comment: {
            id: "c9",
            body: "日志见附件",
            files: [{ id: "f1", requirementId: UUID, commentId: "c9", fileName: "error.log", contentType: "text/plain", kind: "file", sizeBytes: 120, sha256: "z", uploadedBy: LI_NA, createdAt: "2026-09-30T03:00:00Z" }],
          },
        }),
      ],
      nextCursor: null,
    });
    const node = await render(<RequirementMaterials context={ready(requirementContext())} onRetryContext={vi.fn()} onNavigate={vi.fn()} />);
    expect(q(node, "comment-files")?.textContent).toContain("error.log");
    expect(node.textContent).not.toContain("存为附件");
  });

  it("活动区滚进可视区域后才记已读（独立复核 L4）", async () => {
    const observers: Array<{ callback: (entries: Array<{ isIntersecting: boolean }>) => void }> = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(readonly callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
          observers.push(this);
        }
        observe() {}
        disconnect() {}
      },
    );
    try {
      await render(<RequirementMaterials context={ready(requirementContext())} onRetryContext={vi.fn()} onNavigate={vi.fn()} />);
      expect(qa(container!, "activity-comment")).toHaveLength(2);
      expect(apiMocks.markRequirementRead).not.toHaveBeenCalled();
      await act(async () => observers.at(-1)?.callback([{ isIntersecting: true }]));
      await settle();
      expect(apiMocks.markRequirementRead).toHaveBeenCalledWith(UUID, { upTo: "2026-09-30T01:00:00Z" });
    } finally {
      vi.stubGlobal("IntersectionObserver", undefined);
    }
  });

  it("状态在头部下拉里改（同速览的写法）", async () => {
    const node = await render(<RequirementMaterials context={ready(requirementContext())} onRetryContext={vi.fn()} onNavigate={vi.fn()} />);
    const trigger = q(node, "requirement-material-status")?.querySelector("button");
    await act(async () => trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await settle();
    const item = [...document.querySelectorAll<HTMLElement>("[role='menuitem']")].find((element) => element.textContent?.includes("测试中"));
    expect(item).toBeDefined();
    await act(async () => item?.click());
    await settle();
    expect(apiMocks.updateRequirement).toHaveBeenCalledWith(UUID, { status: "in_testing" });
    expect(q(node, "requirement-material-status")?.textContent).toBe("测试中");
  });

  it("没有描述：说明并给「去补充」（去需求页）", async () => {
    apiMocks.getRequirement.mockResolvedValue(detail({ summary: "  " }));
    const onNavigate = vi.fn();
    const node = await render(<RequirementMaterials context={ready(requirementContext())} onRetryContext={vi.fn()} onNavigate={onNavigate} />);
    const empty = q(node, "requirement-material-description");
    expect(empty?.dataset["empty"]).toBe("true");
    expect(empty?.textContent).toContain("还没有描述。");
    await act(async () => empty?.querySelector("a")?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })));
    expect(onNavigate).toHaveBeenCalledWith("/p/proj-1/requirements/7");
  });

  it("↻ 把这条需求的详情、附件、活动都重读一遍", async () => {
    const node = await render(<RequirementMaterials context={ready(requirementContext())} onRetryContext={vi.fn()} onNavigate={vi.fn()} />);
    expect(apiMocks.getRequirement).toHaveBeenCalledTimes(1);
    apiMocks.getRequirement.mockResolvedValue(detail({ title: "订单详情优化（又改）", version: 5 }));
    await act(async () => q(node, "requirement-panel-refresh")?.click());
    await settle();
    expect(apiMocks.getRequirement).toHaveBeenCalledTimes(2);
    expect(apiMocks.listRequirementAttachments).toHaveBeenCalledTimes(2);
    expect(apiMocks.listRequirementActivity).toHaveBeenCalledTimes(2);
    expect(q(node, "requirement-material-title")?.textContent).toBe("订单详情优化（又改）");
    expect(q(node, "requirement-material-version")?.textContent).toContain("现在第 5 版");
  });

  it("读到过、↻ 重读失败：照旧显示上次读到的，并说「重新读取失败」、可重试（独立复核 M1）", async () => {
    const node = await render(<RequirementMaterials context={ready(requirementContext())} onRetryContext={vi.fn()} onNavigate={vi.fn()} />);
    apiMocks.getRequirement.mockRejectedValue(new Error("需求服务连不上"));
    apiMocks.listRequirementAttachments.mockRejectedValue(new Error("需求服务连不上"));
    await act(async () => q(node, "requirement-panel-refresh")?.click());
    await settle();
    expect(q(node, "requirement-material-title")?.textContent).toBe("订单详情优化（改）");
    expect(node.querySelector("[data-part='detail']")?.textContent).toContain("重新读取失败，显示的是上次读到的内容：需求服务连不上");
    expect(node.querySelector("[data-part='attachments']")?.textContent).toContain("重新读取失败");
    expect(qa(node, "requirement-material-attachment")).toHaveLength(2);
    apiMocks.getRequirement.mockResolvedValue(detail({ title: "订单详情优化（恢复）" }));
    const retry = [...(node.querySelector("[data-part='detail']")?.querySelectorAll("button") ?? [])].find((button) => button.textContent?.includes("重试"));
    await act(async () => retry?.click());
    await settle();
    expect(q(node, "requirement-material-title")?.textContent).toBe("订单详情优化（恢复）");
    expect(node.querySelector("[data-part='detail']")).toBeNull();
  });

  it("附件查询失败：说「查不到：原因」并可重试，不说「没有附件」", async () => {
    apiMocks.listRequirementAttachments.mockRejectedValueOnce(new Error("需求服务连不上"));
    const node = await render(<RequirementMaterials context={ready(requirementContext())} onRetryContext={vi.fn()} onNavigate={vi.fn()} />);
    const error = node.querySelector<HTMLElement>("[data-testid='requirement-material-error'][data-part='attachments']");
    expect(error?.textContent).toContain("查不到附件：");
    expect(node.textContent).not.toContain("没有附件");
    const retry = [...(error?.querySelectorAll("button") ?? [])].find((button) => button.textContent?.includes("重试"));
    await act(async () => retry?.click());
    await settle();
    expect(apiMocks.listRequirementAttachments).toHaveBeenCalledTimes(2);
    expect(qa(node, "requirement-material-attachment")).toHaveLength(2);
  });

  it("需求详情查不到：版本写「查不到」并给重试，标题退回会话记下的标题", async () => {
    apiMocks.getRequirement.mockRejectedValueOnce(new Error("登录过期"));
    const node = await render(<RequirementMaterials context={ready(requirementContext())} onRetryContext={vi.fn()} onNavigate={vi.fn()} />);
    expect(q(node, "requirement-material-title")?.textContent).toBe("订单详情优化");
    expect(q(node, "requirement-material-version")?.textContent).toContain("现在的版本查不到");
    expect(node.querySelector("[data-testid='requirement-material-error'][data-part='detail']")?.textContent).toContain("查不到需求详情：");
    expect(q(node, "requirement-material-status")).toBeNull();
    const retry = [...(node.querySelector("[data-part='detail']")?.querySelectorAll("button") ?? [])].find((button) => button.textContent?.includes("重试"));
    await act(async () => retry?.click());
    await settle();
    expect(q(node, "requirement-material-title")?.textContent).toBe("订单详情优化（改）");
  });

  it("附件确实为空：说「这条需求没有附件」", async () => {
    apiMocks.listRequirementAttachments.mockResolvedValueOnce({ items: [], requirementVersion: 4 });
    const node = await render(<RequirementMaterials context={ready(requirementContext())} onRetryContext={vi.fn()} onNavigate={vi.fn()} />);
    expect(node.textContent).toContain("这条需求没有附件");
  });

  it("没有查询上下文（部分外壳与测试）：只显示会话记下的编号、标题与打开入口，不去读", async () => {
    const onNavigate = vi.fn();
    const node = await render(<RequirementMaterials context={ready(requirementContext())} onRetryContext={vi.fn()} onNavigate={onNavigate} />, { withQuery: false });
    expect(node.textContent).toContain("REQ-7");
    expect(q(node, "requirement-material-title")?.textContent).toBe("订单详情优化");
    expect(apiMocks.getRequirement).not.toHaveBeenCalled();
    await act(async () => q(node, "requirement-material-open")?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })));
    expect(onNavigate).toHaveBeenCalledWith("/p/proj-1/requirements/7");
  });

  it("会话上下文三态：读取中 / 查不到（可重试）/ 未关联需求", async () => {
    const onRetry = vi.fn();
    const loading = await render(<RequirementMaterials context={{ status: "loading" }} onRetryContext={onRetry} onNavigate={vi.fn()} />, { withQuery: false });
    expect(loading.textContent).toContain("正在读取关联需求");
    await act(async () => root?.render(<RequirementMaterials context={{ status: "error", message: "本机服务没响应" }} onRetryContext={onRetry} onNavigate={vi.fn()} />));
    expect(container?.textContent).toContain("查不到关联需求：本机服务没响应");
    expect(container?.textContent).not.toContain("未关联");
    const retry = [...(container?.querySelectorAll("button") ?? [])].find((button) => button.textContent?.includes("重试"));
    await act(async () => retry?.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
    await act(async () =>
      root?.render(
        <RequirementMaterials
          context={ready({ sessionId: "s1", kind: "project", contextMode: null, remoteProjectId: "proj-1", requirement: null })}
          onRetryContext={onRetry}
          onNavigate={vi.fn()}
        />,
      ),
    );
    expect(q(container as HTMLElement, "requirement-materials")?.getAttribute("data-linked")).toBe("false");
    expect(container?.textContent).toContain("项目会话");
    expect(apiMocks.getRequirement).not.toHaveBeenCalled();
  });
});

describe("需求页地址", () => {
  it("有编号用编号；没有编号用需求 ID；没有远程项目时不给链接", () => {
    expect(requirementPageHref(requirementContext())).toBe("/p/proj-1/requirements/7");
    expect(
      requirementPageHref(requirementContext({ requirement: { remoteRequirementId: UUID, number: null, title: null, startVersion: 1, startedAt: 1 } })),
    ).toBe(`/p/proj-1/requirements/${UUID}`);
    expect(requirementPageHref(requirementContext({ remoteProjectId: null }))).toBeNull();
  });
});

describe("右栏标签记忆（会话右栏需求完整内容 4.4）", () => {
  const project: SessionContextDto = { sessionId: "s1", kind: "project", contextMode: "tools", remoteProjectId: "proj-1", requirement: null };
  const external: SessionContextDto = {
    sessionId: "s1",
    kind: "external",
    contextMode: "tools",
    remoteProjectId: "proj-1",
    requirement: null,
    externalItem: { externalItemId: "item-1", number: 12, title: "注册流程简化", site: "lark", baseToken: "b", tableId: "t", recordId: "rec1" },
  };

  it("关联了需求或 Lark 行才算有内容", () => {
    expect(hasLinkedItem(requirementContext())).toBe(true);
    expect(hasLinkedItem(external)).toBe(true);
    expect(hasLinkedItem(project)).toBe(false);
    expect(hasLinkedItem({ ...external, remoteProjectId: null })).toBe(false);
  });

  it("记的「需求」在没有关联的会话里默认显示「改动」，还不知道时照常显示", () => {
    expect(shownSidePanelTab("requirement", true)).toBe("requirement");
    expect(shownSidePanelTab("requirement", false)).toBe("changes");
    expect(shownSidePanelTab("requirement", null)).toBe("requirement");
    expect(shownSidePanelTab("env", false)).toBe("env");
    expect(shownSidePanelTab("files", true)).toBe("files");
  });
});
