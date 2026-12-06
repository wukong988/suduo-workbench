import { useQuery } from "@tanstack/react-query";
import type { AgentRunSummaryDto, RoomDto, RoomMessageDto } from "@suduo/cloud-contracts";
import { MessagesSquareIcon } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { settingsQuery } from "../../../app/queries.js";
import { classifyFailure } from "../../../feedback/classify.js";
import { RegionError } from "../../../feedback/components/index.js";
import { useT } from "../../../i18n/provider.js";
import { useLayoutTier } from "../../../ui/layout-tier.js";
import { useMediaQuery } from "../../../ui/use-breakpoint.js";
import { EMPTY_MESSAGES } from "../model.js";
import { NO_PANEL, type RoomPanelState } from "../panel.js";
import { ChangeProposalsProvider } from "../proposals.js";
import { hidePending, usePendingMessages } from "../pending.js";
import { useRoomMessages } from "../queries.js";
import { useRoomReadMarker } from "../read-marker.js";
import { clamp, SIDE_DEFAULT_WIDTH, SIDE_MIN_WIDTH, sideLayout } from "../window/geometry.js";
import { readSideWidth, writeSideWidth } from "../window/prefs.js";
import { MessageStream } from "./MessageStream.js";
import { quoteMessageIntoDraft } from "./PhoneCardActions.js";
import { RoomComposer } from "./RoomComposer.js";
import { quoteToSessionPrefill, SendToSessionDialog, sendToSessionPrefill } from "./SendToSessionDialog.js";
import { ThreadPanel } from "./ThreadPanel.js";
import { MediaGallery } from "../../../components/media-viewer/gallery.js";

/**
 * 房间的对话区：消息流 + 输入框 + 右侧话题 / 运行详情。讨论页与悬浮窗口共用这一份（不含房间头部）。
 * 话题开在哪由调用方给（panel + onPanelChange）：讨论页写 URL，悬浮窗口放组件状态。
 * layout 只管右侧栏怎么摆：
 * - page：话题 400 / 运行详情 560 固定宽；屏幕窄于 1280 时浮在消息流上；
 * - window：窗口够宽在右侧分栏、分隔线可左右拖（宽度记在本浏览器），太窄就盖住整个窗口。
 * active=false（悬浮窗口收起）时不算「正在看」、不记已读。
 */
const SIDE_BY_SIDE_QUERY = "(min-width: 1280px)";

export function RoomSkeleton() {
  const t = useT();
  return (
    <div className="flex flex-1 flex-col" aria-busy="true" aria-label={t.rooms.opening}>
      <div className="flex h-[52px] items-center border-b border-border px-5">
        <Skeleton className="h-4 w-40" />
      </div>
      <div className="flex flex-1 flex-col justify-end gap-4 p-5">
        <Skeleton className="h-10 w-2/3" />
        <Skeleton className="h-10 w-1/2" />
        <Skeleton className="h-11 w-full" />
      </div>
    </div>
  );
}

