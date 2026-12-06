import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { formatExternalItemNumber, formatRequirementNumber } from "@suduo/cloud-contracts";
import type { SessionListItemDto, WorkbenchActionDto } from "@suduo/client-contracts";
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  FolderXIcon,
  HourglassIcon,
  ListChecksIcon,
  MessageSquareTextIcon,
  RefreshCwIcon,
  SparklesIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "../../api/client.js";
import { invalidateMappingCaches } from "../../app/mapping-cache.js";
import { useCurrentProject, useProjects, useRemoteProjectName } from "../../app/project-context.js";
import { usePageChrome } from "../../app/shell/mobile/page-chrome.js";
import { InstallHint } from "./InstallHint.js";
import { NoProjectsNotice } from "../project-members/NoProjectsNotice.js";
import { useLeftProjectCheck } from "../project-members/queries.js";
import { summarizeDoctor } from "../../app/pages/doctor-summary.js";
import { clearSetupPending, readSetupPending } from "../../app/pages/setup-pending.js";
import { SETUP_PROJECT_STEP } from "../../app/pages/SetupPage.js";
import { settingsQuery } from "../../app/queries.js";
import { classifyFailure } from "../../feedback/classify.js";
import { InlineError } from "../../feedback/components/index.js";
import type { Messages } from "../../i18n/messages/index.js";
import { useT } from "../../i18n/provider.js";
import { formatRelativeTime } from "../../ui/format.js";
import { useLayoutTier } from "../../ui/layout-tier.js";
import type { SessionUiStatus } from "../../ui/session-status.js";
import { usePersistentChoice } from "../../ui/use-persistent-state.js";
import {
  AdaptiveDialog,
  AdaptiveDialogContent,
  AdaptiveDialogDescription,
  AdaptiveDialogFooter,
  AdaptiveDialogHeader,
  AdaptiveDialogTitle,
} from "@/components/ui/adaptive-dialog";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusIcon } from "@/components/ui/status-icon";
import { cn } from "@/lib/utils";
import {
  canDirectApprove,
  DirectApprovalActions,
  ExpandableSummary,
  useDirectApproval,
  type DirectApprovalDecision,
  type DirectApprovalItem,
} from "../attention/direct-approval.js";
import {
  ATTENTION_PILL_CLASS,
  ATTENTION_RAIL_CLASS,
  AttentionKindIcon,
  attentionKindLabel,
  attentionKindTone,
  type AttentionTone,
} from "../attention/presentation.js";
import { attentionQuery } from "../attention/queries.js";
import { DirectoryPicker } from "../requirements/components/DirectoryPicker.js";
import { localAgentsQuery, needsAttention } from "../agents/queries.js";
import { openSettings } from "../agents/ReadinessCard.js";
import { doctorQuery } from "../settings/queries.js";
import { agentAccessTarget } from "../settings/sections.js";
import { SessionStatusDot } from "../sessions/SessionStatusDot.js";
import { formatElapsed } from "../sessions/stream/describe.js";
import { flattenSessions, foldDelegated, groupAttention, rowStatus, sessionListQuery } from "../sessions/session-list.js";
import {
  groupByStatus,
  recentChanges,
  sessionsToShow,
  type AttentionItem,
  type MyRequirement,
} from "./model.js";
import { assignedToMeQuery, createdUnassignedQuery, useMyWorkData, workbenchQuery } from "./queries.js";
import { usePullToRefresh } from "./use-pull-to-refresh.js";
import { requirementStatusLabel } from "../../ui/requirement-status.js";

/**
 * 我的工作（需求 §4.3，默认落地页）：需要你处理 / 我的需求 / 会话 / 最近动态。
 * 数据来自三处，各自加载、各自失败、各自重试：
 * - 工作台聚合（待处理、我在做的需求）；
 * - 各项目「指派给我」的需求列表；
 * - 本机会话列表（与会话页、侧栏共用缓存，只读本机，不等需求服务）。
 * 后台刷新不转圈、不禁用按钮；只有点「刷新」时图标转。
 */
const SCOPES = ["all", "current"] as const;
type Scope = (typeof SCOPES)[number];

/** 地址里的 ?scope=all|current（可分享）；没写时用上次记住的。 */
export function validateMyWorkSearch(search: Record<string, unknown>): { scope?: Scope } {
  const scope = search["scope"];
  return scope === "all" || scope === "current" ? { scope } : {};
}

