import { useQuery } from "@tanstack/react-query";
import type { AgentRunSummaryDto, RoomMessageDto, UserSummaryDto } from "@suduo/cloud-contracts";
import { BotIcon, ChevronRightIcon, CopyIcon, MessageSquareReplyIcon, MoreHorizontalIcon, QuoteIcon, SendIcon } from "lucide-react";
import { memo, useMemo, useState, type ReactNode } from "react";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { avatarTone } from "@/components/ui/avatar";
import { useLayoutTier } from "../../../ui/layout-tier.js";
import { Markdown } from "../../../ui/markdown.js";
import { showMessage } from "../../../ui/message.js";
import { useLongPress } from "../../../ui/use-long-press.js";
import { useT } from "../../../i18n/provider.js";
import { UserAvatar } from "../../requirements/components/UserAvatar.js";
import { mentionHighlights, messageAuthorName, messagePreview, systemMessageText } from "../model.js";
import type { PendingRoomMessage } from "../pending.js";
import { agentsQuery, roomSessionSharesQuery } from "../queries.js";
import { ReplyProposals, RunProposals } from "./ChangeProposalCard.js";
import { quoteMessageIntoDraft } from "./PhoneCardActions.js";
import { RoomFiles } from "./RoomFile.js";
import { RoomShareCard } from "./RoomShareCard.js";
import { RunCard, RunStatusLine } from "./RunStatusLine.js";
import { formatClock, formatDateTime, formatRelativeTime } from "../../../ui/format.js";

/**
 * 一条房间消息（需求 4.3 / 十一）：头像 + 名字 + 时间；Agent 消息显示「<所有者> 的 Codex」与 Agent 标识；
 * Markdown 正文（@ 高亮）、文件、被 @ 的 Agent 状态行、「N 条回复 ›」与最近回复者。
 * variant=stream 用在主消息流；thread 用在话题面板（状态行换成状态卡，不显示回复入口）。
 */
export function AgentAvatar({ owner, size = "lg" }: { owner: UserSummaryDto; size?: "md" | "lg" }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full text-white",
        size === "lg" ? "size-7" : "size-5",
      )}
      style={{ backgroundColor: avatarTone(owner.displayName) }}
    >
      <BotIcon className={size === "lg" ? "size-4" : "size-3"} />
    </span>
  );
}

