// @vitest-environment jsdom

import type { SessionListItemDto, SessionPinDto } from "@suduo/client-contracts";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { SessionList } from "../src/features/sessions/SessionList.js";
import {
  attentionCount,
  buildSourceList,
  flattenSessions,
  groupAttention,
  groupByDay,
  matchesFilter,
  matchesSearch,
  patchSessionListData,
  requirementsMissingSnapshot,
  rowStatus,
  sessionSourceParam,
} from "../src/features/sessions/session-list.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DAY = 24 * 60 * 60 * 1000;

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
    createdAt: Date.now() - 3 * DAY,
    updatedAt: Date.now() - 3 * DAY,
    lastActivityAt: Date.now(),
    version: 1,
    threads: [],
    project: { id: "local-1", name: "订单中心", rootPath: "/code/order", state: "active", remoteProjectId: "p1" },
    requirement: null,
    preview: null,
    runStatus: { running: false, pendingApprovals: 0, lastTurnOutcome: null },
    ...patch,
  } as SessionListItemDto;
}

describe("会话列表 · 纯逻辑", () => {
  it("筛选：运行中含等你确认；需要我 = 等你确认或上一轮失败", () => {
    expect(matchesFilter("running", "running")).toBe(true);
    expect(matchesFilter("approval", "running")).toBe(true);
    expect(matchesFilter("approval", "needs-me")).toBe(true);
    expect(matchesFilter("error", "needs-me")).toBe(true);
    expect(matchesFilter("completed", "needs-me")).toBe(false);
    expect(matchesFilter("idle", "all")).toBe(true);
  });

  it("搜索：标题、需求编号（REQ-12 或 12）、需求标题、项目名、最后一句", () => {
    const withRequirement = item("a", {
      requirement: { remoteRequirementId: "r1", number: 12, title: "订单导出" },
      preview: { role: "assistant", text: "测试都通过了" },
    });
    for (const keyword of ["REQ-12", "req-12", "订单导出", "订单中心", "测试都通过", "会话 a"]) {
      expect(matchesSearch(withRequirement, keyword), keyword).toBe(true);
    }
    expect(matchesSearch(withRequirement, "REQ-13")).toBe(false);
  });

  it("按今天 / 昨天 / 更早分组，空组不出现", () => {
    const groups = groupByDay([item("t"), item("y", { lastActivityAt: Date.now() - DAY }), item("o", { lastActivityAt: Date.now() - 5 * DAY })]);
    expect(groups.map((group) => [group.label, group.items.map((entry) => entry.id)])).toEqual([
      ["今天", ["t"]],
      ["昨天", ["y"]],
      ["更早", ["o"]],
    ]);
  });

  it("选中会话的行状态以实时通道为准，其余用列表摘要；需要我的数量据此计算", () => {
    const polled = item("a", { runStatus: { running: true, pendingApprovals: 0, lastTurnOutcome: null } });
    const other = item("b", { runStatus: { running: false, pendingApprovals: 1, lastTurnOutcome: null } });
    expect(rowStatus(polled, null)).toBe("running");
    const live = { sessionId: "a", running: 0, pendingApprovals: 0, lastTurnOutcome: "failed" as const };
    expect(rowStatus(polled, live)).toBe("error");
    expect(attentionCount([polled, other], live)).toBe(2);
  });

  it("翻页期间会话变活跃：以先出现的为准，不重复显示", () => {
    const data = { pages: [{ items: [item("a"), item("b")], nextCursor: "c1" }, { items: [item("a"), item("c")], nextCursor: null }], pageParams: [undefined, "c1"] };
    expect(flattenSessions(data).map((entry) => entry.id)).toEqual(["a", "b", "c"]);
  });
});

let root: Root | null = null;

async function render(element: ReactElement): Promise<HTMLElement> {
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root?.render(<TooltipProvider>{element}</TooltipProvider>));
  return container;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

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

