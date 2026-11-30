import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CornerUpLeftIcon } from "lucide-react";
import { api } from "../../api/client.js";
import { useT } from "../../i18n/provider.js";
import { Badge } from "@/components/ui/badge";
import type { SessionRouteSearch } from "./members-model.js";

/**
 * 子会话顶部条（主理与执行 4.15；主理会话成员栏 R5.5）：这是谁委派的子任务、任务类型、第几轮返工、回到总对话。
 * 委派在跑的时候每几秒看一眼（返工轮数、状态会变）。
 */
export function DelegatedBar({ sessionId, routeSearch }: { sessionId: string; routeSearch?: SessionRouteSearch }) {
  const t = useT();
  const text = t.acceptance.childBar;
  const query = useQuery({
    queryKey: ["delegated-by", sessionId],
    queryFn: () => api.delegatedBy(sessionId),
    refetchInterval: (state) => (state.state.data?.item?.delegation.status === "running" || state.state.data?.item?.delegation.status === "queued" ? 5_000 : false),
  });
  const item = query.data?.item ?? null;
  if (item === null) return null;
  const { delegation, parent } = item;
  const brief = delegation.brief ?? null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-muted px-5 py-1.5 text-caption text-muted-foreground" data-testid="delegated-bar">
      <Badge variant="primary">{text.tag}</Badge>
      {parent === null ? null : <span>{text.from(parent.agentName)}</span>}
      {brief === null || brief.taskType === "other" ? null : <span>{t.acceptance.taskType[brief.taskType]}</span>}
      {(delegation.reworkRounds ?? 0) > 0 ? <span className="font-medium text-primary-text">{text.round(delegation.reworkRounds)}</span> : null}
      {delegation.workspace?.mode === "isolated" ? (
        <span data-testid="delegated-workspace">
          <span className="font-mono">{text.isolated(delegation.workspace.branch ?? "")}</span>
          {delegation.workspace.present ? null : ` · ${text.stowed}`}
        </span>
      ) : null}
      <span className="min-w-0 flex-1 truncate text-subtle-foreground">{text.flow}</span>
      {parent === null ? null : (
        <Link
          to="/sessions/$sessionId"
          params={{ sessionId: parent.id }}
          {...(routeSearch === undefined ? {} : { search: routeSearch })}
          className="inline-flex shrink-0 items-center gap-1 text-primary-text hover:underline"
          data-testid="delegated-back"
          title={parent.title}
        >
          <CornerUpLeftIcon className="size-3" aria-hidden="true" />
          {text.back}
        </Link>
      )}
    </div>
  );
}
