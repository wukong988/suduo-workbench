import { QueryClientContext, useQuery, useQueryClient } from "@tanstack/react-query";
import { larkColumnEndKind, type SessionContextDto, type SessionExternalItemDto } from "@suduo/client-contracts";
import { formatExternalItemNumber } from "@suduo/cloud-contracts";
import { DownloadIcon, ExternalLinkIcon, FileTextIcon, Maximize2Icon, PaperclipIcon, RefreshCwIcon, RotateCwIcon } from "lucide-react";
import { useCallback, useContext, useEffect, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PriorityIcon } from "@/components/ui/priority-icon";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { api, type RequirementsAttachmentDto } from "../api/client.js";
import { settingsQuery } from "../app/queries.js";
import { classifyFailure } from "../feedback/classify.js";
import { RegionError } from "../feedback/components/index.js";
import { LarkOptionChip } from "../features/lark/board/LarkCard.js";
import { LarkBoardDisconnectedNotice, LarkRecordContent } from "../features/lark/board/LarkRecordContent.js";
import { LarkFailureState } from "../features/lark/board/LarkStates.js";
import { externalBoardConfigQuery, larkBoardKeys, larkRecordCommentsQuery, larkRecordQuery } from "../features/lark/board/queries.js";
import { larkKeys, useLarkConnection } from "../features/lark/connection.js";
import { LarkGate } from "../features/lark/LarkGate.js";
import { DepartedMark } from "../features/project-members/DepartedMark.js";
import { useCloudFeature } from "../features/requirements/cloud-features.js";
import { AssigneeMenu } from "../features/requirements/components/AssigneeMenu.js";
import { PriorityMenu } from "../features/requirements/components/PriorityMenu.js";
import { StatusMenu } from "../features/requirements/components/StatusMenu.js";
import { UserAvatar } from "../features/requirements/components/UserAvatar.js";
import {
  formatBytes,
  inlineUrl,
  newestFirst,
  previewKind,
  requirementCode,
} from "../features/requirements/format.js";
import { requirementKeys } from "../features/requirements/keys.js";
import { attachmentsQuery, useRequirement, useUpdateRequirement } from "../features/requirements/queries.js";
import { useReadMarker } from "../features/requirements/read-marker.js";
import { ActivityFeed, type ActivityFilter } from "../features/requirements/sections/ActivityFeed.js";
import { formatDateTime, formatRelativeTime } from "../ui/format.js";
import { Markdown } from "../ui/markdown.js";
import { requirementPriorityLabel } from "../ui/requirement-priority.js";
import { useT } from "../i18n/provider.js";
import { RelatedDocs } from "../features/project-knowledge/RelatedDocs.js";
import { sessionRequirementTarget } from "../features/project-knowledge/logic.js";

/** 外壳（会话列表）知道的关联需求。 */
export interface LinkedRequirement {
  id: string;
  number: number | null;
  title: string | null;
}

/** 会话上下文的三态（需求 R2：查不到 ≠ 没有）。 */
export type SessionContextState =
  | { status: "loading" }
  | { status: "ready"; value: SessionContextDto }
  | { status: "error"; message: string };

type LinkedRequirementContext = NonNullable<SessionContextDto["requirement"]>;

/** Lark 行的详情页地址（需求看板接入 Lark X4）：带上这一行所在的表（换表后旧表的行照样打得开）。 */
export function larkRecordHref(remoteProjectId: string, item: Pick<SessionExternalItemDto, "recordId" | "baseToken" | "tableId">): string {
  const query = new URLSearchParams({ base: item.baseToken, table: item.tableId });
  return `/p/${encodeURIComponent(remoteProjectId)}/requirements/lark/${encodeURIComponent(item.recordId)}?${query.toString()}`;
}

/** 需求详情页地址：`/p/<远程项目>/requirements/<编号>`；没有编号时用需求 ID（路由同样认）。 */
export function requirementPageHref(context: SessionContextDto): string | null {
  const requirement = context.requirement;
  if (requirement === null || context.remoteProjectId === null) return null;
  const ref = requirement.number ?? requirement.remoteRequirementId;
  return `/p/${encodeURIComponent(context.remoteProjectId)}/requirements/${encodeURIComponent(String(ref))}`;
}

