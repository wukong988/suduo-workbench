import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import type { ExternalItemDto, RoomDto, UserSummaryDto } from "@suduo/cloud-contracts";
import { formatExternalItemNumber } from "@suduo/cloud-contracts";
import { ArchiveIcon, ChevronDownIcon, MessageSquarePlusIcon, MessagesSquareIcon, PlusIcon, RotateCwIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuSeparator,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "../../../api/client.js";
import { settingsQuery } from "../../../app/queries.js";
import { classifyFailure } from "../../../feedback/classify.js";
import { EmptyState, FormDialog, InlineError, RegionError } from "../../../feedback/components/index.js";
import type { Failure } from "../../../feedback/types.js";
import { useT } from "../../../i18n/provider.js";
import { formatDateTime, formatRelativeTime } from "../../../ui/format.js";
import { larkBoardKeys } from "../../lark/board/queries.js";
import { UserAvatar } from "../../requirements/components/UserAvatar.js";
import { useProjectPeople } from "../../project-members/queries.js";
import { upsertRoom } from "../cache.js";
import { MentionBadge, RoomKindIcon, roomAccessibleLabel, UnreadBadge } from "../components/RoomBadges.js";
import { roomKeys } from "../keys.js";
import { hasUnreadMention, lastMessageAuthor, lastMessagePreview, quickAccessRooms, sortRooms, totalUnread } from "../model.js";
import { externalItemRoomsQuery } from "../queries.js";
import { useRoomWindow } from "../window/store.js";

/**
 * Lark 一行的「讨论」（需求看板接入 Lark X5，需求 4.7）：与 SuDuo 需求的讨论同一套样子与做法，只是挂在这一行的锚点上。
 * 还没有锚点（这一行还没在 SuDuo 里用过）时没有讨论；第一次在这一行下建讨论时本机先建立锚点（R7）。
 * 新建：名字缺省「<标题> 讨论」，可选拉人；只有创建人自动在里面（Lark 的负责人对不上 SuDuo 账号，不自动拉人）。
 */
export interface LarkRowRef {
  projectId: string;
  recordId: string;
  /** 换表后旧表的行：它自己的 base / table（本机建锚点时按它）。 */
  baseToken?: string | undefined;
  tableId?: string | undefined;
  /** 这一行现在的标题（读不到时用锚点的标题快照）。 */
  title: string;
  /** 这一行在 SuDuo 的锚点；还没建过为 null。 */
  anchor: ExternalItemDto | null;
}

function useMe(): UserSummaryDto | null {
  const user = useQuery(settingsQuery).data?.session?.user ?? null;
  return useMemo(() => (user === null ? null : { id: user.id, displayName: user.displayName }), [user]);
}

/** 这一行的讨论（没有锚点时为空列表，不发请求）。 */
function useLarkRowRooms(anchor: ExternalItemDto | null) {
  return useQuery({ ...externalItemRoomsQuery(anchor?.id ?? ""), enabled: anchor !== null });
}


/**
 * Lark 行速览底部与详情页头部的讨论按钮（与 SuDuo 需求速览的 RequirementRoomButton 同一做法）：
 * 0 个讨论 →「创建讨论」；1 个 →「进入讨论」带未读；多个 →「进入讨论 ▾」下拉 +「新建讨论」。已归档的不列。
 */
export function LarkRoomButton({ row, place = "peek" }: { row: LarkRowRef; place?: "peek" | "detail" }) {
  const t = useT();
  const text = t.rooms.roomButton;
  const rooms = useLarkRowRooms(row.anchor);
  const roomWindow = useRoomWindow();
  const [creating, setCreating] = useState(false);
  const active = useMemo(() => quickAccessRooms(rooms.data?.items ?? []), [rooms.data]);
  const unread = totalUnread(active);
  const mentioned = hasUnreadMention(active);

  const dialog = (
    <CreateLarkRoomDialog row={row} open={creating} onOpenChange={setCreating} onCreated={(room) => roomWindow.open(room.projectId, room.id)} />
  );

  if (row.anchor !== null && rooms.data === undefined) {
    if (rooms.isError) {
      const reason = text.loadFailed(classifyFailure(rooms.error).message);
      return (
        <Button
          variant="secondary"
          title={reason}
          aria-label={reason}
          loading={rooms.isFetching}
          onClick={() => void rooms.refetch()}
          data-testid="lark-room-button"
          data-place={place}
          data-mode="error"
        >
          <RotateCwIcon />
          {text.retry}
        </Button>
      );
    }
    return (
      <Button variant="secondary" loading disabled data-testid="lark-room-button" data-place={place} data-mode="loading">
        {text.enter}
      </Button>
    );
  }

  const [first] = active;
  if (first === undefined) {
    return (
      <>
        <Button variant="secondary" onClick={() => setCreating(true)} data-testid="lark-room-button" data-place={place} data-mode="create">
          <MessageSquarePlusIcon />
          {text.create}
        </Button>
        {dialog}
      </>
    );
  }

  if (active.length === 1) {
    return (
      <>
        <Button
          variant="secondary"
          aria-label={text.enterLabel(roomAccessibleLabel(first, t))}
          onClick={() => roomWindow.open(first.projectId, first.id)}
          data-testid="lark-room-button"
          data-place={place}
          data-mode="enter"
          data-room-id={first.id}
        >
          <MessagesSquareIcon />
          {text.enter}
          {first.viewer.mentionCount > 0 ? <MentionBadge /> : null}
          <UnreadBadge count={first.viewer.unreadCount} />
        </Button>
        {dialog}
      </>
    );
  }

  return (
    <>
      <AdaptiveMenu modal={false}>
        <AdaptiveMenuTrigger asChild>
          <Button
            variant="secondary"
            aria-label={text.menuLabel(active.length, unread, mentioned)}
            data-testid="lark-room-button"
            data-place={place}
            data-mode="menu"
          >
            <MessagesSquareIcon />
            {text.enter}
            {mentioned ? <MentionBadge /> : null}
            <UnreadBadge count={unread} />
            <ChevronDownIcon className="size-3.5! text-subtle-foreground" />
          </Button>
        </AdaptiveMenuTrigger>
        {/* 选了讨论后焦点交给悬浮窗口的输入框，不还给按钮：否则接着打字会被看板的单键快捷键拿走。 */}
        <AdaptiveMenuContent align="end" title={text.enter} className="w-64" onCloseAutoFocus={(event) => event.preventDefault()}>
          {active.map((room) => (
            <AdaptiveMenuItem
              key={room.id}
              aria-label={roomAccessibleLabel(room, t)}
              onSelect={() => roomWindow.open(room.projectId, room.id)}
              data-testid="lark-room-item"
              data-room-id={room.id}
            >
              <RoomKindIcon room={room} />
              <span className="min-w-0 flex-1 truncate">{room.name}</span>
              {room.viewer.mentionCount > 0 ? <MentionBadge /> : null}
              <UnreadBadge count={room.viewer.unreadCount} />
            </AdaptiveMenuItem>
          ))}
          <AdaptiveMenuSeparator />
          <AdaptiveMenuItem onSelect={() => setCreating(true)} data-testid="lark-new-room">
            <PlusIcon />
            {text.newRoom}
          </AdaptiveMenuItem>
        </AdaptiveMenuContent>
      </AdaptiveMenu>
      {dialog}
    </>
  );
}

/** Lark 行详情页的「讨论」区块（与 SuDuo 需求详情的「讨论」同一样子）：这一行的讨论（未读、最后一条）+「新建讨论」。 */
export function LarkRooms({ row }: { row: LarkRowRef }) {
  const t = useT();
  const text = t.rooms.larkRooms;
  const rooms = useLarkRowRooms(row.anchor);
  const [creating, setCreating] = useState(false);
  const sorted = sortRooms(rooms.data?.items ?? []);
  const all = [...sorted.active, ...sorted.archived];
  const headingId = `lark-rooms-heading-${row.recordId}`;
  const loaded = row.anchor === null || rooms.isSuccess;
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3" data-testid="lark-rooms">
      <div className="flex items-center gap-2">
        <h2 id={headingId} className="m-0 text-section font-semibold">{text.title}</h2>
        {all.length > 0 ? <span className="text-caption text-subtle-foreground">{all.length}</span> : null}
        <div className="flex-1" />
        <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => setCreating(true)} data-testid="new-lark-room">
          <PlusIcon />
          {text.create}
        </Button>
      </div>
      {row.anchor !== null && rooms.isPending ? <Skeleton className="h-10 w-full" /> : null}
      {rooms.isError && rooms.data === undefined ? (
        <RegionError
          kind={classifyFailure(rooms.error).kind}
          message={text.loadFailed(classifyFailure(rooms.error).message)}
          busy={rooms.isFetching}
          onRetry={() => void rooms.refetch()}
        />
      ) : null}
      {loaded && all.length === 0 ? <EmptyState size="inline" title={text.empty} action={{ label: text.create, onClick: () => setCreating(true) }} /> : null}
      {all.length === 0 ? null : (
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {all.map((room) => {
            const unread = Math.max(0, room.viewer.unreadCount);
            return (
              <li key={room.id}>
                <Link
                  to="/p/$projectId/rooms/$roomId"
                  params={{ projectId: room.projectId, roomId: room.id }}
                  className="flex min-h-10 items-center gap-2.5 rounded-sm bg-muted px-2.5 py-1.5 text-small text-foreground no-underline outline-none hover:bg-muted-strong focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid="lark-room-link"
                  data-room-id={room.id}
                  aria-label={t.rooms.requirementRooms.linkLabel(room.name, room.archivedAt !== null, unread)}
                >
                  {room.archivedAt === null ? (
                    <MessagesSquareIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
                  ) : (
                    <ArchiveIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
                  )}
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-medium">{room.name}</span>
                    {room.lastMessage === null ? null : (
                      <span className="truncate text-caption text-subtle-foreground">
                        {t.rooms.requirementRooms.lastMessage(lastMessageAuthor(room.lastMessage, t), lastMessagePreview(room.lastMessage, t))}
                      </span>
                    )}
                  </span>
                  {room.lastMessage === null ? null : (
                    <time className="shrink-0 text-caption text-subtle-foreground" title={formatDateTime(room.lastMessage.createdAt)}>
                      {formatRelativeTime(room.lastMessage.createdAt)}
                    </time>
                  )}
                  <UnreadBadge count={unread} />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      <CreateLarkRoomDialog key={row.recordId} row={row} open={creating} onOpenChange={setCreating} />
    </section>
  );
}

/** 房间名上限（与需求讨论的输入框一致）。 */
const NAME_MAX = 80;

/**
 * 在 Lark 的一行下新建讨论的对话框（与新建需求讨论同一样子）。本机先建立或合并这一行的锚点，再在团队服务器上建讨论。
 * 建好后默认进讨论页；给了 onCreated 就交给调用方（速览：在悬浮窗口里打开）。
 */
export function CreateLarkRoomDialog({
  row,
  open,
  onOpenChange,
  onCreated,
}: {
  row: LarkRowRef;
  open: boolean;
  onOpenChange(open: boolean): void;
  onCreated?: (room: RoomDto) => void;
}) {
  const t = useT();
  const text = t.rooms.createDialog;
  const larkText = t.rooms.larkRooms;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const me = useMe();
  const untitled = t.larkBoard.card.untitled;
  const titleForName = row.title.trim() === "" ? (row.anchor === null ? untitled : formatExternalItemNumber(row.anchor.source, row.anchor.number)) : row.title.trim();
  const defaultName = clipName(larkText.defaultName(titleForName), larkText.defaultName(""));
  const [name, setName] = useState(defaultName);
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  // 候选只列项目成员（项目成员与角色 4.5、K7）。
  const users = useProjectPeople(row.projectId, open);
  // 总在里面的只有创建人（我）：Lark 的负责人对不上 SuDuo 账号（需求 4.7）。
  const others = users.items.filter((user) => user.id !== me?.id);

  const reset = () => {
    setName(defaultName);
    setMemberIds([]);
    setError(null);
  };
  // 打开时按这一行现在的标题给缺省名（对话框可能在读到这一行之前就挂上了）。
  useEffect(() => {
    if (open) setName(defaultName);
    // 只在打开的那一刻定缺省名，之后用户改的不覆盖。
  }, [open]);

  const submit = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const room = await api.createLarkRecordRoom(row.projectId, row.recordId, {
        name: name.trim() === "" ? defaultName : name.trim(),
        ...(memberIds.length === 0 ? {} : { memberIds }),
        ...(row.baseToken === undefined ? {} : { baseToken: row.baseToken }),
        ...(row.tableId === undefined ? {} : { tableId: row.tableId }),
      });
      upsertRoom(queryClient, room);
      if (room.externalItem != null) void queryClient.invalidateQueries({ queryKey: roomKeys.externalItemRooms(room.externalItem.id) });
      void queryClient.invalidateQueries({ queryKey: roomKeys.projectRooms(room.projectId) });
      // 第一次在这一行下建讨论时建了锚点：卡片的 LK-n 与这一行的详情跟着更新。
      void queryClient.invalidateQueries({ queryKey: larkBoardKeys.items(row.projectId) });
      void queryClient.invalidateQueries({ queryKey: [...larkBoardKeys.project(row.projectId), "record"] });
      onOpenChange(false);
      reset();
      if (onCreated !== undefined) onCreated(room);
      else void navigate({ to: "/p/$projectId/rooms/$roomId", params: { projectId: room.projectId, roomId: room.id } });
    } catch (cause) {
      setError(classifyFailure(cause));
    } finally {
      setSaving(false);
    }
  };

  const inputId = `new-lark-room-name-${row.recordId}`;
  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
      title={text.title}
      description={larkText.description(row.anchor === null ? null : formatExternalItemNumber(row.anchor.source, row.anchor.number), row.title.trim() === "" ? untitled : row.title.trim())}
      hasUnsavedChanges={name.trim() !== defaultName || memberIds.length > 0}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        data-testid="create-lark-room-form"
      >
        <div className="flex flex-col gap-1.5">
          <label htmlFor={inputId} className="text-small font-medium">{text.nameLabel}</label>
          <Input id={inputId} autoFocus maxLength={NAME_MAX} value={name} placeholder={defaultName} onChange={(event) => setName(event.target.value)} />
        </div>
        <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
          <legend className="mb-1.5 p-0 text-small font-medium">{text.membersLegend}</legend>
          {users.isPending ? <Skeleton className="h-8 w-full" /> : null}
          {users.isError ? (
            <p className="m-0 text-caption text-danger" role="alert">{t.rooms.usersLoadFailed(classifyFailure(users.error).message)}</p>
          ) : null}
          {users.isSuccess && others.length === 0 ? <p className="m-0 text-caption text-subtle-foreground">{text.noOthers}</p> : null}
          <ul className="m-0 flex max-h-48 list-none flex-col gap-0.5 overflow-y-auto p-0">
            {others.map((user) => {
              const id = `new-lark-room-member-${row.recordId}-${user.id}`;
              const checked = memberIds.includes(user.id);
              return (
                <li key={user.id} className="flex h-8 items-center gap-2 rounded-sm px-1.5 hover:bg-muted max-md:h-11">
                  <Checkbox
                    id={id}
                    checked={checked}
                    onCheckedChange={(value) =>
                      setMemberIds((current) => (value === true ? [...current, user.id] : current.filter((item) => item !== user.id)))
                    }
                  />
                  <label htmlFor={id} className="flex flex-1 cursor-pointer items-center gap-2 text-small">
                    <UserAvatar user={user} />
                    {user.displayName}
                  </label>
                </li>
              );
            })}
          </ul>
        </fieldset>
        {error === null ? null : <InlineError kind={error.kind}>{text.failed(error.message)}</InlineError>}
        <div className="flex justify-end gap-2 max-md:[&>button]:h-11 max-md:[&>button]:flex-1">
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              reset();
              onOpenChange(false);
            }}
          >
            {text.cancel}
          </Button>
          <Button type="submit" variant="primary" loading={saving} data-testid="create-lark-room">
            {text.submit}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}

/** 缺省名超出输入框上限时截断标题部分（保留「 讨论」这样的后缀）。 */
function clipName(name: string, suffixOnly: string): string {
  const characters = Array.from(name);
  if (characters.length <= NAME_MAX) return name;
  const suffix = Array.from(suffixOnly);
  const head = characters.slice(0, characters.length - suffix.length);
  return head.slice(0, NAME_MAX - suffix.length - 1).join("") + "…" + suffix.join("");
}
