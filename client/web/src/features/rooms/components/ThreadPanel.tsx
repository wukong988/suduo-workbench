import { useQueryClient } from "@tanstack/react-query";
import type { AgentRunSummaryDto, RoomDto, RoomMessageDto } from "@suduo/cloud-contracts";
import { ChevronLeftIcon, QuoteIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useCurrentPageChrome } from "../../../app/shell/mobile/page-chrome.js";
import { SelectionToolbar, type SelectionSnapshot, type SelectionToolbarResolution } from "../../../components/SelectionToolbar.js";
import { classifyFailure } from "../../../feedback/classify.js";
import { RegionError } from "../../../feedback/components/index.js";
import { useT } from "../../../i18n/provider.js";
import { useLayoutTier } from "../../../ui/layout-tier.js";
import { roomKeys } from "../keys.js";
import type { MessagesData } from "../model.js";
import { hidePending, usePendingMessages } from "../pending.js";
import { useThreadMessages } from "../queries.js";
import { AgentRunDetail } from "./AgentRunDetail.js";
import { MessageItem, PendingMessageItem } from "./MessageItem.js";
import { quoteMessageIntoDraft } from "./PhoneCardActions.js";
import { RoomComposer } from "./RoomComposer.js";
import { resolveRoomMessageSelection } from "./SendToSessionDialog.js";

/**
 * 右侧话题面板（需求 4.7 第二层，参照 Tutti 的话题面板）：
 * 原消息 → 每个任务一张状态卡（状态、用时、「查看详情」）→ 回复（含 Agent 的完整回答）→ 底部「回复话题」。
 * 回复先取最新一页，更早的点「加载更早的回复」往前翻（视线停在原来那条上）；原消息始终显示在最上面。
 * 「查看详情」在面板里换成运行详情（完整执行过程），可以返回话题。
 */