/** 从 Lark 行开的会话挂的那一行（连同远程项目）；不是时为 null。 */
function linkedLarkRow(context: SessionContextDto): { item: SessionExternalItemDto; remoteProjectId: string } | null {
  return context.kind === "external" && context.externalItem != null && context.remoteProjectId !== null
    ? { item: context.externalItem, remoteProjectId: context.remoteProjectId }
    : null;
}

/** 会话关联了 SuDuo 需求或 Lark 行（「需求」标签有内容可看）；项目会话、不属于项目的会话为 false。 */
export function hasLinkedItem(context: SessionContextDto): boolean {
  return linkedLarkRow(context) !== null || context.requirement !== null;
}

/**
 * 会话右栏「需求」标签（会话右栏需求完整内容）：关联的 SuDuo 需求或 Lark 行的完整内容，边聊边看，不用切到需求页。
 * - SuDuo 需求：编号与状态、开工时与现在的版本、负责人 / 优先级（与速览同款下拉，可改）、描述全文、附件、活动与评论（同需求页的时间线，不带评论框）；
 * - Lark 行：短代号、分列，内容与 Lark 行详情同一套（对应字段、分段全文、链接、Lark 评论、SuDuo 动态）；读不到时显示开会话时记下的标题与原因。
 * 与看板共用查询：看板的实时推送到了这里跟着变；头部 ↻ 重读（Lark 里直接改的没有推送），⤢ 去需求页 / 行详情。
 * 任何一项查不到都说「查不到：原因」并给重试，不显示成「没有」（R2）。
 * 会话页的部分外壳与测试不包 QueryClientProvider：没有时只显示会话记下的编号、标题与打开入口（同 LarkComments 的做法）。
 */
export function RequirementMaterials({
  context,
  onRetryContext,
  onNavigate,
  onOpenDoc,
  onWrapUp,
}: {
  context: SessionContextState;
  onRetryContext(): void;
  /** 站内跳转（会话画布不依赖路由上下文）。 */
  onNavigate(path: string): void;
  /** 打开「相关文档」里的一篇（收绝对路径，交给会话的文件预览）；不给时用自带的只读预览。 */
  onOpenDoc?: (path: string) => void;
  /** 交付收尾（K2-4）：替人给这个会话的 Agent 发一条预置的话。不给时不放入口（子会话、评审、试做）。 */
  onWrapUp?: (() => void) | undefined;
}) {
  const t = useT();
  const text = t.workbench.requirement;
  const queryClient = useContext(QueryClientContext);
  if (context.status === "loading") {
    return (
      <div className="flex flex-col items-center gap-2 py-10 text-center" data-testid="requirement-materials" data-state="loading">
        <FileTextIcon className="size-5 text-subtle-foreground" aria-hidden="true" />
        <p className="m-0 text-small text-muted-foreground">{text.loading}</p>
      </div>
    );
  }
  if (context.status === "error") {
    return (
      <div data-testid="requirement-materials" data-state="error">
        <RegionError kind="runtime_failed" message={text.loadFailed(context.message)} onRetry={onRetryContext} />
      </div>
    );
  }
  const value = context.value;
  const lark = linkedLarkRow(value);
  if (lark !== null) {
    const { item, remoteProjectId } = lark;
    return queryClient === undefined ? (
      <LinkedFallback
        source="lark"
        code={item.number === null ? null : formatExternalItemNumber("lark", item.number)}
        title={item.title ?? t.larkBoard.session.untitled}
        href={larkRecordHref(remoteProjectId, item)}
        openLabel={t.larkBoard.session.materials.openDetail}
        onNavigate={onNavigate}
      />
    ) : (
      <LarkRowPanel key={item.externalItemId} remoteProjectId={remoteProjectId} item={item} onNavigate={onNavigate} onOpenDoc={onOpenDoc} onWrapUp={onWrapUp} />
    );
  }
  if (value.requirement === null) {
    return (
      <div className="flex flex-col items-center gap-2 py-10 text-center" data-testid="requirement-materials" data-state="ready" data-linked="false">
        <FileTextIcon className="size-5 text-subtle-foreground" aria-hidden="true" />
        <p className="m-0 text-small text-muted-foreground">
          {value.kind === "project" ? text.projectSession : text.notLinked}
        </p>
      </div>
    );
  }
  return queryClient === undefined ? (
    <LinkedFallback
      source="suduo"
      code={requirementCode(value.requirement.number)}
      title={value.requirement.title ?? text.titleFallback}
      href={requirementPageHref(value)}
      openLabel={text.openPage}
      onNavigate={onNavigate}
    />
  ) : (
    <RequirementPanel key={value.requirement.remoteRequirementId} context={value} linked={value.requirement} onNavigate={onNavigate} onOpenDoc={onOpenDoc} onWrapUp={onWrapUp} />
  );
}

