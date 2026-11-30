// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DelegationDto, EventEnvelope, JsonValue, ReviewDto } from "@suduo/client-contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { lastManualUserText, projectEvents } from "../src/event-projection/reducer.js";
import { ConversationStream } from "../src/features/sessions/stream/ConversationStream.js";
import { parseBriefMeta } from "../src/features/sessions/stream/NoticeMessage.js";
import { ShareContext } from "../src/features/collab/share-context.js";
import { applyLocalePreference } from "../src/i18n/locale.js";
import { messagesFor } from "../src/i18n/messages/index.js";

/** SuDuo 代发消息的展示（R1 / R3 / R4 / R5）：投影、一行事件与跳卡/展开、长消息折叠、派工单与评审说明卡片、上翻跳过。 */

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, params, children, ...rest }: { to: string; params?: Record<string, string>; children?: ReactNode } & Record<string, unknown>) => {
    const href = Object.entries(params ?? {}).reduce((path, [key, value]) => path.replace(`$${key}`, value), to);
    return (
      <a href={href} {...(rest as object)}>
        {children}
      </a>
    );
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function event(seq: number, type: string, payload: JsonValue, turnId: string | null = null): EventEnvelope<string, JsonValue> {
  return {
    schemaVersion: 1,
    seq,
    eventId: `e${String(seq)}`,
    sessionId: "s1",
    source: "test",
    type,
    payload,
    threadRef: null,
    turnRef: turnId === null ? null : { threadId: "t", turnId },
    ts: 1_700_000_000_000 + seq * 1_000,
  };
}

function submitted(seq: number, text: string, notice?: JsonValue): EventEnvelope<string, JsonValue> {
  return event(seq, "message.submitted", {
    clientTurnId: `c${String(seq)}`,
    content: [{ type: "text", text }],
    ...(notice === undefined ? {} : { notice }),
  });
}

function delegation(patch: Partial<DelegationDto> = {}): DelegationDto {
  return {
    id: "d1",
    parentSessionId: "s1",
    childSessionId: "child-1",
    childTitle: "补成员栏单测",
    agentId: "agy",
    agentName: "agy",
    task: "前端修改，interface 仓库",
    origin: "agent",
    status: "completed",
    autoHandback: true,
    delivered: true,
    pendingApprovals: 0,
    stalled: null,
    result: {
      finalMessage: "已完成",
      changedFiles: [{ path: "src/a.ts", kind: "update" }],
      additions: 243,
      deletions: 156,
    },
    error: null,
    createdAt: 1,
    updatedAt: 2,
    finishedAt: 2,
    brief: null,
    notice: [],
    modelKey: "gemini-2.5",
    submission: null,
    facts: {
      files: [
        { path: "src/a.ts", kind: "update", additions: 100, deletions: 50, outOfScope: false, dependency: false },
        { path: "src/b.ts", kind: "update", additions: 80, deletions: 60, outOfScope: false, dependency: false },
        { path: "src/c.ts", kind: "add", additions: 40, deletions: 0, outOfScope: false, dependency: false },
        { path: "src/d.ts", kind: "update", additions: 23, deletions: 46, outOfScope: false, dependency: false },
      ],
      additions: 243,
      deletions: 156,
      scopeChecked: true,
      outOfScope: 0,
      newFiles: 1,
      dependencyChanged: false,
      commands: [{ command: "pnpm test", result: "passed", exitCode: 0 }],
      structuredSubmission: true,
      mismatches: [],
    },
    verdict: null,
    verdictBy: null,
    verdictAt: null,
    verdictNote: null,
    issues: [],
    reworkRounds: 0,
    redoOf: null,
    ...patch,
  };
}

function review(patch: Partial<ReviewDto> = {}): ReviewDto {
  return {
    id: "r1",
    targetSessionId: "s1",
    reviewerSessionId: "rev-1",
    reviewerDeleted: false,
    agentId: "agy",
    agentName: "Antigravity CLI",
    origin: "agent",
    focus: ["correctness", "tests"],
    note: null,
    status: "submitted",
    findings: [
      { id: "f1", severity: "high", file: "src/a.ts", line: 10, title: "空指针", detail: "可能为空", suggestion: null },
      { id: "f2", severity: "medium", file: "src/b.ts", line: 20, title: "漏测边界", detail: "缺边界用例", suggestion: null },
      { id: "f3", severity: "low", file: null, line: null, title: "命名", detail: "可更直白", suggestion: null },
    ],
    summary: "整体清晰",
    finalMessage: null,
    appliedFindingIds: [],
    error: null,
    stalled: null,
    delegationId: null,
    createdAt: 1,
    updatedAt: 2,
    finishedAt: 2,
    ...patch,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function renderStream(
  events: EventEnvelope<string, JsonValue>[],
  options: { leadAgentName?: string | null; delegatedFromAgent?: string | null; locale?: "zh-CN" | "en" } = {},
) {
  const locale = options.locale ?? "zh-CN";
  applyLocalePreference(locale);
  const projection = projectEvents(events, messagesFor(locale));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root?.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <ShareContext.Provider value={{ canPublish: false, openDraft: vi.fn() }}>
            <ConversationStream
              timeline={projection.timeline}
              historyLoading={false}
              now={1_700_000_010_000}
              actions={{}}
              empty={null}
              leadAgentName={options.leadAgentName ?? null}
              delegatedFromAgent={options.delegatedFromAgent ?? null}
            />
          </ShareContext.Provider>
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  return { container, projection };
}

beforeEach(() => {
  applyLocalePreference("zh-CN");
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  applyLocalePreference("system");
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("事件投影与上翻上一条", () => {
  it("有效 notice 写进 ConversationMessage 和时间线 user 条目；不认识的 kind 当作没有；老消息保持 undefined", () => {
    const projection = projectEvents([
      submitted(1, "老消息"),
      submitted(2, "未知类型", { kind: "not_a_real_kind", label: "x" }),
      submitted(3, "委派交回", { kind: "delegation_result", delegationId: "d1", label: "前端修改" }),
      submitted(4, "派工单", { kind: "delegation_message", delegationId: "d1", first: true, label: "实现展示" }),
    ]);

    expect(projection.messages[0]?.notice).toBeUndefined();
    expect(projection.messages[1]?.notice).toBeUndefined();
    expect(projection.messages[2]?.notice).toEqual({
      kind: "delegation_result",
      delegationId: "d1",
      label: "前端修改",
    });
    expect(projection.messages[3]?.notice).toEqual({
      kind: "delegation_message",
      delegationId: "d1",
      first: true,
      label: "实现展示",
    });

    const userTimeline = projection.timeline.filter((entry) => entry.kind === "user");
    expect(userTimeline).toHaveLength(4);
    expect(userTimeline[2]?.kind === "user" ? userTimeline[2].message.notice?.kind : null).toBe("delegation_result");
    expect(userTimeline[3]?.kind === "user" ? userTimeline[3].message.notice?.first : null).toBe(true);
  });

  it("lastManualUserText 跳过所有带 notice 的代发消息，只返回人手打的最近一条", () => {
    const projection = projectEvents([
      submitted(1, "第一条人打的话"),
      submitted(2, "第二条人打的话"),
      submitted(3, "委派结果原文", { kind: "delegation_result", delegationId: "d1" }),
      submitted(4, "验收提醒原文", { kind: "verdict_reminder", delegationId: "d1" }),
      submitted(5, "应用评审意见", { kind: "review_apply", reviewId: "r1", label: "交回 2 条评审意见" }),
    ]);
    expect(lastManualUserText(projection.messages)).toBe("第二条人打的话");

    const onlyNotices = projectEvents([
      submitted(1, "派工单", { kind: "delegation_message", delegationId: "d1", first: true }),
      submitted(2, "返工意见", { kind: "delegation_message", delegationId: "d1" }),
    ]);
    expect(lastManualUserText(onlyNotices.messages)).toBeNull();
  });

  it("parseBriefMeta 能从派工单中认出中英文任务类型与验收标准条数，认不出时返回空", () => {
    const zh = [
      "实现前端展示",
      "",
      "任务类型：界面",
      "",
      "验收标准（交回时逐条答复）：",
      "1. 一行事件",
      "2. 长消息折叠",
      "3. 派工单卡片",
    ].join("\n");
    expect(parseBriefMeta(zh)).toEqual({ taskType: "界面", criteriaCount: 3 });

    const en = [
      "Build stream row",
      "",
      "Task type: UI",
      "",
      "Acceptance criteria (answer each one when you submit):",
      "1. Event row",
      "2. Fold long bubbles",
    ].join("\n");
    expect(parseBriefMeta(en)).toEqual({ taskType: "UI", criteriaCount: 2 });

    expect(parseBriefMeta("只有一句普通任务说明")).toEqual({ taskType: null, criteriaCount: 0 });
  });
});

describe("R3：系统自动消息显示成一行事件", () => {
  it("delegation_result、verdict_reminder、review_result 均渲染成事件行，不出现 UserBubble", async () => {
    const d = delegation();
    const r = review();
    const { container: host } = await renderStream(
      [
        event(1, "delegation.updated", d as unknown as JsonValue),
        submitted(2, "委派结果完整正文", { kind: "delegation_result", delegationId: "d1", label: "备选标题" }),
        submitted(3, "请下验收结论", { kind: "verdict_reminder", delegationId: "d1" }),
        event(4, "review.updated", r as unknown as JsonValue),
        submitted(5, "评审意见完整正文", { kind: "review_result", reviewId: "r1" }),
      ],
      { leadAgentName: "Claude Code" },
    );

    expect(host.querySelectorAll('[data-testid="user-message"]')).toHaveLength(0);
    const rows = [...host.querySelectorAll<HTMLElement>('[data-testid="system-notice-event"]')];
    expect(rows).toHaveLength(3);

    expect(rows[0]?.getAttribute("data-notice-kind")).toBe("delegation_result");
    expect(rows[0]?.textContent).toContain("agy 交回了『前端修改，interface 仓库』");
    expect(rows[0]?.textContent).toContain("改动 4 个文件 +243 −156");
    expect(rows[0]?.textContent).toContain("核实通过");

    expect(rows[1]?.getAttribute("data-notice-kind")).toBe("verdict_reminder");
    expect(rows[1]?.textContent).toContain("已请 Claude Code 对『前端修改，interface 仓库』下验收结论");

    expect(rows[2]?.getAttribute("data-notice-kind")).toBe("review_result");
    expect(rows[2]?.textContent).toContain("Antigravity CLI 的评审意见已交回 · 3 条");
  });

  it("点击事件行滚动到对应的委派卡片或评审卡片并短暂高亮", async () => {
    const d = delegation();
    const r = review();
    const { container: host } = await renderStream([
      event(1, "delegation.updated", d as unknown as JsonValue),
      submitted(2, "委派结果完整正文", { kind: "delegation_result", delegationId: "d1" }),
      event(3, "review.updated", r as unknown as JsonValue),
      submitted(4, "评审意见完整正文", { kind: "review_result", reviewId: "r1" }),
    ]);

    const delegationCard = host.querySelector<HTMLElement>('[data-delegation-id="d1"]')!;
    const reviewCard = host.querySelector<HTMLElement>('[data-review-id="r1"]')!;
    const delegationScroll = vi.fn();
    const reviewScroll = vi.fn();
    delegationCard.scrollIntoView = delegationScroll;
    reviewCard.scrollIntoView = reviewScroll;

    const triggers = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="system-notice-trigger"]')];
    await act(async () => triggers[0]?.click());
    expect(delegationScroll).toHaveBeenCalledTimes(1);
    expect(delegationCard.dataset["flash"]).toBe("true");
    // 卡片在时间线里时不就地展开原文。
    expect(host.querySelector('[data-testid="system-notice-body"]')).toBeNull();

    await act(async () => triggers[1]?.click());
    expect(reviewScroll).toHaveBeenCalledTimes(1);
    expect(reviewCard.dataset["flash"]).toBe("true");
  });

  it("对应卡片不在当前时间线里时退回 label，点击就地展开与收起原文（Markdown）", async () => {
    const { container: host } = await renderStream([
      submitted(1, "## 核实结果\n\n- 全部通过", {
        kind: "delegation_result",
        delegationId: "missing-delegation",
        label: "老委派的交回结果",
      }),
    ]);

    const row = host.querySelector<HTMLElement>('[data-testid="system-notice-event"]')!;
    expect(row.textContent).toContain("老委派的交回结果");
    expect(host.querySelector('[data-testid="system-notice-body"]')).toBeNull();

    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="system-notice-trigger"]')!;
    await act(async () => trigger.click());
    const body = host.querySelector<HTMLElement>('[data-testid="system-notice-body"]');
    expect(body).not.toBeNull();
    expect(body?.querySelector("h2")?.textContent).toBe("核实结果");
    expect(body?.textContent).toContain("全部通过");

    await act(async () => trigger.click());
    expect(host.querySelector('[data-testid="system-notice-body"]')).toBeNull();
  });
});

describe("R4：人点按钮发出的长消息折叠", () => {
  const longBody = ["第一行说明", "第二行", "第三行", "第四行", "第五行", "第六行", "第七行末尾内容"].join("\n");
  const shortBody = ["第一行", "第二行", "第三行"].join("\n");

  it("review_apply 与 rules_apply 超过 6 行默认折叠为 label + 展开，点开看全文并可收起", async () => {
    const { container: host } = await renderStream([
      submitted(1, longBody, { kind: "review_apply", reviewId: "r1", label: "交回 3 条评审意见" }),
      submitted(2, longBody, { kind: "rules_apply", label: "应用项目 AI 规范 v3" }),
      submitted(3, shortBody, { kind: "review_apply", reviewId: "r2", label: "交回 1 条评审意见" }),
    ]);

    const bubbles = [...host.querySelectorAll<HTMLElement>('[data-testid="user-message"]')];
    expect(bubbles).toHaveLength(3);

    // 第 1 条：超过 6 行，默认折叠。
    expect(bubbles[0]?.textContent).toContain("交回 3 条评审意见");
    expect(bubbles[0]?.textContent).toContain("展开");
    expect(bubbles[0]?.textContent).not.toContain("第七行末尾内容");

    const toggle0 = bubbles[0]!.querySelector<HTMLButtonElement>('[data-testid="user-message-toggle"]')!;
    await act(async () => toggle0.click());
    expect(bubbles[0]?.textContent).toContain("第七行末尾内容");
    expect(bubbles[0]?.textContent).toContain("收起");

    await act(async () => bubbles[0]?.querySelector<HTMLButtonElement>('[data-testid="user-message-toggle"]')?.click());
    expect(bubbles[0]?.textContent).not.toContain("第七行末尾内容");

    // 第 2 条：rules_apply 同样折叠。
    expect(bubbles[1]?.textContent).toContain("应用项目 AI 规范 v3");
    expect(bubbles[1]?.textContent).not.toContain("第七行末尾内容");

    // 第 3 条：不超过 6 行，直接显示全文不折叠。
    expect(bubbles[2]?.textContent).toContain("第三行");
    expect(bubbles[2]?.querySelector('[data-testid="user-message-toggle"]')).toBeNull();
  });
});

describe("R5：子会话派工单卡片、后续发起方消息与评审说明卡片", () => {
  it("delegation_message 且 first 为真显示为默认收起的派工单卡片（带标题、任务类型、验收条数），点开显示全文", async () => {
    const briefText = [
      "实现前端代发消息展示",
      "",
      "任务类型：界面",
      "",
      "验收标准（交回时逐条答复）：",
      "1. 三种系统消息显示成事件行",
      "2. 长消息折叠",
      "",
      "**注意**：只用令牌颜色",
    ].join("\n");

    const { container: host } = await renderStream([
      submitted(1, briefText, { kind: "delegation_message", delegationId: "d1", first: true, label: "实现前端代发消息展示" }),
    ]);

    expect(host.querySelectorAll('[data-testid="user-message"]')).toHaveLength(0);
    const card = host.querySelector<HTMLElement>('[data-testid="brief-card"]')!;
    expect(card.getAttribute("data-notice-kind")).toBe("delegation_message");
    expect(card.textContent).toContain("派工单");
    expect(card.textContent).toContain("实现前端代发消息展示");
    expect(card.querySelector('[data-testid="brief-card-task-type"]')?.textContent).toBe("界面");
    expect(card.querySelector('[data-testid="brief-card-criteria"]')?.textContent).toBe("验收标准 2 条");
    expect(card.querySelector('[data-testid="brief-card-body"]')).toBeNull();

    await act(async () => card.querySelector<HTMLButtonElement>('[data-testid="brief-card-toggle"]')?.click());
    const body = card.querySelector<HTMLElement>('[data-testid="brief-card-body"]');
    expect(body).not.toBeNull();
    expect(body?.querySelector("strong")?.textContent).toBe("注意");
  });

  it("delegation_message 后续消息带「来自 <发起方>」（未知时退回「来自发起方」），超过 6 行默认折叠", async () => {
    const longRework = ["返工第 1 轮", "1. 修样式", "2. 补测试", "3. 改文案", "4. 跑 lint", "5. 查基线", "6. 提交说明"].join("\n");
    const { container: host } = await renderStream(
      [
        submitted(1, "请顺便把英文文案补齐", { kind: "delegation_message", delegationId: "d1" }),
        submitted(2, longRework, { kind: "delegation_message", delegationId: "d1", label: "前端列表筛选改造" }),
      ],
      { delegatedFromAgent: "Claude Code" },
    );

    const bubbles = [...host.querySelectorAll<HTMLElement>('[data-testid="user-message"]')];
    expect(bubbles).toHaveLength(2);
    expect(bubbles[0]?.querySelector('[data-testid="user-message-sender"]')?.textContent).toBe("来自 Claude Code");
    expect(bubbles[0]?.textContent).toContain("请顺便把英文文案补齐");
    expect(bubbles[0]?.querySelector('[data-testid="user-message-toggle"]')).toBeNull();

    expect(bubbles[1]?.querySelector('[data-testid="user-message-sender"]')?.textContent).toBe("来自 Claude Code");
    expect(bubbles[1]?.textContent).toContain("返工第 1 轮");
    expect(bubbles[1]?.textContent).not.toContain("6. 提交说明");
    // 折叠时显示正文第一行，不显示和派工单重复的任务标题（label）。
    expect(bubbles[1]?.textContent).not.toContain("前端列表筛选改造");

    await act(async () => root?.unmount());
    container?.remove();
    const fallback = await renderStream([submitted(1, "继续做", { kind: "delegation_message", delegationId: "d1" })]);
    expect(fallback.container.querySelector('[data-testid="user-message-sender"]')?.textContent).toBe("来自发起方");
  });

  it("review_brief 显示成默认收起的评审说明卡片；老消息（无 notice）照原样是 UserBubble", async () => {
    const { container: host } = await renderStream([
      submitted(1, "请评审改动\n\n- 关注正确性", { kind: "review_brief", reviewId: "r1", label: "评审会话改动" }),
      submitted(2, "这是老会话里人自己发的话"),
    ]);

    const card = host.querySelector<HTMLElement>('[data-testid="brief-card"]')!;
    expect(card.getAttribute("data-notice-kind")).toBe("review_brief");
    expect(card.textContent).toContain("评审说明");
    expect(card.textContent).toContain("评审会话改动");
    expect(card.querySelector('[data-testid="brief-card-body"]')).toBeNull();
    await act(async () => card.querySelector<HTMLButtonElement>('[data-testid="brief-card-toggle"]')?.click());
    expect(card.querySelector('[data-testid="brief-card-body"]')?.textContent).toContain("关注正确性");

    const legacyBubbles = [...host.querySelectorAll<HTMLElement>('[data-testid="user-message"]')];
    expect(legacyBubbles).toHaveLength(1);
    expect(legacyBubbles[0]?.textContent).toContain("这是老会话里人自己发的话");
    expect(legacyBubbles[0]?.querySelector('[data-testid="user-message-sender"]')).toBeNull();
    expect(legacyBubbles[0]?.querySelector('[data-testid="user-message-toggle"]')).toBeNull();
  });

  it("英文界面文案完整，无中文残留", async () => {
    const d = delegation({ task: "Update stream UI" });
    const r = review();
    const { container: host } = await renderStream(
      [
        event(1, "delegation.updated", d as unknown as JsonValue),
        submitted(2, "raw result", { kind: "delegation_result", delegationId: "d1" }),
        submitted(3, "raw reminder", { kind: "verdict_reminder", delegationId: "d1" }),
        event(4, "review.updated", r as unknown as JsonValue),
        submitted(5, "raw review", { kind: "review_result", reviewId: "r1" }),
        submitted(6, "Task type: UI\n\nAcceptance criteria:\n1. One", {
          kind: "delegation_message",
          delegationId: "d1",
          first: true,
          label: "Update stream UI",
        }),
        submitted(7, "Please check edge cases", { kind: "delegation_message", delegationId: "d1" }),
      ],
      { leadAgentName: "Claude Code", delegatedFromAgent: "Claude Code", locale: "en" },
    );

    const rows = [...host.querySelectorAll<HTMLElement>('[data-testid="system-notice-event"]')];
    expect(rows[0]?.textContent).toContain("agy handed back “Update stream UI”");
    expect(rows[0]?.textContent).toContain("4 files changed +243 −156");
    expect(rows[0]?.textContent).toContain("Verified");
    expect(rows[1]?.textContent).toContain("Asked Claude Code for a verdict on “Update stream UI”");
    expect(rows[2]?.textContent).toContain("Antigravity CLI's review is back · 3 findings");

    const card = host.querySelector<HTMLElement>('[data-testid="brief-card"]')!;
    expect(card.textContent).toContain("Brief");
    expect(card.textContent).toContain("1 criterion");

    const sender = host.querySelector<HTMLElement>('[data-testid="user-message-sender"]')!;
    expect(sender.textContent).toBe("From Claude Code");
  });
});