export function ThreadPanel({
  room,
  rootId,
  runId,
  meId,
  onClose,
  onOpenRun,
  onCloseRun,
  onSendToSession,
  onQuoteToSession,
}: {
  room: RoomDto;
  rootId: string;
  runId: string | null;
  meId: string | null;
  onClose(): void;
  onOpenRun(run: AgentRunSummaryDto): void;
  onCloseRun(): void;
  onSendToSession?(message: RoomMessageDto): void;
  onQuoteToSession?(message: RoomMessageDto, selectedText: string): void;
}) {
  const t = useT();
  const text = t.rooms.thread;
  const phone = useLayoutTier() === "phone";
  const hasMobileTopBar = useCurrentPageChrome() !== null;
  const queryClient = useQueryClient();
  const thread = useThreadMessages(room.id, rootId);
  const pending = usePendingMessages(room.id, rootId);
  // 话题还没取回来时，先用主消息流里的根消息顶上（不闪空白）。
  const cachedRoot = useMemo(
    () => queryClient.getQueryData<MessagesData>(roomKeys.messages(room.id))?.items.find((item) => item.id === rootId),
    [queryClient, room.id, rootId],
  );
  const items = thread.data?.items ?? [];
  const root: RoomMessageDto | undefined = items.find((item) => item.id === rootId) ?? cachedRoot;
  const replies = items.filter((item) => item.threadRootId === rootId);
  const shownPending = hidePending(pending, items);
  const hasOlder = thread.data?.hasMoreBefore === true;
  // 只取了一部分回复时，条数以根上的话题计数为准。
  const replyCount = Math.max(replies.length, root?.thread?.replyCount ?? 0);

  const scrollRef = useRef<HTMLDivElement>(null);
  const lastKey = `${replies.at(-1)?.id ?? ""}:${shownPending.length}`;
  useEffect(() => {
    const element = scrollRef.current;
    if (element !== null) element.scrollTop = element.scrollHeight;
  }, [lastKey]);

  // 更早的回复插在上面：按「离底部的距离」还原，视线停在原来那条上（同主消息流）。
  const anchor = useRef<number | null>(null);
  const firstReplyId = replies[0]?.id ?? null;
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element === null || anchor.current === null) return;
    element.scrollTop = element.scrollHeight - anchor.current;
    anchor.current = null;
  }, [firstReplyId]);
  const loadOlder = () => {
    const element = scrollRef.current;
    if (element !== null) anchor.current = element.scrollHeight - element.scrollTop;
    void thread.loadOlder();
  };

  const visibleMessages = useMemo(
    () => (root === undefined ? replies : [root, ...replies]),
    [root, replies],
  );
  const resolveSelection = useCallback(
    (selection: SelectionSnapshot): SelectionToolbarResolution | null => {
      if (onQuoteToSession === undefined || scrollRef.current === null) return null;
      const hit = resolveRoomMessageSelection(selection.range, scrollRef.current, visibleMessages);
      if (hit === null) return null;
      if (hit.kind === "multiple") return { notice: t.rooms.selection.singleMessageOnly };
      return {
        actions: [
          {
            id: "quote-to-session",
            label: t.rooms.selection.quoteToSession,
            icon: <QuoteIcon className="size-3.5" aria-hidden="true" />,
            onSelect: (snapshot) => onQuoteToSession(hit.message, snapshot.text),
          },
        ],
      };
    },
    [onQuoteToSession, t, visibleMessages],
  );
  const quoteToThreadComposer = useCallback(
    (message: RoomMessageDto) => {
      quoteMessageIntoDraft(message, rootId, t);
      document.querySelector<HTMLTextAreaElement>('[data-testid="thread-panel"] [data-testid="room-composer-input"]')?.focus();
    },
    [rootId, t],
  );

  return (
    <section
      className="flex h-full min-h-0 w-full flex-col bg-card max-md:bg-background"
      aria-label={text.title}
      data-testid="thread-panel"
      data-root-id={rootId}
    >
      {phone ? (
        hasMobileTopBar ? null : (
          <div className="flex h-12 shrink-0 items-center gap-1 border-b border-border bg-card pr-3 pl-1.5">
            <button
              type="button"
              className="inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-foreground outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={runId === null ? text.close : t.rooms.runDetail.back}
              data-testid="thread-mobile-back"
              onClick={runId === null ? onClose : onCloseRun}
            >
              <ChevronLeftIcon className="size-5" aria-hidden="true" />
            </button>
            <h2 className="m-0 flex-1 truncate text-section font-semibold text-foreground">
              {runId === null ? text.title : text.runTitle}
            </h2>
          </div>
        )
      ) : (
        <div className="flex h-[52px] shrink-0 items-center gap-2 border-b border-border pr-2 pl-4">
          <h2 className="m-0 flex-1 text-body font-semibold text-foreground">{runId === null ? text.title : text.runTitle}</h2>
          <button
            type="button"
            className="inline-flex size-7 items-center justify-center rounded-sm text-subtle-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={text.close}
            onClick={onClose}
          >
            <XIcon className="size-4" />
          </button>
        </div>
      )}
      {runId !== null ? (
        <div className="min-h-0 flex-1">
          <AgentRunDetail key={runId} runId={runId} onBack={onCloseRun} />
        </div>
      ) : (
        <>
          {onQuoteToSession === undefined ? null : (
            <SelectionToolbar
              containerRef={scrollRef}
              ariaLabel={t.rooms.selection.toolbarLabel}
              resolve={resolveSelection}
            />
          )}
          <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto py-2" data-testid="thread-messages">
            {thread.isPending && root === undefined ? (
              <div className="flex flex-col gap-3 p-4" aria-busy="true" aria-label={text.loading}>
                <Skeleton className="h-4 w-1/2" />
                <Skeleton className="h-12 w-full" />
              </div>
            ) : null}
            {thread.isError && root === undefined ? (
              <RegionError
                kind={classifyFailure(thread.error).kind}
                message={text.loadFailed(classifyFailure(thread.error).message)}
                busy={thread.isFetching}
                onRetry={() => void thread.refetch()}
              />
            ) : null}
            {root === undefined ? null : (
              <MessageItem
                message={root}
                compact={false}
                meId={meId}
                variant="thread"
                onOpenThread={() => undefined}
                onOpenRun={onOpenRun}
                onQuoteToComposer={quoteToThreadComposer}
                {...(onSendToSession === undefined ? {} : { onSendToSession })}
              />
            )}
            {root === undefined ? null : (
              <div className="flex items-center gap-3 px-5 py-2" aria-hidden="true">
                <span className="text-caption text-subtle-foreground">
                  {replyCount === 0 ? text.noReplies : text.replies(replyCount)}
                </span>
                <span className="h-px flex-1 bg-border" />
              </div>
            )}
            {thread.isError && root !== undefined ? (
              <p className="m-0 px-5 py-1 text-caption text-danger" role="alert">
                {text.repliesLoadFailed(classifyFailure(thread.error).message)}
              </p>
            ) : null}
            {hasOlder ? (
              <div className="flex justify-center py-1">
                <Button size="sm" variant="ghost" className="max-md:min-h-11" loading={thread.loadingOlder} onClick={loadOlder} data-testid="thread-load-older">
                  {text.loadOlder}
                </Button>
              </div>
            ) : null}
            {replies.map((reply) => (
              <MessageItem
                key={reply.id}
                message={reply}
                compact={false}
                meId={meId}
                variant="thread"
                onOpenThread={() => undefined}
                onOpenRun={onOpenRun}
                onQuoteToComposer={quoteToThreadComposer}
                {...(onSendToSession === undefined ? {} : { onSendToSession })}
              />
            ))}
            {shownPending.map((item) => (
              <PendingMessageItem key={item.clientId} pending={item} />
            ))}
          </div>
          <div className="shrink-0 border-t border-border px-3 pt-2 pb-3 max-md:border-t-0 max-md:px-0 max-md:pt-0 max-md:pb-0">
            <RoomComposer room={room} threadRootId={rootId} placeholder={text.composerPlaceholder} />
          </div>
        </>
      )}
    </section>
  );
}