/** 站内链接的点击：普通左键在会话里跳转，带修饰键的交给浏览器（新标签页等）。 */
function inAppClick(href: string, onNavigate: (path: string) => void) {
  return (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    onNavigate(href);
  };
}

/** 没有查询上下文时：只有会话记下的编号、标题与打开入口，不去读。 */
function LinkedFallback({
  source,
  code,
  title,
  href,
  openLabel,
  onNavigate,
}: {
  source: "suduo" | "lark";
  code: string | null;
  title: string;
  href: string | null;
  openLabel: string;
  onNavigate(path: string): void;
}) {
  return (
    <div className="flex flex-col gap-1.5" data-testid="requirement-materials" data-state="ready" data-linked="true" data-source={source}>
      {code === null ? null : <span className="font-mono text-caption text-subtle-foreground">{code}</span>}
      <h2 className="m-0 text-section font-semibold break-words" data-testid="requirement-material-title">{title}</h2>
      {href === null ? null : (
        <a
          href={href}
          className="inline-flex w-fit items-center gap-1 rounded-xs text-small text-primary-text underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="requirement-material-open"
          onClick={inAppClick(href, onNavigate)}
        >
          {openLabel}
          <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
        </a>
      )}
    </div>
  );
}

/** 标签顶部一行：左边编号、状态等，右边 ↻ 重读与打开入口（图标按钮，名字在悬停提示与读屏里）。 */
function PanelHeader({
  refreshing,
  onRefresh,
  actions,
  children,
}: {
  refreshing: boolean;
  onRefresh(): void;
  actions: ReactNode;
  children: ReactNode;
}) {
  const label = useT().workbench.requirement.refresh;
  return (
    <div className="flex min-h-7 items-center gap-1 max-md:min-h-11">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">{children}</div>
      <Button size="icon-sm" variant="ghost" className="max-md:size-11" aria-label={label} title={label} loading={refreshing} onClick={onRefresh} data-testid="requirement-panel-refresh">
        <RefreshCwIcon />
      </Button>
      {actions}
    </div>
  );
}

function OpenPageButton({ href, label, onNavigate }: { href: string; label: string; onNavigate(path: string): void }) {
  return (
    <Button asChild size="icon-sm" variant="ghost" className="max-md:size-11">
      <a href={href} aria-label={label} title={label} data-testid="requirement-material-open" onClick={inAppClick(href, onNavigate)}>
        <Maximize2Icon />
      </a>
    </Button>
  );
}

/**
 * SuDuo 需求（会话右栏需求完整内容 4.1）：状态、负责人、优先级与看板速览同款下拉（同一套写入）；描述、评论去需求页改 / 写。
 * 活动与需求页同一条时间线（只看，不给「存为附件」）。已读：标签跨会话记住后会自动打开，活动区又在描述下面，
 * 所以活动区滚进可视区域后才把显示出来的最新一条评论记为已读（独立复核 L4）。
 */
