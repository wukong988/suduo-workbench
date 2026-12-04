import { agentKindName, type OpsAccountDto, type OpsUsageRecordDto } from "@suduo/cloud-contracts";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";
import { classifyFailure } from "../../feedback/classify.js";
import { RegionError } from "../../feedback/components/index.js";
import { useT } from "../../i18n/provider.js";
import { formatDateTime, formatDuration } from "../../ui/format.js";
import { projectMembersQuery } from "../project-members/queries.js";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { EnvironmentBadge, UsageStatusBadge } from "./badges.js";
import { opsUsageQuery } from "./queries.js";

/** 筛选里「全部」的取值（Radix Select 不收空串）。 */
const ALL = "__all__";

/**
 * 使用记录（团队运维账号 4.5、D7）：项目设置 › 运维账号 › 使用记录。管理员看本项目全部、可按账号与成员筛选；成员只看自己的
 * （云端过滤）。新的在前，游标翻页。每行：时间、成员、账号、动作（执行 / 查看密码 / 测试连接）、工具、语句或命令（可展开）、
 * 状态（成功 / 失败 / 被拒绝 / 未同意 / 进行中）、耗时、影响行数或退出码、会话标题。不含查询结果与命令输出（本来就不上报）。
 */
export function OpsUsageView({
  projectId,
  accounts,
  isAdmin,
  accountFilter,
  onAccountFilter,
}: {
  projectId: string;
  accounts: readonly OpsAccountDto[];
  isAdmin: boolean;
  accountFilter: string | null;
  onAccountFilter(accountId: string | null): void;
}) {
  const t = useT();
  const text = t.opsAccounts.usage;
  const [userFilter, setUserFilter] = useState<string | null>(null);
  const members = useQuery({ ...projectMembersQuery(projectId), enabled: isAdmin });
  const usage = useInfiniteQuery(
    opsUsageQuery(projectId, { ...(accountFilter === null ? {} : { accountId: accountFilter }), ...(isAdmin && userFilter !== null ? { userId: userFilter } : {}) }),
  );
  const people = members.data === undefined || members.data.legacy ? [] : members.data.items;
  const records = usage.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <section className="flex flex-col gap-3" data-testid="ops-usage-view" aria-label={t.opsAccounts.tab.viewUsage}>
      <div className="flex flex-wrap items-center gap-2">
        <Select value={accountFilter ?? ALL} onValueChange={(value) => onAccountFilter(value === ALL ? null : value)}>
          <SelectTrigger size="sm" className="w-52 max-md:min-h-11 max-md:w-full" aria-label={text.filterAccount} data-testid="ops-usage-filter-account">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>{text.allAccounts}</SelectItem>
            {accounts.map((account) => (
              <SelectItem key={account.id} value={account.id}>
                {account.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {isAdmin ? (
          <Select value={userFilter ?? ALL} onValueChange={(value) => setUserFilter(value === ALL ? null : value)}>
            <SelectTrigger size="sm" className="w-44 max-md:min-h-11 max-md:w-full" aria-label={text.filterUser} data-testid="ops-usage-filter-user">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{text.allUsers}</SelectItem>
              {people.map((person) => (
                <SelectItem key={person.userId} value={person.userId}>
                  {person.displayName}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <span className="text-caption text-subtle-foreground" data-testid="ops-usage-mine-only">{text.mineOnly}</span>
        )}
      </div>
      {usage.isPending ? (
        <p className="m-0 flex items-center gap-2 py-3 text-small text-subtle-foreground">
          <Spinner size="sm" />
          {text.loading}
        </p>
      ) : usage.isError ? (
        <RegionError
          kind={classifyFailure(usage.error).kind}
          message={text.loadFailed(classifyFailure(usage.error).message)}
          busy={usage.isFetching}
          onRetry={() => void usage.refetch()}
        />
      ) : records.length === 0 ? (
        <p className="m-0 py-3 text-small text-muted-foreground" data-testid="ops-usage-empty">{text.empty}</p>
      ) : (
        <ol className="m-0 flex list-none flex-col p-0">
          {records.map((record) => (
            <UsageRow key={record.id} record={record} />
          ))}
        </ol>
      )}
      {usage.hasNextPage ? (
        <div>
          <Button size="sm" variant="secondary" loading={usage.isFetchingNextPage} onClick={() => void usage.fetchNextPage()} data-testid="ops-usage-more">
            {text.more}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function UsageRow({ record }: { record: OpsUsageRecordDto }) {
  const t = useT();
  const text = t.opsAccounts.usage;
  const [expanded, setExpanded] = useState(false);
  const metrics = [
    record.durationMs === null ? null : record.durationMs < 1_000 ? text.durationMs(record.durationMs) : formatDuration(record.durationMs),
    record.affectedRows !== null ? text.affectedRows(record.affectedRows) : record.rowCount !== null ? text.rowCount(record.rowCount) : null,
    record.exitCode === null ? null : text.exitCode(record.exitCode),
  ].filter((part): part is string => part !== null);
  const tool = record.tool === null ? null : (text.tools[record.tool] ?? record.tool);
  const statement = record.statement ?? "";
  const expandable = statement !== "" || record.error !== null;
  return (
    <li
      className="flex flex-col gap-1 border-b border-border py-2 last:border-b-0"
      data-testid="ops-usage-row"
      data-usage-id={record.id}
      data-action={record.action}
      data-status={record.status}
      data-account-id={record.account.id}
      data-user-id={record.user.id}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-small">
        <time dateTime={record.createdAt} className="font-mono text-caption text-subtle-foreground">{formatDateTime(record.createdAt)}</time>
        <span className="font-medium text-foreground">{record.user.displayName}</span>
        <Badge variant="outline" data-testid="ops-usage-action">{text.actions[record.action]}</Badge>
        <span className="inline-flex min-w-0 items-center gap-1 text-foreground">
          <span className="truncate">{record.account.deleted ? text.deletedAccount(record.account.name) : record.account.name}</span>
          <EnvironmentBadge environment={record.account.environment} />
        </span>
        <UsageStatusBadge status={record.status} />
        {tool === null ? null : <span className="text-caption text-muted-foreground">{tool}</span>}
        {metrics.length === 0 ? null : <span className="text-caption text-subtle-foreground">{metrics.join(" · ")}</span>}
      </div>
      {expandable ? (
        <div className="flex items-start gap-1">
          <button
            type="button"
            className="mt-0.5 inline-flex shrink-0 items-center rounded-xs text-subtle-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            aria-expanded={expanded}
            aria-label={expanded ? text.collapse : text.expand}
            title={expanded ? text.collapse : text.expand}
            onClick={() => setExpanded((open) => !open)}
            data-testid="ops-usage-expand"
          >
            <ChevronRightIcon className={cn("size-3.5 transition-transform", expanded && "rotate-90")} aria-hidden="true" />
          </button>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            {statement === "" ? null : expanded ? (
              <pre className="m-0 max-h-60 overflow-auto rounded-sm bg-code-bg px-2 py-1.5 font-mono text-caption break-words whitespace-pre-wrap text-foreground" data-testid="ops-usage-statement">
                {statement}
              </pre>
            ) : (
              <code className="block truncate font-mono text-caption text-muted-foreground" data-testid="ops-usage-statement">
                {statement}
              </code>
            )}
            {record.error !== null && (expanded || statement === "") ? (
              <p className="m-0 text-caption break-words text-danger" data-testid="ops-usage-error">{text.error(record.error)}</p>
            ) : null}
          </div>
        </div>
      ) : null}
      {record.session === null ? null : (
        <p className="m-0 truncate text-caption text-subtle-foreground" data-testid="ops-usage-session" title={record.session.title}>
          {text.session(record.session.title, agentKindName(record.session.agent))}
        </p>
      )}
    </li>
  );
}
