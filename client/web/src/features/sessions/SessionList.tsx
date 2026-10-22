import type { SessionListItemDto, SessionPinDto, SessionPinKind } from "@suduo/client-contracts";
import {
  ArchiveIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  HashIcon,
  MessageCircleIcon,
  MessagesSquareIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLossCheck, useT } from "../../i18n/provider.js";
import { formatRelativeTime } from "../../ui/format.js";
import type { SessionLiveRunState, SessionUiStatus } from "../../ui/session-status.js";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { SessionStatusDot } from "./SessionStatusDot.js";
import {
  buildSourceList,
  GROUP_PREVIEW_LIMIT,
  groupAttention,
  groupByDay,
  lastActivity,
  matchesFilter,
  matchesSearch,
  nestByParent,
  pendingApprovalCount,
  pinKey,
  pinTargetOf,
  readCollapsedGroups,
  rowStatus,
  sourceGroupNumber,
  writeCollapsedGroups,
  type SessionFilter,
  type SessionSource,
  type SourceGroup,
  type SourceListModel,
} from "./session-list.js";

/** 老会话没记需求编号与标题时，页面按需求 id 查到的补充（需求 4.9）。 */
export interface GroupFallback {
  number: number | null;
  title: string | null;
}

/**
 * 会话列表栏（需求 §4.5，只列当前项目）：新建、搜索、状态筛选（全部 / 运行中 / 需要我 / 房间任务）、
 * 来源切换（全部 / 普通会话 / Lark 看板 / SuDuo 看板，会话列表按来源分组与置顶 R1）。
 * 普通会话一组、每条 Lark 行与 SuDuo 需求各一组，组可折叠（R2–R7）；最上面是置顶区（普通会话单个、需求整组，R8）。
 * 「普通会话」切换项与房间任务平铺、按今天 / 昨天 / 更早分。
 * 每行：状态、标题、最后活动时间；第二行 Agent 名（一律显示，R11）、等你确认、最后一句；「…」里置顶、重命名（原地）、归档、删除。
 * 房间任务行（共享 Agent 在本机执行的会话）：标题是话题，标签是房间名；「…」里可回到讨论里的那个话题。
 * 搜索词、筛选与折叠是列表栏自己的状态：切换会话时不丢。
 */