function RequirementPanel({
  context,
  linked,
  onNavigate,
  onOpenDoc,
  onWrapUp,
}: {
  context: SessionContextDto;
  linked: LinkedRequirementContext;
  onNavigate(path: string): void;
  onOpenDoc?: ((path: string) => void) | undefined;
  onWrapUp?: (() => void) | undefined;
}) {
  const t = useT();
  const text = t.workbench.requirement;
  const peek = t.requirements.peek;
  const activity = t.requirementDetail.activity;
  const queryClient = useQueryClient();
  const requirementId = linked.remoteRequirementId;
  const { requirement, detail } = useRequirement(requirementId);
  const attachmentsResult = useQuery(attachmentsQuery(requirementId));
  const update = useUpdateRequirement();
  const priorityEnabled = useCloudFeature("requirement_priority");
  const settings = useQuery(settingsQuery);
  const currentUserId = settings.data?.session?.user?.id ?? null;
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const [refreshing, setRefreshing] = useState(false);
  const markRead = useReadMarker(requirementId, requirement?.projectId ?? context.remoteProjectId ?? "");
  const activityRef = useRef<HTMLElement>(null);
  const activityInView = useInView(activityRef);
  // 回调随「在不在视口」换新：活动区滚进来时时间线重报一次显示出来的最新评论。
  const onShownComments = useCallback(
    (latestCommentAt: string | null) => {
      if (activityInView) markRead(latestCommentAt);
    },
    [activityInView, markRead],
  );
  const href = requirementPageHref(context);

  const refresh = async () => {
    setRefreshing(true);
    try {
      // 这条需求正在显示的详情、附件、活动重读（之前在需求页打开过的确认版等不在这里显示，不重读）。
      await queryClient.refetchQueries({ queryKey: requirementKeys.item(requirementId), type: "active" });
    } finally {
      setRefreshing(false);
    }
  };
  const pending = (field: "status" | "priority") =>
    update.isPending && update.variables?.requirement.id === requirementId && update.variables.patch[field] !== undefined;
  const number = requirement?.number ?? linked.number;
  const title = requirement?.title ?? linked.title;
  const attachments = attachmentsResult.data === undefined ? null : newestFirst(attachmentsResult.data.items);

  return (
    <div className="flex flex-col gap-5" data-testid="requirement-materials" data-state="ready" data-linked="true" data-source="suduo">
      <section className="flex flex-col gap-1.5">
        <PanelHeader
          refreshing={refreshing}
          onRefresh={() => void refresh()}
          actions={href === null ? null : <OpenPageButton href={href} label={text.openPage} onNavigate={onNavigate} />}
        >
          <span className="shrink-0 font-mono text-caption text-subtle-foreground">{requirementCode(number)}</span>
          {requirement === undefined ? null : (
            <span className="-ml-1.5" data-testid="requirement-material-status">
              <StatusMenu status={requirement.status} pending={pending("status")} onChange={(status) => update.mutate({ requirement, patch: { status } })} />
            </span>
          )}
        </PanelHeader>
        <h2 className="m-0 text-section font-semibold break-words" data-testid="requirement-material-title">
          {title ?? (detail.isPending ? text.titleLoading : text.titleFallback)}
        </h2>
        <p className="m-0 text-caption text-subtle-foreground" data-testid="requirement-material-version">
          {text.startVersion(linked.startVersion)}
          {requirement !== undefined
            ? text.currentVersion(requirement.version)
            : detail.isPending
              ? text.currentVersionLoading
              : text.currentVersionUnavailable}
          {requirement !== undefined && requirement.version !== linked.startVersion ? <span className="text-warning">{text.changedSinceStart}</span> : null}
        </p>
        {/* 读到过、这次重读失败（↻ 或推送触发）：照旧显示上次读到的，并说明（R2，独立复核 M1）。 */}
        {detail.isError ? (
          <Unavailable
            message={(requirement === undefined ? text.detailFailed : text.reloadFailed)(classifyFailure(detail.error).message)}
            onRetry={() => void detail.refetch()}
            part="detail"
          />
        ) : null}
      </section>

      {requirement === undefined ? (
        detail.isPending ? (
          <div className="flex flex-col gap-3" aria-busy="true" aria-label={peek.loading}>
            <Skeleton className="h-4 w-3/5" />
            <Skeleton className="h-4 w-2/5" />
            <Skeleton className="h-20 w-full" />
          </div>
        ) : null
      ) : (
        <>
          <dl className="m-0 grid grid-cols-[64px_minmax(0,1fr)] items-center gap-x-3 gap-y-2 text-small" data-testid="requirement-material-properties">
            <dt className="text-subtle-foreground">{peek.field.assignee}</dt>
            <dd className="m-0 min-w-0">
              <AssigneeMenu
                projectId={requirement.projectId}
                assignee={requirement.assignee}
                currentUserId={currentUserId}
                onChange={(assignee) => update.mutate({ requirement, patch: { assigneeId: assignee?.id ?? null }, assignee })}
              >
                <button
                  type="button"
                  className="-mx-1.5 -my-0.5 inline-flex max-w-full items-center gap-1.5 rounded-sm px-1.5 py-0.5 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-muted"
                  aria-label={peek.assigneeTrigger(requirement.assignee?.displayName ?? t.requirements.assignee.unassigned)}
                >
                  <UserAvatar user={requirement.assignee} />
                  <span className={cn("truncate", requirement.assignee === null && "text-subtle-foreground")}>
                    {requirement.assignee?.displayName ?? t.requirements.assignee.unassigned}
                  </span>
                  <DepartedMark projectId={requirement.projectId} userId={requirement.assignee?.id} />
                </button>
              </AssigneeMenu>
            </dd>
            {priorityEnabled ? (
              <>
                <dt className="text-subtle-foreground">{peek.field.priority}</dt>
                <dd className="m-0 min-w-0">
                  <PriorityMenu
                    priority={requirement.priority ?? null}
                    pending={pending("priority")}
                    onChange={(priority) => update.mutate({ requirement, patch: { priority } })}
                    trigger={
                      <button
                        type="button"
                        className="-mx-1.5 -my-0.5 inline-flex items-center gap-1.5 rounded-sm px-1.5 py-0.5 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-muted"
                        aria-label={t.requirements.priorityMenu.triggerLabel(requirementPriorityLabel(requirement.priority, t), false)}
                      >
                        <PriorityIcon priority={requirement.priority} aria-hidden="true" />
                        <span className={requirement.priority == null ? "text-subtle-foreground" : undefined}>
                          {requirementPriorityLabel(requirement.priority, t)}
                        </span>
                      </button>
                    }
                  />
                </dd>
              </>
            ) : null}
            <dt className="text-subtle-foreground">{peek.field.created}</dt>
            <dd className="m-0 min-w-0 truncate">
              {requirement.createdBy.displayName} ·{" "}
              <time title={formatDateTime(requirement.createdAt)}>{formatRelativeTime(requirement.createdAt)}</time>
            </dd>
            <dt className="text-subtle-foreground">{peek.field.updated}</dt>
            <dd className="m-0 min-w-0 truncate">
              {requirement.updatedBy.displayName} ·{" "}
              <time title={formatDateTime(requirement.updatedAt)}>{formatRelativeTime(requirement.updatedAt)}</time>
            </dd>
          </dl>
          {requirement.summary.trim() === "" ? (
            <p className="m-0 text-small text-subtle-foreground" data-testid="requirement-material-description" data-empty="true">
              {peek.noDescription}
              {href === null ? null : (
                <a href={href} className="text-primary-text" onClick={inAppClick(href, onNavigate)}>
                  {peek.addDescription}
                </a>
              )}
            </p>
          ) : (
            <div className="min-w-0 text-body" data-testid="requirement-material-description">
              <Markdown text={requirement.summary} />
            </div>
          )}
        </>
      )}

      {/* 知识库里关联到这条需求的文档（需求文档、技术设计……）；没有就不显示。 */}
      {context.remoteProjectId === null ? null : (
        <RelatedDocs
          projectId={context.remoteProjectId}
          requirementKey={sessionRequirementTarget(context)?.key ?? null}
          onOpenDoc={onOpenDoc}
          wrapUp={onWrapUp === undefined ? undefined : { completed: requirement === undefined ? null : requirement.status === "completed", onRequest: onWrapUp }}
        />
      )}

      <section className="flex flex-col gap-1.5" aria-labelledby="rm-attachments">
        <h3 id="rm-attachments" className="m-0 text-small font-semibold text-foreground">
          {text.attachments}{attachments === null ? null : <span className="ml-1.5 font-normal text-subtle-foreground">{attachments.length}</span>}
        </h3>
        {attachmentsResult.isPending ? <p className="m-0 text-small text-subtle-foreground">{text.attachmentsLoading}</p> : null}
        {attachmentsResult.isError ? (
          <Unavailable
            message={(attachments === null ? text.attachmentsFailed : text.reloadFailed)(classifyFailure(attachmentsResult.error).message)}
            onRetry={() => void attachmentsResult.refetch()}
            part="attachments"
          />
        ) : null}
        {attachments !== null && attachments.length === 0 ? <p className="m-0 text-small text-subtle-foreground">{text.noAttachments}</p> : null}
        {attachments !== null && attachments.length > 0 ? (
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {attachments.map((attachment, index) => (
              <AttachmentRow key={attachment.id} attachment={attachment} index={index} />
            ))}
          </ul>
        ) : null}
      </section>

      <section ref={activityRef} className="flex flex-col gap-3" aria-labelledby="rm-activity">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <h3 id="rm-activity" className="m-0 text-small font-semibold text-foreground">{activity.heading}</h3>
          <SegmentedControl<ActivityFilter>
            size="sm"
            aria-label={activity.filterLabel}
            value={filter}
            onValueChange={setFilter}
            options={[
              { value: "all", label: activity.filter.all },
              {
                value: "comments",
                label:
                  requirement !== undefined && requirement.commentCount > 0
                    ? activity.filter.commentsWithCount(requirement.commentCount)
                    : activity.filter.comments,
              },
              { value: "changes", label: activity.filter.changes },
            ]}
          />
        </div>
        <ActivityFeed requirementId={requirementId} mode="timeline" filter={filter} readOnly onShownComments={onShownComments} />
      </section>
    </div>
  );
}

