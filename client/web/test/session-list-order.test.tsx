// @vitest-environment jsdom

import type { CollisionDetection } from "@dnd-kit/core";
import type { SessionListItemDto, SessionPinDto } from "@suduo/client-contracts";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { SessionList } from "../src/features/sessions/SessionList.js";
import { buildSourceList, containerKeys, orderGroupSessions, topLevelSessionKeys } from "../src/features/sessions/session-list.js";
import {
  applyStoredOrder,
  generalSplitsByDay,
  keepHidden,
  moveKey,
  parseSortableId,
  sameContainerCollision,
  sortableId,
  toListOrder,
  withContainerOrder,
  type ListOrder,
} from "../src/features/sessions/session-order.js";

/** 会话列表拖动排序：顺序模型（纯函数）与「移动」菜单、恢复入口。 */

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
    createdAt: NOW - 3 * DAY,
    updatedAt: NOW - 3 * DAY,
    lastActivityAt: NOW,
    version: 1,
    threads: [],
    project: { id: "local-1", name: "订单中心", rootPath: "/code/order", state: "active", remoteProjectId: "p1" },
    requirement: null,
    preview: null,
    runStatus: { running: false, pendingApprovals: 0, lastTurnOutcome: null },
    ...patch,
  } as SessionListItemDto;
}

function requirementItem(id: string, at: number, requirementId = "r1", patch: Partial<SessionListItemDto> = {}): SessionListItemDto {
  return item(id, { lastActivityAt: at, requirement: { remoteRequirementId: requirementId, number: 12, title: "订单导出" }, ...patch });
}

function larkItem(id: string, at: number, itemId: string, number: number): SessionListItemDto {
  return item(id, {
    lastActivityAt: at,
    externalItem: { externalItemId: itemId, number, title: `行 ${String(number)}`, recordId: `rec-${itemId}`, baseToken: "bas1", tableId: "tbl1" },
  });
}

function pin(kind: SessionPinDto["kind"], targetId: string, pinnedAt: number): SessionPinDto {
  return { kind, targetId, pinnedAt };
}

const orderOf = (entries: Record<string, string[]>): ListOrder => new Map(Object.entries(entries));

