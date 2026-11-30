import { Link } from "@tanstack/react-router";
import { ArrowLeftIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useT } from "../../i18n/provider.js";
import { agentAvatarAppearance, displayModelName, type SessionRouteSearch } from "./members-model.js";

/**
 * 空闲执行成员的空状态（主理会话成员栏 R5.6）：
 * 点开还没接过任务的执行 Agent 时，替代对话流展示头像、名字、模型、说明和「回到总对话」按钮。
 */
export function MemberEmptyState({
  agentId,
  agentName,
  modelKey,
  leadSessionId,
  routeSearch = {},
}: {
  agentId: string;
  agentName: string;
  modelKey: string | null;
  leadSessionId: string;
  routeSearch?: SessionRouteSearch;
}) {
  const t = useT();
  const text = t.collab.members;
  const avatar = agentAvatarAppearance(agentId, agentName);
  const model = displayModelName(modelKey);
  const meta = [model, text.workerStatus.idle, text.empty.role].filter((part): part is string => part !== null && part !== "").join(" · ");

  return (
    <div className="flex flex-1 items-start justify-center overflow-y-auto px-6 py-16" data-testid="member-empty-state" data-agent-id={agentId}>
      <div className="flex max-w-[420px] flex-col items-center gap-2.5 text-center">
        <span
          className={cn("inline-flex size-10 items-center justify-center rounded-md text-section font-semibold", avatar.className)}
          aria-hidden="true"
        >
          {avatar.letter}
        </span>
        <h2 className="m-0 mt-1 text-[15px] font-semibold text-foreground" data-testid="member-empty-title">
          {text.empty.title(agentName)}
        </h2>
        <span className="font-mono text-caption text-subtle-foreground" data-testid="member-empty-meta">
          {meta}
        </span>
        <p className="m-0 text-small leading-relaxed text-muted-foreground">
          {text.empty.description}
        </p>
        <Button asChild variant="secondary" size="sm" className="mt-1.5 text-primary-text">
          <Link
            to="/sessions/$sessionId"
            params={{ sessionId: leadSessionId }}
            search={routeSearch}
            data-testid="member-empty-back"
          >
            <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
            {text.empty.back}
          </Link>
        </Button>
      </div>
    </div>
  );
}
