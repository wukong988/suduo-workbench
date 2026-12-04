import type { DelegationDto, ReviewDto, SessionRoundSummaryDto } from "@suduo/client-contracts";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDownIcon, InfoIcon, QuoteIcon, Share2Icon, TriangleAlertIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  SelectionToolbar,
  type SelectionSnapshot,
  type SelectionToolbarAction,
  type SelectionToolbarResolution,
} from "../../../components/SelectionToolbar.js";
import type { TimelineEntry, TimelineNotice } from "../../../event-projection/timeline.js";
import { useCarried, useCarrySource, useT } from "../../../i18n/provider.js";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { useLayoutTier } from "../../../ui/layout-tier.js";
import { buildTimelineRoundIndex, resolveSessionMessageSelection } from "../room-share-card.js";
import { TurnView, type TurnViewActions } from "./TurnView.js";
import { StreamUserEntry, type NoticeCardTarget, type NoticeStreamContext } from "./NoticeMessage.js";
import { DelegationCard, QueuedRow } from "./DelegationCard.js";
import { ReviewCard } from "./ReviewCard.js";
import { SharedDraftCard } from "./SharedDraftCard.js";

/**
 * 会话消息流（需求 §4.5）：按时间线渲染，内容最宽 760px 居中。
 * - 贴底跟随：在底部时新内容自动滚入；往上翻时不打扰，出现「有新内容」；
 * - 长会话（条目多于阈值）用虚拟列表，只渲染可见附近的条目；短会话整段渲染，避免测量抖动。
 */
const VIRTUALIZE_AFTER = 80;
const NEAR_BOTTOM_PX = 96;

