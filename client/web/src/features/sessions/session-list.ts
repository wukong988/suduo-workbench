import type { SessionKind, SessionListExternalItemDto, SessionListItemDto, SessionMarkDto, SessionPinDto } from "@suduo/client-contracts";
import { formatExternalItemNumber, formatRequirementNumber } from "@suduo/cloud-contracts";
import { infiniteQueryOptions, queryOptions, type InfiniteData } from "@tanstack/react-query";
import { isToday, isYesterday } from "date-fns";
import { api } from "../../api/client.js";
import { currentLocale } from "../../i18n/locale.js";
import { messagesFor, type Messages } from "../../i18n/messages/index.js";
import { sessionUiStatus, type SessionLiveRunState, type SessionUiStatus } from "../../ui/session-status.js";
import {
  applyStoredOrder,
  GROUPS_CONTAINER,
  groupContainer,
  PINNED_CONTAINER,
  sessionItemKey,
  type ListOrder,
} from "./session-order.js";

/**
 * 会话列表（需求 §4.5）：会话页与侧栏只看当前项目（用户 2026-10-01 改口径），我的工作仍跨本机所有项目；
 * 按最后活动时间倒序。
 * 筛选：全部 / 运行中 / 需要我（等你确认或上一轮失败）/ 房间任务。
 * 来源（会话列表按来源分组与置顶）：全部 / 普通会话 / Lark 看板 / SuDuo 看板；普通会话一组、每条需求一组，置顶在最上面。
 * 「普通会话」切换项与房间任务按今天 / 昨天 / 更早分组（「普通会话」拖过之后不分段，会话列表拖动排序 R6）。
 * 顺序（会话列表拖动排序）：置顶区、组这一层、每个组里各自独立，没拖过按默认顺序，拖过按人排的顺序（session-order.ts）。
 * 房间任务（共享到讨论里的 Codex 在本机执行的隐藏会话）由服务端按 kind 单独列出，普通筛选里没有它们。
 */
/**
 * 状态筛选；`left-projects` = 所属项目已不在我的项目列表里的会话（被移出或退出，项目成员与角色 4.6），跨项目列出。
 */
export type SessionFilter = "all" | "running" | "needs-me" | "room-tasks" | "left-projects";

export const sessionKeys = {
  all: ["sessions"] as const,
  /** remoteProjectId 缺省 = 跨本机所有项目。 */
  list: (state: "active" | "archived", kind: SessionKind = "normal", remoteProjectId?: string) =>
    [
      "sessions",
      "list",
      state,
      ...(kind === "normal" ? [] : [kind]),
      ...(remoteProjectId === undefined ? [] : ["project", remoteProjectId]),
    ] as readonly string[],
  /** 会话关联的 SuDuo 上下文（所属项目、需求）。 */
  context: (sessionId: string) => ["sessions", "context", sessionId] as const,
};

const PAGE_SIZE = 50;

export function sessionListQuery(
  state: "active" | "archived" = "active",
  kind: SessionKind = "normal",
  remoteProjectId?: string,
) {
  return infiniteQueryOptions({
    queryKey: sessionKeys.list(state, kind, remoteProjectId),
    queryFn: ({ pageParam, signal }) =>
      api.listAllSessions(
        {
          state,
          ...(kind === "normal" ? {} : { kind }),
          ...(remoteProjectId === undefined ? {} : { remoteProjectId }),
          limit: PAGE_SIZE,
          ...(pageParam === undefined ? {} : { cursor: pageParam }),
        },
        { signal },
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    // 运行态会变：可见时每 10 秒刷新一次（选中会话另有实时通道）。
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
    staleTime: 5_000,
  });
}

export type SessionListData = InfiniteData<Awaited<ReturnType<typeof api.listAllSessions>>, unknown>;

/** 一次取全时每页的条数（本机服务允许的上限）与最多取几页。 */
const ALL_PAGE_SIZE = 200;
const ALL_MAX_PAGES = 50;

/**
 * 这个项目在本机的全部会话（逐页取完；X7 复核 L4）：要数全的地方用它——卡片上的「会话进行中」、换表 / 断开前告知「会保留 M 个会话」。
 * 只看第一页会漏掉排在后面的。数据与分页查询同形（只有一页），列表缓存的原地修改、整组失效照样适用。
 */
export function allSessionsQuery(state: "active" | "archived", remoteProjectId?: string) {
  return queryOptions({
    queryKey: [...sessionKeys.list(state, "normal", remoteProjectId), "all-pages"] as readonly string[],
    queryFn: async ({ signal }): Promise<SessionListData> => {
      const items: SessionListItemDto[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < ALL_MAX_PAGES; page += 1) {
        const response = await api.listAllSessions(
          { state, ...(remoteProjectId === undefined ? {} : { remoteProjectId }), limit: ALL_PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) },
          { signal },
        );
        items.push(...response.items);
        cursor = response.nextCursor ?? undefined;
        if (cursor === undefined) break;
      }
      // 超过上限没取完时留着下一页的位置（nextCursor 不为空），数数的地方据此不写数字。
      return { pages: [{ items, nextCursor: cursor ?? null }], pageParams: [undefined] };
    },
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
    staleTime: 5_000,
  });
}

