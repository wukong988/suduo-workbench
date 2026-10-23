import { closestCenter, type CollisionDetection, type UniqueIdentifier } from "@dnd-kit/core";
import type { ListSessionListOrderResponse } from "@suduo/client-contracts";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef } from "react";
import { api } from "../../api/client.js";
import { reportFailure } from "../../feedback/report.js";

/**
 * 会话列表的拖动排序（会话列表拖动排序）：每一「处」各自独立——置顶区、组这一层、每个组里。
 * 没拖过的处按默认顺序；拖过一次，这一处整体按人排的顺序，之后新出现的排最上面（R3、R4）。
 * 这里只放与列表模型无关的纯函数与查询；按列表模型算完整顺序的在 session-list.ts。
 */

/** 处 → 记下的顺序（项的键，从上到下）。没记过的处不在里面。 */
export type ListOrder = ReadonlyMap<string, readonly string[]>;

/** 置顶区。项：`session:<id>` / `requirement:<id>` / `external_item:<id>`（同置顶的键）。 */
export const PINNED_CONTAINER = "pinned";
/** 组这一层（需求组 + 普通会话组，不含置顶的组）。项：组键。 */
export const GROUPS_CONTAINER = "groups";

/** 组里的会话这一处。项：`session:<id>`，只记顶层行（缩进的子会话跟着父会话）。 */
export function groupContainer(groupKey: string): string {
  return `group:${groupKey}`;
}

export function sessionItemKey(sessionId: string): string {
  return `session:${sessionId}`;
}

/** 接口返回的各处顺序 → 查表用的 Map。 */
export function toListOrder(response: ListSessionListOrderResponse | undefined): ListOrder {
  return new Map((response?.items ?? []).filter((entry) => entry.items.length > 0).map((entry) => [entry.container, entry.items]));
}

/** 换掉一处（keys 为空 = 这一处回到默认）。 */
export function withContainerOrder(order: ListOrder | undefined, container: string, keys: readonly string[]): ListOrder {
  const next = new Map(order ?? []);
  if (keys.length === 0) next.delete(container);
  else next.set(container, keys);
  return next;
}

/**
 * 套用记下的顺序（R3、R4）：没记过（stored 缺省或为空）原样返回（默认顺序）；
 * 记过的，不在里面的项（之后新出现的）排最上面、之间保持原来的先后，其余按记下的位置。
 */
export function applyStoredOrder<T>(items: readonly T[], keyOf: (item: T) => string, stored: readonly string[] | undefined): T[] {
  if (stored === undefined || stored.length === 0) return [...items];
  const position = new Map(stored.map((key, index) => [key, index]));
  const fresh: T[] = [];
  const known: Array<{ item: T; at: number }> = [];
  for (const item of items) {
    const at = position.get(keyOf(item));
    if (at === undefined) fresh.push(item);
    else known.push({ item, at });
  }
  known.sort((a, b) => a.at - b.at);
  return [...fresh, ...known.map((entry) => entry.item)];
}

/**
 * 写回一处之前，把记下顺序里「这会儿不在这一处、但还在」的项按原来的位置放回去（复核 M1）：
 * 置顶期间普通会话移出了「普通会话」组、置顶的需求组不在组这一层，整处重写时不能把它们的位置抹掉，
 * 否则取消置顶后会算「新出现的」排到最上面（需求 4.2「取消置顶：回到它原来的位置」）。
 * 每个放回的项跟在它在记下顺序里的前一项后面（前面没有就放最前）；keep 为 false 的（会话已经删了）丢掉。
 */
export function keepHidden(full: readonly string[], stored: readonly string[] | undefined, keep: (key: string) => boolean): string[] {
  if (stored === undefined || stored.length === 0) return [...full];
  const result = [...full];
  const present = new Set(full);
  let anchor: string | null = null;
  for (const key of stored) {
    if (present.has(key)) {
      anchor = key;
      continue;
    }
    if (!keep(key)) continue;
    result.splice(anchor === null ? 0 : result.indexOf(anchor) + 1, 0, key);
    present.add(key);
    anchor = key;
  }
  return result;
}

/**
 * 在这一处的完整顺序上把 activeKey 挪到 overKey 的位置（等价于 arrayMove(from = active, to = over)）：
 * 只看得见一部分时（来源切换），拖到某项上面 / 下面就落在它上面 / 下面，看不见的项保持原来的先后（R5）。
 * 「移到最上」= overKey 取完整顺序的第一项。找不到或没挪动时返回 null（不用写）。
 */
export function moveKey(fullKeys: readonly string[], activeKey: string, overKey: string): string[] | null {
  const from = fullKeys.indexOf(activeKey);
  const to = fullKeys.indexOf(overKey);
  if (from < 0 || to < 0 || from === to) return null;
  const next = [...fullKeys];
  next.splice(from, 1);
  next.splice(to, 0, activeKey);
  return next;
}

/** 「普通会话」切换项（R6）：组里没记过顺序时按今天 / 昨天 / 更早分段；记过之后按人排的顺序平铺。 */
export function generalSplitsByDay(order: ListOrder | undefined): boolean {
  return (order?.get(groupContainer("general"))?.length ?? 0) === 0;
}

// ── 拖动（@dnd-kit/sortable）：一个 DndContext 里每一处一个 SortableContext ─────────────

/** 处与项之间的分隔：键里不会出现的字符，拆得回来。 */
const SEPARATOR = String.fromCharCode(0);