export function RoomBody({
  room,
  panel,
  onPanelChange,
  layout = "page",
  active = true,
}: {
  room: RoomDto;
  panel: RoomPanelState;
  onPanelChange(next: RoomPanelState): void;
  layout?: "page" | "window";
  active?: boolean;
}) {
  const t = useT();
  const text = t.rooms.body;
  const settings = useQuery(settingsQuery).data;
  const meId = settings?.session?.user.id ?? null;
  const messages = useRoomMessages(room.id);
  const pending = usePendingMessages(room.id, null);
  const data = messages.data ?? EMPTY_MESSAGES;
  const shownPending = hidePending(pending, data.items);
  const onViewState = useRoomReadMarker(room.id, { lastReadSeq: room.viewer.lastReadSeq, enabled: room.viewer.joined, active });

  const openThread = useCallback((rootId: string) => onPanelChange({ thread: rootId, run: null }), [onPanelChange]);
  const openRun = useCallback((run: AgentRunSummaryDto) => onPanelChange({ thread: run.threadRootId, run: run.id }), [onPanelChange]);
  const [sendTarget, setSendTarget] = useState<{ mode: "send" | "quote"; prefill: string } | null>(null);
  const sendMessageToSession = useCallback(
    (message: RoomMessageDto) => setSendTarget({ mode: "send", prefill: sendToSessionPrefill(room, message, t) }),
    [room, t],
  );
  const quoteMessageToSession = useCallback(
    (message: RoomMessageDto, selectedText: string) =>
      setSendTarget({ mode: "quote", prefill: quoteToSessionPrefill(room, message, selectedText, t) }),
    [room, t],
  );
  const quoteToMainComposer = useCallback(
    (message: RoomMessageDto) => {
      quoteMessageIntoDraft(message, null, t);
      document.querySelector<HTMLTextAreaElement>('[data-testid="room-composer-input"]')?.focus();
    },
    [t],
  );
  const threadId = panel.thread;

  const thread =
    threadId === null ? null : (
      // 话题里的文件自成一个查看范围（需求：文件查看器 R2）。
      <MediaGallery>
      <ThreadPanel
        room={room}
        rootId={threadId}
        runId={panel.run}
        meId={meId}
        onClose={() => onPanelChange(NO_PANEL)}
        onOpenRun={openRun}
        onCloseRun={() => onPanelChange({ thread: threadId, run: null })}
        onSendToSession={sendMessageToSession}
        onQuoteToSession={quoteMessageToSession}
      />
      </MediaGallery>
    );

  const main = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {messages.isPending ? (
        <div className="flex flex-1 flex-col justify-end gap-4 p-5" aria-busy="true" aria-label={text.loadingMessages}>
          <Skeleton className="h-10 w-2/3" />
          <Skeleton className="h-10 w-1/2" />
        </div>
      ) : messages.isError && messages.data === undefined ? (
        <div className="flex flex-1 items-center justify-center">
          <RegionError
            kind={classifyFailure(messages.error).kind}
            message={text.messagesLoadFailed(classifyFailure(messages.error).message)}
            busy={messages.isFetching}
            onRetry={() => void messages.refetch()}
          />
        </div>
      ) : (
        // 房间主消息流里已加载的文件一起左右切换（需求：文件查看器 R2）。
        <MediaGallery>
        <MessageStream
          data={data}
          pending={shownPending}
          meId={meId}
          loadingOlder={messages.loadingOlder}
          onLoadOlder={() => void messages.loadOlder()}
          onOpenThread={openThread}
          onOpenRun={openRun}
          onSendToSession={sendMessageToSession}
          onQuoteToSession={quoteMessageToSession}
          onQuoteToComposer={quoteToMainComposer}
          onViewState={onViewState}
          empty={
            <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-16 text-center" data-testid="room-empty">
              <MessagesSquareIcon className="size-6 text-subtle-foreground" aria-hidden="true" />
              <p className="m-0 text-body font-semibold text-foreground">{text.emptyTitle}</p>
              <p className="m-0 max-w-[420px] text-small text-muted-foreground">{text.emptyDescription}</p>
            </div>
          }
        />
        </MediaGallery>
      )}
      <div className={cn("shrink-0 pt-1", layout === "window" ? "px-3 pb-3" : "px-5 pb-4 max-md:px-0 max-md:pt-0 max-md:pb-0")}>
        <RoomComposer
          room={room}
          threadRootId={null}
          placeholder={text.composerPlaceholder(room.name)}
          autoFocus
        />
      </div>
    </div>
  );

  // 外部讨论（X6）：消息流与话题面板共用一份改动提案（回答下面、任务卡下面各取自己的那几张）。
  return (
    <ChangeProposalsProvider room={room}>
      {layout === "window" ? <WindowSplit main={main} side={thread} /> : <PageSplit main={main} side={thread} wide={panel.run !== null} />}
      {sendTarget === null ? null : (
        <SendToSessionDialog
          room={room}
          mode={sendTarget.mode}
          prefill={sendTarget.prefill}
          onClose={() => setSendTarget(null)}
        />
      )}
    </ChangeProposalsProvider>
  );
}

