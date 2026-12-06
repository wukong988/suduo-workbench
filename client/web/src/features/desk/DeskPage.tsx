import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { DeskItemDto, ListDeskResponse, SessionMarkDto } from "@suduo/client-contracts";
import { BellIcon, CheckCheckIcon, CircleStopIcon, MoreHorizontalIcon, StickyNoteIcon, XIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../../api/client.js";
import { useCurrentProject } from "../../app/project-context.js";
import { usePageChrome } from "../../app/shell/mobile/page-chrome.js";
import { reportFailure } from "../../feedback/report.js";
import { InlineError } from "../../feedback/components/index.js";
import type { Messages } from "../../i18n/messages/index.js";
import { useT } from "../../i18n/provider.js";
import { formatRelativeTime } from "../../ui/format.js";
import { showMessage } from "../../ui/message.js";
import { sessionUiStatus } from "../../ui/session-status.js";
import { usePersistentChoice, usePersistentState } from "../../ui/use-persistent-state.js";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { AdaptiveMenu, AdaptiveMenuContent, AdaptiveMenuItem, AdaptiveMenuTrigger } from "@/components/ui/adaptive-menu";
import { cn } from "@/lib/utils";
import { readNotifyPermission, useNotifyState } from "../settings/notify-preference.js";
import { SessionStatusDot } from "../sessions/SessionStatusDot.js";
import { MarkCard, SessionCardContent, type MarkCardHandle } from "../sessions/SessionMarkCard.js";
import { useSessionMarks } from "../sessions/session-marks.js";
import { formatElapsed } from "../sessions/stream/describe.js";
import { deskKeys, useDesk } from "./DeskProvider.js";
import { DESK_COLUMNS, filterByProject, groupDesk, lastActivityOf, type DeskColumn } from "./model.js";

/** 「今天看过」一列默认只放这么多张，再多点「还有 n 个」展开。 */
const SEEN_TODAY_LIMIT = 8;
const NOTIFY_HINT_DISMISSED_KEY = "suduo.desk.notifyHintDismissed";

/**
 * 「进行中」看板（进行中看板与会话完成提醒 §4.3）：所有项目里正在做的会话分四列——需要我、在跑、完成没看、今天看过。
 * 数据来自外壳上的 DeskProvider（一条实时流）；这里只负责分列、过滤与卡片上的操作。
 */
export function DeskPage() {
  const t = useT();
  const text = t.desk;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { project } = useCurrentProject();
  const [scope, setScope] = usePersistentChoice<"all" | "current">("suduo.desk.scope", ["all", "current"], "all");
  const desk = useDesk();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  const visible = useMemo(
    () => (desk.items === undefined ? undefined : filterByProject(desk.items, scope === "current" ? (project?.id ?? null) : null)),
    [desk.items, scope, project?.id],
  );
  // 分列按分钟级的「今天」算，不跟着每秒的计时重排。
  const minute = Math.floor(now / 60_000);
  const columns = useMemo(() => (visible === undefined ? undefined : groupDesk(visible, minute * 60_000)), [visible, minute]);

  const nameOf = (mark: SessionMarkDto) =>
    mark.kind === "session" ? (desk.items?.find((item) => item.session.id === mark.targetId)?.session.title ?? null) : null;
  const { marks, update: updateMark } = useSessionMarks(nameOf);

  usePageChrome({ title: text.page.title });

  const markAllRead = async () => {
    try {
      const { sessionIds } = await api.markAllSessionsSeen();
      setReadLocally(queryClient, new Set(sessionIds), false);
      showMessage(text.page.markAllReadDone(sessionIds.length), "success");
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.page.markAllReadFailed });
    }
  };

  const counts = columns === undefined ? null : { running: columns.running.length, needs: columns.needs_me.length, unread: columns.unread.length };
  const total = columns === undefined ? 0 : DESK_COLUMNS.reduce((sum, column) => sum + columns[column].length, 0);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-testid="desk-page">
      <div className="flex w-full flex-col gap-4 px-6 py-5 max-md:gap-3 max-md:px-4 max-md:py-3">
        <header className="flex flex-wrap items-end gap-3">
          <div className="min-w-0 flex-1 max-md:hidden">
            <h1 className="m-0 text-page font-semibold text-foreground">{text.page.title}</h1>
            <p className="m-0 mt-1 text-small text-muted-foreground">
              {counts === null ? text.page.description : text.page.summary(counts.running, counts.needs, counts.unread)}
            </p>
          </div>
          <SegmentedControl
            size="sm"
            aria-label={text.page.scopeLabel}
            value={scope}
            onValueChange={setScope}
            options={[
              { value: "all", label: text.page.scopeAll },
              { value: "current", label: project?.name ?? text.page.scopeAll },
            ]}
            data-testid="desk-scope"
          />
          <Button size="sm" variant="ghost" data-testid="desk-mark-all-read" disabled={(counts?.unread ?? 0) === 0} onClick={() => void markAllRead()}>
            <CheckCheckIcon />
            {text.page.markAllRead}
          </Button>
        </header>

        <NotifyHint text={text} onEnable={() => void navigate({ to: "/settings/$section", params: { section: "notifications" } })} />

        {desk.live || desk.items === undefined ? null : (
          <p className="m-0 text-caption text-subtle-foreground" role="status" data-testid="desk-offline">
            {text.page.offline}
          </p>
        )}

        {desk.isError ? (
          <div className="flex flex-col items-start gap-2" data-testid="desk-load-failed">
            <InlineError kind="unknown">{text.page.loadFailed}</InlineError>
            <Button size="sm" variant="outline" onClick={desk.refetch}>
              {text.page.retry}
            </Button>
          </div>
        ) : columns === undefined ? (
          <div className="grid gap-3 min-[1100px]:grid-cols-4">
            {DESK_COLUMNS.map((column) => (
              <Skeleton key={column} className="h-40" />
            ))}
          </div>
        ) : total === 0 ? (
          <div className="flex flex-col items-center gap-2 px-4 py-16 text-center" data-testid="desk-empty">
            <p className="m-0 text-small font-medium text-foreground">{text.page.empty.title}</p>
            <p className="m-0 text-caption text-subtle-foreground">{text.page.empty.body}</p>
            <Button size="sm" variant="outline" className="mt-2" onClick={() => void navigate({ to: "/sessions" })}>
              {text.page.empty.action}
            </Button>
          </div>
        ) : (
          <div className="grid items-start gap-3 min-[1100px]:grid-cols-4">
            {DESK_COLUMNS.map((column) => (
              <DeskColumnView
                key={column}
                column={column}
                items={columns[column]}
                now={now}
                marks={marks}
                onUpdateMark={(item, change) => updateMark("session", item.session.id, change, item.session.title || text.card.untitled)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

type UpdateMark = (item: DeskItemDto, change: Parameters<ReturnType<typeof useSessionMarks>["update"]>[2]) => ReturnType<ReturnType<typeof useSessionMarks>["update"]>;

function DeskColumnView({
  column,
  items,
  now,
  marks,
  onUpdateMark,
}: {
  column: DeskColumn;
  items: DeskItemDto[];
  now: number;
  marks: ReadonlyMap<string, SessionMarkDto>;
  onUpdateMark: UpdateMark;
}) {
  const text = useT().desk;
  const [expanded, setExpanded] = useState(false);
  const limited = column === "seen_today" && !expanded && items.length > SEEN_TODAY_LIMIT;
  const shown = limited ? items.slice(0, SEEN_TODAY_LIMIT) : items;
  const label = text.columns[column];
  return (
    <section className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-background p-2" aria-label={text.column.countLabel(label, items.length)} data-testid="desk-column" data-column={column}>
      <h2 className="m-0 flex items-center gap-2 px-1 text-small font-semibold text-foreground">
        {label}
        <span className="rounded-xs bg-muted px-1.5 text-caption font-medium text-muted-foreground tabular-nums">{items.length}</span>
      </h2>
      {items.length === 0 ? <p className="m-0 px-1 py-2 text-caption text-subtle-foreground">{text.column.empty}</p> : null}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {shown.map((item) => (
          <DeskCard key={item.session.id} item={item} column={column} now={now} mark={marks.get(`session:${item.session.id}`)} onUpdateMark={onUpdateMark} />
        ))}
      </ul>
      {column === "seen_today" && items.length > SEEN_TODAY_LIMIT ? (
        <Button size="sm" variant="ghost" className="self-start" onClick={() => setExpanded(!expanded)} data-testid="desk-column-more">
          {expanded ? text.column.less : text.column.more(items.length - SEEN_TODAY_LIMIT)}
        </Button>
      ) : null}
    </section>
  );
}

function DeskCard({
  item,
  column,
  now,
  mark,
  onUpdateMark,
}: {
  item: DeskItemDto;
  column: DeskColumn;
  now: number;
  mark: SessionMarkDto | undefined;
  onUpdateMark: UpdateMark;
}) {
  const t = useT();
  const text = t.desk;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const session = item.session;
  const title = session.title || text.card.untitled;
  const unread = session.readState?.unread === true;
  // 备注以本机标记的最新值为准（在这里刚改过的马上就能看到），没读到时用看板里带的第一行。
  const note = mark === undefined ? item.mark.noteFirstLine : (mark.note?.split("\n")[0]?.trim() || null);
  const selfRunning = session.runStatus.running || (session.runStatus.backgroundTaskCount ?? 0) > 0;
  const status = sessionUiStatus(session, 0, 0, { ...session.runStatus, running: item.treeRunning });
  const open = () => void navigate({ to: "/sessions/$sessionId", params: { sessionId: session.id } });

  const stop = async () => {
    try {
      await api.interrupt(session.id);
    } catch (cause) {
      reportFailure(cause, { surface: "action", title: text.card.stopFailed });
    }
  };
  const setUnread = async (next: boolean) => {
    setReadLocally(queryClient, new Set([session.id]), next);
    try {
      await api.setSessionUnread(session.id, next);
    } catch (cause) {
      setReadLocally(queryClient, new Set([session.id]), !next);
      reportFailure(cause, { surface: "action", title: text.card.unreadFailed });
    }
  };

  const statusLine = (() => {
    if (column === "running" || (item.treeRunning && column !== "needs_me")) {
      const elapsed = formatElapsed(now - (item.treeRunningSince ?? now));
      return session.runStatus.running || !selfRunning ? text.card.running(session.runStatus.activity ?? null, elapsed) : text.card.backgroundOnly(elapsed);
    }
    const finishedAt = session.readState?.finishedAt ?? null;
    if (column === "unread" && finishedAt !== null) {
      const time = formatRelativeTime(finishedAt, new Date(now));
      return session.readState?.outcome === "failed" ? text.card.failed(time) : text.card.finished(time);
    }
    return text.card.activity(formatRelativeTime(lastActivityOf(item), new Date(now)));
  })();

  const renderCard = (handle: MarkCardHandle | null) => (
    <li
      className={cn(
        "group/card relative flex flex-col gap-1.5 rounded-md border border-border bg-card p-2.5 shadow-xs",
        unread && "border-primary/40",
      )}
      data-testid="desk-card"
      data-session-id={session.id}
      data-unread={unread ? "true" : undefined}
      {...handle?.anchorProps}
    >
      <div className="flex items-start gap-2 pr-6">
        <SessionStatusDot status={status} className="mt-0.5" />
        <button
          type="button"
          className={cn("min-w-0 flex-1 cursor-pointer text-left text-small break-words text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring", unread ? "font-semibold" : "font-medium")}
          onClick={open}
          data-testid="desk-card-open"
        >
          {title}
        </button>
        {unread ? (
          <span className="shrink-0 rounded-xs bg-primary/10 px-1 text-caption font-medium text-primary-text" data-testid="desk-card-unread">
            {text.card.unread}
          </span>
        ) : null}
      </div>
      <p className="m-0 truncate text-caption text-subtle-foreground">
        {[session.project.name, session.agent?.displayName ?? session.agentId].filter(Boolean).join(" · ")}
      </p>
      {item.needs.length > 0 ? (
        <div className="flex flex-col gap-1">
          {item.needs.slice(0, 2).map((need) => (
            <p key={need.id} className="m-0 line-clamp-2 text-caption text-foreground">
              <span className="mr-1 rounded-xs bg-warning/15 px-1 font-medium text-warning-foreground">{text.card.needs[need.kind]}</span>
              {need.summary}
            </p>
          ))}
          {item.needs.length > 2 ? <p className="m-0 text-caption text-subtle-foreground">{text.card.moreNeeds(item.needs.length - 2)}</p> : null}
        </div>
      ) : null}
      <p className="m-0 truncate text-caption text-muted-foreground">{statusLine}</p>
      {note === null ? null : (
        <p className="m-0 flex items-start gap-1 text-caption text-foreground" data-testid="desk-card-note">
          <StickyNoteIcon className="mt-0.5 size-3 shrink-0 text-subtle-foreground" aria-hidden="true" />
          <span className="line-clamp-2">{note}</span>
        </p>
      )}
      {selfRunning ? (
        <div className="flex">
          <Button size="sm" variant="ghost" onClick={() => void stop()} data-testid="desk-card-stop">
            <CircleStopIcon />
            {text.card.stop}
          </Button>
        </div>
      ) : null}
      <AdaptiveMenu modal={false}>
        <AdaptiveMenuTrigger asChild>
          <button
            ref={handle?.triggerRef}
            type="button"
            className="absolute top-2 right-2 inline-flex size-6 items-center justify-center rounded-sm text-subtle-foreground outline-none hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={text.card.actions}
            data-testid="desk-card-menu"
          >
            <MoreHorizontalIcon className="size-4" />
          </button>
        </AdaptiveMenuTrigger>
        <AdaptiveMenuContent align="end" className="w-44" title={title} {...handle?.menuContentProps}>
          <AdaptiveMenuItem onSelect={open}>{text.card.open}</AdaptiveMenuItem>
          <AdaptiveMenuItem onSelect={() => void setUnread(!unread)} data-testid="desk-card-toggle-read">
            {unread ? text.card.markRead : text.card.markUnread}
          </AdaptiveMenuItem>
          {handle === null ? null : (
            <AdaptiveMenuItem onSelect={handle.openFromMenu} data-testid="desk-card-note-edit">
              <StickyNoteIcon />
              {text.card.noteAndMark}
            </AdaptiveMenuItem>
          )}
        </AdaptiveMenuContent>
      </AdaptiveMenu>
    </li>
  );

  return (
    <MarkCard
      hoverEnabled={false}
      label={t.conversation.list.card.label(title)}
      content={(control) => (
        <SessionCardContent
          item={session}
          mark={mark}
          status={status}
          pending={session.runStatus.pendingApprovals}
          lastActivityAt={lastActivityOf(item)}
          parentLabel={null}
          groupName={null}
          onUpdate={(change) => onUpdateMark(item, change)}
          control={control}
        />
      )}
    >
      {renderCard}
    </MarkCard>
  );
}

/** 系统通知没开时提示一句（可以不再提示）。 */
function NotifyHint({ text, onEnable }: { text: Messages["desk"]; onEnable(): void }) {
  const notify = useNotifyState();
  const [dismissed, setDismissed] = usePersistentState(NOTIFY_HINT_DISMISSED_KEY, false);
  if (dismissed || notify.enabled || readNotifyPermission() === "unsupported") return null;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-small text-foreground" data-testid="desk-notify-hint">
      <BellIcon className="size-4 text-subtle-foreground" aria-hidden="true" />
      <span className="flex-1">{text.page.notifyHint.text}</span>
      <Button size="sm" variant="outline" onClick={onEnable}>
        {text.page.notifyHint.enable}
      </Button>
      <Button size="icon-sm" variant="ghost" aria-label={text.page.notifyHint.dismiss} onClick={() => setDismissed(true)}>
        <XIcon />
      </Button>
    </div>
  );
}

/** 先在本地改已读 / 没看（流里的更新随后到）。 */
function setReadLocally(queryClient: ReturnType<typeof useQueryClient>, ids: ReadonlySet<string>, unread: boolean): void {
  queryClient.setQueryData<ListDeskResponse>(deskKeys.all, (previous) =>
    previous === undefined
      ? previous
      : {
          items: previous.items.map((item) =>
            ids.has(item.session.id)
              ? { ...item, session: { ...item.session, readState: { ...(item.session.readState ?? { finishedAt: null, outcome: null }), unread } } }
              : item,
          ),
        },
  );
}