export function sortableId(container: string, key: string): string {
  return `${container}${SEPARATOR}${key}`;
}

export function parseSortableId(id: UniqueIdentifier): { container: string; key: string } | null {
  if (typeof id !== "string") return null;
  const at = id.indexOf(SEPARATOR);
  return at < 0 ? null : { container: id.slice(0, at), key: id.slice(at + SEPARATOR.length) };
}

/** 指针离开这一处多远之外算拖到了别处（像素）：上下留一点余量，左右宽一些（行有缩进）。 */
const EDGE_Y = 6;
const EDGE_X = 48;

/**
 * 只认与被拖项同一处的落点（R2）：指针在这一处的范围外（拖到别的组、置顶区与其余部分之间）就没有落点——
 * 其余项不让位，松手放回原位。范围内取指针所在的那一项；落在两项之间的空隙里取上下最近的。
 * 量的是不含拖动位移的布局位置（dnd-kit 默认），与 verticalListSortingStrategy 的让位一致。
 */
export const sameContainerCollision: CollisionDetection = (args) => {
  const container = parseSortableId(args.active.id)?.container;
  if (container === undefined) return [];
  const candidates = args.droppableContainers.filter((entry) => !entry.disabled && parseSortableId(entry.id)?.container === container);
  const pointer = args.pointerCoordinates;
  if (pointer === null) return closestCenter({ ...args, droppableContainers: candidates });
  const placed = candidates.flatMap((entry) => {
    const rect = args.droppableRects.get(entry.id);
    return rect === undefined ? [] : [{ entry, rect }];
  });
  if (placed.length === 0) return [];
  const top = Math.min(...placed.map(({ rect }) => rect.top)) - EDGE_Y;
  const bottom = Math.max(...placed.map(({ rect }) => rect.bottom)) + EDGE_Y;
  const left = Math.min(...placed.map(({ rect }) => rect.left)) - EDGE_X;
  const right = Math.max(...placed.map(({ rect }) => rect.right)) + EDGE_X;
  if (pointer.y < top || pointer.y > bottom || pointer.x < left || pointer.x > right) return [];
  let best = placed[0];
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of placed) {
    const distance =
      pointer.y < candidate.rect.top ? candidate.rect.top - pointer.y : pointer.y > candidate.rect.bottom ? pointer.y - candidate.rect.bottom : 0;
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best === undefined ? [] : [{ id: best.entry.id, data: { droppableContainer: best.entry, value: bestDistance } }];
};

export const sessionOrderKeys = {
  /**
   * 不放在 ["sessions"] 前缀下：会话页按前缀刷新、回滚列表缓存时不该连顺序一起动。
   * 顺序只在自己拖、移动、恢复时变（这些地方自己改缓存），不轮询。
   */
  list: (projectId: string) => ["session-list-order", projectId] as const,
};

export function sessionListOrderQuery(projectId: string) {
  return queryOptions({
    queryKey: sessionOrderKeys.list(projectId),
    queryFn: ({ signal }) => api.listSessionListOrder(projectId, { signal }),
    staleTime: 5 * 60_000,
  });
}

/**
 * 会话页用的顺序（R9）：按项目从本机服务取；拖动、移动、恢复都先改界面（缓存），再按先后一条一条写（复核 L3：同一处的两次写不会乱序到达）；
 * 写不进去就提示，并按本机服务的真值重读（不用手里的快照回滚，免得盖掉后面写成的）。
 * 以最后一次写为准，不比对版本（ADR-0004：个人偏好，最坏是要再拖一次）。
 * ready：顺序读到了才能拖（复核 L2：没读到时按默认顺序整处重写会盖掉记下的）。
 * write(container, keys)：keys 为空 = 这一处恢复默认；container 缺省 = 整个项目恢复默认。
 */
export function useSessionListOrder(projectId: string | undefined, failedTitle: string) {
  const queryClient = useQueryClient();
  const query = useQuery({ ...sessionListOrderQuery(projectId ?? ""), enabled: projectId !== undefined });
  const order = useMemo(() => toListOrder(query.data), [query.data]);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const latest = useRef(0);
  const write = async (container: string | undefined, keys: readonly string[]) => {
    if (projectId === undefined) return;
    latest.current += 1;
    const mine = latest.current;
    const queryKey = sessionOrderKeys.list(projectId);
    // 先停掉路上的顺序查询，免得它回来盖掉乐观数据。
    await queryClient.cancelQueries({ queryKey });
    const touched = (entry: { container: string }) => container === undefined || entry.container === container;
    queryClient.setQueryData<ListSessionListOrderResponse>(queryKey, (current) => ({
      items: [
        ...(current?.items ?? []).filter((entry) => !touched(entry)),
        ...(container === undefined || keys.length === 0 ? [] : [{ container, items: [...keys] }]),
      ],
    }));
    const send = async () => {
      if (container !== undefined && keys.length > 0) await api.putSessionListOrder({ projectId, container, items: [...keys] });
      else await api.clearSessionListOrder(projectId, container);
    };
    const run = chain.current.then(send);
    chain.current = run.catch(() => undefined);
    try {
      await run;
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: failedTitle });
      // 后面还有写在排队时不重读：重读回来的会盖掉后面那次的界面；最后一次写完（成或败）的结果为准。
      if (latest.current === mine) void queryClient.invalidateQueries({ queryKey });
    }
  };
  return { order, write, ready: query.isSuccess };
}