describe("会话列表 · 界面", () => {
  it("没有会话时给出空态和新建入口", async () => {
    const onCreate = vi.fn();
    const node = await render(<SessionList {...baseProps} items={[]} filter="all" onCreate={onCreate} />);
    expect(node.querySelector('[data-testid="sessions-empty"]')?.textContent).toContain("还没有会话");
    await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="new-session"]')?.click());
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it("当前会话行高亮；「需要我」只列等你确认或失败的会话", async () => {
    const items = [
      item("a", { requirement: { remoteRequirementId: "r1", number: 12, title: "订单导出" } }),
      item("b", { runStatus: { running: false, pendingApprovals: 2, lastTurnOutcome: null } }),
    ];
    const node = await render(<SessionList {...baseProps} items={items} activeSessionId="a" filter="all" />);
    const active = node.querySelector('[data-testid="session-row"][data-active="true"]');
    expect(active?.getAttribute("data-session-id")).toBe("a");
    // 需求编号在组头上，不在行上（会话列表按来源分组与置顶 4.4）。
    expect(active?.textContent).not.toContain("REQ-12");
    expect(active?.closest('[data-testid="session-group"]')?.querySelector('[data-testid="session-group-number"]')?.textContent).toBe("REQ-12");
    await act(async () => root?.render(<TooltipProvider><SessionList {...baseProps} items={items} activeSessionId="a" filter="needs-me" /></TooltipProvider>));
    expect([...node.querySelectorAll('[data-testid="session-row"]')].map((row) => row.getAttribute("data-session-id"))).toEqual(["b"]);
  });

  it("行菜单：原地重命名回车提交；删除交给调用方确认", async () => {
    const onRename = vi.fn();
    const onDelete = vi.fn();
    const node = await render(<SessionList {...baseProps} items={[item("a")]} filter="all" onRename={onRename} onDelete={onDelete} />);
    const openMenu = async () => {
      const trigger = node.querySelector<HTMLButtonElement>('[aria-label^="会话「会话 a」的更多操作"]');
      await act(async () => {
        trigger?.focus();
        trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
    };
    await openMenu();
    const rename = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((entry) => entry.textContent?.includes("重命名"));
    await act(async () => rename?.click());
    const input = node.querySelector<HTMLInputElement>("#rename-a");
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "导出优化");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(onRename).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }), "导出优化");

    await openMenu();
    const remove = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((entry) => entry.textContent?.includes("删除"));
    await act(async () => remove?.click());
    expect(onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }));
  });

  it("改列表里的一条：只改会话列表缓存，会话上下文等不分页的缓存跳过、不报错", () => {
    const list = { pages: [{ items: [item("a"), item("b")], nextCursor: null }], pageParams: [null] };
    const patched = patchSessionListData(list, "a", { title: "新名字" });
    expect(patched?.pages[0]?.items.map((entry) => entry.title)).toEqual(["新名字", item("b").title]);
    expect(patchSessionListData({ kind: "requirement", requirement: null }, "a", { title: "x" })).toBeUndefined();
    expect(patchSessionListData(undefined, "a", { title: "x" })).toBeUndefined();
  });
});

// ── 会话列表按来源分组与置顶 ─────────────────────────────────────────────────

const NOW = Date.now();
const keep = () => true;

function requirementItem(id: string, at: number, patch: Partial<SessionListItemDto> = {}): SessionListItemDto {
  return item(id, { lastActivityAt: at, requirement: { remoteRequirementId: "r1", number: 12, title: "订单导出" }, ...patch });
}

function larkItem(id: string, at: number): SessionListItemDto {
  return item(id, {
    lastActivityAt: at,
    externalItem: { externalItemId: "x1", number: 3, title: "报名导出", recordId: "rec1", baseToken: "bas1", tableId: "tbl1" },
  });
}

function pin(kind: SessionPinDto["kind"], targetId: string, pinnedAt: number): SessionPinDto {
  return { kind, targetId, pinnedAt };
}

