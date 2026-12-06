import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { MessageSquareIcon } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { useT } from "../../../i18n/provider.js";
import { withoutFoldedChildren } from "../../sessions/session-list.js";
import { localSessionsQuery } from "../queries.js";
import { formatDateTime, formatRelativeTime } from "../../../ui/format.js";

/** Lark 的一行（需求看板接入 Lark X4）：按行 id 认，换表后旧表的行另按表认。 */
export interface LocalSessionsLarkRow {
  recordId: string;
  tableId?: string | undefined;
}

/** 这条需求（或 Lark 的一行）在本机的会话（速览与详情共用）。点击进入会话。 */
export function LocalSessions({
  projectId,
  requirementId,
  larkRow,
  limit,
}: {
  projectId: string;
  requirementId?: string;
  larkRow?: LocalSessionsLarkRow;
  limit?: number;
}) {
  const text = useT().requirementDetail.localSessions;
  const sessions = useQuery(localSessionsQuery(projectId));
  if (sessions.isPending) {
    return <Skeleton className="h-9 w-full" />;
  }
  if (sessions.isError) {
    return <p className="m-0 text-caption text-subtle-foreground">{text.loadFailed}</p>;
  }
  // 委派 / 评审子会话沿用上级的需求，收在发起会话里，不单独列（成员栏二期 R7.5）。
  const items = withoutFoldedChildren(sessions.data, (item) => item.session)
    .filter((item) =>
      larkRow !== undefined
        ? item.externalItem != null && item.externalItem.recordId === larkRow.recordId && (larkRow.tableId === undefined || item.externalItem.tableId === larkRow.tableId)
        : item.requirement?.remoteRequirementId === requirementId,
    )
    .sort((a, b) => activity(b.session) - activity(a.session));
  if (items.length === 0) {
    return <p className="m-0 text-caption text-subtle-foreground">{text.empty}</p>;
  }
  const shown = limit === undefined ? items : items.slice(0, limit);
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0">
      {shown.map(({ session }) => (
        <li key={session.id}>
          <Link
            to="/sessions/$sessionId"
            params={{ sessionId: session.id }}
            className="flex h-9 items-center gap-2.5 rounded-sm bg-muted px-2.5 text-small text-foreground no-underline outline-none hover:bg-muted-strong focus-visible:ring-2 focus-visible:ring-ring"
          >
            <MessageSquareIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{session.title || text.untitled}</span>
            <time className="shrink-0 text-caption text-subtle-foreground" title={formatDateTime(activity(session))}>
              {formatRelativeTime(activity(session))}
            </time>
          </Link>
        </li>
      ))}
      {shown.length < items.length ? (
        <li className="text-caption text-subtle-foreground">{text.more(items.length - shown.length)}</li>
      ) : null}
    </ul>
  );
}

function activity(session: { lastActivityAt: number | null; updatedAt: number }): number {
  return session.lastActivityAt ?? session.updatedAt;
}