/** 讨论页：右侧栏固定宽；平板浮在消息流上；手机全屏覆盖在房间上（技术设计 §5）。 */
function PageSplit({ main, side, wide }: { main: ReactNode; side: ReactNode; wide: boolean }) {
  const phone = useLayoutTier() === "phone";
  const sideBySide = useMediaQuery(SIDE_BY_SIDE_QUERY);
  if (phone) {
    return (
      <div className="relative flex min-h-0 flex-1">
        <div className="contents" inert={side !== null}>
          {main}
        </div>
        {side === null ? null : (
          <div
            className="absolute inset-0 z-20 flex min-h-0 w-full flex-col bg-card"
            data-mobile-fullscreen="true"
          >
            {side}
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="relative flex min-h-0 flex-1">
      {main}
      {side === null ? null : (
        <div
          className={cn(
            "flex min-h-0 shrink-0 flex-col border-l border-border bg-card",
            wide ? "w-[560px]" : "w-[400px]",
            sideBySide ? "relative" : "absolute inset-y-0 right-0 z-20 max-w-[calc(100%-48px)] shadow-dialog",
          )}
        >
          {side}
        </div>
      )}
    </div>
  );
}

const DIVIDER_KEY_STEP = 16;

/** 悬浮窗口：右侧分栏，分隔线可拖动 / 用 ←→ 调整；窗口太窄时右侧栏盖住整个窗口。 */
function WindowSplit({ main, side }: { main: ReactNode; side: ReactNode }) {
  const t = useT();
  const containerRef = useRef<HTMLDivElement>(null);
  const containerWidth = useElementWidth(containerRef);
  const [stored, setStored] = useState(() => readSideWidth() ?? SIDE_DEFAULT_WIDTH);
  const [dragWidth, setDragWidthState] = useState<number | null>(null);
  const dragWidthRef = useRef<number | null>(null);
  const drag = useRef<{ pointerId: number; x: number; width: number } | null>(null);
  const layout = sideLayout(dragWidth ?? stored, containerWidth);

  const setDragWidth = (width: number | null) => {
    dragWidthRef.current = width;
    setDragWidthState(width);
  };
  const commit = (width: number) => {
    setStored(width);
    writeSideWidth(width);
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || layout.mode !== "split") return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drag.current = { pointerId: event.pointerId, x: event.clientX, width: layout.width };
    setDragWidth(layout.width);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (start === null || start.pointerId !== event.pointerId) return;
    // 分隔线往左拖，右侧栏变宽。
    const next = sideLayout(start.width - (event.clientX - start.x), containerWidth);
    if (next.mode === "split") setDragWidth(next.width);
  };
  const onPointerEnd = () => {
    if (drag.current === null) return;
    drag.current = null;
    const width = dragWidthRef.current;
    setDragWidth(null);
    if (width !== null) commit(width);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (layout.mode !== "split") return;
    const delta = event.key === "ArrowLeft" ? DIVIDER_KEY_STEP : event.key === "ArrowRight" ? -DIVIDER_KEY_STEP : 0;
    if (delta === 0) return;
    event.preventDefault();
    commit(clamp(layout.width + delta, SIDE_MIN_WIDTH, layout.max));
  };

  return (
    <div ref={containerRef} className="relative flex min-h-0 flex-1">
      {/* 话题盖满窗口时，被盖住的消息流与输入框不能再被 Tab 到。 */}
      <div className="contents" inert={side !== null && layout.mode === "cover"}>
        {main}
      </div>
      {side === null ? null : layout.mode === "cover" ? (
        <div className="absolute inset-0 z-20 flex min-h-0 flex-col bg-card" data-testid="room-window-side" data-mode="cover">
          {side}
        </div>
      ) : (
        <>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t.rooms.body.resizeSide}
            aria-valuenow={Math.round(layout.width)}
            aria-valuemin={SIDE_MIN_WIDTH}
            aria-valuemax={Math.round(layout.max)}
            tabIndex={0}
            className={cn(
              "group relative z-10 -mr-px w-px shrink-0 cursor-col-resize touch-none bg-border outline-none",
              "before:absolute before:inset-y-0 before:-left-1 before:-right-1 before:content-['']",
              "hover:bg-primary focus-visible:bg-primary",
              dragWidth !== null && "bg-primary",
            )}
            data-testid="room-window-divider"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerEnd}
            onPointerCancel={onPointerEnd}
            onKeyDown={onKeyDown}
          />
          <div
            className="flex min-h-0 shrink-0 flex-col bg-card"
            style={{ width: layout.width }}
            data-testid="room-window-side"
            data-mode="split"
          >
            {side}
          </div>
        </>
      )}
    </div>
  );
}

/** 元素宽度：ResizeObserver 跟随窗口拉伸；量不到（测试环境）时为 0。 */
function useElementWidth(ref: { current: HTMLElement | null }): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) return undefined;
    setWidth(element.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry !== undefined) setWidth(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}