describe("会话列表 · 按来源分组（纯逻辑）", () => {
  const items = [
    requirementItem("r-new", NOW),
    item("g1", { lastActivityAt: NOW - 1_000 }),
    larkItem("l1", NOW - 2_000),
    item("g2", { lastActivityAt: NOW - 5_000 }),
    requirementItem("r-old", NOW - 9_000),
  ];
  const ids = (model: ReturnType<typeof buildSourceList>) => model.groups.map((group) => [group.key, group.items.map((entry) => entry.id)]);

  it("普通会话一组、每条需求一组，按组内最近活动倒序；来源切换只留对应的组，普通会话只在全部与普通会话里", () => {
    const all = buildSourceList(items, { source: "all", pins: [], statusMatches: keep, keyword: "" });
    expect(ids(all)).toEqual([
      ["requirement:r1", ["r-new", "r-old"]],
      ["general", ["g1", "g2"]],
      ["external_item:x1", ["l1"]],
    ]);
    expect(all.groups[0]).toMatchObject({ kind: "requirement", targetId: "r1", number: 12, title: "订单导出" });
    expect(all.groups[2]?.externalItem).toMatchObject({ recordId: "rec1", baseToken: "bas1", tableId: "tbl1" });
    expect(ids(buildSourceList(items, { source: "general", pins: [], statusMatches: keep, keyword: "" }))).toEqual([["general", ["g1", "g2"]]]);
    expect(ids(buildSourceList(items, { source: "lark", pins: [], statusMatches: keep, keyword: "" }))).toEqual([["external_item:x1", ["l1"]]]);
    expect(ids(buildSourceList(items, { source: "suduo", pins: [], statusMatches: keep, keyword: "" }))).toEqual([["requirement:r1", ["r-new", "r-old"]]]);
  });

  it("置顶：普通会话单个、需求整组进置顶区，后置顶的在前；切换项只留对应来源的置顶", () => {
    const pins = [pin("session", "g2", 100), pin("requirement", "r1", 200), pin("session", "gone", 300)];
    const all = buildSourceList(items, { source: "all", pins, statusMatches: keep, keyword: "" });
    expect(all.pinned.map((entry) => (entry.type === "group" ? entry.group.key : `session:${entry.item.id}`))).toEqual([
      "requirement:r1",
      "session:g2",
    ]);
    expect(ids(all)).toEqual([
      ["general", ["g1"]],
      ["external_item:x1", ["l1"]],
    ]);
    const general = buildSourceList(items, { source: "general", pins, statusMatches: keep, keyword: "" });
    expect(general.pinned.map((entry) => entry.key)).toEqual(["session:g2"]);
    expect(buildSourceList(items, { source: "lark", pins, statusMatches: keep, keyword: "" }).pinned).toEqual([]);
    // 普通会话全被置顶时「普通会话」组不出现。
    const onlyPinned = buildSourceList([item("g1")], { source: "all", pins: [pin("session", "g1", 1)], statusMatches: keep, keyword: "" });
    expect(onlyPinned.groups).toEqual([]);
  });

  it("状态筛选与搜索：只留命中的会话；搜到需求编号或标题时整组显示；没有命中的组不出现", () => {
    const byNumber = buildSourceList(items, { source: "all", pins: [], statusMatches: keep, keyword: "req-12" });
    expect(ids(byNumber)).toEqual([["requirement:r1", ["r-new", "r-old"]]]);
    const byLark = buildSourceList(items, { source: "all", pins: [], statusMatches: keep, keyword: "报名导出" });
    expect(ids(byLark)).toEqual([["external_item:x1", ["l1"]]]);
    const byTitle = buildSourceList(items, { source: "all", pins: [], statusMatches: keep, keyword: "会话 g2" });
    expect(ids(byTitle)).toEqual([["general", ["g2"]]]);
    const onlyOld = buildSourceList(items, { source: "all", pins: [], statusMatches: (entry) => entry.id === "r-old", keyword: "req-12" });
    expect(ids(onlyOld)).toEqual([["requirement:r1", ["r-old"]]]);
  });

  it("组的编号、标题取组里最近一个记了的会话；所有会话都没记的需求列出来补名", () => {
    const legacy = [
      item("a", { requirement: { remoteRequirementId: "r9", number: null, title: null } }),
      item("b", { lastActivityAt: NOW - 1_000, requirement: { remoteRequirementId: "r9", number: 7, title: null } }),
      requirementItem("c", NOW - 2_000),
    ];
    const model = buildSourceList(legacy, { source: "all", pins: [], statusMatches: keep, keyword: "" });
    expect(model.groups[0]).toMatchObject({ key: "requirement:r9", number: 7, title: null });
    expect(requirementsMissingSnapshot(legacy)).toEqual(["r9"]);
    // 补来的编号、标题填进组里，按它们也搜得到（快照里有的优先）。
    const fallbacks = new Map([["r9", { number: 9, title: "首页改版" }]]);
    const filled = buildSourceList(legacy, { source: "all", pins: [], statusMatches: keep, keyword: "首页改版", fallbacks });
    expect(filled.groups.map((group) => [group.key, group.number, group.title, group.items.length])).toEqual([["requirement:r9", 7, "首页改版", 2]]);
  });

  it("折叠时组头汇总：等你确认 > 失败 > 运行中；地址里只认三个来源", () => {
    expect(groupAttention(["running", "error", "approval"])).toBe("approval");
    expect(groupAttention(["running", "error"])).toBe("error");
    expect(groupAttention(["completed", "running"])).toBe("running");
    expect(groupAttention(["completed", "idle"])).toBeNull();
    expect(["general", "lark", "suduo", "all", "x", undefined].map(sessionSourceParam)).toEqual(["general", "lark", "suduo", undefined, undefined, undefined]);
  });
});

