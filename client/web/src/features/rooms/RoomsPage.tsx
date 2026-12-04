import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { Navigate, useNavigate } from "@tanstack/react-router";
import type { ListRoomsResponse, RoomDto } from "@suduo/cloud-contracts";
import { useCallback, useEffect, useMemo } from "react";
import { settingsQuery } from "../../app/queries.js";
import { usePageChrome } from "../../app/shell/mobile/page-chrome.js";
import { classifyFailure } from "../../feedback/classify.js";
import { EmptyState, RegionError } from "../../feedback/components/index.js";
import { useT } from "../../i18n/provider.js";
import { useLayoutTier } from "../../ui/layout-tier.js";
import { RoomBody, RoomSkeleton } from "./components/RoomBody.js";
import { ExternalRoomNotice, RoomHeader } from "./components/RoomHeader.js";
import { RoomList } from "./components/RoomList.js";
import { panelFromSearch, searchFromPanel, type RoomPanelState } from "./panel.js";
import { projectRoomsQuery, useRoom } from "./queries.js";

/**
 * 讨论页（需求十一）：房间列表 ｜ 消息流 ｜ 右侧话题面板。
 * 话题与运行详情写在 URL 里（`?thread=<根消息>&run=<任务>`），可分享、可回退；不带房间时进项目默认房间。
 * 对话区（RoomBody）与悬浮窗口共用；这里只负责把 URL 里的面板参数交给它、把它的改动写回 URL。
 */
export interface RoomsSearch {
  thread?: string;
  run?: string;
}

export function validateRoomsSearch(search: Record<string, unknown>): RoomsSearch {
  const thread = typeof search["thread"] === "string" && search["thread"] !== "" ? search["thread"] : undefined;
  const run = thread !== undefined && typeof search["run"] === "string" && search["run"] !== "" ? search["run"] : undefined;
  return { ...(thread === undefined ? {} : { thread }), ...(run === undefined ? {} : { run }) };
}

export function RoomsPage({ projectId, roomId, search }: { projectId: string; roomId: string | null; search: RoomsSearch }) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const rooms = useQuery(projectRoomsQuery(projectId));

  // 手机档按路由二选一：/p/:pid/rooms 只看房间列表（不自动跳转默认房间），/p/:pid/rooms/:roomId 房间全屏。
  if (phone) {
    if (roomId === null) {
      return <PhoneRoomsListView projectId={projectId} rooms={rooms} />;
    }
    return (
      <div className="flex min-h-0 min-w-0 flex-1" data-testid="rooms-page">
        <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={t.rooms.page.regionLabel}>
          <RoomView key={roomId} projectId={projectId} roomId={roomId} search={search} />
        </section>
      </div>
    );
  }

  if (roomId === null) {
    const fallback = rooms.data?.items.find((room) => room.kind === "project_default") ?? rooms.data?.items.find((room) => room.archivedAt === null);
    if (fallback !== undefined) {
      return <Navigate to="/p/$projectId/rooms/$roomId" params={{ projectId, roomId: fallback.id }} replace />;
    }
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1" data-testid="rooms-page">
      <RoomList projectId={projectId} rooms={rooms} activeRoomId={roomId} />
      <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={t.rooms.page.regionLabel}>
        {roomId !== null ? (
          <RoomView key={roomId} projectId={projectId} roomId={roomId} search={search} />
        ) : rooms.isSuccess ? (
          <div className="flex flex-1 items-center justify-center">
            <EmptyState
              size="page"
              title={t.rooms.noRooms}
              description={t.rooms.page.emptyDescription}
            />
          </div>
        ) : rooms.isError ? (
          <div className="flex flex-1 items-center justify-center">
            <RegionError
              kind={classifyFailure(rooms.error).kind}
              message={t.rooms.loadFailed(classifyFailure(rooms.error).message)}
              busy={rooms.isFetching}
              onRetry={() => void rooms.refetch()}
            />
          </div>
        ) : (
          <RoomSkeleton />
        )}
      </section>
    </div>
  );
}

function PhoneRoomsListView({ projectId, rooms }: { projectId: string; rooms: UseQueryResult<ListRoomsResponse> }) {
  const t = useT();
  usePageChrome({ title: t.shell.nav.rooms, back: false });
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="rooms-page">
      <RoomList projectId={projectId} rooms={rooms} activeRoomId={null} />
    </div>
  );
}

function RoomFallbackChrome({ title, back }: { title: string; back: string }) {
  usePageChrome({ title, back });
  return null;
}

function RoomView({ projectId, roomId, search }: { projectId: string; roomId: string; search: RoomsSearch }) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const navigate = useNavigate();
  const room = useRoom(roomId);
  const data = room.data;

  // 房间属于别的项目（跨项目链接）：换成规范地址。
  useEffect(() => {
    if (data !== undefined && data.projectId !== projectId) {
      void navigate({ to: "/p/$projectId/rooms/$roomId", params: { projectId: data.projectId, roomId }, search, replace: true });
    }
  }, [data, navigate, projectId, roomId, search]);

  if (data === undefined) {
    if (room.isError) {
      const failure = classifyFailure(room.error);
      return (
        <div className="flex flex-1 items-center justify-center">
          {phone ? <RoomFallbackChrome title={t.shell.nav.rooms} back={`/p/${projectId}/rooms`} /> : null}
          <RegionError
            kind={failure.kind}
            message={failure.status === 404 ? t.rooms.page.roomNotFound : t.rooms.roomLoadFailed(failure.message)}
            busy={room.isFetching}
            onRetry={() => void room.refetch()}
          />
        </div>
      );
    }
    return (
      <>
        {phone ? <RoomFallbackChrome title={t.shell.nav.rooms} back={`/p/${projectId}/rooms`} /> : null}
        <RoomSkeleton />
      </>
    );
  }
  return <RoomPage projectId={projectId} room={data} search={search} />;
}

function RoomPage({ projectId, room, search }: { projectId: string; room: RoomDto; search: RoomsSearch }) {
  const navigate = useNavigate();
  const meId = useQuery(settingsQuery).data?.session?.user.id ?? null;
  const panel = useMemo(() => panelFromSearch(search), [search]);
  const overlay = panel.run !== null ? "run" : panel.thread !== null ? "thread" : null;
  const onPanelChange = useCallback(
    (next: RoomPanelState) =>
      void navigate({ to: "/p/$projectId/rooms/$roomId", params: { projectId, roomId: room.id }, search: searchFromPanel(next) }),
    [navigate, projectId, room.id],
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="room-view" data-room-id={room.id}>
      <RoomHeader room={room} meId={meId} overlay={overlay} />
      <ExternalRoomNotice room={room} className="mx-5 mt-2 shrink-0 max-md:mx-3" />
      <RoomBody room={room} panel={panel} onPanelChange={onPanelChange} />
    </div>
  );
}
