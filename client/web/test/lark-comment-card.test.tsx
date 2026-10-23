// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalDto, LarkCommentPreviewDto } from "@suduo/client-contracts";
import { toolCallConfirmationOf } from "@suduo/client-contracts";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
  Toaster: () => null,
}));

const { ApprovalDock, larkChangeOf, larkCommentOf } = await import("../src/features/sessions/ApprovalDock.js");
const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
const { applyLocalePreference } = await import("../src/i18n/locale.js");
const { messagesFor } = await import("../src/i18n/messages/index.js");

/**
 * Lark 发评论的确认卡（Lark 行评论需求 4.2）：标题分发评论 / 回复、哪一行与以谁的身份、被回复评论的引用、正文、三个按钮；
 * 卡上没带预览时按原始参数列出（不当成改行的卡）；英文界面没有中文的框架文字；时间线有两个工具的动作名。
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

const preview: LarkCommentPreviewDto = {
  record: { recordId: "rec1", title: "订单导出改异步", code: "LK-3" },
  replyTo: { commentId: "c2", author: "测试", createdAt: new Date(Date.now() - 3_600_000).toISOString(), excerpt: "导出 10 万行超时" },
  text: "已改为分批导出，请复测",
  identity: { name: "小苏" },
};

function card(comment: LarkCommentPreviewDto | undefined, args: Record<string, unknown> = { text: "已改为分批导出，请复测", reply_to: "c2" }): ApprovalDto {
  return {
    id: "ap-comment",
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
      request: { tool: "lark_comment_create" },
      toolCall: {
        tool: "lark_comment_create",
        upstreamTool: null,
        source: { kind: "suduo" },
        risk: "write",
        arguments: args,
        agentId: "codex",
        agentName: "Codex",
        channel: "agent",
        expiresAt: null,
        ...(comment === undefined ? {} : { larkComment: comment }),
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

describe("Lark 发评论的确认卡", () => {
  it("回复：标题、哪一行与以谁的身份、被回复评论的引用、正文；三个按钮，同意交给审批", async () => {
    const { onDecide } = await renderReady(card(preview));
    expect($("approval-card")?.dataset["variant"]).toBe("lark-comment");
    expect($("tool-call-title")?.textContent).toBe("Codex 想在 Lark 里回复评论");
    expect($("lark-comment-target")?.textContent).toBe("订单导出改异步（LK-3） · 以 小苏 的 Lark 身份发出");
    expect($("lark-comment-reply-to")?.textContent).toContain("回复 测试 · ");
    expect($("lark-comment-reply-to")?.textContent).toContain("导出 10 万行超时");
    expect($("lark-comment-text")?.textContent).toBe("已改为分批导出，请复测");
    expect(buttons()).toEqual(["拒绝", "完全同意", "同意"]);
    await act(async () => $("approval-accept")?.click());
    expect(onDecide).toHaveBeenCalled();
  });

  it("发新评论：写「发一条新评论」；被回复的评论读不到时写明", async () => {
    await renderReady(card({ ...preview, replyTo: null }, { text: "好" }));
    expect($("tool-call-title")?.textContent).toBe("Codex 想在 Lark 里发评论");
    expect($("lark-comment-new")?.textContent).toBe("发一条新评论");
    await act(async () => root?.unmount());
    host?.remove();
    await renderReady(card({ ...preview, replyTo: { commentId: "c2", author: null, createdAt: null, excerpt: "", unreadable: true } }));
    expect($("lark-comment-reply-to")?.textContent).toContain("读不到被回复的这条评论的内容");
  });

  it("回复别的行上的评论、认不出在哪一行、没授予「添加评论」：卡上告知，照样能同意", async () => {
    await renderReady(card({ ...preview, replyTo: { ...preview.replyTo!, location: "other", otherRecordId: "rec2" }, scopeMissing: true }));
    expect($("lark-comment-location")?.textContent).toBe("这条评论不在这一行上（在 rec2 上），回复会出现在那一行的评论下面");
    expect($("lark-comment-scope")?.textContent).toContain("没有授予「添加评论」");
    expect(buttons()).toEqual(["拒绝", "完全同意", "同意"]);
    await act(async () => root?.unmount());
    host?.remove();
    await renderReady(card({ ...preview, replyTo: { ...preview.replyTo!, location: "unknown" } }));
    expect($("lark-comment-location")?.textContent).toBe("没法确认这条评论在哪一行，回复会出现在它所在的那一行");
    expect($("lark-comment-scope")).toBeNull();
  });

  it("卡上没带预览：按原始参数列出，不当成改行的卡", () => {
    const toolCall = toolCallConfirmationOf(card(undefined).request)!;
    expect(larkChangeOf(toolCall)).toBeNull();
    expect(larkCommentOf(toolCall)).toEqual({
      preview: {
        record: { recordId: "", title: "", code: null },
        replyTo: { commentId: "c2", author: null, createdAt: null, excerpt: "", unreadable: true },
        text: "已改为分批导出，请复测",
        identity: null,
      },
      missing: true,
    });
    // 预览经契约解析后原样保留。
    expect(toolCallConfirmationOf(card(preview).request)?.larkComment).toEqual(preview);
  });

  it("英文界面：框架文字没有中文；时间线有两个工具的动作名", async () => {
    applyLocalePreference("en");
    await renderReady(card({ ...preview, record: { recordId: "rec1", title: "Export", code: "LK-3" }, text: "Done", identity: { name: "Sue" }, replyTo: null }, { text: "Done" }));
    expect($("tool-call-title")?.textContent).toBe("Codex wants to post a comment in Lark");
    expect(document.body.textContent ?? "").not.toMatch(CJK);
    const timeline = messagesFor("en").timeline;
    expect(JSON.stringify(timeline)).toContain("Read a Lark row's comments");
    expect(messagesFor("zh-CN").timeline).toBeDefined();
  });
});