/**
 * 在一份会话列表缓存里原地改一条；不是会话列表的缓存（["sessions"] 前缀下还有会话上下文等不分页的，
 * 如 ["sessions","context",id]）原样返回 undefined，调用方跳过。
 */
export function patchSessionListData(data: unknown, id: string, patch: Partial<SessionListItemDto>): SessionListData | undefined {
  if (data === undefined || data === null || !Array.isArray((data as Partial<SessionListData>).pages)) return undefined;
  const list = data as SessionListData;
  return {
    ...list,
    pages: list.pages.map((page) => ({ ...page, items: page.items.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)) })),
  };
}

export function flattenSessions(data: SessionListData | undefined): SessionListItemDto[] {
  if (data === undefined) return [];
  const seen = new Set<string>();
  const items: SessionListItemDto[] = [];
  for (const page of data.pages) {
    for (const item of page.items) {
      // 翻页期间会话变活跃会移到最前：以先出现的为准，不重复显示。
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
  }
  return items;
}

/** 行状态：选中会话优先用实时通道的值，其余用列表里的运行态摘要。 */
export function rowStatus(item: SessionListItemDto, live: SessionLiveRunState | null): SessionUiStatus {
  if (live !== null && live.sessionId === item.id) {
    return sessionUiStatus(item, live.running, live.pendingApprovals, { lastTurnOutcome: live.lastTurnOutcome });
  }
  return sessionUiStatus(item, 0, 0, item.runStatus);
}

export function matchesFilter(status: SessionUiStatus, filter: SessionFilter): boolean {
  // 房间任务：列表本身就是服务端按 kind 取的，不再按状态筛。
  if (filter === "room-tasks" || filter === "left-projects") return true;
  if (filter === "running") return status === "running" || status === "approval";
  if (filter === "needs-me") return status === "approval" || status === "error";
  return true;
}

/** 搜索：标题、需求编号（REQ-12 / 12）、需求标题、项目名、最后一句；有备注时也搜备注（会话列表标记与备注卡片 R8）。 */
export function matchesSearch(item: SessionListItemDto, keyword: string, note: string | null = null): boolean {
  const query = keyword.trim().toLowerCase();
  if (query === "") return true;
  const number = item.requirement?.number ?? null;
  // 从 Lark 行开的会话（X4）：也按短代号（LK-12）与这一行的标题找。
  const external = item.externalItem ?? null;
  const haystack = [
    item.title,
    item.roomTask?.roomName ?? "",
    item.requirement?.title ?? "",
    number === null ? "" : `${formatRequirementNumber(number)} ${number}`,
    external === null ? "" : `${external.number === null ? "" : formatExternalItemNumber("lark", external.number)} ${external.title ?? ""}`,
    item.project.name,
    item.preview?.text ?? "",
    note ?? "",
  ]
    .join("\n")
    .toLowerCase();
  return haystack.includes(query);
}

export interface SessionGroup {
  label: string;
  items: SessionListItemDto[];
}

export function lastActivity(item: SessionListItemDto): number {
  return item.lastActivityAt ?? item.updatedAt ?? item.createdAt;
}

export function groupByDay(items: readonly SessionListItemDto[], t: Messages = messagesFor(currentLocale())): SessionGroup[] {
  const today: SessionListItemDto[] = [];
  const yesterday: SessionListItemDto[] = [];
  const earlier: SessionListItemDto[] = [];
  for (const item of items) {
    const at = new Date(lastActivity(item));
    if (isToday(at)) today.push(item);
    else if (isYesterday(at)) yesterday.push(item);
    else earlier.push(item);
  }
  return [
    { label: t.common.time.today, items: today },
    { label: t.common.time.yesterday, items: yesterday },
    { label: t.conversation.list.earlier, items: earlier },
  ].filter((group) => group.items.length > 0);
}

/**
 * 会话树（多 Agent 协作 S7，需求 4.9）：同一组里，接着做 / 委派出来的会话紧跟在父会话后面（缩进一级）；
 * 父会话不在这一组里的照常排，行上另写「接续自」。顺序以外不改变分组。
 */
export function nestByParent(items: readonly SessionListItemDto[]): Array<{ item: SessionListItemDto; nested: boolean }> {
  const ids = new Set(items.map((item) => item.id));
  const children = new Map<string, SessionListItemDto[]>();
  for (const item of items) {
    const parent = item.parentSessionId ?? null;
    if (parent !== null && parent !== item.id && ids.has(parent)) {
      children.set(parent, [...(children.get(parent) ?? []), item]);
    }
  }
  const placed = new Set<string>();
  const result: Array<{ item: SessionListItemDto; nested: boolean }> = [];
  const place = (item: SessionListItemDto, nested: boolean) => {
    if (placed.has(item.id)) return;
    placed.add(item.id);
    result.push({ item, nested });
    for (const child of children.get(item.id) ?? []) place(child, true);
  };
  for (const item of items) {
    const parent = item.parentSessionId ?? null;
    if (parent !== null && parent !== item.id && ids.has(parent)) continue;
    place(item, false);
  }
  // 环（不该出现）等兜底：没放进去的按原顺序补上。
  for (const item of items) place(item, false);
  return result;
}

/** 侧栏「会话」旁的数字：需要你处理的会话数（等你确认或上一轮失败）。 */
export function attentionCount(items: readonly SessionListItemDto[], live: SessionLiveRunState | null): number {
  return items.filter((item) => matchesFilter(rowStatus(item, live), "needs-me")).length;
}

/** 等你确认的数量（行上「等你确认（n 项）」）：选中会话用实时通道的值。 */
export function pendingApprovalCount(item: SessionListItemDto, live: SessionLiveRunState | null): number {
  if (live !== null && live.sessionId === item.id) return live.pendingApprovals;
  return item.runStatus.pendingApprovals;
}

// ── 按来源分组与置顶（会话列表按来源分组与置顶） ─────────────────────────────

/**
 * 来源切换（R1）：全部 / 普通会话 / Lark 看板 / SuDuo 看板。写在地址的 source 参数里，「全部」不写；
 * 不再跟着需求页的看板（改写 Lark 看板需求 R14 的会话列表部分）。
 */
export type SessionSource = "all" | "general" | "lark" | "suduo";

/** 地址里 source 参数认的值（「全部」不写）。 */
export function sessionSourceParam(value: unknown): Exclude<SessionSource, "all"> | undefined {
  return value === "general" || value === "lark" || value === "suduo" ? value : undefined;
}

/** 会话归哪一组（R2）：挂 Lark 行 → 这一行；挂 SuDuo 需求 → 这条需求；都没有 → 普通会话。 */
export type SourceGroupKind = "general" | "requirement" | "external_item";

export function sourceGroupOf(item: Pick<SessionListItemDto, "requirement" | "externalItem">): { kind: SourceGroupKind; targetId: string | null } {
  if (item.externalItem != null) return { kind: "external_item", targetId: item.externalItem.externalItemId };
  if (item.requirement != null) return { kind: "requirement", targetId: item.requirement.remoteRequirementId };
  return { kind: "general", targetId: null };
}

/** 组的键：折叠记忆按它记；需求组与置顶的键一致（`requirement:<id>` / `external_item:<id>`）。 */
export function sourceGroupKey(kind: SourceGroupKind, targetId: string | null): string {
  return kind === "general" || targetId === null ? "general" : `${kind}:${targetId}`;
}

export function pinKey(pin: Pick<SessionPinDto, "kind" | "targetId">): string {
  return `${pin.kind}:${pin.targetId}`;
}

/** 这一行置顶的是什么（R8）：普通会话是它自己，需求会话是整条需求（SuDuo 需求 / Lark 行）。 */
export function pinTargetOf(item: Pick<SessionListItemDto, "id" | "requirement" | "externalItem">): Pick<SessionPinDto, "kind" | "targetId"> {
  const group = sourceGroupOf(item);
  return group.kind === "general" || group.targetId === null ? { kind: "session", targetId: item.id } : { kind: group.kind, targetId: group.targetId };
}

export interface SourceGroup {
  key: string;
  kind: SourceGroupKind;
  /** 需求或 Lark 行的 id；普通会话为 null。 */
  targetId: string | null;
  /** 组里最近一个记了编号 / 标题的会话的快照（R2，需求 4.3）；都没有为 null。 */
  number: number | null;
  title: string | null;
  /** Lark 行（开会话、打开行详情要带上它所在的表）；SuDuo 需求与普通会话为 null。 */
  externalItem: SessionListExternalItemDto | null;
  /** 这一组里要显示的会话：没拖过按最近活动倒序，拖过按人排的顺序（会话列表拖动排序 R3）。不含标了已完成的。 */
  items: SessionListItemDto[];
  /** 组里标了已完成的会话（会话列表标记与备注卡片 R4）：后标的在上，显示在组底部默认折叠的「已完成」里。 */
  done: SessionListItemDto[];
  /** 组内最近活动（组这一层的默认顺序，R4）。 */
  lastActivity: number;
}

export type PinnedEntry =
  | { type: "session"; key: string; item: SessionListItemDto; pinnedAt: number }
  | { type: "group"; key: string; group: SourceGroup; pinnedAt: number };

export interface SourceListModel {
  /** 置顶区：普通会话（单个）与需求组；默认后置顶的在前（R4、R8），拖过按人排的顺序。不含标了已完成的。 */
  pinned: PinnedEntry[];
  /** 置顶区里标了已完成的（会话列表标记与备注卡片 R4）：后标的在上，在置顶区底部的「已完成」里。 */
  pinnedDone: PinnedEntry[];
  /** 其余的组；默认按组内最近活动倒序，拖过按人排的顺序。不含标了已完成的组。 */
  groups: SourceGroup[];
  /** 标了已完成的组：后标的在上，在最底下的「已完成的需求」里。 */
  groupsDone: SourceGroup[];
}

/** 组属于哪个来源切换项。 */
export function sourceOfGroup(kind: SourceGroupKind): Exclude<SessionSource, "all"> {
  return kind === "external_item" ? "lark" : kind === "requirement" ? "suduo" : "general";
}

/** 组头显示的编号（REQ-12 / LK-3）；没有编号为 null。 */
export function sourceGroupNumber(group: Pick<SourceGroup, "kind" | "number">): string | null {
  if (group.number === null) return null;
  if (group.kind === "requirement") return formatRequirementNumber(group.number);
  if (group.kind === "external_item") return formatExternalItemNumber("lark", group.number);
  return null;
}

function groupMatchesSearch(group: SourceGroup, keyword: string, note: string | null): boolean {
  const query = keyword.trim().toLowerCase();
  if (query === "" || group.kind === "general") return false;
  const number = group.number === null ? "" : `${sourceGroupNumber(group) ?? ""} ${String(group.number)}`;
  return `${number}\n${group.title ?? ""}\n${note ?? ""}`.toLowerCase().includes(query);
}

/**
 * 列表按来源分组（R2–R5、R8）。items 按最近活动倒序（服务端的顺序）。
 * - 来源切换只留对应来源的组；普通会话只在「全部」「普通会话」里（R3）。
 * - 会话按状态筛选与搜索过滤；搜到组的编号或标题时整组显示（只受状态筛选）。没有可显示会话的组不出现。
 * - 置顶的普通会话移出「普通会话」组、置顶的需求整组进置顶区；置顶区默认后置顶的在前，其余组默认按组内最近活动倒序。
 * - order（会话列表拖动排序）：置顶区、组这一层、每个组里各自套用记下的顺序，新出现的排最上面；
 *   组里先套顺序、显示时再把子会话挂到父会话下面（nestByParent），子会话跟着父会话走。
 * - marks（会话列表标记与备注卡片）：标了已完成的会话、组移到所在那一处的「已完成」里（R4），后标的在上；
 *   它们在记下的顺序里的位置不动（写回时由 keepHidden 放回），取消后回到原位。搜索也搜会话与组的备注（R8）。
 */
export function buildSourceList(
  items: readonly SessionListItemDto[],
  options: {
    source: SessionSource;
    pins: readonly SessionPinDto[];
    /** 状态筛选（运行中 / 需要我）。 */
    statusMatches(item: SessionListItemDto): boolean;
    keyword: string;
    /** 老会话没记编号或标题时按需求 id 补来的（需求 4.9）；组名、搜索都用它。 */
    fallbacks?: ReadonlyMap<string, { number: number | null; title: string | null }>;
    /** 记下的顺序（会话列表拖动排序）；缺省都按默认顺序。 */
    order?: ListOrder;
    /** 标记与备注（会话列表标记与备注卡片），键同置顶；缺省都没有。 */
    marks?: SessionMarks;
  },
): SourceListModel {
  const groups = new Map<string, SourceGroup>();
  for (const item of items) {
    const { kind, targetId } = sourceGroupOf(item);
    if (options.source !== "all" && sourceOfGroup(kind) !== options.source) continue;
    const key = sourceGroupKey(kind, targetId);
    let group = groups.get(key);
    if (group === undefined) {
      group = { key, kind, targetId, number: null, title: null, externalItem: null, items: [], done: [], lastActivity: 0 };
      groups.set(key, group);
    }
    group.items.push(item);
    // 编号、标题取组里最近一个记了的会话（老会话可能没有快照）。
    const snapshot = item.externalItem ?? item.requirement;
    if (group.number === null && snapshot?.number != null) group.number = snapshot.number;
    if (group.title === null && snapshot?.title != null && snapshot.title !== "") group.title = snapshot.title;
    if (group.externalItem === null && item.externalItem != null) group.externalItem = item.externalItem;
  }

  for (const group of groups.values()) {
    group.items = orderGroupSessions(group.items, options.order?.get(groupContainer(group.key)));
    const fallback = group.targetId === null ? undefined : options.fallbacks?.get(group.targetId);
    if (fallback === undefined) continue;
    if (group.number === null) group.number = fallback.number;
    if (group.title === null && fallback.title !== null && fallback.title !== "") group.title = fallback.title;
  }

  const pinnedAt = new Map(options.pins.map((pin) => [pinKey(pin), pin.pinnedAt]));
  const marks = options.marks;
  const noteOf = (key: string) => marks?.get(key)?.note ?? null;
  const isDone = (key: string) => marks?.get(key)?.mark === "done";
  const doneFirst = <T>(keyOf: (entry: T) => string) => (a: T, b: T) =>
    (marks?.get(keyOf(b))?.markedAt ?? 0) - (marks?.get(keyOf(a))?.markedAt ?? 0) || keyOf(a).localeCompare(keyOf(b));
  const pinned: PinnedEntry[] = [];
  const pinnedDone: PinnedEntry[] = [];
  const result: SourceGroup[] = [];
  const resultDone: SourceGroup[] = [];
  for (const group of groups.values()) {
    const wholeGroup = groupMatchesSearch(group, options.keyword, noteOf(group.key));
    const visible = group.items.filter(
      (item) => options.statusMatches(item) && (wholeGroup || matchesSearch(item, options.keyword, noteOf(sessionItemKey(item.id)))),
    );
    // 组里标了已完成的会话进组底部的「已完成」（R4）；顺序先套过了，「已完成」里另按标记时间排。
    const active = visible.filter((item) => !isDone(sessionItemKey(item.id)));
    const done = visible.filter((item) => isDone(sessionItemKey(item.id))).sort(doneFirst((item) => sessionItemKey(item.id)));
    if (group.kind === "general") {
      const rest: SessionListItemDto[] = [];
      for (const item of active) {
        const at = pinnedAt.get(`session:${item.id}`);
        if (at === undefined) rest.push(item);
        else pinned.push({ type: "session", key: `session:${item.id}`, item, pinnedAt: at });
      }
      const restDone: SessionListItemDto[] = [];
      for (const item of done) {
        const at = pinnedAt.get(`session:${item.id}`);
        if (at === undefined) restDone.push(item);
        else pinnedDone.push({ type: "session", key: `session:${item.id}`, item, pinnedAt: at });
      }
      const all = [...rest, ...restDone];
      if (all.length > 0) result.push({ ...group, items: rest, done: restDone, lastActivity: Math.max(...all.map(lastActivity)) });
      continue;
    }
    if (visible.length === 0) continue;
    const shown: SourceGroup = { ...group, items: active, done, lastActivity: Math.max(...visible.map(lastActivity)) };
    const at = pinnedAt.get(group.key);
    const groupDone = isDone(group.key);
    if (at === undefined) (groupDone ? resultDone : result).push(shown);
    else (groupDone ? pinnedDone : pinned).push({ type: "group", key: group.key, group: shown, pinnedAt: at });
  }
  // 先排出默认顺序（没拖过时就是它；拖过之后新出现的几项之间也按它），再套用记下的顺序。
  pinned.sort((a, b) => b.pinnedAt - a.pinnedAt || a.key.localeCompare(b.key));
  result.sort((a, b) => b.lastActivity - a.lastActivity || a.key.localeCompare(b.key));
  return {
    pinned: applyStoredOrder(pinned, (entry) => entry.key, options.order?.get(PINNED_CONTAINER)),
    pinnedDone: pinnedDone.sort(doneFirst((entry) => entry.key)),
    groups: applyStoredOrder(result, (group) => group.key, options.order?.get(GROUPS_CONTAINER)),
    groupsDone: resultDone.sort(doneFirst((group) => group.key)),
  };
}

/**
 * 组里人排的顺序（会话列表拖动排序 R3、R4）：只记顶层行；没记的子会话排在它记过的上级会话的位置
 * （显示时挂在父会话下面；筛选时父会话没命中、只剩它，也落在父会话原来的位置，不跳到最上面）；
 * 上级都没记的才算新出现的、排最上面。
 */
export function orderGroupSessions(items: readonly SessionListItemDto[], stored: readonly string[] | undefined): SessionListItemDto[] {
  if (stored === undefined || stored.length === 0) return [...items];
  const recorded = new Set(stored);
  const byId = new Map(items.map((item) => [item.id, item]));
  const anchorOf = (item: SessionListItemDto): string => {
    let current = item;
    const seen = new Set([item.id]);
    for (;;) {
      const key = sessionItemKey(current.id);
      if (recorded.has(key)) return key;
      const parent = current.parentSessionId == null ? undefined : byId.get(current.parentSessionId);
      if (parent === undefined || seen.has(parent.id)) return key;
      seen.add(parent.id);
      current = parent;
    }
  };
  return applyStoredOrder(items, anchorOf, stored);
}

/** 组里能单独挪的行（顶层行）的键，按显示顺序；缩进的子会话跟着父会话，不在里面。 */
export function topLevelSessionKeys(items: readonly SessionListItemDto[]): string[] {
  return nestByParent(items)
    .filter((entry) => !entry.nested)
    .map((entry) => sessionItemKey(entry.item.id));
}

/** 模型里的所有组（置顶的组在前，标了已完成的组也在里面）。 */
export function allGroupsOf(model: SourceListModel): SourceGroup[] {
  const groupsIn = (entries: readonly PinnedEntry[]) => entries.flatMap((entry) => (entry.type === "group" ? [entry.group] : []));
  return [...groupsIn(model.pinned), ...groupsIn(model.pinnedDone), ...model.groups, ...model.groupsDone];
}

/**
 * 一处在这个模型里的项（按显示顺序）：置顶区是置顶的键，组这一层是组键，组里是顶层行。
 * 写入时要的是这一处的完整顺序（含筛掉、折叠、5 条之后、别的来源的项）：传不带筛选的模型
 * （来源「全部」、不按状态筛、没有关键字）；菜单里的「上移 / 下移」传正在显示的模型，取看得见的相邻项。
 */
export function containerKeys(model: SourceListModel, container: string): string[] {
  if (container === PINNED_CONTAINER) return model.pinned.map((entry) => entry.key);
  if (container === GROUPS_CONTAINER) return model.groups.map((group) => group.key);
  const group = allGroupsOf(model).find((entry) => groupContainer(entry.key) === container);
  return group === undefined ? [] : topLevelSessionKeys(group.items);
}

/** 所有会话都没记编号或标题的 SuDuo 需求（本机迁移 014 之前开的老会话，需求 4.9）：页面替它们查一次需求详情补名。 */
export function requirementsMissingSnapshot(items: readonly SessionListItemDto[]): string[] {
  const seen = new Map<string, { number: boolean; title: boolean }>();
  for (const item of items) {
    const requirement = item.requirement;
    if (requirement == null || item.externalItem != null) continue;
    const known = seen.get(requirement.remoteRequirementId) ?? { number: false, title: false };
    seen.set(requirement.remoteRequirementId, {
      number: known.number || requirement.number !== null,
      title: known.title || (requirement.title ?? "") !== "",
    });
  }
  return [...seen].filter(([, known]) => !known.number || !known.title).map(([id]) => id);
}

/** 折叠时组头的汇总状态（R7）：等你确认 > 失败 > 运行中；都没有为 null。 */
export function groupAttention(statuses: readonly SessionUiStatus[]): Extract<SessionUiStatus, "approval" | "error" | "running"> | null {
  if (statuses.includes("approval")) return "approval";
  if (statuses.includes("error")) return "error";
  if (statuses.includes("running")) return "running";
  return null;
}

/** 组展开时先显示几条（R5）。 */
export const GROUP_PREVIEW_LIMIT = 5;

// ── 标记与备注（会话列表标记与备注卡片） ──────────────────────────────────────

/** 标记查表：键同置顶（`session:<id>` / `requirement:<id>` / `external_item:<id>`；需求组的键就是组键）。 */
export type SessionMarks = ReadonlyMap<string, SessionMarkDto>;

export function toSessionMarks(items: readonly SessionMarkDto[] | undefined): SessionMarks {
  return new Map((items ?? []).map((entry) => [pinKey(entry), entry]));
}

/** 有标记或备注（R7：带这些的停在名字上才自动弹卡片）。 */
export function hasMarkContent(mark: SessionMarkDto | undefined): mark is SessionMarkDto {
  return mark !== undefined && (mark.mark !== null || mark.note !== null);
}

/** 「已完成」折叠的键（展开记忆按它记）：`done:<处>`，处同排序（pinned / groups / group:<组键>）。 */
export function doneFoldKey(container: string): string {
  return `done:${container}`;
}

/**
 * 打开的会话要看得见，需要展开哪些（R6，4.8）：组键与「已完成」折叠的键，从外到里；
 * 置顶区单独显示的不在任何组里：在「已完成」里时只要展开置顶区的「已完成」。没找到为 null。
 */
export function revealPathOf(model: SourceListModel, sessionId: string): string[] | null {
  const inside = (group: SourceGroup): string[] | null => {
    if (group.items.some((item) => item.id === sessionId)) return [group.key];
    if (group.done.some((item) => item.id === sessionId)) return [group.key, doneFoldKey(groupContainer(group.key))];
    return null;
  };
  for (const entry of model.pinned) {
    if (entry.type === "group") {
      const path = inside(entry.group);
      if (path !== null) return path;
    }
  }
  for (const entry of model.pinnedDone) {
    if (entry.type === "session" && entry.item.id === sessionId) return [doneFoldKey(PINNED_CONTAINER)];
    if (entry.type === "group") {
      const path = inside(entry.group);
      if (path !== null) return [doneFoldKey(PINNED_CONTAINER), ...path];
    }
  }
  for (const group of model.groups) {
    const path = inside(group);
    if (path !== null) return path;
  }
  for (const group of model.groupsDone) {
    const path = inside(group);
    if (path !== null) return [doneFoldKey(GROUPS_CONTAINER), ...path];
  }
  return null;
}

/** 组里的会话按状态与标记的计数（组卡片，4.5）：只给不为 0 的。 */
export interface GroupMarkCounts {
  total: number;
  running: number;
  approval: number;
  error: number;
  blocked: number;
  parked: number;
  done: number;
}

export function groupMarkCounts(
  sessions: readonly SessionListItemDto[],
  statusOf: (item: SessionListItemDto) => SessionUiStatus,
  marks: SessionMarks | undefined,
): GroupMarkCounts {
  const counts: GroupMarkCounts = { total: sessions.length, running: 0, approval: 0, error: 0, blocked: 0, parked: 0, done: 0 };
  for (const item of sessions) {
    const status = statusOf(item);
    if (status === "running" || status === "approval" || status === "error") counts[status] += 1;
    const mark = marks?.get(sessionItemKey(item.id))?.mark ?? null;
    if (mark !== null) counts[mark] += 1;
  }
  return counts;
}

/** 「已完成」被自动取消多久之内提示（4.7）：之后不再提示（多半是很早之前、别的窗口里的事）。 */
export const DONE_CLEARED_NOTICE_WINDOW = 60_000;

/** 要提示「已取消已完成标记」的（4.7）：刚被自动取消、还没提示过的；键里带取消时间，同一次只提示一回。 */
export function freshDoneClears(items: readonly SessionMarkDto[], announced: ReadonlySet<string>, now: number): Array<{ key: string; mark: SessionMarkDto }> {
  return items.flatMap((mark) => {
    if (mark.doneClearedAt === null || mark.mark !== null || now - mark.doneClearedAt > DONE_CLEARED_NOTICE_WINDOW) return [];
    const key = `${pinKey(mark)}@${String(mark.doneClearedAt)}`;
    return announced.has(key) ? [] : [{ key, mark }];
  });
}

export const sessionMarkKeys = {
  /**
   * 不放在 ["sessions"] 前缀下：会话页按前缀回滚列表缓存时不该连标记一起回滚。
   * 自己改的先改缓存；发消息、开新会话时本机服务会自动取消「已完成」，所以照列表一样轮询。
   */
  list: ["session-marks"] as const,
};

export function sessionMarksQuery() {
  return queryOptions({
    queryKey: sessionMarkKeys.list,
    queryFn: ({ signal }) => api.listSessionMarks({ signal }),
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
    staleTime: 5_000,
  });
}

export const sessionPinKeys = {
  /**
   * 不放在 ["sessions"] 前缀下：会话页改名失败时按前缀回滚列表缓存，不该连置顶一起回滚。
   * 置顶只在置顶 / 取消、会话归档 / 删除（本机服务顺带取消）时变，这些地方自己刷新它。
   */
  list: ["session-pins"] as const,
};

export function sessionPinsQuery() {
  return queryOptions({
    queryKey: sessionPinKeys.list,
    queryFn: ({ signal }) => api.listSessionPins({ signal }),
    staleTime: 30_000,
  });
}

// ── 组的折叠（R6）：按项目与组记在浏览器里，丢了无害 ──────────────────────────

/** 每个项目最多记多少个折叠的组（组没了的键不清理，靠上限兜住）。 */
const COLLAPSED_MAX = 500;

/** collapsed：折叠了的组（默认展开）；doneExpanded：展开了的「已完成」（默认折叠，会话列表标记与备注卡片 4.3）。 */
export type RememberedFoldKind = "collapsed" | "doneExpanded";

function collapsedStorageKey(projectId: string, kind: RememberedFoldKind): string {
  return `suduo.sessions.${kind}.${projectId}`;
}

export function readCollapsedGroups(projectId: string, kind: RememberedFoldKind = "collapsed"): string[] {
  try {
    const raw = window.localStorage.getItem(collapsedStorageKey(projectId, kind));
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    // 最近折叠的在最后：超出上限时留最近的。
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string").slice(-COLLAPSED_MAX) : [];
  } catch {
    return [];
  }
}

export function writeCollapsedGroups(projectId: string, keys: readonly string[], kind: RememberedFoldKind = "collapsed"): void {
  try {
    if (keys.length === 0) window.localStorage.removeItem(collapsedStorageKey(projectId, kind));
    else window.localStorage.setItem(collapsedStorageKey(projectId, kind), JSON.stringify(keys.slice(-COLLAPSED_MAX)));
  } catch {
    // 记不住折叠不影响使用。
  }
}
