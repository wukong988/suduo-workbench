import type { RoomDto } from "@suduo/cloud-contracts";
import { HashIcon, MessagesSquareIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { currentLocale } from "../../../i18n/locale.js";
import { messagesFor, type Messages } from "../../../i18n/messages/index.js";
import { useT } from "../../../i18n/provider.js";
import { roomKindLabel } from "../model.js";

/**
 * 房间的小标记（与房间列表同款）：类型图标（# 项目讨论 / 需求讨论）、未读数、@ 我。
 * 都是装饰：含义由所在按钮 / 选项的 aria-label 说清楚。
 */
export function RoomKindIcon({ room, className }: { room: Pick<RoomDto, "kind">; className?: string }) {
  const Icon = room.kind === "project_default" ? HashIcon : MessagesSquareIcon;
  return <Icon className={cn("size-3.5 shrink-0 text-subtle-foreground", className)} aria-hidden="true" />;
}

export function UnreadBadge({ count, className }: { count: number; className?: string }) {
  if (count <= 0) return null;
  return (
    <span
      className={cn(
        "inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-caption leading-none font-semibold text-primary-foreground",
        className,
      )}
      aria-hidden="true"
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

export function MentionBadge({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full bg-warning px-1 text-caption leading-none font-semibold text-background",
        className,
      )}
      aria-hidden="true"
    >
      @
    </span>
  );
}

/**
 * 外部讨论（挂在 Lark 的一行上，X5）的小标记：与会话列表里 Lark 行会话的标记同款（短代号 + 「Lark」）。装饰性，含义由所在处的读屏文字说清。
 */
export function LarkRoomMark({ code, className }: { code: string | null; className?: string }) {
  const t = useT();
  return (
    <span
      className={cn("inline-flex shrink-0 items-center gap-1 rounded-xs bg-muted px-1 text-caption text-muted-foreground", className)}
      aria-hidden="true"
      data-testid="room-lark-mark"
    >
      {code === null ? null : <span className="font-mono">{code}</span>}
      <span>{t.larkBoard.session.mark}</span>
    </span>
  );
}

/** 读屏用的一句话：名字（项目默认房间就是项目名，类型另说）、类型、未读、@。 */
export function roomAccessibleLabel(room: RoomDto, t: Messages = messagesFor(currentLocale())): string {
  const unread = Math.max(0, room.viewer.unreadCount);
  return [
    room.name,
    roomKindLabel(room, t),
    unread > 0 ? t.rooms.unread(unread) : null,
    room.viewer.mentionCount > 0 ? t.rooms.mentioned : null,
  ]
    .filter((part) => part !== null)
    .join(t.rooms.labelSeparator);
}