export function ConversationStream({
  timeline,
  historyLoading,
  turnSlots,
  rounds = null,
  now,
  actions,
  empty,
  scrollCarryKey = null,
  leadAgentName = null,
  delegatedFromAgent = null,
}: {
  timeline: TimelineEntry[];
  historyLoading: boolean;
  turnSlots?: ReadonlyMap<string, ReactNode>;
  /** 服务端回合摘要（含 turnId）：把时间线上的回合对上服务端回合序号；缺失时按时间线先后退回。 */
  rounds?: readonly SessionRoundSummaryDto[] | null;
  now: number;
  actions: TurnViewActions;
  empty: ReactNode;
  /**
   * 切换语言时带过重建的滚动位置用的 key（i18n/carry.ts）。会话页与房间里的执行过程可能同时挂着，
   * 由调用方给出区分对象的 key（会话 id / 执行 id）；不给就不带。
   */
  scrollCarryKey?: string | null;
  /** 当前会话所属 Agent 显示名（验收提醒事件行用）。 */
  leadAgentName?: string | null;
  /** 委派子会话的发起方 Agent 名（「来自 <发起方>」气泡头用）。 */
  delegatedFromAgent?: string | null;
}) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // 读到一半往上翻着时切换语言（别的标签页改的）：重建后回到原来的位置，不跳到底部（i18n/carry.ts）。
  const carriedScroll = useCarried<{ atBottom: boolean; top: number }>(scrollCarryKey);
  const atBottom = useRef(carriedScroll?.atBottom ?? true);
  useCarrySource(scrollCarryKey, () => ({ atBottom: atBottom.current, top: scrollRef.current?.scrollTop ?? 0 }));
  useLayoutEffect(() => {
    if (carriedScroll === undefined || carriedScroll.atBottom || scrollRef.current === null) return;
    scrollRef.current.scrollTop = carriedScroll.top;
    // 只在挂载时回到原位；之后照常由滚动决定贴不贴底。
  }, []);
  const [showPill, setShowPill] = useState(false);
  const [scrolledUp, setScrolledUp] = useState(false);
  const virtual = timeline.length > VIRTUALIZE_AFTER;

  const virtualizer = useVirtualizer({
    count: virtual ? timeline.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => (timeline[index]?.kind === "turn" ? 240 : 72),
    getItemKey: (index) => timeline[index]?.id ?? index,
    overscan: 6,
  });

  const stickToBottom = useCallback(() => {
    const element = scrollRef.current;
    if (element === null) return;
    element.scrollTop = element.scrollHeight;
  }, []);

  // 内容变化（新条目、流式文字变长、步骤展开）时，在底部就继续贴底。
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (content === null || typeof ResizeObserver === "undefined") return undefined;
    // 只负责贴底；「有新内容」只看时间线本身有没有变化（自己展开步骤不算）。
    const observer = new ResizeObserver(() => {
      if (atBottom.current) stickToBottom();
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [stickToBottom]);

  useLayoutEffect(() => {
    if (atBottom.current) {
      if (virtual && timeline.length > 0) virtualizer.scrollToIndex(timeline.length - 1, { align: "end" });
      stickToBottom();
    }
  }, [timeline, virtual, virtualizer, stickToBottom]);

  // 「有新内容」只看内容指纹（条目数、最后一条的块数与文字量），不看数组引用：重渲染不等于有新内容。
  const fingerprint = timelineFingerprint(timeline);
  const seenFingerprint = useRef(fingerprint);
  useEffect(() => {
    if (seenFingerprint.current === fingerprint) return;
    seenFingerprint.current = fingerprint;
    setShowPill(!atBottom.current);
  }, [fingerprint]);

  const onScroll = () => {
    const element = scrollRef.current;
    if (element === null) return;
    atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < NEAR_BOTTOM_PX;
    if (atBottom.current) {
      setShowPill(false);
      setScrolledUp(false);
    } else if (phone) {
      setScrolledUp(true);
    }
  };

  // 这个会话现在有没有回合在跑：委派卡据此分「发起 Agent 正在验收」与「它没下结论就结束了」（主理与执行 4.16）。
  const leadRunning = timeline.some((entry) => entry.kind === "turn" && entry.turn.status === "running");

  const delegations = useMemo(() => {
    const map = new Map<string, DelegationDto>();
    for (const entry of timeline) {
      if (entry.kind === "delegation") map.set(entry.delegation.id, entry.delegation);
    }
    return map;
  }, [timeline]);

  const reviews = useMemo(() => {
    const map = new Map<string, ReviewDto>();
    for (const entry of timeline) {
      if (entry.kind === "review") map.set(entry.review.id, entry.review);
    }
    return map;
  }, [timeline]);

  const flashTimers = useRef<Map<HTMLElement, number>>(new Map());
  useEffect(() => {
    const timers = flashTimers.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const flashCard = useCallback((element: HTMLElement) => {
    element.scrollIntoView?.({ behavior: "smooth", block: "center" });
    const previous = flashTimers.current.get(element);
    if (previous !== undefined) window.clearTimeout(previous);
    element.dataset["flash"] = "false";
    void element.offsetWidth;
    element.dataset["flash"] = "true";
    const timer = window.setTimeout(() => {
      element.dataset["flash"] = "false";
      flashTimers.current.delete(element);
    }, 2_000);
    flashTimers.current.set(element, timer);
  }, []);

  const jumpToCard = useCallback(
    (target: NoticeCardTarget): boolean => {
      const targetIndex = timeline.findIndex(
        (entry) =>
          (target.kind === "delegation" && entry.kind === "delegation" && entry.delegation.id === target.id) ||
          (target.kind === "review" && entry.kind === "review" && entry.review.id === target.id),
      );
      if (targetIndex === -1) return false;
      atBottom.current = false;
      if (virtual) virtualizer.scrollToIndex(targetIndex, { align: "center" });
      const attr = target.kind === "delegation" ? "data-delegation-id" : "data-review-id";
      const findElement = (): HTMLElement | null => {
        const root = scrollRef.current ?? document;
        for (const candidate of root.querySelectorAll<HTMLElement>(`[${attr}]`)) {
          if (candidate.getAttribute(attr) === target.id) return candidate;
        }
        return null;
      };
      const immediate = findElement();
      if (immediate !== null) {
        flashCard(immediate);
        return true;
      }
      // 虚拟列表刚滚过去时等节点挂载后再高亮。
      let tries = 0;
      const retry = () => {
        const found = findElement();
        if (found !== null) {
          flashCard(found);
          return;
        }
        if (tries++ < 6) window.requestAnimationFrame(retry);
      };
      window.requestAnimationFrame(retry);
      return true;
    },
    [timeline, virtual, virtualizer, flashCard],
  );

  const noticeContext = useMemo<NoticeStreamContext>(
    () => ({
      delegations,
      reviews,
      leadAgentName,
      delegatedFromAgent,
      onJumpToCard: jumpToCard,
    }),
    [delegations, reviews, leadAgentName, delegatedFromAgent, jumpToCard],
  );

  const roundIndexes = useMemo(() => buildTimelineRoundIndex(timeline, rounds), [timeline, rounds]);
  const selectionEnabled = actions.onShareExcerpt !== undefined || actions.onQuoteToInput !== undefined;
  const resolveSelection = useCallback(
    (selection: SelectionSnapshot): SelectionToolbarResolution | null => {
      if (!selectionEnabled || contentRef.current === null) return null;
      const hit = resolveSessionMessageSelection(selection.range, contentRef.current);
      if (hit === null) return null;
      if (hit.kind === "multiple") return { notice: t.sessions.roomShareCard.selection.singleMessageOnly };
      const list: SelectionToolbarAction[] = [];
      if (actions.onShareExcerpt !== undefined) {
        list.push({
          id: "share-to-room",
          label: t.sessions.roomShareCard.selection.shareToRoom,
          icon: <Share2Icon className="size-3.5" aria-hidden="true" />,
          onSelect: (snapshot) =>
            actions.onShareExcerpt?.({ roundIndex: hit.roundIndex, role: hit.role, text: snapshot.text }),
        });
      }
      if (actions.onQuoteToInput !== undefined) {
        list.push({
          id: "quote-to-input",
          label: t.sessions.roomShareCard.selection.quoteToInput,
          icon: <QuoteIcon className="size-3.5" aria-hidden="true" />,
          onSelect: (snapshot) => actions.onQuoteToInput?.(snapshot.text, hit.roundIndex),
        });
      }
      return list.length === 0 ? null : { actions: list };
    },
    [actions, selectionEnabled, t],
  );

  const renderEntry = (entry: TimelineEntry) => {
    switch (entry.kind) {
      case "user":
        return (
          <StreamUserEntry
            message={entry.message}
            actions={actions}
            noticeContext={noticeContext}
            roundIndex={roundIndexes.byUserMessageId.get(entry.message.id)}
          />
        );
      case "turn": {
        const turnRoundIndex = roundIndexes.byTurnEntryId.get(entry.turn.id);
        return (
          <TurnView
            turn={entry.turn}
            slot={entry.turn.turnId === null ? undefined : turnSlots?.get(entry.turn.turnId)}
            now={now}
            actions={actions}
            noticeContext={noticeContext}
            {...(turnRoundIndex === undefined ? {} : { roundIndex: turnRoundIndex })}
            userRoundIndex={roundIndexes.byUserMessageId}
          />
        );
      }
      case "notice":
        return <NoticeRow notice={entry.notice} />;
      case "delegation":
        return <DelegationCard delegation={entry.delegation} leadRunning={leadRunning} />;
      case "review":
        return <ReviewCard review={entry.review} />;
      case "sharedDraft":
        return <SharedDraftCard draft={entry.draft} />;
      case "queued":
        return entry.state === "waiting" ? <QueuedRow itemId={entry.itemId} /> : null;
    }
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {selectionEnabled ? (
        <SelectionToolbar
          containerRef={contentRef}
          ariaLabel={t.sessions.roomShareCard.selection.toolbarLabel}
          resolve={resolveSelection}
        />
      ) : null}
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]"
        data-testid="conversation-stream"
      >
        <div ref={contentRef} className="mx-auto w-full max-w-[808px] px-6 pt-6 pb-4 max-md:px-3 max-md:pt-3 max-md:pb-3">
          {historyLoading ? (
            <p className="m-0 mb-4 flex items-center justify-center gap-2 text-caption text-subtle-foreground" role="status">
              <Spinner size="sm" />
              {t.conversation.stream.loadingHistory}
            </p>
          ) : null}
          {timeline.length === 0 && !historyLoading ? empty : null}
          {virtual ? (
            <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
              {virtualizer.getVirtualItems().map((item) => {
                const entry = timeline[item.index];
                if (entry === undefined) return null;
                return (
                  <div
                    key={item.key}
                    data-index={item.index}
                    ref={virtualizer.measureElement}
                    className="absolute top-0 left-0 w-full pb-6"
                    style={{ transform: `translateY(${item.start}px)` }}
                  >
                    {renderEntry(entry)}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-col gap-6">
              {timeline.map((entry) => (
                <div key={entry.id}>{renderEntry(entry)}</div>
              ))}
            </div>
          )}
        </div>
      </div>
      {phone ? (
        scrolledUp || showPill ? (
          <button
            type="button"
            data-testid="scroll-to-latest"
            className="absolute right-3 bottom-3 inline-flex min-h-10 items-center gap-1.5 rounded-full border border-border bg-popover px-3.5 text-small font-medium text-foreground shadow-2 outline-none active:bg-popover-hover focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => {
              atBottom.current = true;
              if (virtual && timeline.length > 0) virtualizer.scrollToIndex(timeline.length - 1, { align: "end" });
              stickToBottom();
              setShowPill(false);
              setScrolledUp(false);
            }}
          >
            <ArrowDownIcon className="size-4" aria-hidden="true" />
            {t.conversation.mobile.stream.backToLatest}
          </button>
        ) : null
      ) : showPill ? (
        <button
          type="button"
          className="absolute bottom-3 left-1/2 inline-flex h-7 -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-popover px-3 text-caption font-medium text-foreground shadow-2 outline-none hover:bg-popover-hover focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => {
            atBottom.current = true;
            if (virtual && timeline.length > 0) virtualizer.scrollToIndex(timeline.length - 1, { align: "end" });
            stickToBottom();
            setShowPill(false);
          }}
        >
          <ArrowDownIcon className="size-3.5" aria-hidden="true" />
          {t.conversation.stream.newContent}
        </button>
      ) : null}
    </div>
  );
}

function NoticeRow({ notice }: { notice: TimelineNotice }) {
  const Icon = notice.level === "info" ? InfoIcon : TriangleAlertIcon;
  return (
    <p
      className={cn(
        "m-0 flex items-start gap-2 rounded-md px-3 py-2 text-small",
        notice.level === "error" ? "bg-danger-soft text-foreground" : notice.level === "important" ? "bg-warning-soft text-foreground" : "text-muted-foreground",
      )}
      role={notice.level === "error" ? "alert" : "status"}
      data-testid="stream-notice"
      data-level={notice.level}
    >
      <Icon
        className={cn("mt-0.5 size-3.5 shrink-0", notice.level === "error" ? "text-danger" : notice.level === "important" ? "text-warning" : "text-subtle-foreground")}
        aria-hidden="true"
      />
      <span className="min-w-0 break-words">{notice.text}</span>
    </p>
  );
}

function timelineFingerprint(timeline: readonly TimelineEntry[]): string {
  const last = timeline.at(-1);
  if (last === undefined) return "0";
  // 委派卡片的状态会变，最后一项是它时把状态算进去（滚到底部的判断跟着变化）。
  if (last.kind === "delegation") return `${timeline.length}:${last.id}:${last.delegation.status}:${last.delegation.updatedAt}`;
  if (last.kind === "review") return `${timeline.length}:${last.id}:${last.review.status}:${last.review.updatedAt}`;
  if (last.kind === "sharedDraft") return `${timeline.length}:${last.id}:${last.draft.status}:${String(last.draft.updatedAt)}`;
  if (last.kind !== "turn") return `${timeline.length}:${last.id}`;
  let size = 0;
  for (const block of last.turn.blocks) {
    size += block.kind === "text" ? block.text.length : block.kind === "steps" ? block.steps.length * 1000 + block.steps.reduce((sum, step) => sum + step.output.length, 0) : 1;
  }
  return `${timeline.length}:${last.id}:${last.turn.blocks.length}:${size}:${last.turn.status}:${last.turn.error?.message ?? ""}`;
}
