import { useInfiniteQuery } from "@tanstack/react-query";
import { type RequirementListItemDto } from "@suduo/client-contracts";
import { type RequirementPriority, type RequirementStatus, type UserSummaryDto } from "@suduo/cloud-contracts";
import {
  ChevronRightIcon,
  CopyIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PaperclipIcon,
  PlayIcon,
  PlusIcon,
  TerminalIcon,
  UserRoundIcon,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { classifyFailure } from "../../../feedback/classify.js";
import { RegionError } from "../../../feedback/components/index.js";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuSeparator,
  AdaptiveMenuSub,
  AdaptiveMenuSubContent,
  AdaptiveMenuSubTrigger,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { PriorityIcon } from "@/components/ui/priority-icon";
import { StatusIcon } from "@/components/ui/status-icon";
import { cn } from "@/lib/utils";
import { useLayoutTier } from "@/ui/layout-tier";
import { useLongPress } from "@/ui/use-long-press";
import { showMessage } from "../../../ui/message.js";
import { requirementCode } from "../format.js";
import type { RequirementListFilters } from "../keys.js";
import { columnItems, columnQuery, type ColumnState } from "../queries.js";
import { useRecentlyChanged } from "../highlight.js";
import { AssigneeSubMenuItems } from "./AssigneeMenu.js";
import { priorityBadgeClass, PriorityMenuItems } from "./PriorityMenu.js";
import { STATUS_MENU_ICON_COLOR, StatusMenuItems } from "./StatusMenu.js";
import { UserAvatar } from "./UserAvatar.js";
import { formatDateTime, formatRelativeTime } from "../../../ui/format.js";
import { requirementPriorityLabel } from "../../../ui/requirement-priority.js";
import { requirementStatusLabel } from "../../../ui/requirement-status.js";
import { useT } from "../../../i18n/provider.js";
import { DepartedMark } from "../../project-members/DepartedMark.js";

/**
 * 列表视图：按状态分组（可折叠），与看板共用每个状态的分页查询，切换视图不重新加载。
 * 行是按钮：点击或 Enter 打开速览，↑↓ / J K 移动，1–7 改状态。
 * 手机档（< 768px）切换为紧凑卡片行：点行直进详情，行尾常显「…」与长按共用底部操作面板（原型 14–16）。
 * 云端支持优先级时多一列优先级（图标 + 名称，无优先级留空）。
 */
export function ListView({
  projectId,
  filters,
  statuses,
  activeStatus,
  selectedId,
  showPriority = false,
  currentUserId = null,
  onSelect,
  onOpen,
  onCreateIn,
  onColumnState,
  onUpdateStatus,
  onUpdatePriority,
  onUpdateAssignee,
  onStartSession,
}: {
  projectId: string;
  filters: RequirementListFilters;
  showPriority?: boolean;
  statuses: readonly RequirementStatus[];
  /** 手机档选中的单个状态标签；为 undefined 时显示全部状态。传全部 statuses 以便各状态标签始终保持准确计数。 */
  activeStatus?: RequirementStatus | undefined;
  selectedId: string | null;
  currentUserId?: string | null;
  onSelect(requirement: RequirementListItemDto): void;
  onOpen(requirement: RequirementListItemDto): void;
  onCreateIn(status: RequirementStatus): void;
  /** 每列载入结果（条数、是否还有下一页），页面用来显示总数和「没有找到」。 */
  onColumnState?(status: RequirementStatus, state: ColumnState): void;
  onUpdateStatus?(requirement: RequirementListItemDto, status: RequirementStatus): void;
  onUpdatePriority?(requirement: RequirementListItemDto, priority: RequirementPriority | null): void;
  onUpdateAssignee?(requirement: RequirementListItemDto, assignee: UserSummaryDto | null): void;
  onStartSession?(requirement: RequirementListItemDto): void;
}) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const [collapsed, setCollapsed] = useState<ReadonlySet<RequirementStatus>>(new Set());
  const toggle = (status: RequirementStatus) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(status)) next.delete(status);
      else next.add(status);
      return next;
    });

  if (phone) {
    return (
      <div
        role="region"
        aria-label={t.requirements.list.region}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-background px-4 pt-3 pb-6"
        data-testid="requirements-list"
      >
        <div className="flex flex-col gap-3">
          {statuses.map((status) => (
            <MobileListGroup
              key={status}
              projectId={projectId}
              status={status}
              filters={filters}
              visible={activeStatus === undefined || activeStatus === status}
              singleStatusMode={activeStatus !== undefined}
              showPriority={showPriority}
              currentUserId={currentUserId}
              selectedId={selectedId}
              onSelect={onSelect}
              onOpen={onOpen}
              {...(onColumnState === undefined ? {} : { onState: onColumnState })}
              {...(onUpdateStatus === undefined ? {} : { onUpdateStatus })}
              {...(onUpdatePriority === undefined ? {} : { onUpdatePriority })}
              {...(onUpdateAssignee === undefined ? {} : { onUpdateAssignee })}
              {...(onStartSession === undefined ? {} : { onStartSession })}
            />
          ))}
          <p className="m-0 px-1 text-caption text-subtle-foreground" data-testid="requirements-mobile-hint">
            {t.requirements.mobile.rowHint}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div role="region" aria-label={t.requirements.list.region} className="min-h-0 min-w-0 flex-1 overflow-auto" data-testid="requirements-list">
      <div className="sticky top-0 z-10 flex h-8 items-center gap-3 border-b border-border bg-card px-5 text-caption text-subtle-foreground">
        <span className="w-[72px] shrink-0">{t.requirements.list.header.number}</span>
        <span className="min-w-0 flex-1">{t.requirements.list.header.title}</span>
        {showPriority ? <span className="w-20 shrink-0">{t.requirements.list.header.priority}</span> : null}
        <span className="w-28 shrink-0">{t.requirements.list.header.assignee}</span>
        {/* 与卡片同一套图标；等宽字体下每个图标占一个字符宽，正好对在下面「0 · 4 · 1」的数字上。文字给读屏与悬停。 */}
        <span className="w-28 shrink-0 font-mono whitespace-pre" title={t.requirements.list.header.counts}>
          <span className="sr-only">{t.requirements.list.header.counts}</span>
          <span aria-hidden="true">
            <CountIcon icon={PaperclipIcon} />
            {" · "}
            <CountIcon icon={MessageSquareIcon} />
            {" · "}
            <CountIcon icon={TerminalIcon} />
          </span>
        </span>
        <span className="w-24 shrink-0 text-right">{t.requirements.list.header.updated}</span>
      </div>
      {statuses.map((status) => (
        <ListGroup
          key={status}
          projectId={projectId}
          status={status}
          filters={filters}
          showPriority={showPriority}
          collapsed={collapsed.has(status)}
          onToggle={() => toggle(status)}
          selectedId={selectedId}
          onSelect={onSelect}
          onOpen={onOpen}
          onCreate={() => onCreateIn(status)}
          {...(onColumnState === undefined ? {} : { onState: onColumnState })}
        />
      ))}
    </div>
  );
}