export function MyWorkPage() {
  const t = useT();
  const text = t.myWork;
  const phone = useLayoutTier() === "phone";
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const scrollRef = useRef<HTMLDivElement>(null);
  const { pendingDecision, decide } = useDirectApproval();
  const { project } = useCurrentProject();
  const settings = useQuery(settingsQuery);
  const meId = settings.data?.session?.user.id ?? null;
  const search = useSearch({ strict: false }) as { scope?: Scope };
  const [rememberedScope, rememberScope] = usePersistentChoice("suduo.my.scope", SCOPES, "all");
  const scope = search.scope ?? rememberedScope;
  const setScope = (next: Scope) => {
    rememberScope(next);
    void navigate({ to: "/my", search: { scope: next }, replace: true });
  };
  const [mappingToFix, setMappingToFix] = useState<Extract<WorkbenchActionDto, { kind: "invalid_mapping" }> | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const data = useMyWorkData();
  const { serverAttention, workbench, attention } = data;
  const sessionList = useInfiniteQuery(sessionListQuery("active"));
  const leftProject = useLeftProjectCheck();
  // 一个项目都没有（新注册、还没被加进任何项目，项目成员与角色 4.2）：顶上说明怎么办。
  const allProjects = useProjects();
  const noProjects = allProjects.data !== undefined && allProjects.data.length === 0;

  // 整个工作台或汇总接口都没拿到（断网、本机服务出错）：各区块显示「暂不可用」，不能掉进「都处理完了」的空态。
  const attentionFailed = serverAttention.isError && serverAttention.data === undefined;
  const attentionError = attentionFailed ? classifyFailure(serverAttention.error).message : null;
  const workbenchFailed = workbench.isError && workbench.data === undefined;
  const workbenchError = workbenchFailed ? classifyFailure(workbench.error).message : null;
  const actionsError =
    attentionError ??
    workbenchError ??
    (workbench.data?.actions.status === "unavailable" ? workbench.data.actions.error.message : null);
  const workingError = workbenchError ?? (workbench.data?.requirements.status === "unavailable" ? workbench.data.requirements.error.message : null);
  const actionsPending =
    (serverAttention.isPending && serverAttention.data === undefined) ||
    (workbench.isPending && workbench.data === undefined);
  // 委派 / 评审子会话收在发起会话里，不单独占卡片、不重复算进行中（成员栏二期 R7.5）；
  // 子会话在跑、等你确认或出了问题时，算到上级那张卡上。
  const fold = foldDelegated(flattenSessions(sessionList.data));
  const shownSessions = sessionsToShow(fold.visible, undefined, (session) => {
    const own = rowStatus(session, null);
    return groupAttention([own, ...(fold.folded.get(session.id) ?? []).map((child) => rowStatus(child, null))]) ?? own;
  });
  // 「进行中」只数在跑和等你确认的；出了问题的排在前面，但不算进行中。
  const activeSessions = shownSessions.filter((row) => row.status === "running" || row.status === "approval").length;
  const mine =
    scope === "current" && project !== null ? data.mine.filter((item) => item.remoteProjectId === project.id) : data.mine;
  const listQueries = [...data.assigned, ...data.created];
  const assignedFailed = listQueries.find((query) => query.isError && query.data === undefined);
  const assignedLoading = listQueries.some((query) => query.isPending) && mine.length === 0;

  const refreshAll = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: attentionQuery.queryKey }),
        queryClient.invalidateQueries({ queryKey: workbenchQuery.queryKey }),
        queryClient.invalidateQueries({ queryKey: sessionListQuery("active").queryKey }),
        ...data.projects.flatMap((item) => [
          queryClient.invalidateQueries({ queryKey: assignedToMeQuery(item.id).queryKey }),
          queryClient.invalidateQueries({ queryKey: createdUnassignedQuery(item.id).queryKey }),
        ]),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [data.projects, queryClient]);
  const pull = usePullToRefresh({ enabled: phone, scrollRef, onRefresh: refreshAll });
  // 手机顶栏右上角也放「刷新」：下拉刷新只是加速，不是唯一入口（手机端对等修复 F6）。
  const refreshAction = useMemo(
    () => ({
      label: text.header.refresh,
      icon: <RefreshCwIcon className={cn("size-4", refreshing && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />,
      onClick: () => {
        void refreshAll();
      },
    }),
    [refreshAll, refreshing, text.header.refresh],
  );
  usePageChrome({ title: t.shell.nav.myWork, primaryAction: refreshAction });
  const openUrl = (url: string) => void navigate({ href: url });
  const openSession = (sessionId: string) => void navigate({ to: "/sessions/$sessionId", params: { sessionId } });
  const openRequirement = (remoteProjectId: string, ref: string) =>
    void navigate({ to: "/p/$projectId/requirements/$number", params: { projectId: remoteProjectId, number: ref } });

  return (
    <div
      ref={scrollRef}
      className="min-h-0 flex-1 overflow-y-auto bg-background"
      data-testid="my-work-scroll"
      {...(phone ? pull.handlers : {})}
    >
      {phone && pull.state !== "idle" ? (
        <div
          data-testid="my-work-pull-refresh"
          data-state={pull.state}
          role="status"
          aria-live="polite"
          style={{ height: `${String(pull.pullDistance)}px` }}
          className="flex shrink-0 items-center justify-center gap-2 overflow-hidden text-caption font-medium text-muted-foreground transition-[height] duration-(--dur-fast)"
        >
          <RefreshCwIcon
            className={cn(
              "size-4 text-primary-text",
              pull.state === "refreshing" && "animate-spin motion-reduce:animate-none",
            )}
            aria-hidden="true"
          />
          <span>
            {pull.state === "refreshing"
              ? text.pullToRefresh.refreshing
              : pull.state === "ready"
                ? text.pullToRefresh.release
                : text.pullToRefresh.pull}
          </span>
        </div>
      ) : null}
      <div className="mx-auto flex w-full max-w-[1120px] flex-col gap-6 px-8 py-6 max-md:gap-4 max-md:px-4 max-md:py-4">
        <InstallHint />
        <header className="flex items-end gap-3 max-md:hidden">
          <div className="flex-1">
            <h1 className="m-0 text-page font-semibold text-foreground">{text.header.title}</h1>
            <p className="m-0 mt-1 text-small text-muted-foreground">{text.header.intro}</p>
          </div>
          <Button size="sm" variant="ghost" data-testid="workbench-refresh" onClick={() => void refreshAll()}>
            <RefreshCwIcon className={cn(refreshing && "animate-spin motion-reduce:animate-none")} />
            {text.header.refresh}
          </Button>
        </header>

        {noProjects ? <NoProjectsNotice /> : null}

        <SetupChecklist mappingCount={settings.data?.mappingCount ?? null} onNavigate={(step) => void navigate({ to: "/setup", search: { step } })} />

        <Block
          title={text.attention.title}
          count={attention.length}
          pillCount={phone}
          action={phone && attention.length > 0 ? <span className="text-caption text-subtle-foreground">{text.attention.sortByUrgency}</span> : undefined}
          data-testid="workbench-actions"
        >
          {actionsPending ? (
            <RowsSkeleton rows={2} />
          ) : actionsError !== null ? (
            <Unavailable
              label={text.attention.unavailableLabel}
              message={actionsError}
              onRetry={() => {
                void serverAttention.refetch();
                void workbench.refetch();
              }}
              announce
            />
          ) : attention.length === 0 ? (
            <p className="m-0 flex items-center gap-2 py-2 text-small text-muted-foreground max-md:rounded-lg max-md:border max-md:border-border max-md:bg-card max-md:px-4 max-md:py-6 max-md:justify-center">
              <CheckCircle2Icon className="size-4 text-success" aria-hidden="true" />
              {text.attention.empty}
            </p>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0 max-md:gap-3">
              {attention.map((item) => (
                <AttentionRow
                  key={item.key}
                  item={item}
                  phone={phone}
                  pendingDecision={
                    item.kind === "approval" ||
                    item.kind === "failed_turn" ||
                    item.kind === "review" ||
                    item.kind === "delegation_verdict" ||
                    item.kind === "room_mention" ||
                    item.kind === "change_proposal"
                      ? pendingDecision(item.item.id)
                      : null
                  }
                  onDecide={(target, decision) => void decide(target, decision)}
                  onOpenUrl={openUrl}
                  onOpenRequirement={(requirementProjectId, requirementId) => openRequirement(requirementProjectId, requirementId)}
                  onFixMapping={setMappingToFix}
                />
              ))}
            </ul>
          )}
        </Block>

        <div className="grid grid-cols-1 gap-6 max-md:gap-3 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div className="flex min-w-0 flex-col gap-6 max-md:gap-3">
            <Block
              title={text.requirements.title}
              count={mine.length}
              collapsible={phone}
              sectionKey="requirements"
              data-testid="workbench-requirements"
              action={
                <SegmentedControl
                  size="sm"
                  aria-label={text.requirements.scopeLabel}
                  value={scope}
                  onValueChange={setScope}
                  options={[
                    { value: "all", label: text.requirements.scopeAll },
                    { value: "current", label: project === null ? text.requirements.scopeCurrent : project.name },
                  ]}
                />
              }
            >
              {workingError === null ? null : (
                <Unavailable label={text.requirements.workingUnavailableLabel} message={workingError} onRetry={() => void workbench.refetch()} announce={actionsError === null} />
              )}
              {assignedFailed === undefined ? null : (
                <Unavailable label={text.requirements.listUnavailableLabel} message={classifyFailure(assignedFailed.error).message} onRetry={() => void assignedFailed.refetch()} />
              )}
              {assignedLoading || workbench.isPending ? (
                <RowsSkeleton rows={3} />
              ) : mine.length === 0 ? (
                <p className="m-0 py-2 text-small text-muted-foreground">{text.requirements.empty}</p>
              ) : (
                <RequirementGroups items={mine} onOpen={(item) => openRequirement(item.remoteProjectId, item.number === null ? item.id : String(item.number))} />
              )}
            </Block>

            <Block
              title={text.sessions.title}
              count={activeSessions}
              countLabel={text.sessions.activeCount}
              collapsible={phone}
              sectionKey="sessions"
              data-testid="workbench-sessions"
            >
              {sessionList.isPending ? (
                <RowsSkeleton rows={2} />
              ) : sessionList.isError && sessionList.data === undefined ? (
                <Unavailable label={text.sessions.unavailableLabel} message={classifyFailure(sessionList.error).message} onRetry={() => void sessionList.refetch()} />
              ) : fold.visible.length === 0 ? (
                <p className="m-0 py-2 text-small text-muted-foreground">{text.sessions.empty}</p>
              ) : (
                <ul className="m-0 grid list-none grid-cols-1 gap-2 p-0 md:grid-cols-2">
                  {shownSessions.map(({ session, status }) => (
                    <SessionCard
                      key={session.id}
                      session={session}
                      status={status}
                      leftProject={leftProject(session.project.remoteProjectId)}
                      onOpen={() => openSession(session.id)}
                    />
                  ))}
                </ul>
              )}
            </Block>
          </div>

          <Block
            title={text.recent.title}
            collapsible={phone}
            sectionKey="activity"
            data-testid="workbench-activity"
          >
            {assignedLoading || workbench.isPending ? (
              <RowsSkeleton rows={4} />
            ) : (
              <RecentList
                items={recentChanges(mine, meId)}
                onOpen={(item) => openRequirement(item.remoteProjectId, item.number === null ? item.id : String(item.number))}
              />
            )}
          </Block>
        </div>
      </div>
      {mappingToFix === null ? null : (
        <FixMappingDialog
          action={mappingToFix}
          onClose={() => setMappingToFix(null)}
          onSaved={() => {
            setMappingToFix(null);
            // 详情页的「本机代码目录」、设置页、首启清单都读关联：一起刷新，不等缓存过期。
            void invalidateMappingCaches(queryClient);
            void refreshAll();
          }}
        />
      )}
    </div>
  );
}

function Block({
  title,
  count,
  countLabel,
  action,
  pillCount = false,
  collapsible = false,
  sectionKey,
  children,
  ...rest
}: {
  title: string;
  count?: number;
  /** 计数前后的说明（如「进行中 2」）；不给时只显示数字。 */
  countLabel?: (count: number) => string;
  action?: ReactNode;
  pillCount?: boolean;
  /** 手机档次要区块默认收起、点标题展开。 */
  collapsible?: boolean;
  sectionKey?: string;
  children: ReactNode;
  "data-testid": string;
}) {
  const [expanded, setExpanded] = useState(false);

  if (collapsible) {
    return (
      <section
        className="flex flex-col overflow-hidden rounded-lg border border-border bg-card"
        aria-label={title}
        {...rest}
      >
        <button
          type="button"
          data-testid="my-work-section-toggle"
          data-section={sectionKey}
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className="flex min-h-11 w-full items-center gap-2 px-3.5 py-2.5 text-left outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        >
          <h2 className="m-0 text-body font-semibold text-foreground">{title}</h2>
          {count === undefined || count === 0 ? null : (
            <span className="rounded-full bg-muted px-2 py-0.5 text-caption text-muted-foreground">
              {countLabel === undefined ? count : countLabel(count)}
            </span>
          )}
          <div className="flex-1" />
          <ChevronRightIcon
            className={cn(
              "size-4 shrink-0 text-subtle-foreground transition-transform duration-(--dur-fast)",
              expanded && "rotate-90",
            )}
            aria-hidden="true"
          />
        </button>
        {expanded ? (
          <div className="flex flex-col gap-3 border-t border-border px-3.5 py-3" data-testid="my-work-section-body">
            {action === undefined ? null : <div className="flex items-center">{action}</div>}
            {children}
          </div>
        ) : null}
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-3" aria-label={title} {...rest}>
      <div className="flex min-h-7 items-center gap-2">
        <h2 className="m-0 text-section font-semibold text-foreground">{title}</h2>
        {count === undefined || count === 0 ? null : (
          <span
            className={cn(
              pillCount
                ? "inline-flex min-w-5 items-center justify-center rounded-full bg-primary-soft px-2 py-0.5 text-caption font-semibold text-primary-text"
                : "text-caption text-subtle-foreground",
            )}
          >
            {countLabel === undefined ? count : countLabel(count)}
          </span>
        )}
        <div className="flex-1" />
        {action}
      </div>
      {children}
    </section>
  );
}

function RowsSkeleton({ rows }: { rows: number }) {
  const t = useT();
  return (
    <div className="flex flex-col gap-2" role="status" aria-busy="true" aria-label={t.myWork.loading}>
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton key={index} className="h-12 w-full" />
      ))}
    </div>
  );
}

