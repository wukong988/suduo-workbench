import type { DeskItemDto } from "@suduo/client-contracts";

/**
 * 「进行中」看板的分列与排序（进行中看板与会话完成提醒 B3、B7、R9）：纯函数，「今天」以浏览器时区为准。
 * - 需要我：整棵树有「需要我」（等你确认、失败、待验收、评审意见）；
 * - 在跑：整棵树有在跑的回合或后台任务；
 * - 完成没看：一轮结束后还没看过（或手动标了未读）；
 * - 今天看过：今天有过动静、看过了、现在空闲；标了「已结束 / 搁置」的不进这一列。
 */
export const DESK_COLUMNS = ["needs_me", "running", "unread", "seen_today"] as const;
export type DeskColumn = (typeof DESK_COLUMNS)[number];

export function startOfToday(now: number): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

export function lastActivityOf(item: DeskItemDto): number {
  return item.session.lastActivityAt ?? item.session.createdAt;
}

export function columnOf(item: DeskItemDto, todayStart: number): DeskColumn | null {
  if (item.needs.length > 0) return "needs_me";
  if (item.treeRunning) return "running";
  if (item.session.readState?.unread === true) return "unread";
  if (item.mark.mark === "done" || item.mark.mark === "parked") return null;
  return lastActivityOf(item) >= todayStart ? "seen_today" : null;
}

export type DeskColumns = Record<DeskColumn, DeskItemDto[]>;

export function groupDesk(items: readonly DeskItemDto[], now: number): DeskColumns {
  const todayStart = startOfToday(now);
  const columns: DeskColumns = { needs_me: [], running: [], unread: [], seen_today: [] };
  for (const item of items) {
    const column = columnOf(item, todayStart);
    if (column !== null) columns[column].push(item);
  }
  // 需要我：等得最久的在前；在跑：开始得早的在前；完成没看 / 今天看过：最近的在前。
  columns.needs_me.sort((a, b) => (a.needs[0]?.createdAt ?? 0) - (b.needs[0]?.createdAt ?? 0) || byId(a, b));
  columns.running.sort((a, b) => (a.treeRunningSince ?? Infinity) - (b.treeRunningSince ?? Infinity) || byId(a, b));
  columns.unread.sort((a, b) => finishedOf(b) - finishedOf(a) || byId(a, b));
  columns.seen_today.sort((a, b) => lastActivityOf(b) - lastActivityOf(a) || byId(a, b));
  return columns;
}

function finishedOf(item: DeskItemDto): number {
  return item.session.readState?.finishedAt ?? lastActivityOf(item);
}

function byId(a: DeskItemDto, b: DeskItemDto): number {
  return a.session.id < b.session.id ? -1 : a.session.id > b.session.id ? 1 : 0;
}

/** 侧栏「进行中」的数字：需要我 + 完成没看。 */
export function deskBadgeCount(columns: DeskColumns): number {
  return columns.needs_me.length + columns.unread.length;
}

/** 只看某个远程项目时的过滤。 */
export function filterByProject(items: readonly DeskItemDto[], remoteProjectId: string | null): DeskItemDto[] {
  return remoteProjectId === null ? [...items] : items.filter((item) => item.session.project.remoteProjectId === remoteProjectId);
}

/** 流里来的单项更新 / 移除合进现有列表（按会话 id）。 */
export function applyDeskItem(items: readonly DeskItemDto[], next: DeskItemDto): DeskItemDto[] {
  const index = items.findIndex((item) => item.session.id === next.session.id);
  if (index === -1) return [...items, next];
  const copy = [...items];
  copy[index] = next;
  return copy;
}

export function removeDeskItem(items: readonly DeskItemDto[], sessionId: string): DeskItemDto[] {
  return items.filter((item) => item.session.id !== sessionId);
}
