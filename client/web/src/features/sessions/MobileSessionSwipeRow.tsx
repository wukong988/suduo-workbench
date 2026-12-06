import type { SessionListItemDto, SessionMarkDto } from "@suduo/client-contracts";
import {
  ArchiveIcon,
  MoreHorizontalIcon,
  PinIcon,
  PinOffIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import {
  BottomSheet,
  BottomSheetContent,
  BottomSheetHeader,
  BottomSheetTitle,
} from "@/components/ui/bottom-sheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { useT } from "../../i18n/provider.js";
import { formatRelativeTime } from "../../ui/format.js";
import type { SessionUiStatus } from "../../ui/session-status.js";
import { useLongPress } from "../../ui/use-long-press.js";
import { MarkBadges } from "./SessionMarkCard.js";
import { SessionStatusDot } from "./SessionStatusDot.js";
import { lastActivity, type SessionSource } from "./session-list.js";

/** 左滑超过此距离松手后吸附展开（技术设计 §三）。 */
export const SWIPE_OPEN_THRESHOLD = 64;
const SWIPE_ACTION_WIDTH = 68;
const LOCK_THRESHOLD_PX = 8;

/**
 * 手机端会话列表行（技术设计 §三、原型 05–07）：
 * - 行尾「…」常显（44×44 可点区），点击或长按 500ms（`useLongPress`）打开同一 `AdaptiveMenu`；
 * - 左滑露出「置顶」「归档」（指针事件 + translateX，阈值 64px，松手吸附，纵向滚动不误触发，同一时间只开一行）。
 */
export function MobileSessionSwipeRow({
  item,
  status,
  pending,
  active,
  subtitle,
  agentName,
  agentToneClass,
  agentInitialChar,
  isPinned,
  mark,
  showEnded,
  swipeOpen,
  onSwipeOpenChange,
  onOpen,
  onOpenMenu,
  onPin,
  pinLabel,
  onArchive,
  menu,
  renaming,
  renameInput,
  nested = false,
  details,
  searchHit,
}: {
  item: SessionListItemDto;
  status: SessionUiStatus;
  pending: number;
  active: boolean;
  subtitle: string;
  agentName: string;
  agentToneClass: string;
  agentInitialChar: string;
  isPinned: boolean;
  mark?: SessionMarkDto;
  showEnded: boolean;
  swipeOpen: boolean;
  onSwipeOpenChange(open: boolean): void;
  onOpen(): void;
  onOpenMenu(): void;
  onPin?: () => void;
  pinLabel?: string;
  onArchive(): void;
  menu: ReactNode;
  renaming: boolean;
  renameInput: ReactNode;
  /** 接着做 / 委派出来、排在父会话后面的会话：缩进一级（同电脑行）。 */
  nested?: boolean;
  /** 电脑行第二行上的其余信息（协作成员、接续来源、已不在项目、最后一句），手机放在第三行。 */
  details?: ReactNode;
  /** 搜索命中的是它折叠着的子会话时，行下面的直达条。 */
  searchHit?: ReactNode;
}) {
  const t = useT();
  const rowText = t.conversation.list.row;
  const maxReveal = (onPin !== undefined ? 2 : 1) * SWIPE_ACTION_WIDTH;

  const [dragOffset, setDragOffset] = useState<number | null>(null);
  const gestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    baseOffset: number;
    locked: "x" | "y" | null;
    moved: boolean;
  } | null>(null);
  const suppressClickUntil = useRef(0);

  const longPress = useLongPress({
    disabled: renaming,
    onLongPress: () => {
      if (swipeOpen) onSwipeOpenChange(false);
      suppressClickUntil.current = Date.now() + 350;
      onOpenMenu();
    },
  });

  const currentOffset = dragOffset ?? (swipeOpen ? -maxReveal : 0);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (renaming) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('[data-swipe-ignore="true"]') !== null) return;
    gestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      baseOffset: swipeOpen ? -maxReveal : 0,
      locked: null,
      moved: false,
    };
    longPress.onPointerDown(event);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    longPress.onPointerMove(event);
    const gesture = gestureRef.current;
    if (gesture === null || gesture.pointerId !== event.pointerId) return;
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    if (gesture.locked === null) {
      if (Math.abs(dx) < LOCK_THRESHOLD_PX && Math.abs(dy) < LOCK_THRESHOLD_PX) return;
      if (Math.abs(dx) > Math.abs(dy) * 1.2) {
        gesture.locked = "x";
        gesture.moved = true;
        try {
          event.currentTarget.setPointerCapture?.(event.pointerId);
        } catch {
          // jsdom 或部分浏览器不支持时忽略。
        }
      } else {
        gesture.locked = "y";
        return;
      }
    }
    if (gesture.locked !== "x") return;
    const clamped = Math.max(-maxReveal, Math.min(0, gesture.baseOffset + dx));
    setDragOffset(clamped);
  };

  const finishGesture = (event: ReactPointerEvent<HTMLDivElement>) => {
    longPress.onPointerUp(event);
    const gesture = gestureRef.current;
    if (gesture === null || gesture.pointerId !== event.pointerId) return;
    gestureRef.current = null;
    if (gesture.locked === "x") {
      const dx = event.clientX - gesture.startX;
      const finalOffset = Math.max(-maxReveal, Math.min(0, gesture.baseOffset + dx));
      const shouldOpen = -finalOffset >= SWIPE_OPEN_THRESHOLD;
      setDragOffset(null);
      onSwipeOpenChange(shouldOpen);
      suppressClickUntil.current = Date.now() + 300;
      try {
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // 忽略释放失败。
      }
      return;
    }
    setDragOffset(null);
  };

  const cancelGesture = (event: ReactPointerEvent<HTMLDivElement>) => {
    longPress.onPointerCancel(event);
    gestureRef.current = null;
    setDragOffset(null);
  };

  const title = item.title || t.conversation.untitled;
  // 一轮结束后还没看过（进行中看板与会话完成提醒 B5）：标题加粗、加一个点；正开着的不算。
  const unread = !active && item.readState?.unread === true;
  const unreadLabel = t.desk.list.unread;
  const statusChip = mobileStatusChip(item, status, pending, t);

  return (
    <li
      className={cn("relative overflow-hidden bg-card select-none", nested && "border-l-2 border-border pl-3")}
      data-testid="session-row"
      data-session-id={item.id}
      data-active={active ? "true" : "false"}
      data-swipe-open={swipeOpen ? "true" : "false"}
    >
      {/* 底层左滑快捷操作：置顶 / 归档 */}
      <div className="absolute inset-y-0 right-0 flex items-stretch" aria-hidden={!swipeOpen}>
        {onPin === undefined ? null : (
          <button
            type="button"
            tabIndex={swipeOpen ? 0 : -1}
            data-testid="session-swipe-pin"
            className="flex w-[68px] flex-col items-center justify-center gap-1 bg-primary-soft text-caption font-medium text-primary-text outline-none active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            onClick={() => {
              onSwipeOpenChange(false);
              onPin();
            }}
          >
            {isPinned ? <PinOffIcon className="size-4" aria-hidden="true" /> : <PinIcon className="size-4" aria-hidden="true" />}
            <span className="truncate px-1">{pinLabel ?? (isPinned ? rowText.unpin : rowText.pin)}</span>
          </button>
        )}
        <button
          type="button"
          tabIndex={swipeOpen ? 0 : -1}
          data-testid="session-swipe-archive"
          className="flex w-[68px] flex-col items-center justify-center gap-1 bg-warning-soft text-caption font-medium text-warning outline-none active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          onClick={() => {
            onSwipeOpenChange(false);
            onArchive();
          }}
        >
          <ArchiveIcon className="size-4" aria-hidden="true" />
          <span>{rowText.archive}</span>
        </button>
      </div>

      {/* 上层前景内容：跟随 translateX */}
      <div
        data-testid="session-swipe-content"
        className={cn(
          "relative flex min-h-[68px] items-center bg-card touch-pan-y",
          dragOffset === null && "transition-transform duration-150 ease-out",
          active && "bg-muted/60",
        )}
        style={{ transform: `translateX(${String(currentOffset)}px)` }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishGesture}
        onPointerCancel={cancelGesture}
        onContextMenu={longPress.onContextMenu}
      >
        {renaming ? (
          <div className="flex w-full items-center gap-2 px-3 py-2.5" data-swipe-ignore="true">
            {renameInput}
          </div>
        ) : (
          <>
            <button
              type="button"
              className="flex min-w-0 flex-1 flex-col gap-1.5 py-3 pr-1 pl-3.5 text-left outline-none active:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              aria-current={active ? "page" : undefined}
              onClick={() => {
                if (Date.now() < suppressClickUntil.current) return;
                if (swipeOpen) {
                  onSwipeOpenChange(false);
                  return;
                }
                onOpen();
              }}
            >
              <span className="flex w-full items-center gap-2">
                <SessionStatusDot status={status} />
                <span
                  className={cn("min-w-0 flex-1 truncate text-body text-foreground", unread ? "font-semibold" : "font-medium")}
                  data-testid="session-row-title"
                >
                  {title}
                </span>
                {unread ? <span className="size-2 shrink-0 rounded-full bg-primary" data-testid="session-row-unread" aria-label={unreadLabel} role="img" /> : null}
                {statusChip === null ? null : (
                  <span className={cn("shrink-0 rounded-xs px-1.5 py-0.5 text-caption font-medium", statusChip.tone)}>
                    {statusChip.label}
                  </span>
                )}
                <time
                  className="shrink-0 text-caption text-subtle-foreground"
                  dateTime={new Date(lastActivity(item)).toISOString()}
                >
                  {formatRelativeTime(lastActivity(item))}
                </time>
              </span>
              <span className="flex w-full items-center gap-1.5 pl-5 text-caption text-subtle-foreground">
                {agentName === "" ? null : (
                  <span
                    className={cn(
                      "inline-flex size-4.5 shrink-0 items-center justify-center rounded-full text-[10px] leading-none font-semibold",
                      agentToneClass,
                    )}
                    aria-hidden="true"
                  >
                    {agentInitialChar}
                  </span>
                )}
                {agentName === "" ? null : (
                  <span className="shrink-0 font-medium text-muted-foreground" data-testid="session-row-agent">
                    {agentName}
                  </span>
                )}
                {subtitle === "" ? null : (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="min-w-0 truncate">{subtitle}</span>
                  </>
                )}
                {isPinned ? <PinIcon className="size-3 shrink-0 text-primary-text" aria-hidden="true" /> : null}
                <MarkBadges mark={mark} showDone={showEnded} />
              </span>
              {details === undefined || details === null ? null : (
                <span className="flex w-full min-w-0 flex-wrap items-center gap-1.5 pl-5 text-caption text-subtle-foreground" data-testid="session-row-details">
                  {details}
                </span>
              )}
            </button>

            <div className="shrink-0 pr-1" data-swipe-ignore="true">
              {menu}
            </div>
          </>
        )}
      </div>
      {searchHit === undefined || searchHit === null ? null : <div data-swipe-ignore="true">{searchHit}</div>}
    </li>
  );
}

