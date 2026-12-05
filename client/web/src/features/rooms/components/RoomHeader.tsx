import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import type { RoomDto } from "@suduo/cloud-contracts";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  BotIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  FileTextIcon,
  MoreHorizontalIcon,
  PencilIcon,
  UserPlusIcon,
  UsersIcon,
} from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import {
  BottomSheet,
  BottomSheetContent,
  BottomSheetHeader,
  BottomSheetTitle,
} from "@/components/ui/bottom-sheet";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import {
  useCurrentPageChrome,
  usePageChrome,
  type PageChrome,
  type PageChromeMenuItem,
} from "../../../app/shell/mobile/page-chrome.js";
import { classifyFailure } from "../../../feedback/classify.js";
import { FormDialog, InlineError } from "../../../feedback/components/index.js";
import { useT } from "../../../i18n/provider.js";
import { useLayoutTier } from "../../../ui/layout-tier.js";
import { showMessage } from "../../../ui/message.js";
import { UserAvatar } from "../../requirements/components/UserAvatar.js";
import { useProjectPeople } from "../../project-members/queries.js";
import { useLarkConnection } from "../../lark/connection.js";
import { externalBoardConfigQuery, larkRecordQuery } from "../../lark/board/queries.js";
import { useCloudFeature } from "../../requirements/cloud-features.js";
import { activeShares, roomExternalCode, roomRequirementCode, roomTitle } from "../model.js";
import { membersQuery, shareRequestsQuery, sharesQuery, useJoinRoom, useUpdateRoom } from "../queries.js";
import { LarkRoomMark } from "./RoomBadges.js";
import { ShareAgentButton, ShareAgentPanel } from "./ShareAgentPanel.js";

/**
 * 房间头部（需求十一）：房间名、所属（项目 / 需求链接；挂在 Lark 行上的讨论是「所属 [Lark] 标题 ›」与「在 Lark 打开」，X5）、
 * 成员头像叠放 + 在线点、「共享 Agent」、更多（改名、归档 / 取消归档）。
 * 归档可逆：不弹确认，给「撤销」。项目默认房间名称跟随项目，不能改名。
 */