/** announce：同一原因导致几个区块一起失败时，只让第一个进读屏的警报，其余静默显示。 */
function Unavailable({ label, message, onRetry, announce = true }: { label: string; message: string; onRetry(): void; announce?: boolean }) {
  const t = useT();
  return (
    <div className="flex items-center gap-2 rounded-md bg-danger-soft px-3 py-2 text-small text-foreground" role={announce ? "alert" : undefined}>
      <AlertTriangleIcon className="size-4 shrink-0 text-danger" aria-hidden="true" />
      <span className="flex-1">{t.myWork.unavailable(label, message)}</span>
      <Button size="sm" variant="ghost" onClick={onRetry}>
        {t.myWork.retry}
      </Button>
    </div>
  );
}

/** 复用单个动态 data-testid 入口：可整卡点击时渲染 button，含内嵌操作按钮时渲染 div（避免嵌套 button）。 */
function ActionRowShell({
  interactive,
  testId,
  className,
  onClick,
  children,
}: {
  interactive: boolean;
  testId: string;
  className: string;
  onClick?: () => void;
  children: ReactNode;
}) {
  const Tag = interactive ? "button" : "div";
  return (
    <Tag
      {...(interactive ? { type: "button" as const, onClick } : {})}
      data-testid={testId}
      className={className}
    >
      {children}
    </Tag>
  );
}