/** 手机列表行尾状态徽章：对齐原型 05（等你确认 N / 运行中 / 待验收 / 失败）。 */
function mobileStatusChip(
  item: SessionListItemDto,
  status: SessionUiStatus,
  pending: number,
  t: ReturnType<typeof useT>,
): { label: string; tone: string } | null {
  if (status === "approval") {
    return {
      label: pending > 0 ? t.conversation.list.row.awaitingApproval(pending) : t.conversation.list.row.awaitingApproval(0),
      tone: "bg-warning-soft text-warning",
    };
  }
  if (status === "running") {
    return { label: t.conversation.list.card.status.running, tone: "bg-primary-soft text-primary-text" };
  }
  if ((item.delegationSummary?.awaiting ?? 0) > 0) {
    return {
      label: t.sessions.delegation.awaiting(item.delegationSummary!.awaiting),
      tone: "bg-warning-soft text-warning",
    };
  }
  if (status === "error") {
    return { label: t.conversation.summary.outcome.failed, tone: "bg-danger-soft text-danger" };
  }
  return null;
}

/**
 * 手机端会话列表搜索与来源筛选底部面板（技术设计 §三、原型 05）。
 */
export function MobileSessionFilterSheet({
  open,
  onOpenChange,
  keyword,
  onKeywordChange,
  source,
  onSourceChange,
  larkAvailable,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  keyword: string;
  onKeywordChange(keyword: string): void;
  source: SessionSource;
  onSourceChange?: (source: SessionSource) => void;
  larkAvailable: boolean;
}) {
  const t = useT();
  const listText = t.conversation.list;
  const mobileText = t.conversation.mobile.list;
  const sourceOptions: Array<{ value: SessionSource; label: string }> = [
    { value: "all", label: listText.sources.all },
    { value: "general", label: listText.sources.general },
    ...(larkAvailable ? [{ value: "lark" as const, label: t.larkBoard.source.lark }] : []),
    { value: "suduo", label: t.larkBoard.source.suduo },
  ];

  return (
    <BottomSheet open={open} onOpenChange={onOpenChange}>
      <BottomSheetContent showCloseButton data-testid="mobile-session-filter-sheet">
        <BottomSheetHeader>
          <BottomSheetTitle>{mobileText.filterAndSearch}</BottomSheetTitle>
        </BottomSheetHeader>
        <div className="flex flex-col gap-4">
          <label className="relative flex items-center">
            <span className="sr-only">{listText.searchLabel}</span>
            <SearchIcon className="pointer-events-none absolute left-3 size-4 text-subtle-foreground" aria-hidden="true" />
            <Input
              className="h-11 pr-10 pl-9 text-[16px]"
              placeholder={listText.searchPlaceholder}
              value={keyword}
              data-testid="mobile-session-search"
              onChange={(event) => onKeywordChange(event.target.value)}
            />
            {keyword === "" ? null : (
              <button
                type="button"
                aria-label={listText.clearSearch}
                className="absolute right-1 inline-flex size-9 items-center justify-center rounded-sm text-subtle-foreground active:bg-muted"
                onClick={() => onKeywordChange("")}
              >
                <XIcon className="size-4" />
              </button>
            )}
          </label>

          {onSourceChange === undefined ? null : (
            <div className="flex flex-col gap-2">
              <span className="text-caption font-medium text-subtle-foreground">{listText.sourceLabel}</span>
              <div className="grid grid-cols-2 gap-2">
                {sourceOptions.map((option) => {
                  const active = source === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={active}
                      data-testid="mobile-session-source-option"
                      data-source={option.value}
                      onClick={() => onSourceChange(option.value)}
                      className={cn(
                        "flex min-h-11 items-center justify-center rounded-md border px-3 text-small font-medium transition-colors",
                        active
                          ? "border-primary bg-primary-soft text-primary-text"
                          : "border-border bg-card text-foreground active:bg-muted",
                      )}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {keyword !== "" || source !== "all" ? (
            <Button
              type="button"
              variant="secondary"
              className="h-11 w-full"
              onClick={() => {
                onKeywordChange("");
                onSourceChange?.("all");
              }}
            >
              {mobileText.activeFilterClear}
            </Button>
          ) : null}
        </div>
      </BottomSheetContent>
    </BottomSheet>
  );
}

/** 手机端常显行尾「…」按钮（44×44 点击热区）。 */
export function MobileRowMoreButton({
  label,
  buttonRef,
  onClick,
}: {
  label: string;
  buttonRef?: (node: HTMLButtonElement | null) => void;
  onClick?: () => void;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      aria-label={label}
      data-testid="mobile-session-row-more"
      onClick={onClick}
      className="inline-flex size-11 items-center justify-center rounded-sm text-muted-foreground outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
    >
      <MoreHorizontalIcon className="size-5" aria-hidden="true" />
    </button>
  );
}