function MobileListGroup({
  projectId,
  status,
  filters,
  visible,
  singleStatusMode,
  showPriority,
  currentUserId,
  selectedId,
  onSelect,
  onOpen,
  onState,
  onUpdateStatus,
  onUpdatePriority,
  onUpdateAssignee,
  onStartSession,
}: {
  projectId: string;
  status: RequirementStatus;
  filters: RequirementListFilters;
  visible: boolean;
  singleStatusMode: boolean;
  showPriority: boolean;
  currentUserId: string | null;
  selectedId: string | null;
  onSelect(requirement: RequirementListItemDto): void;
  onOpen(requirement: RequirementListItemDto): void;
  onState?(status: RequirementStatus, state: ColumnState): void;
  onUpdateStatus?(requirement: RequirementListItemDto, status: RequirementStatus): void;
  onUpdatePriority?(requirement: RequirementListItemDto, priority: RequirementPriority | null): void;
  onUpdateAssignee?(requirement: RequirementListItemDto, assignee: UserSummaryDto | null): void;
  onStartSession?(requirement: RequirementListItemDto): void;
}) {
  const t = useT();
  const query = useInfiniteQuery(columnQuery(projectId, status, filters));
  const items = useMemo(() => columnItems(query.data), [query.data]);
  const loaded = query.data !== undefined;
  const hasMore = query.hasNextPage;
  useEffect(() => {
    onState?.(status, { count: items.length, hasMore, loaded });
  }, [onState, status, items.length, hasMore, loaded]);

  if (!visible) return null;

  const label = requirementStatusLabel(status);
  // 「全部」模式下空状态组不占空间，避免一屏堆满 7 个空标题；选中单个状态标签时照常显示空提示。
  if (!singleStatusMode && query.isSuccess && items.length === 0) return null;

  return (
    <section aria-label={label} data-status-column={status} className="flex flex-col gap-1.5">
      {singleStatusMode ? null : (
        <div className="flex items-center gap-1.5 px-1">
          <StatusIcon status={status} aria-hidden="true" className="size-3.5" />
          <span className="text-caption font-semibold text-muted-foreground">{label}</span>
          {query.data === undefined ? null : (
            <span className="text-caption text-subtle-foreground">
              {items.length}
              {query.hasNextPage ? "+" : ""}
            </span>
          )}
        </div>
      )}
      {query.isPending ? (
        <div className="overflow-hidden rounded-lg border border-border bg-card">
          <MobileRowSkeleton />
          <MobileRowSkeleton />
        </div>
      ) : query.isError && query.data === undefined ? (
        <RegionError
          kind={classifyFailure(query.error).kind}
          message={t.requirements.column.loadFailed(label, classifyFailure(query.error).message)}
          busy={query.isFetching}
          onRetry={() => void query.refetch()}
        />
      ) : query.isSuccess && items.length === 0 ? (
        <div className="rounded-lg border border-border bg-card px-4 py-6 text-center text-small text-subtle-foreground">
          {t.requirements.column.empty}
        </div>
      ) : (
        <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
          {items.map((requirement) => (
            <MobileListRow
              key={requirement.id}
              requirement={requirement}
              selected={requirement.id === selectedId}
              showPriority={showPriority}
              currentUserId={currentUserId}
              onFocus={() => onSelect(requirement)}
              onClick={() => onOpen(requirement)}
              {...(onUpdateStatus === undefined ? {} : { onUpdateStatus })}
              {...(onUpdatePriority === undefined ? {} : { onUpdatePriority })}
              {...(onUpdateAssignee === undefined ? {} : { onUpdateAssignee })}
              {...(onStartSession === undefined ? {} : { onStartSession })}
            />
          ))}
          {query.hasNextPage ? (
            <div className="px-3 py-1.5">
              <Button
                variant="ghost"
                size="sm"
                className="min-h-11 w-full"
                loading={query.isFetchingNextPage}
                onClick={() => void query.fetchNextPage()}
              >
                {t.requirements.column.loadMore}
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}

function MobileListRow({
  requirement,
  selected,
  showPriority,
  currentUserId,
  onFocus,
  onClick,
  onUpdateStatus,
  onUpdatePriority,
  onUpdateAssignee,
  onStartSession,
}: {
  requirement: RequirementListItemDto;
  selected: boolean;
  showPriority: boolean;
  currentUserId: string | null;
  onFocus(): void;
  onClick(): void;
  onUpdateStatus?(requirement: RequirementListItemDto, status: RequirementStatus): void;
  onUpdatePriority?(requirement: RequirementListItemDto, priority: RequirementPriority | null): void;
  onUpdateAssignee?(requirement: RequirementListItemDto, assignee: UserSummaryDto | null): void;
  onStartSession?(requirement: RequirementListItemDto): void;
}) {
  const t = useT();
  const changed = useRecentlyChanged(requirement.id);
  const [menuOpen, setMenuOpen] = useState(false);
  const longPressedRef = useRef(false);
  const code = requirementCode(requirement.number);
  const statusLabel = requirementStatusLabel(requirement.status, t);
  const assigneeName = requirement.assignee?.displayName ?? t.requirements.assignee.unassigned;

  const longPress = useLongPress({
    onLongPress: () => {
      longPressedRef.current = true;
      setMenuOpen(true);
    },
  });

  const copyCode = () => {
    const clipboard = navigator.clipboard;
    if (clipboard === undefined) {
      showMessage(t.requirements.mobile.copyFailed, "error");
      return;
    }
    void clipboard.writeText(code).then(
      () => showMessage(t.requirements.mobile.codeCopied(code), "success"),
      () => showMessage(t.requirements.mobile.copyFailed, "error"),
    );
  };

  return (
    <div
      className={cn(
        "flex items-center gap-1 bg-card transition-colors select-none",
        selected && "bg-primary-soft",
        changed && "animate-flash",
      )}
    >
      <button
        type="button"
        data-requirement-id={requirement.id}
        data-requirement-number={requirement.number}
        data-testid="requirement-row"
        aria-label={`${code} ${requirement.title}`}
        aria-current={selected ? "true" : undefined}
        className="flex min-h-16 min-w-0 flex-1 flex-col justify-center gap-1 py-3 pr-1 pl-3.5 text-left outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        onFocus={onFocus}
        onClick={() => {
          if (longPressedRef.current) {
            longPressedRef.current = false;
            return;
          }
          onClick();
        }}
        {...longPress}
      >
        <span className="flex min-w-0 items-center gap-2">
          <StatusIcon status={requirement.status} aria-hidden="true" className="size-4 shrink-0" />
          <span className="shrink-0 font-mono text-caption text-subtle-foreground">{code}</span>
          <span className="min-w-0 flex-1 truncate text-body font-semibold text-foreground">{requirement.title}</span>
        </span>
        <span className="flex min-w-0 items-center gap-1 pl-6 text-caption text-subtle-foreground">
          <span className="truncate">
            {t.requirements.mobile.rowMeta(statusLabel, assigneeName, requirement.localSessionCount)}
          </span>
          <DepartedMark projectId={requirement.projectId} userId={requirement.assignee?.id} />
          <span className="ml-auto shrink-0 pl-2" data-testid="requirement-row-updated">{formatRelativeTime(requirement.updatedAt)}</span>
        </span>
        {/* 电脑卡片上的附件数、评论数，手机行也带上；都没有时不占一行（手机端对等修复 F4、UI 走查）。 */}
        {requirement.attachmentCount > 0 || requirement.commentCount > 0 ? (
          <span className="flex min-w-0 items-center gap-2.5 pl-6 text-caption text-subtle-foreground" data-testid="requirement-row-counts">
            {requirement.attachmentCount > 0 ? (
              <span className="inline-flex items-center gap-0.5" aria-label={t.requirements.card.attachments(requirement.attachmentCount)}>
                <PaperclipIcon className="size-3.5" aria-hidden="true" />
                {requirement.attachmentCount}
              </span>
            ) : null}
            {requirement.commentCount > 0 ? (
              <span className="inline-flex items-center gap-0.5" aria-label={t.requirements.card.comments(requirement.commentCount)}>
                <MessageSquareIcon className="size-3.5" aria-hidden="true" />
                {requirement.commentCount}
              </span>
            ) : null}
          </span>
        ) : null}
      </button>

      {showPriority && requirement.priority != null ? (
        <span
          className={cn(
            "inline-flex shrink-0 items-center rounded-xs px-1.5 py-0.5 text-caption font-medium",
            priorityBadgeClass(requirement.priority),
          )}
        >
          {requirementPriorityLabel(requirement.priority, t)}
        </span>
      ) : null}

      <AdaptiveMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <AdaptiveMenuTrigger asChild>
          <button
            type="button"
            data-testid="requirement-row-more"
            aria-label={t.requirements.mobile.rowMore(code)}
            onClick={(event) => event.stopPropagation()}
            className="mr-1 inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-subtle-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          >
            <MoreHorizontalIcon className="size-5" aria-hidden="true" />
          </button>
        </AdaptiveMenuTrigger>
        <AdaptiveMenuContent
          title={`${code} · ${requirement.title}`}
          subtitle={t.requirements.mobile.menuSubtitle(statusLabel, assigneeName)}
        >
          <AdaptiveMenuSub>
            <AdaptiveMenuSubTrigger data-testid="requirement-action-status">
              <StatusIcon
                status={requirement.status}
                aria-hidden="true"
                className={cn("hidden [[data-slot=adaptive-menu-sub-trigger]_&]:inline-block", STATUS_MENU_ICON_COLOR[requirement.status])}
              />
              <span className="flex-1">{t.requirements.mobile.changeStatus}</span>
              <span className="hidden text-small text-subtle-foreground [[data-slot=adaptive-menu-sub-trigger]_&]:inline">
                {statusLabel}
              </span>
            </AdaptiveMenuSubTrigger>
            <AdaptiveMenuSubContent>
              <StatusMenuItems
                status={requirement.status}
                showShortcuts={false}
                onPick={(next) => {
                  if (next !== requirement.status) onUpdateStatus?.(requirement, next);
                }}
              />
            </AdaptiveMenuSubContent>
          </AdaptiveMenuSub>

          {showPriority ? (
            <AdaptiveMenuSub>
              <AdaptiveMenuSubTrigger data-testid="requirement-action-priority">
                <PriorityIcon
                  priority={requirement.priority ?? null}
                  aria-hidden="true"
                  className="hidden [[data-slot=adaptive-menu-sub-trigger]_&]:inline-block"
                />
                <span className="flex-1">{t.requirements.mobile.changePriority}</span>
                <span className="hidden text-small text-subtle-foreground [[data-slot=adaptive-menu-sub-trigger]_&]:inline">
                  {requirementPriorityLabel(requirement.priority ?? null, t)}
                </span>
              </AdaptiveMenuSubTrigger>
              <AdaptiveMenuSubContent>
                <PriorityMenuItems
                  priority={requirement.priority ?? null}
                  showShortcuts={false}
                  onPick={(next) => {
                    if (next !== (requirement.priority ?? null)) onUpdatePriority?.(requirement, next);
                  }}
                />
              </AdaptiveMenuSubContent>
            </AdaptiveMenuSub>
          ) : null}

          <AdaptiveMenuSub>
            <AdaptiveMenuSubTrigger data-testid="requirement-action-assignee">
              <UserRoundIcon
                aria-hidden="true"
                className="hidden [[data-slot=adaptive-menu-sub-trigger]_&]:inline-block"
              />
              <span className="flex-1">{t.requirements.mobile.assignTo}</span>
              <span className="hidden max-w-28 truncate text-small text-subtle-foreground [[data-slot=adaptive-menu-sub-trigger]_&]:inline">
                {assigneeName}
              </span>
            </AdaptiveMenuSubTrigger>
            <AdaptiveMenuSubContent>
              <AssigneeSubMenuItems
                projectId={requirement.projectId}
                assignee={requirement.assignee}
                currentUserId={currentUserId}
                onPick={(next) => onUpdateAssignee?.(requirement, next)}
              />
            </AdaptiveMenuSubContent>
          </AdaptiveMenuSub>

          <AdaptiveMenuSeparator />

          <AdaptiveMenuItem
            data-testid="requirement-action-start-session"
            onSelect={() => onStartSession?.(requirement)}
          >
            <PlayIcon aria-hidden="true" />
            <span>{t.requirements.mobile.startSession}</span>
          </AdaptiveMenuItem>

          <AdaptiveMenuItem data-testid="requirement-action-copy-code" onSelect={copyCode}>
            <CopyIcon aria-hidden="true" />
            <span>{t.requirements.mobile.copyCode}</span>
          </AdaptiveMenuItem>
        </AdaptiveMenuContent>
      </AdaptiveMenu>
    </div>
  );
}

function MobileRowSkeleton() {
  return (
    <div className="flex flex-col gap-2 border-b border-border px-3.5 py-3 last:border-b-0" aria-hidden="true">
      <div className="flex items-center gap-2">
        <Skeleton className="size-4 rounded-full" />
        <Skeleton className="h-3.5 w-12" />
        <Skeleton className="h-4 w-3/5" />
      </div>
      <Skeleton className="ml-6 h-3 w-2/5" />
    </div>
  );
}

function ListGroup({
  projectId,
  status,
  filters,
  showPriority,
  collapsed,
  onToggle,
  selectedId,
  onSelect,
  onOpen,
  onCreate,
  onState,
}: {
  projectId: string;
  status: RequirementStatus;
  filters: RequirementListFilters;
  showPriority: boolean;
  collapsed: boolean;
  onToggle(): void;
  selectedId: string | null;
  onSelect(requirement: RequirementListItemDto): void;
  onOpen(requirement: RequirementListItemDto): void;
  onCreate(): void;
  onState?(status: RequirementStatus, state: ColumnState): void;
}) {
  const t = useT();
  const query = useInfiniteQuery(columnQuery(projectId, status, filters));
  const items = useMemo(() => columnItems(query.data), [query.data]);
  const loaded = query.data !== undefined;
  const hasMore = query.hasNextPage;
  useEffect(() => {
    onState?.(status, { count: items.length, hasMore, loaded });
  }, [onState, status, items.length, hasMore, loaded]);
  const label = requirementStatusLabel(status);
  // 筛选后没有条目的组整组隐藏，减少噪音；未筛选时保留空组，方便就地新建。
  const filtered = (filters.search ?? "") !== "" || filters.assignee !== undefined || filters.priority !== undefined;
  if (filtered && query.isSuccess && items.length === 0) return null;

  return (
    <section aria-label={label} data-status-column={status}>
      <div className="group/header flex h-[34px] items-center gap-2 border-b border-border bg-background px-5">
        <button
          type="button"
          aria-expanded={!collapsed}
          className="-ml-1.5 flex items-center gap-2 rounded-sm px-1.5 py-0.5 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onToggle}
        >
          <ChevronRightIcon
            className={cn("size-3.5 text-subtle-foreground transition-transform", !collapsed && "rotate-90")}
            aria-hidden="true"
          />
          <StatusIcon status={status} aria-hidden="true" />
          <span className="text-small font-semibold">{label}</span>
          {query.data === undefined ? null : (
            <span className="text-caption text-subtle-foreground">
              {items.length}
              {query.hasNextPage ? "+" : ""}
            </span>
          )}
        </button>
        <Button
          size="icon-sm"
          variant="ghost"
          className="ml-auto size-6 opacity-0 group-hover/header:opacity-100 focus-visible:opacity-100 touch:opacity-100"
          aria-label={t.requirements.column.createIn(label)}
          onClick={onCreate}
        >
          <PlusIcon className="size-3.5" />
        </Button>
      </div>
      {collapsed ? null : (
        <>
          {query.isPending ? <RowSkeleton /> : null}
          {query.isError && query.data === undefined ? (
            <RegionError
              kind={classifyFailure(query.error).kind}
              message={t.requirements.column.loadFailed(label, classifyFailure(query.error).message)}
              busy={query.isFetching}
              onRetry={() => void query.refetch()}
            />
          ) : null}
          {query.isSuccess && items.length === 0 ? (
            <p className="m-0 border-b border-border px-5 py-2.5 text-caption text-subtle-foreground">{t.requirements.column.empty}</p>
          ) : null}
          {items.map((requirement) => (
            <ListRow
              key={requirement.id}
              requirement={requirement}
              selected={requirement.id === selectedId}
              showPriority={showPriority}
              onFocus={() => onSelect(requirement)}
              onClick={() => onOpen(requirement)}
            />
          ))}
          {query.hasNextPage ? (
            <div className="border-b border-border px-5 py-1.5">
              <Button variant="ghost" size="sm" loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
                {t.requirements.column.loadMore}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function ListRow({
  requirement,
  selected,
  showPriority,
  onFocus,
  onClick,
}: {
  requirement: RequirementListItemDto;
  selected: boolean;
  showPriority: boolean;
  onFocus(): void;
  onClick(): void;
}) {
  const t = useT();
  const changed = useRecentlyChanged(requirement.id);
  const code = requirementCode(requirement.number);
  return (
    <button
      type="button"
      data-requirement-id={requirement.id}
      data-requirement-number={requirement.number}
      data-testid="requirement-row"
      aria-label={`${code} ${requirement.title}`}
      aria-current={selected ? "true" : undefined}
      className={cn(
        "flex h-10 w-full items-center gap-3 border-b border-border bg-card px-5 text-left outline-none",
        "hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        selected && "bg-primary-soft hover:bg-primary-soft",
        changed && "animate-flash",
      )}
      onFocus={onFocus}
      onClick={onClick}
    >
      <span className="w-[72px] shrink-0 font-mono text-caption text-subtle-foreground">{code}</span>
      <span className="min-w-0 flex-1 truncate text-body font-medium">{requirement.title}</span>
      {showPriority ? (
        <span className="flex w-20 shrink-0 items-center gap-1.5 text-small">
          {requirement.priority == null ? (
            <span className="sr-only">{requirementPriorityLabel(null, t)}</span>
          ) : (
            <>
              <PriorityIcon priority={requirement.priority} aria-hidden="true" />
              <span className="truncate">{requirementPriorityLabel(requirement.priority, t)}</span>
            </>
          )}
        </span>
      ) : null}
      <span className="flex w-28 shrink-0 items-center gap-1.5 text-small">
        <UserAvatar user={requirement.assignee} />
        <span className={cn("truncate", requirement.assignee === null && "text-subtle-foreground")}>
          {requirement.assignee?.displayName ?? t.requirements.assignee.unassigned}
        </span>
        <DepartedMark projectId={requirement.projectId} userId={requirement.assignee?.id} />
      </span>
      <span className="w-28 shrink-0 font-mono text-caption text-subtle-foreground">
        {requirement.attachmentCount} · {requirement.commentCount} · {requirement.localSessionCount}
      </span>
      <time
        className="w-24 shrink-0 truncate text-right text-caption text-subtle-foreground"
        dateTime={requirement.updatedAt}
        title={formatDateTime(requirement.updatedAt)}
      >
        {formatRelativeTime(requirement.updatedAt)}
      </time>
    </button>
  );
}

/** 计数表头里的图标：占一个等宽字符的位置，图标本身居中溢出。 */
function CountIcon({ icon: Icon }: { icon: LucideIcon }) {
  return (
    <span className="inline-flex w-[1ch] justify-center align-[-2px]">
      <Icon className="size-3 shrink-0" />
    </span>
  );
}

function RowSkeleton() {
  return (
    <div className="flex h-10 items-center gap-3 border-b border-border px-5" aria-hidden="true">
      <Skeleton className="h-3 w-12" />
      <Skeleton className="h-3.5 w-2/5" />
    </div>
  );
}