describe("会话列表拖动排序 · 顺序模型", () => {
  it("套用记下的顺序：没记过原样；记过的按位置，不在里面的（新出现的）排最上面、之间保持默认顺序", () => {
    const key = (value: string) => value;
    expect(applyStoredOrder(["a", "b", "c"], key, undefined)).toEqual(["a", "b", "c"]);
    expect(applyStoredOrder(["a", "b", "c"], key, [])).toEqual(["a", "b", "c"]);
    expect(applyStoredOrder(["a", "b", "c", "d"], key, ["c", "a", "gone"])).toEqual(["b", "d", "c", "a"]);
  });

  it("写回前放回这会儿不在这一处的项（置顶着的）：跟在记下顺序里的前一项后面；已经没了的丢掉（复核 M1）", () => {
    expect(keepHidden(["d", "b", "a"], undefined, keep)).toEqual(["d", "b", "a"]);
    expect(keepHidden(["d", "b", "a"], ["d", "c", "b", "a"], keep)).toEqual(["d", "c", "b", "a"]);
    expect(keepHidden(["b", "a"], ["c", "x", "b", "a"], (key) => key !== "x")).toEqual(["c", "b", "a"]);
    // 新出现的（不在记下的顺序里）照样在最上面；放回的项跟着它记下时的前一项。
    expect(keepHidden(["n", "d", "b", "a"], ["d", "c", "b", "a"], keep)).toEqual(["n", "d", "c", "b", "a"]);
    expect(keepHidden(["d", "b"], ["d", "c", "e", "b"], keep)).toEqual(["d", "c", "e", "b"]);
  });

  it("在完整顺序上挪动：等价于 arrayMove；找不到或没挪动不用写", () => {
    expect(moveKey(["a", "b", "c", "d"], "a", "c")).toEqual(["b", "c", "a", "d"]);
    expect(moveKey(["a", "b", "c", "d"], "d", "b")).toEqual(["a", "d", "b", "c"]);
    // 移到最上 = 挪到完整顺序的第一项。
    expect(moveKey(["a", "b", "c"], "c", "a")).toEqual(["c", "a", "b"]);
    expect(moveKey(["a", "b"], "a", "a")).toBeNull();
    expect(moveKey(["a", "b"], "x", "a")).toBeNull();
    expect(moveKey(["a", "b"], "a", "x")).toBeNull();
  });

  it("来源切换下只调看得见的项之间的先后：拖到某项上面就在它上面，看不见的项保持原来的先后", () => {
    // 完整顺序：L1、S1（SuDuo，Lark 看板里看不见）、L2、L3。
    const full = ["external_item:l1", "requirement:s1", "external_item:l2", "external_item:l3"];
    // 在 Lark 看板里把 L3 拖到 L1 上（看得见的是 L1、L2、L3）。
    const next = moveKey(full, "external_item:l3", "external_item:l1");
    expect(next).toEqual(["external_item:l3", "external_item:l1", "requirement:s1", "external_item:l2"]);
    expect(next?.filter((key) => key.startsWith("external_item:"))).toEqual(["external_item:l3", "external_item:l1", "external_item:l2"]);
    // 下移 L1（看得见的下一项是 L2）：落在 L2 下面；S1 仍在 L1 之前那段里，相对先后不变。
    expect(moveKey(full, "external_item:l1", "external_item:l2")).toEqual(["requirement:s1", "external_item:l2", "external_item:l1", "external_item:l3"]);
  });

  it("buildSourceList 带顺序：组这一层、置顶区、组里各自按人排，新出现的在上；组里子会话跟着父会话", () => {
    const items = [
      requirementItem("r-new", NOW, "r1"),
      item("g1", { lastActivityAt: NOW - 1_000 }),
      larkItem("l1", NOW - 2_000, "x1", 3),
      item("g2", { lastActivityAt: NOW - 3_000 }),
      item("g2-child", { lastActivityAt: NOW - 500, parentSessionId: "g2", relation: "continue" }),
      requirementItem("r-old", NOW - 9_000, "r1"),
      requirementItem("r9", NOW - 10_000, "r9"),
    ];
    const order = orderOf({
      groups: ["general", "external_item:x1", "requirement:r1"],
      "group:general": ["session:g2", "session:g1"],
      "group:requirement:r1": ["session:r-old"],
      pinned: ["session:p1"],
    });
    const model = buildSourceList(items, { source: "all", pins: [], statusMatches: keep, keyword: "", order });
    // r9 是记下顺序之后才出现的组：排最上面。
    expect(model.groups.map((group) => group.key)).toEqual(["requirement:r9", "general", "external_item:x1", "requirement:r1"]);
    // 普通会话组：g2（连同它的子会话）在 g1 前面；子会话不在记下的顺序里，仍挂在父会话下面。
    const general = model.groups.find((group) => group.key === "general");
    expect(topLevelSessionKeys(general?.items ?? [])).toEqual(["session:g2", "session:g1"]);
    expect(containerKeys(model, "group:general")).toEqual(["session:g2", "session:g1"]);
    // r-new 是新会话：排在记下的 r-old 前面。
    expect(model.groups.find((group) => group.key === "requirement:r1")?.items.map((entry) => entry.id)).toEqual(["r-new", "r-old"]);

    // 置顶区：默认后置顶的在上；记过之后按人排，新置顶的在上。
    const pins = [pin("session", "g1", 100), pin("requirement", "r1", 200), pin("session", "g2", 300)];
    const pinnedDefault = buildSourceList(items, { source: "all", pins, statusMatches: keep, keyword: "" });
    expect(containerKeys(pinnedDefault, "pinned")).toEqual(["session:g2", "requirement:r1", "session:g1"]);
    const pinnedOrdered = buildSourceList(items, {
      source: "all",
      pins,
      statusMatches: keep,
      keyword: "",
      order: orderOf({ pinned: ["session:g1", "requirement:r1"] }),
    });
    expect(containerKeys(pinnedOrdered, "pinned")).toEqual(["session:g2", "session:g1", "requirement:r1"]);
    // 状态筛选时只显示命中的，顺序同上：父会话没命中、只剩子会话时，子会话落在父会话的位置（不跳到最上面）。
    const filtered = buildSourceList(items, { source: "all", pins: [], statusMatches: (entry) => entry.id !== "g2", keyword: "", order });
    expect(filtered.groups.find((group) => group.key === "general")?.items.map((entry) => entry.id)).toEqual(["g2-child", "g1"]);
    const reversed = buildSourceList(items, {
      source: "all",
      pins: [],
      statusMatches: (entry) => entry.id !== "g2",
      keyword: "",
      order: orderOf({ "group:general": ["session:g1", "session:g2"] }),
    });
    expect(reversed.groups.find((group) => group.key === "general")?.items.map((entry) => entry.id)).toEqual(["g1", "g2-child"]);
    // 上级都没记过的（新会话连同它的子会话）才排最上面。
    expect(orderGroupSessions([item("n"), item("n-child", { parentSessionId: "n" }), item("old")], ["session:old"]).map((entry) => entry.id)).toEqual([
      "n",
      "n-child",
      "old",
    ]);
  });

  it("「普通会话」切换项：组里没记过顺序时分今天 / 昨天 / 更早，记过之后不分段；接口数据转成查表", () => {
    expect(generalSplitsByDay(undefined)).toBe(true);
    expect(generalSplitsByDay(orderOf({ groups: ["general"] }))).toBe(true);
    expect(generalSplitsByDay(orderOf({ "group:general": ["session:a"] }))).toBe(false);
    const order = toListOrder({ items: [{ container: "groups", items: ["general"] }, { container: "pinned", items: [] }] });
    expect([...order.keys()]).toEqual(["groups"]);
    expect([...withContainerOrder(order, "groups", []).keys()]).toEqual([]);
    expect(withContainerOrder(order, "pinned", ["session:a"]).get("pinned")).toEqual(["session:a"]);
  });

  it("拖动落点只认同一处：指针在这一处范围外没有落点；范围内取指针所在或最近的一项", () => {
    expect(parseSortableId(sortableId("group:requirement:r1", "session:a"))).toEqual({ container: "group:requirement:r1", key: "session:a" });
    expect(parseSortableId("plain")).toBeNull();
    const rect = (top: number, height = 40) => ({ top, bottom: top + height, left: 0, right: 240, width: 240, height });
    const ids = {
      a: sortableId("group:general", "session:a"),
      b: sortableId("group:general", "session:b"),
      c: sortableId("group:general", "session:c"),
      other: sortableId("group:requirement:r1", "session:x"),
      groups: sortableId("groups", "general"),
    };
    const containers = [ids.a, ids.b, ids.c, ids.other, ids.groups].map((id) => ({ id, disabled: id === ids.c }));
    const droppableRects = new Map([
      [ids.a, rect(100)],
      [ids.b, rect(144)],
      [ids.c, rect(188)],
      [ids.other, rect(300)],
      [ids.groups, rect(80, 300)],
    ]);
    const collide = (y: number, x = 100) =>
      sameContainerCollision({
        active: { id: ids.a },
        droppableContainers: containers,
        droppableRects,
        pointerCoordinates: { x, y },
        collisionRect: rect(y),
      } as unknown as Parameters<CollisionDetection>[0]).map((collision) => collision.id);
    expect(collide(150)).toEqual([ids.b]);
    // 两项之间的空隙：取最近的。
    expect(collide(142)).toEqual([ids.a]);
    // 不能拖的项（disabled）不当落点；在 b 下面一点仍算这一处，落在 b。
    expect(collide(190)).toEqual([ids.b]);
    // 拖到别的组、拖出列表：没有落点（不让位，松手放回）。
    expect(collide(320)).toEqual([]);
    expect(collide(150, 400)).toEqual([]);
  });
});

