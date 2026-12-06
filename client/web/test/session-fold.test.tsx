// @vitest-environment jsdom

import type { AgentListDto, SessionListItemDto, SessionMarkDto } from "@suduo/client-contracts";
import { act, cloneElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { SessionList } from "../src/features/sessions/SessionList.js";
import {
  attentionCount,
  buildSourceList,
  foldDelegated,
  formatDelegationSummary,
  groupByDay,
  memberAgentIds,
  nestByParent,
  staleGeneralSessions,
  toSessionMarks,
  withoutFoldedChildren,
} from "../src/features/sessions/session-list.js";
import type { ListOrder } from "../src/features/sessions/session-order.js";
import { applyLocalePreference } from "../src/i18n/locale.js";
import { messagesFor } from "../src/i18n/messages/index.js";

/** 主理会话成员栏与子会话收拢 S2：列表收拢、成员徽标、状态筛选与搜索命中、子会话高亮祖先行。 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;
const keep = () => true;

function item(id: string, patch: Partial<SessionListItemDto> = {}): SessionListItemDto {
  return {
    id,
    projectId: "local-1",
    title: `会话 ${id}`,
    state: "active",
    purpose: "general",
    approvalMode: "ask",
    model: null,
    reasoningEffort: null,
    kind: "normal",
    agentId: "claude-code",
    createdAt: NOW - 3 * DAY,
    updatedAt: NOW - 3 * DAY,
    lastActivityAt: NOW,
    version: 1,
    threads: [],
    project: { id: "local-1", name: "订单中心", rootPath: "/code/order", state: "active", remoteProjectId: "p1" },
    requirement: null,
    externalItem: null,
    roomTask: null,
    preview: null,
    runStatus: { running: false, pendingApprovals: 0, lastTurnOutcome: null },
    ...patch,
  } as SessionListItemDto;
}

function requirementItem(id: string, patch: Partial<SessionListItemDto> = {}): SessionListItemDto {
  return item(id, {
    requirement: { remoteRequirementId: "r1", number: 12, title: "订单导出" },
    ...patch,
  });
}

function doneMark(targetId: string, markedAt = NOW): SessionMarkDto {
  return { kind: "session", targetId, mark: "done", markedAt, note: null, noteUpdatedAt: null, doneClearedAt: null };
}

describe("子会话收拢与成员徽标 · 纯逻辑", () => {
  it("收拢 delegate 与 review 到最上层祖先；孙辈收到最上层；祖先不在列表照旧显示；continue 不收", () => {
    const lead = item("lead", { lastActivityAt: NOW - DAY });
    const d1 = item("d1", { parentSessionId: "lead", relation: "delegate", lastActivityAt: NOW });
    const d2 = item("d2", { parentSessionId: "d1", relation: "delegate", lastActivityAt: NOW });
    const r1 = item("r1", { parentSessionId: "d2", relation: "review", lastActivityAt: NOW });
    const cont = item("cont", { parentSessionId: "lead", relation: "continue", lastActivityAt: NOW });
    const contChild = item("cont-d1", { parentSessionId: "cont", relation: "delegate", lastActivityAt: NOW });
    const orphan = item("orphan", { parentSessionId: "archived-parent", relation: "delegate", lastActivityAt: NOW });

    const { visible, folded, ancestorOf } = foldDelegated([lead, d1, d2, r1, cont, contChild, orphan]);
    expect(visible.map((entry) => entry.id)).toEqual(["lead", "cont", "orphan"]);
    expect(folded.get("lead")?.map((entry) => entry.id)).toEqual(["d1", "d2", "r1"]);
    expect(folded.get("cont")?.map((entry) => entry.id)).toEqual(["cont-d1"]);
    expect(ancestorOf.get("d1")).toBe("lead");
    expect(ancestorOf.get("d2")).toBe("lead");
    expect(ancestorOf.get("r1")).toBe("lead");
    expect(ancestorOf.get("cont-d1")).toBe("cont");
    expect(ancestorOf.has("cont")).toBe(false);
    expect(ancestorOf.has("orphan")).toBe(false);

    // continue 仍由 nestByParent 缩进显示在父会话下面。
    expect(nestByParent(visible).map(({ item: entry, nested }) => `${entry.id}${nested ? "↳" : ""}`)).toEqual(["lead", "cont↳", "orphan"]);
  });

  it("跨天收拢：昨天开的父会话、今天委派的子会话，按天分段只出现在昨天", () => {
    const leadYesterday = item("lead", { lastActivityAt: NOW - DAY });
    const childToday = item("child", { parentSessionId: "lead", relation: "delegate", lastActivityAt: NOW });
    const groups = groupByDay([childToday, leadYesterday]);
    expect(groups.map((group) => [group.label, group.items.map((entry) => entry.id)])).toEqual([["昨天", ["lead"]]]);
  });

  it("循环 parentSessionId 兜底：不会把会话弄丢", () => {
    const a = item("a", { parentSessionId: "b", relation: "delegate" });
    const b = item("b", { parentSessionId: "a", relation: "delegate" });
    const { visible, folded } = foldDelegated([a, b]);
    expect(visible.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(folded.size).toBe(0);
  });

  it("buildSourceList：状态筛选与搜索可由被收起的子会话命中，且「已结束」分栏同样生效", () => {
    const lead = item("lead", { title: "人才库前后端改造", lastActivityAt: NOW - DAY });
    const child1 = item("c1", {
      title: "给会话列表加成员徽标",
      parentSessionId: "lead",
      relation: "delegate",
      runStatus: { running: false, pendingApprovals: 1, lastTurnOutcome: null },
    });
    const child2 = item("c2", {
      title: "补成员栏单测",
      parentSessionId: "lead",
      relation: "delegate",
      preview: { role: "assistant", text: "全部单测已通过" },
    });
    const other = item("other", { title: "导出报表" });

    // 状态筛选：祖先本身空闲，子会话在等确认 → 命中「需要我」。
    const needsMe = buildSourceList([lead, child1, child2, other], {
      source: "all",
      pins: [],
      statusMatches: (entry) => entry.runStatus.pendingApprovals > 0,
      keyword: "",
    });
    expect(needsMe.groups.map((group) => group.items.map((entry) => entry.id))).toEqual([["lead"]]);
    expect(attentionCount([lead, child1, child2, other], null)).toBe(1);
    // 侧栏只有第一页：上级排在后面的页时，同一上级的子会话只算一次（成员栏二期）。
    const child2Waiting = { ...child2, runStatus: { running: false, pendingApprovals: 1, lastTurnOutcome: null } };
    expect(attentionCount([child1, child2Waiting, other], null)).toBe(1);

    // 搜索命中子会话标题：祖先行出现并记录第一条命中的子会话。
    const byChildTitle = buildSourceList([lead, child1, child2, other], {
      source: "all",
      pins: [],
      statusMatches: keep,
      keyword: "成员",
    });
    expect(byChildTitle.groups.map((group) => group.items.map((entry) => entry.id))).toEqual([["lead"]]);
    expect(byChildTitle.searchHits.get("lead")?.id).toBe("c1");

    // 搜索命中子会话预览：同样命中祖先行并记录该子会话。
    const byChildPreview = buildSourceList([lead, child1, child2, other], {
      source: "all",
      pins: [],
      statusMatches: keep,
      keyword: "全部单测",
    });
    expect(byChildPreview.groups.map((group) => group.items.map((entry) => entry.id))).toEqual([["lead"]]);
    expect(byChildPreview.searchHits.get("lead")?.id).toBe("c2");

    // 「已结束」分栏：父子都标已结束时，子会话照样收在父会话里不单独成行，且搜索子会话仍可命中。
    const marks = toSessionMarks([doneMark("lead", NOW), doneMark("c1", NOW), doneMark("c2", NOW)]);
    const ended = buildSourceList([lead, child1, child2, other], {
      source: "all",
      pins: [],
      statusMatches: keep,
      keyword: "成员徽标",
      marks,
      view: "ended",
    });
    expect(ended.groups.map((group) => group.items.map((entry) => entry.id))).toEqual([["lead"]]);
    expect(ended.searchHits.get("lead")?.id).toBe("c1");
  });

  it("R1.2 / R7.1 先按来源收拢、再按分栏筛：跨来源时子会话单独显示；子会话的已结束跟着上级走（含 groupByDay）", () => {
    // 1. 跨来源：需求父 + 普通委派子
    const reqLead = requirementItem("req-lead", { title: "需求主理", lastActivityAt: NOW - DAY });
    const generalChild = item("gen-child", { title: "普通委派子任务", parentSessionId: "req-lead", relation: "delegate", lastActivityAt: NOW });
    const allSources = buildSourceList([reqLead, generalChild], { source: "all", pins: [], statusMatches: keep, keyword: "", view: "active" });
    expect(allSources.groups.map((group) => [group.key, group.items.map((entry) => entry.id)])).toEqual([["requirement:r1", ["req-lead"]]]);
    const generalOnly = buildSourceList([reqLead, generalChild], { source: "general", pins: [], statusMatches: keep, keyword: "", view: "active" });
    expect(generalOnly.groups.map((group) => [group.key, group.items.map((entry) => entry.id)])).toEqual([["general", ["gen-child"]]]);
    expect(
      groupByDay([reqLead, generalChild], messagesFor("zh-CN"), { source: "general", view: "active" }).map((g) => [g.label, g.items.map((e) => e.id)]),
    ).toEqual([["今天", ["gen-child"]]]);

    // 2. 只有父会话标已结束：子会话跟着上级进「已结束」，不单独回到「全部」（成员栏二期 R7.1）
    const lead = item("lead", { title: "主理", lastActivityAt: NOW - DAY });
    const child = item("child", {
      title: "还在跑的子任务",
      parentSessionId: "lead",
      relation: "delegate",
      lastActivityAt: NOW,
      runStatus: { running: true, pendingApprovals: 0, lastTurnOutcome: null },
    });
    const onlyParentEnded = toSessionMarks([doneMark("lead", NOW)]);
    const list = (marks: ReturnType<typeof toSessionMarks>, view: "active" | "ended" | "both", statusMatches: (entry: SessionListItemDto) => boolean = keep) =>
      buildSourceList([lead, child], { source: "all", pins: [], statusMatches, keyword: "", marks, view }).groups.map((group) =>
        group.items.map((entry) => entry.id),
      );
    expect(list(onlyParentEnded, "active")).toEqual([]);
    expect(list(onlyParentEnded, "ended")).toEqual([["lead"]]);
    // 还在跑的子会话照样能在「运行中」里靠上级行找到。
    expect(list(onlyParentEnded, "both", (entry) => entry.runStatus.running)).toEqual([["lead"]]);
    expect(groupByDay([lead, child], messagesFor("zh-CN"), { view: "active", marks: onlyParentEnded })).toEqual([]);

    // 3. 只有子会话标已结束：它仍收在上级里，跟着上级留在「全部」
    const onlyChildEnded = toSessionMarks([doneMark("child", NOW)]);
    expect(list(onlyChildEnded, "ended")).toEqual([]);
    expect(list(onlyChildEnded, "active")).toEqual([["lead"]]);
    expect(groupByDay([lead, child], messagesFor("zh-CN"), { view: "ended", marks: onlyChildEnded })).toEqual([]);
  });

  it("R7.5 列表以外的入口只留最上层：上级在这一批里时去掉委派 / 评审子会话，上级不在时照旧列出，接着做不动", () => {
    const lead = item("lead");
    const delegate = item("d", { parentSessionId: "lead", relation: "delegate" });
    const review = item("r", { parentSessionId: "lead", relation: "review" });
    const orphan = item("o", { parentSessionId: "gone", relation: "delegate" });
    const continued = item("c", { parentSessionId: "lead", relation: "continue" });
    expect(withoutFoldedChildren([lead, delegate, review, orphan, continued], (entry) => entry).map((entry) => entry.id)).toEqual(["lead", "o", "c"]);
    // 包了一层的（需求详情的本机会话列表）也能用。
    expect(withoutFoldedChildren([{ session: lead }, { session: delegate }], (entry) => entry.session).map((entry) => entry.session.id)).toEqual(["lead"]);
  });

  it("R7.4 结束旧会话不动还有委派在执行或待验收的主理会话", () => {
    const old = NOW - 30 * DAY;
    const idle = item("idle", { lastActivityAt: old });
    const running = item("running", { lastActivityAt: old, delegationSummary: { agentIds: ["agy"], running: 1, awaiting: 0 } });
    const awaiting = item("awaiting", { lastActivityAt: old, delegationSummary: { agentIds: ["agy"], running: 0, awaiting: 1 } });
    const settled = item("settled", { lastActivityAt: old, delegationSummary: { agentIds: ["agy"], running: 0, awaiting: 0 } });
    const stale = staleGeneralSessions([idle, running, awaiting, settled], { days: 7, now: NOW, marks: undefined, pins: [], statusOf: () => "idle" });
    expect(stale.map((entry) => entry.id)).toEqual(["idle", "settled"]);
  });

  it("搜索命中需求组名或项目名时与子任务提示分开算：同时命中组标题和子标题出提示，只命中组标题或项目名不出提示", () => {
    const req = { remoteRequirementId: "r-feat", number: 21, title: "feature" };
    const lead = item("lead", { title: "主理会话", requirement: req, lastActivityAt: NOW - DAY });
    const unrelatedChild = item("c1", { title: "准备工作", requirement: req, parentSessionId: "lead", relation: "delegate", lastActivityAt: NOW - 1_000 });
    const matchingChild = item("c2", { title: "implement feature", requirement: req, parentSessionId: "lead", relation: "delegate", lastActivityAt: NOW });

    // 同时命中组标题和子标题：出提示，且不因共同的需求标题误占第一条 c1，而是命中 c2。
    const bothHit = buildSourceList([lead, unrelatedChild, matchingChild], {
      source: "all",
      pins: [],
      statusMatches: keep,
      keyword: "feature",
    });
    expect(bothHit.groups.map((group) => group.items.map((entry) => entry.id))).toEqual([["lead"]]);
    expect(bothHit.searchHits.get("lead")?.id).toBe("c2");

    // 只命中组标题（没有子会话的标题或预览包含关键字）：整组显示父行，不出子任务提示。
    const groupOnly = buildSourceList([lead, unrelatedChild], {
      source: "all",
      pins: [],
      statusMatches: keep,
      keyword: "feature",
    });
    expect(groupOnly.groups.map((group) => group.items.map((entry) => entry.id))).toEqual([["lead"]]);
    expect(groupOnly.searchHits.has("lead")).toBe(false);

    // 只命中项目名（「订单中心」）：父行显示，不出子任务提示。
    const projectOnly = buildSourceList([lead, unrelatedChild, matchingChild], {
      source: "all",
      pins: [],
      statusMatches: keep,
      keyword: "订单中心",
    });
    expect(projectOnly.groups.map((group) => group.items.map((entry) => entry.id))).toEqual([["lead"]]);
    expect(projectOnly.searchHits.has("lead")).toBe(false);
  });

  it("成员徽标：参与 Agent 顺序去重、摘要文字的四种组合（中英双语）", () => {
    const zh = messagesFor("zh-CN");
    const en = messagesFor("en");

    expect(
      memberAgentIds({
        agentId: "claude-code",
        delegationSummary: { agentIds: ["claude-code", "agy", "codex", "agy", "gemini"], running: 1, awaiting: 1 },
      }),
    ).toEqual(["claude-code", "agy", "codex", "gemini"]);

    expect(formatDelegationSummary({ agentIds: ["agy"], running: 1, awaiting: 1 }, zh)).toBe("执行中 1 · 待验收 1");
    expect(formatDelegationSummary({ agentIds: ["agy"], running: 2, awaiting: 0 }, zh)).toBe("执行中 2");
    expect(formatDelegationSummary({ agentIds: ["agy"], running: 0, awaiting: 3 }, zh)).toBe("待验收 3");
    expect(formatDelegationSummary({ agentIds: ["agy"], running: 0, awaiting: 0 }, zh)).toBe("");

    expect(formatDelegationSummary({ agentIds: ["agy"], running: 1, awaiting: 2 }, en)).toBe("1 running · 2 to review");
    expect(formatDelegationSummary({ agentIds: ["agy"], running: 1, awaiting: 0 }, en)).toBe("1 running");
    expect(formatDelegationSummary({ agentIds: ["agy"], running: 0, awaiting: 1 }, en)).toBe("1 to review");
    expect(formatDelegationSummary({ agentIds: ["agy"], running: 0, awaiting: 0 }, en)).toBe("");
  });
});

let root: Root | null = null;

async function render(element: ReactElement<{ agentNames?: ReadonlyMap<string, string> }>, agents?: AgentListDto): Promise<HTMLElement> {
  if (root !== null) await act(async () => root?.unmount());
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  // Agent 名字由会话页取好传进来（SessionList 不自己取数据）。
  const shown = agents === undefined ? element : cloneElement(element, { agentNames: new Map(agents.agents.map((agent) => [agent.id, agent.displayName])) });
  await act(async () => root?.render(<TooltipProvider>{shown}</TooltipProvider>));
  return container;
}

const noop = () => undefined;
const baseProps = {
  loading: false,
  error: null,
  hasMore: false,
  loadingMore: false,
  activeSessionId: null,
  live: null,
  keyword: "",
  canCreate: true,
  createDisabledReason: "",
  onFilterChange: noop,
  onKeywordChange: noop,
  onLoadMore: noop,
  onOpen: noop,
  onCreate: noop,
  onRename: noop,
  onArchive: noop,
  onDelete: noop,
};

const AGENTS_FIXTURE: AgentListDto = {
  defaultAgentId: "claude-code",
  agents: [
    { id: "claude-code", displayName: "Claude Code" },
    { id: "agy", displayName: "Antigravity CLI" },
    { id: "codex", displayName: "Codex" },
    { id: "gemini", displayName: "Gemini CLI" },
  ] as AgentListDto["agents"],
};

describe("子会话收拢与成员徽标 · 界面", () => {
  beforeEach(() => {
    window.localStorage.clear();
    applyLocalePreference("zh-CN");
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
    document.body.innerHTML = "";
    applyLocalePreference("system");
  });

  const rowIds = (node: ParentNode) => [...node.querySelectorAll('[data-testid="session-row"]')].map((row) => row.getAttribute("data-session-id"));

  it("按来源分组、按天分段、「已结束」三条路径都收起委派与评审子会话", async () => {
    const lead = item("lead", { title: "人才库改造", lastActivityAt: NOW - DAY });
    const childToday = item("c1", { title: "子任务", parentSessionId: "lead", relation: "delegate", lastActivityAt: NOW });
    const reviewToday = item("r1", { title: "评审任务", parentSessionId: "lead", relation: "review", lastActivityAt: NOW });
    const cont = item("cont", { title: "接着做任务", parentSessionId: "lead", relation: "continue", lastActivityAt: NOW - DAY });
    const orphan = item("orphan", { title: "孤儿委派", parentSessionId: "missing", relation: "delegate", lastActivityAt: NOW });
    const items = [childToday, reviewToday, orphan, lead, cont];

    // 1. 按来源分组
    const grouped = await render(<SessionList {...baseProps} items={items} filter="all" source="all" />);
    expect(rowIds(grouped)).toEqual(["orphan", "lead", "cont"]);

    // 2. 按天分段（普通会话切换项）
    const byDay = await render(<SessionList {...baseProps} items={items} filter="all" source="general" />);
    const sections = [...byDay.querySelectorAll("section")].map((section) => [section.getAttribute("aria-label"), rowIds(section)]);
    expect(sections).toEqual([
      ["今天", ["orphan"]],
      ["昨天", ["lead", "cont"]],
    ]);

    // 3. 「已结束」分栏（父子都标已结束时照常收拢）
    const marks = toSessionMarks([doneMark("lead", NOW), doneMark("c1", NOW), doneMark("r1", NOW)]);
    const ended = await render(<SessionList {...baseProps} items={items} filter="ended" source="all" marks={marks} />);
    expect(rowIds(ended)).toEqual(["lead"]);
  });

  it("状态筛选靠被收起的子会话命中祖先行，且筛选计数与显示一致", async () => {
    const lead = item("lead", { title: "主理会话" });
    const child = item("c1", {
      title: "子任务",
      parentSessionId: "lead",
      relation: "delegate",
      runStatus: { running: false, pendingApprovals: 1, lastTurnOutcome: null },
    });
    const other = item("other", { title: "空闲会话" });

    const node = await render(<SessionList {...baseProps} items={[lead, child, other]} filter="needs-me" />);
    expect(rowIds(node)).toEqual(["lead"]);
    expect(node.textContent).toContain("需要我 1");
    expect(node.textContent).toContain("运行中 1");
  });

  it("搜索命中被收起的子会话：显示祖先行与单行淡色提示，点击提示打开子会话（中英双语）", async () => {
    const onOpen = vi.fn();
    const lead = item("lead", { title: "人才库前后端改造", lastActivityAt: NOW - DAY });
    const child = item("c1", {
      title: "给会话列表加成员徽标",
      agentId: "agy",
      parentSessionId: "lead",
      relation: "delegate",
      lastActivityAt: NOW,
    });

    const node = await render(
      <SessionList {...baseProps} items={[lead, child]} filter="all" source="general" keyword="成员徽标" onOpen={onOpen} />,
      AGENTS_FIXTURE,
    );
    expect(rowIds(node)).toEqual(["lead"]);
    const hit = node.querySelector<HTMLButtonElement>('[data-testid="session-row-search-hit"]');
    expect(hit).not.toBeNull();
    expect(hit?.textContent).toBe("命中成员任务：给会话列表加成员徽标 · Antigravity CLI");
    expect(hit?.querySelector(".truncate")).not.toBeNull();

    await act(async () => hit?.click());
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "c1" }));

    // 英文界面 + 取不到 Agent 名时退回 agentId。
    applyLocalePreference("en");
    const customChild = item("c2", {
      title: "Add badge tests",
      agentId: "custom-worker",
      parentSessionId: "lead",
      relation: "delegate",
    });
    const enNode = await render(<SessionList {...baseProps} items={[lead, customChild]} filter="all" keyword="badge tests" onOpen={onOpen} />);
    expect(enNode.querySelector('[data-testid="session-row-search-hit"]')?.textContent).toBe("Matched member task: Add badge tests · custom-worker");
  });

  it("成员徽标：叠放头像（最多 3 个 + +N）、从 localAgentsQuery 取首字母、摘要文字的四种组合", async () => {
    const items = [
      item("both", {
        agentId: "claude-code",
        delegationSummary: { agentIds: ["agy"], running: 1, awaiting: 1 },
      }),
      item("running-only", {
        agentId: "claude-code",
        delegationSummary: { agentIds: ["agy", "codex", "gemini", "unknown-bot"], running: 2, awaiting: 0 },
      }),
      item("awaiting-only", {
        agentId: "claude-code",
        delegationSummary: { agentIds: ["codex"], running: 0, awaiting: 1 },
      }),
      item("zero", {
        agentId: "claude-code",
        delegationSummary: { agentIds: ["agy"], running: 0, awaiting: 0 },
      }),
      item("plain", { agentId: "codex" }),
    ];

    const node = await render(<SessionList {...baseProps} items={items} filter="all" />, AGENTS_FIXTURE);
    const rowOf = (id: string) => node.querySelector<HTMLElement>(`[data-testid="session-row"][data-session-id="${id}"]`);

    // 1. 执行中 + 待验收
    const both = rowOf("both");
    expect([...(both?.querySelectorAll('[data-testid="session-row-member-avatar"]') ?? [])].map((el) => el.textContent)).toEqual(["C", "A"]);
    expect(both?.querySelector('[data-testid="session-row-delegation-summary"]')?.textContent).toBe("执行中 1 · 待验收 1");

    // 2. 仅执行中 + 超过 3 个 Agent 显示 +N（共 5 个，显示 3 个 + +2）
    const runningOnly = rowOf("running-only");
    expect([...(runningOnly?.querySelectorAll('[data-testid="session-row-member-avatar"]') ?? [])].map((el) => el.textContent)).toEqual(["C", "A", "C"]);
    expect(runningOnly?.querySelector('[data-testid="session-row-member-overflow"]')?.textContent).toBe("+2");
    expect(runningOnly?.querySelector('[data-testid="session-row-delegation-summary"]')?.textContent).toBe("执行中 2");

    // 3. 仅待验收
    expect(rowOf("awaiting-only")?.querySelector('[data-testid="session-row-delegation-summary"]')?.textContent).toBe("待验收 1");

    // 4. 两项都为 0：只显示头像，不显示摘要文字
    const zero = rowOf("zero");
    expect(zero?.querySelectorAll('[data-testid="session-row-member-avatar"]')).toHaveLength(2);
    expect(zero?.querySelector('[data-testid="session-row-delegation-summary"]')).toBeNull();

    // 5. 没有 delegationSummary：不显示成员徽标
    expect(rowOf("plain")?.querySelector('[data-testid="session-row-members"]')).toBeNull();
  });

  it("打开被收起的子会话（含孙辈）时，左侧高亮祖先行并自动展开其所在折叠组", async () => {
    const lead = requirementItem("lead", { title: "主理会话" });
    const child = requirementItem("c1", { title: "一级委派", parentSessionId: "lead", relation: "delegate" });
    const grand = requirementItem("c2", { title: "二级委派", parentSessionId: "c1", relation: "delegate" });
    window.localStorage.setItem("suduo.sessions.collapsed.p1", JSON.stringify(["requirement:r1"]));

    const node = await render(<SessionList {...baseProps} items={[lead, child, grand]} filter="all" collapseScope="p1" activeSessionId="c2" />);
    const group = node.querySelector('[data-testid="session-group"][data-group-key="requirement:r1"]');
    expect(group?.getAttribute("data-collapsed")).toBe("false");
    const active = node.querySelector('[data-testid="session-row"][data-active="true"]');
    expect(active?.getAttribute("data-session-id")).toBe("lead");
    expect(active?.querySelector('button[aria-current="page"]')).not.toBeNull();
  });

  it("子会话单独显示与跟随上级：跨来源单独显示；上级已结束时跟着进「已结束」；上级已归档时单独显示并写来源", async () => {
    const assertStandalone = async (node: HTMLElement, childId: string, onOpen: ReturnType<typeof vi.fn>) => {
      expect(rowIds(node)).toEqual([childId]);
      const row = node.querySelector<HTMLElement>(`[data-testid="session-row"][data-session-id="${childId}"]`);
      expect(row?.getAttribute("data-active")).toBe("true");
      expect(row?.querySelector('button[aria-current="page"]')).not.toBeNull();
      await act(async () => row?.querySelector<HTMLButtonElement>("button")?.click());
      expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ id: childId }));
    };

    // 1. 跨来源：需求父 + 普通委派子，切到「普通会话」来源（按天分段路径）
    const onOpenCross = vi.fn();
    const reqLead = requirementItem("req-lead", { title: "需求主理", lastActivityAt: NOW - DAY });
    const genChild = item("gen-child", {
      title: "普通委派子任务",
      parentSessionId: "req-lead",
      relation: "delegate",
      lastActivityAt: NOW,
      runStatus: { running: false, pendingApprovals: 1, lastTurnOutcome: null },
    });
    const crossNode = await render(
      <SessionList {...baseProps} items={[reqLead, genChild]} filter="all" source="general" activeSessionId="gen-child" onOpen={onOpenCross} />,
    );
    await assertStandalone(crossNode, "gen-child", onOpenCross);
    expect(crossNode.textContent).toContain("需要我 1");

    // 2. 只有父会话标已结束：「全部」里看不到子会话，「已结束」里高亮上级那一行（成员栏二期 R7.1）
    const lead = item("lead", { title: "主理会话", lastActivityAt: NOW - DAY });
    const runningChild = item("c-active", {
      title: "还在跑的子任务",
      parentSessionId: "lead",
      relation: "delegate",
      lastActivityAt: NOW,
      runStatus: { running: true, pendingApprovals: 0, lastTurnOutcome: null },
    });
    const parentEnded = toSessionMarks([doneMark("lead", NOW)]);
    const activeNode = await render(
      <SessionList {...baseProps} items={[lead, runningChild]} filter="all" source="all" marks={parentEnded} activeSessionId="c-active" onOpen={vi.fn()} />,
    );
    expect(rowIds(activeNode)).toEqual([]);
    const endedNode = await render(
      <SessionList {...baseProps} items={[lead, runningChild]} filter="ended" source="all" marks={parentEnded} activeSessionId="c-active" onOpen={vi.fn()} />,
    );
    expect(rowIds(endedNode)).toEqual(["lead"]);
    expect(endedNode.querySelector('[data-session-id="lead"]')?.getAttribute("data-active")).toBe("true");

    // 3. 上级已归档（不在列表里）：子会话单独显示，行上用接口带来的上级标题写「委派自」（R7.3）
    const onOpenOrphan = vi.fn();
    const orphan = item("c-orphan", { title: "上级已归档的子任务", parentSessionId: "gone", parentTitle: "已归档的主理", relation: "delegate", lastActivityAt: NOW });
    const orphanNode = await render(
      <SessionList {...baseProps} items={[orphan]} filter="all" source="all" activeSessionId="c-orphan" onOpen={onOpenOrphan} />,
    );
    await assertStandalone(orphanNode, "c-orphan", onOpenOrphan);
    expect(orphanNode.querySelector('[data-session-id="c-orphan"] [data-testid="session-row-continued-from"]')?.textContent).toBe("委派自「已归档的主理」");
  });

  it("搜索同时命中需求组标题和子任务标题时显示提示，只命中组标题或项目名时不显示提示", async () => {
    const onOpen = vi.fn();
    const req = { remoteRequirementId: "r-feat", number: 21, title: "feature" };
    const lead = item("lead", { title: "主理会话", requirement: req, lastActivityAt: NOW - DAY });
    const plainChild = item("c1", { title: "准备工作", agentId: "codex", requirement: req, parentSessionId: "lead", relation: "delegate", lastActivityAt: NOW - 1_000 });
    const hitChild = item("c2", { title: "implement feature", agentId: "agy", requirement: req, parentSessionId: "lead", relation: "delegate", lastActivityAt: NOW });

    // 同时命中组标题和子标题 → 显示命中 c2 的提示，点击打开 c2
    const both = await render(
      <SessionList {...baseProps} items={[lead, plainChild, hitChild]} filter="all" keyword="feature" onOpen={onOpen} />,
      AGENTS_FIXTURE,
    );
    expect(rowIds(both)).toEqual(["lead"]);
    const hit = both.querySelector<HTMLButtonElement>('[data-testid="session-row-search-hit"]');
    expect(hit?.textContent).toBe("命中成员任务：implement feature · Antigravity CLI");
    await act(async () => hit?.click());
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "c2" }));

    // 只命中组标题 → 不显示子任务提示
    const groupOnly = await render(
      <SessionList {...baseProps} items={[lead, plainChild]} filter="all" keyword="feature" onOpen={onOpen} />,
      AGENTS_FIXTURE,
    );
    expect(rowIds(groupOnly)).toEqual(["lead"]);
    expect(groupOnly.querySelector('[data-testid="session-row-search-hit"]')).toBeNull();

    // 只命中项目名 → 不显示子任务提示
    const projectOnly = await render(
      <SessionList {...baseProps} items={[lead, plainChild, hitChild]} filter="all" keyword="订单中心" onOpen={onOpen} />,
      AGENTS_FIXTURE,
    );
    expect(rowIds(projectOnly)).toEqual(["lead"]);
    expect(projectOnly.querySelector('[data-testid="session-row-search-hit"]')).toBeNull();
  });

  it("恢复父会话后拖动同组其他行，保留暂时被收起子会话的位置，再归档父会话时子会话回到原位", async () => {
    const openMenu = async (label: string) => {
      const trigger = document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
      expect(trigger, label).not.toBeNull();
      await act(async () => {
        trigger?.focus();
        trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
    };
    const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    const lead = item("lead", { title: "主理会话", lastActivityAt: NOW - 4_000 });
    const a = item("a", { title: "会话 a", lastActivityAt: NOW - 1_000 });
    const c = item("c", { title: "委派子会话", parentSessionId: "lead", relation: "delegate", lastActivityAt: NOW });
    const b = item("b", { title: "会话 b", lastActivityAt: NOW - 2_000 });
    const d = item("d", { title: "会话 d", lastActivityAt: NOW - 3_000 });

    // 父会话归档时，用户已经把单独显示的子会话 c 排在 a 和 b 中间。
    const savedBeforeRestore: ListOrder = new Map([["group:general", ["session:a", "session:c", "session:b", "session:d"]]]);
    const onReorder = vi.fn();

    // 1. 恢复父会话：c 被收起，不渲染为行（也不作为拖动目标）。
    const node = await render(
      <SessionList {...baseProps} items={[lead, a, c, b, d]} filter="all" order={savedBeforeRestore} onReorder={onReorder} />,
    );
    expect(rowIds(node)).toEqual(["lead", "a", "b", "d"]);

    // 2. 挪动同组另一行（把 d 上移到 b 上面）：写回的顺序保留被收起的 session:c。
    await openMenu("会话「会话 d」的更多操作");
    const moveTrigger = document.querySelector<HTMLElement>('[data-testid="session-move"]');
    expect(moveTrigger).not.toBeNull();
    await act(async () => moveTrigger?.click());
    const moveUp = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((entry) => entry.textContent === "上移");
    expect(moveUp).toBeDefined();
    await act(async () => moveUp?.click());
    await settle();

    expect(onReorder).toHaveBeenCalledWith("group:general", ["session:lead", "session:a", "session:c", "session:d", "session:b"]);
    const savedAfterMove: ListOrder = new Map([["group:general", onReorder.mock.calls[0]![1] as string[]]]);

    // 3. 再次归档父会话：c 重新单独显示，回到原来的位置（a 和 d 之间），而不是跳到最上面。
    const archivedAgain = await render(
      <SessionList {...baseProps} items={[a, c, b, d]} filter="all" order={savedAfterMove} onReorder={onReorder} />,
    );
    expect(rowIds(archivedAgain)).toEqual(["a", "c", "d", "b"]);
  });
});