export function RoomHeader({
  room,
  meId,
  overlay = null,
}: {
  room: RoomDto;
  meId: string | null;
  /** 手机档全屏覆盖话题 / 运行详情时同步更新顶栏标题与返回，不叠出双顶栏。 */
  overlay?: "thread" | "run" | null;
}) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const navigate = useNavigate();
  const update = useUpdateRoom();
  const updateMutate = update.mutate;
  const join = useJoinRoom();
  const joinMutate = join.mutate;
  const joinPending = join.isPending;
  const [renaming, setRenaming] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const code = roomRequirementCode(room);
  const archived = room.archivedAt !== null;
  const phoneShares = useQuery({ ...sharesQuery(room.id), enabled: phone });
  const sharedCount = activeShares(phoneShares.data?.items).length;
  // 别人申请用我的 Agent：电脑上共享按钮有黄点，手机写在副标题与菜单项里（手机端对等修复 F5）。
  const phoneRequests = useQuery({ ...shareRequestsQuery(room.id), enabled: phone });
  const incomingRequests = (phoneRequests.data?.items ?? []).filter((item) => item.status === "pending" && item.agent.owner.id === meId).length;

  const setArchived = useCallback(
    (next: boolean) => {
      updateMutate(
        { room, patch: { archived: next } },
        {
          onSuccess: () =>
            showMessage(next ? t.rooms.header.archivedToast(room.name) : t.rooms.header.unarchivedToast(room.name), "success", {
              action: {
                label: t.rooms.header.undo,
                onClick: () =>
                  updateMutate({ room: { ...room, archivedAt: next ? new Date().toISOString() : null }, patch: { archived: !next } }),
              },
            }),
        },
      );
    },
    [room, t, updateMutate],
  );

  const phoneSubtitle = useMemo(() => {
    const base = t.rooms.header.subtitle(room.memberCount, sharedCount);
    const withRequests = incomingRequests > 0 ? `${base} · ${t.rooms.header.pendingShareRequests(incomingRequests)}` : base;
    return archived ? `${withRequests} · ${t.rooms.archived}` : withRequests;
  }, [archived, room.memberCount, sharedCount, incomingRequests, t]);

  const phoneMenuItems = useMemo<PageChromeMenuItem[]>(() => {
    if (!phone) return [];
    const items: PageChromeMenuItem[] = [];
    if (!room.viewer.joined && room.kind !== "project_default") {
      items.push({
        id: "join",
        label: t.rooms.header.join,
        icon: <UserPlusIcon aria-hidden="true" />,
        disabled: joinPending,
        onSelect: () => joinMutate({ roomId: room.id }),
      });
    }
    items.push({
      id: "members",
      label: t.rooms.header.membersItem(room.memberCount),
      icon: <UsersIcon aria-hidden="true" />,
      onSelect: () => setMembersOpen(true),
    });
    items.push({
      id: "share-agent",
      label:
        incomingRequests > 0
          ? `${t.rooms.header.sharedAgentsItem(sharedCount)} · ${t.rooms.header.pendingShareRequests(incomingRequests)}`
          : t.rooms.header.sharedAgentsItem(sharedCount),
      icon: <BotIcon aria-hidden="true" />,
      onSelect: () => setShareOpen(true),
    });
    if (room.requirement !== null && code !== null) {
      const requirementNumber = String(room.requirement.number);
      items.push({
        id: "requirement",
        label: t.rooms.header.viewRequirement(code),
        icon: <FileTextIcon aria-hidden="true" />,
        onSelect: () =>
          void navigate({ to: "/p/$projectId/requirements/$number", params: { projectId: room.projectId, number: requirementNumber } }),
      });
    }
    if (room.kind === "external" && room.externalItem != null) {
      const externalItem = room.externalItem;
      items.push({
        id: "lark-row",
        label: t.rooms.header.viewLarkRow,
        icon: <FileTextIcon aria-hidden="true" />,
        onSelect: () =>
          void navigate({
            to: "/p/$projectId/requirements/lark/$recordId",
            params: { projectId: room.projectId, recordId: externalItem.recordId },
            search: { base: externalItem.baseToken, table: externalItem.tableId },
          }),
      });
      items.push({
        id: "open-lark",
        label: t.rooms.header.openInLark,
        icon: <ExternalLinkIcon aria-hidden="true" />,
        onSelect: () => {
          window.open(externalItem.url, "_blank", "noopener,noreferrer");
        },
      });
    }
    if (room.kind !== "project_default") {
      items.push({
        id: "rename",
        label: t.rooms.header.rename,
        icon: <PencilIcon aria-hidden="true" />,
        onSelect: () => setRenaming(true),
      });
    }
    items.push({
      id: archived ? "unarchive" : "archive",
      label: archived ? t.rooms.header.unarchive : t.rooms.header.archive,
      icon: archived ? <ArchiveRestoreIcon aria-hidden="true" /> : <ArchiveIcon aria-hidden="true" />,
      onSelect: () => setArchived(!archived),
    });
    return items;
  }, [archived, code, incomingRequests, joinMutate, joinPending, navigate, phone, room, setArchived, sharedCount, t]);

  const phoneChrome = useMemo<PageChrome | null>(() => {
    if (!phone) return null;
    if (overlay === "run") {
      return { title: t.rooms.thread.runTitle, subtitle: roomTitle(room), back: true };
    }
    if (overlay === "thread") {
      return { title: t.rooms.thread.title, subtitle: roomTitle(room), back: true };
    }
    return { title: roomTitle(room), subtitle: phoneSubtitle, back: true, menu: phoneMenuItems };
  }, [overlay, phone, phoneMenuItems, phoneSubtitle, room, t]);

  usePageChrome(phoneChrome);
  const hasMobileTopBar = useCurrentPageChrome() !== null;

  if (phone) {
    return (
      <>
        {/* 独立渲染（无 MobileShell，如单测）时保留紧凑头部和「⋯」；在 MobileShell 里由顶栏统一承载。 */}
        {!hasMobileTopBar && overlay === null ? (
          <header
            className="flex min-h-12 shrink-0 items-center gap-2 border-b border-border bg-card pr-1.5 pl-4"
            data-testid="room-header"
          >
            <div className="flex min-w-0 flex-1 flex-col py-1">
              <h1 className="m-0 truncate text-section font-semibold text-foreground">{roomTitle(room)}</h1>
              <span className="truncate text-caption text-subtle-foreground">{phoneSubtitle}</span>
            </div>
            <AdaptiveMenu>
              <AdaptiveMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t.rooms.header.moreActions}
                  data-testid="room-header-more"
                  className="inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <MoreHorizontalIcon className="size-5" aria-hidden="true" />
                </button>
              </AdaptiveMenuTrigger>
              <AdaptiveMenuContent align="end" title={roomTitle(room)}>
                {phoneMenuItems.map((item) => (
                  <AdaptiveMenuItem
                    key={item.id}
                    {...(item.variant === undefined ? {} : { variant: item.variant })}
                    {...(item.disabled === undefined ? {} : { disabled: item.disabled })}
                    onSelect={item.onSelect}
                  >
                    {item.icon}
                    {item.label}
                  </AdaptiveMenuItem>
                ))}
              </AdaptiveMenuContent>
            </AdaptiveMenu>
          </header>
        ) : null}

        <BottomSheet open={membersOpen} onOpenChange={setMembersOpen}>
          <BottomSheetContent showCloseButton data-testid="room-header-members-sheet">
            <BottomSheetHeader>
              <BottomSheetTitle>{t.rooms.members.heading(room.memberCount)}</BottomSheetTitle>
            </BottomSheetHeader>
            <div className="-mx-4">
              <MembersListContent room={room} showHeader={false} />
            </div>
          </BottomSheetContent>
        </BottomSheet>

        <BottomSheet open={shareOpen} onOpenChange={setShareOpen}>
          <BottomSheetContent size="full" showCloseButton data-testid="room-header-share-sheet">
            <BottomSheetHeader>
              <BottomSheetTitle>{t.rooms.share.button}</BottomSheetTitle>
            </BottomSheetHeader>
            <div className="-mx-4">
              <ShareAgentPanel room={room} meId={meId} onBeforeProjectSettings={() => setShareOpen(false)} />
            </div>
          </BottomSheetContent>
        </BottomSheet>

        <RenameDialog
          room={room}
          open={renaming}
          onOpenChange={setRenaming}
          onSave={(name) => update.mutate({ room, patch: { name } })}
        />
      </>
    );
  }

  return (
    <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-border pr-3 pl-5" data-testid="room-header">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <h1 className="m-0 truncate text-body font-semibold text-foreground">{roomTitle(room)}</h1>
        {archived ? <Badge>{t.rooms.archived}</Badge> : null}
        <span className="hidden min-w-0 items-center gap-1 truncate text-caption text-subtle-foreground md:flex">
          {room.kind === "external" && room.externalItem != null ? (
            <ExternalScope room={room} />
          ) : room.requirement === null ? (
            t.rooms.header.projectScope
          ) : (
            <>
              {t.rooms.header.requirementPrefix}
              <Link
                to="/p/$projectId/requirements/$number"
                params={{ projectId: room.projectId, number: String(room.requirement.number) }}
                className="truncate text-primary-text no-underline hover:underline"
              >
                {code} {room.requirement.title}
              </Link>
            </>
          )}
        </span>
      </div>
      <MembersButton room={room} />
      {!room.viewer.joined && room.kind !== "project_default" ? (
        <Button size="sm" variant="secondary" loading={join.isPending} onClick={() => join.mutate({ roomId: room.id })}>
          {t.rooms.header.join}
        </Button>
      ) : null}
      <ShareAgentButton room={room} meId={meId} />
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button size="icon-sm" variant="ghost" aria-label={t.rooms.header.moreActions}>
            <MoreHorizontalIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          {room.kind !== "project_default" ? (
            <DropdownMenuItem onSelect={() => setRenaming(true)}>
              <PencilIcon />
              {t.rooms.header.rename}
            </DropdownMenuItem>
          ) : null}
          {archived ? (
            <DropdownMenuItem onSelect={() => setArchived(false)}>
              <ArchiveRestoreIcon />
              {t.rooms.header.unarchive}
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem onSelect={() => setArchived(true)}>
              <ArchiveIcon />
              {t.rooms.header.archive}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <RenameDialog
        room={room}
        open={renaming}
        onOpenChange={setRenaming}
        onSave={(name) => update.mutate({ room, patch: { name } })}
      />
    </header>
  );
}

/**
 * 外部讨论的「所属」（需求 4.7）：Lark 标记 + 这一行的标题（点开这一行在 SuDuo 里的详情）+「在 Lark 打开」。
 * 换表后旧表的行带上它自己的 base / table（详情页按它读）。
 */
function ExternalScope({ room }: { room: RoomDto }) {
  const t = useT();
  const item = room.externalItem!;
  const code = roomExternalCode(room);
  const title = item.title.trim() === "" ? (code ?? "") : item.title;
  return (
    <>
      {t.rooms.header.externalPrefix}
      <LarkRoomMark code={code} />
      <Link
        to="/p/$projectId/requirements/lark/$recordId"
        params={{ projectId: room.projectId, recordId: item.recordId }}
        search={{ base: item.baseToken, table: item.tableId }}
        aria-label={t.rooms.header.externalLink(title)}
        className="inline-flex min-w-0 items-center gap-0.5 truncate text-primary-text no-underline hover:underline"
        data-testid="room-header-lark-row"
      >
        <span className="truncate">{title}</span>
        <ChevronRightIcon className="size-3 shrink-0" aria-hidden="true" />
      </Link>
      <a
        href={item.url}
        target="_blank"
        rel="noreferrer noopener"
        className="ml-1.5 inline-flex shrink-0 items-center gap-1 text-muted-foreground no-underline hover:text-foreground hover:underline"
        data-testid="room-header-open-lark"
      >
        <ExternalLinkIcon className="size-3" aria-hidden="true" />
        {t.rooms.header.openInLark}
      </a>
    </>
  );
}

/**
 * 外部讨论所属那一行的提示（需求 4.7、4.11、R15）：只提示，讨论照常可用、可以归档，不自动归档、不封讨论（ADR-0004）。
 * - 项目已断开 Lark 看板：「这个项目已不再接 Lark 看板」；
 * - 这一行来自换表前的旧表：「这一行来自之前接的表」；
 * - 在 Lark 里读不到（找不到 / 没权限）：「Lark 里找不到这一行……」。以看的人自己的 Lark 身份读；没登录时不读、不提示。
 */
export function ExternalRoomNotice({ room, className }: { room: RoomDto; className?: string }) {
  const t = useT();
  const item = room.externalItem ?? null;
  const supported = useCloudFeature("external_board_v1");
  const config = useQuery({ ...externalBoardConfigQuery(room.projectId), enabled: supported && item !== null });
  const board = config.data === undefined ? undefined : config.data.board;
  const ready = useLarkConnection().data?.kind === "signed_in";
  const record = useQuery({
    ...larkRecordQuery(room.projectId, item?.recordId ?? "", { baseToken: item?.baseToken, tableId: item?.tableId }),
    enabled: ready && item !== null && board != null,
  });
  if (item === null) return null;
  if (board === null) {
    return (
      <Banner tone="info" className={className} data-testid="room-lark-board-disconnected">
        {t.rooms.header.boardDisconnected}
      </Banner>
    );
  }
  const code = record.isError ? classifyFailure(record.error).code : null;
  if (code === "LARK_NOT_FOUND" || code === "LARK_PERMISSION") {
    return (
      <Banner tone="warning" className={className} data-testid="room-lark-missing">
        {t.rooms.header.rowMissing}
      </Banner>
    );
  }
  if (board !== undefined && (board.baseToken !== item.baseToken || board.tableId !== item.tableId)) {
    return (
      <Banner tone="info" className={className} data-testid="room-lark-old-table">
        {t.rooms.header.oldTable}
      </Banner>
    );
  }
  return null;
}

function RenameDialog({
  room,
  open,
  onOpenChange,
  onSave,
}: {
  room: RoomDto;
  open: boolean;
  onOpenChange(open: boolean): void;
  onSave(name: string): void;
}) {
  const t = useT();
  const [name, setName] = useState(room.name);
  const [error, setError] = useState(false);
  const trimmed = name.trim();
  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        if (next) setName(room.name);
        setError(false);
        onOpenChange(next);
      }}
      title={t.rooms.rename.title}
      hasUnsavedChanges={trimmed !== room.name && trimmed !== ""}
      size="sm"
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (trimmed === "") {
            setError(true);
            return;
          }
          if (trimmed !== room.name) onSave(trimmed);
          onOpenChange(false);
        }}
      >
        <label htmlFor={`room-name-${room.id}`} className="text-small font-medium">{t.rooms.rename.nameLabel}</label>
        <Input
          id={`room-name-${room.id}`}
          autoFocus
          maxLength={80}
          value={name}
          aria-invalid={error || undefined}
          className="max-md:min-h-11 max-md:text-[16px]"
          onChange={(event) => setName(event.target.value)}
        />
        {error ? <InlineError kind="validation">{t.rooms.rename.nameRequired}</InlineError> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" className="max-md:min-h-11" onClick={() => onOpenChange(false)}>{t.rooms.rename.cancel}</Button>
          <Button type="submit" variant="primary" className="max-md:min-h-11">{t.rooms.rename.save}</Button>
        </div>
      </form>
    </FormDialog>
  );
}