let root: Root | null = null;

async function render(element: ReactElement): Promise<HTMLElement> {
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root?.render(<TooltipProvider>{element}</TooltipProvider>));
  return container;
}

async function rerender(element: ReactElement) {
  await act(async () => root?.render(<TooltipProvider>{element}</TooltipProvider>));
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

const rowsOf = (node: ParentNode) => [...node.querySelectorAll('[data-testid="session-row"]')].map((row) => row.getAttribute("data-session-id"));
const groupsOf = (node: ParentNode) => [...node.querySelectorAll('[data-testid="session-group"]')].map((group) => group.getAttribute("data-group-key"));
const openMenu = async (label: string) => {
  const trigger = document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  expect(trigger, label).not.toBeNull();
  await act(async () => {
    trigger?.focus();
    trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
};
const menuItem = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((entry) => entry.textContent === text);
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
const openMove = async () => {
  const trigger = document.querySelector<HTMLElement>('[data-testid="session-move"]');
  expect(trigger).not.toBeNull();
  await act(async () => trigger?.click());
};
const choose = async (text: string) => {
  const entry = menuItem(text);
  expect(entry, text).toBeDefined();
  await act(async () => entry?.click());
  await settle();
};
const closeMenus = async () => {
  await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await settle();
};

describe("会话列表拖动排序 · 「移动」菜单与恢复", () => {
  beforeEach(() => window.localStorage.clear());

  const groupItems = [requirementItem("a", NOW), requirementItem("b", NOW - 1_000), requirementItem("c", NOW - 2_000), item("g1", { lastActivityAt: NOW - 5_000 })];

  it("行的「…」→「移动」：下移写入这一处的完整顺序、界面立刻按新顺序显示，焦点跟到新位置的「…」；到头的置灰", async () => {
    const onReorder = vi.fn();
    const node = await render(<SessionList {...baseProps} items={groupItems} filter="all" onReorder={onReorder} />);
    expect(rowsOf(node)).toEqual(["a", "b", "c", "g1"]);
    await openMenu("会话「会话 a」的更多操作");
    await openMove();
    expect(menuItem("移到最上")?.getAttribute("data-disabled")).toBe("");
    expect(menuItem("上移")?.getAttribute("data-disabled")).toBe("");
    expect(menuItem("下移")?.hasAttribute("data-disabled")).toBe(false);
    await closeMenus();

    await openMenu("会话「会话 b」的更多操作");
    await openMove();
    await choose("下移");
    expect(onReorder).toHaveBeenCalledWith("group:requirement:r1", ["session:a", "session:c", "session:b"]);
    expect(rowsOf(node)).toEqual(["a", "c", "b", "g1"]);
    expect(document.activeElement).toBe(node.querySelector('[data-session-id="b"] button[aria-haspopup="menu"]'));

    await openMenu("会话「会话 b」的更多操作");
    await openMove();
    expect(menuItem("下移")?.getAttribute("data-disabled")).toBe("");
    await choose("移到最上");
    expect(onReorder).toHaveBeenLastCalledWith("group:requirement:r1", ["session:b", "session:a", "session:c"]);
    expect(rowsOf(node)).toEqual(["b", "a", "c", "g1"]);
  });

  it("组的「⋯」→「移动」：在来源切换下只在看得见的组之间挪，写入组这一层的完整顺序", async () => {
    const onReorder = vi.fn();
    const items = [requirementItem("s", NOW, "s1"), larkItem("l1", NOW - 1_000, "x1", 1), item("g", { lastActivityAt: NOW - 2_000 }), larkItem("l2", NOW - 3_000, "x2", 2)];
    const node = await render(<SessionList {...baseProps} items={items} filter="all" source="lark" larkAvailable onReorder={onReorder} />);
    expect(groupsOf(node)).toEqual(["external_item:x1", "external_item:x2"]);
    await openMenu("「LK-2 行 2」的更多操作");
    await openMove();
    await choose("上移");
    expect(onReorder).toHaveBeenCalledWith("groups", ["requirement:s1", "external_item:x2", "external_item:x1", "general"]);
    expect(groupsOf(node)).toEqual(["external_item:x2", "external_item:x1"]);
  });

  it("筛选、搜索、房间任务、缩进的子会话没有「移动」；不传 onReorder 也没有", async () => {
    const items = [
      requirementItem("a", NOW, "r1", { runStatus: { running: false, pendingApprovals: 1, lastTurnOutcome: null } }),
      ...groupItems.slice(1),
      item("child", { lastActivityAt: NOW - 6_000, parentSessionId: "g1", relation: "continue" }),
    ];
    const node = await render(<SessionList {...baseProps} items={items} filter="all" onReorder={vi.fn()} />);
    await openMenu("会话「会话 child」的更多操作");
    expect(document.querySelector('[data-testid="session-move"]')).toBeNull();
    await closeMenus();
    await openMenu("会话「会话 g1」的更多操作");
    expect(document.querySelector('[data-testid="session-move"]')).not.toBeNull();
    await closeMenus();

    for (const props of [{ filter: "needs-me" as const }, { filter: "all" as const, keyword: "会话" }]) {
      await rerender(<SessionList {...baseProps} items={items} {...props} onReorder={vi.fn()} />);
      await openMenu("会话「会话 a」的更多操作");
      expect(document.querySelector('[data-testid="session-move"]'), JSON.stringify(props)).toBeNull();
      await closeMenus();
    }
    await rerender(<SessionList {...baseProps} items={items} filter="all" />);
    await openMenu("会话「会话 a」的更多操作");
    expect(document.querySelector('[data-testid="session-move"]')).toBeNull();
    await closeMenus();
    expect(rowsOf(node)).toContain("child");
  });

  it("置顶期间在同一处挪动：写入的完整顺序保留置顶项原来的位置，取消置顶后回到原位（复核 M1）", async () => {
    const onReorder = vi.fn();
    const items = ["a", "b", "c", "d"].map((id, index) => item(id, { lastActivityAt: NOW - index * 1_000 }));
    const order = orderOf({ "group:general": ["session:d", "session:c", "session:b", "session:a"] });
    const node = await render(<SessionList {...baseProps} items={items} filter="all" order={order} pins={[pin("session", "c", NOW)]} onReorder={onReorder} />);
    expect(rowsOf(node)).toEqual(["c", "d", "b", "a"]);
    await openMenu("会话「会话 a」的更多操作");
    await openMove();
    await choose("上移");
    expect(onReorder).toHaveBeenCalledWith("group:general", ["session:d", "session:c", "session:a", "session:b"]);
    // 取消置顶：c 回到 d 后面，不跑到最上面。
    await rerender(<SessionList {...baseProps} items={items} filter="all" order={orderOf({ "group:general": onReorder.mock.calls[0]![1] as string[] })} pins={[]} onReorder={onReorder} />);
    expect(rowsOf(node)).toEqual(["d", "c", "a", "b"]);
  });

  it("恢复默认后原来的「排序」按钮没了：焦点放到列表标题上，不落回页面开头（复核 L6）", async () => {
    const onResetOrder = vi.fn();
    const items = [item("g1", { lastActivityAt: NOW - 1_000 }), item("g2", { lastActivityAt: NOW - 2_000 })];
    const node = await render(<SessionList {...baseProps} items={items} filter="all" order={orderOf({ "group:general": ["session:g2", "session:g1"] })} onResetOrder={onResetOrder} />);
    await openMenu("排序");
    await choose("全部恢复默认顺序");
    await rerender(<SessionList {...baseProps} items={items} filter="all" order={new Map()} onResetOrder={onResetOrder} />);
    expect(node.querySelector('[data-testid="session-order-menu"]')).toBeNull();
    expect(document.activeElement).toBe(node.querySelector("h2"));
  });

  it("「普通会话」切换项：「排序」里有普通会话的组内恢复（平铺时没有组头，复核 L5）", async () => {
    const onResetOrder = vi.fn();
    const items = [item("g1", { lastActivityAt: NOW - 1_000 }), item("g2", { lastActivityAt: NOW - 2_000 })];
    await render(
      <SessionList {...baseProps} items={items} filter="all" source="general" onSourceChange={() => undefined} order={orderOf({ "group:general": ["session:g2", "session:g1"] })} onResetOrder={onResetOrder} />,
    );
    await openMenu("排序");
    await choose("普通会话恢复默认顺序");
    expect(onResetOrder).toHaveBeenCalledWith("group:general");
  });

  it("恢复默认顺序：拖过的组才有「组内恢复默认顺序」（普通会话组也有了「⋯」）；列表头部「排序」有记下的顺序才出现", async () => {
    const onResetOrder = vi.fn();
    const items = [requirementItem("a", NOW), item("g1", { lastActivityAt: NOW - 1_000 }), item("g2", { lastActivityAt: NOW - 2_000 })];
    const node = await render(<SessionList {...baseProps} items={items} filter="needs-me" onResetOrder={onResetOrder} />);
    expect(node.querySelector('[data-testid="session-order-menu"]')).toBeNull();

    const order = orderOf({ "group:general": ["session:g2", "session:g1"] });
    await rerender(<SessionList {...baseProps} items={items} filter="all" order={order} onResetOrder={onResetOrder} />);
    expect(rowsOf(node)).toEqual(["a", "g2", "g1"]);
    await openMenu("「普通会话」的更多操作");
    expect(document.querySelector('[data-testid="session-move"]')).toBeNull();
    await choose("组内恢复默认顺序");
    expect(onResetOrder).toHaveBeenCalledWith("group:general");
    expect(document.querySelector('[aria-label="「REQ-12 订单导出」的更多操作"]')).toBeNull();

    await openMenu("排序");
    await choose("全部恢复默认顺序");
    expect(onResetOrder).toHaveBeenLastCalledWith(undefined);
  });

  it("「普通会话」切换项：没拖过分今天 / 昨天 / 更早；拖过之后按人排的顺序平铺、不分段", async () => {
    const items = [item("today", { lastActivityAt: NOW }), item("older", { lastActivityAt: NOW - 5 * DAY })];
    const headings = (node: ParentNode) => [...node.querySelectorAll("h3")].map((heading) => heading.textContent);
    const node = await render(<SessionList {...baseProps} items={items} filter="all" source="general" onReorder={vi.fn()} />);
    expect(headings(node)).toEqual(["今天", "更早"]);
    expect(rowsOf(node)).toEqual(["today", "older"]);
    await openMenu("会话「会话 older」的更多操作");
    await openMove();
    await choose("上移");
    expect(headings(node)).toEqual([]);
    expect(rowsOf(node)).toEqual(["older", "today"]);
  });
});

describe("会话列表拖动排序 · 指针拖动（jsdom 里按行号假设布局）", () => {
  const tops: Record<string, number> = { a: 100, b: 150, c: 200, g1: 300 };
  const original = HTMLElement.prototype.getBoundingClientRect;
  beforeEach(() => {
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const id = this.getAttribute("data-session-id") ?? this.querySelector("[data-session-id]")?.getAttribute("data-session-id") ?? null;
      const top = id === null ? undefined : tops[id];
      if (top === undefined) return original.call(this);
      return { x: 0, y: top, top, left: 0, right: 240, bottom: top + 40, width: 240, height: 40, toJSON: () => ({}) } as DOMRect;
    };
  });
  afterEach(() => {
    HTMLElement.prototype.getBoundingClientRect = original;
  });

  const pointer = (type: string, x: number, y: number) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
    Object.defineProperty(event, "isPrimary", { value: true });
    return event;
  };
  const items = [requirementItem("a", NOW), requirementItem("b", NOW - 1_000), requirementItem("c", NOW - 2_000), item("g1", { lastActivityAt: NOW - 5_000 })];
  const drag = async (node: HTMLElement, from: string, path: Array<[number, number]>) => {
    const handle = node.querySelector<HTMLElement>(`[data-session-id="${from}"] > button`);
    const start = tops[from] ?? 0;
    await act(async () => handle?.dispatchEvent(pointer("pointerdown", 100, start + 20)));
    for (const [x, y] of path) {
      await act(async () => document.dispatchEvent(pointer("pointermove", x, y)));
    }
    const [x, y] = path.at(-1) ?? [100, start + 20];
    await act(async () => document.dispatchEvent(pointer("pointerup", x, y)));
    // 松手后那次 click（浏览器会补发）：不该打开会话。
    await act(async () => handle?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
  };

  it("在同一组里拖到别的行上：按完整顺序写入，松手后的 click 不打开会话", async () => {
    const onReorder = vi.fn();
    const onOpen = vi.fn();
    const node = await render(<SessionList {...baseProps} items={items} filter="all" onReorder={onReorder} onOpen={onOpen} />);
    await drag(node, "c", [
      [100, 232],
      [100, 120],
      [100, 118],
    ]);
    expect(onReorder).toHaveBeenCalledWith("group:requirement:r1", ["session:c", "session:a", "session:b"]);
    expect(onOpen).not.toHaveBeenCalled();
    expect(rowsOf(node)).toEqual(["c", "a", "b", "g1"]);
  });

  it("拖到别的组上或拖出列表：不写入、放回原位；只点一下照常打开会话", async () => {
    const onReorder = vi.fn();
    const onOpen = vi.fn();
    const node = await render(<SessionList {...baseProps} items={items} filter="all" onReorder={onReorder} onOpen={onOpen} />);
    await drag(node, "a", [
      [100, 132],
      [100, 320],
      [100, 322],
    ]);
    await drag(node, "a", [
      [100, 132],
      [600, 160],
      [600, 162],
    ]);
    expect(onReorder).not.toHaveBeenCalled();
    expect(rowsOf(node)).toEqual(["a", "b", "c", "g1"]);
    // 拖完 50ms 内的 click 都由 dnd-kit 拦掉；过了这段再点就是普通的点击。
    await act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
    await act(async () => node.querySelector<HTMLElement>('[data-session-id="b"] > button')?.click());
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "b" }));
  });

  it("按住组头拖动整组：写入组这一层；松手后的 click 不折叠组", async () => {
    const onReorder = vi.fn();
    const node = await render(<SessionList {...baseProps} items={items} filter="all" onReorder={onReorder} />);
    const header = node.querySelector<HTMLElement>('[data-group-key="general"] [data-testid="session-group-toggle"]');
    await act(async () => header?.dispatchEvent(pointer("pointerdown", 100, 310)));
    for (const y of [322, 120, 118]) await act(async () => document.dispatchEvent(pointer("pointermove", 100, y)));
    await act(async () => document.dispatchEvent(pointer("pointerup", 100, 118)));
    await act(async () => header?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
    expect(onReorder).toHaveBeenCalledWith("groups", ["general", "requirement:r1"]);
    expect(groupsOf(node)).toEqual(["general", "requirement:r1"]);
    expect(node.querySelector('[data-group-key="general"]')?.getAttribute("data-collapsed")).toBe("false");
  });

  it("筛选时拖不动", async () => {
    const onReorder = vi.fn();
    const node = await render(<SessionList {...baseProps} items={items} filter="all" keyword="会话" onReorder={onReorder} />);
    await drag(node, "c", [
      [100, 232],
      [100, 118],
    ]);
    expect(onReorder).not.toHaveBeenCalled();
  });
});
