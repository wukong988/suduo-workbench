// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalDto, RequirementCreatePreviewDto } from "@suduo/client-contracts";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
  Toaster: () => null,
}));

const { ApprovalDock } = await import("../src/features/sessions/ApprovalDock.js");
const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
const { applyLocalePreference } = await import("../src/i18n/locale.js");
const { messagesFor } = await import("../src/i18n/messages/index.js");

/**
 * 建需求的确认卡（会话里查需求与建需求 4.3）：标题、项目与创建人、字段表、同名提示、描述截断、原始参数收起、三个按钮；
 * 卡上没带预览时按原始参数列出；英文界面没有中文的框架文字；时间线有两个工具的动作名。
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
let root: Root | null = null;
let host: HTMLDivElement | null = null;

const $ = (testid: string) => document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>("footer button")].map((element) => element.textContent?.trim());
const rows = () => [...document.querySelectorAll('[data-testid="requirement-create-row"]')].map((row) => row.textContent);

const preview: RequirementCreatePreviewDto = {
  project: { name: "电商后台" },
  title: "清理过期优惠券",
  summary: "需要人工逐个确认后才能处理",
  status: "draft",
  priority: "high",
  assignee: null,
  creator: { name: "小苏" },
  sameTitle: [{ number: 31, title: "清理过期优惠券" }],
};

function card(change: RequirementCreatePreviewDto | undefined, args: Record<string, unknown> = { title: "清理过期优惠券" }): ApprovalDto {
  return {
    id: "ap-req",
    sessionId: "s1",
    threadRef: { runtimeId: "codex", runtimeKind: "codex", threadId: "t" },
    turnRef: null,
    kind: "other",
    status: "pending",
    decision: null,
    request: {
      nativeMethod: "mcpServer/elicitation/request",
      subject: "tool",
      options: [{ id: "accept", decision: "accept" }, { id: "acceptForSession", decision: "acceptForSession" }, { id: "decline", decision: "decline" }],
      request: { tool: "requirement_create" },
      toolCall: {
        tool: "requirement_create",
        upstreamTool: null,
        source: { kind: "suduo" },
        risk: "write",
        arguments: args,
        agentId: "codex",
        agentName: "Codex",
        channel: "agent",
        expiresAt: null,
        ...(change === undefined ? {} : { requirementCreate: change }),
      },
    },
    requestedAt: 1,
    decidedAt: null,
    version: 1,
  } as unknown as ApprovalDto;
}

async function renderReady(approval: ApprovalDto, onDecide = vi.fn().mockResolvedValue(undefined)) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<TooltipProvider><ApprovalDock approvals={[approval]} onDecide={onDecide} /></TooltipProvider>));
  // 确认卡出现 400 毫秒后才能点（防连击）。
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 450));
  });
  return { onDecide };
}

beforeEach(() => {
  applyLocalePreference("zh-CN");
});

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("建需求的确认卡", () => {
  it("标题、项目与创建人、字段表、同名提示；原始参数收起；三个按钮，同意交给审批", async () => {
    const { onDecide } = await renderReady(card(preview));
    expect($("approval-card")?.dataset["variant"]).toBe("requirement-create");
    expect($("tool-call-title")?.textContent).toBe("Codex 想在 SuDuo 需求看板新建需求");
    expect($("requirement-create-target")?.textContent).toBe("项目 电商后台 · 以 小苏 的身份创建");
    expect(rows()).toEqual(["标题清理过期优惠券", "状态草稿", "优先级高", "负责人未指派", "描述需要人工逐个确认后才能处理"]);
    expect($("requirement-create-same-title")?.textContent).toBe("项目里已有标题相同的需求：REQ-31「清理过期优惠券」");
    expect($("requirement-create-preview-note")).toBeNull();
    expect($("tool-call-params")).toBeNull();
    await act(async () => $("requirement-create-raw-toggle")?.click());
    expect($("tool-call-params")?.textContent).toContain('"title": "清理过期优惠券"');
    expect(buttons()).toEqual(["拒绝", "完全同意", "同意"]);
    await act(async () => $("approval-accept")?.click());
    expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ id: "ap-req" }), "accept", "accept");
  });

  it("没有同名、描述为空、负责人与优先级；描述太长写明只显示前 N 字；同名没查成写明", async () => {
    await renderReady(
      card({ ...preview, summary: "长".repeat(2000), summaryClipped: true, priority: null, assignee: { name: "陈思远" }, status: "on_hold", sameTitle: [], sameTitleUnchecked: true }),
    );
    expect(rows().slice(1, 4)).toEqual(["状态暂缓", "优先级无优先级", "负责人陈思远"]);
    expect($("requirement-create-same-title")).toBeNull();
    expect($("requirement-create-clipped")?.textContent).toBe("描述较长，只显示前 2000 字；新建时照完整内容。");
    expect($("requirement-create-preview-note")?.textContent).toBe("没能查全项目里有没有同名需求，请留意是否重复。");
  });

  it("卡上没带预览（出卡前的补充失败）：按原始参数列出，不写项目与创建人，写明没拿到预览", async () => {
    await renderReady(card(undefined, { title: "订单导出", summary: "", priority: "low", assignee: "me" }));
    expect($("approval-card")?.dataset["variant"]).toBe("requirement-create");
    expect($("requirement-create-target")).toBeNull();
    expect(rows()).toEqual(["标题订单导出", "状态草稿", "优先级低", "负责人你自己", "描述（空）"]);
    expect($("requirement-create-preview-note")?.textContent).toBe("没拿到预览，下面按原始参数列出要新建的内容。");
    expect(buttons()).toEqual(["拒绝", "完全同意", "同意"]);
  });

  it("英文界面：没有中文的框架文字", async () => {
    applyLocalePreference("en");
    await renderReady(card({ ...preview, project: { name: "Shop" }, creator: { name: "Sue" }, title: "Clean up coupons", summary: "", sameTitle: [{ number: 31, title: "Clean up coupons" }] }));
    expect($("tool-call-title")?.textContent).toBe("Codex wants to create a requirement on the SuDuo board");
    expect($("requirement-create-target")?.textContent).toBe("Project Shop · Created as Sue");
    expect($("requirement-create-same-title")?.textContent).toBe("The project already has a requirement with the same title: REQ-31 “Clean up coupons”");
    const framework = [...document.querySelectorAll("th[scope='row'], footer")].map((element) => element.textContent ?? "").join(" ");
    expect(CJK.test(framework)).toBe(false);
    expect(buttons()).toEqual(["Decline", "Approve all", "Approve"]);
  });

  it("时间线有两个工具的动作名（中英）", () => {
    expect(messagesFor("zh-CN").timeline.suDuoTool.labels.suduo_requirement_list).toBe("查需求列表");
    expect(messagesFor("zh-CN").timeline.suDuoTool.labels.suduo_requirement_create).toBe("新建需求");
    expect(messagesFor("en").timeline.suDuoTool.labels.suduo_requirement_create).toBe("Create requirement");
  });
});
