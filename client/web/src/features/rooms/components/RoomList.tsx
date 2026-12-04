import type { UseQueryResult } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ListRoomsResponse, RoomDto } from "@suduo/cloud-contracts";
import { ArchiveIcon, ChevronRightIcon, HashIcon, MessagesSquareIcon } from "lucide-react";
import { useState } from "react";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { classifyFailure } from "../../../feedback/classify.js";
import { EmptyState, RegionError } from "../../../feedback/components/index.js";
import { useT } from "../../../i18n/provider.js";
import { formatDateTime, formatRelativeTime } from "../../../ui/format.js";
import { useLayoutTier } from "../../../ui/layout-tier.js";
import { roomBoard, showScopeToggle, useBoardScope, type BoardScope } from "../board-scope.js";
import {
  lastMessageAuthor,
  lastMessagePreview,
  roomExternalCode,
  roomKindLabel,
  roomRequirementCode,
  roomTitle,
  sortRooms,
} from "../model.js";
import { LarkRoomMark } from "./RoomBadges.js";

/**
 * 房间列表（需求十一左栏）：项目默认房间在最上（「# 项目名」），需求房间带 REQ 编号，挂在 Lark 行上的讨论带 Lark 标记与 LK-n（X5）；
 * 未读数与 @ 标记；归档的折叠在底部。项目接了 Lark 看板时默认跟着当前看板（R14），可切「全部」；正在看的那个讨论总在列表里。
 */