export const MessageItem = memo(function MessageItem({
  message,
  compact,
  meId,
  variant,
  onOpenThread,
  onOpenRun,
  onSendToSession,
  onQuoteToComposer,
}: {
  message: RoomMessageDto;
  /** 与上一条同一作者、相隔很近：省掉头像和名字。 */
  compact: boolean;
  meId: string | null;
  variant: "stream" | "thread";
  onOpenThread(rootId: string): void;
  onOpenRun(run: AgentRunSummaryDto): void;
  /** 把这条消息（或话题）发到我的会话（A2）；未传时不显示消息菜单。 */
  onSendToSession?(message: RoomMessageDto): void;
  /** 手机端消息菜单「引用到输入框」。 */
  onQuoteToComposer?(message: RoomMessageDto): void;
}) {
  const t = useT();
  const phone = useLayoutTier() === "phone";
  const [menuOpen, setMenuOpen] = useState(false);
  const longPress = useLongPress({
    onLongPress: () => setMenuOpen(true),
    disabled: !phone || message.authorKind === "system",
  });
  // @Agent / @会话的高亮按列表拼出写法：只有包含对应提及的消息才取列表（与输入框共用缓存）。
  const mentionsAgent = message.mentions.some((mention) => mention.kind === "agent");
  const mentionsSession = message.mentions.some((mention) => mention.kind === "session");
  const agents = useQuery({ ...agentsQuery, enabled: mentionsAgent }).data?.items;
  const sessionShares = useQuery({ ...roomSessionSharesQuery(message.roomId), enabled: mentionsSession }).data?.items;
  const highlights = useMemo(
    () => mentionHighlights(message.mentions, agents, sessionShares),
    [message.mentions, agents, sessionShares],
  );
  if (message.authorKind === "system") {
    return (
      <div className="px-5 py-1.5 text-center text-caption text-subtle-foreground max-md:px-4" data-testid="room-message" data-message-id={message.id} data-seq={message.seq} data-kind="system">
        {systemMessageText(message, t)}
      </div>
    );
  }
  const name = messageAuthorName(message, t);
  const time = formatClock(message.createdAt);
  const thread = message.thread;
  const hasActions = variant === "stream" || onSendToSession !== undefined;
  const hasBody = message.body.trim() !== "";

  if (phone) {
    const preview = messagePreview(message, t);
    const menuSubtitle = preview === "" ? name : t.rooms.requirementRooms.lastMessage(name, preview);
    const copyBody = () => {
      if (!hasBody) return;
      void navigator.clipboard
        .writeText(message.body)
        .then(() => showMessage(t.rooms.message.copied, "success"))
        .catch(() => showMessage(t.rooms.message.copyFailed, "warning"));
    };
    const quoteBody = () => {
      if (!hasBody) return;
      if (onQuoteToComposer !== undefined) {
        onQuoteToComposer(message);
      } else {
        quoteMessageIntoDraft(message, variant === "thread" ? (message.threadRootId ?? message.id) : null, t);
      }
    };
    return (
      <article
        className={cn(
          "relative mx-3 my-1.5 flex flex-col gap-2 rounded-lg border bg-card px-3 py-2.5 transition-colors",
          menuOpen ? "border-primary ring-1 ring-primary" : "border-border",
        )}
        aria-label={t.rooms.message.label(name, time)}
        data-testid="room-message"
        data-message-id={message.id}
        data-seq={message.seq}
        data-kind={message.authorKind}
        onPointerDown={(event) => {
          // 点按消息里的按钮或链接时不触发长按菜单；正文区域长按留给系统选字（选中后底部浮出「引用到会话」），
          // 菜单从卡片头部长按或右上「…」打开（手机端对等修复 F5）。
          if (
            event.target instanceof Element &&
            event.target.closest("button, a, input, textarea, [role='button'], [data-room-message-body]") !== null
          ) {
            return;
          }
          longPress.onPointerDown(event);
        }}
        onPointerMove={longPress.onPointerMove}
        onPointerUp={longPress.onPointerUp}
        onPointerCancel={longPress.onPointerCancel}
        onContextMenu={longPress.onContextMenu}
      >
        <div className="flex items-start gap-2.5">
          <div className="w-7 shrink-0 pt-0.5">
            {message.agent !== null ? <AgentAvatar owner={message.agent.owner} /> : <UserAvatar user={message.author} size="lg" />}
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <header className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-small font-semibold text-foreground">{name}</span>
              {message.agent === null ? null : <Badge variant="primary" className="h-4 shrink-0 px-1">Agent</Badge>}
              <span className="flex-1" />
              <time className="shrink-0 text-caption text-subtle-foreground" dateTime={message.createdAt} title={formatDateTime(message.createdAt)}>
                {time}
              </time>
              <AdaptiveMenu open={menuOpen} onOpenChange={setMenuOpen}>
                <AdaptiveMenuTrigger asChild>
                  <button
                    type="button"
                    className="-my-2 -mr-2 inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-subtle-foreground outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label={t.rooms.message.moreActions}
                    data-testid="room-message-menu"
                  >
                    <MoreHorizontalIcon className="size-4.5" aria-hidden="true" />
                  </button>
                </AdaptiveMenuTrigger>
                <AdaptiveMenuContent align="end" title={t.rooms.message.actionsTitle} subtitle={menuSubtitle}>
                  {variant === "stream" ? (
                    <AdaptiveMenuItem data-testid="room-message-reply" onSelect={() => onOpenThread(message.id)}>
                      <MessageSquareReplyIcon aria-hidden="true" />
                      {t.rooms.message.replyThread}
                    </AdaptiveMenuItem>
                  ) : null}
                  {onSendToSession === undefined ? null : (
                    <AdaptiveMenuItem data-testid="room-message-send-to-session" onSelect={() => onSendToSession(message)}>
                      <SendIcon aria-hidden="true" />
                      {t.rooms.message.sendToSession}
                    </AdaptiveMenuItem>
                  )}
                  {hasBody ? (
                    <AdaptiveMenuItem data-testid="room-message-quote" onSelect={quoteBody}>
                      <QuoteIcon aria-hidden="true" />
                      {t.rooms.message.quoteToComposer}
                    </AdaptiveMenuItem>
                  ) : null}
                  {hasBody ? (
                    <AdaptiveMenuItem data-testid="room-message-copy" onSelect={copyBody}>
                      <CopyIcon aria-hidden="true" />
                      {t.rooms.message.copyText}
                    </AdaptiveMenuItem>
                  ) : null}
                </AdaptiveMenuContent>
              </AdaptiveMenu>
            </header>
            {hasBody ? (
              <div className="min-w-0 text-body break-words text-foreground" data-room-message-body="" data-message-id={message.id}>
                <Markdown text={message.body} highlights={highlights} />
              </div>
            ) : null}
          </div>
        </div>
        {message.shareCard == null ? null : (
          <RoomShareCard card={message.shareCard} roomId={message.roomId} messageId={message.id} />
        )}
        <RoomFiles files={message.files} />
        {message.agent === null ? null : <ReplyProposals messageId={message.id} />}
        {variant === "stream"
          ? message.runs.map((run) => <RunStatusLine key={run.id} run={run} meId={meId} onOpen={() => onOpenThread(run.threadRootId)} />)
          : message.runs.length === 0
            ? null
            : (
                <div className="flex flex-col gap-1.5">
                  {message.runs.map((run) => (
                    <div key={run.id} className="flex flex-col">
                      <RunCard run={run} meId={meId} onViewDetail={() => onOpenRun(run)} />
                      <RunProposals run={run} />
                    </div>
                  ))}
                </div>
              )}
        {variant === "stream" && thread !== null && thread.replyCount > 0 ? (
          <ThreadSummary
            count={thread.replyCount}
            lastReplyAt={thread.lastReplyAt}
            repliers={thread.lastRepliers}
            onOpen={() => onOpenThread(message.id)}
          />
        ) : null}
      </article>
    );
  }

  return (
    <article
      className={cn("group/msg relative flex gap-3 px-5 hover:bg-muted/50 focus-within:bg-muted/50", compact ? "py-0.5" : "pt-2 pb-1")}
      aria-label={t.rooms.message.label(name, time)}
      data-testid="room-message"
      data-message-id={message.id}
      data-seq={message.seq}
      data-kind={message.authorKind}
    >
      <div className="w-7 shrink-0 pt-0.5">
        {compact ? null : message.agent !== null ? <AgentAvatar owner={message.agent.owner} /> : <UserAvatar user={message.author} size="lg" />}
      </div>
      <div className={cn("flex min-w-0 flex-1 flex-col", hasActions && "touch:pr-24")}>
        {compact ? null : (
          <header className="flex min-w-0 items-baseline gap-2">
            <span className="truncate text-small font-semibold text-foreground">{name}</span>
            {message.agent === null ? null : <Badge variant="primary" className="h-4 px-1">Agent</Badge>}
            <time className="shrink-0 text-caption text-subtle-foreground" dateTime={message.createdAt} title={formatDateTime(message.createdAt)}>
              {time}
            </time>
          </header>
        )}
        {message.body.trim() === "" ? null : (
          <div className="text-body text-foreground" data-room-message-body="" data-message-id={message.id}>
            <Markdown text={message.body} highlights={highlights} />
          </div>
        )}
        {message.shareCard == null ? null : (
          <RoomShareCard card={message.shareCard} roomId={message.roomId} messageId={message.id} />
        )}
        <RoomFiles files={message.files} />
        {/* 外部讨论（X6）：Agent 回答下面挂这次任务提出的改动提案。 */}
        {message.agent === null ? null : <ReplyProposals messageId={message.id} />}
        {variant === "stream"
          ? message.runs.map((run) => <RunStatusLine key={run.id} run={run} meId={meId} onOpen={() => onOpenThread(run.threadRootId)} />)
          : message.runs.length === 0
            ? null
            : (
                <div className="mt-1.5 flex flex-col gap-1.5">
                  {message.runs.map((run) => (
                    <div key={run.id} className="flex flex-col">
                      <RunCard run={run} meId={meId} onViewDetail={() => onOpenRun(run)} />
                      {/* 回答出来之前，改动提案挂在任务卡下面。 */}
                      <RunProposals run={run} />
                    </div>
                  ))}
                </div>
              )}
        {variant === "stream" && thread !== null && thread.replyCount > 0 ? (
          <ThreadSummary
            count={thread.replyCount}
            lastReplyAt={thread.lastReplyAt}
            repliers={thread.lastRepliers}
            onOpen={() => onOpenThread(message.id)}
          />
        ) : null}
      </div>
      {hasActions ? (
        <div
          className={cn(
            "absolute top-1 right-4 flex items-center gap-1 opacity-0 transition-opacity group-hover/msg:opacity-100 group-focus-within/msg:opacity-100 touch:opacity-100",
            menuOpen && "opacity-100",
          )}
        >
          {variant === "stream" ? (
            <button
              type="button"
              className="inline-flex h-7 items-center gap-1 rounded-sm border border-border bg-popover px-2 text-caption text-muted-foreground shadow-1 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={t.rooms.message.replyLabel(name)}
              onClick={() => onOpenThread(message.id)}
            >
              <MessageSquareReplyIcon className="size-3.5" aria-hidden="true" />
              {t.rooms.message.reply}
            </button>
          ) : null}
          {onSendToSession === undefined ? null : (
            <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="inline-flex size-7 items-center justify-center rounded-sm border border-border bg-popover text-muted-foreground shadow-1 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label={t.rooms.message.moreActions}
                  data-testid="room-message-menu"
                >
                  <MoreHorizontalIcon className="size-3.5" aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  data-testid="room-message-send-to-session"
                  onSelect={() => onSendToSession(message)}
                >
                  <SendIcon className="size-3.5" aria-hidden="true" />
                  {t.rooms.message.sendToSession}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      ) : null}
    </article>
  );
});

function ThreadSummary({
  count,
  lastReplyAt,
  repliers,
  onOpen,
}: {
  count: number;
  lastReplyAt: string | null;
  repliers: readonly UserSummaryDto[];
  onOpen(): void;
}) {
  const t = useT();
  return (
    <button
      type="button"
      className="mt-1 inline-flex h-7 max-w-full items-center gap-2 self-start rounded-sm px-1.5 text-caption outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring max-md:mt-0 max-md:min-h-11 max-md:px-2"
      onClick={onOpen}
      data-testid="thread-summary"
    >
      <span className="flex -space-x-1" aria-hidden="true">
        {repliers.slice(0, 3).map((user) => (
          <UserAvatar key={user.id} user={user} size="md" className="ring-2 ring-card" />
        ))}
      </span>
      <span className="font-medium text-primary-text">{t.rooms.thread.replies(count)}</span>
      {lastReplyAt === null ? null : (
        <span className="truncate text-subtle-foreground">{t.rooms.thread.lastReply(formatRelativeTime(lastReplyAt))}</span>
      )}
      <ChevronRightIcon className="size-3 shrink-0 text-subtle-foreground" aria-hidden="true" />
    </button>
  );
}

/** 发送中的占位：先本地显示（灰），服务端返回后被正式消息替换。 */
export function PendingMessageItem({ pending }: { pending: PendingRoomMessage }) {
  const t = useT();
  const name = pending.author?.displayName ?? t.rooms.message.me;
  return (
    <article
      className="flex gap-3 px-5 pt-2 pb-1 opacity-60 max-md:mx-3 max-md:my-1.5 max-md:rounded-lg max-md:border max-md:border-border max-md:bg-card max-md:px-3 max-md:py-2.5"
      aria-busy="true"
      aria-label={t.rooms.message.pendingLabel(name)}
      data-testid="room-message-pending"
      data-client-id={pending.clientId}
    >
      <div className="w-7 shrink-0 pt-0.5">
        <UserAvatar user={pending.author} size="lg" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-baseline gap-2">
          <span className="text-small font-semibold text-foreground">{name}</span>
          <span className="inline-flex items-center gap-1 text-caption text-subtle-foreground">
            <Spinner size="sm" />
            {t.rooms.message.sending}
          </span>
        </header>
        {pending.body === "" ? null : <div className="text-body whitespace-pre-wrap text-foreground">{pending.body}</div>}
        {pending.files.length === 0 ? null : (
          <p className="m-0 mt-1 text-caption text-subtle-foreground">{t.rooms.message.attachedFiles(pending.files.length)}</p>
        )}
      </div>
    </article>
  );
}

export function DaySeparator({ label }: { label: ReactNode }) {
  return (
    <div className="flex items-center gap-3 px-5 py-2" role="separator" aria-label={typeof label === "string" ? label : undefined}>
      <span className="h-px flex-1 bg-border" aria-hidden="true" />
      <span className="text-caption font-medium text-subtle-foreground">{label}</span>
      <span className="h-px flex-1 bg-border" aria-hidden="true" />
    </div>
  );
}