function AttentionRow({
  item,
  phone,
  pendingDecision,
  onDecide,
  onOpenUrl,
  onOpenRequirement,
  onFixMapping,
}: {
  item: AttentionItem;
  phone: boolean;
  pendingDecision: DirectApprovalDecision | null;
  onDecide(item: DirectApprovalItem, decision: DirectApprovalDecision): void;
  onOpenUrl(url: string): void;
  onOpenRequirement(remoteProjectId: string, requirementId: string): void;
  onFixMapping(action: Extract<WorkbenchActionDto, { kind: "invalid_mapping" }>): void;
}) {
  const t = useT();
  const text = t.myWork.attention;
  const fallback = t.myWork.fallback;
  const projectName = useRemoteProjectName();

  const renderCard = (props: {
    icon: ReactNode;
    tone: AttentionTone;
    badgeLabel: string;
    time?: string | undefined;
    title: string;
    summary: string;
    detail: string;
    action: string;
    onClick(): void;
    testId: string;
    directApproval?: DirectApprovalItem | undefined;
  }) => {
    const direct = props.directApproval;
    if (direct !== undefined) {
      if (phone) {
        return (
          <li>
            <ActionRowShell
              interactive={false}
              testId={props.testId}
              className="relative flex flex-col gap-2.5 overflow-hidden rounded-lg border border-border bg-card py-3.5 pr-4 pl-4.5 shadow-raised"
            >
              <span aria-hidden="true" className={cn("absolute inset-y-0 left-0 w-[3px]", ATTENTION_RAIL_CLASS[props.tone])} />
              <button
                type="button"
                onClick={props.onClick}
                className="flex w-full flex-col gap-1.5 rounded-xs text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <div className="flex w-full items-center gap-2">
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 rounded-xs px-2 py-0.5 text-caption font-medium",
                      ATTENTION_PILL_CLASS[props.tone],
                    )}
                  >
                    {props.icon}
                    {props.badgeLabel}
                  </span>
                  {props.time === undefined ? null : (
                    <span className="ml-auto shrink-0 text-caption text-subtle-foreground">{props.time}</span>
                  )}
                </div>
                <span className="text-body font-semibold text-foreground">{props.title}</span>
              </button>
              <ExpandableSummary summary={props.summary} codeStyle />
              <DirectApprovalActions item={direct} pending={pendingDecision} onDecide={onDecide} layout="full" />
            </ActionRowShell>
          </li>
        );
      }
      return (
        <li>
          <ActionRowShell
            interactive={false}
            testId={props.testId}
            className="flex flex-col gap-2.5 rounded-md border border-border bg-card px-3 py-2.5 sm:flex-row sm:items-start sm:gap-3"
          >
            <div className="flex min-w-0 flex-1 items-start gap-3">
              <span className="mt-0.5 shrink-0">{props.icon}</span>
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <button
                  type="button"
                  onClick={props.onClick}
                  className="flex flex-wrap items-baseline gap-x-2 text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="text-small font-medium text-foreground">{props.title}</span>
                  {props.time === undefined ? null : (
                    <span className="text-caption text-subtle-foreground">{props.time}</span>
                  )}
                </button>
                <ExpandableSummary summary={props.summary} codeStyle />
              </div>
            </div>
            <DirectApprovalActions item={direct} pending={pendingDecision} onDecide={onDecide} layout="inline" />
          </ActionRowShell>
        </li>
      );
    }

    if (phone) {
      return (
        <li>
          <ActionRowShell
            interactive
            testId={props.testId}
            onClick={props.onClick}
            className="group relative flex min-h-11 w-full flex-col gap-2 overflow-hidden rounded-lg border border-border bg-card py-3.5 pr-4 pl-4.5 text-left shadow-raised outline-none transition-colors active:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span aria-hidden="true" className={cn("absolute inset-y-0 left-0 w-[3px]", ATTENTION_RAIL_CLASS[props.tone])} />
            <div className="flex w-full items-center gap-2">
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-xs px-2 py-0.5 text-caption font-medium",
                  ATTENTION_PILL_CLASS[props.tone],
                )}
              >
                {props.icon}
                {props.badgeLabel}
              </span>
              {props.time === undefined ? null : (
                <span className="ml-auto shrink-0 text-caption text-subtle-foreground">{props.time}</span>
              )}
            </div>
            <span className="text-body font-semibold text-foreground">{props.title}</span>
            {props.summary.trim() !== "" ? (
              <span className="whitespace-pre-wrap [overflow-wrap:anywhere] text-small text-muted-foreground">
                {props.summary}
              </span>
            ) : null}
            <span className="mt-0.5 inline-flex min-h-11 w-full items-center justify-center gap-1.5 rounded-sm border border-border-strong bg-card px-4 text-body font-medium text-foreground group-active:bg-muted">
              {props.action}
              <ArrowRightIcon className="size-4" aria-hidden="true" />
            </span>
          </ActionRowShell>
        </li>
      );
    }

    return (
      <li>
        <ActionRowShell
          interactive
          testId={props.testId}
          className="group flex w-full items-center gap-3 rounded-md border border-border bg-card px-3 py-2.5 text-left outline-none hover:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
          onClick={props.onClick}
        >
          {props.icon}
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-small font-medium text-foreground">{props.title}</span>
            <span className="truncate text-caption text-subtle-foreground">{props.detail}</span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-small font-medium text-primary-text">
            {props.action}
            <ArrowRightIcon className="size-3.5 transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
          </span>
        </ActionRowShell>
      </li>
    );
  };

  switch (item.kind) {
    case "approval":
    case "failed_turn":
    case "review":
    case "delegation_verdict":
    case "room_mention":
    case "change_proposal": {
      const actionLabel =
        item.kind === "approval"
          ? text.pendingApproval.action
          : item.kind === "failed_turn"
            ? text.failedTurn.action
            : item.kind === "review"
              ? text.pendingReview.action
              : text.handleAction;
      const relative = formatRelativeTime(item.item.createdAt);
      const detail = [item.item.summary.trim(), relative].filter(Boolean).join(" · ");
      const directApproval = canDirectApprove(item.item) ? item.item : undefined;
      return renderCard({
        icon: <AttentionKindIcon kind={item.kind} {...(phone ? { className: "size-3.5 text-current" } : {})} />,
        tone: attentionKindTone(item.kind),
        badgeLabel: attentionKindLabel(item.kind, t),
        time: relative,
        title: item.item.title,
        summary: item.item.summary,
        detail,
        action: actionLabel,
        onClick: () => onOpenUrl(item.item.url),
        testId: `workbench-action-${item.kind}-${item.item.id}`,
        directApproval,
      });
    }
    case "drift":
      return renderCard({
        icon: <SparklesIcon className={cn("shrink-0", phone ? "size-3.5 text-current" : "size-4 text-primary-text")} aria-hidden="true" />,
        tone: "primary",
        badgeLabel: phone ? text.drift.badge : text.drift.action,
        title: phone ? (item.requirement.title ?? fallback.requirement) : text.drift.title(item.requirement.title ?? fallback.requirement),
        summary: `${item.requirement.projectName ?? fallback.project} · ${text.drift.detail(item.requirement.sessionCount)}`,
        detail: `${item.requirement.projectName ?? fallback.project} · ${text.drift.detail(item.requirement.sessionCount)}`,
        action: text.drift.action,
        onClick: () => onOpenRequirement(item.requirement.remoteProjectId, item.requirement.requirementId),
        testId: `workbench-action-drift-${item.requirement.requirementId}`,
      });
    case "new_comments":
      return renderCard({
        icon: <MessageSquareTextIcon className={cn("shrink-0", phone ? "size-3.5 text-current" : "size-4 text-primary-text")} aria-hidden="true" />,
        tone: "primary",
        badgeLabel: phone ? text.newComments.badge : text.newComments.action,
        title: phone ? requirementLabel(item.requirement, fallback.requirement) : text.newComments.title(requirementLabel(item.requirement, fallback.requirement)),
        summary: `${item.requirement.projectName ?? fallback.project} · ${text.newComments.detail(item.count)}`,
        detail: `${item.requirement.projectName ?? fallback.project} · ${text.newComments.detail(item.count)}`,
        action: text.newComments.action,
        onClick: () => onOpenRequirement(item.requirement.remoteProjectId, requirementRef(item.requirement)),
        testId: `workbench-action-new_comments-${item.requirement.id}`,
      });
    case "stale":
      return renderCard({
        icon: <HourglassIcon className={cn("shrink-0", phone ? "size-3.5 text-current" : "size-4 text-warning")} aria-hidden="true" />,
        tone: "warning",
        badgeLabel: phone ? text.stale.badge : text.stale.action,
        title: phone ? requirementLabel(item.requirement, fallback.requirement) : text.stale.title(requirementLabel(item.requirement, fallback.requirement)),
        summary: `${item.requirement.projectName ?? fallback.project} · ${item.requirement.status === null ? "" : `${requirementStatusLabel(item.requirement.status, t)} · `}${text.stale.days(item.days)}`,
        detail: `${item.requirement.projectName ?? fallback.project} · ${item.requirement.status === null ? "" : `${requirementStatusLabel(item.requirement.status, t)} · `}${text.stale.days(item.days)}`,
        action: text.stale.action,
        onClick: () => onOpenRequirement(item.requirement.remoteProjectId, requirementRef(item.requirement)),
        testId: `workbench-action-stale-${item.requirement.id}`,
      });
    case "invalid_mapping":
      return renderCard({
        icon: <FolderXIcon className={cn("shrink-0", phone ? "size-3.5 text-current" : "size-4 text-warning")} aria-hidden="true" />,
        tone: "warning",
        badgeLabel: phone ? text.invalidMapping.badge : text.invalidMapping.action,
        title: phone
          ? (projectName(item.action.remoteProjectId, item.action.projectName) ?? fallback.project)
          : text.invalidMapping.title(projectName(item.action.remoteProjectId, item.action.projectName) ?? fallback.project),
        summary: text.invalidMapping.detail,
        detail: text.invalidMapping.detail,
        action: text.invalidMapping.action,
        onClick: () => onFixMapping(item.action),
        testId: `workbench-action-invalid_mapping-${item.action.remoteProjectId}`,
      });
  }
}