/**
 * 从 Lark 行开的会话（会话右栏需求完整内容 4.2）：头部短代号、Lark 标记、分列，右边 ↻、⤢ 打开这一行（站内详情）、↗ 在 Lark 打开；
 * 内容与 Lark 行详情同一套（LarkRecordContent 的右栏版式）。以本人身份读：没登录等情况照行详情的说明（登录可就地完成），
 * 上面显示开会话时记下的标题；读不到时说明原因、可重试。项目已断开 Lark 看板、这一行来自之前接的表时同行详情注明（需求看板接入 Lark 4.11）。
 */
function LarkRowPanel({
  remoteProjectId,
  item,
  onNavigate,
  onOpenDoc,
  onWrapUp,
}: {
  remoteProjectId: string;
  item: SessionExternalItemDto;
  onNavigate(path: string): void;
  onOpenDoc?: ((path: string) => void) | undefined;
  onWrapUp?: (() => void) | undefined;
}) {
  const t = useT();
  const text = t.larkBoard.session.materials;
  const queryClient = useQueryClient();
  const connection = useLarkConnection();
  const ready = connection.data?.kind === "signed_in";
  const at = { baseToken: item.baseToken, tableId: item.tableId };
  const record = useQuery({ ...larkRecordQuery(remoteProjectId, item.recordId, at), enabled: ready });
  // 看板配置在团队服务器上，没登录 Lark 也查得到；查不到就不说。
  const config = useQuery(externalBoardConfigQuery(remoteProjectId));
  const board = config.data?.board;
  const disconnected = config.data !== undefined && board === null;
  const oldTable = board != null && (board.baseToken !== item.baseToken || board.tableId !== item.tableId);
  const current = record.data;
  const code =
    current?.externalItem != null
      ? formatExternalItemNumber(current.externalItem.source, current.externalItem.number)
      : item.number === null
        ? null
        : formatExternalItemNumber("lark", item.number);
  const href = larkRecordHref(remoteProjectId, item);
  const [refreshing, setRefreshing] = useState(false);

  const refresh = async () => {
    setRefreshing(true);
    try {
      const jobs: Promise<unknown>[] = [
        queryClient.refetchQueries({ queryKey: larkBoardKeys.config(remoteProjectId) }),
        queryClient.refetchQueries({ queryKey: larkBoardKeys.activity(item.externalItemId) }),
      ];
      if (ready) {
        jobs.push(record.refetch());
        // 评论跳过本机的短缓存直接重读（同评论区自己的刷新）；读不到时错误留在评论区。
        jobs.push(
          queryClient
            .fetchQuery({
              ...larkRecordCommentsQuery(remoteProjectId, item.recordId, at),
              queryFn: () => api.larkRecordComments(remoteProjectId, item.recordId, { ...at, refresh: true }),
              staleTime: 0,
            })
            .catch(() => undefined),
        );
      } else {
        jobs.push(queryClient.refetchQueries({ queryKey: larkKeys.connection }));
      }
      await Promise.all(jobs);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="flex flex-col gap-5" data-testid="requirement-materials" data-state="ready" data-linked="true" data-source="lark">
      <PanelHeader
        refreshing={refreshing}
        onRefresh={() => void refresh()}
        actions={
          <>
            <OpenPageButton href={href} label={text.openDetail} onNavigate={onNavigate} />
            {current?.sharedUrl == null ? null : (
              <Button asChild size="icon-sm" variant="ghost">
                <a href={current.sharedUrl} target="_blank" rel="noreferrer noopener" aria-label={text.openInLark} title={text.openInLark} data-testid="lark-material-open-in-lark">
                  <ExternalLinkIcon />
                </a>
              </Button>
            )}
          </>
        }
      >
        {code === null ? null : <span className="shrink-0 font-mono text-caption text-subtle-foreground" data-testid="lark-material-code">{code}</span>}
        <Badge variant="outline" data-testid="lark-material-mark">{t.larkBoard.session.mark}</Badge>
        {current?.column == null ? null : <LarkOptionChip option={current.column} className="max-w-[160px]" />}
      </PanelHeader>
      {/* 还没读到，或 Lark 现在用不了（没登录、要重新登录、应用有问题）：显示开会话时记下的标题，下面是说明（缓存里有也不显示，同行详情，独立复核 L1）。 */}
      {current === undefined || !ready ? (
        <>
          <div className="flex flex-col gap-1">
            <h2 className="m-0 text-section font-semibold break-words" data-testid="requirement-material-title">
              {item.title ?? t.larkBoard.session.untitled}
            </h2>
            <p className="m-0 text-caption text-subtle-foreground">{text.snapshot}</p>
          </div>
          {disconnected ? (
            <LarkBoardDisconnectedNotice />
          ) : oldTable ? (
            <p className="m-0 text-caption text-muted-foreground" role="note" data-testid="lark-material-board-note">{text.oldTable}</p>
          ) : null}
        </>
      ) : null}
      <LarkGate connection={connection.data} purpose="detail">
        {current !== undefined ? (
          <div className="flex flex-col gap-5">
            {/* 读到过、这次重读失败：照旧显示上次读到的，并说明（R2，独立复核 M1）。 */}
            {record.isError ? (
              <Unavailable message={t.workbench.requirement.reloadFailed(classifyFailure(record.error).message)} onRetry={() => void record.refetch()} part="lark-record" />
            ) : null}
            <LarkRecordContent projectId={remoteProjectId} record={current} variant="panel" disconnected={disconnected} />
          </div>
        ) : record.isError ? (
          // 已断开、又读不到这一行所在的表：上面已说明「不再接 Lark 看板」，不再重复说没接。
          disconnected && classifyFailure(record.error).code === "LARK_BOARD_NOT_CONFIGURED" ? null : (
            <LarkFailureState error={record.error} scope="record" openUrl={board?.url ?? null} busy={record.isFetching} onRetry={() => void record.refetch()} />
          )
        ) : (
          <div className="flex flex-col gap-3" aria-busy="true" aria-label={text.loading}>
            <Skeleton className="h-4 w-2/5" />
            <Skeleton className="h-20 w-full" />
          </div>
        )}
      </LarkGate>
      {/* 知识库里关联到这一行的文档（按 LK-n 对上）：在本机，和 Lark 登录与否无关。 */}
      <RelatedDocs
        projectId={remoteProjectId}
        requirementKey={item.number === null ? null : formatExternalItemNumber("lark", item.number)}
        onOpenDoc={onOpenDoc}
        // 这一行是不是做完了：团队在外部看板设置里指定过哪几列算结束就按指定的，没指定过按列名认（KB3）；只认「做完了」那一类——
        // 取消、归档的列不提示「需求做完了」。
        // 还没读到这一行、Lark 现在用不了时不知道（不提示，入口照给）。
        wrapUp={onWrapUp === undefined ? undefined : { completed: current === undefined || !ready ? null : larkColumnEndKind(current.column?.name, board?.fieldMapping?.endedColumns) === "done", onRequest: onWrapUp }}
      />
    </div>
  );
}

/** 元素是否在视口里（IntersectionObserver，会算上外层滚动容器的裁切）；环境不支持时当作在（测试环境、旧浏览器）。 */
function useInView(ref: RefObject<HTMLElement | null>): boolean {
  const [inView, setInView] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const element = ref.current;
    if (element === null || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => setInView(entries.some((entry) => entry.isIntersecting)));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return inView;
}

/** 附件一行：能在线看的（图片、PDF、文本）点名字在新标签页打开，其余点名字下载；右侧固定一个下载按钮。 */
function AttachmentRow({ attachment, index }: { attachment: RequirementsAttachmentDto; index: number }) {
  const t = useT();
  const text = t.workbench.requirement;
  const downloadUrl = api.requirementAttachmentDownloadUrl(attachment.id);
  const previewable = previewKind(attachment.fileName) !== null;
  const meta = [formatBytes(attachment.sizeBytes), attachment.uploadedBy.displayName, formatRelativeTime(attachment.createdAt)]
    .filter((part) => part !== "")
    .join(" · ");
  return (
    <li
      className="flex min-h-9 items-center gap-2 rounded-sm border border-border px-2.5 py-1.5 max-md:min-h-12 max-md:bg-card max-md:px-3 max-md:py-2"
      data-testid="requirement-material-attachment"
      data-index={index}
    >
      <PaperclipIcon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
      <span className="flex min-w-0 flex-1 flex-col">
        <a
          className="truncate text-small text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          href={previewable ? inlineUrl(downloadUrl) : downloadUrl}
          {...(previewable ? { target: "_blank", rel: "noreferrer" } : { download: attachment.fileName })}
          title={previewable ? text.viewInNewTab(attachment.fileName) : text.download(attachment.fileName)}
        >
          {attachment.fileName}
        </a>
        <span className="truncate text-caption text-subtle-foreground" title={formatDateTime(attachment.createdAt)}>{meta}</span>
      </span>
      <Button asChild size="icon-sm" variant="ghost" className="max-md:size-11">
        <a href={downloadUrl} download={attachment.fileName} aria-label={text.download(attachment.fileName)}>
          <DownloadIcon />
        </a>
      </Button>
    </li>
  );
}

function Unavailable({ message, onRetry, part }: { message: ReactNode; onRetry(): void; part: string }) {
  const t = useT();
  return (
    <div className="flex items-center gap-2 rounded-sm bg-danger-soft px-2.5 py-1.5 text-small text-foreground" role="alert" data-testid="requirement-material-error" data-part={part}>
      <span className="min-w-0 flex-1">{message}</span>
      <Button size="sm" variant="ghost" onClick={onRetry}>
        <RotateCwIcon />
        {t.workbench.requirement.retry}
      </Button>
    </div>
  );
}