export function RoomList({
  projectId,
  rooms,
  activeRoomId,
}: {
  projectId: string;
  rooms: UseQueryResult<ListRoomsResponse>;
  activeRoomId: string | null;
}) {
  const t = useT();
  const text = t.rooms.list;
  const phone = useLayoutTier() === "phone";
  const [showArchived, setShowArchived] = useState(false);
  const scope = useBoardScope("rooms", projectId);
  const all = rooms.data?.items ?? [];
  const toggle = showScopeToggle(scope, all.map(roomBoard));
  const sorted = sortRooms(all.filter((room) => room.id === activeRoomId || scope.matches(roomBoard(room))));
  const activeArchived = sorted.archived.some((room) => room.id === activeRoomId);
  const archivedOpen = showArchived || activeArchived;

  if (phone) {
    return (
      <nav
        aria-label={text.label}
        className="flex min-h-0 w-full flex-1 flex-col bg-background"
        data-testid="room-list"
      >
        {toggle ? (
          <div className="shrink-0 px-3 pt-3 pb-1">
            <SegmentedControl<BoardScope>
              size="sm"
              aria-label={text.scopeLabel}
              value={scope.scope}
              onValueChange={scope.setScope}
              options={[
                { value: "board", label: t.larkBoard.source[scope.board] },
                { value: "all", label: t.larkBoard.scope.all },
              ]}
              data-testid="room-list-scope"
            />
          </div>
        ) : null}
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pt-3 pb-[calc(16px+var(--safe-bottom))]">
          {rooms.isPending ? (
            <div className="flex flex-col gap-2" aria-busy="true" aria-label={text.loading}>
              {[0, 1, 2].map((index) => (
                <Skeleton key={index} className="h-16 w-full rounded-lg" />
              ))}
            </div>
          ) : null}
          {rooms.isError && rooms.data === undefined ? (
            <RegionError
              kind={classifyFailure(rooms.error).kind}
              message={text.loadFailed(classifyFailure(rooms.error).message)}
              busy={rooms.isFetching}
              onRetry={() => void rooms.refetch()}
            />
          ) : null}
          {rooms.isSuccess && sorted.active.length === 0 && sorted.archived.length === 0 ? (
            <EmptyState size="page" title={t.rooms.noRooms} description={t.rooms.page.emptyDescription} />
          ) : null}
          {sorted.active.length === 0 ? null : (
            <ul
              className="m-0 flex list-none flex-col divide-y divide-border overflow-hidden rounded-lg border border-border bg-card p-0"
              aria-label={text.activeLabel}
            >
              {sorted.active.map((room) => (
                <PhoneRoomListItem key={room.id} projectId={projectId} room={room} active={room.id === activeRoomId} />
              ))}
            </ul>
          )}
          {sorted.archived.length === 0 ? null : (
            <div className="mt-3 flex flex-col gap-1.5">
              <button
                type="button"
                className="flex min-h-11 items-center gap-1.5 rounded-md px-2 text-small font-medium text-subtle-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                aria-expanded={archivedOpen}
                onClick={() => setShowArchived((value) => !value)}
              >
                <ChevronRightIcon className={cn("size-4 transition-transform", archivedOpen && "rotate-90")} aria-hidden="true" />
                {text.archivedToggle(sorted.archived.length)}
              </button>
              {archivedOpen ? (
                <ul
                  className="m-0 flex list-none flex-col divide-y divide-border overflow-hidden rounded-lg border border-border bg-card p-0"
                  aria-label={text.archivedLabel}
                >
                  {sorted.archived.map((room) => (
                    <PhoneRoomListItem key={room.id} projectId={projectId} room={room} active={room.id === activeRoomId} />
                  ))}
                </ul>
              ) : null}
            </div>
          )}
          {rooms.isSuccess && (sorted.active.length > 0 || sorted.archived.length > 0) ? (
            <p className="m-0 mt-4 px-1 text-caption text-subtle-foreground">{text.requirementHint}</p>
          ) : null}
        </div>
      </nav>
    );
  }

  return (
    <nav
      aria-label={text.label}
      className="flex h-full w-[248px] shrink-0 flex-col border-r border-border bg-background"
      data-testid="room-list"
    >
      <div className="flex h-[52px] shrink-0 items-center px-4">
        <h2 className="m-0 text-body font-semibold text-foreground">{text.title}</h2>
      </div>
      {toggle ? (
        <div className="shrink-0 px-3 pb-2">
          <SegmentedControl<BoardScope>
            size="sm"
            aria-label={text.scopeLabel}
            value={scope.scope}
            onValueChange={scope.setScope}
            options={[
              { value: "board", label: t.larkBoard.source[scope.board] },
              { value: "all", label: t.larkBoard.scope.all },
            ]}
            data-testid="room-list-scope"
          />
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {rooms.isPending ? (
          <div className="flex flex-col gap-2 p-2" aria-busy="true" aria-label={text.loading}>
            {[0, 1, 2].map((index) => (
              <Skeleton key={index} className="h-7 w-full" />
            ))}
          </div>
        ) : null}
        {rooms.isError && rooms.data === undefined ? (
          <RegionError
            kind={classifyFailure(rooms.error).kind}
            message={text.loadFailed(classifyFailure(rooms.error).message)}
            busy={rooms.isFetching}
            onRetry={() => void rooms.refetch()}
          />
        ) : null}
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0" aria-label={text.activeLabel}>
          {sorted.active.map((room) => (
            <RoomListItem key={room.id} projectId={projectId} room={room} active={room.id === activeRoomId} />
          ))}
        </ul>
        {sorted.archived.length === 0 ? null : (
          <div className="mt-3 flex flex-col gap-0.5">
            <button
              type="button"
              className="flex h-7 items-center gap-1.5 rounded-sm px-2 text-caption font-medium text-subtle-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              aria-expanded={archivedOpen}
              onClick={() => setShowArchived((value) => !value)}
            >
              <ChevronRightIcon className={cn("size-3 transition-transform", archivedOpen && "rotate-90")} aria-hidden="true" />
              {text.archivedToggle(sorted.archived.length)}
            </button>
            {archivedOpen ? (
              <ul className="m-0 flex list-none flex-col gap-0.5 p-0" aria-label={text.archivedLabel}>
                {sorted.archived.map((room) => (
                  <RoomListItem key={room.id} projectId={projectId} room={room} active={room.id === activeRoomId} />
                ))}
              </ul>
            ) : null}
          </div>
        )}
        {rooms.isSuccess ? (
          <p className="m-0 mt-4 px-2 text-caption text-subtle-foreground">{text.requirementHint}</p>
        ) : null}
      </div>
    </nav>
  );
}

function RoomListItem({ projectId, room, active }: { projectId: string; room: RoomDto; active: boolean }) {
  const t = useT();
  const unread = Math.max(0, room.viewer.unreadCount);
  const mentions = Math.max(0, room.viewer.mentionCount);
  const rawCode = roomRequirementCode(room);
  const title = roomTitle(room);
  // 名字里已经带了编号（缺省名「REQ-1 讨论」）就不再单独显示编号。
  const code = rawCode !== null && title.startsWith(rawCode) ? null : rawCode;
  // 挂在 Lark 行上的讨论（X5）：Lark 标记 + LK-n。
  const external = room.kind === "external";
  const externalCode = external ? roomExternalCode(room) : null;
  const label = [
    external ? [externalCode, title, t.rooms.kind.external].filter((part) => part !== null).join(" ") : code === null ? title : `${code} ${title}`,
    room.archivedAt === null ? null : t.rooms.archivedState,
    unread > 0 ? t.rooms.unread(unread) : null,
    mentions > 0 ? t.rooms.mentioned : null,
  ]
    .filter((part) => part !== null)
    .join(t.rooms.labelSeparator);
  const Icon = room.archivedAt !== null ? ArchiveIcon : room.kind === "project_default" ? HashIcon : MessagesSquareIcon;
  return (
    <li>
      <Link
        to="/p/$projectId/rooms/$roomId"
        params={{ projectId, roomId: room.id }}
        aria-label={label}
        aria-current={active ? "page" : undefined}
        data-testid="room-list-item"
        data-room-id={room.id}
        data-unread={unread}
        className={cn(
          "flex h-8 items-center gap-2 rounded-sm px-2 text-small no-underline outline-none focus-visible:ring-2 focus-visible:ring-ring",
          active ? "bg-muted-strong text-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground",
          unread > 0 && !active && "font-semibold text-foreground",
        )}
      >
        <Icon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
        {external ? <LarkRoomMark code={externalCode} /> : null}
        {code === null ? null : <span className="shrink-0 font-mono text-caption text-subtle-foreground">{code}</span>}
        <span className="min-w-0 flex-1 truncate">{room.kind === "project_default" ? room.name : title}</span>
        {mentions > 0 ? (
          <span className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-warning px-1 text-caption leading-none font-semibold text-background" aria-hidden="true">
            @
          </span>
        ) : null}
        {unread > 0 ? (
          <span
            className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-primary px-1 text-caption leading-none font-semibold text-primary-foreground"
            aria-hidden="true"
          >
            {unread > 99 ? "99+" : unread}
          </span>
        ) : null}
      </Link>
    </li>
  );
}

/** 手机端房间列表行（原型 19）：整宽双行卡片项，含房间名、@ 我、最后一条消息摘要、时间与未读数。 */
function PhoneRoomListItem({ projectId, room, active }: { projectId: string; room: RoomDto; active: boolean }) {
  const t = useT();
  const unread = Math.max(0, room.viewer.unreadCount);
  const mentions = Math.max(0, room.viewer.mentionCount);
  const rawCode = roomRequirementCode(room);
  const title = roomTitle(room);
  const code = rawCode !== null && title.startsWith(rawCode) ? null : rawCode;
  const external = room.kind === "external";
  const externalCode = external ? roomExternalCode(room) : null;
  const label = [
    external ? [externalCode, title, t.rooms.kind.external].filter((part) => part !== null).join(" ") : code === null ? title : `${code} ${title}`,
    room.archivedAt === null ? null : t.rooms.archivedState,
    unread > 0 ? t.rooms.unread(unread) : null,
    mentions > 0 ? t.rooms.mentioned : null,
  ]
    .filter((part) => part !== null)
    .join(t.rooms.labelSeparator);
  const Icon = room.archivedAt !== null ? ArchiveIcon : room.kind === "project_default" ? HashIcon : MessagesSquareIcon;
  const last = room.lastMessage;
  const preview =
    last === null
      ? roomKindLabel(room, t)
      : t.rooms.requirementRooms.lastMessage(lastMessageAuthor(last, t), lastMessagePreview(last, t));
  return (
    <li>
      <Link
        to="/p/$projectId/rooms/$roomId"
        params={{ projectId, roomId: room.id }}
        aria-label={label}
        aria-current={active ? "page" : undefined}
        data-testid="room-list-item"
        data-room-id={room.id}
        data-unread={unread}
        data-mention-count={mentions}
        className={cn(
          "flex min-h-[68px] items-center gap-3 px-3.5 py-3 no-underline outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          active && "bg-muted",
        )}
      >
        <span
          className="flex size-10 shrink-0 items-center justify-center rounded-md bg-muted text-foreground"
          aria-hidden="true"
        >
          <Icon className="size-4.5 text-muted-foreground" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 items-center gap-1.5">
            {external ? <LarkRoomMark code={externalCode} /> : null}
            {code === null ? null : <span className="shrink-0 font-mono text-caption text-subtle-foreground">{code}</span>}
            <span className="min-w-0 flex-1 truncate text-body font-semibold text-foreground">
              {room.kind === "project_default" ? room.name : title}
            </span>
            {last === null ? null : (
              <time
                className="shrink-0 text-caption text-subtle-foreground"
                dateTime={last.createdAt}
                title={formatDateTime(last.createdAt)}
              >
                {formatRelativeTime(last.createdAt)}
              </time>
            )}
          </span>
          <span className="flex min-h-5 min-w-0 items-center gap-1.5">
            {mentions > 0 ? (
              <span
                className="inline-flex shrink-0 items-center rounded-xs bg-primary-soft px-1.5 py-0.5 text-caption leading-none font-semibold text-primary-text"
                aria-hidden="true"
              >
                {t.rooms.list.mentionMe}
              </span>
            ) : null}
            <span className="min-w-0 flex-1 truncate text-small text-muted-foreground">{preview}</span>
            {unread > 0 ? (
              <span
                className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-primary-soft px-1.5 text-caption leading-none font-semibold text-primary-text"
                aria-hidden="true"
              >
                {unread > 99 ? "99+" : unread}
              </span>
            ) : null}
          </span>
        </span>
      </Link>
    </li>
  );
}