function requirementLabel(item: MyRequirement, untitled: string): string {
  return [item.number === null ? null : formatRequirementNumber(item.number), item.title ?? untitled].filter(Boolean).join(" ");
}

function requirementRef(item: MyRequirement): string {
  return item.number === null ? item.id : String(item.number);
}

function RequirementGroups({ items, onOpen }: { items: MyRequirement[]; onOpen(item: MyRequirement): void }) {
  const t = useT();
  const text = t.myWork.requirements;
  return (
    <div className="flex flex-col gap-4">
      {groupByStatus(items).map((group) => (
        <section key={group.status ?? "unknown"} className="flex flex-col gap-1" aria-label={group.status === null ? text.statusUnknown : requirementStatusLabel(group.status, t)}>
          <h3 className="m-0 flex items-center gap-1.5 text-caption font-medium text-subtle-foreground">
            {group.status === null ? null : <StatusIcon status={group.status} aria-hidden="true" />}
            {group.status === null ? text.statusUnknown : requirementStatusLabel(group.status, t)}
            <span>{group.items.length}</span>
          </h3>
          <ul className="m-0 flex list-none flex-col p-0">
            {group.items.map((item) => (
              <li key={item.id} data-testid={item.working === null ? undefined : `workbench-requirement-${item.id}`}>
                {/* 手机两行：编号 + 标题一行，项目名与状态标记换到第二行（跨项目看时项目名不能丢；手机端对等修复 F6）。 */}
                <div className="flex min-h-10 items-center gap-2 rounded-md px-2 hover:bg-muted max-md:min-h-12 max-md:flex-wrap max-md:gap-y-0.5 max-md:py-1.5">
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 items-center gap-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:basis-full max-md:py-0"
                    onClick={() => onOpen(item)}
                  >
                    <span className="w-16 shrink-0 font-mono text-caption text-subtle-foreground">
                      {item.number === null ? "REQ-—" : formatRequirementNumber(item.number)}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-small text-foreground">{item.title ?? t.myWork.fallback.requirementUnavailable}</span>
                  </button>
                  {item.projectName === null || item.projectName === "" ? null : (
                    <span className="min-w-0 truncate text-caption text-subtle-foreground md:hidden" data-testid="my-requirement-project">
                      {item.projectName}
                    </span>
                  )}
                  {item.working?.drift === true ? (
                    <button
                      type="button"
                      className="shrink-0 rounded-xs px-1 text-caption text-primary-text outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => onOpen(item)}
                    >
                      {text.drift}
                    </button>
                  ) : null}
                  {item.working !== null ? (
                    <span className="shrink-0 text-caption text-subtle-foreground">
                      {item.working.pendingApprovals > 0 ? text.waiting : item.working.running ? text.running : text.sessions(item.working.sessionCount)}
                    </span>
                  ) : null}
                  {item.unreadComments > 0 ? (
                    <span className="shrink-0 rounded-full bg-primary-soft px-1.5 text-caption font-medium text-primary-text">
                      {text.unreadComments(item.unreadComments)}
                    </span>
                  ) : null}
                  {item.assignedToMe ? <span className="shrink-0 text-caption text-subtle-foreground">{text.assignedToMe}</span> : null}
                  {item.createdUnassigned ? <span className="shrink-0 text-caption text-warning">{text.createdUnassigned}</span> : null}
                  <span className="hidden w-24 shrink-0 truncate text-right text-caption text-subtle-foreground md:inline">{item.projectName ?? ""}</span>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

/** 会话卡副行开头的状态说明，按调用时传入的字典取。 */
function sessionCardText(status: SessionUiStatus, session: SessionListItemDto, t: Messages): string {
  const text = t.myWork.sessions.card;
  switch (status) {
    case "running":
      return text.running;
    case "approval":
      return text.approval(session.runStatus.pendingApprovals);
    case "error":
      return session.runStatus.lastTurnOutcome === "failed" ? text.failedTurn : text.error;
    case "completed":
      return text.completed;
    case "idle":
      return text.idle;
  }
}

/** 会话卡：状态点与文字同源（同一个 status）；副行写关联需求编号或项目，再给最后一句话。 */
function SessionCard({
  session,
  status,
  leftProject,
  onOpen,
}: {
  session: SessionListItemDto;
  status: SessionUiStatus;
  /** 所属项目已不在我的项目列表里（项目成员与角色 4.6）。 */
  leftProject: boolean;
  onOpen(): void;
}) {
  const t = useT();
  const external = session.externalItem ?? null;
  const requirementLabel =
    external !== null
      ? // 从 Lark 行开的会话（X4）：「LK-12 标题 · Lark」。
        t.larkBoard.session.chip(external.number === null ? null : formatExternalItemNumber("lark", external.number), external.title ?? t.larkBoard.session.untitled)
      : session.requirement === null
        ? session.project.name
        : [session.requirement.number === null ? null : formatRequirementNumber(session.requirement.number), session.requirement.title]
            .filter(Boolean)
            .join(" ") || t.myWork.fallback.requirementSession;
  const at = session.lastActivityAt ?? session.updatedAt;
  return (
    <li>
      <button
        type="button"
        data-testid={`workbench-session-${session.id}`}
        className="flex w-full flex-col gap-1 rounded-md border border-border bg-card px-3 py-2.5 text-left outline-none hover:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onOpen}
      >
        <span className="flex w-full items-center gap-2">
          <SessionStatusDot status={status} />
          <span className="min-w-0 flex-1 truncate text-small font-medium text-foreground">{session.title || t.myWork.fallback.untitledSession}</span>
          {leftProject ? (
            <span className="shrink-0 rounded-xs bg-muted px-1 text-caption text-muted-foreground" data-testid="workbench-session-left-project">
              {t.projectMembers.leftProject}
            </span>
          ) : null}
          <span className="shrink-0 text-caption text-subtle-foreground">{formatRelativeTime(at)}</span>
        </span>
        <span className="truncate pl-5.5 text-caption text-subtle-foreground">
          {sessionCardText(status, session, t)}
          {status === "running" && session.runStatus.runningSince != null ? <Elapsed since={session.runStatus.runningSince} /> : null} ·{" "}
          {requirementLabel}
        </span>
        {status === "running" && session.runStatus.activity ? (
          <span className="truncate pl-5.5 font-mono text-caption text-muted-foreground" data-testid="session-activity">
            {session.runStatus.activity}
          </span>
        ) : session.preview === null ? null : (
          <span className="truncate pl-5.5 text-caption text-muted-foreground">
            {session.preview.role === "user" ? t.myWork.sessions.previewFromYou : ""}
            {session.preview.text}
          </span>
        )}
      </button>
    </li>
  );
}

/**
 * 首启时跳过的事（需求 §4.2）：做完一项消失一项，全部完成后整块不显示；也可以直接关掉。
 * A3 起每一项按现在的状态实时算（不再是首启时的快照）：代码目录看实际关联；本机环境看诊断；Agent 看检测状态，就绪了就不再提醒。
 * 存的是要盯的事（setup-pending.ts），标题按当前语言取。
 */
function SetupChecklist({ mappingCount, onNavigate }: { mappingCount: number | null; onNavigate(step: number): void }) {
  const t = useT();
  const text = t.myWork.setupChecklist;
  const [dismissed, setDismissed] = useState(false);
  const stored = dismissed ? [] : readSetupPending();
  const agentIds = stored.flatMap((item) => (item.key === "agent" ? [item.agentId] : []));
  const watchRuntime = stored.some((item) => item.key === "runtime");
  const agents = useQuery({ ...localAgentsQuery, enabled: agentIds.length > 0 });
  const doctor = useQuery({ ...doctorQuery, enabled: watchRuntime });
  const runtime = doctor.data === undefined ? null : (summarizeDoctor(doctor.data.checks, t).find((item) => item.key === "runtime") ?? null);
  const visible = stored.flatMap((item): Array<{ key: string; title: string; detail: string; action: ReactNode }> => {
    if (item.key === "mapping") {
      if (mappingCount !== 0) return [];
      return [
        {
          key: "mapping",
          title: t.setup.pending.mappingTitle,
          detail: t.setup.pending.mappingDetail,
          action: (
            <Button size="sm" variant="ghost" onClick={() => onNavigate(SETUP_PROJECT_STEP)}>
              {text.link}
            </Button>
          ),
        },
      ];
    }
    if (item.key === "runtime") {
      if (runtime === null || runtime.status === "ok") return [];
      return [
        {
          key: "runtime",
          title: runtime.title,
          detail: runtime.detail,
          action: (
            <Button size="sm" variant="ghost" loading={doctor.isFetching} onClick={() => void doctor.refetch()}>
              {text.recheck}
            </Button>
          ),
        },
      ];
    }
    const agent = agents.data?.agents.find((candidate) => candidate.id === item.agentId);
    if (agent === undefined || !agent.runtimeAvailable || !agent.enabled || !needsAttention(agent)) return [];
    const reason = agent.reasonCode === null ? null : t.agents.section.reason[agent.reasonCode];
    return [
      {
        key: `agent:${agent.id}`,
        title: t.setup.pending.agentTitle(agent.displayName),
        detail: reason === null ? t.agents.section.status[agent.status] : `${t.agents.section.status[agent.status]} · ${reason}`,
        action: (
          <Button size="sm" variant="ghost" onClick={() => openSettings(agentAccessTarget(agent.id))}>
            {text.openAccess}
          </Button>
        ),
      },
    ];
  });
  if (visible.length === 0) return null;
  return (
    <section className="flex flex-col gap-2 rounded-lg border border-border bg-card px-4 py-3" aria-label={text.label} data-testid="setup-checklist">
      <div className="flex items-center gap-2">
        <ListChecksIcon className="size-4 text-primary-text" aria-hidden="true" />
        <h2 className="m-0 flex-1 text-body font-semibold text-foreground">{text.remaining(visible.length)}</h2>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={text.dismiss}
          onClick={() => {
            clearSetupPending();
            setDismissed(true);
          }}
        >
          <XIcon />
        </Button>
      </div>
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {visible.map((item) => (
          <li key={item.key} className="flex items-center gap-3 text-small">
            <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <span className="font-medium text-foreground">{item.title}</span>
              <span className="text-muted-foreground"> · {item.detail}</span>
            </span>
            {item.action}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** 运行中的会话已经跑了多久（每秒走一次）。 */
function Elapsed({ since }: { since: number }) {
  const t = useT();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <span className="tabular-nums"> · {t.myWork.sessions.elapsed(formatElapsed(now - since))}</span>;
}

function RecentList({ items, onOpen }: { items: MyRequirement[]; onOpen(item: MyRequirement): void }) {
  const t = useT();
  if (items.length === 0) {
    return <p className="m-0 py-2 text-small text-muted-foreground">{t.myWork.recent.empty}</p>;
  }
  return (
    <ol className="m-0 flex list-none flex-col gap-0.5 p-0">
      {items.map((item) => (
        <li key={item.id}>
          <button
            type="button"
            className="flex w-full flex-col gap-0.5 rounded-md px-2 py-2 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => onOpen(item)}
          >
            <span className="text-small text-foreground">
              {t.myWork.recent.updated(
                <span key="who" className="font-medium">{item.updatedBy?.displayName ?? t.myWork.fallback.someone}</span>,
                <span key="number" className="font-mono text-caption text-muted-foreground">{item.number === null ? "" : formatRequirementNumber(item.number)}</span>,
                item.title ?? "",
              )}
            </span>
            <span className="text-caption text-subtle-foreground">
              {item.status === null ? "" : `${requirementStatusLabel(item.status, t)} · `}
              {item.updatedAt === null ? "" : formatRelativeTime(item.updatedAt)}
            </span>
          </button>
        </li>
      ))}
    </ol>
  );
}

function FixMappingDialog({
  action,
  onClose,
  onSaved,
}: {
  action: Extract<WorkbenchActionDto, { kind: "invalid_mapping" }>;
  onClose(): void;
  onSaved(): void;
}) {
  const t = useT();
  const text = t.myWork.fixMapping;
  const projectName = useRemoteProjectName();
  const [path, setPath] = useState("");
  const [valid, setValid] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    // 提交按钮不禁用（技术设计 §6.2）：点了再说哪里不对。
    if (!valid) {
      setError(path.trim() === "" ? text.pathRequired : text.pathInvalid);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.saveRequirementsMapping(action.remoteProjectId, path.trim());
      onSaved();
    } catch (cause) {
      setError(classifyFailure(cause).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <AdaptiveDialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <AdaptiveDialogContent size="lg">
        <AdaptiveDialogHeader>
          <AdaptiveDialogTitle>{text.title}</AdaptiveDialogTitle>
          <AdaptiveDialogDescription>{text.description(projectName(action.remoteProjectId, action.projectName))}</AdaptiveDialogDescription>
        </AdaptiveDialogHeader>
        <DirectoryPicker value={path} onChange={setPath} onValidityChange={setValid} remoteProjectId={action.remoteProjectId} />
        {error === null ? null : <InlineError kind="validation">{error}</InlineError>}
        <AdaptiveDialogFooter>
          <Button variant="ghost" disabled={saving} onClick={onClose}>{text.cancel}</Button>
          <Button variant="primary" loading={saving} onClick={() => void save()}>
            {text.save}
          </Button>
        </AdaptiveDialogFooter>
      </AdaptiveDialogContent>
    </AdaptiveDialog>
  );
}