export function SessionList({
  items,
  loading,
  error,
  hasMore,
  loadingMore,
  activeSessionId,
  live,
  filter,
  keyword,
  canCreate,
  createDisabledReason,
  onFilterChange,
  onKeywordChange,
  onLoadMore,
  onOpen,
  onCreate,
  onRename,
  onArchive,
  onDelete,
  countItems,
  onOpenRoom,
  source = "all",
  onSourceChange,
  larkAvailable = false,
  pins = [],
  onPin,
  onUnpin,
  collapseScope = "",
  onNewSessionInGroup,
  onOpenGroup,
  groupFallbacks,
  projectName = (item) => item.project.name,
}: {
  items: SessionListItemDto[];
  /**
   * 没有最后一句时行里显示的项目名；缺省用本机项目名。一个目录可以关联多个项目，
   * 本机项目名只是第一个关联它的项目的名字，会话页传入按所属项目取的远程项目名。
   */
  projectName?(item: SessionListItemDto): string;
  /** 「运行中 / 需要我」计数用的列表（房间任务筛选下显示的是另一份列表）；缺省同 items。 */
  countItems?: SessionListItemDto[];
  /** 房间任务：回到讨论里对应的话题。 */
  onOpenRoom?(item: SessionListItemDto): void;
  /** 来源切换；不传 onSourceChange 时不显示切换（只看「全部」）。 */
  source?: SessionSource;
  onSourceChange?(source: SessionSource): void;
  /** 显示「Lark 看板」切换项：项目接了 Lark 看板，或列表里有挂在 Lark 行上的会话。 */
  larkAvailable?: boolean;
  /** 置顶（R8）；不传 onPin / onUnpin 时菜单里没有置顶。 */
  pins?: readonly SessionPinDto[];
  onPin?(kind: SessionPinKind, targetId: string): void;
  onUnpin?(kind: SessionPinKind, targetId: string): void;
  /** 折叠记忆按它分开记（当前项目）；空串不记。 */
  collapseScope?: string;
  /** 组头 [+]：在这条需求下开始会话。 */
  onNewSessionInGroup?(group: SourceGroup): void;
  /** 组头「打开需求」：SuDuo 需求详情 / Lark 行详情。 */
  onOpenGroup?(group: SourceGroup): void;
  /** 按需求 id（SuDuo 需求 / Lark 行）补的编号与标题。 */
  groupFallbacks?: ReadonlyMap<string, GroupFallback>;
  loading: boolean;
  error: ReactNode | null;
  hasMore: boolean;
  loadingMore: boolean;
  activeSessionId: string | null;
  live: SessionLiveRunState | null;
  filter: SessionFilter;
  keyword: string;
  canCreate: boolean;
  createDisabledReason: string;
  onFilterChange(filter: SessionFilter): void;
  onKeywordChange(keyword: string): void;
  onLoadMore(): void;
  onOpen(item: SessionListItemDto): void;
  onCreate(): void;
  onRename(item: SessionListItemDto, title: string): void;
  onArchive(item: SessionListItemDto): void;
  onDelete(item: SessionListItemDto): void;
}) {
  const t = useT();
  const text = t.conversation.list;
  const [renaming, setRenaming] = useState<string | null>(null);
  // 正在改名时别的标签页切了语言：等改完再按新语言重建，免得改到一半的名字丢掉。
  useLossCheck(renaming !== null);
  const statuses = new Map(items.map((item) => [item.id, rowStatus(item, live)]));
  const statusOf = (item: SessionListItemDto): SessionUiStatus => statuses.get(item.id) ?? "idle";
  const titles = new Map(items.map((item) => [item.id, item.title]));
  const counted = countItems ?? items;
  const countStatus = (item: SessionListItemDto) => statuses.get(item.id) ?? rowStatus(item, live);
  const runningCount = counted.filter((item) => matchesFilter(countStatus(item), "running")).length;
  const needsMeCount = counted.filter((item) => matchesFilter(countStatus(item), "needs-me")).length;

  const roomTasks = filter === "room-tasks";
  const roomVisible = roomTasks ? items.filter((item) => matchesFilter(statusOf(item), filter) && matchesSearch(item, keyword)) : [];
  const model: SourceListModel | null = roomTasks
    ? null
    : buildSourceList(items, {
        source,
        pins,
        statusMatches: (item) => matchesFilter(statusOf(item), filter),
        keyword,
        ...(groupFallbacks === undefined ? {} : { fallbacks: groupFallbacks }),
      });
  // 筛选或搜索时命中的组临时全部展开、不受 5 条限制（不改记住的折叠，R6）。
  const forceExpand = filter !== "all" || keyword.trim() !== "";
  const pinned = new Set(pins.map(pinKey));

  const [collapsed, setGroupCollapsed] = useCollapsedGroups(collapseScope);
  // 筛选或搜索期间点组头只在这一轮里折叠，不写进记住的（换了筛选或搜索词就重新全部展开）。
  const temporaryScope = `${filter}\n${keyword.trim()}`;
  const [temporary, setTemporary] = useState<{ scope: string; keys: ReadonlySet<string> }>(() => ({ scope: temporaryScope, keys: new Set() }));
  const temporaryCollapsed = temporary.scope === temporaryScope ? temporary.keys : new Set<string>();
  const isGroupCollapsed = (key: string) => (forceExpand ? temporaryCollapsed.has(key) : collapsed.has(key));
  const toggleGroup = (key: string) => {
    if (!forceExpand) {
      setGroupCollapsed(key, !collapsed.has(key));
      return;
    }
    const next = new Set(temporaryCollapsed);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setTemporary({ scope: temporaryScope, keys: next });
  };
  const [showAll, setShowAll] = useState<ReadonlySet<string>>(() => new Set());
  const toggleShowAll = (key: string, on: boolean) =>
    setShowAll((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });

  // 打开的会话在折叠的组里：展开那一组（每个会话只做一次，之后人再折叠不拉回来）。
  // 排在 5 条之后的不靠这里：渲染时把它所在组的显示条数放宽到包含它，之后被挤到后面也看得见（R6）。
  const activeSpot = model === null || activeSessionId === null ? null : locateSession(model, activeSessionId);
  const revealed = useRef<string | null>(null);
  const activeGroupKey = activeSpot?.key ?? null;
  useEffect(() => {
    if (activeSessionId === null || activeGroupKey === null || revealed.current === activeSessionId) return;
    revealed.current = activeSessionId;
    if (collapsed.has(activeGroupKey)) setGroupCollapsed(activeGroupKey, false);
    // 只看选中会话所在的组；折叠状态的变化不该重新触发。
  }, [activeSessionId, activeGroupKey]);

  // 置顶 / 取消后行或组会挪到别处重新挂载，原来的「…」按钮没了：等置顶列表变了，把焦点放到挪过去之后的「…」上
  // （否则菜单关闭时焦点落回页面开头，用键盘的人要从头 Tab）。
  const navRef = useRef<HTMLElement>(null);
  const focusAfterPin = useRef<{ selector: string; at: number } | null>(null);
  const pinsKey = pins.map(pinKey).join("\n");
  useEffect(() => {
    const pending = focusAfterPin.current;
    if (pending === null) return;
    focusAfterPin.current = null;
    // 置顶列表过了好一阵才变（不是这次操作带来的）就不抢焦点。
    if (Date.now() - pending.at > 3_000) return;
    navRef.current?.querySelector<HTMLElement>(pending.selector)?.focus();
  }, [pinsKey]);
  const togglePin = (kind: SessionPinKind, targetId: string, isPinned: boolean, focusSelector: string) => {
    if (onPin === undefined || onUnpin === undefined) return;
    focusAfterPin.current = { selector: focusSelector, at: Date.now() };
    if (isPinned) onUnpin(kind, targetId);
    else onPin(kind, targetId);
  };
  const menuTrigger = (scope: string) => `${scope} button[aria-haspopup="menu"]`;
  const attr = (value: string) => value.replace(/["\\]/gu, (char) => `\\${char}`);

  const pinAction = (item: SessionListItemDto): RowPinAction | undefined => {
    if (onPin === undefined || onUnpin === undefined || item.roomTask != null) return undefined;
    const { kind, targetId } = pinTargetOf(item);
    const isPinned = pinned.has(`${kind}:${targetId}`);
    const label =
      kind === "session" ? (isPinned ? text.row.unpin : text.row.pin) : isPinned ? text.row.unpinRequirement : text.row.pinRequirement;
    return {
      pinned: isPinned,
      label,
      onSelect: () => togglePin(kind, targetId, isPinned, menuTrigger(`[data-testid="session-row"][data-session-id="${attr(item.id)}"]`)),
    };
  };

  const renderRow = (item: SessionListItemDto, nested: boolean) => {
    const pin = pinAction(item);
    return (
      <SessionRow
        key={item.id}
        item={item}
        nested={nested}
        parentTitle={item.relation === "continue" && item.parentSessionId ? (titles.get(item.parentSessionId) ?? null) : null}
        status={statusOf(item)}
        pending={pendingApprovalCount(item, live)}
        active={item.id === activeSessionId}
        projectName={projectName(item)}
        renaming={renaming === item.id}
        onOpen={() => onOpen(item)}
        onStartRename={() => setRenaming(item.id)}
        onRename={(title) => {
          setRenaming(null);
          if (title !== item.title) onRename(item, title);
        }}
        onCancelRename={() => setRenaming(null)}
        onArchive={() => onArchive(item)}
        onDelete={() => onDelete(item)}
        {...(pin === undefined ? {} : { pin })}
        {...(onOpenRoom === undefined || item.roomTask == null ? {} : { onOpenRoom: () => onOpenRoom(item) })}
      />
    );
  };

  const renderDays = (list: readonly SessionListItemDto[]) =>
    groupByDay(list, t).map((group) => (
      <section key={group.label} className="mt-2 flex flex-col gap-0.5" aria-label={group.label}>
        <h3 className="m-0 px-2 pb-1 text-caption font-medium text-subtle-foreground">{group.label}</h3>
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">{nestByParent(group.items).map(({ item, nested }) => renderRow(item, nested))}</ul>
      </section>
    ));

  const renderGroup = (group: SourceGroup) => {
    const isCollapsed = isGroupCollapsed(group.key);
    const entries = nestByParent(group.items);
    const expandedAll = forceExpand || showAll.has(group.key);
    // 选中的会话排在 5 条之后时，至少显示到它（R6）。
    const activeIndex = activeSpot !== null && activeSpot.key === group.key ? activeSpot.index : -1;
    const shown = expandedAll ? entries : entries.slice(0, Math.max(GROUP_PREVIEW_LIMIT, activeIndex + 1));
    const hidden = entries.length - shown.length;
    const number = sourceGroupNumber(group);
    const title = group.kind === "general" ? text.group.general : (group.title ?? (number === null ? text.group.untitled : null));
    const name = [number, title].filter((part): part is string => part !== null).join(" ");
    const attention = isCollapsed ? groupAttention(group.items.map(statusOf)) : null;
    const isPinned = pinned.has(group.key);
    const requirementGroup = group.kind !== "general" && group.targetId !== null;
    const pinKind = group.kind === "general" ? null : group.kind;
    const hasMenu = requirementGroup && (onOpenGroup !== undefined || (onPin !== undefined && onUnpin !== undefined));
    const hasActions = requirementGroup && (onNewSessionInGroup !== undefined || hasMenu);
    return (
      <section
        key={group.key}
        className="mt-1 flex flex-col gap-0.5"
        aria-label={name}
        data-testid="session-group"
        data-group-key={group.key}
        data-collapsed={isCollapsed ? "true" : "false"}
      >
        <div className="group/header relative flex items-center rounded-md hover:bg-muted">
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-expanded={!isCollapsed}
            onClick={() => toggleGroup(group.key)}
            data-testid="session-group-toggle"
          >
            <ChevronRightIcon
              className={cn("size-3.5 shrink-0 text-subtle-foreground transition-transform duration-(--dur-fast)", !isCollapsed && "rotate-90")}
              aria-hidden="true"
            />
            {attention === null ? null : (
              <span className="inline-flex shrink-0" title={text.group.attention[attention]} data-testid="session-group-attention" data-status={attention}>
                <SessionStatusDot status={attention} />
              </span>
            )}
            {number === null ? null : (
              <span className="shrink-0 rounded-xs bg-muted px-1 font-mono text-caption text-muted-foreground group-hover/header:bg-background" data-testid="session-group-number">
                {number}
              </span>
            )}
            {title === null ? null : (
              <span className="min-w-0 flex-1 truncate text-caption font-semibold text-foreground" title={title}>
                {title}
              </span>
            )}
            <span
              className={cn(
                "ml-auto shrink-0 pl-1 text-caption text-subtle-foreground",
                hasActions && "group-focus-within/header:invisible group-hover/header:invisible",
              )}
              aria-hidden="true"
            >
              {group.items.length}
            </span>
            <span className="sr-only">{text.group.count(group.items.length)}</span>
          </button>
          {hasActions ? (
            <div className="absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-0.5 opacity-0 group-focus-within/header:opacity-100 group-hover/header:opacity-100 has-[[data-state=open]]:opacity-100">
              {onNewSessionInGroup === undefined ? null : (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={text.group.newSession(name)}
                  title={text.group.newSession(name)}
                  disabled={!canCreate}
                  disabledReason={canCreate ? undefined : createDisabledReason}
                  onClick={() => onNewSessionInGroup(group)}
                  data-testid="session-group-new"
                >
                  <PlusIcon />
                </Button>
              )}
              {hasMenu ? (
                <DropdownMenu modal={false}>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      className="inline-flex size-6 items-center justify-center rounded-sm text-subtle-foreground outline-none hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                      aria-label={text.group.moreActions(name)}
                    >
                      <MoreHorizontalIcon className="size-4" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-44">
                    {onPin === undefined || onUnpin === undefined || pinKind === null || group.targetId === null ? null : (
                      <DropdownMenuItem
                        onSelect={() => {
                          const targetId = group.targetId;
                          if (targetId === null) return;
                          togglePin(pinKind, targetId, isPinned, menuTrigger(`[data-testid="session-group"][data-group-key="${attr(group.key)}"] > div`));
                        }}
                      >
                        {isPinned ? <PinOffIcon /> : <PinIcon />}
                        {isPinned ? text.group.unpin : text.group.pin}
                      </DropdownMenuItem>
                    )}
                    {onOpenGroup === undefined ? null : (
                      <DropdownMenuItem onSelect={() => onOpenGroup(group)}>
                        <ExternalLinkIcon />
                        {text.group.openRequirement}
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </div>
          ) : null}
        </div>
        {isCollapsed ? null : (
          <>
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0 pl-3">{shown.map(({ item, nested }) => renderRow(item, nested))}</ul>
            {hidden > 0 ? (
              <button
                type="button"
                className="ml-5 self-start rounded-sm px-2 py-1 text-caption text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => toggleShowAll(group.key, true)}
                data-testid="session-group-more"
              >
                {text.group.showMore(hidden)}
              </button>
            ) : !forceExpand && showAll.has(group.key) && entries.length > GROUP_PREVIEW_LIMIT ? (
              <button
                type="button"
                className="ml-5 self-start rounded-sm px-2 py-1 text-caption text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => toggleShowAll(group.key, false)}
              >
                {text.group.showLess}
              </button>
            ) : null}
          </>
        )}
      </section>
    );
  };

  const modelEmpty = model !== null && model.pinned.length === 0 && model.groups.length === 0;
  const sourceEmpty = source === "all" ? null : text.empty[source];

  return (
    <nav ref={navRef} className="flex h-full min-h-0 flex-col" aria-label={text.label} data-testid="sessions-rail">
      <div className="flex h-[52px] shrink-0 items-center gap-2 border-b border-border pr-2 pl-4">
        <h2 className="m-0 flex-1 text-body font-semibold text-foreground">{text.title}</h2>
        <Button
          size="sm"
          variant="primary"
          data-testid="new-session"
          disabled={!canCreate}
          disabledReason={createDisabledReason}
          onClick={onCreate}
        >
          <PlusIcon />
          {text.create}
        </Button>
      </div>
      <div className="flex shrink-0 flex-col gap-2 px-3 pt-3 pb-2">
        <label className="relative flex items-center">
          <span className="sr-only">{text.searchLabel}</span>
          <SearchIcon className="pointer-events-none absolute left-2.5 size-3.5 text-subtle-foreground" aria-hidden="true" />
          <Input
            className="h-8 pr-7 pl-8"
            placeholder={text.searchPlaceholder}
            value={keyword}
            data-testid="session-search"
            onChange={(event) => onKeywordChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && keyword !== "") {
                event.preventDefault();
                onKeywordChange("");
              }
            }}
          />
          {keyword === "" ? null : (
            <button
              type="button"
              aria-label={text.clearSearch}
              className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded-xs text-subtle-foreground hover:bg-muted hover:text-foreground"
              onClick={() => onKeywordChange("")}
            >
              <XIcon className="size-3" />
            </button>
          )}
        </label>
        <SegmentedControl
          size="sm"
          aria-label={text.filtersLabel}
          value={filter}
          onValueChange={onFilterChange}
          options={[
            { value: "all", label: text.filters.all },
            { value: "running", label: runningCount > 0 ? text.filters.runningCount(runningCount) : text.filters.running },
            { value: "needs-me", label: needsMeCount > 0 ? text.filters.needsMeCount(needsMeCount) : text.filters.needsMe },
            { value: "room-tasks", label: text.filters.roomTasks },
          ]}
        />
        {onSourceChange === undefined || roomTasks ? null : (
          <SegmentedControl<SessionSource>
            size="sm"
            aria-label={text.sourceLabel}
            value={source}
            onValueChange={onSourceChange}
            options={[
              { value: "all", label: text.sources.all },
              { value: "general", label: text.sources.general },
              ...(larkAvailable ? [{ value: "lark" as const, label: t.larkBoard.source.lark }] : []),
              { value: "suduo", label: t.larkBoard.source.suduo },
            ]}
            data-testid="session-list-source"
          />
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {loading ? (
          <div className="flex flex-col gap-3 p-2" aria-busy="true" aria-label={text.loading}>
            {[0, 1, 2, 3].map((index) => (
              <div key={index} className="flex flex-col gap-1.5">
                <Skeleton className="h-3.5 w-3/4" />
                <Skeleton className="h-3 w-1/2" />
              </div>
            ))}
          </div>
        ) : null}
        {error}
        {!loading && error === null && items.length === 0 ? (
          roomTasks ? (
            <EmptyList title={text.empty.roomTasks.title} description={text.empty.roomTasks.description} />
          ) : (
            <EmptyList title={text.empty.sessions.title} description={text.empty.sessions.description} />
          )
        ) : null}
        {!loading && items.length > 0 && (roomTasks ? roomVisible.length === 0 : modelEmpty) ? (
          keyword !== "" ? (
            <EmptyList title={text.empty.noMatch(keyword.trim())} description={text.empty.noMatchHint} />
          ) : filter === "running" || filter === "needs-me" ? (
            <EmptyList title={filter === "running" ? text.empty.noRunning : text.empty.noNeedsMe} description={text.empty.filterHint} />
          ) : sourceEmpty !== null ? (
            <EmptyList title={sourceEmpty.title} description={sourceEmpty.description} />
          ) : null
        ) : null}
        {roomTasks ? renderDays(roomVisible) : null}
        {model === null ? null : (
          <>
            {model.pinned.length === 0 ? null : (
              <section className="mt-2 flex flex-col gap-0.5" aria-label={text.pinned} data-testid="session-pinned">
                <h3 className="m-0 flex items-center gap-1 px-2 pb-1 text-caption font-medium text-subtle-foreground">
                  <PinIcon className="size-3" aria-hidden="true" />
                  {text.pinned}
                </h3>
                {model.pinned.map((entry) =>
                  entry.type === "session" ? (
                    <ul key={entry.key} className="m-0 flex list-none flex-col p-0">
                      {renderRow(entry.item, false)}
                    </ul>
                  ) : (
                    renderGroup(entry.group)
                  ),
                )}
              </section>
            )}
            {model.pinned.length > 0 && model.groups.length > 0 ? <div className="mx-2 my-2 border-t border-border" role="separator" /> : null}
            {source === "general" ? renderDays(model.groups.flatMap((group) => group.items)) : model.groups.map(renderGroup)}
          </>
        )}
        {hasMore ? (
          <Button size="sm" variant="ghost" className="mt-2 w-full" loading={loadingMore} onClick={onLoadMore}>
            {text.loadMore}
          </Button>
        ) : null}
      </div>
    </nav>
  );
}

/** 会话在分组列表里的位置（组的键 + 组内按显示顺序的序号）；在置顶区单独显示或没找到为 null。 */
function locateSession(model: SourceListModel, sessionId: string): { key: string; index: number } | null {
  const groups = [...model.pinned.flatMap((entry) => (entry.type === "group" ? [entry.group] : [])), ...model.groups];
  for (const group of groups) {
    const index = nestByParent(group.items).findIndex((entry) => entry.item.id === sessionId);
    if (index >= 0) return { key: group.key, index };
  }
  return null;
}

/** 组的折叠（R6）：按项目记在浏览器里；换项目时换成那个项目记的。 */
function useCollapsedGroups(scope: string): [ReadonlySet<string>, (key: string, collapse: boolean) => void] {
  const [state, setState] = useState(() => ({ scope, keys: new Set(scope === "" ? [] : readCollapsedGroups(scope)) as ReadonlySet<string> }));
  if (state.scope !== scope) {
    // 换了项目：按那个项目记的重来（渲染期间调整状态，React 会立即重渲）。
    setState({ scope, keys: new Set(scope === "" ? [] : readCollapsedGroups(scope)) });
  }
  const keys = state.scope === scope ? state.keys : new Set<string>();
  const changed = useRef(false);
  useEffect(() => {
    // 只在人点过之后写（换项目时读进来的不用写回去）。
    if (!changed.current || state.scope === "") return;
    writeCollapsedGroups(state.scope, [...state.keys]);
  }, [state]);
  const setCollapsed = (key: string, collapse: boolean) => {
    changed.current = true;
    setState((current) => {
      const next = new Set(current.keys);
      // 先删再加：最近折叠的排在最后，超出上限时丢掉最早的。
      next.delete(key);
      if (collapse) next.add(key);
      return { scope: current.scope, keys: next };
    });
  };
  return [keys, setCollapsed];
}

interface RowPinAction {
  pinned: boolean;
  label: string;
  onSelect(): void;
}

function SessionRow({
  item,
  nested,
  parentTitle,
  status,
  pending,
  active,
  projectName,
  renaming,
  onOpen,
  onStartRename,
  onRename,
  onCancelRename,
  onArchive,
  onDelete,
  onOpenRoom,
  pin,
}: {
  item: SessionListItemDto;
  /** 接着做 / 委派出来、排在父会话后面的会话：缩进一级（多 Agent 协作 S7）。 */
  nested: boolean;
  /** 接续自的会话标题（父会话在列表里才有）。 */
  parentTitle: string | null;
  status: ReturnType<typeof rowStatus>;
  /** 等你确认的数量。 */
  pending: number;
  active: boolean;
  projectName: string;
  renaming: boolean;
  onOpen(): void;
  onStartRename(): void;
  onRename(title: string): void;
  onCancelRename(): void;
  onArchive(): void;
  onDelete(): void;
  onOpenRoom?(): void;
  /** 普通会话置顶自己、需求会话置顶整条需求（R8）；房间任务没有。 */
  pin?: RowPinAction;
}) {
  const t = useT();
  const text = t.conversation.list.row;
  const [draft, setDraft] = useState(item.title);
  const roomTask = item.roomTask ?? null;
  const agentName = item.agent?.displayName ?? item.agentId ?? "";
  const preview = item.preview === null ? null : `${item.preview.role === "user" ? text.previewFromYou : ""}${item.preview.text}`;
  return (
    <li
      className={cn(
        "group/row relative flex items-start rounded-md",
        active ? "bg-muted-strong" : "hover:bg-muted",
        nested && "ml-4",
      )}
      data-testid="session-row"
      data-session-id={item.id}
      data-active={active ? "true" : "false"}
    >
      {renaming ? (
        <div className="flex w-full items-center gap-2 px-2 py-2">
          <SessionStatusDot status={status} />
          <label htmlFor={`rename-${item.id}`} className="sr-only">{text.renameLabel}</label>
          <input
            id={`rename-${item.id}`}
            className="h-7 min-w-0 flex-1 rounded-sm border border-primary bg-card px-1.5 text-small text-foreground outline-none"
            value={draft}
            maxLength={120}
            autoFocus
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => (draft.trim() === "" ? onCancelRename() : onRename(draft.trim()))}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                if (draft.trim() === "") onCancelRename();
                else onRename(draft.trim());
              }
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                onCancelRename();
              }
            }}
          />
        </div>
      ) : (
        <>
          <button
            type="button"
            className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-md px-2 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-current={active ? "page" : undefined}
            onClick={onOpen}
          >
            <span className="flex w-full items-center gap-2">
              <SessionStatusDot status={status} />
              <span className={cn("min-w-0 flex-1 truncate text-small", active ? "font-semibold text-foreground" : "font-medium text-foreground")}>
                {item.title || t.conversation.untitled}
              </span>
              <time className="shrink-0 text-caption text-subtle-foreground group-hover/row:invisible" dateTime={new Date(lastActivity(item)).toISOString()}>
                {formatRelativeTime(lastActivity(item))}
              </time>
            </span>
            <span className="flex w-full items-center gap-1.5 pl-5.5 text-caption text-subtle-foreground">
              {roomTask === null ? null : (
                <span className="inline-flex max-w-[50%] shrink-0 items-center gap-0.5 truncate rounded-xs bg-muted px-1 text-muted-foreground" data-testid="session-room-task">
                  <HashIcon className="size-3 shrink-0" aria-hidden="true" />
                  <span className="truncate">{roomTask.roomName}</span>
                </span>
              )}
              {/* 来源交给组头（会话列表按来源分组与置顶 4.4）；Agent 名一律显示（R11）。 */}
              {agentName === "" ? null : (
                <span className="shrink-0 rounded-xs bg-muted px-1 text-muted-foreground" title={t.agents.badge(agentName)} data-testid="session-row-agent">
                  {agentName}
                </span>
              )}
              {status === "approval" ? (
                <span className="shrink-0 font-medium text-warning" data-testid="session-row-approval">
                  {text.awaitingApproval(pending)}
                </span>
              ) : null}
              {parentTitle === null || nested ? null : (
                <span className="shrink-0 truncate text-muted-foreground" data-testid="session-row-continued-from">
                  {t.sessionLinks.list.continuedFrom(parentTitle)}
                </span>
              )}
              <span className="min-w-0 truncate">{preview ?? projectName}</span>
            </span>
          </button>
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="absolute top-1.5 right-1.5 inline-flex size-6 items-center justify-center rounded-sm text-subtle-foreground opacity-0 outline-none group-hover/row:opacity-100 hover:bg-background hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:opacity-100"
                aria-label={text.moreActions(item.title)}
              >
                <MoreHorizontalIcon className="size-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              {pin === undefined ? null : (
                <DropdownMenuItem onSelect={pin.onSelect}>
                  {pin.pinned ? <PinOffIcon /> : <PinIcon />}
                  {pin.label}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                onSelect={() => {
                  setDraft(item.title);
                  onStartRename();
                }}
              >
                <PencilIcon />
                {text.rename}
              </DropdownMenuItem>
              {onOpenRoom === undefined ? null : (
                <DropdownMenuItem onSelect={onOpenRoom}>
                  <MessageCircleIcon />
                  {text.openInRoom}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={onArchive}>
                <ArchiveIcon />
                {text.archive}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="danger" onSelect={onDelete}>
                <Trash2Icon />
                {text.delete}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      )}
    </li>
  );
}

function EmptyList({ title, description }: { title: string; description: string }) {
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-10 text-center" data-testid="sessions-empty">
      <MessagesSquareIcon className="size-5 text-subtle-foreground" aria-hidden="true" />
      <p className="m-0 text-small font-medium text-foreground">{title}</p>
      <p className="m-0 text-caption text-subtle-foreground">{description}</p>
    </div>
  );
}