/** 成员头像叠放 + 人数；点开看成员与在线、拉人。讨论页头部与悬浮窗口标题栏共用。 */
export function MembersButton({ room }: { room: RoomDto }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const members = useQuery(membersQuery(room.id));
  const items = members.data?.items ?? [];
  const online = items.filter((member) => member.online).length;
  const shown = items.toSorted((left, right) => Number(right.online) - Number(left.online)).slice(0, 4);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex h-8 items-center gap-1.5 rounded-sm px-1.5 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={t.rooms.members.buttonLabel(room.memberCount, members.isSuccess ? online : null)}
          data-testid="room-members-button"
        >
          <span className="flex -space-x-1.5" aria-hidden="true">
            {shown.map((member) => (
              <span key={member.user.id} className="relative">
                <UserAvatar user={member.user} size="lg" className="ring-2 ring-card" />
                {member.online ? <span className="absolute right-0 bottom-0 size-2 rounded-full bg-success ring-2 ring-card" /> : null}
              </span>
            ))}
          </span>
          <span className="text-caption text-muted-foreground">{room.memberCount}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-0">
        <MembersListContent room={room} showHeader />
      </PopoverContent>
    </Popover>
  );
}

function MembersListContent({ room, showHeader }: { room: RoomDto; showHeader: boolean }) {
  const t = useT();
  const members = useQuery(membersQuery(room.id));
  const items = members.data?.items ?? [];
  const online = items.filter((member) => member.online).length;
  return (
    <div className="flex flex-col">
      {showHeader ? (
        <div className="border-b border-border px-3 py-2 text-small font-semibold">
          {t.rooms.members.heading(room.memberCount)}
          {members.isSuccess ? <span className="ml-1.5 font-normal text-subtle-foreground">{t.rooms.members.onlineCount(online)}</span> : null}
        </div>
      ) : members.isSuccess ? (
        <div className="px-4 pb-1 text-caption text-subtle-foreground">{t.rooms.members.onlineCount(online)}</div>
      ) : null}
      {members.isPending ? <Skeleton className="m-3 h-8" /> : null}
      {members.isError ? (
        <p className="m-0 px-3 py-2 text-caption text-danger" role="alert">{t.rooms.members.loadFailed(classifyFailure(members.error).message)}</p>
      ) : null}
      <ul className="m-0 flex max-h-64 list-none flex-col overflow-y-auto p-1 max-md:max-h-[45dvh] max-md:px-2" aria-label={t.rooms.members.listLabel}>
        {items.map((member) => (
          <li key={member.user.id} className="flex h-8 items-center gap-2 rounded-sm px-2 text-small max-md:min-h-11">
            <UserAvatar user={member.user} />
            <span className="min-w-0 flex-1 truncate">{member.user.displayName}</span>
            <span className={cn("text-caption", member.online ? "text-success" : "text-subtle-foreground")}>
              {member.online ? t.rooms.members.online : t.rooms.members.offline}
            </span>
          </li>
        ))}
      </ul>
      {room.kind !== "project_default" && room.archivedAt === null ? (
        <AddMembers roomId={room.id} projectId={room.projectId} memberIds={new Set(items.map((member) => member.user.id))} />
      ) : null}
    </div>
  );
}