describe("会话列表 · 分组界面", () => {
  beforeEach(() => window.localStorage.clear());

  const rowsOf = (node: ParentNode) => [...node.querySelectorAll('[data-testid="session-row"]')].map((row) => row.getAttribute("data-session-id"));
  const group = (node: ParentNode, key: string) => node.querySelector<HTMLElement>(`[data-testid="session-group"][data-group-key="${key}"]`);
  const openMenu = async (label: string) => {
    const trigger = document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
    await act(async () => {
      trigger?.focus();
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
  };
  const menuItem = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((entry) => entry.textContent === text);
  /** 点菜单项：等上一个菜单关完、焦点回到触发按钮，再开下一个（否则时好时坏）。 */
  const choose = async (text: string) => {
    const entry = menuItem(text);
    expect(entry, text).toBeDefined();
    await act(async () => entry?.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  };

  it("来源切换：全部在前；没接 Lark 时没有「Lark 看板」；切换交给调用方", async () => {
    const onSourceChange = vi.fn();
    const node = await render(<SessionList {...baseProps} items={[item("g1")]} filter="all" onSourceChange={onSourceChange} />);
    const options = () => [...node.querySelectorAll<HTMLElement>('[data-testid="session-list-source"] > *')];
    expect(options().map((option) => option.textContent)).toEqual(["全部", "普通会话", "SuDuo 看板"]);
    expect(options()[0]?.getAttribute("data-state")).toBe("on");
    await act(async () => options()[1]?.click());
    expect(onSourceChange).toHaveBeenCalledWith("general");
    await act(async () =>
      root?.render(<TooltipProvider><SessionList {...baseProps} items={[item("g1")]} filter="all" larkAvailable onSourceChange={onSourceChange} /></TooltipProvider>),
    );
    expect(options().map((option) => option.textContent)).toEqual(["全部", "普通会话", "Lark 看板", "SuDuo 看板"]);
    // 房间任务不分来源。
    await act(async () =>
      root?.render(<TooltipProvider><SessionList {...baseProps} items={[]} filter="room-tasks" onSourceChange={onSourceChange} /></TooltipProvider>),
    );
    expect(node.querySelector('[data-testid="session-list-source"]')).toBeNull();
  });

  it("组可折叠，按项目记住；折叠后组头显示组里最需要处理的状态（等你确认在闪）", async () => {
    const items = [
      requirementItem("r-a", NOW, { runStatus: { running: false, pendingApprovals: 1, lastTurnOutcome: null } }),
      requirementItem("r-b", NOW - 1_000, { runStatus: { running: true, pendingApprovals: 0, lastTurnOutcome: null } }),
      item("g1", { lastActivityAt: NOW - 2_000 }),
    ];
    const node = await render(<SessionList {...baseProps} items={items} filter="all" collapseScope="p1" />);
    expect(group(node, "requirement:r1")?.querySelector('[data-testid="session-group-attention"]')).toBeNull();
    await act(async () => group(node, "requirement:r1")?.querySelector<HTMLButtonElement>('[data-testid="session-group-toggle"]')?.click());
    expect(group(node, "requirement:r1")?.getAttribute("data-collapsed")).toBe("true");
    expect(rowsOf(node)).toEqual(["g1"]);
    const attention = group(node, "requirement:r1")?.querySelector<HTMLElement>('[data-testid="session-group-attention"]');
    expect(attention?.dataset["status"]).toBe("approval");
    expect(attention?.querySelector(".animate-blink")).not.toBeNull();
    expect(JSON.parse(window.localStorage.getItem("suduo.sessions.collapsed.p1") ?? "[]")).toEqual(["requirement:r1"]);

    await act(async () => root?.unmount());
    const again = await render(<SessionList {...baseProps} items={items} filter="all" collapseScope="p1" />);
    expect(group(again, "requirement:r1")?.getAttribute("data-collapsed")).toBe("true");
    // 筛选或搜索时命中的组临时展开，不改记住的折叠。
    await act(async () =>
      root?.render(<TooltipProvider><SessionList {...baseProps} items={items} filter="needs-me" collapseScope="p1" /></TooltipProvider>),
    );
    expect(rowsOf(again)).toEqual(["r-a"]);
    expect(JSON.parse(window.localStorage.getItem("suduo.sessions.collapsed.p1") ?? "[]")).toEqual(["requirement:r1"]);
  });

  it("筛选或搜索时点组头只在这一轮里折叠，不写进记住的折叠", async () => {
    const items = [requirementItem("r-a", NOW), item("g1", { lastActivityAt: NOW - 1_000 })];
    const node = await render(<SessionList {...baseProps} items={items} filter="all" keyword="会话" collapseScope="p1" />);
    const toggle = () => group(node, "requirement:r1")?.querySelector<HTMLButtonElement>('[data-testid="session-group-toggle"]');
    await act(async () => toggle()?.click());
    expect(group(node, "requirement:r1")?.getAttribute("data-collapsed")).toBe("true");
    expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle()?.click());
    expect(group(node, "requirement:r1")?.getAttribute("data-collapsed")).toBe("false");
    await act(async () => toggle()?.click());
    expect(window.localStorage.getItem("suduo.sessions.collapsed.p1")).toBeNull();
    // 清掉搜索：回到记住的状态（没记过 = 展开）。
    await act(async () =>
      root?.render(<TooltipProvider><SessionList {...baseProps} items={items} filter="all" keyword="" collapseScope="p1" /></TooltipProvider>),
    );
    expect(group(node, "requirement:r1")?.getAttribute("data-collapsed")).toBe("false");
  });

  it("选中的会话被别的会话挤到 5 条之后，仍然显示到它", async () => {
    const items = Array.from({ length: 7 }, (_, index) => item(`g${String(index)}`, { lastActivityAt: NOW - index * 1_000 }));
    const node = await render(<SessionList {...baseProps} items={items} filter="all" activeSessionId="g3" />);
    expect(rowsOf(node)).toEqual(["g0", "g1", "g2", "g3", "g4"]);
    // g5、g6 有了新活动，排到前面；g3 落到第 6 位。
    const resorted = [items[5], items[6], items[0], items[1], items[2], items[3], items[4]].map((entry, index) => ({
      ...(entry as SessionListItemDto),
      lastActivityAt: NOW - index * 1_000,
    }));
    await act(async () =>
      root?.render(<TooltipProvider><SessionList {...baseProps} items={resorted} filter="all" activeSessionId="g3" /></TooltipProvider>),
    );
    expect(rowsOf(node)).toEqual(["g5", "g6", "g0", "g1", "g2", "g3"]);
    expect(node.querySelector('[data-testid="session-group-more"]')?.textContent).toBe("还有 1 个");
  });

  it("组里先显示 5 条，点「还有 N 个」展开；打开的会话在折叠的组里或排在后面时自动露出来", async () => {
    const items = Array.from({ length: 7 }, (_, index) => item(`g${String(index)}`, { lastActivityAt: NOW - index * 1_000 }));
    const node = await render(<SessionList {...baseProps} items={items} filter="all" collapseScope="p1" />);
    expect(rowsOf(node)).toHaveLength(5);
    const more = node.querySelector<HTMLButtonElement>('[data-testid="session-group-more"]');
    expect(more?.textContent).toBe("还有 2 个");
    await act(async () => more?.click());
    expect(rowsOf(node)).toHaveLength(7);

    await act(async () => root?.unmount());
    window.localStorage.setItem("suduo.sessions.collapsed.p1", JSON.stringify(["general"]));
    const collapsed = await render(<SessionList {...baseProps} items={items} filter="all" collapseScope="p1" activeSessionId="g6" />);
    expect(group(collapsed, "general")?.getAttribute("data-collapsed")).toBe("false");
    expect(rowsOf(collapsed)).toContain("g6");
    // 之后人再折叠，不会被拉回来。
    await act(async () => group(collapsed, "general")?.querySelector<HTMLButtonElement>('[data-testid="session-group-toggle"]')?.click());
    expect(group(collapsed, "general")?.getAttribute("data-collapsed")).toBe("true");
  });

  it("置顶：普通会话的菜单是「置顶」，需求会话是「置顶这条需求」；置顶的在最上面的置顶区", async () => {
    const onPin = vi.fn();
    const onUnpin = vi.fn();
    const items = [requirementItem("r-a", NOW), item("g1", { lastActivityAt: NOW - 1_000 })];
    const node = await render(<SessionList {...baseProps} items={items} filter="all" onPin={onPin} onUnpin={onUnpin} />);
    expect(node.querySelector('[data-testid="session-pinned"]')).toBeNull();
    await openMenu("会话「会话 g1」的更多操作");
    await choose("置顶");
    expect(onPin).toHaveBeenCalledWith("session", "g1");
    await openMenu("会话「会话 r-a」的更多操作");
    await choose("置顶这条需求");
    expect(onPin).toHaveBeenCalledWith("requirement", "r1");

    const pins = [pin("session", "g1", 1), pin("requirement", "r1", 2)];
    await act(async () =>
      root?.render(<TooltipProvider><SessionList {...baseProps} items={items} filter="all" pins={pins} onPin={onPin} onUnpin={onUnpin} /></TooltipProvider>),
    );
    const pinned = node.querySelector('[data-testid="session-pinned"]');
    expect(rowsOf(pinned ?? document)).toEqual(["r-a", "g1"]);
    expect(group(pinned ?? document, "requirement:r1")).not.toBeNull();
    expect(group(node, "general")).toBeNull();
    await openMenu("会话「会话 g1」的更多操作");
    await choose("取消置顶");
    expect(onUnpin).toHaveBeenCalledWith("session", "g1");
    await openMenu("「REQ-12 订单导出」的更多操作");
    await choose("取消置顶");
    expect(onUnpin).toHaveBeenCalledWith("requirement", "r1");
  });

  it("用键盘置顶后，焦点落到挪过去之后的「…」上（行与组头都是）", async () => {
    const onPin = vi.fn();
    const onUnpin = vi.fn();
    const items = [requirementItem("r-a", NOW), item("g1", { lastActivityAt: NOW - 1_000 })];
    const rerender = async (pins: SessionPinDto[]) =>
      act(async () =>
        root?.render(<TooltipProvider><SessionList {...baseProps} items={items} filter="all" pins={pins} onPin={onPin} onUnpin={onUnpin} /></TooltipProvider>),
      );
    const node = await render(<SessionList {...baseProps} items={items} filter="all" onPin={onPin} onUnpin={onUnpin} />);
    await openMenu("会话「会话 g1」的更多操作");
    await choose("置顶");
    await rerender([pin("session", "g1", 1)]);
    const rowTrigger = node.querySelector('[data-testid="session-pinned"] [data-session-id="g1"] button[aria-haspopup="menu"]');
    expect(rowTrigger).not.toBeNull();
    expect(document.activeElement).toBe(rowTrigger);

    await openMenu("「REQ-12 订单导出」的更多操作");
    await choose("置顶");
    await rerender([pin("session", "g1", 1), pin("requirement", "r1", 2)]);
    const groupTrigger = node.querySelector('[data-testid="session-pinned"] [data-group-key="requirement:r1"] > div button[aria-haspopup="menu"]');
    expect(groupTrigger).not.toBeNull();
    expect(document.activeElement).toBe(groupTrigger);
  });

  it("组头：在这条需求下开始会话、打开需求；老会话没记标题时用补来的名字", async () => {
    const onNewSessionInGroup = vi.fn();
    const onOpenGroup = vi.fn();
    const items = [larkItem("l1", NOW), item("old", { requirement: { remoteRequirementId: "r9", number: null, title: null } })];
    const node = await render(
      <SessionList
        {...baseProps}
        items={items}
        filter="all"
        larkAvailable
        onNewSessionInGroup={onNewSessionInGroup}
        onOpenGroup={onOpenGroup}
        groupFallbacks={new Map([["r9", { number: 9, title: "优惠券过期提醒" }]])}
      />,
    );
    await act(async () => group(node, "external_item:x1")?.querySelector<HTMLButtonElement>('[data-testid="session-group-new"]')?.click());
    expect(onNewSessionInGroup).toHaveBeenCalledWith(expect.objectContaining({ key: "external_item:x1", title: "报名导出" }));
    await openMenu("「LK-3 报名导出」的更多操作");
    await choose("打开需求");
    expect(onOpenGroup).toHaveBeenCalledWith(expect.objectContaining({ key: "external_item:x1" }));
    expect(group(node, "requirement:r9")?.querySelector('[data-testid="session-group-toggle"]')?.textContent).toContain("REQ-9优惠券过期提醒");
    // 「普通会话」组没有这些按钮。
    expect(group(node, "general")).toBeNull();
  });

  it("行：Agent 名一律显示（含 Codex），等你确认写明数量；行上不再有需求编号", async () => {
    const items = [
      requirementItem("r-a", NOW, { agentId: "codex", runStatus: { running: false, pendingApprovals: 2, lastTurnOutcome: null } }),
    ];
    const node = await render(<SessionList {...baseProps} items={items} filter="all" />);
    const row = node.querySelector('[data-testid="session-row"]');
    expect(row?.querySelector('[data-testid="session-row-agent"]')?.textContent).toBe("codex");
    expect(row?.querySelector('[data-testid="session-row-approval"]')?.textContent).toBe("等你确认（2 项）");
    expect(row?.textContent).not.toContain("REQ-12");
  });
});
