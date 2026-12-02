import type { LocalSessionShareDto } from "@suduo/client-contracts";
import type { AgentShareDuration, RoomDto } from "@suduo/cloud-contracts";
import { currentLocale } from "../../i18n/locale.js";
import { messagesFor, type Messages } from "../../i18n/messages/index.js";
import { formatClock, formatMonthDay } from "../../ui/format.js";

/** 会话共享到讨论的可选时长档位（与讨论里共享 Agent 保持一致）。 */
export const SHARE_SESSION_DURATIONS: readonly AgentShareDuration[] = ["until_closed", "two_hours", "today"];

/** 「今天」到期：浏览器本地当天 23:59:59（与讨论侧 endOfLocalDay 一致）。 */
export function endOfLocalDay(now: Date = new Date()): string {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 0).toISOString();
}

/** 筛出未归档、可共享进的讨论。 */
export function shareableRoomsOf(rooms: readonly RoomDto[]): RoomDto[] {
  return rooms.filter((room) => room.archivedAt === null);
}

/**
 * 共享对话框默认选中的讨论（需求 C1）：
 * 需求会话优先选它关联的需求讨论，外部（Lark）会话优先选对应的外部讨论；
 * 没有就选项目默认讨论，还没有则退回第一个可用讨论。
 */
export function defaultRoomIdOf(
  rooms: readonly RoomDto[],
  options: { requirementId?: string | null; externalItemId?: string | null } = {},
): string {
  const candidates = shareableRoomsOf(rooms);
  if (candidates.length === 0) return "";

  if (options.requirementId) {
    const reqRoom = candidates.find((room) => room.kind === "requirement" && room.requirement?.id === options.requirementId);
    if (reqRoom !== undefined) return reqRoom.id;
  }
  if (options.externalItemId) {
    const extRoom = candidates.find((room) => room.kind === "external" && room.externalItem?.id === options.externalItemId);
    if (extRoom !== undefined) return extRoom.id;
  }
  const projectDefault = candidates.find((room) => room.kind === "project_default");
  if (projectDefault !== undefined) return projectDefault.id;

  return candidates[0]!.id;
}

/** 当前开着且列出的共享（不列出的仅供主人一次性 @ 用，不在横幅和已开共享列表里显示）。 */
export function listedActiveShares(shares: readonly LocalSessionShareDto[]): LocalSessionShareDto[] {
  return shares.filter((share) => share.active && share.listed);
}

/** 格式化共享到期说明：「直到你关闭」或「到 HH:mm」（跨天带月日）。 */
export function shareExpiryLabel(
  expiresAt: string | null | undefined,
  now: Date = new Date(),
  t: Messages = messagesFor(currentLocale()),
): string {
  if (expiresAt === null || expiresAt === undefined) return t.sessions.roomShare.banner.untilClosed;
  const date = new Date(expiresAt);
  if (Number.isNaN(date.getTime())) return t.sessions.roomShare.banner.untilClosed;
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  return t.sessions.roomShare.banner.untilTime(sameDay ? formatClock(date) : `${formatMonthDay(date)} ${formatClock(date)}`);
}