/** 拉人进讨论：候选只列项目成员（项目成员与角色 4.5、K7），已在讨论里的不列。 */
function AddMembers({ roomId, projectId, memberIds }: { roomId: string; projectId: string; memberIds: ReadonlySet<string> }) {
  const t = useT();
  const [adding, setAdding] = useState(false);
  const users = useProjectPeople(projectId, adding);
  const join = useJoinRoom();
  if (!adding) {
    return (
      <div className="border-t border-border p-1 max-md:p-2">
        <Button size="sm" variant="ghost" className="w-full justify-start max-md:min-h-11" onClick={() => setAdding(true)}>
          <UserPlusIcon />
          {t.rooms.members.add}
        </Button>
      </div>
    );
  }
  const candidates = users.items.filter((user) => !memberIds.has(user.id));
  return (
    <div className="border-t border-border">
      <Command>
        <CommandInput placeholder={t.rooms.members.searchPlaceholder} />
        <CommandList className="max-h-48">
          {users.isPending ? <div className="px-3 py-2 text-small text-subtle-foreground">{t.rooms.members.loading}</div> : null}
          {users.isError ? <div className="px-3 py-2 text-small text-danger">{t.rooms.usersLoadFailed(classifyFailure(users.error).message)}</div> : null}
          <CommandEmpty>{t.rooms.members.noneToAdd}</CommandEmpty>
          <CommandGroup>
            {candidates.map((user) => (
              <CommandItem
                key={user.id}
                className="max-md:min-h-11"
                value={`${user.displayName} ${user.loginName ?? ""} ${user.id}`}
                onSelect={() =>
                  join.mutate(
                    { roomId, userIds: [user.id] },
                    {
                      // 云端只加项目成员：名单刚变过、他已不在项目里时跳过并告知（不拒绝，K8）。
                      onSuccess: (response) =>
                        response.skippedUserIds?.includes(user.id) === true
                          ? showMessage(t.rooms.members.skipped([user.displayName]), "warning")
                          : showMessage(t.rooms.members.added(user.displayName), "success"),
                    },
                  )
                }
              >
                <UserAvatar user={user} />
                {user.displayName}
              </CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
      </Command>
    </div>
  );
}
